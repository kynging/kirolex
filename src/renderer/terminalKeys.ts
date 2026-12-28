/**
 * 终端窗口里哪些键**不**交给远端 —— 纯函数（`terminal/TerminalApp.tsx` 的 `attachCustomKeyEventHandler` 用）。
 *
 * 原则：所有按键原样透传（Ctrl+C / Ctrl+D / Ctrl+G 0x07 / Ctrl+X 0x18 / Ctrl+W / 方向键 / Tab……），只留复制粘贴：
 *   · macOS：⌘ 组合键一律不碰（`native`）—— 默认菜单的 ⌘C / ⌘V / ⌘W 照常（xterm 自己接 copy / paste 事件），
 *     而 ⌘ 本来就不是终端用的键；
 *   · Windows / Linux：Ctrl+C 是中断，不能拿来复制，所以和常见终端一样用 Ctrl+Shift+C / Ctrl+Shift+V（外加 Shift+Insert 粘贴）。
 */
export type TerminalKeyAction = 'pass' | 'native' | 'copy' | 'paste';

export interface KeyLike { key: string; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }

export function terminalKeyAction(e: KeyLike, platform: string): TerminalKeyAction {
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (platform === 'darwin') return e.metaKey ? 'native' : 'pass';
  if (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey) {
    if (key === 'c') return 'copy';
    if (key === 'v') return 'paste';
  }
  if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && key === 'Insert') return 'paste';
  return 'pass';
}
