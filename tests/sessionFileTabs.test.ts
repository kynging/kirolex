import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  tabKeyOf, tabsForSession, findSessionTab, activeTabOf, withActive, addSessionTab, closeSessionTab,
  dropSessionsTabs, goneSessionIds, splitGoneSessions, moveSessionTabs, opensInView, serializeSessionTabs, parseSavedSessionTabs, restoreSessionTabs,
  type SessionTab,
} from '../src/renderer/sessionFileTabs.ts';

/* 右侧预览栏按会话分开：所有标签在一张表里，每个只归打开它的那条会话，界面只显示当前会话名下的 */


/** 模拟 App 的 openFileInApp：同一会话同一文件只开一个，否则在这条会话名下新开一个并设为它的当前标签 */
function open(state: { tabs: SessionTab[]; active: Record<string, string> }, sid: string, p: string, id: string) {
  const hit = findSessionTab(state.tabs, sid, p);
  if (hit) return { tabs: state.tabs, active: withActive(state.active, tabKeyOf(sid), hit.id) };
  return {
    tabs: addSessionTab(state.tabs, { id, path: p, requestedPath: p, ownerSessionId: sid }, 12),
    active: withActive(state.active, tabKeyOf(sid), id),
  };
}

describe('按会话分开的标签', () => {
  test('A 开 x.md、切到 B → B 的标签为空；B 再开 x.md → 另开一个、owner = B；切回 A → 标签、当前标签、滚动都在', () => {
    let s = { tabs: [] as SessionTab[], active: {} as Record<string, string> };
    s = open(s, 'A', 'x.md', 't1');
    s = open(s, 'A', 'y.md', 't2');
    s = { ...s, active: withActive(s.active, 'A', 't1') };   // 在 A 里点回 x.md
    const scroll: Record<string, number> = { t1: 340 };
    assert.deepEqual(tabsForSession(s.tabs, 'B'), []);
    assert.equal(activeTabOf(s.tabs, s.active, 'B'), null, '没有标签 → 收起预览栏');
    s = open(s, 'B', 'x.md', 't3');
    const mineB = tabsForSession(s.tabs, 'B');
    assert.equal(mineB.length, 1);
    assert.equal(mineB[0].id, 't3', 'A 也开着 x.md，B 里照样另开一个');
    assert.equal(mineB[0].ownerSessionId, 'B');
    assert.equal(activeTabOf(s.tabs, s.active, 'B'), 't3');
    /* 切回 A：原样，不重新开 */
    assert.deepEqual(tabsForSession(s.tabs, 'A').map((t) => t.id), ['t1', 't2']);
    assert.equal(activeTabOf(s.tabs, s.active, 'A'), 't1');
    assert.equal(scroll[activeTabOf(s.tabs, s.active, 'A')!], 340, '滚动位置按标签 id 记，切会话不丢');
    /* 同一会话里再点 x.md：不另开 */
    const again = open(s, 'B', 'x.md', 't4');
    assert.equal(tabsForSession(again.tabs, 'B').length, 1);
  });

  test('每个会话看到的标签的 owner 都是它自己（提交批注发给的就是当前会话）', () => {
    let s = { tabs: [] as SessionTab[], active: {} as Record<string, string> };
    s = open(s, 'A', 'x.md', 'a1');
    s = open(s, 'B', 'x.md', 'b1');
    s = open(s, 'B', 'z.md', 'b2');
    for (const sid of ['A', 'B']) for (const t of tabsForSession(s.tabs, sid)) assert.equal(t.ownerSessionId, sid);
  });

  test('flow worker 在后台开文件：只记在 worker 名下，不改当前会话的标签和当前标签，也不弹预览栏', () => {
    let s = { tabs: [] as SessionTab[], active: {} as Record<string, string> };
    s = open(s, 'A', 'x.md', 'a1');
    const before = { tabs: tabsForSession(s.tabs, 'A'), active: activeTabOf(s.tabs, s.active, 'A') };
    assert.equal(opensInView('W', 'A', ['A']), false);
    s = open(s, 'W', 'report.md', 'w1');
    assert.deepEqual(tabsForSession(s.tabs, 'A'), before.tabs);
    assert.equal(activeTabOf(s.tabs, s.active, 'A'), before.active);
    assert.deepEqual(tabsForSession(s.tabs, 'W').map((t) => t.id), ['w1']);
    /* 你正看着的会话（分屏时屏上的某一格）开文件才放出预览栏 */
    assert.equal(opensInView('A', 'A'), true);
    assert.equal(opensInView('B', 'A', ['A', 'B']), true);
    assert.equal(opensInView(undefined, null), true);
  });

  test('关标签：邻居只在同一会话里找；最后一个关掉 → 这条会话没有当前标签', () => {
    const tabs: SessionTab[] = [
      { id: 'a1', path: '1', ownerSessionId: 'A' }, { id: 'b1', path: '1', ownerSessionId: 'B' },
      { id: 'a2', path: '2', ownerSessionId: 'A' }, { id: 'b2', path: '2', ownerSessionId: 'B' },
    ];
    const r = closeSessionTab(tabs, 'a1')!;
    assert.equal(r.key, 'A');
    assert.equal(r.neighbour, 'a2');
    assert.equal(tabsForSession(r.tabs, 'B').length, 2);
    const r2 = closeSessionTab(r.tabs, 'a2')!;
    assert.equal(r2.neighbour, null);
    assert.equal(closeSessionTab(tabs, 'nope'), null);
  });

  test('每会话上限只挤掉同一会话里最早的那个', () => {
    let tabs: SessionTab[] = [{ id: 'b0', path: 'b', ownerSessionId: 'B' }];
    for (let i = 0; i < 4; i++) tabs = addSessionTab(tabs, { id: `a${i}`, path: `${i}`, ownerSessionId: 'A' }, 3);
    assert.deepEqual(tabsForSession(tabs, 'A').map((t) => t.id), ['a1', 'a2', 'a3']);
    assert.deepEqual(tabsForSession(tabs, 'B').map((t) => t.id), ['b0']);
  });

  test('「✕ 关闭面板」/ 删除 / 归档：只清那条会话的那份', () => {
    const tabs: SessionTab[] = [{ id: 'a1', path: '1', ownerSessionId: 'A' }, { id: 'b1', path: '1', ownerSessionId: 'B' }];
    const r = dropSessionsTabs(tabs, { A: 'a1', B: 'b1' }, ['A']);
    assert.deepEqual(r.tabs.map((t) => t.id), ['b1']);
    assert.deepEqual(r.active, { B: 'b1' });
    assert.deepEqual(r.dropped, ['a1']);
    const same = dropSessionsTabs(tabs, { A: 'a1' }, ['C']);
    assert.equal(same.tabs, tabs, '没东西可清 → 原对象');
  });

  test('哪些会话被删除或归档了', () => {
    const prev = [{ id: 'A' }, { id: 'B' }, { id: 'C', archived: true }, { id: 'D' }];
    const next = [{ id: 'B', archived: true }, { id: 'D' }, { id: 'E' }];
    assert.deepEqual(goneSessionIds(prev, next), ['A', 'B']);
    assert.deepEqual(goneSessionIds(next, next), []);
  });
});

