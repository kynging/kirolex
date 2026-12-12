/**
 * Windows 上从控制台起来时脱离控制台 ——「npm start 留下一个 cmd / node 控制台窗口，关掉它 KiroLex 就跟着退出」。
 *
 * `npm start` → cmd → node electron/cli.js → electron.exe：electron.exe 启动时会 AttachConsole 到父进程的控制台，
 * 控制台窗口一关（CTRL_CLOSE_EVENT）它就被一起杀掉；cli.js 又一直等着它，所以窗口也一直挂着。
 * 做法：检测到是从控制台起来的，就带上原参数和防重入标记重新拉起自身，原进程 exit(0) → cli.js / npm / cmd 跟着结束、窗口关掉。
 *
 * 用 `app.relaunch` 而不是 `child_process.spawn({ detached })`：实测 spawn（libuv 的 CreateProcess 总是 bInheritHandles=TRUE）
 * 会把这条进程链从启动方继承来的句柄（例如启动方监听的端口）原样传给新进程，启动方被杀后端口还被占着；
 * Electron 的 relauncher 走 Chromium 的 LaunchProcess，只继承显式列出的句柄、不带 stdio，而且等原进程退出后才拉起新进程
 * （单实例锁那时已经空出来；已有实例在跑时新进程照现有单实例逻辑交给它）。
 * 新进程的环境里设 ELECTRON_NO_ATTACH_CONSOLE=1，不再挂到控制台上；起来后去掉（`scrubDetachEnv`），不传给它起的子进程。
 *
 * 不脱离：非 Windows、打包后的安装版（本来就没有控制台）、`--dev` / NODE_ENV=development、KIROLEX_KEEP_CONSOLE=1、
 * 已带标记的重拉进程，以及不是从控制台起来的（Playwright / 测试 / dev-hot 用管道直接起 electron.exe —— 它们要盯着这个进程）。
 * 「从控制台起来」看的是**实际附着状态**（能不能打开 `\\.\CONOUT$`），不是 stdout 是不是终端：实测 stdout 是终端时一定附着；
 * `electron . >nul` / `>nul 2>&1` 这类重定向时 Electron 根本不 AttachConsole（标准句柄有效它就不挂），但它的父进程 ——
 * electron 的 node 包装（`electron/cli.js`，`electron .` / `npx electron .` / `node_modules\.bin\electron.cmd` 都走它）——
 * 在控制台里一直等着它、占着启动方的句柄，所以还要看启动链：父进程是这个包装也算（`isElectronWrapperCommandLine`）。
 * 资源管理器双击 / 快捷方式 / `cmd /c start` / Playwright 都是直接起 electron.exe，父进程不是包装，照旧不脱离。
 * 依赖全注入，测试里用假的 app（tests/consoleDetach.test.ts）。
 */

import { execFileSync } from 'child_process';

/** 防重入标记：带着它的是重拉出来的那个进程，不再重拉 */
export const DETACHED_FLAG = '--kirolex-detached';
const NO_ATTACH_ENV = 'ELECTRON_NO_ATTACH_CONSOLE';
/** 记下 ELECTRON_NO_ATTACH_CONSOLE 是我们设的（用户自己设的不去动） */
const OURS_ENV = 'KIROLEX_SET_NO_ATTACH_CONSOLE';

type Env = Record<string, string | undefined>;

export interface ConsoleFacts {
  platform: string;
  argv: string[];
  env: Env;
  isPackaged: boolean;
  /** 这个进程实际附着在某个控制台上（`probeConsoleAttached`） */
  consoleAttached: boolean;
  /** 父进程的命令行（`readParentCommandLine`，要起 PowerShell —— 只在前面的判断定不下来时才调），查不到为 null */
  parentCommandLine: () => string | null;
}

/** 当前进程的控制台输出（Win8+ 的设备路径写法；裸写 `CONOUT$` 会被 libuv 当成相对路径） */
export const CONOUT = '\\\\.\\CONOUT$';

/** 实际附着在控制台上：`CONOUT$` 只有附着了控制台的进程才打得开（只在 Windows 上调） */
export function probeConsoleAttached(fsx: { openSync(p: string, flags: string): number; closeSync(fd: number): void }): boolean {
  try {
    fsx.closeSync(fsx.openSync(CONOUT, 'r+'));
    return true;
  } catch {
    return false;
  }
}

