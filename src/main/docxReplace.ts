/**
 * **✎ 直接改 Word 里的一段字**（第 14 轮：「右侧 review……没有直接修改文字的选项」）—— 不经模型，按预览里选中的
 * 「原文 + 前后文」锚点在 docx 的 `word/document.xml` 里**精确**替换（测试 `tests/docxReplace.test.ts`）。纯函数：Buffer 进、Buffer 出，
 * 不碰盘、不 import electron（写前备份 / file-history / 写盘在 index.ts 的 `docx:replace-text`）。
 *
 * 规则：
 *   · 找原文：所有段落的文字（每个 run 的 `<w:t>`；`<w:tab/>` / `<w:br/>` 算一个特殊字符）连起来、不看空白比对 ——
 *     预览里的文字来自 PDF 文字层，换行 / 空格和 docx 里不一定一样。不管原文出现一处还是多处，**两边的上下文都要对得上**（一边对不上 = 选中的那一处可能已经被改掉、剩下的是别处同样的字，不改）；PDF 文字层夹进来的页眉页码单独认（只去页边上、确认来自 docx 页眉页脚（原样的字或页码域模板）的短行，见 `sideVariants`）
 *     （和预览那边 `locateQuote` 同一个口径：两边各至少 8 个字，上下文本来更短就整段），对得上的还不止一处 = 分不出，不猜；
 *   · 替换：只在**同一段**里做 —— 新文字写进这一段**第一个被选中的 run**（于是沿用它的格式），后面几个 run 里被选中的字删掉；
 *     跨段落 / 跨表格单元格、选中的字里有制表符 / 换行、新文字带换行 —— 都不当场改，给原因（调用方可以交给会话改）；
 *   · 改完重抽这一段的文字核对：正好是「原文换成新文字」之后的样子才交回去（`expect`，写盘之后调用方再核一遍）。
 */
import JSZip from 'jszip';

export interface DocxAnchor { quote: string; before: string; after: string }
export type DocxReplaceCode = 'not-found' | 'ambiguous' | 'cross-paragraph' | 'cross-cell' | 'special' | 'unreadable' | 'verify';
export type DocxReplaceResult =
  | { ok: true; buf: Buffer; expect: { paragraph: number; text: string } }
  | { ok: false; code: DocxReplaceCode; detail?: string };

/** 上下文每一边至少对上几个字才算确认（和渲染端 `pdfQuote.QUOTE_CONFIRM` 一样） */
const CONFIRM = 8;
const DOC_XML = 'word/document.xml';

const unesc = (s: string): string => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
  .replace(/&amp;/g, '&');
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const WS = /\s/;

/** 一段里的一个片段：`<w:t>` 的字（能改）或者制表符 / 换行（不能改，选中了就不当场改） */
interface Piece { kind: 't' | 'mark'; text: string; tagStart: number; tagEnd: number; openEnd: number; closeStart: number }
interface Para { start: number; end: number; cell: number; pieces: Piece[]; text: string; at: Array<{ piece: number; off: number }> }

/** 文档里的段落（按出现顺序；表格里的段落记它在第几个单元格，-1 = 不在表格里） */
function parseParagraphs(xml: string): Para[] {
  const cells: Array<[number, number]> = [];
  for (const m of xml.matchAll(/<w:tc[\s>][\s\S]*?<\/w:tc>/g)) cells.push([m.index!, m.index! + m[0].length]);
  const out: Para[] = [];
  for (const m of xml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)) {
    const start = m.index!;
    const body = m[0];
    const cell = cells.findIndex(([a, b]) => start >= a && start < b);
    const pieces: Piece[] = [];
    const re = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:t(?:\s[^>]*)?\/>|<w:tab\s*\/>|<w:br\b[^>]*\/>|<w:cr\s*\/>|<w:delText\b[\s\S]*?<\/w:delText>|<w:instrText\b[\s\S]*?<\/w:instrText>/g;
    for (const t of body.matchAll(re)) {
      const tag = t[0];
      const at = start + t.index!;
      if (tag.startsWith('<w:delText') || tag.startsWith('<w:instrText')) continue;   // 删掉的字、域代码不是正文
      if (tag.startsWith('<w:t') && !tag.startsWith('<w:tab')) {
        if (tag.endsWith('/>')) continue;
        const openEnd = at + tag.indexOf('>') + 1;
        const closeStart = at + tag.length - '</w:t>'.length;
        pieces.push({ kind: 't', text: unesc(t[1] ?? ''), tagStart: at, tagEnd: at + tag.length, openEnd, closeStart });
      } else {
        pieces.push({ kind: 'mark', text: tag.startsWith('<w:tab') ? '\t' : '\n', tagStart: at, tagEnd: at + tag.length, openEnd: at, closeStart: at });
      }
    }
    let text = '';
    const map: Array<{ piece: number; off: number }> = [];
    pieces.forEach((p, i) => { for (let k = 0; k < p.text.length; k += 1) { map.push({ piece: i, off: k }); text += p.text[k]; } });
    out.push({ start, end: start + body.length, cell, pieces, text, at: map });
  }
  return out;
}

