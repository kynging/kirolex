/**
 * 远程 Linux 会话的独立终端（`>_`，ssh -tt + xterm.js）和「终端工具」插件。
 *
 * 守的几件事：
 *   · 入口只在远程 Linux 会话显示（本机会话、远程 Windows 不显示；会话没连上也显示）；
 *   · ssh 参数：复用 `buildSshArgs`（SSM ProxyCommand / 临时公钥、直连都原样），`-tt` + `-e none` 插在 host 前，
 *     远端命令进会话的远端工作目录（没有就 home），起用户的登录 shell；
 *   · 改大小：从输出里摘掉 `KIROLEX_TTY` 那一行拿到 tty，之后一次性 ssh 跑 `stty rows R cols C < tty`（防抖、只发最新的）；
 *   · 按键原样透传（Ctrl+C / D / G / X、方向键、Tab 都是普通字节）；
 *   · 终端工具配置读写（只存本机）+ 安装前必须确认：不经确认安装命令不会写进终端；
 *   · 模型侧没有任何终端读写接口；终端不进 transcript / 同步 / 备份。
 */
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  clampSize, remoteTerminalCommand, terminalSshArgs, remoteResizeCommand, TtyMarkerFilter, RemoteTerminal,
  type TermChild, type TerminalState,
} from '../src/main/remoteTerminal.ts';
import {
  normalizeTools, readTerminalTools, writeTerminalTools, terminalToolsFile, toolsCheckScript, parseToolChecks, InstallGate,
  type TerminalTool,
} from '../src/main/terminalTools.ts';
import { terminalEntryFor } from '../src/renderer/terminalEntry.ts';
import { t } from '../src/renderer/i18n.ts';
import { terminalKeyAction, isTerminalKeyEvent } from '../src/renderer/terminalKeys.ts';
import { createTerminalPanels, createTerminalHeight, clampTerminalHeight, defaultTerminalHeight, TERMINAL_HEIGHTS_KEY } from '../src/renderer/terminalPanel.ts';
import { setSsmKeyRoot, setProxyFlavorOverride, prepareSsmKey } from '../src/main/sshProxy.ts';
import { buildSshArgs } from '../src/main/acp-client.ts';
import { SESSION_FILES, SESSION_UPLOAD_FILES, SHARED_DIRS } from '../src/main/s3Sync.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

setSsmKeyRoot(fs.mkdtempSync(path.join(os.tmpdir(), 'kx-term-keys-')));
const SSM = {
  sshHost: 'ec2-user@i-03b396ce3b8546b90',
  connectVia: 'ssm' as const,
  ssmInstanceId: 'i-03b396ce3b8546b90',
  ssmRegion: 'ap-northeast-1',
};
await prepareSsmKey(SSM);
const DIRECT = { sshHost: 'ubuntu@203.0.113.7', sshPort: 2222, identityFile: '/k/id_ed25519' };

