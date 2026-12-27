/**
 * **对一句话提意见**（Word / PDF 预览，2026-12-24）——「Word 预览审阅缺少互动，不能针对某个具体地方提修改」。
 *
 * 页面上叠了一层 pdf.js 文字层（见 `PdfView` 的 `quoteLayer`），选中一段字就能 💬 改这里 / ✕ 删掉这段 / ＋ 在这后面加。
 * 这条意见**锚定到文字**，不锚定到坐标：记页号 + 选中的原文 + 前后各约 40 字（`QuoteAnchor`）。文档被改过、重新转换之后，
 * 按原文 + 上下文重新找它在哪（`locateQuote`）—— 原文出现好几次时上下文认出是哪一处，找不到就是「原文已变」，不发出去。
 *
 * 纯函数（node 测试直接跑，`tests/pdfQuote.test.ts`）。页面文字的口径和文字层的 DOM 一致：文字项按顺序拼、
 * `hasEOL` 处一个换行（`pageTextOfItems`）—— 选区在 DOM 里量出来的偏移和这里的偏移是同一套。
 */

/** 上下文各取多少字。 */
export const QUOTE_CONTEXT = 40;

export type QuoteKind = 'revise' | 'drop' | 'insert';

export interface QuoteAnchor {
  /** 选的时候在第几页（从 1 起）。 */
  page: number;
  /** 选中的原文（两头空白去掉）。 */
  quote: string;
  /** 前面约 40 字 / 后面约 40 字（同一页里的） */
  before: string;
  after: string;
}

/** 一条对着原文的标记：哪一种 + 锚点。意见的字（💬 / ＋）在草稿里（`draftLive[键]`），和别的标记同一处。 */
export interface QuoteMark { kind: QuoteKind; anchor: QuoteAnchor }

/** 此刻在文档里找到的位置（页号 + 那一页文字里的偏移，[start, end)）。 */
export interface QuoteHit { page: number; start: number; end: number }

/** pdf.js `getTextContent().items` 里的一项（文字项有 `str`；marked content 那种没有）。 */
export interface TextItemLike { str?: string; hasEOL?: boolean; type?: string }

/** 一页的文字 —— 和文字层的 DOM 同一个口径：每个文字项的字照抄，`hasEOL` 的地方是 `\n`。 */
export function pageTextOfItems(items: TextItemLike[]): string {
  let out = '';
  for (const it of items || []) {
    if (!it || typeof it.str !== 'string') continue;
    out += it.str;
    if (it.hasEOL) out += '\n';
  }
  return out;
}

const WS = /\s/;

/** 选区 → 锚点。`start`/`end` 是这一页文字里的偏移；两头的空白去掉，只剩空白给 null。 */
export function anchorFromRange(pageText: string, start: number, end: number, page: number): QuoteAnchor | null {
  let s = Math.max(0, Math.min(start, end));
  let e = Math.min(pageText.length, Math.max(start, end));
  while (s < e && WS.test(pageText[s])) s += 1;
  while (e > s && WS.test(pageText[e - 1])) e -= 1;
  if (s >= e || !Number.isInteger(page) || page < 1) return null;
  return {
    page,
    quote: pageText.slice(s, e),
    before: pageText.slice(Math.max(0, s - QUOTE_CONTEXT), s),
    after: pageText.slice(e, e + QUOTE_CONTEXT),
  };
}

/** 去掉所有空白之后的字 + 每个字在原文里的位置 —— 重新排版（换行、空格变了）不影响认原文。 */
function squash(text: string): { flat: string; at: number[] } {
  let flat = '';
  const at: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (WS.test(text[i])) continue;
    flat += text[i];
    at.push(i);
  }
  return { flat, at };
}

/**
 * 上下文每一边至少要对上几个字（不看空白）才算「确认是原来那一处」。上下文本来就比这短（在文档开头 / 结尾）时，整段都要对上。
 */
export const QUOTE_CONFIRM = 8;

/**
 * 按原文 + 上下文在（此刻的）文档里找回这一处。`pages[i]` 是第 i+1 页的文字（`pageTextOfItems`）。
 *
 * 整份文档连起来比（不看空白）：重新排版把这句挤到下一页开头时，前文在上一页末尾，照样对得上。
 * 每一处出现的原文都看两边的上下文：前文和 `before` 从后往前、后文和 `after` 从前往后各对上几个字。
 * **两边都要对上**（各至少 `QUOTE_CONFIRM` 个字，上下文不够长就整段）才算确认是原来那一处 ——
 * 原来那一处被改掉了、同样的字别处还有时，别处的上下文对不上，返回 null（「原文已变」），不跳过去指着别的字。
 * 确认了的不止一处（同样的话连上下文都一样）时取对上字数最多的，一样多取离原来那一页近的、再取靠前的。
 */
