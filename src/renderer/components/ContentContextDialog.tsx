/**
 * 「搜内容」的上下文查看：命中那条前后的几条消息（主进程 `search:context`，按整份记录读）。
 *
 * 用在聊天里定位不了的命中 —— 主要是 `/clear` 之前的消息：它们在索引里、搜得到，但聊天视图和发给模型的历史都刻意不含它们
 * （清空的语义不能因为搜索而变）。所以不往聊天里塞，而是在这里只读地给你看：命中的那条滚到中间、高亮，词也标出来。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useLang, useT } from '../hooks/useLang';
import { displayTitle } from '../i18n';
import { snippetParts, type SearchContextReply } from '../contentSearch';

/** 正文里把查询词标出来（大小写不敏感；toLowerCase 改了长度就不标） */
function markTerms(text: string, terms: string[]): Array<{ text: string; mark: boolean }> {
  const lower = text.toLowerCase();
  if (lower.length !== text.length || !terms.length) return [{ text, mark: false }];
  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    let at = lower.indexOf(term);
    while (at >= 0) { ranges.push([at, at + term.length]); at = lower.indexOf(term, at + term.length); }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([r[0], r[1]]);
  }
  return snippetParts(text, merged);
}

export const ContentContextDialog: React.FC<{
  sessionId: string;
  messageId: string;
  anchorId: string;
  query: string;
  onClose: () => void;
}> = ({ sessionId, messageId, anchorId, query, onClose }) => {
  const t = useT();
  const lang = useLang();
  const [reply, setReply] = useState<SearchContextReply | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const hitRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    window.kiroApi.searchContext?.(sessionId, messageId, anchorId)
      .then((r) => { if (alive) setReply(r); })
      .catch((e: any) => { if (alive) setReply({ ok: false, error: String(e?.message || e) }); });
    return () => { alive = false; };
  }, [sessionId, messageId, anchorId]);
  /* 命中的那条滚到列表中间（只写这个列表的 scrollTop） */
  useLayoutEffect(() => {
    const list = listRef.current;
    const hit = hitRef.current;
    if (!list || !hit) return;
    list.scrollTop += hit.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientHeight / 3;
  }, [reply]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  /* 和主进程 searchIndex.parseQuery 同一个切法：空白切词、小写、去重 */
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean).map((w) => w.toLowerCase()))];
  const when = (ts: number) => new Date(ts).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  const roleLabel = (role: string) => (role === 'user' ? t('You') : role === 'kirolex' ? 'KiroLex' : t('Assistant'));
  const hitMsg = reply?.ok && reply.messages && reply.at !== undefined ? reply.messages[reply.at] : undefined;
  const beforeClear = !!(hitMsg && reply?.clearedAt && hitMsg.ts <= reply.clearedAt);

  return (
    <>
      <div className="overlay" onClick={onClose} />
      <div className="content-context-dialog" role="dialog" aria-label={t('Search result in context')}>
        <div className="content-context-head">
          <span className="content-context-title">{displayTitle(lang, reply?.title) || t('Chat')}</span>
          <button className="settings-close" onClick={onClose} aria-label={t('Close')}>✕</button>
        </div>
        {beforeClear && (
          <div className="content-context-note">
            {t('These messages are from before /clear in this chat: the model no longer remembers them, and the chat hides them by default. Shown here read-only.')}
          </div>
        )}
        <div className="content-context-list" ref={listRef}>
          {!reply && <div className="content-search-status">{t('Loading…')}</div>}
          {reply && !reply.ok && (
            <div className="content-search-status">
              {reply.error === 'message-not-found' ? t('This message is no longer in the chat (it may have been rolled back).') : t('Could not open it: {reason}', { reason: reply.error || '?' })}
            </div>
          )}
          {reply?.ok && reply.messages?.map((m, i) => (
            <div
              key={`${m.id}:${i}`}
              ref={i === reply.at ? hitRef : undefined}
              className={`content-context-msg role-${m.role}${i === reply.at ? ' search-reveal-flash' : ''}`}
            >
              <div className="content-search-meta">
                <span className={`content-search-role role-${m.role}`}>{roleLabel(m.role)}</span>
                <span className="content-search-time">{when(m.ts)}</span>
                {reply.clearedAt && m.ts <= reply.clearedAt ? <span className="content-search-tag">{t('Before /clear')}</span> : null}
              </div>
              {m.content && (
                <div className="content-context-text">
                  {markTerms(m.content, terms).map((p, k) => (p.mark ? <mark key={k}>{p.text}</mark> : <React.Fragment key={k}>{p.text}</React.Fragment>))}
                </div>
              )}
              {m.tools.map((c, k) => (
                <div className="content-context-tool" key={k}>
                  🔧 {markTerms(c, terms).map((p, j) => (p.mark ? <mark key={j}>{p.text}</mark> : <React.Fragment key={j}>{p.text}</React.Fragment>))}
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </>
  );
};
