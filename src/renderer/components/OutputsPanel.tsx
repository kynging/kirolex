/**
 * 「📦 产出」列表：这条会话的关键产出文件（sessionOutputs.ts 算好的列表，IPC `outputs:list`），显示在聊天区「📦 N」胶囊弹出的浮层里（OutputsPopover.tsx）。
 *
 * 每行：文件名、模型的 note；所在目录（短写）、最后修改时间、改过几次在下面一行（`compact` 时放进悬停提示）。最近修改的在上。点一下 = 在预览栏开新标签（已开就切过去）。
 * 文件不在了：删除线 +「已删除」（别的电脑写的、这台上没有：「本机没有」）。底部「另有 N 个文件未显示 ▸」展开后灰色列出其余的。
 * 右键：在 Finder / 资源管理器中显示、复制路径、设为关键 / 不显示在列表（按文件落盘，永远优先）。**不提供删除文件。**
 */
import React, { useEffect, useRef, useState } from 'react';
import { useT } from '../hooks/useLang';
import { placeMenu } from '../menuPlacement';
import { shortWhen, type OutputRow, type OutputsList } from '../outputsView';
import { FileKindIcon } from './FileKindIcon';
import { isTerminalKeyEvent } from '../terminalKeys.ts';

interface Props {
  list: OutputsList;
  /** 浮层里用：每行只有文件名 + note，目录 / 时间 / 次数放进悬停提示 */
  compact?: boolean;
  isMac: boolean;
  onOpen(row: OutputRow): void;
  onReveal(row: OutputRow): void;
  onCopy(row: OutputRow): void;
  /** true = 设为关键，false = 不显示在列表，null = 回到默认判定（去掉用户标记） */
  onMark(row: OutputRow, mark: boolean | null): void;
}

const Menu: React.FC<{ x: number; y: number; onClose(): void; children: React.ReactNode }> = ({ x, y, onClose, children }) => {
  const box = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPlace(placeMenu({ x, y, width: r.width, height: r.height, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }));
  }, [x, y]);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !isTerminalKeyEvent(e)) onClose(); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [onClose]);
  return (
    <div ref={box} className="context-menu" role="menu"
      style={place ? { left: place.left, top: place.top } : { left: x, top: y, visibility: 'hidden' }}>
      {children}
    </div>
  );
};

export const OutputsPanel: React.FC<Props> = ({ list, compact, isMac, onOpen, onReveal, onCopy, onMark }) => {
  const t = useT();
  const [showHidden, setShowHidden] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; row: OutputRow } | null>(null);
  const now = Date.now();
  const shown = list.rows.filter((r) => r.shown);
  const hidden = list.rows.filter((r) => !r.shown);

  const row = (r: OutputRow) => {
    const missing = r.state !== 'ok';
    const by = r.by === 'user' ? t('You marked this') : r.by === 'model' ? t('Marked by the model') : '';
    return (
      <div
        key={r.key}
        role="listitem"
        className={`outputs-row${r.shown ? '' : ' muted'}${missing ? ' missing' : ''}`}
        title={[r.path, compact ? [r.dir, shortWhen(r.lastAt, now), r.writes > 0 ? t('edited {n}×', { n: r.writes }) : ''].filter(Boolean).join(' · ') : '', by, missing ? (r.state === 'absent' ? t('This file is not on this computer') : t('This file has been deleted')) : ''].filter(Boolean).join('\n')}
        onClick={() => { if (!missing) onOpen(r); }}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, row: r }); }}
      >
        <div className="outputs-row-main">
          {/* 文件类型图标（FileKindIcon.tsx，内联 SVG 16×16）：固定宽度，和文件名垂直居中 */}
          <span className="outputs-icon" aria-hidden="true"><FileKindIcon name={r.name} size={16} /></span>
          <span className="outputs-name">{r.name}</span>
          {missing && <span className="outputs-gone">{r.state === 'absent' ? t('Not on this computer') : t('Deleted')}</span>}
        </div>
        {r.note && <div className="outputs-note">{r.note}</div>}
        {!compact && <div className="outputs-meta">
          <span className="outputs-dir">{r.dir}</span>
          <span>{shortWhen(r.lastAt, now)}</span>
          {r.writes > 0 && <span>{t('edited {n}×', { n: r.writes })}</span>}
        </div>}
      </div>
    );
  };

  return (
    <div className="outputs-panel" role="list" aria-label={t('Key outputs of this chat')}>
      {shown.length === 0 && <div className="workspace-hint">{t('No key outputs yet. Files the model writes that are not key outputs are listed below.')}</div>}
      {shown.map(row)}
      {hidden.length > 0 && (
        <button type="button" className="outputs-more" onClick={() => setShowHidden((v) => !v)} aria-expanded={showHidden}>
          {t('{n} more files not shown', { n: hidden.length })} {showHidden ? '▾' : '▸'}
        </button>
      )}
      {showHidden && hidden.map(row)}
      {menu && (
        <Menu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {menu.row.state === 'ok' && (
            <div className="context-menu-item" role="menuitem" onClick={() => { onReveal(menu.row); setMenu(null); }}>
              {isMac ? t('Show in Finder') : t('Show in Explorer')}
            </div>
          )}
          <div className="context-menu-item" role="menuitem" onClick={() => { onCopy(menu.row); setMenu(null); }}>{t('Copy path')}</div>
          {menu.row.shown
            ? <div className="context-menu-item" role="menuitem" onClick={() => { onMark(menu.row, false); setMenu(null); }}>{t('Hide from the list')}</div>
            : <div className="context-menu-item" role="menuitem" onClick={() => { onMark(menu.row, true); setMenu(null); }}>{t('Mark as key output')}</div>}
          {menu.row.by === 'user' && (
            <div className="context-menu-item" role="menuitem" onClick={() => { onMark(menu.row, null); setMenu(null); }}>{t('Undo my mark (back to the model / default rule)')}</div>
          )}
        </Menu>
      )}
    </div>
  );
};
