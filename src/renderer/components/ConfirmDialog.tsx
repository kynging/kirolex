import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../hooks/useLang';

/**
 * In-app replacement for `window.confirm`.
 *
 * WHY this exists rather than the one-liner: `window.confirm` BLOCKS the renderer's
 * main thread until the browser process has run a native modal. While blocked the
 * renderer services nothing at all -- no streaming chunks, no IPC replies, no
 * repaint -- and if the modal cannot be presented (a window in a bad state, a
 * reload landing mid-dialog) the thread stays parked with zero CPU and no way out.
 * That is exactly the shape KiroLex was seen frozen in: `CrRendererMain` sitting in
 * `mach_msg2_trap` for every sample of a macOS hang report while nothing burned CPU.
 * A React overlay cannot do that: the handler returns immediately and the decision
 * arrives later as a normal state update.
 *
 * Secondary reasons: a native dialog cannot be styled to match the app, shows the
 * Electron binary's name to the user, and cannot carry the multi-line explanation
 * that a destructive action deserves.
 *
 * The markup reuses `.overlay` / `.permission-dialog` / `.actions` / `.btn`, the same
 * classes as the existing project-delete confirmation, so there is one visual
 * language for "are you sure" and no new CSS.
 */
export interface ConfirmRequest {
  /** Short heading, e.g. '🗑 丢弃草稿'. */
  title: string;
  /** Body text. Newlines are preserved, so a consequence can go on its own line. */
  message: string;
  /**
   * 要人逐字核对的全文（例如要在本机执行的命令）：放进一个可滚动、会换行的等宽区域，弹窗限高，
   * 再长按钮也始终看得见。不给 = 和原来一样。
   */
  detail?: string;
  /**
   * 全文按字段分段显示（每段一个小标题；`code` = 用等宽代码块，例如要在本机执行的命令）。给了它就不再显示 `detail` 那一整块，
   * 但「复制全文」复制的仍是 `detail`。
   */
  detailSections?: Array<{ label: string; text: string; code?: boolean }>;
  /** Label of the button that performs the action. Defaults to '确定'. */
  confirmLabel?: string;
  /** Label of the dismissing button. Defaults to '取消'. */
  cancelLabel?: string;
  /** Paint the confirm button red. Use for anything irreversible. */
  destructive?: boolean;
  /** 可选的一个复选框（例如接管定时任务时的「立刻补跑一次」）：勾没勾交给 `onConfirm`。不给就没有。 */
  checkbox?: { label: string; defaultChecked?: boolean };
  /** Run when confirmed. The dialog closes first, so this may itself open another.
   *  `checked`: the checkbox state when there is one (otherwise false). */
  onConfirm: (checked: boolean) => void;
}

interface ConfirmDialogProps {
  /** The pending question, or null when nothing is being asked. */
  request: ConfirmRequest | null;
  /** Clear the pending question. Called for cancel, Esc, overlay click and confirm. */
  onClose: () => void;
}

export const ConfirmDialog: React.FC<ConfirmDialogProps> = ({ request, onClose }) => {
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const t = useT();
  const [checked, setChecked] = useState(false);
  useEffect(() => { setChecked(!!request?.checkbox?.defaultChecked); }, [request]);
  const [copied, setCopied] = useState(false);
  useEffect(() => { setCopied(false); }, [request]);
  const copyDetail = useCallback(() => {
    const text = request?.detail;
    if (!text) return;
    void navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }, () => { /* 复制不了就算了 */ });
  }, [request]);

  const accept = useCallback(() => {
    const run = request?.onConfirm;
    // Close FIRST: the action may replace this dialog with another one, and it must
    // not be torn down by our own onClose afterwards.
    onClose();
    run?.(!!request?.checkbox && checked);
  }, [request, onClose, checked]);

  // Keyboard: Esc cancels, Enter confirms. Bound on the document because the dialog
  // is mounted next to the tree it interrupts, not inside it.
  useEffect(() => {
    if (!request) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      else if (e.key === 'Enter') { e.preventDefault(); accept(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [request, accept, onClose]);

  // Focus the confirming button so Space/Enter work without a click, and so focus is
  // not left behind in the element that opened the dialog.
  useEffect(() => {
    if (request) requestAnimationFrame(() => confirmRef.current?.focus());
  }, [request]);

  if (!request) return null;
  return (
    <>
      <div className="overlay" onClick={onClose} />
      {/*
        限高（约窗口 90%）：标题和按钮行固定看得见，中间（说明 + 全文）单独滚动 —— 再长的全文也不会把按钮挤出窗口
        （2026-12-22：1280×720 远程桌面上定时任务的确认框「根本看不全内容」）。
      */}
      <div className={`permission-dialog confirm-dialog${request.detail || request.detailSections ? ' has-detail' : ''}`} role="dialog" aria-modal="true" aria-label={request.title}>
        <h3>{request.title}</h3>
        <div className="confirm-dialog-body">
          {/* pre-wrap so the caller can put the consequence on its own line. */}
          <p style={{ whiteSpace: 'pre-wrap' }}>{request.message}</p>
          {request.checkbox && (
            <label className="confirm-dialog-check">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              {request.checkbox.label}
            </label>
          )}
          {request.detail && (
            <div className="confirm-dialog-copy-row">
              <button type="button" className="confirm-dialog-copy" onClick={copyDetail}>{copied ? t('Copied') : t('Copy full text')}</button>
            </div>
          )}
          {request.detailSections ? (
            <div className="confirm-dialog-sections">
              {request.detailSections.map((s, i) => (
                <div className="confirm-dialog-section" key={i}>
                  <div className="confirm-dialog-section-label">{s.label}</div>
                  {s.code
                    ? <pre className="confirm-dialog-detail confirm-dialog-code">{s.text}</pre>
                    : <div className="confirm-dialog-section-text">{s.text}</div>}
                </div>
              ))}
            </div>
          ) : request.detail && <pre className="confirm-dialog-detail">{request.detail}</pre>}
        </div>
        <div className="actions">
          <button className="btn deny" onClick={onClose}>
            {request.cancelLabel || t('Cancel')}
          </button>
          <button
            ref={confirmRef}
            className="btn allow"
            onClick={accept}
            style={request.destructive ? { background: '#ef5350' } : undefined}
          >
            {request.confirmLabel || t('OK')}
          </button>
        </div>
      </div>
    </>
  );
};

export default ConfirmDialog;
