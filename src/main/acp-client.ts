import { spawn as nodeSpawn, execFile, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { PermissionMode, RemoteTarget } from './config';
import { ToolCallLedger } from './remoteWriteGuard.ts';
import { transportArgs, identityArgs, connectTimeoutFor, assertSafeSshHost, isSsm, ssmOsUser, prepareSshFor, setSshPrepareHook } from './sshProxy.ts';
export { prepareSshFor } from './sshProxy.ts';
import { batchModeFor, hasPassword, sshEnv } from './sshAuth.ts';
import { ENGINE_LABEL, REMOTE_ADAPTER_BIN, adapterAuthMessage, adapterMissingMessage, isAuthRequiredError, resolveAdapter, type Engine } from './engines.ts';
import { adapterExecLine, remoteAdapterLaunchFor, type AdapterVerdict } from './remoteAdapterProbe.ts';
import { ADAPTER_TAG_ENV } from './remoteLocalTools.ts';
import { isSshTransportExit, remotePortBusyFromStderr, sshDropMessage } from './transientError.ts';
import { isKiroNotLoggedInError, kiroNotLoggedInText } from './kiroAuthGate.ts';
import { tr, trConcat } from './uiText.ts';
import { NOTE_DETAIL_SEP } from './kirolexNote.ts';
import { findEffortOption } from './engineEffort.ts';
import { CLIENT_CAPABILITIES } from './elicitation.ts';
import { REMOTE_TAP_MARKER, remoteClaudeTapExecLine, withClaudeSuggestionTap } from './claudeSuggestionTap.ts';
import { promptSuggestionsFromUpdate } from './promptSuggestions.ts';
import { busyEnterMode, isMethodNotFound, steeringParams, steeringVerdict, withoutSteering, type BusyEnterMode } from './busyEnterCaps.ts';
import { sshErrorKind, sessionsFullMessage } from './sshMux.ts';
import { capText, ERROR_TEXT_MAX } from './hugePayload.ts';
import { forceKillExecutorTree, listWindowsProcesses, snapshotExecutorTree, sweepExecutorChildren, taskkillOne, taskkillTree, type TreeDeps } from './procTree.ts';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: any;
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params: any;
}

type JsonRpcId = number | string;
type PermissionOption = { optionId: string; name?: string; kind?: string };

// Mid-turn steer lifecycle discriminants carried on the `update.sessionUpdate`
// field of a `session/update` (kiro-cli v2.9) or `_kiro.dev/session/update`
// (v2.7) notification. Both the OLD (AgentExecution*) and NEW (steering_*)
// event names are recognized so a steer works across kiro-cli versions.
const STEER_DISCRIMINANTS = new Set([
  'steering_queued',
  'steering_consumed',
  'steering_cleared',
  'AgentExecutionUserMessageQueued',
  'AgentExecutionSteeringInjected',
]);

/** Wall/idle budget for the ACP `initialize` handshake. Deliberately much
 *  shorter than the generic request timeout: a healthy kiro-cli answers in a
 *  second or two, whereas a RETIRED model never answers at all — so this is the
 *  gate that decides how fast the model-fallback chain can move on. Kept
 *  generous enough to survive a cold start with several executors booting at
 *  once (MCP server loading). */
const INITIALIZE_TIMEOUT_MS = 45000;

/**
 * kiro-cli 的 trace 日志开关（默认关）——「必须修好」那条路上唯一能拿到 HTTP 层证据的东西。
 * 见下面 spawn 处那段注释。文件方式存在的理由：不用从终端带环境变量启动 app。
 */
export function kiroTraceEnabled(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): boolean {
  if (/^(1|true|on|yes)$/i.test(String(env.KIROLEX_KIRO_TRACE || ''))) return true;
  try { return fs.existsSync(path.join(home, '.kirolex', 'kiro-trace')); } catch { return false; }
}

/** Where kiro-cli might live, most specific first. */
/**
 * **配置里指定的那个 kiro-cli** ——「不管是本地还是远程必须要配置 kiro、claude、codex 的启动命令」。
 *
 * 一个模块级的值而不是往五个调用点各传一遍参数：`resolveKiroCli()` 被执行器、模型列表、
 * agent 列表、usage 面板共用，而"跑的到底是哪一个 kiro-cli"在这几处**必须一致** ——
 * 不一致的表现是"聊天能用，但模型列表少了几个"，那种问题查半天看不出根因。
 * 主进程在启动和改配置时设置它（`localBins`）。
 */
let configuredKiroBin: string | undefined;

export function setLocalKiroBin(bin?: string): void {
  configuredKiroBin = (bin || '').trim() || undefined;
}

/**
 * **远端那台机器的启动命令按 sshHost 现查** ——「所有的会话必须用 setting 里面设置的
 * 本地或远程 agent 起任务」。
 *
 * 为什么不能用会话记录里那一份：记录里存的是**建会话那一刻**的目标快照
 * （`rec.profile.remote = {...target}`），所以后来在设置里配的 `bins` 永远到不了已有的会话 ——
 * 实测就是这样：配置里 tokyo 明明有 `bins.kiro`，而那几条老会话全部报"还没有设置…"。
 *
 * 和 `labelForHost` 是同一条教训：**会变的东西不要存进会话，按 host 反查**。
 * 主进程在启动时注入这个查询（它才有配置文件的访问权）。
 */
let remoteBinResolver: ((sshHost: string) => string | undefined) | undefined;

export function setRemoteBinResolver(fn?: (sshHost: string) => string | undefined): void {
  remoteBinResolver = fn;
}

/** 起执行器进程用的 `spawn`。只给测试换成假 ssh（`tests/remotePortRetry.test.ts`）；不传就恢复。 */
let spawn: typeof nodeSpawn = nodeSpawn;
export function setSpawnForTests(fn?: typeof nodeSpawn): void {
  spawn = fn || nodeSpawn;
}

/** 这台远端机器该用哪条命令：先看配置（现查），再退回记录里那份快照。 */
export function remoteKiroBin(remote: RemoteTarget): string | undefined {
  const live = remote.sshHost ? remoteBinResolver?.(remote.sshHost) : undefined;
  return (live || '').trim() || (remote.bins?.kiro || '').trim() || undefined;
}

/**
 * **没配就不起** ——「所有的会话必须用 setting 里面设置的本地或远程 agent 起任务，
 * 如果设置是空的不应该起任何连接」。
 *
 * 为什么这是对的：猜出来的那个二进制**可能不是你要用的那个**（这台机器上就有两个
 * ——`kiro-cli 2.23.1` 和 Kiro IDE 的 `kiro 0.12.333`），而猜错的表现不是报错，是
 * "模型列表少几个"、"agent 没生效"这类查半天看不出根因的事。设置是唯一的真相，
 * 空的时候宁可明确拒绝，也不要悄悄换一个。
 *
 * 返回一句话 = 不能起；`null` = 可以。
 */
export function kiroBinProblem(): string | null {
  if (configuredKiroBin) return null;
  return tr('No kiro launch command is set for **this machine** yet. Open Settings → 🖥 Machines → 💻 This machine and click "Auto-detect the three tools on this machine", or enter a path by hand. Without this setting KiroLex won\'t guess a binary.');
}

export function kiroCliCandidates(): string[] {
  /* 配了就**只用**它：不再往下试那串猜测路径（见 `kiroBinProblem`） */
  if (configuredKiroBin) return [configuredKiroBin];
  /* 变量没设时**不生成**这一项：否则模板字符串会拼出 `undefined\Kiro-Cli\…` 这种假路径，
     `.filter(Boolean)` 去不掉。HOME 在 Windows 上（资源管理器启动）常常没有，退回 os.homedir()。 */
  const local = process.env.LOCALAPPDATA;
  const roaming = process.env.APPDATA;
  const home = process.env.HOME || os.homedir();
  return [
    process.env.KIRO_CLI_PATH,
    // Windows
    local && `${local}\\Kiro-Cli\\kiro-cli.exe`,
    local && `${local}\\Programs\\kiro-cli\\kiro-cli.exe`,
    roaming && `${roaming}\\kiro-cli\\kiro-cli.exe`,
    /* 官方安装器（`irm https://cli.kiro.dev/install.ps1 | iex`，MSI）装到这里 */
    process.env.ProgramFiles && `${process.env.ProgramFiles}\\Kiro-Cli\\kiro-cli.exe`,
    // macOS/Linux
    home && `${home}/.local/bin/kiro-cli`,
    '/usr/local/bin/kiro-cli',
    '/opt/homebrew/bin/kiro-cli',
  ].filter(Boolean) as string[];
}

/** The kiro-cli executable, or `null` if none of the known locations exist.
 *
 *  Exported because the ACP executor and the plain CLI helpers used to disagree:
 *  the executor SEARCHED these paths (so a chat worked), while `--list-models`,
 *  `--list-sessions`, `agent list` and `/usage` shelled out to the bare name
 *  `kiro-cli` and relied on PATH. On macOS that mostly held because PATH is
 *  augmented with ~/.local/bin and the Homebrew dirs, but it breaks whenever the
 *  binary is only reachable via KIRO_CLI_PATH -- and on WINDOWS it breaks by
 *  default, since PATH is left untouched there and the installer drops
 *  kiro-cli.exe under %LOCALAPPDATA%. Result: chats work, but the model list,
 *  agent list and usage panel all fail. One resolver for both paths. */
export function resolveKiroCli(): string | null {
  for (const p of kiroCliCandidates()) {
    /* **裸命令名直接用**：配置里可以填 `kiro-cli-dev` 这种 PATH 上的名字，
       而 `existsSync('kiro-cli-dev')` 当然是 false —— 按文件判断会把它悄悄丢掉。 */
    if (!p.includes('/') && !p.includes('\\')) return p;
    try { if (fs.existsSync(p)) return p; } catch { /* unreadable candidate */ }
  }
  return null;
}

/** Claude Code / Codex 在 configOptions 里给的那几类下拉（ACP 的 category）。 */
/** `collaboration_mode`：Codex 的协作模式（default / plan）—— 它的 request_user_input（向你提问）只在 plan 里能用。 */
export type EngineOptionCategory = 'model' | 'thought_level' | 'mode' | 'collaboration_mode';
export interface EngineSelect { current: string; options: Array<{ value: string; name: string }> }

