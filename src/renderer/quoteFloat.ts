/**
 * **选中文字批注的框放在哪**（第 11 轮：「输入框要出现在选中的文字下面」；第 14 轮：正好贴在下方，不够就正好上方）—— PURE。
 *
 * 坐标都是**页这一格**（`.pv-pdf-box`）里的像素：框是那一格里的浮层，跟着页一起滚，不是钉在窗口上。
 * 选区的矩形由文字层按页上比例量出来（`PdfTextLayer`），换算成像素再交进来 —— 预览栏变宽、文字层重画之后重新算一次就对得上。
 */

export interface FloatRect { x: number; y: number; w: number; h: number }

/**
 * 选区矩形 → 框的位置（第 14 轮：「输入框应该正好在选中的内容下方，如果下方空间不够就正好上方」）：
 *   · 框顶边 = 选区**最后一行**底边 + `gap`，左边对齐选区**起点**（超出看得见的右边就往左收，比可见宽度还宽就贴左边）；
 *   · 下方放不下（框底会超出**预览栏可见区** `view.bottom`）→ 整个放到选区正上方（框底边 = 选区**第一行**顶边 − `gap`）；
 *   · 上下都放不下 → 放在空间大的那一边，给 `maxH`（框内部滚动）—— 不盖住选中的字。
 * `view` 不给 = 整块 `area` 都看得见。`box` 还没量出来（0×0）时照样给位置，量完再算一次。没有矩形 → null。
 */
export function placeQuoteFloat(o: {
  rects: FloatRect[]; box: { w: number; h: number }; area: { w: number; h: number }; gap?: number; margin?: number;
  /**
   * 看得见的那一块（和 `rects` 同一套坐标）—— 横向：预览栏放大之后页比栏宽、横着滚，框夹在看得见的那一段里；
   * 纵向：预览栏可见区的上下边（判断下面 / 上面放不放得下用它，不用窗口高度）。
   */
  view?: { left: number; right: number; top?: number; bottom?: number };
}): { left: number; top: number; above: boolean; maxH?: number } | null {
  if (!o.rects.length) return null;
  const gap = o.gap ?? 6;
  const margin = o.margin ?? 4;
  const first = o.rects[0];
  const last = o.rects[o.rects.length - 1];
  const lo = Math.max(0, o.view?.left ?? 0) + margin;
  const hi = Math.min(o.area.w, o.view?.right ?? o.area.w) - margin;
  const maxLeft = hi - o.box.w;
  const left = maxLeft < lo ? lo : Math.min(Math.max(first.x, lo), maxLeft);
  const vTop = (o.view?.top ?? 0) + margin;
  const vBottom = (o.view?.bottom ?? o.area.h) - margin;
  const below = last.y + last.h + gap;
  const aboveEdge = first.y - gap;
  const spaceBelow = vBottom - below;
  const spaceAbove = aboveEdge - vTop;
  if (o.box.h <= spaceBelow) return { left, top: below, above: false };
  if (o.box.h <= spaceAbove) return { left, top: aboveEdge - o.box.h, above: true };
  /* 上下都放不下：空间大的那一边，框内部滚动（再小也留一点，不至于缩成一条线） */
  if (spaceBelow >= spaceAbove) return { left, top: below, above: false, maxH: Math.max(60, Math.floor(spaceBelow)) };
  const maxH = Math.max(60, Math.floor(spaceAbove));
  return { left, top: aboveEdge - maxH, above: true, maxH };
}

/**
 * 框（和工具条）最宽多宽：**看得见的那一块**的宽度减两边留白（和 `placeQuoteFloat` 夹左右用同一套 lo / hi）。
 * 框的 CSS 宽度是相对定位父级（放大后的页 / 流式正文）算的，窄预览栏里把页放大之后会比栏还宽 —— 按这个限宽，
 * 框里的字折行、量出新高度再判上下（审查意见：保存 / 取消跑到看不见的地方）。
 */
export function floatMaxWidth(o: { view?: { left: number; right: number }; area: { w: number; h: number }; margin?: number }): number {
  const margin = o.margin ?? 4;
  const lo = Math.max(0, o.view?.left ?? 0) + margin;
  const hi = Math.min(o.area.w, o.view?.right ?? o.area.w) - margin;
  return Math.max(120, Math.floor(hi - lo));
}

/** 页上比例坐标（占页宽高）→ 这一页此刻的像素坐标 —— 缩放、栏宽变了之后按新的 `area` 再换一次就对得上 */
export function fracToPx(rects: FloatRect[], area: { w: number; h: number }): FloatRect[] {
  return rects.map((b) => ({ x: b.x * area.w, y: b.y * area.h, w: b.w * area.w, h: b.h * area.h }));
}

/** 状态标记放在这段高亮最后一块的末尾（右上角）—— 占这一页宽高的比例。没有矩形 → null。 */
export function quoteBadgeSpot(rects: FloatRect[]): { x: number; y: number } | null {
  if (!rects.length) return null;
  const last = rects[rects.length - 1];
  return { x: last.x + last.w, y: last.y };
}
