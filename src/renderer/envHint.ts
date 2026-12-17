/**
 * 会话里那条「files 里有 N MB 编程环境，已不备份；[移到环境目录] [忽略]」提示的纯逻辑（`components/EnvFilesHint.tsx` 用）。
 * 扫描 / 搬动在主进程（`src/main/envFiles.ts`，IPC `acp:env-files-scan` / `acp:env-files-move`）。
 *
 * 「忽略」按会话记下当时的那几条路径（ui-state `kirolex-env-hint-ignored`）：之后又冒出新的环境目录才再提示。
 * 「收起」是全局的（`kirolex-env-hint-collapsed`）：收起后只剩一个小标签，点开恢复。
 */

export const ENV_HINT_IGNORED_KEY = 'kirolex-env-hint-ignored';
export const ENV_HINT_COLLAPSED_KEY = 'kirolex-env-hint-collapsed';

export interface EnvScan {
  entries: Array<{ rel: string; kind: 'dir' | 'file'; bytes: number; files: number }>;
  bytes: number;
  files: number;
}

/** 字节 → 「N MB」里的 N：不到 10 MB 留一位小数，最少 0.1（有字节就不显示 0）；0 字节就是 0。 */
export function formatMb(bytes: number): string {
  const mb = Math.max(0, Number(bytes) || 0) / (1024 * 1024);
  if (mb === 0) return '0';
  if (mb >= 10) return String(Math.round(mb));
  return (Math.max(0.1, Math.round(mb * 10) / 10)).toFixed(1);
}

function parseMap(raw: string | null | undefined): Record<string, string[]> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

export function ignoredFor(raw: string | null | undefined, sessionId: string): string[] {
  const v = parseMap(raw)[sessionId];
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
}

/** 把这条会话现在的这些路径记成「已忽略」，返回要写回的 JSON。 */
export function withIgnored(raw: string | null | undefined, sessionId: string, rels: string[]): string {
  const map = parseMap(raw);
  map[sessionId] = [...new Set([...ignoredFor(raw, sessionId), ...rels])];
  return JSON.stringify(map);
}

/** 要不要提示、提示什么：只算没被忽略的那些条目。 */
export function envHintView(scan: EnvScan | null | undefined, ignored: string[]): { show: boolean; bytes: number; count: number; mb: string; rels: string[] } {
  const skip = new Set(ignored);
  const live = (scan?.entries || []).filter((e) => !skip.has(e.rel));
  const bytes = live.reduce((s, e) => s + (Number(e.bytes) || 0), 0);
  return { show: live.length > 0, bytes, count: live.length, mb: formatMb(bytes), rels: live.map((e) => e.rel) };
}

/**
 * 这一次要不要扫、要不要绕过主进程的扫描缓存（15 s）：
 *   · 跑着一轮 → 不扫（等轮末）；
 *   · 同一条会话从「跑着」变成「空闲」（一轮刚结束）→ 强制重扫 —— 模型这一轮可能刚建了 .venv，
 *     缓存里还是打开会话那一刻的空结果，不绕过就会一直漏报；
 *   · 换了会话 / 第一次 → 用缓存就行（同一条会话 15 s 内重复打开不用再扫一遍大目录）。
 */
export function scanMode(prev: { sessionId: string | null; busy: boolean } | null, sessionId: string | null, busy: boolean): 'skip' | 'cached' | 'fresh' {
  if (!sessionId || busy) return 'skip';
  if (prev && prev.sessionId === sessionId && prev.busy) return 'fresh';
  return 'cached';
}
