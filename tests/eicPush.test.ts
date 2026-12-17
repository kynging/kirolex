/**
 * **EC2 Instance Connect 推临时公钥：全进程一份**（`eicPush.ts`）——「远程会话重连被限流当成连不上」（2026-12-17）。
 *
 * 重启后同一台 SSM 机器的几条会话同时重连：预检、隧道、ssh 各推各的，SendSSHPublicKey 报 ThrottlingException，
 * 预检把机器判成连不上、还进了 20 秒熔断。现在：一台机器只一个在飞、45 秒内复用、限流按退避重试，用完才报「AWS 暂时限流」。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EicPushes, EicThrottledError, EIC_THROTTLE_BUDGET_MS, isEicThrottle, isEicThrottledError, throttleNoticeFor } from '../src/main/eicPush.ts';
import { SshMux } from '../src/main/sshMux.ts';
import { SsmTunnels, eicPushId, type TunnelTarget } from '../src/main/ssmTunnel.ts';
import { ssmPreflight, judgePreflight, type SsmRun } from '../src/main/remotePreflight.ts';
import { setSsmKeyRoot, prepareSsmKey, transportArgs, setProxyFlavorOverride, setSsmPushFreshResolver, ssmKeyPushFailure, setSshPrepareHook, prepareSshFor } from '../src/main/sshProxy.ts';
import { setUiLang } from '../src/main/uiText.ts';
import { Breaker } from '../src/main/reachability.ts';
import { isThrottleError, currentFirst } from '../src/renderer/warmAttach.ts';

setSsmKeyRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'ssm-keys-')));
setProxyFlavorOverride('posix');

const ID = 'i-080b9ee315ab1f37f';
const TOKYO = { id: 'tokyo-arm', sshHost: `ec2-user@${ID}`, connectVia: 'ssm' as const, ssmInstanceId: ID, ssmRegion: 'ap-northeast-1', ssmProfile: 'kyn' };
await prepareSsmKey(TOKYO);

const THROTTLED = 'aws: [ERROR]: An error occurred (ThrottlingException) when calling the SendSSHPublicKey operation (reached max retries: 2): Server is busy! Please retry after a moment.';
const DENIED = `An error occurred (AccessDeniedException) when calling the SendSSHPublicKey operation: User: arn:aws:sts::123456789012:assumed-role/dev/me is not authorized to perform: ec2-instance-connect:SendSSHPublicKey on resource: arn:aws:ec2:ap-northeast-1:123456789012:instance/${ID}`;
const ONLINE = JSON.stringify({ InstanceInformationList: [{ InstanceId: ID, PingStatus: 'Online' }] });
const TOOLS = { aws: '/usr/local/bin/aws', plugin: '/usr/local/bin/session-manager-plugin' };
/* sts / describe 都过；推公钥不该走 run（走共用的那一份） */
const okRun = (calls: string[][] = []): SsmRun => async (_f, args) => {
  calls.push(args);
  return { code: 0, stdout: args[0] === 'ssm' ? ONLINE : '{}', stderr: '' };
};

function pusher(script: Array<'throttle' | 'denied' | 'ok'>, over: { random?: () => number; sleepMs?: number; now?: () => number } = {}) {
  const calls: TunnelTarget[] = [];
  const waits: number[] = [];
  const logs: string[] = [];
  const throttles: number[] = [];
  const pushes = new EicPushes<TunnelTarget>({
    pushKey: async (t) => {
      calls.push(t);
      const step = script[Math.min(calls.length - 1, script.length - 1)];
      /* 让并发的调用都赶上这一次在飞的 */
      await new Promise((r) => setTimeout(r, 2));
      if (step === 'throttle') throw new Error(THROTTLED);
      if (step === 'denied') throw new Error(DENIED);
    },
    idOf: (t) => eicPushId(t, () => 'k-1|ec2-user'),
    log: (_l, m) => logs.push(m),
    sleep: async (ms) => { waits.push(ms); if (over.sleepMs) await new Promise((r) => setTimeout(r, over.sleepMs)); },
    random: over.random ?? (() => 0.5),
    now: over.now,
    onThrottle: (_t, info) => throttles.push(info.attempt),
  });
  return { pushes, calls, waits, logs, throttles };
}

