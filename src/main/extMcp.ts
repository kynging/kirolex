/**
 * **外部 MCP 客户端（Amazon Quick 桌面版等）读 / 搜 / 发消息到 KiroLex 会话** —— 纯逻辑那一半。
 *
 * 链路：Quick 起本机 stdio MCP 服务器 `kirolex-mcp`（kirolexMcp.ts，随 KiroLex 分发，用 KiroLex 自带的 Electron
 * `ELECTRON_RUN_AS_NODE=1` 跑）→ 它自己读 `~/.kirolex/control.json` 里的 port / token → 控制入口新增的 `/ext-mcp/…` 路由
 * （controlServer.ts `handleExtMcp`）→ index.ts 注入的 `ExtMcpAccess`。
 *
 * 两个开关都默认关（`features.extMcpRead` / `features.extMcpSend`，发消息依赖读）；关着时回明确的错误说怎么打开。
 * 发出去的消息第一行带和会话之间调用同一种来源标记（`📨 来自 Quick（外部 MCP） ⟨session:ext-mcp · depth:0 · call:…⟩`），
 * 界面按同一套显示成「📨」标签（没有「打开那条会话」—— 它不是一条会话），等回复按调用编号认（sessionCalls.findReply）。
 *
 * 纯逻辑，不 import electron；渲染端也 import 它（`isExtMcpSource`）。
 */

import { checkSendBody, type ControlSendMode, type TranscriptLike } from './controlSessions.ts';
import { findReply, replyProgress, IDLE_CONFIRM_TICKS } from './sessionCalls.ts';
import { tr } from './uiText.ts';

/** 来源标记里的「会话 id」—— 外部 MCP 客户端不是会话，用这个固定的假 id（不会和真会话撞：真会话 id 是 `s_…`） */
export const EXT_MCP_SOURCE_ID = 'ext-mcp';
export const EXT_WAIT_DEFAULT_SEC = 600;
export const EXT_WAIT_MAX_SEC = 1800;
/** 等到的回复最多给多少字 */
export const EXT_REPLY_MAX = 20000;
export const EXT_LIST_MAX = 100;

export function isExtMcpSource(sessionId: unknown): boolean {
  return sessionId === EXT_MCP_SOURCE_ID;
}

/** 来源标记（格式同 sessionCalls 的 TOKEN_RE，depth 0：它不是被别的会话叫起来的） */
export function extMcpToken(callId: string): string {
  return `⟨session:${EXT_MCP_SOURCE_ID} · depth:0 · call:${callId}⟩`;
}

/** 目标会话收到的那条消息的第一行 */
export function extMcpHeader(callId: string, waitReply: boolean): string {
  return `${tr('📨 From Quick (external MCP)')} ${extMcpToken(callId)} ${waitReply
    ? tr('— an external MCP client on this computer is waiting for your reply: answer in this turn and it goes back automatically (do not use session_send for it).')
    : tr('— an external MCP client on this computer sent this; it is not waiting for a reply (do not use session_send for it).')}`;
}

/** `findReply` 认调用编号用的「原文」：只有第一行的来源标记（carriesPayload 退回按编号认） */
function callPattern(callId: string): string {
  return `📨 ${extMcpToken(callId)}`;
}

/* ───────────────────────── 列表 ───────────────────────── */

export type ExtApp = 'standard' | 'advanced';

export interface ExtSessionSummary {
  id: string;
  title: string;
  project: string | null;
  engine: string;
  /** `local` 或远程机器的显示名 */
  location: string;
  busy: boolean;
  archived: boolean;
  /** 最后活动时间（ISO） */
  lastActivity: string | null;
  /** advanced 的 flow 会话：能读、不能发 */
  advancedFlow?: boolean;
}

/* ───────────────────────── 扩展工具注册表 ───────────────────────── */

/**
 * 内置 4 个之外、由正在运行的 KiroLex 提供的工具（`GET /ext-mcp/tools` 列出、`POST /ext-mcp/call` 分派）。
 * 标准版这一版不注册任何工具；advanced 往 `ExtMcpAccess.tools` 里加（如从 Quick 发起 flow run）。
 * 和内置工具重名的忽略（内置的走原路由）。
 */
