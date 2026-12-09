/**
 * **带粘贴块提交：读回原文期间的输入框交接**（第 9 轮审查）。
 *
 * 粘贴块只存了盘上的路径时（重启后恢复的草稿），提交前要先 `readPaste` 读回原文 —— 一次 IPC，主进程被卡住时能等很久。
 * 这期间提交的文字和粘贴块留在输入框里（看得见、按会话落盘，窗口刷新也不丢），**输入框照样能打字、能粘贴、能切会话**。
 * 读完交出去时只清掉**已经提交的那部分**：
 *   - 输入框此刻属于提交时那条会话 → 从当前输入里去掉提交的那段文字，期间新打的字留下；
 *   - 已经切到了别的会话 → 不碰输入框（那是别的会话的草稿），改提交那条会话存着的草稿；
 *   - 粘贴块只删提交带走的、剩下的文字也不再引用的那几块；期间新粘贴的留下。
 *
 * 纯模块（composer 的读写经 `PasteHandoffHost` 传进来），测试直接 import、用假的延迟 readPaste 驱动。
 */

export interface HandoffPaste { seq: number; path: string; content?: string; lines: number; chars: number }

/** 提交的那段文字从草稿里去掉：整段一样 → 空；开头是它 → 去掉开头；中间有它 → 去掉那一处；都不是（期间改了提交的那几个字）→ 原样留着，一个字都不丢 */
export function withoutSubmitted(draft: string, submitted: string): string {
  if (!submitted) return draft;
  if (draft === submitted) return '';
  if (draft.startsWith(submitted)) return draft.slice(submitted.length).replace(/^\s+/, '');
  const at = draft.indexOf(submitted);
  if (at >= 0) return (draft.slice(0, at) + draft.slice(at + submitted.length)).trim();
  return draft;
}

/** 提交带走的粘贴块里，剩下的草稿已经不引用的才删；期间新粘贴的（seq 不在提交的里面）都留下 */
export function remainingPastes<P extends { seq: number }>(blocks: readonly P[], submittedSeqs: ReadonlySet<number>, remainingDraft: string, referenced: (text: string, blocks: readonly P[]) => readonly P[]): P[] {
  const stillUsed = new Set(referenced(remainingDraft, blocks).map((b) => b.seq));
  return blocks.filter((b) => !submittedSeqs.has(b.seq) || stillUsed.has(b.seq));
}

export interface PasteHandoffHost<P extends HandoffPaste> {
  /** 输入框此刻属于哪条会话（切会话后就变了） */
  composerSession(): string | null;
  /** 输入框此刻的文字 / 改输入框（只在输入框还属于提交那条会话时调） */
  readInput(): string;
  writeInput(text: string): void;
  /** 某条会话存着的草稿（输入框已经切走了时用） */
  readDraft(sessionId: string | null): string;
  writeDraft(sessionId: string | null, text: string): void;
  /** 某条会话的草稿粘贴块（按会话落盘） */
  readPastes(sessionId: string | null): P[];
  writePastes(sessionId: string | null, blocks: P[]): void;
  referenced(text: string, blocks: readonly P[]): readonly P[];
}

/** 读回原文之后：交出去之前先把已经提交的那部分从（提交那条会话的）草稿里清掉 */
export function settlePasteHandoff<P extends HandoffPaste>(host: PasteHandoffHost<P>, sessionId: string | null, submittedText: string, submittedSeqs: ReadonlySet<number>): void {
  const here = host.composerSession() === sessionId;
  const draft = here ? host.readInput() : host.readDraft(sessionId);
  const left = withoutSubmitted(draft, submittedText);
  if (here) host.writeInput(left); else host.writeDraft(sessionId, left);
  host.writePastes(sessionId, remainingPastes(host.readPastes(sessionId), submittedSeqs, left, host.referenced));
}

/**
 * 带粘贴块提交的全过程：读回原文（`hydrate`，可能很慢）→ 清掉已提交的那部分 → `deliver` 交出去。
 * 文字在读回期间一直留在草稿里；`deliver` 拿到的是提交那一刻的文字和读回了原文的粘贴块。
 */
export async function handOffWithPastes<P extends HandoffPaste>(
  host: PasteHandoffHost<P>,
  sessionId: string | null,
  submittedText: string,
  submitted: P[],
  hydrate: (blocks: P[]) => Promise<P[]>,
  deliver: (text: string, pastes: P[]) => void,
): Promise<void> {
  const pastes = await hydrate(submitted);
  settlePasteHandoff(host, sessionId, submittedText, new Set(submitted.map((b) => b.seq)));
  deliver(submittedText, pastes);
}
