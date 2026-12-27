import React, { useLayoutEffect, useRef, useState } from 'react';
import { FloatBox } from './FloatBox';
import type { FloatRect } from '../quoteFloat';

/**
 * **正在写的那个选区框（💬 / ＋ / ✎）的固定落脚处**（第 21 轮：「修改过程中会打断正在写的 comment」）。
 *
 * 以前框挂在页的文字层下面（页文字没取到 / 原文找不到时又退到页底下那一栏）：前一条意见改完文档、预览重取 PDF，
 * 页文字先清空 → 框被卸载，新文字到了再挂回来 —— 光标、输入法组字、框内滚动全丢；原文刚好被改掉就再也不出来。
 *
 * 现在：PdfView 在滚动容器 `.rv-pdf-pages` 里放一个**不随页 / 修订视图重画**的空层（`.pv-open-layer`），ReviewPane 用 portal
 * 把框渲染进去 —— 组件实例和 DOM 节点从打开到关上一直是同一个。这里只负责**摆**：
 *   · 按锚点（`target`：第几页、那一页文字里的 [start, end)、原文）量出选区此刻的位置 —— 页面视图量那一页的文字层，修订视图量
 *     流式正文里那段字的高亮（`mark[data-quote-key]`）；量不出来（页文字还在核对、文字层还是上一版的、原文找不到了）**沿用上一次的位置**；
 *   · 用户正在输入法组字（compositionstart … compositionend）时不挪：锚点不重量、框实际的位置 / 上下 / 限宽限高冻住（`FloatBox` 的 `frozen`）、
 *     顶上的提示行也先不换（不把正在拼字的 textarea 往下推）—— 组字结束再按最新的摆、换提示；
 *   · 摆法照第 14–20 轮（`FloatBox`：选区正下方，放不下正上方）。
 * `notice` 是框顶上的那一行（原文已被改动时的提示和两个选项），和框里的东西一起放，不另起一个节点。
 */
export interface OpenBoxTarget { key: string; page: number; start: number; end: number; quote: string }

const squash = (s: string) => String(s || '').replace(/\s+/g, '');

/** 文字层里的叶子（文字节点、`<br>`）—— 和 PdfView 的 `layerLeaves` 同一个口径：拼起来就是这一页的文字 */
function leavesOf(root: Element): Array<{ node: Node; len: number }> {
  const out: Array<{ node: Node; len: number }> = [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 1 | 4);   // NodeFilter.SHOW_ELEMENT | SHOW_TEXT
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeType === 3) out.push({ node: n, len: (n as Text).data.length });
    else if ((n as Element).tagName === 'BR') out.push({ node: n, len: 1 });
  }
  return out;
}

/** 选区此刻在屏幕上的那几块（client 坐标）；量不出来 = null */
export function targetClientRects(host: Element, t: OpenBoxTarget): DOMRect[] | null {
  /* 修订视图（Word 流式）：那段字的高亮 */
  const flow = host.querySelector('.rev-flow-wrap');
  if (flow) {
    const marks = Array.from(flow.querySelectorAll('mark[data-quote-key]')).filter((m) => (m as HTMLElement).dataset.quoteKey === t.key);
    const rects = marks.flatMap((m) => Array.from(m.getClientRects()));
    return rects.length ? rects : null;
  }
  const layer = host.querySelector(`.textLayer[data-quote-page="${t.page}"]`);
  if (!layer) return null;
  const leaves = leavesOf(layer);
  const text = leaves.map((l) => (l.node.nodeType === 3 ? (l.node as Text).data : '\n')).join('');
  /* 文字层还是上一版的（新一版还没排好）：偏移对不上原文 —— 不量，沿用上一次的位置 */
  if (squash(text.slice(t.start, t.end)) !== squash(t.quote)) return null;
  const out: DOMRect[] = [];
  let acc = 0;
  for (const leaf of leaves) {
    const from = acc;
    acc += leaf.len;
    if (leaf.node.nodeType !== 3 || acc <= t.start || from >= t.end) continue;
    const r = layer.ownerDocument.createRange();
    r.setStart(leaf.node, Math.max(0, t.start - from));
    r.setEnd(leaf.node, Math.min(leaf.len, t.end - from));
    for (const c of Array.from(r.getClientRects())) if (c.width >= 0.5 && c.height >= 0.5) out.push(c);
  }
  return out.length ? out : null;
}

