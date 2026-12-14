/**
 * **备份同步的整轮看门狗** ——「备份定时同步网络断开 / 睡眠唤醒后卡死不再跑」（2026-11-26，Mac）。
 *
 * 实测：唤醒后某一轮占住了 syncRunning，卡在一个永远不返回的 await 上，finally 一直不执行；
 * 之后每次定时触发都在入口静默返回，日志里什么都没有，跨电脑同步的会话 2.5 小时拉不下来。
 * 真因（S3 响应收到一半连接被断开，Promise 永远不结束）修在 s3Client.ts；这里是兜底：
 *
 *   · 一轮在同一个阶段停留超过上限（没有进展）就放弃：记 warn（带卡在哪个阶段）、放掉锁，下一轮照常跑。
 *     按「没有进展」而不是整轮总时长算：第一次同步 / 网慢时一轮传几百个文件可以超过上限，每传完一个就是进展 ——
 *     按总时长放弃的话这一轮的状态表不写，下一轮又从头传，永远传不完；
 *     真卡住（一个 await 不返回）时阶段不会再变，照样到点放弃；
 *   · 被放弃那一轮晚到的结果不能再写 state / catalog —— 每一轮有轮次号，`check()` 不是当前这一轮就抛 `RoundAbandoned`；
 *   · 锁只由 `run()` 放，而且只放一次：被放弃那一轮晚到的 finally 碰不到新一轮的锁；
 *   · 上一轮还在跑时再触发：记日志（带上一轮开始时间和当前阶段），不静默；
 *   · Mac 睡眠时单调时钟不走，定时器会晚到 —— 另按墙上时间判（`reclaimIfStale`，唤醒时 / 再触发时调）。
 *
 * 2026-12-14（Mac，main-20261213-225614.log）：整轮同步正常结束之后，9 个多小时每 5 分钟一条「跳过这一次同步（定时）：
 * 上一次备份操作还在跑」、一次备份都没跑 —— 占着 syncLock 的是**单项同步**（定时任务 / 后台任务 / 外观），它们原来经
 * lockThenResolve 拿锁、不在看门狗里，取凭证或 S3 请求不返回时锁永远不放、也没有日志。现在**所有占 syncLock 的路径**都走 `run`
 * （单项同步经 `runSyncItem`）：开始 / 结束日志带操作名（`trace`）；每次可以给自己的上限（单项 10 分钟）；
 * 同一个操作连续被放弃两次 → `stuck()`，界面显示「备份卡住：<操作> 已 N 分钟」、可点重试（`abandonCurrent`）。
 */

import type { RunLock } from './awsProfileCreds.ts';
import type { S3Creds } from './s3Client.ts';

/** 被看门狗放弃的那一轮晚到时 `check()` 抛这个 —— 调用方别把它当成同步失败。 */
export class RoundAbandoned extends Error {
  constructor(id: number) { super(`sync round #${id} was abandoned by the watchdog`); }
}

export interface SyncRound {
  readonly id: number;
  readonly reason: string;
  /** 这是哪个操作（日志 / 卡住状态用：整轮同步 / 定时任务同步 / 后台任务同步 / 外观同步）。 */
  readonly op: string;
  readonly startedAt: number;
  /** 现在在做什么（日志用：卡住时说卡在哪）。也算一次进展：看门狗从这一刻重新计时。 */
  stage(name: string): void;
  readonly currentStage: string;
  /**
   * 阶段没变、但真有数据在流动（上传分块交给系统 / 下载收到一块，见 s3Client 的 `creds.progress`）：也算进展，看门狗重新计时 ——
   * 慢网下一个大文件正常地传超过上限时不能被当成卡住。按 `limitMs / 10`（最多 1 秒）节流，不每块都重排定时器。
   */
  progress(): void;
  /** 被看门狗放弃了。 */
  readonly abandoned: boolean;
  /** 这一轮被放弃了就抛 `RoundAbandoned` —— 每次写 state / catalog / 本机文件之前调。 */
  check(): void;
}

type Level = 'info' | 'warn';

/** 每次 `run` 可选：操作名（缺省 = reason）、这一次自己的上限、锁被占着时不打「跳过」（单项同步自己稍后再试，不刷屏）。 */
export interface RunOpts { op?: string; limitMs?: number; quietSkip?: boolean }

/** 界面上的「备份卡住：<操作> 已 N 分钟」。 */
export interface StuckInfo { op: string; count: number; since: number; minutes: number }

