import { compensateScroll, type ZoomRect } from './previewZoom.ts';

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

/* ── 阅读位置（切会话 / 关开预览栏 / 重启之后回到原处）：同一套「按内容锚点、按实际布局补偿」，存的是能落盘的那一份 ─────────── */

/**
 * **能落盘的内容锚点**（按（会话, 文件）存进标签存档，见 `sessionFileTabs.ts`）—— 视口顶边落在哪：
 *   - 有分页的（PDF / PPT / Word 页面视图的 `.pv-pdf-box`、Word 修订视图按真实页面分的 `section.kx-docx`）：第几页 + 页内比例（0–1）+ 一共几页；
 *   - 再记一份块（段落 / 标题 / 列表项 / 代码块 / 表格行…）：第几块 + 块内比例 —— 文本 / Markdown 只有这个；Word 修订视图没分页时用它；
 *   - 块是 `pre`（纯文本 / 代码预览整份文件就是一个 pre）时再记**字的位置**：视口顶边那一行开头是这个 pre 里第几个字（`chr`，
 *     修订视图插进去的删除文字不算）+ 在那一行里的比例（`lf`）—— 长短行混着的文件重新断行之后，按整块高度的比例会差好几行，按字不会。
 * 不存像素：缩放比、预览栏宽度、「修订 | 最终效果」、修订视图 ↔ 页面视图一换，像素就对不上了，页号 / 块号 / 字还是那一处。
 */
export interface ReadAnchor { page?: number; pages?: number; pf?: number; block?: number; bf?: number; chr?: number; lf?: number; cy?: number }

const PAGE_SEL = '.pv-pdf-box, section.kx-docx';
const BLOCK_SEL = 'p, li, h1, h2, h3, h4, h5, h6, pre, blockquote, tr, img, hr';
/** 不算块的：修订视图插进去的整段删除（最终效果下没有它，算进去块号就错开）、修订条 / 修订线这些界面零件 */
const SKIP_SEL = '.rev-del-block, .pv-rev-bar, .rev-flow-bars, .pv-change-bar, .pv-rev-panel, .pv-rev-menu, .pv-rev-hover, .rev-flow-quote-dock';

const shown = (el: Element) => { const r = el.getBoundingClientRect(); return r.height > 0 || r.width > 0; };
function visibleAll(host: Element, sel: string): Element[] {
  return Array.from(host.querySelectorAll(sel)).filter((el) => !el.closest(SKIP_SEL) && shown(el));
}
const clamp01 = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
/** 数字位置时不算的文字：修订视图插进去的删除（最终效果下没有）、⚠、批注状态标记 */
const SKIP_TEXT_SEL = 'del.rev-del, .rev-warn, .rev-quote-slot, .rev-quote-status';
function countableTexts(block: Element): Text[] {
  const out: Text[] = [];
  /* 4 = NodeFilter.SHOW_TEXT（不依赖全局的 NodeFilter） */
  const walk = (block.ownerDocument || document).createTreeWalker(block, 4);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) if (!(n.parentElement?.closest(SKIP_TEXT_SEL))) out.push(n as Text);
  return out;
}
/**
 * 视口顶边那一行开头的字：pre 里第几个字（不算的文字跳过）+ 在那一行里的比例；量不到 = null。
 * 顶上可能盖着钉住的工具条（💬 批注 / 原文那一行是 sticky 的）：那一点底下不是正文就往下挪着试（最多 160px），
 * 试中的那一点离顶边多远记在 `cy` 里（界面零件的高度，不是正文的位置），定位时按同一点对齐。
 */
function charAt(block: Element, x: number, y: number): { chr: number; lf: number; cy: number } | null {
  for (let dy = 0; dy <= 160; dy += 6) {
    const caret = (document as any).caretRangeFromPoint?.(x, y + dy) as Range | null | undefined;
    const node = caret?.startContainer;
    if (!caret || !node || node.nodeType !== Node.TEXT_NODE || !block.contains(node)) continue;
    let chr = 0;
    for (const t of countableTexts(block)) {
      if (t === node) {
        const r = textRect(t, caret.startOffset);
        return { chr: chr + caret.startOffset, lf: r ? clamp01((y + dy - r.top) / r.height) : 0, cy: dy };
      }
      chr += t.data.length;
    }
  }
  return null;
}
/** 第 chr 个字此刻在哪（那一行的框）；字没了（文件变短）就用最后一个字 */
function charRect(block: Element, chr: number): DOMRect | null {
  const texts = countableTexts(block);
  let left = chr;
  for (const t of texts) {
    if (left <= t.data.length && (left < t.data.length || t === texts[texts.length - 1])) return textRect(t, left);
    left -= t.data.length;
  }
  const last = texts[texts.length - 1];
  return last ? textRect(last, last.data.length) : null;
}

