/**
 * 右侧文件预览栏**按会话分开** —— 每条会话有自己的标签、自己的当前标签。
 *
 * 原来预览栏只有一份全局标签表：切到会话 B 还挂着 A 打开的文件，在 B 里点「✓ 确认」/ 提交批注，改写却发给了
 * 标签的主人 A —— B 里什么都没发生，看着像点了没反应。现在所有标签仍放在**一张表**里（按 id 改内容、监听盘上
 * 变化都不用变），但每个标签只归打开它的那条会话（`ownerSessionId`），界面只显示当前会话名下的那几个。
 * 于是标签的主人永远就是你正在看的会话。
 *
 * 纯函数，不碰 React / 存储，`tests/sessionFileTabs.test.ts` 守着。
 */

import { cleanReadAnchor, type ReadAnchor } from './zoomAnchor.ts';

export interface SessionTab {
  id: string;
  path: string;
  requestedPath?: string;
  ownerSessionId?: string;
  raw?: boolean;
}

/** 分组用的键：没有会话（还没建任何会话时打开的）归到 `''`。 */
export function tabKeyOf(sessionId?: string | null): string {
  return sessionId || '';
}

/** 这条会话名下的标签（保持打开顺序）。 */
export function tabsForSession<T extends SessionTab>(tabs: T[], sessionId?: string | null): T[] {
  const key = tabKeyOf(sessionId);
  return tabs.filter((t) => tabKeyOf(t.ownerSessionId) === key);
}

/** 同一会话里同一个文件只开一个标签：按当初点的路径（requestedPath）和读完解析出的路径都比。别的会话开着的不算。 */
export function findSessionTab<T extends SessionTab>(tabs: T[], sessionId: string | null | undefined, p: string): T | undefined {
  return tabsForSession(tabs, sessionId).find((t) => t.path === p || t.requestedPath === p);
}

/**
 * 当前标签：记着的那个还在这条会话名下就用它，否则用最后一个（没有标签 = null，预览栏收起）。
 */
export function activeTabOf<T extends SessionTab>(tabs: T[], active: Record<string, string>, sessionId?: string | null): string | null {
  const mine = tabsForSession(tabs, sessionId);
  if (!mine.length) return null;
  const want = active[tabKeyOf(sessionId)];
  return mine.some((t) => t.id === want) ? want : mine[mine.length - 1].id;
}

/** 把 `key` 的当前标签设成 `id`（null = 清掉）；没变就回原对象，React 不重渲染。 */
export function withActive(active: Record<string, string>, key: string, id: string | null): Record<string, string> {
  if (id === null) {
    if (!(key in active)) return active;
    const next = { ...active };
    delete next[key];
    return next;
  }
  return active[key] === id ? active : { ...active, [key]: id };
}

/**
 * 在这条会话里开文件要不要把藏着的预览栏放出来：只有它就是你正看着的会话（分屏时 = 屏上的某一格）才放。
 * flow 在后台开的会话（worker、门审阅、重跑）开文件只记在它自己名下，不弹预览栏。
 */
export function opensInView(sessionId: string | null | undefined, viewSessionId: string | null | undefined, panes: string[] = []): boolean {
  const key = tabKeyOf(sessionId);
  return key === tabKeyOf(viewSessionId) || (!!key && panes.includes(key));
}

/** 加一个标签；超过每会话上限时挤掉**同一会话**里最早开的那个（不会是刚开的这个），别的会话的标签不动。 */
export function addSessionTab<T extends SessionTab>(tabs: T[], tab: T, max: number): T[] {
  const next = [...tabs, tab];
  const key = tabKeyOf(tab.ownerSessionId);
  const mine = next.filter((t) => tabKeyOf(t.ownerSessionId) === key);
  if (mine.length <= max) return next;
  const evict = new Set(mine.slice(0, mine.length - max).map((t) => t.id));
  return next.filter((t) => !evict.has(t.id));
}

/** 关一个标签：回新的标签表、它属于哪条会话、那条会话里该接着显示的邻居（关的就是当前标签时用）。 */
export function closeSessionTab<T extends SessionTab>(tabs: T[], tabId: string): { tabs: T[]; key: string; neighbour: string | null } | null {
  const tab = tabs.find((t) => t.id === tabId);
  if (!tab) return null;
  const key = tabKeyOf(tab.ownerSessionId);
  const mine = tabs.filter((t) => tabKeyOf(t.ownerSessionId) === key);
  const idx = mine.findIndex((t) => t.id === tabId);
  const rest = mine.filter((t) => t.id !== tabId);
  const neighbour = rest[idx] || rest[idx - 1] || null;
  return { tabs: tabs.filter((t) => t.id !== tabId), key, neighbour: neighbour ? neighbour.id : null };
}

