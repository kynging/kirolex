import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { ReconnectGuard, SupersededError, sameReconnectTarget, supersedeInto } from '../src/main/reconnectSupersede.ts';
import { PendingSwitchBook, PendingSwitchRunner, runPendingSwitches, isReconnectKind, reconnectSwitchOwedIn, type PendingSwitch, type PendingKind } from '../src/main/pendingSwitch.ts';

/*
  **重连中又来重连类切换：立刻改道，不先起中间态**（第 8 轮，用户 2026-12-29「切 Claude Code 和本地还得等，不能立刻切」；
  Mac main-20261229-120629.log，「技术问题」：先点「Kiro」（本机 Claude Code → 本机 kiro，session/new 13 秒），4 秒后点「🌐 tokyo-graviton」，
  原来只登记、干等，等本机 kiro 起好、还给它回放了一次历史，才去 tokyo-graviton —— ~19 秒，白起一个本机 kiro）。
*/

describe('ReconnectGuard', () => {
  test('顶掉：关掉正在起的执行器（之后才起来的也立即关）、下一个检查点抛 SupersededError；换上执行器之后不再顶', () => {
    const killed: string[] = [];
    const g = new ReconnectGuard<string>((c) => killed.push(c));
    const it = g.begin('s', { kind: 'engine', value: { engine: 'kiro' }, label: 'Kiro' });
    g.track('s', 'p1');
    assert.deepEqual(g.current('s'), { kind: 'engine', value: { engine: 'kiro' }, label: 'Kiro' });
    assert.deepEqual(g.supersede('s', 'remote->tokyo'), { kind: 'engine', value: { engine: 'kiro' }, label: 'Kiro' });
    assert.deepEqual(killed, ['p1']);
    g.track('s', 'p2');
    assert.deepEqual(killed, ['p1', 'p2'], '被顶掉之后才起来的：立即关掉');
    assert.throws(() => g.throwIfSuperseded('s'), SupersededError);
    assert.equal(g.supersede('s', 'again'), null, '已经被顶过');
    g.end(it);
    assert.equal(g.current('s'), null);
    const it2 = g.begin('s', { kind: 'remote', value: { remoteId: 'tokyo' }, label: 'tokyo' });
    g.commit('s');
    assert.equal(g.supersede('s', 'engine->claude'), null, '已经换上执行器：不再顶，照常落定');
    g.end(it2);
  });
  test('sameReconnectTarget：每一类按自己的字段比', () => {
    assert.equal(sameReconnectTarget({ kind: 'engine', value: { engine: 'kiro' }, label: '' }, { kind: 'engine', value: { engine: 'kiro' } }), true);
    assert.equal(sameReconnectTarget({ kind: 'engine', value: { engine: 'kiro' }, label: '' }, { kind: 'engine', value: { engine: 'claude' } }), false);
    assert.equal(sameReconnectTarget({ kind: 'remote', value: { remoteId: null }, label: '' }, { kind: 'remote', value: { remoteId: undefined } }), true);
    assert.equal(sameReconnectTarget({ kind: 'remote', value: { remoteId: 'a' }, label: '' }, { kind: 'engine', value: { engine: 'kiro' } }), false);
  });
});

/**
 * 和 index.ts 同一个结构：每次重连（换引擎 / 换机器）占住会话、`reconnectGuard.begin`，预检 / 起执行器 / session/new 每一步之后
 * `throwIfSuperseded`，换上执行器前 `commit`，被顶掉就安静收尾（关执行器、不写记录、不提示）；新来的切换先过 `supersedeInto`
 * （queueSwitchWhileBusy 第一行），重连中登记的落定后 kick；批量应用走真的 PendingSwitchRunner / runPendingSwitches（RECONNECT_ORDER + carry）；
 * 自动回放历史（drainPrimeQueue）先问 `reconnectSwitchOwedIn`。
 */
