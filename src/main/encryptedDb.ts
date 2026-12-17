/**
 * **本机两个 SQLite 库落盘加密**（`~/.kirolex/index.db`、`~/.kirolex/sync-<hash>.db`；2026-12-17「只管 KiroLex 自己的文件和数据库加没加密」）。
 *
 * `node:sqlite` 不支持 SQLCipher，所以整库在内存里跑：
 *   · 打开：读文件 → AES-256-GCM 解密 → 新建 `:memory:` 库 `deserialize` → 照常用；
 *   · 落盘：`serialize()` 整库字节 → 加密 → 原子写（临时文件 → fsync → rename）。什么时候落盘由调用方定
 *     （sync 库每次提交后；index.db 在 worker 里防抖 + 退出前，见 searchIndexWorker.ts）。
 *   · 磁盘格式：`KLXDBENC`（8 字节魔数）+ 版本（1 字节）+ nonce（12 字节）+ 密文 + GCM tag（16 字节）；头整个当 AAD。
 *     明文 SQLite 文件以 `SQLite format 3\0` 开头 —— 两者一眼区分（`dbFileKind`）。
 *   · 密钥：32 字节随机数，Electron safeStorage 加密后存 `~/.kirolex/db-encryption-key.bin`（`loadDbKey`）——
 *     和 S3 加密的主密钥（s3-encryption-key.bin）是两把独立的钥匙，互不派生。safeStorage 不可用 → 不加密，照旧明文。
 *   · 解不开（密钥丢了 / 文件坏了 / 不是认得的格式）：坏文件改名留底（`<文件>.corrupt-<时间>`），抛 `DbUnreadableError` ——
 *     index.db 的调用方当空库重建，sync 库的调用方走「打不开」那条路（这一轮不同步对话，下一轮是一份新的）。
 *   · 迁移：有密钥、盘上是明文库 → 读进来 → 写加密的临时文件 → 读回来校验能解开 → 换掉原文件 → 删 -wal / -shm。
 *     任何一步失败：明文原样留着、这次照旧用明文，下次启动再试（记日志）。
 *
 * **index.db / sync 库只经这里打开**（tests/dbEncryption.test.ts 钉住：别处不许直接 `new DatabaseSync` 这两个文件）。
 * 不 import electron；safeStorage 作为参数传进来（测试用假的）。
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { DatabaseSync } from 'node:sqlite';
import { safeStoreUsable, type SafeStore } from './s3EncryptionKey.ts';

export const DB_KEY_FILE = 'db-encryption-key.bin';
export const DB_MAGIC = Buffer.from('KLXDBENC', 'latin1');
export const DB_FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = DB_MAGIC.length + 1 + NONCE_BYTES;
const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');

export class DbUnreadableError extends Error {
  /** 坏文件改名之后的路径（留底） */
  readonly movedTo: string;
  constructor(message: string, movedTo: string) { super(message); this.name = 'DbUnreadableError'; this.movedTo = movedTo; }
}

function sqliteModule(): typeof import('node:sqlite') {
  const get = (process as any).getBuiltinModule as ((id: string) => any) | undefined;
  const m = get?.('node:sqlite');
  if (!m?.DatabaseSync) throw new Error('node:sqlite is not available in this runtime');
  return m;
}

/* ───────────────────────── 格式 ───────────────────────── */

/** 加密成 [头, 密文, tag] 三段 —— 写盘时分段写，不再拼成一整块（100 MB 级的库少一份拷贝） */
export function encryptDbParts(plain: Uint8Array, key: Buffer): Buffer[] {
  if (key.length !== 32) throw new Error('db key must be 32 bytes');
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const header = Buffer.concat([DB_MAGIC, Buffer.from([DB_FORMAT_VERSION]), nonce]);
  const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(header);
  const body = c.update(plain);
  const fin = c.final();
  return fin.length ? [header, body, fin, c.getAuthTag()] : [header, body, c.getAuthTag()];
}

export function encryptDbBytes(plain: Uint8Array, key: Buffer): Buffer {
  return Buffer.concat(encryptDbParts(plain, key));
}

