import assert from 'node:assert/strict';
import test from 'node:test';
import { DETACHED_FLAG, detachFromConsole, detachedRelaunchArgs, launchedFromConsole, probeConsoleAttached, CONOUT, isElectronWrapperCommandLine, readParentCommandLine, scrubDetachEnv, shouldDetachFromConsole, type ConsoleFacts } from '../src/main/consoleDetach.ts';

/*
  「Windows 上 npm start 留下一个控制台窗口，关掉它 KiroLex 就跟着退出」—— 从控制台起来时重新拉起自身、原进程退出。
  判定（平台 / 打包 / --dev / KIROLEX_KEEP_CONSOLE / 防重入标记 / 是不是从控制台起来的）和重拉动作都用注入的假 app 测。
*/

const ARGV = ['D:\\kirolex\\node_modules\\electron\\dist\\electron.exe', '.'];
const NPM_START = { npm_lifecycle_event: 'start', npm_package_name: 'kirolex' };

function facts(over: Partial<ConsoleFacts> = {}): ConsoleFacts {
  return { platform: 'win32', argv: ARGV, env: {}, isPackaged: false, consoleAttached: true, parentCommandLine: () => null, ...over };
}

test('Windows 上实际附着在控制台上（终端里 electron .，含只重定向了部分输出、仍附着的情况）要脱离', () => {
  assert.equal(shouldDetachFromConsole(facts()), true);
});

test('Windows 上 npm start（kirolex 自己的 start 脚本）即使 stdio 是管道也要脱离', () => {
  assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false, env: NPM_START })), true);
});

test('不是从控制台起来的（Playwright / 测试用管道直接起 electron.exe）不脱离', () => {
  assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false })), false);
  // npm test 里起的 / 别的包的 npm start 环境里起的，都不算
  assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false, env: { npm_lifecycle_event: 'test', npm_package_name: 'kirolex' } })), false);
  assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false, env: { npm_lifecycle_event: 'start', npm_package_name: 'agent-board' } })), false);
});

test('macOS / Linux 不脱离', () => {
  for (const platform of ['darwin', 'linux']) {
    assert.equal(shouldDetachFromConsole(facts({ platform })), false, platform);
    assert.equal(shouldDetachFromConsole(facts({ platform, env: NPM_START })), false, platform);
  }
});

test('打包后的安装版不脱离（本来就没有控制台）', () => {
  assert.equal(shouldDetachFromConsole(facts({ isPackaged: true, env: NPM_START })), false);
});

test('--dev / start:dev / NODE_ENV=development 不脱离', () => {
  assert.equal(shouldDetachFromConsole(facts({ argv: [...ARGV, '--dev'] })), false);
  assert.equal(shouldDetachFromConsole(facts({ argv: [...ARGV, '--dev'], env: { ...NPM_START, npm_lifecycle_event: 'start:dev' } })), false);
  assert.equal(shouldDetachFromConsole(facts({ env: { NODE_ENV: 'development' } })), false);
});

test('KIROLEX_KEEP_CONSOLE=1 不脱离；别的值照常脱离', () => {
  assert.equal(shouldDetachFromConsole(facts({ env: { KIROLEX_KEEP_CONSOLE: '1' } })), false);
  assert.equal(shouldDetachFromConsole(facts({ env: { ...NPM_START, KIROLEX_KEEP_CONSOLE: '1' } })), false);
  assert.equal(shouldDetachFromConsole(facts({ env: { KIROLEX_KEEP_CONSOLE: '0' } })), true);
  assert.equal(shouldDetachFromConsole(facts({ env: { KIROLEX_KEEP_CONSOLE: '' } })), true);
});

test('带防重入标记（已经是重拉出来的那个）不再脱离', () => {
  assert.equal(shouldDetachFromConsole(facts({ argv: [...ARGV, DETACHED_FLAG] })), false);
  assert.equal(shouldDetachFromConsole(facts({ argv: [...ARGV, DETACHED_FLAG], env: NPM_START })), false);
});

