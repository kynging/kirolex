/**
 * **预览栏修订模式的界面零件**（照 Word「审阅 → 修订」）—— PdfView（Word / PPT / PDF）和 PreviewChangeLayer（文本 / Markdown）共用：
 *   - `RevisionBar`：顶部条「累计 M 处改动（未定稿）· 本次 N 处 · ↑ ↓ · 接受 / 拒绝（并移到下一处）· 定稿 · 全部撤销 · 修订列表 · 显示模式 · 图例」；
 *   - `RevisionPanel`：审阅窗格，逐条列出每处改动（种类、页、原文 → 现文、来源、时间），按种类 / 来源筛选，「接受 / 拒绝所有显示的」；
 *   - `RevOldLabel`：常显的红色删除线原文小标签（超长截断，点开看全文 + 接受 / 拒绝）。
 * 数据都是同一份 `RevItem[]`（revisionModel.ts）—— 页上标记和列表不会对不上。
 */
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { historyWhen } from '../fileHistoryView';
import {
  filterChanges, nextTargetId, reviewRows, revisionSummary, sourceKey, truncateLabel,
  type RevDisplay, type RevBalloon, type RevFilter, type RevItem, type RevKind, type RevSource,
} from '../revisionModel';
import { getLegendCollapsed, setLegendCollapsed } from '../revisionClient';

export interface RevActions {
  accept: (items: RevItem[]) => void;
  reject: (items: RevItem[]) => void;
  finalize: () => void;
  rejectAll: () => void;
}

/** 来源说成人话：这条会话 / 别的会话 / 外部修改 / 不知道（+ 批注） */
export function sourceText(t: ReturnType<typeof useT>, s: RevSource, ownerSid?: string | null): string {
  const who = s.origin === 'external' ? t('External edit')
    : s.origin === 'kirolex' ? (!s.sessionId ? t('KiroLex (chat unknown)') : s.sessionId !== ownerSid ? t('Chat {id}', { id: s.sessionId.slice(0, 8) }) : t('This chat'))
      : t('Unknown source');
  return s.commentLabel ? `${who} · ${s.commentLabel}` : who;
}

const KIND_KEY: Record<RevKind, string> = { add: 'Insertion', del: 'Deletion', mod: 'Modification' };

