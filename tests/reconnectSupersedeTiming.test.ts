import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AcpClient } from '../src/main/acp-client.ts';
import { setSshPrepareHook } from '../src/main/sshProxy.ts';
import { ReconnectGuard } from '../src/main/reconnectSupersede.ts';
import { AttachCancelled, attachCheckpoint, type AttachLiveness } from '../src/main/attachCancel.ts';

/*
  **被顶掉的那次在真正的启动接线上停得住**（第 8 轮审查意见 2：`disconnect` 原来取消不了还在 `await prepareSshFor` 的 `connect` ——
  ssh 准备完照样 spawn 旧目标、发 session/new / load；以及意见 1：恢复会话正在挂载时换引擎 / 换机器只登记、要等那次挂完）。
  第一组用真的 AcpClient（ssh 准备那一步用 setSshPrepareHook 挂住），第二组按 index.ts attachOnce / attachPromise 的结构，
  检查点、guard 都是真的。
*/

const deferred = () => { let go!: () => void; const p = new Promise<void>((r) => { go = r; }); return { p, go }; };
after(() => setSshPrepareHook(undefined));

describe('AcpClient：connect 还在等 ssh 准备时被关掉', () => {
  test('准备完不再起进程，connect 报「起执行器之前就断开了」；之后的 session/new / load 直接拒绝，不发', async () => {
    const gate = deferred();
    let prepared = 0;
    setSshPrepareHook(async () => { prepared++; await gate.p; });
    const client = new AcpClient('m', {}, undefined, 'ask', { sshHost: 'tokyo.example', id: 'tokyo' } as any, undefined, 'kiro');
    const connecting = client.connect();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(prepared, 1, '停在 ssh 准备那一步');
    await client.disconnect();                     // 被顶掉：guard 的 kill
    gate.go();
    await assert.rejects(connecting, /Disconnected before the executor started/);
    assert.equal((client as any).process, null, '没有起进程');
    await assert.rejects(client.newSession('/tmp'), /Disconnected/);
    await assert.rejects(client.loadSession('x', '/tmp'), /Disconnected/);
  });

  test('guard 已经顶掉之后才 track 的（预检 / 备本地工具那几秒里被顶掉）：立即关掉，connect 一步都不做', async () => {
    let prepared = 0;
    setSshPrepareHook(async () => { prepared++; });
    const guard = new ReconnectGuard<AcpClient>((c) => void c.disconnect().catch(() => {}));
    const it = guard.begin('s', { kind: 'engine', value: { engine: 'kiro' }, label: 'Kiro' });
    guard.supersede('s', 'remote->tokyo');
    const client = new AcpClient('m', {}, undefined, 'ask', { sshHost: 'tokyo.example', id: 'tokyo' } as any, undefined, 'kiro');
    guard.track('s', client);                      // armKiroModelAlign → guardClient
    await assert.rejects(client.connect(), /Disconnected before the executor started/);
    assert.equal(prepared, 0, '连 ssh 准备都没做');
    guard.end(it);
  });

  test('ssh 准备途中被顶掉（guard 关它）：同样不起进程', async () => {
    const gate = deferred();
    setSshPrepareHook(async () => { await gate.p; });
    const guard = new ReconnectGuard<AcpClient>((c) => void c.disconnect().catch(() => {}));
    const it = guard.begin('s', { kind: 'remote', value: { remoteId: 'osaka' }, label: 'osaka' });
    const client = new AcpClient('m', {}, undefined, 'ask', { sshHost: 'osaka.example', id: 'osaka' } as any, undefined, 'kiro');
    guard.track('s', client);
    const connecting = client.connect();
    await new Promise((r) => setTimeout(r, 5));
    guard.supersede('s', 'engine->claude');
    gate.go();
    await assert.rejects(connecting, /Disconnected before the executor started/);
    assert.equal((client as any).process, null);
    guard.end(it);
  });
});

