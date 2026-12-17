/**
 * 侧栏「搜内容」/ `sessions_search` 共用的会话筛选：按项目、引擎、归档挑出要搜的会话 id（纯逻辑）。
 * 「能看见哪些会话」由调用方给（index.ts：`store.listSessions()` 去掉墓碑 —— advanced 专属的本来就不在里面）。
 */

export interface SearchableSession {
  id: string;
  projectId?: string | null;
  engine?: string | null;
  archived?: boolean;
}

export interface ContentSearchFilters {
  /** 不给 / null = 全部项目；'' = 只要未分组的 */
  project?: string | null;
  /** 不给 / null = 全部引擎 */
  engine?: string | null;
  /** 默认 include（含归档）；exclude = 不含；only = 只搜归档 */
  archived?: 'include' | 'exclude' | 'only';
}

export function filterSessionsForSearch(list: SearchableSession[], f: ContentSearchFilters = {}): string[] {
  const archived = f.archived === 'exclude' || f.archived === 'only' ? f.archived : 'include';
  return list.filter((s) => {
    if (f.project !== undefined && f.project !== null && String(s.projectId || '') !== f.project) return false;
    if (f.engine && String(s.engine || 'kiro') !== f.engine) return false;
    if (archived === 'exclude' && s.archived) return false;
    if (archived === 'only' && !s.archived) return false;
    return true;
  }).map((s) => s.id);
}

/**
 * **命中那条消息前后的几条**（侧栏「搜内容」的上下文查看、`session_read` 的 `around` 共用）：认消息 id、追加指令（steerParts）的 id，
 * 都没有再认锚点 id（追加指令并进的那条）。`n` 条，命中的那条尽量在中间。找不到 = null。
 * 传进来的应是**整份**记录（`/clear` 之前的也在）—— 搜索索引里有它们，只按清空后的历史找就会「搜得到、看不到」。
 */
export function contextWindow<T extends { id?: unknown; steerParts?: unknown }>(all: T[], messageId: string, anchorId: string, n: number): { items: T[]; at: number } | null {
  const hasPart = (m: T, id: string) => Array.isArray(m?.steerParts) && (m.steerParts as Array<{ id?: unknown }>).some((p) => p?.id === id);
  let at = messageId ? all.findIndex((m) => m?.id === messageId || hasPart(m, messageId)) : -1;
  if (at < 0 && anchorId) at = all.findIndex((m) => m?.id === anchorId);
  if (at < 0) return null;
  const count = Math.max(1, Math.floor(n));
  const from = Math.max(0, Math.min(at - Math.floor((count - 1) / 2), all.length - count));
  return { items: all.slice(from, from + count), at: at - from };
}
