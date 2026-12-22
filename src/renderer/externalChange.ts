/**
 * **右侧预览收到「文件在盘上变了」之后怎么办** —— PURE，有测试（`tests/externalChange.test.ts`）。
 *
 * 主进程按内容哈希判断这次变化是谁写的（`main/writeOrigin.ts`）：
 *   - KiroLex 自己写的（模型的写文件工具、批注写回、改讲稿……）→ 直接重新读，预览标出改了哪里；
 *   - 外部改的（别的编辑器、外部程序、git 切换）→ **也直接实时重新读**（2026-12-22：「文件变了就实时更新」），
 *     一样标出改了哪里；
 *   - 唯一的例外：这份文件上有没提交的批注 / 草稿时外部修改**先问**（标签顶上出提示条「重新加载 / 忽略」）——
 *     草稿按行号挂着，静默重载会让它们对到别的行上，等于丢数据。
 *
 * 流式写入（模型连着改几次）一秒里能来好几个事件，`FileEventCoalescer` 把 ~500ms 内的合成一次，免得每次都闪。
 */
import { marksKeyOf } from './reviewMarksKey.ts';

/** 批注草稿那张表在 ui-state 里的键 —— 和 `components/ReviewPane.tsx` 的 `MARKS_KEY` 是同一个（测试守着） */
export const REVIEW_MARKS_KEY = 'kirolex-review-marks';

export type FileChangeOrigin = 'kirolex' | 'external';

/**
 * 这一次变化怎么处理：`reload` = 重新读进来（visible 的标签当场读，后台的标成待读）；`prompt` = 不读，出提示条。
 * `origin` 缺省（主进程是旧版本、没带来源）按原来的行为直接更新。
 */
export function fileChangeAction(s: { origin: FileChangeOrigin | undefined; pendingMarks: number }): 'reload' | 'prompt' {
  if (s.origin !== 'external') return 'reload';
  return s.pendingMarks > 0 ? 'prompt' : 'reload';
}

/**
 * 重新读盘之后，**读进来的是不是判成 KiroLex 写的那一版**：主进程发「KiroLex 写的」时带着那一版的内容哈希（`expected`），
 * 读回来的结果带着实际读到的那一版（`loaded`，见 `workspace:read` 的 `versionHash`）。从事件发出到真的读盘之间有合并等待，
 * 用户这期间在别的编辑器里存了，读到的就是外部那一版 —— 这时按外部修改处理：没有草稿就照常换上（外部修改也实时更新），
 * 有草稿才 `prompt`（留着旧预览、出提示条）。
 * 没有 `expected`（不是这条路触发的读：手动刷新、点「重新加载」、开回来的标签）就照常换上。读到的版本说不清（`loaded` 缺）也当对不上。
 */
export function loadedVersionAction(s: { expected?: string; loaded?: string | null; pendingMarks: number }): 'accept' | 'prompt' {
  if (!s.expected) return 'accept';
  if (s.loaded && s.loaded === s.expected) return 'accept';
  return fileChangeAction({ origin: 'external', pendingMarks: s.pendingMarks }) === 'reload' ? 'accept' : 'prompt';
}

/** 一份存档里有几条没提交的批注 / 草稿：非空的意见框、删除标记、整篇意见各算一条。 */
export function countSavedMarks(saved: unknown): number {
  if (!saved || typeof saved !== 'object') return 0;
  const s = saved as { drafts?: Record<string, unknown>; dropped?: unknown[]; whole?: unknown };
  let n = 0;
  for (const v of Object.values(s.drafts || {})) if (String(v ?? '').trim()) n += 1;
  if (Array.isArray(s.dropped)) n += s.dropped.length;
  if (String(s.whole ?? '').trim()) n += 1;
  return n;
}

/**
 * 这条会话、这份文件名下有几条没提交的批注 / 草稿（`kirolex-review-marks` 那张表，见 `reviewMarksKey.ts`）。
 * **只读** —— 旧存档（只按路径存的）也认，但不认领、不搬，那是 ReviewPane 打开时的事。
 */
export function pendingMarksIn(all: Record<string, unknown> | null | undefined, sessionId: string | null | undefined, path: string): number {
  const table = all || {};
  const own = table[marksKeyOf(sessionId, path)];
  if (own !== undefined) return countSavedMarks(own);
  return countSavedMarks(table[path]);
}

/**
 * 按文件合并一串变化事件：最后一次到达后 `delayMs` 没有新的才发出去（发的是最后那一个）；
 * 一直有新的也最多等 `maxWaitMs` —— 模型一口气写一分钟，预览不能一分钟不动。
 */
export class FileEventCoalescer<E> {
  private emit: (key: string, ev: E) => void;
  private delayMs: number;
  private maxWaitMs: number;
  private pending = new Map<string, { ev: E; first: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(emit: (key: string, ev: E) => void, opts: { delayMs?: number; maxWaitMs?: number } = {}) {
    this.emit = emit;
    this.delayMs = opts.delayMs ?? 500;
    this.maxWaitMs = opts.maxWaitMs ?? 1500;
  }

  push(key: string, ev: E): void {
    const now = Date.now();
    const cur = this.pending.get(key);
    if (cur) clearTimeout(cur.timer);
    const first = cur ? cur.first : now;
    const wait = Math.max(0, Math.min(this.delayMs, first + this.maxWaitMs - now));
    const timer = setTimeout(() => {
      const p = this.pending.get(key);
      this.pending.delete(key);
      if (p) this.emit(key, p.ev);
    }, wait);
    this.pending.set(key, { ev, first, timer });
  }

  dispose(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}
