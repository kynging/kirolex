/**
 * **预览栏修订模式（照 Word「审阅 → 修订」）** —— PURE，有测试（`tests/revisionModel.test.ts`）。
 *
 * 以「基准版本」为起点，算出「基准 → 当前」的**全部**差别（不是只比上一版）：
 *   - 基准 = 这条会话第一次在预览栏打开这份文件时的版本（文字层：一行一个字符串；Word / PPT / PDF 每行还记着在第几页）；
 *     「接受」一处 = 把这一处并进基准（`acceptChanges`），「定稿」= 基准换成当前（`finalizeBase`）；
 *   - 差别按行比（Myers，改动少时很快；文档很长也不受 LCS 格数上限的影响），改了的行再按字比；
 *     **同一位置既有删又有增的算一处「修改」**（一个红色删除线原文 + 一段绿字），中间只隔一个字的两处并成一处；
 *     整行 / 整段被重写的（字对不上一半、或者行数变了）按一处修改，原文是原来那一整段；
 *   - 每处改动有一个稳定的签名（种类 + 原文 + 现文 + 第几次出现，**不含页号 / 行号**：别处加了几行、Word 重排了页都不会把
 *     老改动当成新的），`attributeChanges` 按签名接上之前记下的来源 / 时间 / 第几次写入，新的那些算「本次」；
 *   - 页上标记、顶部条计数、审阅窗格的列表都从同一份 `RevChange[]` 出（`reviewRows` / `filterChanges`）。
 *
 * 行号、列号都是**当前版本**里的（行从 1 起，列按 `Array.from` 的字算，和 pdf.js 文字层每个字一个框对得上）；
 * `base*` 是基准里的位置（接受时改基准用）。
 */

export type RevKind = 'add' | 'del' | 'mod';

/** 一处改动是谁引起的 */
export interface RevSource {
  origin: 'kirolex' | 'external' | 'unknown';
  /** 发起写入的会话（KiroLex 写的） */
  sessionId?: string;
  /** 哪条批注引起的（Word 实时改 / 侧栏批注的票号）和它的说明 */
  commentId?: string;
  commentLabel?: string;
}

export interface RevChange {
  /** 稳定签名（见文件头）—— 接受 / 拒绝 / 跳转都按它认 */
  id: string;
  kind: RevKind;
  /** 当前版本里第几页（文本文件 = 1） */
  page: number;
  /** 当前版本里占的行（闭区间，从 1 起）。删除是空区间：`to === from - 1`，`from` 是原文该插回去的那一行 */
  from: number;
  to: number;
  /** 行内改动：当前那一行里的字 [起, 止)（删除时起 = 止，是原文该在的位置）；整行 / 整段的没有 */
  col?: [number, number];
  /** 基准里占的行（闭区间；新增是空区间）和行内的字 */
  baseFrom: number;
  baseTo: number;
  baseCol?: [number, number];
  /** 原文（基准里的）/ 现文（当前的）；整段的用 `\n` 连 */
  old: string;
  new: string;
  /** 整行 / 整段（不是行内几个字） */
  whole: boolean;
  /** 当前版本里紧挨着的上下文（各最多 `CTX` 个字）—— 给模型「改回去」时说清是哪一处 */
  before: string;
  after: string;
}

/** 落盘的那份：签名 → 第几次写入出现的、什么时候、谁引起的 */
/** `pos` = 这一处在**基准**里的位置（`basePos`）—— 同样的改动出现好几处时，靠它在下一次比对里认出谁是谁（见 `stabilizeIds`） */
export interface StoredChange { id: string; seq: number; at: number; source: RevSource; pos?: number }

/** 一处改动 + 它的来源 / 是不是本次 */
export interface RevItem extends RevChange { seq: number; at: number; source: RevSource; recent: boolean }

/** 基准的文字层：一行一个字符串；`pageOf[i]` = 第 i 行在第几页（文本文件没有） */
export interface RevBase { lines: string[]; pageOf?: number[] }

/** 当前版本：同样的形状 */
export type RevDoc = RevBase;

/** 上下文取多少个字 */
export const CTX = 24;
/** 两行的字至少有这么多一样才按字比，否则按整行重写 */
export const SIMILAR_MIN = 0.4;
/** 行内两处改动之间只隔这么几个字就并成一处 */
export const MERGE_GAP = 1;
/** 标签里最多显示多少个字（超出省略，可点开看全文） */
export const LABEL_MAX = 40;
/** 行比较的 Myers 最多走这么多步（差别太多就退回整段一处，不卡界面） */
export const MAX_EDIT_STEPS = 2000;
/** 一行里按字比时最多走这么多步（很长的一段整个重写了就按整段一处） */
export const MAX_CHAR_STEPS = 600;
/** 基准文字层落盘上限（超了退回页级） */
export const BASE_MAX_BYTES = 5 * 1024 * 1024;

