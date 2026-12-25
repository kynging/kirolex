/**
 * **Word / PPT / PDF 预览：一页里具体改了哪几个字** —— PURE，有测试（`tests/pdfTextDiff.test.ts`）。
 *
 * 页级指纹（`PrintBaseline`）先筛出变了的页；对这些页，用 pdf.js 的 `page.getTextContent()` 取新旧两版的文字项
 * （带位置和宽高），这里：
 *   1. **按行合并**：基线差不多高的文字项是一行（`groupLines`），行内按 x 排，中间有空隙补一个空格；
 *   2. **行 diff**：两版的行文字按行比（`diffForPreview`，增 / 删 / 改 / 移动）；
 *   3. **行内字符 diff**：改了的那几行一一配对，按字比（`aiChanges.diffChanges` 拿每个字当一行），只标改了的那几个字；
 *   4. 出**矩形**：新增 / 修改的字的框（新版页上的位置），删除的地方一道细线（新版里原文该在的位置）+ 原文。
 * 矩形用**占页宽 / 页高的比例**表示 —— 缩略图和放大看的单页画的大小不同，叠上去都对得上。
 *
 * 退回页级（`fallback`）：取文字失败、没有文字（扫描件 / 纯图片页）、单页文字项超过 `MAX_PAGE_ITEMS`。
 */
import { diffChanges } from './aiChanges.ts';
import { diffForPreview } from './previewChanges.ts';

/**
 * 一个文字项（页面坐标，scale = 1，y 向下；`y` 是这一项的上沿）。`cw` = 每个字的相对宽度（量出来的字形宽度，可选）——
 * 有它就按它分这一项的宽度，没有就平分（比例字体平分会偏一点）。
 */
export interface PdfTextItem { str: string; x: number; y: number; w: number; h: number; cw?: number[] }

/** 一行：拼好的文字 + 每个字的框（和 `Array.from(text)` 一个字一个框，一一对应） */
export interface PdfLine { text: string; boxes: Array<{ x: number; y: number; w: number; h: number }> }

export type PdfMarkKind = 'add' | 'mod' | 'del';

/** 一块标记（比例坐标：0–1）。`change` = 它属于这一页的第几处改动（逐处跳转按它）。 */
export interface PdfMark { kind: PdfMarkKind; x: number; y: number; w: number; h: number; change: number; original?: string }

export type PageTextDiff =
  | { fallback: false; marks: PdfMark[]; changes: number }
  | { fallback: true; reason: 'no-text' | 'too-many-items' | 'error' };

/** 单页文字项多过这么多就不逐字比（大表格 / 密排页），退回页级 */
export const MAX_PAGE_ITEMS = 5000;

/**
 * pdf.js 的文字项 → 我们的文字项。`transform` 是 pdf.js 的 [a, b, c, d, e, f]（已经乘过 viewport 的那个，y 向下、e/f 是基线起点），
 * 高度取字号（c、d 的长度），没有就用 item.height。空串的（换行标记）丢掉。
 */
export function toTextItems(
  raw: Array<{ str?: string; width?: number; height?: number; tx: number[] }>,
  measure?: (str: string) => number[] | null,
): PdfTextItem[] {
  const out: PdfTextItem[] = [];
  for (const it of raw) {
    const str = String(it?.str ?? '');
    if (!str.trim()) continue;
    const t = it.tx;
    if (!Array.isArray(t) || t.length < 6 || !t.every(Number.isFinite)) continue;
    const fontH = Math.hypot(t[2], t[3]) || Number(it.height) || 0;
    if (!(fontH > 0)) continue;
    const w = Math.max(0, Number(it.width) || 0);
    const cw = measure?.(str);
    out.push({ str, x: t[4], y: t[5] - fontH, w, h: fontH, ...(cw && cw.length === Array.from(str).length ? { cw } : {}) });
  }
  return out;
}

