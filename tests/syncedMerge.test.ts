import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import { transcriptDiff } from '../src/main/syncedDiff.ts';
import { mergeSyncedIntoLive, mergeSyncedWithTail, displayTurnOrder } from '../src/renderer/syncedMerge.ts';
import { appendAgentText } from '../src/renderer/liveReply.ts';

/*
  会话正在跑一轮时同步合并进别的设备的消息（2026-12-16）：主进程按改写前后的盘上内容算出哪些消息是新来的 / 没了 / 变了，
  界面只把这些并进正在显示的那份 —— 不整页重读、不清掉正在流式显示的回复。
*/

const L = (id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ id, role: 'assistant', content: id, ts: 1, ...extra });
const text = (...lines: string[]) => lines.map((l) => `${l}\n`).join('');

describe('transcriptDiff（主进程：改写 / 追加前后比）', () => {
  test('新来的、没了的、内容变了的按 id 分开；补记行算它指向的那条变了', () => {
    const before = text(L('m1'), L('m2'), L('gone'));
    const after = text(L('m1'), L('o1'), L('m2', { content: 'v2' }), L('p1', { role: 'user', usageForMessageId: 'm1' }));
    const d = transcriptDiff(before, after);
    assert.deepEqual(d.added, ['o1']);
    assert.deepEqual(d.removed, ['gone']);
    assert.deepEqual(d.changed.sort(), ['m1', 'm2']);
  });
  test('坏行 / 没有 id 的行不算', () => {
    const d = transcriptDiff(text(L('m1')), `${text(L('m1'), '{"role":"user"}')}{"id":"to`);
    assert.deepEqual(d, { added: [], removed: [], changed: [] });
  });
});

type M = { id: string; role: string; content: string };
const u = (id: string): M => ({ id, role: 'user', content: id });
const a = (id: string, content = id): M => ({ id, role: 'assistant', content });
const ids = (ms: M[]) => ms.map((m) => m.id);

