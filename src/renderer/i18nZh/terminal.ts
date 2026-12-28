/** 远程会话的独立终端窗口（`terminal/TerminalApp.tsx`）和输入框旁 `>_` 的中文文案。key 是英文原文（约定见 `src/renderer/i18n.ts`）。 */
export const ZH_TERMINAL: Record<string, string> = {
  'Open a terminal on {host}': '在 {host} 上打开终端',
  'Connection closed': '连接已断开',
  'Connection closed: {error}': '连接已断开：{error}',
  'Reconnect': '重新连接',
  'More': '更多',
  'Terminal tools': '终端工具',
  'Terminal tools…': '终端工具…',
  'Each tool: a check command (exit code 0 = installed), an install command and a hint. Stored only on this computer.':
    '每一项：检查命令（退出码 0 = 已安装）、安装命令、提示文字。只存在这台电脑上。',
  'No tools yet. Add one with + Add.': '还没有工具。点「＋ 添加」加一个。',
  'Could not run the checks: {error}': '检查没跑成：{error}',
  'Could not save: {error}': '没存上：{error}',
  'Not checked': '未检查',
  'Installed': '已安装',
  'Not installed yet': '未安装',
  'Check command': '检查命令',
  'Install command': '安装命令',
  'Hint': '提示文字',
  'Name and install command are required.': '名字和安装命令必须填。',
  'Install {name}?': '安装 {name}？',
  'This types the install command below into this terminal and runs it on {machine}. You will see its output in the terminal.':
    '会把下面这条安装命令输入到这个终端里，在 {machine} 上执行。输出就显示在终端里。',
  'Not connected: reconnect first, then install again.': '没连着：先重新连接，再点安装。',
  'This tool is no longer in the list.': '这个工具已经不在列表里了。',
  'Remove {name}?': '删掉 {name}？',
  'This only removes it from this list. Nothing is uninstalled on the machine.': '只是从这个列表里删掉，不会在那台机器上卸载任何东西。',
};
