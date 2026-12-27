/**
 * **Word 类文件的修订视图**（照 Word「页面视图 + 所有标记」）：docx-preview（MIT）在浏览器端把 docx 按**真实页面**渲染成 HTML
 * （sectPr 的页宽 / 页高 / 页边距、分节、分页符都保留，每页一张白纸；段落、标题、列表、表格、字体样式都在；.doc / .odt / .rtf
 * 由主进程先经 soffice 转成 docx）。页宽固定，断行和 Word 一样、不跟着预览栏宽度变；预览栏宽度只决定整体缩放
 * （CSS zoom = 适合宽度系数 × 预览栏缩放比，`docxScale`）。再把「基准 → 当前」的修订
 * **直接插进文字流**（`revisionFlow.ts`）：删除 / 被替换的原文是原位置的 `<del>`（修订色删除线，占正常宽度、把后面的字往后推），
 * 新文字是 `<ins>`（修订色下划线，无底色无框），修改 = 先 del 后 ins；有改动的段落在纸张左边距里一条修订线（点它跳到这一处）。
 * 悬停 / 点中一处出「✓ 接受 / ↶ 拒绝」小浮层；简单标记下正文只显示当前版本，点修订线展开那一段的修订。
 * 对不上的那几处在段末标 ⚠、由审阅窗格列出。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { usePreviewZoom } from '../previewZoomContext';
import { applyFontFallbacks, cssLengthPx, docxBarLeft, docxPageWidthPx, docxScale } from '../docxPage';
import { signalPreviewReady } from '../zoomAnchor';
import { applyFlow, markFlowText } from '../revisionFlow';
import type { RevBase, RevItem } from '../revisionModel';
import { FloatBox } from './FloatBox';
import type { FloatRect } from '../quoteFloat';
import { RevFlowBars, barsFromPlaced, toggleRevBlocks, useRevHoverPop, type RevActions, type RevBar } from './RevisionUi';

/**
 * 已有的批注（页面视图里选字提的意见）在修订视图里怎么画：它的原文 + 前后上下文（按上下文在正文里找回那一处，标黄 / 删除线 / 插入色），
 * 状态标记（排队中 / 在改 / 改好了 / 没改成，悬停看详情）接在后面。
 */
export interface FlowQuote {
  key: string; kind: string; quote: string; before: string; after: string; active?: boolean; badge?: React.ReactNode;
  /** 正在写的那一条的输入框：贴在流式正文里这段字的正下方（放不下正上方），和页面视图同一套规则（`FloatBox`） */
  box?: React.ReactNode;
}

