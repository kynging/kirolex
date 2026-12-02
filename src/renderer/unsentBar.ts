/**
 * **「没发出去 + 重发」和「上一轮被打断」两条底栏谁显示**（PURE，`tests/unsentBar.test.ts`）。
 *
 * 断网时按停止（主进程返回 `stoppedNetWait`）不是「打断了一轮」：那一轮根本没发出去。原来 cancelStream 照样 markTurnInterrupted，
 * 中断条（「原文已放回输入框，Enter 覆盖重跑」）压住了「没发出去」那条，「重发」按钮就看不到了。
 */

/** 停止之后要不要按「打断了一轮」处理（放回输入框、标中断）：放弃等压缩 / 停了等网络都不算。 */
export function cancelMarksInterrupted(res: { stoppedCompact?: boolean; stoppedNetWait?: boolean } | null | undefined): boolean {
  return !(res?.stoppedCompact || res?.stoppedNetWait);
}

export type BottomBar = 'unsent' | 'rerun' | 'interrupted' | null;
/** 聊天区底部那条：在流式时都不显示；「没发出去」优先（它带「重发」按钮）；其次被打断；再次别处来的那条被停（重跑）。 */
export function bottomBarFor(d: { streaming: boolean; turnInterrupted: boolean; rerunOffer: boolean; unsent: boolean }): BottomBar {
  if (d.streaming) return null;
  if (d.rerunOffer && d.unsent) return 'unsent';
  if (d.turnInterrupted) return 'interrupted';
  if (d.rerunOffer) return 'rerun';
  return null;
}
