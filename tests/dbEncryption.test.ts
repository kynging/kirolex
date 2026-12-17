/**
 * 本机两个 SQLite 库落盘加密（src/main/encryptedDb.ts；index.db 经 searchIndex.ts / searchIndexWorker.ts，sync 库经 syncDb.ts）。
 * 2026-12-17：「KiroLex 不管磁盘加不加密，只管 KiroLex 自己的文件和数据库加没加密」—— 两个库加密，文件保持明文。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  DB_KEY_FILE, DB_MAGIC, DbUnreadableError, PersistedDb, atomicWriteSync, dbFileKind, decryptDbBytes, describeDbFile, encryptDbBytes, loadDbKey,
} from '../src/main/encryptedDb.ts';
import { SearchIndex } from '../src/main/searchIndex.ts';
import { IndexEngine } from '../src/main/searchIndexEngine.ts';
import { SearchIndexClient } from '../src/main/searchIndexClient.ts';
import { SyncDb, openSyncDb } from '../src/main/syncDb.ts';

const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', ...p), 'utf8');

let dir = '';
let sessionsDir = '';
const key = crypto.randomBytes(32);
const otherKey = crypto.randomBytes(32);

function write(id: string, msgs: Record<string, unknown>[]): void {
  const f = path.join(sessionsDir, id, 'transcript.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, msgs.map((m) => `${JSON.stringify(m)}\n`).join(''));
}
/** 弄坏一个明文 SQLite 库：前 100 字节的文件头留着（还认得出是 SQLite），后面的页写成乱码 */
function corruptPlain(file: string): void {
  for (const ext of ['-wal', '-shm']) fs.rmSync(file + ext, { force: true });
  const buf = fs.readFileSync(file);
  crypto.randomFillSync(buf, 100, buf.length - 100);
  fs.writeFileSync(file, buf);
}
const corruptCopies =(file: string) => fs.readdirSync(path.dirname(file)).filter((n) => n.startsWith(`${path.basename(file)}.corrupt-`) && !/-(wal|shm)$/.test(n));
/** 盘上那份解开、装进一个内存库（看「落盘的是什么」） */
function openDisk(file: string, k: Buffer = key): any {
  const db = new DatabaseSync(':memory:');
  db.deserialize(decryptDbBytes(fs.readFileSync(file), k));
  return db;
}
async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 15_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`等不到：${what}`);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-dbenc-'));
  sessionsDir = path.join(dir, 'sessions');
  write('s_a', [
    { id: 'a1', role: 'user', content: '会话甲的独特内容 apple', ts: 1000 },
    { id: 'a2', role: 'assistant', content: '回答', ts: 2000, turnUsage: { engine: 'kiro', credits: 1.5, model: 'opus' }, ranOn: 'devA' },
  ]);
  write('s_b', [{ id: 'b1', role: 'assistant', content: '会话乙的独特内容 banana', ts: 3000 }]);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('格式', () => {
  test('加密往返：serialize → 加密 → 解密 → deserialize 后查询结果一致', () => {
    const a = new DatabaseSync(':memory:');
    a.exec("CREATE TABLE t(x TEXT); CREATE VIRTUAL TABLE f USING fts5(b, tokenize='trigram');");
    a.prepare('INSERT INTO t VALUES (?)').run('一');
    a.prepare('INSERT INTO t VALUES (?)').run('二');
    a.prepare('INSERT INTO f(b) VALUES (?)').run('跨会话内容搜索');
    const enc = encryptDbBytes(a.serialize(), key);
    assert.ok(enc.subarray(0, DB_MAGIC.length).equals(DB_MAGIC));
    assert.equal(enc.includes(Buffer.from('跨会话内容搜索')), false, '密文里没有明文');
    const b = new DatabaseSync(':memory:');
    b.deserialize(decryptDbBytes(enc, key));
    const q = (db: any) => [db.prepare('SELECT x FROM t ORDER BY rowid').all().map((r: any) => r.x), db.prepare("SELECT b FROM f WHERE f MATCH '会话内'").all().map((r: any) => r.b)];
    assert.deepEqual(q(b), q(a));
    a.close(); b.close();
  });
  test('错密钥 / 截断 / 改过一个字节都解不开', () => {
    const enc = encryptDbBytes(Buffer.from('SQLite format 3\0 whatever'), key);
    assert.throws(() => decryptDbBytes(enc, otherKey));
    assert.throws(() => decryptDbBytes(enc.subarray(0, enc.length - 5), key));
    const bad = Buffer.from(enc); bad[30] ^= 1;
    assert.throws(() => decryptDbBytes(bad, key));
  });
  test('明文旧文件和加密文件能区分', () => {
    const plain = path.join(dir, 'p.db');
    const db = new DatabaseSync(plain); db.exec('CREATE TABLE t(x)'); db.close();
    assert.equal(dbFileKind(plain), 'plain');
    const enc = path.join(dir, 'e.db');
    fs.writeFileSync(enc, encryptDbBytes(Buffer.alloc(10), key));
    assert.equal(dbFileKind(enc), 'encrypted');
    assert.equal(dbFileKind(path.join(dir, 'none.db')), 'missing');
    fs.writeFileSync(path.join(dir, 'junk.db'), 'hello there, not a db');
    assert.equal(dbFileKind(path.join(dir, 'junk.db')), 'unknown');
  });
});