export class SyncRounds {
  private nextId = 1;
  private cur: { round: SyncRound; abandon: (why?: string) => void; progressAt: number; limitMs: number } | null = null;
  private readonly limitMs: number;
  private readonly log: (level: Level, msg: string) => void;
  private readonly trace: (msg: string) => void;
  private readonly now: () => number;
  private readonly onStuckChange: () => void;
  /** 每个操作连续被放弃了几次、从哪一次开始的（正常跑完 / 正常出错一次就清掉）。 */
  private readonly streaks = new Map<string, { count: number; since: number }>();

  constructor(opts: {
    limitMs: number; log: (level: Level, msg: string) => void; now?: () => number;
    /** 每次占锁 / 放锁一行（带操作名、轮次号、用时）。 */
    trace?: (msg: string) => void;
    /** `stuck()` 变了（界面刷新备份状态）。 */
    onStuckChange?: () => void;
  }) {
    this.limitMs = opts.limitMs;
    this.log = opts.log;
    this.trace = opts.trace || (() => {});
    this.now = opts.now || Date.now;
    this.onStuckChange = opts.onStuckChange || (() => {});
  }

  /** 正在跑的那一轮（没有 → null）。 */
  get current(): SyncRound | null { return this.cur?.round ?? null; }

  /**
   * 占锁跑一轮：锁被占着 → 记日志、返回 null；跑完 / 抛错 / 超过上限没有进展被放弃都放锁。
   * 被放弃时返回 `onAbandoned()` 的结果，body 还在后台跑，但它之后的 `round.check()` 都会抛。
   */
  async run<T>(lock: RunLock, reason: string, body: (round: SyncRound) => Promise<T>, onAbandoned: (round: SyncRound) => T, opts: RunOpts = {}): Promise<T | null> {
    if (lock.held) {
      if (opts.quietSkip) { this.reclaimIfStale(); return null; }
      return this.noteSkipped(reason, null);
    }
    lock.held = true;
    const id = this.nextId++;
    const op = opts.op || reason;
    const limitMs = opts.limitMs ?? this.limitMs;
    const startedAt = this.now();
    this.trace(`同步锁：第 ${id} 轮「${op}」开始（${reason}）`);
    let stageName = '开始';
    let abandoned = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let arm: () => void = () => {};
    const round: SyncRound = {
      id, reason, op, startedAt,
      stage: (name) => { stageName = name; if (this.cur?.round === round) this.cur.progressAt = this.now(); arm(); },
      get currentStage() { return stageName; },
      progress: () => {
        const c = this.cur;
        if (abandoned || c?.round !== round) return;   // 被放弃之后的进展不让这一轮复活
        const t = this.now();
        if (t - c.progressAt < Math.min(1000, c.limitMs / 10)) return;
        c.progressAt = t;
        arm();
      },
      get abandoned() { return abandoned; },
      check: () => { if (abandoned) throw new RoundAbandoned(id); },
    };
    const gaveUp = new Promise<{ abandoned: true }>((resolve) => {
      const abandon = (why?: string): void => {
        if (abandoned || this.cur?.round !== round) return;
        const progressAt = this.cur?.progressAt ?? startedAt;
        abandoned = true;
        this.cur = null;
        const mins = (ms: number): string => (ms / 60_000).toFixed(1);
        this.log('warn', `同步看门狗：第 ${id} 轮「${op}」（${reason}，${new Date(startedAt).toISOString()} 开始，已经 ${mins(this.now() - startedAt)} 分钟）`
          + `卡在「${stageName}」${mins(this.now() - progressAt)} 分钟没有进展${why ? `（${why}）` : ''} —— 放弃这一次、放掉锁，下一轮照常跑；这一次晚到的结果不再写状态表 / catalog / 本机文件`);
        const prev = this.streaks.get(op);
        this.streaks.set(op, { count: (prev?.count ?? 0) + 1, since: prev?.since ?? startedAt });
        this.onStuckChange();
        resolve({ abandoned: true });
      };
      this.cur = { round, abandon, progressAt: startedAt, limitMs };
      arm = () => { if (timer) clearTimeout(timer); if (!abandoned) timer = setTimeout(abandon, limitMs); };
      arm();
    });
    try {
      const work = body(round).then((value) => ({ value }));
      work.catch(() => { /* 被放弃之后才抛的错没人等：吞掉，免得 unhandled rejection */ });
      let r: { value: T } | { abandoned: true };
      try {
        r = await Promise.race([work, gaveUp]);
      } catch (err) {
        this.finished(op, id, startedAt, '出错');
        throw err;
      }
      if ('abandoned' in r) return onAbandoned(round);
      this.finished(op, id, startedAt, '结束');
      return r.value;
    } finally {
      if (timer) clearTimeout(timer);
      if (this.cur?.round === round) this.cur = null;
      lock.held = false;
    }
  }

