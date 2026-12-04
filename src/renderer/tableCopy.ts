/**
 * 复制会话里的表格：把渲染好的 Markdown 表格读成结构，再写成三种格式 —— 干净的 html、TSV、GFM Markdown。
 *
 * **为什么要接管**（复现过，2026-12-04）：表格的 DOM / CSS 没问题，Chromium 默认 copy 的 text/plain
 * 本来就是制表符分列；坏在 text/html —— Chromium 把计算样式整串内联进去（深色背景、`width: 786px`、
 * `table-layout: fixed`、字体…，还有 react-markdown 漏下来的 `node="[object Object]"`），
 * 目标程序优先读 html，读到这一坨就把它当成排版过的文字，每个单元格一段。
 * 所以这里写出来的 html **只有** table / thead / tbody / tr / th / td 和最基本的行内标签。
 *
 * 这个模块不碰 `document`：只认一个最小的 DOM 形状（`DomLike`），选区的裁剪由调用方以回调传进来
 * （见 `tableCopyDom.ts`），所以能被 node:test 直接测。
 */

export interface DomLike {
  nodeType: number;
  nodeName: string;
  nodeValue?: string | null;
  childNodes: ArrayLike<DomLike>;
  getAttribute?(name: string): string | null;
}

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'code'; v: string }
  | { t: 'br' }
  | { t: 'strong' | 'em' | 'del'; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] };
export type Cell = Inline[];
export type Align = 'left' | 'center' | 'right' | null;

/** 表格结构：`rows` 按文档顺序，前 `headRows` 行是表头；每行都补齐到 `align.length` 列 */
export interface TableModel { rows: Cell[][]; headRows: number; align: Align[] }

export interface CellPos { row: number; col: number }
export interface CellRect { rows: [number, number]; cols: [number, number] }

const TEXT = 3;
const ELEM = 1;
const kids = (n: DomLike): DomLike[] => Array.from(n.childNodes || []);
const attr = (n: DomLike, name: string): string | null => (n.getAttribute ? n.getAttribute(name) : null);

/** 只有真链接才保留成链接；文件路径那种 `href="#"`（`FileRef`）只是可点的文字 */
const REAL_HREF = /^(https?:|mailto:)/i;

function inlineOf(n: DomLike, text: (n: DomLike) => string = (x) => x.nodeValue || ''): Inline[] {
  if (n.nodeType === TEXT) { const v = text(n); return v ? [{ t: 'text', v }] : []; }
  if (n.nodeType !== ELEM) return [];
  const name = n.nodeName;
  if (name === 'BUTTON') return [];
  const inner = () => kids(n).flatMap((k) => inlineOf(k, text));
  switch (name) {
    case 'BR': return [{ t: 'br' }];
    case 'CODE': { const v = kids(n).map((k) => plain(inlineOf(k, text))).join(''); return v ? [{ t: 'code', v }] : []; }
    case 'STRONG': case 'B': return [{ t: 'strong', c: inner() }];
    case 'EM': case 'I': return [{ t: 'em', c: inner() }];
    case 'DEL': case 'S': return [{ t: 'del', c: inner() }];
    case 'A': {
      const href = attr(n, 'href') || '';
      return REAL_HREF.test(href) ? [{ t: 'link', href, c: inner() }] : inner();
    }
    default: return inner();
  }
}

function plain(c: Inline[]): string {
  return c.map((x) => (x.t === 'text' || x.t === 'code' ? x.v : x.t === 'br' ? '\n' : plain(x.c))).join('');
}

function alignOf(cell: DomLike): Align {
  const a = (attr(cell, 'align') || '').toLowerCase();
  if (a === 'left' || a === 'center' || a === 'right') return a;
  const m = /text-align:\s*(left|center|right)/i.exec(attr(cell, 'style') || '');
  return m ? (m[1].toLowerCase() as Align) : null;
}