describe('mergeSyncedIntoLive（界面：并进正在显示的那份）', () => {
  test('3 条早于这一轮的旧消息插到这一轮的用户消息前面；正在流式的回复原样留在末尾（同一个对象）', () => {
    const streaming = a('s_live', '写到一半…');
    const r0 = a('r0_ui');   // 界面上的 id 和盘上的不一样（分段 / 临时 id）
    const live = [u('u0'), r0, u('u'), streaming];
    const disk = [u('u0'), a('r0'), a('o1'), a('o2'), a('o3'), u('u')];
    const out = mergeSyncedIntoLive(live, disk, { added: ['o1', 'o2', 'o3'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(out), ['u0', 'r0_ui', 'o1', 'o2', 'o3', 'u', 's_live']);
    assert.equal(out[out.length - 1], streaming);
    assert.equal(out[1], r0);
  });
  test('排在这一轮用户消息之后的（纯追加）：插在用户消息后面、正在跑的回复前面（和回复落盘后的顺序一致）', () => {
    const live = [u('u0'), a('r0'), u('u'), a('s_live'), a('s_live2')];
    const disk = [u('u0'), a('r0'), u('u'), a('o1')];
    const out = mergeSyncedIntoLive(live, disk, { added: ['o1'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(out), ['u0', 'r0', 'u', 'o1', 's_live', 's_live2']);
  });
  test('流式期间连续两次同步各追加一条：按盘上顺序排（remote1 在 remote2 前），正在跑的回复仍在末尾（同一个对象）', () => {
    const streaming = a('s_live', '写到一半…');
    const v0 = [u('u0'), a('r0_ui'), u('u'), streaming];
    const v1 = mergeSyncedIntoLive(v0, [u('u0'), a('r0'), u('u'), a('remote1')], { added: ['remote1'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(v1), ['u0', 'r0_ui', 'u', 'remote1', 's_live']);
    const v2 = mergeSyncedIntoLive(v1, [u('u0'), a('r0'), u('u'), a('remote1'), a('remote2')], { added: ['remote2'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(v2), ['u0', 'r0_ui', 'u', 'remote1', 'remote2', 's_live']);
    assert.equal(v2[v2.length - 1], streaming);
    /* 一次同步进来两条也一样 */
    const v3 = mergeSyncedIntoLive(v0, [u('u0'), a('r0'), u('u'), a('remote1'), a('remote2')], { added: ['remote1', 'remote2'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(v3), ['u0', 'r0_ui', 'u', 'remote1', 'remote2', 's_live']);
  });
  test('没在流式（忙在接上 / 定时在途）：后面没有能对上的就放到末尾', () => {
    const live = [u('u0'), a('r0_ui')];
    const disk = [u('u0'), a('r0'), a('o1')];
    const out = mergeSyncedIntoLive(live, disk, { added: ['o1'], removed: [], changed: [] }, { streaming: false });
    assert.deepEqual(ids(out), ['u0', 'r0_ui', 'o1']);
  });
  test('已经在界面上的不重复；没了的去掉；变了的换成盘上那份；没有改动时原数组原样返回', () => {
    const live = [u('u0'), a('r0'), a('cut'), u('u'), a('s_live')];
    const disk = [u('u0'), a('r0', 'new'), a('x'), u('u')];
    const out = mergeSyncedIntoLive(live, disk, { added: ['x', 'u'], removed: ['cut'], changed: ['r0'] }, { streaming: true });
    assert.deepEqual(ids(out), ['u0', 'r0', 'x', 'u', 's_live']);
    assert.equal(out[1].content, 'new');
    assert.equal(mergeSyncedIntoLive(live, disk, { added: [], removed: [], changed: [] }, { streaming: true }), live);
  });
});

describe('接线（源码）', () => {
  const H = fs.readFileSync(new URL('../src/renderer/hooks/useAcp.ts', import.meta.url), 'utf8');
  const MAIN = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  test('界面：忙的会话只并进新消息，不扔缓存、不 removeAttached、不 switchSession', () => {
    const at = H.indexOf('onSessionHistoryChanged?.(');
    const body = H.slice(at, H.indexOf('return () =>', at));
    const busy = body.slice(body.indexOf('if (d.busy && d.synced)'), body.indexOf('messagesCacheRef.current.delete(d.sessionId)'));
    assert.ok(busy.length > 0, '忙的分支在扔缓存之前 return');
    assert.match(busy, /mergeSyncedWithTail\(/);
    assert.match(busy, /turnTailRef\.current\.set\(sid, r\.tail\)/);
    /* 给界面的是挪过的那份（内部列表里这一轮仍在最后，流式照样写进它的回答） */
    assert.match(H, /messages: shownMessages,/);
    assert.match(H, /paneViews: shownPaneViews,/);
    assert.match(H, /displayTurnOrder\(messages, messagesOwner \? turnTailRef\.current\.get\(messagesOwner\) : null\)/);
    assert.match(busy, /return;/);
    assert.doesNotMatch(busy, /removeAttached|switchSessionRef/);
  });
  test('主进程：忙的会话改写时不断开执行器、写一行说明；推给界面的事件带上 busy + synced', () => {
    const local = MAIN.slice(MAIN.indexOf('function logLocal('), MAIN.indexOf('\n}\n', MAIN.indexOf('function logLocal(')));
    assert.match(local, /if \(!sessionBusyForSync\(id\)\) return null;/);
    assert.match(local, /const before = busyBefore\(\);\s*if \(before !== null\) logger\.info\('s3', [^\n]*不断开执行器[^\n]*\);\s*else if \(sessionClients\.has\(id\)\) detachExecutor\(id\);/);
    assert.equal((local.match(/afterLogApplied\(id, before\)/g) || []).length, 2, '追加 / 改写都带上写之前那份');
    const after = MAIN.slice(MAIN.indexOf('function afterLogApplied('), MAIN.indexOf('\n}\n', MAIN.indexOf('function afterLogApplied(')));
    assert.match(after, /transcriptDiff\(/);
    assert.match(after, /busy: true, synced/);
  });
});

describe('mergeSyncedIntoLive：盘上按轮重排后界面跟着排（2026-12-16）', () => {
  test('正在跑这一轮（q1）时拉到另一台更晚的问答 q2/a2：画出来 q1 和正在生成的回答在 q2 问答前面；后续流式的字仍进 q1 的回答', () => {
    const streaming = a('s_live', '写到一半…');
    const live = [u('h'), u('q1'), streaming];
    const r1 = mergeSyncedWithTail(live, [u('h'), u('q1'), u('q2')], { added: ['q2'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(displayTurnOrder(r1.list, r1.tail)), ['h', 'q1', 's_live', 'q2']);
    /* 再拉到 q2 的回答 */
    const r2 = mergeSyncedWithTail(r1.list, [u('h'), u('q1'), u('q2'), a('a2')], { added: ['a2'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(r2.tail, { turn: 'q1', after: ['q2', 'a2'] });
    assert.deepEqual(ids(displayTurnOrder(r2.list, r2.tail)), ['h', 'q1', 's_live', 'q2', 'a2']);
    /* 流式继续：用真的 appendAgentText（agent_message_chunk 那条路）往内部列表写 —— 字进 q1 的回答，a2 不变 */
    const fresh = (content: string) => a('new_seg', content);
    const more = appendAgentText(appendAgentText(r2.list, '第二段', fresh), '（还在写）', fresh);
    const shown = displayTurnOrder(more, r2.tail);
    assert.deepEqual(ids(shown), ['h', 'q1', 's_live', 'q2', 'a2']);
    assert.equal(shown[2].content, '写到一半…第二段（还在写）');
    assert.equal(shown[4].content, 'a2');
    /* 这一轮结束后又发了新问题 q3：q3 排在挪回来的 q2/a2 后面 */
    const next = [...more, a('a1_final'), u('q3')];
    assert.deepEqual(ids(displayTurnOrder(next, r2.tail)), ['h', 'q1', 's_live', 'a1_final', 'q2', 'a2', 'q3']);
    /* 盘上排好（q1 a1 q2 a2）、不再流式：按盘上的顺序，不用再挪 */
    const done = mergeSyncedWithTail([...more.slice(0, 4), a('a1')], [u('h'), u('q1'), a('a1'), u('q2'), a('a2')], { added: [], removed: [], changed: [] }, { streaming: false });
    assert.equal(done.tail, null);
    assert.deepEqual(ids(displayTurnOrder(done.list, done.tail)), ['h', 'q1', 'a1', 'q2', 'a2']);
  });
  test('没有要挪的 / 找不到这一轮：原数组原样返回', () => {
    const list = [u('h'), u('q1'), a('s')];
    assert.equal(displayTurnOrder(list, null), list);
    assert.equal(displayTurnOrder(list, { turn: 'q1', after: ['gone'] }), list);
    assert.equal(displayTurnOrder(list, { turn: 'nope', after: ['h'] }), list);
  });
  test('盘上只是换了顺序（没有新来的）：界面按盘上的新顺序排，对象不换', () => {
    const live = [u('q1'), u('q2'), a('a1'), a('a2')];
    const out = mergeSyncedIntoLive(live, [u('q1'), a('a1'), u('q2'), a('a2')], { added: [], removed: [], changed: [] }, { streaming: false });
    assert.deepEqual(ids(out), ['q1', 'a1', 'q2', 'a2']);
    assert.ok(out.every((m) => live.includes(m)));
  });
  test('KiroLex 提示不算问题：它跟着这一轮，画出来在 q2 前面', () => {
    const note = { id: 'n1', role: 'user', content: '⏳', kirolex: true } as M & { kirolex: true };
    const live: M[] = [u('q1'), a('s_live')];
    const r = mergeSyncedWithTail(live, [u('q1'), note, u('q2')], { added: ['n1', 'q2'], removed: [], changed: [] }, { streaming: true });
    assert.deepEqual(ids(displayTurnOrder(r.list, r.tail)), ['q1', 'n1', 's_live', 'q2']);
    assert.equal(r.list[r.list.length - 1].id, 's_live', '内部列表里正在跑的回答在末尾（流式按末尾那条写）');
  });
});
