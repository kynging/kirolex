import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import { uiGet, uiSet } from '../uiStore';
import { useT } from '../hooks/useLang';
import { pdfPageNeedsDraw, type PdfPageDrawn } from '../pdfPageDraw';
import { PrintBaseline, printAllPages, pagePairs, pdfChangeList, shouldAutoJump, stepIndex, centerScroll, isInView, zoomJumpPlan } from '../previewChanges';
import { diffPageText, extractPageItems, type PdfMark, type PdfTextItem } from '../pdfTextDiff';
import { pageTextOfItems, type QuoteKind } from '../pdfQuote';
// eslint-disable-next-line import/no-unresolved
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

/*
  worker 走 `?url`：Vite 把它当资源发出来，dev 和打包后都是同一个写法。
  不设的话 pdf.js 会去猜一个路径，在 Electron 里猜不到 —— 而它的报错是"setting up fake worker"，
  看着像警告，实际是整份文档都不会解析。设一次就够，放模块级。
*/
(pdfjs as any).GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * **一页里改了哪几个字** —— 叠在页 canvas 上的一层（不动 canvas 本身）。标记是占页宽 / 页高的比例，
 * 缩略图和放大视图画多大都对得上（`pdfTextDiff.ts`）。新增绿底淡入、修改底色约 1.5 秒后渐隐成淡色底，
 * 删除的地方一道红色细线，悬停看原文、点一下展开。下一次改动之前一直留着淡色底，方便事后看。
 */
const PdfMarksLayer: React.FC<{ marks: PdfMark[]; page: number; gen: number; current?: string | null }> = ({ marks, page, gen, current }) => {
  const t = useT();
  const [open, setOpen] = useState<number | null>(null);
  return (
    <div className="pv-pdf-marks" key={gen}>
      {marks.map((m, i) => {
        const key = `${page}:${m.change}`;
        /* 逐处跳转找每一处的第一块（`data-pv-change`） */
        const anchor = marks.findIndex((x) => x.change === m.change) === i ? key : undefined;
        const style: React.CSSProperties = { left: `${m.x * 100}%`, top: `${m.y * 100}%`, width: `${m.w * 100}%`, ...(m.kind === 'del' ? {} : { height: `${m.h * 100}%` }) };
        const cls = `pv-pdf-mark pv-${m.kind}${current === key ? ' current' : ''}`;
        if (m.kind === 'del') {
          return (
            <div
              key={i}
              className={cls}
              style={style}
              data-pv-change={anchor}
              title={t('Deleted here: {text}', { text: m.original || '' })}
              /* 点删除线 = 看原文，不是「点开这一页」 */
              onClick={(e) => { e.stopPropagation(); setOpen((cur) => (cur === i ? null : i)); }}
            >
              {open === i && (
                <div className="pv-pdf-del-pop" onClick={(e) => e.stopPropagation()}>
                  <div className="pv-del-head">{t('Deleted text')}</div>
                  <pre>{m.original}</pre>
                </div>
              )}
            </div>
          );
        }
        return <div key={i} className={cls} style={style} data-pv-change={anchor} title={m.original ? t('Was: {text}', { text: m.original }) : undefined} />;
      })}
    </div>
  );
};

/** 页上的一条批注高亮：哪一条（键）、哪一种、这一页文字里的 [start, end)。 */
export interface QuoteHl { key: string; kind: QuoteKind; start: number; end: number; title?: string; active?: boolean }
/** 选中的那一段：第几页、这一页文字里的 [start, end)、这一页的文字（同 `pageTextOfItems` 的口径）、选区在屏幕上的位置。 */
export interface QuoteSelection {
  page: number; start: number; end: number; text: string;
  rect: { left: number; top: number; right: number; bottom: number };
}
export interface QuoteLayerApi {
  marksFor: (page: number) => QuoteHl[];
  onSelect: (sel: QuoteSelection | null) => void;
  /** `src` = 这些文字取自哪一份 PDF 字节（上层只认当前那一份 —— 重新转换期间旧那份取完的文字不算） */
  onTexts: (texts: string[], src: Uint8Array) => void;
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
/** 这一格里正选着一段字（拖着选完松手时，那一下 click 不该当成「点开这一页」）。 */
function selectedWithin(el: HTMLElement): boolean {
  const sel = window.getSelection();
  return !!sel && !sel.isCollapsed && !!sel.anchorNode && el.contains(sel.anchorNode);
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
 * **文字层**（pdf.js `TextLayer`）—— 透明的字叠在 canvas 上，和它对齐，能用鼠标选。位置是占页宽高的百分比、字号跟着
 * `--scale-factor`，所以缩略图和放大视图各叠一层、画多大都对得上。下面一层画批注高亮（💬 黄底、✕ 红色删除线、＋ 绿色插入符）：
 * 按这一页文字里的偏移在文字层的 DOM 上量出那几块。文字层出不来（扫描件、出错）只是不能选字，页照样看。
 */
const PdfTextLayer: React.FC<{ doc: any; index: number; scale: number; marks: QuoteHl[] }> = ({ doc, index, scale, marks }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  /** 文字层第几次排好（排好之后才量得出高亮的位置） */
  const [gen, setGen] = useState(0);
  const [rects, setRects] = useState<Array<{ key: string; kind: QuoteKind; active?: boolean; title?: string; boxes: Array<{ x: number; y: number; w: number; h: number }> }>>([]);
  useEffect(() => {
    const el = ref.current;
    if (!el || !(scale > 0)) return;
    let cancelled = false;
    let layer: any = null;
    void (async () => {
      try {
        const page = await doc.getPage(index);
        if (cancelled) return;
        const tc = await page.getTextContent();
        if (cancelled) return;
        el.replaceChildren();
        el.style.setProperty('--scale-factor', String(scale));
        layer = new (pdfjs as any).TextLayer({ textContentSource: tc, container: el, viewport: page.getViewport({ scale }) });
        await layer.render();
        if (!cancelled) setGen((g) => g + 1);
      } catch { /* 出不来就是不能选字 */ }
    })();
    return () => { cancelled = true; try { layer?.cancel?.(); } catch {} };
  }, [doc, index, scale]);
  /* 标记变了 / 文字层重排了才重新量（标记数组每次渲染都是新的，按内容比） */
  const sig = marks.map((m) => `${m.key}:${m.kind}:${m.start}:${m.end}:${m.active ? 1 : 0}`).join('|');
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !gen) { setRects([]); return; }
    setRects(marks.map((m) => ({ key: m.key, kind: m.kind, active: m.active, title: m.title, boxes: quoteRects(el, m.start, m.end) })));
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
    </>
  );
};