/** 视口顶边以下第一个（底边过了顶边的）—— 它就是此刻「正在看」的那一页 / 那一块 */
function firstAt(list: Element[], y: number): { i: number; f: number } | null {
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i].getBoundingClientRect();
    if (r.bottom > y) return { i, f: r.height > 0 ? clamp01((y - r.top) / r.height) : 0 };
  }
  return null;
}

/** 记：滚动容器 `host` 此刻视口顶边落在哪一页 / 哪一块（什么都量不到 = null，调用方不记） */
export function captureReadAnchor(host: HTMLElement): ReadAnchor | null {
  const y = host.getBoundingClientRect().top + 1;
  const out: ReadAnchor = {};
  const pages = visibleAll(host, PAGE_SEL);
  const p = firstAt(pages, y);
  if (p) { out.page = p.i; out.pf = p.f; out.pages = pages.length; }
  const blocks = visibleAll(host, BLOCK_SEL);
  const b = firstAt(blocks, y);
  if (b) {
    out.block = b.i; out.bf = b.f;
    const el = blocks[b.i];
    if (el.tagName === 'PRE') {
      const c = charAt(el, el.getBoundingClientRect().left + 2, Math.max(y, el.getBoundingClientRect().top + 1));
      if (c) { out.chr = c.chr; out.lf = c.lf; if (c.cy) out.cy = c.cy; }
    }
  }
  return p || b ? out : null;
}

/** 锚点在此刻的布局里对应哪个元素的哪个比例（按页优先；没分页 / 页数对不上时按块，再不行按全文比例落到那一页里） */
export function resolveReadAnchor(host: HTMLElement, a: ReadAnchor): { el: Element; f: number; exact?: boolean } | null {
  const pages = visibleAll(host, PAGE_SEL);
  if (pages.length && a.page !== undefined) {
    /* 这边只有一页（修订视图没分页）、那边是多页：块号更准就用块，没有块按全文比例 */
    if (pages.length === 1 && (a.pages ?? 1) > 1) {
      const blocks = a.block !== undefined ? visibleAll(host, BLOCK_SEL) : [];
      if (blocks.length) return { el: blocks[Math.min(a.block!, blocks.length - 1)], f: clamp01(a.bf ?? 0) };
      return { el: pages[0], f: clamp01((a.page + clamp01(a.pf ?? 0)) / (a.pages ?? 1)) };
    }
    /* 反过来：那边是没分页的一整张（修订视图）、这边多页：按全文比例落到对应那一页 */
    if (pages.length > 1 && (a.pages ?? 0) === 1) {
      const g = clamp01(a.pf ?? 0) * pages.length;
      const k = Math.min(pages.length - 1, Math.floor(g));
      return { el: pages[k], f: clamp01(g - k) };
    }
    const i = Math.min(Math.max(0, a.page), pages.length - 1);
    return { el: pages[i], f: i === a.page ? clamp01(a.pf ?? 0) : 1 };
  }
  if (a.block !== undefined) {
    const blocks = visibleAll(host, BLOCK_SEL);
    if (blocks.length) {
      const i = Math.min(Math.max(0, a.block), blocks.length - 1);
      return { el: blocks[i], f: i === a.block ? clamp01(a.bf ?? 0) : 1, exact: i === a.block };
    }
  }
  return null;
}

/**
 * 滚回锚点：按目标此刻的**实际**位置补偿（`compensateScroll`，和缩放同一个算法）—— 那一页 / 那一块的那个比例回到视口顶边。
 * 目标还没有高度（页还没量出来、内容还没渲染）→ false，等下一次就绪事件再来。
 */
