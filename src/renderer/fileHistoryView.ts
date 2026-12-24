/**
 * 预览栏「🕘 历史」弹窗的显示逻辑（纯函数，测试 `tests/fileHistory.test.ts`）：某一版怎么预览、来源怎么说、大小怎么写。
 * 历史版本本身由主进程存（main/fileHistory.ts），这里只管显示。
 */

export interface HistoryEntry { id: string; at: number; size: number; reason: string; blob: string }

/**
 * 这一版怎么预览：docx / pptx / pdf（预览栏的 `isDeckPath` 认的那些，调用方传 `isDeck`）走 deck 预览（只读）/
 * Markdown 渲染 / 纯文本 / 看不了（二进制）
 */
export function historyPreviewKind(filePath: string, hasText: boolean, isDeck: boolean): 'markdown' | 'text' | 'deck' | 'none' {
  if (isDeck) return 'deck';
  if (!hasText) return 'none';
  const ext = (String(filePath || '').split(/[\\/]/).pop() || '').split('.').pop()?.toLowerCase() || '';
  return ext === 'md' || ext === 'markdown' ? 'markdown' : 'text';
}

/** 这一版是在什么之前存的 —— 英文原文，渲染时过 t()（中文在 i18nZh/review.ts） */
export function historyReasonKey(reason: string): string {
  switch (reason) {
    case 'model': return 'Before the model edited it';
    case 'kirolex': return 'Before KiroLex wrote it';
    case 'external': case 'changed': return 'Before it changed on disk';
    case 'restore': return 'Before a restore';
    case 'seen': return 'As it was then';
    case 'base': return 'Baseline for tracked changes (kept until you finalize)';
    default: return 'Earlier version';
  }
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');
/** 版本列表上的时间：今天的写到秒（几秒内连着改两次也分得清），今年的写月-日 时:分，更早的写年-月-日 时:分 */
export function historyWhen(ts: number, now: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  const n = new Date(now);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.toDateString() === n.toDateString()) return `${hm}:${pad2(d.getSeconds())}`;
  if (d.getFullYear() === n.getFullYear()) return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`;
}

/**
 * 右边预览现在该显示什么：只认**和当前选中的那一版对得上**的内容（切到另一版时旧的正文立刻不算数）——
 * 没选 = none；读回来之前 = loading；读失败 = error；对上了 = ok。只有 ok 才能点「恢复这一版」。
 */
export function historyViewState(sel: string | null, view: { id: string; ok: boolean } | null): 'none' | 'loading' | 'ok' | 'error' {
  if (!sel) return 'none';
  if (!view || view.id !== sel) return 'loading';
  return view.ok ? 'ok' : 'error';
}
