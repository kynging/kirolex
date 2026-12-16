import assert from 'node:assert/strict';
import { describe, test, afterEach } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  pushSession, pullSession, materializeCloud, migrateSession, cloudTranscript, runGc, flushPending, compactIfNeeded, knownEpoch,
  legacyTrashRoot, purgeLegacyTrash, type LogBucket, type LocalSession, type LogCtx,
} from '../src/main/sessionLogSync.ts';
import { HlcClock, legacyKeys, logDir, pointerKey, transcriptEntries, entriesText, COMPACT_BLOCKS, GC_DELAY_MS, SHA_META } from '../src/main/sessionLog.ts';
import { SyncDb } from '../src/main/syncDb.ts';

/*
 * 会话增量同步端到端：两台设备 + 内存里的假桶。
 * 守的是用户那句「只要确保历史会话被完整保存」：任何一步失败都不丢行、不重复、不用半截内容覆盖。
 */

class FakeBucket implements LogBucket {
  objs = new Map<string, { body: Buffer; meta: Record<string, string>; etag: string }>();
  puts: string[] = [];
  failPut: ((key: string) => boolean) | null = null;
  corruptGet: ((key: string) => boolean) | null = null;
  n = 0;
  async get(key: string) {
    const o = this.objs.get(key);
    if (!o) return null;
    if (this.corruptGet?.(key)) return { ...o, body: Buffer.concat([o.body.subarray(0, Math.max(0, o.body.length - 3)), Buffer.from('xyz')]) };
    return { body: Buffer.from(o.body), meta: { ...o.meta }, etag: o.etag };
  }
  async put(key: string, body: Buffer, o: { type: string; meta?: Record<string, string>; cond?: any }) {
    if (this.failPut?.(key)) throw new Error(`network down (${key})`);
    const cur = this.objs.get(key);
    if (o.cond && 'ifNoneMatch' in o.cond && cur) return 'conflict' as const;
    if (o.cond && 'ifMatch' in o.cond && (!cur || cur.etag !== o.cond.ifMatch)) return 'conflict' as const;
    this.objs.set(key, { body: Buffer.from(body), meta: { ...(o.meta || {}) }, etag: `"${++this.n}"` });
    this.puts.push(key);
    return 'ok' as const;
  }
  async list(prefix: string, startAfter?: string) {
    return [...this.objs.keys()].filter((k) => k.startsWith(prefix) && (!startAfter || k > startAfter)).sort().map((key) => ({ key, size: this.objs.get(key)!.body.length }));
  }
  async del(key: string) { this.objs.delete(key); }
  async delIf(key: string, etag: string) {
    const cur = this.objs.get(key);
    if (cur && cur.etag !== etag) return 'conflict' as const;
    this.objs.delete(key);
    return 'ok' as const;
  }
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function tmp(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-log-')); dirs.push(d); return d; }

let clockT = Date.parse('2026-12-15T00:00:00Z');
const now = () => (clockT += 7);

interface Device { ctx: LogCtx; db: SyncDb; local: (id: string, o?: { shared?: boolean; busy?: () => boolean }) => LocalSession & { file: string; rewrites: string[] }; logs: string[] }
function device(bucket: FakeBucket, name: string, home = tmp()): Device {
  const db = new SyncDb(':memory:');
  const logs: string[] = [];
  const ctx: LogCtx = { bucket, db, prefix: 'p', device: name, clock: new HlcClock(name, now), now, log: (_l, m) => logs.push(m) };
  return {
    ctx, db, logs,
    local: (id, o = {}) => {
      const file = path.join(home, id, 'transcript.jsonl');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const rewrites: string[] = [];
      let fake = 0;
      return {
        file, rewrites,
        shared: o.shared ?? true,
        /* mtime 用内容 hash 模拟（测试里写得太快，真 mtime 会撞） */
        stat: () => { try { const b = fs.readFileSync(file); return { size: b.length, mtime: parseInt(crypto.createHash('md5').update(b).digest('hex').slice(0, 8), 16) + fake }; } catch { return null; } },
        read: () => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } },
        append: (lines) => {
          const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
          fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`);
        },
        rewrite: (t, why) => { rewrites.push(why); fs.writeFileSync(file, t); fake++; },
        isBusy: o.busy || (() => false),
      };
    },
  };
}

const M = (id: string, content = id, extra: Record<string, unknown> = {}) => JSON.stringify({ id, role: 'assistant', content, ts: 1, ...extra });
const write = (s: LocalSession & { file: string }, ...lines: string[]) => fs.writeFileSync(s.file, lines.map((l) => `${l}\n`).join(''));
const add = (s: LocalSession & { file: string }, ...lines: string[]) => fs.appendFileSync(s.file, lines.map((l) => `${l}\n`).join(''));
const keys = (s: LocalSession & { file: string }) => transcriptEntries(fs.readFileSync(s.file, 'utf-8')).entries.map((e) => e.key);
async function cloudKeys(d: Device, id: string) { return (await materializeCloud(d.ctx, id))!.view.map((r) => r.key); }
async function headOf(bucket: FakeBucket, id: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { key } of await bucket.list(`p/v1/sessions/${id}/log/`)) {
    const m = /log\/([^/]+)\/(\d+)\.jsonl\.zst$/.exec(key);
    if (m) out[m[1]] = Math.max(out[m[1]] || 0, Number(m[2]));
  }
  return out;
}

describe('迁移（第一次同步）', () => {
  test('本机有：生成快照 → 下载回来比对 → 写指针 → 老的整文件进回收站', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s1');
    write(a, M('m1'), M('m2'));
    const lk = legacyKeys('p', 's1');
    await b.put(lk.transcript, Buffer.from(`${M('m1')}\n`), { type: 'x' });
    await b.put(lk.history, Buffer.from('# old'), { type: 'x' });
    b.puts = [];
    const r = await pushSession(A.ctx, 's1', a);
    assert.equal(r.established, 'migrated');
    assert.ok(b.objs.has(pointerKey('p', 's1')));
    assert.ok(!b.objs.has(lk.transcript) && !b.objs.has(lk.history));
    assert.ok([...b.objs.keys()].some((k) => k.startsWith(legacyTrashRoot('p')) && k.endsWith('/transcript.jsonl')));
    assert.deepEqual(await cloudKeys(A, 's1'), ['m1', 'm2']);
    /* 不再有 transcript.jsonl / history.md 整文件上传 */
    assert.ok(!b.puts.some((k) => k === lk.transcript || k === lk.history));
  });
  test('桶里老文件有本机没有的行：快照取全集（不丢）', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s1', { shared: false });
    write(a, M('m1'), M('m3'));
    await b.put(legacyKeys('p', 's1').transcript, Buffer.from(`${M('m1')}\n${M('m2')}\n`), { type: 'x' });
    await pushSession(A.ctx, 's1', a);
    assert.deepEqual((await cloudKeys(A, 's1')).sort(), ['m1', 'm2', 'm3']);
    assert.deepEqual(keys(a), ['m1', 'm3']);   // 没开跨电脑同步：本机不动
  });
  test('迁移比对失败（下载回来对不上）→ 不写指针、不动老文件', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s1');
    write(a, M('m1'));
    const lk = legacyKeys('p', 's1');
    await b.put(lk.transcript, Buffer.from(`${M('m1')}\n`), { type: 'x' });
    b.corruptGet = (k) => k.includes('/snapshot/');
    const r = await pushSession(A.ctx, 's1', a);
    assert.ok(r.deferred);
    assert.ok(!b.objs.has(pointerKey('p', 's1')));
    assert.ok(b.objs.has(lk.transcript));
    assert.ok(![...b.objs.keys()].some((k) => k.includes('/snapshot/')));
    b.corruptGet = null;
    const again = await pushSession(A.ctx, 's1', a);   // 下轮重试
    assert.equal(again.established, 'migrated');
    assert.ok(!b.objs.has(lk.transcript));
  });
  test('只在云上的会话也能迁移；迁移后恢复出来的消息数一致；重跑跳过（幂等）', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const lk = legacyKeys('p', 'cloudonly');
    const body = `${M('m1')}\n${M('m2')}\n${M('m3')}\n`;
    await b.put(lk.transcript, Buffer.from(body), { type: 'x' });
    const r = await migrateSession(A.ctx, 'cloudonly', null);
    assert.equal(r.status, 'ok');
    assert.equal(r.msgs, 3);
    assert.ok(!b.objs.has(lk.transcript));
    const restored = await cloudTranscript(A.ctx, 'cloudonly', { msgs: r.ptr!.msgs, lastKey: r.ptr!.lastKey, key: r.ptr!.key });
    assert.equal(restored!.text, body);
    assert.equal(restored!.mismatch, undefined);
    const again = await migrateSession(A.ctx, 'cloudonly', null);
    assert.equal(again.status, 'skipped');
  });
  test('迁移中途失败（移老文件时断网）→ 重跑后结果一致、老文件最终进回收站', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const lk = legacyKeys('p', 's9');
    await b.put(lk.transcript, Buffer.from(`${M('m1')}\n`), { type: 'x' });
    b.failPut = (k) => k.startsWith(legacyTrashRoot('p'));
    await assert.rejects(migrateSession(A.ctx, 's9', null));
    assert.ok(b.objs.has(lk.transcript));          // 老文件还在
    b.failPut = null;
    const r = await migrateSession(A.ctx, 's9', null);
    assert.equal(r.status, 'skipped');               // 指针已写成；这次只清老文件
    assert.ok(!b.objs.has(lk.transcript));
    assert.deepEqual(await cloudKeys(A, 's9'), ['m1']);
  });
  test('已迁移、旧版本电脑又传了一份有新行的 transcript.jsonl → 新行补进 log，再进回收站', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const lk = legacyKeys('p', 's2');
    await b.put(lk.transcript, Buffer.from(`${M('m1')}\n`), { type: 'x' });
    await migrateSession(A.ctx, 's2', null);
    await b.put(lk.transcript, Buffer.from(`${M('m1')}\n${M('m2')}\n`), { type: 'x' });
    const r = await migrateSession(A.ctx, 's2', null);
    assert.match(r.why || '', /imported 1/);
    assert.deepEqual(await cloudKeys(A, 's2'), ['m1', 'm2']);
    assert.ok(!b.objs.has(lk.transcript));
  });
  test('老文件回收站 365 天后才删', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    await b.put(legacyKeys('p', 's3').transcript, Buffer.from(`${M('m1')}\n`), { type: 'x' });
    await migrateSession(A.ctx, 's3', null);
    assert.equal(await purgeLegacyTrash(A.ctx), 0);
    clockT += 366 * 86_400_000;
    assert.ok(await purgeLegacyTrash(A.ctx) > 0);
    assert.ok(![...b.objs.keys()].some((k) => k.startsWith(legacyTrashRoot('p'))));
  });
});

describe('增量上传 / 拉取', () => {
  test('两台交替追加：每轮只传新增那几条，另一台纯追加、不改写', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s');
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'));
    await pushSession(B.ctx, 's', bb);   // 接上 A 的快照
    add(a, M('a2'));
    const up = await pushSession(A.ctx, 's', a);
    assert.equal(up.up, 1);
    assert.ok(up.bytes < 1024);
    const r = await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.equal(r.applied, 'append');
    assert.deepEqual(bb.rewrites, []);
    assert.deepEqual(keys(bb), ['m1', 'a2']);
    add(bb, M('b3'));
    await pushSession(B.ctx, 's', bb);
    await pullSession(A.ctx, 's', a, await headOf(b, 's'));
    assert.deepEqual(keys(a), ['m1', 'a2', 'b3']);
    /* 没变的时候什么都不传 */
    const n = b.puts.length;
    await pushSession(A.ctx, 's', a);
    await pushSession(B.ctx, 's', bb);
    assert.equal(b.puts.length, n);
    assert.deepEqual(await cloudKeys(A, 's'), ['m1', 'a2', 'b3']);
  });
  test('同 id 改写（补 turnUsage）→ 另一台替换那一条', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s');
    write(a, M('m1'), M('r1', 'partial'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'), M('r1', 'partial'));
    await pushSession(B.ctx, 's', bb);
    write(a, M('m1'), M('r1', 'done', { turnUsage: { in: 3 } }));
    const up = await pushSession(A.ctx, 's', a);
    assert.equal(up.replaced, 1);
    const r = await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.equal(r.applied, 'rewrite');
    assert.equal(JSON.parse(fs.readFileSync(bb.file, 'utf-8').split('\n')[1]).content, 'done');
  });
  test('A 重跑截断后 B 追上（B 的截断前那份由调用方进回收站 = rewrite）', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s');
    write(a, M('m1'), M('r1'), M('m2'), M('r2'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'), M('r1'), M('m2'), M('r2'));
    await pushSession(B.ctx, 's', bb);
    write(a, M('m1'), M('r1'), M('m2x'), M('r2x'));
    const up = await pushSession(A.ctx, 's', a);
    assert.equal(up.cut, 2);
    await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.deepEqual(keys(bb), ['m1', 'r1', 'm2x', 'r2x']);
    assert.deepEqual(bb.rewrites, ['pull']);
    assert.deepEqual(await cloudKeys(B, 's'), ['m1', 'r1', 'm2x', 'r2x']);
  });
  test('两台同时写：hlc 排序一致，两台和云上结果完全一样', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s');
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'));
    await pushSession(B.ctx, 's', bb);
    add(a, M('a2')); add(bb, M('b2'));
    await pushSession(A.ctx, 's', a);
    await pushSession(B.ctx, 's', bb);
    const heads = await headOf(b, 's');
    await pullSession(A.ctx, 's', a, heads);
    await pullSession(B.ctx, 's', bb, heads);
    const cloud = await cloudKeys(A, 's');
    assert.deepEqual(keys(a), cloud);
    assert.deepEqual(keys(bb), cloud);
    assert.deepEqual([...cloud].sort(), ['a2', 'b2', 'm1']);
  });
  /*
    「同步和会话应该是两回事，消息都有时间戳，不应该相互影响」（2026-12-16）：会话正在跑一轮也照常合并别的设备的消息，
    只有「下载期间本机又写了」（unchangedSince）才推迟。
  */
  test('会话忙 + 云上有 3 条本机没有的旧消息（早于这一轮）→ 立刻插进本机；这一轮的用户消息和随后完成的回复都在、顺序对、不重复', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    let busy = false;
    const a = A.local('s'); const bb = B.local('s', { busy: () => busy });
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'));
    await pushSession(B.ctx, 's', bb);
    /* A（Mac）这几天写的三条，先传上去 —— hlc 比 B 这一轮的用户消息早 */
    add(a, M('o1'), M('o2'), M('o3'));
    await pushSession(A.ctx, 's', a);
    /* B 开始跑一轮：用户消息落盘、传上去，回复还没完成 */
    busy = true;
    add(bb, M('u', 'q', { role: 'user' }));
    await pushSession(B.ctx, 's', bb);
    const r = await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.equal(r.deferred, undefined);
    assert.equal(r.applied, 'rewrite');
    assert.deepEqual(keys(bb), ['m1', 'o1', 'o2', 'o3', 'u']);
    assert.ok(B.logs.some((l) => l.includes('log sid=s 应用 3 条（会话忙，照常合并）')), B.logs.join(' | '));
    /* 这一轮完成：主进程照常 appendMessage 回复 */
    add(bb, M('r', 'answer', { replyTo: 'u' }));
    busy = false;
    await pushSession(B.ctx, 's', bb);
    await pullSession(A.ctx, 's', a, await headOf(b, 's'));
    assert.deepEqual(keys(bb), ['m1', 'o1', 'o2', 'o3', 'u', 'r']);
    assert.deepEqual(keys(a), keys(bb));
    assert.deepEqual(await cloudKeys(A, 's'), ['m1', 'o1', 'o2', 'o3', 'u', 'r']);
    const reply = fs.readFileSync(bb.file, 'utf-8').split(/\r?\n/).filter((l) => l.includes('"id":"r"'));
    assert.equal(reply.length, 1);
    assert.equal(JSON.parse(reply[0]).replyTo, 'u', '回复的 replyTo 还指着这一轮的用户消息');
  });
  test('会话忙 + 纯追加 → 直接追加（不改写）', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    let busy = false;
    const a = A.local('s'); const bb = B.local('s', { busy: () => busy });
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'));
    await pushSession(B.ctx, 's', bb);
    add(a, M('a2'));
    await pushSession(A.ctx, 's', a);
    busy = true;
    const r = await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.equal(r.deferred, undefined);
    assert.equal(r.applied, 'append');
    assert.deepEqual(bb.rewrites, []);
    assert.deepEqual(keys(bb), ['m1', 'a2']);
    assert.ok(B.logs.some((l) => l.includes('log sid=s 应用 1 条（会话忙，照常合并）')));
  });
  test('会话忙 + 第一次接上（云上有本机没有的行）→ 照常接上，不推迟', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s', { busy: () => true });
    write(a, M('m1'), M('o1'), M('o2'), M('o3'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'), M('u', 'q', { role: 'user' }));
    const r = await pushSession(B.ctx, 's', bb);
    assert.equal(r.deferred, undefined);
    assert.equal(r.established, 'joined');
    assert.deepEqual([...keys(bb)].sort(), ['m1', 'o1', 'o2', 'o3', 'u']);
    assert.equal(keys(bb).filter((k) => k === 'u').length, 1);
  });
  test('会话忙 + 下载期间本机写了新消息 → 仍然推迟（游标不动），下一轮都在', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s', { busy: () => true });
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'));
    await pushSession(B.ctx, 's', bb);
    add(a, M('a2'));
    await pushSession(A.ctx, 's', a);
    const orig = b.get.bind(b);
    let fired = false;
    b.get = async (k: string) => { if (!fired && k.includes('/log/A/')) { fired = true; add(bb, M('b-new')); } return orig(k); };
    const r = await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    b.get = orig;
    assert.match(r.deferred || '', /changed while downloading/);
    assert.deepEqual(keys(bb), ['m1', 'b-new']);
    assert.equal(B.db.cursors('s').get('A'), undefined, '游标没推进');
    await pushSession(B.ctx, 's', bb);
    await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.deepEqual([...keys(bb)].sort(), ['a2', 'b-new', 'm1']);
  });
  test('上传失败后 pending_ops 下轮补传，且不重复', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s');
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    add(a, M('m2'));
    b.failPut = (k) => k.includes('/log/');
    await assert.rejects(pushSession(A.ctx, 's', a));
    assert.equal(A.db.pending('s').length, 1);
    b.failPut = null;
    add(a, M('m3'));
    await pushSession(A.ctx, 's', a);
    assert.equal(A.db.pending('s').length, 0);
    assert.deepEqual(await cloudKeys(A, 's'), ['m1', 'm2', 'm3']);
    const logs = (await b.list(logDir('p', 's', 'A'))).length;
    await pushSession(A.ctx, 's', a);
    assert.equal((await b.list(logDir('p', 's', 'A'))).length, logs);
  });
  test('传上去了但本机没记下（崩了）→ 下轮同一块碰到 412，摘要一样就当成功，不重复', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s');
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    add(a, M('m2'));
    const orig = A.db.setCursor.bind(A.db);
    A.db.setCursor = () => { throw new Error('disk full'); };
    await assert.rejects(pushSession(A.ctx, 's', a));
    A.db.setCursor = orig;
    assert.equal(A.db.pending('s').length, 1);   // 事务回滚：pending 还在
    await pushSession(A.ctx, 's', a);
    assert.equal(A.db.pending('s').length, 0);
    assert.equal((await b.list(logDir('p', 's', 'A'))).length, 1);
    assert.deepEqual(await cloudKeys(A, 's'), ['m1', 'm2']);
  });
  test('sync.db 事务中途失败整体回滚', () => {
    const db = new SyncDb(':memory:');
    db.setState('s', { ownSeq: 3 });
    assert.throws(() => db.tx(() => { db.setState('s', { ownSeq: 9 }); db.addPending('s', [{ op: 'cut', after: null, drop: ['x'], hlc: '000000000000001-000000-A' }]); throw new Error('boom'); }));
    assert.equal(db.state('s').ownSeq, 3);
    assert.equal(db.pending('s').length, 0);
  });
  test('log 块损坏（sha256 不符）不被应用，游标不动', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s');
    write(a, M('m1'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m1'));
    await pushSession(B.ctx, 's', bb);
    add(a, M('a2'));
    await pushSession(A.ctx, 's', a);
    const k = (await b.list(logDir('p', 's', 'A')))[0].key;
    b.objs.get(k)!.meta[SHA_META] = '0'.repeat(64);
    await assert.rejects(pullSession(B.ctx, 's', bb, await headOf(b, 's')), /sha256/);
    assert.deepEqual(keys(bb), ['m1']);
    assert.equal(B.db.cursors('s').get('A'), undefined);
  });
  test('中间删除 / 顺序乱了退回快照，云上和本机一致', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s', { shared: false });
    const big = 'x'.repeat(300 * 1024);
    write(a, M('m1'), M('m2', big), M('m3', big));
    await pushSession(A.ctx, 's', a);
    write(a, M('m1'), M('m3', big), M('m2', big));
    const r = await pushSession(A.ctx, 's', a);
    assert.ok(r.snapshot);
    assert.deepEqual(await cloudKeys(A, 's'), ['m1', 'm3', 'm2']);
    write(a, M('m1'), M('m2', big));
    await pushSession(A.ctx, 's', a);
    assert.deepEqual(await cloudKeys(A, 's'), ['m1', 'm2']);
  });
});

describe('压实 / 新设备 / gc', () => {
  test('压实后新设备从 snapshot 追上；被覆盖的块 7 天后才删', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s');
    write(a, M('m0'));
    await pushSession(A.ctx, 's', a);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`m${i}`)); await pushSession(A.ctx, 's', a); }
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 's'))!.body.toString());
    assert.ok(ptr.covers.A >= COMPACT_BLOCKS);
    assert.equal(A.db.state('s').ownBlocks, 0);
    assert.equal(await runGc(A.ctx), 0);   // 还没到 7 天
    const C = device(b, 'C');
    const c = C.local('s');
    write(c, '');
    fs.writeFileSync(c.file, '');
    await pushSession(C.ctx, 's', c);
    assert.deepEqual(keys(c), keys(a));
    clockT += GC_DELAY_MS + 1;
    assert.ok(await runGc(A.ctx) >= COMPACT_BLOCKS);
    assert.deepEqual(await cloudKeys(A, 's'), keys(a));
    /* 落后的设备（游标在被删掉的块之前）：从快照重新接上 */
    add(a, M('late'));
    await pushSession(A.ctx, 's', a);
    assert.ok((await cloudKeys(A, 's')).includes('late'));
  });
  test('落后到需要的块已被删 → 拉取时从快照重新接上，不丢', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('s'); const bb = B.local('s');
    write(a, M('m0'));
    await pushSession(A.ctx, 's', a);
    write(bb, M('m0'));
    await pushSession(B.ctx, 's', bb);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`m${i}`)); await pushSession(A.ctx, 's', a); }
    clockT += GC_DELAY_MS + 1;
    await runGc(A.ctx);
    add(a, M('tail'));
    await pushSession(A.ctx, 's', a);
    const r = await pullSession(B.ctx, 's', bb, await headOf(b, 's'));
    assert.ok(r.rejoined);
    assert.deepEqual(keys(bb), keys(a));
  });
  test('flushPending / compactIfNeeded 没东西时什么都不做', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    assert.deepEqual(await flushPending(A.ctx, 'none'), { ops: 0, bytes: 0, cut: 0 });
    assert.equal(await compactIfNeeded(A.ctx, 'none'), null);
  });
  test('恢复：快照 + log 重放的消息数和 catalog 记的不一致 → mismatch', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('s');
    write(a, M('m1'), M('m2'));
    await pushSession(A.ctx, 's', a);
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 's'))!.body.toString());
    const ok = await cloudTranscript(A.ctx, 's', { key: ptr.key, msgs: 2, lastKey: 'm2' });
    assert.equal(ok!.mismatch, undefined);
    const bad = await cloudTranscript(A.ctx, 's', { key: ptr.key, msgs: 5, lastKey: 'm2' });
    assert.match(bad!.mismatch || '', /catalog says 5/);
    assert.equal(entriesText(transcriptEntries(ok!.text).entries), fs.readFileSync(a.file, 'utf-8'));
  });
});

describe('体积（实测目标：7 MB 的会话发一条消息，单轮上传 < 10 KB）', () => {
  test('7 MB transcript：迁移后再加一条，这一轮只传几 KB；快照是 zstd 压缩的', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('big', { shared: false });
    const filler = 'lorem ipsum dolor sit amet 用户的长对话内容 '.repeat(30);
    const lines: string[] = [];
    let size = 0;
    for (let i = 0; size < 7 * 1024 * 1024; i++) { const l = M(`m${i}`, `${i} ${filler}`); lines.push(l); size += l.length + 1; }
    write(a, ...lines);
    const first = await pushSession(A.ctx, 'big', a);
    assert.equal(first.established, 'migrated');
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 'big'))!.body.toString());
    assert.ok(ptr.zbytes < ptr.bytes / 2, `zstd: ${ptr.bytes} → ${ptr.zbytes}`);
    add(a, M('new-user', '再问一句'), M('new-reply', '好的，这是回答'));
    const before = b.puts.length;
    const up = await pushSession(A.ctx, 'big', a);
    assert.equal(up.up, 2);
    assert.ok(up.bytes < 10 * 1024, `this round uploaded ${up.bytes} B`);
    assert.equal(b.puts.length - before, 1, '一个 log 块');
  });
});

/* ------------------------------------------------------------------ 审查意见补的用例 */

/** catalog 里这条的 logHead（每台设备取大的，GC 之后也不会变小 —— 和 mergeLogFields 一样） */
const catalogHeads = new Map<string, Record<string, number>>();
async function noteHeads(b: FakeBucket, id: string): Promise<Record<string, number>> {
  const cur = { ...(catalogHeads.get(id) || {}) };
  for (const [d, n] of Object.entries(await headOf(b, id))) cur[d] = Math.max(cur[d] ?? 0, n);
  catalogHeads.set(id, cur);
  return cur;
}

describe('审查：压实清理之后落后的设备也要追上', () => {
  test('A 传 51 块并压实，7 天后清理、之后没有新块；B 按 catalog 的头拉取 → 从快照追上，再拉一次不变', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('g'); const bb = B.local('g');
    write(a, M('m0'));
    await pushSession(A.ctx, 'g', a);
    write(bb, M('m0'));
    await pushSession(B.ctx, 'g', bb);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`m${i}`)); await pushSession(A.ctx, 'g', a); await noteHeads(b, 'g'); }
    clockT += GC_DELAY_MS + 1;
    assert.ok(await runGc(A.ctx) >= COMPACT_BLOCKS);
    assert.equal((await b.list(logDir('p', 'g', 'A'))).length, 0, '这台设备的块全被清理（LIST 返回空）');
    const heads = catalogHeads.get('g')!;
    const r = await pullSession(B.ctx, 'g', bb, heads);
    assert.ok(r.rejoined);
    assert.deepEqual(keys(bb), keys(a));
    assert.equal(keys(bb).length, COMPACT_BLOCKS + 2);
    const again = await pullSession(B.ctx, 'g', bb, heads);
    assert.ok(!again.rejoined && !again.applied, '追上之后不再重复接上');
    assert.deepEqual(keys(bb), keys(a));
  });
  test('重新接上时整份采用云上那份：别的设备截掉的行不从本机旧那份复活', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('h'); const bb = B.local('h');
    write(a, M('m0'), M('x1'), M('x2'));
    await pushSession(A.ctx, 'h', a);
    write(bb, M('m0'), M('x1'), M('x2'));
    await pushSession(B.ctx, 'h', bb);
    write(a, M('m0'));                         // A 回滚，截掉 x1 x2
    await pushSession(A.ctx, 'h', a);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`n${i}`)); await pushSession(A.ctx, 'h', a); await noteHeads(b, 'h'); }
    clockT += GC_DELAY_MS + 1;
    await runGc(A.ctx);
    await pullSession(B.ctx, 'h', bb, catalogHeads.get('h')!);
    assert.ok(!keys(bb).includes('x1') && !keys(bb).includes('x2'));
    assert.deepEqual(keys(bb), keys(a));
    await pushSession(B.ctx, 'h', bb);
    assert.ok(!(await cloudKeys(A, 'h')).includes('x1'), '也不会被 B 当成新行传回去');
  });
  test('桶里真缺块（快照也没覆盖）→ 拉取报错、不应用', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('k'); const bb = B.local('k');
    write(a, M('m0'));
    await pushSession(A.ctx, 'k', a);
    write(bb, M('m0'));
    await pushSession(B.ctx, 'k', bb);
    add(a, M('m1')); await pushSession(A.ctx, 'k', a);
    const heads = await noteHeads(b, 'k');
    for (const { key } of await b.list(logDir('p', 'k', 'A'))) b.objs.delete(key);
    await assert.rejects(pullSession(B.ctx, 'k', bb, heads), /missing/);
    assert.deepEqual(keys(bb), ['m0']);
  });
});

describe('审查：截断的删除标记（乱序到达也不复活）', () => {
  test('纯函数：put@20、cut@30 一次重放和「先 cut 后 put」两批到达结果一样', async () => {
    const { applyOps, viewFromEntries, formatHlc, linePayload } = await import('../src/main/sessionLog.ts');
    const base = viewFromEntries([]);
    const put = { op: 'put' as const, id: 'x', after: null, ...linePayload(M('x')), hlc: formatHlc(20, 0, 'D') };
    const cut = { op: 'cut' as const, after: null, drop: ['x'], hlc: formatHlc(30, 0, 'A') };
    assert.deepEqual(applyOps(base, [put, cut]).view, []);
    const first = applyOps(base, [cut]);
    assert.deepEqual(applyOps(first.view, [put], first.cuts).view, []);
    /* 截断之后又真的新写了一次（hlc 更大）→ 照常回来 */
    const again = { ...put, hlc: formatHlc(40, 0, 'D') };
    assert.deepEqual(applyOps(first.view, [again], first.cuts).view.map((r) => r.key), ['x']);
  });
  test('端到端：D 离线改写一行（hlc 早），A 之后截掉它；B 先拉到截断、后拉到改写 → 不复活；压实后的新设备也一样', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B'); const D = device(b, 'D');
    const a = A.local('c'); const bb = B.local('c'); const d = D.local('c');
    write(a, M('m0'), M('r1', 'v1'));
    await pushSession(A.ctx, 'c', a);
    write(bb, M('m0'), M('r1', 'v1')); await pushSession(B.ctx, 'c', bb);
    write(d, M('m0'), M('r1', 'v1')); await pushSession(D.ctx, 'c', d);
    /* D 离线改写 r1：操作生成了（hlc 早），上传失败留在 pending */
    write(d, M('m0'), M('r1', 'v2-from-D'));
    b.failPut = (k) => k.includes('/log/D/');
    await assert.rejects(pushSession(D.ctx, 'c', d));
    b.failPut = null;
    /* A 截掉 r1，B 先拉到这个截断 */
    write(a, M('m0'));
    await pushSession(A.ctx, 'c', a);
    await pullSession(B.ctx, 'c', bb, await noteHeads(b, 'c'));
    assert.deepEqual(keys(bb), ['m0']);
    /* D 上线，把早先那条改写传上去；B 再拉 */
    await pushSession(D.ctx, 'c', d);
    await pullSession(B.ctx, 'c', bb, await noteHeads(b, 'c'));
    assert.deepEqual(keys(bb), ['m0'], 'B 不复活 r1');
    assert.deepEqual(await cloudKeys(A, 'c'), ['m0'], '一次重放也没有 r1');
    /* A 压实之后，D 那块（hlc 早于截断）对新设备照样不复活 r1 */
    await pullSession(A.ctx, 'c', a, await noteHeads(b, 'c'));
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`n${i}`)); await pushSession(A.ctx, 'c', a); }
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 'c'))!.body.toString());
    assert.ok(ptr.cuts && ptr.cuts.r1, '删除标记跟着快照走');
    const C = device(b, 'C'); const cc = C.local('c');
    fs.writeFileSync(cc.file, '');
    await pushSession(C.ctx, 'c', cc);
    assert.ok(!keys(cc).includes('r1'));
    assert.ok(!(await cloudKeys(C, 'c')).includes('r1'));
  });
});

describe('审查：恢复 / 移到云端核对重放后的完整结果', () => {
  test('最新的 log 块被删 → 按 catalog 的 logHead / check 核对出缺块，拒绝；完整时通过', async () => {
    const { localCheck } = await import('../src/main/sessionLogSync.ts');
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('r');
    write(a, M('m0'));
    await pushSession(A.ctx, 'r', a);
    add(a, M('m1')); await pushSession(A.ctx, 'r', a);
    add(a, M('m2')); await pushSession(A.ctx, 'r', a);
    const heads = await noteHeads(b, 'r');
    const check = localCheck(A.ctx, 'r', heads);
    assert.ok(check && check.msgs === 3 && check.heads?.A === 2 && check.digest);
    const ok = await cloudTranscript(A.ctx, 'r', check, heads);
    assert.equal(ok!.mismatch, undefined);
    assert.equal(ok!.msgs, 3);
    const keysA = (await b.list(logDir('p', 'r', 'A'))).map((o) => o.key).sort();
    b.objs.delete(keysA[keysA.length - 1]);   // 最新那块没了
    assert.match((await cloudTranscript(A.ctx, 'r', check, heads))!.mismatch || '', /blocks missing/);
    /* 只有 check、没有 logHead 也一样拒（check 里带着它重放到的头） */
    assert.match((await cloudTranscript(A.ctx, 'r', check, null))!.mismatch || '', /blocks missing/);
  });
  test('块都在但重放结果和 catalog 记的不一样（行数 / 内容摘要）→ 拒', async () => {
    const { localCheck, verifyCloudState } = await import('../src/main/sessionLogSync.ts');
    const b = new FakeBucket(); const A = device(b, 'A'); const a = A.local('r2');
    write(a, M('m0')); await pushSession(A.ctx, 'r2', a); add(a, M('m1')); await pushSession(A.ctx, 'r2', a);
    const c = localCheck(A.ctx, 'r2', await headOf(b, 'r2'))!;
    const cloud = (await materializeCloud(A.ctx, 'r2'))!;
    assert.equal(verifyCloudState(cloud, c, null), undefined);
    assert.match(verifyCloudState(cloud, { ...c, digest: '0'.repeat(32) }, null) || '', /differs/);
    assert.match(verifyCloudState(cloud, { ...c, msgs: 9 }, null) || '', /9 lines/);
  });
  test('移到云端的核对：verifyCloudCopy 交给同一道核对，缺块时不 ok', async () => {
    const { verifyCloudCopy } = await import('../src/main/sessionOffload.ts');
    const { localCheck } = await import('../src/main/sessionLogSync.ts');
    const b = new FakeBucket(); const A = device(b, 'A');
    const home = tmp();
    const sdir = path.join(home, 'sessions', 'o1');
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, 'record.json'), '{"id":"o1"}');
    await b.put('p/v1/sessions/o1/record.json', fs.readFileSync(path.join(sdir, 'record.json')), { type: 'x' });
    b.objs.get('p/v1/sessions/o1/record.json')!.etag = `"${crypto.createHash('md5').update('{"id":"o1"}').digest('hex')}"`;
    const local = { ...A.local('o1'), file: path.join(sdir, 'transcript.jsonl') };
    fs.writeFileSync(local.file, `${M('m0')}\n`);
    const ls = { ...A.local('o1') } as any;
    ls.stat = () => { const st = fs.statSync(local.file); return { size: st.size, mtime: Math.floor(st.mtimeMs) }; };
    ls.read = () => fs.readFileSync(local.file, 'utf-8');
    await pushSession(A.ctx, 'o1', ls);
    fs.appendFileSync(local.file, `${M('m1')}\n`);
    await pushSession(A.ctx, 'o1', ls);
    const heads = await headOf(b, 'o1');
    const check = localCheck(A.ctx, 'o1', heads);
    const bucket = { list: async (pfx: string) => (await b.list(pfx)).map((o) => ({ ...o, etag: b.objs.get(o.key)!.etag })), get: async (k: string) => (await b.get(k))?.body ?? null };
    const verify = async (abs: string) => {
      const ct = await cloudTranscript(A.ctx, 'o1', check, heads);
      if (!ct) return 'old format';
      if (ct.mismatch) return ct.mismatch;
      return entriesText(transcriptEntries(ct.text).entries) === entriesText(transcriptEntries(fs.readFileSync(abs, 'utf-8')).entries) ? null : 'differs';
    };
    assert.equal((await verifyCloudCopy(bucket, 'p', home, 'o1', { verifyTranscript: verify })).ok, true);
    const last = (await b.list(logDir('p', 'o1', 'A'))).map((o) => o.key).sort().pop()!;
    b.objs.delete(last);
    const v = await verifyCloudCopy(bucket, 'p', home, 'o1', { verifyTranscript: verify });
    assert.equal(v.ok, false);
    assert.match((v as any).why, /blocks missing/);
  });
  test('没开跨电脑同步、别的设备有本机没拉的块 → 本机不写最终校验（null，catalog 保留原来的）', async () => {
    const { localCheck } = await import('../src/main/sessionLogSync.ts');
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('n', { shared: false }); const bb = B.local('n', { shared: false });
    write(a, M('m0')); await pushSession(A.ctx, 'n', a);
    write(bb, M('m0')); await pushSession(B.ctx, 'n', bb);
    add(bb, M('b1')); await pushSession(B.ctx, 'n', bb);
    add(a, M('a1')); await pushSession(A.ctx, 'n', a);
    assert.equal(localCheck(A.ctx, 'n', await headOf(b, 'n')), null);
  });
});

describe('审查（第 2 轮）：压实前后结果一致', () => {
  test('A、B 接上同一快照；B 传一条新消息，A 在拉取之前压实 → A 之后照样拉到 B 的那条（压实不推进读取进度）', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('q'); const bb = B.local('q');
    write(a, M('m0'));
    await pushSession(A.ctx, 'q', a);
    write(bb, M('m0'));
    await pushSession(B.ctx, 'q', bb);
    add(bb, M('from-B'));
    await pushSession(B.ctx, 'q', bb);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`a${i}`)); await pushSession(A.ctx, 'q', a); }
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 'q'))!.body.toString());
    assert.ok(ptr.covers.B >= 1, 'A 的快照覆盖了 B 的那块');
    assert.ok(!keys(a).includes('from-B'), '拉取之前 A 本机还没有');
    const r = await pullSession(A.ctx, 'q', a, await noteHeads(b, 'q'));
    assert.ok(r.down >= 1 || r.rejoined, `pull: ${JSON.stringify(r)}`);
    assert.ok(keys(a).includes('from-B'), 'A 拉到了 B 的消息');
    assert.deepEqual([...keys(a)].sort(), [...await cloudKeys(A, 'q')].sort());
    /* B 那边也一样 */
    await pullSession(B.ctx, 'q', bb, await noteHeads(b, 'q'));
    assert.deepEqual([...keys(bb)].sort(), [...keys(a)].sort());
  });
  test('B 的旧改写断网留在 pending，A 随后改写同一条并压实，B 恢复上传 → 云上仍是 A 的新内容', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('v'); const bb = B.local('v');
    write(a, M('m0'), M('r1', 'v0'));
    await pushSession(A.ctx, 'v', a);
    write(bb, M('m0'), M('r1', 'v0'));
    await pushSession(B.ctx, 'v', bb);
    write(bb, M('m0'), M('r1', 'old-from-B'));
    b.failPut = (k) => k.includes('/log/B/');
    await assert.rejects(pushSession(B.ctx, 'v', bb));
    b.failPut = null;
    write(a, M('m0'), M('r1', 'new-from-A'));
    await pushSession(A.ctx, 'v', a);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`a${i}`)); await pushSession(A.ctx, 'v', a); }
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 'v'))!.body.toString());
    assert.ok(ptr.versions?.key, '快照带着逐行版本');
    await pushSession(B.ctx, 'v', bb);   // B 上线，把早先那条改写传上去
    const content = (A2: Device) => materializeCloud(A2.ctx, 'v').then((c) => JSON.parse(c!.view.find((r) => r.key === 'r1')!.line).content);
    assert.equal(await content(A), 'new-from-A');
    const C = device(b, 'C');
    assert.equal(await content(C), 'new-from-A', '新设备从快照 + log 重放也是 A 的新内容');
    /* 和不压实、一次按 hlc 重放的结果一样：B 拉取后也变成 A 的那版 */
    await pullSession(B.ctx, 'v', bb, await noteHeads(b, 'v'));
    assert.equal(JSON.parse(fs.readFileSync(bb.file, 'utf-8').split('\n').find((l) => l.includes('"r1"'))!).content, 'new-from-A');
  });
  test('逐行版本损坏（和快照行数对不上 / 摘要不符）→ 不用，报错', async () => {
    const b = new FakeBucket(); const A = device(b, 'A'); const a = A.local('w');
    write(a, M('m0'));
    await pushSession(A.ctx, 'w', a);
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`a${i}`)); await pushSession(A.ctx, 'w', a); }
    const ptr = JSON.parse(b.objs.get(pointerKey('p', 'w'))!.body.toString());
    b.objs.get(ptr.versions.key)!.meta[SHA_META] = '0'.repeat(64);
    await assert.rejects(materializeCloud(A.ctx, 'w'), /sha256/);
  });
});

describe('审查（第 3 轮）：只改了版本的 put 也要写回索引', () => {
  test('本机 r1=new；先收到同样内容 new 的更新版本，下一批再收到版本更早的 old → 本机仍是 new', async () => {
    const { encodeBody, encodeOps, formatHlc, parseHlc, linePayload, logKey } = await import('../src/main/sessionLog.ts');
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('u');
    write(a, M('m0'), M('r1', 'new'));
    await pushSession(A.ctx, 'u', a);
    const mine = parseHlc(A.db.index('u').find((r) => r.key === 'r1')!.lineHlc || formatHlc(clockT, 0, 'A'))!;
    const putBlock = async (dev: string, content: string, ms: number) => {
      const enc = await encodeBody(encodeOps([{ op: 'put', id: 'r1', after: 'm0', ...linePayload(M('r1', content)), hlc: formatHlc(ms, 0, dev) }]));
      await b.put(logKey('p', 'u', dev, 1), enc.body, { type: 'x', meta: enc.meta });
    };
    await putBlock('B', 'new', mine.ms + 30_000);           // 版本 30：内容一样
    const r1 = await pullSession(A.ctx, 'u', a, { B: 1 });
    assert.equal(r1.down, 1);
    assert.equal(r1.applied, undefined, '正文没变，不改写本机文件');
    await putBlock('C', 'old', mine.ms + 20_000);           // 版本 20：更早的旧改写，晚到
    await pullSession(A.ctx, 'u', a, { B: 1, C: 1 });
    const line = fs.readFileSync(a.file, 'utf-8').split('\n').find((l) => l.includes('"r1"'))!;
    assert.equal(JSON.parse(line).content, 'new');
    assert.equal(JSON.parse((await materializeCloud(A.ctx, 'u'))!.view.find((r) => r.key === 'r1')!.line).content, 'new', '一次按 hlc 重放也是 new');
  });
});

describe('审查（第 4 轮）：只换了快照（没有新 log 块）时，别的设备也要跟上', () => {
  test('两台都是 m1,m2,m3；A 把大消息重排成 m1,m3,m2（退回快照）→ B 按 catalog 的 snapEpoch 发现并对齐，再拉不重复', async () => {
    const { knownEpoch } = await import('../src/main/sessionLogSync.ts');
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('o'); const bb = B.local('o');
    const big = 'x'.repeat(300 * 1024);
    write(a, M('m1'), M('m2', big), M('m3', big));
    await pushSession(A.ctx, 'o', a);
    write(bb, M('m1'), M('m2', big), M('m3', big));
    await pushSession(B.ctx, 'o', bb);
    const heads0 = await noteHeads(b, 'o');
    write(a, M('m1'), M('m3', big), M('m2', big));
    const up = await pushSession(A.ctx, 'o', a);
    assert.ok(up.snapshot, '重排退回快照');
    assert.deepEqual(await cloudKeys(A, 'o'), ['m1', 'm3', 'm2']);
    assert.deepEqual(await headOf(b, 'o'), heads0, '没有新的 log 块（logHead 不变）');
    const epoch = knownEpoch(A.ctx, 'o');
    assert.ok(epoch >= 1, 'A 写进 catalog 的快照代数加了一');
    /* B：catalog 的 logHead 没变，但 snapEpoch 变大了 */
    const r = await pullSession(B.ctx, 'o', bb, await noteHeads(b, 'o'), epoch);
    assert.ok(r.rejoined, JSON.stringify(r));
    assert.deepEqual(keys(bb), ['m1', 'm3', 'm2']);
    const again = await pullSession(B.ctx, 'o', bb, await noteHeads(b, 'o'), epoch);
    assert.ok(!again.rejoined && !again.applied, '对齐之后不再重复');
    /* 之后照常按 log 同步：B 再加一条，A 拉得到，顺序一致 */
    add(bb, M('b4'));
    await pushSession(B.ctx, 'o', bb);
    await pullSession(A.ctx, 'o', a, await noteHeads(b, 'o'), knownEpoch(B.ctx, 'o'));
    assert.deepEqual(keys(a), ['m1', 'm3', 'm2', 'b4']);
    assert.deepEqual(keys(bb), keys(a));
    /* 压实不改代数（只是把 log 收进来） */
    for (let i = 1; i <= COMPACT_BLOCKS + 1; i++) { add(a, M(`a${i}`)); await pushSession(A.ctx, 'o', a); }
    assert.equal(JSON.parse(b.objs.get(pointerKey('p', 'o'))!.body.toString()).epoch, epoch);
  });
  test('删了云端备份重新迁移后代数从 0 开始，不会每轮都重新对齐', async () => {
    const db = new SyncDb(':memory:');
    db.setMeta('ptrEpoch:z', '3'); db.setMeta('epoch:z', '3'); db.setMeta('mirror:z', '1');
    db.forgetSession('z');
    assert.equal(db.getMeta('ptrEpoch:z'), null);
    assert.equal(db.getMeta('epoch:z'), null);
    assert.equal(db.getMeta('mirror:z'), null);
  });
});

describe('审查（第 5 轮）：下载期间本机写了新消息，不能被同步盖掉', () => {
  /** 桶的 get 碰到匹配的 key 时先跑一次 fn（模拟「下载期间本机这一轮结束、新消息落了盘」） */
  const duringGet = (b: FakeBucket, match: (k: string) => boolean, fn: () => void) => {
    const orig = b.get.bind(b);
    let fired = false;
    b.get = async (k: string) => { if (!fired && match(k)) { fired = true; fn(); } return orig(k); };
    return () => { b.get = orig; };
  };
  test('拉取：A 改写 m1，B 下载这块期间本机新增一条 → 这次推迟、游标不动；下一轮两条都在', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('d'); const bb = B.local('d');
    write(a, M('m0'), M('m1', 'v1'));
    await pushSession(A.ctx, 'd', a);
    write(bb, M('m0'), M('m1', 'v1'));
    await pushSession(B.ctx, 'd', bb);
    write(a, M('m0'), M('m1', 'v2'));
    await pushSession(A.ctx, 'd', a);
    const undo = duringGet(b, (k) => k.includes('/log/A/'), () => add(bb, M('b-new')));
    const r = await pullSession(B.ctx, 'd', bb, await noteHeads(b, 'd'));
    undo();
    assert.match(r.deferred || '', /changed while downloading/);
    assert.ok(keys(bb).includes('b-new'), '本机刚写的那条还在');
    assert.equal(B.db.cursors('d').get('A'), undefined, '游标没推进');
    /* 下一轮：先传本机的，再拉 */
    await pushSession(B.ctx, 'd', bb);
    await pullSession(B.ctx, 'd', bb, await noteHeads(b, 'd'));
    assert.ok(keys(bb).includes('b-new'));
    assert.equal(JSON.parse(fs.readFileSync(bb.file, 'utf-8').split('\n').find((l) => l.includes('"m1"'))!).content, 'v2');
    assert.ok((await cloudKeys(A, 'd')).includes('b-new'), '云上也有这条');
  });
  test('按新快照对齐（代数变大）：下载快照期间本机新增一条 → 不对齐、不丢；下一轮对齐后两边都有', async () => {
    const { knownEpoch } = await import('../src/main/sessionLogSync.ts');
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('e'); const bb = B.local('e');
    const big = 'x'.repeat(300 * 1024);
    write(a, M('m1'), M('m2', big), M('m3', big));
    await pushSession(A.ctx, 'e', a);
    write(bb, M('m1'), M('m2', big), M('m3', big));
    await pushSession(B.ctx, 'e', bb);
    write(a, M('m1'), M('m3', big), M('m2', big));
    await pushSession(A.ctx, 'e', a);
    const undo = duringGet(b, (k) => k.includes('/snapshot/'), () => add(bb, M('b-new')));
    const r = await pullSession(B.ctx, 'e', bb, await noteHeads(b, 'e'), knownEpoch(A.ctx, 'e'));
    undo();
    assert.match(r.deferred || '', /changed while downloading/);
    assert.ok(keys(bb).includes('b-new'));
    await pushSession(B.ctx, 'e', bb);
    await pullSession(B.ctx, 'e', bb, await noteHeads(b, 'e'), knownEpoch(A.ctx, 'e'));
    assert.ok(keys(bb).includes('b-new'), '对齐之后本机那条还在');
    assert.deepEqual(keys(bb).filter((k) => k !== 'b-new'), ['m1', 'm3', 'm2']);
  });
  test('第一次接上（开了跨电脑同步）：下载云上那份期间本机新增一条 → 不改写，下一轮接上后这条在', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A'); const B = device(b, 'B');
    const a = A.local('j'); const bb = B.local('j');
    write(a, M('m0'), M('a1'));
    await pushSession(A.ctx, 'j', a);
    write(bb, M('m0'));
    const undo = duringGet(b, (k) => k.includes('/snapshot/'), () => add(bb, M('b-new')));
    const r = await pushSession(B.ctx, 'j', bb);
    undo();
    assert.match(r.deferred || '', /changed while downloading/);
    assert.deepEqual(keys(bb), ['m0', 'b-new']);
    await pushSession(B.ctx, 'j', bb);
    assert.ok(keys(bb).includes('b-new') && keys(bb).includes('a1'));
    assert.ok((await cloudKeys(A, 'j')).includes('b-new'));
  });
  test('第一次迁移（桶里老文件有本机没有的行、开了跨电脑同步）：写快照期间本机新增一条 → 不改写、不丢，之后对齐补上老文件的行', async () => {
    const b = new FakeBucket();
    const A = device(b, 'A');
    const a = A.local('mg');
    write(a, M('m0'));
    await b.put(legacyKeys('p', 'mg').transcript, Buffer.from(`${M('m0')}\n${M('old-only')}\n`), { type: 'x' });
    const undo = duringGet(b, (k) => k.includes('/snapshot/'), () => add(a, M('a-new')));
    const r = await pushSession(A.ctx, 'mg', a);
    undo();
    assert.equal(r.established, 'migrated');
    assert.ok(keys(a).includes('a-new'), '本机刚写的那条没被盖掉');
    await pushSession(A.ctx, 'mg', a);                       // 把 a-new 传上去
    await pullSession(A.ctx, 'mg', a, await noteHeads(b, 'mg'));   // 再按云上那份对齐
    assert.ok(keys(a).includes('a-new') && keys(a).includes('old-only'), JSON.stringify(keys(a)));
    assert.ok((await cloudKeys(A, 'mg')).includes('a-new'));
  });
});

describe('审查（第 6 轮）：换了备份桶 / 前缀，同步状态按目标分开', () => {
  test('先同步到 old，改成 new → new 下整份备份（能恢复全部历史）；再切回 old → 接着增量，不重传', async () => {
    const { openSyncDb, syncDbFileFor } = await import('../src/main/syncDb.ts');
    const home = tmp();
    const b = new FakeBucket();
    const target = (prefix: string) => ({ endpoint: '', region: 'cn-northwest-1', bucket: 'kyn-files', prefix });
    const dbs = new Map<string, SyncDb>();
    const ctxFor = (prefix: string): LogCtx => {
      const file = syncDbFileFor(target(prefix));
      if (!dbs.has(file)) dbs.set(file, openSyncDb(home, target(prefix)));
      return { bucket: b, db: dbs.get(file)!, prefix, device: 'A', clock: new HlcClock('A', now), now, log: () => {} };
    };
    const A = device(b, 'A');
    const a = A.local('t', { shared: false });
    write(a, M('m1'), M('m2'));
    await pushSession(ctxFor('old'), 't', a);
    assert.deepEqual((await cloudTranscript(ctxFor('old'), 't'))!.cloud.view.map((r) => r.key), ['m1', 'm2']);
    /* 换前缀：新位置是新的一份状态 → 第一次同步，整份传上去 */
    assert.notEqual(syncDbFileFor(target('old')), syncDbFileFor(target('new')));
    assert.equal(syncDbFileFor(target('/new/')), syncDbFileFor(target('new')), '前缀首尾的 / 不算');
    const up = await pushSession(ctxFor('new'), 't', a);
    assert.equal(up.established, 'migrated');
    const restored = await cloudTranscript(ctxFor('new'), 't');
    assert.ok(restored, '新位置有快照');
    assert.deepEqual(restored!.cloud.view.map((r) => r.key), ['m1', 'm2'], '新位置能恢复全部历史');
    add(a, M('m3'));
    await pushSession(ctxFor('new'), 't', a);
    assert.deepEqual((await cloudTranscript(ctxFor('new'), 't'))!.cloud.view.map((r) => r.key), ['m1', 'm2', 'm3']);
    /* 切回 old：接着用 old 那份状态，只传新增的 m3 */
    const back = await pushSession(ctxFor('old'), 't', a);
    assert.equal(back.established, undefined, '不当成第一次');
    assert.equal(back.up, 1, '只传新增的那一条');
    assert.deepEqual((await cloudTranscript(ctxFor('old'), 't'))!.cloud.view.map((r) => r.key), ['m1', 'm2', 'm3']);
    /* 换桶同理是另一份 */
    assert.notEqual(syncDbFileFor({ ...target('old'), bucket: 'other' }), syncDbFileFor(target('old')));
    for (const db of dbs.values()) db.close();
  });
});

describe('合并按消息时间排、一问一答不拆开（2026-12-16 实测 s_1792550941538_1eubnn）', () => {
  /* 本机 D：17:49:04 问 ystgtc、17:51:18 答；Mac M：17:49:54 问 dlpg1e、17:50:53 答 */
  const J = (m: object) => JSON.stringify(m);
  const Q1 = { id: 'user_1797414544849_ystgtc', role: 'user', content: '本机的问题', ts: 1797414544849 };
  const A1 = { id: 'a_1797414678813', role: 'assistant', content: '本机的回答', ts: 1797414678813, replyTo: Q1.id, replyComplete: true, turnUsage: { in: 10 } };
  const Q2 = { id: 'user_1797414593955_dlpg1e', role: 'user', content: 'Mac 的问题', ts: 1797414593955 };
  const A2 = { id: 'a_1797414653081', role: 'assistant', content: 'Mac 的回答', ts: 1797414653081, replyTo: Q2.id, replyComplete: true };
  const H0 = { id: 'h0', role: 'user', content: '之前的问题', ts: 1797400000000 };
  const WANT = ['h0', Q1.id, A1.id, Q2.id, A2.id];

  async function twoDevices(dBusy: () => boolean) {
    const b = new FakeBucket();
    const D = device(b, 'D'); const Mc = device(b, 'M');
    const d = D.local('s', { busy: dBusy }); const m = Mc.local('s');
    write(d, J(H0));
    await pushSession(D.ctx, 's', d);
    write(m, J(H0));
    await pushSession(Mc.ctx, 's', m);
    return { b, D, Mc, d, m };
  }
  /** 按实测的先后：两台交错着问、答、同步 */
  async function incident(dBusy: () => boolean) {
    const t = await twoDevices(dBusy);
    const { b, D, Mc, d, m } = t;
    add(d, J(Q1)); await pushSession(D.ctx, 's', d);                     // 本机问（这一轮开始）
    add(m, J(Q2)); await pushSession(Mc.ctx, 's', m);                    // Mac 问
    await pullSession(D.ctx, 's', d, await headOf(b, 's'));              // 本机拉到 Mac 的问题
    add(m, J(A2)); await pushSession(Mc.ctx, 's', m);                    // Mac 答
    await pullSession(Mc.ctx, 's', m, await headOf(b, 's'));             // Mac 拉到本机的问题
    add(d, J(A1)); await pushSession(D.ctx, 's', d);                     // 本机这一轮完成：回答追加在末尾，上传前按轮排好
    await pullSession(D.ctx, 's', d, await headOf(b, 's'));              // 本机拉到 Mac 的回答
    /* 再来两轮：各自把重排传上去 / 拉到对方的 */
    for (let i = 0; i < 2; i++) {
      await pushSession(Mc.ctx, 's', m); await pullSession(Mc.ctx, 's', m, await headOf(b, 's'), knownEpoch(D.ctx, 's'));
      await pushSession(D.ctx, 's', d); await pullSession(D.ctx, 's', d, await headOf(b, 's'), knownEpoch(Mc.ctx, 's'));
    }
    return t;
  }
  test('两台交错的两组问答：两台各自合并后都是 ystgtc → a_…678813 → dlpg1e → a_…653081，云上一样；标记没丢', async () => {
    const { b, D, Mc, d, m } = await incident(() => false);
    assert.deepEqual(keys(d), WANT);
    assert.deepEqual(keys(m), WANT);
    assert.deepEqual(await cloudKeys(D, 's'), WANT);
    const a1 = JSON.parse(fs.readFileSync(d.file, 'utf-8').split(/\r?\n/).find((l) => l.includes(A1.id))!);
    assert.equal(a1.replyComplete, true);
    assert.deepEqual(a1.turnUsage, { in: 10 });
    assert.equal(fs.readFileSync(m.file, 'utf-8'), fs.readFileSync(d.file, 'utf-8'), '两台逐字节一样');
    /* 稳定：再各来一轮，什么都不传、不改写（不会两台互相改来改去） */
    const puts = b.puts.length; const rw = d.rewrites.length + m.rewrites.length;
    for (const [dev, s, other] of [[D, d, Mc], [Mc, m, D]] as const) {
      await pushSession(dev.ctx, 's', s);
      await pullSession(dev.ctx, 's', s, await headOf(b, 's'), knownEpoch(other.ctx, 's'));
    }
    assert.equal(b.puts.length, puts);
    assert.equal(d.rewrites.length + m.rewrites.length, rw);
  });
  test('本机这一轮正在跑（会话忙）时照样合并，回答完成后仍紧跟它的问题', async () => {
    let busy = true;
    const { D, d, m } = await incident(() => busy);
    busy = false;
    assert.deepEqual(keys(d), WANT);
    assert.deepEqual(keys(m), WANT);
    assert.deepEqual(await cloudKeys(D, 's'), WANT);
  });
  test('拉到一条比本机最后一条早的问答（不是纯追加）→ 改写插到正确位置', async () => {
    const { b, D, Mc, d, m } = await twoDevices(() => false);
    add(m, J(Q1));
    add(m, J({ ...A1, replyTo: Q1.id }));
    await pushSession(Mc.ctx, 's', m);
    add(d, J(Q2), J(A2));   // 本机后问后答，先传
    await pushSession(D.ctx, 's', d);
    const r = await pullSession(D.ctx, 's', d, await headOf(b, 's'));
    assert.equal(r.applied, 'rewrite');
    assert.deepEqual(keys(d), WANT);
    void D;
  });
  test('对方的问答都比本机最后一条晚 → 仍是纯追加（不改写）', async () => {
    const { b, D, Mc, d, m } = await twoDevices(() => false);
    add(d, J(Q1), J(A1)); await pushSession(D.ctx, 's', d);
    await pullSession(Mc.ctx, 's', m, await headOf(b, 's'));
    add(m, J(Q2), J(A2)); await pushSession(Mc.ctx, 's', m);
    const r = await pullSession(D.ctx, 's', d, await headOf(b, 's'));
    assert.equal(r.applied, 'append');
    assert.deepEqual(d.rewrites, []);
    assert.deepEqual(keys(d), [H0.id, Q1.id, A1.id, Q2.id, A2.id]);
  });
});
