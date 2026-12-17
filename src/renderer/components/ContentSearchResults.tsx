/**
 * 侧栏「搜内容」的结果列表：在本机所有会话的消息里搜（主进程 `search:content` → ~/.kirolex/index.db）。
 *
 *   · 输入防抖 200 ms；结果按会话分组，每条显示高亮片段、角色、时间；一页最多 200 条，「加载更多」翻页。
 *   · 可按项目、引擎、时间范围、含 / 不含归档过滤。
 *   · 点一条：打开那条会话并滚到那条消息、短暂高亮（`requestReveal` → ChatArea）。
 *   · 首次建索引还没完成时明说「结果可能不全」。
 */
import React, { useEffect, useRef, useState } from 'react';
import { useLang, useT } from '../hooks/useLang';
import { displayTitle } from '../i18n';
import { EngineIcon } from './Icons';
import {
  CONTENT_SEARCH_DEBOUNCE_MS, groupHits, mergeHitPages, rangeSince, snippetParts,
  type ContentHit, type ContentSearchRequest, type IndexProgressView, type TimeRange,
} from '../contentSearch';

const PAGE = 200;

export const ContentSearchResults: React.FC<{
  query: string;
  projects: string[];
  onOpen: (hit: ContentHit) => void;
}> = ({ query, projects, onOpen }) => {
  const t = useT();
  const lang = useLang();
  const [project, setProject] = useState<string | null>(null);
  const [engine, setEngine] = useState<string | null>(null);
  const [range, setRange] = useState<TimeRange>('all');
  const [withArchived, setWithArchived] = useState(true);
  const [hits, setHits] = useState<ContentHit[]>([]);
  const [more, setMore] = useState(false);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<IndexProgressView | null>(null);
  const [tookMs, setTookMs] = useState<number | null>(null);
  const seq = useRef(0);

  const request = (q: string, from: number): ContentSearchRequest => ({
    query: q,
    offset: from,
    project,
    engine,
    archived: withArchived ? 'include' : 'exclude',
    ...(rangeSince(range, Date.now()) !== undefined ? { since: rangeSince(range, Date.now()) } : {}),
  });

  const run = (from: number) => {
    const q = query.trim();
    const my = ++seq.current;
    if (!q) { setHits([]); setMore(false); setLoading(false); return; }
    setLoading(true);
    window.kiroApi.searchContent?.(request(q, from)).then((r) => {
      if (my !== seq.current) return;   // 已经有更新的一次查询
      setLoading(false);
      setProgress(r?.progress ?? null);
      if (!r?.ok) { setError(r?.error || t('Search failed')); return; }
      setError(null);
      setTookMs(r.tookMs);
      setHits((prev) => (from > 0 ? mergeHitPages(prev, r.hits) : r.hits));
      setMore(r.more);
      setOffset(from + PAGE);
    }).catch((e: any) => {
      if (my !== seq.current) return;
      setLoading(false);
      setError(String(e?.message || e));
    });
  };

  /* 定时器里调的永远是这一次渲染的 run（带着最新的过滤条件） */
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    const timer = setTimeout(() => runRef.current(0), CONTENT_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, project, engine, range, withArchived]);

  /* 首次建索引期间：每 2 秒再查一次进度，建完了重新搜一遍（结果才完整） */
  const building = !!progress && progress.state === 'building' && progress.firstBuild;
  useEffect(() => {
    if (!building) return;
    const timer = setInterval(() => {
      window.kiroApi.searchIndexStatus?.().then((p) => {
        setProgress(p);
        if (p && !(p.state === 'building' && p.firstBuild)) runRef.current(0);
      }).catch(() => {});
    }, 2000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [building]);

  const groups = groupHits(hits);
  const when = (ts: number) => {
    const d = new Date(ts);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', {
      ...(sameYear ? {} : { year: 'numeric' }), month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
  };
  const roleLabel = (h: ContentHit) => (h.field === 'tool' ? t('Tool call') : h.field === 'output' ? t('Tool output') : h.role === 'user' ? t('You') : t('Assistant'));

  return (
    <div className="content-search">
      <div className="content-search-filters">
        <select className="no-drag" value={project ?? '\u0000all'} onChange={(e) => setProject(e.target.value === '\u0000all' ? null : e.target.value)} title={t('Project')} aria-label={t('Project')}>
          <option value={'\u0000all'}>{t('All projects')}</option>
          <option value="">{t('Unassigned')}</option>
          {projects.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <select className="no-drag" value={engine ?? ''} onChange={(e) => setEngine(e.target.value || null)} title={t('Engine')} aria-label={t('Engine')}>
          <option value="">{t('All engines')}</option>
          <option value="kiro">Kiro</option>
          <option value="claude">Claude Code</option>
          <option value="codex">Codex</option>
        </select>
        <select className="no-drag" value={range} onChange={(e) => setRange(e.target.value as TimeRange)} title={t('Time range')} aria-label={t('Time range')}>
          <option value="all">{t('Any time')}</option>
          <option value="day">{t('Last 24 hours')}</option>
          <option value="week">{t('Last 7 days')}</option>
          <option value="month">{t('Last 30 days')}</option>
          <option value="year">{t('Last year')}</option>
        </select>
        <label className="content-search-archived no-drag">
          <input type="checkbox" checked={withArchived} onChange={(e) => setWithArchived(e.target.checked)} />
          {t('Include archived')}
        </label>
      </div>
      <div className="content-search-status">
        {building
          ? t('Building the search index ({done}/{total} chats); results may be incomplete', { done: progress!.done, total: progress!.total })
          : error
            ? t('Search failed: {reason}', { reason: error })
            : loading && !hits.length
              ? t('Searching…')
              : hits.length
                ? t('{n} results in {m} chats', { n: hits.length, m: groups.length }) + (more ? '+' : '') + (tookMs !== null ? ` · ${tookMs} ms` : '')
                : t('No messages match')}
      </div>
      {groups.map((g) => (
        <div className="content-search-group" key={g.sessionId}>
          <div className="content-search-group-head" title={g.projectId ? `${g.projectId} · ${g.sessionId}` : g.sessionId}>
            <EngineIcon engine={g.engine} size={12} />
            <span className="content-search-group-title">{displayTitle(lang, g.title) || t('Chat')}</span>
            {g.archived && <span className="content-search-tag">{t('Archived')}</span>}
            <span className="content-search-count">{g.hits.length}</span>
          </div>
          {g.hits.map((h) => (
            <button
              type="button"
              key={`${h.sessionId}:${h.messageId}`}
              className="content-search-hit no-drag"
              onClick={() => onOpen(h)}
              title={t('Open this chat at this message')}
            >
              <span className="content-search-meta">
                <span className={`content-search-role role-${h.field === 'body' ? h.role : h.field}`}>{roleLabel(h)}</span>
                <span className="content-search-time">{when(h.ts)}</span>
              </span>
              <span className="content-search-snippet">
                {snippetParts(h.snippet, h.ranges).map((p, i) => (p.mark ? <mark key={i}>{p.text}</mark> : <React.Fragment key={i}>{p.text}</React.Fragment>))}
              </span>
            </button>
          ))}
        </div>
      ))}
      {more && (
        <button type="button" className="content-search-more no-drag" disabled={loading} onClick={() => run(offset)}>
          {loading ? t('Searching…') : t('Load more')}
        </button>
      )}
    </div>
  );
};
