import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  queueUpMode,
  queueUpTitleKey,
  takeQueuedForSteer,
  restoreQueuedAfterSteer,
  queueSteerOutcome,
  queueSteerFailureKey,
  QueueSteerHold,
} from '../src/renderer/queueSteer.ts';

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

/**
 * 用户 2026-12-04：「队列第一条的 ↑ 怎么点都没反应」—— 第一条的 ↑ 改成「插进当前这一轮」（steer），
 * 不能 steer 时照样显示、置灰、title 说清原因；第 2 条以后仍然是上移一位。
 */
describe('排队卡片的 ↑：第一条是 steer，后面的是上移', () => {
  const base = { index: 0, running: true, rebuilding: false, compacting: false, connecting: false, enterKind: 'steer' as const };

  test('第 2 条以后永远是上移，不看会话状态', () => {
    assert.equal(queueUpMode({ ...base, index: 1 }), 'move');
    assert.equal(queueUpMode({ ...base, index: 3, running: false, enterKind: 'queue' }), 'move');
    assert.equal(queueUpMode({ ...base, index: 2, rebuilding: true }), 'move');
  });

  test('第一条：这一轮在跑、引擎能插进去 → steer', () => {
    assert.equal(queueUpMode(base), 'steer');
  });

  test('第一条：正在重建历史 → rebuilding（先于别的原因）', () => {
    assert.equal(queueUpMode({ ...base, rebuilding: true }), 'rebuilding');
    assert.equal(queueUpMode({ ...base, rebuilding: true, enterKind: 'queue', compacting: true }), 'rebuilding');
  });

  test('第一条：没在跑一轮 / 在等连接 / 在等压缩 → no-turn', () => {
    assert.equal(queueUpMode({ ...base, running: false }), 'no-turn');
    assert.equal(queueUpMode({ ...base, connecting: true }), 'no-turn');
    assert.equal(queueUpMode({ ...base, compacting: true }), 'no-turn');
    /* 引擎本来也插不进去，但眼下根本没有一轮：先说没有一轮 */
    assert.equal(queueUpMode({ ...base, running: false, enterKind: 'queue' }), 'no-turn');
  });

  test('第一条：引擎不支持插进当前这一轮（KiroLex 队列 / 交给适配器排）→ unsupported', () => {
    assert.equal(queueUpMode({ ...base, enterKind: 'queue' }), 'unsupported');
    assert.equal(queueUpMode({ ...base, enterKind: 'handoff' }), 'unsupported');
  });

  test('同一会话上一条卡片的 steer 还在等结果 → 第一条 steering（置灰），第 2 条以后照样上移', () => {
    assert.equal(queueUpMode({ ...base, steering: true }), 'steering');
    assert.equal(queueUpMode({ ...base, steering: true, index: 1 }), 'move');
    assert.equal(queueUpTitleKey('steering', false), 'The previous message is still being added to this turn; try again once it has a result');
  });

  test('每种模式的 title 都写清楚；带附件的 steer 说明附件怎么带', () => {
    assert.equal(queueUpTitleKey('move', false), 'Move up one');
    assert.equal(queueUpTitleKey('steer', false), 'Add to the turn that is running now (steer)');
    assert.match(queueUpTitleKey('steer', true), /attachments go along as file paths/);
    assert.equal(queueUpTitleKey('no-turn', false), 'No turn is running right now; it sends automatically once connected / compacted');
    assert.equal(queueUpTitleKey('unsupported', true), 'This engine cannot add to the running turn; it sends after this turn ends');
    assert.equal(queueUpTitleKey('rebuilding', false), 'Rebuilding history; it sends automatically when that finishes');
  });

  test('新文案中英文两份都有', () => {
    const ZH = read('src/renderer/i18nZh/chat.ts');
    for (const mode of ['steer', 'steering', 'no-turn', 'unsupported', 'rebuilding'] as const) {
      for (const att of [false, true]) {
        const key = queueUpTitleKey(mode, att);
        assert.ok(ZH.includes(`'${key}':`), `中文表缺 ${key}`);
      }
    }
    assert.ok(ZH.includes("'插进正在进行的这一轮（steer）'"));
    assert.ok(ZH.includes("'当前没有进行中的一轮，连上 / 压缩完后会自动发送'"));
    assert.ok(ZH.includes("'这个引擎不支持插进当前这一轮，会在这一轮结束后发送'"));
    assert.ok(ZH.includes("'正在重建历史，完成后自动发送'"));
    for (const r of [undefined, 'idle', 'priming', 'unsupported', 'handoff', 'write-failed', 'looping', 'steering']) {
      const key = queueSteerFailureKey(r);
      assert.ok(ZH.includes(`'${key}':`), `中文表缺 ${key}`);
    }
  });
});