describe('入口：只在远程 Linux 会话显示', () => {
  test('本机会话（没有 remoteHost）不显示', () => {
    assert.equal(terminalEntryFor({ sessionId: 's_1' }), null);
    assert.equal(terminalEntryFor({ sessionId: 's_1', remoteHost: '' }), null);
    assert.equal(terminalEntryFor({ sessionId: 's_1', remoteHost: '   ' }), null);
  });
  test('远程 Windows 不显示', () => {
    assert.equal(terminalEntryFor({ sessionId: 's_1', remoteHost: 'winbox', remoteOs: 'windows' }), null);
    assert.equal(terminalEntryFor({ sessionId: 's_1', remoteHost: 'winbox', remoteOs: 'win32' }), null);
  });
  test('远程 Linux 显示，机器名去掉 user@；没有会话 id 不显示', () => {
    assert.deepEqual(terminalEntryFor({ sessionId: 's_1', remoteHost: 'tokyo-linux' }), { host: 'tokyo-linux' });
    assert.deepEqual(terminalEntryFor({ sessionId: 's_1', remoteHost: 'ec2-user@10.0.0.1', remoteOs: 'linux' }), { host: '10.0.0.1' });
    assert.equal(terminalEntryFor({ sessionId: null, remoteHost: 'tokyo-linux' }), null);
  });
  test('ChatArea 按这个纯函数决定显示终端按钮，不看连没连上', () => {
    const src = read('src', 'renderer', 'components', 'ChatArea.tsx');
    assert.ok(src.includes('const terminalPanelHost = terminalEntryFor({ sessionId: currentSessionId, remoteHost: remoteHostLabel })?.host;'));
    assert.ok(src.includes('terminalHost={terminalPanelHost}'));
    const at = src.indexOf('className={`composer-terminal-btn');
    const btn = src.slice(at - 300, src.indexOf('</button>', at));
    assert.match(btn, /Open a terminal on \{host\}/);
    assert.doesNotMatch(btn, /disabled=\{[^}]*(sessionConnected|status)/, '没连上也能点');
  });
  test('位置：终端按钮和发送键在同一个右侧容器 .composer-actions 里，终端在发送键前面', () => {
    const src = read('src', 'renderer', 'components', 'ChatArea.tsx');
    const at = src.indexOf('<div className="composer-actions">');
    assert.ok(at > 0);
    const box = src.slice(at, src.indexOf('</div>', at));
    const term = box.indexOf('className={`composer-terminal-btn');
    const send = box.indexOf('{sendControl}');
    assert.ok(term > 0 && send > term, '终端按钮在发送 / 停止按钮紧左边');
    /* 发送 / 停止三种状态都在 sendControl 里，没有漏在容器外面的 */
    const ctl = src.slice(src.indexOf('const sendControl = isLooping ? ('), at);
    assert.equal((ctl.match(/className=\{?[`"]composer-send/g) || []).length, 3);
    const css = read('src', 'renderer', 'styles', 'global.css');
    assert.match(css, /\.composer-actions \{\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  flex-shrink: 0;\n  margin-left: auto;\n\}/);
  });
  test('本机会话（没有终端按钮）：不渲染终端按钮和右侧容器，发送键还是工具条的直接子元素', () => {
    const src = read('src', 'renderer', 'components', 'ChatArea.tsx');
    assert.ok(src.includes('if (!terminalHost || !sessionId) return sendControl;'));
    assert.equal(src.split('className={`composer-terminal-btn').length - 1, 1, '终端按钮只在 composer-actions 那一处');
    assert.ok(src.indexOf('if (!terminalHost || !sessionId) return sendControl;') < src.indexOf('<div className="composer-actions">'));
  });
  test('按钮：IconTerminal（18px）+「终端」文字；旧的 `>_` 文字没了；窄栏用 container query 只留图标', () => {
    const src = read('src', 'renderer', 'components', 'ChatArea.tsx');
    const at = src.indexOf('className={`composer-terminal-btn');
    const btn = src.slice(at, src.indexOf('</button>', at));
    assert.match(btn, /<IconTerminal size=\{18\} \/>/);
    assert.match(btn, /<span className="composer-terminal-label">\{t\('Terminal'\)\}<\/span>/);
    assert.equal(t('zh', 'Terminal'), '终端');
    assert.ok(/import \{[^}]*\bIconTerminal\b[^}]*\} from '\.\/Icons';/.test(src));
    const css = read('src', 'renderer', 'styles', 'global.css');
    for (const f of [src, css, read('src', 'renderer', 'components', 'TerminalPanel.tsx')]) {
      assert.ok(!f.includes('composer-terminal-glyph'), '旧的文字字形和它的 CSS 都删掉');
    }
    const q = css.slice(css.indexOf('@container pane (max-width: 560px) {'));
    assert.ok(q.slice(0, q.indexOf('\n}')).includes('.composer-terminal-label { display: none; }'));
  });
  test('样子：和发送键同高同圆角、边框 + 淡底 + 主文字色，悬停强调色，有按压态；只用主题变量、不随引擎变色', () => {
    const css = read('src', 'renderer', 'styles', 'global.css');
    const rule = (sel: string) => { const i = css.indexOf(`${sel} {`); assert.ok(i >= 0, sel); return css.slice(i, css.indexOf('}', i)); };
    const base = rule('.composer-terminal-btn');
    assert.match(rule('.composer-send'), /height: 32px/);
    assert.match(base, /height: 32px/);
    assert.match(base, /border: 1px solid var\(--border-strong\)/);
    assert.match(base, /background: var\(--bg-tertiary\)/);
    assert.match(base, /color: var\(--text\);/);
    assert.match(base, /font-size: 13px/);
    assert.match(rule('.composer-terminal-btn:hover'), /border-color: var\(--accent\)/);
    assert.match(rule('.composer-terminal-btn:hover svg'), /color: var\(--accent\)/);
    assert.match(rule('.composer-terminal-btn:active'), /transform/);
    /* 按钮这几条（含面板开着时的按下态）：不新造颜色、不跟引擎色 */
    const all = css.slice(css.indexOf('.composer-terminal-btn {'), css.indexOf('.composer-terminal-btn.on svg'));
    assert.doesNotMatch(all, /#[0-9a-f]{3,6}\b|engine-accent/i, '不新造颜色、不跟引擎色');
    assert.match(rule('.composer-terminal-btn.on'), /border-color: var\(--accent\)/, '面板开着：按下态');
  });
  test('IconTerminal 和 IconPaperclip / IconQueue 同一套规格', () => {
    const icons = read('src', 'renderer', 'components', 'Icons.tsx');
    const svgOf = (name: string) => {
      const at = icons.indexOf(`export const ${name}: React.FC<IconProps> = ({ size = 17, className }) => (`);
      assert.ok(at >= 0, `${name} 默认 17px`);
      const m = /<svg ([^>]*)>/.exec(icons.slice(at));
      return m![1];
    };
    const term = svgOf('IconTerminal');
    assert.equal(term, svgOf('IconPaperclip'));
    assert.equal(term, svgOf('IconQueue'));
    for (const attr of ['viewBox="0 0 24 24"', 'fill="none"', 'stroke="currentColor"', 'strokeWidth="2"', 'strokeLinecap="round"', 'strokeLinejoin="round"']) assert.ok(term.includes(attr), attr);
    const body = icons.slice(icons.indexOf('export const IconTerminal'), icons.indexOf('</svg>', icons.indexOf('export const IconTerminal')));
    assert.match(body, /<rect [^>]*rx="2(\.\d)?"/, '圆角窗口');
    assert.ok(!/fill="(?!none)/.test(body), '纯线条，不填色');
  });
});

describe('ssh 参数：复用会话的连接方式 + -tt + cwd', () => {
  const hostIndex = (args: string[], host: string) => args.lastIndexOf(host);

  for (const flavor of ['posix', 'win32'] as const) {
    test(`SSM（${flavor}）：ProxyCommand / HostKeyAlias 原样保留，-tt -e none 在 host 前，远端进工作目录`, () => {
      setProxyFlavorOverride(flavor);
      try {
        const cmd = remoteTerminalCommand('/home/ec2-user/.cache/kirolex/blog-1234abcd', { cols: 132, rows: 40 });
        const args = terminalSshArgs(buildSshArgs(SSM as any, cmd));
        const h = hostIndex(args, SSM.sshHost);
        assert.ok(h > 0);
        assert.equal(args[h + 1], cmd, '最后一项是远端命令');
        assert.deepEqual(args.slice(h - 3, h), ['-tt', '-e', 'none']);
        assert.ok(args.some((a) => a.startsWith('ProxyCommand=') && a.includes('ssm') && a.includes('start-session')), 'SSM 的 ProxyCommand 在');
        assert.ok(args.includes(`HostKeyAlias=${SSM.ssmInstanceId}`));
        /* 临时公钥模式：用自己备好的那把密钥 */
        assert.ok(args.includes('-i'));
        assert.match(cmd, /'\/home\/ec2-user\/\.cache\/kirolex\/blog-1234abcd' 132 40$/);
      } finally { setProxyFlavorOverride(undefined); }
    });
  }

  test('直连：端口 / 私钥原样，-tt 在 host 前；没有工作目录就传空（远端留在 home）', () => {
    const cmd = remoteTerminalCommand(undefined, { cols: 80, rows: 24 });
    const args = terminalSshArgs(buildSshArgs(DIRECT as any, cmd));
    const h = hostIndex(args, DIRECT.sshHost);
    assert.deepEqual(args.slice(h - 3, h + 2), ['-tt', '-e', 'none', DIRECT.sshHost, cmd]);
    assert.deepEqual(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2), ['-p', '2222']);
    assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2), ['-i', '/k/id_ed25519']);
    assert.ok(!args.some((a) => a.startsWith('ProxyCommand=')));
    assert.match(cmd, / '' 80 24$/);
    assert.match(cmd, /exec "\$\{SHELL:-\/bin\/sh\}" -l/, '起用户自己的登录 shell');
  });

  test('参数太短（不是 buildSshArgs 的结果）直接抛', () => {
    assert.throws(() => terminalSshArgs(['host']));
  });

  test('大小：坏值退回 80×24，上限裁掉', () => {
    assert.deepEqual(clampSize(undefined), { cols: 80, rows: 24 });
    assert.deepEqual(clampSize({ cols: NaN, rows: -1 }), { cols: 80, rows: 24 });
    assert.deepEqual(clampSize({ cols: 99999, rows: 30.7 }), { cols: 1000, rows: 30 });
  });

  test('远端命令真的在 sh 里跑：打 tty 标记、cd 进工作目录（~ 展开；进不去就 home）、exec 登录 shell', { skip: !shAvailable() }, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-term-home-'));
    try {
      fs.mkdirSync(path.join(home, 'work-dir-abc'));
      const fakeShell = path.join(home, 'fake-shell.sh');
      fs.writeFileSync(fakeShell, '#!/bin/sh\necho "ARGS=$*"\necho "PWD_BASE=$(basename "$(pwd)")"\n');
      fs.chmodSync(fakeShell, 0o755);
      const run = (cwd: string | undefined) => execFileSync('sh', ['-c', remoteTerminalCommand(cwd, { cols: 100, rows: 30 })], {
        env: { ...process.env, HOME: home, SHELL: toShPath(fakeShell) }, encoding: 'utf8',
      });
      const a = run('~/work-dir-abc');
      assert.match(a, /^KIROLEX_TTY /m);
      assert.match(a, /^ARGS=-l$/m);
      assert.match(a, /^PWD_BASE=work-dir-abc$/m);
      const b = run('/definitely/not/here');
      assert.match(b, new RegExp(`^PWD_BASE=${path.basename(home)}$`, 'm'), '进不去就留在 home');
      const c = run(undefined);
      assert.match(c, new RegExp(`^PWD_BASE=${path.basename(home)}$`, 'm'));
      const d = run(path.join(home, "it's here"));
      assert.match(d, new RegExp(`^PWD_BASE=${path.basename(home)}$`, 'm'), '带单引号的路径不会把命令拆坏');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});

function shAvailable(): boolean {
  try { execFileSync('sh', ['-c', 'true']); return true; } catch { return false; }
}
/** Git Bash 的 sh 要 /c/... 形式的路径。 */
function toShPath(p: string): string {
  if (process.platform !== 'win32') return p;
  return p.replace(/^([A-Za-z]):[\\/]/, (_m, d) => `/${d.toLowerCase()}/`).replace(/\\/g, '/');
}

describe('改大小：tty 标记 + stty', () => {
  test('标记行被摘掉（分几块到达、\\r\\n 都认），后面的输出原样', () => {
    const f = new TtyMarkerFilter();
    assert.equal(f.push(Buffer.from('KIROLEX_')).length, 0);
    assert.equal(f.push(Buffer.from('TTY /dev/pts/3')).length, 0);
    assert.equal(f.push(Buffer.from('\r\nhello$ ')).toString(), 'hello$ ');
    assert.equal(f.tty, '/dev/pts/3');
    assert.equal(f.push(Buffer.from('KIROLEX_TTY again\r\n')).toString(), 'KIROLEX_TTY again\r\n', '只摘开头那一行');
  });
  test('标记前面先来了控制序列（实测 ConPTY 先发清屏 / 光标显隐）：序列留给终端，标记照样摘掉', () => {
    const f = new TtyMarkerFilter();
    assert.equal(f.push(Buffer.from('\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;title\x07')).length, 0, '只有控制序列：先攒着');
    assert.equal(f.push(Buffer.from('KIROLEX_TTY /dev/cons0\r\n$ ')).toString(), '\x1b[?25l\x1b[2J\x1b[m\x1b[H\x1b]0;title\x07$ ');
    assert.equal(f.tty, '/dev/cons0');
  });
  test('标记前面有 ~/.bashrc 的欢迎文字（sshd 起 bash 时非交互也读 .bashrc）：欢迎文字照常显示，标记照样摘掉、tty 记下', () => {
    const f = new TtyMarkerFilter();
    assert.equal(f.push(Buffer.from('Welcome\r\nKIROLEX_TTY /dev/pts/7\r\n')).toString(), 'Welcome\r\n');
    assert.equal(f.tty, '/dev/pts/7');
    assert.equal(remoteResizeCommand(f.tty, { cols: 120, rows: 40 }), "stty rows 40 cols 120 < '/dev/pts/7'");
    /* 分几块到、欢迎文字先到（马上交出去，不等标记） */
    const g = new TtyMarkerFilter();
    assert.equal(g.push(Buffer.from('\x1b[2JHello from ')).toString(), '\x1b[2JHello from ', '不可能是标记的半行马上交出去');
    assert.equal(g.push(Buffer.from('bashrc\r\nLast login: x\r\nKIROLEX')).toString(), 'bashrc\r\nLast login: x\r\n');
    assert.equal(g.push(Buffer.from('_TTY /dev/pts/2\r\n$ ')).toString(), '$ ');
    assert.equal(g.tty, '/dev/pts/2');
    assert.equal(g.push(Buffer.from('KIROLEX_TTY fake\r\n')).toString(), 'KIROLEX_TTY fake\r\n', '只摘第一次');
    assert.equal(g.tty, '/dev/pts/2');
  });
  test('一直没有标记：输出一字不少地放行，看够上限就不再找', () => {
    const f = new TtyMarkerFilter(64);
    let got = '';
    for (let i = 0; i < 10; i++) got += f.push(Buffer.from(`line ${i} of output\r\n`)).toString();
    got += f.push(Buffer.from('KIROLEX_TTY /dev/pts/9\r\n')).toString();
    assert.equal(f.tty, undefined, '上限之后不再认');
    assert.ok(got.endsWith('KIROLEX_TTY /dev/pts/9\r\n'));
    assert.ok(got.startsWith('line 0 of output\r\n'));
  });
  test('开头不是标记：原样放行（ssh 的报错之类不能被吞）', () => {
    const f = new TtyMarkerFilter();
    assert.equal(f.push(Buffer.from('Permission denied\r\n')).toString(), 'Permission denied\r\n');
    assert.equal(f.tty, undefined);
    const g = new TtyMarkerFilter();
    assert.equal(g.push(Buffer.from('KIRO')).length, 0);
    assert.equal(g.flush().toString(), 'KIRO', '连接结束时攒着的交出去');
  });
  test('stty 命令：只认 /dev/... 的 tty', () => {
    assert.equal(remoteResizeCommand('/dev/pts/3', { cols: 120, rows: 40 }), "stty rows 40 cols 120 < '/dev/pts/3'");
    assert.equal(remoteResizeCommand('not a tty', { cols: 120, rows: 40 }), null);
    assert.equal(remoteResizeCommand('/dev/pts/3; rm -rf ~', { cols: 1, rows: 1 }), null);
    assert.equal(remoteResizeCommand('/dev/../etc/passwd', { cols: 1, rows: 1 }), null);
    assert.equal(remoteResizeCommand(undefined, { cols: 1, rows: 1 }), null);
  });
});

class FakeChild extends EventEmitter {
  written: Buffer[] = [];
  ended = false;
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = {
    destroyed: false,
    write: (b: Buffer | string) => { this.written.push(Buffer.from(b)); return true; },
    end: () => { this.ended = true; },
    on: () => undefined,
  };
}

function fakeTerminal(cwd?: string) {
  const spawned: string[][] = [];
  const once: string[][] = [];
  const killed: FakeChild[] = [];
  const data: string[] = [];
  const states: TerminalState[] = [];
  let child: FakeChild | null = null;
  const term = new RemoteTerminal({
    prepare: async () => {},
    sshArgs: (cmd) => ['-o', 'BatchMode=yes', 'u@h', cmd],
    spawn: (args) => { spawned.push(args); child = new FakeChild(); return child as unknown as TermChild; },
    runOnce: async (args) => { once.push(args); },
    kill: (c) => { killed.push(c as unknown as FakeChild); },
    resizeDebounceMs: 0,
  }, cwd, { onData: (b) => data.push(b.toString()), onState: (s) => states.push(s) });
  return { term, spawned, once, killed, data, states, child: () => child! };
}

const waitFor = async (cond: () => boolean, what: string, ms = 3000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) assert.fail(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('一条终端连接', () => {
  test('起 ssh -tt；按键原样写进 stdin（Ctrl+C / D / G / X、方向键、Tab、中文）', async () => {
    const f = fakeTerminal('/w');
    await f.term.start({ cols: 100, rows: 30 });
    assert.equal(f.spawned.length, 1);
    assert.deepEqual(f.spawned[0].slice(0, 6), ['-o', 'BatchMode=yes', '-tt', '-e', 'none', 'u@h']);
    assert.match(f.spawned[0][6], /'\/w' 100 30$/);
    const keys = ['\x03', '\x04', '\x07', '\x18', '\x1b[A', '\t', 'ls\r', '中文'];
    for (const k of keys) assert.equal(f.term.write(k), true);
    assert.deepEqual(f.child().written.map((b) => b.toString('utf8')), keys);
    assert.deepEqual([...f.child().written[2]], [0x07]);
    assert.deepEqual([...f.child().written[3]], [0x18]);
  });

  test('输出：标记行摘掉、拿到 tty；改大小走一次性 ssh 的 stty（只发最新的那次）', async () => {
    const f = fakeTerminal();
    await f.term.start({ cols: 80, rows: 24 });
    f.term.resize({ cols: 90, rows: 24 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(f.once.length, 0, 'tty 还不知道：先不发');
    f.child().stdout.emit('data', Buffer.from('KIROLEX_TTY /dev/pts/7\r\n[me@box ~]$ '));
    assert.deepEqual(f.data, ['[me@box ~]$ ']);
    assert.ok(f.states.some((s) => s.state === 'connected'));
    await waitFor(() => f.once.length === 1, '补发等 tty 期间的那次改大小');
    assert.deepEqual(f.once[0], ['-o', 'BatchMode=yes', 'u@h', "stty rows 24 cols 90 < '/dev/pts/7'"]);
    f.term.resize({ cols: 100, rows: 30 });
    f.term.resize({ cols: 120, rows: 40 });
    await waitFor(() => f.once.length === 2, '合并后的那次');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.once.length, 2, '连着两次只发最后一次');
    assert.equal(f.once[1][3], "stty rows 40 cols 120 < '/dev/pts/7'");
    f.term.resize({ cols: 120, rows: 40 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.once.length, 2, '大小没变不发');
  });

  test('欢迎文字先到（已连接）→ 改窗口大小、防抖过去 → tty 标记才到：标记一到就补发那次改大小', async () => {
    const f = fakeTerminal();
    await f.term.start({ cols: 80, rows: 24 });
    f.child().stdout.emit('data', Buffer.from('Welcome to box\r\n'));
    assert.ok(f.states.some((s) => s.state === 'connected'));
    f.term.resize({ cols: 120, rows: 40 });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.once.length, 0, 'tty 还不知道：先不发');
    f.child().stdout.emit('data', Buffer.from('KIROLEX_TTY /dev/pts/4\r\n$ '));
    await waitFor(() => f.once.length === 1, '认出 tty 后补发改大小');
    assert.equal(f.once[0][3], "stty rows 40 cols 120 < '/dev/pts/4'");
    assert.deepEqual(f.data, ['Welcome to box\r\n', '$ ']);
  });

  test('断开：报 closed（不自动关），可以重新连接；关窗口 = 结束 ssh，之后不再报事', async () => {
    const f = fakeTerminal();
    await f.term.start({ cols: 80, rows: 24 });
    f.child().stderr.emit('data', Buffer.from('Connection closed by remote host\n'));
    f.child().emit('exit', 255, null);
    assert.deepEqual(f.states.at(-1), { state: 'closed', code: 255 });
    assert.ok(f.data.join('').includes('Connection closed by remote host\r\n'), 'ssh 的报错显示在终端里');
    assert.equal(f.term.write('x'), false, '断开后输入不写');
    await f.term.start();
    assert.equal(f.spawned.length, 2, '重新连接 = 再起一条');
    const second = f.child();
    const n = f.states.length;
    f.term.close();
    assert.deepEqual(f.killed, [second]);
    assert.equal(second.ended, true);
    second.emit('exit', null, 'SIGTERM');
    assert.equal(f.states.length, n, '关掉之后不再报');
    await f.term.start();
    assert.equal(f.spawned.length, 2, '关掉之后不再连');
  });

  test('prepare 失败（SSM 推公钥被限流之类）：不起 ssh，报 closed + 原因', async () => {
    const states: TerminalState[] = [];
    let spawned = 0;
    const term = new RemoteTerminal({
      prepare: async () => { throw new Error('throttled'); },
      sshArgs: (c) => ['h', c], spawn: () => { spawned++; return new FakeChild() as unknown as TermChild; },
      runOnce: async () => {}, kill: () => {},
    }, undefined, { onData: () => {}, onState: (s) => states.push(s) });
    await term.start();
    assert.equal(spawned, 0);
    assert.deepEqual(states.at(-1), { state: 'closed', code: null, error: 'throttled' });
  });
});

describe('终端窗口的按键：除了复制粘贴全部交给远端', () => {
  const k = (key: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) =>
    ({ key, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...mods });
  for (const platform of ['win32', 'linux', 'darwin']) {
    test(`${platform}：Ctrl+C / D / G / X / W / R、方向键、Tab、Esc 都透传`, () => {
      for (const key of ['c', 'd', 'g', 'x', 'w', 'r', 'v']) assert.equal(terminalKeyAction(k(key, { ctrlKey: true }), platform), 'pass', `Ctrl+${key}`);
      for (const key of ['ArrowUp', 'ArrowLeft', 'Tab', 'Escape', 'Enter', 'Backspace', 'F5']) assert.equal(terminalKeyAction(k(key), platform), 'pass', key);
      assert.equal(terminalKeyAction(k('b', { altKey: true }), platform), 'pass', 'Alt+B（readline 往回一个词）');
    });
  }
  test('Windows / Linux：Ctrl+Shift+C / V 复制粘贴，Shift+Insert 粘贴', () => {
    assert.equal(terminalKeyAction(k('C', { ctrlKey: true, shiftKey: true }), 'win32'), 'copy');
    assert.equal(terminalKeyAction(k('V', { ctrlKey: true, shiftKey: true }), 'linux'), 'paste');
    assert.equal(terminalKeyAction(k('Insert', { shiftKey: true }), 'win32'), 'paste');
  });
  test('macOS：⌘ 组合键交给系统菜单（⌘C / ⌘V / ⌘W），不发给远端', () => {
    for (const key of ['c', 'v', 'w']) assert.equal(terminalKeyAction(k(key, { metaKey: true }), 'darwin'), 'native');
  });
  test('终端面板按这个纯函数拦键', () => {
    const ui = read('src', 'renderer', 'terminalRegistry.ts');
    assert.ok(ui.includes('term.attachCustomKeyEventHandler((e) => {\n    const action = terminalKeyAction(e, PLATFORM);\n    if (action === \'pass\') return true;'));
    assert.ok(ui.includes('term.onData((d) => api?.termInput(sessionId, d))'));
  });
});

describe('终端有焦点时 KiroLex 的快捷键不处理', () => {
  test('isTerminalKeyEvent：按键来自终端画面（.kx-term-screen 里）才算', () => {
    const inside = { closest: (sel: string) => (sel === '.kx-term-screen' ? {} : null) };
    const outside = { closest: () => null };
    assert.equal(isTerminalKeyEvent({ target: inside as any }), true);
    assert.equal(isTerminalKeyEvent({ target: outside as any }), false);
    assert.equal(isTerminalKeyEvent({ target: null }), false);
    assert.equal(isTerminalKeyEvent({ target: {} as any }), false, 'window / document 本身（没有 closest）');
  });
  test('挂在 window / document 上的快捷键（⌘F、⌘W / ⌘1–9、⌘A、Esc 关浮层）开头都先问一句', () => {
    const R = (...p: string[]) => read('src', 'renderer', ...p);
    const cases: Array<[string, string]> = [
      [R('App.tsx'), "if (event.key.toLowerCase() === 'w') {"],
      [R('components', 'ChatArea.tsx'), "if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {\n        event.preventDefault();\n        setFindOpen(true);"],
      [R('components', 'ChatArea.tsx'), "if ((e.ctrlKey || e.metaKey) && e.key === 'a') {"],
      [R('components', 'PreviewFind.tsx'), "if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {"],
      [R('components', 'ReviewPane.tsx'), "if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key !== 'a' || e.defaultPrevented) return;"],
    ];
    for (const [src, anchor] of cases) {
      const at = src.indexOf(anchor);
      assert.ok(at > 0, anchor);
      assert.match(src.slice(Math.max(0, at - 260), at), /if \(isTerminalKeyEvent\((event|e)\)\) return;/, anchor);
    }
    /* 📦 产出浮层（OutputsPopover）点到终端里就按「点外面」先收起了，Esc 到不了它，不用加 */
    for (const f of ['OutputsPanel.tsx', 'RevisionUi.tsx', 'ScheduleExpiryPopover.tsx']) {
      assert.match(R('components', f), /e\.key === 'Escape' && !isTerminalKeyEvent\(e\)/, `${f}：Esc 关浮层`);
    }
  });
  test('主进程：终端有焦点时不拦缩放键；macOS 的 ⌘W 挡住不关主窗口', () => {
    const M = read('src', 'main', 'index.ts');
    const at = M.indexOf("mainWindow.webContents.on('before-input-event', (event, input) => {");
    const body = M.slice(at, at + 700);
    assert.ok(body.indexOf('if (terminalHasFocus) {') > 0 && body.indexOf('if (terminalHasFocus) {') < body.indexOf('zoomKeyAction('), '先看终端焦点');
    assert.match(body, /process\.platform === 'darwin'[^\n]*input\.meta[^\n]*'w'\) event\.preventDefault\(\);\n      return;/);
    assert.ok(M.includes("ipcMain.on('term:focus', (event, focused: unknown) => {\n    if (!fromMainWindow(event)) return;\n    terminalHasFocus = focused === true;"));
    const reg = read('src', 'renderer', 'terminalRegistry.ts');
    assert.ok(reg.includes("el.addEventListener('focusin', () => api?.termFocus(true));"));
    assert.ok(reg.includes("el.addEventListener('focusout', () => api?.termFocus(false));"));
  });
});

describe('终端面板：输入框下方、按会话、开关 / 收起 / 关闭、高度', () => {
  const mk = () => {
    const saved: Array<Record<string, number>> = [];
    const p = createTerminalPanels({ loadHeights: () => ({ s_old: 300 }), saveHeights: (h) => saved.push(h) });
    return { p, saved };
  };
  test('按钮切换：没开 → 开（要连）；开着 → 收起；收起 → 原样显示', () => {
    const { p } = mk();
    assert.deepEqual(p.get('s1'), { open: false, visible: false, conn: { state: 'closed' } });
    assert.equal(p.toggle('s1'), 'start');
    assert.deepEqual(p.get('s1'), { open: true, visible: true, conn: { state: 'connecting' } });
    assert.equal(p.toggle('s1'), 'hide');
    assert.equal(p.get('s1').open, true, '收起：连接还在');
    assert.equal(p.get('s1').visible, false);
    assert.equal(p.toggle('s1'), 'show');
    assert.equal(p.get('s1').visible, true);
  });
  test('▾ 收起保留（open 还在）；✕ 关闭清掉，再开是新的一条', () => {
    const { p } = mk();
    p.toggle('s1');
    p.setConn('s1', { state: 'connected' });
    p.collapse('s1');
    assert.equal(p.get('s1').open, true);
    assert.deepEqual(p.get('s1').conn, { state: 'connected' });
    p.close('s1');
    assert.equal(p.get('s1').open, false);
    assert.equal(p.toggle('s1'), 'start');
    assert.deepEqual(p.get('s1').conn, { state: 'connecting' });
  });
  test('按会话独立：一条开着不影响别的；没开的会话没有面板', () => {
    const { p } = mk();
    p.toggle('a');
    p.toggle('b');
    p.collapse('b');
    p.setConn('a', { state: 'closed', code: 255 });
    assert.equal(p.get('a').visible, true);
    assert.equal(p.get('b').visible, false);
    assert.deepEqual(p.get('b').conn, { state: 'connecting' });
    assert.equal(p.get('c').open, false);
    assert.deepEqual(p.openIds().sort(), ['a', 'b']);
    p.setConn('c', { state: 'connected' });
    assert.equal(p.get('c').open, false, '没开的会话不因为状态消息凭空出现');
  });
  test('高度：默认窗格高度的 35%；消息区 ≥ 160、终端 ≥ 120；按会话记住（存本机）', () => {
    assert.equal(defaultTerminalHeight(800), 280);
    assert.equal(defaultTerminalHeight(200), 120);
    /* space = 消息区 + 终端现在一共的高度 */
    assert.equal(clampTerminalHeight(50, 600), 120, '终端最少 120');
    assert.equal(clampTerminalHeight(550, 600), 440, '消息区至少留 160');
    assert.equal(clampTerminalHeight(300, 600), 300);
    assert.equal(clampTerminalHeight(300, 200), 120, '地方不够时终端保底 120');
    assert.equal(clampTerminalHeight(NaN, 600), 120);
    const { p, saved } = mk();
    assert.equal(p.height('s_old'), 300);
    assert.equal(p.height('s_new'), undefined);
    p.setHeight('s_new', 233.6);
    assert.equal(p.height('s_new'), 234);
    assert.deepEqual(saved.at(-1), { s_old: 300, s_new: 234 });
    assert.equal(TERMINAL_HEIGHTS_KEY, 'kirolex-terminal-heights');
    const reg = read('src', 'renderer', 'terminalRegistry.ts');
    assert.ok(reg.includes('saveHeights: (h) => uiSet(TERMINAL_HEIGHTS_KEY, JSON.stringify(h)),'), '存 ui-state（本机，不进 S3）');
    assert.doesNotMatch(read('src', 'main', 's3Sync.ts'), /terminal-heights/);
  });
  test('高度重新夹取：整格、消息区、输入区任何一个变了都重算（拉高输入框时终端让出地方，消息区不低于 160）', () => {
    const panel = read('src', 'renderer', 'components', 'TerminalPanel.tsx');
    const at = panel.indexOf('const ro = new ResizeObserver(() => relayout());');
    assert.ok(at > 0);
    const body = panel.slice(at, panel.indexOf('}, [visible, relayout]);', at));
    assert.match(body, /ro\.observe\(pane\);/);
    assert.ok(body.includes("pane.querySelectorAll(':scope > .chat-messages, :scope > .chat-input-area')"), '消息区和输入区也看着');
    /* relayout 按「消息区 + 终端」现在的总高度夹 —— 输入框拉高 120 后总高度少 120，终端跟着让 */
    assert.ok(panel.includes('return { space: (msgs?.offsetHeight || 0) + own, pane: pane?.clientHeight || 0 };'));
    const before = { msgs: 160, term: 400 };
    const space = before.msgs + before.term - 120;
    const term = clampTerminalHeight(400, space);
    assert.equal(term, 280);
    assert.equal(space - term, 160, '消息区还是 160');
  });
  test('拖动不回弹：pointermove → 消息区 ResizeObserver 重算 → pointerup，重算用的是拖到的高度（第一次拖、再拖都一样）', () => {
    let stored: number | undefined;
    const saves: number[] = [];
    const h = createTerminalHeight(() => stored, (px) => { stored = px; saves.push(px); });
    const space = 600;      // 消息区 + 终端，拖动时不变
    const pane = 800;
    assert.equal(h.current(space, pane), 280, '没记过：窗格的 35%');
    /* 第一次拖：pointermove 到 400 → 消息区变了 → 观察者回调重算 */
    assert.equal(h.drag(400, space), 400);
    assert.equal(h.current(space, pane), 400, '重算不能退回默认的 280');
    assert.equal(h.drag(420, space), 420);
    assert.equal(h.current(space, pane), 420);
    assert.deepEqual(saves, [], '松手之前不存');
    h.dragEnd();
    assert.deepEqual(saves, [420]);
    assert.equal(h.current(space, pane), 420, '松手之后用记下的');
    /* 再拖一次：记下的是 420，拖到 300 时重算不能回到 420 */
    assert.equal(h.drag(300, space), 300);
    assert.equal(h.current(space, pane), 300);
    h.dragEnd();
    assert.equal(stored, 300);
    /* 拖动也受上下限：消息区留 160、终端最少 120 */
    assert.equal(h.drag(10_000, space), 440);
    assert.equal(h.current(space, pane), 440);
    assert.equal(h.drag(5, space), 120);
    h.dragEnd();
    /* 没拖动就松手（点了一下把手）：不存 */
    const n = saves.length;
    h.dragEnd();
    assert.equal(saves.length, n);
    /* 空间变小（拉高输入框）只把显示的夹小，想要的不变：空间回来终端也回来 */
    stored = 400;
    assert.equal(h.current(500, pane), 340);
    assert.equal(h.current(600, pane), 400);
    /* 面板里接的就是它 */
    const panel = read('src', 'renderer', 'components', 'TerminalPanel.tsx');
    assert.ok(panel.includes('setHeight(heightModel.current(space, pane));'));
    assert.ok(panel.includes('setHeight(heightModel.drag(startH + (startY - ev.clientY), space));'));
    assert.ok(panel.includes('heightModel.dragEnd();'));
    assert.doesNotMatch(panel, /terminalPanels\.height\(sessionId\) \?\? defaultTerminalHeight/, 'relayout 不再直接拿记下的旧值');
  });
  test('ChatArea：面板渲染在输入框（.chat-input-area）之后、整格宽；按钮开 / 关它并显示按下态', () => {
    const src = read('src', 'renderer', 'components', 'ChatArea.tsx');
    const input = src.indexOf('className="chat-input-area"\n');
    const panel = src.indexOf('<TerminalPanel key={currentSessionId} sessionId={currentSessionId} host={terminalPanelHost} />');
    assert.ok(input > 0 && panel > input, '终端面板在输入框后面');
    assert.ok(src.slice(input, panel).includes("{!readOnly && currentSessionId && terminalPanelHost && ("));
    const at = src.indexOf('className={`composer-terminal-btn');
    const btn = src.slice(at, src.indexOf('</button>', at));
    assert.match(btn, /aria-pressed=\{terminalShown\}/);
    assert.match(btn, /onClick=\{\(\) => toggleTerminal\(sessionId\)\}/);
    assert.match(src, /composer-terminal-btn\$\{terminalShown \? ' on' : ''\}/);
    const css = read('src', 'renderer', 'styles', 'global.css');
    const rule = css.slice(css.indexOf('.kx-term-panel {'), css.indexOf('}', css.indexOf('.kx-term-panel {')));
    assert.match(rule, /width: 100%/);
    assert.match(rule, /min-height: 120px/);
  });
  test('收起 / 切会话只摘下 xterm（内容、滚动、连接都在）；✕ 关闭才断开 ssh 并扔掉 xterm', () => {
    const reg = read('src', 'renderer', 'terminalRegistry.ts');
    const fn = (name: string) => { const i = reg.indexOf(`export function ${name}(`); assert.ok(i > 0, name); return reg.slice(i, reg.indexOf('\n}\n', i)); };
    for (const name of ['detachTerminal', 'collapseTerminal']) {
      assert.doesNotMatch(fn(name), /termClose|dispose\(/, `${name} 不断开`);
    }
    assert.match(fn('detachTerminal'), /x\.viewportY = buf\.viewportY;/);
    assert.match(fn('attachTerminal'), /container\.appendChild\(x\.el\);/);
    assert.match(fn('attachTerminal'), /x\.term\.scrollToLine\(x\.viewportY\)/);
    const close = fn('closeTerminalSession');
    assert.match(close, /termClose\(sessionId\)/);
    assert.match(close, /x\.term\.dispose\(\);/);
    assert.match(close, /terminalPanels\.close\(sessionId\);/);
    /* 面板卸载时（切会话 / 收起）只摘下 */
    const panel = read('src', 'renderer', 'components', 'TerminalPanel.tsx');
    assert.ok(panel.includes('return () => { ro.disconnect(); detachTerminal(sessionId); };'));
    assert.ok(panel.includes("onClick={() => collapseTerminal(sessionId)}>▾</button>"));
    assert.ok(panel.includes("onClick={() => closeTerminalSession(sessionId)}>✕</button>"));
    /* 主进程：按会话一条，✕ 关闭（term:close）才结束；KiroLex 退出 / 主窗口重新加载时全部断开 */
    const M = read('src', 'main', 'index.ts');
    assert.ok(M.includes('const terminals = new Map<string, TerminalSession>();'));
    assert.match(M, /ipcMain\.handle\('term:close', \(event, sessionId: unknown\) => \{\n    const t = terminalFor\(event, sessionId\);\n    if \(t\) closeTerminal\(t\.sessionId\);/);
    assert.match(M, /try \{ closeAllTerminals\(\); \} catch/);
    assert.ok(M.includes("mainWindow.webContents.on('did-finish-load', () => { terminalHasFocus = false; closeAllTerminals(); });"));
  });
  test('不再开独立的终端窗口：没有 terminal:open / terminal.html / terminalPreload，vite 只有一个页面', () => {
    const M = read('src', 'main', 'index.ts');
    assert.doesNotMatch(M, /'terminal:open'|terminalPreload|terminal\.html|terminalWindows/);
    const start = M.indexOf('/* ─── 远程会话的终端面板');
    const end = M.indexOf('/* ─── 远程会话的终端面板：完 ─── */');
    assert.ok(start > 0 && end > start);
    assert.doesNotMatch(M.slice(start, end), /new BrowserWindow/);
    for (const p of [['src', 'main', 'terminalPreload.ts'], ['src', 'renderer', 'terminal.html'], ['src', 'renderer', 'terminal', 'TerminalApp.tsx']]) {
      assert.equal(fs.existsSync(path.join(ROOT, ...p)), false, p.join('/'));
    }
    assert.doesNotMatch(read('vite.config.ts'), /terminal/);
    assert.doesNotMatch(read('src', 'renderer', 'components', 'ChatArea.tsx'), /terminalOpen/);
  });
});

describe('终端工具配置：只存本机，读写 + 规范化', () => {
  let home = '';
  afterEach(() => { if (home) fs.rmSync(home, { recursive: true, force: true }); home = ''; });

  test('文件在 ~/.kirolex/terminal-tools.json；没有文件 = 空（不内置任何工具）；写了能读回来', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-term-tools-'));
    const file = terminalToolsFile(home);
    assert.equal(file, path.join(home, '.kirolex', 'terminal-tools.json'));
    assert.deepEqual(readTerminalTools(file), []);
    const saved = writeTerminalTools(file, [
      { id: 'a1', name: ' mytool ', checkCommand: 'command -v mytool', installCommand: 'pip install --user mytool', hint: '装完重开终端' },
    ]);
    assert.deepEqual(saved, [{ id: 'a1', name: 'mytool', checkCommand: 'command -v mytool', installCommand: 'pip install --user mytool', hint: '装完重开终端' }]);
    assert.deepEqual(readTerminalTools(file), saved);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['terminal-tools.json'], 'tmp + rename，不留临时文件');
    fs.writeFileSync(file, '{bad json');
    assert.deepEqual(readTerminalTools(file), []);
  });

  test('坏项丢掉：没名字 / 没安装命令；id 缺 / 重复补一个', () => {
    const got = normalizeTools({ tools: [
      { name: 'x', installCommand: '' }, { name: '', installCommand: 'y' }, null, 'str',
      { id: 'dup', name: 'a', installCommand: 'ia' }, { id: 'dup', name: 'b', installCommand: 'ib' }, { name: 'c', installCommand: 'ic' },
    ] });
    assert.equal(got.length, 3);
    assert.equal(got[0].id, 'dup');
    assert.notEqual(got[1].id, 'dup');
    assert.equal(new Set(got.map((t) => t.id)).size, 3);
    assert.deepEqual(got.map((t) => t.checkCommand), ['', '', '']);
  });

  test('不在 S3 同步 / 备份的白名单里', () => {
    for (const list of [SESSION_FILES, SESSION_UPLOAD_FILES, SHARED_DIRS]) assert.ok(!list.some((x) => /terminal/i.test(x)));
    assert.doesNotMatch(read('src', 'main', 's3Sync.ts'), /terminal-tools/);
  });
});

describe('检查命令：一条 ssh 跑完，静默', () => {
  const tools: TerminalTool[] = [
    { id: 'a', name: 'A', checkCommand: "command -v a && echo 'x'", installCommand: 'i-a', hint: '' },
    { id: 'b', name: 'B', checkCommand: '', installCommand: 'i-b', hint: '' },
    { id: 'c', name: 'C', checkCommand: 'false', installCommand: 'i-c', hint: '' },
  ];
  test('脚本：每项 bash -lc、输出丢掉、只打标记；没检查命令的不跑', () => {
    const s = toolsCheckScript(tools);
    assert.match(s, /\$T bash -lc 'command -v a && echo '\\''x'\\''' <\/dev\/null >\/dev\/null 2>&1; echo "KIROLEX_TOOL 0 \$\?"/);
    assert.doesNotMatch(s, /KIROLEX_TOOL 1/);
    assert.match(s, /KIROLEX_TOOL 2/);
  });
  test('解析：0 = 已装，非 0 = 未装，没出现 = 未知', () => {
    assert.deepEqual(parseToolChecks('motd junk\nKIROLEX_TOOL 0 0\r\nKIROLEX_TOOL 2 127\nKIROLEX_TOOL 9 0\n', tools), { a: 'installed', b: 'unknown', c: 'missing' });
    assert.deepEqual(parseToolChecks('', tools), { a: 'unknown', b: 'unknown', c: 'unknown' });
  });
  test('脚本真的在 sh 里跑得通', { skip: !shAvailable() }, () => {
    const out = execFileSync('sh', ['-c', toolsCheckScript([
      { id: 'y', name: 'Y', checkCommand: 'true', installCommand: 'x', hint: '' },
      { id: 'n', name: 'N', checkCommand: 'exit 3', installCommand: 'x', hint: '' },
    ])], { encoding: 'utf8' });
    assert.deepEqual(parseToolChecks(out, [
      { id: 'y', name: 'Y', checkCommand: 'true', installCommand: 'x', hint: '' },
      { id: 'n', name: 'N', checkCommand: 'exit 3', installCommand: 'x', hint: '' },
    ]), { y: 'installed', n: 'missing' });
  });
});

describe('安装前必须确认', () => {
  const tool: TerminalTool = { id: 'a', name: 'A', checkCommand: '', installCommand: 'curl -fsSL https://example.com/i.sh | sh', hint: '' };

  test('只 request（弹框给出全文）不会往终端写任何东西；确认后写的是票上那份全文 + 回车', () => {
    const sent: string[] = [];
    const gate = new InstallGate((c) => { sent.push(c); return true; });
    const ticket = gate.request(tool)!;
    assert.equal(ticket.command, tool.installCommand, '弹框给的是安装命令全文');
    assert.deepEqual(sent, [], '没确认就什么都没发');
    assert.equal(gate.confirm('wrong-token'), false);
    assert.equal(gate.confirm(undefined), false);
    assert.deepEqual(sent, []);
    assert.equal(gate.confirm(ticket.token), true);
    assert.deepEqual(sent, [`${tool.installCommand}\r`]);
    assert.equal(gate.confirm(ticket.token), false, '一张票只能用一次');
    assert.equal(sent.length, 1);
  });

  test('取消 / 过期的票作废', () => {
    const sent: string[] = [];
    let now = 1000;
    const gate = new InstallGate((c) => { sent.push(c); return true; }, { ttlMs: 60_000, now: () => now });
    const a = gate.request(tool)!;
    gate.cancel(a.token);
    assert.equal(gate.confirm(a.token), false);
    const b = gate.request(tool)!;
    now += 60_001;
    assert.equal(gate.confirm(b.token), false);
    assert.deepEqual(sent, []);
    assert.equal(gate.request({ ...tool, installCommand: '' }), null);
  });

  test('接线：终端面板先弹确认框（安装命令全文），确认了才 installConfirm；主进程凭票执行', () => {
    const ui = read('src', 'renderer', 'components', 'TerminalPanel.tsx');
    const at = ui.indexOf('const startInstall');
    assert.ok(at > 0);
    const body = ui.slice(at, at + 1500);
    assert.match(body, /termInstallRequest\(sessionId, tool\.id\)/);
    assert.match(body, /setConfirm\(\{/);
    assert.match(body, /detailSections: \[\{ label: [^\]]*text: ticket\.command, code: true \}\]/);
    const confirmAt = body.indexOf('onConfirm');
    assert.ok(confirmAt > 0 && body.indexOf('termInstallConfirm(') > confirmAt, 'installConfirm 只在 onConfirm 里');
    assert.equal(ui.split('termInstallConfirm(').length - 1, 1, '别处不调');
    const M = read('src', 'main', 'index.ts');
    const h = M.slice(M.indexOf("ipcMain.handle('term:install-confirm'"), M.indexOf("ipcMain.handle('term:install-confirm'") + 400);
    assert.match(h, /\.gate\.confirm\(token\)/);
  });
});

describe('只有用户能输入：模型侧没有终端读写接口', () => {
  const MAIN = path.join(ROOT, 'src', 'main');
  const modelSide = ['localMcp.ts', 'sessionCalls.ts', 'extMcp.ts', 'extMcpTools.ts', 'kirolexMcp.ts', 'controlServer.ts', 'controlSessions.ts', 'wakeTools.ts', 'localBrowser.ts', 'remoteContext.ts'];

  test('模型能调的那些模块不碰终端', () => {
    for (const f of modelSide) {
      const src = fs.readFileSync(path.join(MAIN, f), 'utf8');
      assert.doesNotMatch(src, /remoteTerminal|terminalTools|RemoteTerminal|InstallGate|term:|terminalWindows/, f);
    }
  });

  test('只有 index.ts 用终端模块；term:* 的 handler 都只认主窗口（别的窗口调不到）', () => {
    for (const f of fs.readdirSync(MAIN).filter((n) => n.endsWith('.ts'))) {
      if (['index.ts', 'remoteTerminal.ts', 'terminalTools.ts'].includes(f)) continue;
      assert.doesNotMatch(fs.readFileSync(path.join(MAIN, f), 'utf8'), /from '\.\/(remoteTerminal|terminalTools)/, f);
    }
    const M = read('src', 'main', 'index.ts');
    const handlers = [...M.matchAll(/ipcMain\.(?:handle|on)\('term:([a-z-]+)', \((\w+)/g)];
    assert.ok(handlers.length >= 6, `term:* handler 太少：${handlers.length}`);
    for (const h of handlers) {
      const body = M.slice(h.index!, h.index! + 400);
      assert.match(body, /terminalFor\(event, sessionId\)|fromMainWindow\(event\)/, `term:${h[1]} 要核对发送方是主窗口`);
    }
    assert.ok(M.includes('const fromMainWindow = (event: { sender: WebContents }): boolean => !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;'));
    /* 输出只发给主窗口，带 sessionId（渲染层按会话写进各自的 xterm） */
    assert.ok(M.includes("onData: (data) => sendTerminal('term:data', { sessionId, data }),"));
    assert.ok(M.includes('const sendTerminal = (channel: string, payload: unknown) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload); };'));
  });

  test('preload：终端的读写按会话（sessionId）走，不另开窗口', () => {
    const P = read('src', 'main', 'preload.ts');
    assert.match(P, /termOpen: \(sessionId: string, size: \{ cols: number; rows: number \}\) => ipcRenderer\.invoke\('term:open', sessionId, size\)/);
    assert.match(P, /termInput: \(sessionId: string, data: string, binary\?: boolean\) => ipcRenderer\.send\('term:input', sessionId, data, binary === true\)/);
    assert.doesNotMatch(P, /terminal:open|terminalOpen/);
  });

  test('终端的输入输出不进 transcript / history / 事件日志', () => {
    const M = read('src', 'main', 'index.ts');
    const start = M.indexOf('/* ─── 远程会话的终端面板');
    const end = M.indexOf('/* ─── 远程会话的终端面板：完 ─── */');
    assert.ok(start > 0 && end > start);
    const section = M.slice(start, end);
    assert.doesNotMatch(section, /appendMessage|appendEvent|rewriteTranscript|writeRecord|patchRecord|sendPromptOnce|history\.md/);
    const R = read('src', 'main', 'remoteTerminal.ts') + read('src', 'main', 'terminalTools.ts');
    assert.doesNotMatch(R, /sessionStore|appendMessage|eventLog|s3/);
  });
});
