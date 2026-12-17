/**
 * **S3 加密主密钥在本机怎么存**：Electron `safeStorage` 加密后写 `~/.kirolex/s3-encryption-key.bin`
 * （Mac = Keychain，Windows = DPAPI，Linux = 系统钥匙圈）。safeStorage 不可用（或 Linux 退化成 basic_text）→ 拒绝，**不许明文落盘**。
 *
 * MK 不写 config.json、不进日志 / 错误信息 / IPC 广播。safeStorage 作为参数传进来（测试里用假的）。
 */

import fs from 'node:fs';
import path from 'node:path';

export const KEY_FILE = 's3-encryption-key.bin';

export interface SafeStore {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(cipher: Buffer): string;
  /** Linux 才有意义：'basic_text' = 其实没加密。 */
  getSelectedStorageBackend?: () => string;
}

export function keyFilePath(home: string): string {
  return path.join(home, KEY_FILE);
}

/** 这台机器能不能安全地存钥匙。 */
export function safeStoreUsable(safe: SafeStore): boolean {
  try {
    if (!safe.isEncryptionAvailable()) return false;
    const be = safe.getSelectedStorageBackend?.();
    return be !== 'basic_text';
  } catch { return false; }
}

export function hasMasterKey(home: string): boolean {
  return fs.existsSync(keyFilePath(home));
}

export function saveMasterKey(home: string, mk: Buffer, safe: SafeStore): void {
  if (mk.length !== 32) throw new Error('master key must be 32 bytes');
  if (!safeStoreUsable(safe)) throw new Error('no encrypted storage (keychain / DPAPI) is available on this computer');
  const blob = safe.encryptString(`klmk1:${mk.toString('base64')}`);
  const file = keyFilePath(home);
  fs.mkdirSync(home, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, blob, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 没有钥匙文件 → null；有但解不开（换了系统用户 / 钥匙圈锁着）→ 抛。 */
export function loadMasterKey(home: string, safe: SafeStore): Buffer | null {
  let blob: Buffer;
  try { blob = fs.readFileSync(keyFilePath(home)); } catch { return null; }
  if (!safeStoreUsable(safe)) throw new Error('the encryption key on this computer cannot be unlocked: encrypted storage (keychain / DPAPI) is not available');
  let s: string;
  try { s = safe.decryptString(blob); } catch { throw new Error('the encryption key on this computer could not be unlocked by the system keychain / DPAPI'); }
  const m = /^klmk1:([A-Za-z0-9+/=]+)$/.exec(s);
  const mk = m ? Buffer.from(m[1], 'base64') : null;
  if (!mk || mk.length !== 32) throw new Error('the encryption key file on this computer is damaged');
  return mk;
}

export function removeMasterKey(home: string): void {
  try { fs.rmSync(keyFilePath(home), { force: true }); } catch { /* 没有就算了 */ }
}
