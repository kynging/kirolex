import assert from 'node:assert/strict';
import { afterEach, describe, mock, test } from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { putObject, getObject, type S3Creds } from '../src/main/s3Client.ts';
import { SyncRounds } from '../src/main/syncRound.ts';
import type { RunLock } from '../src/main/awsProfileCreds.ts';

/*
 * 审查意见（2026-11-26）：上传前 round.stage() 之后，`await putObject()` 期间看门狗收不到任何进展 ——
 * 慢网下一个大文件正常地传超过上限（例：64 MB / 64 KB/s ≈ 17 分钟 > 15 分钟）就被放弃，传完也被 checkLive 拒掉，
 * 不写 state，下一轮再从头传，永远传不完。
 * 现在 S3 请求在真有数据流动时调 `creds.progress`（上传分块交给系统后、下载每收到一块），这一轮的凭证把它接到
 * `round.progress()`：有进展就重新计时；停住不动的照样到点放弃、放锁。
 *
 * 组合测试：真的 s3Client + 真的 SyncRounds。上传 / 下载「一直有进展、总时长远超上限」那两条跑在固定节奏的假传输 + 可控时钟上
 * （和机器快慢无关）；「传到一半停住」那条用真的本机回环（停住不依赖速度）。
 */

const base: S3Creds = { accessKeyId: 'AKIA', secretAccessKey: 's', region: 'us-east-1', bucket: 'b' };

function makeLock(): RunLock & { value: boolean } {
  const l = { value: false, get held() { return l.value; }, set held(v: boolean) { l.value = v; } };
  return l;
}

let server: http.Server | null = null;
let timers: Array<ReturnType<typeof setInterval>> = [];
afterEach(() => {
  mock.timers.reset();
  for (const t of timers) clearInterval(t);
  timers = [];
  mock.restoreAll(); server?.closeAllConnections(); server?.close(); server = null;
});

/** 假 S3：上传按 `bytesPerTick` / 10ms 限速读（stallAfter 之后再也不读）；GET 回 `download` 字节，同样限速发。 */
async function slowS3(opts: { bytesPerTick: number; stallAfter?: number; download?: number }) {
  const got = { bytes: 0, done: false };
  server = await new Promise<http.Server>((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.method === 'GET') {
        const total = opts.download || 0;
        res.writeHead(200, { 'content-length': String(total) });
        let sent = 0;
        const t = setInterval(() => {
          const n = Math.min(opts.bytesPerTick, total - sent);
          res.write(Buffer.alloc(n));
          sent += n;
          if (sent >= total) { clearInterval(t); res.end(); }
        }, 10);
        timers.push(t);
        return;
      }
      req.pause();
      const t = setInterval(() => {
        if (opts.stallAfter !== undefined && got.bytes >= opts.stallAfter) return;   // 停住：再也不读
        let n = 0;
        let c: Buffer | null;
        while (n < opts.bytesPerTick && (c = req.read(Math.min(16 * 1024, opts.bytesPerTick - n))) !== null) { got.bytes += c.length; n += c.length; }
      }, 10);
      timers.push(t);
      req.on('end', () => { clearInterval(t); got.done = true; res.writeHead(200); res.end(); });
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  mock.method(https, 'request', (o: any, cb: any) => http.request({ ...o, host: '127.0.0.1', port }, cb));
  return got;
}

/** 和 runS3SyncRound 一样：这一轮的凭证挂 live / progress。 */
const roundCreds = (round: any): S3Creds => ({ ...base, live: () => round.check(), progress: () => round.progress() });

/* ── 确定节奏的假传输 + 可控时钟（上传 / 下载那两条用，见那两条前面的说明） ── */
const LIMIT = 150;                // 看门狗上限（模拟时钟的毫秒）
const EVERY = LIMIT / 3;          // 每 50ms 恰好写出 / 收到一块
const CHUNK = 64 * 1024;          // = s3Client 上传分块的大小，一次 write 一块
const CHUNKS = 30;                // 总时长 30 × 50 = 1500ms = 上限 × 10

/** 一个按固定节奏走的 ClientRequest：上传每 EVERY 毫秒才有一块真的写出去（write 回调），全写完再回响应；下载每 EVERY 毫秒给一块。 */
function pacedTransport() {
  const t = { writtenChunks: 0, writtenBytes: 0 };
  mock.method(https, 'request', (opts: any, onRes: any) => {
    const req = new EventEmitter() as any;
    const pending: Array<{ n: number; cb: () => void }> = [];
    let ended = false;
    let responded = false;
    const respond = (status: number, body: Buffer[]) => {
      if (responded) return;
      responded = true;
      const res = new EventEmitter() as any;
      res.statusCode = status;
      res.headers = { 'content-length': String(body.reduce((a, b) => a + b.length, 0)) };
      res.complete = false;
      onRes(res);
      let i = 0;
      const next = () => setTimeout(() => {
        if (i < body.length) { res.emit('data', body[i++]); next(); return; }
        res.complete = true;
        res.emit('end');
        res.emit('close');
      }, EVERY);
      next();
    };
    const drain = () => setTimeout(() => {
      const w = pending.shift();
      if (!w) return;
      t.writtenChunks += 1;
      t.writtenBytes += w.n;
      w.cb();
      if (pending.length) drain();
      else if (ended) respond(200, []);
    }, EVERY);
    req.write = (chunk: Buffer, cb?: () => void) => {
      pending.push({ n: chunk.length, cb: cb || (() => {}) });
      if (pending.length === 1) drain();
      return true;
    };
    req.end = () => {
      ended = true;
      if (opts.method === 'GET') respond(200, Array.from({ length: CHUNKS }, () => Buffer.alloc(CHUNK)));
      return req;
    };
    req.setTimeout = () => req;
    req.destroy = () => { pending.length = 0; return req; };
    return req;
  });
  return t;
}

/** 让模拟时钟一步一步走（每步 EVERY 毫秒），每步之后让 Promise 链跑完；直到这一轮结束。 */
async function drive<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.finally(() => { done = true; }).catch(() => {});
  for (let i = 0; i < CHUNKS * 4 && !done; i++) {
    mock.timers.tick(EVERY);
    for (let k = 0; k < 5; k++) await new Promise<void>((r) => setImmediate(r));
  }
  assert.ok(done, '模拟时钟走完了这一轮还没结束');
  return p;
}

