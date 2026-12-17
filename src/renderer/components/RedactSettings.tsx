import React, { useState } from 'react';
import { useT } from '../hooks/useLang';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { REDACT_RULE_LABEL, fileKind, sampleText, sortedFiles, type RedactSweepView } from '../redactView';

/**
 * 设置 → 🔒 安全 →「清理记录里的凭证」（主进程 `app:redact-records` → redactSweep.ts；控制入口 `POST /redact` 同一份）。
 *
 * 先预览：列出会改哪些文件、每个几处、每处遮前 / 遮后的前 6 个字符；用户确认后执行，执行前原文件备份到
 * `~/.kirolex/trash/redact-<时间>/`。范围只限 KiroLex 自己的记录，会话 files/、附件、记忆不动（说明写在这一项里）。
 */
export function RedactSettings(): React.ReactElement {
  const t = useT();
  const [busy, setBusy] = useState<'preview' | 'run' | null>(null);
  const [preview, setPreview] = useState<RedactSweepView | null>(null);
  const [done, setDone] = useState<RedactSweepView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);

  const runPreview = async () => {
    setBusy('preview'); setError(null); setDone(null);
    try { setPreview(await window.kiroApi.redactRecords!({ dryRun: true })); }
    catch (e: any) { setError(String(e?.message || e)); }
    finally { setBusy(null); }
  };

  const execute = () => {
    if (!preview) return;
    setConfirm({
      title: t('Redact credentials in records'),
      message: t('Replace {hits} credential(s) in {files} file(s) with the mask marker? The original files are copied to ~/.kirolex/trash first.', { hits: preview.totalHits, files: preview.totalFiles }),
      confirmLabel: t('Redact'),
      destructive: true,
      onConfirm: async () => {
        setBusy('run'); setError(null);
        try {
          const r = await window.kiroApi.redactRecords!({ dryRun: false });
          setDone(r); setPreview(null);
        } catch (e: any) { setError(String(e?.message || e)); }
        finally { setBusy(null); }
      },
    });
  };

  const fileList = (view: RedactSweepView) => (
    <div className="redact-files" data-testid="redact-files">
      {sortedFiles(view.files).map((f) => (
        <div key={f.rel} className="redact-file">
          <div className="redact-file-head">
            <span className="redact-file-kind">{t(fileKind(f.rel))}</span>
            <code className="redact-file-path" title={f.rel}>{f.rel}</code>
            <span className="redact-file-hits">{t('{n} place(s)', { n: f.hits })}</span>
          </div>
          {f.samples.map((s, i) => {
            const x = sampleText(s);
            return (
              <div key={i} className="redact-sample">
                <span className="redact-sample-rule">{t(REDACT_RULE_LABEL[s.rule] || s.rule)}</span>
                <code>{x.before}</code>
                <span className="redact-sample-arrow">→</span>
                <code>{x.after}</code>
              </div>
            );
          })}
          {f.hits > f.samples.length && <div className="settings-hint redact-more">{t('…and {n} more', { n: f.hits - f.samples.length })}</div>}
        </div>
      ))}
    </div>
  );

  return (
    <div className="settings-item settings-item-wide redact-settings" data-testid="redact-settings" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
      <div className="settings-control" style={{ justifyContent: 'space-between', gap: 12 }}>
        <label className="settings-label">{t('Redact credentials in records')}</label>
        <button type="button" className="redact-btn" onClick={runPreview} disabled={busy !== null}>
          {busy === 'preview' ? t('Scanning…') : t('Preview')}
        </button>
      </div>
      <p className="settings-hint">
        {t('New records are already written with credentials masked. This cleans what is already on disk: chat transcripts, history.md, run events, context snapshots, logs, diagnostic bundles and pastes. Session files/, attachments and memory are not touched.')}
      </p>
      {error && <div className="settings-warn">{error}</div>}
      {preview && (
        <div className="redact-preview" data-testid="redact-preview">
          {preview.totalFiles === 0 ? (
            <div className="settings-hint">{t('Scanned {n} file(s); no credentials found.', { n: preview.scanned })}</div>
          ) : (
            <>
              <div className="redact-summary">
                {t('Scanned {n} file(s): {hits} credential(s) in {files} file(s) would be masked.', { n: preview.scanned, hits: preview.totalHits, files: preview.totalFiles })}
              </div>
              {fileList(preview)}
              <div className="settings-control" style={{ justifyContent: 'flex-end', gap: 8 }}>
                <button type="button" className="redact-btn" onClick={() => setPreview(null)} disabled={busy !== null}>{t('Cancel')}</button>
                <button type="button" className="redact-btn danger" onClick={execute} disabled={busy !== null}>
                  {busy === 'run' ? t('Redacting…') : t('Redact {hits} credential(s)', { hits: preview.totalHits })}
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {done && (
        <div className="redact-done" data-testid="redact-done">
          <div className="redact-summary">
            {done.totalFiles === 0
              ? t('Nothing to redact.')
              : t('Masked {hits} credential(s) in {files} file(s).', { hits: done.totalHits, files: done.totalFiles })}
          </div>
          {done.backupDir && (
            <div className="settings-hint">
              {t('The original files were backed up to {dir}. Check that everything still looks right, then you can delete that folder.', { dir: done.backupDir })}
            </div>
          )}
          {done.errors.length > 0 && (
            <div className="settings-warn">
              {t('{n} file(s) could not be processed:', { n: done.errors.length })}
              {done.errors.slice(0, 10).map((e) => <div key={e.rel}><code>{e.rel}</code> {e.error}</div>)}
            </div>
          )}
          {done.totalFiles > 0 && fileList(done)}
        </div>
      )}
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
}
