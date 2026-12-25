/**
 * **预览栏原地缩放**（2026-12-25：「review 现在无法缩放」）—— PURE。
 *
 * 第 7 轮去掉了点页弹出的放大层之后，页宽永远等于预览栏宽度：栏窄时字太小、也没法放大看细节。这里不恢复弹层，
 * 而是像 Word / 浏览器 PDF 查看器那样在预览栏里**原地**缩放：Word / PPT / PDF 的页面视图、Word 的修订流式视图、
 * 文本 / Markdown 预览共用同一个缩放比。
 *
 * 缩放比是相对「适合宽度」的倍数：页面宽 = 缩放比 × 适合宽度（PDF 按这个宽度重画 canvas，见 `PdfView`）；
 * 流式视图和文本用 CSS zoom。「适合宽度」（默认）= 1，但它跟着预览栏宽度走、显示成「适合宽度」而不是 100%。
 * 按（会话, 文件）记住（`ui-state`，重启还在）；新打开的文件没有记录 = 适合宽度。
 */

export type ZoomValue = 'fit' | number;

/** 下拉里的档位（加「适合宽度」）；− / ＋ 和 Ctrl/⌘ + = / − 按它跳 */
export const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3] as const;
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 3;

export function clampZoom(n: number): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n));
}

/** 实际的倍数（适合宽度 = 1） */
export function zoomFactor(v: ZoomValue | null | undefined): number {
  return typeof v === 'number' ? clampZoom(v) : 1;
}

/** − / ＋：跳到下一档 / 上一档（从适合宽度出发按 100% 算）；到头就停在头 */
export function stepZoom(v: ZoomValue, dir: 1 | -1): number {
  const f = zoomFactor(v);
  const eps = 0.001;
  if (dir > 0) return ZOOM_STEPS.find((s) => s > f + eps) ?? ZOOM_MAX;
  return [...ZOOM_STEPS].reverse().find((s) => s < f - eps) ?? ZOOM_MIN;
}

/**
 * Ctrl/⌘ + 滚轮、触控板捏合（Electron 里是带 ctrlKey 的 wheel）：连续缩放 —— 往上滚（deltaY < 0）放大。
 * 一格鼠标滚轮（deltaY ≈ 100）大约 ×1.28；捏合的 deltaY 很小，缩得细。
 */
export function wheelZoom(v: ZoomValue, deltaY: number): number {
  const f = zoomFactor(v);
  return Math.round(clampZoom(f * Math.exp(-deltaY / 400)) * 1000) / 1000;
}

/** 显示的百分比（适合宽度给 null —— 调用方显示「适合宽度」） */
export function zoomPercent(v: ZoomValue): string | null {
  return v === 'fit' ? null : `${Math.round(zoomFactor(v) * 100)}%`;
}

/**
 * **缩放后保持阅读位置**：以指针（或视口中心）为锚 —— 锚点下面的那一点缩放前后在屏幕上不动。
 * `left/top` = 滚动容器此刻的 scrollLeft / scrollTop，`px/py` = 锚点在容器可见区域里的位置，`ratio` = 新倍数 / 旧倍数。
 */
export function anchorScroll(o: { left: number; top: number; px: number; py: number; ratio: number }): { left: number; top: number } {
  return {
    left: Math.max(0, (o.left + o.px) * o.ratio - o.px),
    top: Math.max(0, (o.top + o.py) * o.ratio - o.py),
  };
}

/** 存在哪一格：（会话, 文件） */
export function previewZoomKey(sessionId: string | null | undefined, path: string): string {
  return `${sessionId || ''}\n${path}`;
}

/** ui-state 里的键（整张表一份） */
export const PREVIEW_ZOOM_STORE = 'kirolex-preview-zoom';
/** 最多记多少份文件（最早记的先丢） */
export const PREVIEW_ZOOM_KEEP = 300;

/** 读：坏值当没有；只认档位范围里的数 */
export function readZoomStore(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return {};
    const out: Record<string, number> = {};
    for (const [k, n] of Object.entries(v)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = clampZoom(n);
    return out;
  } catch { return {}; }
}

/** 写一格：适合宽度 = 删掉这一格（默认就是它）；超过 `PREVIEW_ZOOM_KEEP` 份丢最早的 */
export function writeZoomStore(map: Record<string, number>, key: string, v: ZoomValue): Record<string, number> {
  const next = { ...map };
  delete next[key];
  if (v !== 'fit') next[key] = clampZoom(v);
  const keys = Object.keys(next);
  for (let i = 0; i < keys.length - PREVIEW_ZOOM_KEEP; i += 1) delete next[keys[i]];
  return next;
}

/** 屏幕上的一个框（getBoundingClientRect 的那几项） */
export interface ZoomRect { left: number; top: number; width: number; height: number }

/**
 * **按内容锚点补偿滚动**（缩放前后保持正在读的那一处）：缩放前记下指针 / 视口中心 `at`（屏幕坐标）落在哪个东西上、
 * 落在它里面的哪个比例（`fx`/`fy`，PDF 是那一页、流式正文 / 文本是那个字所在的那一行）；缩放、排好版之后量那个东西的
 * **实际**位置 `rect`，把滚动挪到让那一点回到 `at` 底下。不靠「滚动量 × 倍数」：页间距、页底工具、讲稿栏不跟着缩放，
 * 流式正文还会重新换行，那个倍数关系不成立。
 */
export function compensateScroll(o: {
  left: number; top: number; at: { x: number; y: number }; fx: number; fy: number; rect: ZoomRect;
}): { left: number; top: number } {
  const x = o.rect.left + o.fx * o.rect.width;
  const y = o.rect.top + o.fy * o.rect.height;
  return { left: Math.max(0, o.left + (x - o.at.x)), top: Math.max(0, o.top + (y - o.at.y)) };
}
