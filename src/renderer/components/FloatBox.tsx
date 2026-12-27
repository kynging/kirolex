import React, { useLayoutEffect, useRef, useState } from 'react';
import { placeQuoteFloat, floatMaxWidth, type FloatRect } from '../quoteFloat';

/**
 * **贴着选区的输入框**（💬 / ＋ / ✎，页面视图和修订视图共用）—— 第 14 轮：「输入框应该正好在选中的内容下方，如果下方空间不够就正好上方」。
 * `rects` 是选区在 `container`（`containerSel`，框的定位父级）里的像素矩形；框是那里面的浮层，跟着内容一起滚（不钉在屏幕上）。
 * 位置按 `placeQuoteFloat` 算，**按预览栏可见区**判断上下（滚动容器 `.rv-pdf-pages`）：打开 / 选区换了 / 版面变了（缩放、栏宽）时定一次
 * 上下，滚动时不来回翻（框跟着选区滚走）；横向夹在看得见的那一段里，横着滚时跟着收。上下都放不下时限高、框内部滚动。
 */
export const FloatBox: React.FC<{
  rects: FloatRect[]; area: { w: number; h: number }; containerSel: string; children: React.ReactNode;
  /**
   * 冻住（第 21 轮：用户正在输入法组字）：框**实际**的位置、上下、限宽限高都停在冻住那一刻 —— 这期间框自己变高（字多了一行）、
   * 栏宽变了、可见区变了都不重摆，组字结束（解冻）再按最新的摆。
   */
  frozen?: boolean;
}> = ({ rects, area, containerSel, children, frozen }) => {
  const ref = useRef<HTMLDivElement | null>(null);
  /*
    先按一个常见大小摆（还没量到）；**第一遍只放一个空壳**、量出可见区之后才把框里的东西挂上 ——
    框里的输入框是 autoFocus 的，挂上时要已经在看得见的位置，不然浏览器为了让它露出来会把预览栏滚走（选区跟着跑掉）。
  */
  const [size, setSize] = useState({ w: 440, h: 130 });
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      if (!el.childElementCount) return;
      const r = el.getBoundingClientRect();
      /* 限了高之后 r.height 是被限的那个高度 —— 拿内容本来的高度（scrollHeight）判断放不放得下，空间变大了能放开 */
      const h = Math.max(r.height, el.scrollHeight);
      setSize((cur) => (Math.abs(cur.w - r.width) > 0.5 || Math.abs(cur.h - h) > 0.5 ? { w: r.width, h } : cur));
    };
    measure();
    /* 写着写着框变高了（换行）也重新摆 —— 翻到上面的那种要往上挪 */
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const sig = rects.map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}`).join('|');
  const [view, setView] = useState<{ left: number; right: number; top: number; bottom: number } | undefined>(undefined);
  useLayoutEffect(() => {
    const el = ref.current;
    const box = el?.parentElement?.closest(containerSel) as HTMLElement | null;
    const host = el?.closest('.rv-pdf-pages') as HTMLElement | null;
    setReady(true);
    if (!box || !host) return;
    const visible = () => {
      const p = box.getBoundingClientRect();
      const h = host.getBoundingClientRect();
      return { left: Math.round(h.left - p.left), right: Math.round(h.left + host.clientWidth - p.left), top: Math.round(h.top - p.top), bottom: Math.round(h.top + host.clientHeight - p.top) };
    };
    /* 上下：现在定（选区 / 版面 / 框大小变了才重定）；左右：横着滚的时候跟着收 */
    setView(visible());
    const onScroll = () => {
      const next = visible();
      setView((cur) => (cur && cur.left === next.left && cur.right === next.right ? cur : cur ? { ...cur, left: next.left, right: next.right } : next));
    };
    host.addEventListener('scroll', onScroll, { passive: true });
    return () => host.removeEventListener('scroll', onScroll);
  }, [area.w, area.h, sig, size.h, containerSel]);
  /* 最宽 = 看得见的那一块（窄栏里页放大后 CSS 的 100% 是放大后的页宽，会超出栏）；变窄后字折行、ResizeObserver 量出新高度再判上下 */
  const maxW = floatMaxWidth({ view, area, margin: 4 });
  const at = placeQuoteFloat({ rects, box: { w: Math.min(size.w, maxW), h: size.h }, area, view, gap: 6, margin: 4 });
  /* 冻住期间用冻住那一刻的摆法（没冻住时每次都记下最新的） */
  const shownRef = useRef<{ at: typeof at; maxW: number } | null>(null);
  if (!frozen || !shownRef.current) shownRef.current = { at, maxW };
  const shown = shownRef.current;
  return (
    <div
      ref={ref}
      className={`pv-quote-float${shown.at?.above ? ' above' : ''}${shown.at?.maxH ? ' capped' : ''} nopan nodrag`}
      style={{ left: shown.at?.left ?? 0, top: shown.at?.top ?? 0, maxWidth: shown.maxW, visibility: shown.at ? undefined : 'hidden', ...(shown.at?.maxH ? { maxHeight: shown.at.maxH, overflowY: 'auto' as const } : {}) }}
    >{ready ? children : null}</div>
  );
};