type Target = { engine: string; remote: string | null };
function fakeApp(opts: { optionsGate?: boolean } = {}) {
  const gates: Array<{ step: string; target: Target; go: () => void }> = [];
  const killed: string[] = [];
  const spawned: Array<{ id: string; target: Target }> = [];
  const recordWrites: Target[] = [];
  const primed: string[] = [];
  const notices: string[] = [];
  let seq = 0;
  let live = { id: 'p0', target: { engine: 'claude', remote: null } as Target, needsPrime: false };
  let record: Target = { ...live.target };
  let reconfiguring = false;
  let busy = false;
  /** 收旧执行器时被顶掉：旧的已经放掉、中间那个没换上 —— 会话摘下，合并后的那一批去最终目标 */
  let detached = false;
  const retired: string[] = [];
  const guard = new ReconnectGuard<string>((c) => killed.push(c));
  const book = new PendingSwitchBook();
  const wait = (step: string, target: Target) => new Promise<void>((go) => gates.push({ step, target, go }));
  const same = (a: Target, b: Target) => a.engine === b.engine && a.remote === b.remote;
  /* drainPrimeQueue：还欠着重连类切换 / 一批还在收尾（回放留给那一批收尾时做）都不回放 */
  const maybePrime = () => {
    if (live.needsPrime && !reconnectSwitchOwedIn(book, 's', reconfiguring) && !runner.isApplying('s')) { live.needsPrime = false; primed.push(live.id); }
  };
  async function reconnect(kind: 'engine' | 'remote', target: Target): Promise<{ superseded?: boolean; unchanged?: boolean }> {
    if (same(target, live.target) && !detached) return { unchanged: true };
    reconfiguring = true;
    const it = guard.begin('s', { kind, value: kind === 'engine' ? { engine: target.engine } : { remoteId: target.remote }, label: kind === 'engine' ? target.engine : String(target.remote) });
    let client: string | undefined;
    try {
      await wait('preflight', target); guard.throwIfSuperseded('s');
      client = `p${++seq}`; spawned.push({ id: client, target }); guard.track('s', client);
      await wait('connect', target); guard.throwIfSuperseded('s');
      await wait('session/new', target); guard.throwIfSuperseded('s');
      await wait('retire', target);                              // retireExecutor(旧的)：换上之前还有一次 await
      if (!detached) retired.push(live.id);
      if (guard.isSuperseded('s')) { detached = true; throw new SupersededError('retire'); }   // dropRetiredIfSuperseded
      guard.commit('s');                                         // adoptExecutor 第一行：换上的那一刻起不能再顶
      live = { id: client, target, needsPrime: true }; detached = false;   // adoptExecutor
      record = { ...target }; recordWrites.push({ ...target });  // 写记录
      notices.push(`now runs on ${target.engine}@${target.remote || 'local'}`);
      maybePrime();                                              // emitSessionBusy（还在 reconfiguring：不会回放）
      return {};
    } catch (err) {
      if (err instanceof SupersededError || guard.isSuperseded('s')) { if (client && !killed.includes(client)) killed.push(client); return { superseded: true }; }
      throw err;
    } finally {
      guard.end(it);
      reconfiguring = false;
      maybePrime();                                              // 收尾时 emitSessionBusy 报 prime-pending → 排一次
    }
  }
  const runner = new PendingSwitchRunner(book, {
    isBusy: () => busy,
    apply: async (_sid, entries) => {
      const report = await runPendingSwitches(entries, {
        onDone: (kinds) => book.doneApplying('s', kinds),
        reconnect: async (head, carry) => {
          let t: Target = { ...live.target };
          for (const e of [head, ...carry]) {
            if (e.kind === 'engine') t = { ...t, engine: e.value.engine };
            if (e.kind === 'remote') t = { ...t, remote: e.value.remoteId };
          }
          const r = await reconnect(head.kind as 'engine' | 'remote', t);
          if (r.superseded) return { superseded: true };
          if (r.unchanged) return { unchanged: true };
          return { carried: true };
        },
        instant: async () => {},
      });
      /* applyPendingSwitchBatch 收尾：等配置恢复（engineOptionsReady）→ 换过执行器就回放历史 —— 收尾期间又选了位置的，回放留给最终那个后端 */
      if (opts.optionsGate) await wait('engineOptionsReady', live.target);
      if (report.superseded) return report;
      if (report.reconnects > 0 && live.needsPrime && !reconnectSwitchOwedIn(book, 's', reconfiguring)) { live.needsPrime = false; primed.push(live.id); }
      return report;
    },
  });
  const settledThenKick = async () => { while (reconfiguring) await new Promise((r) => setTimeout(r, 1)); await runner.kick('s'); };
  /** 右键菜单点一下（queueSwitchWhileBusy → 不忙就直接切） */
  function click(kind: 'engine' | 'remote', v: string | null): Promise<any> | string {
    const sw: PendingSwitch = { kind, value: kind === 'engine' ? { engine: v } : { remoteId: v }, label: String(v) };
    /* index.ts reconnectTargetKey：在现在的执行器上叠这些切换之后的完整目标 */
    const targetOf = (entries: Array<{ kind: string; value: any }>) => {
      let t: Target = { ...live.target };
      for (const e of entries) {
        if (e.kind === 'engine') t = { ...t, engine: e.value.engine };
        if (e.kind === 'remote') t = { ...t, remote: e.value.remoteId };
      }
      return JSON.stringify(t);
    };
    const out = supersedeInto(guard, book, 's', { ...sw, source: 'reconfiguring' as const }, { reconnectKind: isReconnectKind(kind as PendingKind), busy, targetOf });
    if (out === 'unchanged') return 'unchanged';
    if (out === 'superseded') { void settledThenKick(); return 'superseded'; }
    if (out === 'duplicate') return 'duplicate';
    if (busy || reconfiguring || runner.isApplying('s')) { book.set('s', sw); if (!busy) void settledThenKick(); return 'pending'; }
    const t = kind === 'engine' ? { ...live.target, engine: String(v) } : { ...live.target, remote: v };
    return reconnect(kind, t);
  }
  const next = async () => { for (let i = 0; i < 300 && !gates.length; i++) await new Promise((r) => setTimeout(r, 1)); return gates[0]; };
  const release = async () => { const g = await next(); assert.ok(g, '应该有一步挂着'); gates.shift(); g.go(); await new Promise((r) => setTimeout(r, 2)); return g; };
  return { click, release, next, gates, killed, spawned, retired, get detached() { return detached; }, recordWrites, primed, notices, book, runner,
    get live() { return live; }, get record() { return record; }, setBusy: (b: boolean) => { busy = b; } };
}

