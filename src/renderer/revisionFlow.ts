/**
 * **修订视图：把「基准 → 当前」的修订插进文字流**（照 Word「所有标记」）—— 测试 `tests/revisionFlow.test.ts`（happy-dom）。
 *
 * 修订数据（`revisionModel.ts` 的 RevItem）是对着**当前版本的文字层**算的（Word / PPT / PDF 是 pdf.js 取的行，文本 / Markdown 是源文件行）；
 * 而这里的 DOM 是另一种渲染（docx-preview 把 docx 渲染成的 HTML、Markdown 渲染出来的 HTML、代码的 `<pre>`）。两边是同一份内容，
 * 只是空白、换行、列表符号、Markdown 标记不一样 —— 所以**去掉空白后按字对齐**（`alignChars`，Myers），把每一处修订的落点
 * 映射到 DOM 的文本节点（第几个文本节点 + 节点内偏移），再**拆开文本节点插进去**：
 *   - 新增 / 改后的文字：包一层 `<ins class="rev-ins">`（跨几个文本节点就包几段，同一个 id）；
 *   - 删除 / 被替换的原文：在原位置插 `<del class="rev-del">原文</del>`，占正常宽度、把后面的字往后推，绝不盖住任何字；
 *     修改 = 紧挨着的一段 del + 一段 ins（先删后增）；
 *   - 整段删掉的：落点在一段（p / 标题 / 列表项）开头时，在那一段**前面**插一个同类的块（`rev-del-block`）；表格单元格里插在格子开头；
 *     删到文末的接在最后一段后面；
 *   - 落点对不上（那几个字在 DOM 里找不到）：那一处不乱放，在离它最近的那一段末尾标一个小 ⚠（`rev-warn`），由审阅窗格列出。
 * 返回每一处修订落在哪一块（左边距修订线按块画）和映射失败的那几处。
 */
import { seqHunks, type RevBase, type RevChange } from './revisionModel.ts';

/** 一个文本节点：它的字（按 code point）、在哪一块（p / h1–h6 / li / td / th / pre…） */
export interface FlowSeg { node: Text; block: Element | null }

const BLOCK_TAGS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'PRE', 'BLOCKQUOTE', 'DT', 'DD', 'CAPTION']);
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'BUTTON', 'TEXTAREA', 'INPUT', 'SELECT']);
/** 界面控件（不是正文）：插进去的被删原文 / ⚠、批注的状态标记和它的浮层 —— 采正文、算选区、找批注时都跳过整棵子树 */
const SKIP_CLASSES = ['rev-del', 'rev-warn', 'rev-quote-slot', 'rev-quote-status', 'pv-quote-pop', 'pv-rev-hover'];

/** 每一处修订落在哪：它的块（画修订线）和 DOM 里第一个元素（定位、悬停浮层） */
export interface FlowPlaced { id: string; block: Element | null; el: Element | null }
export interface FlowResult { placed: FlowPlaced[]; failed: string[] }

/** 容器里按文档顺序的文本节点（跳过空白节点、script / style、我们自己插进去的修订元素） */
export function collectSegments(root: Element): FlowSeg[] {
  const out: FlowSeg[] = [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* SHOW_TEXT */);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n as Text;
    if (!t.data) continue;
    let p: Element | null = t.parentElement;
    let skip = false;
    let block: Element | null = null;
    while (p && p !== root.parentElement) {
      if (SKIP_TAGS.has(p.tagName) || SKIP_CLASSES.some((c) => p!.classList?.contains(c))) { skip = true; break; }
      if (!block && BLOCK_TAGS.has(p.tagName)) block = p;
      if (p === root) break;
      p = p.parentElement;
    }
    if (!skip) out.push({ node: t, block: block || t.parentElement });
  }
  return out;
}

const isWs = (ch: string) => /\s/.test(ch);

/**
 * **去掉空白后按字对齐**：给 src 每个字（code point 下标）一个 dst 下标（对上了）或 -1。空白不参与对齐（两边的空白本来就不一样）。
 * 改动太多（超过 `maxD` 步）就整段对不上（全 -1）—— 调用方把那几处标 ⚠。
 */
