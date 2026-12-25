import React from 'react';
import { useT } from '../hooks/useLang';
import { ZOOM_STEPS, stepZoom, zoomFactor, type ZoomValue } from '../previewZoom';

/**
 * 预览栏工具条上的缩放控件 ——「−」「适合宽度 / 125% ▾」「＋」（照 Word / 浏览器 PDF 查看器）。
 * 下拉里是「适合宽度」（默认）+ 各档位；滚轮缩出来的不在档位上的比例（比如 137%）临时加一项显示出来。
 */
export const PreviewZoomControl: React.FC<{ value: ZoomValue; onChange: (v: ZoomValue) => void }> = ({ value, onChange }) => {
  const t = useT();
  const f = zoomFactor(value);
  const custom = value !== 'fit' && !ZOOM_STEPS.some((s) => Math.abs(s - f) < 0.001);
  return (
    <div className="pv-zoom-ctl" role="group" aria-label={t('Zoom')}
      title={t('Zoom the preview (Ctrl/⌘ + scroll wheel or pinch inside the preview; Ctrl/⌘ + = / − / 0 while the preview has focus)')}>
      <button type="button" className="text-btn pv-zoom-btn" title={t('Zoom out')} aria-label={t('Zoom out')}
        disabled={f <= ZOOM_STEPS[0] + 0.001}
        onClick={() => onChange(stepZoom(value, -1))}>−</button>
      <select className="pv-zoom-select" aria-label={t('Zoom')} value={value === 'fit' ? 'fit' : String(f)}
        onChange={(e) => onChange(e.target.value === 'fit' ? 'fit' : Number(e.target.value))}>
        <option value="fit">{t('Fit width')}</option>
        {ZOOM_STEPS.map((s) => <option key={s} value={String(s)}>{Math.round(s * 100)}%</option>)}
        {custom && <option value={String(f)}>{Math.round(f * 100)}%</option>}
      </select>
      <button type="button" className="text-btn pv-zoom-btn" title={t('Zoom in')} aria-label={t('Zoom in')}
        disabled={f >= ZOOM_STEPS[ZOOM_STEPS.length - 1] - 0.001}
        onClick={() => onChange(stepZoom(value, 1))}>＋</button>
    </div>
  );
};