describe('引擎重连进行中又点了换机器：只发生一次指向最终 (引擎, 机器) 的重连', () => {
  test('本机 Claude Code → 点 Kiro（在起本机 kiro）→ 点 tokyo：本机 kiro 被关掉、不写记录、不提示；直接起 tokyo 上的 Kiro；历史只回放给它一次', async () => {
    const app = fakeApp();
    const first = app.click('engine', 'kiro') as Promise<any>;
    await app.release();                                  // 本机 kiro：预检过了
    const g = await app.next();
    assert.equal(g.step, 'connect', '本机 kiro 正在起');
    assert.equal(app.click('remote', 'tokyo'), 'superseded', '重连中又来重连类切换：立刻改道');
    assert.deepEqual(app.killed, ['p1'], '正在起的本机 kiro 当场关掉');
    app.gates.shift()!.go();                              // 它的 connect 回来（已经被关了）
    assert.deepEqual(await first, { superseded: true });
    /* 合并后的那一次：直接去最终目标 */
    for (const step of ['preflight', 'connect', 'session/new', 'retire']) {
      const r = await app.release();
      assert.equal(r.step, step);
      assert.deepEqual(r.target, { engine: 'kiro', remote: 'tokyo' }, `${step} 指向最终目标`);
    }
    await app.runner.settle('s');
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: 'tokyo' });
    assert.deepEqual(app.recordWrites, [{ engine: 'kiro', remote: 'tokyo' }], '被顶掉的那次没写记录，只写了最终那一次');
    assert.deepEqual(app.notices, ['now runs on kiro@tokyo'], '被顶掉的那次不说「已改由 X 运行」');
    assert.deepEqual(app.spawned.map((s) => s.target), [{ engine: 'kiro', remote: null }, { engine: 'kiro', remote: 'tokyo' }]);
    assert.ok(app.killed.includes('p1') && !app.killed.includes(app.live.id), '中间那个关掉了，最终那个活着');
    assert.deepEqual(app.primed, [app.live.id], '历史只回放给最终那个后端一次');
    assert.equal(app.book.has('s'), false);
  });

  test('session/new 已经回来、在收旧执行器（还没换上）时点：照样顶掉 —— 中间那个不换上、不写记录、不提示；直接去最终目标，回放只给它一次', async () => {
    const app = fakeApp();
    const first = app.click('engine', 'kiro') as Promise<any>;
    await app.release(); await app.release(); await app.release();   // 本机 kiro：session/new 回来了
    assert.equal((await app.next()).step, 'retire', '在收旧执行器（换上之前的最后一次 await）');
    assert.equal(app.click('remote', 'tokyo'), 'superseded', '还没换上：立刻改道');
    assert.deepEqual(app.killed, ['p1'], '中间那个（本机 kiro）当场关掉');
    await app.release();                                             // 旧的收完了
    assert.deepEqual(await first, { superseded: true });
    assert.deepEqual(app.retired, ['p0'], '旧的已经放掉');
    for (const step of ['preflight', 'connect', 'session/new', 'retire']) {
      const r = await app.release();
      assert.deepEqual([r.step, r.target], [step, { engine: 'kiro', remote: 'tokyo' }], `${step} 指向最终目标`);
    }
    await app.runner.settle('s');
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: 'tokyo' });
    assert.equal(app.detached, false, '最终那个换上了');
    assert.deepEqual(app.recordWrites, [{ engine: 'kiro', remote: 'tokyo' }], '中间那个不写记录');
    assert.deepEqual(app.notices, ['now runs on kiro@tokyo'], '中间那个不提示');
    assert.ok(!app.killed.includes(app.live.id));
    assert.deepEqual(app.primed, [app.live.id], '历史只回放给最终那个后端一次');
  });

  test('已经换上（adoptExecutor 之后）才点：不再顶 —— 照常落定，新来的接着切', async () => {
    const app = fakeApp({ optionsGate: true });
    app.setBusy(true);
    assert.equal(app.click('engine', 'kiro'), 'pending');
    app.setBusy(false);
    const done = app.runner.kick('s');
    for (let i = 0; i < 4; i++) await app.release();                // 本机 kiro 换上了
    assert.equal((await app.next()).step, 'engineOptionsReady');
    assert.equal(app.click('remote', 'tokyo'), 'pending', '换上之后：登记成下一批');
    assert.deepEqual(app.killed, []);
    await app.release();
    for (let i = 0; i < 5; i++) assert.deepEqual((await app.release()).target, { engine: 'kiro', remote: 'tokyo' });
    await done; await app.runner.settle('s');
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: 'tokyo' });
  });
});