export function alignChars(src: string[], dst: string[], maxD = 3000): Int32Array {
  const map = new Int32Array(src.length).fill(-1);
  const si: number[] = [];
  const di: number[] = [];
  const sv: string[] = [];
  const dv: string[] = [];
  src.forEach((c, i) => { if (!isWs(c)) { si.push(i); sv.push(c); } });
  dst.forEach((c, i) => { if (!isWs(c)) { di.push(i); dv.push(c); } });
  const hunks = seqHunks(sv, dv, maxD);
  let a = 0;
  let b = 0;
  const equal = (aTo: number) => { while (a < aTo) { map[si[a]] = di[b]; a += 1; b += 1; } };
  for (const h of hunks) {
    equal(h.aFrom);
    a = h.aTo;
    b = h.bTo;
  }
  equal(sv.length);
  return map;
}

interface Pos { seg: number; off: number }

/**
 * **插进去**：`items` 的行列是 `cur`（当前版本的文字层）里的；`root` 是渲染好的当前版本。返回每一处落在哪、哪几处映射失败。
 * 同一个容器不要插两次（调用方每次从干净的渲染开始）。
 */
export function applyFlow(root: Element, items: RevChange[], cur: RevBase, opts: { recent?: (id: string) => boolean } = {}): FlowResult {
  const doc = root.ownerDocument;
  const segs = collectSegments(root);
  /* DOM 这边：每个字（code point）属于哪个文本节点、在节点里的 UTF-16 偏移 */
  const dstChars: string[] = [];
  const dstSeg: number[] = [];
  const dstOff: number[] = [];
  segs.forEach((s, k) => {
    let off = 0;
    for (const ch of Array.from(s.node.data)) { dstChars.push(ch); dstSeg.push(k); dstOff.push(off); off += ch.length; }
  });
  /* 修订那边：当前文字层的字，和每一行从第几个字开始 */
  const srcChars: string[] = [];
  const lineStart: number[] = [];
  cur.lines.forEach((l, i) => {
    if (i) srcChars.push('\n');
    lineStart.push(srcChars.length);
    for (const ch of Array.from(l)) srcChars.push(ch);
  });
  const map = alignChars(srcChars, dstChars);
  const lineLen = (l: number) => Array.from(cur.lines[l - 1] ?? '').length;
  const offsetOf = (line: number, col: number) => (line - 1 < lineStart.length ? lineStart[line - 1] + col : srcChars.length);
  /** dst 第 i 个字之前 / 之后的位置 */
  const before = (i: number): Pos => ({ seg: dstSeg[i], off: dstOff[i] });
  const after = (i: number): Pos => ({ seg: dstSeg[i], off: dstOff[i] + dstChars[i].length });
  /** src [s, e) 里第一个 / 最后一个不是空白的字 */
  const firstNonWs = (s: number, e: number) => { for (let i = s; i < e; i += 1) if (!isWs(srcChars[i])) return i; return -1; };
  const lastNonWs = (s: number, e: number) => { for (let i = e - 1; i >= s; i -= 1) if (!isWs(srcChars[i])) return i; return -1; };
  /** 插入点：src 第 s 个字之前 —— 往后找第一个对上的非空白字（插在它前面）；找不到再往前找（插在它后面） */
  const anchorAt = (s: number): { pos: Pos; dst: number; atStart: boolean } | null => {
    const nextNonWs = firstNonWs(s, srcChars.length);
    if (nextNonWs >= 0 && map[nextNonWs] >= 0) return { pos: before(map[nextNonWs]), dst: map[nextNonWs], atStart: true };
    const prevNonWs = lastNonWs(0, s);
    if (prevNonWs >= 0 && map[prevNonWs] >= 0) return { pos: after(map[prevNonWs]), dst: map[prevNonWs], atStart: false };
    return null;
  };
  /** 离 src 第 s 个字最近的、对上了的 dst 字（⚠ 放在它那一块的末尾） */
  const nearest = (s: number): number => {
    for (let d = 0; d < srcChars.length; d += 1) {
      if (s + d < srcChars.length && map[s + d] >= 0) return map[s + d];
      if (s - d >= 0 && s - d < srcChars.length && map[s - d] >= 0) return map[s - d];
      if (s + d >= srcChars.length && s - d < 0) break;
    }
    return -1;
  };
  /** 这个 dst 字是不是它那一块里第一个非空白字（整段删除插成一块的条件） */
  const firstInBlock = (i: number) => {
    const block = segs[dstSeg[i]].block;
    for (let j = i - 1; j >= 0; j -= 1) {
      if (segs[dstSeg[j]].block !== block) return true;
      if (!isWs(dstChars[j])) return false;
    }
    return true;
  };

  /*
    **落点要有上下文佐证**：全局按字对齐会把只有一边有的字（例如没渲染出来的页眉「Report」）对到正文里同样的字上。
    所以每一处在当前文字层里紧挨着的前后几个字（各最多 CTXN 个非空白字）也得大多对得上（各至少一半）—— 对不上就是落点不可靠，
    退回 ⚠，不把别处的字标成新增 / 修改。
  */
  const CTXN = 4;
  const contextOk = (s: number, e: number): boolean => {
    const bef: number[] = [];
    for (let i = s - 1; i >= 0 && bef.length < CTXN; i -= 1) if (!isWs(srcChars[i])) bef.push(i);
    const aft: number[] = [];
    for (let i = e; i < srcChars.length && aft.length < CTXN; i += 1) if (!isWs(srcChars[i])) aft.push(i);
    const ok = (xs: number[]) => !xs.length || xs.filter((i) => map[i] >= 0).length * 2 >= xs.length;
    return ok(bef) && ok(aft);
  };

  type Op =
    | { kind: 'wrap'; id: string; from: Pos; to: Pos; key: number; del?: string; recent: boolean }
    | { kind: 'del'; id: string; at: Pos; text: string; key: number; recent: boolean }
    | { kind: 'block'; id: string; ref: Element; where: 'before' | 'after' | 'inside'; text: string; key: number; recent: boolean }
    | { kind: 'warn'; id: string; block: Element | null; key: number };
  const ops: Op[] = [];
  const failed: string[] = [];
  const fail = (it: RevChange, s: number) => {
    failed.push(it.id);
    const n = nearest(Math.min(s, Math.max(0, srcChars.length - 1)));
    ops.push({ kind: 'warn', id: it.id, block: n >= 0 ? segs[dstSeg[n]].block : null, key: n >= 0 ? n + 0.9 : Number.MAX_SAFE_INTEGER });
  };

  for (const it of items) {
    const recent = !!opts.recent?.(it.id);
    const inline = !it.whole && !!it.col;
    const s = inline ? offsetOf(it.from, it.col![0]) : offsetOf(it.from, 0);
    const e = inline ? offsetOf(it.from, it.col![1]) : it.to >= it.from ? offsetOf(it.to, lineLen(it.to)) : s;
    if (it.kind === 'del') {
      /*
        删的是一行末尾的字：接在这一行最后一个对上的字后面 —— 往后找会越过换行、落到下一段开头（显示和跳转都跑到下一段）。
      */
      const lineHead = lineStart[it.from - 1] ?? srcChars.length;
      const prevInLine = inline && it.col![0] >= lineLen(it.from) ? lastNonWs(lineHead, s) : -1;
      const a = prevInLine >= 0 && map[prevInLine] >= 0
        ? { pos: after(map[prevInLine]), dst: map[prevInLine], atStart: false }
        : anchorAt(s);
      if (!a || !contextOk(s, s)) { fail(it, s); continue; }
      /* 整段删掉、落点在一段开头：插成一块（在那一段前面；表格格子里插在格子开头；删到文末接在最后一段后面） */
      if (it.whole && (a.atStart ? firstInBlock(a.dst) : true)) {
        const block = segs[a.pos.seg].block;
        if (block) {
          const cell = block.tagName === 'TD' || block.tagName === 'TH';
          /*
            落点是整张表格的第一个字（删掉的那一段原来在表格前面）：插在表格前面，不塞进第一个格子。
            docx-preview 的格子里还套着 p（块是那个 p），所以按 closest('td, th') 认是不是在表格里。
          */
          const table = block.closest('td, th') ? block.closest('table') : null;
          const tableStart = !!table && a.atStart && !dstChars.slice(0, a.dst).some((ch, j) => !isWs(ch) && table.contains(segs[dstSeg[j]].node));
          const ref = tableStart ? table! : block;
          ops.push({ kind: 'block', id: it.id, ref, where: !a.atStart ? 'after' : cell && !tableStart ? 'inside' : 'before', text: it.old, key: a.dst + (a.atStart ? -0.5 : 0.5), recent });
          continue;
        }
      }
      ops.push({ kind: 'del', id: it.id, at: a.pos, text: it.old, key: a.dst + (a.atStart ? -0.5 : 0.5), recent });
      continue;
    }
    /*
      新增 / 修改：新文字里第一个 / 最后一个**对得上**的字就是 ins 的头尾 —— 只有一边有的字（Markdown 的「- 」「# 」、列表符号）
      不算；一个字都对不上才算失败。
    */
    let f = -1;
    let l = -1;
    let total = 0;
    let hit = 0;
    for (let i = s; i < e; i += 1) {
      if (isWs(srcChars[i])) continue;
      total += 1;
      if (map[i] >= 0) { hit += 1; if (f < 0) f = i; l = i; }
    }
    /* 新文字本身也得大多在渲染结果里（至少一半），前后上下文也对得上 */
    if (f < 0 || map[l] < map[f] || hit * 2 < total || !contextOk(s, e)) { fail(it, s); continue; }
    ops.push({ kind: 'wrap', id: it.id, from: before(map[f]), to: after(map[l]), key: map[f], ...(it.kind === 'mod' && it.old ? { del: it.old } : {}), recent });
  }

  const delEl = (id: string, text: string, recent: boolean) => {
    const d = doc.createElement('del');
    d.className = `rev-del${recent ? ' recent' : ''}`;
    d.dataset.revId = id;
    d.textContent = text;
    return d;
  };
  /** 在第 seg 个文本节点的 off 处拆开，返回右半边（off 在末尾时返回 null —— 插在节点后面） */
  const splitAt = (p: Pos): { parent: Node; ref: Node | null } => {
    const node = segs[p.seg].node;
    if (p.off <= 0) return { parent: node.parentNode!, ref: node };
    if (p.off >= node.data.length) return { parent: node.parentNode!, ref: node.nextSibling };
    const right = node.splitText(p.off);
    return { parent: node.parentNode!, ref: right };
  };
  const placed = new Map<string, FlowPlaced>();
  const note = (id: string, el: Element, block: Element | null) => {
    const p = placed.get(id);
    if (!p) placed.set(id, { id, block, el });
    else { p.el = el; if (!p.block) p.block = block; }
  };

  /* 从后往前插：拆后面的文本节点不影响前面的位置（splitText 后左半边还是原来那个节点） */
  ops.sort((x, y) => y.key - x.key);
  for (const op of ops) {
    if (op.kind === 'warn') {
      if (!op.block) continue;
      const w = doc.createElement('span');
      w.className = 'rev-warn';
      w.dataset.revId = op.id;
      w.textContent = '⚠';
      w.title = '这一处修订没能对到正文上，见修订列表';
      op.block.appendChild(w);
      note(op.id, w, op.block);
      continue;
    }
    if (op.kind === 'block') {
      /* 删掉的那一段是什么类型不知道（基准文字层只有字）：列表里插 li、格子里插 div，其余一律 p —— 不跟着下一段变成标题 */
      const tag = op.ref.tagName === 'LI' ? 'li' : op.ref.tagName === 'TD' || op.ref.tagName === 'TH' ? 'div' : 'p';
      const box = doc.createElement(tag);
      box.className = 'rev-del-block';
      box.appendChild(delEl(op.id, op.text, op.recent));
      if (op.where === 'inside') op.ref.insertBefore(box, op.ref.firstChild);
      else if (op.where === 'after') op.ref.parentNode?.insertBefore(box, op.ref.nextSibling);
      else op.ref.parentNode?.insertBefore(box, op.ref);
      note(op.id, box.firstChild as Element, box);
      continue;
    }
    if (op.kind === 'del') {
      const { parent, ref } = splitAt(op.at);
      const d = delEl(op.id, op.text, op.recent);
      parent.insertBefore(d, ref);
      note(op.id, d, segs[op.at.seg].block);
      continue;
    }
    /* wrap：跨几个文本节点就包几段（从后往前） */
    const pieces: Array<{ seg: number; from: number; to: number }> = [];
    for (let k = op.to.seg; k >= op.from.seg; k -= 1) {
      const len = segs[k].node.data.length;
      const from = k === op.from.seg ? op.from.off : 0;
      const to = k === op.to.seg ? op.to.off : len;
      if (to > from) pieces.push({ seg: k, from, to });
    }
    let first: Element | null = null;
    for (const pc of pieces) {
      const node = segs[pc.seg].node;
      const mid = pc.from > 0 ? node.splitText(pc.from) : node;
      if (pc.to - pc.from < mid.data.length) mid.splitText(pc.to - pc.from);
      const ins = doc.createElement('ins');
      ins.className = `rev-ins${op.recent ? ' recent' : ''}`;
      ins.dataset.revId = op.id;
      mid.parentNode!.insertBefore(ins, mid);
      ins.appendChild(mid);
      first = ins;
      note(op.id, ins, segs[pc.seg].block);
    }
    if (op.del && first) {
      const d = delEl(op.id, op.del, op.recent);
      first.parentNode!.insertBefore(d, first);
      note(op.id, d, segs[op.from.seg].block);
    }
  }
  /* 每一处的「第一个元素」= 文档顺序里最靠前的那个（插入是从后往前的，最后记下的就是最前面那个） */
  return { placed: items.map((it) => placed.get(it.id)).filter((x): x is FlowPlaced => !!x), failed };
}