export class AcpClient extends EventEmitter {
  private process: ChildProcess | null = null;
  /**
   * **已经叫它收掉了**（`disconnect`）—— 之后不再起进程、不再发请求。
   * 第 8 轮：连点换引擎 / 换机器时正在起的那个执行器被顶掉（main/reconnectSupersede.ts），`disconnect` 那一刻它可能还在
   * `connect` 里等 ssh 准备（`prepareSshFor`）、进程还没 spawn —— 不记这一笔的话，准备完它照样把旧目标起起来、接 session/new。
   */
  private disposed = false;
  /** 起 `process` 的那一刻（毫秒）。删除时用它核对「这个 pid 还是不是我们起的那个进程」（Windows 会复用 pid）。 */
  private spawnedAt?: number;
  private nextId = 0;
  private pendingRequests: Map<number, { resolve: Function; reject: Function; timer: ReturnType<typeof setTimeout>; idleMs: number }> = new Map();
  private model: string;
  private kiroAgent?: string;
  private permissionMode: PermissionMode;
  private pendingPermissions = new Map<JsonRpcId, PermissionOption[]>();
  /** 挂着的 `elicitation/create`（模型向用户的提问）：请求 id → 带没带 elicitationId。见 `handleAgentRequest`。 */
  private pendingElicitations = new Map<JsonRpcId, { elicitationId?: string }>();
  /** stdout 里还没收到换行的那半行（原始字节块，见 `feedStdout`）。 */
  private pendingStdout: Buffer[] = [];
  private env: Record<string, string>;
  private remote?: RemoteTarget;
  private localTools?: { remotePort: number; localPort: number; agentOverride: string; mcpServers?: any[]; refreshHanded?: () => Promise<void> };
  /** 最近一点 stderr —— ssh 退出码 255 的**原因**在里面（见 stderr 处理那一段）。 */
  private lastStderr = '';
  /** 这次起执行器走的复用连接（`ControlPath`）；没走复用是 undefined。 */
  private muxSocket?: string;
  /**
   * **会话接线之前**的 stderr —— MCP server 起不来正好发生在这一段。
   *
   * `wireSession` 要等 connect / newSession / loadSession 跑完才挂监听，这之间的 `error` 事件
   * 只落到构造函数里那个空监听上，于是启动期的 MCP 初始化失败从来到不了界面。先攒着，
   * 接线时由 `takeEarlyStderr()` 一次性取走；取走之后不再攒（之后的走正常监听）。
   */
  private earlyStderr: string[] | null = [];
  /** 远端那个 kiro-cli 的 PID（它自己报的）—— 断开时要把它杀掉，见 `KIROLEX_PID`。 */
  remotePid?: number;
  /**
   * **这次真的用哪条命令起来的** ——「记住历史成功的启动命令或位置」。
   *
   * 本机是 `resolveKiroCli()` 挑中的那个路径，远端是那台机器配的（或 `kiro-cli`）。
   * 主进程在连接成功后把它记进历史 —— 一个真的起过会话的命令比任何检测结果都可信。
   */
  launchedWith?: string;
  /** Claude Code 的执行器带上了「下一句预测」旁听（`claudeSuggestionTap.ts`）；没带的（远程 / 换成了非 js 的适配器）收不到原生预测 */
  suggestionTap = false;
  /** 哪个引擎（kiro / claude / codex）。见 `engines.ts`：只有起进程那一步和 kiro 专有的扩展不同。 */
  readonly engine: Engine;
  /**
   * 远程会话的写文件闸（`remoteWriteGuard.remoteWriteVerdict`，index.ts 的 `wireSession` 接上）。
   * 给它权限请求里那个 toolCall，回 `block: true` 就直接拒，不自动批准、也不转给人。
   */
  remoteWriteGuard?: (toolCall: any) => { block: boolean; paths: string[] } | null | undefined;
  /** 工具调用通知（`tool_call` / `tool_call_update` 的 params）往下交之前过一道：index.ts 用它截超长的工具结果（hugePayload.ts）。 */
  toolUpdateFilter?: (params: any) => any;
  /** 通知里每个工具调用的 kind / rawInput（权限请求里没有，按 toolCallId 合并 —— 见 `ToolCallLedger`）。 */
  private toolLedger = new ToolCallLedger();

  constructor(
    model: string,
    env?: Record<string, string>,
    kiroAgent?: string,
    permissionMode: PermissionMode = 'ask',
    remote?: RemoteTarget,
    /**
     * **本地工具通道**（`localMcp.ts`）——「给远程配一些能调用本地 MCP 的能力」。
     *
     * `remoteForward`：`ssh -R <远端端口>:127.0.0.1:<本地端口>`，让远端的 kiro-cli 能敲到
     * 跑在你 Mac 上的那个 MCP server。
     * `agentOverride`：那条会话专用的 agent 名字 —— MCP 的 URL 里带着会话 token，所以配置**必须**
     * 一条会话一份（共用一份的话服务端分不出是谁在调，也就不知道 cwd 是哪个目录）。
     * 它只影响这次启动，不写进记录（记录里仍然是你选的那个 agent）。
     */
    localTools?: {
      remotePort: number; localPort: number; agentOverride: string;
      /** 非 kiro 引擎：本地工具通道直接作为 ACP 的 `mcpServers` 交给 session/new / load（kiro 走 agent JSON）。 */
      mcpServers?: any[];
      /** 交出 `mcpServers` 之前调：准备之后才就绪的转发补进去（index.ts `promoteReadyForwards`）。 */
      refreshHanded?: () => Promise<void>;
    },
    engine: Engine = 'kiro',
  ) {
    super();
    this.engine = engine;
    this.model = model;
    this.kiroAgent = kiroAgent;
    this.localTools = localTools;
    /*
      **Claude Code / Codex：问不问由它们自己的 mode 决定**（上面那颗按钮在这两家是 mode 下拉）。
      KiroLex 这一层要是还"自动批准"，选了 Manual 也照样一路放行 —— 所以这里永远原样转给人看。
      bypass / full access 这类 mode 下它们根本不会来问。
    */
    this.permissionMode = engine === 'kiro' ? permissionMode : 'ask';
    this.env = env || (process.env as Record<string, string>);
    this.remote = remote;
    // A client can receive stderr (e.g. SSH warnings) BEFORE the owner attaches
    // its listeners (wireSession runs after connect/loadSession). An unlistened
    // 'error' emit makes Node throw ERR_UNHANDLED_ERROR, which crashed the main
    // process and surfaced as "Internal error" on IPCs like acp:switch-model.
    // This no-op keeps 'error' always listened; real handling is additive.
    this.on('error', () => {});
  }

  /** 接线前的 stderr 攒起来（只留最近 50 段，防止一直没人接线时无限长） */
  private noteEarlyStderr(msg: string): void {
    if (!this.earlyStderr) return;
    this.earlyStderr.push(msg);
    if (this.earlyStderr.length > 50) this.earlyStderr.shift();
  }

  /**
   * 取走接线前攒下的 stderr，并停止再攒 —— 由 `wireSession` 挂好监听之后调用一次。
   * 第二次调用返回空：同一段不会被报两遍。
   */
  takeEarlyStderr(): string[] {
    const out = this.earlyStderr || [];
    this.earlyStderr = null;
    return out;
  }

  /**
   * 起执行器。远端那台的复用连接 **session 满了**（sshd `MaxSessions`，见 `sshErrorKind`）时
   * 让主进程再开一条主连接（`setMuxSessionsFullHandler`），在新连接上**重试一次**；
   * 还不行就把那句 `Session open refused by peer` 换成人话。
   */
  async connect(): Promise<any> {
    if (this.disposed) throw new Error('Disconnected before the executor started');
    /* Windows 上的 SSM 机器：先把共享隧道拉起来、推好公钥（失败也不挡 —— buildSshArgs 会照旧走 ProxyCommand） */
    await prepareSshFor(this.remote);
    /* 等 ssh 准备的时候被收掉了（被顶掉的那次重连）：不再起进程 */
    if (this.disposed) throw new Error('Disconnected before the executor started');
    try {
      return await this.connectOnce();
    } catch (err) {
      if (!this.sessionsFull()) throw err;
      const first = await this.onSessionsFull(false);
      if (!first.retry) throw new Error(first.message);
      if (this.disposed) throw new Error('Disconnected before the executor started');
      /* 上一次的进程已经退了：清掉它留下的东西，从头再起一次（这次 buildSshArgs 会挑到新那条） */
      this.process = null;
      this.pendingStdout = [];
      this.lastStderr = '';
      if (this.earlyStderr) this.earlyStderr = [];
      try {
        return await this.connectOnce();
      } catch (err2) {
        if (!this.sessionsFull()) throw err2;
        throw new Error((await this.onSessionsFull(true)).message);
      }
    }
  }

  private sessionsFull(): boolean {
    return !!this.remote?.sshHost && sshErrorKind(this.lastStderr) === 'sessions-full';
  }

  private async onSessionsFull(final: boolean): Promise<{ retry: boolean; message: string }> {
    const remote = this.remote!;
    if (!muxSessionsFullHandler) return { retry: false, message: sessionsFullMessage(remote.sshHost) };
    try {
      return await muxSessionsFullHandler(remote, this.muxSocket, final);
    } catch {
      return { retry: false, message: sessionsFullMessage(remote.sshHost) };
    }
  }