describe('一批切换收尾时（已经换上、在等配置恢复）又选了运行位置', () => {
  test('这一批不给中间那个后端回放历史；下一批直接去最终目标，回放只给最终那个一次', async () => {
    const app = fakeApp({ optionsGate: true });
    app.setBusy(true);
    assert.equal(app.click('engine', 'kiro'), 'pending', '一轮在跑：登记');
    app.setBusy(false);
    const done = app.runner.kick('s');
    for (const step of ['preflight', 'connect', 'session/new', 'retire']) assert.equal((await app.release()).step, step);
    assert.equal((await app.next()).step, 'engineOptionsReady', '这一批在收尾');
    assert.deepEqual(app.primed, [], 'drainPrimeQueue：一批还在收尾，不抢着回放');
    assert.equal(app.click('remote', 'tokyo'), 'pending', '已经换上（过了 commit），登记成下一批');
    await app.release();                                  // 配置恢复落定 → 这一批收尾
    assert.deepEqual(app.primed, [], '中间那个（本机 kiro）马上要被换掉：不给它回放');
    for (const step of ['preflight', 'connect', 'session/new', 'retire', 'engineOptionsReady']) {
      const r = await app.release();
      assert.deepEqual([r.step, r.target], [step, { engine: 'kiro', remote: 'tokyo' }]);
    }
    await done; await app.runner.settle('s');
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: 'tokyo' });
    assert.deepEqual(app.primed, [app.live.id], '历史只回放给最终那个后端一次');
  });
});