/** 去掉这些会话名下的全部标签和它们的当前标签（「✕ 关闭面板」、会话被删除 / 归档）。 */
export function dropSessionsTabs<T extends SessionTab>(
  tabs: T[], active: Record<string, string>, sessionIds: (string | null | undefined)[],
): { tabs: T[]; active: Record<string, string>; dropped: string[] } {
  const keys = new Set(sessionIds.map(tabKeyOf));
  const dropped = tabs.filter((t) => keys.has(tabKeyOf(t.ownerSessionId))).map((t) => t.id);
  if (!dropped.length && ![...keys].some((k) => k in active)) return { tabs, active, dropped };
  const nextActive = { ...active };
  for (const k of keys) delete nextActive[k];
  return { tabs: dropped.length ? tabs.filter((t) => !keys.has(tabKeyOf(t.ownerSessionId))) : tabs, active: nextActive, dropped };
}

/** 刚才还在、这一次不在了（删除）或者刚被归档的会话 —— 它们的那份标签要清掉。 */
export function goneSessionIds(
  prev: { id: string; archived?: boolean }[], next: { id: string; archived?: boolean }[],
): string[] {
  const live = new Set(next.filter((s) => !s.archived).map((s) => s.id));
  return prev.filter((s) => !s.archived && !live.has(s.id)).map((s) => s.id);
}

/**
 * 不见了的会话里，哪些其实是**换了 id**：复制 / 分叉出来的 `pending_` 会话发第一条消息时建出真 id，
 * 会话列表里那一行的 id 被换掉（useAcp 的 `realIdForPending` 记着对应关系）—— 那不是删除，标签要跟过去。
 */
export function splitGoneSessions(
  gone: string[], realIdOf: (id: string) => string | undefined, next: { id: string; archived?: boolean }[],
): { renamed: [string, string][]; removed: string[] } {
  const live = new Set(next.filter((s) => !s.archived).map((s) => s.id));
  const renamed: [string, string][] = [];
  const removed: string[] = [];
  for (const id of gone) {
    const real = realIdOf(id);
    if (real && real !== id && live.has(real)) renamed.push([id, real]); else removed.push(id);
  }
  return { renamed, removed };
}

/** 把 `from` 名下的标签和它的当前标签整份挪给 `to`（标签 id 不变 —— 滚动位置按 id 记，跟着走）。 */
export function moveSessionTabs<T extends SessionTab>(
  tabs: T[], active: Record<string, string>, from: string, to: string,
): { tabs: T[]; active: Record<string, string> } {
  const fromKey = tabKeyOf(from), toKey = tabKeyOf(to);
  if (fromKey === toKey) return { tabs, active };
  const moving = tabs.some((t) => tabKeyOf(t.ownerSessionId) === fromKey);
  const nextTabs = moving ? tabs.map((t) => (tabKeyOf(t.ownerSessionId) === fromKey ? { ...t, ownerSessionId: to || undefined } : t)) : tabs;
  if (!(fromKey in active)) return { tabs: nextTabs, active };
  const nextActive = { ...active };
  if (!(toKey in nextActive)) nextActive[toKey] = nextActive[fromKey];
  delete nextActive[fromKey];
  return { tabs: nextTabs, active: nextActive };
}

// ---------------------------------------------------------------- 持久化

/**
 * 一个标签的存档。阅读位置存**内容锚点**（`anchor`：第几页 + 页内比例 / 第几块 + 块内比例，见 `zoomAnchor.ts` 的 `ReadAnchor`）；
 * `scroll`（像素 scrollTop）是旧存档里的，只在没有锚点时读来兼容回退，不再写。
 */
export interface SavedTab { path: string; raw?: boolean; scroll?: number; anchor?: ReadAnchor }
export interface SavedSessionTabs { tabs: SavedTab[]; activePath: string | null }
/** 会话键（`tabKeyOf`）→ 那条会话的标签。 */
export type SavedTabsBySession = Record<string, SavedSessionTabs>;

/**
 * 存档的样子：`{ v: 2, sessions: { <会话 id>: { tabs: [{ path, raw, anchor?, scroll? }], activePath } } }`。
 * 一个标签都没有时回 null（调用方删掉这一项）。阅读位置按（会话, 路径）存 —— 开回来标签 id 是新的。
 * `anchorOf` 给内容锚点；`scrollOf` 只给还没有锚点的标签留着旧存档里的像素（兼容回退）。
 */
