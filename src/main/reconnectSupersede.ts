/**
 * **重连中又来一个重连类切换：立刻改道，不先起中间态** ——
 * 第 8 轮（用户 2026-12-29「切 Claude Code 和本地还得等，不能立刻切」；Mac main-20261229-120629.log，「技术问题」那条会话）：
 * 右键先点「Kiro」（原来是本机 Claude Code）→ 开始在本机起 kiro；4 秒后又点「🌐 tokyo-graviton」→ 只登记、干等。
 * 本机 kiro 的 session/new 13 秒后才回来，还对这个马上要被扔掉的后端发了一次历史回放；然后才去 tokyo-graviton。
 * 连点两下要等 ~19 秒，中间白起了一个本机 kiro。
 *
 * 现在：正在进行的那次重连（换引擎 / 机器 / 组合 / agent / 模型，还没换上执行器的）登记在这里；新的重连类切换到达时
 * （会话**没有一轮在跑**），把它**顶掉**：关掉它正在起的执行器（或者起来之后不用、立即关掉），它不写记录、不提示；
 * 它要切的那一项和新来的一起合并成**一次**重连，直接去最终目标（`pendingSwitch.ts` 的 RECONNECT_ORDER / carry）。
 * 已经换上执行器（commit）的就不再顶 —— 那一次照常落定，新来的接着切。
 *
 * 纯模块，不 import electron；「关掉执行器」由调用方传进来。
 */

/** 被顶掉的那次重连在下一个检查点抛这个（调用方据此不写记录、不提示，安静收尾） */
export class SupersededError extends Error {
  readonly by: string;
  constructor(by: string) {
    super(`reconnect superseded by ${by}`);
    this.by = by;
  }
}

export interface ReconnectSwitchRef { kind: string; value: any; label: string }

interface Inflight<C> {
  sw: ReconnectSwitchRef;
  clients: Set<C>;
  committed: boolean;
  supersededBy?: string;
}

/** 每一类里，「是不是同一个目标」看哪个字段 */
export function sameReconnectTarget(a: ReconnectSwitchRef, b: { kind: string; value: any }): boolean {
  if (a.kind !== b.kind) return false;
  const v = a.value || {}, w = b.value || {};
  switch (a.kind) {
    case 'engine': return String(v.engine || 'kiro') === String(w.engine || 'kiro');
    case 'remote': return (v.remoteId || null) === (w.remoteId || null) && (v.localDir || '') === (w.localDir || '');
    case 'agent': return String(v.agentName || '').trim() === String(w.agentName || '').trim();
    case 'model': return String(v.model || '') === String(w.model || '');
    case 'combo': return String(v.comboId || '') === String(w.comboId || '');
    default: return false;
  }
}

export class ReconnectGuard<C> {
  private readonly cur = new Map<string, Inflight<C>>();
  private readonly kill: (client: C) => void;
  /** 一次重连收尾（`end`）时调：成功 / 失败 / 被顶掉都调（index.ts 据此还原被放弃的那次准备动过的本地工具登记） */
  private readonly onEnd?: (sessionId: string, sw: ReconnectSwitchRef) => void;

  constructor(kill: (client: C) => void, onEnd?: (sessionId: string, sw: ReconnectSwitchRef) => void) {
    this.kill = kill;
    this.onEnd = onEnd;
  }

  /** 一次重连开始（已经占住会话之后）。返回 end 用的句柄。 */
  begin(sessionId: string, sw: ReconnectSwitchRef): Inflight<C> {
    const it: Inflight<C> = { sw, clients: new Set(), committed: false };
    this.cur.set(sessionId, it);
    return it;
  }

  /** 这次重连正在起的执行器（顶掉时要关掉它） */
  track(sessionId: string, client: C): void {
    const it = this.cur.get(sessionId);
    if (!it || it.committed) return;
    it.clients.add(client);
    if (it.supersededBy) this.killQuietly(client);   // 已经被顶掉之后才起来的：立即关掉，不让它接任何请求
  }

  /** 过了不能回头的那一步（新执行器换上了）：之后不再顶，照常落定 */
  commit(sessionId: string): void {
    const it = this.cur.get(sessionId);
    if (it) { it.committed = true; it.clients.clear(); }
  }

  end(it: Inflight<C>): void {
    for (const [sid, cur] of this.cur) {
      if (cur !== it) continue;
      this.cur.delete(sid);
      try { this.onEnd?.(sid, it.sw); } catch { /* 收尾钩子出错不挡收尾 */ }
    }
  }

  /** 正在进行、还能被顶掉的那一次 */
  current(sessionId: string): ReconnectSwitchRef | null {
    const it = this.cur.get(sessionId);
    return it && !it.committed && !it.supersededBy ? it.sw : null;
  }

