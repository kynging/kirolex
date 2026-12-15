/**
 * 自动起名后聊天区顶部那条「已自动命名为「…」」的通知条。
 *
 * - 记录在 `useAcp` 的 `applyTitle`（模型起的名字、Claude Code / Codex 的截断首条消息、三次失败后的截断兜底都走它）；
 * - **不会自己消失**：没有定时器，只有点 ✕ 或手动改名才收起；
 * - 落盘在本机 ui-state（`kirolex-auto-title-notices`，**不同步**）：别的电脑上起的名字同步过来不会在这台冒出通知。
 */

export const AUTO_TITLE_NOTICE_KEY = 'kirolex-auto-title-notices';

/** 会话 id → 自动起的那个名字（at = 起名的时刻，只做记录） */
export type AutoTitleNotices = Record<string, { title: string; at: number }>;

export function parseAutoTitleNotices(raw: string | null | undefined): AutoTitleNotices {
  const out: AutoTitleNotices = {};
  try {
    const o = JSON.parse(raw || '{}');
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      for (const [id, v] of Object.entries(o as Record<string, any>)) {
        if (v && typeof v.title === 'string' && typeof v.at === 'number') out[id] = { title: v.title, at: v.at };
      }
    }
  } catch { /* 坏了：当作没有通知 */ }
  return out;
}

export function serializeAutoTitleNotices(n: AutoTitleNotices): string {
  return JSON.stringify(n);
}

export function recordAutoTitleNotice(n: AutoTitleNotices, sessionId: string, title: string, now: number): AutoTitleNotices {
  return { ...n, [sessionId]: { title, at: now } };
}

export function dismissAutoTitleNotice(n: AutoTitleNotices, sessionId: string): AutoTitleNotices {
  if (!(sessionId in n)) return n;
  const { [sessionId]: _drop, ...rest } = n;
  return rest;
}

/** 这条会话现在要不要显示通知条、显示什么。null = 不显示。 */
export function autoTitleNoticeFor(
  n: AutoTitleNotices,
  session: { id: string; title?: string; titleManual?: boolean; purpose?: string } | null | undefined,
): { title: string } | null {
  if (!session) return null;
  const entry = n[session.id];
  if (!entry) return null;
  /* flow 自己的会话本来就不自动起名（见 `maybeAutoTitle`），万一有残留也不显示 */
  if (session.purpose === 'skill' || session.purpose === 'flow-main' || session.purpose === 'flow-worker') return null;
  /* 手动改过名，或者名字已经不是自动起的那个（例如另一台手动改了、同步过来）：通知已经过时 */
  if (session.titleManual) return null;
  if ((session.title || '') !== entry.title) return null;
  return { title: entry.title };
}
