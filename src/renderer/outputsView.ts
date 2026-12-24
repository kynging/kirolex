/**
 * 聊天区「📦 N」胶囊和它弹出的产出浮层的显示判断（纯函数，测试 `tests/outputsWiring.test.ts`）。
 * 列表本身由主进程算好（sessionOutputs.ts 的 `outputRows`，IPC `outputs:list`），这里只决定出不出现、N 是几、浮层放哪、时间怎么写。
 */

/** 和主进程 `OutputRow` 同一个形状 */
export interface OutputRow {
  key: string;
  path: string;
  name: string;
  dir: string;
  lastAt: number;
  writes: number;
  note?: string;
  shown: boolean;
  by: 'user' | 'model' | 'default';
  state: 'ok' | 'deleted' | 'absent';
}
export interface OutputsList { rows: OutputRow[]; shown: number; hidden: number }

export const EMPTY_OUTPUTS: OutputsList = { rows: [], shown: 0, hidden: 0 };

/** 标题栏按钮上的 N：只计**显示的**；设置里关了就是 0 */
export function outputsCount(list: OutputsList | undefined, enabled: boolean): number {
  return enabled && list ? list.shown : 0;
}

/** 列表里（含「另有 N 个」折叠的）有几条「已删除」—— 浮层顶上「清空已删除（N）」的 N；0 = 不显示那个按钮。「本机没有」（absent）不算 */
export function deletedCount(list: OutputsList | undefined): number {
  return list ? list.rows.filter((r) => r.state === 'deleted').length : 0;
}

/** 标题栏「📦 N」按钮出不出现：开关开着、而且 N > 0 */
export function showOutputsButton(list: OutputsList | undefined, enabled: boolean): boolean {
  return outputsCount(list, enabled) > 0;
}

/**
 * 浮层放哪：默认在胶囊正下方、右边和胶囊对齐；窗口窄就往左挪，始终留 `margin` 不出窗口。
 * 下面放不下（剩不到 `minHeight`）而上面更宽敞 → 翻到胶囊上方。高度超出的部分在浮层里滚动（`maxHeight`）。
 */
export function placeOutputsPopover(opts: {
  anchor: { left: number; right: number; top: number; bottom: number };
  width: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  gap?: number;
  minHeight?: number;
}): { left: number; width: number; top?: number; bottom?: number; maxHeight: number } {
  const margin = opts.margin ?? 8;
  const gap = opts.gap ?? 4;
  const minHeight = opts.minHeight ?? 200;
  const { anchor, viewportWidth: vw, viewportHeight: vh } = opts;
  const width = Math.max(0, Math.min(opts.width, vw - 2 * margin));
  const left = Math.max(margin, Math.min(anchor.right - width, vw - width - margin));
  const below = vh - margin - (anchor.bottom + gap);
  const above = anchor.top - gap - margin;
  if (below < minHeight && above > below) return { left, width, bottom: vh - anchor.top + gap, maxHeight: Math.max(0, above) };
  return { left, width, top: anchor.bottom + gap, maxHeight: Math.max(0, below) };
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** 最后修改时间：今天的只写时分，今年的写月-日 时:分，更早的写年-月-日 */
export function shortWhen(ts: number, now: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const n = new Date(now);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === n.toDateString()) return hm;
  if (d.getFullYear() === n.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