/** 解不开（错密钥 / 截断 / 被改过 / 不是这个格式）都抛 */
export function decryptDbBytes(buf: Buffer, key: Buffer): Buffer {
  if (buf.length < HEADER_BYTES + TAG_BYTES || !buf.subarray(0, DB_MAGIC.length).equals(DB_MAGIC)) throw new Error('not an encrypted KiroLex database');
  const version = buf[DB_MAGIC.length];
  if (version !== DB_FORMAT_VERSION) throw new Error(`unknown encrypted database version ${version}`);
  const header = buf.subarray(0, HEADER_BYTES);
  const nonce = header.subarray(DB_MAGIC.length + 1);
  const tag = buf.subarray(buf.length - TAG_BYTES);
  const d = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(header);
  d.setAuthTag(tag);
  const body = d.update(buf.subarray(HEADER_BYTES, buf.length - TAG_BYTES));
  const fin = d.final();
  return fin.length ? Buffer.concat([body, fin]) : body;
}

export type DbFileKind = 'missing' | 'empty' | 'encrypted' | 'plain' | 'unknown';

export function dbFileKind(file: string): DbFileKind {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch { return 'missing'; }
  try {
    const head = Buffer.alloc(16);
    const n = fs.readSync(fd, head, 0, 16, 0);
    if (n === 0) return 'empty';
    if (n >= DB_MAGIC.length && head.subarray(0, DB_MAGIC.length).equals(DB_MAGIC)) return 'encrypted';
    if (n === 16 && head.equals(SQLITE_MAGIC)) return 'plain';
    return 'unknown';
  } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/* ───────────────────────── 原子写 ───────────────────────── */

/** 写盘用到的几个调用（测试里换成会在中途失败的） */
export interface FsOps {
  openSync: typeof fs.openSync;
  writeSync: (fd: number, buf: Buffer, off: number, len: number) => number;
  fsyncSync: typeof fs.fsyncSync;
  closeSync: typeof fs.closeSync;
  renameSync: typeof fs.renameSync;
}
const realOps: FsOps = {
  openSync: fs.openSync,
  writeSync: (fd, buf, off, len) => fs.writeSync(fd, buf, off, len),
  fsyncSync: fs.fsyncSync,
  closeSync: fs.closeSync,
  renameSync: fs.renameSync,
};

const tmpName = (file: string): string => `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

/** 写临时文件 → fsync → rename 到 `file`。中途失败：临时文件删掉、原文件不动，原样抛出。 */
export function atomicWriteSync(file: string, data: Buffer | Buffer[], ops: FsOps = realOps): void {
  const tmp = tmpName(file);
  let fd = -1;
  try {
    fd = ops.openSync(tmp, 'w', 0o600);
    for (const part of Array.isArray(data) ? data : [data]) {
      let off = 0;
      while (off < part.length) off += ops.writeSync(fd, part, off, part.length - off);
    }
    ops.fsyncSync(fd);
    ops.closeSync(fd);
    fd = -1;
    ops.renameSync(tmp, file);
  } catch (err) {
    if (fd >= 0) { try { ops.closeSync(fd); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  syncDir(path.dirname(file));
}

/** 同上，写和 fsync 不占调用线程（worker 里用：落盘的时候还能接查询） */
export async function atomicWrite(file: string, data: Buffer | Buffer[]): Promise<void> {
  const tmp = tmpName(file);
  let h: fs.promises.FileHandle | null = null;
  try {
    h = await fs.promises.open(tmp, 'w', 0o600);
    for (const part of Array.isArray(data) ? data : [data]) await h.writeFile(part);
    await h.sync();
    await h.close();
    h = null;
    await fs.promises.rename(tmp, file);
  } catch (err) {
    if (h) { try { await h.close(); } catch { /* ignore */ } }
    try { await fs.promises.rm(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
  syncDir(path.dirname(file));
}

/** POSIX 上 rename 之后 fsync 目录（Windows 打不开目录，跳过） */
function syncDir(dir: string): void {
  if (process.platform === 'win32') return;
  try { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch { /* 尽力而为 */ }
}

/** -wal / -shm（明文库的附属文件） */
export function removeSidecars(file: string): void {
  for (const ext of ['-wal', '-shm', '-journal']) { try { fs.rmSync(file + ext, { force: true }); } catch { /* ignore */ } }
}

/** 坏文件改名留底：`<文件>.corrupt-<时间>`（-wal / -shm 一起）。返回新名字 */
export function moveAside(file: string, now: number = Date.now()): string {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const to = `${file}.corrupt-${stamp}`;
  try { fs.renameSync(file, to); } catch { /* 已经不在了 */ }
  for (const ext of ['-wal', '-shm']) { try { if (fs.existsSync(file + ext)) fs.renameSync(file + ext, to + ext); } catch { /* ignore */ } }
  return to;
}

/* ───────────────────────── 密钥 ───────────────────────── */

export interface DbKeyState {
  /** null = 不加密（照旧明文） */
  key: Buffer | null;
  /** 不加密的原因：'safe-storage-unavailable' | 'key-error: …'；有钥匙时是 '' */
  reason: string;
}

/**
 * 取（没有就生成）数据库密钥。safeStorage 不可用 → `{ key: null }`，不生成、不落盘。
 * 钥匙文件解不开（钥匙串被重置 / 换了系统账户）：旧钥匙文件改名留底、换一把新的 —— 旧的加密库随之解不开，按「解不开」处理。
 */
export function loadDbKey(home: string, safe: SafeStore, log?: (m: string) => void): DbKeyState {
  if (!safeStoreUsable(safe)) return { key: null, reason: 'safe-storage-unavailable' };
  const file = path.join(home, DB_KEY_FILE);
  try {
    if (fs.existsSync(file)) {
      try {
        const key = Buffer.from(safe.decryptString(fs.readFileSync(file)), 'base64');
        if (key.length === 32) return { key, reason: '' };
        throw new Error('bad key length');
      } catch (err: any) {
        const to = moveAside(file);
        log?.(`数据库密钥解不开（${String(err?.message || err).split('\n')[0]}），旧的留底在 ${path.basename(to)}，换一把新的`);
      }
    }
    const key = crypto.randomBytes(32);
    fs.mkdirSync(home, { recursive: true });
    atomicWriteSync(file, safe.encryptString(key.toString('base64')));
    return { key, reason: '' };
  } catch (err: any) {
    return { key: null, reason: `key-error: ${String(err?.message || err).split('\n')[0]}` };
  }
}

/* ───────────────────────── 库 ───────────────────────── */

/** 读明文库时这些报错 = 库本身坏了（不是被占着 / 没权限） */
const PLAIN_CORRUPT_RE = /corrupt|malformed|not a database|disk image|quick_check/i;

/** 迁移前读明文库：检查完整（quick_check）、并回 WAL、退出 WAL 模式、整库 serialize。库坏了按 PLAIN_CORRUPT_RE 认得出的错抛 */
function readPlainForMigration(file: string): Buffer {
  const { DatabaseSync: Db } = sqliteModule();
  const plain = new Db(file);
  try {
    const ok = plain.prepare('PRAGMA quick_check').get() as any;
    const verdict = ok ? String(Object.values(ok)[0]) : '';
    if (verdict !== 'ok') throw new Error(`quick_check: ${verdict}`);
    /* 先把 WAL 并回主文件、退出 WAL 模式：serialize 拿到的就是完整的库，而且内存库装不了 WAL 模式的映像
       （文件头第 18、19 字节 = 2 时 deserialize 报 "unable to open database file"） */
    try { plain.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* 不是 WAL */ }
    try { plain.exec('PRAGMA journal_mode=DELETE'); } catch { /* 换不了就改下面的头 */ }
    const bytes = Buffer.from(plain.serialize());
    if (bytes.length > 19 && bytes[18] === 2) { bytes[18] = 1; bytes[19] = 1; }
    return bytes;
  } finally { try { plain.close(); } catch { /* ignore */ } }
}

export interface PersistedDbOptions {
  /** null / 不给 = 明文文件（和以前一样，sqlite 自己写盘） */
  key?: Buffer | null;
  log?: (m: string) => void;
  now?: () => number;
}

export interface DbStoreStatus {
  encrypted: boolean;
  /** 盘上文件的大小（还没落过盘 = 0） */
  bytes: number;
  /** 最后一次落盘（加密模式下）/ 文件最后修改（明文）的时间；0 = 没有 */
  lastFlushAt: number;
}

export class PersistedDb {
  readonly file: string;
  readonly db: DatabaseSync;
  /** 盘上是加密格式（整库在内存里，靠 flush 落盘） */
  readonly encrypted: boolean;
  private readonly key: Buffer | null;
  private readonly now: () => number;
  private flushedChanges = 0;
  private everFlushed: boolean;
  private lastFlush = 0;
  private flushing: Promise<void> | null = null;
  private closed = false;

  private constructor(file: string, db: DatabaseSync, key: Buffer | null, everFlushed: boolean, now: () => number) {
    this.file = file;
    this.db = db;
    this.key = key;
    this.encrypted = !!key;
    this.everFlushed = everFlushed;
    this.now = now;
    this.flushedChanges = this.changes();
    if (everFlushed) { try { this.lastFlush = Math.floor(fs.statSync(file).mtimeMs); } catch { /* ignore */ } }
  }

  /**
   * 打开 `file`。`:memory:` = 纯内存（测试）。解不开 → 坏文件改名留底，抛 `DbUnreadableError`。
   */
  static open(file: string, opts: PersistedDbOptions = {}): PersistedDb {
    const { DatabaseSync: Db } = sqliteModule();
    const now = opts.now ?? Date.now;
    const key = file === ':memory:' ? null : opts.key ?? null;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const kind = file === ':memory:' ? 'missing' : dbFileKind(file);
    if (kind === 'unknown' || (kind === 'encrypted' && !key)) {
      const to = moveAside(file, now());
      throw new DbUnreadableError(kind === 'encrypted' ? 'encrypted database but no key on this computer' : 'not a database file', to);
    }
    if (!key) {
      /* 明文：和以前一样直接开文件 */
      const db = new Db(file);
      return new PersistedDb(file, db, null, kind !== 'missing', now);
    }
    if (kind === 'encrypted') {
      let bytes: Buffer;
      try { bytes = decryptDbBytes(fs.readFileSync(file), key); } catch (err: any) {
        const to = moveAside(file, now());
        throw new DbUnreadableError(`cannot decrypt: ${String(err?.message || err)}`, to);
      }
      const db = new Db(':memory:');
      try { db.deserialize(bytes); } catch (err: any) {
        try { db.close(); } catch { /* ignore */ }
        const to = moveAside(file, now());
        throw new DbUnreadableError(`decrypted bytes are not a database: ${String(err?.message || err)}`, to);
      }
      return new PersistedDb(file, db, key, true, now);
    }
    if (kind === 'plain') {
      const migrated = PersistedDb.migratePlain(file, key, opts.log, now);
      if (migrated) return migrated;
      /* 迁移失败：这次照旧用明文，下次再试 */
      return new PersistedDb(file, new Db(file), null, true, now);
    }
    /* missing / empty：新的空库，第一次 flush 才落盘 */
    if (kind === 'empty') { try { fs.rmSync(file, { force: true }); } catch { /* ignore */ } }
    return new PersistedDb(file, new Db(':memory:'), key, false, now);
  }

  /**
   * 明文库 → 加密：读入 → 写加密临时文件 → 读回来校验 → 换掉原文件 → 删 -wal / -shm。
   * 分两种失败：
   *   · **原库坏了**（读的时候报 corrupt / malformed / not a database，或 quick_check 不过）→ 改名留底、抛 `DbUnreadableError`
   *     （索引当空库重建，同步库这一轮不同步）—— 不能留着它下次接着打不开，也不能被当成「打不开」直接删掉；
   *   · **写加密文件失败**（盘满 / 权限 / 校验不过 / 被占着）→ 返回 null：明文原样留着、这次照旧用明文，下次启动再试。
   */
  private static migratePlain(file: string, key: Buffer, log: ((m: string) => void) | undefined, now: () => number): PersistedDb | null {
    const { DatabaseSync: Db } = sqliteModule();
    let bytes: Buffer;
    try {
      bytes = readPlainForMigration(file);
    } catch (err: any) {
      const why = String(err?.message || err).split('\n')[0];
      if (!PLAIN_CORRUPT_RE.test(why)) {
        log?.(`${path.basename(file)} 加密迁移失败（读不了原库），这次照旧用明文、下次再试：${why}`);
        return null;
      }
      const to = moveAside(file, now());
      log?.(`${path.basename(file)} 是坏的明文库（${why}），改名留底在 ${path.basename(to)}`);
      throw new DbUnreadableError(`plain database is corrupt: ${why}`, to);
    }
    try {
      const want = crypto.createHash('sha256').update(bytes).digest();
      const tmp = `${file}.migrating`;
      atomicWriteSync(tmp, encryptDbParts(bytes, key));
      try {
        /* 校验：盘上那份读回来解得开、而且解出来和原库一个字节不差 */
        const got = crypto.createHash('sha256').update(decryptDbBytes(fs.readFileSync(tmp), key)).digest();
        if (!got.equals(want)) throw new Error('verify: decrypted bytes differ');
        fs.renameSync(tmp, file);
      } catch (err) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
        throw err;
      }
      removeSidecars(file);
    } catch (err: any) {
      log?.(`${path.basename(file)} 加密迁移失败（写加密文件），这次照旧用明文、下次再试：${String(err?.message || err).split('\n')[0]}`);
      return null;
    }
    log?.(`${path.basename(file)} 已迁移成加密格式（${(bytes.length / 1e6).toFixed(1)} MB）`);
    const db = new Db(':memory:');
    db.deserialize(bytes);
    return new PersistedDb(file, db, key, true, now);
  }

  /** 连接上累计改了多少行（`total_changes()`）—— 和上次落盘时一样 = 没改过 */
  private changes(): number {
    try { return Number((this.db.prepare('SELECT total_changes() AS n').get() as any)?.n) || 0; } catch { return 0; }
  }

  /** 上次落盘之后改过（只对加密模式有意义；明文由 sqlite 自己写） */
  get dirty(): boolean { return this.encrypted && !this.closed && (this.changes() !== this.flushedChanges || !this.everFlushed); }

  /** 被人删掉了（落过盘、现在不在了）—— 调用方据此重建 */
  fileMissing(): boolean {
    if (this.file === ':memory:') return false;
    if (this.encrypted && !this.everFlushed) return false;
    return !fs.existsSync(this.file);
  }

  private snapshot(): { data: Buffer[]; changes: number } {
    const changes = this.changes();
    return { data: encryptDbParts(this.db.serialize(), this.key!), changes };
  }

  /** 同步落盘（sync 库每次提交后；退出前）。没改过就不写。失败抛出（盘上旧文件不动） */
  flushSync(ops?: FsOps): boolean {
    if (!this.dirty) return false;
    const s = this.snapshot();
    atomicWriteSync(this.file, s.data, ops);
    this.flushedChanges = s.changes;
    this.everFlushed = true;
    this.lastFlush = this.now();
    return true;
  }

  /** serialize + 加密在调用线程，写盘和 fsync 异步（worker 里用）。同一时间只有一次在写 */
  async flush(): Promise<boolean> {
    if (this.flushing) await this.flushing.catch(() => {});
    if (!this.dirty) return false;
    const s = this.snapshot();
    const p = atomicWrite(this.file, s.data);
    this.flushing = p;
    try { await p; } finally { if (this.flushing === p) this.flushing = null; }
    this.flushedChanges = s.changes;
    this.everFlushed = true;
    this.lastFlush = this.now();
    return true;
  }

  /** 等正在写的那次写完 */
  async settled(): Promise<void> { if (this.flushing) await this.flushing.catch(() => {}); }

  status(): DbStoreStatus {
    let bytes = 0;
    let mtime = 0;
    if (this.file !== ':memory:') { try { const st = fs.statSync(this.file); bytes = st.size; mtime = Math.floor(st.mtimeMs); } catch { /* 还没落盘 */ } }
    return { encrypted: this.encrypted, bytes, lastFlushAt: this.encrypted ? (this.lastFlush || mtime) : mtime };
  }

  /** 不落盘直接关（库坏了、要整库重建时） */
  discard(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* 已关 */ }
  }

  /** 关掉：加密模式下先落一次盘（失败记日志不抛） */
  close(log?: (m: string) => void): void {
    if (this.closed) return;
    try { this.flushSync(); } catch (err: any) { log?.(`${path.basename(this.file)} 关闭前落盘失败：${String(err?.message || err)}`); }
    this.closed = true;
    try { this.db.close(); } catch { /* 已关 */ }
  }
}

/** 盘上一个库文件的样子（设置 → 🔒 安全，只读，不打开库）：格式、大小、最后修改（加密格式 = 最后落盘） */
export function describeDbFile(file: string): { kind: DbFileKind; bytes: number; lastFlushAt: number } {
  const kind = dbFileKind(file);
  let bytes = 0;
  let lastFlushAt = 0;
  try {
    const st = fs.statSync(file);
    bytes = st.size;
    lastFlushAt = Math.floor(st.mtimeMs);
    /* 明文库的新内容可能还在 -wal 里 */
    if (kind === 'plain') { try { const w = fs.statSync(`${file}-wal`); bytes += w.size; lastFlushAt = Math.max(lastFlushAt, Math.floor(w.mtimeMs)); } catch { /* 没有 */ } }
  } catch { /* 还没有 */ }
  return { kind, bytes, lastFlushAt };
}
