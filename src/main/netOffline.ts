/**
 * **本机连不上模型服务**（断网 / DNS 挂了 / 拿不到 token）—— PURE（`tests/netOffline.test.ts`）。
 *
 * 实测（2026-12-02，Mac 上的本机 kiro 会话「发票」）：08:50–08:56 整台机器断网，kiro-cli 的日志是
 * `Failed to refresh builder id access token: dispatch failure … ConnectError("dns error")`、`ConverseStreamError … NoToken`。
 * KiroLex 却把它当成了别的病：
 *   · 连着两次 `dispatch failure` → 「这段历史本身坏了」→ 换了新的后端会话（poisoned）；
 *   · 重建历史对 `dispatch failure` 先重试再对半拆块，16673 → 1991 字一路拆到 GAVE UP；
 *   · 重建中报的 `The model 'claude-opus-5.5' is not available` 被记到 deepseek-3.2 头上，连换三次模型。
 * 断网时这些全都没用：拆小、换会话、换模型都还是连不上。该做的是**等网络回来，再把那条消息发一次**。
 *
 * 所以这里把错误分成三类（`classifyBackendError`）：offline / model-unavailable / other（其他照旧走原来的判据）。
 */
import { tr } from './uiText.ts';

export type BackendErrorKind = 'offline' | 'model-unavailable' | 'other';

/** kiro-cli 只在真跑一轮时才报模型退役：「The model 'X' is not available. Please use '/model' …」。 */
export function isModelUnavailableText(text: string): boolean {
  const t = String(text || '');
  return /model\s+'[^']+'\s+is not available/i.test(t) || /use\s+'\/model'\s+to select a different model/i.test(t);
}

/** 报错里说的是**哪个**模型不可用（「The model 'claude-opus-5.5' is not available」→ claude-opus-5.5）；没写就 null。 */
export function modelNameInError(text: string): string | null {
  const m = /model\s+'([^']+)'\s+is not available/i.exec(String(text || ''));
  return m ? m[1] : null;
}

/**
 * 网络类错误：本机（跑 kiro-cli 的那台）连不上模型服务。只认明确的连接层特征 —— 笼统的 `Internal error` 不算。
 * `dispatch failure`（AWS SDK 连不上时给的）、`dns error`、`NoToken`（刷新 token 连不上）、`error sending request`、
 * `ConnectError`、连接被拒、连接 / 握手 / DNS 超时。
 */
export function isOfflineError(text: string): boolean {
  const t = String(text || '');
  return /dispatch failure/i.test(t)
    || /\bdns error\b/i.test(t)
    || /\bNoToken\b/.test(t)
    || /error sending request/i.test(t)
    || /\bConnectError\b/.test(t)
    || /connection refused|\bECONNREFUSED\b/i.test(t)
    || /\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b/.test(t)
    || /network is unreachable|failed to lookup address|name or service not known/i.test(t)
    || /operation timed out/i.test(t)
    || /\bconnect(ion)?\b[^.\n]{0,40}\b(timeout|timed out)\b/i.test(t)
    || /\b(timeout|timed out)\b[^.\n]{0,40}\b(connect\w*|handshake|tls|dns|sending request)\b/i.test(t);
}

/** 先认「模型不可用」（它有明确的模型名），再认网络；都不是 → other（保持原来的处理）。 */
export function classifyBackendError(text: string): BackendErrorKind {
  if (isModelUnavailableText(text)) return 'model-unavailable';
  if (isOfflineError(text)) return 'offline';
  return 'other';
}

/** 探测网络的退避：5s → 10s → 30s → 60s，之后一直 60s。 */
export const NET_BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;
export function netBackoffMs(n: number): number {
  const i = Math.max(0, Math.min(NET_BACKOFF_MS.length - 1, Math.floor(n)));
  return NET_BACKOFF_MS[i];
}

/**
 * 按退避探测，直到网络回来（`online`）或者被取消（你按了停止 / 执行器换了 / 会话没了，`cancelled`）。
 * 先等一段再探（刚报的错，立刻探多半还是不通）。`sleep` 要能被取消打断的话，由调用方在里面分小段查 `cancelled`。
 */
export async function waitUntilOnline(d: {
  probe: () => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  cancelled: () => boolean;
  /** 每次开始等之前（第 n 次，等 ms）—— 主进程据此更新界面上的「网络断开」那句。 */
  onWait?: (ms: number, n: number) => void;
}): Promise<'online' | 'cancelled'> {
  for (let n = 0; ; n++) {
    if (d.cancelled()) return 'cancelled';
    const ms = netBackoffMs(n);
    d.onWait?.(ms, n);
    await d.sleep(ms);
    if (d.cancelled()) return 'cancelled';
    let ok = false;
    try { ok = await d.probe(); } catch { ok = false; }
    if (d.cancelled()) return 'cancelled';
    if (ok) return 'online';
  }
}

