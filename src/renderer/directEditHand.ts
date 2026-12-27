/**
 * **✎ 直接改 → 交给会话改**（第 14 轮）的指令和改完的核对 —— 纯函数（测试 `tests/directEditHand.test.ts`）。
 *
 * 指令写死：「把『原文』逐字替换成『新文字』，其他一律不动。」它就是这条 💬 标记的草稿（`draftLive`），所以首次发送、重试、
 * 重启后恢复再发都从草稿认出它是「交给会话改」的那种，用同一条核对规则（`parseHandInstruction` 按这条标记自己的原文拆）。
 *
 * 核对（`checkHandResult`）：按**原文的上下文**找目标位置 —— 最新那一版里要有「前文 + 新文字 + 后文」（不看空白），
 * 并且「前文 + 原文 + 后文」已经不在；整份文档别处本来就有这段新文字、改到别处去了，都不算改成。取不到最新的文字 = 核对失败。
 */

/** 上下文每一边取几个字来定位（和 `pdfQuote.QUOTE_CONFIRM` 同一个口径） */
const CONTEXT = 8;
const squash = (s: string): string => String(s || '').replace(/\s+/g, '');
const oneLine = (s: string): string => String(s || '').replace(/\s+/g, ' ').trim();

export function handInstruction(quote: string, want: string): string {
  return `把「${oneLine(quote)}」逐字替换成「${want}」，其他一律不动。`;
}

/** 这条草稿是不是「交给会话改」的那句（按这条标记自己的原文拆，新文字里有「」也不会拆错）；是 → 新文字 */
export function parseHandInstruction(quote: string, draft: string): string | null {
  const head = `把「${oneLine(quote)}」逐字替换成「`;
  const tail = '」，其他一律不动。';
  const s = String(draft || '');
  if (!s.startsWith(head) || !s.endsWith(tail) || s.length < head.length + tail.length) return null;
  return s.slice(head.length, s.length - tail.length);
}

export type HandCheck = 'ok' | 'unreadable' | 'not-at-target' | 'still-there';

export function checkHandResult(texts: string[] | null | undefined, anchor: { quote: string; before: string; after: string }, want: string): HandCheck {
  if (!texts) return 'unreadable';
  const doc = squash(texts.join(''));
  const before = squash(anchor.before).slice(-CONTEXT);
  const after = squash(anchor.after).slice(0, CONTEXT);
  const old = squash(anchor.quote);
  const next = squash(want);
  if (old !== next && doc.includes(before + old + after)) return 'still-there';
  return doc.includes(before + next + after) ? 'ok' : 'not-at-target';
}
