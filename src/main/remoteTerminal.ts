/**
 * **远程 Linux 会话的独立终端**（2026-12-28）——「远程 Linux 会话要能开一个真终端，自己在远端机器上敲命令」。
 *
 * 不用 node-pty（原生依赖）：本机这一端只是一条 `ssh -tt` 子进程，stdin / stdout 是管道；
 * pty 在**远端**（sshd 分配），所以 Ctrl+C / Ctrl+D / Ctrl+G 这些就是普通字节，由远端的行规程去解释。
 * 渲染层是 xterm.js（`src/renderer/terminal/`），一个会话一个独立 BrowserWindow（`index.ts` 的 `terminalWindows`）。
 *
 * **只有用户能输入**：这里的 `write` 只由那个终端窗口的 IPC 调（`index.ts` 核对 sender），
 * 模型侧（local_* / kirolex-local / 控制入口 / 外部 MCP）没有任何接口能碰到它，输出也不进 transcript / 同步 / 备份
 * （`tests/remoteTerminal.test.ts` 扫源码守着）。
 *
 * **窗口大小怎么同步到远端**：本机 stdin 不是 tty，ssh 读不到窗口大小，也不会在 SIGWINCH 时发 window-change
 * （Win32-OpenSSH 同理）。所以：
 *   · 起 shell 之前先 `stty rows R cols C`（打开时的大小）；
 *   · 远端命令开头打一行 `KIROLEX_TTY /dev/pts/N`（`TtyMarkerFilter` 从输出里摘掉，用户看不见），
 *     之后改大小 = 另起一条一次性 ssh 跑 `stty rows R cols C < /dev/pts/N`。在 tty 上设窗口大小（TIOCSWINSZ）时
 *     内核会给那个 tty 的前台进程组发 SIGWINCH —— vim / less / `tput cols` 都跟着变。改大小有防抖 + 合并（拖动窗口只发最后一次）。
 *
 * 纯模块：不 import electron；spawn / 一次性 ssh / 结束子进程都由 `index.ts` 注入，测试可以直接用假的。
 */

export interface TerminalSize { cols: number; rows: number }

/** 渲染层报来的大小 → 合理范围内的整数（坏值退回 80×24）。 */
export function clampSize(raw: Partial<TerminalSize> | undefined): TerminalSize {
  const n = (v: unknown, lo: number, hi: number, dflt: number) => {
    const x = Math.floor(Number(v));
    return Number.isFinite(x) && x >= lo ? Math.min(x, hi) : dflt;
  };
  return { cols: n(raw?.cols, 2, 1000, 80), rows: n(raw?.rows, 1, 500, 24) };
}