describe('别的口径不变', () => {
  test('会话正在跑一轮：不打断，两次都登记，这一轮结束后合并成一次重连', async () => {
    const app = fakeApp();
    app.setBusy(true);
    assert.equal(app.click('engine', 'kiro'), 'pending');
    assert.equal(app.click('remote', 'tokyo'), 'pending');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(app.gates.length, 0, '一轮在跑：一次都没开始重连');
    app.setBusy(false);
    const done = app.runner.kick('s');
    for (let i = 0; i < 4; i++) assert.deepEqual((await app.release()).target, { engine: 'kiro', remote: 'tokyo' });
    await done;
    assert.equal(app.spawned.length, 1, '只起了一次');
    assert.deepEqual(app.recordWrites, [{ engine: 'kiro', remote: 'tokyo' }]);
  });

  test('重连中点了另一类、但和合并后的目标一样（本机 Claude Code → 本机 Kiro 途中点「本地」）：不顶、不登记，正在起的那个照常起', async () => {
    const app = fakeApp();
    const first = app.click('engine', 'kiro') as Promise<any>;
    await app.release();                                  // 本机 kiro：预检过了，在起
    assert.equal((await app.next()).step, 'connect');
    assert.equal(app.click('remote', null), 'unchanged', '「本地」就是合并后的目标：不改道');
    assert.deepEqual(app.killed, [], '正在起的本机 kiro 不关');
    assert.equal(app.book.has('s'), false, '不登记');
    for (const step of ['connect', 'session/new', 'retire']) assert.equal((await app.release()).step, step);
    await first; await app.runner.settle('s');
    assert.equal(app.spawned.length, 1, '只起了一次');
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: null });
    assert.deepEqual(app.recordWrites, [{ engine: 'kiro', remote: null }]);
  });

  test('换机器途中点「运行引擎」里现在这个（合并后目标不变）：同样不顶；点了别的引擎才顶', async () => {
    const app = fakeApp();
    const first = app.click('remote', 'tokyo') as Promise<any>;
    await app.release();
    assert.equal(app.click('engine', 'claude'), 'unchanged', '引擎没变');
    assert.deepEqual(app.killed, []);
    assert.equal(app.click('engine', 'kiro'), 'superseded', '改了引擎：照样顶掉、合并');
    assert.deepEqual(app.killed, ['p1']);
    await app.release();                                   // 被顶掉的那次：connect 回来（已经关了）
    assert.deepEqual(await first, { superseded: true });
    for (let i = 0; i < 4; i++) assert.deepEqual((await app.release()).target, { engine: 'kiro', remote: 'tokyo' });
    await app.runner.settle('s');
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: 'tokyo' });
  });

  test('连点同一个：正在切的就是它，不重连、不关它', async () => {
    const app = fakeApp();
    const first = app.click('engine', 'kiro') as Promise<any>;
    await app.release();
    assert.equal(app.click('engine', 'kiro'), 'duplicate');
    assert.deepEqual(app.killed, []);
    await app.release(); await app.release(); await app.release();
    await first;
    assert.equal(app.spawned.length, 1);
    assert.deepEqual(app.live.target, { engine: 'kiro', remote: null });
  });

  test('切回当前值：正在起的那个关掉，合并后的那一批发现「没变」，不再起执行器、不写记录', async () => {
    const app = fakeApp();
    const first = app.click('engine', 'kiro') as Promise<any>;
    await app.release();
    assert.equal(app.click('engine', 'claude'), 'superseded');
    const g = await app.next(); app.gates.shift(); g.go();
    await first;
    await new Promise((r) => setTimeout(r, 10));
    await app.runner.settle('s');
    assert.equal(app.gates.length, 0, '没有再起执行器');
    assert.deepEqual(app.live.target, { engine: 'claude', remote: null });
    assert.deepEqual(app.recordWrites, []);
    assert.equal(app.spawned.length, 1);
  });

  test('不忙时点和现在一样的：不重连', async () => {
    const app = fakeApp();
    assert.deepEqual(await app.click('engine', 'claude'), { unchanged: true });
    assert.equal(app.spawned.length, 0);
  });
});

