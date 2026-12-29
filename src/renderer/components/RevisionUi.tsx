/**
 * **预览栏修订模式的界面零件**（照 Word「审阅 → 修订」）—— PdfView（Word / PPT / PDF）和 PreviewChangeLayer（文本 / Markdown）共用：
 *   - `RevisionBar`：顶部条「累计 M 处改动（未定稿）· 本次 N 处 · ↑ ↓ · 接受 / 拒绝（并移到下一处）· 定稿 · 全部撤销 · 修订列表 · 显示模式 · 图例」；
 *   - `RevisionPanel`：审阅窗格，逐条列出每处改动（种类、页、原文 → 现文、来源、时间），按种类 / 来源筛选，「接受 / 拒绝所有显示的」；
 *   - `RevBalloon`：PPT / PDF 页面右侧批注列里的批注框「已删除：原文」（超长截断，点开看全文 + 接受 / 拒绝）；
 *   - `useRevHoverPop` / `RevFlowBars`：修订视图（文字流里的 del / ins）悬停时的「✓ 接受 / ↶ 拒绝」小浮层、左边距修订线。
 * 数据都是同一份 `RevItem[]`（revisionModel.ts）—— 页上标记和列表不会对不上。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { historyWhen } from '../fileHistoryView';
import {
  filterChanges, nextTargetId, reviewRows, revisionSummary, sourceKey, truncateLabel,
  type RevDisplay, type RevFilter, type RevItem, type RevKind, type RevSource,
} from '../revisionModel';
import { getLegendCollapsed, setLegendCollapsed } from '../revisionClient';
import { revAnchor } from '../revisionFlow';
import { isTerminalKeyEvent } from '../terminalKeys.ts';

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
  /** Word 类文件：页面视图（PDF 版式）/ 修订视图（可重排的流式视图，修订插进文字流）。不给 = 没有这个切换 */
  view?: { mode: 'page' | 'flow'; set: (m: 'page' | 'flow') => void; disabled?: boolean } | null;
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
}> = ({ items, pos, current: cur, go, focusId, rejectWhy, actions, name, held, fallbackPages = [], removedPages = 0, recentPages = 0, gonePages = 0, display, setDisplay, view, panelOpen, togglePanel, rejectAllWhy, acceptedBefore, compare, busyNote, onHide, className }) => {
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
  /*
    **「修订 | 最终效果」**（照 Word「审阅 → 显示以供审阅」）：修订 = 所有标记（简单标记也算修订这一边），最终效果 = 无标记；
    简单标记 / 原始版本在旁边的「▾」里（Word 的完整下拉）。最终效果下条上只留切换、「N 处修订已隐藏」和 ⋯（接受 / 拒绝不显示）。
  */
  const final = display === 'none';
  const review = display === 'all' || display === 'simple';
  const barRef = useRef<HTMLDivElement | null>(null);
  /* Alt+Shift+M（Mac ⌥⇧M）：修订 ↔ 最终效果。只在这个预览栏有焦点时生效（同 Alt+↑ / ↓） */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isToggleMarkupKey(e)) return;
      const bar = barRef.current;
      const panel = bar?.closest('.workspace-file-panel') || bar?.parentElement;
      const active = document.activeElement;
      if (!panel || !active || !panel.contains(active)) return;
      e.preventDefault();
      setDisplay(display === 'none' ? 'all' : 'none');
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [display, setDisplay]);
  /*
    **窄了不换行**：整条排一行；排不下（scrollWidth > clientWidth）就收起来 —— ↑ ↓ / 接受 / 拒绝留着，其余进「⋯」；
    记下平铺时要多宽，宽度又够了再平铺回去。
  */
  const [compact, setCompact] = useState(false);
  const fullW = useRef(0);
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const check = () => {
      if (!compact) {
        if (el.scrollWidth > el.clientWidth + 1) { fullW.current = el.scrollWidth; setCompact(true); }
      } else if (el.clientWidth >= fullW.current) setCompact(false);
    };
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  });
  const legendBtn = (
    <button key="legend" type="button" className="pv-change-btn pv-rev-legend-btn" aria-expanded={!legendClosed} title={t('Legend')}
      onClick={() => { const v = !legendClosed; setLegendClosed(v); setLegendCollapsed(v); }}>{legendClosed ? t('Legend ▸') : t('Legend ▾')}</button>
  );
  const legend = !legendClosed && (
    <span key="legend-body" className="pv-rev-legend">
      <del className="rev-del">{t('Deleted')}</del> <ins className="rev-ins">{t('Inserted')}</ins> | <span className="pv-rev-legend-bar" />{t('Change bar')}
    </span>
  );
  /* 宽度够时平铺、窄了 / 最终效果下进「⋯」的那几个 */
  const extras = (
    <>
      {!readOnly && !final && (
        <>
          <button type="button" className="pv-change-btn" disabled={!cur} title={t('Accept and move to next')} onClick={() => { if (cur) { const next = nextTargetId(items.map((x) => x.id), cur.id); actions.accept([cur]); focusId(next); } }}>✓→</button>
          <button type="button" className="pv-change-btn" disabled={!cur || !!rejectWhy} title={rejectWhy || t('Reject and move to next')} onClick={() => { if (cur) { const next = nextTargetId(items.map((x) => x.id), cur.id); actions.reject([cur]); focusId(next); } }}>↶→</button>
        </>
      )}
      {!readOnly && (
        <>
          <button type="button" className="pv-change-btn pv-rev-final" disabled={!total} title={t('Accept all changes: the current version becomes the new baseline and all marks are cleared')} onClick={askFinalize}>{t('Finalize')}</button>
          <button type="button" className="pv-change-btn" disabled={!total || !!rejectAllWhy} title={rejectAllWhy || t('Reject all changes: overwrite the file with the baseline snapshot (the current content is kept in 🕘 History first)')} onClick={askRejectAll}>{t('Reject all')}</button>
        </>
      )}
      <button type="button" className={`pv-change-btn${panelOpen ? ' on' : ''}`} aria-pressed={panelOpen} title={t('List every change (type, page, original → new, source)')} onClick={togglePanel}>{t('Changes list')}</button>
      {view && !final && (
        <select className="pv-rev-select" value={view.mode} disabled={view.disabled} title={t('Page view keeps the layout; revision view reflows the text and shows the changes in the text, like Word')}
          onChange={(e) => view.set(e.target.value as 'page' | 'flow')}>
          <option value="flow">{t('Revision view')}</option>
          <option value="page">{t('Page view')}</option>
        </select>
      )}
      {!final && legendBtn}
      {!final && legend}
      {compare && <button type="button" className="pv-change-btn" onClick={compare.close}>{t('Close comparison')}</button>}
    </>
  );
  /* 计数那一段：条上一份；收起来时「⋯」里第一行再放一份（窄到说明文字缩没了也看得到） */
  const info = final ? (
    <span className="pv-rev-info"><span className="pv-change-text">{t('{n} changes hidden', { n: total })}</span></span>
  ) : (
    <span className="pv-rev-info">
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
    </span>
  );
  const hideBtn = <button type="button" className="pv-change-btn" title={t('Hide this bar (the marks stay)')} onClick={onHide}>✕</button>;
  return (
    <div ref={barRef} className={`pv-change-bar pv-rev-bar${compact ? ' compact' : ''}${final ? ' final' : ''}${className ? ` ${className}` : ''}`} role="status">
      <span className="pv-rev-seg" role="group" aria-label={t('Display for review')}>
        <button type="button" className={`pv-rev-seg-btn${review ? ' on' : ''}`} aria-pressed={review} title={t('Show tracked changes (Alt+Shift+M / ⌥⇧M switches)')} onClick={() => setDisplay('all')}>{t('Markup')}</button>
        <button type="button" className={`pv-rev-seg-btn${final ? ' on' : ''}`} aria-pressed={final} title={t('Show the final version with no marks (Alt+Shift+M / ⌥⇧M switches)')} onClick={() => setDisplay('none')}>{t('Final')}</button>
      </span>
      {/* ▾：完整的显示方式（简单标记、原始版本也在这里） */}
      <select className="pv-rev-select pv-rev-modes" value={display} title={t('Display for review')} aria-label={t('Display for review')} onChange={(e) => setDisplay(e.target.value as RevDisplay)}>
        <option value="all">{t('All markup')}</option>
        <option value="simple">{t('Simple markup')}</option>
        <option value="none">{t('Final (no markup)')}</option>
        <option value="original">{t('Original')}</option>
      </select>
      {info}
      {!final && (
        <>
          <button type="button" className="pv-change-btn" title={t('Previous change (Alt+↑)')} onClick={() => go(-1)} disabled={!pos.n}>↑</button>
          <button type="button" className="pv-change-btn" title={t('Next change (Alt+↓)')} onClick={() => go(1)} disabled={!pos.n}>↓</button>
        </>
      )}
      {!readOnly && !final && (
        <>
          <button type="button" className="pv-change-btn pv-rev-accept" disabled={!cur} title={t('Accept this change (keep it; only its mark goes away)')} onClick={() => cur && actions.accept([cur])}>✓ {t('Accept')}</button>
          <button type="button" className="pv-change-btn pv-rev-reject" disabled={!cur || !!rejectWhy} title={rejectWhy || t('Reject this change (change it back to the original)')} onClick={() => cur && actions.reject([cur])}>↶ {t('Reject')}</button>
        </>
      )}
      {compact || final ? <RevBarMenu>{compact && !final && <span className="pv-rev-menu-info">{info}</span>}{extras}{final && hideBtn}</RevBarMenu> : extras}
      {busyNote && !final && <span className="pv-change-held pv-rev-note">{busyNote}</span>}
      {!final && hideBtn}
      {/* 确认框挂到 body 上：顶部条在预览栏里，预览栏的层级会让折叠箭头压在框上 */}
      {createPortal(<ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />, document.body)}
    </div>
  );
};