/** 每一段的文字（给测试 / 写盘后核对用） */
export async function docxParagraphs(buf: Buffer): Promise<Array<{ text: string; cell: number }>> {
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file(DOC_XML)!.async('string');
  return parseParagraphs(xml).map((p) => ({ text: p.text, cell: p.cell }));
}

/** 去掉空白之后的字 + 每个字在哪一段的哪个位置 */
function flatten(paras: Para[]): { flat: string; at: Array<{ para: number; ch: number }> } {
  let flat = '';
  const at: Array<{ para: number; ch: number }> = [];
  paras.forEach((p, pi) => { for (let i = 0; i < p.text.length; i += 1) { if (WS.test(p.text[i])) continue; flat += p.text[i]; at.push({ para: pi, ch: i }); } });
  return { flat, at };
}
const squash = (s: string) => Array.from(String(s || '')).filter((c) => !WS.test(c)).join('');

/** 页眉页脚的一行最多几个字（去空白后） */
const EDGE_LINE_MAX = 40;
/** 页码域的结果在模板里的占位（印出来是几个数字） */
const PAGE_SLOT = '\u0001';
const PAGE_FIELD = /^\s*(?:PAGE|NUMPAGES|SECTIONPAGES)\b/i;

/**
 * **这份 docx 真正的页眉页脚**（`word/header*.xml` / `word/footer*.xml`）里的每一段，以及按制表符分开的左 / 中 / 右每一块：
 *   · 没有页码域的 → 原样一行字（去空白，`lines`）；
 *   · 带页码域（PAGE / NUMPAGES / SECTIONPAGES，简单域 `fldSimple` 或 begin / instrText / separate / end 那种）的 → 一个模板，
 *     域的结果那里是「若干个数字」（`templates`）：「第 {PAGE} 页」认「第 3 页」，「- {PAGE} -」认「- 3 -」。
 * 只有这两种来源能确认一行是页眉页脚；光看样子像页码（一行数字）不算 —— 正文里的编号、表格里的数字也长这样（审查意见）。
 */
export interface EdgeText { lines: Set<string>; templates: RegExp[] }
export function edgeTextOf(partXmls: string[]): EdgeText {
  const lines = new Set<string>();
  const templates: RegExp[] = [];
  const tok = /<w:fldSimple\b[^>]*?w:instr="([^"]*)"[^>]*?(\/)?>|<\/w:fldSimple>|<w:fldChar\b[^>]*?w:fldCharType="(begin|separate|end)"[^>]*?\/?>|<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>|<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\b[^>]*\/>/g;
  for (const xml of partXmls) {
    for (const pm of xml.matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)) {
      /* 正在里面的域：instr = 域代码，result = 已经过了 separate（简单域一开始就是结果） */
      const stack: Array<{ instr: string; result: boolean; simple: boolean }> = [];
      let s = '';
      for (const t of pm[0].matchAll(tok)) {
        const tag = t[0];
        if (tag.startsWith('<w:fldSimple')) { if (!t[2]) stack.push({ instr: unesc(t[1] || ''), result: true, simple: true }); continue; }
        if (tag === '</w:fldSimple>') { for (let i = stack.length - 1; i >= 0; i -= 1) if (stack[i].simple) { stack.splice(i, 1); break; } continue; }
        if (t[3] === 'begin') { stack.push({ instr: '', result: false, simple: false }); continue; }
        if (t[3] === 'separate') { const top = stack[stack.length - 1]; if (top) top.result = true; continue; }
        if (t[3] === 'end') { for (let i = stack.length - 1; i >= 0; i -= 1) if (!stack[i].simple) { stack.splice(i, 1); break; } continue; }
        if (tag.startsWith('<w:instrText')) { const top = stack[stack.length - 1]; if (top && !top.result) top.instr += unesc(t[4] || ''); continue; }
        if (tag.startsWith('<w:tab') || tag.startsWith('<w:br')) { s += '\t'; continue; }
        const text = unesc(t[5] ?? '');
        if (stack.some((f) => f.result && PAGE_FIELD.test(f.instr))) { if (text && !s.endsWith(PAGE_SLOT)) s += PAGE_SLOT; }
        else if (!stack.some((f) => !f.result)) s += text;   // 还在域代码那一段里的字不是印出来的字
      }
      for (const seg of [s, ...s.split('\t')]) {
        const sq = squash(seg);
        if (!sq || sq === PAGE_SLOT) {
          /* 一整块只有一个页码域（页脚正中一个页码）：认一行纯数字 */
          if (sq === PAGE_SLOT) templates.push(/^\d+$/);
          continue;
        }
        if (!sq.includes(PAGE_SLOT)) { lines.add(sq); continue; }
        const re = sq.split(PAGE_SLOT).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\d+');
        templates.push(new RegExp(`^${re}$`));
      }
    }
  }
  return { lines, templates };
}
const isEdgeLine = (t: string, edge: EdgeText): boolean => t.length <= EDGE_LINE_MAX && (edge.lines.has(t) || edge.templates.some((r) => r.test(t)));