export const RevisionFlowView: React.FC<{
  /** 当前版本的 docx 字节（拿不到 = null，宿主退回页面视图） */
  load: () => Promise<Uint8Array | null>;
  /** 换了就重新取、重新渲染（文件变了） */
  reloadKey: unknown;
  items: RevItem[];
  /** 修订是对着哪一份文字层算的（PdfView 的当前文字层） */
  cur: RevBase;
  display: 'all' | 'simple';
  actions: RevActions | null;
  /** 点修订线（所有标记下）：跳到这一处 */
  onBar: (id: string) => void;
  /** 取不到 / 渲染不了 docx：宿主退回页面视图并说原因 */
  onUnavailable: (why: string) => void;
  /** 已有的批注（不给 = 没有批注层） */
  quotes?: FlowQuote[];
}> = ({ load, reloadKey, items, cur, display, actions, onBar, onUnavailable, quotes = [] }) => {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  /** docx-preview 渲染出来的那份（没插修订的干净 HTML）—— 每次修订变了从它重新插 */
  const [html, setHtml] = useState<string | null>(null);
  const [bars, setBars] = useState<RevBar[]>([]);
  const blocksRef = useRef<Map<string, Element>>(new Map());
  /**
   * 正在写的那一条的框贴在哪：那段字（按原文 + 上下文在流式正文里找回来、标出来的 `<mark>`）此刻的矩形（`getClientRects`，
   * 相对 `.rev-flow-wrap`；正文是 CSS zoom，量出来的就是缩放后的位置）—— 重新插修订、缩放、栏宽变了、换显示模式都重新量（`measure`）。
   */
  const [boxAt, setBoxAt] = useState<{ rects: FloatRect[]; area: { w: number; h: number } } | null>(null);
  const measureRef = useRef<() => void>(() => {});
  /** 批注状态标记挂在哪（每次重新插修订都会换一批节点） */
  const [slots, setSlots] = useState<Array<{ key: string; el: HTMLElement }>>([]);
  const loadRef = useRef(load);
  loadRef.current = load;
  const unavailableRef = useRef(onUnavailable);
  unavailableRef.current = onUnavailable;
  /** docx 的页宽（px，缩放前）和预览栏给修订视图的宽度 —— 两者定整体缩放（docxScale） */
  const [pageW, setPageW] = useState(0);
  const [availW, setAvailW] = useState(0);
  const zoomZ = usePreviewZoom().z;
  const scale = docxScale(availW, pageW, zoomZ);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const update = () => {
      const cs = getComputedStyle(wrap);
      setAvailW(wrap.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0));
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const bytes = await loadRef.current();
        if (!live) return;
        if (!bytes) { unavailableRef.current(t('The document could not be read for the revision view')); return; }
        const { renderAsync } = await import('docx-preview');
        const stage = document.createElement('div');
        await renderAsync(bytes, stage, stage, {
          /* 按 docx 的真实页面排：页宽 / 页高 / 页边距（sectPr）、分节、分页符（含 Word 上次排版记下的分页）都保留 */
          className: 'kx-docx', inWrapper: true, ignoreWidth: false, ignoreHeight: false, breakPages: true,
          ignoreLastRenderedPageBreak: false, renderHeaders: false, renderFooters: false, renderChanges: false, renderComments: false,
          useBase64URL: true,
        });
        /* docx 指定的字体本机没有时按系统近似的字体排（宋体 → Songti SC / SimSun 等），少和 Word 的断行不一样 */
        applyFontFallbacks(stage);
        if (live) setHtml(stage.innerHTML);
      } catch (err: any) {
        if (live) unavailableRef.current(t('The revision view could not render this document: {err}', { err: String(err?.message || err).slice(0, 120) }));
      }
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  const sig = items.map((x) => `${x.id}${x.recent ? '*' : ''}`).join('|');
  const qsig = quotes.map((q) => `${q.key}:${q.kind}:${q.active ? 1 : 0}:${q.quote}`).join('|');
  useLayoutEffect(() => {
    const box = boxRef.current;
    const wrap = wrapRef.current;
    if (!box || !wrap || html === null) return;
    box.innerHTML = html;
    setPageW(docxPageWidthPx(Array.from(box.querySelectorAll<HTMLElement>('section.kx-docx')).map((s) => ({ styleWidth: s.style.width, offsetWidth: s.offsetWidth }))));
    const recent = new Set(items.filter((x) => x.recent).map((x) => x.id));
    const res = applyFlow(box, items, cur, { recent: (id) => recent.has(id) });
    /* 已有的批注：按原文 + 上下文找回那一处标出来，状态标记接在后面 */
    const nextSlots: Array<{ key: string; el: HTMLElement }> = [];
    for (const q of quotes) {
      const last = markFlowText(box, q.quote, q.before, q.after, () => {
        const m = document.createElement('mark');
        m.className = `rev-quote rev-quote-${q.kind}${q.active ? ' active' : ''}`;
        m.dataset.quoteKey = q.key;
        return m;
      });
      if (!last) continue;
      const slot = document.createElement('span');
      slot.className = 'rev-quote-slot';
      last.parentNode!.insertBefore(slot, last.nextSibling);
      nextSlots.push({ key: q.key, el: slot });
    }
    setSlots(nextSlots);
    blocksRef.current = new Map(res.placed.filter((p) => p.block).map((p) => [p.id, p.block!]));
    /* 修订线：竖向按段落量，横向放在那一页的左边距里（缩放之后的位置） */
    const boxQ = quotes.find((q) => q.box);
    const measure = () => {
      const w0 = wrap.getBoundingClientRect().left;
      setBars(barsFromPlaced(res.placed, wrap, (id) => recent.has(id)).map((b) => {
        const page = blocksRef.current.get(b.id)?.closest('section.kx-docx') as HTMLElement | null | undefined;
        return page ? { ...b, left: docxBarLeft(page.getBoundingClientRect().left - w0, cssLengthPx(page.style.paddingLeft) ?? 0, scaleRef.current) } : b;
      }));
      if (!boxQ) { setBoxAt(null); return; }
      const w = wrap.getBoundingClientRect();
      const rects: FloatRect[] = Array.from(box.querySelectorAll(`mark[data-quote-key="${CSS.escape(boxQ.key)}"]`))
        .flatMap((m) => Array.from(m.getClientRects()))
        .filter((rc) => rc.width > 0 && rc.height > 0)
        .map((rc) => ({ x: rc.left - w.left, y: rc.top - w.top, w: rc.width, h: rc.height }));
      setBoxAt({ rects, area: { w: w.width, h: w.height } });
    };
    measureRef.current = measure;
    measure();
    /* 图片加载、面板拖宽之后段落位置会变：重新量修订线 */
    const ro = new ResizeObserver(() => measure());
    ro.observe(box);
    return () => { ro.disconnect(); measureRef.current = () => {}; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, sig, cur, qsig]);

  /* 换显示模式（所有标记 ↔ 简单标记）：删除藏起来 / 露出来，修订线重新量 */
  useLayoutEffect(() => { measureRef.current(); }, [display]);
  /* 整体缩放变了（预览栏拉宽 / 用户缩放，正文是 CSS zoom）：段落的位置变了、ResizeObserver 不一定报 —— 修订线重新量 */
  useLayoutEffect(() => { measureRef.current(); }, [scale]);
  /*
    **就绪事件**：docx-preview 渲染完（html）、修订插好、量出页宽、按预览栏宽度算好缩放（pageW / availW 都有了）之后才发 ——
    App 收到再按阅读位置的锚点（第几页 + 页内比例）定位；之后缩放 / 栏宽 / 修订变了、换显示模式也再发一次。
  */
  useLayoutEffect(() => {
    if (html !== null && pageW > 0 && availW > 0) signalPreviewReady(wrapRef.current);
  }, [html, sig, qsig, pageW, scale, display]); // eslint-disable-line react-hooks/exhaustive-deps
  const byId: Record<string, RevItem> = Object.fromEntries(items.map((x) => [x.id, x]));
  const pop = useRevHoverPop(() => boxRef.current, byId, actions);
  return (
    <div className="rev-flow-wrap" ref={wrapRef}>
      {html === null && <p className="rv-pdf-progress">{t('Preparing the revision view…')}</p>}
      <RevFlowBars bars={bars} onBar={(id, ids) => {
        /* 简单标记：点修订线展开 / 收起这一段的修订（展开的整段删除露出来，重新量线）；所有标记：跳到这一处 */
        if (display === 'simple') { toggleRevBlocks(blocksRef.current, ids); measureRef.current(); return; }
        onBar(id);
      }} />
      <div ref={boxRef} className={`rev-flow kx-docx-host${display === 'simple' ? ' rev-simple' : ''}`} style={{ zoom: scale }} />
      {pop}
      {/*
        正在写的那一条的框：贴在那段字正下方（放不下正上方），和页面视图同一套（`FloatBox`）。在流式正文里**找不回**那段字
        （文档刚被改过）时，贴在可见区最上面那一行 —— 不再停靠到修订视图顶部。
      */}
      {(() => {
        const q = quotes.find((x) => x.box);
        if (!q || !boxAt) return null;
        const host = wrapRef.current?.closest('.rv-pdf-pages') as HTMLElement | null;
        const topY = host && wrapRef.current ? host.getBoundingClientRect().top - wrapRef.current.getBoundingClientRect().top + 8 : 8;
        const rects = boxAt.rects.length ? boxAt.rects : [{ x: 8, y: Math.max(0, topY), w: 0, h: 0 }];
        return <FloatBox rects={rects} area={boxAt.area} containerSel=".rev-flow-wrap">{q.box}</FloatBox>;
      })()}
      {slots.map((sl) => {
        const q = quotes.find((x) => x.key === sl.key);
        return q?.badge ? createPortal(q.badge, sl.el, sl.key) : null;
      })}
    </div>
  );
};
