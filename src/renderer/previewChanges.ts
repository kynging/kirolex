/**
 * **右侧预览「这次改了哪里」** —— PURE，有测试（`tests/previewChanges.test.ts`）。
 *
 * 模型改文件时预览直接更新，并标出改动处（新增淡入 + 绿条、修改底色渐隐、删除留一道可点开看原文的红线）。
 * 这里只算「改了哪几行、是什么改动」；画在哪、怎么动在 `components/PreviewChangeLayer.tsx`。
 *
 * 按行比用现成的 `aiChanges.diffChanges`（剥首尾相同的行、中间 LCS，太大自动退化成整段一处），再分成
 * 增 / 删 / 改，一段原样挪了位置的合成一处「移动」。行号都是**新文件**里的（从 1 起），预览按它定位。
 *
 * 大文件（>2MB 或 >20000 行）不比 —— 只说「已更新」，不能为了标颜色卡住界面。
 */
import { diffChanges } from './aiChanges.ts';

export const DIFF_MAX_CHARS = 2 * 1024 * 1024;
export const DIFF_MAX_LINES = 20_000;

export type HunkKind = 'add' | 'mod' | 'del' | 'move';

export interface PreviewHunk {
  kind: HunkKind;
  /** 在新文件里占的行（闭区间）。`del` 是空区间：`to === from - 1`，`from` 是原文该插回去的那一行。 */
  from: number;
  to: number;
  /** 原来那几行（`del` / `mod` / `move` 有；`add` 是空串） */
  original: string;
  /** `move`：原来那一段在新文件里该在哪一行之前（那儿留一道细线） */
  movedFromAt?: number;
}

export interface PreviewDiff {
  /** 文件太大，没比 —— 只提示「已更新」 */
  skipped: boolean;
  hunks: PreviewHunk[];
}

function lineCount(s: string): number {
  let n = 1;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) n += 1;
  return n;
}

const tooBig = (s: string) => s.length > DIFF_MAX_CHARS || lineCount(s) > DIFF_MAX_LINES;

/** 两版正文按行比。行尾的 `\r` 不算改动（CRLF 文件）。 */
export function diffForPreview(before: string, after: string): PreviewDiff {
  const a = String(before ?? '').replace(/\r\n/g, '\n');
  const b = String(after ?? '').replace(/\r\n/g, '\n');
  if (tooBig(a) || tooBig(b)) return { skipped: true, hunks: [] };
  if (a === b) return { skipped: false, hunks: [] };
  const raw: PreviewHunk[] = diffChanges(a, b).map((c) => {
    const removed = c.origTo >= c.origFrom;
    const added = c.to >= c.from;
    const kind: HunkKind = removed && added ? 'mod' : added ? 'add' : 'del';
    return { kind, from: c.from, to: c.to, original: removed ? c.original : '' };
  });
  /* 一段原样挪走：删掉的那段和别处新增的那段逐字一样（空白段不算，太容易误配）→ 合成一处 move */
  const bl = b.split('\n');
  const textOf = (h: PreviewHunk) => bl.slice(h.from - 1, h.to).join('\n');
  const used = new Set<number>();
  const out: PreviewHunk[] = [];
  const dels = raw.map((h, i) => ({ h, i })).filter(({ h }) => h.kind === 'del' && h.original.trim());
  for (let i = 0; i < raw.length; i += 1) {
    const h = raw[i];
    if (h.kind !== 'add') continue;
    const text = textOf(h);
    if (!text.trim()) continue;
    const hit = dels.find(({ h: d, i: j }) => !used.has(j) && d.original === text);
    if (!hit) continue;
    used.add(hit.i);
    used.add(i);
    out.push({ kind: 'move', from: h.from, to: h.to, original: text, movedFromAt: hit.h.from });
  }
  raw.forEach((h, i) => { if (!used.has(i)) out.push(h); });
  out.sort((x, y) => x.from - y.from || (x.kind === 'del' ? -1 : 1));
  return { skipped: false, hunks: out };
}

/**
 * 原文件是不是超过了逐处比对的上限 —— **按整份文件算，不按预览拿到的正文算**：预览最多只读前 512KB（`truncated`），
 * 对截断的正文做 diff 会漏掉后面的改动（只改了 512KB 之后的话两版正文一模一样，连「已更新」都不会说）。
 * 所以截断了、或者原文件超过 2MB，都只提示「已更新」，不逐处标。
 */
export function previewTooLarge(file: { size?: number; truncated?: boolean; fullText?: string | null }): boolean {
  if ((Number(file.size) || 0) > DIFF_MAX_CHARS) return true;
  /* 截断了、但主进程给了整份正文（512KB～2MB）→ 按整份比；连整份都没有才只能说「已更新」 */
  return !!file.truncated && typeof file.fullText !== 'string';
}