describe('原子写', () => {
  test('写到一半失败：旧文件一个字节不变，临时文件不留', () => {
    const file = path.join(dir, 'x.bin');
    fs.writeFileSync(file, 'OLD CONTENT');
    let calls = 0;
    const ops = {
      openSync: fs.openSync, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, renameSync: fs.renameSync,
      writeSync: (fd: number, buf: Buffer, off: number, len: number) => { if (++calls > 1) throw new Error('disk full'); return fs.writeSync(fd, buf, off, Math.min(len, 4)); },
    };
    assert.throws(() => atomicWriteSync(file, Buffer.from('NEW CONTENT THAT IS LONGER'), ops), /disk full/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'OLD CONTENT');
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
  });
  test('fsync / rename 失败同样不动旧文件', () => {
    const file = path.join(dir, 'y.bin');
    fs.writeFileSync(file, 'OLD');
    for (const which of ['fsyncSync', 'renameSync'] as const) {
      const ops: any = { openSync: fs.openSync, writeSync: (fd: number, b: Buffer, o: number, l: number) => fs.writeSync(fd, b, o, l), fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, renameSync: fs.renameSync };
      ops[which] = () => { throw new Error(`${which} failed`); };
      assert.throws(() => atomicWriteSync(file, Buffer.from('NEW'), ops));
      assert.equal(fs.readFileSync(file, 'utf8'), 'OLD');
    }
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
  });
  test('落盘失败：PersistedDb 盘上旧的那份不动，改动还在、下次再落', () => {
    const file = path.join(dir, 'z.db');
    const p = PersistedDb.open(file, { key });
    p.db.exec('CREATE TABLE t(x)');
    p.db.prepare('INSERT INTO t VALUES (1)').run();
    p.flushSync();
    const before = fs.readFileSync(file);
    p.db.prepare('INSERT INTO t VALUES (2)').run();
    const ops: any = { openSync: fs.openSync, writeSync: () => { throw new Error('EIO'); }, fsyncSync: fs.fsyncSync, closeSync: fs.closeSync, renameSync: fs.renameSync };
    assert.throws(() => p.flushSync(ops), /EIO/);
    assert.ok(fs.readFileSync(file).equals(before));
    assert.equal(p.dirty, true);
    p.flushSync();
    const d = openDisk(file);
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM t').get().n, 2);
    d.close(); p.close();
  });
});

describe('密钥', () => {
  const box = (available = true) => ({
    isEncryptionAvailable: () => available,
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => { const s = b.toString(); if (!s.startsWith('enc:')) throw new Error('bad cipher'); return s.slice(4); },
  });
  test('32 字节随机密钥，safeStorage 加密后存 db-encryption-key.bin；再取是同一把', () => {
    const a = loadDbKey(dir, box());
    assert.equal(a.key?.length, 32);
    assert.equal(a.reason, '');
    const raw = fs.readFileSync(path.join(dir, DB_KEY_FILE));
    assert.equal(raw.includes(a.key!), false, '钥匙文件里不是裸密钥');
    assert.ok(loadDbKey(dir, box()).key!.equals(a.key!));
    /* 和 S3 加密主密钥是两个文件 */
    assert.notEqual(DB_KEY_FILE, 's3-encryption-key.bin');
  });
  test('safeStorage 不可用：不加密、不生成钥匙文件，说明原因', () => {
    const r = loadDbKey(dir, box(false));
    assert.equal(r.key, null);
    assert.equal(r.reason, 'safe-storage-unavailable');
    assert.equal(fs.existsSync(path.join(dir, DB_KEY_FILE)), false);
  });
  test('钥匙文件解不开：旧的改名留底、换一把新的', () => {
    fs.writeFileSync(path.join(dir, DB_KEY_FILE), 'garbage');
    const logs: string[] = [];
    const r = loadDbKey(dir, box(), (m) => logs.push(m));
    assert.equal(r.key?.length, 32);
    assert.equal(corruptCopies(path.join(dir, DB_KEY_FILE)).length, 1);
    assert.equal(logs.length, 1);
  });
});

