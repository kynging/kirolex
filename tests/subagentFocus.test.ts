import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { subagentGroups } from '../src/renderer/subagentGroups.ts';
import { mainlineCommands, type ToolCallLike } from '../src/renderer/toolRows.ts';
import { asTurnSubagents } from '../src/main/subagents.ts';
import {
  panelMemo, subagentPanelView, togglePanel, toggleRow, focusSubagent, takeScroll, resetSubagentFocus, subagentFocusStore,
} from '../src/renderer/subagentFocus.ts';

/**
 * 2026-12-02「kiro 原生子代理还是点不开看细节，只能看到工作状态」（会话 s_1796106566352_gydwaa，远程 aws-tokyo）。
 * 落盘数据是全的（1 个子代理 polish、24 条调用里 17 条带 childSessionId），坏在渲染层：
 *   · 顶部 crew bar 的每一项只是 span，点了什么都不发生；
 *   · 一轮还在跑时回复气泡的 key 是最后一段的 id，父回复每多一段整个气泡重新挂载 ——
 *     卡片的开合原来在 useState 里，刚点开就折回去，只剩折叠态那一行状态。
 * 开合现在记在 `subagentFocus.ts`（按子代理 id），这里按那份数据形状守住。
 */

const CHILD = 'f49170e0-5ab3-4da3-bfd9-37b9daf66131';
const T0 = 1_796_226_000_000;
/** transcript 里 a_1796226305302 的形状：7 条主线 + 17 条子代理的（Reading / Creating / Running python3） */
const storedMessage = {
  id: 'a_1796226305302', role: 'assistant',
  toolCalls: [
    ...Array.from({ length: 7 }, (_, i) => ({ toolCallId: `m${i}`, title: `Running: aws ec2 describe-spot-price-history #${i}`, kind: 'execute', status: 'completed' })),
    ...Array.from({ length: 17 }, (_, i) => ({
      toolCallId: `c${i}`, title: ['Reading b1.md…', 'Creating p1.md…', 'Running python3 render.py'][i % 3], kind: ['read', 'edit', 'execute'][i % 3],
      status: 'completed', childSessionId: CHILD, startedAt: T0 + i * 1000, endedAt: T0 + i * 1000 + 500,
    })),
  ] as ToolCallLike[],
  subagents: [{ sessionId: CHILD, name: 'polish', agentName: 'kiro_default', task: '把 b1.md 润色成 p1.md，保留所有价格数字和表格。', statusType: 'terminated', seenAtMs: T0 - 1000, endedAtMs: T0 + 20_000 }],
};
const roster = asTurnSubagents(storedMessage.subagents);
/** 运行中那份：名单还是 working，最后一条调用还在跑 */
const liveCalls = storedMessage.toolCalls.map((c, i) => (i === storedMessage.toolCalls.length - 1 ? { ...c, status: 'in_progress', endedAt: undefined } : c));
const liveRoster = roster!.map((s) => ({ ...s, statusType: 'working', statusMessage: 'Running', endedAtMs: undefined }));

beforeEach(() => resetSubagentFocus());

describe('这份数据形状：分组本身是对的', () => {
  test('subagentGroups 产出 1 组（polish）、17 条调用；主线命令不含它们', () => {
    const groups = subagentGroups(storedMessage.toolCalls, roster, false);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].name, 'polish');
    assert.equal(groups[0].calls.length, 17);
    assert.ok(groups[0].calls.every((c) => c.childSessionId === CHILD));
    assert.equal(mainlineCommands(storedMessage.toolCalls).length, 7);
  });
});