/**
 * 预览只显示了前一截（`shown`）时，哪些改动落在显示出来的部分里（能标、能跳），哪些在截断之后（只在顶部条上数出来）。
 * 行号按新文件算；显示出来的最后一行可能只读到一半，算在里面。
 */
export function splitShown(hunks: PreviewHunk[], shown: string): { visible: PreviewHunk[]; beyond: number } {
  const lines = String(shown ?? '').split('\n').length;
  const visible = hunks.filter((h) => h.from <= lines);
  return { visible, beyond: hunks.length - visible.length };
}

/** 预览这一版正文 / 盘上这一版文件的身份 */
export interface PreviewSeen { variant: string; text: string; stamp?: string }

/**
 * 正文（或盘上的文件）变了之后怎么办：
 *   - `none`：没变化，或者没得比（第一次看到这个标签 / 换了视图）；
 *   - `clear`：变了但不是刚从盘上读进来的（退出批注、切回渲染之类）—— 收掉上一批标记；
 *   - `skipped`：大文件刚从盘上读进来、文件变了（看 `stamp` = 大小 + 修改时间，正文可能一样）—— 只说「已更新」；
 *   - `diff`：逐行比。
 */
export function previewChangeDecision(prev: PreviewSeen | undefined, cur: PreviewSeen & { large: boolean; fresh: boolean }): 'none' | 'clear' | 'skipped' | 'diff' {
  if (!prev || prev.variant !== cur.variant) return 'none';
  if (cur.large) {
    const changed = prev.text !== cur.text || (!!cur.stamp && prev.stamp !== cur.stamp);
    if (!changed) return 'none';
    return cur.fresh ? 'skipped' : 'clear';
  }
  if (prev.text === cur.text) return 'none';
  return cur.fresh ? 'diff' : 'clear';
}

/** 「本次改了 N 处」的 N：一处移动算一处。 */
export function changeCount(d: PreviewDiff): number {
  return d.hunks.length;
}

/**
 * deck 按页比：每页一个指纹（画出来的小图的哈希），对两份指纹做 LCS —— 中间插一页不会把后面全标成改了。
 * `changed` = 新文件里变了 / 新加的页号（从 1 起）；`removed` = 少了几页。第一次打开（没有旧指纹）没得比。
 */
export function changedPages(before: string[] | null, after: string[]): { changed: number[]; removed: number } {
  if (!before) return { changed: [], removed: 0 };
  const changed: number[] = [];
  let removed = 0;
  for (const c of diffChanges(before.join('\n'), after.join('\n'))) {
    for (let p = c.from; p <= c.to; p += 1) changed.push(p);
    removed += Math.max(0, (c.origTo - c.origFrom + 1) - (c.to - c.from + 1));
  }
  return { changed, removed };
}

/**
 * 变了的每一页**对应旧版的哪一页**（页内逐字比要拿新旧两版同一页的文字）：和 `changedPages` 同一套 LCS，
 * 一处改动里新旧页按顺序一一配对；新版多出来的页没有旧页（`old: null` —— 整页都是新加的）。
 */
export function pagePairs(before: string[] | null, after: string[]): Array<{ page: number; old: number | null }> {
  if (!before) return [];
  const out: Array<{ page: number; old: number | null }> = [];
  for (const c of diffChanges(before.join('\n'), after.join('\n'))) {
    for (let p = c.from; p <= c.to; p += 1) {
      const old = c.origFrom + (p - c.from);
      out.push({ page: p, old: old <= c.origTo ? old : null });
    }
  }
  return out;
}

/**
 * 「本次改了 N 处」的逐处列表（PPT / PDF）：页内逐字比出来的每一处，加上退回页级的那几页（整页算一处）；
 * 按页、再按页内先后排。`pages` = 顶部条上写的「第 x、y 页」。
 */
export function pdfChangeList(textPages: Record<number, number>, fallbackPages: number[]): { list: Array<{ page: number; change: number | null }>; pages: number[] } {
  const list: Array<{ page: number; change: number | null }> = [];
  for (const [p, n] of Object.entries(textPages)) for (let c = 0; c < n; c += 1) list.push({ page: Number(p), change: c });
  for (const p of fallbackPages) list.push({ page: p, change: null });
  list.sort((a, b) => a.page - b.page || (a.change ?? -1) - (b.change ?? -1));
  return { list, pages: [...new Set(list.map((x) => x.page))] };
}

