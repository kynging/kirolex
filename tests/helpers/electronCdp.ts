/**
 * 真起 KiroLex（构建好的 dist/）跑集成测试用的几样小工具（tests/sendLossE2e.test.ts）：
 *   - 沙盒 HOME（~/.kirolex 在临时目录里，绝不碰真的那份）；
 *   - Electron 带 `--remote-debugging-port`（渲染层，Chrome DevTools 协议）和 `--inspect`（主进程，Node inspector）起来；
 *   - 一个最小的 CDP 客户端（Node 自带的 WebSocket）：Runtime.evaluate、Input.*、Page.reload。
 * 不 import electron；测试进程只是个外部驱动。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 轮询直到 cond 为真（不靠固定等待，见 AGENTS.md §5.2） */
export async function waitFor<T>(cond: () => Promise<T> | T, what: string, timeoutMs = 30_000, everyMs = 150): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const v = await cond();
      if (v) return v;
    } catch (err) { last = err; }
    if (Date.now() > until) throw new Error(`等不到：${what}${last ? `（最后一次出错：${String((last as any)?.message || last)}）` : ''}`);
    await sleep(everyMs);
  }
}

export class Cdp {
  private ws: WebSocket;
  private seq = 0;
  private pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  readonly opened: Promise<void>;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => {
      this.ws.onopen = () => resolve();
      this.ws.onerror = () => reject(new Error(`CDP 连不上 ${url}`));
    });
    this.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id === undefined) return;
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.rej(new Error(m.error.message)); else p.res(m.result);
    };
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async eval<T = unknown>(expression: string): Promise<T> {
    /* includeCommandLineAPI：主进程（Node inspector）里能用 require（拖住某个 IPC handler 时要拿 electron 的 ipcMain） */
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true });
    if (r.exceptionDetails) throw new Error(`页面里出错：${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result?.value as T;
  }
  close() { try { this.ws.close(); } catch { /* 已经关了 */ } }
}

async function listTargets(port: number): Promise<Array<{ type: string; url: string; webSocketDebuggerUrl: string; title?: string }>> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return res.json();
}

export interface LaunchedApp {
  proc: ChildProcess;
  page: () => Promise<Cdp>;
  main: () => Promise<Cdp>;
  stop: () => Promise<void>;
  output: () => string;
}

/** 起构建好的应用：cwd = 沙盒（主进程起 `<kiro bin> acp` 时不带 cwd，会继承它），HOME / USERPROFILE / APPDATA / LOCALAPPDATA 都指进沙盒 */
export async function launchApp(opts: { repoDir: string; sandbox: string; home: string }): Promise<LaunchedApp> {
  const exe = path.join(opts.repoDir, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
  const pagePort = await freePort();
  const mainPort = await freePort();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: opts.home, USERPROFILE: opts.home,
    APPDATA: path.join(opts.home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(opts.home, 'AppData', 'Local'),
    ELECTRON_ENABLE_LOGGING: '0',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  for (const d of [env.APPDATA!, env.LOCALAPPDATA!]) fs.mkdirSync(d, { recursive: true });
  const proc = spawn(exe, [opts.repoDir, `--user-data-dir=${path.join(opts.home, 'electron-data')}`, `--remote-debugging-port=${pagePort}`, `--inspect=127.0.0.1:${mainPort}`], {
    cwd: opts.sandbox, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  let out = '';
  proc.stdout?.on('data', (d) => { out = (out + d.toString()).slice(-20_000); });
  proc.stderr?.on('data', (d) => { out = (out + d.toString()).slice(-20_000); });
  let pageCdp: Cdp | null = null;
  let mainCdp: Cdp | null = null;
  const page = async () => {
    if (pageCdp) return pageCdp;
    const t = await waitFor(async () => (await listTargets(pagePort)).find((x) => x.type === 'page' && /index\.html/.test(x.url) && !/splash/i.test(x.url)), '主窗口', 60_000, 300);
    pageCdp = new Cdp(t.webSocketDebuggerUrl);
    await pageCdp.opened;
    return pageCdp;
  };
  const main = async () => {
    if (mainCdp) return mainCdp;
    const t = await waitFor(async () => (await listTargets(mainPort)).find((x) => x.webSocketDebuggerUrl), '主进程 inspector', 60_000, 300);
    mainCdp = new Cdp(t.webSocketDebuggerUrl);
    await mainCdp.opened;
    await mainCdp.send('Runtime.enable');
    return mainCdp;
  };
  const stop = async () => {
    pageCdp?.close(); mainCdp?.close();
    if (proc.exitCode !== null) return;
    proc.kill();
    await Promise.race([new Promise((r) => proc.once('exit', r)), sleep(10_000)]);
  };
  return { proc, page, main, stop, output: () => out };
}
