/**
 * 设置 → 会话：「内容搜索索引」—— 本机 ~/.kirolex/index.db 的状态（侧栏「搜内容」和 sessions_search 用它）。
 * 首次全量在后台建，这里显示进度；建好后显示收了多少会话 / 消息。开着设置时每秒刷新一次。
 */
import React, { useEffect, useState } from 'react';
import { useT } from '../hooks/useLang';
import type { IndexProgressView } from '../contentSearch';

export const SearchIndexSettings: React.FC = () => {
  const t = useT();
  const [p, setP] = useState<IndexProgressView | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () => { window.kiroApi.searchIndexStatus?.().then((r) => { if (alive) setP(r); }).catch(() => {}); };
    load();
    const timer = setInterval(load, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const mb = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
  let line: string;
  if (!p || p.mode === 'off') line = t('Not started yet (starts about 10 seconds after launch)');
  else if (p.state === 'unavailable') line = t('Unavailable: {reason}', { reason: p.error || '?' });
  else if (p.state === 'building' && p.firstBuild) line = t('Building in the background: {done} / {total} chats', { done: p.done, total: p.total });
  else line = t('Ready: {sessions} chats, {rows} messages ({mb} of transcripts)', { sessions: p.sessions, rows: p.rows, mb: mb(p.bytes) });
  const pct = p && p.state === 'building' && p.firstBuild && p.total > 0 ? Math.round((p.done / p.total) * 100) : null;
  return (
    <div className="settings-item">
      <label className="settings-label">{t('Content search index')}</label>
      <div className="settings-control" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 4 }}>
        <span className="settings-value" style={{ width: 'auto', textAlign: 'left' }}>{line}</span>
        {pct !== null && (
          <div className="search-index-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
      </div>
      <p className="settings-hint">
        {t('Used by “Content” search in the sidebar and by the sessions_search tool. Built on this computer from the chat transcripts (tool output: first 8 KB of each call; files and attachments are not indexed), stored in ~/.kirolex/index.db; not backed up or synced. It can be deleted at any time and is rebuilt automatically.')}
        {p?.lastBuildMs !== undefined ? ` ${t('Last full build took {s} s.', { s: (p.lastBuildMs / 1000).toFixed(1) })}` : ''}
      </p>
    </div>
  );
};