/* ── 修订视图里也能选字提意见（照原来页面视图的批注：第几页 + 那一页文字里的 [start, end)） ─────────────────────────── */

/** 去掉空白之后的串 + 每个字在原串里的下标 */
function stripWs(s: string): { str: string; idx: number[] } {
  let str = '';
  const idx: number[] = [];
  for (let i = 0; i < s.length; i += 1) if (!/\s/.test(s[i])) { str += s[i]; idx.push(i); }
  return { str, idx };
}

/**
 * **在几页文字里找一段字**（空白不算）：出现好几次时按前后上下文（各最多 20 个字）对得最多的那一处 —— 返回第几页、那一页文字里的
 * [start, end)（UTF-16 下标，和页面视图文字层的偏移同一个口径）。找不到给 null。
 */
export function locateText(texts: string[], quote: string, before = '', after = ''): { page: number; start: number; end: number } | null {
  const q = stripWs(quote).str;
  if (!q) return null;
  const b = stripWs(before).str.slice(-20);
  const a = stripWs(after).str.slice(0, 20);
  let best: { page: number; start: number; end: number; score: number } | null = null;
  texts.forEach((t, p) => {
    const s = stripWs(t || '');
    for (let at = s.str.indexOf(q); at >= 0; at = s.str.indexOf(q, at + 1)) {
      let score = 0;
      for (let k = 1; k <= b.length && at - k >= 0 && s.str[at - k] === b[b.length - k]; k += 1) score += 1;
      for (let k = 0; k < a.length && at + q.length + k < s.str.length && s.str[at + q.length + k] === a[k]; k += 1) score += 1;
      if (!best || score > best.score) best = { page: p + 1, start: s.idx[at], end: s.idx[at + q.length - 1] + 1, score };
    }
  });
  if (!best) return null;
  const { page, start, end } = best;
  return { page, start, end };
}