test('launchedFromConsole：实际附着控制台 或 kirolex 的 npm start', () => {
  const noParent = () => null;
  assert.equal(launchedFromConsole({ env: {}, consoleAttached: true, parentCommandLine: noParent }), true);
  assert.equal(launchedFromConsole({ env: NPM_START, consoleAttached: false, parentCommandLine: noParent }), true);
  assert.equal(launchedFromConsole({ env: {}, consoleAttached: false, parentCommandLine: noParent }), false);
});

test('重拉参数：保留原 argv（去掉 exe 本身）、末尾带标记', () => {
  const argv = [...ARGV, 'kirolex://open?x=1', 'D:\\a b\\file.md', '--foo=bar'];
  assert.deepEqual(detachedRelaunchArgs(argv), ['.', 'kirolex://open?x=1', 'D:\\a b\\file.md', '--foo=bar', DETACHED_FLAG]);
  // 原 argv 不被改
  assert.equal(argv.length, 5);
});

function fakeApp(env: Record<string, string | undefined> = {}) {
  const calls: string[] = [];
  const relaunched: { args?: string[]; execPath?: string }[] = [];
  return {
    calls, relaunched, env,
    deps: {
      argv: [...ARGV, 'x.md'],
      execPath: ARGV[0],
      env,
      app: {
        relaunch: (o: { args?: string[]; execPath?: string }) => { calls.push('relaunch'); relaunched.push(o); },
        exit: (code: number) => { calls.push(`exit ${code}`); },
      },
      log: (m: string) => { calls.push(`log ${m.slice(0, 10)}`); },
    },
  };
}

test('detachFromConsole：用原 exe + 原参数 + 标记重拉，然后原进程 exit(0)', () => {
  const f = fakeApp();
  assert.equal(detachFromConsole(f.deps), true);
  assert.deepEqual(f.relaunched, [{ execPath: ARGV[0], args: ['.', 'x.md', DETACHED_FLAG] }]);
  assert.deepEqual(f.calls.filter((c) => !c.startsWith('log')), ['relaunch', 'exit 0']);
  // 新进程不挂到控制台上（ELECTRON_NO_ATTACH_CONSOLE），并记下这是我们设的
  assert.equal(f.env.ELECTRON_NO_ATTACH_CONSOLE, '1');
  assert.equal(f.env.KIROLEX_SET_NO_ATTACH_CONSOLE, '1');
});

test('detachFromConsole：relaunch 抛错就留在原进程里照常启动，不退出', () => {
  const f = fakeApp();
  f.deps.app.relaunch = () => { throw new Error('boom'); };
  assert.equal(detachFromConsole(f.deps), false);
  assert.ok(!f.calls.includes('exit 0'));
  assert.equal(f.env.ELECTRON_NO_ATTACH_CONSOLE, undefined);
  assert.equal(f.env.KIROLEX_SET_NO_ATTACH_CONSOLE, undefined);
});

test('detachFromConsole：用户自己设了 ELECTRON_NO_ATTACH_CONSOLE 时不标记成我们设的', () => {
  const f = fakeApp({ ELECTRON_NO_ATTACH_CONSOLE: '1' });
  detachFromConsole(f.deps);
  assert.equal(f.env.KIROLEX_SET_NO_ATTACH_CONSOLE, undefined);
});

test('scrubDetachEnv：重拉出来的进程去掉我们设的 ELECTRON_NO_ATTACH_CONSOLE，不传给它起的子进程', () => {
  const ours: Record<string, string | undefined> = { ELECTRON_NO_ATTACH_CONSOLE: '1', KIROLEX_SET_NO_ATTACH_CONSOLE: '1', PATH: 'x' };
  scrubDetachEnv(ours);
  assert.deepEqual(ours, { PATH: 'x' });
  const user: Record<string, string | undefined> = { ELECTRON_NO_ATTACH_CONSOLE: '1' };
  scrubDetachEnv(user);
  assert.deepEqual(user, { ELECTRON_NO_ATTACH_CONSOLE: '1' });
});

