/**
 * 用量页（设置 → 用量）的纯展示逻辑：数字格式、预算提醒的文案、电脑名。PURE（`tests/usageView.test.ts`）。
 */
import type { BudgetAlert } from '../main/usageBudget.ts';
import type { Metric } from '../main/usageReport.ts';

type Tr = (key: string, vars?: Record<string, string | number>) => string;

export function fmtCredits(n: number): string {
  return n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2);
}

export function fmtUsd(n: number): string {
  return `$${n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(2) : n.toFixed(3)}`;
}

export function fmtTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/** 上下文增量：+4.0k / -12k */
export function fmtDelta(n: number): string {
  return `${n < 0 ? '-' : '+'}${fmtTokens(Math.abs(n))}`;
}

/** 每轮明细里的时间：本地 `MM-DD HH:mm` */
export function fmtTurnTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtMetric(m: Metric, n: number): string {
  return m === 'credits' ? fmtCredits(n) : m === 'usd' ? fmtUsd(n) : fmtTokens(n);
}

/** 内容搜索索引的进度（`search:index-status`，用量表跟它一起建）里用量页关心的那部分 */
export interface IndexProgressLike { state?: string; firstBuild?: boolean; done?: number; total?: number; sessions?: number; rows?: number }

export function indexSignature(p: IndexProgressLike | null | undefined): string {
  return p ? `${p.state}|${p.firstBuild ? 1 : 0}|${p.sessions ?? 0}|${p.rows ?? 0}` : '';
}

/**
 * 用量页要不要重新读：索引变了（首次建 / 升级重建读进了新会话、新消息，或者刚建完）才读。
 * 建的过程中最多 5 秒读一次（不跟着每一片都读）；建完那一刻（变成 idle）马上读。第一次拿到进度不算变化（页面打开时已经读过）。
 */
export function usageReloadDue(prevSig: string, p: IndexProgressLike | null | undefined, lastLoadAt: number, now: number): boolean {
  const sig = indexSignature(p);
  if (!prevSig || !sig || sig === prevSig) return false;
  return p?.state !== 'building' || now - lastLoadAt >= 5000;
}

/** 预算提醒那一句（应用内提示条） */
export function budgetAlertText(a: BudgetAlert, t: Tr): string {
  const vars = {
    pct: a.level,
    used: a.kind === 'kiro' ? fmtCredits(a.used) : fmtUsd(a.used),
    limit: a.kind === 'kiro' ? fmtCredits(a.limit) : fmtUsd(a.limit),
  };
  if (a.kind === 'kiro') {
    return a.level >= 100
      ? t('Kiro credits this month have reached the monthly budget: {used} / {limit}', vars)
      : t('Kiro credits this month have reached {pct}% of the monthly budget: {used} / {limit}', vars);
  }
  return a.level >= 100
    ? t('Claude Code spending this month has reached the monthly budget: {used} / {limit}', vars)
    : t('Claude Code spending this month has reached {pct}% of the monthly budget: {used} / {limit}', vars);
}

/** 电脑的显示名：知道主机名用主机名，本机加「（本机）」 */
export function deviceLabel(id: string, names: Record<string, string>, self: string, t: Tr): string {
  const name = names[id] || (id ? id.slice(0, 8) : '?');
  return id === self ? t('{name} (this computer)', { name }) : name;
}

/** 预算输入框：空 / 0 / 乱填 = 不设 */
export function parseBudgetInput(s: string): number | undefined {
  const n = Number(String(s || '').trim());
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** 本月用了预算的百分之几（没设 = null） */
export function budgetPct(used: number, limit: number | undefined): number | null {
  return limit && limit > 0 ? (used / limit) * 100 : null;
}