export interface ExtMcpExtraTool {
  /** MCP `tools/list` 里的一项 */
  def: { name: string; description: string; inputSchema: Record<string, unknown> };
  /** 这个工具自己的开关（在「读取会话」开关之上）；不给 = 读开关开着就可用。关着时不出现在清单里、调用回 isError */
  enabled?: () => boolean;
  /** 开关关着时给模型 / 用户看的话（说怎么打开） */
  disabledHint?: string;
  /** 返回给模型的文字；抛错 = isError */
  call: (args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>;
}

/* ───────────────────────── 参数 ───────────────────────── */

export type ExtSendArgs = { text: string; mode: ControlSendMode; waitReply: boolean; timeoutSec: number };

/**
 * `send_to_session` 的参数：正文规则和控制入口一样（非空、≤20000 字、不收斜杠命令），
 * `waitReply` 默认 false，`timeoutSec` 默认 600、上限 1800。
 */
export function checkExtSendArgs(body: unknown): { ok: true; value: ExtSendArgs } | { ok: false; error: string } {
  const base = checkSendBody(body);
  if (!base.ok) return base;
  const b = body as { waitReply?: unknown; timeoutSec?: unknown };
  if (b.waitReply !== undefined && b.waitReply !== null && typeof b.waitReply !== 'boolean') return { ok: false, error: 'bad-wait-reply' };
  const t = Number(b.timeoutSec);
  const timeoutSec = b.timeoutSec === undefined || b.timeoutSec === null || !Number.isFinite(t) || t <= 0
    ? EXT_WAIT_DEFAULT_SEC
    : Math.min(EXT_WAIT_MAX_SEC, Math.max(1, Math.round(t)));
  return { ok: true, value: { text: base.text, mode: base.mode, waitReply: b.waitReply === true, timeoutSec } };
}

/* ───────────────────────── 等回复 ───────────────────────── */

export type ExtWaitOutcome =
  | { status: 'replied'; reply: string }
  | { status: 'interrupted'; reply: string }
  | { status: 'timeout'; reply: string }
  | { status: 'gone'; reply: string }
  | { status: 'aborted'; reply: string };

export interface ExtWaitDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  transcript(id: string): TranscriptLike[];
  /** 正在跑一轮 / 换执行器 / 还有排着的消息 */
  isBusy(id: string): boolean;
  exists(id: string): boolean;
  /** 调用方断开了（Quick 取消了这次调用） */
  aborted?(): boolean;
  /**
   * 这条会话**正在流式生成、还没落盘**的回答（只读快照；助手消息要整轮结束才写进 transcript，见 AGENTS.md §4.4）。
   * 落盘时这块缓冲同时清空，所以「盘上的 + 缓冲里的」不会重复。没在跑一轮就是空串。
   */
  liveReply?(id: string): string;
}

/** 盘上已有的回复 + 还在生成的那段（空的不拼） */
function withLive(onDisk: string, live: string): string {
  const tail = String(live || '').replace(/<hidden>[\s\S]*?<\/hidden>/g, '').trim();
  if (!tail) return onDisk;
  return onDisk ? `${onDisk}\n\n${tail}` : tail;
}

function clipReply(text: string): string {
  return text.length > EXT_REPLY_MAX ? `${text.slice(0, EXT_REPLY_MAX)}…` : text;
}

/**
 * 发出去之后**阻塞等这条会话这一轮结束**，拿回复（`send_to_session` 的 `waitReply`）。
 * 判据和会话之间等回复一样：记录里出现了这条（按调用编号认）、之后对方连续空着 `IDLE_CONFIRM_TICKS` 拍，或者后面来了下一条用户消息；
 * 这一轮中途断了（「没有自动再发」的提示之后没再出字）、对方也空着 → 中断；对方被删 → gone；到期限 → 带上已有部分回 timeout。
 */
