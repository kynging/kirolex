/**
 * 设置 → 用量：今天 / 本周 / 本月 / 自定义；按引擎 / 模型 / 项目 / 会话 / 电脑分组；按天的趋势；花费最多的会话 Top 10
 * （点开看每一轮、可跳到那条消息）；电脑筛选；导出 CSV；月预算（默认不设）。
 *
 * 数据：主进程 `usage:data` 给范围里合并各台电脑、按 (会话, msg_id) 去重后的每一轮（usageRows.ts），汇总在这里用纯函数做（usageReport.ts）。
 * 三种量分开显示，不换算成一个数：kiro credits、Claude 美元、Codex 上下文增长。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../hooks/useLang';
import { customRange, dayKey, rangeFor, type UsageRow } from '../../main/usageRows.ts';
import { buildReport, filterRows, NO_PROJECT, sessionTurns, usageCsv, type GroupBy, type Metric, type SessionMeta, type UsageTotals } from '../../main/usageReport.ts';
import type { UsageBudget } from '../../main/usageBudget.ts';
import { budgetPct, deviceLabel, fmtCredits, fmtDelta, indexSignature, usageReloadDue, type IndexProgressLike, fmtMetric, fmtTokens, fmtTurnTime, fmtUsd, parseBudgetInput } from '../usageView';

type RangeChoice = 'today' | 'week' | 'month' | 'custom';

interface UsageReply {
  ok: boolean;
  self: string;
  devices: Record<string, string>;
  rows: UsageRow[];
  sessions: Record<string, SessionMeta & { local: boolean }>;
  sync: { enabled: boolean; at: number; error: string; syncing: boolean };
  budget: UsageBudget;
}

const api = () => (window as any).kiroApi;

const GROUPS: Array<{ id: GroupBy; label: string }> = [
  { id: 'engine', label: 'Engine' },
  { id: 'model', label: 'Model' },
  { id: 'project', label: 'Project' },
  { id: 'session', label: 'Chat' },
  { id: 'device', label: 'Computer' },
];
const METRICS: Array<{ id: Metric; label: string }> = [
  { id: 'credits', label: 'Kiro credits' },
  { id: 'usd', label: 'Claude USD' },
  { id: 'ctx', label: 'Codex context' },
];

const metricOf = (g: UsageTotals, m: Metric) => (m === 'credits' ? g.credits : m === 'usd' ? g.usd : g.ctx);
const cell = (n: number, turns: number, f: (n: number) => string) => (turns ? f(n) : '—');

export const UsageSettings: React.FC<{ onOpenMessage?: (sessionId: string, messageId: string) => void }> = ({ onOpenMessage }) => {
  const t = useT();
  const today = dayKey(Date.now());
  const [choice, setChoice] = useState<RangeChoice>('month');
  const [customFrom, setCustomFrom] = useState(today.slice(0, 8) + '01');
  const [customTo, setCustomTo] = useState(today);
  const range = useMemo(() => (choice === 'custom' ? customRange(customFrom, customTo) : rangeFor(choice, Date.now())), [choice, customFrom, customTo]);
  const [data, setData] = useState<UsageReply | null>(null);
  const [monthData, setMonthData] = useState<UsageReply | null>(null);
  const [devices, setDevices] = useState<string[]>([]);
  const [groupBy, setGroupBy] = useState<GroupBy>('engine');
  const [chartMetric, setChartMetric] = useState<Metric>('credits');
  const [topMetric, setTopMetric] = useState<Metric>('credits');
  const [openSession, setOpenSession] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [note, setNote] = useState('');

  const lastLoadAt = useRef(0);
  const [indexing, setIndexing] = useState<IndexProgressLike | null>(null);
  const load = useCallback(() => {
    if (!range) return;
    lastLoadAt.current = Date.now();
    void api()?.usageData?.(range).then((r: UsageReply) => { if (r?.ok) setData(r); }).catch(() => {});
    void api()?.usageData?.(rangeFor('month', Date.now())).then((r: UsageReply) => { if (r?.ok) setMonthData(r); }).catch(() => {});
  }, [range]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => api()?.onUsageChanged?.(() => load()), [load]);
  /*
    用量表是内容搜索的 worker 读记录时一起建的：首次建 / 升级重建期间打开这一页，先读到的可能是空的或不全的。
    开着这一页时每 2 秒看一眼索引进度，读进了新东西 / 建完了就重新读（和 S3 开没开无关）。
  */
  useEffect(() => {
    let prev = '';
    let alive = true;
    const tick = () => {
      void api()?.searchIndexStatus?.().then((p: IndexProgressLike) => {
        if (!alive) return;
        setIndexing(p && p.state === 'building' && p.firstBuild ? p : null);
        if (usageReloadDue(prev, p, lastLoadAt.current, Date.now())) load();
        prev = indexSignature(p) || prev;
      }).catch(() => {});
    };
    tick();
    const timer = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [load]);

  const rows = useMemo(() => (data && range ? filterRows(data.rows, { ...range, devices }) : []), [data, range, devices]);
  const meta = data?.sessions || {};
  const report = useMemo(() => (range ? buildReport(rows, { ...range, meta }) : null), [rows, range, meta]);
  const allDevices = useMemo(() => {
    const ids = new Set<string>(data?.rows.map((r) => r.device) || []);
    if (data?.self) ids.add(data.self);
    return [...ids].sort((a, b) => (a === data?.self ? -1 : b === data?.self ? 1 : a < b ? -1 : 1));
  }, [data]);
  const devName = (id: string) => deviceLabel(id, data?.devices || {}, data?.self || '', t);
  const titleOf = (s: string) => meta[s]?.title || s;

  const groupLabel = (g: GroupBy, key: string): string => {
    if (g === 'device') return devName(key);
    if (g === 'session') return titleOf(key);
    if (g === 'project') return key === NO_PROJECT ? t('(no project)') : key;
    if (g === 'model') return key || t('(unknown model)');
    return key === 'claude' ? 'Claude Code' : key === 'codex' ? 'Codex' : key === 'kiro' ? 'Kiro' : key;
  };

  const refresh = async () => {
    setRefreshing(true);
    /* 没开 S3：只重新读本机的 */
    try { if (sync?.enabled) await api()?.usageRefresh?.(); } finally { setRefreshing(false); load(); }
  };

  const exportCsv = async () => {
    if (!range) return;
    const csv = usageCsv(rows, meta, devName);
    const name = `kirolex-usage-${dayKey(range.from)}_${dayKey(range.to - 1)}.csv`;
    const r = await api()?.usageExportCsv?.(csv, name);
    if (r?.ok) setNote(t('Saved to {path}', { path: r.path }));
    else if (r && !r.canceled) setNote(t('Could not save: {reason}', { reason: r.error || '?' }));
  };

  const daily = report?.daily || [];
  const maxDay = Math.max(0, ...daily.map((d) => metricOf(d, chartMetric)));
  const sync = data?.sync;
  const turnsOf = openSession ? sessionTurns(rows, openSession) : [];

  return (
    <div className="settings-item settings-item-wide usage-page">
      <div className="usage-toolbar">
        <div className="usage-seg" role="tablist">
          {(['today', 'week', 'month', 'custom'] as RangeChoice[]).map((c) => (
            <button key={c} className={choice === c ? 'active' : ''} onClick={() => setChoice(c)}>
              {c === 'today' ? t('Today') : c === 'week' ? t('This week') : c === 'month' ? t('This month') : t('Custom')}
            </button>
          ))}
        </div>
        {choice === 'custom' && (
          <span className="usage-custom">
            <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} aria-label={t('From')} />
            <span>–</span>
            <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} aria-label={t('To')} />
          </span>
        )}
        <span className="usage-spacer" />
        <button className="usage-btn" onClick={() => void refresh()} disabled={refreshing} title={sync?.enabled ? t('Upload this computer’s usage and fetch the other computers’ now') : t('Reload this computer’s usage (turn on S3 backup to merge usage across computers)')}>
          {refreshing || sync?.syncing ? t('Syncing…') : sync?.enabled ? t('↻ Sync now') : t('↻ Refresh')}
        </button>
        <button className="usage-btn" onClick={() => void exportCsv()} disabled={!rows.length}>{t('Export CSV')}</button>
      </div>

      {allDevices.length > 1 && (
        <div className="usage-devices">
          <span className="usage-muted">{t('Computers:')}</span>
          {allDevices.map((id) => {
            const on = !devices.length || devices.includes(id);
            return (
              <label key={id} className={`usage-chip${on ? ' on' : ''}`}>
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => {
                    const cur = devices.length ? devices : allDevices;
                    const next = cur.includes(id) ? cur.filter((d) => d !== id) : [...cur, id];
                    setDevices(next.length === allDevices.length ? [] : next);
                  }}
                />
                {devName(id)}
              </label>
            );
          })}
        </div>
      )}

      <p className="settings-hint usage-sync-line">
        {!sync?.enabled
          ? t('S3 backup is off, so only this computer’s usage is shown. With backup on, each computer uploads its own daily numbers (no message text) every hour and before quitting.')
          : sync.error
            ? t('Could not fetch the other computers’ usage: {reason}', { reason: sync.error })
            : sync.at
              ? t('Merged from {n} computers; other computers last fetched {time}.', { n: allDevices.length, time: new Date(sync.at).toLocaleString() })
              : t('Fetching the other computers’ usage…')}
        {note ? ` ${note}` : ''}
        {indexing ? ` ${t('Still reading chat history for usage: {done} / {total} chats; this page updates by itself.', { done: indexing.done ?? 0, total: indexing.total ?? 0 })}` : ''}
      </p>

      {!range ? (
        <p className="settings-hint">{t('Pick a valid date range.')}</p>
      ) : report && (
        <>
          <div className="usage-tiles">
            <div className="usage-tile"><div className="usage-tile-label">{t('Kiro credits')}</div><div className="usage-tile-value">{cell(report.totals.credits, report.totals.creditTurns, fmtCredits)}</div></div>
            <div className="usage-tile"><div className="usage-tile-label">{t('Claude Code (USD)')}</div><div className="usage-tile-value">{cell(report.totals.usd, report.totals.usdTurns, fmtUsd)}</div></div>
            <div className="usage-tile"><div className="usage-tile-label">{t('Codex context growth (tokens)')}</div><div className="usage-tile-value">{cell(report.totals.ctx, report.totals.ctxTurns, fmtTokens)}</div></div>
            <div className="usage-tile"><div className="usage-tile-label">{t('Replies')}</div><div className="usage-tile-value">{report.totals.turns}</div></div>
          </div>

          <div className="usage-section">
            <div className="usage-section-head">
              <span className="settings-label">{t('By day')}</span>
              <div className="usage-seg small">
                {METRICS.map((m) => <button key={m.id} className={chartMetric === m.id ? 'active' : ''} onClick={() => setChartMetric(m.id)}>{t(m.label)}</button>)}
              </div>
            </div>
            <div className="usage-chart" role="img" aria-label={t('Usage by day')}>
              {daily.map((d) => {
                const v = metricOf(d, chartMetric);
                const h = maxDay > 0 ? Math.max(v > 0 ? 2 : 0, (v / maxDay) * 100) : 0;
                return (
                  <div key={d.day} className="usage-bar-slot" title={`${d.day}: ${fmtMetric(chartMetric, v)}`}>
                    <div className="usage-bar" style={{ height: `${h}%` }} />
                  </div>
                );
              })}
            </div>
            <div className="usage-chart-axis">
              <span>{daily[0]?.day.slice(5)}</span>
              <span>{maxDay > 0 ? t('max {v} / day', { v: fmtMetric(chartMetric, maxDay) }) : t('No usage in this range')}</span>
              <span>{daily[daily.length - 1]?.day.slice(5)}</span>
            </div>
          </div>

          <div className="usage-section">
            <div className="usage-section-head">
              <span className="settings-label">{t('Breakdown')}</span>
              <div className="usage-seg small">
                {GROUPS.map((g) => <button key={g.id} className={groupBy === g.id ? 'active' : ''} onClick={() => setGroupBy(g.id)}>{t(g.label)}</button>)}
              </div>
            </div>
            <table className="usage-table">
              <thead><tr><th>{t(GROUPS.find((g) => g.id === groupBy)!.label)}</th><th>{t('Replies')}</th><th>{t('Kiro credits')}</th><th>{t('Claude USD')}</th><th>{t('Codex context')}</th></tr></thead>
              <tbody>
                {report.groups[groupBy].slice(0, 50).map((g) => (
                  <tr key={g.key}>
                    <td className="usage-name">{groupLabel(groupBy, g.key)}</td>
                    <td>{g.turns}</td>
                    <td>{cell(g.credits, g.creditTurns, fmtCredits)}</td>
                    <td>{cell(g.usd, g.usdTurns, fmtUsd)}</td>
                    <td>{cell(g.ctx, g.ctxTurns, fmtTokens)}</td>
                  </tr>
                ))}
                {!report.groups[groupBy].length && <tr><td colSpan={5} className="usage-muted">{t('No usage in this range')}</td></tr>}
              </tbody>
            </table>
          </div>

          <div className="usage-section">
            <div className="usage-section-head">
              <span className="settings-label">{t('Top 10 chats')}</span>
              <div className="usage-seg small">
                {METRICS.map((m) => <button key={m.id} className={topMetric === m.id ? 'active' : ''} onClick={() => setTopMetric(m.id)}>{t(m.label)}</button>)}
              </div>
            </div>
            <ol className="usage-top">
              {report.top[topMetric].map((g) => (
                <li key={g.key}>
                  <button className={`usage-top-row${openSession === g.key ? ' open' : ''}`} onClick={() => setOpenSession(openSession === g.key ? null : g.key)}>
                    <span className="usage-name">{titleOf(g.key)}</span>
                    <span className="usage-muted">{meta[g.key]?.project || ''}</span>
                    <span className="usage-top-value">{fmtMetric(topMetric, metricOf(g, topMetric))}</span>
                  </button>
                  {openSession === g.key && (
                    <table className="usage-table usage-turns">
                      <thead><tr><th>{t('Time')}</th><th>{t('Computer')}</th><th>{t('Model')}</th><th>{t('Kiro credits')}</th><th>{t('Claude USD')}</th><th>{t('Context')}</th><th /></tr></thead>
                      <tbody>
                        {turnsOf.map((r) => (
                          <tr key={r.msgId}>
                            <td title={new Date(r.ts).toLocaleString()}>{fmtTurnTime(r.ts)}</td>
                            <td>{devName(r.device)}</td>
                            <td>{r.model || '—'}</td>
                            <td>{r.credits !== null ? fmtCredits(r.credits) : '—'}</td>
                            <td>{r.usd !== null ? fmtUsd(r.usd) : '—'}</td>
                            <td>{r.ctxPct !== null ? `${r.ctxPct.toFixed(0)}%` : ''}{r.ctxDelta !== null ? ` ${fmtDelta(r.ctxDelta)}` : ''}</td>
                            <td>
                              {meta[g.key]?.local
                                ? <button className="usage-link" onClick={() => onOpenMessage?.(g.key, r.msgId)}>{t('Go to message')}</button>
                                : <span className="usage-muted" title={t('This chat is not on this computer')}>—</span>}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </li>
              ))}
              {!report.top[topMetric].length && <li className="usage-muted">{t('No usage in this range')}</li>}
            </ol>
          </div>
        </>
      )}

      <BudgetSettings data={monthData} onSaved={load} />
    </div>
  );
};

/** 月预算：默认不设（空着 = 不提醒）；进度按本月合并各台电脑后的数 */
const BudgetSettings: React.FC<{ data: UsageReply | null; onSaved: () => void }> = ({ data, onSaved }) => {
  const t = useT();
  const [kiro, setKiro] = useState('');
  const [claude, setClaude] = useState('');
  const [msg, setMsg] = useState('');
  const loaded = data?.budget;
  useEffect(() => {
    if (!loaded) return;
    setKiro(loaded.kiroCredits !== undefined ? String(loaded.kiroCredits) : '');
    setClaude(loaded.claudeUsd !== undefined ? String(loaded.claudeUsd) : '');
  }, [loaded?.kiroCredits, loaded?.claudeUsd]);
  const used = useMemo(() => {
    const u = { credits: 0, usd: 0 };
    for (const r of data?.rows || []) { if (r.credits !== null) u.credits += r.credits; if (r.usd !== null) u.usd += r.usd; }
    return u;
  }, [data]);
  const save = async () => {
    const b: UsageBudget = {};
    const k = parseBudgetInput(kiro);
    const c = parseBudgetInput(claude);
    if (k !== undefined) b.kiroCredits = k;
    if (c !== undefined) b.claudeUsd = c;
    const r = await api()?.usageSetBudget?.(b);
    setMsg(r?.ok ? t('Saved.') : t('Could not save: {reason}', { reason: r?.error || '?' }));
    onSaved();
  };
  const row = (label: string, value: string, set: (v: string) => void, usedN: number, limit: number | undefined, f: (n: number) => string, unit: string) => {
    const pct = budgetPct(usedN, limit);
    return (
      <div className="usage-budget-row">
        <span className="usage-budget-label">{label}</span>
        <input className="settings-input" type="number" min={0} step="any" placeholder={t('Not set')} value={value} onChange={(e) => set(e.target.value)} aria-label={label} />
        <span className="usage-muted">{unit}</span>
        <span className="usage-budget-progress">
          {pct === null
            ? <span className="usage-muted">{t('Not set — no reminders. This month: {used}', { used: f(usedN) })}</span>
            : (
              <>
                <span className={`usage-meter${pct >= 100 ? ' over' : pct >= 80 ? ' near' : ''}`}><span style={{ width: `${Math.min(100, pct)}%` }} /></span>
                <span>{t('{used} of {limit} this month ({pct}%)', { used: f(usedN), limit: f(limit!), pct: pct.toFixed(0) })}</span>
              </>
            )}
        </span>
      </div>
    );
  };
  return (
    <div className="usage-section usage-budget">
      <div className="usage-section-head"><span className="settings-label">{t('Monthly budget')}</span></div>
      {row(t('Kiro credits'), kiro, setKiro, used.credits, loaded?.kiroCredits, fmtCredits, t('credits / month'))}
      {row(t('Claude Code'), claude, setClaude, used.usd, loaded?.claudeUsd, fmtUsd, t('USD / month'))}
      <div className="usage-budget-actions">
        <button className="usage-btn primary" onClick={() => void save()}>{t('Save budget')}</button>
        {msg && <span className="usage-muted">{msg}</span>}
      </div>
      <p className="settings-hint">{t('Leave a box empty for no budget (the default). Once set, KiroLex reminds you once at 80% and once at 100% of the month’s budget, counting all your computers together. Reminders appear inside KiroLex only. Codex reports no cost, so it has no budget.')}</p>
    </div>
  );
};