/** 读一张渲染好的表。少列的行（GFM 允许）补空格子，保证每行一样宽，TSV 才对得上列。 */
export function tableFromDom(table: DomLike): TableModel {
  const rows: Cell[][] = [];
  const align: Align[] = [];
  let headRows = 0;
  const walk = (n: DomLike, inHead: boolean) => {
    for (const k of kids(n)) {
      if (k.nodeType !== ELEM) continue;
      if (k.nodeName === 'TR') {
        const cells = kids(k).filter((c) => c.nodeType === ELEM && (c.nodeName === 'TD' || c.nodeName === 'TH'));
        cells.forEach((c, i) => { if (align[i] == null) align[i] = alignOf(c); });
        rows.push(cells.map((c) => trimCell(inlineOf(c))));
        if (inHead) headRows = rows.length;
      } else if (k.nodeName !== 'TABLE') {
        walk(k, inHead || k.nodeName === 'THEAD');
      }
    }
  };
  walk(table, false);
  const width = Math.max(align.length, ...rows.map((r) => r.length), 0);
  for (let i = 0; i < width; i++) if (align[i] === undefined) align[i] = null;
  for (const r of rows) while (r.length < width) r.push([]);
  return { rows, headRows, align };
}

function trimCell(c: Cell): Cell {
  const out = c.slice();
  const first = out[0];
  if (first && first.t === 'text') out[0] = { t: 'text', v: first.v.replace(/^\s+/, '') };
  const last = out[out.length - 1];
  if (last && last.t === 'text') out[out.length - 1] = { t: 'text', v: last.v.replace(/\s+$/, '') };
  return out.filter((x) => !(x.t === 'text' && !x.v));
}

/** 只留矩形里的行和列；表头只在矩形包含它时才还是表头 */
export function pickCells(m: TableModel, rect: CellRect): TableModel {
  const [r0, r1] = rect.rows;
  const [c0, c1] = rect.cols;
  const rows = m.rows.slice(r0, r1 + 1).map((r) => r.slice(c0, c1 + 1));
  return { rows, headRows: Math.max(0, Math.min(m.headRows, r1 + 1) - r0), align: m.align.slice(c0, c1 + 1) };
}

/**
 * 选区落在表上的矩形。`start` / `end` 是选区两头所在的格子，`null` 表示那一头在表外
 * （开头在表前 / 结尾在表后）：那就从第一行 / 到最后一行，而且整行都要 —— 拖过整行时人看到的就是整行。
 * 两头都在表里时取两个角之间的矩形（像电子表格），而不是 Chromium 那种按阅读顺序把中间整行都算上。
 */
