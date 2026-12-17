/**
 * **用量月预算**（设置 → 用量）。PURE（`tests/usageBudget.test.ts`）。
 *
 *   · 可以分别给 kiro credits、Claude 美元设月预算；**默认都不设**（`config.json` 里没有 `usageBudget`）→ 永远不提醒。
 *   · 设了之后，本月（本地时区）合并各台电脑后的用量到 80% 和 100% 各提醒一次（应用内通知，不弹系统通知）。
 *     一次跳过两档（70% → 105%）只提醒高的那一档，两档都记成提醒过。
 *   · 换月重新算；改了预算额度 = 这一项重新开始（按新额度看现在到了哪一档，到了就提醒一次）。
 */

export type BudgetKind = 'kiro' | 'claude';

export interface UsageBudget {
  /** kiro credits / 月；不设 = 没有 */
  kiroCredits?: number;
  /** Claude Code 美元 / 月；不设 = 没有 */
  claudeUsd?: number;
}

export interface BudgetState {
  month: string;
  /** 每一项：按哪个额度提醒过哪几档 */
  fired: Partial<Record<BudgetKind, { limit: number; levels: number[] }>>;
}

export interface BudgetAlert { kind: BudgetKind; level: 80 | 100; used: number; limit: number }

export const BUDGET_LEVELS: Array<80 | 100> = [80, 100];

const positive = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** 读 / 存之前过一遍：非正数、乱填的都当没设 */
export function normalizeBudget(raw: unknown): UsageBudget {
  const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const out: UsageBudget = {};
  const k = positive(o.kiroCredits);
  const c = positive(o.claudeUsd);
  if (k !== undefined) out.kiroCredits = k;
  if (c !== undefined) out.claudeUsd = c;
  return out;
}

export function budgetSet(b: UsageBudget): boolean {
  return b.kiroCredits !== undefined || b.claudeUsd !== undefined;
}

/**
 * 现在该不该提醒：`used` 是本月合并后的用量。返回要发的提醒和新的状态（调用方发出去之后再存状态）。
 */
export function checkBudget(
  budget: UsageBudget,
  prev: BudgetState | null | undefined,
  month: string,
  used: { kiroCredits: number; claudeUsd: number },
): { alerts: BudgetAlert[]; state: BudgetState } {
  const b = normalizeBudget(budget);
  const state: BudgetState = { month, fired: prev && prev.month === month ? { ...prev.fired } : {} };
  const alerts: BudgetAlert[] = [];
  const items: Array<[BudgetKind, number | undefined, number]> = [
    ['kiro', b.kiroCredits, used.kiroCredits],
    ['claude', b.claudeUsd, used.claudeUsd],
  ];
  for (const [kind, limit, u] of items) {
    if (limit === undefined) { delete state.fired[kind]; continue; }
    let rec = state.fired[kind];
    if (!rec || rec.limit !== limit) rec = { limit, levels: [] };
    const pct = (Math.max(0, u) / limit) * 100;
    const reached = BUDGET_LEVELS.filter((l) => pct >= l);
    const fresh = reached.filter((l) => !rec!.levels.includes(l));
    if (fresh.length) {
      const level = fresh[fresh.length - 1];
      alerts.push({ kind, level, used: u, limit });
      rec = { limit, levels: [...new Set([...rec.levels, ...reached])].sort((a, b2) => a - b2) };
    }
    state.fired[kind] = rec;
  }
  return { alerts, state };
}