describe('复制 / 分叉的会话发第一条消息、换成真 id：标签跟过去，不当成删除', () => {
  test('pending_ 换成真 id：标签 owner、当前标签挪过去，标签 id 不变（滚动位置按 id 记，跟着在）', () => {
    const prev = [{ id: 'A' }, { id: 'pending_dup_1' }];
    const next = [{ id: 'A' }, { id: 's_real' }];
    const gone = goneSessionIds(prev, next);
    assert.deepEqual(gone, ['pending_dup_1']);
    const split = splitGoneSessions(gone, (id) => (id === 'pending_dup_1' ? 's_real' : undefined), next);
    assert.deepEqual(split, { renamed: [['pending_dup_1', 's_real']], removed: [] });
    const tabs: SessionTab[] = [
      { id: 'a1', path: '/p/x.md', ownerSessionId: 'A' },
      { id: 'p1', path: '/p/x.md', ownerSessionId: 'pending_dup_1' },
      { id: 'p2', path: '/p/y.md', ownerSessionId: 'pending_dup_1' },
    ];
    const scroll: Record<string, number> = { p1: 480 };
    const moved = moveSessionTabs(tabs, { A: 'a1', pending_dup_1: 'p1' }, 'pending_dup_1', 's_real');
    assert.deepEqual(tabsForSession(moved.tabs, 's_real').map((t) => t.id), ['p1', 'p2']);
    assert.deepEqual(tabsForSession(moved.tabs, 'pending_dup_1'), []);
    assert.deepEqual(moved.active, { A: 'a1', s_real: 'p1' });
    assert.equal(activeTabOf(moved.tabs, moved.active, 's_real'), 'p1');
    assert.equal(scroll[activeTabOf(moved.tabs, moved.active, 's_real')!], 480);
    assert.deepEqual(tabsForSession(moved.tabs, 'A').map((t) => t.ownerSessionId), ['A'], '别的会话不动');
  });

  test('真删掉的、真 id 不在列表里的照样清掉', () => {
    const split = splitGoneSessions(['B', 'pending_2'], (id) => (id === 'pending_2' ? 's_x' : undefined), [{ id: 'A' }]);
    assert.deepEqual(split, { renamed: [], removed: ['B', 'pending_2'] });
  });

  test('接线：App 换 id 时挪标签和草稿；useAcp 在把那一行换成真 id 之前就记下了对应关系', () => {
    const APP = fs.readFileSync(path.join(process.cwd(), 'src/renderer/App.tsx'), 'utf8');
    const ACP = fs.readFileSync(path.join(process.cwd(), 'src/renderer/hooks/useAcp.ts'), 'utf8');
    assert.ok(APP.includes('const { renamed, removed } = splitGoneSessions(gone, (id) => realIdForPendingRef.current(id), sessions);'));
    assert.ok(APP.includes('moveReviewMarks(from, to);'));
    assert.ok(APP.includes('setFileTabs((prev) => moveSessionTabs(prev, {}, from, to).tabs);'));
    assert.ok(APP.includes('if (removed.length) dropTabsOf(removed);'));
    const set = ACP.indexOf('pendingAgentFor(pendingId, newId),');
    const swap = ACP.indexOf('s.id === prevId ? { ...s, id: sid! } : s');
    assert.ok(set > 0 && swap > set, '先 pendingRealIdRef.set，后换 id');
    assert.match(ACP, /\n {4}realIdForPending,\n/);
  });
});