describe('index.db', () => {
  test('加密打开 → 建索引 → 关（落盘）→ 再开：查询结果一样，盘上是密文', () => {
    const file = path.join(dir, 'index.db');
    const a = SearchIndex.open(file, undefined, { key });
    a.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
    a.syncSession('s_b', path.join(sessionsDir, 's_b', 'transcript.jsonl'));
    const before = a.search({ query: '独特内容' }).hits.map((h) => h.messageId).sort();
    assert.equal(a.store.encrypted, true);
    a.close();
    assert.equal(dbFileKind(file), 'encrypted');
    assert.equal(fs.readFileSync(file).includes(Buffer.from('独特内容')), false);
    assert.equal(fs.existsSync(`${file}-wal`), false);
    const b = SearchIndex.open(file, undefined, { key });
    assert.deepEqual(b.search({ query: '独特内容' }).hits.map((h) => h.messageId).sort(), before);
    assert.deepEqual(b.usageRows().map((r) => [r.msgId, r.credits]), [['a2', 1.5]]);
    b.close();
  });
  for (const how of ['错密钥', '截断文件'] as const) {
    test(`${how} → 坏文件改名留底，当空库重建，不抛`, () => {
      const file = path.join(dir, 'index.db');
      const a = SearchIndex.open(file, undefined, { key });
      a.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
      a.close();
      if (how === '截断文件') fs.truncateSync(file, 40);
      const reasons: string[] = [];
      const b = SearchIndex.open(file, (r) => reasons.push(r), { key: how === '错密钥' ? otherKey : key });
      assert.equal(reasons.length, 1);
      assert.match(reasons[0], /corrupt-/);
      assert.equal(b.stats().sessions, 0, '空库');
      assert.equal(corruptCopies(file).length, 1, '坏文件留底');
      /* 能从 transcript 重建 */
      b.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
      assert.equal(b.search({ query: '独特内容' }).hits.length, 1);
      b.close();
    });
  }
  test('明文库迁移：数据都在，明文文件、-wal、-shm 都不在了（换成加密的同名文件）', () => {
    const file = path.join(dir, 'index.db');
    const a = SearchIndex.open(file);   // 明文（以前的样子）
    a.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
    assert.equal(fs.existsSync(`${file}-wal`), true, 'WAL 模式');
    /* 不关：模拟上次没正常退出，新内容还在 -wal 里 */
    const raw = new DatabaseSync(file);   // 迁移要能读到 WAL 里的内容
    raw.close();
    a.close();
    fs.writeFileSync(`${file}-shm`, Buffer.alloc(8));
    const logs: string[] = [];
    const b = SearchIndex.open(file, undefined, { key, log: (m) => logs.push(m) });
    assert.equal(dbFileKind(file), 'encrypted');
    assert.equal(fs.existsSync(`${file}-wal`), false);
    assert.equal(fs.existsSync(`${file}-shm`), false);
    assert.equal(b.search({ query: '独特内容' }).hits.length, 1);
    assert.ok(logs.some((l) => /已迁移成加密格式/.test(l)));
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('index.db')), ['index.db']);
    b.close();
  });
  test('迁移失败：明文原样留着、这次照旧用明文，记日志；下次再试', () => {
    const file = path.join(dir, 'index.db');
    const a = SearchIndex.open(file);
    a.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
    a.close();
    fs.mkdirSync(`${file}.migrating`);   // 临时文件的位置被占 → 写不进去
    const logs: string[] = [];
    const b = SearchIndex.open(file, undefined, { key, log: (m) => logs.push(m) });
    assert.equal(b.store.encrypted, false);
    assert.equal(dbFileKind(file), 'plain');
    assert.equal(b.search({ query: '独特内容' }).hits.length, 1);
    assert.ok(logs.some((l) => /加密迁移失败/.test(l)));
    b.close();
    fs.rmSync(`${file}.migrating`, { recursive: true });
    const c = SearchIndex.open(file, undefined, { key });
    assert.equal(c.store.encrypted, true);
    assert.equal(dbFileKind(file), 'encrypted');
    c.close();
  });
  test('还没落过盘不算「文件被删了」；落过盘之后被删 = 重建', () => {
    const file = path.join(dir, 'index.db');
    const a = SearchIndex.open(file, undefined, { key });
    assert.equal(a.fileMissing(), false);
    a.store.flushSync();
    fs.rmSync(file);
    assert.equal(a.fileMissing(), true);
    a.discard();
  });
  test('worker：加密的库建好、能查、用量推回主进程副本；关闭时落最后一次盘，再开数据还在', async () => {
    const file = path.join(dir, 'index.db');
    const workerFile = path.join(import.meta.dirname, '..', 'src', 'main', 'searchIndexWorker.ts');
    let resets = 0;
    const c = new SearchIndexClient({ dbFile: file, sessionsDir, workerFile, key, log: () => {}, onUsageReset: () => { resets++; } });
    c.setSessions(['s_a', 's_b']);
    c.start();
    assert.equal(c.mode, 'worker');
    await waitFor(() => c.progress().state === 'idle' && c.progress().sessions === 2, '建完');
    assert.equal((await c.search({ query: '独特内容' })).hits.length, 2);
    await waitFor(() => c.usageRows().length === 1, '用量副本');
    assert.deepEqual(c.usageRows({ from: 0, to: 5000 }).map((r) => [r.session, r.msgId, r.credits, r.device]), [['s_a', 'a2', 1.5, 'devA']]);
    assert.ok(resets >= 1);
    assert.equal(c.progress().store?.encrypted, true);
    const closing = c.close();
    assert.equal(c.closingInFlight, true);
    assert.strictEqual(c.close(), closing, '多次调用同一个 Promise');
    await closing;
    assert.equal(c.closingInFlight, false);
    assert.equal(dbFileKind(file), 'encrypted');
    const d = SearchIndex.open(file, undefined, { key });
    assert.equal(d.stats().sessions, 2);
    d.close();
  });
  test('损坏的明文旧库（文件头还在）：迁移时改名留底、当空库重建，不被直接删掉', () => {
    const file = path.join(dir, 'index.db');
    const a = SearchIndex.open(file);
    a.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
    a.close();
    corruptPlain(file);
    assert.equal(dbFileKind(file), 'plain', '文件头还是 SQLite');
    const reasons: string[] = [];
    const logs: string[] = [];
    const b = SearchIndex.open(file, (r) => reasons.push(r), { key, log: (m) => logs.push(m) });
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /corrupt-/);
    assert.ok(logs.some((l) => /坏的明文库/.test(l)));
    assert.equal(corruptCopies(file).length, 1, '坏的明文库留底');
    assert.equal(b.store.encrypted, true);
    assert.equal(b.stats().sessions, 0);
    b.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
    assert.equal(b.search({ query: '独特内容' }).hits.length, 1);
    b.close();
    assert.equal(dbFileKind(file), 'encrypted');
  });
  for (const how of ['worker 文件起不来', 'worker 中途退出'] as const) {
    test(`加密模式下${how}：停用内容搜索并说明原因，不在主进程里打开 / 解密 / 加密整库`, async () => {
      const file = path.join(dir, 'index.db');
      /* 盘上已经有一份加密的库：停用时一个字节都不能动 */
      const a = SearchIndex.open(file, undefined, { key });
      a.syncSession('s_a', path.join(sessionsDir, 's_a', 'transcript.jsonl'));
      a.close();
      const before = fs.readFileSync(file);
      let workerFile = path.join(dir, 'nope.js');
      if (how === 'worker 中途退出') {
        workerFile = path.join(dir, 'dies.cjs');
        fs.writeFileSync(workerFile, "setTimeout(() => process.exit(3), 50);\n");
      }
      const logs: string[] = [];
      const c = new SearchIndexClient({ dbFile: file, sessionsDir, workerFile, key, log: (m) => logs.push(m) });
      c.setSessions(['s_a']);
      c.start();
      await waitFor(() => c.mode === 'disabled', '停用');
      const p = c.progress();
      assert.equal(p.state, 'unavailable');
      assert.match(String(p.error), /worker/);
      assert.ok(logs.some((l) => /内容搜索这次停用/.test(l)));
      assert.deepEqual((await c.search({ query: '独特内容' })).hits, []);
      assert.ok(fs.readFileSync(file).equals(before), '盘上的库没被动过');
      assert.equal((c as any).engine, null, '主进程里没有开库');
      await c.close();
    });
  }
  test('明文模式（没有 key）worker 起不来：照旧退回主进程按小片跑（sqlite 直接读写文件，没有整库操作）', async () => {
    const c = new SearchIndexClient({ dbFile: path.join(dir, 'index.db'), sessionsDir, workerFile: path.join(dir, 'nope.js'), log: () => {} });
    c.setSessions(['s_a']);
    c.start();
    await waitFor(() => c.mode === 'inline', '退回主进程');
    await waitFor(() => c.progress().state === 'idle' && c.progress().sessions === 1, '建完');
    await c.close();
  });
  test('engine：flush 之后盘上就是最新的（防抖落盘走的就是这个）', async () => {
    const file = path.join(dir, 'index.db');
    const e = new IndexEngine({ dbFile: file, sessionsDir, key });
    e.setSessions(['s_a']);
    for (let i = 0; i < 100 && e.pending; i++) e.step(50);
    assert.equal(e.dirty, true);
    await e.flush();
    assert.equal(e.dirty, false);
    const d = openDisk(file);
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM sess').get().n, 1);
    d.close();
    e.close();
  });
});

