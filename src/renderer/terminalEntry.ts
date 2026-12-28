/**
 * 输入框旁那颗 `>_`（在远端机器上打开终端）该不该显示 —— 纯函数。
 *
 * 只给**远程 Linux 会话**：本机会话没有它（本机有自己的终端），远程 Windows 也没有（终端那条路是
 * `ssh -tt` + 远端 sh / stty，Windows 上跑不了）。KiroLex 的远端机器现在都按 Linux 跑（`hostOps.ts` 的 SshHost 是 unix 命令），
 * 所以只有明确标成 Windows 的才排除。会话没连上也显示：终端自己建 ssh，不借会话的执行器。
 */
export interface TerminalEntryInput {
  sessionId?: string | null;
  /** 会话的远端机器（给人看的名字或 host）；本机会话没有。 */
  remoteHost?: string | null;
  /** 远端系统，知道的话（`windows` / `win32` 不给终端）。 */
  remoteOs?: string | null;
}

export function terminalEntryFor(s: TerminalEntryInput): { host: string } | null {
  if (!s.sessionId) return null;
  const host = String(s.remoteHost || '').trim();
  if (!host) return null;
  if (/^win/i.test(String(s.remoteOs || '').trim())) return null;
  return { host: host.replace(/^[^@]*@/, '') };
}
