/**
 * 点聊天区「📦 N」胶囊弹出的小浮层：这条会话的关键产出（OutputsPanel 的紧凑版：文件名 + note），
 * 未显示的折叠在「另有 N 个」里；右键照旧能设为关键 / 不显示 / 取消我的标记。点一行 = 在预览栏打开这个文件（占一个普通文件标签）。
 *
 * 挂在 document.body 上（portal，position: fixed）：不被预览栏、横幅、分屏格子的 overflow 盖住或裁掉；
 * 位置按胶囊算（outputsView.placeOutputsPopover），窗口窄时往里收、不出窗口。点浮层外面 / 按 Esc / 窗口变大小 = 收起。
 */
import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { OutputsPanel } from './OutputsPanel';
import { deletedCount, placeOutputsPopover, type OutputRow, type OutputsList } from '../outputsView';

const WIDTH = 340;

interface Props {
  anchor: { left: number; right: number; top: number; bottom: number };
  list: OutputsList;
  isMac: boolean;
  onOpen(row: OutputRow): void;
  onReveal(row: OutputRow): void;
  onCopy(row: OutputRow): void;
  onMark(row: OutputRow, mark: boolean | null): void;
  /** 「清空已删除（N）」：把列表里已经不在盘上的那几条记录清掉（不弹确认 —— 文件本来就不在了，清的只是记录） */
  onClearDeleted(): void;
  onClose(): void;
}

export const OutputsPopover: React.FC<Props> = ({ anchor, list, isMac, onOpen, onReveal, onCopy, onMark, onClearDeleted, onClose }) => {
  const t = useT();
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    /* capture：分屏格子 / 胶囊自己在冒泡阶段 stopPropagation，也挡不住这里。点胶囊本身交给胶囊（它负责开 / 关） */
    const outside = (e: PointerEvent) => {
      const el = e.target as Element | null;
      if (box.current?.contains(el as Node)) return;
      if (el?.closest?.('.outputs-btn')) return;
      onClose();
    };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', esc);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', esc);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  const deleted = deletedCount(list);
  const place = placeOutputsPopover({ anchor, width: WIDTH, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight });
  return createPortal(
    <div
      ref={box}
      className="outputs-popover"
      role="dialog"
      aria-label={t('Key outputs of this chat')}
      style={{ left: place.left, width: place.width, top: place.top, bottom: place.bottom, maxHeight: place.maxHeight }}
    >
      <div className="outputs-popover-title">
        <span>📦 {t('Key outputs of this chat')}</span>
        {/* 有「已删除」的（含折叠在「另有 N 个」里的）才出现 */}
        {deleted > 0 && (
          <button type="button" className="outputs-clear-deleted" onClick={onClearDeleted} title={t('Remove the entries whose files no longer exist from this list (files on other computers are kept)')}>
            {t('Clear deleted ({n})', { n: deleted })}
          </button>
        )}
      </div>
      <OutputsPanel compact list={list} isMac={isMac} onOpen={onOpen} onReveal={onReveal} onCopy={onCopy} onMark={onMark} />
    </div>,
    document.body,
  );
};