test('probeConsoleAttached：按实际附着状态判断（打得开 CONOUT$），不看 stdout 是不是终端', () => {
  assert.equal(CONOUT, String.raw`\\.\CONOUT$`);
  const opened: string[] = [];
  const closed: number[] = [];
  // 附着着控制台（哪怕 stdout / stderr 都被重定向成 nul）：打得开 → 算从控制台起来的
  assert.equal(probeConsoleAttached({ openSync: (p, flags) => { opened.push(`${p} ${flags}`); return 7; }, closeSync: (fd) => { closed.push(fd); } }), true);
  assert.deepEqual(opened, [String.raw`\\.\CONOUT$ r+`]);
  assert.deepEqual(closed, [7], '探测完要把句柄关掉');
  // 没附着（Playwright / 测试用管道起、安装版）：打不开（实测 EBADF）→ 不算
  assert.equal(probeConsoleAttached({ openSync: () => { throw Object.assign(new Error('EBADF'), { code: 'EBADF' }); }, closeSync: () => { throw new Error('不该调'); } }), false);
});

/*
  用户 2026-12-12 打回：cmd 里 `electron . >nul 2>&1` / `npx electron .` / 直接跑 node_modules\.bin\electron.cmd 时，
  Electron 自己不附着控制台（标准句柄有效它就不挂），但它的父进程 —— electron 的 node 包装（electron/cli.js）—— 在控制台里一直等着它。
  所以要看启动链：父进程是 electron/cli.js 就算从控制台起来的。
*/
// node_modules\.bin\electron.cmd（`electron .` / `npx electron .` 都走它）实际拉起包装进程的命令行
const WRAPPER_VIA_BIN = String.raw`"C:\Program Files\nodejs\node.exe"  "D:\kirolex\node_modules\.bin\\..\electron\cli.js" . `;
const WRAPPER_DIRECT = 'node D:/kirolex/node_modules/electron/cli.js .';

test('isElectronWrapperCommandLine：认得 electron 的 node 包装（electron.cmd / npx / 直接 node cli.js），别的不认', () => {
  assert.equal(isElectronWrapperCommandLine(WRAPPER_VIA_BIN), true);
  assert.equal(isElectronWrapperCommandLine(WRAPPER_DIRECT), true);
  assert.equal(isElectronWrapperCommandLine(String.raw`"C:\nodejs\node.exe" "C:\Users\u\AppData\Roaming\npm\node_modules\electron\cli.js" .`), true, '全局装的 electron');
  // 无控制台的启动方式：资源管理器双击 / 快捷方式 / cmd /c start 直接起 electron.exe；Playwright / 测试工具用 node 直接起 electron.exe
  assert.equal(isElectronWrapperCommandLine(String.raw`C:\Windows\Explorer.EXE`), false);
  assert.equal(isElectronWrapperCommandLine(String.raw`cmd.exe /d /s /c start "" "D:\kirolex\node_modules\electron\dist\electron.exe" .`), false);
  assert.equal(isElectronWrapperCommandLine(String.raw`"D:\ab\tools\node\node.exe" "D:\ab\app\packages\server\tools\shot.mjs" --steps s.json`), false);
  assert.equal(isElectronWrapperCommandLine('node --test tests/sendLossE2e.test.ts'), false);
  assert.equal(isElectronWrapperCommandLine('node D:/x/node_modules/electron-builder/cli.js'), false);
  assert.equal(isElectronWrapperCommandLine(null), false);
});

test('cmd 里 electron . >nul 2>&1（自己没附着、也不是 npm start，但父进程是 electron 包装）要脱离', () => {
  assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false, parentCommandLine: () => WRAPPER_VIA_BIN })), true);
  assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false, parentCommandLine: () => WRAPPER_DIRECT })), true);
});

