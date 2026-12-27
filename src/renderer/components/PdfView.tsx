import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import { uiGet, uiSet } from '../uiStore';
import { useT } from '../hooks/useLang';
import { pdfPageNeedsDraw, type PdfPageDrawn } from '../pdfPageDraw';
import { PrintBaseline, printAllPages, pagePairs, changedPages, removedBasePages, shouldAutoJump, stepIndex } from '../previewChanges';
import { commentColumn, commentPopOpen, extractPageItems, groupLines, layoutCommentColumn, revisionDraw, revisionMarks, type FlatLine, type PdfLine, type PdfTextItem, type RevMark } from '../pdfTextDiff';
import {
  attributeChanges, diffRevisions, relocateIndex, gonePageCount, displayAfterSettle, displayPlan, revisionBarShown, BASE_MAX_BYTES,
  type RevBase, type RevDisplay, type RevItem,
} from '../revisionModel';
import {
  acceptRevisions, compareFor, finalizeRevision, getDisplay, rejectAllRevisions, setDisplay as saveDisplay,
  noteDocText, stopCompare, syncRevision, useRevisionVersion, type RevisionRecord,
} from '../revisionClient';
import { RevBalloon, RevisionBar, RevisionPanel, flashRevision, useRevisionKeys, type RevActions } from './RevisionUi';
import { RevisionFlowView, type FlowQuote } from './RevisionFlow';
import { flowSelection, locateText, revAnchor } from '../revisionFlow';
import { historyWhen } from '../fileHistoryView';
import { pageTextOfItems, type QuoteKind } from '../pdfQuote';
import { quoteBadgeSpot } from '../quoteFloat';
import { usePreviewZoom } from '../previewZoomContext';
import { signalPreviewJump, signalPreviewReady } from '../zoomAnchor';
// eslint-disable-next-line import/no-unresolved
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

/*
  worker 走 `?url`：Vite 把它当资源发出来，dev 和打包后都是同一个写法。
  不设的话 pdf.js 会去猜一个路径，在 Electron 里猜不到 —— 而它的报错是"setting up fake worker"，
  看着像警告，实际是整份文档都不会解析。设一次就够，放模块级。
*/
(pdfjs as any).GlobalWorkerOptions.workerSrc = workerUrl;

/** 一页上要画的修订（PdfView 算好交下来）：标记、每处改动、显示模式、批注列怎么分、当前 / 展开的那一处、操作 */
interface PageRev {
  marks: RevMark[];
  items: Record<string, RevItem>;
  display: RevDisplay;
  /** 页面右侧的批注列（`commentColumn`）：none / column（批注框）/ bubbles（折成页边小气泡） */
  col: { mode: 'none' | 'column' | 'bubbles'; colW: number };
  current: string | null;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  actions: RevActions | null;
  /** 简单标记下点修订栏：切到所有标记并定位到那一处 */
  onBar: (id: string) => void;
}

/** 批注框多高（px，一行截断的原文） */
const BALLOON_H = 22;

/**
 * **页上的修订标记**（PPT / PDF，以及 Word 的页面视图；照 Word「在批注框中显示修订」）—— 叠在页 canvas 上的一层（不动 canvas 本身），
 * 标记是占页宽 / 页高的比例（`revisionMarks`），**没有任何盖住正文的东西**：
 *   - 新增 / 改后的文字：只画一条修订色细下划线（canvas 上的字改不了颜色）—— 不要底色、不要框；最近一次写入的下划线加粗；
 *   - 删除 / 被替换的原文：正文里删除点只画一根细竖插入符（真实 x 位置）；原文写进**页面右侧批注列**里的批注框「已删除：…」，
 *     细虚线从删除点连过去；批注框按 y 往下摞、互不重叠，一列放不下时最后一格是「还有 N 处 ▸」（`layoutCommentColumn`）；
 *   - 页面窄到放不下批注列（`commentColumn` 的 bubbles）：折成页边小气泡「◂ 数字」，点开列出这一页的每一处；
 *   - 简单标记：只在改过的行左边画修订线，点它切到所有标记并定位；无标记 / 原始版本：什么都不画。
 * 标记本身不接鼠标（下面的文字层要能选字写批注），只有批注框 / 气泡 / 修订线能点。
 */
const PdfMarksLayer: React.FC<{ rev: PageRev; pageW: number; pageH: number }> = ({ rev, pageW, pageH }) => {
  const t = useT();
  const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
  /* 这一种显示模式下画什么（`revisionDraw`：所有标记 / 简单标记的修订栏 / 无标记、原始版本什么都不画） */
  const draw = revisionDraw(rev.display, rev.marks, (id) => !!rev.items[id]?.old);
  if (draw.bars.length) {
    return (
      <div className="pv-pdf-marks">
        {draw.bars.map((b) => (
          <button key={b.id} type="button" className={`pv-rev-change-bar${rev.items[b.id]?.recent ? ' recent' : ''}`} data-rev-id={b.id}
            title={t('Changed here (click to show all markup)')} aria-label={t('Changed here (click to show all markup)')}
            style={{ top: pct(b.y0), height: pct(b.y1 - b.y0) }} onClick={(e) => { e.stopPropagation(); rev.onBar(b.id); }} />
        ))}
      </div>
    );
  }
  if (!draw.marks.length) return null;
  /* 批注框：删除点的真实位置（像素） */
  const labels = draw.labels.map((m) => ({ id: m.id, x: m.label!.x * pageW, y: (m.label!.y + Math.max(m.h, 0.008) / 2) * pageH }));
  /* 批注列：放得下全摆（互不重叠）；放不下最后一格是「还有 N 处 ▸」（layoutCommentColumn） */
  const colLay = rev.col.mode === 'column' ? layoutCommentColumn(labels, { pageW, pageH, colW: rev.col.colW, h: BALLOON_H }) : { boxes: [], more: null };
  const boxes = colLay.boxes;
  /* 页边小气泡 / 「还有 N 处」：点开，或者逐处跳转 / 审阅窗格跳到了里面的某一处 → 自动展开（commentPopOpen） */
  const bubbleKey = `page-bubble:${labels[0]?.id}`;
  const bubbleOpen = commentPopOpen(rev.openId, bubbleKey, labels.map((l) => l.id));
  const setBubbleOpen = (v: boolean) => rev.setOpenId(v ? bubbleKey : null);
  const moreKey = `page-more:${labels[0]?.id}`;
  const moreOpen = !!colLay.more && commentPopOpen(rev.openId, moreKey, colLay.more.ids);
  /** 列出几处（原文 + 现文 + 接受 / 拒绝）；跳到的那一处高亮并滚进视野 */
  const listPop = (ids: string[], extra: string) => (
    <span className={`pv-rev-pop ${extra}`} onClick={(e) => e.stopPropagation()}>
      {ids.map((id) => {
        const it = rev.items[id];
        const hit = id === rev.openId || id === rev.current;
        return (
          <span key={id} className={`pv-rev-pop-row${hit ? ' current' : ''}`} data-rev-row={id}
            ref={hit ? (el) => { const box = el?.parentElement; if (el && box) box.scrollTop = Math.max(0, el.offsetTop - box.clientHeight / 3); } : undefined}>
            <span className="pv-rev-balloon-head">{t('Deleted:')}</span> <del className="rev-del">{it.old}</del>
            {it.new && <ins className="rev-ins">{it.new}</ins>}
            {rev.actions && (
              <span className="pv-rev-pop-acts">
                <button type="button" className="pv-change-btn pv-rev-accept" onClick={() => rev.actions!.accept([it])}>✓ {t('Accept')}</button>
                <button type="button" className="pv-change-btn pv-rev-reject" onClick={() => rev.actions!.reject([it])}>↶ {t('Reject')}</button>
              </span>
            )}
          </span>
        );
      })}
    </span>
  );
  return (
    <div className="pv-pdf-marks">
      {draw.marks.map((m, i) => {
        const it = rev.items[m.id];
        if (!it) return null;
        const caret = m.kind === 'del' || m.kind === 'delblock';
        const style: React.CSSProperties = caret
          ? { left: pct(m.x), top: m.kind === 'delblock' ? `calc(${pct(m.y)} - 7px)` : pct(m.y), height: m.kind === 'delblock' ? 14 : pct(m.h) }
          : { left: pct(m.x), top: pct(m.y), width: pct(m.w), height: pct(m.h) };
        const cls = `pv-pdf-mark ${caret ? 'pv-rev-caret' : 'pv-rev-under'}${it.recent ? ' recent' : ''}`;
        return <div key={`${m.id}:${i}`} className={cls} style={style} data-rev-id={m.id} />;
      })}
      {boxes.length > 0 && (
        <svg className="pv-rev-links" width={pageW + rev.col.colW} height={pageH} aria-hidden="true">
          {boxes.map((b) => <line key={b.id} x1={b.line.x1} y1={b.line.y1} x2={b.line.x2} y2={b.line.y2} />)}
        </svg>
      )}
      {boxes.map((b) => (
        <RevBalloon key={`b:${b.id}`} item={rev.items[b.id]} open={rev.openId === b.id} setOpen={(v: boolean) => rev.setOpenId(v ? b.id : null)}
          actions={rev.actions} current={rev.current === b.id} style={{ left: b.left, top: b.top, width: b.width }} />
      ))}
      {colLay.more && (
        <span className={`pv-rev-balloon pv-rev-more${moreOpen ? ' open' : ''}`} style={{ left: colLay.more.left, top: colLay.more.top, width: colLay.more.width }}
          onClick={(e) => { e.stopPropagation(); rev.setOpenId(moreOpen ? null : moreKey); }}>
          {t('{n} more ▸', { n: colLay.more.ids.length })}
          {moreOpen && listPop(colLay.more.ids, 'pv-rev-more-pop')}
        </span>
      )}
      {rev.col.mode === 'bubbles' && labels.length > 0 && (
        <span className={`pv-rev-bubble${bubbleOpen ? ' open' : ''}`} style={{ left: pageW + 1, top: Math.max(0, labels[0].y - 9) }}
          onClick={(e) => { e.stopPropagation(); setBubbleOpen(!bubbleOpen); }} title={t('{n} deletions on this page', { n: labels.length })}>
          ◂ {labels.length}
          {bubbleOpen && listPop(labels.map((l) => l.id), 'pv-rev-bubble-pop')}
        </span>
      )}
    </div>
  );
};