describe('持久化（OPEN_TABS_KEY 按会话存）', () => {
  test('存 → 读 → 开回来：每条会话各自的标签、当前标签、原文/渲染、滚动位置', () => {
    const tabs: SessionTab[] = [
      { id: 'a1', path: '/p/x.md', ownerSessionId: 'A' },
      { id: 'a2', path: '/p/y.md', ownerSessionId: 'A', raw: true },
      { id: 'b1', path: '/p/x.md', ownerSessionId: 'B' },
    ];
    const raw = serializeSessionTabs(tabs, { A: 'a1', B: 'b1' }, (id) => (id === 'a1' ? 120.4 : 0))!;
    const saved = parseSavedSessionTabs(raw, 'Z');
    assert.deepEqual(saved, {
      A: { tabs: [{ path: '/p/x.md', scroll: 120 }, { path: '/p/y.md', raw: true }], activePath: '/p/x.md' },
      B: { tabs: [{ path: '/p/x.md' }], activePath: '/p/x.md' },
    });
    let n = 0;
    const r = restoreSessionTabs(saved, () => `n${n++}`, 12);
    assert.deepEqual(r.tabs.map((t) => [t.id, t.path, t.ownerSessionId, !!t.raw, t.unread]), [
      ['n0', '/p/x.md', 'A', false, true], ['n1', '/p/y.md', 'A', true, true], ['n2', '/p/x.md', 'B', false, true],
    ]);
    assert.deepEqual(r.active, { A: 'n0', B: 'n2' });
    assert.deepEqual(r.scroll, { n0: 120 });
    assert.equal(serializeSessionTabs([], {}, () => 0), null, '没有标签 → 删掉这一项');
  });

  test('旧格式迁移：按 owner 分组；没存 owner 的归启动时的当前会话（哪怕文件在别的会话的目录里）', () => {
    const legacy = JSON.stringify({
      tabs: [
        { path: '/p/a.md', owner: 'A', scroll: 50 },
        { path: String.raw`C:\Users\u\.kirolex\sessions\s_17_ab\files\r.md` },
        { path: '/p/free.md', raw: true },
        { path: '/p/b.md', owner: 'B' },
        { path: '' },
      ],
      activePath: '/p/b.md',
    });
    const saved = parseSavedSessionTabs(legacy, 'S');
    assert.deepEqual(saved, {
      A: { tabs: [{ path: '/p/a.md', scroll: 50 }], activePath: null },
      /* 文件在 s_17_ab 的会话目录里、但没存 owner → 归启动时的当前会话 S，不按路径猜 */
      S: { tabs: [{ path: String.raw`C:\Users\u\.kirolex\sessions\s_17_ab\files\r.md` }, { path: '/p/free.md', raw: true }], activePath: null },
      B: { tabs: [{ path: '/p/b.md' }], activePath: '/p/b.md' },
    });
    /* 文件路径属于会话 A 的目录、启动时在 B：仍归 B，B 看得到原来的标签 */
    const inA = String.raw`C:\Users\u\.kirolex\sessions\s_1796_A\files\plan.md`;
    const startB = parseSavedSessionTabs(JSON.stringify({ tabs: [{ path: inA }], activePath: inA }), 's_1796_B');
    assert.deepEqual(startB, { s_1796_B: { tabs: [{ path: inA }], activePath: inA } });
    const rb = restoreSessionTabs(startB, () => 'n0', 12);
    assert.equal(rb.tabs[0].ownerSessionId, 's_1796_B');
    assert.equal(rb.active.s_1796_B, 'n0');
    /* 启动时还没有会话 → 归到"没有会话"那一份 */
    assert.deepEqual(Object.keys(parseSavedSessionTabs(JSON.stringify({ tabs: [{ path: '/q' }] }), null)), ['']);
    /* 没有 activePath 的会话开回来停在最后一个 */
    const r = restoreSessionTabs(saved, (() => { let n = 0; return () => `n${n++}`; })(), 12);
    assert.equal(r.tabs.find((t) => t.id === r.active.A)?.path, '/p/a.md');
    assert.equal(r.tabs.find((t) => t.id === r.active.S)?.ownerSessionId, 'S');
  });

  test('坏存档不炸', () => {
    assert.deepEqual(parseSavedSessionTabs('{oops', 'S'), {});
    assert.deepEqual(parseSavedSessionTabs(null, 'S'), {});
    assert.deepEqual(parseSavedSessionTabs(JSON.stringify({ v: 2, sessions: { A: { tabs: 'x' } } }), 'S'), {});
  });
});

