import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { AwsCredsResolver, AwsCredsError, makeExecRunner, type ExecResult } from '../src/main/awsProfileCreds.ts';

/*
 * 2026-12-14：备份整夜不跑 —— 占着同步锁的单项同步卡在取凭证或 S3 上。取凭证（resolveSyncCredsNow）要有上限：
 *
 *   · execRunner：`execFile` 自带的 timeout 只杀 aws 本身；aws 起的子进程（RolesAnywhere 的 aws_signing_helper、credential_process）
 *     继承了 stdout，在 macOS / Linux 上 execFile 要等管道关掉才回调 —— 孙进程不退，回调永远不来。现在到点 + 宽限期后自己结束。
 *   · AwsCredsResolver.get：同一个 profile 的取凭证合并成一个「进行中」的 Promise —— 它要是永远不结束，之后每一次取凭证都挂在它上面。
 *     现在到点抛 AwsCredsError、清掉「进行中」，下一次重新取；晚到的那份不写缓存。
 */

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keysOut = (id: string) => ({ code: 0, stdout: JSON.stringify({ Version: 1, AccessKeyId: id, SecretAccessKey: 's', SessionToken: 't' }), stderr: '' });

describe('取 AWS 凭证有上限', () => {
  test('aws 永远不返回 → get 到点抛 AwsCredsError（说清超时）；「进行中」清掉，下一次重新跑 aws', async () => {
    const calls: Array<ReturnType<typeof deferred<ExecResult>>> = [];
    const r = new AwsCredsResolver({
      env: () => ({ PATH: '/usr/bin' }), exists: () => true, platform: 'darwin', getTimeoutMs: 50,
      run: () => { const d = deferred<ExecResult>(); calls.push(d); return d.promise; },
    });
    const t0 = Date.now();
    await assert.rejects(r.get('kyn-china'), (e: any) => e instanceof AwsCredsError && /0.05/.test(e.message));
    assert.ok(Date.now() - t0 < 2000);
    /* 下一次重新取（不是挂在上一次那个永远不结束的 Promise 上） */
    const second = r.get('kyn-china');
    assert.equal(calls.length, 2, '超时之后「进行中」没清掉，下一次没有重新跑 aws');
    /* 第一次晚到：不写缓存 */
    calls[0].resolve(keysOut('ASIALATE'));
    calls[1].resolve(keysOut('ASIAFRESH'));
    assert.equal((await second).accessKeyId, 'ASIAFRESH');
    await sleep(10);
    assert.equal((await r.get('kyn-china')).accessKeyId, 'ASIAFRESH', '晚到的那份不该进缓存');
    assert.equal(calls.length, 2, '缓存命中，不再跑 aws');
  });

  test('按时返回照常', async () => {
    const r = new AwsCredsResolver({
      env: () => ({ PATH: '/usr/bin' }), exists: () => true, platform: 'darwin', getTimeoutMs: 1000,
      run: async () => keysOut('ASIAOK'),
    });
    assert.equal((await r.get('p')).accessKeyId, 'ASIAOK');
  });

  test('execRunner：execFile 的回调永远不来（孙进程攥着管道）→ 到点 + 宽限期后自己结束、杀掉子进程', async () => {
    const killed: string[] = [];
    const destroyed: string[] = [];
    const fakeExecFile = ((_file: string, _args: string[], _opts: any, _cb: any) => ({
      kill: (sig?: string) => { killed.push(String(sig)); return true; },
      stdout: { destroy: () => { destroyed.push('stdout'); } },
      stderr: { destroy: () => { destroyed.push('stderr'); } },
    })) as any;
    const run = makeExecRunner(fakeExecFile, 20);
    const t0 = Date.now();
    const res = await run('aws', ['configure', 'export-credentials'], { env: {}, timeoutMs: 30 });
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(res.code, null);
    assert.equal(res.spawnError, undefined, '不能当成「没有 aws」（那会退到静态 key、报错说没装 CLI）');
    assert.match(res.stderr, /30/);
    assert.deepEqual(killed, ['SIGKILL']);
    assert.deepEqual(destroyed.sort(), ['stderr', 'stdout']);
  });

  test('execRunner：回调按时来 → 照旧（之后宽限期的计时器不再改结果）', async () => {
    const fakeExecFile = ((_f: string, _a: string[], _o: any, cb: any) => { setTimeout(() => cb(null, 'out', ''), 5); return { kill: () => true, stdout: null, stderr: null }; }) as any;
    const res = await makeExecRunner(fakeExecFile, 20)('aws', [], { env: {}, timeoutMs: 30 });
    assert.deepEqual(res, { code: 0, stdout: 'out', stderr: '' });
  });
});

describe('index.ts：resolveSyncCredsNow 带上限', () => {
  test('取凭证外面再包一层 withDeadline，到点返回 problem（带配置快照）', () => {
    const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src/main/index.ts'), 'utf8');
    const at = M.indexOf('async function resolveSyncCredsNow(');
    const fn = M.slice(at, M.indexOf('\n}\n', at));
    assert.match(fn, /withDeadline\(/);
    assert.match(fn, /SYNC_CREDS_TIMEOUT_MS/);
  });
});
