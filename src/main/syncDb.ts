/**
 * **本机的会话增量同步状态**：`~/.kirolex/sync-<备份目标摘要>.db`（每个桶 + 前缀一份，见 syncDbFileFor；不同步），Node 自带的 `node:sqlite`，WAL 模式。
 *
 *   · `msg_index(session, msg_id, seq, hash, hlc, line_hlc)` —— 本机上次同步时那份 transcript（顺序 + 每行内容 hash），用来算「改了什么」；
 *   · `log_cursor(session, device, last_seq, last_key)` —— 每台设备的 log 读到哪了（本机自己那行 = 本机已经传上去的最后一块）；
 *   · `snapshot_seen(session, key, covers_json, etag, at)` —— 本机应用过 / 写过的快照；
 *   · `pending_ops(session, hlc, op_json)` —— 已经生成、还没上传成功的操作（断网 / 失败后下轮重传，不丢、不重复）；
 *   · `session_state(session, …)` —— 上次同步时 transcript 的大小 / 修改时间（没变就不读文件）、本机自上次快照以来的块数 / 字节；
 *   · `cut_marks(session, msg_id, hlc)` —— 被删过的行和删除那次的 hlc（晚到的更早的 put 不复活它，见 sessionLog.CutMarks）；
 *   · `gc(key, session, due_at)` —— 到期才真正删除的 log 块 / 旧快照；
 *   · `meta(k, v)` —— 混合逻辑时钟的最后一个值等。
 *
 * 每轮的改动在一个事务里（`tx`）：写失败整轮回滚，下轮重来。
 * **落盘加密**（encryptedDb.ts，给了 `key` 时）：整库在内存里，每次提交（最外层 `tx` 提交、事务外的单条写）之后立刻
 * serialize + 加密 + 原子写一次 —— pending_ops / 游标不能因为没落盘而丢。解不开 → 坏文件改名留底、构造函数抛，
 * 调用方走「打不开」那条路（这一轮不同步对话），下一轮是一份新的（当第一次同步）。
 * `node:sqlite` 用 `process.getBuiltinModule` 取 —— 运行时没有它（太老的 Node）就 `openSyncDb` 抛，调用方据此停用增量同步，不影响启动。
 */

import fs from 'fs';
import path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import type { CutMarks, IndexRow, LogOp } from './sessionLog.ts';
import { syncTargetId, type SyncTarget } from './s3Sync.ts';
import { PersistedDb, type DbStoreStatus } from './encryptedDb.ts';

export type { SyncTarget };

export const SYNC_DB_FILE = 'sync.db';

export interface SessionState {
  session: string;
  /** 上次处理时 transcript 的大小 / 修改时间（毫秒取整）；-1 = 没有 */
  tSize: number;
  tMtime: number;
  /** 本机已经传上去的最后一块的 seq（0 = 还没传过） */
  ownSeq: number;
  /** 自上次快照以来本机传了几块 / 多少字节（压实的判据） */
  ownBlocks: number;
  ownBytes: number;
  /** 本机在新格式下建立过这条会话（迁移 / 接上别人的快照） */
  established: boolean;
  updatedAt: number;
}