function fakeProc(): any {
  const p: any = new EventEmitter();
  p.exitCode = null;
  p.killed = false;
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.kill = () => { if (p.exitCode !== null) return; p.killed = true; p.exitCode = 1; setImmediate(() => p.emit('exit', 1)); };
  setTimeout(() => { p.listening = true; p.stdout.emit('data', 'Port 50000 opened for sessionId me-0123.\nWaiting for connections...\n'); }, 5);
  return p;
}

function tunnelsWith(pushes: EicPushes<TunnelTarget>) {
  const spawned: any[] = [];
  let port = 50000;
  return new SsmTunnels({
    spawnTunnel: () => { const p = fakeProc(); spawned.push(p); return p; },
    killTree: (p) => p.kill(),
    freePort: async () => port++,
    probe: async () => spawned.some((p) => p.listening && p.exitCode === null),
    pushKey: async () => { throw new Error('不该绕过共用的那一份自己推'); },
    needsPush: () => true,
    pushKeyId: () => 'k-1|ec2-user',
    log: () => {},
    idleMs: 60,
    readyWaitMs: 2_000,
    probeEveryMs: 0,
    pushes,
  });
}

test('前两次限流、第三次成功：5 个并发 ensure / 预检一共只推 3 次，全部成功，不留否定缓存', async () => {
  setUiLang('zh');
  const h = pusher(['throttle', 'throttle', 'ok']);
  const tunnels = tunnelsWith(h.pushes);
  const breaker = new Breaker();
  const preflight = async () => {
    const v = await ssmPreflight(TOKYO as any, TOOLS, okRun(), undefined, (r) => h.pushes.push(r));
    /* 和主进程 runPreflight 一样：只有真的判成连不上、又不是限流，才记熔断 */
    if (v && !v.throttled) breaker.fail(TOKYO.sshHost, v.message);
    return v;
  };
  const results = await Promise.all([
    tunnels.ensure(TOKYO), tunnels.ensure({ ...TOKYO }), tunnels.ensure(TOKYO),
    preflight(), preflight(),
  ]);
  assert.equal(h.calls.length, 3, '并发的 5 个共用一次在飞的推送（含它的两次限流重试）');
  assert.ok(results[0] && results[1] && results[2], '隧道三个都拿到端口');
  assert.equal(results[3], null, '预检通过');
  assert.equal(results[4], null, '预检通过');
  assert.equal(breaker.recentFailure(TOKYO.sshHost), undefined, '没有「连不上」的否定缓存');
  assert.deepEqual(h.throttles, [1, 2], '重试期间报了第 1、2 次重试');
  assert.deepEqual(h.waits, [2_000, 4_000], '指数退避（抖动居中时正好 2s、4s）');
  /* 主进程按 'remote' 类别记，落到日志里就是「[remote] eic throttled …」 */
  assert.ok(h.logs.some((l) => /^eic throttled .* retry 1\/4 in 2000ms/.test(l)), h.logs.join('\n'));
  assert.ok(h.logs.some((l) => /^eic throttled .* retry 2\/4 in 4000ms/.test(l)));
  /* 推成功后 45 秒内复用，不重推 */
  assert.equal(h.pushes.fresh(TOKYO), true);
  await h.pushes.push(TOKYO);
  assert.equal(await ssmPreflight(TOKYO as any, TOOLS, okRun(), undefined, (r) => h.pushes.push(r)), null);
  await tunnels.ensure(TOKYO);
  assert.equal(h.calls.length, 3);
  tunnels.closeAll();
});

test('AccessDenied（缺 SendSSHPublicKey 权限）：立即失败、不重试，文案和原来一样', async () => {
  for (const lang of ['en', 'zh'] as const) {
    setUiLang(lang);
    const h = pusher(['denied']);
    const viaShared = await ssmPreflight(TOKYO as any, TOOLS, okRun(), undefined, (r) => h.pushes.push(r));
    assert.equal(h.calls.length, 1, '不重试');
    assert.deepEqual(h.waits, []);
    assert.equal(viaShared!.throttled, undefined);
    /* 原来那条路（自己 run 一次 send-ssh-public-key）给的话 */
    const legacy = await ssmPreflight(TOKYO as any, TOOLS, async (_f, args) => (
      args[0] === 'ec2-instance-connect' ? { code: 254, stdout: '', stderr: DENIED } : { code: 0, stdout: args[0] === 'ssm' ? ONLINE : '{}', stderr: '' }
    ));
    assert.equal(viaShared!.code, 'unreachable');
    assert.equal(viaShared!.message, legacy!.message, '文案不变');
    assert.match(viaShared!.message, /ec2-instance-connect:SendSSHPublicKey/);
    await assert.rejects(h.pushes.push(TOKYO), (err: any) => !isEicThrottledError(err) && err.message === DENIED);
  }
});

