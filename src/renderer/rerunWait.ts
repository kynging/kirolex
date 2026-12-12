/**
 * **编辑消息后「重跑」：旧一轮还没真正停下就发新消息**（2026-12-12 实测，Claude 引擎、远程会话）。
 *
 * 原来重跑是 `cancel` → 截记录 → 马上发。`cancel` 只是发出取消请求，后端那一轮实测要 ~60 秒才真正结束；
 * 这期间主进程按「正忙」拒收，sendMessage 的失败分支又借用断线那条 renderer-recover（重连 → 再发），
 * 仍然被拒，最后只标「没发出去」—— 修改后的消息停在那里，界面上看不出来。
 *
 * 现在重跑（你点的，不是自动重发）这样走：
 *   1. 有正在跑的一轮 → 取消，**等主进程确认这一轮结束**（busy 不再报 turn / compacting），最多 `RERUN_WAIT_MS`；
 *      等待期间状态行显示「正在停止上一轮…」和已等的秒数；
 *   2. 等到了 → 截记录、发出；发的时候仍被「正忙」拒掉 → 进 KiroLex 队列（落盘），这一轮结束后自动发出；
 *   3. 等超时 → 同样进队列，不发。
 * 每一步写一行主日志 `[rerun] <步骤> sid=… mid=…`。纯模块：时钟 / 等待 / IPC 都由调用方注入，能直接单测。
 */

/** 等旧一轮结束的上限 */
export const RERUN_WAIT_MS = 90_000;
/** 多久问一次主进程「还忙不忙」（同时刷新状态行上的秒数） */
export const RERUN_POLL_MS = 1000;

export type RerunStep = 'cancel-sent' | 'waiting-old-turn' | 'old-turn-ended' | 'timeout' | 'sent' | 'queued';

/** 主进程的占用理由（`acp:get-busy-map`）里，哪些表示旧一轮还没结束 */
export function oldTurnStillRunning(reason: string | null | undefined): boolean {
  return reason === 'turn' || reason === 'compacting';
}

/**
 * 主进程拒收是不是因为「这一轮还在跑」（中英两版的文字都认：主进程按界面语言出错误文字，
 * IPC 传过来只剩 message，错误码 `SESSION_BUSY` 带不过来）。
 * 「等切换完成」（change to finish）不算：那是换模型 / agent，主进程自己会等。
 */
export function isBusyRejection(msg: string): boolean {
  const m = String(msg || '');
  if (/change to finish/i.test(m)) return false;
  return /active turn|context compaction|already in progress|still (busy|running)|仍在后端运行|当前这一轮|上下文压缩/i.test(m);
}