interface Hunk { aFrom: number; aTo: number; bFrom: number; bTo: number }

/**
 * Myers 差分：返回对上的那些 [a 下标, b 下标]（升序）。步数超过 `maxD` 给 null。
 * 每一步只存 V 在 [-d-1, d+1] 那一截，内存是步数的平方，不是步数 × 长度。
 */
function myersPairs<T>(a: T[], b: T[], maxD: number): Array<[number, number]> | null {
  const N = a.length;
  const M = b.length;
  const max = N + M;
  const off = max + 1;
  const V = new Int32Array(2 * max + 3);
  V[off + 1] = 0;
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, maxD); d += 1) {
    trace.push(V.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) { x += 1; y += 1; }
      V[off + k] = x;
      if (x >= N && y >= M) { found = d; break; }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  const pairs: Array<[number, number]> = [];
  let x = N;
  let y = M;
  for (let d = found; d >= 0; d -= 1) {
    const v = trace[d];
    const at = (k: number) => v[k + d + 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) { pairs.push([x - 1, y - 1]); x -= 1; y -= 1; }
    x = prevX;
    y = prevY;
  }
  return pairs.reverse();
}

/** 两串（行或字）比出的改动段（下标从 0、半开区间）。先剥首尾相同的，中间 Myers；太多退回中间整段一处。 */
export function seqHunks<T>(a: T[], b: T[], maxD = MAX_EDIT_STEPS): Hunk[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre += 1;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf += 1;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  if (!am.length && !bm.length) return [];
  const pairs = am.length && bm.length ? myersPairs(am, bm, maxD) : [];
  if (!pairs) return [{ aFrom: pre, aTo: pre + am.length, bFrom: pre, bTo: pre + bm.length }];
  const out: Hunk[] = [];
  let ai = 0;
  let bi = 0;
  for (const [pa, pb] of [...pairs, [am.length, bm.length] as [number, number]]) {
    if (pa > ai || pb > bi) out.push({ aFrom: pre + ai, aTo: pre + pa, bFrom: pre + bi, bTo: pre + pb });
    ai = pa + 1;
    bi = pb + 1;
  }
  return out;
}

/** 行内两处改动只隔 `gap` 个字就并成一处（中间那几个字两边都算进去） */
function mergeClose(hs: Hunk[], gap: number): Hunk[] {
  const out: Hunk[] = [];
  for (const h of hs) {
    const last = out[out.length - 1];
    if (last && h.aFrom - last.aTo <= gap && h.bFrom - last.bTo <= gap && h.aFrom - last.aTo === h.bFrom - last.bTo) {
      last.aTo = h.aTo;
      last.bTo = h.bTo;
    } else out.push({ ...h });
  }
  return out;
}

/** 两行有多像：对上的字 / 长的那行的字数 */
function similarity(a: string[], b: string[], hs: Hunk[]): number {
  const longest = Math.max(a.length, b.length);
  if (!longest) return 1;
  const changed = hs.reduce((n, h) => n + (h.aTo - h.aFrom), 0);
  return (a.length - changed) / longest;
}

const kindOf = (removed: boolean, added: boolean): RevKind => (removed && added ? 'mod' : added ? 'add' : 'del');

/**
 * **基准 → 当前的全部改动**（按在当前版本里的先后排）。`pageOf` 有就带上页号（当前版本的页；删除落在下一行那一页，
 * 删到末尾落在最后一行那一页）。
 */