/**
 * 上下文的一边可以怎么比：原样一份；另外，**页边上**（前文的开头、后文的结尾 —— PDF 文字层里一页的页眉在最前、页脚在最后）
 * 至多去掉两整行**确认是页眉页脚的**行之后再比一份。确认 = 短、并且这行字**来自这份 docx 真正的页眉页脚**（`edgeTextOf`：
 * 和某一段 / 某一块整行相等，或者对上带页码域的那一块的模板；只是某段里的一部分不算，光看样子像页码也不算）。只是「当前正文里没有」不算 —— 被删掉的那段旧正文也是这样
 * （审查意见：目标段落整段删了、只剩别处同文时，不能把旧正文当页眉丢掉、放行到别处去）。确认不了就留着当上下文，对不上就拒绝。
 */
function sideVariants(raw: string, side: 'before' | 'after', edge: EdgeText): string[] {
  const out = [squash(raw)];
  const lines = String(raw || '').split('\n');
  for (let k = 1; k <= 2 && k < lines.length; k += 1) {
    const dropped = side === 'before' ? lines.slice(0, k) : lines.slice(lines.length - k);
    const edgeLike = dropped.every((l) => {
      const t = squash(l);
      return !t || isEdgeLine(t, edge);
    });
    if (!edgeLike) break;
    out.push(squash((side === 'before' ? lines.slice(k) : lines.slice(0, lines.length - k)).join('\n')));
  }
  return out;
}