export interface WaitDeps {
  /** 问主进程这条会话现在的占用理由；问不到给 null（当作不忙：老版本主进程照旧直接发） */
  probe: () => Promise<string | null | undefined>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  pollMs?: number;
  /** 每问一次回调一次（已等的毫秒数）—— 调用方据此刷新「正在停止上一轮… N 秒」 */
  onTick?: (elapsedMs: number) => void;
  /** 从什么时候算起（默认现在）—— 重跑从发出取消那一刻算：主进程的 acp:cancel 自己就要等最多 10 秒才返回 */
  startedAt?: number;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 等主进程确认旧一轮结束。`ended=false` = 到上限还没结束。 */
export async function waitOldTurnEnd(deps: WaitDeps): Promise<{ ended: boolean; afterMs: number }> {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || realSleep;
  const timeoutMs = deps.timeoutMs ?? RERUN_WAIT_MS;
  const pollMs = deps.pollMs ?? RERUN_POLL_MS;
  const start = deps.startedAt ?? now();
  for (;;) {
    const elapsed = now() - start;
    let reason: string | null | undefined = null;
    try { reason = await deps.probe(); } catch { reason = null; }
    if (!oldTurnStillRunning(reason)) return { ended: true, afterMs: now() - start };
    if (elapsed >= timeoutMs) return { ended: false, afterMs: now() - start };
    deps.onTick?.(elapsed);
    await sleep(Math.min(pollMs, Math.max(1, timeoutMs - elapsed)));
  }
}

type RerunLog = (step: RerunStep, extra?: { afterMs?: number; reason?: string }) => void;

export interface StopWaitDeps extends WaitDeps {
  /** 有没有正在跑的一轮（渲染层 streaming，或主进程说原来那条正在跑） */
  oldTurnLive: boolean;
  /** 发出取消（不等它真正结束） */
  cancel: () => Promise<void>;
  /** 写一行 `[rerun]` 日志 */
  log: RerunLog;
}

/** 第一半：有正在跑的一轮就取消，并等主进程确认它结束。`ended=false` = 等超时（这时修改后的消息不发、进队列）。 */
export async function stopAndWaitOldTurn(deps: StopWaitDeps): Promise<{ ended: boolean }> {
  if (!deps.oldTurnLive) return { ended: true };
  const now = deps.now || Date.now;
  const startedAt = now();
  deps.log('cancel-sent');
  /* 状态行从按下那一刻就显示、秒数一直走（acp:cancel 自己要等一阵才返回）；等 cancel 返回再往下（它返回后才清掉旧一轮的流式标记） */
  const sleep = deps.sleep || realSleep;
  deps.onTick?.(0);
  let settled = false;
  const cancelled = Promise.resolve().then(() => deps.cancel()).catch(() => { /* 尽力而为：下面照样等主进程说结束了 */ }).finally(() => { settled = true; });
  while (!settled) {
    await Promise.race([cancelled, sleep(deps.pollMs ?? RERUN_POLL_MS)]);
    if (!settled) deps.onTick?.(now() - startedAt);
  }
  deps.log('waiting-old-turn', { afterMs: now() - startedAt });
  const r = await waitOldTurnEnd({ ...deps, startedAt });
  deps.log(r.ended ? 'old-turn-ended' : 'timeout', { afterMs: r.afterMs });
  return { ended: r.ended };
}

export interface DeliverDeps {
  /** 第一半的结果 */
  ended: boolean;
  /** 发出修改后的消息；主进程按「正忙」拒收时调 `onBusy`（不再走重连重发） */
  send: (onBusy: (why: string) => void) => Promise<void>;
  /** 放进 KiroLex 队列（落盘），旧一轮结束后由排空自动发出 */
  enqueue: (reason: 'timeout' | 'busy') => void | Promise<void>;
  log: RerunLog;
}

/** 第二半（截记录之后）：等到了就发，仍被「正忙」拒收 / 等超时就进队列。返回这条消息最后的去向。 */
export async function deliverRerun(deps: DeliverDeps): Promise<'sent' | 'queued'> {
  if (!deps.ended) {
    await deps.enqueue('timeout');
    deps.log('queued', { reason: 'timeout' });
    return 'queued';
  }
  let busy: string | null = null;
  await deps.send((why) => { busy = why || 'busy'; });
  if (busy !== null) {
    await deps.enqueue('busy');
    deps.log('queued', { reason: 'busy' });
    return 'queued';
  }
  deps.log('sent');
  return 'sent';
}

export interface RerunFlowDeps extends StopWaitDeps, Omit<DeliverDeps, 'ended'> {
  /** 截记录 / 分叉后端 / 截界面 —— 旧一轮结束（或等超时）之后才做 */
  prepare: () => Promise<void>;
}

/** 整条流程（见文件头）：useAcp 的 rerunFromMessage 就是按这个顺序调上面两半、中间截记录。 */
export async function rerunAfterOldTurn(deps: RerunFlowDeps): Promise<'sent' | 'queued'> {
  const { ended } = await stopAndWaitOldTurn(deps);
  await deps.prepare();
  return deliverRerun({ ...deps, ended });
}

/**
 * **等超时进队列的那张卡片**带着它要覆盖的那条（\`rerunOf\` = 原来那条用户消息的 id，随卡片落盘）。
 * 这一批真正发出去时才截：截之前后端已经空了（排空只在不忙时发），Claude / Codex 照原来的编辑重跑先分叉后端。
 * 卡片被取消 → 标记跟着没了；挪到别的卡片后面 → 别的卡片照常追加，轮到它才截；重启 → 跟着队列恢复。
 * 这一批里谁带着就按谁截（只会有一张：它封成单独一批，见 \`pickQueuedBatch\`）。
 */
export function queuedRerunTarget(batch: ReadonlyArray<{ rerunOf?: string }>): string | undefined {
  return batch.find((item) => typeof item.rerunOf === 'string' && item.rerunOf)?.rerunOf;
}

/**
 * 发那张卡片之前截到哪：原来那条在界面上还在 → 留下它之前的（\`retained\`，分叉后端要的 \`keepIds\` 也从这里来）；
 * 已经不在了（上一次发到一半截过了、或者被别的操作删掉了）→ null，不截、不分叉，照常发。
 */
export function planQueuedRerunCut<M extends { id: string }>(messages: readonly M[], targetId: string): { retained: M[] } | null {
  const ti = messages.findIndex((m) => m.id === targetId);
  return ti < 0 ? null : { retained: messages.slice(0, ti) };
}
