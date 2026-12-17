/**
 * **☁️ 备份 → 设置 →「客户端加密」**（主进程 s3Encryption.ts / s3Crypto.ts）。
 *
 * 开启 = 生成密钥 → 显示恢复码、让用户输回其中一组确认已保存 → 钥匙存进本机钥匙串 → 跑迁移（v1 明文 → v2 密文，逐个比对）。
 * 另一台电脑：输入恢复码（或导入恢复码文件）。云端已经加密而本机没钥匙 / 钥匙对不上：醒目提示，同步暂停。
 * 迁移全部比对通过之后才能「删除 v1 明文」，并且要二次确认。切换之后 v1/ 下又出现新对象 →「有电脑还在写明文」+「把这些也迁过来」。
 *
 * 恢复码只在这几个按钮的回复里出现（显示 / 复制 / 导出），不进状态、不广播。
 */

import React, { useCallback, useEffect, useState } from 'react';
import { useT } from '../hooks/useLang';
import { Field } from './BackupSettings.tsx';

const api = (): any => (window as any).kiroApi;

interface MigrateSummary { ok: boolean; migrated: number; skipped: number; failed: Array<{ key: string; why: string }>; deleted?: number; notes?: string[]; error?: string; at?: number; deleteV1?: boolean }

export interface EncStatus {
  safeStorage: boolean;
  hasKey: boolean;
  keyError: string;
  keyId: string;
  cloud: 'none' | 'match' | 'mismatch' | 'unknown';
  cloudError: string;
  gate: 'off' | 'on' | 'need-key' | 'mismatch' | 'needs-migration' | 'key-error';
  gateProblem: string;
  stray: number;
  strayKeys: string[];
  /** 迁移之后又往 v1/ 写的明文：key、写入时间、来自哪台设备（主进程 classifyV1Plaintext；老主进程没有这个字段） */
  strayItems?: Array<{ key: string; lastModified: string; device?: string }>;
  /** 迁移之后还在往 v1 同步的设备（看 v1/catalog.json） */
  strayWriters?: string[];
  /** 迁移前留下、已经迁到 v2 的明文个数（null / 缺 = 还没查过） */
  leftoverV1?: number | null;
  pendingV1: number;
  lastMigrate: MigrateSummary | null;
  migrating: boolean;
}

/** 迁移汇总的一段话 + 失败清单（主进程回的 failed 原样列出来，最多 10 条）。 */
export const MigrateSummaryView: React.FC<{ s: MigrateSummary }> = ({ s }) => {
  const t = useT();
  const bad = !s.ok || s.failed.length > 0 || !!s.error;
  return (
    <div className={`backup-note ${bad ? 'settings-warn' : 'backup-ok'} backup-enc-summary`}>
      <div>
        {s.deleteV1
          ? t('Deleted {n} plaintext objects from v1/, failed {f}.', { n: s.deleted || 0, f: s.failed.length })
          : t('Encrypted migration: migrated {m}, skipped {s} (already encrypted and identical), failed {f}.', { m: s.migrated, s: s.skipped, f: s.failed.length })}
      </div>
      {s.error && <div>{s.error}</div>}
      {s.failed.slice(0, 10).map((f) => <div key={f.key} className="backup-enc-fail"><code>{f.key}</code> — {f.why}</div>)}
      {s.failed.length > 10 && <div>{t('…and {n} more (see the log).', { n: s.failed.length - 10 })}</div>}
      {(s.notes || []).map((n) => <div key={n} className="settings-hint">{n}</div>)}
    </div>
  );
};