  /** 正常跑完 / 正常出错（不是被放弃）：放锁那一行日志；这个操作不再算卡住。 */
  private finished(op: string, id: number, startedAt: number, how: string): void {
    this.trace(`同步锁：第 ${id} 轮「${op}」${how}，放锁（用时 ${((this.now() - startedAt) / 1000).toFixed(1)} 秒）`);
    if (this.streaks.delete(op)) this.onStuckChange();
  }

  /** 定时 / 手动触发时锁被占着：记一条日志，写清谁占着、占了多久（不静默）；按墙上时间已经超时的顺手放弃掉。原样返回 `result`（调用方直接 return 它）。 */
  noteSkipped<R>(reason: string, result: R): R {
    const r = this.current;
    if (!r) {
      /* 所有占 syncLock 的路径都经 run —— 走到这里说明锁被看门狗管不到的地方占着，照样说出来 */
      this.log('warn', `跳过这一次同步（${reason}）：上一次备份操作还在跑，但不是看门狗管着的操作（占锁者不明）`);
      return result;
    }
    const mins = (ms: number): string => (ms / 60_000).toFixed(1);
    const progressAt = this.cur?.progressAt ?? r.startedAt;
    this.log('info', `跳过这一次同步（${reason}）：上一次还在跑 —— 同步锁被第 ${r.id} 轮「${r.op}」（${r.reason}）占着，${new Date(r.startedAt).toISOString()} 开始、`
      + `已占 ${mins(this.now() - r.startedAt)} 分钟，现在在「${r.currentStage}」（${mins(this.now() - progressAt)} 分钟没有进展）`);
    this.reclaimIfStale();
    return result;
  }

  /** 同一个操作连续被放弃两次以上 → 界面显示「备份卡住：<操作> 已 N 分钟」。N 从这串里第一次卡住那一轮开始算。 */
  stuck(): StuckInfo | null {
    let best: StuckInfo | null = null;
    for (const [op, s] of this.streaks) {
      if (s.count < 2) continue;
      if (!best || s.since < best.since) best = { op, count: s.count, since: s.since, minutes: Math.floor((this.now() - s.since) / 60_000) };
    }
    return best;
  }

  /** 界面上点「重试」：正在卡着的那一次立刻放弃、放锁（之后的结果照样丢掉），重试能马上开始。没有在跑的 → false。 */
  abandonCurrent(why: string): boolean {
    const c = this.cur;
    if (!c) return false;
    c.abandon(why);
    return true;
  }

  /**
   * 按**墙上时间**判：当前这一轮上一次进展到现在超过上限 → 立刻放弃。Mac 睡眠期间单调时钟不走，
   * 看门狗的定时器要醒着再过满上限才到 —— 唤醒时 / 被跳过时调一下，不必干等。
   */
  reclaimIfStale(): boolean {
    const c = this.cur;
    if (!c || this.now() - c.progressAt < c.limitMs) return false;
    c.abandon();
    return true;
  }
}

/** 到点按 `onTimeout()` 的结果返回；晚到的结果 / 错误不再管（取凭证的超时用）。 */
export function withDeadline<T>(p: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout()), ms); });
  p.catch(() => { /* 到点之后才抛的错没人等 */ });
  return Promise.race([p, late]).finally(() => { if (timer) clearTimeout(timer); });
}

/**
 * **单项同步**（定时任务 / 后台任务 / 外观）：和整轮同步共用一把锁、同一套看门狗。
 * 占锁 → 取凭证（`resolveCreds`，调用方自己带超时）→ 跑这一项；交给子流程的凭证挂 `live` / `progress`
 * （和整轮一样：被放弃之后 S3 请求发不出去、晚到的结果拿不到）。锁被占着 → 'busy'（不打跳过日志，调用方稍后再试）。
 */
export async function runSyncItem<C extends { prefix?: string }>(
  rounds: SyncRounds, lock: RunLock, op: string,
  deps: { resolveCreds: () => Promise<{ creds?: S3Creds; problem?: string; cfg: C }>; limitMs: number },
  body: (creds: S3Creds, cfg: C) => Promise<unknown>,
): Promise<'ok' | 'busy' | 'abandoned' | 'problem'> {
  const r = await rounds.run(lock, op, async (round): Promise<'ok' | 'problem'> => {
    round.stage('取凭证');
    const resolved = await deps.resolveCreds();
    round.check();
    if (resolved.problem || !resolved.creds) return 'problem';
    round.stage(op);
    await body({ ...resolved.creds, live: () => round.check(), progress: () => round.progress() }, resolved.cfg);
    round.check();
    return 'ok';
  }, () => 'abandoned' as const, { op, limitMs: deps.limitMs, quietSkip: true });
  return r ?? 'busy';
}
