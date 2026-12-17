/**
 * **用量页的汇总**（设置 → 用量）：按引擎 / 模型 / 项目 / 会话 / 电脑分组、按天的趋势、花费最多的会话、CSV。
 * PURE（`tests/usageReport.test.ts`），渲染端直接 import。输入是 `usageRows.mergeUsageRows` 合并、去重过的行。
 *
 * 三种量分开加，不换算成一个数：kiro credits、Claude 美元、Codex 上下文增长（token，`ctxGrowth`）。
 * 上下文增长只算 Codex 的：Claude Code 的回复也带 contextDelta（采集照旧），它的消耗已经按美元算了，不能混进「Codex 上下文」。
 */
import { ctxGrowth, dayKey, daysIn, type UsageRow } from './usageRows.ts';

export interface UsageTotals {
  turns: number;
  credits: number;
  usd: number;
  /** Codex 的上下文增长，token（别的引擎报的上下文增量不算进来） */
  ctx: number;
  /** 各量来自几轮（显示「—」还是 0） */
  creditTurns: number;
  usdTurns: number;
  ctxTurns: number;
}

export type GroupBy = 'engine' | 'model' | 'project' | 'session' | 'device';
export type Metric = 'credits' | 'usd' | 'ctx';

export interface UsageGroup extends UsageTotals { key: string }

export interface SessionMeta { title?: string; project?: string }

export interface UsageReport {
  totals: UsageTotals;
  groups: Record<GroupBy, UsageGroup[]>;
  /** 每天一格（范围里没数据的天也在） */
  daily: Array<{ day: string } & UsageTotals>;
  /** 每种量花费最多的 10 条会话 */
  top: Record<Metric, UsageGroup[]>;
}

export const NO_PROJECT = '';

export function emptyTotals(): UsageTotals {
  return { turns: 0, credits: 0, usd: 0, ctx: 0, creditTurns: 0, usdTurns: 0, ctxTurns: 0 };
}

export function addRow(t: UsageTotals, r: UsageRow): void {
  t.turns++;
  if (r.credits !== null) { t.credits += r.credits; t.creditTurns++; }
  if (r.usd !== null) { t.usd += r.usd; t.usdTurns++; }
  if (r.engine === 'codex' && r.ctxDelta !== null) { t.ctx += ctxGrowth(r); t.ctxTurns++; }
}

/** 一行在某种分组下的 key */
export function groupKey(r: UsageRow, by: GroupBy, meta: Record<string, SessionMeta>): string {
  if (by === 'engine') return r.engine;
  if (by === 'model') return r.model || '';
  if (by === 'project') return meta[r.session]?.project || NO_PROJECT;
  if (by === 'device') return r.device;
  return r.session;
}

/** 范围 + 电脑筛选（`devices` 不给 / 空 = 全部） */
export function filterRows(rows: UsageRow[], o: { from: number; to: number; devices?: string[] | null }): UsageRow[] {
  const dev = o.devices && o.devices.length ? new Set(o.devices) : null;
  return rows.filter((r) => r.ts >= o.from && r.ts < o.to && (!dev || dev.has(r.device)));
}

const metricOf = (g: UsageTotals, m: Metric): number => (m === 'credits' ? g.credits : m === 'usd' ? g.usd : g.ctx);

export function buildReport(rows: UsageRow[], o: { from: number; to: number; meta?: Record<string, SessionMeta> }): UsageReport {
  const meta = o.meta || {};
  const totals = emptyTotals();
  const by: Record<GroupBy, Map<string, UsageGroup>> = { engine: new Map(), model: new Map(), project: new Map(), session: new Map(), device: new Map() };
  const days = new Map<string, UsageTotals>(daysIn(o.from, o.to).map((d) => [d, emptyTotals()]));
  for (const r of rows) {
    if (r.ts < o.from || r.ts >= o.to) continue;
    addRow(totals, r);
    for (const g of Object.keys(by) as GroupBy[]) {
      const k = groupKey(r, g, meta);
      let cur = by[g].get(k);
      if (!cur) { cur = { key: k, ...emptyTotals() }; by[g].set(k, cur); }
      addRow(cur, r);
    }
    const dk = dayKey(r.ts);
    let d = days.get(dk);
    if (!d) { d = emptyTotals(); days.set(dk, d); }
    addRow(d, r);
  }
  const sortGroups = (list: UsageGroup[]) => list.sort((a, b) => b.usd - a.usd || b.credits - a.credits || b.ctx - a.ctx || b.turns - a.turns || (a.key < b.key ? -1 : 1));
  const groups = Object.fromEntries((Object.keys(by) as GroupBy[]).map((g) => [g, sortGroups([...by[g].values()])])) as Record<GroupBy, UsageGroup[]>;
  const sessions = [...by.session.values()];
  const top = Object.fromEntries((['credits', 'usd', 'ctx'] as Metric[]).map((m) => [m,
    sessions.filter((s) => metricOf(s, m) > 0).sort((a, b) => metricOf(b, m) - metricOf(a, m) || (a.key < b.key ? -1 : 1)).slice(0, 10),
  ])) as Record<Metric, UsageGroup[]>;
  const daily = [...days.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([day, t]) => ({ day, ...t }));
  return { totals, groups, daily, top };
}

/** 某条会话在范围里的每一轮（Top 10 点进去看） */
export function sessionTurns(rows: UsageRow[], session: string): UsageRow[] {
  return rows.filter((r) => r.session === session).sort((a, b) => a.ts - b.ts);
}

function csvCell(v: string | number | null): string {
  if (v === null || v === undefined) return '';
  const s = String(v);
  /* 以 = + - @ 开头的会被表格软件当公式（CSV 注入）：前面加一个 ' */
  const safe = /^[=+\-@\t\r]/.test(s) && typeof v === 'string' ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** 导出：每轮一行（本地时间），带会话标题 / 项目 / 电脑名 */
export function usageCsv(rows: UsageRow[], meta: Record<string, SessionMeta>, deviceName: (id: string) => string): string {
  const head = ['time', 'day', 'device', 'engine', 'model', 'project', 'session_id', 'session_title', 'message_id', 'kiro_credits', 'claude_usd', 'context_percent', 'context_delta'];
  const lines = [head.join(',')];
  const pad = (n: number) => String(n).padStart(2, '0');
  for (const r of rows) {
    const d = new Date(r.ts);
    const time = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    lines.push([
      time, dayKey(r.ts), deviceName(r.device), r.engine, r.model, meta[r.session]?.project || '', r.session, meta[r.session]?.title || '', r.msgId,
      r.credits, r.usd, r.ctxPct, r.ctxDelta,
    ].map(csvCell).join(','));
  }
  /* 带 BOM：Excel 打开 UTF-8 的中文标题不乱码 */
  return String.fromCharCode(0xfeff) + lines.join('\r\n') + '\r\n';
}