/** 修订模式要的东西（ReviewPane 给）：哪条会话的哪份文件、单处拒绝怎么做、原始版本怎么画、比较版本那一版的 PDF */
export interface PdfRevisionApi {
  sessionId?: string;
  path: string;
  /** 文件名（确认框里说） */
  name: string;
  /** Word / PPT / PDF 单处「拒绝」：交给打开这份文件的会话精确改回（走 Word 实时改的同一个队列）。没有 = 不能单处拒绝（`rejectWhy`） */
  reject?: (items: RevItem[]) => void;
  rejectWhy?: string;
  /** 拒绝那一处正在改 / 没改成的原因 */
  note?: string | null;
  /** 原始版本：只读渲染钉住的基准快照 */
  /** `version` = 钉住的那份基准快照是哪一版（定稿换了基准就重新加载） */
  renderOriginal?: (version?: string) => React.ReactNode;
  /** 「🕘 历史 → 与当前比较」：那一版的 PDF 字节 */
  loadVersionPdf?: (id: string) => Promise<Uint8Array | null>;
  /** Word 类文件：当前版本的 docx 字节（修订视图用 docx-preview 渲染成可重排的流式视图）。不给 = 没有修订视图 */
  loadDocx?: () => Promise<Uint8Array | null>;
}

/** 页上的一条批注高亮：哪一条（键）、哪一种、这一页文字里的 [start, end)。 */
export interface QuoteHl {
  key: string; kind: QuoteKind; start: number; end: number; title?: string; active?: boolean;
  /** 别的那几条：高亮末尾的小状态标记，悬停 / 点开看原文、意见、操作（`QuoteBadge`） */
  badge?: QuoteBadgeSpec;
}
/** 状态标记长什么样：哪种状态、标记上的字、悬停的说明、展开的浮层。 */
export interface QuoteBadgeSpec { tone: 'mark' | 'queued' | 'running' | 'done' | 'fail'; icon: string; label: string; pop: React.ReactNode }
/** 不挂在高亮上的标记（改好了、原文已经变了的那条 —— 按它最后在页上的位置钉着，见 `quoteSpot`）。 */
export interface QuotePin { key: string; x: number; y: number; badge: QuoteBadgeSpec }
/** 选中的那一段：第几页、这一页文字里的 [start, end)、这一页的文字（同 `pageTextOfItems` 的口径）、选区在屏幕上的位置。 */
export interface QuoteSelection {
  page: number; start: number; end: number; text: string;
  rect: { left: number; top: number; right: number; bottom: number };
}
export interface QuoteLayerApi {
  marksFor: (page: number) => QuoteHl[];
  /** 这一页上钉着的状态标记（不跟着某段高亮的那种） */
  pinsFor?: (page: number) => QuotePin[];
  onSelect: (sel: QuoteSelection | null) => void;
  /** `src` = 这些文字取自哪一份 PDF 字节（上层只认当前那一份 —— 重新转换期间旧那份取完的文字不算） */
  onTexts: (texts: string[], src: Uint8Array) => void;
  /**
   * 正在写的那个选区框（💬 / ＋ / ✎）的落脚处：滚动容器里一个**不随页 / 修订视图重画**的空层（第 21 轮）。挂上时给一次、卸掉时给 null；
   * 上层用 portal 把框渲染进去（`OpenBoxLayer`）—— 文档重载、页文字清空再取回、切到修订视图，框都还是同一个节点。
   */
  onOpenLayer?: (el: HTMLElement | null) => void;
}

/**
 * 文字层里的"叶子"：文字节点（它的字）和 `<br>`（一个换行）—— 按文档顺序。拼起来就是这一页的文字，
 * 和 `pageTextOfItems`（文字项照抄、`hasEOL` 处换行）同一个口径：pdf.js 的文字层正是一项一个 span、`hasEOL` 一个 br。
 */
function layerLeaves(root: HTMLElement): Array<{ node: Node; len: number }> {
  const out: Array<{ node: Node; len: number }> = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === Node.TEXT_NODE) out.push({ node: n, len: (n as Text).data.length });
    else if ((n as Element).tagName === 'BR') out.push({ node: n, len: 1 });
  }
  return out;
}
/** DOM 里的一个点（选区的一头）→ 这一页文字里的偏移。 */
function offsetIn(leaves: Array<{ node: Node; len: number }>, node: Node, offset: number): number {
  let acc = 0;
  for (const leaf of leaves) {
    if (leaf.node === node) return acc + Math.min(offset, leaf.len);
    const r = document.createRange();
    r.selectNode(leaf.node);
    if (r.comparePoint(node, offset) < 0) return acc;   // 这个点在这片叶子之前
    acc += leaf.len;
  }
  return acc;
}
/** 选区两头都在 `root` 里同一页的文字层上就给出那一段，否则 null。 */
function selectionInLayer(root: HTMLElement | null): QuoteSelection | null {
  const sel = window.getSelection();
  if (!root || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const layerOf = (n: Node) => ((n.nodeType === Node.TEXT_NODE ? n.parentElement : n) as Element | null)?.closest('.textLayer[data-quote-page]') as HTMLElement | null;
  const a = layerOf(range.startContainer);
  const b = layerOf(range.endContainer);
  if (!a || a !== b || !root.contains(a)) return null;
  const leaves = layerLeaves(a);
  const start = offsetIn(leaves, range.startContainer, range.startOffset);
  const end = offsetIn(leaves, range.endContainer, range.endOffset);
  if (end <= start) return null;
  const text = leaves.map((l) => (l.node.nodeType === Node.TEXT_NODE ? (l.node as Text).data : '\n')).join('');
  if (!text.slice(start, end).trim()) return null;
  const r = range.getBoundingClientRect();
  return { page: Number(a.dataset.quotePage), start, end, text, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
}
/**
 * **修订视图（Word 流式）里选中了一段字** → 和页面视图同一个形状的选区（第几页、那一页文字里的 [start, end)、那一页的文字、屏幕位置）：
 * 只算当前版本的字（插进去的被删原文不算），按选中的字 + 前后上下文在整份文档每页的文字里找回（`locateText`）。找不到给 null。
 */
function flowQuoteSelection(root: HTMLElement | null, texts: string[] | null): QuoteSelection | null {
  const box = root?.querySelector('.kx-docx-host');
  const sel = window.getSelection();
  if (!box || !texts || !sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const picked = flowSelection(box, range);
  if (!picked) return null;
  const loc = locateText(texts, picked.text, picked.before, picked.after);
  if (!loc) return null;
  const r = range.getBoundingClientRect();
  return { page: loc.page, start: loc.start, end: loc.end, text: texts[loc.page - 1], rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom } };
}

/** 一段 [start, end) 在文字层上占的那几块（占文字层宽高的比例）。 */
function quoteRects(root: HTMLElement, start: number, end: number): Array<{ x: number; y: number; w: number; h: number }> {
  const box = root.getBoundingClientRect();
  if (!box.width || !box.height) return [];
  const out: Array<{ x: number; y: number; w: number; h: number }> = [];
  let acc = 0;
  for (const leaf of layerLeaves(root)) {
    const from = acc;
    acc += leaf.len;
    if (leaf.node.nodeType !== Node.TEXT_NODE || acc <= start || from >= end) continue;
    const r = document.createRange();
    r.setStart(leaf.node, Math.max(0, start - from));
    r.setEnd(leaf.node, Math.min(leaf.len, end - from));
    for (const c of Array.from(r.getClientRects())) {
      if (c.width < 0.5 || c.height < 0.5) continue;
      out.push({ x: (c.left - box.left) / box.width, y: (c.top - box.top) / box.height, w: c.width / box.width, h: c.height / box.height });
    }
  }
  return out;
}

/**
 * 每条标记**最后一次在页上量到的位置**（高亮末尾，占页宽高的比例）—— 改好之后原文多半变了、在新文档里找不到了，
 * 「已改好」那个标记就钉在这里一会儿（ReviewPane 的 `pinsFor`）。模块级：页重画、pane 换了也还在。
 */
const lastQuoteSpot = new Map<string, { page: number; x: number; y: number }>();
export function quoteSpot(key: string): { page: number; x: number; y: number } | undefined {
  return lastQuoteSpot.get(key);
}

/** 修订视图（Word 流式）里的批注状态标记：接在那段字后面（行内），悬停或点一下展开同样的小浮层 */
const QuoteInlineBadge: React.FC<{ spec: QuoteBadgeSpec }> = ({ spec }) => {
  const [open, setOpen] = useState(false);
  return (
    <span className={`rev-quote-status pv-quote-status-${spec.tone}${open ? ' open' : ''}`}>
      <button type="button" className="pv-quote-badge nopan nodrag" title={spec.label} aria-label={spec.label} aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}>{spec.icon}</button>
      <span className="pv-quote-pop">{spec.pop}</span>
    </span>
  );
};

/** 高亮末尾的小状态标记：悬停或点一下展开小浮层（原文、意见、操作按钮）。靠右的那几个浮层往左开，不出这一页。 */
const QuoteBadge: React.FC<{ x: number; y: number; spec: QuoteBadgeSpec }> = ({ x, y, spec }) => {
  const [open, setOpen] = useState(false);
  const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
  return (
    <div
      className={`pv-quote-status pv-quote-status-${spec.tone}${open ? ' open' : ''}${x > 0.55 ? ' flip' : ''}`}
      style={{ left: pct(x), top: pct(y) }}
    >
      <button type="button" className="pv-quote-badge nopan nodrag" title={spec.label} aria-label={spec.label} aria-expanded={open}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}>{spec.icon}</button>
      <div className="pv-quote-pop">{spec.pop}</div>
    </div>
  );
};

/**
 * **文字层**（pdf.js `TextLayer`）—— 透明的字叠在 canvas 上，和它对齐，能用鼠标选。位置是占页宽高的百分比、字号跟着
 * `--scale-factor`，所以页画多大都对得上（预览栏缩放：`scale` 是此刻排版的比例、跟手改 `--scale-factor`；
 * `renderScale` 是停下来之后的比例，按它重排一次 —— 只在这一页看得见（`active`）时）。下面一层画批注高亮（💬 黄底、✕ 红色删除线、＋ 绿色插入符）：
 * 按这一页文字里的偏移在文字层的 DOM 上量出那几块。文字层出不来（扫描件、出错）只是不能选字，页照样看。
 */