/**
 * 和 index.ts 同一个结构：attachOnce 开头 `reconnectGuard.begin(kind 'attach')`、现读记录，
 * 预检 → 备本地工具 → 起执行器（guardClient 登记）→ session/load → 落定前，每段等待之后过 `attachCheckpoint`（attachLive.superseded）；
 * attachPromise 的循环：被顶掉（supersededAttach）就按新记录重挂。新选择走 supersedeAttach：写记录、顶掉正在挂的那次。
 */
type Target = { engine: string; remote: string | null };
function fakeAttachApp() {
  let record: Target = { engine: 'claude', remote: null };
  const gates: Array<{ step: string; target: Target; go: () => void }> = [];
  const spawned: Array<{ id: string; target: Target }> = [];
  const killed: string[] = [];
  const mounted: Array<{ id: string; target: Target }> = [];
  const primed: string[] = [];
  const recordWritesByAttach: Target[] = [];
  const logs: string[] = [];
  const supersededAttach = new Set<string>();
  let seq = 0;
  let live: { id: string; target: Target } | null = null;
  const guard = new ReconnectGuard<string>((c) => killed.push(c));
  const attachLive: AttachLiveness = {
    deleted: () => false,
    superseded: (id) => guard.currentKind(id) === 'attach' && guard.isSuperseded(id),
    message: (why) => why,
  };
  const wait = (step: string, target: Target) => new Promise<void>((go) => gates.push({ step, target, go }));
  async function attachOnce() {
    const it = guard.begin('s', { kind: 'attach', value: {}, label: 'attach' });
    let client: string | undefined;
    try {
      const target = { ...record };                         // 现读记录
      await wait('preflight', target); attachCheckpoint(attachLive, 's', 'remote preflight');
      await wait('local tools', target); attachCheckpoint(attachLive, 's', 'local tools');
      client = `p${++seq}`; spawned.push({ id: client, target }); guard.track('s', client);
      await wait('session/load', target); attachCheckpoint(attachLive, 's', 'before mount');
      live = { id: client, target }; mounted.push({ id: client, target });
      recordWritesByAttach.push(target);
      primed.push(client);                                   // 挂上之后（新后端）才回放
    } finally { guard.end(it); }
  }
  const attachPromise = (async () => {
    let retries = 0;
    for (let attempt = 0; ; attempt++) {
      try { await attachOnce(); supersededAttach.delete('s'); return; } catch (err) {
        if (supersededAttach.delete('s') && retries++ < 10) { attempt -= 1; continue; }
        throw err;
      }
    }
  })();
  function supersedeAttach(kind: 'engine' | 'remote', v: string | null) {
    if (live) return null;
    const attaching = guard.currentKind('s') === 'attach' && guard.active('s');
    if (!attaching) return null;
    const before = JSON.stringify(record);
    record = kind === 'engine' ? { ...record, engine: String(v) } : { ...record, remote: v };
    if (before === JSON.stringify(record)) return { ok: true, unchanged: true };
    supersededAttach.add('s'); guard.supersede('s', `${kind}->${v}`);
    logs.push(`[pending-switch] superseded sessionId=s 正在挂的那次 -> ${kind}->${v}`);
    return { ok: true, superseded: true };
  }
  const next = async () => { for (let i = 0; i < 300 && !gates.length; i++) await new Promise((r) => setTimeout(r, 1)); return gates[0]; };
  const release = async () => { const g = await next(); assert.ok(g, '应该有一步挂着'); gates.shift(); g.go(); await new Promise((r) => setTimeout(r, 2)); return g; };
  return { supersedeAttach, release, next, gates, spawned, killed, mounted, primed, recordWritesByAttach, logs, attachPromise, get record() { return record; } };
}