/** 一页 —— 自己画自己，进视口才画。 */
const PdfPage: React.FC<{
  doc: any;
  index: number;
  /** CSS 宽度（不含 dpr）。变了就重画 —— canvas 是位图，拉伸会糊。 */
  width: number;
  /** 这一页里改了哪几个字（没有 = 不叠标记层） */
  marks?: PdfMark[];
  markGen?: number;
  current?: string | null;
  /** 叠文字层（能选字）+ 这一页的批注高亮 —— 不给就没有文字层（PPT 那侧照旧） */
  quoteMarks?: QuoteHl[];
}> = ({ doc, index, width, marks, markGen = 0, current, quoteMarks }) => {
  const t = useT();
  const ref = useRef<HTMLCanvasElement | null>(null);
  /** 这一页 scale = 1 时多宽（文字层按 CSS 宽度 / 它 换算） */
  const [baseW, setBaseW] = useState(0);
  /** 这一页按哪个 doc、多宽画过（换了 doc 或宽度变了要重画；null = 还没画）。判据见 `pdfPageNeedsDraw` */
  const drawnAt = useRef<PdfPageDrawn | null>(null);
  const [near, setNear] = useState(false);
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

  /* 进视口（或快进了）才画 —— 一份上百页的 PDF 不该在打开那一刻把主线程占满 */
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => { if (entries.some((e) => e.isIntersecting)) setNear(true); },
      /* 提前两屏开始画，滚到的时候通常已经画好了 */
      { rootMargin: '200% 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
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
        const viewport = page.getViewport({ scale: (width / base.width) * dpr });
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
  }, [doc, index, width, near]);

  return (
    <>
      {/* canvas 外面包一层定位用的盒子：页内改动的标记叠在它上面（`PdfMarksLayer`） */}
      <div className="pv-pdf-box">
        <canvas
          ref={ref}
          className="rv-pdf-page"
          /* CSS 尺寸按比例给：画之前用来占位，画完之后保证不被拉伸变形 */
          style={{ width: `${width || 240}px`, height: `${Math.round((width || 240) * ratio)}px` }}
        />
        {quoteMarks && near && baseW > 0 && width > 0 && <PdfTextLayer doc={doc} index={index} scale={width / baseW} marks={quoteMarks} />}
        {marks && marks.length > 0 && <PdfMarksLayer marks={marks} page={index} gen={markGen} current={current} />}
      </div>
      {pageWhy && (
        <p className="rv-pdf-page-why">{t('Couldn\'t render page {index}: {why}', { index, why: pageWhy })}</p>
      )}
    </>
  );
};

/**
 * **点开单页看大图** ——「给 ppt 预览加一个能点开单页、zoom in 的功能吧」。
 *
 * 为什么要单独重画一遍而不是把小图 CSS 放大：canvas 是**位图**，拉伸就是糊。评审一页 deck 常常就是
 * 为了看清那几个数字和小字，糊了等于没打开。所以按当前缩放**重新 render** 一次。
 *
 * 缩放上限 4 倍：一页 1152×648 的幻灯片乘 dpr 2 再乘 4 已经是 9216×5184，再往上只是烧内存。
 */
/** 备注栏宽度存在哪 —— 存进 ui-state，下次打开还是你调好的那个。 */
const DECK_SIDE_W_KEY = 'kirolex-deck-side-w';
/** 备注栏最窄多少 —— 再窄就读不了六百字的讲稿，那这一栏就白占地方。 */
const SIDE_MIN = 200;
/** 页那一栏最窄多少 —— 再窄幻灯片就看不出内容，而那是这个界面的主角。 */
const CELL_MIN = 260;