/** 文字项按行合并：基线（下沿）相差不到半个字高算同一行；行按从上到下、行内按从左到右。 */
export function groupLines(items: PdfTextItem[]): PdfLine[] {
  const sorted = [...items].sort((a, b) => (a.y + a.h) - (b.y + b.h) || a.x - b.x);
  const rows: PdfTextItem[][] = [];
  for (const it of sorted) {
    const base = it.y + it.h;
    const row = rows[rows.length - 1];
    if (row) {
      const ref = row[0];
      if (Math.abs(ref.y + ref.h - base) < Math.min(ref.h, it.h) * 0.5) { row.push(it); continue; }
    }
    rows.push([it]);
  }
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    let text = '';
    const boxes: PdfLine['boxes'] = [];
    let prev: PdfTextItem | null = null;
    for (const it of row) {
      if (prev) {
        const gap = it.x - (prev.x + prev.w);
        /* 两项之间有明显空隙、而且两边都不是空白 → 补一个空格（它的框就是那段空隙） */
        if (gap > Math.min(prev.h, it.h) * 0.2 && !/\s$/.test(text) && !/^\s/.test(it.str)) {
          text += ' ';
          boxes.push({ x: prev.x + prev.w, y: Math.min(prev.y, it.y), w: gap, h: Math.max(prev.h, it.h) });
        }
      }
      const chars = Array.from(it.str);
      /* 每个字占多宽：有量出来的字形宽度就按比例分这一项的宽度，没有就平分 */
      const rel = it.cw && it.cw.length === chars.length ? it.cw : chars.map(() => 1);
      const sum = rel.reduce((a, b) => a + b, 0) || 1;
      let cx = it.x;
      chars.forEach((ch, i) => {
        text += ch;
        const w = (it.w * rel[i]) / sum;
        boxes.push({ x: cx, y: it.y, w, h: it.h });
        cx += w;
      });
      prev = it;
    }
    return { text, boxes };
  });
}

type Rect = { x: number; y: number; w: number; h: number };