describe('sync 库', () => {
  const target = { endpoint: '', region: 'us-east-1', bucket: 'b', prefix: 'p' };
  test('事务提交后磁盘文件已经更新（pending_ops 不丢）；事务外的单条写也一样', () => {
    const db = openSyncDb(dir, target, key);
    const file = db.file;
    db.addPending('s1', [{ hlc: '0001', kind: 'put' } as any]);
    let d = openDisk(file);
    assert.deepEqual(d.prepare('SELECT session, hlc FROM pending_ops').all().map((r: any) => [r.session, r.hlc]), [['s1', '0001']]);
    d.close();
    db.setMeta('clock', '42');
    d = openDisk(file);
    assert.equal(d.prepare("SELECT v FROM meta WHERE k = 'clock'").get().v, '42');
    d.close();
    /* 嵌套事务：外层提交时才落盘一次 */
    const before = fs.statSync(file).mtimeMs;
    db.tx(() => { db.setCursor('s1', { device: 'x', lastSeq: 3, lastKey: 'k' }); db.clearPending('s1', ['0001']); });
    d = openDisk(file);
    assert.equal(d.prepare('SELECT COUNT(*) AS n FROM pending_ops').get().n, 0);
    assert.equal(d.prepare('SELECT last_seq FROM log_cursor').get().last_seq, 3);
    d.close();
    assert.ok(fs.statSync(file).mtimeMs >= before);
    /* 回滚的事务不落盘、不改盘上的 */
    const snap = fs.readFileSync(file);
    assert.throws(() => db.tx(() => { db.addPending('s2', [{ hlc: '9', kind: 'put' } as any]); throw new Error('boom'); }));
    assert.ok(fs.readFileSync(file).equals(snap));
    db.close();
    assert.equal(fs.readFileSync(file).includes(Buffer.from('pending_ops')), false, '表名也不是明文');
  });
  for (const how of ['错密钥', '截断文件'] as const) {
    test(`${how} → 走「打不开」：抛错、坏文件改名留底；下一轮是一份新的`, () => {
      const db = openSyncDb(dir, target, key);
      const file = db.file;
      db.addPending('s1', [{ hlc: '1', kind: 'put' } as any]);
      db.close();
      if (how === '截断文件') fs.truncateSync(file, 30);
      assert.throws(() => openSyncDb(dir, target, how === '错密钥' ? otherKey : key), DbUnreadableError);
      assert.equal(corruptCopies(file).length, 1);
      const fresh = openSyncDb(dir, target, key);
      assert.deepEqual(fresh.sessionsWithPending(), []);
      fresh.close();
    });
  }
  test('明文库迁移：数据都在，明文文件和 -wal / -shm 不在了', () => {
    const plain = openSyncDb(dir, target);   // 以前的样子（明文 + WAL）
    const file = plain.file;
    plain.addPending('s1', [{ hlc: '7', kind: 'put' } as any]);
    plain.setMeta('k', 'v');
    assert.equal(dbFileKind(file), 'plain');
    plain.close();
    fs.writeFileSync(`${file}-wal`, Buffer.alloc(0));
    fs.writeFileSync(`${file}-shm`, Buffer.alloc(8));
    const db = openSyncDb(dir, target, key);
    assert.equal(dbFileKind(file), 'encrypted');
    assert.equal(fs.existsSync(`${file}-wal`), false);
    assert.equal(fs.existsSync(`${file}-shm`), false);
    assert.deepEqual(db.sessionsWithPending(), ['s1']);
    assert.equal(db.getMeta('k'), 'v');
    assert.equal(db.status().encrypted, true);
    db.close();
  });
  test('损坏的明文旧库（文件头还在）：走「打不开」—— 抛 DbUnreadableError、改名留底；下一轮是一份新的、加密的', () => {
    const plain = openSyncDb(dir, target);
    const file = plain.file;
    plain.addPending('s1', [{ hlc: '7', kind: 'put' } as any]);
    plain.close();
    corruptPlain(file);
    assert.equal(dbFileKind(file), 'plain');
    assert.throws(() => openSyncDb(dir, target, key), DbUnreadableError);
    assert.equal(corruptCopies(file).length, 1);
    const fresh = openSyncDb(dir, target, key);
    assert.deepEqual(fresh.sessionsWithPending(), []);
    assert.equal(dbFileKind(file), 'encrypted');
    fresh.close();
  });
  test('没有密钥（safeStorage 不可用）：明文，和以前一样', () => {
    const db = openSyncDb(dir, target, null);
    db.addPending('s1', [{ hlc: '1', kind: 'put' } as any]);
    assert.equal(dbFileKind(db.file), 'plain');
    assert.equal(db.status().encrypted, false);
    db.close();
    assert.equal(new SyncDb(':memory:').status().encrypted, false);
  });
  test('describeDbFile：只看文件头 / 大小 / 时间，不打开库', () => {
    const db = openSyncDb(dir, target, key);
    db.setMeta('a', 'b');
    const info = describeDbFile(db.file);
    assert.equal(info.kind, 'encrypted');
    assert.ok(info.bytes > 0);
    assert.ok(info.lastFlushAt > 0);
    db.close();
    assert.equal(describeDbFile(path.join(dir, 'nope.db')).kind, 'missing');
  });
});