describe('steer 成功从队列拿掉、失败放回原位', () => {
  const q = (...ids: string[]) => ids.map((id) => ({ id, content: id, attachments: [], createdAt: 0 }));
  const ids = (list: { id: string }[]) => list.map((i) => i.id).join(',');

  test('拿掉那条：少一条，其余顺序不变', () => {
    const queue = q('a', 'b', 'c');
    const taken = takeQueuedForSteer(queue, 'a');
    assert.ok(taken);
    assert.equal(taken!.item.id, 'a');
    assert.equal(ids(taken!.queue), 'b,c');
    assert.equal(ids(queue), 'a,b,c', '不改原数组');
  });

  test('找不到就是 null（已经被自动发走 / 撤回了）', () => {
    assert.equal(takeQueuedForSteer(q('a'), 'zz'), null);
  });

  test('失败放回原位：队列和点之前一模一样', () => {
    const queue = q('a', 'b', 'c');
    const taken = takeQueuedForSteer(queue, 'a')!;
    assert.deepEqual(restoreQueuedAfterSteer(taken.queue, taken), queue);
    const mid = takeQueuedForSteer(queue, 'b')!;
    assert.equal(ids(restoreQueuedAfterSteer(mid.queue, mid)), 'a,b,c');
  });

  test('等结果期间队尾又排进一条：照样回到原位，新的那条留在后面', () => {
    const taken = takeQueuedForSteer(q('a', 'b'), 'a')!;
    assert.equal(ids(restoreQueuedAfterSteer([...taken.queue, ...q('n')], taken)), 'a,b,n');
  });

  test('前面有「重建后发送」那几条：放回它们之后', () => {
    const queue = [{ id: 'r', content: 'r', attachments: [], createdAt: 0, afterRebuild: true }, ...q('a', 'b')];
    const taken = takeQueuedForSteer(queue, 'a')!;
    assert.equal(ids(taken.queue), 'r,b');
    assert.equal(ids(restoreQueuedAfterSteer(taken.queue, taken)), 'r,a,b');
    /* 前一条在等的时候没了：放回「重建后发送」之后的队头 */
    assert.equal(ids(restoreQueuedAfterSteer(q('b'), taken)), 'a,b');
  });

  test('已经在队列里（比如轮末对账放回来过）就不再放第二遍', () => {
    const taken = takeQueuedForSteer(q('a', 'b'), 'a')!;
    assert.equal(ids(restoreQueuedAfterSteer(q('a', 'b'), taken)), 'a,b');
  });

  test('结果怎么处理：steered / 适配器自己起了一轮都算发出去了；其余放回', () => {
    assert.equal(queueSteerOutcome({ steered: true }), 'steered');
    assert.equal(queueSteerOutcome({ steered: false, reason: 'handed-off' }), 'handed-off');
    for (const reason of ['idle', 'priming', 'unsupported', 'handoff', 'write-failed', 'ipc-error', undefined]) {
      assert.equal(queueSteerOutcome({ steered: false, reason }), 'restore', String(reason));
    }
  });
});

