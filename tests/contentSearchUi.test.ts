/**
 * 侧栏「搜内容」的渲染端纯逻辑（src/renderer/contentSearch.ts）+ 接线（源码扫描）。
 * 守的是：结果按会话分组、翻页不重复、片段高亮切段、点结果后能找到那条消息所在的组；
 * 开关记在 ui-state；输入防抖 200 ms；主进程 / preload / 每轮提示接上了；定位只写这一格的 scrollTop（不用 scrollIntoView）；
 * index.db 不进 S3 白名单。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  groupHits, mergeHitPages, snippetParts, findRevealGroup, rangeSince, requestReveal, pendingReveal, takeReveal, revealMissStore,
  CONTENT_SEARCH_DEBOUNCE_MS, type ContentHit,
} from '../src/renderer/contentSearch.ts';

const SRC = path.join(import.meta.dirname, '..', 'src');
const read = (...p: string[]) => fs.readFileSync(path.join(SRC, ...p), 'utf8');

const hit = (sessionId: string, messageId: string, ts: number): ContentHit => ({
  sessionId, messageId, anchorId: messageId, role: 'user', ts, field: 'body', snippet: 'x', ranges: [],
  title: `T-${sessionId}`, projectId: null, engine: 'kiro', archived: false,
});

describe('contentSearch 纯逻辑', () => {
  test('groupHits：按会话分组，组的顺序 = 第一次出现，组内保持时间倒序', () => {
    const g = groupHits([hit('a', '1', 9), hit('b', '2', 8), hit('a', '3', 7)]);
    assert.deepEqual(g.map((x) => [x.sessionId, x.hits.map((h) => h.messageId)]), [['a', ['1', '3']], ['b', ['2']]]);
    assert.equal(g[0].title, 'T-a');
  });

  test('mergeHitPages：翻页时同一条不重复', () => {
    const m = mergeHitPages([hit('a', '1', 9)], [hit('a', '1', 9), hit('a', '2', 8)]);
    assert.deepEqual(m.map((h) => h.messageId), ['1', '2']);
  });

  test('snippetParts：按高亮位置切段；越界 / 重叠的位置跳过', () => {
    assert.deepEqual(snippetParts('abcdef', [[1, 3]]), [{ text: 'a', mark: false }, { text: 'bc', mark: true }, { text: 'def', mark: false }]);
    assert.deepEqual(snippetParts('abc', [[0, 3]]), [{ text: 'abc', mark: true }]);
    assert.deepEqual(snippetParts('abc', [[2, 9], [1, 0]]), [{ text: 'abc', mark: false }]);
  });

  test('findRevealGroup：认组里的消息 id / 追加指令 id，其次锚点，最后前缀；找不到 = -1', () => {
    const groups = [{ ids: ['u1', 'st1'] }, { ids: ['a1_seg0', 'a1_seg1'] }, { ids: ['u2'] }];
    assert.equal(findRevealGroup(groups, 'st1', 'u1'), 0);
    assert.equal(findRevealGroup(groups, 'gone', 'u2'), 2);
    assert.equal(findRevealGroup(groups, 'a1', 'a1'), 1);
    assert.equal(findRevealGroup(groups, 'zz', 'zz'), -1);
  });

  test('rangeSince：不限 = undefined；最近 7 天 = now - 7 天', () => {
    assert.equal(rangeSince('all', 1e12), undefined);
    assert.equal(rangeSince('week', 1e12), 1e12 - 7 * 86400_000);
  });

  test('定位请求：后点的覆盖先点的；takeReveal 只清自己那一次', () => {
    requestReveal('s1', 'm1', 'm1');
    const first = pendingReveal()!;
    requestReveal('s2', 'm2', 'm2');
    takeReveal(first.nonce);
    assert.equal(pendingReveal()?.sessionId, 's2');
    takeReveal(pendingReveal()!.nonce);
    assert.equal(pendingReveal(), null);
  });

  test('输入防抖 200 ms', () => {
    assert.equal(CONTENT_SEARCH_DEBOUNCE_MS, 200);
  });
});

describe('接线', () => {
  const M = read('main', 'index.ts');
  test('主进程：search:content / search:index-status；sessions_search 的 host.search 走同一个索引；每轮拼「先搜再读」那句', () => {
    assert.match(M, /ipcMain\.handle\('search:content'/);
    assert.match(M, /ipcMain\.handle\('search:index-status'/);
    assert.match(M, /search: async \(q\) => \{\s*ensureSearchIndex\(\);\s*const r = await searchIndex\.search\(/);
    const at = M.indexOf('const note = workdirNoteFor(sessionId, entry);');
    assert.match(M.slice(at, at + 1600), /const xs = sessionSearchNote\(isFeatureEnabled\('sessionCalls'\)\);\s*if \(xs\) prompt = \[\{ type: 'text', text: xs \}, \.\.\.prompt\];/);
    assert.match(M, /app\.on\('before-quit', \(\) => \{[^\n]*searchIndex\.close\(\)/);
  });

  test('能搜的会话 = 去掉墓碑的 listSessions（advanced 专属的不在里面）', () => {
    const at = M.indexOf('function searchVisibleRecords(');
    assert.match(M.slice(at, at + 600), /loadSessionTombstones\(\)[\s\S]*store\.listSessions\(\)\.filter/);
  });

  test('preload 暴露 searchContent / searchIndexStatus', () => {
    const P = read('main', 'preload.ts');
    assert.match(P, /searchContent: \(req[^\n]*ipcRenderer\.invoke\('search:content', req\)/);
    assert.match(P, /searchIndexStatus: \(\) => ipcRenderer\.invoke\('search:index-status'\)/);
  });

  test('侧栏：「搜内容」开关记在 ui-state（不是 localStorage），开着且有字时显示内容结果', () => {
    const S = read('renderer', 'components', 'Sidebar.tsx');
    assert.match(S, /useState\(\(\) => uiGet\(CONTENT_SEARCH_KEY\) === '1'\)/);
    assert.match(S, /uiSet\(CONTENT_SEARCH_KEY, on \? '0' : '1'\)/);
    assert.match(S, /\{contentActive && \([\s\S]{0,200}<ContentSearchResults/);
    assert.match(S, /requestReveal\(hit\.sessionId, hit\.messageId, hit\.anchorId\);\s*onSwitchSession\(hit\.sessionId\)/);
  });

  test('/clear 之前的命中 / 聊天里定位不了的：打开上下文查看（不往聊天里塞），点了总能看到那条', () => {
    const S = read('renderer', 'components', 'Sidebar.tsx');
    assert.match(S, /if \(hit\.beforeClear\) \{\s*onSwitchSession\(hit\.sessionId\);\s*setContextFor\(/);
    assert.match(S, /useSyncExternalStore\(revealMissStore\.subscribe, revealMissStore\.snapshot\)/);
    assert.match(S, /<ContentContextDialog/);
    const C = read('renderer', 'components', 'ChatArea.tsx');
    assert.match(C, /if \(idx < 0\) \{ takeReveal\(req\.nonce, true\); return; \}/);
    assert.match(C, /takeReveal\(req\.nonce, !node\);/);
    const M = read('main', 'index.ts');
    const at = M.indexOf("ipcMain.handle('search:context'");
    assert.ok(at > 0);
    assert.match(M.slice(at, at + 600), /controlVisibleRecord\([\s\S]*store\.readTranscript\(rec\.id, \{ raw: true \}\)/);
    assert.match(M, /transcriptAll: \(id\) => store\.readTranscript\(id, \{ raw: true \}\)/);
    assert.match(M, /const beforeClear = Number\.isFinite\(cleared\) && cleared > 0 && h\.ts <= cleared;/);
  });

  test('聊天里找不到 → takeReveal(…, true) 记下 miss，给侧栏退到上下文查看', () => {
    requestReveal('s9', 'm9', 'a9');
    const req = pendingReveal()!;
    takeReveal(req.nonce, true);
    assert.equal(revealMissStore.snapshot()?.messageId, 'm9');
    assert.equal(pendingReveal(), null);
  });

  test('聊天格定位：只写这一格的 scrollTop、不用 scrollIntoView；挂不上就放大窗口', () => {
    const C = read('renderer', 'components', 'ChatArea.tsx');
    const at = C.indexOf('const reveal = useSyncExternalStore(revealStore.subscribe, revealStore.snapshot);');
    assert.ok(at > 0);
    const seg = C.slice(at, at + 3500);
    assert.ok(!seg.includes('scrollIntoView'));
    assert.match(seg, /if \(renderLimit < need\) \{ setRenderLimit\(need\); return; \}/);
    assert.match(seg, /el\.scrollTop \+= b\.top - 48/);
    assert.match(seg, /search-reveal-flash/);
  });

  test('index.db 不进 S3：s3Sync 的白名单里没有它', () => {
    const S3 = read('main', 's3Sync.ts');
    assert.ok(!S3.includes('index.db'));
  });
});
