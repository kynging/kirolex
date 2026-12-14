import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { SyncRounds, runSyncItem, withDeadline, RoundAbandoned, type SyncRound } from '../src/main/syncRound.ts';
import type { RunLock } from '../src/main/awsProfileCreds.ts';
import type { S3Creds } from '../src/main/s3Client.ts';

/*
 * 2026-12-14（Mac，KiroLex 9b07edf，main-20261213-225614.log）：14:57:59Z 整轮同步正常结束之后，从 15:01:26Z 起每 5 分钟一条
 * 「跳过这一次同步（定时）：上一次备份操作还在跑（恢复 / 删除备份等）」，9 个多小时 114 次、一次备份都没跑；期间没有任何恢复 / 删除记录。
 * 占住 syncRunning 的是共用 syncLock 的**单项同步**（syncSchedulesNow / syncBgJobsNow / syncAppearanceNow）：
 * 它们经 lockThenResolve 拿锁，取凭证或 S3 请求永远不返回时 finally 不执行，锁永远不放，而且没有日志 —— 看门狗只管整轮。
 *
 * 现在所有占 syncLock 的路径都走 SyncRounds.run（runSyncItem）：开始 / 结束日志带操作名；10 分钟没进展就放锁、记 WARN；
 * 被放弃那次晚到的结果不再改锁（锁只由 run 放一次）、不再写盘（凭证挂 live）；跳过日志写清谁占着锁、占了多久。
 */

