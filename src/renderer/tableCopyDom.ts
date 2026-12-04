/**
 * 表格复制的浏览器一侧：写剪贴板、接管选区 copy。纯格式化逻辑在 `tableCopy.ts`（那边有测试）。
 *
 * 只认 `MD_COMPONENTS.table` 渲染出来的表（带 `data-md-table`），所以消息正文、远程会话、分屏窗格、
 * flow 门上的 `MarkdownView` 都生效，别的表（设置页、结果面板）不受影响。
 */
import {
  pickCells, selectionRect, serializeSelection, tableFromDom, tableHtml, tableMarkdown, tableTsv,
  type CellPos, type DomLike, type TableModel,
} from './tableCopy.ts';

export const MD_TABLE_SELECTOR = 'table[data-md-table]';

/** 同时写 text/html 和 text/plain。`navigator.clipboard.write` 不可用时退回一次性的 copy 事件。 */
async function writeClipboard(html: string, text: string): Promise<boolean> {
  try {
    await navigator.clipboard.write([new ClipboardItem({
      'text/html': new Blob([html], { type: 'text/html' }),
      'text/plain': new Blob([text], { type: 'text/plain' }),
    })]);
    return true;
  } catch {
    let done = false;
    const once = (e: ClipboardEvent) => {
      e.stopImmediatePropagation();
      e.preventDefault();
      e.clipboardData?.setData('text/html', html);
      e.clipboardData?.setData('text/plain', text);
      done = true;
    };
    document.addEventListener('copy', once, true);
    try { document.execCommand('copy'); } finally { document.removeEventListener('copy', once, true); }
    return done;
  }
}

/**
 * 「复制表格」按钮：`table` = html + TSV；`markdown` = 这张表的 Markdown 原文（纯文本）。
 * 原文来自 `remarkTableSource` 记在 `data-md-source` 上的那段；没有时才从显示结果重新生成。
 */
export function copyTable(table: HTMLTableElement, as: 'table' | 'markdown'): Promise<boolean> {
  if (as === 'markdown') {
    const md = table.getAttribute('data-md-source') ?? tableMarkdown(tableFromDom(table as unknown as DomLike));
    return navigator.clipboard.writeText(md).then(() => true, () => false);
  }
  const m = tableFromDom(table as unknown as DomLike);
  return writeClipboard(tableHtml(m), tableTsv(m));
}

const cellOf = (n: Node | null): HTMLTableCellElement | null => {
  const el = n && (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement);
  return (el?.closest('td,th') as HTMLTableCellElement | null) ?? null;
};

/** 两点之间有没有一个看得见的字 —— 用来判断选区那一头是不是只是"碰到"了某格 */
function hasText(sc: Node, so: number, ec: Node, eo: number): boolean {
  const r = document.createRange();
  try { r.setStart(sc, so); r.setEnd(ec, eo); } catch { return true; }
  return r.toString().trim() !== '';
}

/**
 * 选区一头落在这张表的哪一格。`null` = 那一头在表外；`'none'` = 这一头虽然进了表，
 * 但一个字都没选上，往回 / 往前挪一格就出了表（三击上一段时，选区结尾常常停在下一块的开头）。
 */
function edgeCell(table: HTMLTableElement, range: Range, edge: 'start' | 'end'): CellPos | null | 'none' {
  const node = edge === 'start' ? range.startContainer : range.endContainer;
  const cell = cellOf(node);
  if (!cell || cell.closest('table') !== table) return null;
  const rows = Array.from(table.rows);
  const pos = { row: rows.indexOf(cell.parentElement as HTMLTableRowElement), col: cell.cellIndex };
  const touched = edge === 'start'
    ? hasText(range.startContainer, range.startOffset, cell, cell.childNodes.length)
    : hasText(cell, 0, range.endContainer, range.endOffset);
  if (touched) return pos;
  const width = rows[pos.row]?.cells.length ?? 0;
  if (edge === 'start') {
    if (pos.col + 1 < width) return { row: pos.row, col: pos.col + 1 };
    return pos.row + 1 < rows.length ? { row: pos.row + 1, col: 0 } : 'none';
  }
  if (pos.col > 0) return { row: pos.row, col: pos.col - 1 };
  return pos.row > 0 ? { row: pos.row - 1, col: Math.max(0, (rows[pos.row - 1]?.cells.length ?? 1) - 1) } : 'none';
}

function pickFor(table: HTMLTableElement, range: Range): TableModel | null {
  const start = edgeCell(table, range, 'start');
  const end = edgeCell(table, range, 'end');
  if (start === 'none' || end === 'none') return null;
  const m = tableFromDom(table as unknown as DomLike);
  return pickCells(m, selectionRect(start, end, m.rows.length, m.align.length));
}

/** 选区 copy：选区碰到聊天里的表格才接管；只在一格里选几个字、或选区里没有表格时走默认行为 */
function onCopy(e: ClipboardEvent): void {
  if (e.defaultPrevented || !e.clipboardData) return;
  const active = document.activeElement;
  if (active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT')) return;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
  const range = sel.getRangeAt(0);
  // 可编辑区域（富文本框）里自己的选区不管；焦点停在那里、选区却在聊天记录里时照常接管
  if (active && (active as HTMLElement).isContentEditable && active.contains(range.commonAncestorContainer)) return;
  const sc = cellOf(range.startContainer);
  if (sc && sc === cellOf(range.endContainer)) return;
  const common = range.commonAncestorContainer;
  const rootEl = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
  if (!rootEl) return;
  const inside = rootEl.closest(MD_TABLE_SELECTOR) as HTMLTableElement | null;
  const tables = inside
    ? [inside]
    : (Array.from(rootEl.querySelectorAll(MD_TABLE_SELECTOR)) as HTMLTableElement[]).filter((t) => range.intersectsNode(t));
  const picked = new Map<Node, TableModel>();
  for (const t of tables) { const m = pickFor(t, range); if (m) picked.set(t, m); }
  if (!picked.size) return;
  const out = serializeSelection((inside ?? rootEl) as unknown as DomLike, {
    inRange: (n) => range.intersectsNode(n as unknown as Node),
    text: (n) => {
      const v = n.nodeValue || '';
      const node = n as unknown as Node;
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : v.length;
      return v.slice(from, to);
    },
    table: (n) => picked.get(n as unknown as Node) ?? null,
  });
  e.clipboardData.setData('text/html', out.html);
  e.clipboardData.setData('text/plain', out.text);
  e.preventDefault();
}

/**
 * 每张表挂载时调一次、卸载时调返回的函数；监听器全局只挂一个（引用计数）。
 * 挂在 window 上（冒泡最后一站）并先看 `defaultPrevented`：ReviewPane 在 document 上有它自己的
 * 「整段复制」处理，它接管了就不再覆盖。
 */
let installs = 0;
export function installTableCopy(): () => void {
  if (installs++ === 0) window.addEventListener('copy', onCopy);
  return () => { if (--installs === 0) window.removeEventListener('copy', onCopy); };
}
