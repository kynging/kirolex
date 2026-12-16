import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import { transcriptDiff } from '../src/main/syncedDiff.ts';
import { mergeSyncedIntoLive } from '../src/renderer/syncedMerge.ts';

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
    assert.match(busy, /mergeSyncedIntoLive\(/);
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