export function locateQuote(pages: string[], anchor: QuoteAnchor): QuoteHit | null {
  const q = squash(anchor.quote).flat;
  if (!q) return null;
  const before = squash(anchor.before || '').flat;
  const after = squash(anchor.after || '').flat;
  const needB = Math.min(before.length, QUOTE_CONFIRM);
  const needA = Math.min(after.length, QUOTE_CONFIRM);
  /* 整份连起来：每个字记它在第几页、那一页文字里的哪个位置 */
  let flat = '';
  const pageOf: number[] = [];
  const at: number[] = [];
  pages.forEach((text, i) => {
    const sq = squash(text || '');
    flat += sq.flat;
    for (const x of sq.at) { pageOf.push(i + 1); at.push(x); }
  });
  let best: { hit: QuoteHit; score: number; dist: number } | null = null;
  for (let pos = flat.indexOf(q); pos >= 0; pos = flat.indexOf(q, pos + 1)) {
    let bMatch = 0;
    while (bMatch < before.length && pos - 1 - bMatch >= 0 && flat[pos - 1 - bMatch] === before[before.length - 1 - bMatch]) bMatch += 1;
    const tail = pos + q.length;
    let aMatch = 0;
    while (aMatch < after.length && tail + aMatch < flat.length && flat[tail + aMatch] === after[aMatch]) aMatch += 1;
    if (bMatch < needB || aMatch < needA) continue;          // 上下文对不上：不是原来那一处
    /* 一处原文跨了页（很少见）：按它开头那一页算，结尾那一页对不上就不画 */
    const page = pageOf[pos];
    if (pageOf[tail - 1] !== page) continue;
    const score = aMatch + bMatch;
    const dist = Math.abs(page - anchor.page);
    if (!best || score > best.score || (score === best.score && dist < best.dist)) {
      best = { hit: { page, start: at[pos], end: at[tail - 1] + 1 }, score, dist };
    }
  }
  return best ? (best as { hit: QuoteHit }).hit : null;
}

const PREFIX: Record<QuoteKind, string> = { revise: 'qc:', drop: 'qd:', insert: 'qi:' };

/** 标记的键：`qc:编号`（💬 改这里）、`qd:编号`（✕ 删掉这段）、`qi:编号`（＋ 在这后面加）。和页号 / 行号那些键不会撞。 */
export function quoteKey(kind: QuoteKind, id: string): string {
  return `${PREFIX[kind]}${id}`;
}

export function parseQuoteKey(key: string): { kind: QuoteKind; id: string } | null {
  const m = /^q([cdi]):(.+)$/.exec(String(key || ''));
  if (!m) return null;
  const kind: QuoteKind = m[1] === 'c' ? 'revise' : m[1] === 'd' ? 'drop' : 'insert';
  return { kind, id: m[2] };
}

/** 新的一条的编号 —— 只要在这份文件的标记里不撞。 */
export function newQuoteId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** 这条还算不算一处标记：✕ 不用写字就算；💬 / ＋ 写了字才算（框打开又不写，不该变成一处标记）。 */
export function quoteAlive(mark: QuoteMark | undefined, draft: string | undefined): boolean {
  if (!mark) return false;
  return mark.kind === 'drop' || !!String(draft || '').trim();
}

/** 一条标记在**当前这一版**文档里的状态：找到了 / 原文已变 / 还没核对（文字还在取、刚重新转换）。 */
export type QuoteStatus = 'found' | 'gone' | 'pending';

/**
 * 提交时的分拣：算数的那几条里，在当前这一版文档里确认找到的发出去（`send`）；找不到的单列（`stale`，标「原文已变」、不发）；
 * 还没核对的（`pending`）也不发 —— 不知道它还在不在，就不能拿它去改文件。后两种都留着，不清。
 */