describe('恢复会话正在挂载时连着切引擎、切位置：直接挂到最终那个', () => {
  test('挂本机 Claude Code 途中（已经起了执行器）点 Kiro、再点 tokyo：旧的当场关掉、不挂上、不回放；只挂一次 Kiro@tokyo', async () => {
    const app = fakeAttachApp();
    await app.release(); await app.release();               // 本机 Claude Code：预检、本地工具过了，起了执行器
    assert.equal((await app.next()).step, 'session/load');
    assert.deepEqual(app.supersedeAttach('engine', 'kiro'), { ok: true, superseded: true }, '不等，立刻改道');
    assert.deepEqual(app.killed, ['p1'], '正在 load 的本机 Claude Code 当场关掉');
    await app.release();                                     // 它的 session/load 回来了（已经关了）
    /* 重挂的那次（本机 kiro）还在预检：又点了 tokyo */
    const g = await app.next();
    assert.deepEqual([g.step, g.target], ['preflight', { engine: 'kiro', remote: null }]);
    assert.deepEqual(app.supersedeAttach('remote', 'tokyo'), { ok: true, superseded: true });
    await app.release();                                     // 本机 kiro 预检回来：停在检查点，没起执行器
    for (const step of ['preflight', 'local tools', 'session/load']) {
      const r = await app.release();
      assert.deepEqual([r.step, r.target], [step, { engine: 'kiro', remote: 'tokyo' }], `${step} 指向最终目标`);
    }
    await app.attachPromise;
    assert.deepEqual(app.spawned.map((s) => s.target), [{ engine: 'claude', remote: null }, { engine: 'kiro', remote: 'tokyo' }], '本机 kiro 一个进程都没起');
    assert.deepEqual(app.mounted.map((m) => m.target), [{ engine: 'kiro', remote: 'tokyo' }], '只挂上最终那一个');
    assert.deepEqual(app.recordWritesByAttach, [{ engine: 'kiro', remote: 'tokyo' }], '旧后端不落盘');
    assert.deepEqual(app.primed, [app.mounted[0].id], '历史只回放给最终那个后端');
    assert.equal(app.logs.length, 2);
    assert.match(app.logs[1], /^\[pending-switch\] superseded .* -> remote->tokyo$/);
  });

  test('挂载中点的就是正在挂的那个：不重挂', async () => {
    const app = fakeAttachApp();
    await app.release();
    assert.deepEqual(app.supersedeAttach('engine', 'claude'), { ok: true, unchanged: true });
    await app.release(); await app.release();
    await app.attachPromise;
    assert.equal(app.spawned.length, 1);
    assert.deepEqual(app.killed, []);
  });

  test('被顶掉的检查点抛的是 AttachCancelled(superseded)（attach 的 catch 据此不报失败）', () => {
    const g = new ReconnectGuard<string>(() => {});
    const it = g.begin('s', { kind: 'attach', value: {}, label: 'attach' });
    g.supersede('s', 'engine->kiro');
    const live: AttachLiveness = { deleted: () => false, superseded: (id) => g.isSuperseded(id), message: (w) => w };
    assert.throws(() => attachCheckpoint(live, 's', 'local tools'), (e: any) => e instanceof AttachCancelled && e.why === 'superseded');
    g.end(it);
  });
});

