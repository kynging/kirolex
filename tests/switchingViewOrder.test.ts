import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beginSwitchRequest, clearCancelledSwitching, getSwitching, setSwitching, settleSwitchEvent, settleSwitchReply, settleSwitchResult, type SwitchEngine } from '../src/renderer/switchingView.ts';

/*
  **连点运行位置 / 引擎：旧请求晚回来不把显示改回去**（第 9 轮审查意见 2）——
  先选 A、重连中又选 B：B 先回来（登记成待切换，显示「正在切去 B」），被顶掉的 A 随后回来，原来又按 A 改回「正在切去 A」，
  它的 finally 还会把 B 那项撤掉。这里按侧栏 onSetTarget / onSetEngine 的顺序走真的 switchingView：点下去 begin + 显示，回来 settle。
*/
const deferred = <T,>() => { let go!: (v: T) => void; const p = new Promise<T>((r) => { go = r; }); return { p, go }; };

/** 侧栏那两步：点下去 → 记序号、显示；请求回来 → 只有最新那次动显示。返回「这次回来动没动显示」 */
async function click(sid: string, kind: 'engine' | 'remote', shown: SwitchEngine | string | null, reply: Promise<any>): Promise<boolean> {
  const latest = beginSwitchRequest(sid, kind);
  if (kind === 'engine') setSwitching(sid, { engine: shown as SwitchEngine }); else setSwitching(sid, { remote: shown });
  const r = await reply;
  return settleSwitchReply(sid, kind, latest, r, shown);
}

describe('乱序回来', () => {
  test('运行位置：先 A 后 B，B 先回来（待切换）、A 后回来（也是待切换）—— 一直显示 B；B 落定后撤掉', async () => {
    const a = deferred<any>(); const b = deferred<any>();
    const ca = click('s1', 'remote', 'A', a.p);
    const cb = click('s1', 'remote', 'B', b.p);
    assert.equal(getSwitching('s1').remote, 'B', '点了就显示 B');
    b.go({ ok: true, pending: true });
    assert.equal(await cb, true);
    assert.equal(getSwitching('s1').remote, 'B');
    a.go({ ok: true, pending: true, superseded: true });
    assert.equal(await ca, false, '旧请求：不动显示（调用方也不弹提示）');
    assert.equal(getSwitching('s1').remote, 'B', '没有被改回「正在切去 A」');
    /* B 那批落定：主进程发 targets-changed（useAcp 撤掉） */
    setSwitching('s1', { remote: undefined });
    assert.equal('remote' in getSwitching('s1'), false);
  });

  test('运行位置：旧请求晚回来是失败 / 成功：都不撤掉更新的那次', async () => {
    for (const late of [{ ok: false, error: 'boom' }, { ok: true }]) {
      const a = deferred<any>(); const b = deferred<any>();
      const ca = click('s2', 'remote', 'A', a.p);
      const cb = click('s2', 'remote', null, b.p);       // 切回本机
      b.go({ ok: true, pending: true });
      await cb;
      a.go(late);
      assert.equal(await ca, false);
      assert.equal(getSwitching('s2').remote, null, `${JSON.stringify(late)}：仍显示正在切回本机`);
      setSwitching('s2', { remote: undefined });
    }
  });

  test('最新那次回来：待切换留着，没登记（直接换好 / 失败）撤掉', async () => {
    assert.equal(await click('s3', 'remote', 'A', Promise.resolve({ ok: true, pending: true })), true);
    assert.equal(getSwitching('s3').remote, 'A');
    assert.equal(await click('s3', 'remote', 'B', Promise.resolve({ ok: true })), true);
    assert.equal('remote' in getSwitching('s3'), false);
  });

  test('引擎：先 Kiro 后 Codex，Kiro 晚回来不改回 Kiro；两类、两条会话各算各的', async () => {
    const k = deferred<any>(); const c = deferred<any>();
    const ck = click('s4', 'engine', 'kiro', k.p);
    const cc = click('s4', 'engine', 'codex', c.p);
    const other = click('s5', 'engine', 'claude', Promise.resolve({ ok: true, pending: true }));
    const loc = click('s4', 'remote', 'tokyo', Promise.resolve({ ok: true, pending: true }));
    c.go({ ok: true, pending: true });
    await cc;
    k.go({ ok: true, engine: 'kiro', pending: true });
    assert.equal(await ck, false);
    assert.equal(getSwitching('s4').engine, 'codex');
    assert.equal(await loc, true, '换位置的序号和换引擎分开');
    assert.equal(getSwitching('s4').remote, 'tokyo');
    assert.equal(await other, true);
    assert.equal(getSwitching('s5').engine, 'claude');
  });
});