export function applyReadAnchor(host: HTMLElement, a: ReadAnchor): boolean {
  const hit = resolveReadAnchor(host, a);
  if (!hit) return false;
  const box = hit.el.getBoundingClientRect();
  if (!(box.height > 0)) return false;
  /* pre 里记了字的位置：按那个字此刻所在的那一行定（重新断行也对）；量不到才按整块高度的比例 */
  const line = hit.exact && a.chr !== undefined && hit.el.tagName === 'PRE' ? charRect(hit.el, a.chr) : null;
  const rect = line ?? box;
  const f = line ? clamp01(a.lf ?? 0) : hit.f;
  const top0 = host.getBoundingClientRect().top + 1;
  const to = compensateScroll({ left: host.scrollLeft, top: host.scrollTop, at: { x: rect.left, y: top0 + (line ? a.cy ?? 0 : 0) }, fx: 0, fy: f, rect });
  if (Math.abs(host.scrollTop - to.top) > 1) host.scrollTop = to.top;
  return true;
}

/** 存档里读出来的锚点：坏的 / 旧存档没有 = null */
export function cleanReadAnchor(v: unknown): ReadAnchor | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const int = (x: unknown) => (typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : undefined);
  const fr = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? clamp01(x) : undefined);
  const out: ReadAnchor = {};
  const page = int(o.page);
  if (page !== undefined) { out.page = page; out.pf = fr(o.pf) ?? 0; const n = int(o.pages); if (n) out.pages = n; }
  const block = int(o.block);
  if (block !== undefined) {
    out.block = block; out.bf = fr(o.bf) ?? 0;
    const chr = int(o.chr);
    if (chr !== undefined) {
      out.chr = chr; out.lf = fr(o.lf) ?? 0;
      const cy = typeof o.cy === 'number' && Number.isFinite(o.cy) ? Math.min(160, Math.max(0, Math.round(o.cy))) : 0;
      if (cy) out.cy = cy;
    }
  }
  return out.page !== undefined || out.block !== undefined ? out : null;
}

/**
 * **预览就绪事件**：目标内容排好了（PdfView 某一页有了真实高度 / 宽度变了；Word 修订视图 docx-preview 渲染完、分页和缩放排好；
 * 文本 / Markdown 的修订插好）—— 冒泡到预览栏，App 收到再按锚点定位（不靠定时重试碰运气）。
 */
export const PREVIEW_READY = 'kx-preview-ready';
/** 用元素自己那个窗口的 CustomEvent 造（iframe / 测试环境里全局的那个和元素不是一家，dispatchEvent 不认） */
function bubble(el: Element | null | undefined, type: string): void {
  if (!el) return;
  const W = (el.ownerDocument?.defaultView as unknown as { CustomEvent?: typeof CustomEvent } | null)?.CustomEvent || CustomEvent;
  el.dispatchEvent(new W(type, { bubbles: true }));
}
export function signalPreviewReady(el: Element | null | undefined): void {
  bubble(el, PREVIEW_READY);
}
/** 预览自己要跳到某处（逐处跳转、自动跳到最新改动）：App 把接下来那一下滚动记成新的阅读位置 */
export const PREVIEW_JUMP = 'kx-preview-jump';
export function signalPreviewJump(el: Element | null | undefined): void {
  bubble(el, PREVIEW_JUMP);
}

/*
  **阅读位置单独落盘**（不跟着「开着哪些标签」走）：关掉标签 / 关掉预览栏只是不再开着，那份文件看到哪还记着 ——
  重启之后再打开它，照样回到原处。ui-state 里一张表：（会话, 文件）键（`previewZoomKey`）→ 锚点。
*/
export const READ_ANCHOR_STORE = 'kirolex-read-anchors';
/** 最多记多少份文件（最早记的先丢） */
export const READ_ANCHOR_KEEP = 300;

/** 读：坏值当没有 */
export function readAnchorStore(raw: string | null | undefined): Record<string, ReadAnchor> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, ReadAnchor> = {};
    for (const [k, a] of Object.entries(v)) { const c = cleanReadAnchor(a); if (c) out[k] = c; }
    return out;
  } catch { return {}; }
}

/** 写一格：刚记的挪到最后；超过 `READ_ANCHOR_KEEP` 份丢最早的 */
export function writeAnchorStore(map: Record<string, ReadAnchor>, key: string, a: ReadAnchor): Record<string, ReadAnchor> {
  const next = { ...map };
  delete next[key];
  const c = cleanReadAnchor(a);
  if (c) next[key] = c;
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - READ_ANCHOR_KEEP; i += 1) delete next[keys[i]];
  return next;
}
