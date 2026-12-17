import React, { useEffect, useState } from 'react';
import { useT } from '../hooks/useLang';
import { backupConfigured } from '../backupGroups.ts';
import { needsCloudCheck, s3EncSummary } from '../securityStatus.ts';
import type { EncStatus } from './BackupEncryption.tsx';
import type { DiskEncStatus } from '../../main/diskEncryption.ts';

const api = (): any => (window as any).kiroApi;

/**
 * 设置 → 🔒 安全（2026-12-17「本机的加密和安全还需要作为一个单独的 tab 显示在设置中」）的只读状态区：
 * 配置凭证是否进了钥匙串、系统磁盘加密、S3 备份加密。凭证脱敏（RedactSettings）在 SettingsDialog 里紧跟其后。
 * S3 加密的开启 / 恢复码 / 导出导入只在 ☁️ 备份对话框里做，这里只给一句状态 +「打开备份设置」。
 */
export function SecuritySettings({ onOpenBackupConfig }: { onOpenBackupConfig?: () => void }): React.ReactElement {
  const t = useT();
  const [cfg, setCfg] = useState<{ plainSecrets?: string[]; encryptionAvailable?: boolean; configured: boolean } | null>(null);
  const [disk, setDisk] = useState<DiskEncStatus | null>(null);
  const [enc, setEnc] = useState<EncStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const c = await api()?.getS3Config?.();
        if (cancelled) return;
        const configured = backupConfigured(c);
        setCfg({ plainSecrets: c?.plainSecrets || [], encryptionAvailable: c?.encryptionAvailable, configured });
        if (configured) {
          let st = await api()?.s3EncStatus?.(false);
          /* 缓存里不知道云端加没加密（新电脑 / 还没同步过）→ 只读查一次云端，否则会把「本机缺密钥」误报成「未开启」 */
          if (!cancelled && needsCloudCheck(st)) {
            try { st = (await api()?.s3EncStatus?.(true)) || st; } catch { /* 查不到就是「无法确认」 */ }
          }
          if (!cancelled) setEnc(st || null);
        }
      } catch { if (!cancelled) setCfg({ plainSecrets: [], configured: false }); }
    })();
    void (async () => {
      try {
        const d = await api()?.diskEncryptionStatus?.();
        if (!cancelled) setDisk(d || { state: 'unknown', via: '', detail: '' });
      } catch { if (!cancelled) setDisk({ state: 'unknown', via: '', detail: '' }); }
    })();
    return () => { cancelled = true; };
  }, []);

  const plain = cfg?.plainSecrets || [];
  const plainWhy = cfg?.encryptionAvailable
    ? t('Not moved yet; KiroLex moves it into the keychain the next time it starts.')
    : t('No encrypted storage (keychain / DPAPI) is available on this computer, so it was left in plain text to keep backup working.');

  const s3 = s3EncSummary(!!cfg?.configured, enc);
  const s3Text: Record<typeof s3, string> = {
    'not-configured': t('Backup is not set up'),
    loading: t('Checking…'),
    off: t('Not turned on'),
    on: t('Turned on'),
    'need-key': t('Cloud backup is encrypted, but this computer has no key'),
    problem: t('On, but needs attention (see backup settings)'),
    unknown: t('Cannot confirm (could not reach the cloud backup)'),
  };
  const s3Class = s3 === 'on' ? 'backup-ok' : s3 === 'need-key' || s3 === 'problem' ? 'settings-warn' : 'settings-hint';

  const diskText = !disk ? t('Checking…')
    : disk.state === 'on' ? `${t('On')}${disk.via ? ` (${disk.via}${disk.detail === 'encrypting' ? ` · ${t('encrypting')}` : ''})` : ''}`
      : disk.state === 'off' ? `${t('Off')}${disk.via ? ` (${disk.via}${disk.detail === 'suspended' ? ` · ${t('suspended')}` : ''})` : ''}`
        : t('Cannot detect');

  return (
    <>
      <div className="settings-item settings-item-wide security-config-secrets" data-testid="security-config-secrets" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <div className="settings-control" style={{ justifyContent: 'space-between', gap: 12 }}>
          <label className="settings-label">{t('Credentials in config.json')}</label>
          {!cfg ? <span className="settings-hint">{t('Checking…')}</span>
            : !plain.length ? <span className="backup-ok">{t('Stored in the keychain')}</span>
              : <span className="settings-warn">{t('Still in plain text:')}</span>}
        </div>
        {!!plain.length && (
          <div className="settings-warn" data-testid="security-plain-secrets">
            {plain.map((f) => <div key={f}><code>{f}</code> — {plainWhy}</div>)}
          </div>
        )}
        <p className="settings-hint">{t('Credential fields in ~/.kirolex/config.json are encrypted with the system keychain (macOS Keychain / Windows DPAPI / Linux keyring) and can only be read on this computer.')}</p>
      </div>

      <div className="settings-item settings-item-wide security-disk" data-testid="security-disk" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <div className="settings-control" style={{ justifyContent: 'space-between', gap: 12 }}>
          <label className="settings-label">{t('Disk encryption')}</label>
          <span className={disk?.state === 'on' ? 'backup-ok' : disk?.state === 'off' ? 'settings-warn' : 'settings-hint'} title={disk?.state === 'unknown' ? disk.detail : undefined}>{diskText}</span>
        </div>
        <p className="settings-hint">
          {disk?.state === 'unknown'
            ? t('Could not read the system disk encryption status (it may need administrator rights, or this system does not support it). KiroLex does not ask for elevated rights.')
            : t('Read-only: whether the system disk is encrypted (FileVault on Mac, BitLocker on Windows). Change it in the system settings.')}
        </p>
      </div>

      <div className="settings-item settings-item-wide security-s3" data-testid="security-s3" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <div className="settings-control" style={{ justifyContent: 'space-between', gap: 12 }}>
          <label className="settings-label">{t('S3 backup encryption')}</label>
          <span className={s3Class} title={s3 === 'unknown' ? enc?.cloudError || undefined : undefined}>{s3Text[s3]}</span>
        </div>
        <div className="settings-control" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button className="remote-btn" onClick={() => onOpenBackupConfig?.()}>{t('Open backup settings')}</button>
        </div>
      </div>
    </>
  );
}