function makeLock(): RunLock & { value: boolean } {
  const l = { value: false, get held() { return l.value; }, set held(v: boolean) { l.value = v; } };
  return l;
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const creds: S3Creds = { accessKeyId: 'AKIA', secretAccessKey: 's', region: 'us-east-1', bucket: 'b' };
const cfg = { prefix: 'p' } as any;

/** 和 index.ts 一样的一套：一把锁、一个 SyncRounds、日志收进数组。 */
function harness(itemLimitMs = 80) {
  const lock = makeLock();
  const logs: Array<{ level: string; msg: string }> = [];
  const rounds = new SyncRounds({
    limitMs: 10_000,
    log: (level, msg) => logs.push({ level, msg }),
    trace: (msg) => logs.push({ level: 'info', msg }),
  });
  /** 整轮同步（定时）：和 runS3Sync 一样走 rounds.run；锁被占着时打「跳过」 */
  const fullSync = () => rounds.run(lock, '定时', async () => 'ran', () => 'abandoned', { op: '整轮同步' });
  return { lock, logs, rounds, fullSync, itemLimitMs };
}

describe('单项同步（定时任务 / 外观）卡住：超时放锁，下一次定时同步能跑', () => {
  test('syncSchedulesNow：假 S3 永远不返回 → 到点放锁、记 WARN（写明操作、卡了多久）；下一次定时同步能跑；晚到的结果不再改锁', async () => {
    const h = harness();
    const s3 = deferred<number>();
    let lateWrote = false;
    const item = runSyncItem(h.rounds, h.lock, '定时任务同步', {
      resolveCreds: async () => ({ creds, cfg }),
      limitMs: h.itemLimitMs,
    }, async (c) => {
      await s3.promise;                 // 假 S3：永远不返回（直到测试最后才放）
      c.live?.();                       // 和 s3Client 一样：收到响应后核对这一轮还算数
      lateWrote = true;                 // 晚到还能走到这里 = 写盘了
    });
    assert.equal(h.lock.value, true, '跑的时候占着锁');
    /* 卡着的时候来一次定时同步：被跳过，日志写清谁占着锁、占了多久 */
    assert.equal(await h.fullSync(), null);
    const skip = h.logs.find((l) => /跳过这一次同步（定时）/.test(l.msg));
    assert.ok(skip, '要有跳过日志');
    assert.match(skip!.msg, /定时任务同步/, '跳过日志要写出占锁的是谁');
    assert.match(skip!.msg, /已占 \d+\.\d 分钟/, '跳过日志要写出占了多久');

    assert.equal(await item, 'abandoned');
    assert.equal(h.lock.value, false, '超时后锁要放掉');
    const warn = h.logs.find((l) => l.level === 'warn');
    assert.ok(warn, '要记一条 WARN');
    assert.match(warn!.msg, /定时任务同步/);
    assert.match(warn!.msg, /卡在「定时任务同步」/);
    assert.match(warn!.msg, /\d+\.\d 分钟没有进展/);

    /* 下一次定时同步能跑 */
    assert.equal(await h.fullSync(), 'ran');
    /* 新的一轮占着锁时，被放弃那次晚到：不改锁、不写盘 */
    const block = deferred<void>();
    const next = h.rounds.run(h.lock, '定时', async () => { await block.promise; return 'ran'; }, () => 'abandoned', { op: '整轮同步' });
    s3.resolve(1);
    await sleep(20);
    assert.equal(h.lock.value, true, '被放弃那次晚到把新一轮的锁放掉了');
    assert.equal(lateWrote, false, '被放弃那次晚到之后还写了盘');
    block.resolve();
    assert.equal(await next, 'ran');
    assert.equal(h.lock.value, false);
  });

  test('syncAppearanceNow：假取凭证永远不返回 → 到点放锁；下一次定时同步能跑；取凭证晚到也不跑同步、不改锁', async () => {
    const h = harness();
    const credsWait = deferred<{ creds?: S3Creds; cfg: any }>();
    let synced = false;
    const item = runSyncItem(h.rounds, h.lock, '外观同步', {
      resolveCreds: () => credsWait.promise,
      limitMs: h.itemLimitMs,
    }, async () => { synced = true; });
    assert.equal(await h.fullSync(), null, '卡着的时候定时同步被跳过');
    assert.ok(h.logs.some((l) => /跳过这一次同步（定时）/.test(l.msg) && /外观同步/.test(l.msg) && /取凭证/.test(l.msg)));
    assert.equal(await item, 'abandoned');
    assert.equal(h.lock.value, false);
    assert.ok(h.logs.some((l) => l.level === 'warn' && /外观同步/.test(l.msg) && /卡在「取凭证」/.test(l.msg)));
    assert.equal(await h.fullSync(), 'ran', '下一次定时同步能跑');

    const block = deferred<void>();
    const next = h.rounds.run(h.lock, '定时', async () => { await block.promise; return 'ran'; }, () => 'abandoned', { op: '整轮同步' });
    credsWait.resolve({ creds, cfg });
    await sleep(20);
    assert.equal(synced, false, '取凭证晚到之后还跑了同步');
    assert.equal(h.lock.value, true, '取凭证晚到把新一轮的锁放掉了');
    block.resolve();
    await next;
  });

  test('开始 / 结束日志带操作名；锁被占着时单项同步返回 busy（调用方稍后再试），不刷跳过日志', async () => {
    const h = harness(10_000);
    const r = await runSyncItem(h.rounds, h.lock, '后台任务同步', { resolveCreds: async () => ({ creds, cfg }), limitMs: 10_000 }, async () => {});
    assert.equal(r, 'ok');
    assert.ok(h.logs.some((l) => /开始/.test(l.msg) && /后台任务同步/.test(l.msg)), JSON.stringify(h.logs));
    assert.ok(h.logs.some((l) => /结束/.test(l.msg) && /后台任务同步/.test(l.msg)));
    const block = deferred<void>();
    const full = h.rounds.run(h.lock, '定时', async () => { await block.promise; return 'ran'; }, () => 'abandoned', { op: '整轮同步' });
    const before = h.logs.length;
    assert.equal(await runSyncItem(h.rounds, h.lock, '定时任务同步', { resolveCreds: async () => ({ creds, cfg }), limitMs: 10_000 }, async () => {}), 'busy');
    assert.equal(h.logs.slice(before).some((l) => /跳过/.test(l.msg)), false);
    block.resolve();
    await full;
  });

  test('取凭证有问题（配置缺项 / 取不到）→ problem，不跑同步、放锁', async () => {
    const h = harness();
    let synced = false;
    const r = await runSyncItem(h.rounds, h.lock, '外观同步', { resolveCreds: async () => ({ problem: 'no', cfg }), limitMs: 1000 }, async () => { synced = true; });
    assert.equal(r, 'problem');
    assert.equal(synced, false);
    assert.equal(h.lock.value, false);
  });

  test('单项同步交给子流程的凭证挂着 live / progress：被放弃之后 live 抛 RoundAbandoned', async () => {
    const h = harness(60);
    let got: S3Creds | null = null;
    const gate = deferred<void>();
    const r = await runSyncItem(h.rounds, h.lock, '定时任务同步', { resolveCreds: async () => ({ creds, cfg }), limitMs: 60 }, async (c) => { got = c; await gate.promise; });
    assert.equal(r, 'abandoned');
    assert.ok(got);
    assert.throws(() => got!.live!(), RoundAbandoned);
    assert.equal(typeof got!.progress, 'function');
  });
});

describe('卡住的状态：同一个操作连续被放弃 → 界面显示「备份卡住」', () => {
  test('连续两次被放弃才算卡住；N 分钟从第一次卡住那一轮开始算；成功一次就清掉', async () => {
    let now = 1_000_000;
    const lock = makeLock();
    const changes: number[] = [];
    const rounds = new SyncRounds({ limitMs: 10_000, log: () => {}, now: () => now, onStuckChange: () => changes.push(now) });
    const hang = () => rounds.run(lock, '定时', () => new Promise<string>(() => {}), () => 'abandoned', { op: '整轮同步' });
    const first = hang();
    now += 20 * 60_000;
    rounds.reclaimIfStale();
    assert.equal(await first, 'abandoned');
    assert.equal(rounds.stuck(), null, '只被放弃一次不算连续卡住');
    const second = hang();
    now += 20 * 60_000;
    rounds.reclaimIfStale();
    await second;
    const s = rounds.stuck();
    assert.ok(s);
    assert.equal(s!.op, '整轮同步');
    assert.equal(s!.count, 2);
    assert.equal(s!.minutes, 40);
    assert.ok(changes.length >= 1, '卡住状态变了要通知界面');
    /* 别的操作成功不清它；它自己成功一次就清掉 */
    await rounds.run(lock, '外观同步', async () => 'ok', () => 'abandoned', { op: '外观同步' });
    assert.ok(rounds.stuck());
    await rounds.run(lock, '手动', async () => 'ok', () => 'abandoned', { op: '整轮同步' });
    assert.equal(rounds.stuck(), null);
  });

  test('重试：abandonCurrent 立刻放弃正在卡着的那一次、放锁（重试能马上开始）', async () => {
    const lock = makeLock();
    const logs: string[] = [];
    const rounds = new SyncRounds({ limitMs: 10_000, log: (_l, m) => logs.push(m) });
    const stuckRun = rounds.run(lock, '定时任务同步', () => new Promise<string>(() => {}), () => 'abandoned', { op: '定时任务同步' });
    assert.equal(rounds.abandonCurrent('用户点了重试'), true);
    assert.equal(await stuckRun, 'abandoned');
    assert.equal(lock.value, false);
    assert.ok(logs.some((m) => /用户点了重试/.test(m)));
    assert.equal(rounds.abandonCurrent('x'), false, '没有在跑的就什么都不做');
  });
});

describe('withDeadline（取凭证的超时）', () => {
  test('到点按 onTimeout 返回；晚到的结果 / 错误不再管', async () => {
    const never = new Promise<string>(() => {});
    assert.equal(await withDeadline(never, 30, () => 'timeout'), 'timeout');
    const late = deferred<string>();
    const r = withDeadline(late.promise, 30, () => 'timeout');
    await sleep(50);
    late.resolve('late');
    assert.equal(await r, 'timeout');
  });
  test('按时完成照常返回、照常抛', async () => {
    assert.equal(await withDeadline(Promise.resolve('ok'), 1000, () => 'timeout'), 'ok');
    await assert.rejects(withDeadline(Promise.reject(new Error('boom')), 1000, () => 'timeout'), /boom/);
  });
});

describe('index.ts 接线：所有占 syncLock 的路径都走看门狗', () => {
  const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/main/index.ts'), 'utf8');
  const fn = (start: string) => { const at = M.indexOf(start); assert.ok(at > 0, start); return M.slice(at, M.indexOf('\n}\n', at)); };

  test('没有路径再经 lockThenResolve 拿 syncLock，也没有路径自己放 syncRunning', () => {
    assert.equal(M.includes('lockThenResolve(syncLock'), false);
    assert.equal(/(?<!let )syncRunning = (false|true)/.test(M), false, '只有 syncRounds.run 经 syncLock 占 / 放锁');
  });

  test('定时任务 / 后台任务 / 外观三项单项同步都走 runSyncItem，带操作名', () => {
    assert.match(fn('function syncItemNow('), /return runSyncItem\(syncRounds, syncLock, op, \{ resolveCreds: resolveSyncCredsNow, limitMs: SYNC_ITEM_STALL_MS \}, body\);/);
    assert.match(fn('async function syncSchedulesNow('), /syncItemNow\('定时任务同步'/);
    assert.match(fn('async function syncBgJobsNow('), /syncItemNow\('后台任务同步'/);
    assert.match(fn('async function syncAppearanceNow('), /syncItemNow\('外观同步'/);
    assert.match(M, /const SYNC_ITEM_STALL_MS = 10 \* 60_000;/);
  });

  test('整轮同步也带操作名；取凭证有超时', () => {
    assert.match(fn('async function runS3Sync('), /\{ op: '整轮同步' \}\)/);
    assert.match(fn('async function resolveSyncCredsNow('), /withDeadline\(/);
  });

  test('界面：备份状态带卡住信息、能重试', () => {
    assert.match(M, /stuck: syncRounds\.stuck\(\)/);
    assert.match(M, /ipcMain\.handle\('s3:retry-stuck'/);
    const P = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/main/preload.ts'), 'utf8');
    assert.match(P, /retryStuckSync: \(\) => ipcRenderer\.invoke\('s3:retry-stuck'\)/);
    const B = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/renderer/components/BackupSettings.tsx'), 'utf8');
    assert.match(B, /cfg\.stuck/);
    assert.match(B, /retryStuckSync/);
  });
});

/* 类型检查用：SyncRound 仍然从这里导出 */
export type _R = SyncRound;