/*
  **取消待切换：「正在切去 ___」跟着撤**（第 10 轮审查意见）—— 一轮在跑时选了别的引擎 / 机器，再点徽标上的「取消」：
  主进程只更新 pending（不发 engine / targets-changed、也不发 pending-switch-result），原来头部和侧栏一直挂着已取消的目标。
  useAcp 的 cancelPendingSwitch 拿主进程返回的、取消后还剩的 pending 调 clearCancelledSwitching。
*/
describe('取消待切换', () => {
  const pend = async (sid: string, kind: 'engine' | 'remote', shown: SwitchEngine | string | null) => {
    assert.equal(await click(sid, kind, shown, Promise.resolve({ ok: true, pending: true })), true);
  };
  test('取消引擎：撤掉引擎那项', async () => {
    await pend('c1', 'engine', 'codex');
    clearCancelledSwitching('c1', 'engine', {});
    assert.equal(getSwitching('c1').engine, undefined);
  });
  test('取消运行位置（包括正在切回本机的 null）：撤掉位置那项', async () => {
    await pend('c2', 'remote', 'tokyo');
    clearCancelledSwitching('c2', 'remote', {});
    assert.equal('remote' in getSwitching('c2'), false);
    await pend('c2', 'remote', null);
    clearCancelledSwitching('c2', 'remote', {});
    assert.equal('remote' in getSwitching('c2'), false);
  });
  test('两项都登记着、只取消其中一项：另一项留着', async () => {
    await pend('c3', 'engine', 'claude');
    await pend('c3', 'remote', 'tokyo');
    clearCancelledSwitching('c3', 'remote', { engine: 'Claude Code' });
    assert.equal(getSwitching('c3').engine, 'claude', '引擎还在等，照旧显示');
    assert.equal('remote' in getSwitching('c3'), false);
    await pend('c4', 'engine', 'claude');
    await pend('c4', 'remote', 'osaka');
    clearCancelledSwitching('c4', 'engine', { remote: 'osaka' });
    assert.equal(getSwitching('c4').engine, undefined);
    assert.equal(getSwitching('c4').remote, 'osaka');
  });
  test('整段都取消（不带 kind）：两项都撤；取消别的类（权限）不碰这两项', async () => {
    await pend('c5', 'engine', 'kiro');
    await pend('c5', 'remote', 'tokyo');
    clearCancelledSwitching('c5', 'permission', { engine: 'Kiro', remote: 'tokyo' });
    assert.deepEqual(getSwitching('c5'), { engine: 'kiro', remote: 'tokyo' });
    clearCancelledSwitching('c5', undefined, {});
    assert.deepEqual(getSwitching('c5'), {});
  });
  test('接线：取消成功后按返回的 pending 撤', () => {
    const H = fs.readFileSync(new URL('../src/renderer/hooks/useAcp.ts', import.meta.url), 'utf8');
    const at = H.indexOf('const cancelPendingSwitch = useCallback(');
    const b = H.slice(at, at + 900);
    assert.ok(b.indexOf('if (r?.ok) clearCancelledSwitching(sessionId, kind, r.pending);') > b.indexOf('.cancelPendingSwitch(sessionId, kind)'));
  });
});

/*
  **前一次的「换好了」事件晚到，不撤更新的选择**（第 11 轮审查意见 2）：前一次已经换上、还在收尾时又选了另一个（登记成下一批），
  前一次的 engine-changed / targets-changed 随后才到 —— 原来无条件撤掉，头部和侧栏退回中间值。
*/
describe('主进程推来的「换好了」', () => {
  const pend = async (sid: string, kind: 'engine' | 'remote', shown: SwitchEngine | string | null) => {
    assert.equal(await click(sid, kind, shown, Promise.resolve({ ok: true, pending: true })), true);
  };
  test('引擎：先 Kiro（已换上、在收尾），再选 Codex（登记）；Kiro 的 engine-changed 后到 → 仍显示 Codex；Codex 的到了才撤', async () => {
    await pend('e1', 'engine', 'kiro');
    await pend('e1', 'engine', 'codex');
    settleSwitchEvent('e1', 'engine', 'kiro');
    assert.equal(getSwitching('e1').engine, 'codex', '旧的完成事件不撤更新的选择');
    settleSwitchEvent('e1', 'engine', 'codex');
    assert.equal(getSwitching('e1').engine, undefined);
  });
  test('运行位置：先 tokyo 再 osaka；tokyo 的 targets-changed 后到 → 仍显示 osaka；osaka 的到了才撤（按显示名或 id 对上都算）', async () => {
    await pend('e2', 'remote', 'tokyo');
    await pend('e2', 'remote', 'osaka');
    settleSwitchEvent('e2', 'remote', { remoteHost: 'tokyo', remoteId: 'graviton' });
    assert.equal(getSwitching('e2').remote, 'osaka');
    settleSwitchEvent('e2', 'remote', { remoteHost: 'osaka', remoteId: 'osaka-id' });
    assert.equal('remote' in getSwitching('e2'), false);
    await pend('e2', 'remote', 'osaka-id');
    settleSwitchEvent('e2', 'remote', { remoteHost: 'osaka', remoteId: 'osaka-id' });
    assert.equal('remote' in getSwitching('e2'), false, '显示的是 id（找不到显示名时）也对得上');
  });
  test('切回本机：先 tokyo 再本机；tokyo 的事件后到不撤「正在切回本机」，本机的到了才撤', async () => {
    await pend('e3', 'remote', 'tokyo');
    await pend('e3', 'remote', null);
    settleSwitchEvent('e3', 'remote', { remoteHost: 'tokyo', remoteId: 'graviton' });
    assert.equal(getSwitching('e3').remote, null);
    settleSwitchEvent('e3', 'remote', { remoteHost: null, remoteId: null });
    assert.equal('remote' in getSwitching('e3'), false);
  });
  test('没在切的时候来的事件（只换了目录 / 别处换的）：什么都不动；引擎事件不碰位置那项', async () => {
    settleSwitchEvent('e4', 'remote', { remoteHost: null });
    assert.deepEqual(getSwitching('e4'), {});
    await pend('e4', 'remote', 'tokyo');
    settleSwitchEvent('e4', 'engine', 'kiro');
    assert.equal(getSwitching('e4').remote, 'tokyo');
  });
  test('接线：useAcp 收 engine-changed / targets-changed 走 settleSwitchEvent，不再无条件撤', () => {
    const H = fs.readFileSync(new URL('../src/renderer/hooks/useAcp.ts', import.meta.url), 'utf8');
    const t = H.slice(H.indexOf('onTargetsChanged?.('), H.indexOf('onTargetsChanged?.(') + 600);
    assert.match(t, /settleSwitchEvent\(d\.sessionId, 'remote', \{ remoteHost: d\.remoteHost, remoteId: d\.remoteId \}\);/);
    assert.doesNotMatch(t, /setSwitching\(d\.sessionId, \{ remote: undefined \}\)/);
    const e = H.slice(H.indexOf('onEngineChanged?.('), H.indexOf('onEngineChanged?.(') + 400);
    assert.match(e, /settleSwitchEvent\(d\.sessionId, 'engine', d\.engine\);/);
    assert.doesNotMatch(e, /setSwitching\(d\.sessionId, \{ engine: undefined \}\)/);
  });
});

