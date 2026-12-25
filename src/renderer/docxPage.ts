/**
 * **Word 修订视图按 docx 的真实页面排版**（第 17 轮：「拉宽的话每一行上显示的字也很多，应该和原本 Word 的实际效果保持一致」）—— PURE。
 *
 * docx-preview 按 docx 里 sectPr 的页宽 / 页高 / 页边距排每一页（`ignoreWidth: false`、`breakPages: true`），页宽是固定的物理宽度，
 * 所以断行只取决于 docx 本身，和预览栏多宽无关；预览栏宽度只决定**整体缩放**（CSS zoom）：
 *   最终比例 = 适合宽度系数（一页正好放满预览栏）× 预览栏缩放比（`previewZoom.ts`，适合宽度 = 1）。
 * 不另做一套缩放：用户的 − 100%▾ ＋ / ⌘+滚轮还是那一个比例，这里只把它乘到「适合宽度」上（`docxScale`）。
 */

/** 1pt = 96/72 px（CSS 像素） */
export const PT_PX = 96 / 72;

/** CSS 长度 → px（docx-preview 写的是 pt；也认 px / in / cm / mm）；认不出 = null */
export function cssLengthPx(v: string | null | undefined): number | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*(pt|px|in|cm|mm)?\s*$/i.exec(String(v ?? ''));
  if (!m) return null;
  const n = Number(m[1]);
  switch ((m[2] || 'px').toLowerCase()) {
    case 'pt': return n * PT_PX;
    case 'in': return n * 96;
    case 'cm': return (n * 96) / 2.54;
    case 'mm': return (n * 96) / 25.4;
    default: return n;
  }
}

/** 页宽（px）：各节（section）里最宽的那一页；按 docx-preview 写在 style 上的物理宽度认，没有再用量出来的宽度 */
export function docxPageWidthPx(pages: Array<{ styleWidth?: string | null; offsetWidth?: number }>): number {
  let w = 0;
  for (const p of pages) w = Math.max(w, cssLengthPx(p.styleWidth) ?? p.offsetWidth ?? 0);
  return w;
}

/** 纸张左右各留多少（px，缩放前的预览栏像素）：页边阴影不贴边 */
export const DOCX_GUTTER = 8;

/** 适合宽度系数：一页（加左右留白）正好放满预览栏；量不到页宽 / 栏宽时 = 1 */
export function docxFitScale(availPx: number, pagePx: number): number {
  if (!(pagePx > 0) || !(availPx > 0)) return 1;
  return Math.max(0.05, (availPx - 2 * DOCX_GUTTER) / pagePx);
}

/** **最终比例**（唯一算它的地方）：适合宽度系数 × 预览栏缩放比（适合宽度 = 1） */
export function docxScale(availPx: number, pagePx: number, userZoom: number): number {
  const z = Number.isFinite(userZoom) && userZoom > 0 ? userZoom : 1;
  return docxFitScale(availPx, pagePx) * z;
}

/** 修订线放在纸张左边距里：页左边（预览栏坐标）+ 左边距的一半（缩放后），至少离纸边 4px */
export function docxBarLeft(pageLeft: number, marginLeftPx: number, scale: number): number {
  return pageLeft + Math.max(4, (marginLeftPx * scale) / 2);
}

/*
  **字体回退**：docx 里指定的字体本机没有时（macOS 没有宋体 / 微软雅黑 / 等线，Windows 没有苹方……），按系统近似的字体排，
  尽量少和 Word 的断行不一样。只在原来的字体后面补候选，不内置字体文件。
*/
const SONG = ['SimSun', 'Songti SC', 'STSong', 'serif'];
const YAHEI = ['Microsoft YaHei', 'PingFang SC', 'Hiragino Sans GB', 'sans-serif'];
const DENGXIAN = ['DengXian', 'PingFang SC', 'Microsoft YaHei', 'sans-serif'];
const HEI = ['SimHei', 'Heiti SC', 'PingFang SC', 'Microsoft YaHei', 'sans-serif'];
const KAI = ['KaiTi', 'Kaiti SC', 'STKaiti', 'serif'];
const FANGSONG = ['FangSong', 'STFangsong', 'serif'];
const FONT_FALLBACKS: Record<string, string[]> = {
  '宋体': SONG, simsun: SONG, '新宋体': SONG, nsimsun: SONG,
  '微软雅黑': YAHEI, 'microsoft yahei': YAHEI,
  '等线': DENGXIAN, dengxian: DENGXIAN, '等线 light': DENGXIAN, 'dengxian light': DENGXIAN,
  '黑体': HEI, simhei: HEI,
  '楷体': KAI, kaiti: KAI, '楷体_gb2312': KAI,
  '仿宋': FANGSONG, fangsong: FANGSONG, '仿宋_gb2312': FANGSONG,
  calibri: ['Calibri', 'Carlito', 'Helvetica Neue', 'Arial', 'sans-serif'],
  'calibri light': ['Calibri Light', 'Calibri', 'Carlito', 'Helvetica Neue', 'Arial', 'sans-serif'],
  arial: ['Arial', 'Helvetica', 'Liberation Sans', 'sans-serif'],
  cambria: ['Cambria', 'Caladea', 'Georgia', 'serif'],
  'times new roman': ['Times New Roman', 'Times', 'Liberation Serif', 'serif'],
};
const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui']);
const quoteFamily = (f: string) => (GENERIC.has(f) ? f : `'${f.replace(/'/g, '')}'`);

/** 一个 font-family 值补上回退：原来的那几个在前，认识的字体各自的近似字体接在后面（去重）；有 var() 的不动 */
export function withFontFallbacks(value: string): string {
  if (/var\(/i.test(value)) return value;
  const names = value.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  const seen = new Set(names.map((n) => n.toLowerCase()));
  const extra: string[] = [];
  for (const n of names) {
    for (const f of FONT_FALLBACKS[n.toLowerCase()] || []) {
      if (seen.has(f.toLowerCase())) continue;
      seen.add(f.toLowerCase());
      extra.push(f);
    }
  }
  if (!extra.length) return value;
  /* 通用族（serif / sans-serif）放最后 */
  const generic = extra.filter((f) => GENERIC.has(f));
  const named = extra.filter((f) => !GENERIC.has(f));
  return [value.trim(), ...named.map(quoteFamily), ...generic.slice(0, 1)].join(', ');
}

/** 样式表文字里的 font-family（和主题字体变量 --docx-…-font）都补上回退 */
export function cssWithFontFallbacks(css: string): string {
  return css
    .replace(/(font-family\s*:\s*)([^;}]+)/gi, (_m, head: string, v: string) => head + withFontFallbacks(v))
    .replace(/(--docx-[\w-]+-font\s*:\s*)([^;}]+)/g, (_m, head: string, v: string) => head + withFontFallbacks(v));
}

/** docx-preview 渲染出来的那棵树：行内 style 和 <style> 里的字体都补上回退 */
export function applyFontFallbacks(root: Element): void {
  for (const s of Array.from(root.querySelectorAll('style'))) s.textContent = cssWithFontFallbacks(s.textContent || '');
  for (const el of Array.from(root.querySelectorAll<HTMLElement>('[style*="font-family"]'))) {
    const v = el.style.fontFamily;
    if (v) el.style.fontFamily = withFontFallbacks(v);
  }
}