export function liveQuotes(
  quotes: Record<string, QuoteMark>, drafts: Record<string, string>, status: (key: string) => QuoteStatus,
): {
  send: Array<{ key: string; mark: QuoteMark; text: string }>;
  stale: Array<{ key: string; mark: QuoteMark }>;
  pending: Array<{ key: string; mark: QuoteMark }>;
} {
  const send: Array<{ key: string; mark: QuoteMark; text: string }> = [];
  const stale: Array<{ key: string; mark: QuoteMark }> = [];
  const pending: Array<{ key: string; mark: QuoteMark }> = [];
  for (const [key, mark] of Object.entries(quotes || {})) {
    if (!quoteAlive(mark, drafts[key])) continue;
    const st = status(key);
    if (st === 'found') send.push({ key, mark, text: String(drafts[key] || '').trim() });
    else if (st === 'gone') stale.push({ key, mark });
    else pending.push({ key, mark });
  }
  return { send, stale, pending };
}

/**
 * 这一条列在哪一页底下：一般就是它那一页；文档变短、那一页已经没了时列到最后一页（看得见、能撤销）。
 * `pages` 还不知道（0）时按原页号。
 */
export function quoteListPage(page: number, pages: number): number {
  return pages > 0 && page > pages ? pages : page;
}

/** 中日韩文字（含全角标点）之间的折行 —— 那是排版折行，不是空格 */
const CJK_BREAK = /([⺀-鿿豈-﫿＀-￯　-〿])[ \t]*\n\s*(?=[⺀-鿿豈-﫿＀-￯　-〿])/g;
/** 压成一行：中文之间的折行直接接上（不留一个空格把一个词拆开），别处的换行、连续空白 → 一个空格。 */
const oneLine = (s: string) => String(s || '').replace(CJK_BREAK, '$1').replace(/\s+/g, ' ').trim();

/** 界面上显示的那一小段原文（太长截短）。 */
export function shortQuote(quote: string, max = 24): string {
  const s = oneLine(quote);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/**
 * 交给会话的那一行：第几页、原文（引号）、上下文、要怎么改。`page` 是此刻找到它的那一页（文档改过、它挪了页就按新的说）。
 * 原文和上下文压成一行；意见照你写的给。
 */
export function quotePromptLine(kind: QuoteKind, anchor: QuoteAnchor, text: string, page: number = anchor.page): string {
  const ctx = [
    oneLine(anchor.before) ? `上文：「…${oneLine(anchor.before)}」` : '',
    oneLine(anchor.after) ? `下文：「${oneLine(anchor.after)}…」` : '',
  ].filter(Boolean).join('；');
  const head = `· 第 ${page} 页，原文「${oneLine(anchor.quote)}」${ctx ? `（${ctx}）` : ''}`;
  const said = String(text || '').trim();
  if (kind === 'drop') return `${head}：删掉这段原文`;
  if (kind === 'insert') return `${head}：在这段原文后面加上：${said}`;
  return `${head}：${said}`;
}

/** 带原文的那几条附带的口径 —— 只改这一处、在原文件上改、不另存、文件名不带版本号。 */
export function quoteHandOffRules(): string {
  return '（带「原文」的那几条：按引号里的原文和上下文找到那一处，只改这一处、别处不动；直接在原文件上改并保存，不要另存一份，文件名不加版本号。）';
}

/** 落盘：只存还算数的那几条（✕ / 写了字的 💬 ＋）。 */
export function quotesToSave(quotes: Record<string, QuoteMark>, drafts: Record<string, string>): Record<string, QuoteMark> {
  const out: Record<string, QuoteMark> = {};
  for (const [key, mark] of Object.entries(quotes || {})) {
    if (quoteAlive(mark, drafts[key])) out[key] = { kind: mark.kind, anchor: { ...mark.anchor } };
  }
  return out;
}

/** 读回来：坏的、种类和键对不上的丢掉（不把意见挂到别处）。 */
export function restoreQuotes(raw: unknown): Record<string, QuoteMark> {
  const out: Record<string, QuoteMark> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, v] of Object.entries(raw as Record<string, any>)) {
    const k = parseQuoteKey(key);
    const a = v?.anchor;
    if (!k || v?.kind !== k.kind || !a || typeof a !== 'object') continue;
    const page = Number(a.page);
    if (!Number.isInteger(page) || page < 1 || typeof a.quote !== 'string' || !a.quote.trim()) continue;
    out[key] = { kind: k.kind, anchor: { page, quote: a.quote, before: typeof a.before === 'string' ? a.before : '', after: typeof a.after === 'string' ? a.after : '' } };
  }
  return out;
}

/** 选中的原文压成一行（中文之间的折行直接接上）—— ✎ 直接改的框里预填它 */
export const quoteOneLine = (s: string): string => oneLine(s);