test('限流重试用完：报「AWS 暂时限流，稍后自动再试」，不建议改私钥，不进熔断；下一次照常再推', async () => {
  for (const lang of ['zh', 'en'] as const) {
    setUiLang(lang);
    /* 抖动拉到最大：总等待也不超过 60 秒 */
    const h = pusher(['throttle'], { random: () => 0.999 });
    const v = await ssmPreflight(TOKYO as any, TOOLS, okRun(), undefined, (r) => h.pushes.push(r));
    assert.equal(v!.throttled, true);
    assert.doesNotMatch(v!.message, /改用自己的私钥|Use my own private key/);
    if (lang === 'zh') assert.match(v!.message, /AWS 暂时限流，稍后自动再试/);
    assert.ok(isThrottleError(new Error(v!.message)), '渲染层认得出这是限流，按重连退避再试');
    assert.equal(h.calls.length, 5, '第一次 + 4 次重试');
    assert.ok(h.waits.reduce((a, b) => a + b, 0) <= EIC_THROTTLE_BUDGET_MS);
    assert.ok(h.logs.some((l) => /^eic throttled .*retry 4\/4 in \d+ms/.test(l)));
    assert.equal(h.pushes.fresh(TOKYO), false);
    /* 不留否定结论：下一次 push 真的再推 */
    await assert.rejects(h.pushes.push(TOKYO), (err: any) => isEicThrottledError(err));
    assert.equal(h.calls.length, 10);
    /* ssh 的 ProxyCommand 里推被限流（ssh stderr）：同样说限流，不说改私钥 */
    const j = judgePreflight(255, '', `${THROTTLED}\nConnection closed by UNKNOWN port 65535`, TOKYO as any);
    assert.equal(j.throttled, true);
    assert.doesNotMatch(j.message, /改用自己的私钥|Use my own private key/);
    const f = ssmKeyPushFailure(THROTTLED, TOKYO)!;
    assert.doesNotMatch(`${f.why} ${f.hint}`, /改用自己的私钥|Use my own private key/);
  }
  setUiLang('en');
});

test('认得出的限流：ThrottlingException / TooManyRequests / Server is busy；AccessDenied 不算', () => {
  assert.equal(isEicThrottle(new Error(THROTTLED)), true);
  assert.equal(isEicThrottle('TooManyRequestsException'), true);
  assert.equal(isEicThrottle('Server is busy! Please retry after a moment.'), true);
  assert.equal(isEicThrottle(DENIED), false);
  assert.equal(isEicThrottle('Connection timed out during banner exchange'), false);
});

test('ProxyCommand：共用的那一份刚推过就不再自己推，否则照旧推', () => {
  const proxy = () => transportArgs(TOKYO).find((a) => a.startsWith('ProxyCommand=')) || '';
  try {
    assert.match(proxy(), /send-ssh-public-key/);
    setSsmPushFreshResolver(() => true);
    assert.doesNotMatch(proxy(), /send-ssh-public-key/);
    assert.match(proxy(), /ssm start-session --target i-080b9ee315ab1f37f/, 'start-session 参数不变');
    setSsmPushFreshResolver(() => false);
    assert.match(proxy(), /send-ssh-public-key/);
  } finally {
    setSsmPushFreshResolver(undefined);
  }
});

test('启动预连接：当前会话排最前，其余顺序不变', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(currentFirst(list, 'c').map((s) => s.id), ['c', 'a', 'b']);
  assert.deepEqual(currentFirst(list, 'x').map((s) => s.id), ['a', 'b', 'c']);
  assert.deepEqual(currentFirst(list, null).map((s) => s.id), ['a', 'b', 'c']);
});

/* ---------------------------------------------------------------- 限流用完后的回退路径：不许绕过统一推送 */

