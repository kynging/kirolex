/**
 * **EC2 Instance Connect 推临时公钥：全进程一份** ——「远程会话重连被限流当成连不上」（2026-12-17 Mac 实测）。
 *
 * 重启后 6 条远程会话同时重连同一台 SSM 机器：预检、ssh 的 ProxyCommand、隧道各推各的，
 * 1 秒内 SendSSHPublicKey 被调了好几次，撞上 `ThrottlingException … Server is busy!`，
 * 预检把这台机器判成「连不上」还进了 20 秒熔断 —— 其实几十秒后就好了。
 *
 * 现在：
 *   · **一台机器（tunnelKey + 登录用户 + 私钥）只有一个在飞**：并发的调用都等同一个推送；
 *     推成功后 `freshMs`（45 秒，推送管 60 秒）内直接复用，不重推。ProxyCommand 也问这里（`fresh`），新鲜就不再推。
 *   · **限流不是失败**：认出 ThrottlingException / TooManyRequests / "Server is busy" 就按指数退避加抖动重试
 *     （2、4、8、16 秒，总共不超过 60 秒），每次重试报给 `onThrottle`（会话显示「连接中（AWS 限流，第 N 次重试）」）。
 *   · 重试用完才抛 `EicThrottledError`（`throttled: true`）：调用方别把它记进「连不上」熔断，文案也不建议改私钥。
 *   · 别的错误（AccessDenied 之类）原样立即抛，不重试 —— 判定和文案归原来那几处（`ssmKeyPushFailure`）。
 *
 * 不依赖 sshProxy / ssmTunnel（那两边都要用它）：怎么推、按什么归一由调用方注入。
 */

import { tr } from './uiText.ts';

/** AWS 限流（SendSSHPublicKey 最常见）。 */
export function isEicThrottle(err: unknown): boolean {
  const s = String((err as any)?.message ?? err ?? '');
  return /ThrottlingException|TooManyRequests|Server is busy|Rate exceeded/i.test(s);
}

/** 限流后第 1、2、3… 次重试前等多久（毫秒，抖动前）。 */
export const EIC_THROTTLE_DELAYS_MS = [2_000, 4_000, 8_000, 16_000];
/** 限流重试一共最多花多久（从第一次推开始算，含每次请求本身的耗时和退避等待）。 */
export const EIC_THROTTLE_BUDGET_MS = 60_000;
/** 推送当作新鲜的时长：推送管 60 秒，留 15 秒给 ssh 握手。 */
export const EIC_PUSH_FRESH_MS = 45_000;

/** 限流重试用完了。`throttled` 让调用方认出来：不进熔断、不建议改私钥。 */
export class EicThrottledError extends Error {
  throttled = true;
  attempts: number;
  constructor(message: string, attempts: number) {
    super(message);
    this.attempts = attempts;
  }
}

export function isEicThrottledError(err: unknown): err is EicThrottledError {
  return !!err && (err as any).throttled === true;
}

/**
 * attach 失败要不要在会话上说「AWS 暂时限流，稍后自动再试」：限流重试用完（`EicThrottledError`，或预检带出来的 `throttled: true`）
 * 返回那句话（加 ⚠️），别的失败返回 null（照原来的路走：标红、登录提示……）。
 */
export function throttleNoticeFor(err: unknown): string | null {
  if (!err) return null;
  const msg = String((err as any).message || '').trim();
  /* 中途被别处包了一层、丢了 `throttled` 标记的：按那句话本身认 */
  if ((err as any).throttled !== true && !/AWS 暂时限流|AWS is temporarily throttling/.test(msg)) return null;
  return msg ? `⚠️ ${msg}` : null;
}

/** 限流重试用完后给人看的话。 */
export function eicThrottledMessage(host: string): string {
  return tr('AWS is temporarily throttling requests ({host}: EC2 Instance Connect); KiroLex will retry automatically in a moment.', { host });
}

export interface EicPushDeps<T> {
  /** 推一次（`aws ec2-instance-connect send-ssh-public-key`）；失败就抛（message 里带 aws 的 stderr）。 */
  pushKey: (target: T, opts?: { timeoutMs?: number }) => Promise<void>;
  /** 按什么归一：tunnelKey + 登录用户 + 私钥。 */
  idOf: (target: T) => string;
  log: (level: 'info' | 'warn', message: string) => void;
  /** 日志 / 文案里的机器名。 */
  label?: (target: T) => string;
  now?: () => number;
  freshMs?: number;
  delaysMs?: number[];
  budgetMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 0..1，抖动用。 */
  random?: () => number;
  /** 撞上限流、要等 `waitMs` 再试第 `attempt` 次（共 `total` 次）。 */
  onThrottle?: (target: T, info: { attempt: number; total: number; waitMs: number }) => void;
}

