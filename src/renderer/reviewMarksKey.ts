/**
 * 预览栏批注草稿（ReviewPane 的「标记」）**按（会话, 文件）存** —— 预览栏按会话分开以后，A、B 可以各开一个
 * 同一文件的标签；草稿原来只按文件路径存一份，A 没提交的意见会出现在 B 里、被 B 提交或盖掉。
 *
 * 只管"草稿存在哪一格"：文件的串行写入链、正文、改写队列仍按文件（那是同一份文件，不能两条链同时写）。
 * 纯函数，`tests/reviewMarksKey.test.ts` 守着。
 */

/** 草稿的那一格。没有会话（只能看、不能提交）时就是路径本身 —— 和旧存档同一个键。 */
export function marksKeyOf(sessionId: string | null | undefined, path: string): string {
  return sessionId ? `${sessionId}\n${path}` : path;
}

/**
 * 读这条会话、这份文件的草稿。**旧存档**只按路径存：自己那格没有时把旧的那份**认领**过来
 * （`next` = 搬到自己那格、删掉旧那格后的整张表，调用方写回）—— 只认领一次，别的会话再开同一文件不会也拿到一份。
 */
export function takeSavedMarks<T>(
  all: Record<string, T> | null | undefined, sessionId: string | null | undefined, path: string,
): { saved: T | undefined; next: Record<string, T> | null } {
  const table = all || {};
  const key = marksKeyOf(sessionId, path);
  if (table[key] !== undefined) return { saved: table[key], next: null };
  if (!sessionId || table[path] === undefined) return { saved: undefined, next: null };
  const next = { ...table, [key]: table[path] };
  delete next[path];
  return { saved: table[path], next };
}

/** 写这条会话、这份文件的草稿（null = 删掉这一格）。 */
export function putSavedMarks<T>(
  all: Record<string, T> | null | undefined, sessionId: string | null | undefined, path: string, marks: T | null,
): Record<string, T> {
  const next = { ...(all || {}) };
  const key = marksKeyOf(sessionId, path);
  if (marks) next[key] = marks; else delete next[key];
  return next;
}

/** 会话换了 id（复制 / 分叉的 `pending_` 会话发第一条消息、建出真 id）：它名下的草稿跟过去。没有要搬的回 null。 */
export function moveSavedMarks<T>(all: Record<string, T> | null | undefined, from: string, to: string): Record<string, T> | null {
  if (!all || !from || !to || from === to) return null;
  const prefix = `${from}\n`;
  const keys = Object.keys(all).filter((k) => k.startsWith(prefix));
  if (!keys.length) return null;
  const next = { ...all };
  for (const k of keys) {
    const moved = `${to}\n${k.slice(prefix.length)}`;
    if (next[moved] === undefined) next[moved] = next[k];
    delete next[k];
  }
  return next;
}

/** 这条会话自己提交的那几条（排着 / 在跑的）—— 存草稿、放回"上次没做完"的只算自己的，别的会话的不混进来。 */
export function ownReviewJobs<T extends { sessionId?: string }>(jobs: T[], sessionId: string | null | undefined): T[] {
  return jobs.filter((j) => (j.sessionId || '') === (sessionId || ''));
}

/**
 * 按（会话, 文件）分格的小表 —— 失败后「按同一次再来」的 ticket 记录（ReviewPane 的 `retryTicketsByPath`）用它。
 * 那些 ticket 主进程按 ticket 去重、不看会话：A 留下的 ticket 要是被 B 对同一处、同一句意见拿去用了，
 * B 做完以后 A 再沿用它就会被当成"已经做完"跳过。所以各会话各取各的；文件行号挪了（任何一条会话写了这份文件）
 * 所有会话的那一格都要跟着挪（`updatePath`）。
 */
export class SlotMap<V> {
  private readonly m = new Map<string, V>();
  get(sessionId: string | null | undefined, path: string): V | undefined { return this.m.get(marksKeyOf(sessionId, path)); }
  has(sessionId: string | null | undefined, path: string): boolean { return this.m.has(marksKeyOf(sessionId, path)); }
  set(sessionId: string | null | undefined, path: string, v: V): void { this.m.set(marksKeyOf(sessionId, path), v); }
  /** 这份文件在每条会话里的那一格都改一遍 */
  updatePath(path: string, fn: (v: V) => V): void {
    for (const [k, v] of [...this.m]) if (k === path || k.endsWith(`\n${path}`)) this.m.set(k, fn(v));
  }
  /** 会话换了 id：它名下的那几格跟过去（同 `moveSavedMarks`） */
  moveSession(from: string, to: string): void {
    if (!from || !to || from === to) return;
    const prefix = `${from}\n`;
    for (const [k, v] of [...this.m]) {
      if (!k.startsWith(prefix)) continue;
      const moved = `${to}\n${k.slice(prefix.length)}`;
      if (!this.m.has(moved)) this.m.set(moved, v);
      this.m.delete(k);
    }
  }
}

/** 这一格（`marksKeyOf` 的键）是不是这份文件的（不管哪条会话） */
export function isSlotOfPath(slot: string, path: string): boolean {
  return slot === path || slot.endsWith(`\n${path}`);
}

/**
 * 一次写盘之后，**别的会话**里此刻挂着、看的也是这份文件的那些 pane（不含提交的这一格）。
 * 文件的行号是大家共用的：A 在前面插了几行，B 正在写的草稿也得跟着往下挪，不然 B 提交时就改到了别的段。
 */
export function otherPanesOfPath<P>(registry: Map<string, P>, ownSlot: string, path: string): P[] {
  return [...registry].filter(([k]) => k !== ownSlot && isSlotOfPath(k, path)).map(([, p]) => p);
}

/** 标记的键在改动之后跟着它那一行走（`keep`：旧行号 → 新行号）；对不上的丢掉，`done` 那一条摘掉。讲稿 `note:页`、`whole` 不随正文挪。 */
export function remapLineKeys<V>(cur: Record<string, V>, keep: Record<number, number>, done: string): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [k, v] of Object.entries(cur)) {
    if (k === done) continue;
    const m = /^(\+|=|drop:)?(\d+)$/.exec(k);
    if (!m) { out[k] = v; continue; }
    const toLine = keep[Number(m[2])];
    if (toLine) out[`${m[1] || ''}${toLine}`] = v;
  }
  return out;
}

/** `dropped`（要删的那几行，按行号）跟着挪 */
export function remapLineSet(cur: Record<number, true>, keep: Record<number, number>): Record<number, true> {
  const out: Record<number, true> = {};
  for (const k of Object.keys(cur)) { const to = keep[Number(k)]; if (to) out[to] = true; }
  return out;
}

/** 别的会话的 pane 在一次写盘之后要做的那几步（草稿、顺序、没做成的原因、要删的行都按新行号挪） */
export function remapOtherPane(
  pane: {
    setDraftLive: (f: (cur: Record<string, string>) => Record<string, string>) => void;
    setMarkOrder: (f: (cur: Record<string, number>) => Record<string, number>) => void;
    setApplyNote: (f: (cur: Record<string, string>) => Record<string, string>) => void;
    setDropped: (f: (cur: Record<number, true>) => Record<number, true>) => void;
  },
  keep: Record<number, number>,
): void {
  pane.setDraftLive((cur) => remapLineKeys(cur, keep, ''));
  pane.setMarkOrder((cur) => remapLineKeys(cur, keep, ''));
  pane.setApplyNote((cur) => remapLineKeys(cur, keep, ''));
  pane.setDropped((cur) => remapLineSet(cur, keep));
}