test('无控制台启动（父进程是资源管理器 / cmd /c start / 截图工具，或查不到父进程）照旧不脱离', () => {
  for (const parent of [String.raw`C:\Windows\Explorer.EXE`, 'cmd.exe /d /s /c start "" electron.exe .', 'node shot.mjs --steps s.json', null]) {
    assert.equal(shouldDetachFromConsole(facts({ consoleAttached: false, parentCommandLine: () => parent })), false, String(parent));
  }
});

test('父进程包装照样受 --dev / KIROLEX_KEEP_CONSOLE / 标记 / 平台 / 打包版约束', () => {
  const wrapped = { consoleAttached: false, parentCommandLine: () => WRAPPER_VIA_BIN };
  assert.equal(shouldDetachFromConsole(facts({ ...wrapped, argv: [...ARGV, '--dev'] })), false);
  assert.equal(shouldDetachFromConsole(facts({ ...wrapped, env: { KIROLEX_KEEP_CONSOLE: '1' } })), false);
  assert.equal(shouldDetachFromConsole(facts({ ...wrapped, argv: [...ARGV, DETACHED_FLAG] })), false);
  assert.equal(shouldDetachFromConsole(facts({ ...wrapped, platform: 'darwin' })), false);
  assert.equal(shouldDetachFromConsole(facts({ ...wrapped, isPackaged: true })), false);
});

test('查父进程命令行（要起 PowerShell，约 250ms）只在前面的便宜判断定不下来时才做', () => {
  let asked = 0;
  const parentCommandLine = () => { asked++; return WRAPPER_VIA_BIN; };
  shouldDetachFromConsole(facts({ parentCommandLine }));                                  // 已附着控制台
  shouldDetachFromConsole(facts({ consoleAttached: false, env: NPM_START, parentCommandLine })); // npm start
  shouldDetachFromConsole(facts({ consoleAttached: false, platform: 'linux', parentCommandLine }));
  shouldDetachFromConsole(facts({ consoleAttached: false, isPackaged: true, parentCommandLine }));
  shouldDetachFromConsole(facts({ consoleAttached: false, argv: [...ARGV, '--dev'], parentCommandLine }));
  shouldDetachFromConsole(facts({ consoleAttached: false, argv: [...ARGV, DETACHED_FLAG], parentCommandLine }));
  assert.equal(asked, 0);
  shouldDetachFromConsole(facts({ consoleAttached: false, parentCommandLine }));
  assert.equal(asked, 1);
});

test('readParentCommandLine：用隐藏的 PowerShell 按 ppid 查命令行；失败 / 空 / ppid 无效都返回 null', () => {
  const calls: { file: string; args: string[]; opts: Record<string, unknown> }[] = [];
  const ok = (file: string, args: string[], opts: Record<string, unknown>) => { calls.push({ file, args, opts }); return `${WRAPPER_DIRECT}\r\n`; };
  assert.equal(readParentCommandLine({ ppid: 4321, execFileSync: ok }), WRAPPER_DIRECT);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.ok(calls[0].args.includes('-NoProfile') && calls[0].args.includes('-NonInteractive'));
  assert.ok(!calls[0].args.some((a) => /EncodedCommand/i.test(a)), '-EncodedCommand 在 Windows 上同步阻塞约 1 秒');
  assert.match(calls[0].args[calls[0].args.length - 1], /ProcessId=4321\b/);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(typeof calls[0].opts.timeout, 'number');
  assert.equal(readParentCommandLine({ ppid: 4321, execFileSync: () => { throw new Error('timeout'); } }), null);
  assert.equal(readParentCommandLine({ ppid: 4321, execFileSync: () => '  \r\n' }), null);
  let asked = false;
  assert.equal(readParentCommandLine({ ppid: 0, execFileSync: () => { asked = true; return 'x'; } }), null);
  assert.equal(asked, false);
});