describe('接线（源码）', () => {
  const M = read('src', 'main', 'index.ts');
  test('index.db / sync 库只经 encryptedDb.ts 打开：别处没有直接 new DatabaseSync 打开文件', () => {
    const offenders: string[] = [];
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!/\.tsx?$/.test(e.name) || e.name === 'encryptedDb.ts') continue;
        const src = fs.readFileSync(p, 'utf8');
        for (const m of src.matchAll(/new (?:Db|DatabaseSync|sqlite\.DatabaseSync)\(([^)]*)\)/g)) {
          if (m[1].trim() !== "':memory:'") offenders.push(`${path.relative(path.join(import.meta.dirname, '..'), p)}: ${m[0]}`);
        }
      }
    };
    walk(path.join(import.meta.dirname, '..', 'src'));
    assert.deepEqual(offenders, []);
    assert.match(read('src', 'main', 'searchIndex.ts'), /PersistedDb\.open\(file, crypt\)/);
    assert.match(read('src', 'main', 'syncDb.ts'), /PersistedDb\.open\(file, \{ key, log \}\)/);
  });
  test('主进程不再读 index.db 文件：用量走 worker 推来的副本', () => {
    assert.equal(/readUsageRows\(USAGE_DB_FILE/.test(M), false);
    assert.match(M, /resolveDevice\(searchIndex\.usageRows\(o\), usageSelfId\(\)\)/);
  });
  test('密钥第一次用到时才取（macOS 上 safeStorage 要等 app ready），worker 和 sync 库都拿它', () => {
    assert.match(M, /loadDbKey\(KIROLEX_HOME, safeStorage,/);
    assert.match(M, /searchIndex\.setKey\(dbKeyNow\(\)\.key\);\s*searchIndex\.start\(\);/);
    assert.match(M, /openSyncDb\(KIROLEX_HOME, target, dbKeyNow\(\)\.key,/);
  });
  test('退出等 worker 落完最后一次盘', () => {
    assert.match(M, /needed: \(\) => searchIndex\.closingInFlight,\s*cleanup: \(\) => searchIndex\.close\(\),/);
    const W = read('src', 'main', 'searchIndexWorker.ts');
    assert.match(W, /export const FLUSH_EVERY_MS = 30_000;/);
    assert.match(W, /engine\.closeAsync\(\)/);
  });
  test('不动 S3 加密：数据库密钥和 S3 主密钥是两个文件，encryptedDb 不读 S3 的钥匙', () => {
    const E = read('src', 'main', 'encryptedDb.ts');
    assert.equal(E.includes('loadMasterKey'), false);
    assert.equal(E.includes("'s3-encryption-key.bin'"), false);
  });
});