/** 可被取消打断的 sleep：每 `step` 毫秒查一次 `cancelled`。 */
export function cancellableSleep(ms: number, cancelled: () => boolean, step = 250): Promise<void> {
  return new Promise((resolve) => {
    const until = Date.now() + ms;
    const tick = () => {
      if (cancelled() || Date.now() >= until) { resolve(); return; }
      setTimeout(tick, Math.min(step, Math.max(0, until - Date.now())));
    };
    tick();
  });
}

/**
 * **重建历史里换模型的候选** —— 和 attach（`connectWithModelFallback`）同一个口径：
 *   · 按回退顺序，去掉报错的那个和这一轮已经试过的；
 *   · 那台机器的模型清单问到了（非空）→ 只留清单里有的（空 = 这次没依据，不按清单筛）；
 *   · 本次运行里已证实跑不了的跳过。
 * 一个都不剩 → 空数组：调用方不换模型，按退避重试原模型并在会话里说一句。
 */
export function pickSwapCandidates(d: {
  order: readonly string[];
  failed: string;
  tried?: ReadonlySet<string>;
  listed?: readonly string[] | null;
  dead?: ReadonlySet<string>;
}): string[] {
  const listed = d.listed && d.listed.length ? new Set(d.listed) : null;
  return d.order
    .filter((m, i, arr) => !!m && arr.indexOf(m) === i)
    .filter((m) => m !== d.failed && !d.tried?.has(m))
    .filter((m) => !listed || listed.has(m))
    .filter((m) => !d.dead?.has(m));
}

/**
 * 「模型 X 不可用」时换不换模型：报错里点名的模型和这条会话记着的模型（`entry.profile.model`）对不上 →
 * 后端会话实际跑的不是我们以为的那个（实测：同一进程里 `session/new` 出来的会话用的是 agent 文件里写死的模型），
 * 这时**不换**模型（换了会把锅扣给一个好好的模型），而是把后端会话设回 profile 的模型再试（`realign`）。
 * 报错没点名 → 照旧按 profile 的模型换。
 */
export function modelSwapPlan(d: { errorModel: string | null | undefined; profileModel: string | null | undefined }): 'swap' | 'realign' {
  if (d.errorModel && d.profileModel && d.errorModel !== d.profileModel) return 'realign';
  return 'swap';
}

/** `failedModel` 用后端实际在用的模型：报错里点名的 > 后端会话报的 > profile 记着的。 */
export function actualFailedModel(d: { errorModel?: string | null; backendModel?: string | null; profileModel: string }): string {
  return d.errorModel || d.backendModel || d.profileModel;
}

/**
 * `session/new` 之后要不要显式设模型：后端会话报的当前模型（ACP `models.currentModelId`）和想要的一样就不设；
 * 不一样或者没报（kiro-cli 不一定给）→ 设成 `entry.profile.model`。
 */
export function needsModelAlign(d: { reported: string | null | undefined; wanted: string | null | undefined }): boolean {
  if (!d.wanted) return false;
  return d.reported !== d.wanted;
}

/** session/new 的返回里读出后端会话实际在用的模型（ACP `models.currentModelId`）；没有就 null。 */
export function reportedModelOf(newSessionResult: any): string | null {
  const id = newSessionResult?.models?.currentModelId;
  return typeof id === 'string' && id ? id : null;
}

/**
 * **重建历史没成之后，等着它的那条消息怎么办**（`sendPromptOnce` 里 `primeHistoryNow` 返回之后）：
 *   · 执行器在重建期间被换掉了（换模型 / 重连）→ 按新执行器**自动重发**（新执行器自己会重建），有次数上限；
 *   · 否则 / 用光了 → 照实报「没发出去」（渲染端把那条消息标成没发出去、给「重发」）。
 */
export function afterPrimeFailure(d: { executorReplaced: boolean; attempt: number; maxAttempts: number }): 'resend' | 'report-unsent' {
  return d.executorReplaced && d.attempt < d.maxAttempts ? 'resend' : 'report-unsent';
}