/** 修订视图里的正文（不含插进去的 del / ⚠）和每个文本节点在它里面从第几个字开始 */
function flowText(root: Element): { segs: FlowSeg[]; starts: number[]; full: string } {
  const segs = collectSegments(root);
  const starts: number[] = [];
  let full = '';
  for (const s of segs) { starts.push(full.length); full += s.node.data; }
  return { segs, starts, full };
}

/**
 * **修订视图里选中的那一段**（只算当前版本的字 —— 插进去的被删原文不算）：选中的字、前后各 40 个字的上下文。选区不在 `root` 里给 null。
 */
export function flowSelection(root: Element, range: Range): { text: string; before: string; after: string } | null {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const { segs, starts, full } = flowText(root);
  const doc = root.ownerDocument;
  const offsetOf = (node: Node, offset: number): number => {
    for (let k = 0; k < segs.length; k += 1) {
      const n = segs[k].node;
      if (n === node) return starts[k] + Math.min(offset, n.data.length);
      const r = doc.createRange();
      r.selectNode(n);
      if (r.comparePoint(node, offset) < 0) return starts[k];
    }
    return full.length;
  };
  const s = offsetOf(range.startContainer, range.startOffset);
  const e = offsetOf(range.endContainer, range.endOffset);
  if (e <= s || !full.slice(s, e).trim()) return null;
  return { text: full.slice(s, e), before: full.slice(Math.max(0, s - 40), s), after: full.slice(e, e + 40) };
}

