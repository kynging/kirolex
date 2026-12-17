/**
 * 右侧预览栏「📦 产出」标签和聊天区标题栏「📦 N」按钮的显示判断（纯函数，测试 `tests/outputsView.test.ts`）。
 * 列表本身由主进程算好（sessionOutputs.ts 的 `outputRows`，IPC `outputs:list`），这里只决定出不出现、N 是几、时间怎么写。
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

/** 「📦 产出」标签关掉的会话（按会话落盘在 ui-state 里） */
export const OUTPUTS_CLOSED_KEY = 'kirolex-outputs-closed';

/** 标题栏按钮上的 N：只计**显示的**；设置里关了就是 0 */
export function outputsCount(list: OutputsList | undefined, enabled: boolean): number {
  return enabled && list ? list.shown : 0;
}

/** 标题栏「📦 N」按钮出不出现：开关开着、而且 N > 0 */
export function showOutputsButton(list: OutputsList | undefined, enabled: boolean): boolean {
  return outputsCount(list, enabled) > 0;
}

/** 预览栏里的「📦 产出」标签出不出现：开关开着、这条会话没把它关掉、有记录（显示的或未显示的都算） */
export function outputsTabVisible(list: OutputsList | undefined, enabled: boolean, closed: boolean): boolean {
  return enabled && !closed && !!list && list.rows.length > 0;
}

export function parseClosed(raw: string | null | undefined): Record<string, true> {
  try {
    const j = JSON.parse(raw || 'null');
    if (!j || typeof j !== 'object' || Array.isArray(j)) return {};
    const out: Record<string, true> = {};
    for (const [k, v] of Object.entries(j)) if (v === true && k) out[k] = true;
    return out;
  } catch { return {}; }
}

/** 按会话记一个开关（「关掉了产出标签」「预览栏正显示产出列表」）；没变就回原对象，React 不重渲染 */
export function withFlag(map: Record<string, true>, sessionId: string, on: boolean): Record<string, true> {
  if (!sessionId || !!map[sessionId] === on) return map;
  const next = { ...map };
  if (on) next[sessionId] = true; else delete next[sessionId];
  return next;
}

export function serializeClosed(map: Record<string, true>): string | null {
  return Object.keys(map).length ? JSON.stringify(map) : null;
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