describe('steer 等结果期间队列不自动发送：失败放回后照样排在最前', () => {
  type Item = { id: string; content: string; attachments: never[]; createdAt: number };
  const q = (...ids: string[]): Item[] => ids.map((id) => ({ id, content: id, attachments: [], createdAt: 0 }));

  /* 和 App 同一个流程：点 ↑ → 拿掉第一条、hold → 等 steer 结果 → 放回 / 拿掉 → release → 排空 */
  function simulate(steerResult: { steered: boolean; reason?: string }) {
    const hold = new QueueSteerHold();
    let queue = q('a', 'b', 'c');
    const sent: string[] = [];
    let turnRunning = true;
    /* 排空 effect 的这一部分判据：这一轮不在跑、也没被 steer 挡着，才发队首 */
    const drain = () => {
      if (turnRunning || hold.held('s1') || !queue.length) return;
      sent.push(queue[0].id);
      queue = queue.slice(1);
    };
    const taken = takeQueuedForSteer(queue, 'a')!;
    hold.hold('s1');
    queue = taken.queue;
    /* 等 steer 结果的时候这一轮结束了：排空跑了一次 */
    turnRunning = false;
    drain();
    assert.deepEqual(sent, [], '等结果期间不能把第二条发出去');
    /* 结果回来 */
    if (queueSteerOutcome(steerResult) === 'restore') queue = restoreQueuedAfterSteer(queue, taken);
    hold.release('s1');
    drain();
    return { sent, queue: queue.map((i) => i.id) };
  }

  test('这一轮在等结果时结束、steer 回 idle：第一条照样先发，后面顺序不变', () => {
    const r = simulate({ steered: false, reason: 'idle' });
    assert.deepEqual(r.sent, ['a']);
    assert.deepEqual(r.queue, ['b', 'c']);
  });

  test('被拒 / 超时同样：放回原位，先发的是它', () => {
    for (const reason of ['unsupported', 'write-failed', 'ipc-error']) {
      assert.deepEqual(simulate({ steered: false, reason }).sent, ['a'], reason);
    }
  });

  test('steer 成功：它不再进队列，放开后发的是原来的第二条', () => {
    const r = simulate({ steered: true });
    assert.deepEqual(r.sent, ['b']);
    assert.deepEqual(r.queue, ['c']);
  });

  test('hold 按会话、按次数计：两次 hold 要两次 release；别的会话不受影响', () => {
    const hold = new QueueSteerHold();
    hold.hold('s1'); hold.hold('s1');
    assert.equal(hold.held('s2'), false);
    hold.release('s1');
    assert.equal(hold.held('s1'), true);
    hold.release('s1');
    assert.equal(hold.held('s1'), false);
    hold.release('s1');
    assert.equal(hold.held('s1'), false, '多放一次不会变成负数');
  });
});

describe('连续点两条、两次都失败：顺序不乱', () => {
  type Item = { id: string; content: string; attachments: never[]; createdAt: number };
  const q = (...ids: string[]): Item[] => ids.map((id) => ({ id, content: id, attachments: [], createdAt: 0 }));
  const ids = (list: { id: string }[]) => list.map((i) => i.id).join(',');

  /* 和 App 同一个流程：hold 着就不接第二次点击（`fail('steering')`），否则拿掉那条、hold，等结果 */
  function click(state: { queue: Item[]; hold: InstanceType<typeof QueueSteerHold> }, id: string) {
    if (state.hold.held('s1')) return null;
    state.hold.hold('s1');
    const taken = takeQueuedForSteer(state.queue, id)!;
    state.queue = taken.queue;
    return {
      fail: () => { state.queue = restoreQueuedAfterSteer(state.queue, taken); state.hold.release('s1'); },
    };
  }

  test('a 在等结果时点 b（它成了第一条）：不接；a 失败放回后是 a,b,c', () => {
    const state = { queue: q('a', 'b', 'c'), hold: new QueueSteerHold() };
    const a = click(state, 'a')!;
    assert.equal(ids(state.queue), 'b,c');
    /* b 现在是第一条，它的 ↑ 是 steering（置灰）；真点到了也不接 */
    assert.equal(queueUpMode({ index: 0, running: true, rebuilding: false, compacting: false, connecting: false, enterKind: 'steer', steering: state.hold.held('s1') }), 'steering');
    assert.equal(click(state, 'b'), null);
    a.fail();
    assert.equal(ids(state.queue), 'a,b,c');
  });

  test('a 失败放回之后再点 a、再失败：仍是 a,b,c；先后两条各自失败也不颠倒', () => {
    const state = { queue: q('a', 'b', 'c'), hold: new QueueSteerHold() };
    click(state, 'a')!.fail();
    click(state, 'a')!.fail();
    assert.equal(ids(state.queue), 'a,b,c');
    /* 拿走的是中间那条（b）时，失败也回到原位 */
    click(state, 'b')!.fail();
    assert.equal(ids(state.queue), 'a,b,c');
  });

  test('对照：要是允许两条一起等，先后失败放回会变成 b,a,c —— 所以必须挡住第二次', () => {
    let queue = q('a', 'b', 'c');
    const ta = takeQueuedForSteer(queue, 'a')!; queue = ta.queue;
    const tb = takeQueuedForSteer(queue, 'b')!; queue = tb.queue;
    queue = restoreQueuedAfterSteer(queue, ta);
    queue = restoreQueuedAfterSteer(queue, tb);
    assert.equal(ids(queue), 'b,a,c');
  });
});

