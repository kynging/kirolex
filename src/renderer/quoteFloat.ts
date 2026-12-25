/**
 * **选中文字批注的框放在哪**（2026-12-24 第 11 轮：「输入框要出现在选中的文字下面，不要放到这一页的下面」）—— PURE。
 *
 * 坐标都是**页这一格**（`.pv-pdf-box`）里的像素：框是那一格里的浮层，跟着页一起滚，不是钉在窗口上。
 * 选区的矩形由文字层按页上比例量出来（`PdfTextLayer`），换算成像素再交进来 —— 预览栏变宽、文字层重画之后重新算一次就对得上。
 */

export interface FloatRect { x: number; y: number; w: number; h: number }

/**
 * 选区矩形 → 框的位置：选区**最后一行**的底边往下 `gap`、左边对齐选区**起点**；下面放不下（超出这一格底边）就翻到
 * 选区第一行上方；上下都放不下还是放下面（宁可超出这一页，也不盖住选中的字）。左右夹在这一格里（留 `margin`），
 * 框比这一格还宽就贴左边。`box` 还没量出来（0×0）时也照样给位置 —— 量完再算一次。没有矩形 → null。
 */
export function placeQuoteFloat(o: {
  rects: FloatRect[]; box: { w: number; h: number }; area: { w: number; h: number }; gap?: number; margin?: number;
  /**
   * 这一页**看得见**的那一段（横向，页内像素）—— 预览栏放大之后页比栏宽、横着滚，框要夹在看得见的那一段里
   * （不出预览栏）；不给 = 整页都看得见。
   */
  view?: { left: number; right: number };
}): { left: number; top: number; above: boolean } | null {
  if (!o.rects.length) return null;
  const gap = o.gap ?? 6;
  const margin = o.margin ?? 4;
  const first = o.rects[0];
  const last = o.rects[o.rects.length - 1];
  const lo = Math.max(0, o.view?.left ?? 0) + margin;
  const hi = Math.min(o.area.w, o.view?.right ?? o.area.w) - margin;
  const maxLeft = hi - o.box.w;
  const left = maxLeft < lo ? lo : Math.min(Math.max(first.x, lo), maxLeft);
  const below = last.y + last.h + gap;
  const above = first.y - gap - o.box.h;
  if (below + o.box.h > o.area.h - margin && above >= margin) return { left, top: above, above: true };
  return { left, top: below, above: false };
}

/** 状态标记放在这段高亮最后一块的末尾（右上角）—— 占这一页宽高的比例。没有矩形 → null。 */
export function quoteBadgeSpot(rects: FloatRect[]): { x: number; y: number } | null {
  if (!rects.length) return null;
  const last = rects[rects.length - 1];
  return { x: last.x + last.w, y: last.y };
}