/** 屏幕上的一个框（getBoundingClientRect 的那几项） */
export interface ViewRect { top: number; left: number; height: number; width: number }

/** 这个框整块在滚动容器看得见的范围里 */
export function isInView(host: ViewRect, el: ViewRect): boolean {
  return el.top >= host.top && el.top + el.height <= host.top + host.height
    && el.left >= host.left && el.left + el.width <= host.left + host.width;
}

/**
 * 把一个框滚到滚动容器可见区域的**中间**（纵向一定居中；页比容器宽时横向也居中 —— 放大视图里 ＋ 之后要横着滚才看得见）。
 * `scroll` = 容器此刻的 scrollTop / scrollLeft、可见宽高；返回该滚到的 top / left（不小于 0）。
 */
export function centerScroll(
  host: ViewRect, el: ViewRect,
  scroll: { top: number; left: number; clientHeight: number; clientWidth: number },
): { top: number; left: number } {
  const top = el.top - host.top + scroll.top - scroll.clientHeight / 2 + el.height / 2;
  const left = el.left - host.left + scroll.left - scroll.clientWidth / 2 + el.width / 2;
  return { top: Math.max(0, top), left: Math.max(0, left) };
}

/**
 * 跳到某一处改动该操作哪里：没开放大视图 → 在页列表里滚；**开着放大视图** → 放大视图切到那一页（不是当前页就翻过去），
 * 在放大视图里把那一处滚到中间（\`key\` = 页内那一处；null = 退回页级的整页，滚到页顶）。页列表被放大层盖着，滚它用户看不见。
 */
export function zoomJumpPlan(
  zoomAt: number | null, item: { page: number; change: number | null },
): { mode: 'list' } | { mode: 'zoom'; page: number; key: string | null; switchPage: boolean } {
  if (zoomAt === null) return { mode: 'list' };
  return {
    mode: 'zoom', page: item.page,
    key: item.change === null ? null : `${item.page}:${item.change}`,
    switchPage: item.page !== zoomAt,
  };
}

/**
 * 给 1…count 每一页算一个值（deck 的页指纹），**一页不落**；每 `batch` 页歇一下（`pause`），长文档不会把界面卡住。
 * `stop()` 为真（换了文档）就放弃、给 null。
 */
export async function printAllPages(
  count: number,
  one: (page: number) => Promise<string>,
  opts: { batch: number; pause: () => Promise<void>; stop: () => boolean },
): Promise<string[] | null> {
  const out: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    if (opts.stop()) return null;
    out.push(await one(i));
    if (i % Math.max(1, opts.batch) === 0 && i < count) await opts.pause();
  }
  return opts.stop() ? null : out;
}

/**
 * deck 页指纹的**基准** —— 最近一份**算完整了**的指纹。新版的指纹算完之前基准不动：算的期间文件又改了一次
 * （前一次计算被取消），后一次照样和这份基准比，标出两次改动加起来变了的页，而不是因为"上一份没算完"什么都不标。
 */
export class PrintBaseline {
  private base: string[] | null = null;
  private seq = 0;

  /** 开始算一份新版的指纹：记下此刻的基准；之后再开始的会让这一份作废 */
  start(): { id: number; before: string[] | null } {
    this.seq += 1;
    return { id: this.seq, before: this.base };
  }

  /**
   * 这一份算完了：不是最新开始的那份（被后来的更新顶掉了）就丢掉、基准不动，给 null；
   * 否则它成为新的基准，返回和开始时那份基准比出来的结果（没有基准 = 第一次打开，给 null）。
   */
  finish(job: { id: number; before: string[] | null }, prints: string[]): { changed: number[]; removed: number } | null {
    if (job.id !== this.seq) return null;
    this.base = prints;
    return job.before ? changedPages(job.before, prints) : null;
  }
}

/** 用户多久之内动过（滚轮 / 拖滚动条 / 按键 / 触摸）就算「正在看」，不自动跳。 */
export const USER_BUSY_MS = 1500;

/** 改动落地时要不要自动滚到第一处：用户正在滚动 / 选中文字 / 写批注（焦点在输入框）就不跳，只在顶部提示。 */
export function shouldAutoJump(s: { now: number; lastUserInputAt: number; hasSelection: boolean; editing: boolean }): boolean {
  if (s.hasSelection || s.editing) return false;
  return s.now - s.lastUserInputAt >= USER_BUSY_MS;
}

/** ↑ ↓ 逐处跳转：到头绕回来；一处都没有给 -1。 */
export function stepIndex(cur: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (cur < 0) return dir > 0 ? 0 : count - 1;
  return (cur + dir + count) % count;
}
