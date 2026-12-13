/**
 * **「在其他电脑上同步」的入口给不给显示** ——「归档的会话不应该有同步按钮」（用户 2026-12-13）。
 *
 * 本机已归档（record.archived）的会话：侧栏右键不给「🔗 在其他电脑上同步 / 停止…」、不显示 🔗 小标识，
 * 恢复页不给「自动同步：开 / 关」和「开启自动同步」。主进程那边也不从桶里合并它（s3Pull.ts planBucketMerges），
 * 但 crossDevice 标记本身保留：取消归档后照原来的设置恢复同步。
 */
export const crossDeviceEntryShown = (s: { archived?: boolean }): boolean => !s.archived;

/** 侧栏那个 🔗：开着、而且没归档才显示 */
export const crossDeviceBadgeShown = (s: { archived?: boolean; crossDevice?: boolean }): boolean =>
  crossDeviceEntryShown(s) && !!s.crossDevice;