export const RevisionBar: React.FC<{
  items: RevItem[];
  /** 逐处跳转此刻在第几处（从 0 起，-1 = 还没跳）/ 一共几处（含页级退回的整页） */
  pos: { i: number; n: number };
  /** ↑ ↓ 定位到的那一处（页级的整页没有） */
  current?: RevItem;
  go: (dir: 1 | -1) => void;
  /**
   * 「接受 / 拒绝并移到下一处」：把要去的那一处的 **id** 交给宿主（PdfView / PreviewChangeLayer）—— 宿主先定位过去，
   * 列表更新（这一处消失）之后再按 id 重新定位、展开它的原文；null = 没有下一处了。
   */
  focusId: (id: string | null) => void;
  /** 单处「拒绝」不可用的原因（没有打开这份文件的会话）；null = 可用 */
  rejectWhy?: string | null;
  actions: RevActions;
  /** 文件名（确认框里说） */
  name: string;
  held?: boolean;
  /** 页级退回的那几页（取不到文字）—— 也算「基准以来变过的页」 */
  fallbackPages?: number[];
  removedPages?: number;
  /** 页级退回的页里属于最近一次写入的有几页（也算「本次」） */
  recentPages?: number;
  /** 页级退回时整页删掉的页（落盘的 `gone:` 记录）—— 算进累计，定稿 / 全部撤销都按它可用 */
  gonePages?: number;
  display: RevDisplay;
  setDisplay: (m: RevDisplay) => void;
  balloon?: RevBalloon;
  setBalloon?: (b: RevBalloon) => void;
  panelOpen: boolean;
  togglePanel: () => void;
  /** 「全部撤销」不可用的原因（基准快照没留住）；null = 可用 */
  rejectAllWhy?: string | null;
  /** 接受过几处之后：全部撤销会连接受过的一起撤回（docx / pdf 只能写回快照） */
  acceptedBefore?: boolean;
  compare?: { when: string; close: () => void } | null;
  /** 这一处正在交给会话改回去 / 改不成的原因 */
  busyNote?: string | null;
  onHide: () => void;
  className?: string;
}> = ({ items, pos, current: cur, go, focusId, rejectWhy, actions, name, held, fallbackPages = [], removedPages = 0, recentPages = 0, gonePages = 0, display, setDisplay, balloon, setBalloon, panelOpen, togglePanel, rejectAllWhy, acceptedBefore, compare, busyNote, onHide, className }) => {
  const t = useT();
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [legendClosed, setLegendClosed] = useState(getLegendCollapsed);
  const sum = revisionSummary(items);
  const pages = [...new Set([...sum.pages, ...fallbackPages])].sort((a, b) => a - b);
  const total = sum.total + fallbackPages.length + gonePages;
  const readOnly = !!compare;
  const askFinalize = () => setConfirm({
    title: t('Finalize all changes?'),
    message: t('The current version of {name} becomes the new baseline. All {n} tracked changes are accepted and their marks are cleared. The pinned baseline snapshot is released (it stays in 🕘 History for the normal 30 days).', { name, n: total }),
    confirmLabel: t('Finalize'),
    onConfirm: actions.finalize,
  });
  const askRejectAll = () => setConfirm({
    title: t('Reject all changes?'),
    message: `${t('Overwrite {name} with the baseline version? All {n} tracked changes are undone (the current content is saved in 🕘 History first, so you can restore it).', { name, n: total })}${acceptedBefore ? `\n${t('Changes you accepted earlier are undone too, because the file is restored from the baseline snapshot.')}` : ''}`,
    confirmLabel: t('Reject all'),
    destructive: true,
    onConfirm: actions.rejectAll,
  });
  return (
    <div className={`pv-change-bar pv-rev-bar${className ? ` ${className}` : ''}`} role="status">
      {compare ? (
        <span className="pv-change-text">{t('Comparing with the version from {when}', { when: compare.when })}: {t('{n} differences', { n: sum.total })}</span>
      ) : (
        <span className="pv-change-text">{t('Tracked changes: {m} (not finalized)', { m: total })}</span>
      )}
      {!compare && <span className="pv-rev-recent">{t('This time: {n}', { n: sum.recent + recentPages })}</span>}
      {pages.length > 0 && <span className="pv-change-pos">{t('(page {pages})', { pages: pages.join('、') })}</span>}
      {pos.i >= 0 && pos.n > 1 && <span className="pv-change-pos">{pos.i + 1}/{pos.n}</span>}
      {removedPages > 0 && <span className="pv-change-held">{t('{n} pages fewer', { n: removedPages })}</span>}
      {held && <span className="pv-change-held">{t('You were reading, so the view did not jump')}</span>}
      <button type="button" className="pv-change-btn" title={t('Previous change (Alt+↑)')} onClick={() => go(-1)} disabled={!pos.n}>↑</button>
      <button type="button" className="pv-change-btn" title={t('Next change (Alt+↓)')} onClick={() => go(1)} disabled={!pos.n}>↓</button>
      {!readOnly && (
        <>
          <button type="button" className="pv-change-btn pv-rev-accept" disabled={!cur} title={t('Accept this change (keep it; only its mark goes away)')} onClick={() => cur && actions.accept([cur])}>✓ {t('Accept')}</button>
          <button type="button" className="pv-change-btn pv-rev-reject" disabled={!cur || !!rejectWhy} title={rejectWhy || t('Reject this change (change it back to the original)')} onClick={() => cur && actions.reject([cur])}>↶ {t('Reject')}</button>
          <button type="button" className="pv-change-btn" disabled={!cur} title={t('Accept and move to next')} onClick={() => { if (cur) { const next = nextTargetId(items.map((x) => x.id), cur.id); actions.accept([cur]); focusId(next); } }}>✓→</button>
          <button type="button" className="pv-change-btn" disabled={!cur || !!rejectWhy} title={rejectWhy || t('Reject and move to next')} onClick={() => { if (cur) { const next = nextTargetId(items.map((x) => x.id), cur.id); actions.reject([cur]); focusId(next); } }}>↶→</button>
          <button type="button" className="pv-change-btn pv-rev-final" disabled={!total} title={t('Accept all changes: the current version becomes the new baseline and all marks are cleared')} onClick={askFinalize}>{t('Finalize')}</button>
          <button type="button" className="pv-change-btn" disabled={!total || !!rejectAllWhy} title={rejectAllWhy || t('Reject all changes: overwrite the file with the baseline snapshot (the current content is kept in 🕘 History first)')} onClick={askRejectAll}>{t('Reject all')}</button>
        </>
      )}
      <button type="button" className={`pv-change-btn${panelOpen ? ' on' : ''}`} aria-pressed={panelOpen} title={t('List every change (type, page, original → new, source)')} onClick={togglePanel}>{t('Changes list')}</button>
      <select className="pv-rev-select" value={display} title={t('Display for review')} onChange={(e) => setDisplay(e.target.value as RevDisplay)}>
        <option value="all">{t('All markup')}</option>
        <option value="simple">{t('Simple markup')}</option>
        <option value="none">{t('No markup')}</option>
        <option value="original">{t('Original')}</option>
      </select>
      {balloon && setBalloon && display === 'all' && (
        <select className="pv-rev-select" value={balloon} title={t('Where to show the original text')} onChange={(e) => setBalloon(e.target.value as RevBalloon)}>
          <option value="margin">{t('Originals: in balloons')}</option>
          <option value="inline">{t('Originals: inline')}</option>
        </select>
      )}
      <button type="button" className="pv-change-btn pv-rev-legend-btn" aria-expanded={!legendClosed} title={t('Legend')}
        onClick={() => { const v = !legendClosed; setLegendClosed(v); setLegendCollapsed(v); }}>{legendClosed ? t('Legend ▸') : t('Legend ▾')}</button>
      {!legendClosed && (
        <span className="pv-rev-legend">
          <span className="pv-rev-legend-add">{t('Green = added / new text')}</span>
          <del className="pv-rev-legend-del">{t('Red strikethrough = original text')}</del>
        </span>
      )}
      {compare && <button type="button" className="pv-change-btn" onClick={compare.close}>{t('Close comparison')}</button>}
      {busyNote && <span className="pv-change-held pv-rev-note">{busyNote}</span>}
      <button type="button" className="pv-change-btn" title={t('Hide this bar (the marks stay)')} onClick={onHide}>✕</button>
      {/* 确认框挂到 body 上：顶部条在预览栏里，预览栏的层级会让折叠箭头压在框上 */}
      {createPortal(<ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />, document.body)}
    </div>
  );
};