const PdfTextLayer: React.FC<{
  doc: any; index: number; scale: number; renderScale: number; active: boolean; marks: QuoteHl[]; pins?: QuotePin[];
}> = ({ doc, index, scale, renderScale, active, marks, pins }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  /** 此刻排版的比例（重排时先把 --scale-factor 设成它） */
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  /** 上一次按哪份 doc、哪个比例排的（一样就不重排；看不见的页先不重排，滚回来再排） */
  const renderedRef = useRef<{ doc: any; scale: number } | null>(null);
  /** 文字层第几次排好（排好之后才量得出高亮的位置） */
  const [gen, setGen] = useState(0);
  const [rects, setRects] = useState<Array<{ key: string; kind: QuoteKind; active?: boolean; title?: string; boxes: Array<{ x: number; y: number; w: number; h: number }> }>>([]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !(renderScale > 0)) return;
    const done = renderedRef.current;
    if (done && done.doc === doc && done.scale === renderScale) return;
    /* 看不见的页先不重排（缩放时只重画看得见及相邻的页）—— 字号跟着 --scale-factor 照样对得上，滚回来再排 */
    if (done && done.doc === doc && !active) return;
    let cancelled = false;
    let layer: any = null;
    void (async () => {
      try {
        const page = await doc.getPage(index);
        if (cancelled) return;
        const tc = await page.getTextContent();
        if (cancelled) return;
        el.replaceChildren();
        el.style.setProperty('--scale-factor', String(scaleRef.current));
        /* 按停下来之后的比例排（--scale-factor 是此刻排版的比例，跟手改，见下面） */
        const scale = renderScale;
        layer = new (pdfjs as any).TextLayer({ textContentSource: tc, container: el, viewport: page.getViewport({ scale }) });
        await layer.render();
        if (cancelled) return;
        renderedRef.current = { doc, scale: renderScale };
        setGen((g) => g + 1);
      } catch { /* 出不来就是不能选字 */ }
    })();
    return () => { cancelled = true; try { layer?.cancel?.(); } catch {} };
  }, [doc, index, renderScale, active]);
  /*
    排版比例变了（预览栏缩放、栏宽变了）：**当场**改 --scale-factor —— 文字层的位置是百分比、字号按它乘，跟着就对齐了。
    高清重排等停下来（`renderScale`）。
  */
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.setProperty('--scale-factor', String(scale));
  }, [scale]);
  /* 标记变了 / 文字层重排了才重新量（标记数组每次渲染都是新的，按内容比） */
  const sig = marks.map((m) => `${m.key}:${m.kind}:${m.start}:${m.end}:${m.active ? 1 : 0}`).join('|');
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !gen) { setRects([]); return; }
    const next = marks.map((m) => ({ key: m.key, kind: m.kind, active: m.active, title: m.title, boxes: quoteRects(el, m.start, m.end) }));
    for (const r of next) { const spot = quoteBadgeSpot(r.boxes); if (spot) lastQuoteSpot.set(r.key, { page: index, ...spot }); }
    setRects(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gen, sig]);
  const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
  return (
    <>
      <div className="pv-quote-marks" aria-hidden="true">
        {rects.flatMap((r) => r.boxes.map((b, i) => (
          <div
            key={`${r.key}:${i}`}
            className={`pv-quote pv-quote-${r.kind}${r.active ? ' active' : ''}`}
            data-quote-key={i === 0 ? r.key : undefined}
            style={{ left: pct(b.x), top: pct(b.y), width: pct(b.w), height: pct(b.h) }}
          />
        )))}
        {/* ＋：插入符画在这段最后一个字后面 */}
        {rects.filter((r) => r.kind === 'insert' && r.boxes.length).map((r) => {
          const b = r.boxes[r.boxes.length - 1];
          return <div key={`${r.key}:caret`} className={`pv-quote-caret${r.active ? ' active' : ''}`} style={{ left: pct(b.x + b.w), top: pct(b.y), height: pct(b.h) }} />;
        })}
      </div>
      <div className="textLayer" ref={ref} data-quote-page={index} />
      {/* 状态标记压在文字层上面；这一层本身不接鼠标，只有它们接（正在写的那个框不在这里，见 `onOpenLayer`） */}
      <div className="pv-quote-floats">
        {rects.map((r) => {
          const m = marks.find((x) => x.key === r.key);
          if (!m || !r.boxes.length) return null;
          const spot = m.badge ? quoteBadgeSpot(r.boxes) : null;
          return spot && m.badge ? <QuoteBadge key={`${r.key}:badge`} x={spot.x} y={spot.y} spec={m.badge} /> : null;
        })}
        {(pins || []).map((p) => <QuoteBadge key={`${p.key}:pin`} x={p.x} y={p.y} spec={p.badge} />)}
      </div>
    </>
  );
};


/** 一页 —— 自己画自己，进视口才画。 */
const PdfPage: React.FC<{
  doc: any;
  index: number;
  /** CSS 宽度（不含 dpr）。变了就重画 —— canvas 是位图，拉伸会糊。 */
  width: number;
  /** 这一页上的修订（累计改动；没有 = 不叠标记层） */
  rev?: PageRev;
  /** 叠文字层（能选字）+ 这一页的批注高亮 —— 不给就没有文字层（PPT 那侧照旧） */
  quoteMarks?: QuoteHl[];
  quotePins?: QuotePin[];
}> = ({ doc, index, width: fitWidth, rev, quoteMarks, quotePins }) => {
  /*
    **预览栏缩放**（`previewZoom.ts`）：`width` 收的是「适合宽度」；排版宽度 = 比例 × 它（跟手），
    canvas 按**停下来之后**的比例画（`drawWidth`，乘 dpr）—— 放大后照样清晰，不是把旧位图 CSS 拉伸。
  */
  const zoom = usePreviewZoom();
  const width = Math.round(fitWidth * zoom.z);
  const drawWidth = Math.round(fitWidth * zoom.draw);
  const t = useT();
  const ref = useRef<HTMLCanvasElement | null>(null);
  /** 这一页 scale = 1 时多宽（文字层按 CSS 宽度 / 它 换算） */
  const [baseW, setBaseW] = useState(0);
  /** 这一页按哪个 doc、多宽画过（换了 doc 或宽度变了要重画；null = 还没画）。判据见 `pdfPageNeedsDraw` */
  const drawnAt = useRef<PdfPageDrawn | null>(null);
  const [near, setNear] = useState(false);
  /** 进过视口（文字层从这时起一直挂着，滚走了也不拆 —— 选区、批注高亮不闪） */
  const [seen, setSeen] = useState(false);
  useEffect(() => { if (near) setSeen(true); }, [near]);
  /**
   * 占位用的长宽比 —— **必须先有它**。
   *
   * 没有的话还没画的页高度都是 0，于是整份文档一开始只有几百像素高：滚动条几乎不存在，
   * 往下滚一点它又忽然变长，位置乱跳。所以先按页面比例把高度占住，画完 canvas 再接管。
   * 默认 16:9 —— deck 基本都是这个比例，猜错了也只是第一帧。
   */
  const [ratio, setRatio] = useState(0.5625);
  /**
   * 这一页画坏了的原因。
   *
   * 原来是 `catch {}` 静默吞掉 ——「后面好像渲染失败了」就查不下去：一片空白，而空白和"还没画到"
   * 长得一模一样。一页失败不该带崩整份文档，但**必须说出来**。
   */
  const [pageWhy, setPageWhy] = useState<string | null>(null);
  /*
    **这一页有了真实高度**（量出了页面比例）、或者宽度变了（预览栏拉宽 / 缩放）：发就绪事件，App 按阅读位置的锚点重新定位
    （前面的页量出真实高度，目标页就挪了）。
  */
  const boxRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => { if (baseW > 0) signalPreviewReady(boxRef.current); }, [baseW, ratio, width]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const page = await doc.getPage(index);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        setRatio(base.height / base.width);
        setBaseW(base.width);
      } catch { /* 量不到就用默认比例，不影响别的页 */ }
    })();
    return () => { cancelled = true; };
  }, [doc, index]);

  /*
    进视口（或快进了）才画 —— 一份上百页的 PDF 不该在打开那一刻把主线程占满。**离开了也记下来**：预览栏缩放时只重画
    看得见及相邻的页（`rootMargin` 两屏），滚远了的那几页等滚回来再按新的宽度画。
  */
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => { setNear(entries.some((e) => e.isIntersecting)); },
      /* 提前两屏开始画，滚到的时候通常已经画好了 */
      { rootMargin: '200% 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    /* 按停下来之后的宽度画 —— 这一段里的 width 就是它 */
    const width = drawWidth;
    if (!near) return;
    if (!pdfPageNeedsDraw(drawnAt.current, doc, width)) return;
    const canvas = ref.current;
    if (!canvas) return;
    let cancelled = false;
    let task: any = null;
    void (async () => {
      try {
        setPageWhy(null);
        const page = await doc.getPage(index);
        if (cancelled) return;
        /* 乘 dpr 是为了在 Retina 上不糊；封到 2 —— 再高只是多花内存，看不出差别 */
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const base = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: (drawWidth / base.width) * dpr });
        /*
          先画到离屏 canvas，画完才一次换上去：给页面 canvas 设 width/height 会当场清空它，
          重画（换了 doc / 宽度）的那段时间就是一块白。这样旧画面一直留着，直到新的画好。
        */
        const off = document.createElement('canvas');
        off.width = Math.floor(viewport.width);
        off.height = Math.floor(viewport.height);
        const offCtx = off.getContext('2d');
        if (!offCtx) return;
        task = page.render({ canvasContext: offCtx, viewport });
        await task.promise;
        if (cancelled) return;
        canvas.width = off.width;
        canvas.height = off.height;
        canvas.getContext('2d')?.drawImage(off, 0, 0);
        drawnAt.current = { doc, width };
      } catch (err: any) {
        /* 单页失败不该带崩整份文档 —— 那一页说明原因，其余照常 */
        const msg = String(err?.message || err);
        /* 取消是我们自己干的（换宽度/切走），不是错误 —— 报出来只会是噪音 */
        if (!cancelled && !/cancel/i.test(msg)) setPageWhy(msg.slice(0, 160));
      }
    })();
    return () => { cancelled = true; try { task?.cancel?.(); } catch {} };
  }, [doc, index, drawWidth, near]);

  return (
    <>
      {/* canvas 外面包一层定位用的盒子：页内改动的标记叠在它上面（`PdfMarksLayer`） */}
      <div className="pv-pdf-box" ref={boxRef}>
        <canvas
          ref={ref}
          className="rv-pdf-page"
          /* CSS 尺寸按比例给：画之前用来占位，画完之后保证不被拉伸变形 */
          style={{ width: `${width || 240}px`, height: `${Math.round((width || 240) * ratio)}px` }}
        />
        {quoteMarks && seen && baseW > 0 && width > 0 && (
          <PdfTextLayer doc={doc} index={index} scale={width / baseW} renderScale={drawWidth / baseW} active={near} marks={quoteMarks} pins={quotePins} />
        )}
        {rev && rev.marks.length > 0 && <PdfMarksLayer rev={rev} pageW={width || 240} pageH={Math.round((width || 240) * ratio)} />}
      </div>
      {pageWhy && (
        <p className="rv-pdf-page-why">{t('Couldn\'t render page {index}: {why}', { index, why: pageWhy })}</p>
      )}
    </>
  );
};

/** 备注栏宽度存在哪 —— 存进 ui-state，下次打开还是你调好的那个。 */
const DECK_SIDE_W_KEY = 'kirolex-deck-side-w';
/** 备注栏最窄多少 —— 再窄就读不了六百字的讲稿，那这一栏就白占地方。 */
const SIDE_MIN = 200;
/** 页那一栏最窄多少 —— 再窄幻灯片就看不出内容，而那是这个界面的主角。 */
const CELL_MIN = 260;