function shq(s: string): string { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

/** 远端命令打的那一行（输出里摘掉）。 */
export const TTY_MARKER = 'KIROLEX_TTY';

/**
 * 远端跑的那一条（交给远端用户的登录 shell 去解释，所以外面只用 `exec sh -c '…' 参数…` —— bash / zsh / fish 都认）：
 *   1. cwd：会话的远端工作目录，`~` / `~/…` 展开成 `$HOME`；进不去（或没给）就留在 home；
 *   2. 先把 pty 设成打开时的大小（ssh 从管道读不到大小）；
 *   3. 打一行 `KIROLEX_TTY <tty>`（改大小要用）；
 *   4. `exec` 用户自己的登录 shell（`$SHELL -l`，读 ~/.bash_profile 等，和平常 ssh 上去一样）。
 */
export function remoteTerminalCommand(cwd: string | undefined, size: TerminalSize): string {
  const s = clampSize(size);
  const script = [
    'd="$1"',
    'case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/${d#"~/"}";; esac',
    'stty rows "$3" cols "$2" 2>/dev/null',
    `printf '${TTY_MARKER} %s\\n' "$(tty 2>/dev/null)"`,
    'if [ -n "$d" ]; then cd "$d" 2>/dev/null || cd "$HOME"; else cd "$HOME"; fi',
    'exec "${SHELL:-/bin/sh}" -l',
  ].join('; ');
  return `exec sh -c ${shq(script)} kirolex-term ${shq(cwd || '')} ${s.cols} ${s.rows}`;
}

/**
 * `buildSshArgs(remote, 远端命令)` 的结果 → 终端用的那份：在 host 前面插 `-tt`（管道上也强制分配远端 pty）
 * 和 `-e none`（`~.` 之类的转义字符原样发给远端，不被本机 ssh 吃掉）。
 * `buildSshArgs` 的最后两项永远是 `host, 远端命令`，SSM ProxyCommand / 临时公钥 / 跳板 / 复用连接那些参数原样保留。
 */
export function terminalSshArgs(sshArgs: string[]): string[] {
  if (sshArgs.length < 2) throw new Error('ssh args must end with host and command');
  return [...sshArgs.slice(0, -2), '-tt', '-e', 'none', ...sshArgs.slice(-2)];
}

const TTY_RE = /^\/dev\/[A-Za-z0-9/_.-]{1,64}$/;

/** 改大小的一次性远端命令；tty 认不出（`not a tty` 之类）返回 null = 不改。 */
export function remoteResizeCommand(tty: string | undefined, size: TerminalSize): string | null {
  if (!tty || !TTY_RE.test(tty) || tty.includes('..')) return null;
  const s = clampSize(size);
  return `stty rows ${s.rows} cols ${s.cols} < ${shq(tty)}`;
}

/** 开头连续的终端控制序列（CSI / OSC / 两字节 ESC）和空白有多长；序列没收全也算进去（等下一块）。 */
function leadingControlLength(b: Buffer): number {
  let i = 0;
  while (i < b.length) {
    const c = b[i];
    if (c === 0x0d || c === 0x0a || c === 0x20 || c === 0x09) { i++; continue; }
    if (c !== 0x1b) break;
    if (i + 1 >= b.length) return b.length;
    const n = b[i + 1];
    if (n === 0x5b) {                      // CSI：ESC [ 参数 … 结尾字节 0x40–0x7e
      let j = i + 2;
      while (j < b.length && !(b[j] >= 0x40 && b[j] <= 0x7e)) j++;
      if (j >= b.length) return b.length;
      i = j + 1;
    } else if (n === 0x5d) {               // OSC：ESC ] … BEL 或 ESC \
      let j = i + 2;
      while (j < b.length && b[j] !== 0x07 && !(b[j] === 0x1b && b[j + 1] === 0x5c)) j++;
      if (j >= b.length) return b.length;
      i = b[j] === 0x07 ? j + 1 : j + 2;
    } else if (n === 0x28 || n === 0x29) { // 字符集：ESC ( B
      if (i + 2 >= b.length) return b.length;
      i += 3;
    } else {
      i += 2;
    }
  }
  return i;
}

/**
 * 从输出里摘掉 `KIROLEX_TTY …` 那一行（只摘第一次出现的那行）。远端 pty 会把 `\n` 变成 `\r\n`，两种都认。
 *
 * 标记**不一定是第一行**：sshd 起 bash 跑命令时 bash 照样会读 ~/.bashrc（非交互也读），那里 echo 的欢迎文字会先到；
 * 有的 pty 一开始还先发清屏、光标显隐之类的控制序列（实测 Windows 的 ConPTY）。所以逐行看：
 *   · 整行收齐了、不是标记 → 原样交给终端（欢迎文字照常显示）；
 *   · 标记那一行 → 摘掉（行首的控制序列留给终端），记下 tty；
 *   · 最后一段没收齐的行：还可能是标记的开头就先攒着，不可能是（例如提示符 `$ `）就马上交出去。
 * 看了 `limit` 字节还没见到就不找了（远端命令没打标记 = 不改大小，但输出一字不少）。
 */
export class TtyMarkerFilter {
  private buf: Buffer = Buffer.alloc(0);
  private done = false;
  private seen = 0;
  tty: string | undefined;
  private readonly limit: number;
  constructor(limit = 64 * 1024) { this.limit = limit; }
  /** 返回这次能交给终端的字节（可能是空的）。 */
  push(chunk: Buffer): Buffer {
    if (this.done) return chunk;
    this.seen += chunk.length;
    const all = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    this.buf = Buffer.alloc(0);
    const out: Buffer[] = [];
    let pos = 0;
    for (;;) {
      const nl = all.indexOf(0x0a, pos);
      if (nl < 0) {
        const tail = all.subarray(pos);
        if (this.seen >= this.limit) { this.done = true; out.push(tail); break; }
        if (tail.length && mayBeMarker(tail)) this.buf = Buffer.from(tail);
        else out.push(tail);
        break;
      }
      const line = all.subarray(pos, nl + 1);
      const lead = leadingControlLength(line.subarray(0, line.length - 1));
      const body = line.subarray(lead);
      if (body.subarray(0, MARKER_PREFIX.length).equals(MARKER_PREFIX)) {
        this.tty = body.subarray(MARKER_PREFIX.length).toString('utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r?\n$/, '').trim() || undefined;
        this.done = true;
        out.push(line.subarray(0, lead), all.subarray(nl + 1));
        break;
      }
      out.push(line);
      pos = nl + 1;
      if (this.seen >= this.limit) { this.done = true; out.push(all.subarray(pos)); break; }
    }
    return out.length === 1 ? out[0] : Buffer.concat(out);
  }
  /** 连接结束：还攒着的原样交出去。 */
  flush(): Buffer {
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    this.done = true;
    return rest;
  }
}

const MARKER_PREFIX = Buffer.from(`${TTY_MARKER} `);

/** 一段还没收齐的行：去掉行首控制序列之后，是不是还可能长成标记行。 */
function mayBeMarker(tail: Buffer): boolean {
  const lead = leadingControlLength(tail);
  const body = tail.subarray(lead);
  const n = Math.min(body.length, MARKER_PREFIX.length);
  return MARKER_PREFIX.subarray(0, n).equals(body.subarray(0, n));
}

/* ─────────────────────────── 一条终端连接 ─────────────────────────── */

export interface TermChild {
  stdin: { write(data: Buffer | string): unknown; end(): unknown; destroyed?: boolean; on?(ev: 'error', fn: (err: Error) => void): unknown } | null;
  stdout: { on(ev: 'data', fn: (b: Buffer) => void): unknown } | null;
  stderr: { on(ev: 'data', fn: (b: Buffer) => void): unknown } | null;
  on(ev: 'exit', fn: (code: number | null, signal: string | null) => void): unknown;
  on(ev: 'error', fn: (err: Error) => void): unknown;
}

export interface TerminalDeps {
  /** 起 ssh 之前（SSM 临时公钥 / Windows 共享隧道，即 `prepareSshFor`）。抛 = 这次连不了。 */
  prepare(): Promise<void>;
  /** `buildSshArgs(remote, 远端命令)`（不带 `-tt`，这里自己加）。 */
  sshArgs(remoteCommand: string): string[];
  spawn(args: string[]): TermChild;
  /** 一次性 ssh（改大小）；结果不要紧，只要它结束。 */
  runOnce(args: string[]): Promise<unknown>;
  /** 结束这条 ssh（Windows 上连 ProxyCommand 那棵树一起）。 */
  kill(child: TermChild): void;
  /** 改大小的防抖（毫秒）；测试传 0。 */
  resizeDebounceMs?: number;
}

export type TerminalState =
  | { state: 'connecting' }
  | { state: 'connected' }
  | { state: 'closed'; code: number | null; error?: string };

export interface TerminalEvents {
  onData(data: Buffer): void;
  onState(s: TerminalState): void;
}

/**
 * 一个终端窗口的那条 ssh。`start` 可以在断开之后再调（「重新连接」）；`close` 之后什么都不做。
 */
export class RemoteTerminal {
  private child: TermChild | null = null;
  private filter: TtyMarkerFilter | null = null;
  private size: TerminalSize = { cols: 80, rows: 24 };
  private appliedSize: TerminalSize | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private resizing = false;
  private closed = false;
  private generation = 0;
  private readonly deps: TerminalDeps;
  private readonly cwd: string | undefined;
  private readonly events: TerminalEvents;

  constructor(deps: TerminalDeps, cwd: string | undefined, events: TerminalEvents) {
    this.deps = deps;
    this.cwd = cwd;
    this.events = events;
  }

  get connected(): boolean { return !!this.child; }

  async start(size?: Partial<TerminalSize>): Promise<void> {
    if (this.closed || this.child) return;
    if (size) this.size = clampSize(size);
    const gen = ++this.generation;
    this.events.onState({ state: 'connecting' });
    try {
      await this.deps.prepare();
    } catch (err: any) {
      if (gen === this.generation && !this.closed) this.events.onState({ state: 'closed', code: null, error: String(err?.message || err) });
      return;
    }
    if (gen !== this.generation || this.closed) return;
    let child: TermChild;
    const startSize = { ...this.size };
    try {
      child = this.deps.spawn(terminalSshArgs(this.deps.sshArgs(remoteTerminalCommand(this.cwd, startSize))));
    } catch (err: any) {
      this.events.onState({ state: 'closed', code: null, error: String(err?.message || err) });
      return;
    }
    this.child = child;
    this.filter = new TtyMarkerFilter();
    this.appliedSize = startSize;
    const filter = this.filter;
    let announced = false;
    let ttyKnown = false;
    let ended = false;
    const end = (code: number | null, error?: string) => {
      if (ended) return;
      ended = true;
      const rest = filter.flush();
      if (rest.length) this.events.onData(rest);
      if (this.child === child) { this.child = null; this.filter = null; }
      if (!this.closed) this.events.onState({ state: 'closed', code, ...(error ? { error } : {}) });
    };
    child.stdout?.on('data', (b: Buffer) => {
      const out = filter.push(b);
      if (!announced && (filter.tty !== undefined || out.length)) {
        announced = true;
        this.events.onState({ state: 'connected' });
      }
      /* tty 第一次认出来（可能晚于欢迎文字、晚于「已连接」）：等 tty 期间窗口变过大小的，现在补一次 */
      if (!ttyKnown && filter.tty !== undefined) {
        ttyKnown = true;
        this.scheduleResize();
      }
      if (out.length) this.events.onData(out);
    });
    /* ssh 自己的报错（Permission denied、连不上……）也显示在终端里；管道里的裸 \n 换成 \r\n 才不会斜着排 */
    child.stderr?.on('data', (b: Buffer) => this.events.onData(Buffer.from(b.toString('utf8').replace(/\r?\n/g, '\r\n'))));
    child.stdin?.on?.('error', () => { /* 连接已经断了：exit 会报 */ });
    child.on('error', (err) => end(null, String(err?.message || err)));
    child.on('exit', (code) => end(code));
  }

  /** 用户敲的键（xterm 的 onData）。没连着就丢掉。 */
  write(data: string | Buffer): boolean {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return false;
    stdin.write(typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    return true;
  }

  resize(size: Partial<TerminalSize>): void {
    this.size = clampSize(size);
    this.scheduleResize();
  }

  private scheduleResize(): void {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => { this.resizeTimer = null; void this.applyResize(); }, this.deps.resizeDebounceMs ?? 400);
  }

  private async applyResize(): Promise<void> {
    if (this.resizing || this.closed || !this.child) return;
    const want = { ...this.size };
    if (this.appliedSize && this.appliedSize.cols === want.cols && this.appliedSize.rows === want.rows) return;
    const cmd = remoteResizeCommand(this.filter?.tty, want);
    if (!cmd) return;
    this.resizing = true;
    try {
      await this.deps.runOnce(this.deps.sshArgs(cmd));
      this.appliedSize = want;
    } catch { /* 下次改大小再试 */ } finally {
      this.resizing = false;
    }
    /* 跑的时候又变了：再来一次（只发最新的） */
    if (this.size.cols !== want.cols || this.size.rows !== want.rows) this.scheduleResize();
  }

  /** 关窗口：结束这条 ssh，之后不再报任何事。 */
  close(): void {
    this.closed = true;
    this.generation++;
    if (this.resizeTimer) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      this.deps.kill(child);
    }
  }
}