/** 审阅窗格：和页上标记同一份数据（`reviewRows(items)`）；筛选后「接受 / 拒绝所有显示的」只动筛出来的 */
export const RevisionPanel: React.FC<{
  items: RevItem[];
  currentId?: string | null;
  ownerSid?: string | null;
  onJump: (id: string) => void;
  actions: RevActions;
  readOnly?: boolean;
  onClose: () => void;
}> = ({ items, currentId, ownerSid, onJump, actions, readOnly, onClose }) => {
  const t = useT();
  const [filter, setFilter] = useState<RevFilter>({});
  const shown = filterChanges(items, filter);
  const rows = reviewRows(shown);
  const sources = [...new Map(items.map((x) => [sourceKey(x.source), x.source])).entries()];
  const now = Date.now();
  const toggleKind = (k: RevKind) => setFilter((f) => {
    const has = f.kinds?.includes(k);
    const kinds = has ? (f.kinds || []).filter((x) => x !== k) : [...(f.kinds || []), k];
    return { ...f, kinds };
  });
  return (
    <aside className="pv-rev-panel" aria-label={t('Changes list')}>
      <div className="pv-rev-panel-head">
        <span className="pv-rev-panel-title">{t('Changes list')} · {shown.length}/{items.length}</span>
        <button type="button" className="pv-change-btn" title={t('Close')} onClick={onClose}>✕</button>
      </div>
      <div className="pv-rev-filters">
        {(['add', 'del', 'mod'] as RevKind[]).map((k) => (
          <button key={k} type="button" className={`pv-change-btn pv-rev-kind-${k}${filter.kinds?.includes(k) ? ' on' : ''}`} aria-pressed={!!filter.kinds?.includes(k)} onClick={() => toggleKind(k)}>{t(KIND_KEY[k])}</button>
        ))}
        <select className="pv-rev-select" value={filter.sources?.[0] || ''} onChange={(e) => setFilter((f) => ({ ...f, sources: e.target.value ? [e.target.value] : [] }))}>
          <option value="">{t('All sources')}</option>
          {sources.map(([k, s]) => <option key={k} value={k}>{sourceText(t, { ...s, commentLabel: undefined }, ownerSid)}</option>)}
        </select>
      </div>
      {!readOnly && (
        <div className="pv-rev-filters">
          <button type="button" className="pv-change-btn" disabled={!shown.length} onClick={() => actions.accept(shown)}>{t('Accept all shown')}</button>
          <button type="button" className="pv-change-btn" disabled={!shown.length} onClick={() => actions.reject(shown)}>{t('Reject all shown')}</button>
        </div>
      )}
      <ol className="pv-rev-rows">
        {!rows.length && <li className="workspace-hint">{t('No changes')}</li>}
        {rows.map((r, i) => (
          <li key={r.id} className={`pv-rev-row pv-rev-row-${r.kind}${r.recent ? ' recent' : ''}${r.id === currentId ? ' current' : ''}`}>
            <button type="button" className="pv-rev-row-main" onClick={() => onJump(r.id)}>
              <span className="pv-rev-row-kind">{t(KIND_KEY[r.kind])}</span>
              <span className="pv-rev-row-page">{t('page {n}', { n: r.page })}</span>
              <span className="pv-rev-row-text">
                {r.old && <del>{r.old}</del>}
                {r.old && r.new && ' → '}
                {r.new && <ins>{r.new}</ins>}
              </span>
              <span className="pv-rev-row-src">{sourceText(t, r.source, ownerSid)}{r.at ? ` · ${historyWhen(r.at, now)}` : ''}</span>
            </button>
            {!readOnly && (
              <span className="pv-rev-row-acts">
                <button type="button" className="pv-change-btn pv-rev-accept" title={t('Accept')} onClick={() => actions.accept([shown[i]])}>✓</button>
                <button type="button" className="pv-change-btn pv-rev-reject" title={t('Reject')} onClick={() => actions.reject([shown[i]])}>↶</button>
              </span>
            )}
          </li>
        ))}
      </ol>
    </aside>
  );
};