const sigOf = (rs: FloatRect[]) => rs.map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`).join('|');

export const OpenBoxLayer: React.FC<{
  /** 选区此刻在哪；null = 此刻量不了（页文字还在核对 / 原文找不到了）—— 框留在原处 */
  target: OpenBoxTarget | null;
  /** 从来没量到过位置时（打开时页文字就没有）先放在这一页的左上角 */
  page: number;
  notice?: React.ReactNode;
  children: React.ReactNode;
}> = ({ target, page, notice, children }) => {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [placed, setPlaced] = useState<{ rects: FloatRect[]; area: { w: number; h: number } } | null>(null);
  const composingRef = useRef(false);
  /* 组字中（冻住框的实际位置、提示行也先不换 —— 不把 textarea 往下推） */
  const [composing, setComposing] = useState(false);
  const noticeRef = useRef<React.ReactNode>(notice);
  if (!composing) noticeRef.current = notice;
  const targetRef = useRef(target);
  targetRef.current = target;
  const pageRef = useRef(page);
  pageRef.current = page;
  const measureRef = useRef<() => void>(() => {});
  measureRef.current = () => {
    const wrap = wrapRef.current;
    /* 组字中不挪 —— 组字结束（compositionend）再量 */
    if (!wrap || composingRef.current) return;
    const layer = wrap.parentElement;
    const host = layer?.closest('.rv-pdf-pages');
    if (!layer || !host) return;
    const base = layer.getBoundingClientRect();
    const area = { w: host.scrollWidth, h: host.scrollHeight };
    const t = targetRef.current;
    const client = t ? targetClientRects(host, t) : null;
    let rects: FloatRect[] | null = client ? client.map((c) => ({ x: c.left - base.left, y: c.top - base.top, w: c.width, h: c.height })) : null;
    if (!rects) {
      setPlaced((cur) => {
        if (cur) return Math.abs(cur.area.w - area.w) > 0.5 || Math.abs(cur.area.h - area.h) > 0.5 ? { ...cur, area } : cur;
        /* 第一次就量不到：放在那一页的左上角（找不到页就放在看得见的地方的左上角） */
        const box = host.querySelector(`.textLayer[data-quote-page="${pageRef.current}"]`)?.closest('.pv-pdf-box')
          || host.querySelectorAll('.pv-pdf-box')[pageRef.current - 1];
        const b = box?.getBoundingClientRect();
        const h = host.getBoundingClientRect();
        const spot = b ? { x: b.left - base.left + 16, y: b.top - base.top + 16 } : { x: h.left - base.left + 8, y: h.top - base.top + 8 };
        return { rects: [{ ...spot, w: 1, h: 1 }], area };
      });
      return;
    }
    setPlaced((cur) => (cur && sigOf(cur.rects) === sigOf(rects!) && Math.abs(cur.area.w - area.w) <= 0.5 && Math.abs(cur.area.h - area.h) <= 0.5 ? cur : { rects: rects!, area }));
  };
  /* 每次重画都量一下（很便宜：一页文字层里的一段）—— 锚点、页文字、版面变了都会让上层重画 */
  useLayoutEffect(() => { measureRef.current(); });
  /* 文字层重排、修订视图重新插标记、缩放改了页的尺寸：上层不一定重画，看 DOM 变化（自己这个框里的变化不算） */
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const host = wrap?.parentElement?.closest('.rv-pdf-pages');
    if (!wrap || !host) return;
    let frame = 0;
    const later = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measureRef.current(); }); };
    const mo = new MutationObserver((records) => { if (records.some((r) => !wrap.contains(r.target))) later(); });
    mo.observe(host, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'] });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(later) : null;
    ro?.observe(host);
    return () => { mo.disconnect(); ro?.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, []);
  return (
    <div
      ref={wrapRef}
      className="pv-open-box"
      /* 此刻按哪几块摆的（排查 / 测试看：组字中不变、重载后跟着锚点变） */
      data-anchor={placed ? sigOf(placed.rects) : undefined}
      onCompositionStart={() => { composingRef.current = true; setComposing(true); }}
      onCompositionEnd={() => { composingRef.current = false; setComposing(false); measureRef.current(); }}
    >
      {placed && (
        <FloatBox rects={placed.rects} area={placed.area} containerSel=".pv-open-layer" frozen={composing}>
          {noticeRef.current}
          {children}
        </FloatBox>
      )}
    </div>
  );
};
