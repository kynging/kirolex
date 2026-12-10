/**
 * **侧栏组内的会话顺序** —— PURE（Sidebar.tsx 调它；项目组、未分组、已归档三类组和搜索结果都用这一个函数）。
 *
 * 「侧栏的会话不会按最近活跃自动排序」（2026-12-10）：
 *   · 置顶的在组首，**保持手动顺序**（就是传进来的数组顺序 —— 置顶区里拖动改的是它）；
 *   · 其余按 `lastActivityAt`（主进程写消息时更新、推给渲染层，见 main/sessionActivity.ts）倒序，一样新的按 id，顺序稳定。
 *
 * 用户正在侧栏上操作时不重排（`reorderDeferred`）：右键菜单开着、正在拖、改名弹窗开着、鼠标停在侧栏上 ——
 * 否则排序会把你正要点的那一行挪走（「右键菜单点不动」那一类）。这期间排序用的是一份冻住的活跃时间快照，
 * 状态都结束、鼠标离开后一次性换成最新的；平时最多每秒换一次（`planActivityApply`），流式输出不会一片一排。
 */

export interface OrderableSession {
  id: string;
  pinned?: boolean;
  lastActivityAt?: number;
  /** 还没有记录的新会话（pending_ / 正在建）没有 lastActivityAt：按它建出来的时刻排 */
  timestamp?: number;
}

/** 一条会话用来排序的活跃时间：快照里有就用快照（冻住的），没有用它自己身上的 */
export function activityOf(s: OrderableSession, snapshot?: ReadonlyMap<string, number>): number {
  const frozen = snapshot?.get(s.id);
  if (typeof frozen === 'number') return frozen;
  const v = Number(s.lastActivityAt ?? s.timestamp);
  return Number.isFinite(v) ? v : 0;
}

export function sortSessionsForDisplay<T extends OrderableSession>(arr: readonly T[], snapshot?: ReadonlyMap<string, number>): T[] {
  const pinned = arr.filter((s) => s.pinned);
  const rest = arr.filter((s) => !s.pinned)
    .map((s) => ({ s, at: activityOf(s, snapshot) }))
    .sort((a, b) => (b.at - a.at) || (a.s.id < b.s.id ? -1 : a.s.id > b.s.id ? 1 : 0))
    .map((x) => x.s);
  return [...pinned, ...rest];
}

export interface SidebarInteraction {
  menuOpen: boolean;
  dragging: boolean;
  renaming: boolean;
  hovering: boolean;
}

/** 用户在侧栏上操作着 → 先不重排 */
export function reorderDeferred(s: SidebarInteraction): boolean {
  return s.menuOpen || s.dragging || s.renaming || s.hovering;
}

/** 当前活跃时间的快照（id → 时间） */
export function activitySnapshot(arr: readonly OrderableSession[]): Map<string, number> {
  return new Map(arr.map((s) => [s.id, activityOf(s)]));
}

/** 快照和眼下的活跃时间有没有差别（快照里还没有的会话也算 —— 它在被收进快照之前按自己身上的时间排） */
export function snapshotStale(snapshot: ReadonlyMap<string, number>, arr: readonly OrderableSession[]): boolean {
  for (const s of arr) {
    if (snapshot.get(s.id) !== activityOf(s)) return true;
  }
  return false;
}

export const REORDER_MIN_INTERVAL_MS = 1000;

/** 该不该把快照换成最新的、什么时候换：`null` = 不换（没变化，或者正在操作 —— 操作结束会再问一次） */
export function planActivityApply(opts: { stale: boolean; deferred: boolean; now: number; lastAppliedAt: number }): { delayMs: number } | null {
  if (!opts.stale || opts.deferred) return null;
  return { delayMs: Math.max(0, opts.lastAppliedAt + REORDER_MIN_INTERVAL_MS - opts.now) };
}