/** electron 的 node 包装进程（`…/electron/cli.js`）的命令行 */
export function isElectronWrapperCommandLine(cmdline: string | null): boolean {
  return !!cmdline && /[\\/]electron[\\/]cli\.js\b/i.test(cmdline);
}

/** 父进程命令行：隐藏的 PowerShell 查 Win32_Process（约 250ms；不用 -EncodedCommand，那个同步阻塞约 1 秒）。失败 / 超时返回 null。
 *  同步：只在启动最早、app ready 之前跑一次（那时还没有窗口，卡不住输入），而且要在抢单实例锁之前定下来 —— 所以不走 index.ts 里的异步 execFileText。 */
export function readParentCommandLine(deps: {
  ppid: number;
  execFileSync?(file: string, args: string[], opts: { encoding: 'utf8'; windowsHide: boolean; timeout: number }): string;
}): string | null {
  if (!Number.isInteger(deps.ppid) || deps.ppid <= 0) return null;
  const run = deps.execFileSync ?? ((file, args, opts) => execFileSync(file, args, opts));
  try {
    const out = run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${deps.ppid}').CommandLine`,
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return out.trim() || null;
  } catch {
    return null;
  }
}

/** 从控制台起来的：实际附着在控制台上；或者是 kirolex 自己的 `npm start`（启动方给了管道时 Electron 不附着，但 npm 那层照样开着控制台窗口、等着它）；
 *  或者父进程是 electron 的 node 包装（cmd 里 `electron . >nul 2>&1` 等：Electron 自己不附着，包装在控制台里等着它） */
export function launchedFromConsole(f: Pick<ConsoleFacts, 'env' | 'consoleAttached' | 'parentCommandLine'>): boolean {
  if (f.consoleAttached) return true;
  if (f.env.npm_lifecycle_event === 'start' && f.env.npm_package_name === 'kirolex') return true;
  return isElectronWrapperCommandLine(f.parentCommandLine());
}

export function shouldDetachFromConsole(f: ConsoleFacts): boolean {
  if (f.platform !== 'win32' || f.isPackaged) return false;
  if (f.argv.includes(DETACHED_FLAG)) return false;
  if (f.argv.includes('--dev') || f.env.NODE_ENV === 'development') return false;
  if (f.env.KIROLEX_KEEP_CONSOLE === '1') return false;
  return launchedFromConsole(f);
}

/** 重拉参数：原 argv 去掉 exe 本身（`app.relaunch` 的 args 不含 argv[0]），末尾加标记 */
export function detachedRelaunchArgs(argv: string[]): string[] {
  return [...argv.slice(1), DETACHED_FLAG];
}

export interface DetachDeps {
  argv: string[];
  execPath: string;
  /** 进程环境（Windows 上改 process.env 会改到真正的进程环境块，relauncher 拉起的新进程继承它） */
  env: Env;
  app: { relaunch(opts: { args: string[]; execPath: string }): void; exit(code: number): void };
  log(message: string): void;
}

/** 重拉自身并让原进程退出；返回 true 表示已经交给新进程（调用方不要再抢单实例锁）。relaunch 失败就留在原进程里照常启动。 */
export function detachFromConsole(deps: DetachDeps): boolean {
  const setByUs = deps.env[NO_ATTACH_ENV] === undefined;
  if (setByUs) {
    deps.env[NO_ATTACH_ENV] = '1';
    deps.env[OURS_ENV] = '1';
  }
  const args = detachedRelaunchArgs(deps.argv);
  try {
    deps.app.relaunch({ args, execPath: deps.execPath });
  } catch (err) {
    if (setByUs) {
      delete deps.env[NO_ATTACH_ENV];
      delete deps.env[OURS_ENV];
    }
    deps.log(`launched from a console, but relaunching detached failed (${(err as Error)?.message ?? err}) -> staying attached`);
    return false;
  }
  deps.log(`launched from a console -> relaunching detached (${JSON.stringify(args)}) and exiting so the console window closes`);
  deps.app.exit(0);
  return true;
}

/** 重拉出来的进程里去掉我们设的 ELECTRON_NO_ATTACH_CONSOLE，免得它起的子进程（终端里再跑 electron 等）也不挂控制台 */
export function scrubDetachEnv(env: Env): void {
  if (env[OURS_ENV] !== '1') return;
  delete env[NO_ATTACH_ENV];
  delete env[OURS_ENV];
}
