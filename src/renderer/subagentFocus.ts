/**
 * **「🤖 子代理」卡片开着哪几行 —— 记在组件外面**（PURE，有测试 `tests/subagentFocus.test.ts`）。
 *
 * 2026-12-02「kiro 原生子代理还是点不开看细节，只能看到工作状态」，实测根因两条：
 *   1. 一轮还在跑时，回复气泡（`MessageItem`）的 key 是这一轮**最后一段**的 id —— 父回复每多一段（思考 / 正文）
 *      整个气泡就重新挂载一次。卡片原来把「开着没有」「哪几行点开了」放在组件自己的 useState 里，
 *      于是你刚点开，下一段一到就又折回去，只剩折叠态那一行状态（autoFoldTools 默认开，运行中默认折叠）。
 *   2. 顶部 `chat-crew-bar` 里每个子代理只是一个 span，没有点击处理。
 *
 * 所以开合状态按**子代理的 session id** 记在这里（子代理的 id 一轮一份、挂载几次都不变；消息 id 在轮末对账时还会换），
 * 卡片挂几次都读同一份；顶部那一项点了 → `focusSubagent`：这张卡片展开、这一行展开，卡片收到后滚到这一行。
 * 折叠口径不变：卡片头的点击照旧走 `panelFoldState`（运行中点的，这一轮结束后作废，见 segmentFold.ts）。
 */
import { panelFoldState, toggleSegmentFold, type SegmentFoldOverride } from './segmentFold.ts';
import type { ToolCallLike } from './toolRows.ts';
import type { SubagentGroup } from './subagentGroups.ts';

export interface SubagentPanelMemo {
  /** 卡片头的点击（和「运行的命令」同一套：带点击时是否在运行） */
  pin?: SegmentFoldOverride;
  /** 顶部 crew bar 点过来的：不管这一轮跑没跑完都展开，直到你再点一次卡片头 */
  forceOpen?: boolean;
  /** 点开了的子代理（看调用 / 思考 / 回复） */
  openRows: Set<string>;
  /** 任务点开看全文的 */
  fullTask: Set<string>;
  /** 思考点开了的（`<details>` 自己的开合重新挂载就没了，也记在这里） */
  thinkingOpen: Set<string>;
  /** 要滚到的那一行（crew bar 点的）和第几次请求 —— 卡片滚过一次就记下，重新挂载不再滚 */
  focusSid?: string;
  focusSeq?: number;
  scrolledSeq?: number;
}

const memos = new Map<string, SubagentPanelMemo>();
const listeners = new Set<() => void>();
let version = 0;
let seq = 0;
const notify = () => { version++; for (const l of listeners) l(); };

/** 这张卡片（一轮里的这几个子代理）的那一份：任何一个 id 已经有了就用那份，没有就新建；几个 id 都指向同一份 */
export function panelMemo(sids: readonly string[]): SubagentPanelMemo {
  let m: SubagentPanelMemo | undefined;
  for (const sid of sids) { m = memos.get(sid); if (m) break; }
  if (!m) m = { openRows: new Set(), fullTask: new Set(), thinkingOpen: new Set() };
  for (const sid of sids) memos.set(sid, m);
  return m;
}

export const subagentFocusStore = {
  subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
  version(): number { return version; },
};

/** 点卡片头：翻转当前显示的状态（`foldState` 是这次渲染算出来的，见 subagentPanelView） */
export function togglePanel(sids: readonly string[], foldState: { open: boolean; live: boolean }): void {
  const m = panelMemo(sids);
  m.pin = toggleSegmentFold(foldState);
  m.forceOpen = false;
  notify();
}

export function toggleRow(sids: readonly string[], sid: string): void {
  const m = panelMemo(sids);
  if (m.openRows.has(sid)) m.openRows.delete(sid); else m.openRows.add(sid);
  notify();
}

export function toggleTask(sids: readonly string[], sid: string): void {
  const m = panelMemo(sids);
  if (m.fullTask.has(sid)) m.fullTask.delete(sid); else m.fullTask.add(sid);
  notify();
}

export function setThinkingOpen(sids: readonly string[], sid: string, open: boolean): void {
  const m = panelMemo(sids);
  if (open === m.thinkingOpen.has(sid)) return;
  if (open) m.thinkingOpen.add(sid); else m.thinkingOpen.delete(sid);
  notify();
}

/** 顶部 crew bar 点了某个子代理：它那一轮的卡片展开、它那一行展开，卡片滚到它（`takeScroll`） */
export function focusSubagent(sid: string): void {
  if (!sid) return;
  const m = panelMemo([sid]);
  m.forceOpen = true;
  m.openRows.add(sid);
  m.focusSid = sid;
  m.focusSeq = ++seq;
  notify();
}

/** 卡片渲染完问一句：有没有该滚到的那一行（每次请求只给一次） */
export function takeScroll(m: SubagentPanelMemo, sids: readonly string[]): string | null {
  if (!m.focusSid || m.focusSeq === undefined || m.scrolledSeq === m.focusSeq || !sids.includes(m.focusSid)) return null;
  m.scrolledSeq = m.focusSeq;
  return m.focusSid;
}

export interface SubagentPanelRow<T extends ToolCallLike> {
  group: SubagentGroup<T>;
  open: boolean;
  /** 任务显示全文（点开这一行也算） */
  fullTask: boolean;
  /** 点开了才列出来：它的每一步调用（运行中跟着 props 实时变长） */
  calls: T[];
}

/**
 * 卡片这一次画什么：开着 → 每个子代理一行（点开的那几行带它的调用）；折叠着、这一轮还在跑 → 正在跑的那几个各一行状态
 * （同 7ac50c62「正在运行的那一个」口径）。
 */
export function subagentPanelView<T extends ToolCallLike>(
  groups: SubagentGroup<T>[],
  m: SubagentPanelMemo,
  opts: { live: boolean; autoFold: boolean },
): { foldState: { open: boolean; live: boolean }; collapsed: boolean; runLines: SubagentGroup<T>[]; rows: SubagentPanelRow<T>[] } {
  const folded = panelFoldState(opts.autoFold, opts.live, m.pin);
  const foldState = m.forceOpen ? { open: true, live: folded.live } : folded;
  const collapsed = !foldState.open;
  return {
    foldState,
    collapsed,
    runLines: collapsed ? groups.filter((g) => g.running) : [],
    rows: collapsed ? [] : groups.map((group) => {
      const open = m.openRows.has(group.sessionId);
      return { group, open, fullTask: open || m.fullTask.has(group.sessionId), calls: open ? group.calls : [] };
    }),
  };
}

/** 测试用：清掉记下的状态 */
export function resetSubagentFocus(): void {
  memos.clear();
  seq = 0;
  notify();
}