/**
 * **在修订视图里标出一段字**（已有的批注：原文 + 上下文）：按上下文找到那一处，包成 `make()` 造出来的元素（跨几个文本节点包几段）。
 * 返回最后一段（状态标记接在它后面）；找不到给 null。
 */
export function markFlowText(root: Element, quote: string, before: string, after: string, make: () => HTMLElement): HTMLElement | null {
  const { segs, starts, full } = flowText(root);
  const loc = locateText([full], quote, before, after);
  if (!loc) return null;
  let last: HTMLElement | null = null;
  for (let k = segs.length - 1; k >= 0; k -= 1) {
    const from = Math.max(loc.start, starts[k]) - starts[k];
    const to = Math.min(loc.end, starts[k] + segs[k].node.data.length) - starts[k];
    if (to <= from) continue;
    const node = segs[k].node;
    const mid = from > 0 ? node.splitText(from) : node;
    if (to - from < mid.data.length) mid.splitText(to - from);
    const el = make();
    mid.parentNode!.insertBefore(el, mid);
    el.appendChild(mid);
    if (!last) last = el;
  }
  return last;
}

/**
 * **跳转定位用的锚点**：简单标记下删除（`del` / 整段删除块）是 display:none，量出来是 0×0、位置在容器顶上，拿它滚会滚到正文开头。
 * 从这一处往外找第一个看得见的（行内删除 → 它所在的那一段）；整段删除块整个藏着就用它后面（没有就前面）看得见的那一段。
 */