/* ───────── 接线 ───────── */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
const M = strip(fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'));
const S = strip(fs.readFileSync(new URL('../src/renderer/components/Sidebar.tsx', import.meta.url), 'utf8'));
const A = strip(fs.readFileSync(new URL('../src/renderer/App.tsx', import.meta.url), 'utf8'));
const H = strip(fs.readFileSync(new URL('../src/renderer/hooks/useAcp.ts', import.meta.url), 'utf8'));
const body = (src: string, anchor: string, n: number) => { const at = src.indexOf(anchor); assert.ok(at >= 0, anchor); return src.slice(at, at + n); };

describe('接线（index.ts）', () => {
  test('queueSwitchWhileBusy 第一件事：新建中记进这次新建，重连中又来重连类就顶掉', () => {
    const q = body(M, 'function queueSwitchWhileBusy(', 800);
    assert.match(q, /switchWhileCreating\(sessionId, kind, value, label\) \|\| supersedeReconnect\(sessionId, kind, value, label, fromPending\)/);
    const s = body(M, 'function supersedeReconnect(', 1500);
    assert.match(s, /supersedeInto\(reconnectGuard, pendingSwitches, sessionId,/);
    assert.match(s, /busy: !!e\?\.busy \|\| !!e\?\.autonomous/);
    assert.match(s, /kickPendingWhenSettled\(sessionId, kind, label\)/);
    /* 合并后的完整目标没变（另一类选了现在的值）：不顶 */
    assert.match(s, /targetOf: \(entries\) => reconnectTargetKey\(sessionId, entries\)/);
    assert.match(s, /if \(outcome === 'unchanged'\) \{/);
    assert.match(s, /logger\.info\('pending-switch', `superseded sessionId=/);
  });
  test('五条重连路径都登记成「正在进行、还能被顶掉」，被顶掉就 quietlySuperseded（不写记录、不提示、不退回界面）', () => {
    for (const [anchor, kind, n] of [
      ['const switchEngineImpl = async (', 'engine', 8000],
      ['const switchKiroAgentImpl = async', 'agent', 6000],
      ['const switchMcpComboImpl = async', 'combo', 5000],
      ['const switchModelImpl = async', 'model', 8000],
    ] as const) {
      const b = body(M, anchor, n);
      const begin = b.indexOf(`reconnectGuard.begin(sessionId, { kind: '${kind}'`);
      assert.ok(begin > 0, `${anchor}：登记`);
      assert.ok(b.indexOf('reconnectGuard.end(guard);') > begin, `${anchor}：收尾`);
      assert.match(b, /reconnectGuard\.isSuperseded\(sessionId\)\) (\{ supersededDetached\.add\(sessionId\); )?return quietlySuperseded\(sessionId,/, `${anchor}：被顶掉安静收尾`);
    }
    /* 换机器：在入口这一层登记（IPC 和批量应用两个入口都走 guardedRemote） */
    const g = body(M, 'const guardedRemote = (', 800);
    assert.match(g, /reconnectGuard\.begin\(sessionId, \{ kind: 'remote'/);
    assert.match(g, /return run\(\)\.finally\(\(\) => reconnectGuard\.end\(guard\)\);/);
    assert.match(M, /return guardedRemote\(sessionId, target, localDir, hint\);/);
    assert.match(M, /return guardedRemote\(sessionId, target, v\.localDir, v\.hint\);/);
    assert.match(body(M, 'const applySessionTarget = async (', 9000), /reconnectGuard\.isSuperseded\(sessionId\)\) return quietlySuperseded\(sessionId,/);
    /* 换组合走的 remountWithProfile：被顶掉就抛 SupersededError，不收旧执行器 */
    const rm = body(M, '  async function remountWithProfile(', 4000);
    const sup = rm.indexOf('throw err instanceof SupersededError ? err : new SupersededError');
    assert.ok(sup > 0 && sup < rm.indexOf('void detachExecutor(sessionId);'), '被顶掉时不收旧执行器');
    const q = body(M, 'function quietlySuperseded(', 500);
    assert.doesNotMatch(q, /writeRecord|sessionNotice|noteInSession|engine-changed/);
    assert.match(q, /client\.disconnect\(\)/);
    /* 换引擎被顶掉：不发「退回原来的引擎」、不说「没换成」 */
    const en = body(M, 'const switchEngineImpl = async (', 8000);
    const catchAt = en.indexOf('return quietlySuperseded(sessionId, `engine->');
    assert.ok(catchAt > 0 && catchAt < en.indexOf("mainWindow?.webContents.send('session:engine-changed', { sessionId, engine: before });"));
  });
  test('起执行器都经过 guardClient：登记给 guard（被顶掉之后才起来的立即关掉）；session/new / load 回来时被顶掉了就不用它，没被顶掉才算换上', () => {
    assert.match(body(M, 'function armKiroModelAlign(', 300), /guardClient\(client, sessionId\);/);
    const c = body(M, 'async function connectWithModelFallback(', 22000);
    assert.match(c, /guardClient\(client, sessionId\);/, '非 kiro 那一支');
    assert.match(c, /if \(sessionId\) reconnectGuard\.throwIfSuperseded\(sessionId\);/, '被顶掉了不再试下一个候选模型');
    const gc = body(M, 'function guardClient(', 700);
    assert.match(gc, /if \(!sessionId \|\| !reconnectGuard\.active\(sessionId\)\) return;/);
    assert.match(gc, /for \(const m of \['newSession', 'loadSession'\] as const\)/);
    assert.ok(gc.indexOf('reconnectGuard.throwIfSuperseded(sessionId);') > 0);
    assert.equal(gc.indexOf('reconnectGuard.commit('), -1, 'session/new / load 回来还不算换上（第 11 轮审查）');
    /* 「不能再顶」的落点：换上执行器的那一刻（adoptExecutor 第一件事） */
    assert.match(body(M, 'function adoptExecutor(', 200), /\{\s*\n\s*reconnectGuard\.commit\(sessionId\);/);
    /* 先建好新的、收旧的、再换上的三条路：收旧执行器那段等待之后再查一次 */
    for (const what of ['switch remote target', 'switch engine', 'remount']) {
      assert.match(M, new RegExp(`await retireExecutor\\(oldEntry\\.client\\); \\} catch \\{[^\\n]*\\}\\s*\\n\\s*dropRetiredIfSuperseded\\(sessionId, oldEntry\\);\\s*\\n\\s*adoptExecutor\\(sessionId, nextEntry, '${what}'\\);`), what);
    }
    const drop = body(M, 'function dropRetiredIfSuperseded(', 600);
    assert.match(drop, /supersededDetached\.add\(sessionId\);/);
    assert.match(drop, /throw new SupersededError\('retire'\);/);
  });
  test('批量应用：被顶掉的那一批到此为止，不说结果；换模型那次被顶掉的，合并后的那批做完重新接上', () => {
    const b = body(M, 'applyPendingSwitchBatch = async (', 9000);
    assert.match(b, /if \(r\?\.superseded\) \{ restore\(\); return \{ superseded: true \}; \}/);
    assert.match(b, /if \(report\.superseded\) \{[^\n]*return; \}/);
    assert.match(b, /supersededDetached\.delete\(sessionId\) && !sessionClients\.get\(sessionId\)/);
    /* 收尾时回放历史之前先问还有没有重连类切换要做 */
    const ask = b.indexOf("if (reconnectSwitchOwed(sessionId)) logger.info('prime', `batch rebuild skipped");
    assert.ok(ask > 0 && ask < b.indexOf('await primeHistoryNow(sessionId)'), '回放之前先问');
  });
  test('自动回放历史：还有重连类切换要做 / 正在被替换时不给现在这个后端回放', () => {
    const d = body(M, 'function drainPrimeQueue(', 1500);
    assert.match(d, /if \(reconnectSwitchOwed\(sessionId\)\) \{/);
    assert.match(d, /if \(pendingSwitchRunner\.isApplying\(sessionId\)\) \{ setTimeout\(\(\) => schedulePrime\(sessionId\), 1000\); continue; \}/);
    /* 换上执行器之后（逐段重放模式）：还登记着重连类切换就只记下欠着 */
    assert.match(body(M, 'function restoreContextAfterExecutorSwap(', 700), /if \(reconnectSwitchOwedIn\(pendingSwitches, sessionId, false\)\) logger\.info\('prime',[^\n]*\n\s*else void primeHistoryNow\(sessionId\)/);
    assert.match(M, /return reconnectSwitchOwedIn\(pendingSwitches, sessionId, reconfiguringSessions\.has\(sessionId\)\);/);
  });
});

describe('接线（界面：点了就显示新选的）', () => {
  test('侧栏：换引擎 / 换机器点下去就记「正在切去 ___」；只是登记成待切换时留着，主进程说结果再撤', () => {
    const eng = body(S, 'const onSetEngine = async (', 1200);
    assert.ok(eng.indexOf('setSwitching(sessionId, { engine });') < eng.indexOf('api.switchEngine(sessionId, engine'));
    assert.match(eng, /if \(!settleSwitchReply\(sessionId, 'engine', latest, r, engine\)\) return;/);
    assert.ok(eng.indexOf("const latest = beginSwitchRequest(sessionId, 'engine');") < eng.indexOf('api.switchEngine(sessionId, engine'));
    const tgt = body(S, 'const onSetTarget = async (', 1600);
    assert.ok(tgt.indexOf("const latest = beginSwitchRequest(sessionId, 'remote');") < tgt.indexOf('api.setRemoteTarget('));
    assert.match(tgt, /if \(!settleSwitchReply\(sessionId, 'remote', latest, r, shown\)\) return;/);
    assert.doesNotMatch(tgt, /\.finally\(/, '不再无条件撤掉（会把更新的选择撤掉）');
    assert.match(S, /\{pendingEngine && \(\s*<span className="session-remote session-remote-switching" title=\{t\('Switching engine…'\)\}>/);
    assert.match(S, /\(getSwitching\(ctxSession\.id\)\.engine \|\| ctxSession\.engine \|\| 'kiro'\) === eng \? '✓ ' : '　'/);
  });
  test('会话头部：引擎徽标显示正在切去的那个（⏳），运行位置也显示；主进程说结果了撤掉', () => {
    assert.match(A, /const sw = getSwitching\(sid\);/);
    assert.match(A, /\{session && !getSwitching\(sid\)\.engine && \(/);
    assert.match(A, /⏳ <EngineIcon engine=\{shownEngine\} size=\{14\} \/>/);
    assert.match(A, /useSyncExternalStore\(onSwitchingChange, switchingVersion\);/);
    /* 主进程说结果了撤掉：换好了的事件只撤对得上的那个；一批的结果只撤这一批开始之前点的（见 switchingViewOrder.test.ts） */
    assert.match(H, /settleSwitchEvent\(d\.sessionId, 'remote', \{ remoteHost: d\.remoteHost, remoteId: d\.remoteId \}\);/);
    assert.match(H, /settleSwitchEvent\(d\.sessionId, 'engine', d\.engine\);/);
    assert.match(H, /if \(!d\.pending\?\.engine\) settleSwitchResult\(d\.sessionId, 'engine', d\.handled\);/);
    assert.match(H, /if \(!d\.pending\?\.remote\) settleSwitchResult\(d\.sessionId, 'remote', d\.handled\);/);
    /* 结果里带这一批实际处理的引擎 / 位置（按值认归属） */
    const b = body(M, 'applyPendingSwitchBatch = async (', 1500);
    assert.match(b, /if \(e\.kind === 'engine'\) handled\.engine = engineOf\(\{ engine: e\.value\?\.engine \}\);/);
    assert.match(b, /handled\.remote = \{ id, label: id \? \(findRemoteTarget\(KIROLEX_CONFIG_PATH, id\)\?\.label \|\| null\) : null \};/);
    assert.match(body(M, "mainWindow?.webContents.send('acp:pending-switch-result', {", 900), /\n\s*handled,\n/);
  });
});
describe('接线（界面：在等正在进行的那次切换时，不说「这一轮还在跑」）', () => {
  const C = strip(fs.readFileSync(new URL('../src/renderer/components/ChatArea.tsx', import.meta.url), 'utf8'));
  test('没有一轮在跑：输入框下的徽标说「正在切换到 X」，会话里不画「这一轮还在跑…停止这一轮并立即切换」那张卡', () => {
    assert.match(C, /const switchingNotTurn = hasPendingSwitch && sessionConnected && !isStreaming && !compacting;/);
    assert.match(C, /connecting: !sessionConnected \|\| switchingNotTurn,/);
    assert.match(C, /if \(switching && !untilConnected\) \{/);
    for (const kind of ['engine', 'remote', 'combo']) {
      assert.ok(C.includes(`onCancel={() => onCancelPendingSwitch?.('${kind}')} switching={switchingNotTurn} />`), kind);
    }
  });
});