  private connectOnce(): Promise<any> {
    return new Promise((resolve, reject) => {
      let command: string;
      let args: string[];
      /** 适配器要叠的环境（`ELECTRON_RUN_AS_NODE`）。kiro 那条路是空的。 */
      let extraEnv: Record<string, string> = {};

      if (this.engine !== 'kiro') {
        /*
          **Claude Code / Codex**：起它们的 ACP 适配器（`engines.ts`）。没有 `--agent` / `--model`
          这些 kiro 的启动参数 —— 模型用那个 CLI 自己配的默认值，登录也沿用它自己的。
          远程先不做：远端那条路（ssh + 反向隧道 + 每会话 agent 配置）全是按 kiro 写的。
        */
        if (this.remote?.sshHost) {
          /*
            **远端照样起适配器** ——「为什么 remote 不行？只要 remote 也安装 ACP 不就行了吗」。
            ssh 透明地传 stdio，和 kiro-cli 那条路一样；不同的只有那条命令（没有 --model/--agent），
            以及本地工具通道走 `mcpServers` 而不是 kiro 的 agent 文件（见 newSession）。
            命令名是适配器装出来的那个（`安装 AI 工具` 装的就是它），走 `bash -lc` 拿到登录 shell 的 PATH。
          */
          command = 'ssh';
          const bin = REMOTE_ADAPTER_BIN[this.engine];
          this.launchedWith = bin;
          args = buildSshArgs(
            this.remote,
            /* 探测（`remoteAdapterCheck`）记下的起法：登录 shell 看不到时是 node 绝对路径 + 入口 */
            buildRemoteAdapterCommand(bin, remoteAdapterLaunchFor(this.remote, this.engine), this.localTools?.agentOverride),
            this.localTools ? { remotePort: this.localTools.remotePort, localPort: this.localTools.localPort } : undefined,
          );
        } else try {
          const a = resolveAdapter(this.engine, this.env as NodeJS.ProcessEnv);
          /* Claude Code：预加载旁听，把 CLI 的下一句预测转成 `_meta.promptSuggestions`（`claudeSuggestionTap.ts`，不改适配器） */
          const tap = this.engine === 'claude' ? withClaudeSuggestionTap(a) : { ...a, tapped: false };
          this.suggestionTap = tap.tapped;
          command = tap.command;
          args = tap.args;
          extraEnv = a.env;
          this.launchedWith = a.args[0] || a.command;
        } catch (err) {
          reject(err);
          return;
        }
      } else if (this.remote?.sshHost) {
        // Remote executor: run `kiro-cli acp` on the remote host over SSH. ACP is
        // line-delimited JSON-RPC on stdio, which SSH pipes transparently, so the
        // rest of this client is unchanged. The remote kiro-cli operates on the
        // remote filesystem and loads the remote host's own MCP/agent config.
        command = 'ssh';
        const remoteBin = remoteKiroBin(this.remote) || '';
        if (!remoteBin) {
          reject(new Error(tr('No kiro launch command is set for {host} yet. Open Settings → 🖥 Machines, select this machine and click "Auto-detect the three tools on this machine". Without this setting KiroLex won\'t guess the remote binary (a wrong guess shows up as "it starts, but behaves oddly").', { host: this.remote.sshHost })));
          return;
        }
        this.launchedWith = remoteBin;
        args = buildSshArgs(
          this.remote,
          buildRemoteKiroCommand(this.model, this.localTools?.agentOverride || this.kiroAgent, remoteBin),
          this.localTools ? { remotePort: this.localTools.remotePort, localPort: this.localTools.localPort } : undefined,
        );
      } else {
        /* 没配就不起（见 `kiroBinProblem`）—— 这条会话根本不该有一个"猜出来的"执行器 */
        const problem = kiroBinProblem();
        if (problem) { reject(new Error(problem)); return; }
        /*
          **用同一个解析器** ——「看一下有没有 windows 上不能跑的东西」。

          这里原来自己写了一遍"挨个 `fs.existsSync`"，于是**裸命令名会被悄悄丢掉**：
          配置里填 `kiro-cli` 或 `kiro-cli-dev`（PATH 上的名字）时 `existsSync` 当然是 false,
          用户看到的是"kiro-cli not found"，而那个名字明明能跑。

          Windows 上这件事最疼：磁盘上的名字总是带 `.exe`，人很自然会填 `kiro-cli`,
          然后被拒 —— 而设置里的自动检测在 Windows 上又是死的（见 `detectLocal`),
          于是**没有任何一条路能把它配好**。

          `resolveKiroCli()` 本来就处理了这两种情况（裸名字直接用、带分隔符的才查文件），
          而且它的注释已经写着"一个解析器给两条路"—— 这里没照做是个疏漏。
        */
        const cliPath = resolveKiroCli();
        if (!cliPath) {
          reject(new Error(
            tr('kiro-cli not found. Tried these:\n{candidates}\n\nEnter a path in Settings → 🖥 Machines → 💻 This machine, or set KIRO_CLI_PATH. (A bare name on PATH works too, it doesn\'t have to be an absolute path.)', { candidates: kiroCliCandidates().join('\n') }),
          ));
          return;
        }

        command = cliPath;
        this.launchedWith = cliPath;
        args = ['acp'];
        if (this.kiroAgent) args.push('--agent', this.kiroAgent);
        args.push('--model', this.model);
        // Do not pass --trust-all-tools here. That launch-time flag prevents
        // kiro-cli from emitting permission requests, so an Auto session cannot
        // later switch back to Ask. Auto mode is implemented below by selecting
        // an allow option immediately when session/request_permission arrives.
      }

      /**
       * **可选：让 kiro-cli 记 trace 级日志** ——「这个问题很严重必须修好」。
       *
       * 查这次那几十次"断"最后卡在一件事上：ACP 上只能看到一句 `Internal error`，而请求体是
       * kiro-cli 拼的、KiroLex 连不到。实测 `KIRO_LOG_LEVEL=trace` 之后它会把整条
       * `CodeWhispererStreaming.GenerateAssistantResponse` 的往返记下来（HTTP 状态、响应头、
       * 请求 id、`received response from service` 那一行），也就是**能拿去找 Kiro 团队的东西**。
       *
       * 默认关：trace 一次运行能写几 MB。两种打开方式，都不用改代码 ——
       *   · 环境变量 `KIROLEX_KIRO_TRACE=1`
       *   · 或者 `touch ~/.kirolex/kiro-trace`（下一次起执行器就生效，不必从终端启动 app）
       * 关掉就把那个文件删掉。开着的时候 `failureBundle` 会多抄一段日志（见那边的 tailBytes）。
       */
      /* 走的是哪条复用连接 —— session 满了时要把**这一条**标成满的（见 `connect`） */
      this.muxSocket = command === 'ssh'
        ? args.find((a) => a.startsWith('ControlPath='))?.slice('ControlPath='.length)
        : undefined;
      /* 远端：给 ssh 带上密码（没配密码时 sshEnv 原样返回） */
      const env = this.remote?.sshHost ? sshEnv(this.remote, this.env) : { ...this.env };
      if (this.engine === 'kiro' && kiroTraceEnabled()) env.KIRO_LOG_LEVEL = 'trace';
      Object.assign(env, extraEnv);
      this.spawnedAt = Date.now();
      this.process = spawn(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
      });

      this.process.stdout!.on('data', (data: Buffer) => this.feedStdout(data));

      this.process.stderr!.on('data', (data: Buffer) => {
        const msg = data.toString('utf-8').trim();
        /* 留着最后一点 stderr：ssh 退出码 255 只说"连接没了"，**原因**在这里面
           （典型的一条：`Warning: remote port forwarding failed for listen port 39100`）。 */
        if (msg) this.lastStderr = `${this.lastStderr}\n${msg}`.slice(-2000);
        /* 远端自报的 PID：记下来，断开时要杀它（见 buildRemoteKiroCommand 那段） */
        const pid = parseRemotePid(msg);
        if (pid) this.remotePid = pid;
        /* 远端带上了下一句预测的旁听（`remoteClaudeTapExecLine` 打的那一行） */
        if (msg.includes(REMOTE_TAP_MARKER)) this.suggestionTap = true;
        if (msg) {
          this.noteEarlyStderr(msg);
          this.emit('error', { type: 'stderr', message: msg });
        }
      });

      this.process.on('close', (code) => {
        this.emit('disconnected', { code });
        /*
          sshd 拒开 session 时 ssh 几十毫秒就退了，那时 initialize 还没发出去（下面那 500ms），
          不在这里直接失败的话要白等 initialize 的 45 秒超时才轮到 `connect` 去开第二条连接。
          已经连上的那种走不到这里的效果（promise 已经定了，reject 是空操作）。
        */
        if (this.sessionsFull()) reject(new Error(this.lastStderr.trim()));
        /*
          **`code 0` 要说成"退出了"，不是"失败了"** ——「重连会话好像也会被当作失败处理？」

          实测那一串：`disconnected … busy=true` → `[prompt] error … Process exited with code 0`
          → `resume attempt 2 succeeded` → 消息被重发、上下文随行。也就是说这一轮**最终是成好的**，
          而中间那句以 `error` 的身份进了界面。`code 0` 是**正常退出**（kiro-cli 自己收摊了），
          把它和 code 1 那种真崩溃说成同一件事，只会让人以为自己的这一轮坏了。

          仍然 reject（那些在飞的请求确实等不到回答了），只是把话说准：谁看见这条消息，
          都该往"重连"想，而不是往"我的输入有问题"想。
        */
        /*
          远程执行器多一种形状：`ssh` 这一层断了会给 **255**（远端命令自己的退出码 ssh 原样透传）。
          那是掉线，不是"这条对话在后端坏了" —— 说成后者会让恢复逻辑去重建会话，而重建对掉线
          毫无用处，只会把后端那段历史白扔一次。判据在 `transientError.ts`。
        */
        const sshDrop = !!this.remote?.sshHost && isSshTransportExit(code);
        const exitErr = new Error(code === 0
          ? tr('The executor exited normally (code 0); KiroLex reconnects automatically.')
          : sshDrop
            ? sshDropMessage(code, this.lastStderr)
            /* Claude Code / Codex 一起来就退（没 node、node 版本不对、配置坏了）：原因只在 stderr 里，带上最后几行 */
            : `Process exited with code ${code}${this.engine !== 'kiro' ? adapterExitDetail(this.lastStderr) : ''}`);
        /* 远端反向端口被占：挂上端口，启动那边据此换端口重试同一个模型（`remotePortRetry.ts`） */
        const busyPort = sshDrop ? remotePortBusyFromStderr(this.lastStderr) : null;
        if (busyPort !== null) Object.assign(exitErr, { remotePortBusy: busyPort });
        this.rejectAllPending(exitErr);
        /*
          **initialize 还没发出去就退了也要把这个错交给 `connect`** —— initialize 要等 500ms 才发，
          端口被占时 ssh 几十毫秒就退，那时没有在飞的请求，上面那句什么都拒不到；不在这里拒的话
          500ms 后拿到的是一句不带端口的"没连着"，换端口那一步认不出来，又去换模型撞同一个端口。
          连上之后再退出时这个 promise 早已定了，这里是空操作。
        */
        reject(exitErr);
      });

      this.process.on('error', (err: NodeJS.ErrnoException) => {
        /* 非 Windows 上没找到适配器包时退回的是 PATH 上的裸名字（`resolveAdapter`）：不在 PATH 上就是 ENOENT，
           说成「装哪个包」，别让人对着一句 `spawn claude-agent-acp ENOENT` 猜 */
        if (this.engine !== 'kiro' && !this.remote?.sshHost && err?.code === 'ENOENT') {
          reject(Object.assign(new Error(adapterMissingMessage(this.engine)), { code: err.code }));
          return;
        }
        reject(err);
      });

      // Send initialize
      const spawned = this.process;
      setTimeout(async () => {
        /* 这一次已经失败、`connect` 换了一条连接重起了：别把 initialize 发给新那个进程（它自己会发） */
        if (this.process !== spawned) { reject(new Error(tr('Process not connected'))); return; }
        try {
          // Bounded handshake. The default request timeout (120s) meant a RETIRED
          // model — kiro-cli never answers initialize for one — stalled the whole
          // executor start for two minutes before the model fallback could kick in.
          // With N sessions warming at boot that alone wedged the splash screen.
          const result = await this.sendRequest('initialize', {
            protocolVersion: 1,
            clientInfo: { name: 'KiroLex', version: '0.1.0' },
            /*
              ACP 的字段名是 `clientCapabilities`（原来发的 `capabilities: {}` 谁都不认，等于什么都没声明）。
              声明 `elicitation.form`：Claude Code 才放出 AskUserQuestion、Codex 的 request_user_input 才不回空答案
              （见 `elicitation.ts` 头注释）。三家都发；fs / terminal 不声明（和原来一样：都是 false）。
            */
            clientCapabilities: CLIENT_CAPABILITIES,
          }, INITIALIZE_TIMEOUT_MS);
          /* 适配器声明了什么（`sessionCapabilities.fork` 等）—— 编辑重发要不要分叉看它（`editFork.ts`） */
          this.agentCapabilities = result?.agentCapabilities;
          this.initializeResult = result;
          this.resetSteering();
          resolve(result);
        } catch (err) {
          reject(err);
        }
      }, 500);
    });
  }

  /**
   * Release this executor. kiro-cli holds SINGLE-PROCESS OWNERSHIP of a session
   * and only releases it when the process exits cleanly: closing stdin makes it
   * exit 0 and free the session, whereas killing it leaves a STALE lock so any
   * later session/load fails with "Session is active in another process (PID n)"
   * even though that PID is gone. So: close stdin, wait for a clean exit, and
   * only escalate to a kill if it does not exit in time.
   */
  async disconnect(opts: { killTree?: boolean } = {}) {
    this.disposed = true;
    const proc = this.process;
    this.process = null;
    if (proc) {
      const exited = new Promise<void>((resolve) => {
        /* 进程可能早就退了（close 已经发过），别白等 5 秒 —— 删除时如此，启动失败后收尾也如此
           （远端端口被占时 ssh 秒退，候选循环接着 disconnect 再换端口，见 `remotePortRetry.ts`）。活进程照旧等它干净退出。 */
        if (proc.exitCode !== null || proc.signalCode !== null) { resolve(); return; }
        proc.once('close', () => resolve());
      });
      /*
        **删除会话时（`killTree`）在 Windows 上连子进程一起收**：kiro-cli 起的 shell / python 等不会随它退出，
        而它们的工作目录常常就在 `sessions/<id>/files` 里，Windows 就不让移动这个目录（EBUSY）。
        所以趁 kiro-cli 还活着先拍一张「它下面有哪些进程」的快照（pid + 创建时间，只认这一棵树，不碰别的会话），
        它退出后再把快照里还活着的收掉；它不肯退出要强杀时，用 `taskkill /T /F` 整棵树一起结束。

        **旧 pid 不可信**：执行器已经退出的话，它的 pid 可能已被另一个会话的 kiro-cli 复用 —— 那时按 pid 查树
        就会把别人的子进程当成自己的。所以执行器已退出就不查；查到的根还要核对创建时间是不是我们 spawn 的那一刻
        （见 `snapshotExecutorTree`），对不上就什么都不认，强杀也退回 `proc.kill()`（走 Node 自己的进程句柄）。
      */
      const treeDeps: TreeDeps = {
        list: () => listWindowsProcesses(2000),
        kill: (pid) => taskkillTree(pid),
        killOne: (pid) => taskkillOne(pid),
      };
      const tree = opts.killTree && process.platform === 'win32'
        ? await snapshotExecutorTree(proc, this.spawnedAt, treeDeps)
        : null;
      try { proc.stdin?.end(); } catch { /* already closed */ }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), 5000);
      });
      const outcome = await Promise.race([exited.then(() => 'exited' as const), timeout]);
      if (timer) clearTimeout(timer);
      if (outcome === 'timeout') {
        if (!(await forceKillExecutorTree(proc, tree, treeDeps))) {
          try { proc.kill(); } catch { /* already gone */ }
        }
      }
      await sweepExecutorChildren(tree, treeDeps);
    }
    /*
      **远端那个进程要单独杀** —— 杀掉本地的 ssh 并不会带走它（实测那台 EC2 上攒了 85 个孤儿
      kiro-cli，最老的 2 天 23 小时），而它一直占着那条 kiro-cli 会话的锁：下一次 attach 或者
      换模型就报「Session is active in another process」，然后一连串 `Session not connected`。
      不等结果、也不管失败：这是收尾动作，卡在这儿会把"换模型"变成"界面卡住"。
    */
    if (this.remote?.sshHost && this.remotePid) {
      const pid = this.remotePid;
      this.remotePid = undefined;
      /* Windows 上的 SSM 机器：先等共享隧道 + 刷新公钥（ssmTunnel.ts），否则推送过期时这条 ssh 会另起一条 SSM 连接 */
      void prepareSshFor(this.remote).then(() => {
        if (!this.remote) return;
        try {
          execFile('ssh', [...buildSshArgs(this.remote, remoteKillTree(pid))],
            { timeout: 15_000, env: sshEnv(this.remote) }, () => {});
        } catch { /* 收尾失败不该影响断开本身 */ }
      }, () => { /* AWS 限流（推临时公钥重试用完）：这次不杀，孤儿清理会收它 */ });
    }
    this.rejectAllPending(new Error('Disconnected'));
  }

  /**
   * Change how future ACP permission requests are handled without replacing
   * the executor. KiroLex deliberately starts kiro-cli without
   * --trust-all-tools so both Auto and Ask remain reversible at runtime.
   */
  setPermissionMode(mode: PermissionMode): Array<{ requestId: JsonRpcId; optionId?: string }> {
    if (this.engine !== 'kiro') return [];   // 见构造函数：那两家按它们自己的 mode
    this.permissionMode = mode;
    if (mode !== 'auto-approve') return [];
    /* 切到自动时已经挂着、没人回答的那几条也按允许答 —— 不答的话那一轮一直等着（实测等了 457 秒） */
    const answered: Array<{ requestId: JsonRpcId; optionId?: string }> = [];
    for (const [id, options] of [...this.pendingPermissions]) {
      this.pendingPermissions.delete(id);
      const allow = pickPermissionOption(options, true);
      try {
        this.send({ jsonrpc: '2.0', id, result: allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } } });
      } catch { /* 进程已经没了 */ }
      answered.push({ requestId: id, optionId: allow?.optionId });
    }
    return answered;
  }

  getPermissionMode(): PermissionMode {
    return this.permissionMode;
  }

  /** kiro 的工具来自它的 agent 文件（远程会话那份由 KiroLex 每会话生成），所以给它的永远是空表；
   *  Claude Code / Codex 没有那种文件，远程会话的本地工具通道就在这里交给它们。 */
  /** 这个执行器的 ssh 用 `-R` 占着的那个远端端口（没有就 undefined）—— 分端口时要避开它。 */
  get forwardedRemotePort(): number | undefined {
    return this.localTools?.remotePort;
  }

  private get mcpServers(): any[] {
    /*
      唯一的 kiro 例外：**本地 kiro 会话 + local_browser 开着**（index.ts `withLocalBrowser`）——
      kiro-cli 的 initialize 声明了 `mcpCapabilities.http`，浏览器那几个工具就从这里交给它。
      远程 kiro 照旧走 agent 文件（下面那行）。
    */
    if (this.engine === 'kiro' && !this.remote?.sshHost && this.localTools?.mcpServers?.length) return this.localTools.mcpServers;
    return this.engine !== 'kiro' ? (this.localTools?.mcpServers || []) : [];
  }

  /** 交 session/new / load / fork 之前：先让本地工具通道把准备之后才就绪的转发补进 `mcpServers`（补不了照旧交原来那份）。 */
  private async refreshHanded(): Promise<void> {
    try { await this.localTools?.refreshHanded?.(); } catch { /* 只是补一次 */ }
  }

  async newSession(cwd: string): Promise<{ sessionId: string }> {
    await this.refreshHanded();
    const r = await this.sendRequest('session/new', {
      cwd,
      mcpServers: this.mcpServers,
    });
    this.noteConfigOptions(r?.configOptions);
    this.resetSteering();   // 新的后端会话：按能力声明重新判断
    if (this.engine === 'kiro' && this.onNewSessionModel && r?.sessionId) await this.alignNewSessionModel(r);
    return r;
  }

  /**
   * **新后端会话认准这个执行器的模型**（kiro，index.ts 起执行器时挂上 `onNewSessionModel` 才做）：
   * 同一进程里 `session/new` 出来的会话用的是 agent 文件里写死的模型，不是进程启动时 `--model` 的那个
   * （「发票」那次：进程按 deepseek-3.2 起，新会话跑 claude-opus-5.5）。session/new 报的实际模型（`models.currentModelId`）
   * 和想要的一样就不设，否则 `session/set_model`；结果记在 `sessionModels`（`modelOfSession`），交给 `onNewSessionModel` 记日志。
   */
  onNewSessionModel?: (info: { sessionId: string; wanted: string; reported: string | null; actual: string | null; error?: string }) => void;
  private sessionModels = new Map<string, string | null>();
  /** 这个后端会话实际在用的模型（session/new 时读到 / 设好的）；不知道 = null。 */
  modelOfSession(sessionId: string): string | null {
    return this.sessionModels.get(sessionId) ?? null;
  }
  noteSessionModel(sessionId: string, model: string | null): void {
    this.sessionModels.set(sessionId, model);
  }
  private async alignNewSessionModel(r: any): Promise<void> {
    const sessionId = String(r.sessionId);
    const wanted = this.model;
    const reported = typeof r?.models?.currentModelId === 'string' && r.models.currentModelId ? r.models.currentModelId : null;
    if (!wanted || reported === wanted) {
      this.sessionModels.set(sessionId, reported);
      this.onNewSessionModel?.({ sessionId, wanted, reported, actual: reported });
      return;
    }
    try {
      await this.setSessionModel(sessionId, wanted);
      this.sessionModels.set(sessionId, wanted);
      this.onNewSessionModel?.({ sessionId, wanted, reported, actual: wanted });
    } catch (err: any) {
      this.sessionModels.set(sessionId, reported);
      this.onNewSessionModel?.({ sessionId, wanted, reported, actual: reported, error: String(err?.message || err) });
    }
  }

  /**
   * kiro：把一个后端会话的模型设成 `modelId`（ACP `session/set_model`）。同一进程里 `session/new` 出来的会话
   * 用的是 agent 文件里写死的模型、不是进程启动时 `--model` 的那个，所以新会话要显式设一次（index.ts `alignBackendModel`）。
   */
  async setSessionModel(sessionId: string, modelId: string): Promise<void> {
    await this.sendRequest('session/set_model', { sessionId, modelId }, 15_000);
  }

  /** initialize 回来的 `agentCapabilities`（没起来 / 老 agent 没给就是 undefined） */
  agentCapabilities: any;

  /**
   * `session/fork`：从后端会话 `sessionId` 分出一个新的。`meta` 原样放进 `_meta`（Claude Code 的分叉点写法见
   * `editFork.forkPointMeta`）。只返回新 id —— 要用它得再 `loadSession`。
   */
  async forkSession(sessionId: string, cwd: string, meta?: Record<string, unknown>): Promise<{ sessionId: string }> {
    await this.refreshHanded();
    const r = await this.sendRequest('session/fork', {
      sessionId,
      cwd,
      mcpServers: this.mcpServers,
      ...(meta ? { _meta: meta } : {}),
    });
    if (!r || typeof r.sessionId !== 'string' || !r.sessionId) throw new Error(tr('The adapter did not return a session id for the fork'));
    return r;
  }

  async loadSession(sessionId: string, cwd: string): Promise<any> {
    await this.refreshHanded();
    const r = await this.sendRequest('session/load', {
      sessionId,
      cwd,
      mcpServers: this.mcpServers,
    });
    this.noteConfigOptions(r?.configOptions);
    this.resetSteering();   // 换了后端会话：按能力声明重新判断
    return r;
  }

  /**
   * Claude Code / Codex 的模型清单 ——「右侧的选模型为什么没有」。两个适配器都在 session/new（/load）
   * 的 `configOptions` 里给一个 `id: 'model'` 的 select，切换走 `session/set_config_option`（实测两边都认）。
   */
  private configOptions: any[] = [];
  private noteConfigOptions(opts: unknown): void {
    if (Array.isArray(opts)) this.configOptions = opts;
  }
  /**
   * 一类下拉的清单（`model` / `thought_level` …，按 ACP 的 category 认，id 两家不一样：
   * Claude Code 的 effort 叫 `effort`，Codex 叫 `reasoning_effort`）。没有就是 null。
   */
  selectOptions(category: EngineOptionCategory): EngineSelect | null {
    const o = this.findOption(category);
    if (!o || !Array.isArray(o.options)) return null;
    return {
      current: String(o.currentValue ?? ''),
      options: o.options.map((x: any) => ({ value: String(x.value ?? x.id ?? ''), name: String(x.name ?? x.value ?? '') }))
        .filter((x: { value: string }) => x.value),
    };
  }
  get modelOptions(): EngineSelect | null {
    return this.selectOptions('model');
  }
  /** 设一类的值。返回的 configOptions 整份记下来 —— 换模型时 effort 的可选值可能跟着变。 */
  async setSelectOption(sessionId: string, category: EngineOptionCategory, value: string): Promise<void> {
    const o = this.findOption(category);
    if (!o) throw new Error(category === 'model' ? tr('This engine did not provide a model list') : category === 'mode' ? tr('This engine did not provide permission modes') : category === 'collaboration_mode' ? tr('This engine does not have a Plan mode') : tr('This engine did not provide effort options'));
    const r = await this.sendRequest('session/set_config_option', { sessionId, configId: o.id, value });
    this.noteConfigOptions(r?.configOptions);
  }
  async setModelOption(sessionId: string, value: string): Promise<void> {
    return this.setSelectOption(sessionId, 'model', value);
  }
  private findOption(category: EngineOptionCategory): any {
    /* effort 两家的 id / category 写法不一样，认法统一在 `engineEffort.ts`（输入区 effort 下拉读 / 设的就是这一项） */
    if (category === 'thought_level') return findEffortOption(this.configOptions);
    return this.configOptions.find((x) => x?.category === category) || this.configOptions.find((x) => x?.id === category);
  }

  /**
   * 在途的 `session/prompt` 请求 id，按发出顺序。一轮在跑时再发一个（适配器声明了 promptQueueing，交给 CLI 自己排）
   * 就会有两个：CLI 一条一条跑，**最老那个的响应就是它那一轮的结束**，之后流过来的输出属于下一个。
   * 每条 session/update（和权限请求）都带上当时最老那个的 id（`promptId`），主进程据此把输出归到对的那一轮。
   */
  private inflightPrompts: number[] = [];
  /** 在途时先到的下一句预测（等这一轮的结束响应到了再交出去） */
  private heldSuggestions: string[] | null = null;
  private heldSuggestionsSession: string | undefined;
  /** 有没有在途的 session/prompt（没有的话，流过来的输出不属于任何一个 —— 前一个的响应已经到了） */
  get promptInFlight(): boolean {
    return this.inflightPrompts.length > 0;
  }
  /** 最近一次发出的 session/prompt 的 id（发完马上读，就是这一次的） */
  lastPromptId: number | undefined;
  /** 适配器声明了 `agentCapabilities._meta.claudeCode.promptQueueing`：一轮在跑时可以再发 session/prompt */
  get supportsPromptQueueing(): boolean {
    return this.engine !== 'kiro' && this.initializeResult?.agentCapabilities?._meta?.claudeCode?.promptQueueing === true;
  }
  /** 给流出来的事件标上它属于哪个在途的 session/prompt（没有在途的就原样） */
  private tagPrompt<T extends object>(data: T): T & { promptId?: number } {
    const id = this.inflightPrompts[0];
    return id === undefined ? data : { ...data, promptId: id };
  }

  async sendPrompt(sessionId: string, prompt: any[]): Promise<any> {
    // NO client-side idle abort for prompts. kiro-cli performs context
    // compaction (and long silent tool steps) INSIDE session/prompt while
    // emitting nothing at all, which used to trip the idle timer: KiroLex gave
    // up on a turn that was still running in the backend, cleared `busy`, and
    // every resend/rerun then hit kiro-cli's "Prompt already in progress".
    // A turn is terminated by the user (session/cancel) or by disconnect --
    // never by a local stopwatch.
    return this.sendRequest('session/prompt', {
      sessionId,
      prompt,
    }, 0, (id) => { this.inflightPrompts.push(id); this.lastPromptId = id; });
  }

  async cancelPrompt(sessionId: string) {
    this.sendNotification('session/cancel', { sessionId });
    /*
      ACP：发了 session/cancel，客户端**必须**把挂着的 session/request_permission 都答成 cancelled ——
      适配器那一轮在等这个回答，不答它就停不下来（停止按钮等到超时）。只对 Claude Code / Codex：
      它们在 KiroLex 里永远是 ask（见构造函数），kiro 这条路保持原样。
    */
    if (this.engine !== 'kiro') {
      for (const id of [...this.pendingPermissions.keys()]) {
        this.pendingPermissions.delete(id);
        try { this.send({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } }); } catch { /* 进程已经没了 */ }
      }
    }
    /* 挂着的提问同理（三家都一样）：停止 = 回 cancel，卡片记成「已取消」 */
    for (const id of [...this.pendingElicitations.keys()]) {
      this.respondToElicitation(id, { action: 'cancel' });
      this.emit('elicitation-closed', { requestId: id, reason: 'cancelled' });
    }
  }

  /** 有没有权限请求在等人回答（看门狗据此不把「等人」当成卡死）。 */
  get awaitingPermission(): boolean {
    return this.pendingPermissions.size > 0;
  }

  /** 有没有提问（`elicitation/create`）在等人回答 —— 同上，等人不算卡死。 */
  get awaitingQuestion(): boolean {
    return this.pendingElicitations.size > 0;
  }

  /** 回答一个挂着的提问。已经答过 / 被撤回 / 不认识的 id → false，什么都不发（只回一次）。 */
  respondToElicitation(requestId: JsonRpcId, result: { action: 'accept'; content: Record<string, unknown> } | { action: 'decline' } | { action: 'cancel' }): boolean {
    if (!this.pendingElicitations.delete(requestId)) return false;
    try { this.send({ jsonrpc: '2.0', id: requestId, result }); } catch { /* 进程已经没了 */ }
    return true;
  }

  /**
   * Inject a mid-turn steer into the CURRENTLY RUNNING turn via kiro-cli's
   * `_session/steer` ext-method (kiro-cli >= 2.7). Fire-and-forget by design:
   * the in-flight `session/prompt` read loop is the SINGLE consumer of this
   * process's stdout, so we must NOT await a JSON-RPC response here — a second
   * awaiting reader would steal the running turn's own streamed messages and
   * corrupt the stream. We therefore write the request with a fresh id but
   * register NO pending handler; kiro-cli's `{queued:true}` ack lands in
   * handleMessage(), finds no matching pendingRequests entry (which is keyed by
   * our numeric id — string/number ids alike simply miss), and is harmlessly
   * ignored. Nothing is cancelled and no new turn is started.
   *
   * Delivery is confirmed asynchronously by the `steering_consumed` lifecycle
   * notification (normalized to `steer_consumed` in handleNotification), NOT by
   * this call. The message is wrapped in <user_message> tags so kiro-cli's
   * concatenated multi-steer snapshot keeps an unambiguous per-message boundary.
   *
   * Returns false (not steered) for an empty message or a dead/unwritable pipe;
   * true once the request bytes are written. Never throws — a write failure is
   * reported as false so the caller can fall back to the queue.
   */
  steer(sessionId: string, message: string): boolean {
    const text = (message || '').trim();
    if (!text) return false;
    if (!this.process?.stdin?.writable) return false;
    const wrapped = `<user_message>\n${text}\n</user_message>`;
    try {
      // Raw fire-and-forget write. NOT sendRequest() (which registers a pending
      // promise + idle timeout that would later reject unhandled), and NOT a
      // notification (kiro-cli expects a request id to ack). The id is consumed
      // from the same counter so it never collides with a tracked request; its
      // ack is intentionally unhandled.
      const id = this.nextId++;
      this.send({ jsonrpc: '2.0', id, method: '_session/steer', params: { sessionId, message: wrapped } });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Whether this backend can take a message into the RUNNING turn: kiro-cli via
   * `_session/steer` (v2.7+; an older binary answers -32601 to the
   * fire-and-forget request, which is ignored), or an adapter that declares
   * `_meta.steering.supported` via `_session/steering` (see `steering()`).
   * Callers still fall back to the queue on a false `steered` result so a
   * message is never dropped.
   */
  get supportsSteer(): boolean {
    /* 按 initialize 的能力声明（`busyEnterCaps.ts`）：kiro 走 `_session/steer`，声明了 `_meta.steering.supported` 的适配器走
       `_session/steering`；都没有就不能插进当前这一轮（只声明 promptQueueing 的也算不能 —— 见 `busyEnter`） */
    const m = this.busyEnter;
    return m === 'steer' || m === 'steering';
  }

  /** initialize 的响应（能力声明在里面）。连上之前是 undefined。 */
  private initializeResult: any;
  /** `_session/steering` 回过「没有这个方法」：这个执行器以后往下退一档 */
  private steeringUnavailable = false;

  /** 忙时普通 Enter 交给谁（`busyEnterCaps.busyEnterMode`）。 */
  get busyEnter(): BusyEnterMode {
    return this.steeringUnavailable
      ? withoutSteering(this.engine, this.initializeResult)
      : busyEnterMode(this.engine, this.initializeResult);
  }

  /**
   * 把一条消息插进**正在跑的那一轮**：适配器的 `_session/steering` 扩展请求（声明了 `_meta.steering.supported` 的适配器，
   * Claude Code / Codex，见 busyEnterCaps.ts）。和 kiro 的 `steer()` 不同，这是要等响应的普通请求 —— 响应按 id 落到
   * pendingRequests，和正在跑的 `session/prompt` 互不干扰（上面那段「不能 await」说的是 kiro 那条老路）。
   *
   *   · `injected`（插进去了）→ 先发一条和 kiro 一样的 `steer_consumed`（渲染端据此把气泡标成已追加、落盘），再回 steered；
   *   · `promptRequired`（这一轮刚好结束了，内容原样退回）→ reason `idle`，渲染端改成普通发送；
   *   · `startedNewTurn`（Codex：这一轮刚好结束，它自己起了一轮）→ reason `handed-off`，主进程把那一轮认成这条消息的；
   *   · 报错 / `failed` → 声明了 promptQueueing 的回 `handoff`（交给 CLI 排），否则 `unsupported`（KiroLex 队列），都不标红；
   *     -32601 之后这个执行器不再试。
   * 从不抛。`detail` 只给日志用。
   */
  async steering(sessionId: string, message: string): Promise<{ steered: boolean; reason?: string; detail?: string; code?: number | string; outcome?: string; degraded?: boolean }> {
    const text = (message || '').trim();
    if (!text) return { steered: false, reason: 'write-failed' };
    let result: any;
    let error: any;
    try {
      result = await this.sendRequest('_session/steering', steeringParams(sessionId, text), 30000);
    } catch (err) {
      error = err || new Error('steering failed');
    }
    const verdict = steeringVerdict(result, error);
    if (verdict === 'injected') {
      this.emit('update', this.tagPrompt({ sessionId, update: { sessionUpdate: 'steer_consumed', text: `<user_message>\n${text}\n</user_message>` } }));
      return { steered: true };
    }
    /* 这一轮刚好结束、适配器自己起了一轮（Codex）：消息已经在它手里，不再重发；那一轮由主进程认成这条消息的一轮 */
    if (verdict === 'detached') return { steered: false, reason: 'handed-off', detail: `outcome=${result?.outcome}` };
    if (verdict === 'prompt-required') return { steered: false, reason: 'idle' };
    /* 只有明确的 -32601 才降级（超时 / 断线 / 内部错误只是这一次没成，下一次照样试 steering） */
    let degraded = false;
    if (error && isMethodNotFound(error) && !this.steeringUnavailable) {
      this.steeringUnavailable = true;
      degraded = true;
      this.emit('config-options');   // 界面重拿 engine-models，里面的 busyEnter 已经退了一档
    }
    /* 退到下一档：声明了 promptQueueing 的交给 CLI 排（`handoff`），否则 KiroLex 队列（`unsupported`）。
       code / outcome / degraded 给主进程记日志（`busyEnterCaps.steeringFailureLogLine` / `steeringDegradedLogLine`） */
    return {
      steered: false,
      reason: this.supportsPromptQueueing ? 'handoff' : 'unsupported',
      detail: error ? String(error?.message || error) : `outcome=${result?.outcome}`,
      ...(error?.code !== undefined ? { code: error.code } : {}),
      ...(!error ? { outcome: String(result?.outcome ?? '') } : {}),
      ...(degraded ? { degraded: true } : {}),
    };
  }

  /** 换了后端会话 / 重新 initialize：steering 降级清零，按新的能力声明重新判断（降级只对回过 -32601 的那个后端算数）。 */
  private resetSteering(): void {
    this.steeringUnavailable = false;
  }

  /** OS pid of the kiro-cli child, or undefined once it has exited. Used to bind
   *  a "history was primed" marker to the process that actually holds it: ACP
   *  sessions are in-memory only, so the same session id in a NEW process is a
   *  blank conversation. */
  get pid(): number | undefined {
    return this.process?.pid;
  }

  async respondToPermission(requestId: JsonRpcId, decision: boolean | string) {
    const options = this.pendingPermissions.get(requestId) || [];
    this.pendingPermissions.delete(requestId);
    const option = typeof decision === 'string'
      ? options.find((candidate) => candidate.optionId === decision)
      : pickPermissionOption(options, decision);
    this.send({
      jsonrpc: '2.0',
      id: requestId,
      result: option
        ? { outcome: { outcome: 'selected', optionId: option.optionId } }
        : { outcome: { outcome: 'cancelled' } },
    });
  }

  // Reset the idle timers of all pending requests (called on any inbound data,
  // so long-running requests stay alive as long as the agent is producing output)
  private resetPendingTimers() {
    for (const [id, pending] of this.pendingRequests) {
      if (pending.idleMs <= 0) continue; // never-expiring request (session/prompt)
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          pending.reject(new Error(`Request timed out (no activity)`));
        }
      }, pending.idleMs);
    }
  }

  /** idleMs <= 0 means the request NEVER expires locally (see sendPrompt). */
  private sendRequest(method: string, params: any, idleMs: number = 120000, onSent?: (id: number) => void): Promise<any> {
    /* 收掉之后不再发请求（被顶掉的执行器不接 session/new / load） */
    if (this.disposed) return Promise.reject(new Error('Disconnected'));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;

      const timer = idleMs > 0
        ? setTimeout(() => {
            if (this.pendingRequests.has(id)) {
              this.pendingRequests.delete(id);
              reject(new Error(`Request ${method} timed out`));
            }
          }, idleMs)
        : (undefined as unknown as NodeJS.Timeout);

      this.pendingRequests.set(id, { resolve, reject, timer, idleMs });

      const request: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        params,
      };

      this.send(request);
      onSent?.(id);
    });
  }

  private sendNotification(method: string, params: any) {
    const notification: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      params,
    };
    this.send(notification);
  }

  private send(msg: any) {
    if (!this.process?.stdin?.writable) {
      throw new Error(tr('Process not connected'));
    }
    const line = JSON.stringify(msg) + '\n';
    this.process.stdin.write(line);
  }

  /**
   * 收一块 stdout（NDJSON：一行一条消息）。**只在新来的这一块里找换行**，凑齐一行才拼起来解码 ——
   * 原来每块都 `buffer += chunk` 再整段 `split('\n')`：一行 20MB（读 PDF 的工具结果是整段 base64）按 16KB 一块来，
   * 每块都把攒着的整段重扫、重拷一遍，平方级（实测 20MB 单行 16KB 一块 ≈ 5 秒、块更小更慢），主进程全程卡住。
   * 按字节攒也顺手避开了「一个汉字被拆在两块里、各自解码成乱码」。公开给测试直接喂。
   */
  feedStdout(chunk: Buffer): void {
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
      const part = chunk.subarray(start, nl);
      const line = this.pendingStdout.length
        ? Buffer.concat([...this.pendingStdout, part]).toString('utf-8')
        : part.toString('utf-8');
      this.pendingStdout = [];
      start = nl + 1;
      this.handleLine(line);
    }
    if (start < chunk.length) this.pendingStdout.push(chunk.subarray(start));
  }

  private handleLine(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      this.handleMessage(msg);
    } catch {
      // Skip non-JSON lines (e.g., log output)
    }
  }

  private handleMessage(msg: any) {
    // Any inbound data means the agent is alive - keep pending requests from timing out
    this.resetPendingTimers();

    // Response to a request we made
    if ('id' in msg && ('result' in msg || 'error' in msg)) {
      const pending = this.pendingRequests.get(msg.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(msg.id);
        /* 这个 session/prompt 结束了：同步摘掉，紧跟着流过来的输出就标成下一个在途的那个 */
        { const at = this.inflightPrompts.indexOf(msg.id); if (at >= 0) this.inflightPrompts.splice(at, 1);
          /* 最后一轮也结束了：还挂着的权限请求已经没人等（审计 2.1），`awaitingPermission` 复位 —— 不然下一轮的看门狗一直当它在等人。kiro 那条不动 */
          if (at >= 0 && !this.inflightPrompts.length && this.engine !== 'kiro') this.pendingPermissions.clear();
          /* 比这一轮的结束响应先到的下一句预测（见 handleNotification）：这一轮到这里才算结束，现在交出去 */
          if (at >= 0 && !this.inflightPrompts.length && this.heldSuggestions) {
            const suggestions = this.heldSuggestions;
            this.heldSuggestions = null;
            this.emit('prompt-suggestions', { sessionId: this.heldSuggestionsSession, suggestions });
          } }
        if ('error' in msg) {
          // Attach the JSON-RPC error.data so callers can surface WHY (kiro-cli
          // often sends a bare "Internal error" message with the real reason in
          // data, e.g. a stale session lock or bad session state).
          /* Claude Code / Codex 没登录：ACP 的 auth_required —— 换成说清是哪个工具、去哪登录的那句（原文留在 data） */
          const authMissing = this.engine !== 'kiro' && isAuthRequiredError(msg.error);
          /* kiro-cli 没登录（「Authentication required. Not logged in…」）：换成「<机器> 上的 kiro-cli 没登录」—— 渲染层据此挂「登录 kiro」卡片（kiroAuthGate.ts） */
          const kiroNotLoggedIn = this.engine === 'kiro' && isKiroNotLoggedInError(msg.error);
          const e: any = new Error(authMissing
            ? adapterAuthMessage(this.engine as Exclude<Engine, 'kiro'>)
            : kiroNotLoggedIn ? kiroNotLoggedInText(this.remote?.sshHost)
            /* 截到几 KB（hugePayload.ts）：后端可能把整段工具结果（读 PDF 的 20MB base64）原样塞进错误消息 */
            : capText(String(msg.error.message || JSON.stringify(msg.error)), ERROR_TEXT_MAX));
          if (authMissing || kiroNotLoggedIn) e.data = msg.error.data ?? msg.error.message;
          else if (msg.error.data !== undefined) e.data = msg.error.data;
          if (kiroNotLoggedIn) e.kiroNotLoggedIn = true;
          if (msg.error.code !== undefined) e.code = msg.error.code;
          pending.reject(e);
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Notification from agent
    if ('method' in msg && !('id' in msg)) {
      this.handleNotification(msg);
      return;
    }

    // Request from agent (e.g., session/request_permission)
    if ('method' in msg && 'id' in msg) {
      this.handleAgentRequest(msg);
      return;
    }
  }

  private handleNotification(msg: any) {
    const { method, params } = msg;

    /*
      **代理自己收回了提问**：`elicitation/complete`（按 elicitationId）、`$/cancel_request`（ACP SDK 取消一个请求，
      Codex 的 autoResolutionMs 到点就这样撤）。都不再回答它，卡片关掉。
    */
    if (method === 'elicitation/complete' || method === '$/cancel_request') {
      for (const [id, info] of [...this.pendingElicitations]) {
        const hit = method === '$/cancel_request'
          ? params?.requestId === id
          : !!info.elicitationId && params?.elicitationId === info.elicitationId;
        if (!hit) continue;
        this.pendingElicitations.delete(id);
        this.emit('elicitation-closed', { requestId: id, reason: 'withdrawn' });
      }
      return;
    }

    // Mid-turn steer lifecycle rides on `session/update` (kiro-cli v2.9) or
    // `_kiro.dev/session/update` (v2.7); the `update.sessionUpdate` discriminant
    // distinguishes it from ordinary updates / subagent activity. Normalize BOTH
    // the old/new event names AND the old/new payload fields (v2.7 `message` on
    // queued / `content` on consumed; v2.9 `content` for both; `content` may be a
    // bare string OR a { text } object) into one stable renderer shape so the
    // renderer handles a single { sessionUpdate: 'steer_queued'|'steer_consumed'
    // |'steer_cleared', text } set of names.
    if (method === 'session/update' || method === '_kiro.dev/session/update') {
      const update = params?.update;
      const disc = update?.sessionUpdate;
      if (disc && STEER_DISCRIMINANTS.has(disc)) {
        const kind = (disc === 'steering_queued' || disc === 'AgentExecutionUserMessageQueued')
          ? 'steer_queued'
          : (disc === 'steering_consumed' || disc === 'AgentExecutionSteeringInjected')
          ? 'steer_consumed'
          : 'steer_cleared';
        const rawContent = update.content ?? update.message;
        const text = typeof rawContent === 'string' ? rawContent : (rawContent?.text || '');
        this.emit('update', this.tagPrompt({ sessionId: params?.sessionId, update: { sessionUpdate: kind, text } }));
        return;
      }
    }

    if (method === 'session/update') {
      /*
        **下一句预测**（Claude Code，`_meta.promptSuggestions`，见 promptSuggestions.ts）：单独一个事件，不进这一轮的输出。
        空列表（清掉）随时都认，也丢掉压着的那条。
        有内容的、但 session/prompt 还在途：它可能比这一轮的结束响应先到（旁听在 CLI 的输出上，比适配器写结束响应早一步），
        **先压着，等最后一个在途的 prompt 结束时再交出去**（见上面处理响应那段）。过时的（新一轮已经发给 CLI 之后才到的
        上一轮预测）在旁听那一侧就丢了（claudeSuggestionTap.ts），这里不必再按 busy 判 —— 按 busy 判会把同一块数据里
        紧跟在结束响应后面的有效预测误丢（那时主进程的收尾还没把 busy 清掉）。
      */
      const suggested = promptSuggestionsFromUpdate(params?.update);
      if (suggested) {
        if (suggested.length && this.promptInFlight) {
          this.heldSuggestions = suggested;
          this.heldSuggestionsSession = params?.sessionId;
          return;
        }
        this.heldSuggestions = null;
        this.emit('prompt-suggestions', { sessionId: params?.sessionId, suggestions: suggested });
        return;
      }
      /*
        **适配器自己改了配置**（Claude 批准 ExitPlanMode 后离开 plan 模式、`/model` 换模型…）：ACP 用
        `config_option_update`（整份清单）/ `current_mode_update`（只报模式）通知。原来没人接，下拉一直停在旧值。
        记下来再发 `config-options`，index.ts 把下拉重推给界面。kiro 不发这两种。
      */
      const cu = params?.update;
      if (cu?.sessionUpdate === 'config_option_update' && Array.isArray(cu.configOptions)) {
        this.noteConfigOptions(cu.configOptions);
        this.emit('config-options');
      } else if (cu?.sessionUpdate === 'current_mode_update' && typeof cu.currentModeId === 'string') {
        const mode = this.findOption('mode');
        if (mode) {
          this.configOptions = this.configOptions.map((o) => (o === mode ? { ...o, currentValue: cu.currentModeId } : o));
          this.emit('config-options');
        }
      }
      /* 权限请求只带 toolCallId / title；写文件闸要的 kind / rawInput 在这里（只有远程会话接了闸才记） */
      const su = params?.update?.sessionUpdate;
      /* 超长的工具结果先截掉再往下交（index.ts 按会话接上 `toolUpdateFilter`，见 hugePayload.ts）—— 写文件闸要的 kind / rawInput 不受影响 */
      const p = (su === 'tool_call' || su === 'tool_call_update') && this.toolUpdateFilter ? this.toolUpdateFilter(params) : params;
      if (this.remoteWriteGuard && (su === 'tool_call' || su === 'tool_call_update')) this.toolLedger.remember(p.update);
      this.emit('update', this.tagPrompt(p || {}));
    } else if (method.startsWith('_kiro.dev/')) {
      // Kiro-specific notifications (mcp init, commands, etc.)
      this.emit('update', { 
        sessionId: params?.sessionId, 
        update: { sessionUpdate: '_kiro_internal', method, ...params }
      });
    } else {
      this.emit('update', { method, params });
    }
  }

  /** 提示里怎么叫这个执行器：kiro 说 kiro-cli，另外两家说引擎名 */
  private get cliName(): string {
    return this.engine === 'kiro' ? 'kiro-cli' : ENGINE_LABEL[this.engine];
  }

  private handleAgentRequest(msg: any) {
    const { method, id, params } = msg;
    
    if (method === 'session/request_permission') {
      const options: Array<{ optionId: string; kind?: string }> = params?.options || [];
      /*
        **远程会话：远端自带的写文件工具写到缓存以外 → 拒** ——「用户需要的文件一律落在本机」。
        排在自动批准 / 问人**之前**：两种模式都不该把交付文件放到那台机器上。判据在 `remoteWriteGuard.ts`
        （由 index.ts 按会话接上），拒掉之后说一声（`remote-write-blocked`），模型按提示词改用 `local_write`。
      */
      const guard = this.remoteWriteGuard?.(this.toolLedger.join(params?.toolCall ?? params));
      if (guard?.block) {
        const reject = pickPermissionOption(options, false);
        this.send({
          jsonrpc: '2.0',
          id,
          result: reject
            ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        });
        this.emit('remote-write-blocked', { sessionId: params?.sessionId, paths: guard.paths, title: params?.toolCall?.title });
        return;
      }
      if (this.permissionMode === 'auto-approve') {
        const allow = pickPermissionOption(options, true);
        this.send({
          jsonrpc: '2.0',
          id,
          result: allow
            ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        });
        return;
      }

      this.pendingPermissions.set(id, options);
      this.emit('update', this.tagPrompt({
        sessionId: params?.sessionId,
        update: {
          sessionUpdate: 'permission_request',
          requestId: id,
          ...params,
        },
      }));
    } else if (method === 'elicitation/create') {
      this.handleElicitationRequest(id, params);
    } else {
      /*
        **代用户回答之前必须先说出来**。

        这里原来一句注释 `Auto-approve unknown requests` 就把任何不认识的请求回成 `{}`。
        向客户端要答案的只有 `session/request_permission` 和 `elicitation/create`（上面两段）；kiro-cli 里
        `session/request_user_input` / `ask` / `choice` 一个都没有，所以这条分支现在走不到。

        但它是个**静默**的兜底：kiro-cli 哪天加了一种"问用户"的请求，KiroLex 会替用户答一个
        空对象，而用户、日志、界面三处都看不到发生过这件事 —— 那一轮就是按一个没人给过的
        答案继续跑的。

        仍然回 `{}`（不回会让那一轮挂住等超时，那更糟），但走 `error` 这条已有的通道说出来：
        它既进日志、也发到界面（见 index.ts 的 `client.on('error')`）。出现一次就该按
        真正的语义去处理它，而不是继续猜。
      */
      this.emit('error', {
        type: 'unknown-request',
        /* 写法按 docs/notices-glossary.md：主句说发生了什么 + 要你做什么，后果放「详情」；引擎名按这条会话的引擎说（审计 2.5） */
        message: trConcat(
          tr('⚠️ {engine} sent a request KiroLex does not know (`{method}`) and got an empty answer; please report this to KiroLex.', { engine: this.cliName, method }),
          NOTE_DETAIL_SEP,
          tr('If it was asking you something, this turn went on with an answer nobody gave.')),
        method,
        params,
      });
      this.send({ jsonrpc: '2.0', id, result: {} });
    }
  }

  /**
   * **模型向用户提问**（ACP `elicitation/create`，form 模式）。只声明了 form（见 initialize）：别的模式（url）回 cancel
   * 并说一声，不替用户打开任何链接。form 的交给 index.ts（`elicitation` 事件）画成提问卡片，回答走
   * `respondToElicitation`；停止 / 断开 / 超时都会回 cancel，这一轮不会一直挂着。
   *
   * kiro-cli（2.13.0 核实）：二进制里带着 ACP 的 elicitation 类型定义（sacp 11 的 ClientCapabilities.elicitation），
   * 但没有任何"问用户"的工具，它自己的终端界面也没实现 createElicitation —— 实际上不会发这个请求。
   * 所以 kiro 照样保留 `choiceChips.ts` 的猜测做法；它哪天真发了，走的就是这同一张卡片。
   */
  private handleElicitationRequest(id: JsonRpcId, params: any) {
    if (params?.mode !== undefined && params?.mode !== 'form') {
      this.emit('error', {
        type: 'unsupported-elicitation',
        message: tr('{engine} asked for input in a way KiroLex does not support (`{mode}`); it was cancelled.', { engine: this.cliName, mode: String(params?.mode) }),
        method: 'elicitation/create',
        params,
      });
      this.send({ jsonrpc: '2.0', id, result: { action: 'cancel' } });
      return;
    }
    this.pendingElicitations.set(id, {
      elicitationId: typeof params?.elicitationId === 'string' ? params.elicitationId : undefined,
    });
    this.emit('elicitation', { requestId: id, params });
  }

  private rejectAllPending(error: Error) {
    for (const [, { reject, timer }] of this.pendingRequests) {
      clearTimeout(timer);
      reject(error);
    }
    this.pendingRequests.clear();
    this.pendingPermissions.clear();
    this.inflightPrompts = [];
    this.heldSuggestions = null;
    /* 进程没了：挂着的提问没法再回答了，卡片记成「已取消」 */
    for (const id of [...this.pendingElicitations.keys()]) {
      this.pendingElicitations.delete(id);
      this.emit('elicitation-closed', { requestId: id, reason: 'cancelled' });
    }
  }
}

function pickPermissionOption(
  options: Array<{ optionId: string; kind?: string }>,
  granted: boolean,
): { optionId: string; kind?: string } | undefined {
  if (granted) {
    return options.find((option) => option.kind === 'allow_once')
      || options.find((option) => option.kind === 'allow_always')
      || options.find((option) => option.kind?.startsWith('allow'))
      || options[0];
  }
  return options.find((option) => option.kind === 'reject_once')
    || options.find((option) => option.kind === 'reject_always')
    || options.find((option) => option.kind?.startsWith('reject'));
}

/** POSIX single-quote a value so it is safe to embed in a remote shell command. */
/** Single-quote a value for a POSIX shell. Exported because the verifier runner
 *  (loopVerify.ts) has to quote a remote command line the same way this file does —
 *  two independent quoting rules for the same SSH invocation is how a verifier ends
 *  up running something subtly different from the agent's own command. */
export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Build the command string run on the remote host by SSH. It launches
 * `kiro-cli acp` under a login shell (`bash -lc`) so the remote PATH picks up
 * kiro-cli's default install dir (~/.local/bin). The session working directory
 * is supplied later via ACP `session/new` cwd, so no `cd` is needed here.
 */
/**
 * 远端要跑的那条命令。
 *
 * **先把 PID 报出来再 exec** ——「Session is active in another process (PID 1272360)」。
 * 实测那台 EC2 上堆了 **85 个**孤儿 kiro-cli（最老的跑了 2 天 23 小时）：ssh 这边死掉之后，
 * 远端那个进程**不会**跟着退（没有 PTY，它也不在读到 EOF 时退出），于是它一直占着那条
 * kiro-cli 会话的锁。下一次 attach / 换模型就撞上"会话在另一个进程里"，然后表现成
 * 一连串 `Session not connected` —— 看起来就是"这条会话串了/坏了"。
 *
 * `$$` 是那个 bash 的 PID，而 `exec` 之后 kiro-cli **就是同一个 PID**，所以这一行报出来的
 * 就是要杀的那个。走 stderr：stdout 是 ACP 的协议流，掺一个字节进去就毁了它。
 */
/** 远端起 Claude Code / Codex 的 ACP 适配器：和 kiro 那条一样先报 PID（`remoteKillTree` 靠它收尸）。 */
export function buildRemoteAdapterCommand(bin: string, launch?: AdapterVerdict, tag?: string): string {
  /* 带上会话标记：整棵进程树都继承它，远端清扫靠它认出崩溃 / 断网留下的适配器（`adapterSweepScript`） */
  const mark = tag && /^[\w.-]+$/.test(tag) ? `export ${ADAPTER_TAG_ENV}=${tag}; ` : '';
  /* Claude Code：能带上下一句预测的旁听就带上（`claudeSuggestionTap.ts`），带不上照旧 exec。安装后的验证起的也是这同一条 */
  const exec = bin === REMOTE_ADAPTER_BIN.claude ? remoteClaudeTapExecLine(bin, launch, adapterExecLine(bin, launch), mark) : `${mark}${adapterExecLine(bin, launch)}`;
  return `bash -lc ${shellQuote(`echo "${REMOTE_PID_MARKER} $$" >&2; ${exec}`)}`;
}

function buildRemoteKiroCommand(model: string, kiroAgent: string | undefined, bin: string): string {
  /* `bin` 是**必填**的：调用点（`connect`）在它为空时就已经拒绝启动了（`remoteKiroBin`）。
     这里留一个 `|| 'kiro-cli'` 兜底等于在代码里留一句"我们会猜"，而那正是要去掉的行为。 */
  let cli = `${shellQuote(bin)} acp --model ${shellQuote(model)}`;
  if (kiroAgent) cli += ` --agent ${shellQuote(kiroAgent)}`;
  return `bash -lc ${shellQuote(`echo "${REMOTE_PID_MARKER} $$" >&2; exec ${cli}`)}`;
}

/**
 * **杀掉那条执行器的整棵树，不是只杀报上来的那个 PID** ——
 * 「❌ Error invoking remote method 'acp:switch-model': Error: Session not connected」。
 *
 * 远端的进程结构是两层：
 *
 * ```
 * kiro-cli （就是 `buildRemoteKiroCommand` 报出来的那个 $$）
 *   └── kiro-cli-chat   ← 真正握着那条 kiro-cli 会话锁的是**它**
 * ```
 *
 * 只杀父进程的后果不是"少收一个进程"：`kiro-cli-chat` 被 reparent 到 1 之后**继续活着**，
 * 锁还在它手上。于是紧接着那次 `session/load` 撞上"会话在另一个进程里"，
 * 而 ACP 上只报一句 `Internal error` —— 换模型那条路是"杀旧的 → 起新的 → 新的 load 失败 →
 * 回滚也 load 失败"，最后这条会话一个执行器都没有，之后每次换模型都报 `Session not connected`。
 *
 * 实测：用户连着试了三次换模型，远端就多了三个 PPID==1 的 `kiro-cli-chat`
 * （etime 5:32 / 2:50 / 2:40），而 12 个正常进程之外恰好多出这些。这也是把那台 EC2
 * 压到 CPU 100% 的同一个泄漏 —— 只不过开机那一遍孤儿清理会收掉，所以之前只在**运行中**表现出来。
 *
 * 为什么不用进程组（`kill -- -<pgid>`）：sshd 起这条命令时不保证给它一个独立的进程组，
 * 打偏的话会连着这条连接上别的东西一起杀。所以这里**显式地**先收子进程再收父进程，
 * 范围是确定的。`|| true` 让每一步都不至于因为"它已经自己走了"而让整句失败。
 */
export function remoteKillTree(pid: number): string {
  /* 两层就够：实测树深就是 2（kiro-cli → kiro-cli-chat）。多写一层是为了"孙子"那种情况，
     代价只是一句 pgrep —— 而漏掉一层的代价是又一个握着锁的孤儿。 */
  return [
    `for g in $(pgrep -P ${pid} 2>/dev/null); do`,
    `  for gg in $(pgrep -P $g 2>/dev/null); do kill -TERM $gg 2>/dev/null || true; done;`,
    `  kill -TERM $g 2>/dev/null || true;`,
    `done;`,
    `kill -TERM ${pid} 2>/dev/null || true`,
  ].join(' ');
}

/**
 * 适配器异常退出时 stderr 的最后几行（去掉远端自报 PID 那行），拼在 `Process exited with code N` 后面。
 * 不带的话「适配器崩了 / 远端没 node / 版本不对」在界面上都只是同一句退出码，分不清。
 */
export function adapterExitDetail(lastStderr: string): string {
  const lines = String(lastStderr || '').split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !l.startsWith(REMOTE_PID_MARKER));
  const tail = lines.slice(-3).join('\n').slice(-400);
  return tail ? `\n${tail}` : '';
}

/** 远端 kiro-cli 自报 PID 用的前缀（stderr 上的一行）。 */
export const REMOTE_PID_MARKER = 'KIROLEX_REMOTE_PID';

/** 从 stderr 里认出那一行。认不出返回 undefined —— 杀不掉比杀错好。 */
export function parseRemotePid(chunk: string): number | undefined {
  const m = new RegExp(`${REMOTE_PID_MARKER}\\s+(\\d+)`).exec(String(chunk || ''));
  const pid = m ? Number(m[1]) : NaN;
  return Number.isFinite(pid) && pid > 1 ? pid : undefined;
}

/**
 * Assemble `ssh` arguments for a remote target. BatchMode avoids interactive
 * password prompts (key-only auth), ConnectTimeout fails fast on an unreachable
 * host (instead of the ~75s+ default TCP timeout, which would otherwise stall
 * the connect until initialize's idle timeout fires), keepalives detect dead
 * links after connect, and accept-new avoids a first-connect host-key prompt
 * while still pinning the key thereafter. Values originate from the user's local
 * trusted config; the remote command is passed as a single argument.
 *
 * EXPORTED and shared with the loop verifier: a verification command must run on
 * the same host as the agent it is checking. A verifier that runs on this Mac while
 * the agent edits files on an EC2 box is inspecting an unrelated filesystem, and
 * such a loop reports green forever. Sharing this function keeps the "is it remote"
 * decision identical to the one `AcpClient.connect()` makes.
 */
/**
 * **这台机器有没有一条能复用的连接** ——「重复利用」。
 *
 * 由 `sshMux` 注入，而且**只在它刚探活过**的时候返回 socket（见那边的 `liveSocketFor`）。
 * 返回 `undefined` 时这里照原样建一条新连接 —— 那些在 mux 建立**之前**就要跑的路径
 * （preflight、自动检测）本来就得自己连。
 */
let muxSocketResolver: ((remote: RemoteTarget) => string | undefined) | undefined;
export function setMuxSocketResolver(fn?: (remote: RemoteTarget) => string | undefined): void {
  muxSocketResolver = fn;
}

/**
 * **Windows 上 SSM 机器的共享隧道**（`ssmTunnel.ts` `SsmTunnels.liveFor`）：同步给出能直连的本机端口，没有就 undefined。
 * `prepare`：起 ssh 之前先等隧道就绪 + 推好公钥（`SsmTunnels.ensure`；钩子放在 sshProxy.ts `prepareSshFor`，hostOps / loopVerify 也用它）。
 * 两个都由主进程注入；不注入（Mac / Linux、开关关了）时这里一个字节都不变。
 */
let ssmTunnelResolver: ((remote: RemoteTarget) => { host: string; port: number } | undefined) | undefined;
export function setSsmTunnelResolver(fn?: (remote: RemoteTarget) => { host: string; port: number } | undefined, prepare?: (remote: RemoteTarget) => Promise<unknown>): void {
  ssmTunnelResolver = fn;
  setSshPrepareHook(prepare);
}

/**
 * **复用连接 session 满了怎么办** —— 由主进程注入（它手上有 `sshMux` 和机器名）。
 *
 * `final = false`：把那条连接标成满的、试着再开一条主连接；`retry: true` 就在新连接上重起一次。
 * `final = true`（重试也满了）：只要那句人话（并写日志）。没注入时直接给人话、不重试。
 */
export type MuxSessionsFullHandler = (remote: RemoteTarget, failedSocket: string | undefined, final: boolean) => Promise<{ retry: boolean; message: string }>;
let muxSessionsFullHandler: MuxSessionsFullHandler | undefined;
export function setMuxSessionsFullHandler(fn?: MuxSessionsFullHandler): void {
  muxSessionsFullHandler = fn;
}

export function buildSshArgs(
  remote: RemoteTarget,
  remoteCommand: string,
  /**
   * 反向隧道：远端的 `127.0.0.1:remotePort` 通到你 Mac 上的 `127.0.0.1:localPort`
   * —— 本地工具通道就走它（`localMcp.ts`）。
   *
   * `ExitOnForwardFailure=yes` 是**故意**的：端口占用时宁可连不上，也不要起一个
   * "看起来好了、其实没有本地工具"的执行器 —— 那种降级是静默的，而模型会把
   * "工具调不通"解释成"这个文件不存在"。
   *
   * 走复用连接时**不传这个**：隧道归 master（`sshMux.ts`），一台机器一条，
   * 所有会话共用那一个远端端口、各自用自己的 token。
   */
  forward?: { remotePort: number; localPort: number },
): string[] {
  /*
    **能复用就复用** ——「你应该加的是垃圾清理和重复利用」。

    ssh 原生支持在一条连接上开多个 channel。复用之后 N 条会话只做**一次**握手：
    不再占 `MaxStartups` 的槽（默认 10:30:100），而那个槽位耗尽正是那台 EC2
    `Connection timed out during banner exchange` 的直接成因 —— 开机时 20 条会话
    ×最多 3 次重试 = 60 次并发握手。
  */
  assertSafeSshHost(remote.sshHost);
  const socket = muxSocketResolver?.(remote);
  if (socket) {
    return [
      '-o', batchModeFor(remote),
      /*
        `ControlMaster=no` 是关键：不加的话这条 ssh 会在 master 不在时**自己变成 master**，
        而它是带命令的 —— 命令一结束连接就没了，于是隧道被一条会话的退出带走，
        别的会话"突然读不到文件了"。宁可直接失败：那时候该做的是把 master 拉起来。
      */
      '-o', 'ControlMaster=no',
      '-o', `ControlPath=${socket}`,
      /* `-i` / `-p` / `-R` 都是**建连接**时才有意义的，走已有连接时全都不带 */
      remote.sshHost, remoteCommand,
    ];
  }
  const args: string[] = [
    '-o', batchModeFor(remote),
    '-o', `ConnectTimeout=${connectTimeoutFor(remote)}`,
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'StrictHostKeyChecking=accept-new',
  ];
  /* 密码错了就失败，不要在后台反复问（askpass 每次都给同一个答案，问三次也是白问） */
  if (hasPassword(remote)) args.push('-o', 'NumberOfPasswordPrompts=1');
  if (forward) {
    args.push('-o', 'ExitOnForwardFailure=yes');
    args.push('-R', `127.0.0.1:${forward.remotePort}:127.0.0.1:${forward.localPort}`);
  }
  /* SSM 默认是临时私钥 + IdentitiesOnly（sshProxy.ts `identityArgs`）；其余照旧 `-i identityFile` */
  args.push(...identityArgs(remote));
  /*
    **Windows 上的 SSM 共享隧道**（`ssmTunnel.ts`）：这台机器已经有一条就绪的本机端口转发、推送也新鲜时，
    直连 `127.0.0.1:<端口>`，不带 SSM ProxyCommand。`HostKeyAlias=<实例 ID>`：所有机器都叫 127.0.0.1，
    不设的话 known_hosts 里会互相打架（accept-new 照旧）。没有就照旧走下面每会话一条 ProxyCommand。
  */
  const tunnel = isSsm(remote) ? ssmTunnelResolver?.(remote) : undefined;
  if (tunnel) {
    args.push('-p', String(tunnel.port), '-o', `HostKeyAlias=${remote.ssmInstanceId}`);
    args.push(`${ssmOsUser(remote)}@${tunnel.host}`, remoteCommand);
    return args;
  }
  if (remote.sshPort && remote.sshPort !== 22) args.push('-p', String(remote.sshPort));
  /*
    跳板要在**建连接**的这一路上（复用路径上面已经 return 了 —— 走已有连接时那一跳早就跳过了）。
    SSM 模式的 ProxyCommand 也在这里（同一个分支点，见 sshProxy.ts `transportArgs`）。
  */
  args.push(...transportArgs(remote));
  args.push(remote.sshHost, remoteCommand);
  return args;
}