describe('接线：第一条 ↑ 调 steer 路由，后面的仍是 onMoveQueuedMessage(id, -1)', () => {
  const CHAT = read('src/renderer/components/ChatArea.tsx');
  const APP = read('src/renderer/App.tsx');
  const at = CHAT.indexOf('{index === 0 ? (');
  assert.ok(at > 0, '找不到第一条 ↑ 的分支');
  const actions = CHAT.slice(at, CHAT.indexOf('onMoveQueuedMessage(item.id, 1)', at));

  test('第一条走 onSteerQueuedMessage，按 queueUpMode 置灰、title 按原因', () => {
    assert.match(actions, /index === 0 \?/);
    assert.match(actions, /onClick=\{\(\) => onSteerQueuedMessage\?\.\(item\.id\)\}/);
    assert.match(actions, /disabled=\{upMode !== 'steer'\}/);
    assert.match(actions, /title=\{t\(queueUpTitleKey\(upMode, item\.attachments\.length > 0\)\)\}/);
    assert.match(CHAT, /const upMode = queueUpMode\(/);
  });

  test('第 2 条以后的 ↑ 不变：上移一位', () => {
    const move = actions.slice(actions.indexOf(') : ('));
    assert.doesNotMatch(actions.slice(0, actions.indexOf(') : (')), /onMoveQueuedMessage/);
    assert.match(move, /onClick=\{\(\) => onMoveQueuedMessage\(item\.id, -1\)\}/);
    assert.match(move, /title=\{t\('Move up one'\)\}/);
    assert.doesNotMatch(move, /onSteerQueuedMessage/);
  });

  test('App：卡片的 steer 用忙时 Enter 同一套（busyEnterKind / busyEnterRoute / steerMessage），日志 reason=queue-card', () => {
    const s = APP.indexOf('const handleSteerQueuedMessage');
    assert.ok(s > 0);
    const body = APP.slice(s, APP.indexOf('}, [', s));
    assert.match(body, /busyEnterKind\(/);
    assert.match(body, /busyEnterFor\(/);
    assert.match(body, /busyEnterRoute\(/);
    assert.match(body, /steerMessage\(/);
    assert.match(body, /steerPayload\(/);
    assert.match(body, /logBusyEnterLine\(sid, 'steered', 'queue-card'\)/);
    /* 📨 / 控制入口发来的：steer 的 id 照样带标记 */
    assert.match(body, /carryControlMark\(item\.id, 'steer'\)/);
    /* 失败放回原位、会话上说一声 */
    assert.match(body, /restoreQueuedAfterSteer\(/);
    assert.match(body, /noteSessionLocally\(/);
    /* 等结果期间挡住这条会话的排空，处理完（finally）放开并叫醒排空 */
    assert.match(body, /queueSteerHoldRef\.current\.hold\(sid\);\s*try \{/);
    assert.match(body, /\} finally \{\s*queueSteerHoldRef\.current\.release\(sid\);\s*setQueueRetryTick\(\(n\) => n \+ 1\);/);
    const drainAt = APP.indexOf('for (const [sessionId, queue] of Object.entries(queuesBySession)) {');
    assert.ok(drainAt > 0);
    assert.match(APP.slice(drainAt, APP.indexOf(') continue;', drainAt)), /queueSteerHoldRef\.current\.held\(sessionId\) \|\|/);
    /* 同一会话同一时刻只插一条：hold 着就拒绝（说原因），第一条的 ↑ 也置灰 */
    assert.match(body, /if \(queueSteerHoldRef\.current\.held\(sid\)\) \{ fail\('steering'\); return; \}\s*queueSteerHoldRef\.current\.hold\(sid\);/);
    assert.match(APP, /queueSteering=\{!!sid && queueSteeringIds\.includes\(sid\)\}/);
    assert.match(CHAT, /steering: !!steerState\?\.steering/);
    assert.match(APP, /onSteerQueuedMessage=\{\(queueId\) => \{ void handleSteerQueuedMessage\(queueId, sid \|\| undefined\); \}\}/);
  });
});