function union(boxes: Rect[]): Rect | null {
  if (!boxes.length) return null;
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.w));
  const y1 = Math.max(...boxes.map((b) => b.y + b.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 一行里连着的几个字分成一段段（同一行内不同位置的改动各出一个框） */
function runs(indices: number[]): number[][] {
  const out: number[][] = [];
  for (const i of [...indices].sort((a, b) => a - b)) {
    const last = out[out.length - 1];
    if (last && last[last.length - 1] === i - 1) last.push(i); else out.push([i]);
  }
  return out;
}

/** 删除标记：一道细线，宽度给一小截（比例坐标里再换算） */
const DEL_W = 24;

/**
 * 同一行改了：按字比，只标改了的那几个字。新版里新增 / 改掉的字出框（kind = mod）；只删了字没加的地方出一道细线（原文挂上）。
 * 字太多（LCS 超上限）时 `diffChanges` 自己退化成整段一处 —— 那就整行标。
 */
function charMarks(oldLine: PdfLine, newLine: PdfLine): Array<{ kind: PdfMarkKind; rect: Rect; original?: string }> {
  const a = Array.from(oldLine.text);
  const b = Array.from(newLine.text);
  const out: Array<{ kind: PdfMarkKind; rect: Rect; original?: string }> = [];
  /* 每个字当一行交给行 diff（字里本来就没有换行：toTextItems 丢掉了空串，换行不会出现在一行文字里） */
  for (const c of diffChanges(a.join('\n'), b.join('\n'))) {
    const added = c.to >= c.from;
    const original = c.origTo >= c.origFrom ? a.slice(c.origFrom - 1, c.origTo).join('') : '';
    if (added) {
      const idx: number[] = [];
      for (let i = c.from - 1; i < c.to; i += 1) idx.push(i);
      for (const run of runs(idx)) {
        const rect = union(run.map((i) => newLine.boxes[i]).filter(Boolean));
        if (rect) out.push({ kind: 'mod', rect, ...(original ? { original } : {}) });
      }
    } else if (original) {
      /* 纯删字：在新版里原文该在的位置（下一个字的左边，或者这一行的末尾）留细线 */
      const at = newLine.boxes[c.from - 1] || newLine.boxes[newLine.boxes.length - 1];
      if (at) {
        const x = newLine.boxes[c.from - 1] ? at.x : at.x + at.w;
        out.push({ kind: 'del', rect: { x, y: at.y, w: 0, h: at.h }, original });
      }
    }
  }
  return out;
}

/**
 * 一页的新旧两版文字项 → 标记。`page` = 新版这一页的宽高（scale = 1），用来换成比例坐标。
 * 没有文字（扫描件 / 纯图片）或文字项太多 → `fallback`（调用方退回页级标注）。
 */
export function diffPageText(before: PdfTextItem[] | null, after: PdfTextItem[] | null, page: { width: number; height: number }): PageTextDiff {
  if (!before || !after) return { fallback: true, reason: 'error' };
  if (before.length > MAX_PAGE_ITEMS || after.length > MAX_PAGE_ITEMS) return { fallback: true, reason: 'too-many-items' };
  if (!before.length && !after.length) return { fallback: true, reason: 'no-text' };
  if (!(page.width > 0) || !(page.height > 0)) return { fallback: true, reason: 'error' };
  const oldLines = groupLines(before);
  const newLines = groupLines(after);
  const diff = diffForPreview(oldLines.map((l) => l.text).join('\n'), newLines.map((l) => l.text).join('\n'));
  if (diff.skipped) return { fallback: true, reason: 'too-many-items' };
  const marks: PdfMark[] = [];
  const W = page.width;
  const H = page.height;
  const push = (kind: PdfMarkKind, r: Rect, change: number, original?: string) => {
    const w = kind === 'del' ? Math.max(r.w, DEL_W) : r.w;
    marks.push({ kind, x: r.x / W, y: r.y / H, w: w / W, h: r.h / H, change, ...(original ? { original } : {}) });
  };
  /* 删掉的几行在新版里该在哪：第 L 行之前那条缝（第 L 行的上沿；超出末尾就是最后一行的下沿） */
  const gapAt = (line: number): Rect => {
    const next = newLines[line - 1];
    if (next) { const r = union(next.boxes)!; return { x: r.x, y: r.y, w: 0, h: Math.max(2, r.h * 0.15) }; }
    const last = newLines[newLines.length - 1];
    const r = last ? union(last.boxes)! : { x: W * 0.08, y: H * 0.08, w: 0, h: 0 };
    return { x: r.x, y: r.y + r.h, w: 0, h: Math.max(2, r.h * 0.15) };
  };
  diff.hunks.forEach((h, change) => {
    if (h.kind === 'del') {
      push('del', gapAt(h.from), change, h.original);
      return;
    }
    const newRange = newLines.slice(h.from - 1, h.to);
    if (h.kind === 'add' || h.kind === 'move') {
      for (const l of newRange) { const r = union(l.boxes); if (r) push('add', r, change); }
      if (h.kind === 'move' && h.movedFromAt) push('del', gapAt(h.movedFromAt), change, h.original);
      return;
    }
    /* mod：几行旧的对几行新的，一一配对逐字比；多出来的新行算新增、多出来的旧行在后面留一道删除线 */
    const oldRange = h.original.split('\n');
    const pairs = Math.min(oldRange.length, newRange.length);
    for (let i = 0; i < pairs; i += 1) {
      const oldLine = oldLines.find((l) => l.text === oldRange[i]) || { text: oldRange[i], boxes: [] };
      for (const m of charMarks(oldLine, newRange[i])) push(m.kind, m.rect, change, m.original);
    }
    for (const l of newRange.slice(pairs)) { const r = union(l.boxes); if (r) push('add', r, change); }
    if (oldRange.length > pairs) push('del', gapAt(h.to + 1), change, oldRange.slice(pairs).join('\n'));
  });
  return { fallback: false, marks, changes: diff.hunks.length };
}

/** 这一处改动在页上的位置（第一个标记的框）—— 逐处跳转滚到它 */
export function changeAnchor(marks: PdfMark[], change: number): PdfMark | undefined {
  return marks.find((m) => m.change === change);
}

/** 取字的结果：文字项，或者这一页文字项太多（没有做任何转换、测量就退回页级） */
export type ExtractedText = { items: PdfTextItem[]; tooMany?: false } | { items: null; tooMany: true };

/** 转换 / 量字形宽度时每处理这么多项歇一下（把主线程让出去） */
export const EXTRACT_BATCH = 400;

/**
 * **一页 `getTextContent()` 的结果 → 文字项**，带性能保护（测试守着）：
 *   - 先数：原始文字项超过 `MAX_PAGE_ITEMS` 就**立刻**退回（`tooMany`）—— 不做坐标换算、不拆字、不量字形宽度；
 *   - 允许处理的页按 `EXTRACT_BATCH` 分批转换，批与批之间 `pause()` 让出主线程。
 * `transform` 把 pdf.js 的文字矩阵换到页面坐标（`pdfjs.Util.transform(viewport.transform, …)`），`measure(font, str)` 量每个字的宽度
 * （拿不到给 null，退回平分），都由调用方注入 —— 这样这里不依赖 pdf.js / canvas，能直接测。
 */
export async function extractPageItems(
  rawItems: Array<{ str?: string; width?: number; height?: number; transform?: number[]; fontName?: string }>,
  io: {
    transform: (m: number[]) => number[];
    measure: (font: string | undefined, str: string) => number[] | null;
    pause: () => Promise<void>;
    maxItems?: number;
    batch?: number;
  },
): Promise<ExtractedText> {
  const max = io.maxItems ?? MAX_PAGE_ITEMS;
  if (rawItems.length > max) return { items: null, tooMany: true };
  const batch = Math.max(1, io.batch ?? EXTRACT_BATCH);
  const out: PdfTextItem[] = [];
  for (let i = 0; i < rawItems.length; i += 1) {
    const it = rawItems[i];
    if (String(it?.str ?? '').trim()) {
      const tx = io.transform(Array.isArray(it?.transform) ? it.transform : []);
      out.push(...toTextItems([{ str: it.str, width: it.width, height: it.height, tx }], (str) => io.measure(it.fontName, str)));
    }
    if ((i + 1) % batch === 0 && i + 1 < rawItems.length) await io.pause();
  }
  return { items: out };
}

/* ── 修订模式（revisionModel.ts）：累计改动 → 页上的标记 ─────────────────────────── */

/** 当前版本整份文档的一行：第几页、这一行（字和每个字的框，页面坐标 scale = 1） */
export interface FlatLine { page: number; line: PdfLine }

/**
 * 页上的一块修订标记（比例坐标 0–1）：
 *   - `add` / `mod`：新文字的框（绿底 + 下划线）；
 *   - `del`：行内删掉了几个字 —— 原文该在的位置一个红色插入符（`w = 0`）；
 *   - `delblock`：整行 / 整段删掉了 —— 原位置一条细的红色虚线（`h = 0`）。
 * `label`：原文标签挂在哪（这一处的第一块才有；新增没有原文就没有）；`lineKey` = 同一行的标签一起排开。
 */
export interface RevMark {
  id: string; kind: 'add' | 'mod' | 'del' | 'delblock';
  x: number; y: number; w: number; h: number;
  anchor: boolean;
  label?: { x: number; y: number; lineKey: string };
}

/** 每页的修订标记。`items` 的行号 / 列号是 `flat`（当前版本所有页的行连起来）里的；`size` = 每页 scale = 1 时多大 */
export function revisionMarks(
  items: Array<{ id: string; kind: 'add' | 'del' | 'mod'; from: number; to: number; col?: [number, number]; whole: boolean }>,
  flat: FlatLine[], size: Record<number, { width: number; height: number }>,
): Record<number, RevMark[]> {
  const out: Record<number, RevMark[]> = {};
  const push = (page: number, m: RevMark) => { (out[page] ||= []).push(m); };
  const frac = (page: number, r: Rect) => {
    const s = size[page];
    return s && s.width > 0 && s.height > 0 ? { x: r.x / s.width, y: r.y / s.height, w: r.w / s.width, h: r.h / s.height } : null;
  };
  for (const it of items) {
    let first = true;
    const add = (page: number, kind: RevMark['kind'], r: Rect, lineIdx: number, withLabel: boolean) => {
      const f = frac(page, r);
      if (!f) return;
      push(page, { id: it.id, kind, ...f, anchor: first, ...(first && withLabel ? { label: { x: f.x, y: f.y, lineKey: `${page}:${lineIdx}` } } : {}) });
      first = false;
    };
    if (!it.whole && it.col) {
      const fl = flat[it.from - 1];
      if (!fl) continue;
      const [c0, c1] = it.col;
      const boxes = fl.line.boxes;
      if (c1 > c0) {
        const r = union(boxes.slice(c0, c1).filter(Boolean));
        if (r) add(fl.page, it.kind === 'add' ? 'add' : 'mod', r, it.from, it.kind === 'mod');
      } else {
        const at = boxes[c0] || boxes[boxes.length - 1];
        if (at) add(fl.page, 'del', { x: boxes[c0] ? at.x : at.x + at.w, y: at.y, w: 0, h: at.h }, it.from, true);
      }
      continue;
    }
    if (it.kind === 'del') {
      /* 整行 / 整段删掉：落在当前版本里它后面那一行的上沿；删到末尾就是最后一行的下沿 */
      const next = flat[it.from - 1];
      const prev = flat[it.from - 2];
      const ref = next || prev;
      if (!ref) continue;
      const r = union(ref.line.boxes);
      if (!r) continue;
      add(ref.page, 'delblock', { x: r.x, y: next ? r.y : r.y + r.h, w: r.w, h: 0 }, next ? it.from : it.from - 1, true);
      continue;
    }
    for (let l = it.from; l <= it.to; l += 1) {
      const fl = flat[l - 1];
      const r = fl ? union(fl.line.boxes) : null;
      if (fl && r) add(fl.page, it.kind === 'add' ? 'add' : 'mod', r, l, it.kind === 'mod');
    }
  }
  return out;
}

/** 这一页的右边距占页宽多少（批注框能不能放在页边）：1 - 最靠右的字的右边 / 页宽；没有字 = 0 */
export function rightMargin(lines: PdfLine[], width: number): number {
  if (!(width > 0)) return 0;
  let right = 0;
  for (const l of lines) for (const b of l.boxes) right = Math.max(right, b.x + b.w);
  return right > 0 ? Math.max(0, 1 - right / width) : 0;
}

/**
 * **一页在某种显示模式下画什么**（PdfMarksLayer 照这个画，测试按四种模式各断言一遍）：
 *   - 所有标记：每块标记 + 有原文的那几处的原文标签（行内或页边批注框）；
 *   - 简单标记：只画修订栏 —— 每处改动一条（这一页上它占的那几行的高度）；
 *   - 无标记 / 原始版本：什么都不画（原始版本那时整页换成基准快照，见 PdfView）。
 */
export function revisionDraw(
  display: 'all' | 'simple' | 'none' | 'original', marks: RevMark[], hasOld: (id: string) => boolean,
): { marks: RevMark[]; labels: RevMark[]; bars: Array<{ id: string; y0: number; y1: number }> } {
  if (display === 'simple') {
    const spans = new Map<string, { y0: number; y1: number }>();
    for (const m of marks) {
      const y0 = m.y;
      const y1 = m.y + Math.max(m.h, 0.006);
      const cur = spans.get(m.id);
      spans.set(m.id, cur ? { y0: Math.min(cur.y0, y0), y1: Math.max(cur.y1, y1) } : { y0, y1 });
    }
    return { marks: [], labels: [], bars: [...spans].map(([id, s]) => ({ id, ...s })) };
  }
  if (display !== 'all') return { marks: [], labels: [], bars: [] };
  return { marks, labels: marks.filter((m) => !!m.label && hasOld(m.id)), bars: [] };
}

/* ── PPT / PDF / Word 页面视图：页面右侧的批注列（照 Word「在批注框中显示修订」） ─────────────────────────── */

/** 页面最窄多宽（再窄就把批注列折成页边小气泡） */
export const PAGE_MIN_W = 240;
/** 折起来时页边小气泡那一条多宽 */
export const BUBBLE_W = 22;

/**
 * 这一格（页 + 批注列）怎么分：有要写进批注框的修订时，页面按比例缩小、让出右侧一栏（占格宽约 30%，150–240px）；
 * 让出之后页面窄于 `PAGE_MIN_W` 才折成页边小气泡（`bubbles`）。没有批注 = 页面占满（`none`）。
 */
export function commentColumn(cellW: number, hasComments: boolean): { mode: 'none' | 'column' | 'bubbles'; pageW: number; colW: number } {
  if (!hasComments || !(cellW > 0)) return { mode: 'none', pageW: cellW, colW: 0 };
  const colW = Math.max(150, Math.min(240, Math.round(cellW * 0.3)));
  if (cellW - colW >= PAGE_MIN_W) return { mode: 'column', pageW: cellW - colW, colW };
  return { mode: 'bubbles', pageW: Math.max(1, cellW - BUBBLE_W), colW: BUBBLE_W };
}

/**
 * 批注框摆在哪：每个框想放在它那处修订所在的高度（删除点的 y），按 y 往下摞、互不重叠、不出页底（`stackBalloons` 的规则）；
 * 连线从删除点的**真实 x / y** 连到框的左边中点。坐标都是像素（页面左上角为原点；批注列从 `pageW` 开始）。
 */
export function layoutComments(
  labels: Array<{ id: string; x: number; y: number }>, o: { pageW: number; pageH: number; colW: number; h: number; gap?: number },
): Array<{ id: string; top: number; left: number; width: number; line: { x1: number; y1: number; x2: number; y2: number } }> {
  const gap = o.gap ?? 4;
  const order = labels.map((l, i) => ({ ...l, i })).sort((a, b) => a.y - b.y || a.x - b.x);
  const tops = new Array<number>(labels.length);
  let edge = -Infinity;
  for (const l of order) { const top = Math.max(l.y - o.h / 2, edge + gap, 0); tops[l.i] = top; edge = top + o.h; }
  let limit = o.pageH;
  for (let k = order.length - 1; k >= 0; k -= 1) {
    const l = order[k];
    if (tops[l.i] + o.h > limit) tops[l.i] = Math.max(0, limit - o.h);
    limit = tops[l.i] - gap;
  }
  const left = o.pageW + 6;
  const width = Math.max(40, o.colW - 18);
  return labels.map((l, i) => ({ id: l.id, top: tops[i], left, width, line: { x1: l.x, y1: l.y, x2: left, y2: tops[i] + o.h / 2 } }));
}

/**
 * **批注列放不下时**：一列最多放 `floor((pageH + gap) / (h + gap))` 个框。放得下就全摆（`layoutComments`，互不重叠）；
 * 放不下就按 y 留前面 `容量 - 1` 个，最后一格放一个「还有 N 处 ▸」入口（`more`），点开列出剩下的那几处 —— 绝不把框压在一起。
 */
export function layoutCommentColumn(
  labels: Array<{ id: string; x: number; y: number }>, o: { pageW: number; pageH: number; colW: number; h: number; gap?: number },
): { boxes: ReturnType<typeof layoutComments>; more: { top: number; left: number; width: number; ids: string[] } | null } {
  const gap = o.gap ?? 4;
  const cap = Math.max(1, Math.floor((o.pageH + gap) / (o.h + gap)));
  if (labels.length <= cap) return { boxes: layoutComments(labels, o), more: null };
  const order = [...labels].sort((a, b) => a.y - b.y || a.x - b.x);
  const shown = order.slice(0, cap - 1);
  const rest = order.slice(cap - 1);
  /* 摆好的那几个只用到最后一格之上；「还有 N 处」占最后一格 */
  const moreTop = (cap - 1) * (o.h + gap);
  const boxes = layoutComments(shown, { ...o, pageH: Math.max(o.h, moreTop - gap) });
  return { boxes, more: { top: moreTop, left: o.pageW + 6, width: Math.max(40, o.colW - 18), ids: rest.map((l) => l.id) } };
}

/**
 * 页边小气泡 / 「还有 N 处」列表要不要开着：点它开着（`key`），**或者逐处跳转 / 审阅窗格跳到了它里面的某一处**（`openId` 是那几处之一）——
 * 跳过去时自动展开那一处的原文。
 */
export function commentPopOpen(openId: string | null, key: string, ids: string[]): boolean {
  return !!openId && (openId === key || ids.includes(openId));
}
