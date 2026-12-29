/**
 * 终端面板背后的 xterm 实例 —— 按会话各一个，**活得比面板长**：
 * 切走会话、▾ 收起时面板卸载了，但 xterm（连同它的 DOM、内容、滚动位置）留在这里，只是从页面上摘下来；
 * 再显示时整块挂回去（`attachTerminal`）。主进程推来的输出不管面板在不在都写进对应会话的 xterm。
 * ✕ 关闭（`closeTerminalSession`）才断开 ssh、扔掉 xterm。
 *
 * 按键：xterm 自己收（Ctrl+C / Ctrl+G / Tab / 方向键 / Esc 都原样发给远端，`terminalKeyAction` 只留复制粘贴）；
 * 全局快捷键见 `terminalKeys.ts` 的 `isTerminalKeyEvent`。焦点进出报给主进程（`termFocus`），那边据此不拦缩放键、macOS 不让 ⌘W 关窗口。
 */
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { createTerminalPanels, TERMINAL_HEIGHTS_KEY } from './terminalPanel.ts';
import { terminalKeyAction } from './terminalKeys.ts';
import { uiGet, uiSet } from './uiStore';

type Size = { cols: number; rows: number };
export interface TermApi {
  termOpen(sessionId: string, size: Size): Promise<{ ok: boolean; machine?: string; state?: any; error?: string }>;
  termStart(sessionId: string, size: Size): Promise<{ ok: boolean }>;
  termClose(sessionId: string): Promise<void>;
  termInput(sessionId: string, data: string, binary?: boolean): void;
  termResize(sessionId: string, size: Size): void;
  termFocus(focused: boolean): void;
  onTermData(cb: (d: { sessionId: string; data: Uint8Array }) => void): () => void;
  onTermState(cb: (d: { sessionId: string; state: string; code?: number | null; error?: string }) => void): () => void;
  termClipboardRead(): Promise<string>;
  termClipboardWrite(text: string): Promise<void>;
  termToolsList(): Promise<any[]>;
  termToolsSave(tools: unknown): Promise<{ ok: boolean; tools?: any[]; error?: string }>;
  termToolsCheck(sessionId: string): Promise<{ ok: boolean; statuses: Record<string, 'installed' | 'missing' | 'unknown'>; error?: string }>;
  termInstallRequest(sessionId: string, toolId: string): Promise<{ token: string; command: string; name: string } | null>;
  termInstallConfirm(sessionId: string, token: string): Promise<{ ok: boolean }>;
  termInstallCancel(sessionId: string, token: string): Promise<void>;
}
export const termApi = (): TermApi | undefined => (window as any).kiroApi as TermApi | undefined;

export const terminalPanels = createTerminalPanels({
  loadHeights: () => { try { return JSON.parse(uiGet(TERMINAL_HEIGHTS_KEY) || '{}'); } catch { return {}; } },
  saveHeights: (h) => uiSet(TERMINAL_HEIGHTS_KEY, JSON.stringify(h)),
});

/** 断开时写进终端的那一行（面板按当前语言更新它；面板不在时也照写）。 */
export const terminalText = { closed: 'Connection closed' };

interface Xterm { term: Terminal; fit: FitAddon; el: HTMLDivElement; viewportY: number | null; atBottom: boolean }
const xterms = new Map<string, Xterm>();

const PLATFORM = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent) ? 'darwin' : 'other';

let wired = false;
function wireIpc(): void {
  if (wired) return;
  const api = termApi();
  if (!api?.onTermData) return;
  wired = true;
  api.onTermData(({ sessionId, data }) => { xterms.get(sessionId)?.term.write(data); });
  api.onTermState(({ sessionId, state, code, error }) => {
    terminalPanels.setConn(sessionId, { state: state as any, code, error });
    if (state === 'closed') xterms.get(sessionId)?.term.write(`\r\n\x1b[33m${terminalText.closed}\x1b[0m\r\n`);
  });
}

function fitNow(x: Xterm): void {
  if (!x.el.isConnected || !x.el.clientWidth || !x.el.clientHeight) return;
  try { x.fit.fit(); } catch { /* 还没布局好 */ }
}

