/**
 * **点了「运行引擎 / 运行位置」就立刻显示新选的那个（带「切换中…」）** ——
 * 第 8 轮（用户 2026-12-29「切 Claude Code 和本地还得等，不能立刻切」）：换引擎 / 换机器要在那边起执行器、建后端会话，
 * 十几秒；真正的 engine / remoteHost 要等主进程发 `session:engine-changed` / `session:targets-changed` 才变。
 * 中间又点了别的（主进程把还在起的那次顶掉、合并成一次，见 main/reconnectSupersede.ts），界面也要立刻跟上。
 *
 * 所以点下去那一刻先记下「正在切去 ___」，侧栏那一行、会话头部、右键菜单里的 ✓ 都按它显示；
 * 主进程说结果了（换上了 / 失败了 / 那一批应用完了）再撤掉。模块级的小仓库：好几层组件读，只有这里写。
 */
export type SwitchEngine = 'kiro' | 'claude' | 'codex';
export interface Switching {
  /** 正在切去的引擎；没有 = 没在切引擎 */
  engine?: SwitchEngine;
  /** 正在切去的机器（显示名）；`null` = 正在切回本机；没有这个键 = 没在切机器 */
  remote?: string | null;
}

const state = new Map<string, Switching>();
const EVT = 'kirolex:switching-view';
let version = 0;
/** 每变一次加一（useSyncExternalStore 的快照） */
export const switchingVersion = (): number => version;

function emit(): void {
  version += 1;
  try { window.dispatchEvent(new Event(EVT)); } catch { /* 测试里没有 window */ }
}

/** 记下 / 撤掉：`engine: undefined` 撤掉引擎那一项；`remote: undefined` 撤掉机器那一项（`null` 是「切回本机」，不是撤掉） */
export function setSwitching(sessionId: string, patch: { engine?: SwitchEngine | undefined; remote?: string | null | undefined }): void {
  const cur: Switching = { ...state.get(sessionId) };
  if ('engine' in patch) { if (patch.engine === undefined) delete cur.engine; else cur.engine = patch.engine; }
  if ('remote' in patch) { if (patch.remote === undefined) delete cur.remote; else cur.remote = patch.remote; }
  if (cur.engine === undefined && !('remote' in cur)) state.delete(sessionId); else state.set(sessionId, cur);
  emit();
}

export function clearSwitching(sessionId: string): void {
  if (state.delete(sessionId)) emit();
}

export function getSwitching(sessionId: string | null | undefined): Switching {
  return (sessionId && state.get(sessionId)) || {};
}

/** 订阅变化（React 组件里配 useReducer 用）；返回取消订阅 */
export function onSwitchingChange(cb: () => void): () => void {
  window.addEventListener(EVT, cb);
  return () => window.removeEventListener(EVT, cb);
}

/*
  **只有最新那次点的回来才动显示**（第 9 轮审查意见 2）：先点 A、重连中又点 B —— B 的请求先回来（登记成待切换，显示 B），
  被顶掉的 A 随后才回来，原来又按 A 把显示改回「正在切去 A」，它的 finally 还会把 B 那项撤掉。
  每点一次记一个序号；回来时不是最新那次的，什么都不动（最新那次的回复 / 主进程的事件会说）。
*/
const requests = new Map<string, number>();
/** 点一次换引擎 / 换机器：记个序号，返回「我还是不是最新那次」 */
export function beginSwitchRequest(sessionId: string, kind: 'engine' | 'remote'): () => boolean {
  const key = `${kind}:${sessionId}`;
  const seq = (requests.get(key) || 0) + 1;
  requests.set(key, seq);
  return () => requests.get(key) === seq;
}
/**
 * 请求回来了：不是最新那次 → 不动显示，返回 false（调用方也不再弹提示）；
 * 是最新那次 → 只是登记成待切换（`pending`）时留着「正在切去 ___」，否则撤掉，返回 true。
 */
