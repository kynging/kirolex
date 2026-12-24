/**
 * 预览栏「🕘 历史」弹窗：这份文件存下来的历史版本（main/fileHistory.ts，覆盖前自动存的），左边一列时间，右边只读预览，
 * 「恢复这一版」= 主进程先把当前内容也存一版，再写回那一版（预览随后按 KiroLex 写入更新并标出改动）。
 * 文本 / Markdown 直接显示；docx / pptx / pdf 走 deck 预览（不给会话 = 只读，blob 本身也是只读文件）。
 */
import React, { useEffect, useState } from 'react';
import { useT } from '../hooks/useLang';
import { MarkdownView } from './ChatArea';
import { ReviewPane, isDeckPath } from './ReviewPane';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { formatBytes, historyPreviewKind, historyReasonKey, historyViewState, historyWhen, type HistoryEntry } from '../fileHistoryView';

interface Props {
  sessionId: string | null | undefined;
  path: string;
  onClose(): void;
  /** 恢复成功之后（重新读一下预览） */
  onRestored(): void;
  /** 「与当前比较」：把这一版临时当基准，在预览里显示所有修订（修订模式；不改钉住的基准） */
  onCompare?(id: string, at: number): void;
}

export const FileHistoryDialog: React.FC<Props> = ({ sessionId, path, onClose, onRestored, onCompare }) => {
  const t = useT();
  const [list, setList] = useState<HistoryEntry[] | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  /** 读回来的那一版（`id` = 它是哪一版；`ok: false` = 读失败）—— 只有 id 和当前选中的对得上才显示（historyViewState） */
  const [view, setView] = useState<{ id: string; ok: boolean; text?: string; blob?: string } | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [error, setError] = useState('');
  const name = path.split(/[\\/]/).pop() || path;

  useEffect(() => {
    let live = true;
    void window.kiroApi.historyList?.(sessionId, path).then((l) => {
      if (!live) return;
      setList(l || []);
      if (l?.length) setSel(l[0].id);
    }).catch(() => { if (live) setList([]); });
    return () => { live = false; };
  }, [sessionId, path]);

  useEffect(() => {
    /* 换了选中的那一版：旧的正文马上收起（显示「读取中」），读回来的不是这一版就不认 */
    setView(null);
    if (!sel) return;
    let live = true;
    void window.kiroApi.historyRead?.(sessionId, path, sel)
      .then((r) => { if (live) setView(r?.ok ? { id: sel, ok: true, text: r.text, blob: r.blob } : { id: sel, ok: false }); })
      .catch(() => { if (live) setView({ id: sel, ok: false }); });
    return () => { live = false; };
  }, [sel, sessionId, path]);

  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !confirm) onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose, confirm]);

  const now = Date.now();
  const picked = list?.find((v) => v.id === sel) || null;
  const viewState = historyViewState(sel, view);
  /** 只有和当前选中的那一版对得上、读成功了的才显示 */
  const shown = viewState === 'ok' ? view : null;
  const kind = shown ? historyPreviewKind(path, typeof shown.text === 'string', !!shown.blob && isDeckPath(shown.blob)) : 'none';

  const restore = () => {
    if (!picked || viewState !== 'ok') return;
    setConfirm({
      title: t('Restore this version'),
      message: t('Replace {name} with the version from {when}?\nThe current content is saved as a history version first, so you can restore it again.', { name, when: historyWhen(picked.at, now) }),
      confirmLabel: t('Restore this version'),
      onConfirm: () => {
        void window.kiroApi.historyRestore?.(sessionId, path, picked.id).then((r) => {
          if (r?.ok) { onRestored(); onClose(); return; }
          /* 主进程拒绝恢复：当前内容存不下来（也不在历史里）—— 恢复了就再也找不回现在这一版 */
          if (r?.error === 'current-not-saved') setError(t('Not restored: the current content could not be saved as a history version first, and restoring would lose it. Nothing was changed.'));
          else if (r?.error === 'version-not-found') setError(t('This version is no longer available.'));
          else setError(t('Restore failed: {error}', { error: r?.error || '' }));
        });
      },
    });
  };

  return (
    <div className="overlay file-history-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="file-history-dialog" role="dialog" aria-label={t('🕘 History')}>
        <div className="file-history-head">
          <span className="file-history-title">{t('🕘 History of {name}', { name })}</span>
          <button type="button" className="settings-close" onClick={onClose} title={t('Close')}>✕</button>
        </div>
        <div className="file-history-body">
          <div className="file-history-list" role="listbox" aria-label={t('Versions')}>
            {list === null && <div className="workspace-hint">{t('Loading…')}</div>}
            {list?.length === 0 && (
              <div className="workspace-hint">{t('No history yet. KiroLex keeps the old content automatically every time this file is overwritten (up to 10 versions, for 30 days).')}</div>
            )}
            {list?.map((v) => (
              <button
                type="button"
                key={v.id}
                role="option"
                aria-selected={v.id === sel}
                className={`file-history-item${v.id === sel ? ' active' : ''}`}
                onClick={() => setSel(v.id)}
              >
                <span className="file-history-when">{historyWhen(v.at, now)}</span>
                <span className="file-history-meta">{t(historyReasonKey(v.reason))} · {formatBytes(v.size)}</span>
              </button>
            ))}
          </div>
          <div className="file-history-preview">
            {picked && (
              <div className="file-history-bar">
                <span>{t('Read-only: the version from {when}', { when: historyWhen(picked.at, now) })}</span>
                {onCompare && (
                  <button type="button" className="pv-ext-btn" title={t('Show all changes between this version and the current one in the preview (the pinned baseline is not changed; close the comparison to go back)')}
                    onClick={() => onCompare(picked.id, picked.at)}>{t('Compare with current')}</button>
                )}
                <button type="button" className="pv-ext-btn primary" onClick={restore} disabled={viewState !== 'ok'}>{t('Restore this version')}</button>
              </div>
            )}
            {error && <div className="workspace-hint">⚠️ {error}</div>}
            <div className="file-history-content">
              {viewState === 'loading' && <div className="workspace-hint">{t('Loading…')}</div>}
              {viewState === 'error' && <div className="workspace-hint">⚠️ {t('This version could not be read.')}</div>}
              {shown && kind === 'markdown' && <div className="workspace-viewer-md"><MarkdownView content={shown.text || ''} /></div>}
              {shown && kind === 'text' && <pre className="file-history-pre">{shown.text}</pre>}
              {/* 0 字节的一版（文件被清空过）：说一句，不然看着像没加载出来 */}
              {shown && (kind === 'text' || kind === 'markdown') && shown.text === '' && <div className="workspace-hint">{t('(empty file)')}</div>}
              {/* 不给 sessionId：没有批注 / 改写入口，只读（blob 本身也是只读文件） */}
              {shown && kind === 'deck' && shown.blob && <ReviewPane key={shown.blob} path={shown.blob} />}
              {shown && kind === 'none' && <div className="workspace-hint">{t('This version cannot be previewed here, but it can still be restored.')}</div>}
            </div>
          </div>
        </div>
      </div>
      <ConfirmDialog request={confirm} onClose={() => setConfirm(null)} />
    </div>
  );
};