export async function waitForExtReply(
  deps: ExtWaitDeps,
  o: { id: string; callId: string; since: number; timeoutSec: number; pollMs?: number },
): Promise<ExtWaitOutcome> {
  const pollMs = o.pollMs ?? 1000;
  const deadline = o.since + o.timeoutSec * 1000;
  const pattern = callPattern(o.callId);
  let idleTicks = 0;
  const partial = () => {
    try { return clipReply(replyProgress(deps.transcript(o.id), pattern, o.since).reply); } catch { return ''; }
  };
  for (;;) {
    if (deps.aborted?.()) return { status: 'aborted', reply: '' };
    if (!deps.exists(o.id)) return { status: 'gone', reply: '' };
    const busy = deps.isBusy(o.id);
    const r = findReply(deps.transcript(o.id), pattern, o.since);
    if (r.found) {
      idleTicks = busy ? 0 : idleTicks + 1;
      if (!busy && replyProgress(deps.transcript(o.id), pattern, o.since).cutOff) return { status: 'interrupted', reply: partial() };
      if (r.followedByUser || idleTicks >= IDLE_CONFIRM_TICKS) return { status: 'replied', reply: clipReply(r.reply) };
    }
    if (deps.now() >= deadline) {
      /*
        超时：盘上已有的 + 这一轮还在生成、没落盘的那段。只有这条已经进了记录、后面还没有下一条用户消息时，
        正在跑的那一轮才是它的（还在排队 / 后面又来了别的消息 → 缓冲里的不是这条的回复，不拼）。
      */
      if (!r.found) return { status: 'timeout', reply: '' };
      let live = '';
      if (!r.followedByUser) { try { live = deps.liveReply?.(o.id) || ''; } catch { live = ''; } }
      return { status: 'timeout', reply: clipReply(withLive(r.reply, live)) };
    }
    await deps.sleep(Math.min(pollMs, Math.max(1, deadline - deps.now())));
  }
}


/* ───────────────────────── 给 Quick 粘贴的「命令 + 参数」 ───────────────────────── */

export interface ExtMcpConnector {
  /** 本地连接器的 Command */
  command: string;
  /** Arguments（每个一项；Quick 的输入框里用空格分开） */
  args: string[];
  /** Environment variables（Windows 上为空：启动入口自己设） */
  env: Record<string, string>;
  /** 可导入的配置文件（Quick → Local connector → Import 填它的路径） */
  configFile: string;
  /** 配置文件内容（`mcpServers` 格式） */
  config: { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
}

/** `~/.kirolex/bin/` 下的几样东西 */
export const EXT_MCP_FILES = {
  script: 'kirolex-mcp.js',
  tools: 'extMcpTools.js',
  launcher: 'kirolex-mcp.cmd',
  offline: 'kirolex-mcp-offline.ps1',
  toolsJson: 'kirolex-mcp-tools.json',
} as const;

/**
 * 用 KiroLex 自带的 Electron 当 node 跑 kirolex-mcp（`ELECTRON_RUN_AS_NODE=1`），不要求另装 node。里面**没有 token**。
 *
 * - macOS / Linux：直接是 KiroLex 的可执行文件（装在 /Applications 里，路径固定）。
 * - **Windows**：发布的是便携版，它每次启动把程序解压到临时目录 —— `process.execPath` 不是固定的，退出后还可能被删。
 *   所以 Quick 里填的是**系统的 cmd.exe**（路径固定）+ 启动入口 `~/.kirolex/bin/kirolex-mcp.cmd`；KiroLex 每次启动按当时的
 *   可执行文件重写这个入口（`windowsLauncher`）。KiroLex 没在运行、可执行文件已经不在了 → 入口改用系统自带的 PowerShell
 *   跑一个只会回「KiroLex 未运行」的应答（`OFFLINE_PS1`），工具列表照常。Quick 里的配置一次填好，重启 / 更新都不用改。
 */
export function extMcpConnector(o: { platform: string; execPath: string; binDir: string; configFile: string; comSpec?: string; join: (...p: string[]) => string }): ExtMcpConnector {
  const win = o.platform === 'win32';
  const command = win ? (o.comSpec || 'C:\Windows\System32\cmd.exe') : o.execPath;
  /* 不加 /s：Quick（Node spawn）给带空格的路径加了引号，cmd 按「恰好一对引号、里面是个文件」的规则原样保留 */
  const args = win ? ['/d', '/c', o.join(o.binDir, EXT_MCP_FILES.launcher)] : [o.join(o.binDir, EXT_MCP_FILES.script)];
  const env: Record<string, string> = win ? {} : { ELECTRON_RUN_AS_NODE: '1' };
  return { command, args, env, configFile: o.configFile, config: { mcpServers: { kirolex: { command, args, env } } } };
}

/**
 * Windows 启动入口 `kirolex-mcp.cmd`（KiroLex 每次启动重写，CRLF、UTF-8 无 BOM）。
 * 先 `chcp 65001`：后面那行可执行文件路径可能带中文（用户名），cmd 逐行读批处理，换了代码页之后的行按 UTF-8 解。
 * 所有输出都进 nul —— stdout 是 MCP 的通道，多一个字节客户端就解析失败。
 */
export function windowsLauncher(execPath: string): string {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'rem kirolex-mcp launcher -- rewritten by KiroLex on every start (see extMcp.ts windowsLauncher)',
    `set "KIROLEX_EXE=${execPath}"`,
    'if exist "%KIROLEX_EXE%" (',
    '  set ELECTRON_RUN_AS_NODE=1',
    `  "%KIROLEX_EXE%" "%~dp0${EXT_MCP_FILES.script}"`,
    ') else (',
    `  powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0${EXT_MCP_FILES.offline}"`,
    ')',
    '',
  ].join('\r\n');
}

