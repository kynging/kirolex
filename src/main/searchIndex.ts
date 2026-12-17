/**
 * **跨会话内容搜索的本机索引** `~/.kirolex/index.db`（`node:sqlite`，FTS5 + `trigram` 分词）。
 *
 *   · 纯派生：只从各会话的 `transcript.jsonl` 读出来，可删可重建；打不开 / 版本不对 / 坏了就删掉重建。
 *     不进 S3、不跨电脑同步（文件不在 s3Sync 的白名单里）。transcript 本身一个字节都不改。
 *   · 增量：每条会话记 (t_size, t_mtime, 读到的字节位置 off, 末行 id, 已读前缀 [0, off) 的指纹)。文件只是变长、而且已读的
 *     前缀整段重算指纹还对得上 → 只读 off 之后的新行；变短、等长但改过、前缀里任何一处被改过（rollback / 同步插入 / cut /
 *     凭证清理整份重写，哪怕是前面某条等长改写、末行没动又追加了一条）→ 这条会话整条重建。一次最多读 `maxBytes`，
 *     读到一半也照样记 off（下一片接着读；上一片之后文件没动过就不用重算前缀）—— 首次全量就是这么切成小片的。
 *   · 索引的字段：会话 id、消息 id、角色、时间、正文（body）、工具调用（tool：工具名 / 标题 / 完整命令 / 主要参数 / 路径）、
 *     工具输出（output：**每条只取前 8 KB**）。files/ 和附件的内容不索引（只读 transcript）。KiroLex 自己的提示、
 *     补记花费的事件行不索引。追加指令（steer，`mergeIntoMessageId`）按它自己的 id 索引，`anchor` 记它并进的那条。
 *   · 查询：每个词 ≥ 3 个字符走 FTS5 MATCH（trigram：中文按子串命中）；1–2 个字符的词 trigram 搜不到，退回 LIKE。
 *     多个词 = 都要有。按时间倒序，`limit` + `offset` 分页。
 *
 * 存的是落盘后的文本：凭证脱敏（redact.ts）之后写进 transcript 的就是脱敏版，这里读到的也是。
 *
 * **用量表** `usage`（设置 → 用量，usageRows.ts）：同一趟读 transcript 时顺手把每条带 `turnUsage` 的助手消息记一行
 * （只有数字和 id，不含正文）。和全文索引不同，用量行**不随整条重建 / 会话删掉而删**：回滚、编辑重跑截掉的那几轮、
 * 删掉的会话，钱已经花了，月度合计里照样要算。同一 (会话, msg_id) 再读到 = 覆盖成最新的数（压缩的补记就是这样）。
 * 纯逻辑，不 import electron；`node:sqlite` 用 `process.getBuiltinModule` 取（同 syncDb.ts）。
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isKirolexNote } from './kirolexNote.ts';
import { usageFromLine, type UsageRow } from './usageRows.ts';
import { DbUnreadableError, PersistedDb, type PersistedDbOptions } from './encryptedDb.ts';
import { readUsageRows, usageRowOf } from './usageStore.ts';

export const INDEX_DB_FILE = 'index.db';
/** 表结构变了就加一：打开时对不上 → 整库删掉重建 */
export const INDEX_SCHEMA_VERSION = 4;
/** 工具输出每条最多索引这么多字节 */
export const TOOL_OUTPUT_INDEX_BYTES = 8 * 1024;
/** 一次查询最多返回几条（界面一页 / 工具上限） */
export const SEARCH_PAGE_MAX = 200;
/** trigram 能搜的最短词（字符数）；更短的走 LIKE */
export const TRIGRAM_MIN = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS sess(session TEXT PRIMARY KEY, t_size INTEGER NOT NULL DEFAULT -1, t_mtime INTEGER NOT NULL DEFAULT -1,
  off INTEGER NOT NULL DEFAULT 0, last_id TEXT NOT NULL DEFAULT '', last_len INTEGER NOT NULL DEFAULT 0, last_hash TEXT NOT NULL DEFAULT '',
  p_hash TEXT NOT NULL DEFAULT '', seen TEXT NOT NULL DEFAULT '',
  rows INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS msg(id INTEGER PRIMARY KEY, session TEXT NOT NULL, msg_id TEXT NOT NULL, anchor TEXT NOT NULL, role TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS msg_session ON msg(session);
CREATE INDEX IF NOT EXISTS msg_ts ON msg(ts);
CREATE VIRTUAL TABLE IF NOT EXISTS doc USING fts5(body, tool, output, tokenize='trigram');
CREATE TABLE IF NOT EXISTS usage(device TEXT NOT NULL DEFAULT '', session TEXT NOT NULL, msg_id TEXT NOT NULL, ts INTEGER NOT NULL,
  engine TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', credits REAL, usd REAL, ctx_pct REAL, ctx_delta REAL, rev INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(session, msg_id));
CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
`;

function sqliteModule(): typeof import('node:sqlite') {
  const get = (process as any).getBuiltinModule as ((id: string) => any) | undefined;
  const m = get?.('node:sqlite');
  if (!m?.DatabaseSync) throw new Error('node:sqlite is not available in this runtime');
  return m;
}

/** 当前运行时的 SQLite 带不带 FTS5 + trigram（Electron 44 自带的 3.53 带；探测一次） */
export function ftsTrigramAvailable(): boolean {
  try {
    const { DatabaseSync: Db } = sqliteModule();
    const db = new Db(':memory:');
    try { db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='trigram')"); return true; } finally { db.close(); }
  } catch { return false; }
}

/* ───────────────────────── 一行 transcript → 一条索引 ───────────────────────── */

export interface IndexDoc {
  msgId: string;
  /** 界面 / session_read 里认的那条：追加指令并进的那条用户消息；其余就是自己 */
  anchor: string;
  role: string;
  ts: number;
  body: string;
  tool: string;
  output: string;
}

/** 按 UTF-8 字节截到 `max`（不切坏最后一个字） */
export function clipUtf8(s: string, max: number): string {
  if (!s) return '';
  if (s.length * 3 <= max) return s;
  const buf = Buffer.from(s, 'utf-8');
  if (buf.length <= max) return s;
  let end = max;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;   // 退到一个字的开头
  return buf.subarray(0, end).toString('utf-8');
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** transcript 的一行 → 要索引的那条；不索引的（事件行、KiroLex 提示、空的、坏行）是 null */
export function docFromLine(line: string): IndexDoc | null {
  const t = line.trim();
  if (!t) return null;
  let m: any;
  try { m = JSON.parse(t); } catch { return null; }
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id) return null;
  if (m.usageForMessageId) return null;
  if (isKirolexNote(m)) return null;
  const role = m.role === 'assistant' ? 'assistant' : m.role === 'user' ? 'user' : '';
  if (!role) return null;
  const tools: string[] = [];
  const outputs: string[] = [];
  for (const c of Array.isArray(m.toolCalls) ? m.toolCalls : []) {
    if (!c || typeof c !== 'object') continue;
    const locs = Array.isArray(c.locations) ? c.locations.filter((x: unknown) => typeof x === 'string') : [];
    const diffs = Array.isArray(c.diffs) ? c.diffs.map((d: any) => str(d?.path)).filter(Boolean) : [];
    const parts = [str(c.toolName), str(c.title), str(c.label), str(c.command), str(c.input), ...locs, ...diffs]
      .map((x) => x.trim()).filter(Boolean);
    /* 标题里常常就是命令本身：一样的不重复存 */
    const uniq = [...new Set(parts)];
    if (uniq.length) tools.push(uniq.join('\n'));
    const out = clipUtf8(str(c.content), TOOL_OUTPUT_INDEX_BYTES);
    if (out.trim()) outputs.push(out);
  }
  const body = str(m.content);
  if (!body.trim() && !tools.length && !outputs.length) return null;
  const ts = Number(m.ts);
  return {
    msgId: m.id,
    anchor: typeof m.mergeIntoMessageId === 'string' && m.mergeIntoMessageId ? m.mergeIntoMessageId : m.id,
    role,
    ts: Number.isFinite(ts) ? Math.floor(ts) : 0,
    body,
    tool: tools.join('\n'),
    output: outputs.join('\n'),
  };
}

/* ───────────────────────── 查询词 ───────────────────────── */

export interface QueryTerms {
  /** ≥ 3 个字符：FTS5 MATCH */
  fts: string[];
  /** 1–2 个字符：LIKE */
  like: string[];
  /** 全部（小写，snippet / 高亮用） */
  all: string[];
}

const charLen = (s: string): number => [...s].length;

/** 空白切词；去重；最多 8 个词，每个最多 200 字符 */
export function parseQuery(raw: string): QueryTerms {
  const words = String(raw || '').trim().split(/\s+/).filter(Boolean).map((w) => [...w].slice(0, 200).join(''));
  const all = [...new Set(words.map((w) => w.toLowerCase()))].slice(0, 8);
  return {
    fts: all.filter((w) => charLen(w) >= TRIGRAM_MIN),
    like: all.filter((w) => charLen(w) < TRIGRAM_MIN),
    all,
  };
}

/** FTS5 的一个短语：双引号包起来，里面的双引号写两遍 —— 用户敲的 `AND` / `*` / `(` 都当字面量 */
export function ftsPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/** LIKE 的 `%term%`，`%` `_` `\` 转义（配 `ESCAPE '\'`） */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/* ───────────────────────── 片段 + 高亮 ───────────────────────── */

export interface Snippet { text: string; ranges: Array<[number, number]> }

const SNIP_BEFORE = 40;
const SNIP_LEN = 160;

/** 在 `text` 里找第一处命中，截一段（前面留一点上下文），标出段内所有命中的位置。没有命中 = null */
export function makeSnippet(text: string, terms: string[]): Snippet | null {
  if (!text || !terms.length) return null;
  const lower = text.toLowerCase();
  /* toLowerCase 改了长度（极少数字符）：位置对不上，就不靠位置了 —— 退回整段开头 */
  const sameLen = lower.length === text.length;
  let first = -1;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at >= 0 && (first < 0 || at < first)) first = at;
  }
  if (first < 0) return null;
  let start = sameLen ? Math.max(0, first - SNIP_BEFORE) : 0;
  /* 别从一个词的中间开始：往后找到空白再开始（中文没空白就原地） */
  if (start > 0) {
    const ws = text.slice(start, first).search(/\s/);
    if (ws >= 0) start += ws + 1;
  }
  const end = Math.min(text.length, start + SNIP_LEN);
  const raw = text.slice(start, end);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  /* 换行 / 连续空白压成一个空格（长度变了，所以高亮在压过的文字上重新找） */
  const flat = `${prefix}${raw.replace(/\s+/g, ' ')}${suffix}`;
  const flatLower = flat.toLowerCase();
  const ranges: Array<[number, number]> = [];
  if (flatLower.length === flat.length) {
    for (const term of terms) {
      let at = flatLower.indexOf(term);
      while (at >= 0) {
        ranges.push([at, at + term.length]);
        at = flatLower.indexOf(term, at + term.length);
      }
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return { text: flat, ranges: merged };
}

/* ───────────────────────── 索引库 ───────────────────────── */

export interface SessionSync {
  /** unchanged = 没变；appended = 只读了新增行；rebuilt = 整条重建；removed = transcript 没了 */
  kind: 'unchanged' | 'appended' | 'rebuilt' | 'removed';
  /** 这次读了多少字节 / 加了几条 */
  bytes: number;
  rows: number;
  /** 还没读完（这一片到 maxBytes 了），下一次接着读 */
  more: boolean;
}

export interface SearchOptions {
  query: string;
  /** 默认 / 上限 `SEARCH_PAGE_MAX` */
  limit?: number;
  offset?: number;
  /** 只在这些会话里找（调用方按可见性 / 项目 / 引擎 / 归档筛好的）；不给 = 全部 */
  sessions?: string[];
  /** 毫秒，含 */
  since?: number;
  until?: number;
}

export interface SearchHit {
  sessionId: string;
  messageId: string;
  anchorId: string;
  role: string;
  ts: number;
  /** 命中的是正文 / 工具调用 / 工具输出 */
  field: 'body' | 'tool' | 'output';
  snippet: string;
  ranges: Array<[number, number]>;
}

export interface SearchResult { hits: SearchHit[]; more: boolean; tookMs: number }

export interface IndexStats { sessions: number; rows: number; bytes: number }

interface SessRow { t_size: number; t_mtime: number; off: number; last_id: string; last_len: number; last_hash: string; p_hash: string; seen: string; rows: number }

/**
 * **已读前缀 [0, off) 的指纹**：两个 32 位乘法散列（FNV-1a + 一个 murmur 式的），状态就是结果本身（`a:b` 十六进制），
 * 所以能接着往后算 —— 读新增行时把新读的字节接上去，不用把整个前缀重读一遍。判「只是追加」时整段前缀重算一遍对比：
 * 只看末行（上一版）分不出「前面某条被等长改写、末行没动、又追加了一条」。
 */
export const PREFIX_HASH_EMPTY = '811c9dc5:9747b28c';
export function extendPrefixHash(state: string, buf: Uint8Array): string {
  const parts = (state || PREFIX_HASH_EMPTY).split(':');
  let a = parseInt(parts[0], 16) >>> 0;
  let b = parseInt(parts[1], 16) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995);
    b ^= b >>> 15;
  }
  return `${(a >>> 0).toString(16).padStart(8, '0')}:${(b >>> 0).toString(16).padStart(8, '0')}`;
}

/** 文件这一刻的样子（大小 / 修改时间 / 文件号）：和上一片读完时一样 = 中间没人动过 */
function statSig(st: fs.Stats): string {
  return `${st.size}:${Math.floor(st.mtimeMs)}:${st.ino}`;
}

const sha1 = (b: Buffer): string => crypto.createHash('sha1').update(b).digest('hex');

export class SearchIndex {
  readonly file: string;
  db: DatabaseSync;
  /** 落盘方式（加密：整库在内存里，worker 防抖 flush；明文：sqlite 自己写），见 encryptedDb.ts */
  readonly store: PersistedDb;
  /** 上次 `drainUsage` 之后写过的用量行 (session, msg_id) */
  private usageTouched = new Map<string, [string, string]>();

  private constructor(file: string, store: PersistedDb) {
    this.file = file;
    this.store = store;
    this.db = store.db;
  }

  /**
   * 打开（没有就建）。打不开、版本不对、校验不过 → 删掉整个库（连同 -wal / -shm）重建：它只是派生数据。
   * 加密的库解不开（密钥丢了 / 文件坏了）→ 坏文件已经改名留底（encryptedDb.moveAside），当空库重建。
   * `onReset(reason)`：重建了（调用方记一行日志）。`crypt.key`：落盘加密的密钥（不给 = 明文，和以前一样）。
   */
  static open(file: string, onReset?: (reason: string) => void, crypt: PersistedDbOptions = {}): SearchIndex {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      return SearchIndex.openOnce(file, crypt);
    } catch (err: any) {
      onReset?.(err instanceof DbUnreadableError ? `${err.message}（坏文件留底：${path.basename(err.movedTo)}）` : String(err?.message || err));
      if (!(err instanceof DbUnreadableError)) removeDbFiles(file);
      return SearchIndex.openOnce(file, crypt);
    }
  }

  private static openOnce(file: string, crypt: PersistedDbOptions): SearchIndex {
    const store = PersistedDb.open(file, crypt);
    const db = store.db;
    try {
      if (file !== ':memory:' && !store.encrypted) db.exec('PRAGMA journal_mode=WAL');
      db.exec('PRAGMA synchronous=NORMAL');
      const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get();
      if (has) {
        const v = db.prepare("SELECT v FROM meta WHERE k='schema'").get() as { v: string } | undefined;
        if (!v || Number(v.v) !== INDEX_SCHEMA_VERSION) throw new Error(`index schema ${v?.v ?? '?'} != ${INDEX_SCHEMA_VERSION}`);
        const ok = db.prepare('PRAGMA quick_check').get() as any;
        const verdict = ok ? String(Object.values(ok)[0]) : '';
        if (verdict !== 'ok') throw new Error(`quick_check: ${verdict}`);
      }
      db.exec(SCHEMA);
      /* 删掉的行不留在文件里：凭证清理（redactSweep）改写 transcript 后整条重建，旧文字的页面清零（secure_delete）；
         FTS 倒排里的真删见 dropRows —— 索引里只有落盘后（脱敏后）的文本 */
      db.exec('PRAGMA secure_delete=ON');
      db.prepare("INSERT INTO meta(k, v) VALUES('schema', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(INDEX_SCHEMA_VERSION));
      return new SearchIndex(file, store);
    } catch (err) {
      /* 不经 store.close()：坏的 / 版本不对的库不落盘 */
      try { db.close(); } catch { /* 已关 */ }
      throw err;
    }
  }

  /** 关掉（加密模式下先落一次盘） */
  close(log?: (m: string) => void): void { this.store.close(log); }
  /** 不落盘关掉（要整库重建） */
  discard(): void { this.store.discard(); }

  /** 库文件还在不在（被人删了 → 调用方关掉重开 = 重建；加密模式下还没落过盘的不算） */
  fileMissing(): boolean {
    return this.store.fileMissing();
  }

  /** 用量表 `[from, to)` 里的行（usageStore.readUsageRows） */
  usageRows(o: { from?: number; to?: number } = {}): UsageRow[] {
    return readUsageRows(this.db, o);
  }

  /** 上次调用之后写过的用量行（最新的值）—— worker 推给主进程的增量 */
  drainUsage(): UsageRow[] {
    if (!this.usageTouched.size) return [];
    const keys = [...this.usageTouched.values()];
    this.usageTouched.clear();
    const q = this.db.prepare('SELECT device, session, msg_id, ts, engine, model, credits, usd, ctx_pct, ctx_delta, rev FROM usage WHERE session = ? AND msg_id = ?');
    const out: UsageRow[] = [];
    for (const [s, m] of keys) { const r = q.get(s, m); if (r) out.push(usageRowOf(r)); }
    return out;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
      throw err;
    }
  }

  private sessRow(session: string): SessRow | null {
    const r = this.db.prepare('SELECT t_size, t_mtime, off, last_id, last_len, last_hash, p_hash, seen, rows FROM sess WHERE session = ?').get(session) as any;
    if (!r) return null;
    return { t_size: Number(r.t_size), t_mtime: Number(r.t_mtime), off: Number(r.off), last_id: String(r.last_id), last_len: Number(r.last_len), last_hash: String(r.last_hash), p_hash: String(r.p_hash), seen: String(r.seen), rows: Number(r.rows) };
  }

  /** 已经建过索引的会话 id */
  sessions(): string[] {
    return (this.db.prepare('SELECT session FROM sess').all() as any[]).map((r) => String(r.session));
  }

  private dropRows(session: string): void {
    const has = this.db.prepare('SELECT 1 FROM msg WHERE session = ? LIMIT 1').get(session);
    if (!has) return;
    /* FTS5 secure-delete：删的时候把词条从倒排里真删掉（默认只记墓碑，旧文字的片段会一直留在库里）。
       只在真要删时打开 —— 一直开着首次全量要慢七成（实测 50 MB：37 s 对 22 s） */
    this.db.exec("INSERT INTO doc(doc, rank) VALUES('secure-delete', 1)");
    try {
      this.db.prepare('DELETE FROM doc WHERE rowid IN (SELECT id FROM msg WHERE session = ?)').run(session);
      this.db.prepare('DELETE FROM msg WHERE session = ?').run(session);
    } finally {
      this.db.exec("INSERT INTO doc(doc, rank) VALUES('secure-delete', 0)");
    }
  }

  /** 这条会话的索引整条删掉（会话删了 / 看不见了） */
  remove(session: string): void {
    this.tx(() => {
      this.dropRows(session);
      this.db.prepare('DELETE FROM sess WHERE session = ?').run(session);
    });
  }

  /**
   * 这条会话（transcript 在 `file`）跟上盘上的样子。一次最多读 `maxBytes`（默认不限）—— 还没读完 `more: true`。
   * 判据见文件头：只追加 → 读新增行；其余变化 → 整条重建。
   */
  syncSession(session: string, file: string, opts?: { maxBytes?: number; now?: number }): SessionSync {
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch {
      if (this.sessRow(session)) { this.remove(session); return { kind: 'removed', bytes: 0, rows: 0, more: false }; }
      return { kind: 'unchanged', bytes: 0, rows: 0, more: false };
    }
    const size = st.size;
    const mtime = Math.floor(st.mtimeMs);
    const row = this.sessRow(session);
    if (row && row.t_size === size && row.t_mtime === mtime && row.off <= size) {
      return { kind: 'unchanged', bytes: 0, rows: 0, more: false };
    }
    let fd: number;
    try { fd = fs.openSync(file, 'r'); } catch { return { kind: 'unchanged', bytes: 0, rows: 0, more: false }; }
    try {
      /* 能不能接着读：文件没变短；读完了的（off 到过上次的 t_size）还要求这次确实变长了 —— 等长但改过 = 整份重写过；
         而且已读的前缀 [0, off) 一个字节都没变（整段重算指纹对比）。上一片读完之后文件根本没动过（首次全量分片读到一半）就不用再对 */
      let rebuild = !row;
      if (row) {
        /* t_mtime ≥ 0 = 上次读完了（读到一半的记 -1） */
        const completed = row.t_mtime >= 0;
        if (size < row.off) rebuild = true;
        else if (completed && size <= row.t_size) rebuild = true;
        else if (row.off > 0 && !(row.seen && row.seen === statSig(st)) && !this.prefixMatches(fd, row)) rebuild = true;
      }
      const start = rebuild ? 0 : row!.off;
      const limit = opts?.maxBytes && opts.maxBytes > 0 ? opts.maxBytes : Infinity;
      const chunk = readCompleteLines(fd, start, size, limit);
      const pHash = extendPrefixHash(rebuild || !row ? PREFIX_HASH_EMPTY : (row.p_hash || PREFIX_HASH_EMPTY), chunk.raw);
      const docs: IndexDoc[] = [];
      const usage: Array<Omit<UsageRow, 'session'>> = [];
      let lastLine: Buffer | null = null;
      let lastId = '';
      for (const lineBuf of chunk.lines) {
        lastLine = lineBuf;
        const line = lineBuf.toString('utf-8');
        const d = docFromLine(line);
        if (d) docs.push(d);
        const u = usageFromLine(line);
        if (u) usage.push(u);
        lastId = idOfLine(line) || lastId;
      }
      const end = start + chunk.bytes;
      /* 读到了文件末尾（剩下的最多是一行没写完的半行，等它写完、文件变长了再读） */
      const done = chunk.reachedEnd;
      const now = opts?.now ?? Date.now();
      this.tx(() => {
        if (rebuild) this.dropRows(session);
        const insMsg = this.db.prepare('INSERT INTO msg(session, msg_id, anchor, role, ts) VALUES(?, ?, ?, ?, ?)');
        const insDoc = this.db.prepare('INSERT INTO doc(rowid, body, tool, output) VALUES(?, ?, ?, ?)');
        for (const d of docs) {
          const r = insMsg.run(session, d.msgId, d.anchor, d.role, d.ts);
          insDoc.run(Number(r.lastInsertRowid), d.body, d.tool, d.output);
        }
        if (usage.length) {
          /* 已有的那一行：数字换成最新的（补记覆盖），时间留第一次的；知道是哪台跑的就记上 */
          const insUsage = this.db.prepare(`INSERT INTO usage(device, session, msg_id, ts, engine, model, credits, usd, ctx_pct, ctx_delta, rev)
            VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session, msg_id) DO UPDATE SET
            device = CASE WHEN excluded.device != '' THEN excluded.device ELSE usage.device END,
            engine = excluded.engine, model = excluded.model, credits = excluded.credits, usd = excluded.usd,
            ctx_pct = excluded.ctx_pct, ctx_delta = excluded.ctx_delta, rev = excluded.rev`);
          for (const u of usage) {
            insUsage.run(u.device, session, u.msgId, u.ts, u.engine, u.model, u.credits, u.usd, u.ctxPct, u.ctxDelta, u.rev ?? u.ts);
            this.usageTouched.set(`${session}
${u.msgId}`, [session, u.msgId]);
          }
        }
        const prevRows = rebuild || !row ? 0 : row.rows;
        const keepTail = !lastLine && !rebuild && row;
        this.db.prepare(`INSERT INTO sess(session, t_size, t_mtime, off, last_id, last_len, last_hash, p_hash, seen, rows, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session) DO UPDATE SET t_size = excluded.t_size, t_mtime = excluded.t_mtime,
          off = excluded.off, last_id = excluded.last_id, last_len = excluded.last_len, last_hash = excluded.last_hash,
          p_hash = excluded.p_hash, seen = excluded.seen, rows = excluded.rows, updated_at = excluded.updated_at`).run(
          session,
          /* 没读完：t_size 记成已读到的位置（≠ 文件大小），下一次就会接着读 */
          done ? size : end,
          done ? mtime : -1,
          end,
          keepTail ? row!.last_id : lastId,
          keepTail ? row!.last_len : (lastLine ? lastLine.length + 1 : 0),
          keepTail ? row!.last_hash : (lastLine ? sha1(lastLine) : ''),
          pHash,
          statSig(st),
          prevRows + docs.length,
          now,
        );
      });
      return { kind: rebuild ? 'rebuilt' : 'appended', bytes: chunk.bytes, rows: docs.length, more: !done };
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  /** 已读前缀 [0, off) 整段重算指纹，和记下的对得上吗（前面任何一个字节被改过都对不上） */
  private prefixMatches(fd: number, row: SessRow): boolean {
    if (!row.p_hash) return false;
    const CHUNK = 1 << 20;
    const buf = Buffer.alloc(Math.min(CHUNK, row.off));
    let h = PREFIX_HASH_EMPTY;
    let pos = 0;
    try {
      while (pos < row.off) {
        const want = Math.min(buf.length, row.off - pos);
        const got = fs.readSync(fd, buf, 0, want, pos);
        if (got <= 0) return false;
        h = extendPrefixHash(h, buf.subarray(0, got));
        pos += got;
      }
    } catch { return false; }
    return h === row.p_hash;
  }

  stats(): IndexStats {
    const s = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(rows), 0) AS r, COALESCE(SUM(off), 0) AS b FROM sess').get() as any;
    return { sessions: Number(s.n), rows: Number(s.r), bytes: Number(s.b) };
  }

  /** 按时间倒序找；结果里每条带片段和高亮位置 */
  search(opts: SearchOptions): SearchResult {
    const t0 = Date.now();
    const terms = parseQuery(opts.query);
    if (!terms.all.length) return { hits: [], more: false, tookMs: 0 };
    const limit = Math.max(1, Math.min(SEARCH_PAGE_MAX, Math.floor(Number(opts.limit) || SEARCH_PAGE_MAX)));
    const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (terms.fts.length) {
      where.push('doc MATCH ?');
      args.push(terms.fts.map(ftsPhrase).join(' AND '));
    }
    for (const w of terms.like) {
      const p = likePattern(w);
      where.push("(d.body LIKE ? ESCAPE '\\' OR d.tool LIKE ? ESCAPE '\\' OR d.output LIKE ? ESCAPE '\\')");
      args.push(p, p, p);
    }
    if (opts.sessions) {
      where.push('m.session IN (SELECT value FROM json_each(?))');
      args.push(JSON.stringify(opts.sessions));
    }
    if (Number.isFinite(Number(opts.since)) && opts.since !== undefined) { where.push('m.ts >= ?'); args.push(Math.floor(Number(opts.since))); }
    if (Number.isFinite(Number(opts.until)) && opts.until !== undefined) { where.push('m.ts <= ?'); args.push(Math.floor(Number(opts.until))); }
    const sql = `SELECT m.session, m.msg_id, m.anchor, m.role, m.ts, d.body, d.tool, d.output
      FROM doc d JOIN msg m ON m.id = d.rowid
      WHERE ${where.join(' AND ')}
      ORDER BY m.ts DESC, m.id DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...args, limit + 1, offset) as any[];
    const more = rows.length > limit;
    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    for (const r of rows.slice(0, limit)) {
      /* 同一条用户消息重发过（盘上两行同 id）：只出一次 */
      const key = `${r.session}\u0000${r.msg_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const fields: Array<['body' | 'tool' | 'output', string]> = [['body', String(r.body || '')], ['tool', String(r.tool || '')], ['output', String(r.output || '')]];
      let field: SearchHit['field'] = 'body';
      let snip: Snippet | null = null;
      for (const [name, text] of fields) {
        snip = makeSnippet(text, terms.all);
        if (snip) { field = name; break; }
      }
      if (!snip) snip = { text: String(r.body || r.tool || r.output || '').replace(/\s+/g, ' ').slice(0, SNIP_LEN), ranges: [] };
      hits.push({
        sessionId: String(r.session),
        messageId: String(r.msg_id),
        anchorId: String(r.anchor),
        role: String(r.role),
        ts: Number(r.ts),
        field,
        snippet: snip.text,
        ranges: snip.ranges,
      });
    }
    return { hits, more, tookMs: Date.now() - t0 };
  }
}

/** 删掉库文件（连同 WAL / SHM）。删不掉（Windows 上被占着）就算了 */
export function removeDbFiles(file: string): void {
  if (file === ':memory:') return;
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
    try { fs.rmSync(f, { force: true }); } catch { /* 被占着 */ }
  }
}

function idOfLine(line: string): string {
  /* 只要 id：坏行（写到一半）也可能有 —— 先整行解析，失败就当没有 */
  try { const m = JSON.parse(line); return typeof m?.id === 'string' ? m.id : ''; } catch { return ''; }
}

/**
 * 从 `start` 起读完整的行（到最后一个 `\n` 为止），最多约 `limit` 字节 —— 一行比 limit 还长就把这一行读完。
 * 末尾没写完的半行不读；`reachedEnd` = 这次读到了文件末尾。返回的每一行不含换行（`\r\n` 的 `\r` 也去掉）。
 */
function readCompleteLines(fd: number, start: number, size: number, limit: number): { lines: Buffer[]; bytes: number; raw: Buffer; reachedEnd: boolean } {
  const remaining = size - start;
  if (remaining <= 0) return { lines: [], bytes: 0, raw: Buffer.alloc(0), reachedEnd: true };
  let want = Math.min(remaining, Number.isFinite(limit) ? limit : remaining);
  for (;;) {
    const buf = Buffer.alloc(want);
    const got = fs.readSync(fd, buf, 0, want, start);
    const data = buf.subarray(0, got);
    const nl = data.lastIndexOf(0x0a);
    if (nl < 0) {
      if (want >= remaining) return { lines: [], bytes: 0, raw: Buffer.alloc(0), reachedEnd: true };
      want = Math.min(remaining, want * 2);
      continue;
    }
    const lines: Buffer[] = [];
    let at = 0;
    while (at <= nl) {
      const e = data.indexOf(0x0a, at);
      let line = data.subarray(at, e);
      if (line.length && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      if (line.length) lines.push(line);
      at = e + 1;
    }
    return { lines, bytes: nl + 1, raw: data.subarray(0, nl + 1), reachedEnd: want >= remaining };
  }
}
