import { contextBridge, ipcRenderer } from 'electron';

/**
 * 远程会话终端窗口（`src/renderer/terminal/`）自己的 preload —— 只给这一个窗口用，主窗口拿不到这些读写接口。
 * 主进程按发送方窗口找到对应的那条 ssh（`index.ts` 的 `terminalOf`），别的窗口发来的一律不理。
 */
type Size = { cols: number; rows: number };

contextBridge.exposeInMainWorld('kiroTerminal', {
  init: () => ipcRenderer.invoke('term:init'),
  /** 连接（断开之后再调 = 重新连接）。 */
  start: (size: Size) => ipcRenderer.invoke('term:start', size),
  /** 用户敲的键。`binary`：xterm onBinary 给的逐字节字符串。 */
  input: (data: string, binary?: boolean) => ipcRenderer.send('term:input', data, binary === true),
  resize: (size: Size) => ipcRenderer.send('term:resize', size),
  onData: (callback: (data: Uint8Array) => void) => {
    const handler = (_event: unknown, data: Uint8Array) => callback(data);
    ipcRenderer.on('term:data', handler);
    return () => { ipcRenderer.removeListener('term:data', handler); };
  },
  onState: (callback: (state: { state: string; code?: number | null; error?: string }) => void) => {
    const handler = (_event: unknown, state: any) => callback(state);
    ipcRenderer.on('term:state', handler);
    return () => { ipcRenderer.removeListener('term:state', handler); };
  },
  clipboardRead: () => ipcRenderer.invoke('term:clipboard-read'),
  clipboardWrite: (text: string) => ipcRenderer.invoke('term:clipboard-write', text),
  toolsList: () => ipcRenderer.invoke('term:tools-list'),
  toolsSave: (tools: unknown) => ipcRenderer.invoke('term:tools-save', tools),
  toolsCheck: () => ipcRenderer.invoke('term:tools-check'),
  installRequest: (toolId: string) => ipcRenderer.invoke('term:install-request', toolId),
  installConfirm: (token: string) => ipcRenderer.invoke('term:install-confirm', token),
  installCancel: (token: string) => ipcRenderer.invoke('term:install-cancel', token),
});