export interface Cursor { device: string; lastSeq: number; lastKey: string }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS msg_index(session TEXT NOT NULL, msg_id TEXT NOT NULL, seq INTEGER NOT NULL, hash TEXT NOT NULL, hlc TEXT NOT NULL DEFAULT '', line_hlc TEXT NOT NULL DEFAULT '', PRIMARY KEY(session, msg_id));
CREATE INDEX IF NOT EXISTS msg_index_seq ON msg_index(session, seq);
CREATE TABLE IF NOT EXISTS log_cursor(session TEXT NOT NULL, device TEXT NOT NULL, last_seq INTEGER NOT NULL, last_key TEXT NOT NULL, PRIMARY KEY(session, device));
CREATE TABLE IF NOT EXISTS snapshot_seen(session TEXT PRIMARY KEY, key TEXT NOT NULL, covers_json TEXT NOT NULL, etag TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS pending_ops(session TEXT NOT NULL, hlc TEXT NOT NULL, op_json TEXT NOT NULL, PRIMARY KEY(session, hlc));
CREATE TABLE IF NOT EXISTS session_state(session TEXT PRIMARY KEY, t_size INTEGER NOT NULL DEFAULT -1, t_mtime INTEGER NOT NULL DEFAULT -1, own_seq INTEGER NOT NULL DEFAULT 0, own_blocks INTEGER NOT NULL DEFAULT 0, own_bytes INTEGER NOT NULL DEFAULT 0, established INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS cut_marks(session TEXT NOT NULL, msg_id TEXT NOT NULL, hlc TEXT NOT NULL, PRIMARY KEY(session, msg_id));
CREATE TABLE IF NOT EXISTS gc(key TEXT PRIMARY KEY, session TEXT NOT NULL, due_at INTEGER NOT NULL);
`;

export class SyncDb {
  readonly db: DatabaseSync;
  private depth = 0;

  readonly file: string;

  private readonly store: PersistedDb;

  constructor(file: string, key: Buffer | null = null, log?: (m: string) => void) {
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.store = PersistedDb.open(file, { key, log });
    this.db = this.store.db;
    if (file !== ':memory:' && !this.store.encrypted) this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec(SCHEMA);
    this.store.flushSync();
  }

  close(): void { this.store.close(); }

  /** 盘上的样子（设置 → 🔒 安全） */
  status(): DbStoreStatus { return this.store.status(); }

  /** 提交之后（不在事务里时）立刻落盘；明文模式 / 没改过什么都不做 */
  private committed(): void {
    if (this.depth === 0) this.store.flushSync();
  }

  /** 一个事务：fn 抛 → 回滚、原样抛出。嵌套调用并进外层事务。 */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) { this.depth++; try { return fn(); } finally { this.depth--; } }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    let r: T;
    try {
      r = fn();
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
      throw err;
    } finally { this.depth = 0; }
    this.committed();
    return r;
  }

  /* ---------------------------------------------------------------- meta */

  getMeta(k: string): string | null {
    const r = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as { v: string } | undefined;
    return r ? r.v : null;
  }
  setMeta(k: string, v: string): void {
    this.db.prepare('INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v);
    this.committed();
  }

  /* ---------------------------------------------------------------- session_state */

  state(session: string): SessionState {
    const r = this.db.prepare('SELECT * FROM session_state WHERE session = ?').get(session) as any;
    return {
      session,
      tSize: r ? Number(r.t_size) : -1,
      tMtime: r ? Number(r.t_mtime) : -1,
      ownSeq: r ? Number(r.own_seq) : 0,
      ownBlocks: r ? Number(r.own_blocks) : 0,
      ownBytes: r ? Number(r.own_bytes) : 0,
      established: !!(r && Number(r.established)),
      updatedAt: r ? Number(r.updated_at) : 0,
    };
  }
  setState(session: string, patch: Partial<Omit<SessionState, 'session'>>): void {
    const s = { ...this.state(session), ...patch };
    this.db.prepare(`INSERT INTO session_state(session, t_size, t_mtime, own_seq, own_blocks, own_bytes, established, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session) DO UPDATE SET t_size = excluded.t_size, t_mtime = excluded.t_mtime,
      own_seq = excluded.own_seq, own_blocks = excluded.own_blocks, own_bytes = excluded.own_bytes, established = excluded.established, updated_at = excluded.updated_at`)
      .run(session, s.tSize, s.tMtime, s.ownSeq, s.ownBlocks, s.ownBytes, s.established ? 1 : 0, s.updatedAt);
    this.committed();
  }
  establishedSessions(): string[] {
    return (this.db.prepare('SELECT session FROM session_state WHERE established = 1').all() as any[]).map((r) => String(r.session));
  }

  /* ---------------------------------------------------------------- msg_index */

  index(session: string): IndexRow[] {
    return (this.db.prepare('SELECT msg_id, hash, hlc, line_hlc FROM msg_index WHERE session = ? ORDER BY seq').all(session) as any[])
      .map((r) => ({ key: String(r.msg_id), hash: String(r.hash), hlc: String(r.hlc), lineHlc: String(r.line_hlc) }));
  }
  /** 整份替换这条会话的索引（顺序按数组）。 */
  replaceIndex(session: string, rows: IndexRow[]): void {
    this.tx(() => {
      this.db.prepare('DELETE FROM msg_index WHERE session = ?').run(session);
      const ins = this.db.prepare('INSERT INTO msg_index(session, msg_id, seq, hash, hlc, line_hlc) VALUES(?, ?, ?, ?, ?, ?)');
      rows.forEach((r, i) => ins.run(session, r.key, i, r.hash, r.hlc, r.lineHlc));
    });
  }
  /** 只在末尾追加（不重写前面的行）。 */
  appendIndex(session: string, rows: IndexRow[]): void {
    if (!rows.length) return;
    this.tx(() => {
      const r = this.db.prepare('SELECT COALESCE(MAX(seq), -1) AS m FROM msg_index WHERE session = ?').get(session) as any;
      let seq = Number(r?.m ?? -1) + 1;
      const ins = this.db.prepare('INSERT OR REPLACE INTO msg_index(session, msg_id, seq, hash, hlc, line_hlc) VALUES(?, ?, ?, ?, ?, ?)');
      for (const row of rows) ins.run(session, row.key, seq++, row.hash, row.hlc, row.lineHlc);
    });
  }

  /* ---------------------------------------------------------------- log_cursor */

  cursors(session: string): Map<string, Cursor> {
    const out = new Map<string, Cursor>();
    for (const r of this.db.prepare('SELECT device, last_seq, last_key FROM log_cursor WHERE session = ?').all(session) as any[]) {
      out.set(String(r.device), { device: String(r.device), lastSeq: Number(r.last_seq), lastKey: String(r.last_key) });
    }
    return out;
  }
  setCursor(session: string, c: Cursor): void {
    this.db.prepare('INSERT INTO log_cursor(session, device, last_seq, last_key) VALUES(?, ?, ?, ?) ON CONFLICT(session, device) DO UPDATE SET last_seq = excluded.last_seq, last_key = excluded.last_key')
      .run(session, c.device, c.lastSeq, c.lastKey);
    this.committed();
  }

  /* ---------------------------------------------------------------- snapshot_seen */

  snapshotSeen(session: string): { key: string; covers: Record<string, number>; etag: string; at: number } | null {
    const r = this.db.prepare('SELECT key, covers_json, etag, at FROM snapshot_seen WHERE session = ?').get(session) as any;
    if (!r) return null;
    let covers: Record<string, number> = {};
    try { covers = JSON.parse(String(r.covers_json)) || {}; } catch { covers = {}; }
    return { key: String(r.key), covers, etag: String(r.etag), at: Number(r.at) };
  }
  setSnapshotSeen(session: string, s: { key: string; covers: Record<string, number>; etag: string; at: number }): void {
    this.db.prepare('INSERT INTO snapshot_seen(session, key, covers_json, etag, at) VALUES(?, ?, ?, ?, ?) ON CONFLICT(session) DO UPDATE SET key = excluded.key, covers_json = excluded.covers_json, etag = excluded.etag, at = excluded.at')
      .run(session, s.key, JSON.stringify(s.covers), s.etag, s.at);
    this.committed();
  }

  /* ---------------------------------------------------------------- pending_ops */

  pending(session: string): LogOp[] {
    return (this.db.prepare('SELECT op_json FROM pending_ops WHERE session = ? ORDER BY hlc').all(session) as any[]).map((r) => JSON.parse(String(r.op_json)));
  }
  addPending(session: string, ops: LogOp[]): void {
    this.tx(() => {
      const ins = this.db.prepare('INSERT OR REPLACE INTO pending_ops(session, hlc, op_json) VALUES(?, ?, ?)');
      for (const op of ops) ins.run(session, op.hlc, JSON.stringify(op));
    });
  }
  clearPending(session: string, hlcs: string[]): void {
    this.tx(() => {
      const del = this.db.prepare('DELETE FROM pending_ops WHERE session = ? AND hlc = ?');
      for (const h of hlcs) del.run(session, h);
    });
  }
  sessionsWithPending(): string[] {
    return (this.db.prepare('SELECT DISTINCT session FROM pending_ops').all() as any[]).map((r) => String(r.session));
  }

  /* ---------------------------------------------------------------- cut_marks */

  cuts(session: string): CutMarks {
    const out: CutMarks = {};
    for (const r of this.db.prepare('SELECT msg_id, hlc FROM cut_marks WHERE session = ?').all(session) as any[]) out[String(r.msg_id)] = String(r.hlc);
    return out;
  }
  /** 并进删除标记（同一行留 hlc 大的）。 */
  mergeCuts(session: string, cuts: CutMarks): void {
    const keys = Object.keys(cuts);
    if (!keys.length) return;
    this.tx(() => {
      const up = this.db.prepare('INSERT INTO cut_marks(session, msg_id, hlc) VALUES(?, ?, ?) ON CONFLICT(session, msg_id) DO UPDATE SET hlc = MAX(hlc, excluded.hlc)');
      for (const k of keys) up.run(session, k, cuts[k]);
    });
  }

  /* ---------------------------------------------------------------- gc */

  scheduleGc(session: string, keys: string[], dueAt: number): void {
    if (!keys.length) return;
    this.tx(() => {
      const ins = this.db.prepare('INSERT INTO gc(key, session, due_at) VALUES(?, ?, ?) ON CONFLICT(key) DO NOTHING');
      for (const k of keys) ins.run(k, session, dueAt);
    });
  }
  dueGc(now: number, limit = 200): Array<{ key: string; session: string }> {
    return (this.db.prepare('SELECT key, session FROM gc WHERE due_at <= ? ORDER BY due_at LIMIT ?').all(now, limit) as any[])
      .map((r) => ({ key: String(r.key), session: String(r.session) }));
  }
  doneGc(key: string): void { this.db.prepare('DELETE FROM gc WHERE key = ?').run(key); this.committed(); }

  /* ---------------------------------------------------------------- 整条会话 */

  /** 忘掉这条会话的全部同步状态（删了云端备份 / 以本机为准重传 / 删了会话）—— 下次同步当成第一次。 */
  forgetSession(session: string): void {
    this.tx(() => {
      for (const t of ['msg_index', 'log_cursor', 'snapshot_seen', 'pending_ops', 'session_state', 'cut_marks']) {
        this.db.prepare(`DELETE FROM ${t} WHERE session = ?`).run(session);
      }
      /* 这条会话的 meta（索引是不是云上那份、快照代数）也一起忘掉 —— 云上那份删了重来时代数从 0 开始 */
      const del = this.db.prepare('DELETE FROM meta WHERE k = ?');
      for (const p of ['mirror', 'epoch', 'ptrEpoch']) del.run(`${p}:${session}`);
    });
  }
}

/**
 * **每个备份目标一份状态**（`sync-<目标摘要>.db`，摘要见 s3Sync.syncTargetId）：索引、游标、pending、gc、删除标记、快照代数都只对那个桶 + 前缀成立 ——
 * 换了桶 / 前缀还用旧的那份，会以为对话都传过了、新位置什么都不传。换过去 = 新的一份（第一次同步，整份迁移 / 接上）；换回来 = 接着用原来那份。
 */
export function syncDbFileFor(target: SyncTarget): string {
  return `sync-${syncTargetId(target)}.db`;
}

/** `key`：落盘加密的密钥（encryptedDb.loadDbKey；null = 明文）。解不开 → 抛（坏文件已改名留底） */
export function openSyncDb(home: string, target?: SyncTarget, key: Buffer | null = null, log?: (m: string) => void): SyncDb {
  return new SyncDb(path.join(home, target ? syncDbFileFor(target) : SYNC_DB_FILE), key, log);
}