const PdfZoom: React.FC<{
  doc: any;
  page: number;
  pages: number;
  note?: string;
  /**
   * 大图里也要有的**入口和正在写的那个框** ——「如果当前页全屏的话页应该保留两个 comment 按钮
   * 或正在填写的框和内容」。
   *
   * 放大一页通常正是为了对着它挑毛病，而这时唯一能写的地方被盖在遮罩后面 —— 只能先关掉大图再写，
   * 那时你要挑的那个细节已经看不见了。
   */
  tools?: React.ReactNode;
  /**
   * 放大时的**整块讲稿区**（顶上一行页码 + 💬 / ✎，下面意见框、讲稿正文 / 编辑框）—— 给了就代替只读的 `note`。
   *
   * 「讲稿的 💬 移到讲稿格子右上角……放大看某一页时，讲稿区的入口也放在讲稿区右上角，不放底下」（2026-12-09）：
   * 原来入口挂在备注**后面**，讲稿一长就得滚过整篇才点得到。版面那个入口照旧在页和备注之间（`tools`）。
   */
  noteArea?: React.ReactNode;
  onPage: (page: number) => void;
  onClose: () => void;
  /** 这一页里改了哪几个字 —— 放大看的时候也叠上同样的标记 */
  marks?: PdfMark[];
  markGen?: number;
  /** 当前那一处（逐处跳转时描边） */
  current?: string | null;
  /**
   * **把某一处滚到放大视图中间**（逐处跳转 / 自动跳到第一处，放大视图开着时走这里 —— 页列表被盖着，滚它看不见）。
   * `page` 不是当前页时上层先翻页；这一页画好之后再滚（画之前 canvas 还没有尺寸，标记的位置不对）。`seq` 每次请求都变。
   * `onlyIfHidden` = 自动跳：已经看得见就不动。
   */
  focus?: { page: number; key: string | null; seq: number; onlyIfHidden?: boolean } | null;
  /** 用户在放大视图里动手（滚轮 / 按下 / 按键 / 触摸）—— 上层据此判断「正在看」，不自动跳 */
  onUserInput?: () => void;
  /** 放大视图顶栏里也放「本次改了 N 处 ↑ ↓」（页列表上那一条被放大层盖住了） */
  changeNav?: React.ReactNode;
  /** 文字层 + 这一页的批注高亮（同页列表；不给就没有） */
  quoteMarks?: QuoteHl[];
}> = ({ doc, page, pages, note, tools, noteArea, onPage, onClose, marks, markGen = 0, current, focus, onUserInput, changeNav, quoteMarks }) => {
  const t = useT();
  const ref = useRef<HTMLCanvasElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** 这一页（这个缩放）画好了没有 —— 没画好之前不滚（标记跟着 canvas 的尺寸走） */
  const renderedRef = useRef(false);
  const focusRef = useRef(focus);
  focusRef.current = focus;
  /** 已经处理过的定位请求（同一个请求只滚一次） */
  const focusDoneRef = useRef(0);
  const pageRef = useRef(page);
  pageRef.current = page;
  const applyFocus = () => {
    const f = focusRef.current;
    const box = boxRef.current;
    if (!f || !box || f.seq === focusDoneRef.current || f.page !== pageRef.current || !renderedRef.current) return;
    focusDoneRef.current = f.seq;
    const reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (f.key === null) { box.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' }); return; }
    const el = box.querySelector(`[data-pv-change="${f.key}"]`) as HTMLElement | null;
    if (!el) return;
    const hostRect = box.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (f.onlyIfHidden && isInView(hostRect, r)) return;
    const to = centerScroll(hostRect, r, { top: box.scrollTop, left: box.scrollLeft, clientHeight: box.clientHeight, clientWidth: box.clientWidth });
    box.scrollTo({ ...to, behavior: reduce ? 'auto' : 'smooth' });
  };
  /* 新的定位请求：这一页已经画好就当场滚（下一帧，等标记层排完版）；没画好的等画完（见下面的 render） */
  useEffect(() => { requestAnimationFrame(applyFocus); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [focus?.seq]);
  /* 用户在放大视图里动手的时间（滚、拖滚动条、按键、触摸）—— 交给上层判断「正在看」 */
  useEffect(() => {
    const box = boxRef.current;
    if (!box || !onUserInput) return;
    const evs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    for (const ev of evs) box.addEventListener(ev, onUserInput, { capture: true, passive: true });
    return () => { for (const ev of evs) box.removeEventListener(ev, onUserInput, true); };
  }, [onUserInput]);
  /** 1 = 适应容器宽度。 */
  const [zoom, setZoom] = useState(1);
  const [why, setWhy] = useState<string | null>(null);
  /** 这一页这次画成多大（CSS 宽 / scale = 1 的宽）—— 文字层按它排；没画好之前 0（不叠） */
  const [zoomScale, setZoomScale] = useState(0);

  /* 键盘：Esc 关、←/→ 翻页、+/-/0 缩放 —— 看大图时手在键盘上，不该被迫回去点按钮 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      /*
        **正在某个输入框里打字，这些就不是快捷键** ——「为什么再聊天框里输不了 0 这个，什么鬼啊」。
        
        这个放大层只盖住预览那一栏（实测 `position: absolute`、x=835、1057×974），可它的监听挂在
        **window** 上：于是左边聊天框里敲的 `0` 被这儿吞掉（`e.preventDefault()`），
        `+` `-` `=` 同理，方向键变成翻页，Esc 变成关大图。
        
        之前不容易撞上，因为换一次文档就会把放大层关掉；今天改成"改一页不再把你送回开头"
        （放大的那一页留着）之后，它经常一直开着 —— 于是这个洞天天可见。
        
        组合键也一并让开：`⌘0` 之类是别人的快捷键，抢过来只会让人以为那个功能坏了。
      */
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') { onClose(); return; }
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { if (page < pages) onPage(page + 1); }
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { if (page > 1) onPage(page - 1); }
      else if (e.key === '+' || e.key === '=') setZoom((z) => Math.min(4, z * 1.25));
      else if (e.key === '-' || e.key === '_') setZoom((z) => Math.max(0.5, z / 1.25));
      else if (e.key === '0') setZoom(1);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [page, pages, onPage, onClose]);

  useEffect(() => {
    const canvas = ref.current;
    const box = boxRef.current;
    if (!canvas || !box) return;
    let cancelled = false;
    let task: any = null;
    renderedRef.current = false;
    void (async () => {
      try {
        setWhy(null);
        const p = await doc.getPage(page);
        if (cancelled) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const base = p.getViewport({ scale: 1 });
        /* 基准是"铺满容器宽度"，`zoom` 在它之上乘 —— 于是 1 永远是"看得见整页宽" */
        const cssWidth = Math.max(240, box.clientWidth - 24) * zoom;
        const viewport = p.getViewport({ scale: (cssWidth / base.width) * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.round(cssWidth)}px`;
        canvas.style.height = `${Math.round(viewport.height / dpr)}px`;
        setZoomScale(Math.round(cssWidth) / base.width);
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        task = p.render({ canvasContext: ctx, viewport });
        await task.promise;
        if (cancelled) return;
        /* 画好了：有等着的定位请求（翻页过来找那一处）就现在滚 */
        renderedRef.current = true;
        requestAnimationFrame(applyFocus);
      } catch (err: any) {
        const msg = String(err?.message || err);
        if (!cancelled && !/cancel/i.test(msg)) setWhy(msg.slice(0, 160));
      }
    })();
    return () => { cancelled = true; try { task?.cancel?.(); } catch {} };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, page, zoom]);

  return (
    /* 点背景关掉 —— 和别处的浮层一致；点到内容上不关（`stopPropagation`） */
    <div className="rv-zoom" onClick={onClose}>
      <div className="rv-zoom-bar" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="btn" disabled={page <= 1} onClick={() => onPage(page - 1)} title={t('Previous page (←)')}>‹</button>
        <span className="rv-zoom-at">{t('Page {page} / {pages}', { page, pages })}</span>
        <button type="button" className="btn" disabled={page >= pages} onClick={() => onPage(page + 1)} title={t('Next page (→)')}>›</button>
        {changeNav}
        <span className="rv-zoom-gap" />
        <button type="button" className="btn" onClick={() => setZoom((z) => Math.max(0.5, z / 1.25))} title={t('Zoom out (-)')}>－</button>
        <span className="rv-zoom-at">{Math.round(zoom * 100)}%</span>
        <button type="button" className="btn" onClick={() => setZoom((z) => Math.min(4, z * 1.25))} title={t('Zoom in (+)')}>＋</button>
        <button type="button" className="btn" onClick={() => setZoom(1)} title={t('Fit width (0)')}>{t('Fit width')}</button>
        {/*
          这里**不再放一个刷新** ——「我看错了，放大页面上面有刷新」：顶栏那个 `⟳ 刷新` 就在这个遮罩
          上方、够得着。同一件事两个入口只会让人猜它们有什么区别（「用系统应用打开」那次就是这样）。
          要保证的是**刷完别退回总览** —— 那件事在 `PdfView` 里（不清 `doc`、`zoomAt` 只夹不清）。
        */}
        <button type="button" className="btn" onClick={onClose} title={t('Close preview (Esc)')}>✕</button>
      </div>
      {/* 放大之后要能滚着看 —— 不给滚动容器的话超出的部分根本到不了 */}
      <div className="rv-zoom-body" ref={boxRef} onClick={(e) => e.stopPropagation()}>
        {why && <p className="rv-review-why">{t('Couldn\'t render: {why}', { why })}</p>}
        <div className="pv-pdf-box">
          <canvas ref={ref} className="rv-zoom-page" />
          {quoteMarks && zoomScale > 0 && <PdfTextLayer doc={doc} index={page} scale={zoomScale} marks={quoteMarks} />}
          {marks && marks.length > 0 && <PdfMarksLayer marks={marks} page={page} gen={markGen} current={current} />}
        </div>
        {/*
          备注跟着一起显示 —— 放大一页通常正是为了对着它读讲稿。只显示不编辑：
          编辑的入口在后面那一行里，两处都能改会让"我刚写的那条在哪"变成一个问题。
        */}
        {/*
          **版面那个入口在页和备注之间** ——「改 ppt 的按钮应该在 note 和 ppt 之间」。
          事件不许冒上去：这一层的 `onClick` 是关掉大图，在框里点一下不该把大图关了
          （那会让你刚写的半句话连着框一起消失）。
        */}
        {tools && (
          <div
            className="rv-zoom-tools"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >{tools}</div>
        )}
        {/* 讲稿区：入口在它**顶上**；事件不许冒上去（点框 / 打字不该关大图、翻页） */}
        {noteArea ? (
          <div
            className="rv-zoom-notes"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >{noteArea}</div>
        ) : note ? <div className="rv-zoom-note">{note}</div> : null}
      </div>
    </div>
  );
};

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
/**
 * **上次放大看的是哪一页**，按文件路径记 ——「每次刷新不要总回到之前的总览界面」。
 *
 * 放在模块级而不是组件里：正是要让它**活过一次重挂载**（那才是大图消失的原因）。
 * 也不落盘 —— 窗口重载/重启之后你打开一份 deck 想看的是总览，而不是被直接扔进上次那一页全屏里。
 * 手动关掉（✕ / Esc）会把这一项删掉，所以"我不想看大图了"这个意思留得住。
 */
const lastZoom = new Map<string, number>();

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

/**
 * **变了的那几页逐字比**（只比指纹变了的页）：新旧两版同一页各取文字项比（`diffPageText`）；整页新加的页拿空的旧版比
 * （整页都标新增）。取不到文字 / 没有文字 / 文字项太多 / 文字没变（只是图变了）→ 这一页退回页级。
 * 每比几页歇一下，长文档不卡界面。`stop()` 为真（组件卸了）就放弃。
 */
async function compareChangedPages(
  oldDoc: any, newDoc: any, pairs: Array<{ page: number; old: number | null }>, stop: () => boolean,
): Promise<{ byPage: Record<number, PdfMark[]>; textPages: Record<number, number>; fallback: number[] } | null> {
  const byPage: Record<number, PdfMark[]> = {};
  const textPages: Record<number, number> = {};
  const fallback: number[] = [];
  for (let i = 0; i < pairs.length; i += 1) {
    if (stop()) return null;
    const { page, old } = pairs[i];
    const now = await pageTextOf(newDoc, page);
    /* 新版这一页文字项太多 / 取不到：不再去取旧版，直接退回页级 */
    const was = !now || 'tooMany' in now ? null
      : old === null ? { items: [] as PdfTextItem[] } : oldDoc ? await pageTextOf(oldDoc, old) : null;
    const res = now && !('tooMany' in now) && !(was && 'tooMany' in was)
      ? diffPageText(was && 'items' in was ? was.items : null, now.items, now)
      : null;
    if (res && !res.fallback && res.changes > 0) { byPage[page] = res.marks; textPages[page] = res.changes; }
    else fallback.push(page);
    if (i % 4 === 3) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { byPage, textPages, fallback };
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
   * 这份文件的身份（用路径）—— 用来记住"上次放大的是哪一页"，见 `lastZoom`。
   * 不给就没有这份记忆（文本预览那侧压根没有大图）。
   */
  zoomKey?: string;
  /**
   * 摆在这一页**旁边**的东西（备注、💬、✕）。
   *
   * 「note 和页应该是同步的，而不能分开 scroll」—— 所以不是两个各自滚的栏，而是**一个滚动容器、
   * 每行是"这一页 + 这一页的备注"**。对齐是结构给的，不需要 JS 联动 —— 联动一定会漂，
   * 因为备注高度和页高度根本不相等，滚动比例对不上。
   */
  sideFor?: (page: number) => React.ReactNode;
  /** 这一页的演讲者备注原文 —— 放大看的时候一起显示（只显示，不编辑）。 */
  noteFor?: (page: number) => string;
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
   * 放大看一页时，遮罩里也放上这一页的**入口和正在写的框**。
   *
   * 「如果当前页全屏的话页应该保留两个 comment 按钮或正在填写的框和内容」：放大常常正是为了对着它
   * 挑毛病，而那时唯一能写的地方被盖在遮罩后面。草稿由上层拿着（`ReviewPane.draftLive`），
   * 所以这里和后面那一份显示的是同一句话，在哪边写都一样。
   */
  zoomToolsFor?: (page: number) => React.ReactNode;
  /** 放大时的整块讲稿区（入口在讲稿区顶上；版面那个走 `zoomToolsFor`，在页和备注之间）。没给就只读显示 `noteFor`。 */
  zoomNoteFor?: (page: number) => React.ReactNode;
  /**
   * **能选字、能对一句话提意见**（Word / PDF，2026-12-24）—— 每页（和放大视图）叠一层 pdf.js 文字层；选中一段报给上层
   * （上层出浮动工具条），上层给的批注画在页上；整份文档每页的文字取一遍交上去（按原文找回每条意见在哪）。
   * 不给就没有文字层 —— PPT 那侧的行为一点不变。
   */
  quoteLayer?: QuoteLayerApi;
}> = ({ bytes, onPages, zoomKey, sideFor, overlayFor, noteFor, belowFor, zoomToolsFor, zoomNoteFor, quoteLayer }) => {
  const t = useT();
  /** 文字层的回调放 ref 里 —— 上层每次渲染给一个新对象，不能拿它当 effect 的依赖 */
  const quoteRef = useRef(quoteLayer);
  quoteRef.current = quoteLayer;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const quoteOn = !!quoteLayer;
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
  /** 当前这份文档每一页的指纹（`pagePrints`）—— 下一份进来时和它比，标出变了的页；还没算完是 null（不比） */
  const baselineRef = useRef(new PrintBaseline());
  /** 退回页级的那几页（取不到文字 / 只是图变了 …）：闪一下 + 角标。下一次改动时整个换掉 */
  const [pageChanges, setPageChanges] = useState<{ changed: number[]; removed: number; gen: number; open: boolean } | null>(null);
  /**
   * **这一次改了哪几处**（页内逐字 + 退回页级的整页）：顶部条「本次改了 N 处（第 x、y 页）↑ ↓」、页上的标记层都看它。
   * 下一次改动之前一直留着（✕ 只收起顶部条）。`held` = 用户正在看 / 选字 / 写字，没自动跳过去。
   */
  const [textChanges, setTextChanges] = useState<{
    gen: number; byPage: Record<number, PdfMark[]>; list: Array<{ page: number; change: number | null }>;
    pages: number[]; removed: number; open: boolean; held: boolean;
  } | null>(null);
  const [changeIdx, setChangeIdx] = useState(-1);
  /**
   * **指纹基准对应的那份文档** —— 逐字比要拿旧版同一页的文字，所以它在下一份比完之前不销毁（换文档时只销毁不是基准的那份）。
   * 和 `PrintBaseline` 的基准同步换：哪份文档的指纹成了基准，它就是这一份。
   */
  const baseDocRef = useRef<any>(null);
  /** 第几次换文档（比较结果回来时只认最新的那次） */
  const loadSeqRef = useRef(0);
  /** 用户最近一次在页列表里动手（滚轮 / 按下 / 按键 / 触摸）的时间 —— 刚动过就不自动跳 */
  const lastInputRef = useRef(0);
  const mountedRef = useRef(true);
  /* 卸载时把留着当基准的那份也销毁 */
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; try { baseDocRef.current?.destroy?.(); } catch {} baseDocRef.current = null; };
  }, []);
  /**
   * 每页按多宽画 —— **canvas 是位图，容器变宽它不会自己变**。
   *
   * 「拖拽宽度好像 pdf 和 note 的大小都不变化？」：原来只在挂载时量一次，拖动分栏之后 PDF
   * 还是老那么宽。所以宽度进 state，`ResizeObserver` 一改就重画。
   */
  const [width, setWidth] = useState(0);
  /**
   * 正在放大看的那一页（`null` = 没开）。
   *
   * **初值从 `lastZoom` 取** ——「总之不要跳回之前的总览界面」。这个 state 原来只活在组件里，
   * 于是这棵子树一被卸掉（面板那句 `!fileViewerLoading && fileViewer &&` 一闪、切了个 tab 再切回来、
   * 开发时一次 HMR）大图就没了，你回到总览还得自己滚回去、再点开、再翻到那一页。
   * 而"刷一下"这件事恰恰最容易碰上这些。判据见 `lastZoom`。
   */
  const [zoomAt, setZoomAt] = useState<number | null>(
    () => (zoomKey ? lastZoom.get(zoomKey) ?? null : null),
  );
  /* 记住/忘掉：开着就记，关掉就删 —— 删掉是必须的，否则下次打开这份文件会直接弹全屏 */
  useEffect(() => {
    if (!zoomKey) return;
    if (zoomAt === null) lastZoom.delete(zoomKey);
    else lastZoom.set(zoomKey, zoomAt);
  }, [zoomKey, zoomAt]);

  useEffect(() => {
    let cancelled = false;
    /*
      **换文档时不清掉旧的那份** ——「放大的时候每次修改 ppt 都会回到之前的页面」。

      这里原来先 `setDoc(null); setPages(0); setZoomAt(null)`，然后才去解析新的字节。代价是三件
      同时发生的事：放大的那一页当场关掉（`doc && zoomAt !== null` 不成立）、十四行页面整个卸载、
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
        docSrcRef.current = bytes;
        setDoc(d);
        setPages(d.numPages);
        onPages?.(d.numPages);
        /*
          **标出变了的页** ——「PPT / PDF 做不到逐字定位，只在页缩略图上标出变了的页（角标 + 闪一下），顶部条列出页号」。
          新文档在后台一页页算指纹，和最近一份**算完整的**指纹比（`PrintBaseline`）：算的期间又来了一次更新，
          这一份作废、基准不动，下一份照样和它比；第一次打开没得比。
        */
        const job = baselineRef.current.start();
        const seq = ++loadSeqRef.current;
        void pagePrints(d, () => cancelled).then((prints) => {
          if (cancelled || !prints) return;
          const diff = baselineRef.current.finish(job, prints);
          if (seq !== loadSeqRef.current) return;
          /* 这份的指纹成了基准：文档也换成这份（旧的那份比完页内文字再销毁） */
          const oldDoc = baseDocRef.current;
          baseDocRef.current = d;
          if (!diff) { if (oldDoc && oldDoc !== d) { try { oldDoc.destroy?.(); } catch {} } return; }
          if (!diff.changed.length && !diff.removed) {
            setPageChanges(null); setTextChanges(null);
            if (oldDoc && oldDoc !== d) { try { oldDoc.destroy?.(); } catch {} }
            return;
          }
          /*
            **页内具体改了哪几个字**（2026-12-24：「不能只标页」）：只对指纹变了的页取文字逐字比。
            不跟着换文档取消 —— 比的是两份已经到手的文档；结果回来时不是最新那次就丢掉。
          */
          void compareChangedPages(oldDoc, d, pagePairs(job.before, prints), () => !mountedRef.current).then((res) => {
            if (oldDoc && oldDoc !== d && oldDoc !== baseDocRef.current) { try { oldDoc.destroy?.(); } catch {} }
            if (!res || seq !== loadSeqRef.current) return;
            const gen = Date.now();
            const { list, pages } = pdfChangeList(res.textPages, res.fallback);
            setPageChanges(res.fallback.length || diff.removed ? { changed: res.fallback, removed: diff.removed, gen, open: false } : null);
            setTextChanges({ gen, byPage: res.byPage, list, pages, removed: diff.removed, open: true, held: false });
            setChangeIdx(-1);
          });
        });
        /*
          放大的那一页跟着留下来，但要**夹住** —— 结构改动可以让页数变少（提交那条路允许加页删页），
          而 `zoomAt` 指到一页不存在的地方，遮罩里就是一块空白。
        */
        setZoomAt((cur) => (cur === null ? null : Math.min(cur, d.numPages)));
      } catch (err: any) {
        if (cancelled) return;
        /* 说出是哪一步坏的 —— 空框不报错正是上一条路最难查的地方 */
        setWhy(t('Failed to render the PDF: {err}', { err: String(err?.message || err).slice(0, 200) }));
      }
    })();
    return () => {
      cancelled = true;
      /*
        取消解析，否则切走之后 worker 还在啃一份没人要的文档。**指纹基准对应的那份不销毁** —— 下一份进来时要拿它的文字逐字比
        （它在下一份比完之后销毁，见上面）。
      */
      if (loaded && loaded === baseDocRef.current) return;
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
      api.onSelect(selectionInLayer(rootRef.current));
    };
    const onUp = () => { window.setTimeout(report, 0); };
    const onChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) quoteRef.current?.onSelect(null);
    };
    document.addEventListener('mouseup', onUp);
    document.addEventListener('keyup', onUp);
    document.addEventListener('selectionchange', onChange);
    return () => {
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('keyup', onUp);
      document.removeEventListener('selectionchange', onChange);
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
      /* 有备注时这一行要分给右边一份，所以量的是**页那一格**的宽度，不是整行 */
      const cell = host.querySelector('.rv-pdf-cell');
      const w = Math.floor((cell || host).getBoundingClientRect().width) - 2;
      const next = Math.max(240, w);
      /*
        只在**变化够大**时才重画（>16px）：拖动过程中 ResizeObserver 每帧都来，每次重画十几页
        会把主线程钉死。16px 以下的差别在屏幕上看不出来，重画一次的代价是实打实的。
      */
      setWidth((cur) => (Math.abs(next - cur) > 16 ? next : cur));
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
    const cell = host.querySelector('.rv-pdf-cell');
    if (cell) ro.observe(cell);
    return () => ro.disconnect();
  }, [pages]);

  /**
   * 放大视图开着时的定位请求（`PdfZoom` 的 `focus`）—— 逐处跳转 / 自动跳到第一处都走它：放大层盖着页列表，滚页列表用户看不见。
   */
  const [zoomFocus, setZoomFocus] = useState<{ page: number; key: string | null; seq: number; onlyIfHidden?: boolean } | null>(null);
  const focusSeqRef = useRef(0);
  const noteUserInput = useCallback(() => { lastInputRef.current = Date.now(); }, []);
  /** 把第 i 处滚到可见区域的中间：放大视图开着 → 在放大视图里（不在当前页就翻过去）；否则在页列表里（退回页级的整页就是那一页） */
  const jumpToChange = (i: number, onlyIfHidden = false) => {
    const host = hostRef.current;
    const item = textChanges?.list[i];
    if (!item) return;
    const plan = zoomJumpPlan(zoomAt, item);
    if (plan.mode === 'zoom') {
      if (plan.switchPage) setZoomAt(plan.page);
      setZoomFocus({ page: plan.page, key: plan.key, seq: ++focusSeqRef.current, onlyIfHidden: onlyIfHidden && !plan.switchPage });
      return;
    }
    if (!host) return;
    const el = (item.change === null
      ? host.children[item.page - 1]
      : host.querySelector(`[data-pv-change="${item.page}:${item.change}"]`)) as HTMLElement | null;
    if (!el) return;
    const hostRect = host.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    /* 自动跳：已经在看得见的地方就不动 */
    if (onlyIfHidden && r.top >= hostRect.top && r.bottom <= hostRect.bottom) return;
    const top = item.change === null
      ? r.top - hostRect.top + host.scrollTop - 6
      : r.top - hostRect.top + host.scrollTop - host.clientHeight / 2 + r.height / 2;
    const reduce = !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    host.scrollTo({ top: Math.max(0, top), behavior: reduce ? 'auto' : 'smooth' });
  };
  const go = (dir: 1 | -1) => {
    const next = stepIndex(changeIdx, textChanges?.list.length || 0, dir);
    if (next < 0) return;
    setChangeIdx(next);
    setTextChanges((c) => (c ? { ...c, held: false } : c));
    jumpToChange(next);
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
    **新的一批改动到了：自动滚到第一处**（规则和 Markdown 预览一样）—— 用户正在滚 / 选字 / 写批注时不跳，只在顶部条上说一声。
    隔两帧再滚：标记层刚挂上，位置要等它排完版。
  */
  useEffect(() => {
    if (!textChanges || !textChanges.list.length) return;
    const host = hostRef.current;
    const panel = host?.closest('.workspace-file-panel');
    const sel = window.getSelection();
    const hasSelection = !!sel && !sel.isCollapsed && !!sel.anchorNode && !!panel?.contains(sel.anchorNode);
    const active = document.activeElement as HTMLElement | null;
    const editing = !!active && !!panel?.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable);
    if (!shouldAutoJump({ now: Date.now(), lastUserInputAt: lastInputRef.current, hasSelection, editing })) {
      setTextChanges((c) => (c && c.gen === textChanges.gen ? { ...c, held: true } : c));
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!mountedRef.current) return;
      setChangeIdx(0);
      jumpToChange(0, true);
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [textChanges?.gen]);
  const changedSet = new Set(pageChanges?.changed || []);
  const currentKey = (() => {
    const it = changeIdx >= 0 ? textChanges?.list[changeIdx] : undefined;
    return it && it.change !== null ? `${it.page}:${it.change}` : null;
  })();
  /* 放大视图顶栏里的「本次改了 N 处 ↑ ↓」—— 和页列表上那一条同一套逐处跳转 */
  const zoomNav = textChanges && textChanges.list.length > 0 ? (
    <span className="pv-zoom-nav">
      <span className="pv-change-text">{t('Changed {n} places this time', { n: textChanges.list.length })}</span>
      {changeIdx >= 0 && textChanges.list.length > 1 && <span className="pv-change-pos">{changeIdx + 1}/{textChanges.list.length}</span>}
      {/* 在放大视图里浏览时没自动跳过去：这句要在看得见的地方说（页列表上那一条被盖住了） */}
      {textChanges.held && <span className="pv-change-held">{t('You were reading, so the view did not jump')}</span>}
      <button type="button" className="btn" title={t('Previous change')} onClick={() => go(-1)}>↑</button>
      <button type="button" className="btn" title={t('Next change')} onClick={() => go(1)}>↓</button>
    </span>
  ) : null;

  return (
    <div className="rv-pdf" ref={rootRef}>
      {/* 「本次改了 N 处（第 x、y 页）↑ ↓」—— 页内逐字的每一处 + 退回页级的整页各算一处；↑ ↓ 逐处跳到可见区域中间 */}
      {textChanges?.open && (textChanges.list.length > 0 || textChanges.removed > 0) && (
        <div className="pv-change-bar pv-page-bar" role="status">
          <span className="pv-change-text">
            {textChanges.list.length ? t('Changed {n} places this time', { n: textChanges.list.length }) : t('Pages changed this time')}
          </span>
          {textChanges.pages.length > 0 && <span className="pv-change-pos">{t('(page {pages})', { pages: textChanges.pages.join('、') })}</span>}
          {changeIdx >= 0 && textChanges.list.length > 1 && <span className="pv-change-pos">{changeIdx + 1}/{textChanges.list.length}</span>}
          {textChanges.removed > 0 && <span className="pv-change-held">{t('{n} pages fewer', { n: textChanges.removed })}</span>}
          {textChanges.held && <span className="pv-change-held">{t('You were reading, so the view did not jump')}</span>}
          <button type="button" className="pv-change-btn" title={t('Previous change')} onClick={() => go(-1)} disabled={!textChanges.list.length}>↑</button>
          <button type="button" className="pv-change-btn" title={t('Next change')} onClick={() => go(1)} disabled={!textChanges.list.length}>↓</button>
          <button type="button" className="pv-change-btn" title={t('Hide')} onClick={() => setTextChanges((c) => (c ? { ...c, open: false } : c))}>✕</button>
        </div>
      )}
      {why && <p className="rv-review-why">{why}</p>}
      {!why && !doc && <p className="rv-pdf-progress">{t('Parsing PDF…')}</p>}
      {/*
        **一个**滚动容器。页和它的备注在同一行里，所以永远对齐 ——
        「note 和页应该是同步的，而不能分开 scroll」。
      */}
      <div
        className="rv-pdf-pages"
        ref={hostRef}
        /* 宽度用 CSS 变量下发 —— 一行一个把手，改的是同一个值（见 `sideW`） */
        style={sideW ? ({ ['--rv-side-w' as any]: `${sideW}px` }) : undefined}
      >
        {doc && Array.from({ length: pages }, (_, i) => (
          <div className="rv-pdf-row" key={i}>
            {/*
              点这一页 = 放大看它 ——「加一个能点开单页、zoom in 的功能」。
              整格可点（不只是 canvas）：点一张幻灯片的空白处也该算点它。
              页上那些标记按钮自己 `stopPropagation`，所以点 💬 不会顺手把大图打开。
            */}
            <div
              /* 这次变了的页：闪一下 + 角标。两个类按批次交替 —— 换了动画名，同一页下次再变也会重新闪（不重挂这一格，免得页重画） */
              className={`rv-pdf-cell${changedSet.has(i + 1) ? ` pv-page-flash pv-flash-${(pageChanges?.gen || 0) % 2}` : ''}`}
              role="button"
              tabIndex={0}
              title={t('Open page {n} full size', { n: i + 1 })}
              onClick={(e) => {
                /* 有文字层时：刚拖着选了一段字，松手那一下不是「点开这一页」 */
                if (quoteOn && selectedWithin(e.currentTarget)) return;
                setZoomAt(i + 1);
              }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setZoomAt(i + 1); } }}
            >
              <PdfPage doc={doc} index={i + 1} width={width} marks={textChanges?.byPage[i + 1]} markGen={textChanges?.gen} current={currentKey}
                quoteMarks={quoteLayer ? quoteLayer.marksFor(i + 1) : undefined} />
              {changedSet.has(i + 1) && <span className="pv-page-badge" title={t('This page changed in the last edit')}>{t('Changed')}</span>}
              {overlayFor?.(i + 1)}
              {/*
                版面那条通道的入口挂在页底下（`belowFor`），而且**它里面的事件不许冒到这一格上**
                ——「为什么我在填写 comment 的时候会自动进入当前页全屏？」

                这一格既 `onClick` 也 `onKeyDown`（Enter / Space = 点开大图）。框就在格子里面，
                于是**打字打到空格**就顺手把大图打开了 —— 按钮自己 `stopPropagation` 挡住了点击那一半，
                键盘那一半没人挡。这里连点击带按键一起挡：入口和框都不是"点这一页"。
              */}
              {belowFor && (
                <div
                  className="rv-pdf-below"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >{belowFor(i + 1)}</div>
              )}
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
      </div>
      {doc && zoomAt !== null && (
        <PdfZoom
          doc={doc}
          page={zoomAt}
          pages={pages}
          note={noteFor?.(zoomAt)}
          tools={zoomToolsFor?.(zoomAt)}
          noteArea={zoomNoteFor?.(zoomAt)}
          onPage={setZoomAt}
          onClose={() => setZoomAt(null)}
          marks={textChanges?.byPage[zoomAt]}
          markGen={textChanges?.gen}
          current={currentKey}
          focus={zoomFocus}
          onUserInput={noteUserInput}
          changeNav={zoomNav}
          quoteMarks={quoteLayer ? quoteLayer.marksFor(zoomAt) : undefined}
        />
      )}
    </div>
  );
};