export const BackupEncryption: React.FC<{ configured: boolean; initial?: EncStatus | null }> = ({ configured, initial }) => {
  const t = useT();
  const [st, setSt] = useState<EncStatus | null>(initial ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);
  /** 开启流程：恢复码 + 要输回的那一组（下标） */
  const [setup, setSetup] = useState<{ code: string; group: number } | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [importCode, setImportCode] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [shown, setShown] = useState<string | null>(null);
  const [arm, setArm] = useState<string | null>(null);
  const [summary, setSummary] = useState<MigrateSummary | null>(null);

  const load = useCallback(async (check = true) => {
    try { setSt(await api()?.s3EncStatus?.(check)); } catch { /* 下次再取 */ }
  }, []);
  useEffect(() => { if (configured && !initial) void load(true); }, [configured, load, initial]);
  useEffect(() => {
    const off = api()?.onS3SyncDone?.(() => { void load(false); });
    return () => { try { off?.(); } catch { /* 已经解绑了 */ } };
  }, [load]);

  const act = async (key: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(key); setMsg(null);
    try { await fn(); } catch (err: any) { setMsg({ kind: 'bad', text: String(err?.message || err) }); } finally { setBusy(null); }
  };

  const begin = () => act('begin', async () => {
    const r = await api()?.s3EncBegin?.();
    if (r?.ok) { setSetup({ code: r.code, group: r.group }); setConfirmText(''); return; }
    setMsg({ kind: 'bad', text: String(r?.error || t('Failed')) });
    if (r?.needImport) await load(true);
  });
  const cancel = () => act('cancel', async () => { await api()?.s3EncCancel?.(); setSetup(null); setConfirmText(''); });
  const confirm = () => act('confirm', async () => {
    const r = await api()?.s3EncConfirm?.(confirmText);
    if (!r?.ok) { setMsg({ kind: 'bad', text: String(r?.error || t('Failed')) }); return; }
    setSetup(null); setConfirmText('');
    setSummary(r.summary || null);
    await load(true);
  });
  const doImport = () => act('import', async () => {
    const r = await api()?.s3EncImport?.(importCode);
    if (!r?.ok) { setMsg({ kind: 'bad', text: String(r?.error || t('Failed')) }); return; }
    setImportCode('');
    setMsg({ kind: 'ok', text: r.cloud === 'match' ? t('Recovery code imported. S3 sync resumes with the encrypted backup.') : t('Recovery code imported.') });
    await load(true);
  });
  const doImportFile = () => act('import-file', async () => {
    const r = await api()?.s3EncImportFile?.(passphrase || undefined);
    if (r?.canceled) return;
    if (!r?.ok) { setMsg({ kind: 'bad', text: String(r?.error || t('Failed')) }); return; }
    setPassphrase('');
    setMsg({ kind: 'ok', text: t('Recovery code imported.') });
    await load(true);
  });
  const showCode = () => act('show', async () => {
    if (arm !== 'show') { setArm('show'); return; }
    setArm(null);
    const r = await api()?.s3EncShowCode?.();
    if (r?.ok) setShown(r.code); else setMsg({ kind: 'bad', text: String(r?.error || t('Failed')) });
  });
  const exportCode = () => act('export', async () => {
    const r = await api()?.s3EncExport?.(passphrase || undefined);
    if (r?.canceled) return;
    if (r?.ok) { setPassphrase(''); setMsg({ kind: 'ok', text: t('Saved to {file}', { file: r.file }) }); } else setMsg({ kind: 'bad', text: String(r?.error || t('Failed')) });
  });
  const migrate = (o: { deleteV1?: boolean; onlyStray?: boolean } = {}) => act(o.deleteV1 ? 'delete' : o.onlyStray ? 'stray' : 'migrate', async () => {
    if (o.deleteV1 && arm !== 'delete') { setArm('delete'); return; }
    setArm(null);
    const r = await api()?.s3EncMigrate?.(o);
    setSummary(r ? { ...r, deleteV1: !!o.deleteV1 } : null);
    await load(true);
  });

  const hint = t('Encrypts every backup object on this computer before upload (AES-256-GCM), including object names. The key stays in this computer\'s keychain; AWS only ever sees ciphertext.');
  if (!configured) return <Field label={t('Client-side encryption')} hint={hint}><span className="settings-hint">{t('Set up the bucket and keys above first.')}</span></Field>;
  if (!st) return <Field label={t('Client-side encryption')} hint={hint}><span className="settings-hint">{t('Checking…')}</span></Field>;

  const cloudEncrypted = st.cloud === 'match' || st.cloud === 'mismatch';
  const needImport = !st.hasKey && cloudEncrypted;
  const mismatch = st.hasKey && (st.cloud === 'mismatch' || st.gate === 'mismatch');
  const shownSummary = summary || st.lastMigrate;

  const importBox = (
    <div className="backup-enc-import">
      <input className="settings-input backup-enc-code-input" value={importCode} spellCheck={false} aria-label={t('Recovery code')}
             placeholder={t('Recovery code')} onChange={(e) => setImportCode(e.target.value)} />
      <button className="remote-btn remote-btn-primary" disabled={!!busy || !importCode.trim()} onClick={() => void doImport()}>
        {busy === 'import' ? t('Importing…') : t('Import recovery code')}
      </button>
      <button className="remote-btn" disabled={!!busy} onClick={() => void doImportFile()}>{t('Import from file…')}</button>
      <input className="settings-input backup-enc-pass" type="password" value={passphrase} aria-label={t('File passphrase (if any)')}
             placeholder={t('File passphrase (if any)')} onChange={(e) => setPassphrase(e.target.value)} />
    </div>
  );

  return (
    <div className="backup-enc">
      <Field label={t('Client-side encryption')} hint={hint}>
        {st.hasKey
          ? <span className={mismatch || st.keyError ? 'settings-warn' : 'backup-ok'}>
              {mismatch || st.keyError ? t('On (key problem)') : st.gate === 'on' ? t('Encryption on') : t('On (migration not finished)')}
              {st.keyId ? <span className="settings-hint">{` · ${t('Key ID {id}', { id: st.keyId })}`}</span> : null}
            </span>
          : needImport
            ? <span className="settings-warn">{t('Cloud backup is encrypted')}</span>
            : setup ? <span className="settings-hint">{t('Turning on: save the recovery code first')}</span> : (
              <button className="remote-btn remote-btn-primary" disabled={!!busy || !st.safeStorage} onClick={() => void begin()}>
                {busy === 'begin' ? t('Checking…') : t('Turn on client-side encryption')}
              </button>
            )}
      </Field>
      {!st.safeStorage && !st.hasKey && (
        <div className="settings-warn backup-note">{t('No encrypted storage (keychain / DPAPI) is available on this computer, so client-side encryption cannot be turned on. The key is never written to disk in plain text.')}</div>
      )}
      {st.cloudError && <div className="settings-warn backup-note">{st.cloudError}</div>}
      {st.keyError && <div className="settings-warn backup-note">{st.keyError}</div>}

      {setup && (
        <div className="backup-enc-setup">
          <div className="backup-enc-title">{t('Your recovery code')}</div>
          <div className="backup-enc-code" aria-label={t('Recovery code')}>
            {setup.code.split('-').map((g, i) => <span key={i} className={i === setup.group ? 'backup-enc-group' : undefined}>{g}</span>)}
          </div>
          <div className="settings-warn backup-note">
            {t('Save this code somewhere safe (a password manager, or print it). It is the only way to read the cloud backup on another computer or after reinstalling; KiroLex cannot recover it for you.')}
          </div>
          <div className="backup-actions">
            <button className="remote-btn" onClick={() => { void navigator.clipboard?.writeText(setup.code); setMsg({ kind: 'ok', text: t('Copied.') }); }}>{t('Copy')}</button>
          </div>
          <Field label={t('Confirm')} hint={t('Type group {n} of the code (counting from the left) to confirm you saved it.', { n: setup.group + 1 })}>
            <input className="settings-input backup-enc-group-input" value={confirmText} maxLength={4} spellCheck={false}
                   aria-label={t('Group {n}', { n: setup.group + 1 })} placeholder={t('Group {n}', { n: setup.group + 1 })}
                   onChange={(e) => setConfirmText(e.target.value.toUpperCase())} />
            <button className="remote-btn remote-btn-primary" disabled={!!busy || confirmText.trim().length < 3} onClick={() => void confirm()}>
              {busy === 'confirm' ? t('Migrating…') : t('Confirm and migrate')}
            </button>
            <button className="remote-btn" disabled={!!busy} onClick={() => void cancel()}>{t('Cancel')}</button>
          </Field>
        </div>
      )}

      {needImport && (
        <div className="backup-enc-alert settings-warn">
          <div>{t('The cloud backup is encrypted. Enter the recovery code in Settings → Backup → Client-side encryption; S3 sync is paused on this computer until then.')}</div>
          {importBox}
        </div>
      )}
      {!st.hasKey && !needImport && !setup && st.safeStorage && (
        <details className="backup-enc-have-code">
          <summary className="settings-hint">{t('Already have a recovery code from another computer?')}</summary>
          {importBox}
        </details>
      )}

      {mismatch && (
        <div className="backup-enc-alert settings-warn">
          <div className="backup-enc-title">{t('The encryption key on this computer does not match the cloud')}</div>
          <div>{t("The cloud backup was encrypted with a different key. Until you enter that key's recovery code, this computer neither reads nor writes anything in the cloud, and never overwrites it.")}</div>
          {importBox}
        </div>
      )}

      {st.hasKey && !mismatch && st.gate === 'needs-migration' && !st.migrating && (
        <div className="settings-warn backup-note">{t('Client-side encryption is on but the cloud backup has not been fully migrated yet. Run "Migrate to the encrypted format" in Settings → Backup; S3 sync is paused until it succeeds.')}</div>
      )}

      {/* 只有「迁移之后又有电脑往 v1/ 写」才是警告；迁移前留下的明文只是一句提示（下面） */}
      {st.hasKey && st.stray > 0 && (
        <div className="backup-enc-alert settings-warn">
          <div className="backup-enc-title">{t('A computer is still writing unencrypted backups')}</div>
          <div>{t('After the migration, {n} plaintext objects were written to v1/ (probably by a computer that has not been updated yet). They are not deleted automatically.', { n: st.stray })}</div>
          {!!st.strayWriters?.length && <div>{t('Still syncing to v1/ after the migration: {list}', { list: st.strayWriters.join(t(', ')) })}</div>}
          {(st.strayItems || st.strayKeys.map((key) => ({ key, lastModified: '', device: undefined as string | undefined }))).slice(0, 5).map((x) => (
            <div key={x.key} className="backup-enc-stray">
              <code>{x.key}</code>
              <span className="settings-hint">{' · '}{x.lastModified ? new Date(x.lastModified).toLocaleString() : '—'}{' · '}{x.device || t('unknown device')}</span>
            </div>
          ))}
          <div className="backup-actions">
            <button className="remote-btn remote-btn-primary" disabled={!!busy || st.migrating} onClick={() => void migrate({ onlyStray: true })}>
              {busy === 'stray' ? t('Migrating…') : t('Migrate these too')}
            </button>
          </div>
        </div>
      )}

      {st.hasKey && !mismatch && (
        <div className="backup-actions backup-enc-actions">
          <button className="remote-btn" disabled={!!busy || st.migrating} onClick={() => void migrate()}>
            {busy === 'migrate' || st.migrating ? t('Migrating…') : t('Migrate to the encrypted format')}
          </button>
          <button className={`remote-btn${arm === 'delete' ? ' remote-btn-danger' : ''}`} disabled={!!busy || st.migrating || st.gate !== 'on' || st.pendingV1 === 0}
                  title={st.gate !== 'on' ? t('Available after every object has been migrated and verified.') : ''}
                  onClick={() => void migrate({ deleteV1: true })}>
            {busy === 'delete' ? t('Deleting…') : arm === 'delete' ? t('Confirm: delete {n} plaintext objects from v1/', { n: st.pendingV1 }) : t('Delete v1 plaintext…')}
          </button>
          <button className="remote-btn" disabled={!!busy} onClick={() => void showCode()}>
            {arm === 'show' ? t('Click again to show the recovery code') : t('Show recovery code')}
          </button>
          <button className="remote-btn" disabled={!!busy} onClick={() => void exportCode()}>{t('Export recovery code…')}</button>
          <input className="settings-input backup-enc-pass" type="password" value={passphrase} aria-label={t('Export passphrase (optional)')}
                 placeholder={t('Export passphrase (optional)')} onChange={(e) => setPassphrase(e.target.value)} />
        </div>
      )}
      {st.hasKey && (st.leftoverV1 ?? st.pendingV1) > 0 && st.gate === 'on' && (
        <div className="settings-hint backup-note">{t('v1/ still has {n} plaintext objects from before the migration (already encrypted in v2/; you can delete them in Backup settings).', { n: st.leftoverV1 ?? st.pendingV1 })}</div>
      )}
      {shown && (
        <div className="backup-enc-setup">
          <div className="backup-enc-code">{shown.split('-').map((g, i) => <span key={i}>{g}</span>)}</div>
          <div className="backup-actions">
            <button className="remote-btn" onClick={() => { void navigator.clipboard?.writeText(shown); setMsg({ kind: 'ok', text: t('Copied.') }); }}>{t('Copy')}</button>
            <button className="remote-btn" onClick={() => setShown(null)}>{t('Hide code')}</button>
          </div>
        </div>
      )}
      {shownSummary && <MigrateSummaryView s={shownSummary} />}
      {msg && <div className={`backup-note ${msg.kind === 'bad' ? 'settings-warn' : 'backup-ok'}`} style={{ whiteSpace: 'pre-wrap' }}>{msg.text}</div>}
    </div>
  );
};
