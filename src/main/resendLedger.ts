/**
 * **同一轮被打断后只许一条重发路径** —— 按 sessionId + 用户消息 id 记账（主进程持有，渲染层发起前先来问）。
 *
 * ## 实测（会话 s_1796268512263_7yy5ng，2026-12-04 06:12–06:15，远程 kiro）
 *
 * 用户发消息时 Mac 刚睡眠唤醒，SSH 复用连接超时（ssh exit 255），这一轮 0 工具、无产出。之后**两条重发同时走了**：
 *   · 渲染层断线重连后 `recoverInterruptedTurn` → `rerunFromMessage`：截掉 transcript、换一个新 id 再发；
 *   · 主进程 `promptRetry` 对同一轮的自动重发（它的 catch 要先去远端抄日志，45 秒后才决定重发）。
 * 结果用户的问题从记录里消失，回复覆盖了上一轮的回答。
 *
 * ## 规则（`decideResendGate`，判据只在这里）
 *
 *  · 主进程还在处理这一条（`acp:prompt` 那一次还没返回：可能正在自动重发，也可能还在决定要不要重发）→
 *    `main-owned`：渲染层的自动恢复不发，等主进程收场（接管 / 让位）；
 *  · 渲染层已经有一条路在重发这一条（`held`）→ 另一条让位；
 *  · 盘上已经答过（`answered`）→ 不发；
 *  · 用户主动「重跑」（`user-rerun`）永远放行 —— 这是用户的意思；它换了新 id 时记下「被取代」，
 *    主进程那条重发看到就让位（`supersededBy`）；
 *  · 渲染层自动恢复只在盘上这一条还没开始做（`absent` / `unanswered`）时放行，并且**沿用原 id**（`sameId`）：
 *    不截记录、不另起一条，问题始终在、回复挂在它下面。
 *  · **已经开始做过的（`started`：出过字或跑过工具）不自动重发**：换新 id 重跑就绕开了 promptDedupe 对原 id 的拒绝，
 *    跑过的工具会再跑一遍、原记录还会被截掉。留着原记录，交给用户自己点「重跑」。
 *
 * 纯的（不 import electron），时间注入，测试见 `tests/resendLedger.test.ts`。
 */

import type { MessageIdStatus } from './promptDedupe.ts';

/** 谁在重发：主进程自己的自动重发 / 渲染层断线或重启后的自动恢复 / 用户点的重跑。 */
export type ResendOrigin = 'main-retry' | 'renderer-recover' | 'user-rerun';

export type ResendVerdict = 'granted' | 'main-owned' | 'held' | 'answered' | 'started';

export interface ResendClaim {
  origin: ResendOrigin;
  /** 这次重发用的新 id（和原 id 一样 = sameId）；还不知道时为 undefined。 */
  newId?: string;
  at: number;
}

/** 渲染层的登记最多留多久 —— 渲染层重载 / 崩了没来得及放开，过时自动作废，不会永远挡住重发。 */
export const RESEND_CLAIM_TTL_MS = 10 * 60_000;

export class ResendLedger {
  /** 正在重发这一条的那条路（渲染层发起时登记，发完放开）。 */
  private claims = new Map<string, ResendClaim>();
  /** 这一条已经被换成新 id 重发了（原 id → 新 id）。放开登记时不删 —— 主进程的自动重发可能晚到，过了 TTL 才作废。 */
  private superseded = new Map<string, { newId: string; origin: ResendOrigin; at: number }>();
  private ttlMs: number;
  private now: () => number;

  constructor(opts?: { ttlMs?: number; now?: () => number }) {
    this.ttlMs = opts?.ttlMs ?? RESEND_CLAIM_TTL_MS;
    this.now = opts?.now ?? (() => Date.now());
  }

  private key(sessionId: string, messageId: string): string { return `${sessionId}
${messageId}`; }

  get(sessionId: string, messageId: string | undefined): ResendClaim | null {
    if (!sessionId || !messageId) return null;
    const k = this.key(sessionId, messageId);
    const c = this.claims.get(k);
    if (!c) return null;
    if (this.now() - c.at > this.ttlMs) { this.claims.delete(k); return null; }
    return c;
  }

