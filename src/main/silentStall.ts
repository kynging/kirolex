/**
 * **模型静默卡住**（没有输出、没有在跑的工具、也没有报错）—— PURE 判据（主进程看门狗和渲染层都直接 import）。
 *
 * 实测（会话 s_1796268512263_7yy5ng「易宝安全事故」，2026-12-03，远程 kiro）：三次 local_bash 跑完之后，远端 kiro 会话记录里
 * 再没有任何 AssistantMessage，ACP 流完全静默，没有 stopReason 也没有错误。界面只显示「安静中」；621 秒后被判卡死、
 * 1 秒后自动重发同一个问题，同样的上下文又是 3 分钟零输出，最后用户手动停止，全程不知道发生了什么。
 * 同一段内容单独喂给 kiro 能正常答完，所以原因可能是后端扣住了输出（安全过滤没返回错误）、上下文过大，或后端的流断了没收尾 ——
 * 从客户端这边分不出来，所以这里不猜原因，只决定**给人看什么、要不要自动重发**：
 *
 *   · 一轮还在跑、没有打开的工具调用、安静超过提示门槛（index.ts 的 QUIET_NOTICE_MS）→ 聊天里显示提示卡（`notice`）；
 *   · 被看门狗判成卡死、这一轮什么都没产出（没出字、没跑过工具、没有打开的工具调用）→ **最多自动重发一次**（`auto-resend`）；
 *   · 自动重发的那一轮又这样静默卡住 → 不再重发，弹恢复卡（`recovery-card`）；
 *   · 有打开的工具调用、或者已经有产出 → 这里什么都不做（`none`）：前者是正当的忙，后者走原来的规则
 *     （已经有工具调用、已经出过文字的一轮不自动重发，见 promptRetry.ts / resendLedger.ts）。
 */

/** 「这一轮 N 分钟没有输出，已中断并自动重发一次」那条持久提示的 `noteGroup`。 */
export const SILENT_STALL_RESEND_GROUP = 'silent-stall:resent';
/** 「同一上下文连续两次无输出卡住」那张恢复卡的 `noteGroup`（画成 SafeguardCard，见 sessionRecovery.isRecoveryNoteGroup）。 */
export const SILENT_STALL_REPEAT_GROUP = 'silent-stall:repeated';

/** 静默卡住写下的提示（自动重发那条 / 恢复卡）—— 整份重写 transcript 时不许被丢（transcriptRewrite.ts）。 */
export function isSilentStallNoteGroup(group: unknown): boolean {
  const g = String(group ?? '');
  return g === SILENT_STALL_RESEND_GROUP || g === SILENT_STALL_REPEAT_GROUP;
}

export function isSilentStallRepeatGroup(group: unknown): boolean {
  return String(group ?? '') === SILENT_STALL_REPEAT_GROUP;
}

export type SilentStallAction = 'none' | 'notice' | 'auto-resend' | 'recovery-card';

export interface SilentStallInput {
  /** 这一轮已经安静了多少秒 */
  quietSeconds: number;
  /** 提示门槛（秒），index.ts 的 QUIET_NOTICE_MS / 1000 */
  noticeSeconds: number;
  /** 还开着的工具调用个数（开着但超过工具无进度上限的也算 —— 那是工具卡死，不是模型静默） */
  openTools: number;
  /** 这一轮出过字或者有记录下来的工具调用（看门狗的 `produced`） */
  produced: boolean;
  /** 这一轮跑过工具（`toolsThisTurn > 0`，包括没记进 fileChanges 的） */
  ranTools?: boolean;
  /** 看门狗已经判成卡死、正在中断 */
  wedged: boolean;
  /** 这一轮本身就是上一次静默卡住之后的自动重发（同一条用户消息） */
  isAutoResend: boolean;
  /** 自动重发开着（设置里没关、不是循环的一轮 / 侧栏改写那一轮）；默认 true */
  resendAllowed?: boolean;
}

export function silentStallAction(input: SilentStallInput): SilentStallAction {
  if ((input.openTools || 0) > 0) return 'none';
  if (!input.wedged) {
    return (input.quietSeconds || 0) >= (input.noticeSeconds || 0) ? 'notice' : 'none';
  }
  if (input.produced || input.ranTools) return 'none';
  if (input.isAutoResend) return 'recovery-card';
  return input.resendAllowed === false ? 'none' : 'auto-resend';
}

/** 「N 分 M 秒」里的两个数。 */
export function splitMinSec(seconds: number): { min: number; sec: number } {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  return { min: Math.floor(s / 60), sec: s % 60 };
}

/**
 * 提示卡显示的实时数字：主进程每次看门狗跳一下（30 秒）才推一次 `acp:turn-quiet`，卡片每秒自己往前走 ——
 * 安静的秒数加上收到以后过去的时间，距离自动中断的秒数减掉它（到 0 停住；`null` = 自动中断关了，原样）。
 */
export function liveStallClock(stall: { quietSeconds: number; interruptInSeconds: number | null }, elapsedMs: number): { quietSeconds: number; interruptInSeconds: number | null } {
  const e = Math.max(0, Math.floor((Number(elapsedMs) || 0) / 1000));
  return {
    quietSeconds: Math.max(0, Math.floor(stall.quietSeconds || 0)) + e,
    interruptInSeconds: stall.interruptInSeconds === null ? null : Math.max(0, Math.floor(stall.interruptInSeconds || 0) - e),
  };
}

/** 侧栏 review 的改写那一轮（显示文本「【改写」/ `[Revision` 开头）—— 同 renderer/turnRecovery.isReviseRequest，这一轮卡住不自动重发。 */
export function isRevisionPromptText(text: string | null | undefined): boolean {
  return /^(?:【改写|\[Revision(?: · [^\]\n]*)?\])/.test(String(text ?? '').trim());
}
