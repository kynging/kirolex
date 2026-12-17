/**
 * 设置 → 🔒 安全 那一页的只读状态行（SecuritySettings.tsx）。纯函数，测试直接调。
 * S3 加密本身的开启 / 恢复码 / 导出导入只在 ☁️ 备份对话框里做（BackupEncryption.tsx），这里只给一句话。
 */
import type { EncStatus } from './components/BackupEncryption.tsx';

export type S3EncSummary = 'not-configured' | 'off' | 'on' | 'need-key' | 'problem' | 'loading' | 'unknown';

/**
 * 本机没有密钥、又不知道云端是不是已经加密（刚启动 / 还没同步过，缓存里 cloud 是 unknown）：
 * 需要做一次只读的云端检查（s3EncStatus(true)）才能区分「未开启」和「本机缺密钥」。
 */
export function needsCloudCheck(st: Pick<EncStatus, 'hasKey' | 'cloud' | 'gate'> | null | undefined): boolean {
  return !!st && !st.hasKey && st.cloud === 'unknown' && st.gate !== 'need-key';
}

export function s3EncSummary(configured: boolean, st: Pick<EncStatus, 'hasKey' | 'cloud' | 'gate' | 'keyError'> | null | undefined): S3EncSummary {
  if (!configured) return 'not-configured';
  if (!st) return 'loading';
  if (!st.hasKey) {
    if (st.gate === 'need-key' || st.cloud === 'match' || st.cloud === 'mismatch') return 'need-key';
    /* 查过云端仍是 unknown（连不上 / 凭证有问题）= 无法确认，不能当成「未开启」 */
    return st.cloud === 'none' ? 'off' : 'unknown';
  }
  if (st.keyError || st.cloud === 'mismatch' || st.gate === 'mismatch' || st.gate === 'key-error' || st.gate === 'needs-migration') return 'problem';
  return 'on';
}

/** 本机一个库文件（main `security:local-data` 的一项） */
export interface DbFileInfo { kind: 'missing' | 'empty' | 'encrypted' | 'plain' | 'unknown'; bytes: number; lastFlushAt: number }

export type DbRowState = 'encrypted' | 'plain-no-key' | 'plain-pending' | 'missing' | 'unreadable';

/**
 * 安全页那一行：已加密 / 未加密（这台电脑没有可用的加密存储 → 'plain-no-key'；有钥匙但盘上还是明文 = 迁移还没做成，
 * 下次启动再试 → 'plain-pending'）/ 还没有 / 认不出的文件。
 */
export function dbRowState(info: DbFileInfo | null | undefined, keyAvailable: boolean): DbRowState {
  if (!info || info.kind === 'missing' || info.kind === 'empty') return 'missing';
  if (info.kind === 'encrypted') return 'encrypted';
  if (info.kind === 'plain') return keyAvailable ? 'plain-pending' : 'plain-no-key';
  return 'unreadable';
}

export function fmtBytes(n: number): string {
  if (!n) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