  /** 登记「这条路在重发这一条」；`newId` 和原 id 不同就同时记下「被取代」。 */
  set(sessionId: string, messageId: string, origin: ResendOrigin, newId?: string): void {
    if (!sessionId || !messageId) return;
    const at = this.now();
    this.claims.set(this.key(sessionId, messageId), { origin, ...(newId ? { newId } : {}), at });
    this.note(sessionId, messageId, origin, newId);
  }

  /** 只记「被取代」（不占登记）：重跑真的换了新 id 发出去的那一刻调。 */
  note(sessionId: string, messageId: string, origin: ResendOrigin, newId?: string): void {
    if (!sessionId || !messageId || !newId || newId === messageId || origin === 'main-retry') return;
    this.superseded.set(this.key(sessionId, messageId), { newId, origin, at: this.now() });
  }

  /** 放开（只放自己那一份：别的发起方的登记不动）。「被取代」留着。 */
  release(sessionId: string, messageId: string | undefined, origin: ResendOrigin): void {
    if (!sessionId || !messageId) return;
    const c = this.get(sessionId, messageId);
    if (c && c.origin === origin) this.claims.delete(this.key(sessionId, messageId));
  }

  /** 这一条已经被别的发起方换成新 id 重发了（用户重跑 / 渲染层换 id 重跑）→ 返回那个新 id；主进程的自动重发据此让位。 */
  supersededBy(sessionId: string, messageId: string | undefined): string | null {
    if (!sessionId || !messageId) return null;
    const k = this.key(sessionId, messageId);
    const s = this.superseded.get(k);
    if (!s) return null;
    if (this.now() - s.at > this.ttlMs) { this.superseded.delete(k); return null; }
    return s.newId;
  }
}

export interface ResendGateInput {
  origin: ResendOrigin;
  /** 主进程是不是还在处理这一条（`promptsInFlight`：那次 `acp:prompt` 还没返回，含自动重发的等待）。 */
  mainInFlight: boolean;
  /** 账本里现在的登记。 */
  claim: ResendClaim | null;
  /** 这一条在盘上的状态（`messageIdStatusOnDisk`）。 */
  status: MessageIdStatus;
  /** 主进程问的时候：这一条已经被换成新 id 重发了（`ResendLedger.supersededBy`）。 */
  superseded?: boolean;
}

export interface ResendGate {
  verdict: ResendVerdict;
  /** 放行时：沿用原来那条 id（不截记录、不新建 id）。 */
  sameId: boolean;
}

export function decideResendGate(input: ResendGateInput): ResendGate {
  const { origin, mainInFlight, claim, status, superseded } = input;
  const sameIdOk = status === 'absent' || status === 'unanswered';
  /* 用户自己点的重跑：永远放行（它会先停掉正在跑的那一轮）；主进程那条见 supersededBy 让位 */
  if (origin === 'user-rerun') return { verdict: 'granted', sameId: false };
  if (origin === 'main-retry') {
    /*
      用户点了重跑 / 渲染层换了新 id 重跑：原来这一条已经被取代，主进程不再重发它。
      沿用原 id 发出的那一次（渲染层自动恢复、同 id 的重跑）本身就并进了这条链（promptsInFlight），它里面的自动重发照常。
    */
    if (superseded) return { verdict: 'held', sameId: true };
    return { verdict: 'granted', sameId: true };
  }
  /* renderer-recover */
  if (mainInFlight || claim?.origin === 'main-retry') return { verdict: 'main-owned', sameId: sameIdOk };
  /* 渲染层已经有一条路在重发它（另一次恢复 / 用户的重跑）：这一次让位 */
  if (claim) return { verdict: 'held', sameId: sameIdOk };
  if (status === 'answered') return { verdict: 'answered', sameId: false };
  /* 已经开始做过（出过字 / 跑过工具）：不自动重发 —— 不换 id、不截记录，用户自己点「重跑」 */
  if (status === 'started') return { verdict: 'started', sameId: false };
  return { verdict: 'granted', sameId: sameIdOk };
}

/** 每次重发打的那一行（发起方、原消息 id、新消息 id）。 */
export function resendLogLine(origin: ResendOrigin, sessionId: string, fromId: string | undefined, toId: string | undefined, extra?: string): string {
  return `[resend] origin=${origin} sessionId=${sessionId} from=${fromId || '-'} to=${toId || '-'}${extra ? ` ${extra}` : ''}`;
}
