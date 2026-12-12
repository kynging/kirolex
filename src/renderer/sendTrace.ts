/**
 * 渲染层发送路径的每一步写主日志（格式和步骤名在 main/sendLog.ts）。只发不等、出错不管 —— 诊断不许影响发送本身。
 */
import type { SendStep, SendTraceEntry } from '../main/sendLog.ts';

export function traceSend(step: SendStep, fields: Omit<SendTraceEntry, 'step'> = {}): void {
  try {
    (window as any).kiroApi?.logSend?.({ step, ...fields });
  } catch { /* 诊断失败不影响发送 */ }
}

/** 编辑重跑的每一步（renderer/rerunWait.ts）：主进程写成 `[rerun] <步骤> sid=… mid=…` */
export function traceRerun(step: string, fields: Omit<SendTraceEntry, 'step'> = {}): void {
  try {
    (window as any).kiroApi?.logRerun?.({ step, ...fields });
  } catch { /* 诊断失败不影响发送 */ }
}

/**
 * 忙时 Enter（插话 / 交给适配器 / 进 KiroLex 队列）那条路的消息 id 交接：输入框在调 `onSteer` 之前记下「这条会话下一次插话是哪个 id」，
 * App 的 handleSteerMessage 一开头（同步）取走 —— 诊断日志里按键那一行和后面插话 / 排队的那几行就对得上（不改 onSteer 的参数，也不改插话的判定）。
 */
/** 忙时 Enter 改成「作为新消息发」时，输入框那条的消息 id 交给 sendNowOrNext（App 里那两处调用的参数不动） */
const sendNowIds = new Map<string, string>();
export function noteSendNowId(sessionId: string, messageId: string): void { sendNowIds.set(sessionId, messageId); }
export function takeSendNowId(sessionId: string): string | undefined {
  const v = sendNowIds.get(sessionId);
  sendNowIds.delete(sessionId);
  return v;
}
const steerSubmits = new Map<string, string>();
export function noteSteerSubmit(sessionId: string | null | undefined, messageId: string): void {
  if (sessionId) steerSubmits.set(sessionId, messageId);
}
export function takeSteerSubmit(sessionId: string | null | undefined): string | undefined {
  if (!sessionId) return undefined;
  const v = steerSubmits.get(sessionId);
  steerSubmits.delete(sessionId);
  return v;
}