/**
 * 一份 PDF，**我们自己画** —— 每页一张 canvas。
 *
 * ## 为什么不用 `<iframe src="blob:…">`
 *
 * 那条路是把 PDF 交给 Chromium 自带的查看器，看着最省事（滚动、缩放、选字、Cmd+F 全都白拿），
 * 实测在 Electron 里它是**一个空框**：iframe 装好了（量到 472×835）、里面的 `<embed>` 也建出来了、
 * blob 读得到（`fetch` 回 1,092,827 字节的 `application/pdf`），**什么都没画**，控制台一个字不报。
 *
 * 原因是 `webPreferences.plugins` 在 Electron 里默认 `false`，而那个查看器就是个 plugin。打开它能修，
 * 但那意味着这个功能挂在一个**主进程开关**上：改它要重启，而且从界面上看不出来是它坏了 ——
 * 前后为它误诊了两次（先怀疑 `file://` 拦截，再怀疑两栏布局）。
 *
 * 自己画换来的还有一件更要紧的事：**每一页都是一个我们能往里放东西的行**（见 `sideFor`）。
 * 让掉的是那个查看器的工具条 —— 缩放和搜索我们暂时没有。
 *
 * ## 顺带去掉一个依赖
 *
 * 页数原来靠 PyMuPDF（`import fitz`）数，拿不到就没有逐页评论。pdf.js 打开文档就有 `numPages`。
 */
/** 指纹小图多宽（CSS 像素）—— 够看出版面 / 字变没变，画起来又快 */
const PRINT_WIDTH = 96;
/** 每画这么多页歇一下，把主线程让给滚动和看得见的页 —— 长文档的每一页都比，只是分批在后台算 */
const PRINT_BATCH = 20;

/**
 * 一页的文字项（pdf.js `getTextContent`，换到 scale = 1 的页面坐标，y 向下）+ 这一页多大。取不到（扫描件出错、页没了）给 null。
 */
let measureCanvas: CanvasRenderingContext2D | null | undefined;
function measureCtx(): CanvasRenderingContext2D | null {
  if (measureCanvas === undefined) {
    try { measureCanvas = document.createElement('canvas').getContext('2d'); } catch { measureCanvas = null; }
  }
  return measureCanvas;
}
/**
 * 一页的文字项 + 这一页多大。取不到（扫描件出错、页没了）给 null；**文字项太多**给 `tooMany` —— 在 getTextContent 之后、
 * 任何坐标换算 / 拆字 / 量字形宽度之前就退回（`extractPageItems`），允许处理的页分批转换、批间让出主线程。
 */
async function pageTextOf(doc: any, n: number): Promise<{ items: PdfTextItem[]; width: number; height: number } | { tooMany: true } | null> {
  try {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const Util = (pdfjs as any).Util;
    const styles = tc?.styles || {};
    /* 每个字的字形宽度（用这一项字体的 family 在 canvas 上量）—— 标「改了哪几个字」时框落在那几个字上，不按平分偏开 */
    const ctx = measureCtx();
    const widths = new Map<string, number>();   // 「字体|字」→ 宽度：同一页同一字体的字只量一次
    const res = await extractPageItems(tc?.items || [], {
      transform: (m) => Util.transform(vp.transform, m),
      measure: (font, str) => {
        if (!ctx) return null;
        const family = (font && styles[font]?.fontFamily) || 'sans-serif';
        ctx.font = `100px ${family}`;
        return Array.from(str).map((ch) => {
          const k = `${family}|${ch}`;
          let w = widths.get(k);
          if (w === undefined) { w = ctx.measureText(ch).width; widths.set(k, w); }
          return w;
        });
      },
      pause: () => new Promise((resolve) => setTimeout(resolve, 0)),
    });
    if (res.tooMany) return { tooMany: true };
    return { items: res.items, width: vp.width, height: vp.height };
  } catch { return null; }
}

/** 当前这一版整份文档的文字层（修订模式比对用）：所有页的行连起来 + 每行在第几页、每页多大、哪几页取不到字 */
interface DocText {
  flat: FlatLine[];
  doc: RevBase;
  size: Record<number, { width: number; height: number }>;
  /** 每页的行（量右边距用） */
  byPage: Record<number, PdfLine[]>;
  /** 取不到文字（出错 / 一页超过 5000 项）的页、没有文字（扫描件 / 纯图）的页 —— 这几页退回页级 */
  opaque: number[];
  /** 文字层太大（> 5MB）或整份都取不到：不存文字层基准，退回页级（原因进日志） */
  baseWhy?: string;
}

/**
 * **整份文档每页的文字 → 一行一个字符串**（`groupLines`，和逐字标注同一套）。分批取、每几页歇一下（`pageTextOf` 本身对
 * 单页超过 `MAX_PAGE_ITEMS` 的页在拆字之前就退回）；`stop()` 为真（换了文档 / 卸了）就放弃。
 */
