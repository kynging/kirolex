/**
 * 输入框上方「⚠ N 个 MCP 不可用」徽标挂不挂（ChatArea `McpUnavailableBadge`）。纯逻辑，测试直接调。
 *
 *   · 有等你确认的 MCP（`toConfirm > 0`）：只要这条会话里没有一张**看得见的**「没带上的 MCP」提示卡（`cardShown`）就挂 ——
 *     确认按钮在那张卡下面；卡被 × 关掉、被「不再提醒」藏起来、或者根本没进对话记录时，徽标是唯一的入口（「徽标不能哑」）。
 *   · 没有待确认的：和原来一样，对话记录里说过的（`noted`）不挂，「不再提醒」过的（`muted`）不挂。
 */
export function mcpBadgeVisible(o: { noted: boolean; muted: boolean; toConfirm: number; cardShown: boolean }): boolean {
  if (o.toConfirm > 0) return !o.cardShown;
  return !o.noted && !o.muted;
}
