import React, { useEffect, useState } from 'react';
import { useT } from '../hooks/useLang';
import { backupConfigured } from '../backupGroups.ts';
import { dbRowState, fmtBytes, needsCloudCheck, s3EncSummary, type DbFileInfo } from '../securityStatus.ts';
import type { EncStatus } from './BackupEncryption.tsx';

const api = (): any => (window as any).kiroApi;

interface LocalData { keyAvailable: boolean; keyReason: string; index: DbFileInfo; sync: Array<DbFileInfo & { name: string }> }

/**
 * 设置 → 🔒 安全（2026-12-17「本机的加密和安全还需要作为一个单独的 tab 显示在设置中」）的只读状态区。
 * **逐项列出 KiroLex 自己的文件和数据库加没加密**（2026-12-17「KiroLex 不管磁盘加不加密，只管 KiroLex 自己的文件和数据库」）：
 * 两个 SQLite 库（index.db / sync-*.db，encryptedDb.ts）落盘加密；会话记录 / history.md / 记忆 / 日志 / config.json 保持明文
 * （跨会话查历史、外部工具要能读），写入前做凭证脱敏；配置凭证在钥匙串；S3 备份加密。凭证脱敏（RedactSettings）在 SettingsDialog 里紧跟其后。
 * S3 加密的开启 / 恢复码 / 导出导入只在 ☁️ 备份对话框里做，这里只给一句状态 +「打开备份设置」。
 */
export function SecuritySettings({ onOpenBackupConfig }: { onOpenBackupConfig?: () => void }): React.ReactElement {
  const t = useT();
  const [cfg, setCfg] = useState<{ plainSecrets?: string[]; encryptionAvailable?: boolean; configured: boolean } | null>(null);
  const [local, setLocal] = useState<LocalData | null>(null);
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
      try { const d = await api()?.localDataSecurity?.(); if (!cancelled && d) setLocal(d); } catch { /* 读不到就一直是「检查中」 */ }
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

  const noKeyWhy = local?.keyReason === 'safe-storage-unavailable'
    ? t('No encrypted storage (keychain / DPAPI) is available on this computer, so the databases stay in plain text.')
    : t('The database key could not be saved ({why}), so the databases stay in plain text.', { why: local?.keyReason || '' });
  const dbRow = (label: string, info: DbFileInfo | null, testId: string) => {
    const st = dbRowState(info, !!local?.keyAvailable);
    const text = {
      encrypted: t('Encrypted'),
      'plain-no-key': t('Not encrypted'),
      'plain-pending': t('Not encrypted yet (moved to the encrypted format the next time KiroLex starts)'),
      missing: t('Not created yet'),
      unreadable: t('Unrecognized file'),
    }[st];
    return (
      <div className="security-row" data-testid={testId} key={testId}>
        <code className="security-row-name">{label}</code>
        <span className={st === 'encrypted' ? 'backup-ok' : st === 'missing' ? 'settings-hint' : 'settings-warn'}>{text}</span>
        {info && st !== 'missing' && (
          <span className="settings-hint">
            {fmtBytes(info.bytes)}{info.lastFlushAt ? ` · ${t('last written {at}', { at: new Date(info.lastFlushAt).toLocaleString() })}` : ''}
          </span>
        )}
        {st === 'plain-no-key' && <span className="settings-hint security-row-why">{noKeyWhy}</span>}
      </div>
    );
  };
  /* 「写入前做凭证脱敏」链到同页下面的「清理记录里的凭证」 */
  const goRedact = () => {
    /* 只滚设置对话框自己那一栏（scrollIntoView 会连外面的布局一起滚，见 tests/scrollIsolation.test.ts） */
    const el = document.querySelector<HTMLElement>('[data-testid="redact-settings"]');
    const box = el?.closest<HTMLElement>('.settings-body');
    if (!el || !box) return;
    box.scrollTo({ top: box.scrollTop + el.getBoundingClientRect().top - box.getBoundingClientRect().top, behavior: 'smooth' });
  };
  const PLAIN_FILES: Array<[string, string]> = [
    ['sessions/<id>/transcript.jsonl', t('Chat records')],
    ['sessions/<id>/history.md', 'history.md'],
    ['memory', t('Memory')],
    ['logs', t('Logs')],
    ['config.json', 'config.json'],
  ];

  return (
    <>
      <div className="settings-item settings-item-wide security-local-dbs" data-testid="security-local-dbs" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <label className="settings-label">{t('KiroLex databases on this computer')}</label>
        {!local ? <span className="settings-hint">{t('Checking…')}</span> : (
          <>
            {dbRow('index.db', local.index, 'security-db-index')}
            {local.sync.length
              ? local.sync.map((d) => dbRow(d.name, d, `security-db-${d.name}`))
              : dbRow('sync-*.db', null, 'security-db-sync')}
          </>
        )}
        <p className="settings-hint">{t('The content-search index (index.db) and the backup sync state (sync-*.db) are encrypted on disk (AES-256-GCM) with a key kept in the system keychain, so they can only be read on this computer.')}</p>
      </div>

      <div className="settings-item settings-item-wide security-plain-files" data-testid="security-plain-files" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
        <label className="settings-label">{t('KiroLex files on this computer')}</label>
        {PLAIN_FILES.map(([file, label]) => (
          <div className="security-row" key={file}>
            <code className="security-row-name" title={`~/.kirolex/${file}`}>{label}</code>
            <span className="settings-hint">{t('Plain text')}</span>
            <span className="settings-hint">
              <button className="security-redact-link" onClick={goRedact}>{t('credentials are masked before writing')}</button>
            </span>
          </div>
        ))}
        <p className="settings-hint">{t('These stay readable so that searching past chats and outside tools keep working.')}</p>
      </div>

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