export async function replaceInDocx(buf: Buffer, anchor: DocxAnchor, text: string): Promise<DocxReplaceResult> {
  let zip: JSZip;
  let xml: string;
  /* 这份文档真正的页眉页脚（每一段 / 每一块的字、带页码域的模板）—— 认 PDF 文字层夹进上下文里的页眉页脚行用 */
  let edge: EdgeText = { lines: new Set(), templates: [] };
  try {
    zip = await JSZip.loadAsync(buf);
    const f = zip.file(DOC_XML);
    if (!f) return { ok: false, code: 'unreadable' };
    xml = await f.async('string');
    const parts: string[] = [];
    for (const name of Object.keys(zip.files).filter((n) => /^word\/(?:header|footer)\d*\.xml$/i.test(n)).sort()) parts.push(await zip.file(name)!.async('string'));
    edge = edgeTextOf(parts);
  } catch { return { ok: false, code: 'unreadable' }; }
  if (/[\r\n]/.test(text)) return { ok: false, code: 'special', detail: 'newline' };
  const paras = parseParagraphs(xml);
  const { flat, at } = flatten(paras);
  const q = squash(anchor.quote);
  if (!q) return { ok: false, code: 'not-found' };
  /*
    **两边的上下文都要对得上**（每边至少 8 个字，上下文本来更短就整段），原文只剩一处也一样 —— 选中的那一处可能已经被改掉了、
    剩下的这一处是别处同样的字，一边对得上不算数（审查意见：前文「乙方」对「甲方」这种实打实的冲突必须拒绝）。
    PDF 文字层里夹进来的页眉页码单独认（`sideVariants`：只去页边上像页眉页脚的整行），不靠「另一边对得上就放行」。
    某一边没有上下文（文档开头 / 结尾、或者那一边只有页眉页码）时，另一边必须真对上字。
  */
  const befores = sideVariants(anchor.before, 'before', edge);
  const afters = sideVariants(anchor.after, 'after', edge);
  const sideMatch = (pos: number, variants: string[], side: 'before' | 'after'): { ok: boolean; got: number } => {
    let best = { ok: false, got: 0 };
    for (const v of variants) {
      let m = 0;
      if (side === 'before') while (m < v.length && pos - 1 - m >= 0 && flat[pos - 1 - m] === v[v.length - 1 - m]) m += 1;
      else while (m < v.length && pos + m < flat.length && flat[pos + m] === v[m]) m += 1;
      const ok = m >= Math.min(v.length, CONFIRM);
      if (ok && (!best.ok || m > best.got)) best = { ok, got: m };
      else if (!best.ok && m > best.got) best = { ok: false, got: m };
    }
    return best;
  };
  const hasContext = !!squash(anchor.before) || !!squash(anchor.after);
  const hits: Array<{ pos: number; score: number; confirmed: boolean }> = [];
  for (let pos = flat.indexOf(q); pos >= 0; pos = flat.indexOf(q, pos + 1)) {
    const b = sideMatch(pos, befores, 'before');
    const a = sideMatch(pos + q.length, afters, 'after');
    /* 两边都过；而且有上下文的话至少真对上了几个字（不能两边都靠「去掉页眉之后什么也不剩」过关） */
    hits.push({ pos, score: a.got + b.got, confirmed: b.ok && a.ok && (!hasContext || a.got + b.got > 0) });
  }
  if (!hits.length) return { ok: false, code: 'not-found' };
  const ok = hits.filter((h) => h.confirmed).sort((x, y) => y.score - x.score);
  /* 只有一处、上下文对不上 = 目标不在了（被改过），不改别处；多处里对得上的不止一处且分不出高低 = 分不出 */
  if (!ok.length) return hits.length === 1 ? { ok: false, code: 'not-found' } : { ok: false, code: 'ambiguous', detail: String(hits.length) };
  if (ok.length > 1 && ok[0].score === ok[1].score) return { ok: false, code: 'ambiguous', detail: String(hits.length) };
  const pick = ok[0];
  const first = at[pick.pos];
  const last = at[pick.pos + q.length - 1];
  if (first.para !== last.para) {
    const c1 = paras[first.para].cell;
    const c2 = paras[last.para].cell;
    return { ok: false, code: c1 >= 0 && c2 >= 0 && c1 !== c2 ? 'cross-cell' : 'cross-paragraph' };
  }
  const p = paras[first.para];
  const s = first.ch;
  const e = last.ch + 1;
  if (p.at.slice(s, e).some((m) => p.pieces[m.piece].kind === 'mark')) return { ok: false, code: 'special', detail: 'tab' };
  /* 每个被选中的 <w:t>：第一个 = 前面没选中的 + 新文字 (+ 同一个 t 里后面没选中的)；其余 = 只留没选中的那部分 */
  const firstPiece = p.at[s].piece;
  const lastPiece = p.at[e - 1].piece;
  const edits: Array<{ piece: number; content: string }> = [];
  for (let i = firstPiece; i <= lastPiece; i += 1) {
    const pc = p.pieces[i];
    if (pc.kind !== 't') continue;
    const from = i === firstPiece ? p.at[s].off : 0;
    const to = i === lastPiece ? p.at[e - 1].off + 1 : pc.text.length;
    edits.push({ piece: i, content: pc.text.slice(0, from) + (i === firstPiece ? text : '') + pc.text.slice(to) });
  }
  let out = xml;
  for (const ed of [...edits].reverse()) {
    const pc = p.pieces[ed.piece];
    const open = out.slice(pc.tagStart, pc.openEnd);
    const openTag = /xml:space=/.test(open) ? open : open.replace(/^<w:t/, '<w:t xml:space="preserve"');
    out = out.slice(0, pc.tagStart) + openTag + esc(ed.content) + '</w:t>' + out.slice(pc.tagEnd);
  }
  const expectText = p.text.slice(0, s) + text + p.text.slice(e);
  /* 重抽核对：这一段正好是「原文换成新文字」之后的样子，别的段一字不差 */
  const check = parseParagraphs(out);
  if (check.length !== paras.length || check[first.para].text !== expectText
    || check.some((c, i) => i !== first.para && c.text !== paras[i].text)) {
    return { ok: false, code: 'verify' };
  }
  zip.file(DOC_XML, out);
  const next = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { ok: true, buf: next, expect: { paragraph: first.para, text: expectText } };
}

/** 写盘之后再读回来核对（盘上那份那一段确实是新的样子） */
export async function verifyDocxReplace(buf: Buffer, expect: { paragraph: number; text: string }): Promise<boolean> {
  try {
    const ps = await docxParagraphs(buf);
    return ps[expect.paragraph]?.text === expect.text;
  } catch { return false; }
}