export function diffRevisions(base: RevBase, cur: RevDoc): RevChange[] {
  const a = base.lines;
  const b = cur.lines;
  const pageAt = (line: number) => {
    const p = cur.pageOf;
    if (!p || !p.length) return 1;
    return p[Math.min(Math.max(line, 1), p.length) - 1] || 1;
  };
  const raw: Array<Omit<RevChange, 'id'>> = [];
  const ctxOf = (line: number, c0: number, c1: number) => {
    const chars = Array.from(b[line - 1] ?? '');
    return { before: chars.slice(Math.max(0, c0 - CTX), c0).join(''), after: chars.slice(c1, c1 + CTX).join('') };
  };
  const wholeCtx = (from: number, to: number) => ({
    before: Array.from(b[from - 2] ?? '').slice(-CTX).join(''),
    after: Array.from(b[to] ?? '').slice(0, CTX).join(''),
  });
  /** 一整块（基准 [aFrom, aTo) → 当前 [bFrom, bTo)，下标从 0）算一处：新增 / 删除 / 修改 */
  const whole = (kind: RevKind, aFrom: number, aTo: number, bFrom: number, bTo: number) => {
    const from = bFrom + 1;
    const to = bTo;
    raw.push({
      kind, page: pageAt(from), from, to, baseFrom: aFrom + 1, baseTo: aTo,
      old: a.slice(aFrom, aTo).join('\n'), new: b.slice(bFrom, bTo).join('\n'), whole: true, ...wholeCtx(from, to),
    });
  };
  /** 一对够像的行：按字比，每一段一处 */
  const inline = (ai: number, bi: number, oc: string[], nc: string[], hs: Hunk[]) => {
    const line = bi + 1;
    for (const c of hs) {
      raw.push({
        kind: kindOf(c.aTo > c.aFrom, c.bTo > c.bFrom), page: pageAt(line), from: line, to: line, col: [c.bFrom, c.bTo],
        baseFrom: ai + 1, baseTo: ai + 1, baseCol: [c.aFrom, c.aTo],
        old: oc.slice(c.aFrom, c.aTo).join(''), new: nc.slice(c.bFrom, c.bTo).join(''), whole: false,
        ...ctxOf(line, c.bFrom, c.bTo),
      });
    }
  };
  const pairOf = (ai: number, bi: number) => {
    const oc = Array.from(a[ai]);
    const nc = Array.from(b[bi]);
    const hs = mergeClose(seqHunks(oc, nc, MAX_CHAR_STEPS), MERGE_GAP);
    return { oc, nc, hs, ok: similarity(oc, nc, hs) >= SIMILAR_MIN };
  };
  for (const h of seqHunks(a, b)) {
    const n = h.aTo - h.aFrom;
    const m = h.bTo - h.bFrom;
    if (!n) { whole('add', h.aFrom, h.aTo, h.bFrom, h.bTo); continue; }
    if (!m) { whole('del', h.aFrom, h.aTo, h.bFrom, h.bTo); continue; }
    /*
      块里的行按「像不像」配对（字对上一半以上算像，LCS 配对）：配上的逐字比；两对之间没配上的，旧新都有 = 整段重写一处修改，
      只有一边 = 整行新增 / 删除。块太大（行数相乘超过 400）不配对：行数一样且每对都像才逐行比，否则整块一处修改。
    */
    let pairs: Array<[number, number, ReturnType<typeof pairOf>]> = [];
    if (n * m <= 400) {
      const sim = Array.from({ length: n }, (_, i) => Array.from({ length: m }, (_, j) => pairOf(h.aFrom + i, h.bFrom + j)));
      const dp = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
      for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
          dp[i][j] = sim[i][j].ok ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
        }
      }
      for (let i = 0, j = 0; i < n && j < m;) {
        if (sim[i][j].ok && dp[i][j] === dp[i + 1][j + 1] + 1) { pairs.push([i, j, sim[i][j]]); i += 1; j += 1; }
        else if (dp[i + 1][j] >= dp[i][j + 1]) i += 1;
        else j += 1;
      }
    } else if (n === m) {
      const per = Array.from({ length: n }, (_, i) => pairOf(h.aFrom + i, h.bFrom + i));
      if (per.every((p) => p.ok)) pairs = per.map((p, i) => [i, i, p]);
    }
    if (!pairs.length) { whole('mod', h.aFrom, h.aTo, h.bFrom, h.bTo); continue; }
    let ai = 0;
    let bi = 0;
    for (const [pi, pj, p] of [...pairs, [n, m, null] as const]) {
      if (pi > ai || pj > bi) whole(kindOf(pi > ai, pj > bi), h.aFrom + ai, h.aFrom + pi, h.bFrom + bi, h.bFrom + pj);
      if (p) inline(h.aFrom + pi, h.bFrom + pj, p.oc, p.nc, p.hs);
      ai = pi + 1;
      bi = pj + 1;
    }
  }
  /*
    签名：种类 + 原文 + 现文 + 第几次出现（同样的改动出现几次各算各的）。这里的「第几次」只是这一次比对里的临时编号 ——
    前面一处同样的改动被接受 / 拒绝掉以后它会变；跨比对的稳定身份由 `attributeChanges` 按基准位置对齐之前记下的那些（`stabilizeIds`）。
  */
  const seen = new Map<string, number>();
  return raw.map((c) => {
    const sig = `${c.kind}\u0001${c.old}\u0001${c.new}`;
    const n = (seen.get(sig) || 0) + 1;
    seen.set(sig, n);
    return { ...c, id: `${hashStr(sig)}-${n}` };
  });
}

