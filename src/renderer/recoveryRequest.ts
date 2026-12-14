/**
 * **主动调出「排查」选择器**（侧栏会话菜单 →「🔧 排查卡住 / 被拦…」）：不出错也能打开同一张排查卡（ChatArea 的 SafeguardCard）。
 * 只是界面上的一次请求，不落盘、不进会话记录。菜单那边先切到这条会话，显示它的那个聊天格认领请求（`takeRecoveryRequest`）。
 *
 * 名字里不用「恢复」：那两个字留给备份恢复和取消归档（「♻️ 恢复到未分组」）—— 两个都叫「恢复」时，
 * 有人想把归档的会话拿出来，点成了这个，好好的会话里冒出一张「卡住了 / 被拦」的卡。
 */
/** 卡是怎么出来的：`menu` = 你从会话菜单主动调出（会话不一定有问题）；`auto` = 出错了程序弹的。 */
export type RecoveryOrigin = 'menu' | 'auto';

const pending = new Map<string, RecoveryOrigin>();
const listeners = new Set<() => void>();

export function requestRecovery(sessionId: string, origin: RecoveryOrigin = 'menu'): void {
  if (!sessionId) return;
  pending.set(sessionId, origin);
  for (const fn of listeners) fn();
}

/** 这条会话有没有排着的请求；有就认领（只认领一次），返回它的来源。 */
export function takeRecoveryRequest(sessionId: string | null | undefined): RecoveryOrigin | null {
  if (!sessionId) return null;
  const origin = pending.get(sessionId);
  if (!origin) return null;
  pending.delete(sessionId);
  return origin;
}

export function subscribeRecoveryRequests(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** 会话右键菜单里显示不显示「🔧 排查卡住 / 被拦…」：还没落盘的不给；**已归档的不给**（要排查先取消归档）。 */
export function showTroubleshootItem(session: { id: string; archived?: boolean }): boolean {
  return !!session.id && !session.id.startsWith('pending_') && !session.archived;
}

/**
 * 排查卡开头那句说明用哪一种：出错自动弹的按出错的类型（safeguard / compact / stuck / silent）；
 * 没挂在某次出错上的那张（`manual`）按来源 —— 菜单调出的用中性说明（会话不一定有问题），程序弹的照旧说「卡住了 / 被拦」。
 */
export type RecoveryIntro = 'safeguard' | 'compact' | 'stuck' | 'silent' | 'menu' | 'auto';
export function recoveryIntro(kind: 'safeguard' | 'compact' | 'stuck' | 'silent' | 'manual', origin: RecoveryOrigin): RecoveryIntro {
  return kind === 'manual' ? origin : kind;
}