  /** 正在进行的那一次是哪一类（`attach` = 挂载 / 断线恢复的那次重挂） */
  currentKind(sessionId: string): string | undefined {
    return this.cur.get(sessionId)?.sw.kind;
  }

  /** 有一次重连正在进行、还没换上执行器（被顶掉的也算 —— 它起的执行器还要关） */
  active(sessionId: string): boolean {
    const it = this.cur.get(sessionId);
    return !!it && !it.committed;
  }

  isSuperseded(sessionId: string): boolean {
    return !!this.cur.get(sessionId)?.supersededBy;
  }

  /** 每个 await 之后调：被顶掉了就抛 SupersededError */
  throwIfSuperseded(sessionId: string): void {
    const it = this.cur.get(sessionId);
    if (it?.supersededBy && !it.committed) throw new SupersededError(it.supersededBy);
  }

  /**
   * 新的重连类切换到了：顶掉正在进行的那一次。返回被顶掉的那次切换（调用方把它重新登记进 pending，和新来的合并），
   * 没有可顶的（没在重连 / 已经换上执行器 / 已经被顶过）返回 null。
   */
  supersede(sessionId: string, by: string): ReconnectSwitchRef | null {
    const it = this.cur.get(sessionId);
    if (!it || it.committed || it.supersededBy) return null;
    it.supersededBy = by;
    for (const c of it.clients) this.killQuietly(c);
    return it.sw;
  }

  private killQuietly(client: C): void {
    try { this.kill(client); } catch { /* 已经没了 */ }
  }
}

/** 记 pending 的那本账要的几样（`PendingSwitchBook`） */
export interface SupersedeBook<S extends ReconnectSwitchRef> {
  has(sessionId: string): boolean;
  set(sessionId: string, sw: S): void;
  requeue(sessionId: string, entries: S[]): void;
  applyingList(sessionId: string): S[];
  /** 登记着、还没开始应用的（算合并后的最终目标用） */
  list?(sessionId: string): S[];
}

/**
 * **新来的切换要不要把正在进行的重连顶掉**（index.ts `supersedeReconnect` 用的就是它）：
 *   'none'      —— 不归这里管：不是重连类 / 是应用 pending 的那次调用 / 没在重连（或已经换上执行器）/ 会话有一轮在跑（不打断用户的一轮）；
 *   'duplicate' —— 连点同一个：正在切的就是它，什么都不做；
 *   'unchanged' —— 选的这一项不改变合并后的最终目标（例如正在从本机 Claude Code 切到本机 Kiro 时再点「本地」）：
 *                   正在起的那个照常起，不顶、不登记（第 13 轮审查意见 1）。要给 `targetOf` 才判；
 *   'superseded' —— 顶掉了：新来的记进 pending，被顶掉的那次 + 正在应用的那一批里还没落定的记回来（同一类以新来的为准），
 *                   正在起的执行器已经关掉，调用方 kick 下一批。
 */
export function supersedeInto<C, S extends ReconnectSwitchRef>(
  guard: ReconnectGuard<C>, book: SupersedeBook<S>, sessionId: string, sw: S,
  opts: {
    reconnectKind: boolean; fromPending?: boolean; busy: boolean;
    /** 在现在的执行器上依次叠这些切换之后的完整目标（引擎 / 机器 / 目录 / agent / 模型 / 组合），可比较的一个串 */
    targetOf?: (entries: ReconnectSwitchRef[]) => string;
  },
): 'none' | 'duplicate' | 'unchanged' | 'superseded' {
  if (opts.fromPending || !opts.reconnectKind || opts.busy) return 'none';
  const inflight = guard.current(sessionId);
  if (!inflight) return 'none';
  if (sameReconnectTarget(inflight, sw) && !book.has(sessionId)) return 'duplicate';
  /* 合并后的完整目标：正在进行的那次 + 正在应用的那一批 + 登记着的；新来的叠在最后。叠上它目标不变 = 它什么都没改 */
  if (opts.targetOf) {
    const owed: ReconnectSwitchRef[] = [inflight, ...book.applyingList(sessionId), ...(book.list?.(sessionId) || [])];
    if (opts.targetOf(owed) === opts.targetOf([...owed, sw])) return 'unchanged';
  }
  book.set(sessionId, sw);
  const old = guard.supersede(sessionId, `${sw.kind}->${sw.label}`);
  if (old) book.requeue(sessionId, [{ ...(old as S), source: 'reconfiguring' } as S, ...book.applyingList(sessionId)]);
  return 'superseded';
}