function muxWith(beforeConnect: (t: any) => Promise<unknown>) {
  const spawned: string[][] = [];
  const logs: string[] = [];
  const mux = new SshMux({
    log: (_l: string, m: string) => logs.push(m),
    localPort: () => 5000,
    owner: 'test',
    hasSessions: () => true,
    spawnSsh: (args: string[]) => {
      spawned.push(args);
      const p: any = new EventEmitter();
      p.killed = false; p.exitCode = null;
      p.stderr = new EventEmitter();
      p.kill = () => { p.killed = true; if (p.exitCode === null) { p.exitCode = 143; p.emit('exit', 143); } };
      if (args.includes('-R')) setImmediate(() => p.stderr.emit('data', Buffer.from('Allocated port 41000 for remote forward to 127.0.0.1:5000\n')));
      return p;
    },
    probeSocket: async () => true,
    platform: 'linux',
    socketWaitMs: 2_000,
    healBackoffMs: [10_000_000],
    beforeConnect,
  } as any, fs.mkdtempSync(path.join(os.tmpdir(), 'mux-eic-')));
  return { mux, spawned, logs };
}

test('限流重试用完：并发等着的隧道 / 主连接 / 起 ssh 前的准备都拿到限流错误，不回退去 ProxyCommand 自己再推', async () => {
  setUiLang('zh');
  /* 每次退避真等一小会：并发的几路都赶上同一次在飞的推送（真机上是好几秒） */
  let clock = 1_000_000;
  const h = pusher(['ok', 'throttle'], { sleepMs: 30, now: () => clock });
  const tunnels = tunnelsWith(h.pushes);
  const m = muxWith((t) => h.pushes.push(t));
  setSshPrepareHook((r) => h.pushes.push(r));
  try {
    /* 隧道先建好（建隧道要几毫秒到几秒，不预先建的话它赶不上这一次在飞的推送）；然后让那次推送过期 */
    assert.ok(await tunnels.ensure(TOKYO));
    assert.equal(h.calls.length, 1);
    clock += 46_000;
    const all = await Promise.allSettled([
      tunnels.ensure(TOKYO), tunnels.ensure({ ...TOKYO }),
      m.mux.ensure(TOKYO),
      prepareSshFor(TOKYO as any), prepareSshFor(TOKYO as any),
    ]);
    for (const r of all) {
      assert.equal(r.status, 'rejected', '限流用完往上抛，交给调用方的重连退避');
      assert.ok(isEicThrottledError((r as PromiseRejectedResult).reason));
      assert.doesNotMatch((r as PromiseRejectedResult).reason.message, /改用自己的私钥/);
    }
    assert.equal(h.calls.length, 1 + 5, '预先建隧道那一次之外，只有统一推送那一次（第一次 + 4 次重试），没有谁另外再推');
    assert.equal(m.spawned.length, 0, '主连接没起 ssh（它的 ProxyCommand 会再推一次）');
    assert.ok(m.logs.some((l) => /限流/.test(l)));
  } finally {
    setSshPrepareHook(undefined);
    tunnels.closeAll();
    m.mux.closeAll();
  }
});

test('别的推送失败（AccessDenied）照旧：隧道回退到每会话 ProxyCommand、起 ssh 前的准备不抛', async () => {
  const h = pusher(['denied']);
  const tunnels = tunnelsWith(h.pushes);
  setSshPrepareHook((r) => h.pushes.push(r));
  try {
    assert.equal(await tunnels.ensure(TOKYO), undefined);
    await prepareSshFor(TOKYO as any);
  } finally {
    setSshPrepareHook(undefined);
    tunnels.closeAll();
  }
});

test('备用复用连接也先走统一推送；限流重试用完就这次不开，不自己推', async () => {
  let mode: 'ok' | 'throttle' = 'ok';
  const h = pusher(['ok']);
  const called: string[] = [];
  const m = muxWith(async (t) => {
    called.push(mode);
    if (mode === 'throttle') throw new EicThrottledError('AWS 暂时限流，稍后自动再试', 5);
    await h.pushes.push(t);
  });
  try {
    const main = await m.mux.ensure(TOKYO);
    assert.equal(m.spawned.length, 1);
    assert.deepEqual(called, ['ok'], '主连接起之前先推');
    m.mux.markFull(main.socket);
    mode = 'throttle';
    assert.equal(await m.mux.openSpare(TOKYO), undefined, '限流用完：这次不开备用连接');
    assert.equal(m.spawned.length, 1, '没起备用连接的 ssh');
    mode = 'ok';
    const spare = await m.mux.openSpare(TOKYO);
    assert.ok(spare);
    assert.equal(m.spawned.length, 2);
    assert.deepEqual(called, ['ok', 'throttle', 'ok'], '备用连接起之前也先走统一推送');
  } finally {
    m.mux.closeAll();
  }
});

