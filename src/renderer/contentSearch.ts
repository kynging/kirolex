/**
 * 侧栏「搜内容」的渲染端纯逻辑：类型、结果按会话分组、时间范围、点结果后「打开会话并定位到那条消息」的请求。
 * 搜索本身在主进程（`search:content` → ~/.kirolex/index.db，见 main/searchIndex.ts）。
 */

export interface ContentSearchRequest {
  query: string;
  offset?: number;
  /** 不给 / null = 全部项目；'' = 未分组 */
  project?: string | null;
  engine?: string | null;
  archived?: 'include' | 'exclude' | 'only';
  since?: number;
  until?: number;
}

export interface ContentHit {
  sessionId: string;
  messageId: string;
  /** 界面上那条消息所在的一组（追加指令并进的那条用户消息） */
  anchorId: string;
  role: string;
  ts: number;
  field: 'body' | 'tool' | 'output';
  snippet: string;
  ranges: Array<[number, number]>;
  title: string;
  projectId: string | null;
  engine: string;
  archived: boolean;
  /** 在这条会话的 `/clear` 之前：聊天里默认不显示，点它打开上下文查看（ContentContextDialog） */
  beforeClear?: boolean;
}

/** `search:context` 的回包：命中那条前后的几条（整份记录，含 /clear 之前的） */
export interface SearchContextReply {
  ok: boolean;
  error?: string;
  title?: string;
  /** 命中的那条在 messages 里的下标 */
  at?: number;
  clearedAt?: number | null;
  messages?: Array<{ id: string; role: string; ts: number; content: string; tools: string[] }>;
}

export interface IndexProgressView {
  state: 'idle' | 'building' | 'unavailable';
  firstBuild: boolean;
  done: number;
  total: number;
  sessions: number;
  rows: number;
  bytes: number;
  lastBuildMs?: number;
  error?: string;
  mode?: 'worker' | 'inline' | 'off';
}

export interface ContentSearchReply {
  ok: boolean;
  error?: string;
  hits: ContentHit[];
  more: boolean;
  tookMs: number;
  progress?: IndexProgressView;
}

/** 「搜内容」开关记在 ui-state 里（记住上次的选择） */
export const CONTENT_SEARCH_KEY = 'kirolex-search-content';
/** 输入防抖 */
export const CONTENT_SEARCH_DEBOUNCE_MS = 200;

export interface HitGroup { sessionId: string; title: string; projectId: string | null; engine: string; archived: boolean; hits: ContentHit[] }

/** 按会话分组：组的顺序 = 这个会话第一次出现的位置（结果本来就是按时间倒序），组内保持原顺序 */
export function groupHits(hits: ContentHit[]): HitGroup[] {
  const out: HitGroup[] = [];
  const byId = new Map<string, HitGroup>();
  for (const h of hits) {
    let g = byId.get(h.sessionId);
    if (!g) {
      g = { sessionId: h.sessionId, title: h.title, projectId: h.projectId, engine: h.engine, archived: h.archived, hits: [] };
      byId.set(h.sessionId, g);
      out.push(g);
    }
    g.hits.push(h);
  }
  return out;
}

/** 翻页时合并（同一会话同一条消息不重复） */
export function mergeHitPages(prev: ContentHit[], next: ContentHit[]): ContentHit[] {
  const seen = new Set(prev.map((h) => `${h.sessionId}\u0000${h.messageId}`));
  return [...prev, ...next.filter((h) => !seen.has(`${h.sessionId}\u0000${h.messageId}`))];
}

export type TimeRange = 'all' | 'day' | 'week' | 'month' | 'year';
const RANGE_MS: Record<Exclude<TimeRange, 'all'>, number> = {
  day: 24 * 3600_000,
  week: 7 * 24 * 3600_000,
  month: 30 * 24 * 3600_000,
  year: 365 * 24 * 3600_000,
};
export function rangeSince(range: TimeRange, now: number): number | undefined {
  return range === 'all' ? undefined : now - RANGE_MS[range];
}

/** 片段按高亮位置切成几段（`mark` = 要高亮） */
export function snippetParts(snippet: string, ranges: Array<[number, number]>): Array<{ text: string; mark: boolean }> {
  const out: Array<{ text: string; mark: boolean }> = [];
  let at = 0;
  for (const [s, e] of ranges) {
    if (s < at || e <= s || e > snippet.length) continue;
    if (s > at) out.push({ text: snippet.slice(at, s), mark: false });
    out.push({ text: snippet.slice(s, e), mark: true });
    at = e;
  }
  if (at < snippet.length) out.push({ text: snippet.slice(at), mark: false });
  return out;
}

/* ───────────────────────── 打开会话并定位 ───────────────────────── */

export interface RevealRequest { sessionId: string; messageId: string; anchorId: string; nonce: number }

let current: RevealRequest | null = null;
let nonce = 0;
const listeners = new Set<() => void>();

/** 点了一条结果：记下要定位的消息（那条会话的聊天格拿到后滚过去、高亮一下，然后 `takeReveal` 清掉） */
export function requestReveal(sessionId: string, messageId: string, anchorId: string): void {
  current = { sessionId, messageId, anchorId, nonce: ++nonce };
  for (const l of listeners) l();
}
export function pendingReveal(): RevealRequest | null { return current; }
/**
 * 定位完了（或放弃了）：只清掉自己那一次（期间又点了别的就不动）。`missed`：聊天里找不到那条（`/clear` 之前的、
 * 窗口挂不上的）—— 记下来，侧栏改用上下文查看打开它（`revealMissStore`），不让一次点击什么都不发生。
 */
export function takeReveal(n: number, missed = false): void {
  if (current && current.nonce === n) {
    if (missed) { lastMiss = current; for (const l of missListeners) l(); }
    current = null;
    for (const l of listeners) l();
  }
}
let lastMiss: RevealRequest | null = null;
const missListeners = new Set<() => void>();
export const revealMissStore = {
  subscribe(fn: () => void): () => void { missListeners.add(fn); return () => { missListeners.delete(fn); }; },
  snapshot(): RevealRequest | null { return lastMiss; },
};
export const revealStore = {
  subscribe(fn: () => void): () => void { listeners.add(fn); return () => { listeners.delete(fn); }; },
  snapshot(): RevealRequest | null { return current; },
};

/**
 * 那条消息在第几组。认：组的锚点 id、组里每条消息的 id、追加指令（steerParts）的 id；都没有再认「id 以它开头」
 * （界面把一条回复拆成几段时，段的 id 是原 id 加后缀）。找不到 = -1。
 */
export function findRevealGroup(groups: Array<{ ids: string[] }>, messageId: string, anchorId: string): number {
  for (const want of [messageId, anchorId]) {
    if (!want) continue;
    const i = groups.findIndex((g) => g.ids.includes(want));
    if (i >= 0) return i;
  }
  for (const want of [messageId, anchorId]) {
    if (!want) continue;
    const i = groups.findIndex((g) => g.ids.some((id) => id.startsWith(want)));
    if (i >= 0) return i;
  }
  return -1;
}