/** 重试那次请求到了预算还没回来。 */
class BudgetCut extends Error {}

export class EicPushes<T> {
  private deps: EicPushDeps<T>;
  private pushedAt = new Map<string, number>();
  private pushing = new Map<string, Promise<void>>();

  constructor(deps: EicPushDeps<T>) {
    this.deps = deps;
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  /** 这台机器 `freshMs` 内推成功过（同步；ProxyCommand 据此决定还推不推）。 */
  fresh(t: T): boolean {
    let id: string;
    try { id = this.deps.idOf(t); } catch { return false; }
    const at = this.pushedAt.get(id);
    return at !== undefined && this.now() - at < (this.deps.freshMs ?? EIC_PUSH_FRESH_MS);
  }

  /** 正在推（含限流等待）吗。 */
  inFlight(t: T): boolean {
    try { return this.pushing.has(this.deps.idOf(t)); } catch { return false; }
  }

  /** 推一次（新鲜就不推；有一个在飞就等它）。 */
  push(t: T): Promise<void> {
    let id: string;
    /* 归一要读临时密钥（Windows 上可能还在备）：读不到按失败返回，不同步抛 */
    try { id = this.deps.idOf(t); } catch (err) { return Promise.reject(err); }
    if (this.fresh(t)) return Promise.resolve();
    const pending = this.pushing.get(id);
    if (pending) return pending;
    const p = this.run(t).then(() => { this.pushedAt.set(id, this.now()); }).finally(() => { this.pushing.delete(id); });
    this.pushing.set(id, p);
    return p;
  }

  /** 推一次；给了 `timeoutMs` 就把它交给 pushKey（真的那个到点杀掉 aws），这边也到点不再等（抛 `BudgetCut`）。 */
  private attempt(t: T, timeoutMs?: number): Promise<void> {
    if (timeoutMs === undefined) return this.deps.pushKey(t);
    if (timeoutMs <= 0) return Promise.reject(new BudgetCut());
    const p = this.deps.pushKey(t, { timeoutMs });
    let timer: NodeJS.Timeout | undefined;
    const cut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BudgetCut()), timeoutMs);
      timer.unref?.();
    });
    /* 到点之后那次请求自己再失败，别成了没人接的 rejection */
    p.catch(() => undefined);
    return Promise.race([p, cut]).finally(() => clearTimeout(timer));
  }

  private async run(t: T): Promise<void> {
    const delays = this.deps.delaysMs ?? EIC_THROTTLE_DELAYS_MS;
    const budget = this.deps.budgetMs ?? EIC_THROTTLE_BUDGET_MS;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const random = this.deps.random ?? Math.random;
    const host = this.deps.label ? this.deps.label(t) : this.deps.idOf(t);
    /* 预算按实际经过的时间算：请求本身（aws 自己还会重试几次、单次最多 30 秒）也算在里面 */
    const start = this.now();
    const giveUp = (i: number, why: string): EicThrottledError => {
      this.deps.log('warn', `eic throttled ${host}: 重试 ${i} 次后仍被限流，放弃这一次（${why.slice(0, 200)}）`);
      return new EicThrottledError(eicThrottledMessage(host), i + 1);
    };
    for (let i = 0; ; i++) {
      try {
        /* 重试那几次：在途请求最多给到预算剩下的时间，到点就算这次没推上（还是限流），不让它把 60 秒撑破 */
        await this.attempt(t, i === 0 ? undefined : budget - (this.now() - start));
        if (i > 0) this.deps.log('info', `eic ${host}: 限流后第 ${i} 次重试推公钥成功`);
        return;
      } catch (err: any) {
        if (err instanceof BudgetCut) throw giveUp(i - 1, `第 ${i} 次重试到了 ${budget}ms 预算还没回来`);
        if (!isEicThrottle(err)) throw err;
        /* 抖动 ±20%：几台电脑 / 几个进程同时撞上时别又齐步走 */
        const wait = i < delays.length ? Math.round(delays[i] * (0.8 + 0.4 * random())) : -1;
        const elapsed = this.now() - start;
        /* 等完之后得还剩时间发下一次请求，否则不再试 */
        if (wait < 0 || elapsed + wait >= budget) throw giveUp(i, String(err?.message || err));
        this.deps.log('info', `eic throttled ${host}: retry ${i + 1}/${delays.length} in ${wait}ms`);
        try { this.deps.onThrottle?.(t, { attempt: i + 1, total: delays.length, waitMs: wait }); } catch { /* 提示失败不挡推送 */ }
        await sleep(wait);
      }
    }
  }
}
