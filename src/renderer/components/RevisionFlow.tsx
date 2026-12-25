/**
 * **Word 类文件的修订视图**（照 Word「所有标记」）—— 可重排的流式视图：docx-preview（MIT）在浏览器端把 docx 渲染成 HTML
 * （段落、标题、列表、表格、字体样式都在；.doc / .odt / .rtf 由主进程先经 soffice 转成 docx），再把「基准 → 当前」的修订
 * **直接插进文字流**（`revisionFlow.ts`）：删除 / 被替换的原文是原位置的 `<del>`（修订色删除线，占正常宽度、把后面的字往后推），
 * 新文字是 `<ins>`（修订色下划线，无底色无框），修改 = 先 del 后 ins；有改动的段落左边距一条修订线（点它跳到这一处）。
 * 悬停 / 点中一处出「✓ 接受 / ↶ 拒绝」小浮层；简单标记下正文只显示当前版本，点修订线展开那一段的修订。
 * 对不上的那几处在段末标 ⚠、由审阅窗格列出。
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { usePreviewZoom } from '../previewZoomContext';
import { applyFlow, markFlowText } from '../revisionFlow';
import type { RevBase, RevItem } from '../revisionModel';
import { RevFlowBars, barsFromPlaced, toggleRevBlocks, useRevHoverPop, type RevActions, type RevBar } from './RevisionUi';

/**
 * 已有的批注（页面视图里选字提的意见）在修订视图里怎么画：它的原文 + 前后上下文（按上下文在正文里找回那一处，标黄 / 删除线 / 插入色），
 * 状态标记（排队中 / 在改 / 改好了 / 没改成，悬停看详情）接在后面。
 */
export interface FlowQuote { key: string; kind: string; quote: string; before: string; after: string; active?: boolean; badge?: React.ReactNode }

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
  const measureRef = useRef<() => void>(() => {});
  /** 批注状态标记挂在哪（每次重新插修订都会换一批节点） */
  const [slots, setSlots] = useState<Array<{ key: string; el: HTMLElement }>>([]);
  const loadRef = useRef(load);
  loadRef.current = load;
  const unavailableRef = useRef(onUnavailable);
  unavailableRef.current = onUnavailable;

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
          className: 'kx-docx', inWrapper: false, ignoreWidth: true, ignoreHeight: true, breakPages: false,
          ignoreLastRenderedPageBreak: true, renderHeaders: false, renderFooters: false, renderChanges: false, renderComments: false,
          useBase64URL: true,
        });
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
    const measure = () => setBars(barsFromPlaced(res.placed, wrap, (id) => recent.has(id)));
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
  /* 预览栏缩放（正文是 CSS zoom）：段落的位置变了、ResizeObserver 不一定报 —— 修订线重新量 */
  const zoomZ = usePreviewZoom().z;
  useLayoutEffect(() => { measureRef.current(); }, [zoomZ]);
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
      <div ref={boxRef} className={`rev-flow kx-docx-host${display === 'simple' ? ' rev-simple' : ''}`} />
      {pop}
      {slots.map((sl) => {
        const q = quotes.find((x) => x.key === sl.key);
        return q?.badge ? createPortal(q.badge, sl.el, sl.key) : null;
      })}
    </div>
  );
};