describe('App.tsx 接线', () => {
  const APP = fs.readFileSync(path.join(process.cwd(), 'src/renderer/App.tsx'), 'utf8');

  test('预览栏只显示当前会话（分屏时 = 获得焦点那一格）名下的标签；批注 / 确认发给的 sessionId 就是当前会话', () => {
    assert.ok(APP.includes('const fileTabs = useMemo(() => tabsForSession(allFileTabs, currentSessionId), [allFileTabs, currentSessionId]);'));
    assert.ok(APP.includes('const activeFileTabId = activeTabOf(allFileTabs, activeTabBySession, currentSessionId);'));
    assert.ok(APP.includes('const fileViewer = fileTabs.find((t) => t.id === activeFileTabId) || null;'));
    /* 两处 ReviewPane 和提交都用 fileViewer 的主人 —— 它只可能是当前会话 */
    assert.equal(APP.split('sessionId={fileViewer.ownerSessionId}').length - 1, 2);
    assert.equal(APP.split('handleSendMessage(prompt, undefined, fileViewer.ownerSessionId)').length - 1, 2);
  });

  test('打开文件：只在那条会话名下判重 / 新开；后台会话开文件不弹预览栏', () => {
    assert.ok(APP.includes('const existing = findSessionTab(fileTabsRef.current, sessionForPath, p);'));
    assert.ok(APP.includes('if (opensInView(sessionForPath, fileViewSessionRef.current, panesRef.current)) setFileViewerHidden(false);'));
    assert.ok(APP.includes('setActiveTabFor(tabKeyOf(sessionForPath), id);'));
  });

  test('「✕ 关闭面板」只关当前会话的；会话删除 / 归档时清掉它那份', () => {
    assert.ok(APP.includes('onClick={() => dropTabsOf([currentSessionId])} title={t(\'Close panel\')}'));
    assert.ok(APP.includes('const gone = goneSessionIds(seenSessionsRef.current, sessions);'));
  });

  test('存档按会话：读旧格式时没主人的归启动时的当前会话', () => {
    assert.ok(APP.includes('const saved = parseSavedSessionTabs(uiGet(OPEN_TABS_KEY), currentSessionId);'));
    /* 按会话存；阅读位置是（会话, 文件）的内容锚点，旧存档的像素只作兼容回退（第 17 轮） */
    assert.ok(APP.includes('const raw = serializeSessionTabs(fileTabsRef.current, activeTabBySessionRef.current, (id) => legacyScrollRef.current[id] || 0,\n        (tab) => readAnchorRef.current[previewZoomKey(tab.ownerSessionId, tab.path)]);'));
  });
});