/** 面板挂上来：第一次就建 xterm、连 ssh；之后只是把原来那块挂回去。 */
export function attachTerminal(sessionId: string, container: HTMLElement): void {
  wireIpc();
  const api = termApi();
  let x = xterms.get(sessionId);
  if (x) {
    container.appendChild(x.el);
    fitNow(x);
    /* 摘下来的时候在哪就回到哪（原来在最底下就继续跟着最底下） */
    if (x.atBottom) x.term.scrollToBottom();
    else if (x.viewportY !== null) x.term.scrollToLine(x.viewportY);
    x.term.refresh(0, x.term.rows - 1);
    return;
  }
  const el = document.createElement('div');
  el.className = 'kx-term-screen';
  container.appendChild(el);
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    fontFamily: "'Cascadia Mono', Consolas, 'SF Mono', Menlo, 'DejaVu Sans Mono', 'Microsoft YaHei UI', monospace",
    scrollback: 5000,
    theme: { background: '#1a1a1a', foreground: '#e8e8e8', cursor: '#e8e8e8', selectionBackground: 'rgba(124, 111, 224, 0.45)' },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(el);
  x = { term, fit, el, viewportY: null, atBottom: true };
  xterms.set(sessionId, x);
  fitNow(x);
  term.attachCustomKeyEventHandler((e) => {
    const action = terminalKeyAction(e, PLATFORM);
    if (action === 'pass') return true;
    if (action === 'native') return false;
    if (e.type === 'keydown') {
      e.preventDefault();
      if (action === 'copy') { const sel = term.getSelection(); if (sel) void api?.termClipboardWrite(sel); }
      else void api?.termClipboardRead().then((text) => { if (text) term.paste(text); });
    }
    return false;
  });
  term.onData((d) => api?.termInput(sessionId, d));
  term.onBinary((d) => api?.termInput(sessionId, d, true));
  term.onResize(({ cols, rows }) => api?.termResize(sessionId, { cols, rows }));
  el.addEventListener('focusin', () => api?.termFocus(true));
  el.addEventListener('focusout', () => api?.termFocus(false));
  void api?.termOpen(sessionId, { cols: term.cols, rows: term.rows }).then((r) => {
    if (!r?.ok) {
      terminalPanels.setConn(sessionId, { state: 'closed', error: r?.error || '' });
      if (r?.error) term.write(`\x1b[31m${r.error}\x1b[0m\r\n`);
      return;
    }
    terminalPanels.setMachine(sessionId, r.machine);
    if (r.state?.state) terminalPanels.setConn(sessionId, r.state);
  });
}

/** 面板卸载（切走会话 / 收起）：xterm 留着，只从页面上摘下来，记下滚动位置。 */
export function detachTerminal(sessionId: string): void {
  const x = xterms.get(sessionId);
  if (!x) return;
  const buf = x.term.buffer.active;
  x.viewportY = buf.viewportY;
  x.atBottom = buf.viewportY >= buf.baseY;
  if (x.el.contains(document.activeElement)) { (document.activeElement as HTMLElement | null)?.blur?.(); termApi()?.termFocus(false); }
  x.el.remove();
}

/** 面板大小变了（拖高度、窗口缩放、预览栏开合）：重新算行列，onResize 再同步到远端。 */
export function fitTerminal(sessionId: string): void {
  const x = xterms.get(sessionId);
  if (x) fitNow(x);
}

export function focusTerminal(sessionId: string): void {
  xterms.get(sessionId)?.term.focus();
}

export function terminalSize(sessionId: string): Size | undefined {
  const x = xterms.get(sessionId);
  return x ? { cols: x.term.cols, rows: x.term.rows } : undefined;
}

/** 「终端」按钮：没开 → 开（面板挂上来时连 ssh）；开着 → 收起 / 显示。 */
export function toggleTerminal(sessionId: string): void {
  terminalPanels.toggle(sessionId);
}

/** ▾ 收起：ssh 留着。 */
export function collapseTerminal(sessionId: string): void {
  terminalPanels.collapse(sessionId);
}

/** ✕ 关闭：断开 ssh、清空面板。 */
export function closeTerminalSession(sessionId: string): void {
  void termApi()?.termClose(sessionId);
  const x = xterms.get(sessionId);
  if (x) {
    if (x.el.contains(document.activeElement)) termApi()?.termFocus(false);
    x.term.dispose();
    x.el.remove();
    xterms.delete(sessionId);
  }
  terminalPanels.close(sessionId);
}

/** 重新连接（断开之后）。 */
export function reconnectTerminal(sessionId: string): void {
  const size = terminalSize(sessionId) || { cols: 80, rows: 24 };
  terminalPanels.setConn(sessionId, { state: 'connecting' });
  void termApi()?.termStart(sessionId, size);
}