/** 真的 putObject / getObject + 真的 SyncRounds，在固定节奏的传输上跑一轮。 */
async function pacedRound(opts: { method: 'PUT' | 'GET'; withProgress: boolean }) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const t = pacedTransport();
  const lock = makeLock();
  const logs: string[] = [];
  const rounds = new SyncRounds({ limitMs: LIMIT, log: (_l, m) => logs.push(m) });
  const wrote: string[] = [];
  let progressCalls = 0;
  const t0 = Date.now();
  let elapsed = 0;
  const r = await drive(rounds.run(lock, '定时', async (round) => {
    const creds: S3Creds = {
      ...base, live: () => round.check(),
      ...(opts.withProgress ? { progress: () => { progressCalls += 1; round.progress(); } } : null),
    };
    round.stage(opts.method === 'PUT' ? '上传 sessions/s1/transcript.jsonl' : '合并 s1：下载 files/a.bin');
    round.check();
    let n: number | string = 'ok';
    if (opts.method === 'PUT') await putObject(creds, 'k', Buffer.alloc(CHUNKS * CHUNK));
    else n = (await getObject(creds, 'k')).length;
    elapsed = Date.now() - t0;
    round.check();
    wrote.push('state');
    return n;
  }, () => 'abandoned' as const));
  return { r, t, lock, logs, wrote, progressCalls, elapsed };
}