test('attach 因限流重试用完失败：会话上钉「AWS 暂时限流，稍后自动再试」；别的失败不动；成功时撤掉', async () => {
  setUiLang('zh');
  const h = pusher(['throttle']);
  const err = await h.pushes.push(TOKYO).catch((e) => e);
  assert.match(throttleNoticeFor(err)!, /^⚠️ AWS 暂时限流，稍后自动再试/);
  /* 预检带出来的那种（runPreflight：Object.assign(new Error(msg), { throttled: true })） */
  assert.match(throttleNoticeFor(Object.assign(new Error(err.message), { throttled: true }))!, /AWS 暂时限流/);
  /* 被包了一层丢了标记的，按话本身认 */
  assert.match(throttleNoticeFor(new Error(`attach failed: ${err.message}`))!, /AWS 暂时限流/);
  assert.equal(throttleNoticeFor(new Error(DENIED)), null);
  assert.equal(throttleNoticeFor(undefined), null);
  /* 接线：attach 收尾按这次的失败钉 / 撤（主进程 index.ts） */
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  assert.match(src, /const notice = throttleNoticeFor\(err\);\s*if \(notice\) stickySessionNotice\(sessionId, notice, EIC_THROTTLE_NOTICE_GROUP, \{ pinned: true \}\);\s*else if \(!err\) unpinSessionNotice\(sessionId, EIC_THROTTLE_NOTICE_GROUP\);/);
  assert.match(src, /attachErr = err;\s*throw err;/);
  assert.match(src, /eicAttachEnd\(sessionId, attachErr\);/);
  setUiLang('en');
});

test('限流重试的 60 秒预算按实际耗时算：每次请求本身花 10 秒也算进去，总耗时不超过 60 秒', async () => {
  let clock = 0;
  const calls: { at: number; timeoutMs?: number }[] = [];
  const pushes = new EicPushes<TunnelTarget>({
    pushKey: async (_t, opts) => { calls.push({ at: clock, timeoutMs: opts?.timeoutMs }); clock += 10_000; throw new Error(THROTTLED); },
    idOf: () => 'x',
    log: () => {},
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    random: () => 0.5,
  });
  await assert.rejects(pushes.push(TOKYO), (err: any) => isEicThrottledError(err));
  assert.ok(clock <= EIC_THROTTLE_BUDGET_MS, `总耗时 ${clock}ms`);
  /* 10s 请求 + 2s → 10s + 4s → 10s + 8s → 第 4 次请求在 44s 发出、54s 回来；再等 16s 就超了，不再试 */
  assert.deepEqual(calls.map((c) => c.at), [0, 12_000, 26_000, 44_000]);
  /* 重试那几次的在途超时不超过预算剩下的 */
  for (const c of calls.slice(1)) assert.ok(c.timeoutMs! > 0 && c.at + c.timeoutMs! <= EIC_THROTTLE_BUDGET_MS, JSON.stringify(c));
  assert.equal(calls[0].timeoutMs, undefined, '第一次照真推送自己的 30 秒超时');
});

test('重试那次请求一直不回来：到预算就停，报限流（不无限等）', async () => {
  let n = 0;
  const pushes = new EicPushes<TunnelTarget>({
    pushKey: (_t, opts) => {
      n += 1;
      if (n === 1) return Promise.reject(new Error(THROTTLED));
      assert.ok(opts?.timeoutMs && opts.timeoutMs <= 300, '在途超时给的是剩下的预算');
      return new Promise<void>(() => { /* 挂住 */ });
    },
    idOf: () => 'y',
    log: () => {},
    budgetMs: 300,
    delaysMs: [20],
  });
  const t0 = Date.now();
  await assert.rejects(pushes.push(TOKYO), (err: any) => isEicThrottledError(err));
  assert.ok(Date.now() - t0 < 2_000);
  assert.equal(n, 2);
});