export function serializeSessionTabs<T extends SessionTab>(
  tabs: T[], active: Record<string, string>, scrollOf: (tabId: string) => number,
  anchorOf?: (tab: T) => ReadAnchor | null | undefined,
): string | null {
  if (!tabs.length) return null;
  const sessions: SavedTabsBySession = {};
  for (const t of tabs) {
    const key = tabKeyOf(t.ownerSessionId);
    const anchor = cleanReadAnchor(anchorOf?.(t));
    const scroll = anchor ? 0 : Math.round(scrollOf(t.id) || 0);
    (sessions[key] ||= { tabs: [], activePath: null }).tabs.push({
      path: t.path, raw: !!t.raw,
      ...(anchor ? { anchor } : {}),
      ...(scroll > 0 ? { scroll } : {}),
    });
  }
  for (const key of Object.keys(sessions)) {
    const id = activeTabOf(tabs, active, key);
    sessions[key].activePath = tabs.find((t) => t.id === id)?.path || null;
  }
  return JSON.stringify({ v: 2, sessions });
}

function cleanTabs(list: unknown): SavedTab[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter((t) => t && typeof t.path === 'string' && t.path)
    .map((t) => {
      const anchor = cleanReadAnchor(t.anchor);
      return { path: t.path, ...(t.raw ? { raw: true } : {}), ...(anchor ? { anchor } : {}), ...(Number(t.scroll) > 0 ? { scroll: Number(t.scroll) } : {}) };
    });
}

/**
 * 读存档。**旧格式**（只有一份 `{ tabs: [{ path, raw, owner?, scroll? }], activePath }`）按各自的主人分到对应会话下：
 * 存了 owner 用 owner，没存 owner 的一律归到启动时的当前会话（不按路径猜 —— 文件在 A 的目录里、上次是在 B 里看的，仍归 B）。
 */
export function parseSavedSessionTabs(
  raw: string | null | undefined, startupSessionId: string | null | undefined,
): SavedTabsBySession {
  let saved: any = null;
  try { saved = JSON.parse(raw || 'null'); } catch { return {}; }
  if (!saved || typeof saved !== 'object') return {};
  const out: SavedTabsBySession = {};
  if (saved.v === 2) {
    const sessions = saved.sessions && typeof saved.sessions === 'object' ? saved.sessions : {};
    for (const [key, entry] of Object.entries<any>(sessions)) {
      const tabs = cleanTabs(entry?.tabs);
      if (tabs.length) out[key] = { tabs, activePath: typeof entry?.activePath === 'string' ? entry.activePath : null };
    }
    return out;
  }
  const legacy: any[] = Array.isArray(saved.tabs) ? saved.tabs : [];
  for (const t of legacy) {
    const [tab] = cleanTabs([t]);
    if (!tab) continue;
    const key = tabKeyOf((typeof t.owner === 'string' && t.owner) || startupSessionId);
    (out[key] ||= { tabs: [], activePath: null }).tabs.push(tab);
  }
  const activePath = typeof saved.activePath === 'string' ? saved.activePath : null;
  for (const entry of Object.values(out)) {
    if (activePath && entry.tabs.some((t) => t.path === activePath)) entry.activePath = activePath;
  }
  return out;
}

/**
 * 存档 → 标签。开回来的标签**先不读文件**（`unread`，内容空着）：切到它时才读 —— 每条会话各十几个标签，
 * 启动时一口气全读一遍是白花的磁盘和内存。同一会话里重复的路径只留一个，每会话最多 `max` 个（留最后开的）。
 */
export function restoreSessionTabs(
  saved: SavedTabsBySession, makeId: () => string, max: number,
): {
  tabs: { id: string; path: string; requestedPath: string; content: string; ownerSessionId?: string; raw?: boolean; unread: true }[];
  active: Record<string, string>;
  scroll: Record<string, number>;
  /** 新标签 id → 存下的内容锚点（有它就不用 scroll） */
  anchors: Record<string, ReadAnchor>;
} {
  const tabs: ReturnType<typeof restoreSessionTabs>['tabs'] = [];
  const active: Record<string, string> = {};
  const scroll: Record<string, number> = {};
  const anchors: Record<string, ReadAnchor> = {};
  for (const [key, entry] of Object.entries(saved)) {
    const seen = new Set<string>();
    const list = entry.tabs.filter((t) => (seen.has(t.path) ? false : (seen.add(t.path), true))).slice(-max);
    const mine: typeof tabs = [];
    for (const t of list) {
      const id = makeId();
      mine.push({ id, path: t.path, requestedPath: t.path, content: '', ...(key ? { ownerSessionId: key } : {}), ...(t.raw ? { raw: true } : {}), unread: true });
      if (t.anchor) anchors[id] = t.anchor;
      else if (t.scroll && t.scroll > 0) scroll[id] = Math.round(t.scroll);
    }
    if (!mine.length) continue;
    tabs.push(...mine);
    active[key] = (mine.find((t) => t.path === entry.activePath) || mine[mine.length - 1]).id;
  }
  return { tabs, active, scroll, anchors };
}