/** 网络断开那一刻，这一轮能不能等网络回来后自动重发：已经出过字 / 跑过工具的不重发（重复副作用，同 `planRetry`）。 */
export function offlineResendAllowed(d: { producedText: boolean; toolsRan: number; alreadyResent: boolean }): boolean {
  return !d.producedText && !(d.toolsRan > 0) && !d.alreadyResent;
}

/** 给人看的：会话上那句「网络断开，恢复后自动重发」。 */
export function offlineWaitText(nextCheckMs: number): string {
  return tr('📡 Network is down; KiroLex will resend this message automatically once it is back (next check in {s}s). Press Stop to cancel.', { s: Math.round(nextCheckMs / 1000) });
}
export function offlinePrimeText(nextCheckMs: number): string {
  return tr('📡 Network is down; rebuilding history resumes once it is back (next check in {s}s)', { s: Math.round(nextCheckMs / 1000) });
}
/** 没发出去（等网络时你按了停止 / 回来后重发一次又断了）—— 渲染端认这句（`isUnsentReport`），给「重发」。 */
export function offlineUnsentText(reason: 'stopped' | 'still-offline', err: string): string {
  return reason === 'stopped'
    ? tr('Network was down, so this message was not sent (you stopped waiting). Press Resend to send it again.')
    : tr('Network is still down, so this message was not sent ({err}). Press Resend once you are back online.', { err: err.slice(0, 120) });
}

/**
 * 主进程报回来的错误是不是「这条消息没发出去」：网络断开那两句、重建历史没完成那句（两种语言都认）。
 * 渲染端据此把那条消息标成没发出去、给「重发」，而不是插一个助手气泡就完了。
 */
export function isUnsentReport(text: unknown): boolean {
  const t = String(text ?? '');
  return /so this message was not sent/i.test(t)
    || /这条消息没发出/.test(t);
}

/** 日志行（scope `net`）。 */
export function netOfflineLine(sessionId: string, reason: string, where: string): string {
  return `[net] offline sessionId=${sessionId} where=${where} reason=${String(reason).replace(/\s+/g, ' ').slice(0, 200)}`;
}
export function netBackOnlineLine(sessionId: string, where: string, waitedMs: number): string {
  return `[net] back online sessionId=${sessionId} where=${where} after=${Math.round(waitedMs / 1000)}s`;
}

/**
 * **ACP 只报了笼统的 Internal error，真话在 kiro-cli 日志里**（`cliErrorContext`：这次失败前后 30 秒内 kiro-cli 记的最后一条错误）——
 * 「发票」那次 kiro-cli 日志里是 `dispatch failure … ConnectError("dns error")` / `NoToken`。ACP 自己能认出类别就用它的；
 * ACP 是笼统 Internal error（不是「已有一轮在跑」）而日志那条是网络错误 → offline。
 */
export function classifyWithCliLog(acpText: string, cliText?: string | null): BackendErrorKind {
  const k = classifyBackendError(acpText);
  if (k !== 'other') return k;
  const generic = /internal error/i.test(acpText) && !/prompt already in progress/i.test(acpText);
  if (generic && cliText && isOfflineError(cliText)) return 'offline';
  return 'other';
}

/**
 * **重建历史一块失败之后走哪条路**（index.ts primeHistoryPlanned 的 catch，`tests/netOffline.test.ts` 按真实顺序喂）：
 *   · 后端还在收尾（stillBusy）→ 记 busyWaits，交给 primeVerdict（它不因此拆块 / 放弃）；
 *   · 断网 → `net-wait`：等网络回来、同一块重发；**多少轮都不计入失败、不拆块、不放弃**；
 *   · 模型不可用 → `model`：对齐 / 换模型，换不了就按退避重试原模型（也不进 primeVerdict —— 块大小不是病因）；
 *   · 其他 → 失败次数 +1，交给 primeVerdict（原来的拆块 / 放弃规则）。
 */
export interface PrimeFailCounters { sameChunkFailures: number; busyWaits: number; offlineRounds: number; modelWaits: number }
export type PrimeFailRoute = 'net-wait' | 'model' | 'verdict';
export function notePrimeFailure(c: PrimeFailCounters, f: { stillBusy: boolean; kind: BackendErrorKind }): { counters: PrimeFailCounters; route: PrimeFailRoute } {
  if (f.stillBusy) return { counters: { ...c, busyWaits: c.busyWaits + 1 }, route: 'verdict' };
  if (f.kind === 'offline') return { counters: { ...c, offlineRounds: c.offlineRounds + 1 }, route: 'net-wait' };
  if (f.kind === 'model-unavailable') return { counters: { ...c, modelWaits: c.modelWaits + 1 }, route: 'model' };
  return { counters: { ...c, sameChunkFailures: c.sameChunkFailures + 1 }, route: 'verdict' };
}
/** 一块发成功了：计数清零。 */
export function primeChunkOk(): PrimeFailCounters {
  return { sameChunkFailures: 0, busyWaits: 0, offlineRounds: 0, modelWaits: 0 };
}
/**
 * 网络探测说通了、这一块却还是报网络错（探测的端点通、模型服务不通）：除了等探测，再按退避多等一会儿再发 ——
 * 第 1 轮不额外等，之后 5s → 10s → 30s → 60s 封顶。不设上限：一直当断网等，不转成普通失败。
 */
