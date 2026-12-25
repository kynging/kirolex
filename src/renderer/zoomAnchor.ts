import type { ZoomRect } from './previewZoom';

/**
 * 预览栏缩放时的**内容锚点**（DOM 那一半；补偿的算法在 `previewZoom.compensateScroll`，纯的、有测试）。
 *
 * 缩放前：指针 / 视口中心底下是什么 —— PDF / Office 页面视图记**那一页**（`.pv-pdf-box`）和点在页里的比例；
 * 流式正文（Word 修订视图）、文本 / Markdown 记**那个字**（文字节点 + 偏移，`caretRangeFromPoint`）和点在那一行里的比例 ——
 * 重新换行之后同一个字跑到哪一行都量得出来。都找不到 → null（调用方退回按倍数算）。
 */
export type ZoomAnchor =
  | { kind: 'el'; el: Element; fx: number; fy: number }
  | { kind: 'text'; node: Text; offset: number; fx: number; fy: number };

function textRect(node: Text, offset: number): DOMRect | null {
  const r = document.createRange();
  const at = Math.min(offset, node.data.length);
  r.setStart(node, at);
  r.setEnd(node, Math.min(at + 1, node.data.length));
  if (r.collapsed && at > 0) r.setStart(node, at - 1);
  const rect = r.getBoundingClientRect();
  return rect.height > 0 ? rect : null;
}

const frac = (v: number, a: number, len: number) => (len > 0 ? (v - a) / len : 0);

export function captureZoomAnchor(host: HTMLElement, at: { x: number; y: number }): ZoomAnchor | null {
  const hit = document.elementFromPoint(at.x, at.y);
  if (!hit || !host.contains(hit)) return null;
  const page = hit.closest('.pv-pdf-box');
  if (page && host.contains(page)) {
    const r = page.getBoundingClientRect();
    return { kind: 'el', el: page, fx: frac(at.x, r.left, r.width), fy: frac(at.y, r.top, r.height) };
  }
  const caret = (document as any).caretRangeFromPoint?.(at.x, at.y) as Range | null | undefined;
  const node = caret?.startContainer;
  if (caret && node && node.nodeType === Node.TEXT_NODE && host.contains(node)) {
    const r = textRect(node as Text, caret.startOffset);
    if (r) return { kind: 'text', node: node as Text, offset: caret.startOffset, fx: frac(at.x, r.left, r.width), fy: frac(at.y, r.top, r.height) };
  }
  const r = hit.getBoundingClientRect();
  return r.height > 0 ? { kind: 'el', el: hit, fx: frac(at.x, r.left, r.width), fy: frac(at.y, r.top, r.height) } : null;
}

/** 缩放、排好版之后，锚点此刻在哪（量不到了 → null） */
export function zoomAnchorRect(a: ZoomAnchor): ZoomRect | null {
  if (a.kind === 'el') {
    if (!a.el.isConnected) return null;
    const r = a.el.getBoundingClientRect();
    return r.height > 0 ? r : null;
  }
  if (!a.node.isConnected) return null;
  return textRect(a.node, a.offset);
}