export function selectionRect(start: CellPos | null, end: CellPos | null, nRows: number, nCols: number): CellRect {
  const last = Math.max(0, nRows - 1);
  const full: [number, number] = [0, Math.max(0, nCols - 1)];
  if (!start && !end) return { rows: [0, last], cols: full };
  if (!start) return { rows: [0, end!.row], cols: full };
  if (!end) return { rows: [start.row, last], cols: full };
  return {
    rows: [Math.min(start.row, end.row), Math.max(start.row, end.row)],
    cols: [Math.min(start.col, end.col), Math.max(start.col, end.col)],
  };
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = (s: string) => esc(s).replace(/"/g, '&quot;');

function inlineHtml(c: Inline[], cell: boolean): string {
  return c.map((x) => {
    switch (x.t) {
      case 'text': return cell
        ? esc(x.v.replace(/\t/g, ' ')).replace(/\r\n|\r|\n/g, '<br>')
        : esc(x.v.replace(/\s+/g, ' '));
      case 'code': return `<code>${esc(x.v)}</code>`;
      case 'br': return '<br>';
      case 'link': return `<a href="${escAttr(x.href)}">${inlineHtml(x.c, cell)}</a>`;
      default: return `<${x.t}>${inlineHtml(x.c, cell)}</${x.t}>`;
    }
  }).join('');
}

export function tableHtml(m: TableModel): string {
  const row = (r: Cell[], tag: 'th' | 'td') => `<tr>${r.map((c) => `<${tag}>${inlineHtml(c, true)}</${tag}>`).join('')}</tr>`;
  const head = m.rows.slice(0, m.headRows);
  const body = m.rows.slice(m.headRows);
  return '<table>'
    + (head.length ? `<thead>${head.map((r) => row(r, 'th')).join('')}</thead>` : '')
    + (body.length ? `<tbody>${body.map((r) => row(r, 'td')).join('')}</tbody>` : '')
    + '</table>';
}

/** 单元格里的换行、制表符换成空格，否则粘过去会多出行 / 列 */
const tsvCell = (c: Cell) => plain(c).replace(/\r\n|[\r\n\t]/g, ' ');

export function tableTsv(m: TableModel): string {
  return m.rows.map((r) => r.map(tsvCell).join('\t')).join('\n');
}

function mdCode(v: string): string {
  const runs = v.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  const pad = /^`|`$/.test(v) ? ' ' : '';
  return `${fence}${pad}${v}${pad}${fence}`;
}

function inlineMd(c: Inline[]): string {
  return c.map((x) => {
    switch (x.t) {
      // 显示出来的是字面量，所以 Markdown 的标记字符都要转义回去，否则「*literal*」再渲染一遍就成了斜体
      case 'text': return x.v.replace(/\r\n|[\r\n\t]/g, ' ').replace(/[\\`*_[\]<>~&]/g, '\\$&');
      case 'code': return mdCode(x.v.replace(/\r\n|[\r\n\t]/g, ' '));
      case 'br': return '<br>';
      case 'strong': return `**${inlineMd(x.c)}**`;
      case 'em': return `*${inlineMd(x.c)}*`;
      case 'del': return `~~${inlineMd(x.c)}~~`;
      case 'link': return `[${inlineMd(x.c)}](${x.href})`;
    }
  }).join('');
}

/** GFM 表格：`|` 在单元格里（包括行内代码里）都要写成 `\|`，否则会被当成分列 */
const mdCell = (c: Cell) => inlineMd(c).replace(/\|/g, '\\|');
const MD_ALIGN: Record<string, string> = { left: ':--', center: ':-:', right: '--:' };

/**
 * 「复制为 Markdown」的兜底：只在拿不到原文（`data-md-source`，见 `remarkTableSource`）时
 * 才从显示结果重新生成。
 */
export function tableMarkdown(m: TableModel): string {
  const line = (cells: string[]) => `| ${cells.join(' | ')} |`;
  const head = m.headRows ? m.rows[0].map(mdCell) : m.align.map(() => '');
  const out = [line(head), line(m.align.map((a) => (a ? MD_ALIGN[a] : '---')))];
  for (const r of m.rows.slice(m.headRows ? 1 : 0)) out.push(line(r.map(mdCell)));
  return out.join('\n');
}

// ---- 选区：表格 + 别的文字 ----

export interface SelectionHooks {
  /** 这个节点和选区有没有交集（`Range.intersectsNode`） */
  inRange(n: DomLike): boolean;
  /** 文本节点在选区里的那一段（两头的文本节点要截断） */
  text(n: DomLike): string;
  /** 是聊天里的 Markdown 表格就返回选中的那部分（已经 `pickCells` 过），否则 null */
  table(n: DomLike): TableModel | null;
}

const BLOCK_GAP: Record<string, number> = {
  P: 2, H1: 2, H2: 2, H3: 2, H4: 2, H5: 2, H6: 2, PRE: 2, BLOCKQUOTE: 2, UL: 2, OL: 2, HR: 2, TABLE: 2,
  LI: 1, DIV: 1, TR: 1,
};
const KEEP_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'HR']);
const INLINE_TAGS: Record<string, string> = { STRONG: 'strong', B: 'strong', EM: 'em', I: 'em', DEL: 'del', S: 'del', CODE: 'code' };

/**
 * 把选区里的内容写成 html + 纯文本：表格换成干净的表 / TSV，其余按块分行
 * （段落之间空一行、列表项之间换一行），html 只留基本标签、不带任何 class / style。
 * 按钮（代码块和表格的「复制」）不输出。
 */
export function serializeSelection(root: DomLike, hooks: SelectionHooks): { html: string; text: string } {
  let html = '';
  let text = '';
  let gap = 0;          // 下一段文字前要补几个换行
  let started = false;
  const emit = (s: string) => {
    if (!s) return;
    // 只去空格：普通文字里的空白已经折成空格，末尾的 \t 只可能是 TSV 里表示空格子的分列符（或 pre 原文）
    if (started && gap) text = text.replace(/ +$/, '') + '\n'.repeat(gap);
    gap = 0;
    started = true;
    text += s;
  };
  const block = (n: number) => { gap = Math.max(gap, n); };

  const walk = (n: DomLike, pre: boolean) => {
    if (!hooks.inRange(n)) return;
    if (n.nodeType === TEXT) {
      let v = hooks.text(n);
      if (!pre) {
        v = v.replace(/\s+/g, ' ');
        if (!started || gap || /\s$/.test(text)) v = v.replace(/^ /, '');
      }
      if (!v) return;
      html += esc(v);
      emit(v);
      return;
    }
    if (n.nodeType !== ELEM && n.nodeType !== 11 && n.nodeType !== 9) return;
    const name = n.nodeName;
    if (name === 'BUTTON' || name === 'STYLE' || name === 'SCRIPT') return;
    const t = name === 'TABLE' ? hooks.table(n) : null;
    if (t) {
      block(2);
      html += tableHtml(t);
      emit(tableTsv(t));
      block(2);
      return;
    }
    if (name === 'BR') { html += '<br>'; text += '\n'; return; }
    const gapHere = BLOCK_GAP[name] || 0;
    if (gapHere) block(gapHere);
    const tag = KEEP_TAGS.has(name) ? name.toLowerCase() : INLINE_TAGS[name] || (name === 'A' ? 'a' : '');
    const href = name === 'A' ? attr(n, 'href') || '' : '';
    const link = name === 'A' && REAL_HREF.test(href);
    if (name === 'HR') { html += '<hr>'; block(2); return; }
    const open = tag && (name !== 'A' || link) ? (link ? `<a href="${escAttr(href)}">` : `<${tag}>`) : '';
    const before = html.length;
    html += open;
    for (const k of kids(n)) walk(k, pre || name === 'PRE');
    // 选区从某段的末尾开始时，那一段和选区"相交"但一个字都没选上 —— 不留一个空的 <p></p>
    if (open && html.length === before + open.length) html = html.slice(0, before);
    else if (open) html += `</${tag}>`;
    if (gapHere) block(gapHere);
  };
  walk(root, false);
  text = text.replace(/ +$/, '');
  return { html, text };
}

// ---- 表格的 Markdown 原文 ----

interface SrcPoint { offset?: number; column: number }

/**
 * 从整份 Markdown 里切出一张表的原文（含对齐行）。表在引用块 / 列表里时，第二行起每行前面
 * 还有容器前缀（`> `、缩进），按表格第一行所在的列数去掉，切出来就是一张独立的表。
 */
export function tableSourceText(src: string, pos: { start: SrcPoint; end: SrcPoint } | undefined): string | null {
  const a = pos?.start.offset;
  const b = pos?.end.offset;
  if (a == null || b == null || b <= a || b > src.length) return null;
  const col = Math.max(0, pos!.start.column - 1);
  const strip = new RegExp(`^[ \\t>]{0,${col}}`);
  return src.slice(a, b).split(/\r?\n/).map((line, i) => (i === 0 ? line : line.replace(strip, ''))).join('\n');
}

/**
 * remark 插件：把每张表的原文记到 `<table data-md-source>` 上，「复制为 Markdown」直接复制它 ——
 * 从 DOM 倒推会丢掉原文里的转义（`\*literal\*`）、实体（`&lt;`）和写法。
 * 挂在 `MD_REMARK` 里，所以消息正文和 MarkdownView 的每个渲染点都有。
 */
export function remarkTableSource() {
  return (tree: any, file: any) => {
    const src = String(file?.value ?? '');
    const walk = (n: any) => {
      if (n?.type === 'table') {
        const text = tableSourceText(src, n.position);
        if (text != null) n.data = { ...n.data, hProperties: { ...n.data?.hProperties, dataMdSource: text } };
        return;
      }
      for (const k of n?.children || []) walk(k);
    };
    walk(tree);
  };
}