/**
 * **常显的原文标签**（删除 / 被替换的原文，红色删除线）：最多一行约 40 字，超出省略；点开（或逐处跳到它时 `open`）看全文 +
 * 接受 / 拒绝。整段删除写「删了一段：开头几个字…」。`compact` = 这一行挤不下，只画「原文 ▸」小按钮。
 */
export const RevOldLabel: React.FC<{
  item: RevItem;
  open: boolean;
  setOpen: (v: boolean) => void;
  actions?: RevActions | null;
  compact?: boolean;
  style?: React.CSSProperties;
  className?: string;
}> = ({ item, open, setOpen, actions, compact, style, className }) => {
  const t = useT();
  const para = item.whole && item.kind === 'del';
  const short = truncateLabel(item.old, para ? 12 : undefined);
  return (
    <span className={`pv-rev-label${item.recent ? ' recent' : ''}${open ? ' open' : ''}${className ? ` ${className}` : ''}`} style={style}
      onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
      title={item.kind === 'del' ? t('Deleted here: {text}', { text: item.old }) : t('Was: {text}', { text: item.old })}>
      {compact ? <span className="pv-rev-label-btn">{t('Original ▸')}</span>
        : para ? <span>{t('Deleted a paragraph:')} <del>{short.text}</del></span>
          : <del>{short.text}</del>}
      {open && (
        <span className="pv-rev-pop" onClick={(e) => e.stopPropagation()}>
          <span className="pv-del-head">{item.kind === 'del' ? t('Deleted text') : t('Original text')}</span>
          <del className="pv-rev-pop-old">{item.old}</del>
          {item.new && <ins className="pv-rev-pop-new">{item.new}</ins>}
          {actions && (
            <span className="pv-rev-pop-acts">
              <button type="button" className="pv-change-btn pv-rev-accept" onClick={() => { actions.accept([item]); setOpen(false); }}>✓ {t('Accept')}</button>
              <button type="button" className="pv-change-btn pv-rev-reject" onClick={() => { actions.reject([item]); setOpen(false); }}>↶ {t('Reject')}</button>
            </span>
          )}
        </span>
      )}
    </span>
  );
};

/** Alt+↑ / Alt+↓（Mac ⌥↑ / ⌥↓）：只在预览栏有焦点时生效 */
export function useRevisionKeys(host: () => HTMLElement | null, go: (dir: 1 | -1) => void, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      const panel = host()?.closest('.workspace-file-panel') || host();
      const active = document.activeElement;
      if (!panel || !active || !panel.contains(active)) return;
      e.preventDefault();
      go(e.key === 'ArrowUp' ? -1 : 1);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [host, go, on]);
}