export function offlineRetryDelayMs(offlineRounds: number): number {
  return offlineRounds <= 1 ? 0 : netBackoffMs(offlineRounds - 2);
}
/** 模型不可用、又没换成：按退避重试原模型，5s → 10s → 30s → 60s 封顶。 */
export function modelRetryDelayMs(modelWaits: number): number {
  return netBackoffMs(Math.max(0, modelWaits - 1));
}

/**
 * **重建历史返回之后，等着它的那条消息怎么走**（index.ts sendPromptOnce 里 primeHistoryNow 之后）：
 *   · `netStopped`：重建在**等网络**时你按了停止 → 这次发送到此为止，报「没发出去」（界面给「重发」），**不发**这条；
 *     这和「放弃重建、不带历史接着发」（primeAbandoned，重建本身在跑时按停止）是两件事；
 *   · 重建期间执行器被换掉（换模型）→ 按新执行器重走（有上限）；
 *   · 放弃了重建 → 不带历史接着发（原来的语义）；
 *   · 重建没成 → 报「没发出去」；成了 / 不需要 → 照常发。
 */
export type PostPrimeAction = 'proceed' | 'proceed-without-history' | 'resend-on-new-executor' | 'unsent-net-stopped' | 'report-unsent';
export function postPrimeAction(d: {
  ok: boolean; skipped?: boolean; queued?: boolean; netStopped?: boolean;
  abandoned: boolean; executorReplaced: boolean; resendsUsed: number; maxResends: number;
}): PostPrimeAction {
  if (d.netStopped) return 'unsent-net-stopped';
  const failed = !d.ok && !d.skipped && !d.queued;
  if (failed && afterPrimeFailure({ executorReplaced: d.executorReplaced, attempt: d.resendsUsed, maxAttempts: d.maxResends }) === 'resend') return 'resend-on-new-executor';
  if (d.abandoned) return 'proceed-without-history';
  if (!d.ok && !d.skipped) return 'report-unsent';
  return 'proceed';
}

/**
 * **停止按在哪儿**（index.ts acp:cancel 的前几道）：发送那一层在等网络 → 停等网络；重建在等网络 → 停**这次**重建的等网络
 * （不当成放弃重建：病在网络，不在历史）；重建本身在跑 → 放弃重建（原来的语义）。其他 → 原来的处理。
 */
export type StopRoute = 'stop-net-wait' | 'stop-prime-net-wait' | 'abandon-prime' | 'other';
export function stopRoute(d: { promptNetWaiting: boolean; priming: boolean; primeNetWaiting: boolean }): StopRoute {
  if (d.promptNetWaiting) return 'stop-net-wait';
  if (d.priming && d.primeNetWaiting) return 'stop-prime-net-wait';
  if (d.priming) return 'abandon-prime';
  return 'other';
}


/**
 * **发消息时「模型不可用」怎么走**（index.ts sendPromptOnce 内层 catch）：报错点名的模型和 profile 对不上 → `realign`
 * （把后端会话设回 profile 的模型再发；**不换模型、不计换模型次数**），对齐过两次还对不上 → `report`（照实报，仍不换）；
 * 对得上 / 没点名 → `swap`（按回退链换，这时才计一次换模型）。不是模型不可用 → `not-model`（空响应等其他路）。
 */
export type PromptModelStep = 'not-model' | 'realign' | 'report' | 'swap';
export function promptModelStep(d: { kind: BackendErrorKind; errorModel: string | null | undefined; profileModel: string; realigns: number; maxRealigns: number }): PromptModelStep {
  if (d.kind !== 'model-unavailable') return 'not-model';
  if (modelSwapPlan({ errorModel: d.errorModel, profileModel: d.profileModel }) === 'realign') return d.realigns < d.maxRealigns ? 'realign' : 'report';
  return 'swap';
}
