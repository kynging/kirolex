/**
 * **用量统计的一行 = 一轮回复的真实消耗**（设置 → 用量）。PURE（`tests/usageRows.test.ts`），渲染端也 import。
 *
 *   · 来源只有 transcript 里助手消息上的 `turnUsage`（`turnUsage.ts` 采集，这里不改它）；压缩的花费是单独一行补记
 *     （`usageForMessageId`），算到被补记的那条上，后写的整份替换前面的（和 `transcriptParse` 读的时候一样）。
 *   · 三种引擎分开计，不换算成一个数：kiro → `credits`；Claude Code → `usd`（`cost`）；Codex → 上下文（`ctxPct` / `ctxDelta`）。
 *     缺 `turnUsage` 的老消息不估算（没有这一行）。
 *   · `device`：跑那一轮的电脑（助手消息上的 `ranOn`，落盘时记的本机设备 ID）。老消息没有 —— 空串，由调用方当作本机。
 *   · 同一条会话跨电脑同步后两台都有这一行：合并时按 (会话, msg_id) 只留一份（`mergeUsageRows`）。
 *
 * 时间都按**本地时区**切天 / 周（周一开始）/ 月。
 */

export interface UsageRow {
  /** 跑那一轮的电脑（设备 ID）；空串 = 不知道（老消息） */
  device: string;
  session: string;
  msgId: string;
  ts: number;
  engine: string;
  model: string;
  /** kiro credits */
  credits: number | null;
  /** Claude Code 美元 */
  usd: number | null;
  /** 这一轮结束时的上下文占用 % */
  ctxPct: number | null;
  /** 相对上一轮结束时的上下文增量（token） */
  ctxDelta: number | null;
  /**
   * 这份数是什么时候写的（写下它的那一行 transcript 的 ts：一轮结束的那一行，或者后来补记压缩花费的那一行）。
   * 同一轮有两份时新的为准（`mergeUsageRows`）。老数据没有 = 按 `ts` 算。
   */
  rev?: number;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** transcript 的一行 → 用量（不带会话 id）；没有 `turnUsage` / 一个数都没有 / 坏行 → null */
export function usageFromLine(line: string): Omit<UsageRow, 'session'> | null {
  const t = line.trim();
  if (!t || !t.includes('"turnUsage"')) return null;
  let m: any;
  try { m = JSON.parse(t); } catch { return null; }
  if (!m || typeof m !== 'object' || m.role !== 'assistant') return null;
  const u = m.turnUsage;
  if (!u || typeof u !== 'object') return null;
  const msgId = str(m.usageForMessageId) || str(m.id);
  if (!msgId) return null;
  const credits = num(u.credits);
  const usd = num(u.cost);
  const ctxPct = num(u.contextPercent);
  const ctxDelta = num(u.contextDelta);
  if (credits === null && usd === null && ctxPct === null && ctxDelta === null) return null;
  const ts = Number(m.ts);
  return {
    device: str(m.ranOn),
    msgId,
    ts: Number.isFinite(ts) ? Math.floor(ts) : 0,
    engine: str(u.engine) || 'kiro',
    model: str(u.model),
    credits,
    usd,
    ctxPct,
    ctxDelta,
    rev: Number.isFinite(ts) ? Math.floor(ts) : 0,
  };
}

/** 本地时区的 `YYYY-MM-DD` */
export function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 本地时区的 `YYYY-MM` */
export function monthKey(ts: number): string {
  return dayKey(ts).slice(0, 7);
}

export type RangeKind = 'today' | 'week' | 'month';

/** 今天 / 本周（周一 0 点起）/ 本月：`[from, to)`，本地时区 */
export function rangeFor(kind: RangeKind, now: number): { from: number; to: number } {
  const d = new Date(now);
  if (kind === 'today') {
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return { from, to: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
  }
  if (kind === 'week') {
    const back = (d.getDay() + 6) % 7;   // 周一 = 0
    const from = new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime();
    return { from, to: new Date(d.getFullYear(), d.getMonth(), d.getDate() - back + 7).getTime() };
  }
  return { from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() };
}

/** 自定义范围：两个 `YYYY-MM-DD`（含两头）→ `[from, to)`；格式不对 → null */
export function customRange(fromDay: string, toDay: string): { from: number; to: number } | null {
  const p = (s: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    return m ? [Number(m[1]), Number(m[2]) - 1, Number(m[3])] as const : null;
  };
  const a = p(fromDay);
  const b = p(toDay);
  if (!a || !b) return null;
  const from = new Date(a[0], a[1], a[2]).getTime();
  const to = new Date(b[0], b[1], b[2] + 1).getTime();
  return to > from ? { from, to } : null;
}

/** 范围里的每一天（本地时区），用来画趋势图（没有数据的天也占一格） */
export function daysIn(from: number, to: number, max = 400): string[] {
  const out: string[] = [];
  const d = new Date(from);
  let cur = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  while (cur.getTime() < to && out.length < max) {
    out.push(dayKey(cur.getTime()));
    cur = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + 1);
  }
  return out;
}

/** `[from, to)` 碰到的月份（`YYYY-MM`） */
export function monthsIn(from: number, to: number): string[] {
  const out: string[] = [];
  const d = new Date(from);
  let cur = new Date(d.getFullYear(), d.getMonth(), 1);
  while (cur.getTime() < to && out.length < 240) {
    out.push(monthKey(cur.getTime()));
    cur = new Date(cur.getFullYear(), cur.getMonth() + 1, 1);
  }
  return out;
}

const rowKey = (r: { session: string; msgId: string }) => `${r.session}\u0000${r.msgId}`;

/**
 * 几份来源（本机 index.db、各台电脑上传的）合成一份：同一 (会话, msg_id) 只留一行。
 * 留哪一行：知道是哪台跑的（device 非空）优先；两份记在不同电脑名下时取设备 ID 小的那份 —— 每台算出来的都一样（与顺序无关）；
 * 记在同一台名下时取**新的**那份（`rev` 大的）：本机存着另一台电脑同步来的旧数、那台后来补记了压缩花费、
 * 它上传的已经是新数 —— 要用新数，不然合计偏低、预算漏提醒。
 */
export function mergeUsageRows(sources: UsageRow[][]): UsageRow[] {
  const best = new Map<string, UsageRow>();
  for (const list of sources) {
    for (const r of list) {
      const k = rowKey(r);
      const cur = best.get(k);
      if (!cur || better(r, cur)) best.set(k, r);
    }
  }
  return [...best.values()].sort((a, b) => a.ts - b.ts || (a.session < b.session ? -1 : a.session > b.session ? 1 : a.msgId < b.msgId ? -1 : a.msgId > b.msgId ? 1 : 0));
}

const revOf = (r: UsageRow): number => (typeof r.rev === 'number' && Number.isFinite(r.rev) ? r.rev : r.ts);

function better(a: UsageRow, b: UsageRow): boolean {
  if (!!a.device !== !!b.device) return !!a.device;
  if (a.device !== b.device) return a.device < b.device;
  return revOf(a) > revOf(b);
}

/** 本机读出来的行：不知道是哪台的（老消息）算本机 */
export function resolveDevice(rows: UsageRow[], self: string): UsageRow[] {
  return rows.map((r) => (r.device ? r : { ...r, device: self }));
}

/** 上下文增量只算增长（压缩之后是负的，那不是「用掉」） */
export function ctxGrowth(r: { ctxDelta: number | null }): number {
  return r.ctxDelta !== null && r.ctxDelta > 0 ? r.ctxDelta : 0;
}