export function revAnchor(el: Element, root: Element): Element {
  const seen = (x: Element) => { const r = x.getBoundingClientRect(); return r.width > 0 || r.height > 0; };
  for (let x: Element | null = el; x && x !== root; x = x.parentElement) {
    if (seen(x)) return x;
    if (x.classList.contains('rev-del-block')) {
      for (let s = x.nextElementSibling; s; s = s.nextElementSibling) if (seen(s)) return s;
      for (let s = x.previousElementSibling; s; s = s.previousElementSibling) if (seen(s)) return s;
    }
  }
  return el;
}

/* ── 批注模式（ReviewPane 逐块的列表，带 💬 / ＋ / ✕ / ✎ 这些 React 按钮）：只换正文那一部分 ─────────────────────────── */

const REV_SEL = 'del.rev-del, ins.rev-ins, .rev-del-block, .rev-warn';

/**
 * **把插好修订的正文搬回真的 DOM 里，按钮不动**：`annotated` 是 `live` 的一份拷贝、已经插好修订（`applyFlow`）。
 * 两边按 `blockSel`（每一块，例如 `li[data-sl]`）一一对应；每块里只有 `partSel`（正文那一部分，例如 `.rv-review-md`）换成插了修订的那份
 * —— 插在原来那份后面、原来那份标 `data-rev-hidden` 藏起来（React 不管这个属性，重渲染不会把它冲掉）；同一块里其余的东西
 * （批注 / 插入 / 删除 / 编辑 / 撤销按钮、正在写的框）还是 React 挂着的真节点，事件照旧。整段删除插成的块（`rev-del-block`）
 * 落在这一块里正文外面的，也一并搬过去放在原来的位置。两边块数对不上（拷贝之后 DOM 变了）就什么都不搬、返回 null。
 * 返回撤销函数：搬进去的拿掉、藏起来的放出来（下一次重新插之前调）。
 */
export function transplantFlow(live: Element, annotated: Element, blockSel: string, partSel: string): (() => void) | null {
  const lb = Array.from(live.querySelectorAll(blockSel));
  const ab = Array.from(annotated.querySelectorAll(blockSel));
  if (lb.length !== ab.length) return null;
  const added: Element[] = [];
  const hidden: Element[] = [];
  const partOf = (b: Element) => Array.from(b.children).find((c) => c.matches(partSel)) || null;
  lb.forEach((liveBlock, i) => {
    const annoBlock = ab[i];
    if (!annoBlock.querySelector(REV_SEL)) return;
    const livePart = partOf(liveBlock);
    const annoPart = partOf(annoBlock);
    if (!livePart || !annoPart) return;
    /* 正文外面、这一块里的整段删除块：按它在正文前 / 后放回去 */
    const kids = Array.from(annoBlock.children);
    const at = kids.indexOf(annoPart);
    const before = kids.slice(0, at).filter((c) => c.classList.contains('rev-del-block'));
    const after = kids.slice(at + 1).filter((c) => c.classList.contains('rev-del-block'));
    for (const el of before) { liveBlock.insertBefore(el, livePart); added.push(el); }
    annoPart.classList.add('rev-flow-part');
    liveBlock.insertBefore(annoPart, livePart.nextSibling);
    added.push(annoPart);
    let ref: Node | null = annoPart.nextSibling;
    for (const el of after) { liveBlock.insertBefore(el, ref); ref = el.nextSibling; added.push(el); }
    livePart.setAttribute('data-rev-hidden', '');
    hidden.push(livePart);
  });
  return () => {
    for (const el of added) el.remove();
    for (const el of hidden) el.removeAttribute('data-rev-hidden');
  };
}