describe('看门狗认得传输进展', () => {
  /*
   * 下面两条（上传 / 下载）原来靠「本机回环传输恰好够慢」制造前提，机器快 / 负载低时传得太快，
   * 前提不成立就判失败（2026-12-11 看板上随机挂，挡了别的任务合并）。而且上传时客户端看到的「写完一块」
   * 跟着 socket 缓冲一阵一阵来、不跟服务端读的节奏 —— 光调服务端节奏也定不住。
   * 现在用固定节奏的假传输（pacedTransport）+ 可控时钟（mock.timers 接管 setTimeout / Date）：
   * 每 LIMIT/3 毫秒恰好写出 / 收到一块，总时长恰好是 CHUNKS × LIMIT/3（远超上限），和机器快慢无关。
   * 每条都配一条对照：同样的节奏、不报进展 → 必须被放弃，证明这个前提真能测出东西（不会假绿）。
   */
  test('持续正常上传、总时长远超看门狗上限 → 这一轮跑完，传完之后照常往下走（写 state）', async () => {
    const out = await pacedRound({ method: 'PUT', withProgress: true });
    assert.ok(out.elapsed >= LIMIT * 5, `前提：总时长 ${out.elapsed}ms 要远超上限 ${LIMIT}ms`);
    assert.ok(out.progressCalls >= CHUNKS, `前提：传输期间一直有进展（${out.progressCalls} 次）`);
    assert.equal(out.r, 'ok', `正常在传的上传被看门狗放弃了：${out.logs.join(' | ')}`);
    assert.equal(out.t.writtenChunks, CHUNKS);
    assert.equal(out.t.writtenBytes, CHUNKS * CHUNK);
    assert.deepEqual(out.wrote, ['state']);
    assert.equal(out.lock.value, false);
  });

  test('对照：同样节奏的上传、不报进展 → 被看门狗放弃（证明上一条的前提成立）', async () => {
    const out = await pacedRound({ method: 'PUT', withProgress: false });
    assert.equal(out.r, 'abandoned');
    assert.ok(out.logs.some((m) => /看门狗/.test(m)));
    assert.deepEqual(out.wrote, []);
    assert.equal(out.lock.value, false);
  });

  test('持续正常下载（慢）、总时长远超上限 → 不被放弃', async () => {
    const out = await pacedRound({ method: 'GET', withProgress: true });
    assert.ok(out.elapsed >= LIMIT * 5, `前提：总时长 ${out.elapsed}ms 要远超上限 ${LIMIT}ms`);
    assert.ok(out.progressCalls >= CHUNKS, `前提：传输期间一直有进展（${out.progressCalls} 次）`);
    assert.equal(out.r, CHUNKS * CHUNK, `正常在下载被看门狗放弃了：${out.logs.join(' | ')}`);
    assert.deepEqual(out.wrote, ['state']);
    assert.equal(out.lock.value, false);
  });

  test('对照：同样节奏的下载、不报进展 → 被看门狗放弃', async () => {
    const out = await pacedRound({ method: 'GET', withProgress: false });
    assert.equal(out.r, 'abandoned');
    assert.deepEqual(out.wrote, []);
    assert.equal(out.lock.value, false);
  });

  test('上传传到一半停住不动 → 照样到点放弃、放锁', async () => {
    const LIMIT = 150;
    await slowS3({ bytesPerTick: 256 * 1024, stallAfter: 1024 * 1024 });
    const lock = makeLock();
    const logs: string[] = [];
    const rounds = new SyncRounds({ limitMs: LIMIT, log: (_l, m) => logs.push(m) });
    const wrote: string[] = [];
    const r = await rounds.run(lock, '定时', async (round) => {
      round.stage('上传 big');
      await putObject(roundCreds(round), 'k', Buffer.alloc(32 * 1024 * 1024));
      round.check();
      wrote.push('state');
      return 'ok';
    }, () => 'abandoned');
    assert.equal(r, 'abandoned');
    assert.equal(lock.value, false);
    assert.ok(logs.some((m) => /看门狗/.test(m) && /上传 big/.test(m)));
    assert.deepEqual(wrote, []);
  });

  test('被放弃之后的进展不会让这一轮复活', async () => {
    const lock = makeLock();
    const rounds = new SyncRounds({ limitMs: 50, log: () => {} });
    let late: any = null;
    const r = await rounds.run(lock, '定时', async (round) => {
      late = round;
      await new Promise(() => {});
      return 'ok';
    }, () => 'abandoned');
    assert.equal(r, 'abandoned');
    late.progress();
    assert.equal(late.abandoned, true);
    assert.throws(() => late.check());
    assert.equal(lock.value, false);
  });
});

describe('index.ts 接线', () => {
  test('这一轮的凭证把 S3 的传输进展接到看门狗', () => {
    const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/main/index.ts'), 'utf8');
    assert.match(M, /const creds = resolved\.creds \? \{ \.\.\.resolved\.creds, live: \(\) => round\.check\(\), progress: \(\) => round\.progress\(\) \} : undefined;/);
  });
});
