import React from 'react';
import ReactDOM from 'react-dom/client';
import '@xterm/xterm/css/xterm.css';
/* 主界面的样式（颜色变量、确认框）按字符串内联进这个页面：直接 import 的话 Vite 会把它拆成两个页面共用的 CSS 块，
   主界面里它和组件样式的先后顺序就变了 */
import globalCss from '../styles/global.css?inline';
import './terminal.css';
import { TerminalApp } from './TerminalApp';

const style = document.createElement('style');
style.textContent = globalCss;
document.head.prepend(style);

/* 远程会话的独立终端窗口（主进程 `terminal:open` 开的那个），和主界面是两个页面 —— 不加载 App。 */
ReactDOM.createRoot(document.getElementById('root')!).render(<TerminalApp />);