/** Alt+Shift+M（Mac ⌥⇧M，Option 会把 key 变成别的字，所以按 code 认） */
export function isToggleMarkupKey(e: Pick<KeyboardEvent, 'altKey' | 'shiftKey' | 'ctrlKey' | 'metaKey' | 'code'>): boolean {
  return e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyM';
}

/**
 * 修订条的「⋯」：收起来的按钮竖着列在一个浮层里。浮层挂到 body 上（修订条本身 overflow: hidden，挂在里面会被裁掉），
 * 按「⋯」的位置摆在它下面、右对齐；点了里面的按钮、点外面、按 Esc 都关上。
 */
const RevBarMenu: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const t = useT();
  const [at, setAt] = useState<{ top: number; right: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!at) return;
    const away = (e: Event) => {
      const n = e.target as Node | null;
      if (n && (popRef.current?.contains(n) || btnRef.current?.contains(n))) return;
      setAt(null);
    };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !isTerminalKeyEvent(e)) setAt(null); };
    document.addEventListener('pointerdown', away, true);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc); };
  }, [at]);
  const toggle = () => {
    if (at) { setAt(null); return; }
    const r = btnRef.current!.getBoundingClientRect();
    setAt({ top: r.bottom + 3, right: Math.max(4, window.innerWidth - r.right) });
  };
  return (
    <>
      <button ref={btnRef} type="button" className={`pv-change-btn pv-rev-more-btn${at ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={!!at} title={t('More actions')} onClick={toggle}>⋯</button>
      {at && createPortal(
        <div ref={popRef} className="pv-rev-menu" role="menu" style={{ top: at.top, right: at.right }}
          onClick={(e) => { if ((e.target as HTMLElement).closest('button')) setAt(null); }}>
          {children}
        </div>,
        document.body,
      )}
    </>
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
              {r.recent && <span className="pv-rev-row-new">{t('Latest')}</span>}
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
 * **页边批注框**（PPT / PDF 和 Word 的页面视图，照 Word「在批注框中显示修订」）：放在页面右侧的批注列里，绝不压在正文上。
 * 写「已删除：原文」（超长截断，点开看全文 + 接受 / 拒绝）；细虚线由调用方从正文里的删除点连过来。
 */
export const RevBalloon: React.FC<{
  item: RevItem;
  open: boolean;
  setOpen: (v: boolean) => void;
  actions?: RevActions | null;
  current?: boolean;
  style?: React.CSSProperties;
}> = ({ item, open, setOpen, actions, current, style }) => {
  const t = useT();
  const short = truncateLabel(item.old, 28);
  return (
    <span className={`pv-rev-balloon${item.recent ? ' recent' : ''}${current ? ' current' : ''}${open ? ' open' : ''}`} style={style}
      data-rev-id={item.id} onClick={(e) => { e.stopPropagation(); setOpen(!open); }} title={item.old}>
      <span className="pv-rev-balloon-head">{t('Deleted:')}</span> <span className="pv-rev-balloon-text">{short.text}</span>
      {open && (
        <span className="pv-rev-pop" onClick={(e) => e.stopPropagation()}>
          <del className="rev-del">{item.old}</del>
          {item.new && <ins className="rev-ins">{item.new}</ins>}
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

/**
 * **悬停 / 点中一处修订时的小浮层「✓ 接受 / ↶ 拒绝」**（照 Word 的右键菜单 / 悬停卡片）—— 修订视图（Word / 文本 / Markdown）里
 * 正文的 `<ins>` / `<del>` 上用：浮层挂到 body、贴在那几个字下面，不常驻（移开 300ms 后收起），不挡别的字。
 */
export function useRevHoverPop(container: () => HTMLElement | null, byId: Record<string, RevItem>, actions: RevActions | null): React.ReactNode {
  const t = useT();
  const [pop, setPop] = useState<{ id: string; x: number; y: number } | null>(null);
  const hideTimer = React.useRef<number | null>(null);
  const cancelHide = () => { if (hideTimer.current) { window.clearTimeout(hideTimer.current); hideTimer.current = null; } };
  const hideSoon = () => { cancelHide(); hideTimer.current = window.setTimeout(() => setPop(null), 300); };
  useEffect(() => {
    const el = container();
    if (!el || !actions) return;
    const target = (e: Event) => (e.target as HTMLElement | null)?.closest?.('ins.rev-ins[data-rev-id], del.rev-del[data-rev-id]') as HTMLElement | null;
    const show = (e: Event) => {
      const hit = target(e);
      if (!hit) return;
      cancelHide();
      const r = hit.getBoundingClientRect();
      setPop({ id: hit.dataset.revId!, x: Math.min(r.left, window.innerWidth - 200), y: r.bottom + 2 });
    };
    const out = (e: Event) => { if (target(e)) hideSoon(); };
    el.addEventListener('mouseover', show);
    el.addEventListener('click', show);
    el.addEventListener('mouseout', out);
    return () => { el.removeEventListener('mouseover', show); el.removeEventListener('click', show); el.removeEventListener('mouseout', out); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [container, actions]);
  const it = pop ? byId[pop.id] : undefined;
  if (!pop || !it || !actions) return null;
  return createPortal(
    <span className="pv-rev-hover" style={{ left: pop.x, top: pop.y }} onMouseEnter={cancelHide} onMouseLeave={hideSoon}>
      <button type="button" className="pv-change-btn pv-rev-accept" onClick={() => { actions.accept([it]); setPop(null); }}>✓ {t('Accept')}</button>
      <button type="button" className="pv-change-btn pv-rev-reject" onClick={() => { actions.reject([it]); setPop(null); }}>↶ {t('Reject')}</button>
    </span>,
    document.body,
  );
}

/** 修订线（左边距的细竖线）：按块量出来的位置；最近一次写入的加粗；点它跳到这一处（简单标记下展开这一段的修订） */
export interface RevBar { id: string; /** 这条线代表的几处（同一块里的几处；简单标记下藏着的整段删除和它后面那一段共用一条） */ ids: string[]; top: number; height: number; recent: boolean; /** 横向位置（不给 = 样式表里的固定位置）：Word 修订视图放在纸张的左边距里 */ left?: number }
export const RevFlowBars: React.FC<{ bars: RevBar[]; onBar: (id: string, ids: string[]) => void }> = ({ bars, onBar }) => {
  const t = useT();
  return (
    <div className="rev-flow-bars" aria-hidden="false">
      {bars.map((b) => (
        <button key={b.id} type="button" className={`rev-bar${b.recent ? ' recent' : ''}`} data-rev-bar={b.id}
          style={{ top: b.top, height: Math.max(8, b.height), ...(b.left !== undefined ? { left: b.left } : {}) }} title={t('Changed here (click to go to it)')} onClick={() => onBar(b.id, b.ids)} />
      ))}
    </div>
  );
};

/**
 * 修订线：每一块一条（同一块里几处只画一条，有「最近一次」的那块加粗）；位置相对 `host`。
 * 按块**看得见的位置**量（revAnchor）：简单标记下整段删除的块是 display:none（0×0、在顶上），线画在它后面那一段旁边、和那一段共用一条。
 */
export function barsFromPlaced(placed: Array<{ id: string; block: Element | null }>, host: Element, recent: (id: string) => boolean): RevBar[] {
  const top0 = host.getBoundingClientRect().top;
  const byBlock = new Map<Element, RevBar>();
  for (const p of placed) {
    if (!p.block) continue;
    const at = revAnchor(p.block, host);
    const r = at.getBoundingClientRect();
    /* 借后面那一段的位置时只画一小截（删除的地方在那一段的上沿），不顺着整段 / 整张表画下去 */
    const height = at === p.block ? r.height : Math.min(r.height, 16);
    const cur = byBlock.get(at);
    if (cur) { cur.ids.push(p.id); cur.height = Math.max(cur.height, height); if (recent(p.id)) cur.recent = true; continue; }
    byBlock.set(at, { id: p.id, ids: [p.id], top: r.top - top0, height, recent: recent(p.id) });
  }
  return [...byBlock.values()];
}

/** 简单标记：点修订线展开 / 收起它代表的那几块（藏着的整段删除和后面那一段一起） */
export function toggleRevBlocks(blocks: Map<string, Element>, ids: string[]): void {
  const els = [...new Set(ids.map((id) => blocks.get(id)).filter((x): x is Element => !!x))];
  const open = !els.every((el) => el.classList.contains('rev-open'));
  for (const el of els) el.classList.toggle('rev-open', open);
}

/** 跳到一处时那几个字短暂闪一下底色（不留描边） */
export function flashRevision(host: Element | null, id: string): void {
  if (!host) return;
  const els = Array.from(host.querySelectorAll(`[data-rev-id="${CSS.escape(id)}"]`));
  for (const el of els) {
    el.classList.remove('rev-flash');
    void (el as HTMLElement).offsetWidth;
    el.classList.add('rev-flash');
    window.setTimeout(() => el.classList.remove('rev-flash'), 1400);
  }
}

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
