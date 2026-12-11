import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  TOOLS, detectScript, parseDetect, whichAll,
  localProbePath, parseLoginShellPath, LOGIN_PATH_SCRIPT, absolutizeLocal, runLocalDetect, describeLocalRun, detectTried,
  type ToolSpec,
} from '../src/main/binDetect.ts';

/*
 * Mac：「自动检测这台机器上的三个工具」一个都找不到（kiro=missing claude=missing codex=missing），
 * 而同一段脚本在终端里 `bash -lc` 跑三个都在。
 *
 * 根因：本机探测是 `execFile('bash', ['-lc', …])`、用 Electron 进程自己的环境。从 Finder / Dock / agent-board 起的
 * KiroLex，PATH 只有 `/usr/bin:/bin:/usr/sbin:/sbin`；而 macOS 默认登录 shell 是 zsh，Homebrew 和 `~/.local/bin`
 * 是在 `~/.zprofile` / `~/.zshrc` 里加的 —— `bash -l` 根本不读它们。于是 PATH 上的名字全找不到，
 * npm 装的 CLI（`#!/usr/bin/env node`）连 node 都找不到。
 */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-bindetect-'));
const posix = (p: string) => p.replace(/\\/g, '/');

describe('本机探测的 PATH：精简 PATH 也带上常见安装位置', () => {
  test('Finder 那种精简 PATH → 补上 ~/.local/bin、/opt/homebrew/bin、/usr/local/bin', () => {
    const p = localProbePath('/Users/k', '/usr/bin:/bin:/usr/sbin:/sbin').split(':');
    for (const d of ['/Users/k/.local/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) {
      assert.ok(p.includes(d), `PATH 里应该有 ${d}：${p.join(':')}`);
    }
  });

  test('登录 shell 的 PATH 排最前（那是用户平时用的那套），重复的只留一个', () => {
    const p = localProbePath('/Users/k', '/usr/bin:/bin', '/Users/k/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin');
    const parts = p.split(':');
    assert.equal(parts[0], '/Users/k/.nvm/versions/node/v22/bin');
    assert.equal(parts.filter((d) => d === '/opt/homebrew/bin').length, 1);
    assert.equal(parts.filter((d) => d === '/usr/bin').length, 1);
    assert.equal(parts.includes(''), false, '不能有空段（空段 = 当前目录）');
  });

  test('登录 shell 的输出：只认标记之间那一段（rc 文件打的欢迎语不算）', () => {
    assert.match(LOGIN_PATH_SCRIPT, /\$PATH/);
    const out = 'Welcome to oh-my-zsh\n__KX_PATH__/opt/homebrew/bin:/usr/bin__KX_PATH__\nbye';
    assert.equal(parseLoginShellPath(out), '/opt/homebrew/bin:/usr/bin');
    assert.equal(parseLoginShellPath('no markers here'), '');
    assert.equal(parseLoginShellPath(''), '');
  });
});

describe('本机检测到的裸名字 → 绝对路径（存进 localBins 的要在精简 PATH 下也能起）', () => {
  test('PATH 上找到的 kiro-cli 存成它的绝对路径；本来就是绝对路径的不动', () => {
    const found = parseDetect([
      'KX_BIN kiro ok kiro-cli :: /Applications/Kiro CLI.app/Contents/MacOS/kiro-cli | kiro-cli 3.1.0',
      'KX_BIN claude ok /opt/homebrew/bin/claude :: /opt/homebrew/Caskroom/claude/2.1.311/claude | 2.1.311 (Claude Code)',
    ].join('\n'));
    const exec = new Set(['/Users/k/.local/bin/kiro-cli']);
    const r = absolutizeLocal(found, '/usr/bin:/Users/k/.local/bin:/opt/homebrew/bin', (p) => exec.has(p));
    assert.equal(r.kiro[0].command, '/Users/k/.local/bin/kiro-cli');
    assert.equal(r.kiro[0].real, '/Applications/Kiro CLI.app/Contents/MacOS/kiro-cli', '真实文件照旧（历史按它对得上）');
    assert.equal(r.claude[0].command, '/opt/homebrew/bin/claude');
  });

  test('解析不到就原样留着（不猜一个路径）', () => {
    const found = parseDetect('KX_BIN codex ok codex :: /x/codex | codex-cli 0.167.0');
    assert.equal(absolutizeLocal(found, '/usr/bin', () => false).codex[0].command, 'codex');
  });
});

describe('检测失败时说得出试了什么', () => {
  test('实际执行的命令里有 PATH 和 bash -lc', () => {
    const s = describeLocalRun('/usr/bin:/bin', 'echo hi');
    assert.match(s, /^PATH='\/usr\/bin:\/bin' bash -lc /);
    assert.match(s, /echo hi/);
  });

  test("单引号按 POSIX 写成 '\\''（不是 '''）", () => {
    assert.equal(describeLocalRun("/home/o'neil/bin", "echo 'hi'"), "PATH='/home/o'\\''neil/bin' bash -lc 'echo '\\''hi'\\'''");
  });

  /* 界面上展示的命令复制到终端里要能原样重跑：路径和脚本里都带单引号，用 `bash -c` 跑展示出来的那一行，结果要和直接 execFile 一样 */
  test('含单引号的 PATH / 脚本：bash -c 跑展示的命令 = 直接 execFile 跑', async () => {
    const bash = process.platform === 'win32' ? whichAll('bash')[0] : '/bin/bash';
    assert.ok(bash, '这台机器上要有 bash');
    const home = path.join(SANDBOX, "home'q");
    fs.mkdirSync(home, { recursive: true });
    const pathStr = "/usr/bin:/bin:/tmp/it's here";
    const script = `printf '%s\\n' "it's" 'a"b'; case ":$PATH:" in *":/tmp/it's here:"*) echo 'path ok';; esac`;
    const direct = await runLocalDetect(script, { HOME: posix(home), PATH: pathStr }, 900_000, bash);
    const shown = describeLocalRun(pathStr, script);
    const viaShell = await new Promise<{ stdout: string; stderr: string; err: unknown }>((resolve) => {
      execFile(bash, ['-c', shown], { timeout: 900_000, encoding: 'utf8', env: { HOME: posix(home), PATH: '/usr/bin:/bin' } },
        (err, stdout, stderr) => resolve({ stdout: String(stdout), stderr: String(stderr), err }));
    });
    assert.equal(direct.code, 0, `直接跑失败：${direct.stderr}`);
    assert.equal(viaShell.err, null, `bash -c 跑展示的命令失败：${viaShell.stderr}\n命令：${shown}`);
    assert.match(direct.stdout, /it's\na"b\npath ok/);
    assert.equal(viaShell.stdout, direct.stdout);
  });

  test('每个工具试过的名字和位置都列出来', () => {
    const t = detectTried();
    assert.deepEqual(t.kiro.names, ['kiro-cli', 'kiro']);
    assert.ok(t.claude.paths.includes('/opt/homebrew/bin/claude'));
    assert.ok(t.codex.paths.includes('~/.local/bin/codex'));
  });
});

/*
 * **端到端**：精简 PATH（`/usr/bin:/bin`，PATH 上一个工具都没有）真跑一次 `bash -lc` 检测脚本，
 * 三个工具要靠 `paths` 兜底找到：kiro-cli 在 `~/.local/bin`（HOME 指向沙箱），claude / codex 在 Homebrew 的
 * `/opt/homebrew/bin`（这台测试机上没法写 `/opt`，所以把候选里的 `/opt/homebrew` 换成沙箱里的同名目录 ——
 * 被测的是"`paths` 那一串真的会被试"，换的只是前缀）。
 * Git Bash 的登录 shell 冷启动很慢（见 binDetect.test.ts 那段说明），上限放宽，不跳过。
 */
describe('端到端：精简 PATH 跑本机检测，靠 paths 兜底找到三个工具', () => {
  test('~/.local/bin 下的 kiro-cli、/opt/homebrew/bin 下的 claude / codex 都找得到、都能跑', async () => {
    const home = path.join(SANDBOX, 'home');
    const brew = path.join(SANDBOX, 'opt', 'homebrew');
    const put = (file: string, line: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `#!/bin/sh\necho "${line}"\n`);
      fs.chmodSync(file, 0o755);
    };
    put(path.join(home, '.local', 'bin', 'kiro-cli'), 'kiro-cli 3.1.0');
    put(path.join(brew, 'bin', 'claude'), '2.1.311 (Claude Code)');
    put(path.join(brew, 'bin', 'codex'), 'codex-cli 0.167.0');
    const tools: ToolSpec[] = TOOLS.map((t) => ({ ...t, paths: t.paths.map((p) => p.replace(/^\/opt\/homebrew/, posix(brew))) }));
    /* Windows 测试机：bash 用绝对路径起（PATH 是 POSIX 写法，Node 在它里面找不到 bash.exe） */
    const bash = process.platform === 'win32' ? whichAll('bash')[0] : '/bin/bash';
    assert.ok(bash, '这台机器上要有 bash');
    const run = await runLocalDetect(detectScript(tools), { HOME: posix(home), PATH: '/usr/bin:/bin' }, 900_000, bash);
    assert.ok(run.stdout.includes('KX_BIN_DONE'), `探测脚本没跑完：code=${run.code} ${run.stderr.slice(0, 300)}`);
    const r = parseDetect(run.stdout);
    const okAt = (list: { command: string; ok: boolean; version?: string }[], file: string) =>
      list.find((c) => c.ok && posix(c.command).endsWith(file));
    assert.ok(okAt(r.kiro, '/home/.local/bin/kiro-cli'), `kiro-cli 没找到：${run.stdout}`);
    assert.match(okAt(r.kiro, '/home/.local/bin/kiro-cli')!.version || '', /3\.1\.0/);
    assert.ok(okAt(r.claude, '/opt/homebrew/bin/claude'), `claude 没找到：${run.stdout}`);
    assert.ok(okAt(r.codex, '/opt/homebrew/bin/codex'), `codex 没找到：${run.stdout}`);
  });

  /*
   * Mac 上真正坑人的那一种：npm 装的 codex 是 `#!/usr/bin/env node` 脚本。按绝对路径找到了也没用 ——
   * 精简 PATH 里没有 node，`--version` 直接 127。探测用 `localProbePath` 补全的 PATH（`~/.local/bin` 是兜底目录之一，
   * node 放在那里）才能真的跑起来。Git Bash 的 PATH 用 `/d/…` 写法（`D:` 里的冒号会把 PATH 劈开）。
   */
  test('npm 装的 CLI（#!/usr/bin/env node）：精简 PATH 起不来，补全后的 PATH 能起来', async () => {
    const home = path.join(SANDBOX, 'home2');
    const brew = path.join(SANDBOX, 'opt2', 'homebrew');
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.mkdirSync(path.join(brew, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.local', 'bin', 'node'), '#!/bin/sh\necho "codex-cli 0.167.0"\n');
    fs.chmodSync(path.join(home, '.local', 'bin', 'node'), 0o755);
    fs.writeFileSync(path.join(brew, 'bin', 'codex'), '#!/usr/bin/env node\nconsole.log("codex-cli 0.167.0")\n');
    fs.chmodSync(path.join(brew, 'bin', 'codex'), 0o755);
    const sh = (p: string) => (process.platform === 'win32' ? posix(p).replace(/^([A-Za-z]):/, (_m, d) => `/${d.toLowerCase()}`) : p);
    const tools: ToolSpec[] = TOOLS.filter((t) => t.id === 'codex').map((t) => ({ ...t, paths: t.paths.map((p) => p.replace(/^\/opt\/homebrew/, sh(brew))) }));
    const bash = process.platform === 'win32' ? whichAll('bash')[0] : '/bin/bash';
    const bare = parseDetect((await runLocalDetect(detectScript(tools), { HOME: sh(home), PATH: '/usr/bin:/bin' }, 900_000, bash)).stdout);
    assert.equal(bare.codex.some((c) => c.ok), false, `精简 PATH 下不该起得来（没有 node）：${JSON.stringify(bare.codex)}`);
    const full = await runLocalDetect(detectScript(tools), { HOME: sh(home), PATH: localProbePath(sh(home), '/usr/bin:/bin') }, 900_000, bash);
    const r = parseDetect(full.stdout);
    assert.ok(r.codex.some((c) => c.ok && /0\.167\.0/.test(c.version || '')), `补全 PATH 后应该能起：${full.stdout} ${full.stderr}`);
  });
});

describe('接线：本机检测用补全过的 PATH，结果带上实际执行的命令；界面说清楚', () => {
  const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  const R = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'RemoteSettings.tsx'), 'utf8');

  test('runProbe 的本机那一半带上 localProbeEnv（「测试」按钮也受益）；远端那一半不动', () => {
    const body = M.slice(M.indexOf('function runProbe('), M.indexOf('const target = findRemoteTarget(KIROLEX_CONFIG_PATH, machine);'));
    assert.match(body, /localProbeEnv\(\)\.then\(\(env\)/);
    assert.match(body, /maxBuffer: 8 \* 1024 \* 1024, env \}/);
  });

  test('bins:detect：macOS / Linux 本机走 detectLocalPosix，Windows 本机仍是 detectWindows，远端仍是 runProbe', () => {
    const h = M.slice(M.indexOf("ipcMain.handle('bins:detect'"), M.indexOf("ipcMain.handle('bins:test'"));
    assert.match(h, /isLocal && !localWin \? await detectLocalPosix\(\)/);
    assert.match(h, /await detectWindows\(probeOneLocal\)/);
    assert.match(h, /parseDetect\(await runProbe\(machine, detectScript\(\)\)\)/);
    assert.match(h, /ran: localRun\.ran/);
    assert.match(h, /ran: err\.ran/, '失败时也要把实际执行的命令带回去');
  });

  test('本机检测：没跑到 KX_BIN_DONE 算失败；检测到的裸名字换成绝对路径', () => {
    const fn = M.slice(M.indexOf('async function detectLocalPosix('), M.indexOf('/** 在远端跑一条命令并'));
    assert.match(fn, /includes\('KX_BIN_DONE'\)/);
    assert.match(fn, /absolutizeLocal\(/);
    assert.match(M, /localProbePath\(os\.homedir\(\), process\.env\.PATH \|\| '', await loginShellPath\(\)\)/);
  });

  test('界面：实际执行的命令、跑不起来的原因、没检测到时试了哪些、只有一个能用时的「使用这个」', () => {
    assert.match(R, /t\('Command that was run'\)/);
    assert.match(R, /className="bin-errors"/);
    assert.match(R, /\{tool\} was not detected/);
    assert.match(R, /usable\.length === 1 && value !== usable\[0\]\.command/);
    assert.match(R, /t\('Use this: \{command\}'/);
  });
});
