/**
 * **发送路径的诊断日志**（第 7 轮，2026-12-09「远程会话断线、自动重连后，在输入框发的消息被直接吞掉」）。
 *
 * 那次从 12-08 09:20 到 12-09 07:04 主日志里一条 `[prompt] received` 都没有，可渲染层不记「按了发送 / 进了队列 / 发给主进程」，
 * 定位不到消息停在哪一步。现在渲染层的发送路径每一步经 IPC（`app:log-send`，只发不等）写一行主日志：
 *   `[send] step=<步骤> sid=<会话> mid=<消息 id> [qid=<排队条目>] [reason=<原因>] [via=enter|button|…] [chars=<字数>]`
 * 不记消息正文（只记字数）。纯模块，不 import electron —— 渲染层 import 同一份步骤名和格式。
 */

/** 发送路径上的步骤（顺序大致就是一条消息走的顺序） */
export const SEND_STEPS = [
  /** 按下 Enter / 发送按钮（输入框） */
  'submit',
  /** 判了走哪条路：queue / direct / steer / local，带原因（connecting / not-attached / disconnected / occupied:<busy> / compacting / startup …） */
  'route',
  /** 进了 KiroLex 队列（可见的排队卡片，落盘） */
  'enqueue',
  /** 排空：从队列取出准备发 */
  'dequeue',
  /** 挂执行器（排空 / 发送前没连着） */
  'attach',
  /** 调了 prompt IPC（acp:prompt） */
  'prompt-ipc',
  /** prompt IPC 回来了（这一轮结束 / 主进程接住了） */
  'prompt-done',
  /** prompt IPC 失败（带原因） */
  'prompt-failed',
  /** 没发出去、放回了队列（带原因） */
  'requeue',
  /** 窗口刷新 / 重启后，从「已交给主进程、还没确认」的账本里找回来、放回队列 */
  'outbox-recovered',
  /** 账本里那条主进程已经落盘了（transcript 里有），不用再发 */
  'outbox-on-disk',
  /** 发不出去、退回输入框（带原因，同时出提示） */
  'returned-to-input',
  /** 没发、也没进队列（带原因）—— 正常情况下不该出现；出现了说明还有一条静默丢失的路 */
  'dropped',
  /** 主进程：acp:prompt 到了（在任何等待 / 判断之前） */
  'ipc-received',
  /** 主进程：拒收（带原因，例如没连着） */
  'refused',
] as const;
export type SendStep = typeof SEND_STEPS[number];

export interface SendTraceEntry {
  step: SendStep | string;
  sessionId?: string | null;
  messageId?: string | null;
  queueId?: string | null;
  reason?: string | null;
  via?: string | null;
  chars?: number | null;
  /** `[rerun]` 那几行：旧一轮等了多久（毫秒） */
  afterMs?: number | null;
}

/** 一个字段的值：去掉换行 / 空白、截短（日志一行一条，不能被某个原因撑成几屏） */
function clean(v: unknown, max = 160): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function formatSendTrace(e: SendTraceEntry): string {
  const parts = [`step=${clean(e.step, 40) || '?'}`, `sid=${clean(e.sessionId, 80) || '-'}`, `mid=${clean(e.messageId, 80) || '-'}`];
  if (e.queueId) parts.push(`qid=${clean(e.queueId, 120)}`);
  if (e.reason) parts.push(`reason=${clean(e.reason)}`);
  if (e.via) parts.push(`via=${clean(e.via, 40)}`);
  if (typeof e.chars === 'number' && Number.isFinite(e.chars)) parts.push(`chars=${Math.max(0, Math.round(e.chars))}`);
  return parts.join(' ');
}

/**
 * **编辑重跑**（renderer/rerunWait.ts）的步骤走 `app:log-rerun`，主进程写成单独的 `[rerun]` 一行：
 *   `[rerun] <步骤> sid=<会话> mid=<新消息 id> [after=<N>ms] [reason=<原因>]`
 */
export function formatRerunTrace(e: SendTraceEntry): string {
  const parts = [clean(e.step, 40) || '?', `sid=${clean(e.sessionId, 80) || '-'}`, `mid=${clean(e.messageId, 80) || '-'}`];
  if (typeof e.afterMs === 'number' && Number.isFinite(e.afterMs)) parts.push(`after=${Math.max(0, Math.round(e.afterMs))}ms`);
  if (e.reason) parts.push(`reason=${clean(e.reason)}`);
  return parts.join(' ');
}

/** IPC 进来的东西不可信：只收认得的字段、只收字符串 / 数字 */
export function sanitizeSendTrace(raw: unknown): SendTraceEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const s = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : undefined);
  const step = s('step');
  if (!step) return null;
  return {
    step, sessionId: s('sessionId'), messageId: s('messageId'), queueId: s('queueId'), reason: s('reason'), via: s('via'),
    chars: typeof r.chars === 'number' ? r.chars : undefined,
    afterMs: typeof r.afterMs === 'number' ? r.afterMs : undefined,
  };
}