/*
  **一批的结果晚到，不撤这一批之后才点的**（第 12、13 轮审查意见）：上一批应用完、发出 pending={} 的结果，用户随后点了新目标（显示 ⏳），
  旧结果这时才被渲染层处理 —— 原来照撤，新目标就没了 ⏳（onPendingSwitches 也不会再画回来）。
  结果里带这一批实际处理的引擎 / 位置（handled），只撤显示的就是它的那项 —— 按值认，点击先于 IPC 到达、同一毫秒都分得清。
*/
describe('一批的结果（pending-switch-result）', () => {
  test('结果晚到：之后又点的引擎 / 位置（和这一批处理的不同）都留着', async () => {
    await click('r1', 'engine', 'codex', Promise.resolve({ ok: true, pending: true }));
    await click('r1', 'remote', 'osaka', Promise.resolve({ ok: true, pending: true }));
    const handled = { engine: 'kiro', remote: { id: 'graviton', label: 'tokyo-graviton' } };
    settleSwitchResult('r1', 'engine', handled);
    settleSwitchResult('r1', 'remote', handled);
    assert.deepEqual(getSwitching('r1'), { engine: 'codex', remote: 'osaka' }, '新选的不被旧结果撤掉');
  });
  test('显示的就是这一批处理的：撤掉（位置按显示名或 id 认；切回本机按 null 认）', async () => {
    await click('r2', 'engine', 'kiro', Promise.resolve({ ok: true, pending: true }));
    await click('r2', 'remote', 'tokyo-graviton', Promise.resolve({ ok: true, pending: true }));
    settleSwitchResult('r2', 'engine', { engine: 'kiro', remote: { id: 'graviton', label: 'tokyo-graviton' } });
    settleSwitchResult('r2', 'remote', { engine: 'kiro', remote: { id: 'graviton', label: 'tokyo-graviton' } });
    assert.deepEqual(getSwitching('r2'), {});
    await click('r2', 'remote', 'graviton', Promise.resolve({ ok: true, pending: true }));
    settleSwitchResult('r2', 'remote', { remote: { id: 'graviton', label: null } });
    assert.deepEqual(getSwitching('r2'), {});
    await click('r2', 'remote', null, Promise.resolve({ ok: true, pending: true }));
    settleSwitchResult('r2', 'remote', { remote: { id: 'graviton', label: 'tokyo-graviton' } });
    assert.equal(getSwitching('r2').remote, null, '这一批去的是 tokyo，显示的是切回本机：留着');
    settleSwitchResult('r2', 'remote', { remote: { id: null, label: null } });
    assert.deepEqual(getSwitching('r2'), {});
  });
  test('这一批没碰的那类：不撤（只换了权限 / 只换了引擎的那批，不撤正在切去的位置）', async () => {
    await click('r3', 'remote', 'osaka', Promise.resolve({ ok: true, pending: true }));
    settleSwitchResult('r3', 'remote', { engine: 'claude' });
    settleSwitchResult('r3', 'remote', {});
    assert.equal(getSwitching('r3').remote, 'osaka');
  });
  test('没带 handled（旧主进程）：照旧撤', async () => {
    await click('r4', 'engine', 'claude', Promise.resolve({ ok: true, pending: true }));
    settleSwitchResult('r4', 'engine', undefined);
    assert.equal(getSwitching('r4').engine, undefined);
  });
});
