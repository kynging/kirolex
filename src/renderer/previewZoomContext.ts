import { createContext, useContext } from 'react';

/**
 * 预览栏此刻的缩放（`previewZoom.ts`）：`z` = 现在的倍数（排版按它，跟手）；`draw` = 停下来之后的倍数（PDF 按它重画高清 canvas、
 * 重排文字层 —— 连续滚轮缩放时不每一帧都重画）。没有 Provider（🕘 历史等别处的预览）= 1。
 */
export const PreviewZoomContext = createContext<{ z: number; draw: number }>({ z: 1, draw: 1 });
export const usePreviewZoom = () => useContext(PreviewZoomContext);