/* ───────── 接线：上面那些检查点在 index.ts 里真的在 ───────── */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
const M = strip(fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'));
const A = fs.readFileSync(new URL('../src/main/acp-client.ts', import.meta.url), 'utf8');
const body = (src: string, anchor: string, n: number) => { const at = src.indexOf(anchor); assert.ok(at >= 0, anchor); return src.slice(at, at + n); };

describe('接线', () => {
  test('AcpClient：disconnect 先记下「已收掉」；connect 在 ssh 准备之后、spawn 之前查；发请求之前查', () => {
    assert.match(body(A, '  async disconnect(', 200), /this\.disposed = true;/);
    const c = body(A, '  async connect(): Promise<any> {', 600);
    assert.ok(c.indexOf('await prepareSshFor(this.remote);') < c.lastIndexOf("if (this.disposed) throw new Error('Disconnected before the executor started');"));
    assert.ok(c.indexOf("if (this.disposed) throw new Error('Disconnected before the executor started');", c.indexOf('await prepareSshFor')) < c.indexOf('this.connectOnce()'));
    assert.match(A, /if \(this\.disposed\) return Promise\.reject\(new Error\('Disconnected'\)\);/);
  });
  test('挂载：登记成能被顶掉的那次；检查点认「被顶掉」；循环按新记录重挂；queueSwitchWhileBusy 先过 supersedeAttach', () => {
    const once = body(M, 'const attachOnce = async () => {', 600);
    assert.match(once, /const attachGuard = reconnectGuard\.begin\(sessionId, \{ kind: 'attach'/);
    assert.match(M, /reconnectGuard\.end\(attachGuard\);/);
    assert.match(body(M, 'const attachLive: AttachLiveness = {', 500), /superseded: \(id\) => reconnectGuard\.currentKind\(id\) === 'attach' && reconnectGuard\.isSuperseded\(id\),/);
    assert.match(body(M, 'const attachPromise = (async () => {', 1500), /if \(supersededAttach\.delete\(sessionId\) && !deletedSessionIds\.has\(sessionId\) && supersededRetries\+\+ < 10\) \{ attempt -= 1; continue; \}/);
    assert.match(body(M, 'function queueSwitchWhileBusy(', 800), /\|\| supersedeAttach\(sessionId, kind, value, label, fromPending\)/);
    const s = body(M, 'function supersedeAttach(', 2500);
    assert.match(s, /writeSwitchesToRecord\?\.\(sessionId, \[\{ kind, value, label \}\]\)/);
    assert.match(s, /reconnectGuard\.supersede\(sessionId,/);
    assert.match(s, /logger\.info\('pending-switch', `superseded sessionId=/);
    /* 换引擎 / 换组合的入口：挂载中不先等挂载锁 */
    assert.match(M, /ipcMain\.handle\('acp:switch-engine',[^\n]*\n[^\n]*\n\s*switchBeforeMounted\(sessionId, 'engine',[^\n]*\?\? switchEngineImpl\(sessionId, engineArg, hint\)\);/);
    assert.match(M, /ipcMain\.handle\('acp:switch-mcp-combo',[^\n]*\n[^\n]*\n\s*switchBeforeMounted\(sessionId, 'combo',[^\n]*\?\? switchMcpComboImpl\(sessionId, comboId\)\);/);
  });
  test('换引擎 / 换机器 / 换组合 / 换 agent / 换模型：预检、备本地工具之后先查有没有被顶掉，再起执行器', () => {
    const tools = 'ensureLocalTools(sessionId, profile, ';
    for (const anchor of ['const applySessionTarget = async (', 'const switchEngineImpl = async (', '  async function remountWithProfile(']) {
      const b = body(M, anchor, 12000);
      const t = b.indexOf(tools);
      assert.ok(t > 0, anchor);
      assert.ok(b.lastIndexOf('reconnectGuard.throwIfSuperseded(sessionId);', t) > 0, `${anchor}：备工具之前查`);
      const afterTools = b.indexOf('reconnectGuard.throwIfSuperseded(sessionId);', t);
      assert.ok(afterTools > t && afterTools < b.indexOf('\n', b.indexOf('\n', t) + 1) + 100, `${anchor}：备工具之后紧接着查`);
    }
    for (const anchor of ['const switchKiroAgentImpl = async', 'const switchModelImpl = async']) {
      const b = body(M, anchor, 9000);
      const t = b.indexOf(tools);
      const chk = b.indexOf('if (reconnectGuard.isSuperseded(sessionId)) {', t);
      assert.ok(t > 0 && chk > t && chk < b.indexOf('new AcpClient(', t), `${anchor}：备工具之后、起执行器之前查`);
    }
    assert.match(body(M, 'const applySessionTarget = async (', 20000), /if \(err instanceof SupersededError\) return quietlySuperseded\(sessionId,/);
  });
});
