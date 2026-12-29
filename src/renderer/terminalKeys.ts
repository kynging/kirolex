/**
 * 终端面板里哪些键**不**交给远端 —— 纯函数（`terminalRegistry.ts` 的 `attachCustomKeyEventHandler` 用）。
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

/**
 * 这次按键是不是在终端面板（xterm）里按的 —— 是的话 KiroLex 自己挂在 window / document 上的快捷键一律不处理
 * （⌘F 搜索、⌘W 关预览标签、⌘1–9、⌘A 全选、Esc 关浮层……），全交给终端。点回输入框就又归 KiroLex。
 */
export function isTerminalKeyEvent(e: { target: EventTarget | null }): boolean {
  const el = e.target as { closest?: (sel: string) => unknown } | null;
  return !!el && typeof el.closest === 'function' && !!el.closest('.kx-term-screen');
}