/**
 * KiroLex 没在运行、可执行文件也不在了（便携版退出后解压目录被删）时顶上的 MCP 应答：系统自带的 PowerShell 5.1 跑，
 * initialize / ping / tools/list 照常（工具列表读 kirolex-mcp-tools.json），每次 tools/call 都回「KiroLex 未运行」。
 * 写盘时要带 UTF-8 BOM（PowerShell 5.1 把无 BOM 的文件当 ANSI 读，中文会乱）。
 */
export const OFFLINE_PS1 = [
  '# kirolex-mcp offline responder -- written by KiroLex (see extMcp.ts OFFLINE_PS1)',
  "$ErrorActionPreference = 'Stop'",
  '$utf8 = New-Object System.Text.UTF8Encoding($false)',
  '[Console]::InputEncoding = $utf8',
  '[Console]::OutputEncoding = $utf8',
  `$tools = @(Get-Content -Raw -Encoding UTF8 (Join-Path $PSScriptRoot '${EXT_MCP_FILES.toolsJson}') | ConvertFrom-Json | ForEach-Object { $_ })`,  // PowerShell 5.1 把整个数组当一个对象吐出来：展开一层
  "$notRunning = 'KiroLex 未运行：没有找到正在运行的 KiroLex。请先打开 KiroLex，再在 Quick 里重新连接这个连接器。'",
  'while ($null -ne ($line = [Console]::In.ReadLine())) {',
  '  if (-not $line.Trim()) { continue }',
  '  try { $req = $line | ConvertFrom-Json } catch { continue }',
  "  if (-not ($req.PSObject.Properties.Name -contains 'id') -or $null -eq $req.id) { continue }",
  '  $reply = @{ jsonrpc = \'2.0\'; id = $req.id }',
  '  switch ($req.method) {',
  "    'initialize' {",
  "      $v = '2025-06-18'",
  "      if ($req.params -and @('2025-06-18', '2025-03-26', '2024-11-05') -contains $req.params.protocolVersion) { $v = $req.params.protocolVersion }",
  "      $reply.result = @{ protocolVersion = $v; capabilities = @{ tools = @{ listChanged = $false } }; serverInfo = @{ name = 'kirolex-mcp'; version = '1.0.0' } }",
  '    }',
  "    'ping' { $reply.result = @{} }",
  "    'tools/list' { $reply.result = @{ tools = $tools } }",
  "    'tools/call' { $reply.result = @{ content = @(@{ type = 'text'; text = $notRunning }); isError = $true } }",
  "    default { $reply.error = @{ code = -32601; message = ('Method not found: ' + $req.method) } }",
  '  }',
  '  [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress -Depth 30))',
  '  [Console]::Out.Flush()',
  '}',
  '',
].join('\r\n');
