import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useT } from '../hooks/useLang';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { skillRows, deleteSkillConfirm, type KirolexSkillItem } from '../kirolexSkillRows.ts';

/**
 * **机器人面板 Skills 页签上方的「KiroLex 里的 skill」**（`~/.kirolex/skills`，随 S3 备份跨电脑同步）。
 *
 * 只读：名字、来源仓库 + commit、入口文件、同步状态；能删（先确认）、能打开文件夹。
 * 数据和删除都走主进程的 `kirolex-skills:*`（背后是 `skillSync.ts`）。这一期不装进引擎，所以和下面
 * 引擎自己的 skill 目录（`~/.kiro/skills` 等）互不相干，页签选的是哪个引擎都显示同一份。
 */

const api = () => (window as any).kiroApi;

export const KirolexSkillsList: React.FC = () => {
  const t = useT();
  const [items, setItems] = useState<KirolexSkillItem[] | null>(null);
  const [root, setRoot] = useState('');
  const [s3Enabled, setS3Enabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api().kirolexSkillsList();
    if (!r?.ok) { setError(r?.error || t('Could not list')); setItems([]); return; }
    setError(null); setItems(r.items || []); setRoot(r.root || ''); setS3Enabled(!!r.s3Enabled);
  }, [t]);
  useEffect(() => { void load(); }, [load]);

  const remove = useCallback(async (name: string) => {
    setBusy(name);
    try {
      const r = await api().kirolexSkillsDelete(name);
      if (!r?.ok) setError(r?.error || t('Could not delete'));
      await load();
    } finally { setBusy(null); }
  }, [load, t]);

  const openDir = useCallback(async () => {
    const r = await api().kirolexSkillsOpenDir();
    if (!r?.ok) setError(r?.error || t('Could not open'));
  }, [t]);

  const rows = useMemo(() => skillRows(items || [], t), [items, t]);

  return (
    <section className="kirolex-skills" aria-label={t('Skills in KiroLex')}>
      <div className="kirolex-skills-head">
        <strong>{t('Skills in KiroLex')}</strong>
        <span className="kirolex-skills-root" title={root}>{root}</span>
        <span className="kirolex-skills-note">{s3Enabled ? t('Synced across computers with S3 backup; not loaded into any engine yet.') : t('S3 backup is off: not synced; not loaded into any engine yet.')}</span>
        <button className="btn deny kirolex-skills-open" onClick={() => void openDir()}>{t('Open skill folder')}</button>
      </div>
      {error && <div className="kirolex-skills-error">{error}</div>}
      {items === null ? (
        <div className="kirolex-skills-empty">{t('Loading…')}</div>
      ) : !rows.length ? (
        <div className="kirolex-skills-empty">{t('No skills here yet. Put each skill in its own folder under {root}.', { root: root || '~/.kirolex/skills' })}</div>
      ) : (
        <ul className="kirolex-skills-list">
          {rows.map((r) => (
            <li key={r.name} className={`kirolex-skills-row ${r.status}`}>
              <div className="kirolex-skills-line">
                <span className="kirolex-skills-name" title={r.dir}>{r.name}</span>
                <span className={`kirolex-skills-status ${r.status}`}>{r.statusLabel}</span>
                {r.lastSync && <span className="kirolex-skills-meta">{t('Last synced {time}', { time: r.lastSync })}</span>}
                {r.deletable && (
                  <button
                    className="kiro-config-link kirolex-skills-delete"
                    disabled={busy === r.name}
                    onClick={() => setConfirm(deleteSkillConfirm(r.name, s3Enabled, t, () => void remove(r.name)))}
                  >{t('Delete')}</button>
                )}
              </div>
              <div className="kirolex-skills-line kirolex-skills-meta">
                {r.sourceText && (
                  <span>
                    {t('Repository')}{' '}
                    {r.sourceUrl
                      ? <button className="kiro-config-link" title={r.sourceUrl} onClick={() => void api().openExternal(r.sourceUrl)}>{r.sourceText}</button>
                      : <span>{r.sourceText}</span>}
                    {r.commit && <code className="kirolex-skills-commit">{r.commit}</code>}
                  </span>
                )}
                {!r.sourceText && r.commit && <span>commit <code className="kirolex-skills-commit">{r.commit}</code></span>}
                {r.entry && <span>{t('Entry')} <code>{r.entry}</code></span>}
                {r.manifestNote && <span className="kirolex-skills-warn">{r.manifestNote}</span>}
              </div>
              {r.reason && <div className="kirolex-skills-line kirolex-skills-warn">{r.reason}</div>}
              {r.conflictCopies.map((c) => (
                <div key={c} className="kirolex-skills-line kirolex-skills-warn">
                  {t('Cloud copy kept at')}{' '}
                  <button className="kiro-config-link" title={t('Show in folder')} onClick={() => void api().showItemInFolder(c)}>{c}</button>
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </section>
  );
};