async function documentText(doc: any, stop: () => boolean): Promise<DocText | null> {
  const flat: FlatLine[] = [];
  const size: DocText['size'] = {};
  const byPage: DocText['byPage'] = {};
  const opaque: number[] = [];
  const n = Number(doc?.numPages) || 0;
  for (let p = 1; p <= n; p += 1) {
    if (stop()) return null;
    const r = await pageTextOf(doc, p);
    if (stop()) return null;
    if (!r || 'tooMany' in r || !r.items.length) { opaque.push(p); }
    else {
      size[p] = { width: r.width, height: r.height };
      byPage[p] = groupLines(r.items);
      for (const line of byPage[p]) flat.push({ page: p, line });
    }
    if (p % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const doc0: RevBase = { lines: flat.map((l) => l.line.text), pageOf: flat.map((l) => l.page) };
  const bytes = JSON.stringify(doc0).length;
  const baseWhy = !flat.length ? 'no-text' : bytes > BASE_MAX_BYTES ? 'too-large' : undefined;
  return { flat, doc: doc0, size, byPage, opaque, ...(baseWhy ? { baseWhy } : {}) };
}

/**
 * **每一页的指纹** —— 文件被改过之后标出「变了的页」用（PPT / PDF 做不到逐字定位）。
 * 每页画一张很小的图，对像素算个哈希（低 3 位抹掉，抗一点抗锯齿的噪声）。同一台机器上同一份 PDF 画出来是一样的，
 * 所以指纹一样 = 这一页看起来没变。**所有页都算**（`printAllPages` 分批、批间让出主线程）；`stop()` 为真就放弃（换了文档）。
 */
async function pagePrints(doc: any, stop: () => boolean): Promise<string[] | null> {
  /* 先让看得见的那几页画完 —— 指纹是后台活，不跟它们抢 */
  await new Promise((resolve) => setTimeout(resolve, 1200));
  return printAllPages(Number(doc?.numPages) || 0, async (i) => {
    try {
      const page = await doc.getPage(i);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: PRINT_WIDTH / Math.max(1, base.width) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.ceil(viewport.width));
      canvas.height = Math.max(1, Math.ceil(viewport.height));
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return `?${i}`;
      await page.render({ canvasContext: ctx, viewport }).promise;
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let h = 0x811c9dc5;
      for (let k = 0; k < data.length; k += 1) { h ^= data[k] >> 3; h = Math.imul(h, 16777619); }
      try { page.cleanup?.(); } catch { /* 释放不了也不影响结果 */ }
      return `${canvas.width}x${canvas.height}:${(h >>> 0).toString(16)}`;
    } catch {
      return `?${i}`;   // 这一页画不出来：当成"看不出变没变"，两边都是这个值就不标
    }
  }, { batch: PRINT_BATCH, pause: () => new Promise((resolve) => setTimeout(resolve, 30)), stop });
}

export const PdfView: React.FC<{
  /** PDF 字节。传数组而不是路径：渲染层拿不到 `file://`（跨 scheme 被拦），字节是主进程给的。 */
  bytes: Uint8Array;
  /** 文档打开后报告页数 —— 逐页评论用它，不必再靠 PyMuPDF。 */
  onPages?: (pages: number) => void;
  /**
   * 摆在这一页**旁边**的东西（备注、💬、✕）。
   *
   * 「note 和页应该是同步的，而不能分开 scroll」—— 所以不是两个各自滚的栏，而是**一个滚动容器、
   * 每行是"这一页 + 这一页的备注"**。对齐是结构给的，不需要 JS 联动 —— 联动一定会漂，
   * 因为备注高度和页高度根本不相等，滚动比例对不上。
   */
  sideFor?: (page: number) => React.ReactNode;
  /**
   * 叠在**这一页上**的东西 —— 通常是"这一页已经有意见了"那个标记。
   *
   * 「已经确认的意见至少要在图上显示一个按钮啊」：意见确认之后收进旁边那一格里，页面本身
   * 一点痕迹都没有 —— 往下翻十四页，哪几页提过意见全靠记。所以标记要在图上。
   */
  overlayFor?: (page: number) => React.ReactNode;
  /**
   * 挂在**这一页正下方**的东西（在页和它的边栏之间那一格里）。
   *
   * 「ppt comment 的在 ppt 下面，note comment 的在 note 下面，不要乱搞」：对**版面**提的意见属于这一页，
   * 所以它的入口要在页底下；对**备注**提的意见在备注底下（那在 `sideFor` 里）。
   * 两个都塞进右边那一格的话，位置就不再说明"这条意见是对什么说的"—— 而位置本来是这里最强的线索。
   */
  belowFor?: (page: number) => React.ReactNode;
  /**
   * **能选字、能对一句话提意见**（Word / PDF，2026-12-24）—— 每页叠一层 pdf.js 文字层；选中一段报给上层
   * （上层出浮动工具条），上层给的批注画在页上；整份文档每页的文字取一遍交上去（按原文找回每条意见在哪）。
   * 不给就没有文字层 —— PPT 那侧的行为一点不变。
   */
  quoteLayer?: QuoteLayerApi;
  /**
   * **修订模式**（照 Word「审阅 → 修订」，2026-12-24）—— 给了就以基准版本为起点累计标出全部改动（不只是上一次写入的），
   * 逐处接受 / 拒绝、定稿、显示模式、审阅窗格（revisionModel.ts / revisionClient.ts）。不给（「🕘 历史」/ 原始版本那种只读预览）就不标。
   */
  revision?: PdfRevisionApi;
  /**
   * 有框开着、正在写（第 21 轮）：页面视图 / 修订视图**不自动切换**（文档重载后出现了第一处改动，平时会自动切到修订视图 ——
   * 那会把页底下的页级 💬 / ＋ 框、讲稿框整个卸掉）。用户自己点切换照常；框关上之后再按改动多少自动选。
   */
  editing?: boolean;
  /** 每加一要求回到页面视图一次（「改成对这一页的意见」：页级的框在页底下，修订视图里没有） */
  pageViewSeq?: number;
  /**
   * 这一页上有框开着（页底下的页级 💬 / ＋、讲稿那一格的框，第 21 轮）：文档重载后**页数变少、这一页没了**，这一行也留着 ——
   * 页的位置换成一行「这一页已经没有了」，页底下 / 讲稿那一格原样不动，正在写的框还是同一个节点、字和位置都在。框关上之后这一行才去掉。
   */
  keepPage?: number;
}> = ({ bytes, onPages, sideFor, overlayFor, belowFor, quoteLayer, revision, editing, pageViewSeq, keepPage }) => {
  const t = useT();
  /** 预览栏缩放（`previewZoom.ts`）：页宽 = 比例 × 适合宽度；`draw` 是停下来之后的比例（按它重画高清） */
  const zoom = usePreviewZoom();
  /** 文字层的回调放 ref 里 —— 上层每次渲染给一个新对象，不能拿它当 effect 的依赖 */
  const quoteRef = useRef(quoteLayer);
  quoteRef.current = quoteLayer;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const quoteOn = !!quoteLayer;
  const openLayerRef = useRef<HTMLDivElement | null>(null);
  /**
   * 用户正在预览里的框里输入法组字（第 21 轮）：组字事件从框里冒泡上来（框 portal 在 pv-open-layer 里，DOM 上就在这里面）。
   * 这期间不让版面上方多出东西（顶部条第一次出现会把整个滚动容器往下推，正在拼字的框跟着在屏幕上动）。
   */
  const [composingIn, setComposingIn] = useState(false);
  const composingRef = useRef(false);
  const composeWaitersRef = useRef<Array<() => void>>([]);
  /** 第几次修订重算（等组字结束的那几次里只换上最新的那一次） */
  const recomputeGenRef = useRef(0);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const on = () => { composingRef.current = true; setComposingIn(true); };
    const off = () => {
      composingRef.current = false;
      setComposingIn(false);
      for (const w of composeWaitersRef.current.splice(0)) w();
    };
    root.addEventListener('compositionstart', on, true);
    root.addEventListener('compositionend', off, true);
    return () => { root.removeEventListener('compositionstart', on, true); root.removeEventListener('compositionend', off, true); };
  }, []);
  /**
   * 组字中就等到组字结束（没在组字马上过）—— 换上新解析好的文档、修订重算这几步**真正动版面**的时候用：
   * ReviewPane 取字节之前等过一次，但解析 / 取文字 / 算修订都要一会儿，用户可能在这中间开始组字。
   */
  const afterComposing = () => (composingRef.current ? new Promise<void>((resolve) => { composeWaitersRef.current.push(resolve); }) : Promise.resolve());
  useEffect(() => {
    if (!quoteOn) return;
    quoteRef.current?.onOpenLayer?.(openLayerRef.current);
    return () => { quoteRef.current?.onOpenLayer?.(null); };
  }, [quoteOn]);
  /** 此刻显示的那份文档是从哪一份字节解析出来的（换文档时旧那份还留着显示，见下面） */
  const docSrcRef = useRef<Uint8Array | null>(null);
  /**
   * 备注那一栏多宽 —— **中间那条可以左右拖** ——「中间加一个可以左右调整大小的拉拽功能」。
   *
   * 它原来是 `clamp(240px, 34%, 460px)`：一个猜的比例。而这两栏的合适比例取决于你在干什么 ——
   * 对着图挑版面时想把页放大，逐字审讲稿时想把备注拉宽（那份 deck 每页六百字），
   * 而这两件事在同一次审阅里来回切。
   *
   * 宽度是**整列共用**的（一行一个把手，拖哪一行都改同一个值）—— 每页各自宽度不同的话，
   * 滚动时两栏边界会来回跳。存进 ui-state，下次打开还是你调好的那个宽度。
   */
  const [sideW, setSideW] = useState<number | null>(() => {
    const saved = Number(uiGet(DECK_SIDE_W_KEY));
    return Number.isFinite(saved) && saved >= SIDE_MIN ? saved : null;
  });
  const dragRef = useRef<{ x: number; w: number } | null>(null);
  /**
   * 起手拖 —— **move / up 挂在 `window` 上**，不是把手上。
   *
   * 挂在把手上的话，鼠标一旦离开这条 6px 的窄条（拖快一点必然离开）就收不到事件了 ——
   * 那种"拖一下就断"是这类控件最常见的坏法。
   */
  const startDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();                                  // 别让它冒到"点开大图"上
    const row = (e.currentTarget as HTMLElement).closest('.rv-pdf-row');
    const side = row?.querySelector('.rv-pdf-side') as HTMLElement | null;
    const startW = side ? side.getBoundingClientRect().width : (sideW || 340);
    dragRef.current = { x: e.clientX, w: startW };
    const onMove = (ev: MouseEvent) => {
      const d = dragRef.current;
      if (!d) return;
      /* 往左拖 = 备注变宽：把手在备注左边，方向要跟手 */
      const rowW = row ? row.getBoundingClientRect().width : 0;
      /* 两头都夹住：备注读得了、页也看得出内容（`SIDE_MIN` / `CELL_MIN`） */
      const max = Math.max(SIDE_MIN, rowW - CELL_MIN);
      const next = Math.min(max, Math.max(SIDE_MIN, d.w - (ev.clientX - d.x)));
      setSideW(next);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.classList.remove('rv-col-resizing');
      /* 松手才落盘 —— 拖动过程里写十几次 ui-state 是白花的磁盘 */
      const d = dragRef.current;
      dragRef.current = null;
      if (d) setSideW((w) => { if (w) uiSet(DECK_SIDE_W_KEY, String(Math.round(w))); return w; });
    };
    /* 拖动时全局改光标、禁选中 —— 不然拖过页面时会把幻灯片上的字选起来 */
    document.body.classList.add('rv-col-resizing');
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [doc, setDoc] = useState<any>(null);
  const [pages, setPages] = useState(0);
  const [why, setWhy] = useState<string | null>(null);
  /** 当前这份文档每一页的指纹（`pagePrints`）—— 下一份进来时和它比：一页都没变就不重算累计改动 */
  const baselineRef = useRef(new PrintBaseline());
  /** 修订模式的回调放 ref 里（上层每次渲染给一个新对象） */
  const revRef = useRef(revision);
  revRef.current = revision;
  const revOn = !!revision;
  /**
   * **基准 → 当前的全部改动**（revisionModel.ts）—— 这里只是**按盘上那份记录算出来的视图**：每一版新内容进来，不是拿这一版的差别
   * 去顶掉前面的，而是和基准整份比一遍（`syncRevision`，基准 / 每处改动的来源都在 `~/.kirolex/revisions/`）；切会话、重新挂载、
   * 重启 KiroLex 后照样按盘上的记录算回同一份列表。`fallback` = 取不到文字的那几页里基准以来变过的（页级）；
   * `compare` = 「🕘 历史 → 与当前比较」的临时基准（只读，不改钉住的基准）。
   */
  const [revView, setRevView] = useState<{
    items: RevItem[]; fallback: number[]; removed: number; pageLevel: boolean; record: RevisionRecord | null; compare?: { when: string };
  } | null>(null);
  /** 顶部条开着（✕ 只收起它，不清标记；下一次写入落地时再打开） */
  const [barOpen, setBarOpen] = useState(true);
  /** 新一次写入落地时用户正在看 / 选字 / 写字，没自动跳过去 */
  const [held, setHeld] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  /** 展开着全文的那一处原文标签（逐处跳到删除 / 修改处时自动展开） */
  const [openId, setOpenId] = useState<string | null>(null);
  const [display, setDisplayState] = useState<RevDisplay>(() => (revision ? getDisplay(revision.sessionId, revision.path) : 'all'));
  /* 显示模式按（会话, 文件）记住：换了会话 / 文件就读那一份的 */
  useEffect(() => { if (revision) setDisplayState(getDisplay(revision.sessionId, revision.path)); }, [revision?.sessionId, revision?.path]); // eslint-disable-line react-hooks/exhaustive-deps
  /** Word 类文件：用户选的视图（null = 自动：有未定稿修订就修订视图，否则页面视图）；修订视图渲染不了时的原因 */
  /** 用户自己选的视图（顶部条上切的；null = 按改动多少自动选） */
  const [viewChoice, setViewPref] = useState<'page' | 'flow' | null>(null);
  useEffect(() => { if (pageViewSeq) setViewPref('page'); }, [pageViewSeq]);
  /** 整份文档每一页的文字（和文字层同一个口径）—— 修订视图里选字时按它找回位置 */
  const quoteTextsRef = useRef<string[] | null>(null);
  /** 修订视图此刻开着没有（选区回调里读） */
  const flowActiveRef = useRef(false);
  const [flowWhy, setFlowWhy] = useState<string | null>(null);
  /** 拒绝所有修订没成的原因 / 单处拒绝不可用时的说明 */
  const [revNote, setRevNote] = useState<string | null>(null);
  /** 新一次写入落地（记录的写入序号往前走了）—— 自动跳到本次第一处 */
  const [jumpGen, setJumpGen] = useState(0);
  const [changeIdx, setChangeIdx] = useState(-1);
  /** 当前这一版的文字层 + 页指纹（比对、接受、定稿都对着它） */
  const curRef = useRef<(DocText & { prints: string[] }) | null>(null);
  /** 上一次算出来时记录的写入序号（null = 这次挂载还没算过：从盘上恢复不算「新写入」，不自动跳） */
  const lastSeqRef = useRef<number | null>(null);
  /** 正在显示的那份文档 —— 换上新的一份之后再销毁它（换的期间旧那份还在显示） */
  const shownDocRef = useRef<any>(null);
  /** 第几次换文档（比较结果回来时只认最新的那次） */
  const loadSeqRef = useRef(0);
  /** 用户最近一次在页列表里动手（滚轮 / 按下 / 按键 / 触摸）的时间 —— 刚动过就不自动跳 */
  const lastInputRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; try { shownDocRef.current?.destroy?.(); } catch {} shownDocRef.current = null; };
  }, []);
  /** 盘上的记录变了（接受 / 定稿 / 别处改了）、偏好变了、开始 / 结束比较 —— 重新算一遍 */
  const revVersion = useRevisionVersion();
  /**
   * **按盘上的记录重新算**：比较版本时拿那一版当临时基准（不落盘、不改钉住的基准）；否则 `syncRevision` ——
   * 第一次打开时这一版就是基准，之后和基准整份比、按签名接上来源，内容变了就算一次新写入（新出现的改动是「本次」）。
   */
  const recompute = useCallback(async () => {
    const api = revRef.current;
    const cur = curRef.current;
    if (!api || !cur) return;
    /* 这一次算到最后要换上之前：用户在组字就等组字结束（第 21 轮），等完还得是最新的那一次、还是这一份文档才换上 */
    const gen = ++recomputeGenRef.current;
    const stillMine = () => mountedRef.current && curRef.current === cur && gen === recomputeGenRef.current;
    const cmp = compareFor(api.sessionId, api.path);
    if (cmp && api.loadVersionPdf) {
      const other = await (async () => {
        const b = await api.loadVersionPdf!(cmp.id);
        if (!b) return null;
        const od = await (pdfjs as any).getDocument({ data: b.slice() }).promise;
        try { return await documentText(od, () => !mountedRef.current); } finally { try { od.destroy?.(); } catch {} }
      })().catch(() => null);
      if (!mountedRef.current || curRef.current !== cur) return;
      if (other) {
        await afterComposing();
        if (!stillMine()) return;
        const { items } = attributeChanges([], diffRevisions(other.doc, cur.doc), null);
        setRevView({ items, fallback: [], removed: 0, pageLevel: false, record: null, compare: { when: historyWhen(cmp.at, Date.now()) } });
        setBarOpen(true);
        return;
      }
      setRevNote(t('Could not load that version for comparison'));
    }
    /*
      页级：取不到文字的页里（或者整份都没有文字层基准时所有页里）基准以来页指纹变了的 —— 交给 syncRevision 一起落盘
      （计数、标签小圆点、钉住基准快照、重启后恢复都算它们）
    */
    const opaque = new Set(cur.opaque);
    const pagesOf = (r: RevisionRecord) => (r.prints ? pagePairs(r.prints, cur.prints).map((p) => p.page).filter((p) => !r.base || opaque.has(p)) : []);
    /* 整页删掉的基准页（页级：没有文字层基准，或者那一页在基准里就取不到文字）—— 文字层能比的页，删掉的字已经是文字改动了 */
    const gonePagesOf = (r: RevisionRecord) => (r.prints ? removedBasePages(r.prints, cur.prints).filter((q) => !r.base || (r.opaque || []).includes(q)) : []);
    const v = await syncRevision({ sid: api.sessionId, path: api.path, cur: cur.doc, prints: cur.prints, opaque: cur.opaque, baseWhy: cur.baseWhy, pagesOf, gonePagesOf });
    if (!mountedRef.current || curRef.current !== cur) return;
    /*
      syncRevision 里还有异步的读 / 写（谁写的、落盘），用户可能在等它的时候开始组字 —— 换上修订结果会让批注列出来、页变窄变矮，
      页底下 / 讲稿里正在写的框跟着挪：等组字结束再换上
    */
    await afterComposing();
    if (!stillMine()) return;
    const rec = v.record;
    const fallback = v.fallback;
    const removed = rec?.prints ? changedPages(rec.prints, cur.prints).removed : 0;
    setRevView({ items: v.items, fallback, removed, pageLevel: v.pageLevel, record: rec });
    const seq = rec?.seq ?? 0;
    if (lastSeqRef.current !== null && seq > lastSeqRef.current) { setBarOpen(true); setJumpGen((g) => g + 1); }
    lastSeqRef.current = seq;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { if (revOn) void recompute(); }, [revVersion, revOn, recompute]);
  /**
   * 每页按多宽画 —— **canvas 是位图，容器变宽它不会自己变**。
   *
   * 「拖拽宽度好像 pdf 和 note 的大小都不变化？」：原来只在挂载时量一次，拖动分栏之后 PDF
   * 还是老那么宽。所以宽度进 state，`ResizeObserver` 一改就重画。
   */
  const [width, setWidth] = useState(0);
  useEffect(() => {
    let cancelled = false;
    /*
      **换文档时不清掉旧的那份** —— 每次改完文件都回到开头是最烦人的那种跳。

      这里原来先 `setDoc(null); setPages(0)`，然后才去解析新的字节。代价是：十四行页面整个卸载、
      于是滚动位置回到顶部 —— 你刚改完第 9 页的字，改成了，界面却把你送回开头，还得自己滚回去、
      再点开一次。

      而这段时间旧那份**仍然是能看的**（改的是一页上几个 run，其余十三页一模一样）。所以留着它：
      解析在后台跑，好了才换（`cancelled` 挡住换页之后到达的旧结果）。解析失败时也留着 ——
      旁边有一行 `why` 说明，比一个空框好得多。
    */
    setWhy(null);
    /*
      给 pdf.js 的是**一份拷贝**：它会接管这个 buffer（transfer 到 worker），之后原数组就空了。
      不拷的话切走再切回来（同一份 state）第二次就是 0 字节，而症状又是"什么都没画"。
    */
    const task = (pdfjs as any).getDocument({ data: bytes.slice() });
    let loaded: any = null;
    void (async () => {
      try {
        const d = await task.promise;
        loaded = d;
        if (cancelled) return;
        /* 解析期间用户开始组字了：等组字结束再换上（换上会改页数 / 页高，正在写的框跟着挪）；等的时候又来了新的一份 → 这一份作废 */
        await afterComposing();
        if (cancelled) return;
        docSrcRef.current = bytes;
        /* 换上新的一份；之前显示的那份这时才销毁 */
        const prevDoc = shownDocRef.current;
        shownDocRef.current = d;
        setDoc(d);
        if (prevDoc && prevDoc !== d) window.setTimeout(() => { try { prevDoc.destroy?.(); } catch {} }, 0);
        setPages(d.numPages);
        onPages?.(d.numPages);
        /*
          **修订模式：和基准整份比**（不是和上一版比）—— 新文档在后台一页页算指纹（`PrintBaseline`，和上一份比：一页都没变就不重算），
          再分批取整份文档的文字层（`documentText`，单页超过 5000 项的退回页级），交给 `recompute` 和盘上钉住的基准比。
          算的期间又来了一次更新，这一份作废，下一份照样和基准比。
        */
        const job = baselineRef.current.start();
        const seq = ++loadSeqRef.current;
        void pagePrints(d, () => cancelled).then(async (prints) => {
          if (cancelled || !prints) return;
          const diff = baselineRef.current.finish(job, prints);
          if (seq !== loadSeqRef.current || !revRef.current) return;
          /* 页指纹一页都没变：文字层也没变 —— 记一下「这一版也核对过了」（单处拒绝轮到时重核看它），不重算 */
          if (diff && !diff.changed.length && !diff.removed && curRef.current) { noteDocText(revRef.current.sessionId, revRef.current.path, curRef.current.doc.lines); return; }
          const text = await documentText(d, () => cancelled || !mountedRef.current);
          if (!text || cancelled || seq !== loadSeqRef.current) return;
          /* 修订标记 / 批注列一出来会改版面（页变窄）：组字中先不出 */
          await afterComposing();
          if (cancelled || seq !== loadSeqRef.current) return;
          curRef.current = { ...text, prints };
          noteDocText(revRef.current?.sessionId, revRef.current?.path || '', text.doc.lines);
          await recompute();
        });
      } catch (err: any) {
        if (cancelled) return;
        /* 说出是哪一步坏的 —— 空框不报错正是上一条路最难查的地方 */
        setWhy(t('Failed to render the PDF: {err}', { err: String(err?.message || err).slice(0, 200) }));
      }
    })();
    return () => {
      cancelled = true;
      /*
        取消解析，否则切走之后 worker 还在啃一份没人要的文档。**正在显示的那份不销毁** —— 新的一份解析好、换上去之后再销毁
        （见上面），不然还没画到的页会报「文档已销毁」。
      */
      if (loaded && loaded === shownDocRef.current) return;
      try { task.destroy?.(); } catch {}
    };
  }, [bytes, onPages]);

  /*
    **整份文档每一页的文字**（`pageTextOfItems`，和文字层同一个口径）—— 上层按原文 + 上下文找回每条意见此刻在哪一页、
    哪几个字（文档改过、重新转换之后也一样），找不到的标「原文已变」。换一份文档重取；几页歇一下，不卡界面。
  */
  useEffect(() => {
    if (!doc || !quoteOn) return;
    let cancelled = false;
    const src = docSrcRef.current;
    void (async () => {
      const texts: string[] = [];
      for (let n = 1; n <= doc.numPages; n += 1) {
        if (cancelled) return;
        try {
          const page = await doc.getPage(n);
          const tc = await page.getTextContent();
          texts.push(pageTextOfItems(tc?.items || []));
        } catch { texts.push(''); }
        if (n % 4 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (!cancelled) quoteTextsRef.current = texts;
      /* 交给上层会改页底下那一栏（找不到位置的标记列表）、选区框的位置 —— 组字中先不交，组字结束再交（换了文档就作废） */
      await afterComposing();
      if (!cancelled && src) quoteRef.current?.onTexts(texts, src);
    })();
    return () => { cancelled = true; };
  }, [doc, quoteOn]);
  /*
    **选中了一段字** —— 松开鼠标 / 键盘选完时看一眼：两头都在**同一页的文字层**里才算（跨页、拖出页外不算），
    报给上层出工具条。选区一收起（点了别处）就报 null。
  */
  useEffect(() => {
    if (!quoteOn) return;
    const report = () => {
      const api = quoteRef.current;
      if (!api) return;
      /* 页面视图：文字层；修订视图（Word 流式）：选中的字按上下文找回第几页、那一页文字里的哪几个字（flowQuoteSelection） */
      api.onSelect(selectionInLayer(rootRef.current) ?? (flowActiveRef.current ? flowQuoteSelection(rootRef.current, quoteTextsRef.current) : null));
    };
    const onUp = () => { window.setTimeout(report, 0); };
    const onChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) quoteRef.current?.onSelect(null);
    };
    /* 选着字滚动（页列表 / 修订视图都在 .rv-pdf-pages 里滚）：选区在屏幕上的位置变了，重新报一次 —— 工具条跟着选区走 */
    let frame = 0;
    const onScroll = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || frame) return;
      frame = window.requestAnimationFrame(() => { frame = 0; report(); });
    };
    const root = rootRef.current;
    document.addEventListener('mouseup', onUp);
    document.addEventListener('keyup', onUp);
    document.addEventListener('selectionchange', onChange);
    root?.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('keyup', onUp);
      document.removeEventListener('selectionchange', onChange);
      root?.removeEventListener('scroll', onScroll, true);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [quoteOn]);

  /*
    量宽度用 `ResizeObserver`，不是 window resize：分栏是拖动**容器**，窗口大小没变，
    监听 window 的话一次都不会触发。
  */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const measure = () => {
      /*
        有备注时这一行要分给右边一份，所以量的是**页那一格**的宽度，不是整行。量的是**量尺那一行**（`rv-pdf-probe`，
        看不见、零高、和真页一样的排法）里的那一格：预览栏放大之后真页那一格变宽了，拿它量就会反过来把「适合宽度」也撑大。
      */
      const cell = host.querySelector('.rv-pdf-probe > .rv-pdf-cell') || host.querySelector('.rv-pdf-cell');
      const w = Math.floor((cell || host).getBoundingClientRect().width) - 2;
      const next = Math.max(240, w);
      /*
        只在**变化够大**时才重画（>16px）：拖动过程中 ResizeObserver 每帧都来，每次重画十几页
        会把主线程钉死。16px 以下的差别在屏幕上看不出来，重画一次的代价是实打实的。
      */
      /* 变窄了一律跟上（哪怕只差出一条滚动条 —— 页比栏宽就会冒出横向滚动条）；变宽差不到 16px 才不重画 */
      setWidth((cur) => (next < cur || next - cur > 16 ? next : cur));
    };
    measure();
    const ro = new ResizeObserver(measure);
    /*
      **要观察那一格本身，不能只观察外层容器** ——「不是，左边的大小不调整吗」。

      拖中间那条分隔线改的是**页那一格**的宽度，而外层容器宽度一点没变 —— 只观察容器的话观察器一次
      都不触发，于是页永远按老宽度画：你把备注拉宽了，页那一栏的框变窄了，而里面那张图还是原来那么大。
      （这和上面那句"分栏是拖动容器，窗口大小没变"是同一个坑的下一层：那次是从 window 换到容器，
      这次是从容器换到格子。）

      两个都观察：格子管拖分隔线，容器管拖整个面板 / 窗口。
    */
    ro.observe(host);
    const cell = host.querySelector('.rv-pdf-probe > .rv-pdf-cell') || host.querySelector('.rv-pdf-cell');
    if (cell) ro.observe(cell);
    return () => ro.disconnect();
  }, [pages]);

  const items = revView?.items || [];
  const byId: Record<string, RevItem> = Object.fromEntries(items.map((x) => [x.id, x]));
  /** ↑ ↓ 逐处跳的顺序：每一处文字改动 + 页级退回的整页，按页排（同一页里按先后） */
  const nav: Array<{ id: string | null; page: number }> = [...items.map((x) => ({ id: x.id, page: x.page })), ...(revView?.fallback || []).map((p) => ({ id: null, page: p }))]
    .sort((a, b) => a.page - b.page);
  const navCur = changeIdx >= 0 ? nav[changeIdx] : undefined;
  const currentItem = navCur?.id ? byId[navCur.id] : undefined;
  /** 把第 i 处滚到页列表可见区域的中间（退回页级的整页就是滚到那一页顶上） */
  const jumpToChange = (i: number, onlyIfHidden = false) => {
    const host = hostRef.current;
    const item = nav[i];
    if (!item || !host) return;
    const hit = item.id === null ? null : host.querySelector(`[data-rev-id="${CSS.escape(item.id)}"]`);
    /* 修订视图的简单标记：删除藏着（0×0）—— 按它所在的那一段定位 */
    const el = (hit ? revAnchor(hit, host) : host.children[item.page - 1]) as HTMLElement | null;
    if (!el) return;
    const hostRect = host.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    /* 自动跳：已经在看得见的地方就不动 */
    if (onlyIfHidden && r.top >= hostRect.top && r.bottom <= hostRect.bottom) return;
    /* 跳过去的那一下滚动就是新的阅读位置（App 记它，不按旧锚点拉回来） */
    signalPreviewJump(host);
    const top = item.id === null
      ? r.top - hostRect.top + host.scrollTop - 6
      : r.top - hostRect.top + host.scrollTop - host.clientHeight / 2 + r.height / 2;
    const reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    host.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
  };
  /** 跳到第 i 处：删除 / 修改的那一处自动展开它的原文全文 */
  const focusChange = (i: number, onlyIfHidden = false) => {
    setChangeIdx(i);
    const id = nav[i]?.id;
    setOpenId(id && byId[id]?.old ? id : null);
    jumpToChange(i, onlyIfHidden);
    if (id) window.setTimeout(() => flashRevision(hostRef.current, id), 350);
  };
  const go = (dir: 1 | -1) => {
    const next = stepIndex(changeIdx, nav.length, dir);
    if (next < 0) return;
    setHeld(false);
    navTargetRef.current = null;
    focusChange(next);
  };
  useRevisionKeys(() => rootRef.current, go, revOn && nav.length > 0);
  /*
    **逐处跳转按 id 认，不按序号**：接受 / 拒绝之后那一处从列表里消失，序号会错位。
    `navTargetRef` = 「并移到下一处」要去的那一处；`navCurRef` = 此刻指着的那一处。列表一变就按它们重新找序号（`relocateIndex`），
    找到目标就定位过去、展开它的原文；末尾那一处没了就夹在范围里。
  */
  const navKeys = nav.map((n) => n.id ?? `page:${n.page}`);
  const navTargetRef = useRef<string | null>(null);
  const navCurRef = useRef<string | null>(null);
  useEffect(() => { navCurRef.current = navKeys[changeIdx] ?? null; }, [changeIdx]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusId = (id: string | null) => {
    navTargetRef.current = id;
    const i = id ? navKeys.indexOf(id) : -1;
    if (i >= 0) focusChange(i);
  };
  useEffect(() => {
    if (!revView) return;
    const target = navTargetRef.current;
    const i = relocateIndex(navKeys, { target, curId: navCurRef.current, idx: changeIdx });
    if (target && i >= 0 && navKeys[i] === target) {
      navTargetRef.current = null;
      /* 标记层刚换过，等它排完版再滚 */
      window.requestAnimationFrame(() => { if (mountedRef.current) focusChange(i); });
    } else if (i !== changeIdx) setChangeIdx(i);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revView]);
  const setDisplay = (m: RevDisplay) => {
    setDisplayState(m);
    if (revision) saveDisplay(revision.sessionId, revision.path, m);
  };
  /** 接受 / 拒绝 / 定稿 / 拒绝所有修订 —— 比较版本时是只读的（不给操作） */
  const actions: RevActions = {
    accept: (chosen) => {
      const api = revRef.current;
      const cur = curRef.current;
      if (!api || !cur || !chosen.length) return;
      void acceptRevisions(api.sessionId, api.path, cur.doc, chosen).then((v) => {
        if (mountedRef.current && curRef.current === cur) setRevView((rv) => (rv ? { ...rv, items: v.items, record: v.record } : rv));
      });
    },
    reject: (chosen) => {
      const api = revRef.current;
      if (!api || !chosen.length) return;
      if (!api.reject) { setRevNote(api.rejectWhy || t('Undoing one change needs the chat that opened this file')); return; }
      setRevNote(null);
      api.reject(chosen);
    },
    finalize: () => {
      const api = revRef.current;
      const cur = curRef.current;
      if (!api || !cur) return;
      void finalizeRevision(api.sessionId, api.path, cur.doc, { prints: cur.prints, opaque: cur.opaque }).then(() => { setChangeIdx(-1); setOpenId(null); setDisplay(displayAfterSettle(display)); });
    },
    rejectAll: () => {
      const api = revRef.current;
      if (!api) return;
      setRevNote(null);
      void rejectAllRevisions(api.sessionId, api.path).then((err) => {
        if (err && mountedRef.current) setRevNote(t('Reject all failed: {error}', { error: err }));
        else { setChangeIdx(-1); setOpenId(null); setDisplay(displayAfterSettle(display)); }
      });
    },
  };
  const readOnly = !!revView?.compare;
  const plan = displayPlan(display);
  const showOriginal = revOn && display === 'original' && !!revision?.renderOriginal;
  const fallbackSet = new Set(revView?.fallback || []);
  /** 每页的修订标记（比例坐标）—— 页上标记和审阅窗格是同一份 `items` */
  const cur = curRef.current;
  const marksByPage = revView && cur ? revisionMarks(items, cur.flat, cur.size) : {};
  /*
    **修订视图**（Word 类文件）：有未定稿修订时默认它（可在顶部条切回页面视图）；无标记 / 原始版本、页级退回（没有文字层基准）、
    渲染不了 docx 时用页面视图。
  */
  const wordFlow = revOn && !!revision?.loadDocx && !!revView && !revView.pageLevel && !flowWhy;
  /*
    没有用户选过的视图时按改动多少自动选 —— **正在写的时候沿用开框时的那个**（`editing`，第 21 轮）：重载后出现了第一处改动也不自动换，
    不然页底下的页级框、讲稿框会跟着页面视图一起卸掉。框关上之后照常自动选。
  */
  const heldModeRef = useRef<'page' | 'flow'>(items.length > 0 ? 'flow' : 'page');
  if (!editing) heldModeRef.current = items.length > 0 ? 'flow' : 'page';
  const viewPref = viewChoice ?? (editing ? heldModeRef.current : null);
  const flowMode = viewPref ?? (items.length > 0 ? 'flow' : 'page');
  const flowActive = wordFlow && flowMode === 'flow' && (display === 'all' || display === 'simple');
  flowActiveRef.current = flowActive;
  /*
    **修订视图里照样能看 / 提批注**：已有的批注按原文 + 上下文在流式正文里标出来、状态标记接在后面；正在写的那一条也标出来
    （`active`）—— 它的框在 `pv-open-layer` 上，按这里标出来的那段字摆（`OpenBoxLayer`），和页面视图同一套规则。
  */
  const flowQuotes: FlowQuote[] = [];
  if (flowActive && quoteLayer && quoteTextsRef.current) {
    const texts = quoteTextsRef.current;
    for (let p = 1; p <= pages; p += 1) {
      for (const m of quoteLayer.marksFor(p)) {
        const t0 = texts[p - 1] || '';
        flowQuotes.push({
          key: m.key, kind: m.kind, quote: t0.slice(m.start, m.end), before: t0.slice(Math.max(0, m.start - 40), m.start), after: t0.slice(m.end, m.end + 40),
          active: m.active, ...(m.badge ? { badge: <QuoteInlineBadge spec={m.badge} /> } : {}),
        });
      }
    }
  }
  /* 页面视图：有要写进批注框的删除 / 原文时，页面缩小、右侧让出批注列（窄到页面 < 240px 才折成页边小气泡） */
  const hasComments = !flowActive && display === 'all' && Object.values(marksByPage).some((ms) => ms.some((m) => !!m.label && !!byId[m.id]?.old));
  const col = commentColumn(width, hasComments);
  /* 预览栏缩放：页按 比例 × 适合宽度 排（PdfPage 自己乘，见那里）；批注列宽度不跟着缩放（字照常大小） */
  const pageW = Math.round(col.pageW * zoom.z);
  const zoomed = Math.abs(zoom.z - 1) > 0.001;
  /* 放大 / 缩小时这一格按页（+ 批注列）的宽度给死 —— 超出预览栏就横着滚（`.rv-pdf-pages` 横向可滚） */
  const cellStyle: React.CSSProperties | undefined = zoomed ? { flex: '0 0 auto', width: pageW + col.colW + 2 } : undefined;
  const pageRev = (p: number): PageRev | undefined => {
    const marks = marksByPage[p];
    if (!marks?.length || !cur || flowActive) return undefined;
    return {
      marks, items: byId, display, col: { mode: col.mode, colW: col.colW },
      current: currentItem?.id ?? null, openId, setOpenId,
      actions: readOnly ? null : actions,
      onBar: (id) => { setDisplay('all'); const i = nav.findIndex((n) => n.id === id); if (i >= 0) window.requestAnimationFrame(() => focusChange(i)); },
    };
  };
  /* 用户在页列表里动手的时间（点顶部条上的按钮不算） */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const onInput = () => { lastInputRef.current = Date.now(); };
    const evs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    for (const ev of evs) host.addEventListener(ev, onInput, { capture: true, passive: true });
    return () => { for (const ev of evs) host.removeEventListener(ev, onInput, true); };
  }, [doc]);
  /*
    **新的一次写入落地：自动滚到本次第一处**（规则和 Markdown 预览一样）—— 用户正在滚 / 选字 / 写批注时不跳，只在顶部条上说一声。
    隔两帧再滚：标记层刚挂上，位置要等它排完版。
  */
  useEffect(() => {
    if (!jumpGen) return;
    const first = nav.findIndex((n) => !!n.id && !!byId[n.id]?.recent);
    if (first < 0) return;
    const host = hostRef.current;
    const panel = host?.closest('.workspace-file-panel');
    const sel = window.getSelection();
    const hasSelection = !!sel && !sel.isCollapsed && !!sel.anchorNode && !!panel?.contains(sel.anchorNode);
    const active = document.activeElement as HTMLElement | null;
    const editing = !!active && !!panel?.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable);
    if (!shouldAutoJump({ now: Date.now(), lastUserInputAt: lastInputRef.current, hasSelection, editing })) {
      setHeld(true);
      return;
    }
    setHeld(false);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      setChangeIdx(first);
      jumpToChange(first, true);
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpGen]);
  /* 显示模式不是默认的时候顶部条也留着（改动清空了也能切回来，见 revisionBarShown） */
  const hasRev = revOn && !!revView && revisionBarShown({ total: nav.length + gonePageCount(revView.record?.stored || []), removed: revView.removed, compare: !!revView.compare, display });
  /**
   * 每一页上一次画出来多高（页框 `.pv-pdf-box`）—— 文档变短、那一页没了但上面有框开着（`keepPage`）时，占位那一行保持这个高度，
   * 页底下的框不往上跳。
   */
  const pageHeightsRef = useRef<number[]>([]);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    host.querySelectorAll(':scope > .rv-pdf-row:not(.rv-pdf-probe) > .rv-pdf-cell > .pv-pdf-box').forEach((el, i) => {
      if (i < pages) pageHeightsRef.current[i] = (el as HTMLElement).offsetHeight;
    });
  });
  /* 顶部条第一次出现正赶上用户在组字：等组字结束再出（已经出来的照常显示、照常更新） */
  const barShownRef = useRef(false);
  const showBar = hasRev && (barShownRef.current || !composingIn);
  barShownRef.current = showBar;
  const snap = revView?.record?.snapshot;
  return (
    <div className="rv-pdf" ref={rootRef} tabIndex={-1}>
      {/* 顶部条：「累计 M 处改动（未定稿）· 本次 N 处 ·（第 x、y 页）↑ ↓ · 接受 / 拒绝 · 定稿 · 全部撤销 · 修订列表 · 显示模式」 */}
      {showBar && barOpen && (
        <RevisionBar
          className="pv-page-bar"
          items={items} pos={{ i: changeIdx, n: nav.length }} current={currentItem} go={go} focusId={focusId} actions={actions}
          name={revision!.name} held={held} fallbackPages={revView!.fallback} removedPages={revView!.removed}
          recentPages={(revView!.record?.stored || []).filter((x) => (x.id.startsWith('page:') || x.id.startsWith('gone:')) && x.seq > 0 && x.seq === revView!.record?.seq).length}
          gonePages={gonePageCount(revView!.record?.stored || [])}
          display={display} setDisplay={setDisplay}
          view={revision!.loadDocx && !revView!.pageLevel ? {
            mode: flowActive ? 'flow' : 'page', set: (m) => { setViewPref(m); setFlowWhy(null); },
            disabled: display === 'none' || display === 'original',
          } : null}
          panelOpen={panelOpen} togglePanel={() => setPanelOpen((v) => !v)}
          rejectWhy={revision!.reject ? null : (revision!.rejectWhy || t('Undoing one change needs the chat that opened this file'))}
          rejectAllWhy={!snap ? t('Reject all is unavailable: the baseline snapshot of this file could not be kept (see the log)')
            : snap.missing ? t('Reject all is unavailable: the baseline snapshot of this file is no longer in 🕘 History') : null}
          acceptedBefore={!!revView!.record?.pristine}
          compare={revView!.compare ? { when: revView!.compare.when, close: () => stopCompare(revision!.sessionId, revision!.path) } : null}
          busyNote={revNote || revision!.note || flowWhy || null}
          onHide={() => setBarOpen(false)}
        />
      )}
      {/* 收起了顶部条（标记还在）：留一个小按钮，点开 */}
      {showBar && !barOpen && (
        <button type="button" className="pv-change-btn pv-rev-reopen" onClick={() => setBarOpen(true)}>{t('Tracked changes ({n})', { n: nav.length })}</button>
      )}
      {hasRev && panelOpen && (
        <RevisionPanel items={items} currentId={currentItem?.id} ownerSid={revision!.sessionId} actions={actions} readOnly={readOnly}
          onClose={() => setPanelOpen(false)}
          onJump={(id) => { if (display !== 'all') setDisplay('all'); const i = nav.findIndex((n) => n.id === id); if (i >= 0) window.requestAnimationFrame(() => focusChange(i)); }} />
      )}
      {/* 原始版本：钉住的基准快照，只读渲染（页列表藏起来、不卸载，切回来不用重新解析） */}
      {showOriginal && <div className="pv-rev-original">{revision!.renderOriginal!(revView?.record?.snapshot?.id)}</div>}
      {why && <p className="rv-review-why">{why}</p>}
      {!why && !doc && <p className="rv-pdf-progress">{t('Parsing PDF…')}</p>}
      {/*
        **一个**滚动容器。页和它的备注在同一行里，所以永远对齐 ——
        「note 和页应该是同步的，而不能分开 scroll」。
      */}
      <div
        className="rv-pdf-pages"
        ref={hostRef}
        hidden={showOriginal}
        /* 宽度用 CSS 变量下发 —— 一行一个把手，改的是同一个值（见 `sideW`） */
        style={sideW ? ({ ['--rv-side-w' as any]: `${sideW}px` }) : undefined}
      >
        {/*
          正在写的那个选区框住在这里（`onOpenLayer`，上层 portal 进来）：不在页 / 修订视图的节点下面，
          换文档、页重画、切视图都不卸载它；零高、不占地方，叠在页上面（盖住高亮动画、修订标记，不被它们盖住）。
        */}
        {quoteOn && <div className="pv-open-layer" ref={openLayerRef} />}
        {flowActive && cur && (
          <RevisionFlowView load={revision!.loadDocx!} reloadKey={bytes} items={items} cur={cur.doc} quotes={flowQuotes}
            display={display === 'simple' ? 'simple' : 'all'} actions={readOnly ? null : actions}
            onBar={(id) => { const i = nav.findIndex((n) => n.id === id); if (i >= 0) focusChange(i); }}
            onUnavailable={(why) => setFlowWhy(why)} />
        )}
        {doc && !flowActive && Array.from({ length: Math.max(pages, keepPage || 0) }, (_, i) => (
          <div className="rv-pdf-row" key={i}>
            <div
              /* 这次变了的页：闪一下 + 角标。两个类按批次交替 —— 换了动画名，同一页下次再变也会重新闪（不重挂这一格，免得页重画） */
              className={`rv-pdf-cell${fallbackSet.has(i + 1) && plan.marks ? ` pv-page-flash pv-flash-${(revView?.record?.seq || 0) % 2}` : ''}`}
              style={cellStyle}
            >
              {/* 页没了、但这一页上有框开着（`keepPage`）：页的位置换成一行说明，后面的页底下 / 讲稿那一格位置不变（框不重建） */}
              {i < pages ? (
                <PdfPage doc={doc} index={i + 1} width={col.pageW} rev={pageRev(i + 1)}
                  quoteMarks={quoteLayer ? quoteLayer.marksFor(i + 1) : undefined}
                  quotePins={quoteLayer?.pinsFor?.(i + 1)} />
              ) : (
                <div className="rv-pdf-gone-page" role="status" style={pageHeightsRef.current[i] ? { minHeight: pageHeightsRef.current[i] } : undefined}>{t('Page {n} is no longer in the document (it got shorter); what you are writing is kept', { n: i + 1 })}</div>
              )}
              {fallbackSet.has(i + 1) && (plan.marks || plan.bars) && <span className="pv-page-badge" title={t('Changed since the baseline (page level: the text of this page could not be compared)')}>{t('Changed')}</span>}
              {overlayFor?.(i + 1)}
              {/* 版面那条通道的入口挂在页底下（`belowFor`） */}
              {belowFor && <div className="rv-pdf-below">{belowFor(i + 1)}</div>}
            </div>
            {sideFor && (
              <>
                {/*
                  两栏之间那条**可以左右拖** ——「中间加一个可以左右调整大小的拉拽功能」。

                  `onMouseDown` 起手，动和松手挂在 `window` 上（见 `startDrag`）：只挂在把手上的话，
                  鼠标一旦拖出这条 6px 的窄条就收不到 move 了 —— 那种"拖一下就断"是这类控件最常见的坏法。
                  往左拖 = 备注变宽（`startW - dx`），因为把手在备注左边，方向要跟手。
                */}
                <div
                  className="rv-pdf-grip nopan nodrag"
                  role="separator"
                  aria-orientation="vertical"
                  title={t('Drag to resize the notes column (double-click to reset)')}
                  onMouseDown={(e) => startDrag(e)}
                  onDoubleClick={() => { setSideW(null); uiSet(DECK_SIDE_W_KEY, ''); }}
                />
                <div className="rv-pdf-side">{sideFor(i + 1)}</div>
              </>
            )}
          </div>
        ))}
        {/* 量「适合宽度」的量尺：和真页一样的一行，零高、看不见（真页放大了它不变） */}
        {doc && !flowActive && (
          <div className="rv-pdf-row rv-pdf-probe" aria-hidden="true">
            <div className="rv-pdf-cell" />
            {sideFor && (<><div className="rv-pdf-grip" /><div className="rv-pdf-side" /></>)}
          </div>
        )}
      </div>
    </div>
  );
};