/** 短哈希（FNV-1a，签名用；不是安全用途） */
export function hashStr(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

/**
 * 把这几处改动的「一边」换成「另一边」：`dir = 'accept'` 改基准（基准里的那段换成现文），`'reject'` 改当前（当前那段换回原文）。
 * 从后往前改（行、列都从后往前），前面的位置不会被后面的改动挪动。返回新的行数组（不改传进来的）。
 */
function applySide(doc: RevBase, changes: RevChange[], dir: 'accept' | 'reject'): RevBase {
  const lines = [...doc.lines];
  const pageOf = doc.pageOf ? [...doc.pageOf] : undefined;
  const pos = (c: RevChange) => (dir === 'accept' ? { from: c.baseFrom, to: c.baseTo, col: c.baseCol } : { from: c.from, to: c.to, col: c.col });
  const text = (c: RevChange) => (dir === 'accept' ? c.new : c.old);
  const sorted = [...changes].sort((x, y) => {
    const a = pos(x);
    const b = pos(y);
    return b.from - a.from || (b.col?.[0] ?? 0) - (a.col?.[0] ?? 0);
  });
  for (const c of sorted) {
    const p = pos(c);
    if (!c.whole && p.col) {
      const chars = Array.from(lines[p.from - 1] ?? '');
      chars.splice(p.col[0], p.col[1] - p.col[0], ...Array.from(text(c)));
      lines[p.from - 1] = chars.join('');
      continue;
    }
    const repl = text(c) === '' && (dir === 'accept' ? c.kind === 'del' : c.kind === 'add') ? [] : text(c).split('\n');
    const count = p.to - p.from + 1;
    const page = pageOf ? (pageOf[p.from - 1] ?? pageOf[p.from - 2] ?? pageOf[pageOf.length - 1] ?? 1) : 0;
    lines.splice(p.from - 1, Math.max(0, count), ...repl);
    if (pageOf) pageOf.splice(p.from - 1, Math.max(0, count), ...repl.map(() => page));
  }
  return pageOf ? { lines, pageOf } : { lines };
}

/** 「接受」这几处：并进基准（之后比对时它们就是基准的一部分），当前不动 */
export function acceptChanges(base: RevBase, changes: RevChange[]): RevBase {
  return applySide(base, changes, 'accept');
}

/** 「拒绝」这几处（文本 / Markdown 直接改文件用）：当前版本里那几处换回原文 */
export function rejectChanges(cur: RevDoc, changes: RevChange[]): RevDoc {
  return applySide(cur, changes, 'reject');
}

/** 「定稿（接受所有修订）」：基准 = 当前，改动列表清空 */
export function finalizeBase(cur: RevDoc): { base: RevBase; stored: StoredChange[] } {
  return { base: { lines: [...cur.lines], ...(cur.pageOf ? { pageOf: [...cur.pageOf] } : {}) }, stored: [] };
}

/**
 * 按签名接上之前记下的来源：签名之前就有的 → 沿用（第几次写入、时间、来源都不变）；新出现的 → 算这一次写入（`write`）的。
 * `recent` = 属于最近一次带来改动的那次写入（顶部条「本次 N 处」、页上颜色更深 + 左侧细条）。
 * 返回落盘用的 `stored`（只留此刻还在的那些 —— 被改回原样的那一处自然消失）。
 */
export function attributeChanges(
  prev: StoredChange[], changesIn: RevChange[], write: { seq: number; at: number; source: RevSource } | null, lastSeq?: number,
): { items: RevItem[]; stored: StoredChange[] } {
  const changes = stabilizeIds(changesIn, prev);
  const known = new Map(prev.map((s) => [s.id, s]));
  const stored: StoredChange[] = changes.map((c) => {
    const k = known.get(c.id);
    const pos = basePos(c);
    return k ? { ...k, pos }
      : write ? { id: c.id, seq: write.seq, at: write.at, source: write.source, pos } : { id: c.id, seq: 0, at: 0, source: { origin: 'unknown' as const }, pos };
  });
  /* 「本次」= 最近一次写入（有新写入就是它；没有就是上次记下的那次）带来的 —— 那次写入只是把东西改回去的话本次就是 0 处 */
  const latest = write ? write.seq : lastSeq ?? stored.reduce((m, s) => Math.max(m, s.seq), 0);
  const items = changes.map((c, i) => ({ ...c, seq: stored[i].seq, at: stored[i].at, source: stored[i].source, recent: latest > 0 && stored[i].seq === latest }));
  return { items, stored };
}

/** 顶部条：累计 M 处、本次 N 处、涉及哪几页 */
export function revisionSummary(items: Array<Pick<RevItem, 'recent' | 'page'>>): { total: number; recent: number; pages: number[] } {
  return {
    total: items.length,
    recent: items.filter((x) => x.recent).length,
    pages: [...new Set(items.map((x) => x.page))].sort((a, b) => a - b),
  };
}

/** 审阅窗格的筛选：种类（空 = 全部）、来源键（空 = 全部，见 `sourceKey`） */
export interface RevFilter { kinds?: RevKind[]; sources?: string[] }

/** 来源分组的键：哪条会话 / 外部修改 / 不知道 */
export function sourceKey(s: RevSource): string {
  if (s.origin === 'external') return 'external';
  if (s.origin === 'kirolex') return s.sessionId ? `session:${s.sessionId}` : 'kirolex';
  return 'unknown';
}

export function filterChanges<T extends RevItem>(items: T[], f: RevFilter): T[] {
  return items.filter((x) => (!f.kinds?.length || f.kinds.includes(x.kind)) && (!f.sources?.length || f.sources.includes(sourceKey(x.source))));
}

/** 「接受所有显示的修订」：只把筛选出来的那些并进基准，别的照旧 */
export function acceptShown(base: RevBase, items: RevItem[], f: RevFilter): RevBase {
  return acceptChanges(base, filterChanges(items, f));
}

/** 截断到 `max` 个字（超出加省略号）；换行显示成 ⏎ */
export function truncateLabel(text: string, max = LABEL_MAX): { text: string; cut: boolean } {
  const flat = String(text ?? '').replace(/\r?\n/g, ' ⏎ ');
  const chars = Array.from(flat);
  return chars.length <= max ? { text: flat, cut: false } : { text: `${chars.slice(0, max).join('')}…`, cut: true };
}

/** 审阅窗格的一行（和页上标记同一份数据）：种类、页、原文 → 现文摘要、来源、时间 */
export interface ReviewRow { id: string; kind: RevKind; page: number; old: string; new: string; source: RevSource; at: number; recent: boolean }
export function reviewRows(items: RevItem[], max = 60): ReviewRow[] {
  return items.map((x) => ({
    id: x.id, kind: x.kind, page: x.page,
    old: truncateLabel(x.old, max).text, new: truncateLabel(x.new, max).text,
    source: x.source, at: x.at, recent: x.recent,
  }));
}

/** 标签大概多宽（像素）：中日韩字约 1 个字号宽，其余约 0.6 个，加左右内边距 */
export function labelWidthPx(text: string, fontPx = 11): number {
  let w = 0;
  for (const ch of Array.from(text)) w += /[⺀-￯]/.test(ch) ? fontPx : fontPx * 0.6;
  return Math.ceil(w + 10);
}

/**
 * **同一行上几个原文标签怎么摆**：按想放的位置（改动处的 x）从左到右依次排开，后一个和前一个重叠就往右挪；
 * 挪到超出这一行的右边界就放不下 —— 这一行整个收成一个「−N 处」小按钮（`collapsed`），点开列出来。
 * 坐标单位随调用方（像素）。
 */
export function layoutLineLabels(items: Array<{ id: string; x: number; w: number }>, right: number, gap = 4):
  { collapsed: false; placed: Array<{ id: string; x: number; w: number }> } | { collapsed: true; ids: string[] } {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const placed: Array<{ id: string; x: number; w: number }> = [];
  let edge = -Infinity;
  for (const it of sorted) {
    const x = Math.max(it.x, edge + gap);
    if (x + it.w > right) return { collapsed: true, ids: sorted.map((s) => s.id) };
    placed.push({ id: it.id, x, w: it.w });
    edge = x + it.w;
  }
  return { collapsed: false, placed };
}

/**
 * **页边批注框怎么摞**：每个框想放在它那一行的高度（`y`），框和框不重叠 —— 往下推；推出页底的整体往上收。
 * 返回每个框的 y（同顺序）。
 */
export function stackBalloons(items: Array<{ y: number; h: number }>, bottom: number, gap = 4): number[] {
  const order = items.map((it, i) => ({ ...it, i })).sort((a, b) => a.y - b.y);
  const ys = new Array<number>(items.length);
  let edge = -Infinity;
  for (const it of order) {
    const y = Math.max(it.y, edge + gap);
    ys[it.i] = y;
    edge = y + it.h;
  }
  /* 超出页底：从最后一个往上推 */
  let limit = bottom;
  for (let k = order.length - 1; k >= 0; k -= 1) {
    const it = order[k];
    if (ys[it.i] + it.h > limit) ys[it.i] = Math.max(0, limit - it.h);
    limit = ys[it.i] - gap;
  }
  return ys;
}

/** 显示模式（照 Word）：所有标记 / 简单标记（只画修订栏）/ 无标记 / 原始版本 */
export type RevDisplay = 'all' | 'simple' | 'none' | 'original';
export const REV_DISPLAYS: RevDisplay[] = ['all', 'simple', 'none', 'original'];
export function normalizeDisplay(v: unknown): RevDisplay {
  return REV_DISPLAYS.includes(v as RevDisplay) ? (v as RevDisplay) : 'all';
}

/** 每种显示模式下画什么：标记（绿底 / 原文标签）、修订栏（左侧红竖线）、正文显示哪一版 */
export function displayPlan(mode: RevDisplay): { marks: boolean; bars: boolean; showBase: boolean } {
  switch (mode) {
    case 'simple': return { marks: false, bars: true, showBase: false };
    case 'none': return { marks: false, bars: false, showBase: false };
    case 'original': return { marks: false, bars: false, showBase: true };
    default: return { marks: true, bars: false, showBase: false };
  }
}

/** 原文标签放哪：行内（行上方的小标签）/ 页边批注框。页边不够宽（< `minPx`）就退回行内 */
export type RevBalloon = 'inline' | 'margin';
export function balloonPlace(pref: RevBalloon, marginPx: number, minPx = 96): RevBalloon {
  return pref === 'margin' && marginPx >= minPx ? 'margin' : 'inline';
}

/**
 * Word / PPT 单处「拒绝」交给模型时的那一行指令：第几页、现文 → 改回原文、上下文，只改这一处。
 */
export function rejectInstruction(c: Pick<RevChange, 'kind' | 'page' | 'old' | 'new' | 'before' | 'after'>): string {
  const q = (s: string) => `「${s}」`;
  const ctx = `（上下文：…${c.before}【这里】${c.after}…）`;
  if (c.kind === 'add') return `· 第 ${c.page} 页：删掉新加的 ${q(c.new)}，恢复成没有它的样子 ${ctx}`;
  if (c.kind === 'del') return `· 第 ${c.page} 页：在【这里】把删掉的原文 ${q(c.old)} 原样加回去 ${ctx}`;
  return `· 第 ${c.page} 页：把 ${q(c.new)} 改回原文 ${q(c.old)} ${ctx}`;
}

/** 轮到这一条「拒绝」时重核：当前文档里还找得到「现文 + 上下文」吗（找不到 = 那一处已经又被改过了，不发） */
export function rejectStillThere(pageTexts: string[], c: Pick<RevChange, 'kind' | 'new' | 'before' | 'after'>): boolean {
  const flat = pageTexts.join('\n').replace(/\s+/g, '');
  const probe = `${c.before.slice(-8)}${c.kind === 'del' ? '' : c.new}${c.after.slice(0, 8)}`.replace(/\s+/g, '');
  return !probe || flat.includes(probe);
}

/**
 * 顶部条（连同显示模式下拉）要不要出：有改动 / 页少了 / 正在比较 —— 或者**显示模式不是默认的「所有标记」**：
 * 不然改动清空之后（定稿 / 全部撤销 / 全部接受）下拉跟着消失，人被留在「原始版本 / 无标记」里切不回来。
 */
export function revisionBarShown(o: { total: number; removed?: number; compare?: boolean; display: RevDisplay }): boolean {
  return o.total > 0 || (o.removed || 0) > 0 || !!o.compare || o.display !== 'all';
}

/** 定稿 / 全部撤销之后显示模式怎么变：在看「原始版本」的切回当前版本（基准已经换了，旧的原始版本没意义了）；别的不动 */
export function displayAfterSettle(mode: RevDisplay): RevDisplay {
  return mode === 'original' ? 'all' : mode;
}

/**
 * **页级退回的页也落盘**（取不到文字的页 / 整份没有文字层基准时：基准以来页指纹变过的页）：每页一条 `page:<页号>`，
 * 和文字改动一样按键接上之前记下的来源 / 第几次写入，新出现的算这一次写入 —— 于是未定稿计数、钉住基准快照、重启后恢复都把它们算进去。
 */
export function attributePages(
  prev: StoredChange[], pages: number[], write: { seq: number; at: number; source: RevSource } | null, gone: number[] = [],
): StoredChange[] {
  const known = new Map(prev.filter((x) => isPageLevelId(x.id)).map((x) => [x.id, x]));
  /* `page:<当前页号>` = 变过的页；`gone:<基准页号>` = 整页删掉了（当前版本里没有它，按基准里的页号记） */
  const ids = [...[...new Set(pages)].map((p) => `page:${p}`), ...[...new Set(gone)].map((q) => `gone:${q}`)];
  return ids.map((id) => known.get(id)
    || (write ? { id, seq: write.seq, at: write.at, source: write.source } : { id, seq: 0, at: 0, source: { origin: 'unknown' as const } }));
}

/** 页级退回的那几条落盘记录（变过的页 / 整页删掉的页） */
export function isPageLevelId(id: string): boolean {
  return id.startsWith('page:') || id.startsWith('gone:');
}

/** 页级记录里整页删掉的有几页 */
export function gonePageCount(stored: StoredChange[]): number {
  return stored.filter((x) => x.id.startsWith('gone:')).length;
}

/**
 * 文本预览里这一处能不能在正文上画出来：落在显示出来的行里；或者是**删到了正文末尾**的整段删除（`from` = 行数 + 1，
 * 原文该插回去的位置是最后一行之后）—— 但只在显示的就是整份正文时（截断的预览，末尾之后还有没显示的部分）。
 */
export function markShown(it: Pick<RevChange, 'kind' | 'whole' | 'from'>, shownLines: number, totalLines: number): boolean {
  if (it.from <= shownLines) return true;
  return it.kind === 'del' && it.whole && it.from === shownLines + 1 && shownLines >= totalLines;
}

/**
 * 「接受 / 拒绝并移到下一处」的目标：这一处**之后**那一处的 id（它是最后一处就退到前一处，只剩它就没有）—— 按 id 记，
 * 不按序号：这一处接受 / 拒绝之后会从列表里消失，序号会错位。
 */
export function nextTargetId(ids: string[], curId: string): string | null {
  const i = ids.indexOf(curId);
  if (i < 0) return null;
  return ids[i + 1] ?? ids[i - 1] ?? null;
}

/**
 * 列表变了之后逐处跳转该指着第几处：有要去的目标（`target`，「并移到下一处」记下的）就找它；否则跟着原来那一处（`curId`）走
 * （前面的被接受 / 拒绝掉了，它的序号会变）；都找不到就把原来的序号夹在范围里（没有了给 -1）。
 */
export function relocateIndex(ids: string[], o: { target?: string | null; curId?: string | null; idx: number }): number {
  if (o.target) { const i = ids.indexOf(o.target); if (i >= 0) return i; }
  if (o.curId) { const i = ids.indexOf(o.curId); if (i >= 0) return i; }
  if (o.idx < 0 || !ids.length) return -1;
  return Math.min(o.idx, ids.length - 1);
}

/** 一处改动在基准里的位置（行 × 100 万 + 列）—— 基准只在「接受」/ 定稿时才变，别处加删行不影响它 */
export function basePos(c: Pick<RevChange, 'baseFrom' | 'baseCol'>): number {
  return c.baseFrom * 1_000_000 + (c.baseCol?.[0] ?? 0);
}

/** 签名部分（id 去掉最后的「-第几次」） */
const sigOf = (id: string) => id.slice(0, id.lastIndexOf('-'));
/** 对齐时「这一处在另一边没有」的代价（约 50 行的距离） */
const SKIP_COST = 50_000_000;

/**
 * **同样的改动出现好几处时，跨比对保持各自的身份**：同一签名（种类 + 原文 + 现文）的那几处，这一次比对里的按基准位置排好，
 * 和上次记下的（`StoredChange.pos`）做一次保序对齐（代价 = 位置差，一边多出来的跳过）—— 对上的沿用上次的 id（来源 / 时间跟着走），
 * 对不上的给一个这一组里没用过的新编号。于是第 1、3、5 行都把「旧」换成「新」、接受第 1 行之后，第 3 行还是原来那个 id。
 * 一组太大（> 200 × 200）就按原来的先后编号。
 */
export function stabilizeIds(changes: RevChange[], prev: StoredChange[]): RevChange[] {
  const out = changes.map((c) => ({ ...c }));
  const groups = new Map<string, number[]>();
  out.forEach((c, i) => { const g = sigOf(c.id); groups.set(g, [...(groups.get(g) || []), i]); });
  const prevBySig = new Map<string, StoredChange[]>();
  for (const p of prev) { const g = sigOf(p.id); prevBySig.set(g, [...(prevBySig.get(g) || []), p]); }
  for (const [g, idxs] of groups) {
    const used = new Set<string>();
    /* 老记录（这一改之前存的）没有位置：按 id 原样对上（老的做法） */
    const noPos = new Set((prevBySig.get(g) || []).filter((p) => typeof p.pos !== 'number').map((p) => p.id));
    const fixed = new Set(idxs.filter((i) => noPos.has(out[i].id)));
    for (const i of fixed) used.add(out[i].id);
    const olds = (prevBySig.get(g) || []).filter((p) => typeof p.pos === 'number' && !used.has(p.id)).sort((a, b) => a.pos! - b.pos!);
    const news = [...idxs].filter((i) => !fixed.has(i)).sort((a, b) => basePos(out[a]) - basePos(out[b]));
    /** 这一组里对上了老记录的那几处（下标进 out） */
    const matched = new Set<number>();
    const n = olds.length;
    const m = news.length;
    if (n && m && n * m <= 40_000) {
      const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
      for (let i = n; i >= 0; i -= 1) {
        for (let j = m; j >= 0; j -= 1) {
          if (i === n && j === m) continue;
          let best = Infinity;
          if (i < n) best = Math.min(best, SKIP_COST + dp[i + 1][j]);
          if (j < m) best = Math.min(best, SKIP_COST + dp[i][j + 1]);
          if (i < n && j < m) best = Math.min(best, Math.abs(olds[i].pos! - basePos(out[news[j]])) + dp[i + 1][j + 1]);
          dp[i][j] = best;
        }
      }
      for (let i = 0, j = 0; i < n && j < m;) {
        const match = Math.abs(olds[i].pos! - basePos(out[news[j]])) + dp[i + 1][j + 1];
        if (match <= dp[i][j] + 1e-6 && match <= SKIP_COST + dp[i + 1][j] && match <= SKIP_COST + dp[i][j + 1]) {
          out[news[j]].id = olds[i].id; used.add(olds[i].id); matched.add(news[j]); i += 1; j += 1;
        } else if (SKIP_COST + dp[i + 1][j] <= SKIP_COST + dp[i][j + 1]) i += 1;
        else j += 1;
      }
    } else if (n && m) {
      /* 太大：按先后一一对上 */
      for (let k = 0; k < Math.min(n, m); k += 1) { out[news[k]].id = olds[k].id; used.add(olds[k].id); matched.add(news[k]); }
    }
    /* 没对上的（新出现的）：这一组里没用过的编号 */
    const taken = new Set([...(prevBySig.get(g) || []).map((p) => p.id), ...used]);
    let k = 1;
    for (const j of news) {
      if (matched.has(j)) continue;
      while (taken.has(`${g}-${k}`)) k += 1;
      out[j].id = `${g}-${k}`;
      taken.add(out[j].id);
    }
  }
  return out;
}

/**
 * **接受了几处之后，把其余落盘记录的基准位置跟着挪**（`acceptChanges` 改了基准：整段 / 整行的接受会让后面的行号变，
 * 行内的接受会让同一行后面的列变）—— 接受掉的那几处从记录里去掉，剩下的按这次基准编辑换到新基准的位置上，
 * 再交给 `stabilizeIds` 去对。不挪的话，五行的一段接受成一行之后，后面同样的那几处会按旧行号认错人（来源、下一处都串）。
 * 位置是在**接受之前**的基准里量的：每一处只看排在它前面的那些接受。
 */
export function rebaseStored(stored: StoredChange[], accepted: RevChange[]): StoredChange[] {
  const gone = new Set(accepted.map((c) => c.id));
  const edits = accepted.map((c) => {
    const oldLines = c.whole || !c.baseCol ? Math.max(0, c.baseTo - c.baseFrom + 1) : 0;
    const newLines = c.whole || !c.baseCol ? (c.kind === 'del' && c.new === '' ? 0 : c.new.split('\n').length) : 0;
    return {
      inline: !c.whole && !!c.baseCol,
      line: c.baseFrom,
      /* 整段：基准里 [baseFrom, baseTo] 换成 newLines 行；新增（baseTo = baseFrom - 1）插在 baseFrom 之前 */
      lastLine: c.baseTo,
      lineDelta: newLines - oldLines,
      col: c.baseCol ? c.baseCol[1] : 0,
      colDelta: c.baseCol ? Array.from(c.new).length - (c.baseCol[1] - c.baseCol[0]) : 0,
    };
  });
  return stored.filter((s) => !gone.has(s.id)).map((s) => {
    if (typeof s.pos !== 'number') return s;
    const line = Math.floor(s.pos / 1_000_000);
    const col = s.pos % 1_000_000;
    let dl = 0;
    let dc = 0;
    for (const e of edits) {
      if (e.inline) { if (e.line === line && e.col <= col) dc += e.colDelta; }
      else if (line > e.lastLine) dl += e.lineDelta;
    }
    return dl || dc ? { ...s, pos: (line + dl) * 1_000_000 + (col + dc) } : s;
  });
}