export function settleSwitchReply(sessionId: string, kind: 'engine' | 'remote', latest: () => boolean, reply: { pending?: unknown } | null | undefined, shown: SwitchEngine | string | null): boolean {
  if (!latest()) return false;
  if (kind === 'engine') setSwitching(sessionId, { engine: reply?.pending ? shown as SwitchEngine : undefined });
  else setSwitching(sessionId, { remote: reply?.pending ? shown : undefined });
  return true;
}

/**
 * **取消了待切换**（第 10 轮审查意见）：主进程只更新 pending，不发 engine / targets-changed，也不发 pending-switch-result ——
 * 不撤的话头部和侧栏一直挂着已经取消的目标和 ⏳，执行器却还是原来的。按取消后还剩的 `pending` 撤：
 * 取消的是这一类（或整段都取消了），而且它已经不在 pending 里 → 「正在切去 ___」撤掉；没取消的那一类留着。
 */
export function clearCancelledSwitching(sessionId: string, kind: string | undefined, pending: Record<string, unknown> | null | undefined): void {
  if ((kind === undefined || kind === 'engine') && !(pending && 'engine' in pending) && getSwitching(sessionId).engine !== undefined) setSwitching(sessionId, { engine: undefined });
  if ((kind === undefined || kind === 'remote') && !(pending && 'remote' in pending) && 'remote' in getSwitching(sessionId)) setSwitching(sessionId, { remote: undefined });
}

/**
 * **主进程推来「换好了」（engine-changed / targets-changed）**（第 11 轮审查意见 2）：只有它就是现在显示的「正在切去 ___」时才撤 ——
 * 前一次已经换上、还在收尾时又选了另一个（登记成下一批，显示新的那个），前一次的完成事件随后才到，原来照撤不误，
 * 头部和侧栏就退回中间值，直到下一批做完。对不上的（更新的选择还在路上）留着；没换成的那种由请求回复 / pending-switch-result 撤。
 */
export function settleSwitchEvent(sessionId: string, kind: 'engine', value: SwitchEngine): void;
export function settleSwitchEvent(sessionId: string, kind: 'remote', value: { remoteHost: string | null; remoteId?: string | null }): void;
export function settleSwitchEvent(sessionId: string, kind: 'engine' | 'remote', value: any): void {
  const sw = getSwitching(sessionId);
  if (kind === 'engine') {
    if (sw.engine !== undefined && sw.engine === value) setSwitching(sessionId, { engine: undefined });
    return;
  }
  if (!('remote' in sw)) return;
  const host = value?.remoteHost || null;
  const id = value?.remoteId || null;
  const same = sw.remote === null ? !host && !id : sw.remote === host || (!!id && sw.remote === id);
  if (same) setSwitching(sessionId, { remote: undefined });
}

/** 一批待切换实际处理的引擎 / 运行位置（主进程在 acp:pending-switch-result 里带上；这一批没碰的那类不给） */
export interface SwitchBatchHandled {
  engine?: string;
  remote?: { id: string | null; label: string | null };
}
/**
 * **一批待切换应用完（acp:pending-switch-result）**（第 12、13 轮审查意见）：结果里 pending 已经没有这一类了，就撤「正在切去 ___」——
 * 但只撤**这一批处理的就是它**的那一项：结果晚到渲染层之前又点了别的（在下一批里），显示的就不是这一批处理的那个值，留着。
 * 按值认，不按时间认（点击先于 IPC 到达、同一毫秒都分不清）。`handled` 没给（旧主进程）= 照旧撤。
 */
export function settleSwitchResult(sessionId: string, kind: 'engine' | 'remote', handled: SwitchBatchHandled | undefined | null): void {
  const sw = getSwitching(sessionId);
  if (kind === 'engine') {
    if (sw.engine === undefined) return;
    if (!handled || handled.engine === sw.engine) setSwitching(sessionId, { engine: undefined });
    return;
  }
  if (!('remote' in sw)) return;
  const h = handled?.remote;
  const same = !handled || (!!h && (sw.remote === null ? h.id === null : sw.remote === h.label || sw.remote === h.id));
  if (same) setSwitching(sessionId, { remote: undefined });
}