describe('运行中（live=true、autoFoldTools 开）：点开后列出调用，重新挂载也不折回去', () => {
  const groups = () => subagentGroups(liveCalls, liveRoster, true);
  const sids = [CHILD];

  test('默认折叠：只有一行状态（正在跑的子代理 + 它那一步），这就是用户看到的「只能看到工作状态」', () => {
    const v = subagentPanelView(groups(), panelMemo(sids), { live: true, autoFold: true });
    assert.equal(v.collapsed, true);
    assert.deepEqual(v.runLines.map((g) => g.name), ['polish']);
    assert.deepEqual(v.rows, []);
  });

  test('点卡片头、再点这一行 → 列出 17 条调用；气泡重新挂载（再取一次那份状态）后照样开着', () => {
    let v = subagentPanelView(groups(), panelMemo(sids), { live: true, autoFold: true });
    togglePanel(sids, v.foldState);
    toggleRow(sids, CHILD);
    /* 重新挂载 = 组件新建一次，从 store 里按子代理 id 再取 —— 原来这里是 useState，状态就没了 */
    v = subagentPanelView(groups(), panelMemo(sids), { live: true, autoFold: true });
    assert.equal(v.collapsed, false);
    assert.equal(v.rows.length, 1);
    assert.equal(v.rows[0].open, true);
    assert.equal(v.rows[0].calls.length, 17);
    assert.equal(v.rows[0].fullTask, true, '点开这一行就显示任务全文');
  });

  test('运行中实时追加：新到的调用跟着出现在点开的那一行里', () => {
    focusSubagent(CHILD);
    const more = [...liveCalls, { toolCallId: 'c17', title: 'Reading p1.md…', kind: 'read', status: 'in_progress', childSessionId: CHILD }];
    const v = subagentPanelView(subagentGroups(more, liveRoster, true), panelMemo(sids), { live: true, autoFold: true });
    assert.equal(v.rows[0].calls.length, 18);
  });

  test('折叠口径不变：没点过的卡片照 panelFoldState（autoFold 开 → 运行中折叠；关 → 运行中展开）', () => {
    assert.equal(subagentPanelView(groups(), panelMemo(sids), { live: true, autoFold: true }).collapsed, true);
    assert.equal(subagentPanelView(groups(), panelMemo(sids), { live: true, autoFold: false }).collapsed, false);
    assert.equal(subagentPanelView(groups(), panelMemo(sids), { live: false, autoFold: false }).collapsed, true);
  });
});

describe('顶部 crew bar：点了定位到这个子代理那一行', () => {
  test('focusSubagent(sessionId)：卡片展开、这一行展开、滚一次就不再滚', () => {
    const before = subagentFocusStore.version();
    focusSubagent(CHILD);
    assert.ok(subagentFocusStore.version() > before, '通知卡片重画');
    const m = panelMemo([CHILD]);
    const v = subagentPanelView(subagentGroups(liveCalls, liveRoster, true), m, { live: true, autoFold: true });
    assert.equal(v.collapsed, false);
    assert.equal(v.rows[0].group.sessionId, CHILD);
    assert.equal(v.rows[0].calls.length, 17);
    assert.equal(takeScroll(m, [CHILD]), CHILD);
    assert.equal(takeScroll(m, [CHILD]), null, '重新挂载不再滚');
    /* 别的轮次的卡片不响应 */
    assert.equal(takeScroll(panelMemo(['other']), ['other']), null);
  });

  test('这一轮结束（crew bar 消失）后卡片里照样能点开：crew bar 点过的保持展开；读盘的那份点开也有 17 条', () => {
    focusSubagent(CHILD);
    const ended = subagentPanelView(subagentGroups(storedMessage.toolCalls, roster, false), panelMemo([CHILD]), { live: false, autoFold: true });
    assert.equal(ended.collapsed, false);
    assert.equal(ended.rows[0].calls.length, 17);
    resetSubagentFocus();
    const m = panelMemo([CHILD]);
    let v = subagentPanelView(subagentGroups(storedMessage.toolCalls, roster, false), m, { live: false, autoFold: true });
    assert.equal(v.collapsed, true);
    togglePanel([CHILD], v.foldState);
    toggleRow([CHILD], CHILD);
    v = subagentPanelView(subagentGroups(storedMessage.toolCalls, roster, false), panelMemo([CHILD]), { live: false, autoFold: true });
    assert.equal(v.rows[0].calls.length, 17);
  });

  test('接线：crew bar 每一项是按钮、点了 focusSubagent(它的 sessionId)；卡片的开合读 store，不在 useState 里', () => {
    const C = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'ChatArea.tsx'), 'utf8');
    const bar = C.slice(C.indexOf('className="chat-crew-bar"'), C.indexOf('className="chat-crew-bar"') + 1200);
    assert.match(bar, /<button\s+type="button"\s+className="chat-crew-item"/);
    assert.match(bar, /onClick=\{\(\) => \{[\s\S]{0,200}stickToBottomRef\.current = false;\s*focusSubagent\(row\.sessionId\);/, '点了就停止跟随最新输出，再定位到那一行');
    const panel = C.slice(C.indexOf('const SubagentsPanel = memo<'), C.indexOf('const FileChangesPanel = memo<'));
    assert.match(panel, /useSyncExternalStore\(subagentFocusStore\.subscribe, subagentFocusStore\.version\)/);
    assert.match(panel, /subagentPanelView\(groups, memoState, \{ live: !!live, autoFold \}\)/);
    assert.match(panel, /data-subagent-sid=\{g\.sessionId\}/);
    assert.match(panel, /takeScroll\(memoState, sids\)/);
    assert.doesNotMatch(panel, /useState<Set<string>>/, '开合不能放回组件自己的 state（重新挂载就丢）');
  });
});
