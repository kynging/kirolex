/**
 * **把你这台机器的文件和命令，做成远端能调的 MCP 工具** ——「要不把镜像去掉，我们尝试一下给远程
 * 配一些能调用本地 MCP 的能力？」
 *
 * ## 为什么这条路成立
 *
 * 远端的 kiro-cli 不用 ACP 的客户端 fs 能力（实测 0 回调），所以"让它读你的文件"过去只有镜像一条路。
 * 但它**认 HTTP 的 MCP server**（`kiro-cli mcp add --url`）—— 而 MCP 是它自己会去调的东西。
 * 于是：
 *
 * ```
 * 你的 Mac：这个模块，只听 127.0.0.1 的一个随机端口
 *           ssh -R <远端端口>:127.0.0.1:<本地端口>   ← 执行器本来就是 ssh 起的
 * 远端：    agent JSON 里一条 { type: "http", url: "http://127.0.0.1:<远端端口>/mcp/<token>" }
 * ```
 *
 * 远端不需要装任何东西，文件也不用搬。
 *
 * ## 184 毫秒决定了工具的粒度
 *
 * 实测到那台东京机器的 RTT 是 **184 ms**。所以工具**必须粗**：`local_read` 一次收多个路径、
 * `grep`/`glob`/`git` 都在**你机器上**跑完只回结果。做成"一次一个文件"的话，一轮 50 次读
 * 就是 9 秒纯延迟 —— 那就比镜像（一次 5–21 秒、之后全程本地速度）更慢了。
 *
 * ## 边界：说实话，不做安全剧场
 *
 * 工具面里有 `local_bash`（你要的），所以**这条通道等于那台远端机器在你 Mac 上有一个 shell**。
 * 既然如此，再给读写加路径牢笼就是自欺 —— 能跑 bash 就能 `cat` 任何东西。真正起作用的是这三条：
 *   · **只听 loopback**，而且只能顺着**那条 ssh** 的反向隧道进来；
 *   · **URL 里带 token**（`mcp add` 没有 `--headers`，所以 token 只能放路径）——
 *     EC2 上任何有 shell 的东西都能敲 `127.0.0.1:<端口>`，token 是那一层的锁；
 *     token 一条会话一个，会话结束即失效；
 *   · **每一次调用都留痕**：写文件和跑命令还会在会话状态行上说出来。看得见比拦得住更重要 ——
 *     拦得住的清单总能被绕过，而看不见的操作你连事后都查不出来。
 *
 * 另外 `cwd` 一律是这条会话的工作目录（不是 KiroLex 的进程目录）：相对路径的含义必须和
 * "它以为自己在哪" 一致，否则它写出来的文件会散落在你想不到的地方。
 */

import { execFile, spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { tr } from './uiText.ts';
import { browserToolDefs, isBrowserTool } from './localBrowser.ts';
import { isWakeTool, wakeToolDefs } from './wakeTools.ts';
import { isSessionTool, sessionToolDefs } from './sessionCalls.ts';
import { isOutputsTool, outputsToolDefs } from './sessionOutputs.ts';
import { CMD_UTF8_VAR, cmdUtf8Args, decodeLocalOutput, powershellArgs } from './winShell.ts';
import { taskkillTree } from './procTree.ts';
import { commandMissingReason, resolveCommand } from './commandResolve.ts';
import { capToolOutput, countLines, sliceLines, utf8Head } from './toolOutputCap.ts';
import { TOOL_OUTPUT_DEFAULT_KB, toolOutputSplit } from './toolOutputLimits.ts';

/** MCP 协议版本：跟 kiro-cli 报的那个对齐（它不认就会在 initialize 上直接失败）。 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

/**
 * 单个文件读取上限 —— 再大就不该整份塞进上下文。
 *
 * **合计上限（`MAX_READ_TOTAL_BYTES`）必须小于 `HARD_OUTPUT_BYTES`**：单测里踩到的一个真问题 —— 上限设成 256 KB 而总输出上限
 * 128 KB 时，"只读了前 N 字节"那句说明自己被总输出的截断切掉了，于是模型拿到的是
 * **一份看起来完整的半个文件**，而它会照着残缺内容改代码。
 */
export const MAX_READ_BYTES = 64 * 1024;
/**
 * `local_read` 一次调用多个文件的**合计**上限 —— 原来一次读 10 个文件就能塞 640KB 进上下文。
 * 超出的文件不读，只说「未读：超过本次合计上限，单独再读」和文件大小。
 */
export const MAX_READ_TOTAL_BYTES = 96 * 1024;
/**
 * `local_bash` / `local_grep` / `local_glob` / `local_git` / 「过一会儿再看」那组工具交给模型的输出**默认**上限（设置里可调 16–128KB，
 * 见 `LocalMcpDeps.outputCapBytes`、`toolOutputLimits.ts`）。超了留开头 1/3 + 结尾 2/3，完整输出落盘（`toolOutputCap.ts`）。
 * 一轮 $64.86 的那条会话就是连着二十几次 local_* 调用、每次最多 128KB。
 */
export const MAX_OUTPUT_BYTES = TOOL_OUTPUT_DEFAULT_KB * 1024;
/**
 * 兜底的硬上限（浏览器 / 会话互调这些自己有上限的工具，和 `local_read` 的合计 96KB）。
 * 已经按头 + 尾截过的结果（`callTool` 里的 `capped`）**不再**过它 —— 再从开头截一刀会把结尾切掉。
 */
export const HARD_OUTPUT_BYTES = 128 * 1024;
/** `local_bash` 的默认超时。它跑在你机器上，卡住的是这一轮。 */
export const BASH_TIMEOUT_MS = 120_000;

export interface LocalMcpSession {
  sessionId: string;
  /** 主目录 —— 相对路径和 `local_bash` 的 cwd 以它为准。 */
  workdir: string;
  /**
   * **这条会话能动的所有目录**（含 `workdir`，它排第一）——「会话目录应该可以设置多个」。
   *
   * 只影响 `local_glob` / `local_grep` 不指定 `dir` 时搜哪儿：搜**全部**，而不是只搜主目录。
   * 一个目录的时候这件事看不出来；多目录之后"在我的项目里找 X"会静默漏掉后面几棵树 ——
   * 而"搜了没搜到"和"根本没搜那儿"在回复里长得一模一样。
   *
   * 不填 / 空数组等于 `[workdir]`。这**不是**权限边界（绝对路径照样能读，见文件头「边界」）。
   */
  dirs?: string[];
  /**
   * **本地会话**挂这条通道只为了 `local_browser_*` 和「过一会儿再看」那组工具（`wakeTools.ts`）：它们自己就在本机，有原生的读写和 shell，
   * 再给一套 `local_read` / `local_bash` 只会让模型在两套工具之间犹豫。所以只列、只认浏览器那几个。
   */
  browserOnly?: boolean;
}

/* ------------------------------------------- Windows：没有 find / grep 时自己走 */

/** 走目录树时一律跳过的那些 —— 和 `find` 那条命令里的 `-not -path` 对齐。 */
const SKIP_DIRS = new Set(['node_modules', '.git']);

/** 一次遍历最多看多少个文件。没有上限的话一棵大树能把主进程卡住几十秒。 */
export const NATIVE_WALK_LIMIT = 20_000;

/** 递归列文件（相对/绝对都行，返回绝对路径）。 */
export function walkFiles(roots: string[], limit = NATIVE_WALK_LIMIT): string[] {
  const out: string[] = [];
  const stack = [...roots];
  while (stack.length && out.length < limit) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        stack.push(path.join(dir, e.name));
      } else if (e.isFile()) {
        out.push(path.join(dir, e.name));
        if (out.length >= limit) break;
      }
    }
  }
  return out;
}

/**
 * 把 `*.ts` 这种 glob 变成一个正则（也支持带目录的，例如 `src` 下所有 `.ts`）。
 *
 * 这段说明刻意不写出那个双星加斜杠的形状 —— 它里面的 `*` 加 `/` 会把块注释**提前关掉**
 * （这个文件里 `local_glob` 那儿已经因为同一件事栽过一次）。
 *
 * 只支持 `*` 和 `**`（那是这个工具面里实际会用到的）。`*` 不跨分隔符、`**` 跨 ——
 * 和 `find -path` 那条命令的行为对齐。分隔符两种都认：Windows 上路径是 `\`,
 * 而模型写出来的 pattern 几乎总是 `/`。
 */
export function globToRegExp(pattern: string): RegExp {
  const esc = (t: string): string => t.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  /** 分隔符：两种都认（Windows 上路径是反斜杠，而 pattern 几乎总是正斜杠）。 */
  const SEP = '[\\\\/]';
  const isSep = (c?: string): boolean => c === '/' || c === '\\';
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    /*
      **`/**\/` 当成一个整体：零个或多个目录** —— 实测错过一次。
      分开处理（分隔符 → 双星 → 分隔符）会让前后那两个分隔符都变成必需的，于是
      `src` + 双星 + `/*.ts` 只命中 `src/sub/a.ts`，**漏掉 `src/a.ts`** ——
      而 glob 的通例是"零个或多个"。表现是"明明有这个文件，搜不到"，
      那是这个工具最不该有的失败。
    */
    if (isSep(c) && pattern[i + 1] === '*' && pattern[i + 2] === '*' && isSep(pattern[i + 3])) {
      out += `${SEP}(?:.*${SEP})?`;
      i += 3;
      continue;
    }
    if (c === '*' && pattern[i + 1] === '*') { out += '.*'; i += 1; continue; }
    if (c === '*') { out += `[^\\\\/]*`; continue; }
    if (c === '?') { out += `[^\\\\/]`; continue; }
    if (isSep(c)) { out += SEP; continue; }
    out += esc(c);
  }
  // 不带分隔符的 pattern 只匹配文件名（`*.ts`）；带分隔符的匹配路径尾部
  return new RegExp(`${/[\\/]/.test(pattern) ? SEP : '^'}${out}$`);
}

/** `local_glob` 的 Windows 实现。 */
export function globNative(roots: string[], pattern: string): string[] {
  const re = globToRegExp(pattern);
  const hasSep = /[\\/]/.test(pattern);
  return walkFiles(roots).filter((f) => re.test(hasSep ? f : path.basename(f)));
}

/**
 * `local_grep` 的 Windows 兜底（ripgrep 不在时）。
 *
 * 输出格式对齐 `grep -rn`：`路径:行号:内容`。二进制文件跳过（有 NUL 就当二进制）——
 * 不跳的话一个 .png 能吐出几千行乱码，把这一轮的上下文吃光。
 */
export function grepNative(roots: string[], query: string, glob?: string, maxHits = 500): string[] {
  const re = glob ? globToRegExp(glob) : null;
  const hasSep = glob ? /[\\/]/.test(glob) : false;
  const out: string[] = [];
  for (const f of walkFiles(roots)) {
    if (re && !re.test(hasSep ? f : path.basename(f))) continue;
    let body: string;
    try {
      const buf = fs.readFileSync(f);
      if (buf.includes(0)) continue;                 // 二进制
      body = buf.toString('utf-8');
    } catch { continue; }
    const lines = body.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].includes(query)) continue;
      out.push(`${f}:${i + 1}:${lines[i]}`);
      if (out.length >= maxHits) return out;
    }
  }
  return out;
}

/** 这条会话默认搜索的那几棵树（至少一个：主目录）。 */
export function sessionRoots(session: LocalMcpSession): string[] {
  const list = (session.dirs || []).filter((d) => typeof d === 'string' && d.trim());
  return list.length ? list : [session.workdir];
}

export interface LocalMcpDeps {
  log(level: 'info' | 'warn', message: string): void;
  /** 写文件 / 跑命令要在会话里说出来（看得见比拦得住重要）。 */
  notice(sessionId: string, text: string): void;
  /** `local_write` 要往这份本机文件写这份内容（写之前调）—— 右侧预览据此认出这是 KiroLex 写的（`writeOrigin.ts`）。 */
  willWrite?(file: string, content: string): void;
  /**
   * KiroLex 自己在本机跑一条命令（`local_bash`）：执行之前 `start`、结束（正常 / 超时 / 出错都算）`end`。
   * 右侧预览据此认出这期间这条会话目录下变了的文件是模型改的（`writeOrigin.ts` 的 `OriginActivity`）——
   * 不靠引擎发来的工具标题（各家格式不一样，kiro 的那种原来就认不出）。`key` 每条命令一个。
   */
  commandRunning?(sessionId: string, phase: 'start' | 'end', run: { key: string; command: string; cwd: string }): void;
  /**
   * `local_browser_*`（接管用户已登录的浏览器，见 `localBrowser.ts`）。不给 / `enabled()` 为假 =
   * 设置里的总开关没开：工具清单里不出现，调到了也只回一句"没开"。
   */
  browser?: {
    enabled(): boolean;
    call(name: string, args: any, sessionId: string): Promise<{ text: string; isError?: boolean }>;
  };
  /**
   * 「过一会儿再看」那组工具（`schedule_*` / `bg_*` / `watch`，见 `wakeTools.ts`）。不给 = 不列、调到了说没有。
   * 本地会话和远程会话都列（`browserOnly` 也列）。
   */
  wake?: {
    call(name: string, args: any, sessionId: string, workdir: string): Promise<{ text: string; isError?: boolean }>;
  };
  /**
   * 会话之间互相调用（`sessions_list` / `session_read` / `session_send`，见 `sessionCalls.ts`）。不给 = 不列、调到了说没有。
   * 本地会话和远程会话都列（`browserOnly` 也列）；设置里关掉时照样列，调用时回一句清楚的错误。
   */
  sessions?: {
    call(name: string, args: any, sessionId: string): Promise<{ text: string; isError?: boolean }>;
  };
  /**
   * 「📦 产出」（`outputs_mark`，见 `sessionOutputs.ts`）：模型把交付物标为关键。不给 = 不列、调到了说没有。
   * 本地会话和远程会话都列（`browserOnly` 也列）。`wrote`：`local_write` 写成功之后调（远程会话写回本机的文件也算这条会话的产出）。
   */
  outputs?: {
    call(name: string, args: any, sessionId: string, workdir: string): Promise<{ text: string; isError?: boolean }>;
    wrote(sessionId: string, file: string): void;
  };
  /**
   * 一个 HTTP 转发拿到了上游的正常答复（不是 JSON-RPC error）。主进程据此把探测失败记下的「当前不可用」清掉 ——
   * 探测失败不摘代理，远端下次调用 / 重连时的 initialize 照样转过去，成功了就算恢复。
   */
  onProxyOk?(sessionId: string, name: string): void;
  /** 一个 HTTP 转发这次没转成（连不上上游 / 超时 / 鉴权失败…，`error` 是给人看的原因，密钥已抹掉）。 */
  onProxyFail?(sessionId: string, name: string, error: string): void;
  /**
   * 一个转发的 stdio MCP 状态变了：`up` = 握手 + tools/list 通过（含退出后自动拉起成功）；
   * `down` = 就绪之后进程退了（正在按退避拉起）；`failed` = 连续起不来、停止自动重启（`reason` 是最后一次的原因）。
   */
  onProxyState?(sessionId: string, name: string, state: ForwardProxyState, reason?: string): void;
  /** 转发 stdio MCP 的重试节奏（默认 `FORWARD_RETRY`；测试调小）。 */
  forwardRetry?: ForwardRetry;
  /** 转发 stdio MCP 的 stderr 怎么解（默认 `decodeLocalOutput`：Windows 上按本机代码页兜底；测试换成指定代码页）。 */
  decodeStderr?: (buf: Buffer) => string;
  /** 交给模型的工具输出上限（字节，设置里的「工具输出上限」）。不给 = `MAX_OUTPUT_BYTES`（24KB）。 */
  outputCapBytes?(): number;
  /** 截断时完整输出写到哪（会话的 files 目录，下面再建 `.kirolex-tool-output/`）。不给 = 这条会话的工作目录。 */
  outputDir?(sessionId: string): string;
  /**
   * `local_read` 读到图片时：`cap` 把文件换成给模型看的那份（主进程的 `safeImageRef`：长边 ≤ MAX_IMAGE_EDGE），
   * `log` 记一行 `[image] …`。不给 = 原样读（只有测试会这样）。
   */
  image?: {
    cap(file: string): string;
    log(message: string): void;
  };
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;
  isError?: boolean;
}

/**
 * 工具清单 —— 给模型看的描述里要写清"这是用户那台机器"。
 * `browser`：总开关开着才把 `local_browser_*` 列进去；`browserOnly`：本地会话只列那几个。
 */
export function toolDefs(opts: { browser?: boolean; browserOnly?: boolean; wake?: boolean; sessions?: boolean; outputs?: boolean; outputCapBytes?: number } = {}): Array<{ name: string; description: string; inputSchema: any }> {
  const browser = opts.browser ? browserToolDefs() : [];
  const wake = opts.wake ? wakeToolDefs() : [];
  const sessions = opts.sessions ? sessionToolDefs() : [];
  const outputs = opts.outputs ? outputsToolDefs() : [];
  if (opts.browserOnly) return [...browser, ...wake, ...sessions, ...outputs];
  return [...fileToolDefs(opts.outputCapBytes ?? MAX_OUTPUT_BYTES), ...browser, ...wake, ...sessions, ...outputs];
}

/** 工具说明里的截断规则（跟着设置里的上限走）—— 模型得知道被截了、完整的在哪、怎么去读。 */
const kb = (n: number): string => `${Math.round(n / 1024)}KB`;

function capRule(cap: number): string {
  const { head, tail } = toolOutputSplit(cap);
  return `\n**输出上限 ${kb(cap)}**：超过时只返回开头 ${kb(head)} + 结尾 ${kb(tail)}，中间换成一行「…省略 N KB，完整输出在 <路径>…」，`
    + '完整输出存在那个文件里 —— 需要中间部分时用 local_read 按 offset / limit（按行）去读，不要重跑命令。';
}

function fileToolDefs(cap: number): Array<{ name: string; description: string; inputSchema: any }> {
  return [
    {
      name: 'local_read',
      description: '读用户本机上的文件。**一次可以给多个路径**（每多一次调用就多一个往返，'
        + '所以要读三个文件就一次给三个）。相对路径相对这条会话的工作目录。'
        + `\n**上限**：单个文件最多 ${kb(MAX_READ_BYTES)}，一次调用所有文件合计最多 ${kb(MAX_READ_TOTAL_BYTES)} —— `
        + '超出合计的文件不读，只标「未读：超过本次合计上限，单独再读」和文件大小。'
        + '大文件用 offset（从第几行开始，1 起）/ limit（读几行）读一段；工具输出被截断时给的完整输出文件也这样读。',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' }, description: '文件路径，可多个' },
          offset: { type: 'number', description: '从第几行开始读（1 起，对每个路径都生效）' },
          limit: { type: 'number', description: '读几行（不给 = 读到结尾，仍受单文件上限）' },
        },
        required: ['paths'],
      },
    },
    {
      name: 'local_write',
      description: '写用户本机上的文件（会创建缺失的目录）。整份覆盖 —— 改一小块也要给完整内容。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'local_glob',
      description: '在用户本机上按通配符找文件（在本地跑完，只回结果）。例如 `src/**/*.ts`。'
        + '不给 `dir` 就搜这条会话的**全部**目录。',
      inputSchema: {
        type: 'object',
        properties: { pattern: { type: 'string' }, dir: { type: 'string', description: '起始目录；不给则搜会话的所有目录' } },
        required: ['pattern'],
      },
    },
    {
      name: 'local_grep',
      description: '在用户本机上搜内容（ripgrep，没有就退回 grep -rn）。在本地跑完，只回匹配行。'
        + '不给 `dir` 就搜这条会话的**全部**目录。' + capRule(cap),
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          dir: { type: 'string', description: '不给则搜会话的所有目录' },
          glob: { type: 'string', description: '只搜匹配这个通配符的文件' },
        },
        required: ['query'],
      },
    },
    {
      name: 'local_git',
      description: '在用户本机的仓库上跑 git（只读子命令：status/diff/log/show/branch/rev-parse/ls-files）。',
      inputSchema: {
        type: 'object',
        properties: { args: { type: 'array', items: { type: 'string' } } },
        required: ['args'],
      },
    },
    {
      name: 'local_bash',
      description: '在用户本机上跑一条 shell 命令（cwd = 这条会话的工作目录）。'
        + '构建、测试、git 提交这类事都在这里做 —— 你所在的那台远端机器上没有用户的文件。'
        /* Windows 上不是 bash：说清楚，并给一个 PowerShell 的选项 —— 免得模型为了引号把命令都写成脚本文件 */
        + (process.platform === 'win32'
          ? '\n这台是 **Windows**：默认用 cmd.exe 跑（cmd 语法，代码页已设成 UTF-8）；'
            + '要用 PowerShell 就传 shell: "powershell"（-NoProfile -NonInteractive，输出同样是 UTF-8，命令原样交给它、不用另外转义引号）。'
          : '')
        + capRule(cap),
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeoutMs: { type: 'number', description: `默认 ${BASH_TIMEOUT_MS}` },
          ...(process.platform === 'win32'
            ? { shell: { type: 'string', enum: ['cmd', 'powershell'], description: '默认 cmd（cmd.exe）；powershell = Windows PowerShell' } }
            : {}),
        },
        required: ['command'],
      },
    },
  ];
}

/** `local_git` 允许的子命令 —— 写操作走 `local_bash`（那条路是你明确要的，留痕即可）。 */
export const GIT_READONLY = ['status', 'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-files', 'blame'];

/**
 * **cmd.exe 的参数要原样给** —— Node 在 Windows 上按 MSVC 规则给参数加引号、把 `"` 转成 `\"`，
 * 而 cmd.exe 不认 `\"`：`findstr /C:"a b"` 到它手里就成了 `/C:\"a` 和 `b\"`，
 * `bash -c "..."` 报 unexpected EOF（这条会话里实测撞到）。所以整条命令包一层引号、
 * 配合 `/s`（cmd 只剥掉最外层那一对）和 `windowsVerbatimArguments` 原样交出去。
 */
export function cmdShellArgs(command: string): string[] {
  return ['/d', '/s', '/c', `"${command}"`];
}

/** `branch` 的写操作开关 —— 子命令名是只读的不等于参数也是。 */
const GIT_BRANCH_WRITES = /^(-[dDmMcCfu]|--(delete|move|copy|force|set-upstream-to|unset-upstream|edit-description|track|no-track)(=|$))/;

/**
 * 只读子命令上的**写参数**：`branch -D x` 删分支、`branch x` 建分支、`diff/log --output=f` 写任意文件、
 * `--ext-diff` / `--textconv` 跑配置里的外部程序。这些都绕过了"写操作走 local_bash 留痕"那条规矩。
 * 返回一句原因，或 null = 可以跑。
 */
export function gitArgsProblem(argv: string[]): string | null {
  const [sub, ...rest] = argv;
  if (!GIT_READONLY.includes(sub)) return `只跑只读子命令（${GIT_READONLY.join('/')}）`;
  for (const a of rest) {
    if (/^--(output|ext-diff|textconv)(=|$)/.test(a) || a === '-o') return `${a} 会写文件或跑外部程序`;
  }
  if (sub === 'branch') {
    const w = rest.find((a) => GIT_BRANCH_WRITES.test(a));
    if (w) return `branch ${w} 是写操作`;
    const listing = rest.some((a) => /^(-l|--list|-a|--all|-r|--remotes|--contains|--no-contains|--merged|--no-merged|--points-at)$/.test(a));
    if (!listing && rest.some((a) => !a.startsWith('-'))) return 'branch <名字> 会新建分支';
  }
  return null;
}

function clip(s: string, max = HARD_OUTPUT_BYTES): string {
  const b = Buffer.from(s, 'utf8');
  if (b.length <= max) return s;
  return `${utf8Head(b, max).toString('utf8')}\n…（输出被截断：共 ${b.length} 字节，上限 ${max}）`;
}

/**
 * **local_read 遇到图片返回图片** —— 原来一律 `readFileSync(f).toString('utf8')`：PNG 被当文本，
 * 模型拿到最多 64KB 乱码、看不到图，还白吃一大块上下文（远程会话的附件就是这么读的）。
 * 扩展名是 png/jpg/jpeg/gif/webp/bmp，或者文件头是 PNG / JPEG / GIF / WEBP / BMP 的，按图片交回去。
 */
const IMAGE_EXT_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
};

/**
 * 按文件头认图片。BMP 的「BM」两个字节太容易撞上文本，所以要整个文件头都对得上：
 * 保留字段（第 6–9 字节）是 0、像素数据偏移落在头之后、DIB 头长度是已知的那几种（12 / 40 / 52 / 56 / 64 / 108 / 124）。
 */
const BMP_DIB_SIZES = new Set([12, 40, 52, 56, 64, 108, 124]);

export function sniffImageMime(head: Buffer): string | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'image/jpeg';
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (head.length >= 12 && head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  if (head.length >= 18 && head[0] === 0x42 && head[1] === 0x4d && head.readUInt32LE(6) === 0
    && head.readUInt32LE(10) >= 26 && BMP_DIB_SIZES.has(head.readUInt32LE(14))) return 'image/bmp';
  return null;
}

function readHead(f: string, n = 32): Buffer {
  const fd = fs.openSync(f, 'r');
  try {
    const b = Buffer.alloc(n);
    const got = fs.readSync(fd, b, 0, n, 0);
    return b.subarray(0, got);
  } finally { fs.closeSync(fd); }
}

/** 这是图片吗：是就给 mimeType（以文件头为准，扩展名兜底）。 */
export function imageMimeOf(f: string, head: Buffer): string | null {
  return sniffImageMime(head) || IMAGE_EXT_MIME[path.extname(f).toLowerCase()] || null;
}

function text(t: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: clip(t) }], isError: isError || undefined };
}

/**
 * 跑一条命令。
 *
 * `spawnFailed` 是**单独一件事**：命令根本不存在时 `err.code` 是字符串（`ENOENT`），
 * 而原来那句 `typeof err.code === 'number' ? … : 1` 把它折成了退出码 1 ——
 * 于是 `local_grep` 把"这台机器上没装 ripgrep"读成了"没有匹配"，直接返回"（没有匹配）"
 * 而根本没去试 grep（单测里抓到的）。"没搜到"和"没法搜"必须分得开。
 */
function run(file: string, args: string[], cwd: string, timeoutMs: number, verbatim = false, env?: NodeJS.ProcessEnv, killTree = false): Promise<{ code: number | null; out: string; spawnFailed?: boolean }> {
  return new Promise((resolve) => {
    /*
      `killTree`（Windows 上的 cmd，见 `cmdUtf8Args`）：命令跑在外层 cmd 起的**内层** cmd 里，execFile 自己的超时
      只结束外层 —— 内层和命令会接着跑（审查实测）。所以超时由这里来：`taskkill /T /F` 结束整棵进程树。
      结果照旧：超时 = 退出码 1（原来 execFile 结束进程后 `err.code` 是 null，折成 1）。
    */
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    /* 按字节收、自己解：Windows 上有的程序写 UTF-8、有的写本机代码页（`decodeLocalOutput`，见 winShell.ts） */
    const child = execFile(file, args, { cwd, ...(killTree ? {} : { timeout: timeoutMs }), maxBuffer: 32 * 1024 * 1024, encoding: 'buffer', windowsVerbatimArguments: verbatim, windowsHide: true, ...(env ? { env } : {}) },
      (err: any, stdoutBuf, stderrBuf) => {
        if (timer) clearTimeout(timer);
        const stdout = stdoutBuf?.length ? decodeLocalOutput(stdoutBuf) : '';
        const stderr = stderrBuf?.length ? decodeLocalOutput(stderrBuf) : '';
        resolve({
          code: timedOut ? 1 : err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          spawnFailed: !!err && typeof err.code === 'string',
          out: `${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`,
        });
      });
    if (killTree && child.pid) {
      const pid = child.pid;
      timer = setTimeout(() => {
        timedOut = true;
        execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true }, (e) => {
          if (e) { try { child.kill(); } catch { /* 已经没了 */ } }
        });
      }, timeoutMs);
    }
  });
}

/** 把工具调用真的执行掉。`session` 决定工作目录。 */
export async function callTool(
  name: string,
  args: any,
  session: LocalMcpSession,
  deps: LocalMcpDeps,
): Promise<ToolResult> {
  const cwd = session.workdir;
  const abs = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(cwd, p));
  /* 交给模型的那份按设置截断（头 + 一行提示 + 尾），完整的落到会话 files 目录 —— 见 `toolOutputCap.ts` */
  const capped = (t: string, isError = false): ToolResult => {
    const cap = outputCap(deps);
    let dir = session.workdir;
    try { dir = deps.outputDir?.(session.sessionId) || session.workdir; } catch { /* 同上 */ }
    /* 不再过 `text()` 的 128KB 硬上限：设置成 128KB 时头 + 尾 + 提示必然超过它，再从开头截一刀就把结尾（结果 / 报错）切掉了 */
    return { content: [{ type: 'text', text: capToolOutput(t, { maxBytes: cap, dir }).text }], isError: isError || undefined };
  };
  if (isBrowserTool(name)) {
    if (!deps.browser?.enabled()) return text('local_browser 没开：请用户在 KiroLex 设置 → 开关 → 本地浏览器 里打开总开关。', true);
    const r = await deps.browser.call(name, args, session.sessionId);
    return text(r.text, !!r.isError);
  }
  if (isWakeTool(name)) {
    if (!deps.wake) return text(`没有这个工具：${name}`, true);
    const r = await deps.wake.call(name, args, session.sessionId, session.workdir);
    return capped(r.text, !!r.isError);
  }
  if (isSessionTool(name)) {
    if (!deps.sessions) return text(`没有这个工具：${name}`, true);
    const r = await deps.sessions.call(name, args, session.sessionId);
    return text(r.text, !!r.isError);
  }
  if (isOutputsTool(name)) {
    if (!deps.outputs) return text(`没有这个工具：${name}`, true);
    const r = await deps.outputs.call(name, args, session.sessionId, session.workdir);
    return text(r.text, !!r.isError);
  }
  if (session.browserOnly) return text(`没有这个工具：${name}`, true);
  switch (name) {
    case 'local_read': {
      const paths: string[] = Array.isArray(args?.paths) ? args.paths : [args?.path].filter(Boolean);
      if (!paths.length) return text('local_read 需要 paths', true);
      /* offset / limit（按行）对每个路径都生效 —— 读大文件的一段、读截断时落盘的完整输出 */
      const offset = Number(args?.offset) > 0 ? Number(args.offset) : undefined;
      const limit = Number(args?.limit) > 0 ? Number(args.limit) : undefined;
      const ranged = offset !== undefined || limit !== undefined;
      const parts: string[] = [];
      /* 图片紧跟在它那一段 `=== 路径 ===` 后面：记下是第几段，最后拼的时候插进去 */
      const images = new Map<number, { type: 'image'; data: string; mimeType: string }>();
      /* 这次调用已经交出去的字节数：合计超过 MAX_READ_TOTAL_BYTES 的文件不读（一次读 10 个文件 = 640KB 那件事） */
      let used = 0;
      for (const p of paths) {
        const f = abs(String(p));
        try {
          const st = fs.statSync(f);
          if (st.isDirectory()) { parts.push(`=== ${f} ===\n（这是一个目录，用 local_glob）`); continue; }
          const mime = imageMimeOf(f, readHead(f));
          if (mime) {
            /* 先缩到 ≤ MAX_IMAGE_EDGE（Bedrock 2000px 那条，见 index.ts 的 safeImageRef）；缩过的副本是 PNG，mimeType 按它的文件头重认 */
            let src = f;
            try { src = deps.image?.cap(f) || f; } catch { src = f; }
            const data = fs.readFileSync(src);
            const mimeType = sniffImageMime(data.subarray(0, 32)) || mime;
            parts.push(`=== ${f} ===（图片 ${mimeType}，${data.length} 字节${src !== f ? '，已缩到长边上限以内' : ''}）`);
            images.set(parts.length - 1, { type: 'image', data: data.toString('base64'), mimeType });
            deps.image?.log(`local_read returned image sessionId=${session.sessionId} file=${f}${src !== f ? ` capped=${src}` : ''} mime=${mimeType} bytes=${data.length}`);
            continue;
          }
          const raw = fs.readFileSync(f);
          /* 别的二进制（含 NUL）：说一句是什么，不吐乱码 */
          if (raw.includes(0)) { parts.push(`=== ${f} ===\n（这是二进制文件（${raw.length} 字节），local_read 只读文本）`); continue; }
          const whole = raw.toString('utf8');
          const sl = ranged ? sliceLines(whole, offset, limit) : null;
          const body = Buffer.from(sl ? sl.text : whole, 'utf8');
          const firstLine = sl ? sl.from : 1;
          const totalLines = sl ? sl.total : countLines(whole);
          /* 截断的说明放在**开头**：放结尾的话它会被总输出的截断切掉，
             而"没有说明的半个文件"比拿不到文件更危险（它会照着残缺内容改代码）。
             切在最后一个整行后面（没有换行就切在字的边界上），这样 offset 能接着读、中文不会切出半个字。 */
          let shown: Buffer = body;
          let head = sl ? `=== ${f} ===（第 ${sl.from}–${sl.to} 行，共 ${sl.total} 行）` : `=== ${f} ===`;
          if (body.length > MAX_READ_BYTES) {
            shown = utf8Head(body, MAX_READ_BYTES);
            const nl = shown.lastIndexOf(0x0a);
            if (nl > 0) shown = shown.subarray(0, nl);
            const lastLine = firstLine + countLines(shown.toString('utf8')) - 1;
            const next = nl > 0 ? `后面的部分用 offset=${lastLine + 1} 接着读` : '这一行超过单文件上限，后面的部分用 local_bash（head -c / sed）取';
            head = `=== ${f} ===（**只有前 ${shown.length} 字节**（第 ${firstLine}–${lastLine} 行），全文 ${st.size} 字节 / ${totalLines} 行 —— ${next}）`;
          }
          if (used + shown.length > MAX_READ_TOTAL_BYTES) {
            parts.push(`=== ${f} ===\n（未读：超过本次合计上限 ${kb(MAX_READ_TOTAL_BYTES)}，单独再读；文件大小 ${st.size} 字节）`);
            continue;
          }
          used += shown.length;
          parts.push(`${head}\n${shown.toString('utf8')}`);
        } catch (err: any) {
          parts.push(`=== ${f} ===\n（读不到：${err?.message || err}）`);
        }
      }
      if (!images.size) return text(parts.join('\n\n'));
      /* 有图片：文字按段拼，每张图紧跟在它那一段后面 */
      const content: ToolResult['content'] = [];
      let pend: string[] = [];
      parts.forEach((t, i) => {
        pend.push(t);
        const img = images.get(i);
        if (!img) return;
        content.push({ type: 'text', text: clip(pend.join('\n\n')) });
        content.push(img);
        pend = [];
      });
      if (pend.length) content.push({ type: 'text', text: clip(pend.join('\n\n')) });
      return { content };
    }
    case 'local_write': {
      const f = abs(String(args?.path || ''));
      if (!args?.path) return text('local_write 需要 path', true);
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        deps.willWrite?.(f, String(args?.content ?? ''));
        fs.writeFileSync(f, String(args?.content ?? ''));
      } catch (err: any) {
        return text(`写不进去：${err?.message || err}`, true);
      }
      deps.notice(session.sessionId, tr('The remote session changed `{file}` on this machine.', { file: f }));
      deps.log('info', `local_write ${f} sessionId=${session.sessionId}`);
      /* 「📦 产出」：写回本机的文件记进这条会话的 outputs.json（记不上不影响写入本身） */
      try { deps.outputs?.wrote(session.sessionId, f); } catch { /* 同上 */ }
      return text(`已写入 ${f}（${Buffer.byteLength(String(args?.content ?? ''))} 字节）`);
    }
    case 'local_glob': {
      /* 不指定目录 = 搜全部。`find` 本来就收多个起点，所以多目录仍然是**一次**调用
         —— 184ms 的往返下，"每个目录搜一次"会把粒度打回镜像那版的形状。 */
      const roots = args?.dir ? [abs(String(args.dir))] : sessionRoots(session);
      const pattern = String(args?.pattern || '*');
      // `find` 一定在；`-path` 能表达 `src/**/*.ts` 这种写法
      // （这里用行注释：`**/*` 里的 `*/` 会把块注释提前关掉 —— 那一下让 tsc 失败、dev:main 起不来）
      /*
        **Windows 上没有 `find`** ——「看一下有没有 windows 上不能跑的东西」→「都修」。
        这些工具跑在**用户那台机器**上（远端通过反向隧道调过来），所以 Windows 用户一开
        远程会话就会碰到：`local_glob` / `local_grep` / `local_bash` 全都是 ENOENT,
        而模型会把"工具报错"解释成"这个东西不存在"。
        用 Node 自己走一遍目录树，行为和那条 `find` 对齐（含 node_modules / .git 的排除）。
      */
      if (process.platform === 'win32') {
        const hits = globNative(roots, pattern);
        return capped(hits.length ? hits.join('\n') : '（没有匹配的文件）');
      }
      const spec = pattern.includes('/') ? ['-path', `*${pattern.replace(/\*\*/g, '*')}`] : ['-name', pattern];
      const r = await run('find', [...roots, '-type', 'f', ...spec, '-not', '-path', '*/node_modules/*', '-not', '-path', '*/.git/*'], cwd, 30_000);
      return capped(r.out.trim() || '（没有匹配的文件）');
    }
    case 'local_grep': {
      const roots = args?.dir ? [abs(String(args.dir))] : sessionRoots(session);
      const q = String(args?.query || '');
      if (!q) return text('local_grep 需要 query', true);
      const rg = await run('rg', ['-n', '--no-heading', ...(args?.glob ? ['-g', String(args.glob)] : []), '--', q, ...roots], cwd, 60_000);
      /* `spawnFailed` = 没装 ripgrep（不是"没搜到"）—— 那就退回 grep，见 `run` 那段 */
      if (!rg.spawnFailed && (rg.code === 0 || rg.code === 1)) return capped(rg.out.trim() || '（没有匹配）');
      /*
        ripgrep 没有时的兜底。Windows 上没有 `grep`，所以那边用 Node 自己搜 ——
        慢一些，但"慢"和"这个工具根本不工作"不是一个量级的问题。
      */
      if (process.platform === 'win32') {
        const hits = grepNative(roots, q, args?.glob ? String(args.glob) : undefined);
        return capped(hits.length ? hits.join('\n') : '（没有匹配）');
      }
      const g = await run('grep', ['-rn', '--exclude-dir=node_modules', '--exclude-dir=.git', '--', q, ...roots], cwd, 60_000);
      return capped(g.out.trim() || '（没有匹配）');
    }
    case 'local_git': {
      const argv: string[] = Array.isArray(args?.args) ? args.args.map(String) : [];
      if (!argv.length) return text('local_git 需要 args', true);
      const problem = gitArgsProblem(argv);
      if (problem) {
        return text(`local_git 拒绝：${problem}。要提交、切分支、写文件这类事用 local_bash —— `
          + '那条路会留痕。', true);
      }
      const r = await run('git', argv, cwd, 60_000);
      return capped(r.out.trim() || '（没有输出）');
    }
    case 'local_bash': {
      const command = String(args?.command || '');
      if (!command) return text('local_bash 需要 command', true);
      const timeoutMs = Number(args?.timeoutMs) > 0 ? Number(args.timeoutMs) : BASH_TIMEOUT_MS;
      /*
        留痕**只进日志，不进会话** ——「那个远程会话在本机跑了啥提示好像没啥用？」。原来每一条都往
        会话里插一句「⌨️ 远端那条会话在你本机跑了：…」，一个任务跑几十条命令就是几十句噪音，
        把真正的回复挤得看不见。全文照旧记在 main.log 里（下面这行）。
      */
      deps.log('info', `local_bash sessionId=${session.sessionId} cwd=${cwd} cmd=${command.replace(/\s+/g, ' ').slice(0, 400)}`);
      /* 右侧预览的来源判断：这条命令跑的期间（及结束后 10 秒）这条会话目录下的变化算 KiroLex 的（见 commandRunning） */
      const runKey = `${session.sessionId}:local:${++localCommandSeq}`;
      try { deps.commandRunning?.(session.sessionId, 'start', { key: runKey, command, cwd }); } catch { /* 登记不上不挡命令 */ }
      try {
      /*
        **Windows 上没有 `bash`** —— 换成 `%ComSpec% /d /s /c`（`loopVerify.ts` 里
        已经是这个写法，这里跟它一致）。注意这意味着模型写的命令要是 **cmd 语法**:
        那件事在注入里说过（「运行环境」那段会说清这是哪台机器），而这里的替代方案是
        "这个工具完全不可用"，那更糟。
        cmd 先 `chcp 65001` 再跑命令（`cmdUtf8Args`）、PowerShell 把输出编码设成 UTF-8（winShell.ts）—— 中文输出和 `echo x>>f` 都按 UTF-8。
      */
      const r = process.platform !== 'win32'
        ? await run('bash', ['-lc', command], cwd, timeoutMs)
        : args?.shell === 'powershell'
          ? await run('powershell.exe', powershellArgs(command), cwd, timeoutMs)
          : await run(process.env.ComSpec || 'cmd.exe', cmdUtf8Args(), cwd, timeoutMs, true, { ...process.env, [CMD_UTF8_VAR]: command }, true);
      return capped(`[exit ${r.code}]\n${r.out.trim()}`);
      } finally {
        try { deps.commandRunning?.(session.sessionId, 'end', { key: runKey, command, cwd }); } catch { /* 同上 */ }
      }
    }
    default:
      return text(`没有这个工具：${name}`, true);
  }
}

/** `local_bash` 每条命令一个序号（`commandRunning` 的 key） */
let localCommandSeq = 0;

/* ------------------------------------------------------------- JSON-RPC */

function outputCap(deps: LocalMcpDeps): number {
  try { return deps.outputCapBytes?.() || MAX_OUTPUT_BYTES; } catch { return MAX_OUTPUT_BYTES; }
}

/** 处理一条 JSON-RPC 消息。返回 `null` = 这是通知，不该回包。 */
export async function handleRpc(
  msg: any,
  session: LocalMcpSession,
  deps: LocalMcpDeps,
): Promise<any | null> {
  const id = msg?.id;
  const reply = (result: any): any => ({ jsonrpc: '2.0', id, result });
  switch (msg?.method) {
    case 'initialize':
      return reply({
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'kirolex-local', version: '1' },
      });
    /* 通知没有 id，绝不能回包 —— 回了会被当成协议错误 */
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'tools/list':
      return reply({ tools: toolDefs({ browser: !!deps.browser?.enabled(), browserOnly: session.browserOnly, wake: !!deps.wake, sessions: !!deps.sessions, outputs: !!deps.outputs, outputCapBytes: outputCap(deps) }) });
    case 'tools/call': {
      const r = await callTool(String(msg?.params?.name || ''), msg?.params?.arguments || {}, session, deps);
      return reply(r);
    }
    case 'ping':
      return reply({});
    default:
      if (id === undefined) return null;
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${msg?.method}` } };
  }
}

/* --------------------------------------------- 把本机的 MCP 转发给远端会话 */

/**
 * **本机那些 MCP 也该给远端用** ——「那操作本地的 playwright 和 compute use 呢」。
 *
 * 问题：远程会话的 agent 里如果有 `playwright`，它跑的是**远端**那台机器的浏览器（没有显示器、
 * 也不是你在看的那个）。而你要的显然是"点我这台机器上的浏览器"。
 *
 * 做法和 `local_*` 完全一样，只是多一层：那些 MCP 是 **stdio** 的，所以 KiroLex 在本机把它们
 * 起起来，然后在同一个 HTTP 端点上多开一个路径 `/mcp/<token>/<名字>`，把 JSON-RPC 原样转发。
 * 远端的 kiro-cli 看到的就是一个普通的 HTTP MCP server，而它的工具（`browser_click`…）
 * 落在**你的**机器上执行。
 *
 * 为什么是"原样转发"而不是自己包一层工具：那些 server 的工具清单、schema、行为都由它们自己说，
 * 包一层就等于要跟着它们的版本走 —— 而转发连它们的 `initialize` 响应都不用看懂。
 */
export interface StdioProxySpec {
  type?: 'stdio';
  /** MCP 的名字（远端 agent 配置里也用这个名字）。 */
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/**
 * **HTTP 型**：远端发来的请求由本机代为发往一个**固定的**上游网址 —— 上游看到的是你本机的
 * 出口 IP，密钥也只在本机（典型：妙想 MCP，StreamableHttp，请求头 `em_api_key` 鉴权）。
 * 请求头的值可以写 `${env:NAME}` / `${NAME}`，转发时展开成本机环境变量。
 */
export interface HttpProxySpec {
  type: 'http';
  name: string;
  url: string;
  headers?: Record<string, string>;
  /** 默认 `PROXY_TIMEOUT_MS`，下限 `HTTP_PROXY_MIN_TIMEOUT_MS`。 */
  timeoutMs?: number;
}

export type ProxySpec = StdioProxySpec | HttpProxySpec;

/** 被代理的 MCP 的共同面：转发一条 JSON-RPC（通知返回 null），会话结束时停掉。 */
interface ForwardProxy {
  call(msg: any): Promise<any | null>;
  stop(): void;
}

/** 转发的 stdio MCP 起不来 / 退了之后的重试节奏（退避：`baseMs` 起翻倍，封顶 `maxMs`；连续 `maxFails` 次失败就停下）。 */
export interface ForwardRetry { baseMs: number; maxMs: number; maxFails: number }
export const FORWARD_RETRY: ForwardRetry = { baseMs: 1000, maxMs: 30_000, maxFails: 6 };
/**
 * 会话准备时最多等转发的 stdio MCP 就绪多久。这段时间里起不来（一起就退）会按 `FORWARD_RETRY` 重试；
 * 到期还没好就先不交给适配器（交了也只是 CONNECT_TIMEOUT），进程不杀，后台接着起。
 */
export const FORWARD_READY_DEADLINE_MS = 90_000;
/** 一次握手（initialize + tools/list）的上限：慢启动要给够，但不能无限等一个卡死的进程。 */
export const FORWARD_HANDSHAKE_TIMEOUT_MS = 120_000;
/** 执行器重建时停放着的转发进程留多久（新执行器在这段时间里来认领就不用冷启动）。 */
export const FORWARD_PARK_MS = 60_000;
/** 进程就绪后撑过这么久才退，才算"偶尔退一次"（失败计数清零）；更快就退的算连续失败。 */
const FORWARD_STABLE_MS = 60_000;

export type ForwardProxyState = 'up' | 'down' | 'failed';
/** `readyProxies` 的一项结果。`starting` = 到期时它还在起（没失败，只是慢）。 */
export interface ProxyReady {
  name: string; ok: boolean; toolCount: number; error?: string; starting?: boolean;
  /** 这台电脑上找不到它的命令（`resolveCommand`）：没起、也不重试。值是配置里写的那条命令。 */
  missing?: string;
}

/**
 * 一个被代理的 stdio MCP：**先就绪再交出去**、按内部 id 配对、退了自动拉起、会话结束时杀掉。
 *
 * 「远程会话里从本机转发的 MCP 间歇连不上：CONNECT_TIMEOUT」的根因就在原来的写法：**懒启动** ——
 * 远端适配器的第一个 initialize 到了才 spawn，进程起得慢（Windows 上经 cmd 起 builder-mcp 这类）
 * 就超过适配器的建连超时（Claude Code 默认 30 秒）。同一条隧道上的 kirolex-local 是进程内直接回的，所以它一直好好的。
 *
 * 现在：
 *   · 会话准备时 `ready()` 就把进程起起来，**KiroLex 自己**跟它握手（initialize + notifications/initialized
 *     + tools/list 做健康检查），过了才把它写进适配器的 `mcpServers`（见 index.ts `ensureLocalTools`）；
 *   · 远端的 initialize 直接回缓存的那份结果（换成远端的 id），它的 notifications/initialized 吞掉 ——
 *     stdio 那头本来就只有一个会话，已经握过了；
 *   · 往子进程发的 id 一律换成内部自增 id：远端重连 / 超时重试会复用同一个 id（Claude Code 每条连接都从 0 数），
 *     原来按远端 id 配对时，旧请求的超时会把新请求的登记删掉、新请求永远等不到；
 *   · 进程退了（不是我们停的）：按退避自动拉起并**重新握手** —— 远端还拿着原来那条 MCP 连接、不会再发 initialize，
 *     严格的 server 没握手就调工具会报错。连续失败 `maxFails` 次停下，报 `failed`；之后再有调用会重新试一轮。
 */
/** 命令在这台电脑上找不到（`StdioProxy.missingReason`）：握手那条路据此直接停下、不重试。 */
class MissingCommandError extends Error {}

class StdioProxy implements ForwardProxy {
  private spec: StdioProxySpec;
  private log: LocalMcpDeps['log'];
  private retry: ForwardRetry;
  private onState: (state: ForwardProxyState, reason?: string) => void;
  private winShim: boolean;
  private child: ChildProcess | null = null;
  private buf = '';
  /** 内部 id -> 等答复的那个。 */
  private pending = new Map<number, (msg: any) => void>();
  /** 远端 id（JSON 串）-> 最近一次对应的内部 id —— `notifications/cancelled` 要换成内部 id 才指得到。 */
  private byRemoteId = new Map<string, number>();
  private seq = 0;
  private handshake: Promise<{ init: any; toolCount: number }> | null = null;
  private initResult: any = null;
  private toolCount = 0;
  private up = false;
  private upAt = 0;
  private fails = 0;
  private gaveUp = false;
  private lastError = '';
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private waiters = new Set<() => void>();
  private decode: (buf: Buffer) => string;
  /** 最近一行 stderr（按本机代码页解过）：进程退了时拼进原因 —— 原来只剩「退出了（code 1）」。 */
  private lastStderr = '';
  /** 上一次失败是因为找不到命令（`ready` 据此带上 `missing`）。 */
  private missingNow = false;

  constructor(spec: StdioProxySpec, log: LocalMcpDeps['log'], opts: { retry?: ForwardRetry; onState?: (state: ForwardProxyState, reason?: string) => void; decodeStderr?: (buf: Buffer) => string } = {}) {
    this.spec = spec;
    this.log = log;
    this.retry = opts.retry || FORWARD_RETRY;
    this.decode = opts.decodeStderr || decodeLocalOutput;
    this.onState = (state, reason) => { try { opts.onState?.(state, reason); } catch { /* 记状态出错不能连累转发 */ } };
    /*
      **Windows 上 `npx` / `uvx` 是 `.cmd` shim，`spawn` 直接执行不了**
      ——「看一下有没有 windows 上不能跑的东西」。`spawn('npx', …)` 在 Windows 上
      得到 EINVAL / ENOENT，于是**所有转发过去的 MCP 都起不来**，
      而远端那边只会表现成"这个工具不存在"。

      判据：Windows + 命令不是一个带后缀的可执行文件（`.exe`/`.com`）→ 走 shell。
      走 shell 时命令要加引号（路径里有空格是常态：`C:\Program Files\…`）。
      非 Windows 一律不走 shell —— 那边不需要，而走 shell 会把参数里的特殊字符变成语法。
    */
    this.winShim = process.platform === 'win32' && !/\.(exe|com)$/i.test(spec.command);
  }

  private notify(): void {
    for (const w of [...this.waiters]) w();
  }

  /**
   * 命令在这台电脑上找不到 → 给人看的原因；找得到 → null。**spawn 之前**查（`resolveCommand`，按子进程的 PATH）——
   * 「跨电脑同步的配置路径在本机不存在」：原来照样起，得到乱码的「系统找不到指定的路径」，再重拉 6 次。
   * 每次要起之前都重新查（便宜）：程序后来装上了，下一次就能起。
   */
  private missingReason(): string | null {
    const env = { ...process.env, ...(this.spec.env || {}) };
    return resolveCommand(this.spec.command, { env }) ? null : commandMissingReason(this.spec.command);
  }

  private spawnChild(): ChildProcess {
    /* `env` 合并进当前环境：那些 server 常常靠 PATH / HOME 找自己的东西。 */
    const child = spawn(
      this.winShim ? `"${this.spec.command}"` : this.spec.command,
      this.spec.args || [],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(this.spec.env || {}) },
        shell: this.winShim,
        windowsHide: true,
      },
    );
    this.child = child;
    this.buf = '';
    child.stdout?.on('data', (d: Buffer) => {
      if (this.child !== child) return;
      this.buf += d.toString('utf-8');
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.method !== undefined) {
          /* 它主动发来的请求（roots/list 之类）：我们没有地方送 —— 回一句"不支持"，别让它干等；通知丢掉 */
          if (msg.id !== undefined) this.write(child, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported by the KiroLex forwarder' } });
          continue;
        }
        const resolve = typeof msg?.id === 'number' ? this.pending.get(msg.id) : undefined;
        if (resolve) { this.pending.delete(msg.id); resolve(msg); }
      }
    });
    this.lastStderr = '';
    child.stderr?.on('data', (d: Buffer) => {
      /* 按本机代码页解（同 local_bash）：Windows 上 cmd 的报错是 936，按 UTF-8 解就是「ϵͳ�Ҳ���ָ����·����」 */
      const t = this.decode(d).trim();
      if (!t) return;
      this.log('info', `[${this.spec.name}] ${t.slice(0, 300)}`);
      if (this.child === child) this.lastStderr = t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop()!.slice(0, 200);
    });
    const gone = (why: string) => {
      if (this.child !== child) return;      // 我们自己停 / 换掉的那个：不算掉线
      this.child = null;
      this.buf = '';
      this.failPending(why);
      this.lastError = why;
      if (this.stopped) return;
      this.log('warn', `[${this.spec.name}] ${why}`);
      if (!this.up) return;                  // 握手中途退的：由握手那条路记失败、排重试
      this.up = false;
      this.handshake = null;
      if (Date.now() - this.upAt >= FORWARD_STABLE_MS) this.fails = 0;
      this.onState('down', why);
      this.countFailure();
    };
    child.on('error', (err) => gone(`${this.spec.name} 起不来：${err?.message || err}`));
    child.on('close', (code) => gone(`${this.spec.name} 退出了（code ${code}）${this.lastStderr ? `：${this.lastStderr}` : ''}`));
    this.log('info', `[${this.spec.name}] 起在本机：${this.spec.command} ${(this.spec.args || []).join(' ')}`);
    return child;
  }

  private write(child: ChildProcess, msg: any): boolean {
    try { child.stdin?.write(`${JSON.stringify(msg)}\n`); return true; } catch { return false; }
  }

  private failPending(why: string): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    this.byRemoteId.clear();
    for (const r of all) r({ jsonrpc: '2.0', error: { code: -32000, message: why } });
  }

  /** 发一条请求给子进程（内部 id），等它的答复；超时 / 写不进 / 进程退了都回一个 error 形状的答复，不抛。 */
  private request(method: string, params: any, timeoutMs: number, remoteId?: any): Promise<any> {
    const child = this.child;
    const id = ++this.seq;
    if (!child) return Promise.resolve({ jsonrpc: '2.0', id, error: { code: -32000, message: `${this.spec.name} 没在运行` } });
    const rkey = remoteId === undefined ? undefined : JSON.stringify(remoteId);
    if (rkey !== undefined) this.byRemoteId.set(rkey, id);
    return new Promise((resolve) => {
      const done = (answer: any) => {
        clearTimeout(timer);
        if (rkey !== undefined && this.byRemoteId.get(rkey) === id) this.byRemoteId.delete(rkey);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        done({ jsonrpc: '2.0', id, error: { code: -32000, message: `${this.spec.name} 超时（${timeoutMs}ms 没回）` } });
      }, timeoutMs);
      this.pending.set(id, done);
      if (!this.write(child, { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })) {
        this.pending.delete(id);
        done({ jsonrpc: '2.0', id, error: { code: -32000, message: `写不进 ${this.spec.name} 的 stdin` } });
      }
    });
  }

  /** 一次失败记一笔：没到上限就按退避排下一次，到了就停下报 `failed`。 */
  private countFailure(): void {
    this.fails += 1;
    if (this.fails >= this.retry.maxFails) {
      this.gaveUp = true;
      this.log('warn', `[${this.spec.name}] 连续 ${this.fails} 次没起来，停止自动重启：${this.lastError}`);
      this.onState('failed', this.lastError);
      this.notify();
      return;
    }
    const delay = Math.min(this.retry.maxMs, this.retry.baseMs * 2 ** (this.fails - 1));
    this.log('info', `[${this.spec.name}] ${delay}ms 后重新拉起（第 ${this.fails} 次失败）`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.stopped) this.startHandshake().catch(() => { /* 结果走状态，不走这里 */ });
    }, delay);
    this.retryTimer.unref?.();
    this.notify();
  }

  private killChild(): void {
    const c = this.child;
    this.child = null;
    this.buf = '';
    if (!c) return;
    try { c.stdin?.end(); } catch {}
    /* 走了 shell（Windows）时 `kill` 只杀 cmd.exe，真正的 MCP 进程会留下来 —— 整棵树一起结束 */
    if (this.winShim && c.pid) void taskkillTree(c.pid);
    else { try { c.kill(); } catch {} }
  }

  /** 起进程 + 握手 + tools/list。并发的调用共用同一次。 */
  private startHandshake(): Promise<{ init: any; toolCount: number }> {
    if (this.handshake) return this.handshake;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const p = (async () => {
      if (!this.child) {
        const missing = this.missingReason();
        if (missing) throw new MissingCommandError(missing);
        this.missingNow = false;
        this.spawnChild();
      }
      const init = await this.request('initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'kirolex-forward', version: '1' },
      }, FORWARD_HANDSHAKE_TIMEOUT_MS);
      if (init?.error || !init?.result) throw new Error(String(init?.error?.message || `${this.spec.name} 的 initialize 没有结果`));
      if (this.child) this.write(this.child, { jsonrpc: '2.0', method: 'notifications/initialized' });
      const list = await this.request('tools/list', {}, FORWARD_HANDSHAKE_TIMEOUT_MS);
      if (list?.error) throw new Error(String(list.error.message || JSON.stringify(list.error)));
      return { init: init.result, toolCount: Array.isArray(list?.result?.tools) ? list.result.tools.length : 0 };
    })();
    this.handshake = p;
    p.then((r) => {
      if (this.handshake !== p || this.stopped) return;
      this.initResult = r.init;
      this.toolCount = r.toolCount;
      this.up = true;
      this.upAt = Date.now();
      this.gaveUp = false;
      this.lastError = '';
      this.log('info', `[${this.spec.name}] 就绪：${r.toolCount} 个工具`);
      this.onState('up');
      this.notify();
    }, (err: any) => {
      if (this.handshake !== p) return;
      this.handshake = null;
      if (this.stopped) return;
      this.lastError = String(err?.message || err);
      this.killChild();   // 握手失败 / 超时：这个进程不可信了，下一次换一个新的
      /* 程序都不在：重试没有意义，直接停下（下一次有人要它时 `ready` 再查一次） */
      if (err instanceof MissingCommandError) {
        this.gaveUp = true;
        this.missingNow = true;
        this.log('warn', `[${this.spec.name}] ${this.lastError}，不拉起、不重试`);
        this.onState('failed', this.lastError);
        this.notify();
        return;
      }
      this.countFailure();
    });
    return p;
  }

  /**
   * 等它就绪，最多 `deadlineMs`。之前停下过（`failed`）就重新试一轮 —— 会话准备、远端来调用都算"有人要它"。
   * 到期还在起：返回 `starting: true`，进程不杀（慢启动的那种过一会儿自己就好了，会报 `up`）。
   */
  async ready(deadlineMs: number): Promise<ProxyReady> {
    const name = this.spec.name;
    if (this.stopped) return { name, ok: false, toolCount: 0, error: tr('Forwarding stopped (the session has ended)') };
    if (this.up) return { name, ok: true, toolCount: this.toolCount };
    if (!this.child && !this.handshake) {
      const missing = this.missingReason();
      if (missing) {
        if (this.lastError !== missing) this.log('warn', `[${name}] ${missing}，不拉起、不重试`);
        this.lastError = missing;
        this.missingNow = true;
        if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
        return { name, ok: false, toolCount: 0, error: missing, missing: this.spec.command };
      }
    }
    if (this.gaveUp) { this.gaveUp = false; this.fails = 0; }
    if (!this.retryTimer) this.startHandshake().catch(() => { /* 结果走状态 */ });
    const t0 = Date.now();
    while (true) {
      if (this.up) return { name, ok: true, toolCount: this.toolCount };
      if (this.gaveUp || this.stopped) {
        return { name, ok: false, toolCount: 0, error: this.lastError || tr('Unknown error'), ...(this.missingNow ? { missing: this.spec.command } : {}) };
      }
      const left = deadlineMs - (Date.now() - t0);
      if (left <= 0) {
        return { name, ok: false, toolCount: 0, starting: true, error: this.lastError || `${name} 等了 ${Math.round(deadlineMs / 1000)} 秒还没就绪` };
      }
      await new Promise<void>((resolve) => {
        const w = () => { clearTimeout(timer); this.waiters.delete(w); resolve(); };
        const timer = setTimeout(w, left);
        this.waiters.add(w);
      });
    }
  }

  /** 转发一条 JSON-RPC。通知（没有 id）不等回复。 */
  async call(msg: any, timeoutMs = PROXY_TIMEOUT_MS): Promise<any | null> {
    const isNote = msg?.id === undefined;
    const method = String(msg?.method ?? '');
    /* 握手是我们替它做过的：远端那句 initialized 不再转（同一个 stdio 会话里发两次，严格的 server 会报错） */
    if (method === 'notifications/initialized') return null;
    const r = await this.ready(timeoutMs);
    if (!r.ok) {
      if (isNote) return null;
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `${this.spec.name} 当前不可用：${r.error}` } };
    }
    if (method === 'initialize') return { jsonrpc: '2.0', id: msg.id, result: this.initResult };
    if (isNote) {
      let out = msg;
      if (method === 'notifications/cancelled' && msg?.params?.requestId !== undefined) {
        const inner = this.byRemoteId.get(JSON.stringify(msg.params.requestId));
        if (inner === undefined) return null;   // 对应的请求已经答完了 / 不是这条连接上的
        out = { ...msg, params: { ...msg.params, requestId: inner } };
      }
      if (this.child) this.write(this.child, out);
      return null;
    }
    const answer = await this.request(method, msg.params, timeoutMs, msg.id);
    return { ...answer, id: msg.id };
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.handshake = null;
    this.up = false;
    this.failPending(`${this.spec.name} 已停止`);
    this.killChild();
    this.notify();
  }
}

/**
 * 被代理的 MCP 一次调用的上限。
 *
 * 比 `local_bash` 宽得多：`browser_navigate` 要等页面加载、`browser_click` 可能触发跳转，
 * 而超时在这里的代价是"远端以为这个工具坏了"。
 */
export const PROXY_TIMEOUT_MS = 180_000;

/* ------------------------------------------- HTTP 型转发：本机代发到固定上游 */

/** HTTP 型转发的超时下限：上游（例如妙想）查一次数据常要一两分钟，太短会被误判成坏了。 */
export const HTTP_PROXY_MIN_TIMEOUT_MS = 120_000;
/** 上游一次回复的上限 —— 防止一个失控的上游把本机内存吃光。 */
const HTTP_PROXY_MAX_BODY = 16 * 1024 * 1024;

export function httpProxyTimeout(spec: HttpProxySpec): number {
  const t = Number(spec.timeoutMs);
  return Math.max(HTTP_PROXY_MIN_TIMEOUT_MS, Number.isFinite(t) && t > 0 ? t : PROXY_TIMEOUT_MS);
}

/** 密钥打码：只留前 4 位；8 位以内的整段打码（留 4 位就等于露了一半）。 */
export function maskSecret(value: string): string {
  const s = String(value ?? '');
  if (s.length <= 8) return '*'.repeat(s.length);
  return s.slice(0, 4) + '*'.repeat(s.length - 4);
}

/** URL 打码：query 参数的值和 userinfo 一律打码（有人把 key 放在 `?key=` 里）。 */
export function maskUrl(url: string): string {
  let u: URL;
  try { u = new URL(url); } catch { return maskSecret(url); }
  if (u.username) u.username = maskSecret(decodeURIComponent(u.username));
  if (u.password) u.password = maskSecret(decodeURIComponent(u.password));
  const masked = new URLSearchParams();
  for (const [k, v] of u.searchParams) masked.append(k, maskSecret(v));
  u.search = masked.toString();
  return u.toString();
}

/** `${env:NAME}` / `${NAME}` 引用的变量本机没有 —— 这是配置错误，不是上游的错。 */
export class MissingEnvError extends Error {
  envName: string;
  constructor(envName: string) {
    super(tr('Local environment variable {name} does not exist', { name: envName }));
    this.envName = envName;
  }
}

/** 把 `${env:NAME}` 和 `${NAME}` 展开成环境变量的值；变量不存在就抛 `MissingEnvError`。 */
export function expandEnvRefs(value: string, env: Record<string, string | undefined> = process.env): string {
  return String(value ?? '').replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
    const v = env[name];
    if (v === undefined) throw new MissingEnvError(name);
    return v;
  });
}

/** 转发途中一次可读的失败。`sessionGone` = 上游明确说会话没了，值得重建一次。 */
class UpstreamError extends Error {
  sessionGone: boolean;
  /** 失效时这条请求**实际带着的** session id —— 用来分辨"失效的是不是当前这个会话"。 */
  staleSession: string | null;
  /**
   * 这次失败能不能说明**上游不可用**（交给 `onProxyFail` → 后台探测 → 会话提示）。网络错误 / 超时 / 5xx / 配置错误 /
   * 会话重建后仍被拒 = 是；上游对**这一条请求**回 4xx（方法不支持、协议版本不支持、参数不对、鉴权…）= 不是 ——
   * 它好好地在答话，只是不接这一条（见 `HttpProxy.send`：initialize 失败另算）。
   */
  unavailable: boolean;
  /** 上游回的是 4xx + JSON-RPC 错误体：原样（状态码 + 正文，密钥抹掉）转回给远端，让它自己处理（例如 server/discover 被拒就退回 initialize）。 */
  passthrough?: ProxyPassthrough;
  constructor(message: string, sessionGone = false, staleSession: string | null = null, extra: { unavailable?: boolean; passthrough?: ProxyPassthrough } = {}) {
    super(message);
    this.sessionGone = sessionGone;
    this.staleSession = staleSession;
    this.unavailable = extra.unavailable ?? true;
    this.passthrough = extra.passthrough;
  }
}

/** 原样转回给远端的那份上游回复。 */
export interface ProxyPassthrough { status: number; contentType: string; body: string }

/** 正文是不是一条（或一批）JSON-RPC 错误回复 —— 是的话它是上游的**业务**回答，不是「上游挂了」。 */
export function jsonRpcErrorBody(text: string): any | null {
  let j: any;
  try { j = JSON.parse(String(text || '')); } catch { return null; }
  const one = (x: any) => !!x && typeof x === 'object' && x.jsonrpc === '2.0' && !!x.error && typeof x.error.code === 'number';
  if (Array.isArray(j) ? j.length > 0 && j.every(one) : one(j)) return j;
  return null;
}

/**
 * 上游正文是否**明确**在说"会话不存在 / 过期 / 无效"。只看到 `session` 这个词不算 ——
 * `Invalid argument sessionDate` 这种参数错误若被当成会话失效，工具就会被重复调用一次。
 */
export function sessionGoneText(text: string): boolean {
  const t = String(text || '');
  return /\bsession(?:[\s_-]*id)?\b[^.\n]{0,20}?\b(?:not\s+found|expired|invalid|terminated|unknown|does\s+not\s+exist|is\s+required|missing)\b/i.test(t)
    || /\b(?:no\s+valid|invalid|unknown|expired|missing|no)\s+(?:mcp[\s-]*)?session(?:[\s_-]*id)?\b/i.test(t)
    || /会话.{0,10}(?:失效|过期|不存在|无效)/.test(t)
    /* 换到了一个不认识这条会话的上游实例（负载均衡粘滞过期 / 实例重启）：MCP TS SDK 回「Server not initialized」 */
    || /\bserver\s+not\s+initiali[sz]ed\b/i.test(t);
}

/**
 * 上游非 2xx 正文的**类别**（给日志看）—— 正文本身不进日志（可能回显密钥），只说它像哪一类、JSON-RPC 错误码是多少。
 * 「每 18 分钟一次 HTTP 400」那次日志里只有状态码，看不出是会话失效、协议版本还是请求体不对。
 */
export function upstreamErrorKind(text: string): string {
  const t = String(text || '');
  let code = '';
  try { const j = JSON.parse(t); if (typeof j?.error?.code === 'number') code = `，JSON-RPC 错误码 ${j.error.code}`; } catch { /* 不是 JSON */ }
  const kind = sessionGoneText(t) ? '像是会话失效'
    : /protocol\s+version/i.test(t) ? '像是协议版本不被接受'
    : /not\s+a\s+valid\s+json-?rpc|parse\s+error|invalid\s+request/i.test(t) ? '像是请求体不是合法的 JSON-RPC'
    : t.trim() ? '正文没认出类别' : '没有正文';
  return `${kind}${code}（正文 ${t.length} 字节，不记原文）`;
}

/**
 * HTTP 转发的空闲续期阈值：空闲超过这么久，下一次请求前先重新 initialize（见 `HttpProxy.send`）。
 * 实测 context7 那次的间隔约 18 分钟，取 10 分钟留足余量。选「空闲后续期」而不是定时保活：
 * 空闲几个小时的会话不产生任何后台流量；保活 ping 也不一定能延长按创建时间算寿命 / 负载均衡粘滞的那种会话，
 * 而重新 initialize 一定拿到新会话。代价只是长时间空闲后的第一次请求多一个来回。
 */
export const HTTP_SESSION_RENEW_IDLE_MS = 10 * 60_000;

/** fetch 抛出来的网络错误 → 一句人话。 */
function describeNetError(err: any): string {
  const cause = err?.cause;
  const code: string = String(cause?.code || cause?.errors?.[0]?.code || err?.code || '');
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return tr('Cannot reach upstream: DNS lookup failed ({code})', { code });
  if (code === 'ECONNREFUSED') return tr('Cannot reach upstream: connection refused ({code})', { code });
  if (code === 'ECONNRESET') return tr('Cannot reach upstream: connection reset ({code})', { code });
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return tr('Cannot reach upstream: connection timed out ({code})', { code });
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return tr('Cannot reach upstream: TLS handshake failed ({code})', { code });
  return tr('Cannot reach upstream: {why}', { why: String(code || cause?.message || err?.message || String(err)) });
}

/**
 * 一个被代理的 **HTTP（StreamableHttp）MCP**。
 *
 * **只能发往 `spec.url`**：远端送来的只有 JSON-RPC 本身 —— 它的路径、query、请求头一概不看，
 * 否则这个端点就成了一个"用你的 IP、带你的密钥"的通用代理。请求头只用 `spec.headers`
 * 加上协议必需的几条；上游要求跳转也不跟（跟了密钥就被带去别处了）。
 *
 * 上游的 `mcp-session-id` 由这里保管：远端不知道它，也不需要知道。上游说会话没了（404 /
 * 明确的会话失效），就用远端当初那份 initialize 参数重建一次，再重试原请求。
 */
export class HttpProxy implements ForwardProxy {
  private spec: HttpProxySpec;
  private log: LocalMcpDeps['log'];
  private timeoutMs: number;
  private sessionId: string | null = null;
  private protocolVersion: string | null = null;
  private initParams: any = null;
  private reinit: Promise<void> | null = null;
  private inflight = new Set<AbortController>();
  private announced = false;
  private stopped = false;
  private reinitSeq = 0;
  /** 最近一次上游正常答复的时刻（续期判断用，见 `HTTP_SESSION_RENEW_IDLE_MS`）。0 = 还没成功过。 */
  private lastOkAt = 0;
  private renewIdleMs: number;
  private now: () => number;
  /** 这一轮实际用到的密钥（展开后的请求头值、URL query 的值）—— 日志和错误文案里都要抹掉。 */
  private secrets: string[] = [];

  constructor(spec: HttpProxySpec, log: LocalMcpDeps['log'], opts: { renewIdleMs?: number; now?: () => number } = {}) {
    this.spec = spec;
    this.log = log;
    this.timeoutMs = httpProxyTimeout(spec);
    this.renewIdleMs = opts.renewIdleMs ?? HTTP_SESSION_RENEW_IDLE_MS;
    this.now = opts.now ?? Date.now;
  }


  /**
   * 把任何出现过的密钥抹成打码形式 —— fetch 的异常信息等可能把它带出来。
   * 不设长度门槛：再短的密钥也是密钥（宁可把日志里几个碰巧相同的字符打成 `*`）。
   */
  private scrub(text: string): string {
    let out = String(text);
    for (const s of this.secrets) out = out.split(s).join(maskSecret(s));
    return out;
  }

  private say(level: 'info' | 'warn', text: string): void {
    try { this.log(level, this.scrub(`[${this.spec.name}] ${text}`)); } catch { /* 日志坏了不能连累转发 */ }
  }

  private fail(id: any, reason: string): any {
    return { jsonrpc: '2.0', id: id ?? null, error: { code: -32000, message: this.scrub(tr('Local→upstream ({name}) {why}', { name: this.spec.name, why: reason })) } };
  }

  /** 校验网址、展开请求头。配置有问题就抛 `UpstreamError`（不发请求）。 */
  private prepare(): Record<string, string> {
    let u: URL;
    try { u = new URL(this.spec.url); } catch { throw new UpstreamError(tr('Config error: the upstream URL is invalid')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UpstreamError(tr('Config error: the upstream URL must be http / https (got {protocol})', { protocol: u.protocol }));
    const secrets: string[] = [];
    for (const [, v] of u.searchParams) secrets.push(v);
    if (u.username) secrets.push(decodeURIComponent(u.username));
    if (u.password) secrets.push(decodeURIComponent(u.password));
    const headers: Record<string, string> = {};
    for (const [k, raw] of Object.entries(this.spec.headers || {})) {
      try {
        headers[k] = expandEnvRefs(String(raw));
      } catch (e: any) {
        if (e instanceof MissingEnvError) throw new UpstreamError(tr('Config error: header {header} refers to local environment variable {name}, which does not exist', { header: k, name: e.envName }));
        throw e;
      }
      secrets.push(headers[k], String(raw));
      /*
        `Bearer <密钥>` 这类值：上游回显时往往只回显后半截，所以每一段也单独当密钥抹掉
        （认证方案名本身不是密钥，留着便于看懂日志）。
      */
      for (const part of headers[k].split(/[\s,;]+/)) {
        if (part && !/^(bearer|basic|token|digest)$/i.test(part)) secrets.push(part);
      }
    }
    /* 长的先抹：一个密钥是另一个的前缀时，先抹短的会留下长的后半截 */
    this.secrets = [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
    if (!this.announced) {
      this.announced = true;
      const shown = Object.keys(headers).map((k) => `${k}=${maskSecret(headers[k])}`).join(', ');
      this.say('info', `HTTP 转发到 ${maskUrl(this.spec.url)}${shown ? `（请求头：${shown}）` : ''}`);
    }
    return headers;
  }

  /** 转发一条 JSON-RPC。通知（没有 id）发完返回 null。`timeoutMs` 只给测试 / 探测用。 */
  async call(msg: any, timeoutMs = this.timeoutMs): Promise<any | null> {
    return (await this.send(msg, timeoutMs)).answer;
  }

  /**
   * 和 `call` 一样转发，但同时交出失败原因。远端的通知没处可回错（本地服务照样回 202），
   * 而探测必须知道 `notifications/initialized` 有没有真的发成功 —— 否则握手失败会被报成可用。
   */
  async send(msg: any, timeoutMs = this.timeoutMs): Promise<{ answer: any | null; error: string | null; unavailable?: boolean; passthrough?: ProxyPassthrough }> {
    const id = msg?.id;
    const isNote = id === undefined;
    try {
      if (this.stopped) throw new UpstreamError(tr('Forwarding stopped (the session has ended)'));
      const headers = this.prepare();
      if (msg?.method === 'initialize') {
        this.initParams = msg?.params ?? null;
        /* 远端重新握手 = 一个新会话；带着旧的 session id 去 initialize 会被上游拒 */
        this.sessionId = null;
      } else if (this.lastOkAt && this.now() - this.lastOkAt > this.renewIdleMs) {
        /*
          **空闲续期** ——「context7 大约每 18 分钟报一次 HTTP 400」。空闲超过阈值（比上游会话寿命短）后，
          先用远端当初的 initialize 参数重新握手、换一个新会话，再发这次真实请求：不等它撞上过期。
          并发的几条共用同一次（`reinitialize`）。续期失败不拦这次请求：照常发，该失败就按原样失败、走原来的路。
        */
        this.lastOkAt = this.now();
        this.say('info', `空闲 ${Math.round(this.renewIdleMs / 60_000)} 分钟以上，先重新 initialize 续期会话再转发 ${msg?.method}`);
        try { await this.reinitialize(headers, timeoutMs); } catch (e: any) {
          this.say('warn', `续期没成功（照常转发这次请求）：${e?.message || e}`);
        }
      }
      let out: any;
      try {
        out = await this.post(msg, headers, timeoutMs);
      } catch (e: any) {
        if (!(e instanceof UpstreamError) || !e.sessionGone) throw e;
        /*
          并发时会有好几条请求带着同一个旧会话先后回 404。只有失效的**正是当前会话**时才清掉、重建；
          别的请求已经在重建（或已经建好新会话）时，等它 / 直接用新会话重试 ——
          晚到的旧会话错误不能把刚建好的新会话清掉。
        */
        if (msg?.method === 'initialize') {
          this.sessionId = null;
        } else if (this.reinit) {
          await this.reinit;
        } else if (this.sessionId === e.staleSession) {
          this.say('warn', '上游说会话失效了 —— 清掉 session id，重新 initialize 一次再重试');
          await this.reinitialize(headers, timeoutMs);
        }
        try {
          out = await this.post(msg, headers, timeoutMs);
        } catch (e2: any) {
          if (e2 instanceof UpstreamError && e2.sessionGone) throw new UpstreamError(tr('Session expired, and upstream still rejects it after re-creating'), false, null, { unavailable: true });
          throw e2;
        }
      }
      this.lastOkAt = this.now();
      return { answer: isNote ? null : out, error: null };
    } catch (e: any) {
      const reason = e instanceof UpstreamError ? e.message : tr('Forwarding failed: {why}', { why: String(e?.message || e) });
      const answer = this.fail(id, reason);
      const passthrough = e instanceof UpstreamError ? e.passthrough : undefined;
      /*
        算不算上游不可用：网络 / 超时 / 5xx / 配置 / 重建后仍被拒（`UpstreamError.unavailable`），以及 initialize 本身失败
        （没有 JSON-RPC 错误体的那种：连握手都不成）。上游对这一条请求的业务回答（passthrough）一律不算。
      */
      const unavailable = !passthrough && (!(e instanceof UpstreamError) || e.unavailable || msg?.method === 'initialize');
      this.say(unavailable ? 'warn' : 'info', `${isNote ? `通知 ${msg?.method} ` : ''}${answer.error.message}${unavailable ? '' : '（这一条不成，不算上游不可用）'}`);
      return { answer: isNote ? null : (passthrough ? (jsonRpcErrorBody(passthrough.body) ?? answer) : answer), error: answer.error.message, unavailable, passthrough };
    }
  }

  /** 用远端当初的 initialize 参数重建上游会话。并发的几个请求共用同一次重建。 */
  private reinitialize(headers: Record<string, string>, timeoutMs: number): Promise<void> {
    if (this.reinit) return this.reinit;
    const run = async (): Promise<void> => {
      /* 同步执行到第一个 await 之前：建好 this.reinit 之前旧 id 就已经清掉了 */
      this.sessionId = null;
      const init = {
        jsonrpc: '2.0',
        id: `kirolex-reinit-${++this.reinitSeq}`,
        method: 'initialize',
        params: this.initParams ?? {
          protocolVersion: this.protocolVersion || MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'kirolex-http-proxy', version: '1' },
        },
      };
      let r: any;
      try { r = await this.post(init, headers, timeoutMs); } catch (e: any) {
        throw new UpstreamError(tr('Failed to re-create the session: {why}', { why: String(e instanceof UpstreamError ? e.message : e?.message || e) }));
      }
      if (r?.error) throw new UpstreamError(tr('Failed to re-create the session: {why}', { why: String(r.error?.message || JSON.stringify(r.error)) }));
      await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' }, headers, timeoutMs);
    };
    this.reinit = run().finally(() => { this.reinit = null; });
    return this.reinit;
  }

  /** 发一次 POST。请求返回那条配对的响应，通知返回 null；失败抛 `UpstreamError`。 */
  private async post(msg: any, headers: Record<string, string>, timeoutMs: number): Promise<any | null> {
    const id = msg?.id;
    const isNote = id === undefined;
    const ac = new AbortController();
    this.inflight.add(ac);
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const sentSession = this.sessionId;
    try {
      /* 协议必需的几条放在最后：本机配置也不能把 Accept / session 覆盖掉 */
      const h: Record<string, string> = {
        ...headers,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (sentSession) h['mcp-session-id'] = sentSession;
      if (this.protocolVersion) h['mcp-protocol-version'] = this.protocolVersion;
      let res: Response;
      try {
        res = await fetch(this.spec.url, {
          method: 'POST', headers: h, body: JSON.stringify(msg), signal: ac.signal, redirect: 'manual',
        });
      } catch (e: any) {
        if (ac.signal.aborted) throw this.abortError(timeoutMs);
        throw new UpstreamError(describeNetError(e));
      }
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;

      if (res.status < 200 || res.status >= 300) {
        const text = await this.readText(res, ac, timeoutMs).catch(() => '');
        this.say('warn', `上游回 HTTP ${res.status}（${msg?.method ?? '?'}${sentSession ? '，带着 session id' : '，没带 session id'}）：${upstreamErrorKind(text)}`);
        /*
          **会话失效只在确认时才认**：这条请求带了 session id，并且正文明确说会话无效 / 过期 / 未初始化，或者是裸 404（见下）。
          第 8 轮：context7 对一条**没带** session id 的 server/discover 回 400（协议版本不支持），上一轮的判据会把它也往
          「会话失效」上靠 —— 没带 session id 就没有会话可失效，重建只是多余的一来一回。
        */
        /*
          **4xx + JSON-RPC 错误体 = 上游对这一条请求的业务回答**（-32020 协议版本不支持、-32601 方法不存在、-32602 参数不对…）。
          原样转回（状态码 + 正文；正文里出现过的本机密钥抹掉），不算上游不可用：它在好好答话。
          远端客户端拿到原样的 400 才能走它自己的降级（server/discover 不行就 initialize）。
          **先认它、再认会话失效**：带着 session id 的 404 + -32601（方法不存在）也是业务回答，不能被当成会话没了去重建。
        */
        const rpcErr = res.status >= 400 && res.status < 500 ? jsonRpcErrorBody(text) : null;
        /* 会话失效：带了 session id，并且正文明确说会话无效 / 过期 / 未初始化（400 / 404），或者是一个没有 JSON-RPC 错误体的裸 404 */
        if (msg?.method !== 'initialize' && sentSession
          && (((res.status === 400 || res.status === 404) && sessionGoneText(text)) || (res.status === 404 && !rpcErr))) {
          throw new UpstreamError(tr('Session expired: HTTP {status}', { status: res.status }), true, sentSession);
        }
        if (rpcErr) {
          const code = Array.isArray(rpcErr) ? rpcErr[0]?.error?.code : rpcErr.error.code;
          throw new UpstreamError(tr('Upstream rejected this request: HTTP {status} (JSON-RPC {code})', { status: res.status, code: String(code) }), false, null, {
            unavailable: false,
            passthrough: { status: res.status, contentType: 'application/json', body: this.scrub(text) },
          });
        }
        if (res.status === 401 || res.status === 403) {
          throw new UpstreamError(tr('Authentication failed: HTTP {status}. Check the key configured on this machine', { status: res.status }), false, null, { unavailable: false });
        }
        if (res.status >= 400 && res.status < 500) {
          /* 其余 4xx（没有 JSON-RPC 错误体）：这一条不成，也不说明上游挂了 */
          throw new UpstreamError(tr('Request failed: HTTP {status}', { status: res.status }), false, null, { unavailable: false });
        }
        if (res.status >= 300 && res.status < 400) {
          throw new UpstreamError(tr('Upstream asked for a redirect (HTTP {status}), which is not followed for security. Check the URL configured on this machine', { status: res.status }));
        }
        /* 上游的报错正文不写进日志和错误：它可能回显密钥的任意一部分，打码保证不了 */
        throw new UpstreamError(tr('Request failed: HTTP {status}', { status: res.status }));
      }

      if (isNote) {
        try { await res.body?.cancel(); } catch {}
        return null;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const answer = ct.includes('text/event-stream')
        ? await this.readSse(res, id, ac, timeoutMs)
        : this.pickJson(await this.readText(res, ac, timeoutMs), id);
      if (msg?.method === 'initialize' && typeof answer?.result?.protocolVersion === 'string') {
        this.protocolVersion = answer.result.protocolVersion;
      }
      return answer;
    } finally {
      clearTimeout(timer);
      this.inflight.delete(ac);
    }
  }

  private abortError(timeoutMs: number): UpstreamError {
    return this.stopped
      ? new UpstreamError(tr('Forwarding stopped (the session has ended)'))
      : new UpstreamError(tr('Timed out: no reply from upstream within {ms}ms', { ms: timeoutMs }));
  }

  private async readText(res: Response, ac: AbortController, timeoutMs: number): Promise<string> {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      const reader = res.body?.getReader();
      if (!reader) return '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > HTTP_PROXY_MAX_BODY) {
          reader.cancel().catch(() => {});
          throw new UpstreamError(tr('Bad response: the upstream reply exceeds {n} bytes', { n: HTTP_PROXY_MAX_BODY }));
        }
        chunks.push(Buffer.from(value));
      }
    } catch (e: any) {
      if (e instanceof UpstreamError) throw e;
      if (ac.signal.aborted) throw this.abortError(timeoutMs);
      throw new UpstreamError(tr('Bad response: disconnected while reading the upstream reply ({why})', { why: String(e?.message || e) }));
    }
    return Buffer.concat(chunks).toString('utf-8');
  }

  private pickJson(text: string, id: any): any {
    if (!text.trim()) throw new UpstreamError(tr('Bad response: upstream returned nothing'));
    let parsed: any;
    try { parsed = JSON.parse(text); } catch {
      throw new UpstreamError(tr('Bad response: upstream did not return valid JSON'));
    }
    if (Array.isArray(parsed)) {
      const hit = parsed.find((m) => m && m.id === id);
      if (!hit) throw new UpstreamError(tr('Bad response: the upstream reply has no response with id {id}', { id: JSON.stringify(id) }));
      return hit;
    }
    if (!parsed || typeof parsed !== 'object') throw new UpstreamError(tr('Bad response: upstream did not return a JSON-RPC object'));
    return parsed;
  }

  /** 解析 SSE：取出 id 对应的那条响应就收手；上游顺带推的通知 / 请求一律丢掉。 */
  private async readSse(res: Response, id: any, ac: AbortController, timeoutMs: number): Promise<any> {
    const reader = res.body?.getReader();
    if (!reader) throw new UpstreamError(tr('Bad response: the SSE stream is empty'));
    const decoder = new TextDecoder();
    let buf = '';
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (value) {
          total += value.length;
          if (total > HTTP_PROXY_MAX_BODY) throw new UpstreamError(tr('Bad response: the upstream reply exceeds {n} bytes', { n: HTTP_PROXY_MAX_BODY }));
          buf += decoder.decode(value, { stream: true });
        }
        if (done) buf += `${decoder.decode()}\n\n`;
        /* `\r` 落在块尾时它后面可能还有 `\n`，先留着不规整 */
        let keep = '';
        if (!done && buf.endsWith('\r')) { keep = '\r'; buf = buf.slice(0, -1); }
        buf = buf.replace(/\r\n?/g, '\n');
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = block.split('\n')
            .filter((l) => l.startsWith('data:'))
            .map((l) => l.slice(5).replace(/^ /, ''))
            .join('\n');
          if (!data) continue;
          let m: any;
          try { m = JSON.parse(data); } catch { continue; }
          const hit = Array.isArray(m)
            ? m.find((x) => x && x.id === id && ('result' in x || 'error' in x))
            : (m && m.id === id && ('result' in m || 'error' in m) ? m : undefined);
          if (hit) {
            reader.cancel().catch(() => {});
            return hit;
          }
        }
        buf += keep;
        if (done) break;
      }
    } catch (e: any) {
      reader.cancel().catch(() => {});
      if (e instanceof UpstreamError) throw e;
      if (ac.signal.aborted) throw this.abortError(timeoutMs);
      throw new UpstreamError(tr('Bad response: disconnected while reading SSE ({why})', { why: String(e?.message || e) }));
    }
    throw new UpstreamError(tr('Bad response: the SSE stream ended without a response with id {id}', { id: JSON.stringify(id) }));
  }

  stop(): void {
    this.stopped = true;
    for (const ac of this.inflight) { try { ac.abort(); } catch {} }
    this.inflight.clear();
    this.sessionId = null;
  }
}

/**
 * 探测一个 HTTP MCP 能不能用：initialize + notifications/initialized + tools/list。
 * 给会话准备阶段调用，在界面上提示"密钥不对 / 连不上 / 有几个工具"。
 */
export async function probeHttpMcp(
  spec: HttpProxySpec,
  opts: { log?: LocalMcpDeps['log']; timeoutMs?: number } = {},
): Promise<{ ok: boolean; toolCount: number; error?: string }> {
  const proxy = new HttpProxy(spec, opts.log || (() => {}));
  const t = opts.timeoutMs;
  try {
    const init = await proxy.call({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'kirolex-probe', version: '1' } },
    }, t);
    if (init?.error) return { ok: false, toolCount: 0, error: String(init.error.message || JSON.stringify(init.error)) };
    const note = await proxy.send({ jsonrpc: '2.0', method: 'notifications/initialized' }, t);
    if (note.error) return { ok: false, toolCount: 0, error: note.error };
    const list = await proxy.call({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, t);
    if (list?.error) return { ok: false, toolCount: 0, error: String(list.error.message || JSON.stringify(list.error)) };
    const tools = list?.result?.tools;
    if (!Array.isArray(tools)) return { ok: false, toolCount: 0, error: tr('Local→upstream ({name}) {why}', { name: spec.name, why: tr('Bad response: tools/list returned no tool list') }) };
    return { ok: true, toolCount: tools.length };
  } catch (e: any) {
    return { ok: false, toolCount: 0, error: tr('Local→upstream ({name}) {why}', { name: spec.name, why: tr('Probe failed: {why}', { why: String(e?.message || e) }) }) };
  } finally {
    proxy.stop();
  }
}

/* ------------------------------------------------------------ HTTP 服务 */

/**
 * 拿着**作废 token** 的请求：状态还是 404（这把钥匙确实不能用了），但要让模型看得懂、日志里查得到。
 *
 * `tools/call` 回 200 + `isError` 的工具结果 —— 只有这样每个 MCP 客户端都会把那句话原样交给模型
 * （404 的 body 有的客户端会丢掉，模型就只看到一个「404」）。别的请求（initialize / tools/list）照旧 404，
 * body 里带同一句 JSON-RPC 错误：对方不能以为自己连上了。
 */
function retiredReply(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  gone: { sessionId: string; reason: string },
  proxyName: string | undefined,
  deps: LocalMcpDeps,
): void {
  const where = proxyName ? ` proxy=${proxyName}` : '';
  if (req.method !== 'POST') {
    deps.log('warn', `kirolex-local 拒绝请求 HTTP 404（token 已作废）sessionId=${gone.sessionId} method=${req.method}${where}`);
    res.writeHead(404).end();
    return;
  }
  let body = '';
  req.on('data', (d) => { body += d; if (body.length > 1024 * 1024) req.destroy(); });
  req.on('end', () => {
    let msg: any;
    try { msg = JSON.parse(body); } catch { msg = null; }
    const one = Array.isArray(msg) ? msg[0] : msg;
    const method = String(one?.method || '?');
    const tool = method === 'tools/call' ? String(one?.params?.name || '') : '';
    const text = unavailableText(tool, gone.reason);
    if (!Array.isArray(msg) && method === 'tools/call' && one?.id !== undefined) {
      deps.log('warn', `kirolex-local 工具调用失败 HTTP 404（token 已作废，回给模型可读错误）sessionId=${gone.sessionId} tool=${tool}${where}`);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        jsonrpc: '2.0', id: one.id, result: { content: [{ type: 'text', text }], isError: true },
      }));
      return;
    }
    deps.log('warn', `kirolex-local 拒绝请求 HTTP 404（token 已作废）sessionId=${gone.sessionId} method=${method}${where}`);
    res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: one?.id ?? null, error: { code: -32001, message: text },
    }));
  });
}

/** 一条会话此刻的工具登记（`snapshotTools` / `restoreTools`）：token、登记的会话、转发配置 */
export interface ToolsSnapshot {
  sessionId: string;
  token: string | null;
  session: LocalMcpSession | null;
  specs: ProxySpec[];
}

export interface LocalMcpServer {
  /** 实际监听的本地端口（只在 127.0.0.1 上）。 */
  port(): number;
  /**
   * 这条会话要转发哪些本机 MCP。每个会一个 `/mcp/<token>/<名字>` 端点。
   * 重复调用会把上一批停掉 —— 换 agent 时转发的集合可能变。
   */
  setProxies(sessionId: string, specs: ProxySpec[]): void;
  /**
   * 等这条会话转发的 **stdio** MCP 就绪（起进程 + 握手 + tools/list），最多 `deadlineMs`；期间起不来的按退避重试。
   * 只返回 stdio 那几个（HTTP 型照旧由 `probeHttpMcp` 在后台探测，不挡会话）。
   */
  readyProxies(sessionId: string, opts?: { deadlineMs?: number }): Promise<ProxyReady[]>;
  /**
   * 执行器要重建（断开再接）之前调：这条会话的转发进程先停放 `FORWARD_PARK_MS`，接下来的 `forget` 不杀它们；
   * 新执行器的 `setProxies` 同一份配置来认领，就不用再冷启动一次。没人认领到点停掉。
   */
  parkProxies(sessionId: string): void;
  /** 登记一条会话，拿到它的 token（URL 里用）。 */
  register(session: LocalMcpSession): string;
  /**
   * 会话没了就作废它的 token。作废的 token 记下「是哪条会话、为什么」（`reason`，给模型看的一句）：
   * 还拿着它的后端再来调工具时回一句看得懂的错误，并在日志里记会话 id 和 HTTP 状态（见 `retiredReply`）。
   */
  forget(sessionId: string, reason?: string): void;
  urlPathFor(sessionId: string): string | undefined;
  /**
   * 记下这条会话此刻的工具登记 —— 一次重连的准备（`register` 换新 token、`setProxies` 换转发）可能半路被放弃
   * （第 8 轮「立刻改道」：起新执行器途中又选回原来的），放弃时 `restoreTools` 还原，留下的旧执行器手里那把 token 继续有效。
   */
  snapshotTools(sessionId: string): ToolsSnapshot;
  /** 还原 `snapshotTools` 记下的那份：这期间新登记的 token 作废，旧 token 恢复有效，转发按旧配置（同一份的接着用） */
  restoreTools(snap: ToolsSnapshot): void;
  stop(): void;
}

/** token → 会话。token 一条会话一个，会话结束即失效。 */
export function newToken(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** 最多记住多少把作废的 token（只为给拿着旧 token 的后端一句看得懂的错误；超了丢最早的）。 */
export const RETIRED_TOKENS_MAX = 256;
/** 作废原因（给模型看）：同一条会话重新登记、拿到了新 token。 */
export const RETIRED_REPLACED = '这条会话的工具连接已经换新（切换了运行位置或重建了执行器），这一条是旧连接。请结束这一轮，用户发下一条消息时会用新连接';
/** 作废原因（给模型看）：执行器断开、会话的工具通道收掉了。 */
export const RETIRED_RELEASED = '这条会话的执行器已经断开，工具连接随之作废。请结束这一轮，用户发下一条消息时会重新连接';

/** 拿着作废 token 调工具时给模型的那句。`local_*` 那几个（远程会话）换个说法，别说成「后台任务工具」。 */
export function unavailableText(tool: string, reason: string): string {
  const what = isSessionTool(tool) ? '会话间工具' : isWakeTool(tool) || !tool ? '后台任务工具' : 'KiroLex 本地工具';
  return `${what}在这条会话暂时不可用：${reason}。`;
}

/**
 * **换运行位置之后收掉旧的那一套** —— 「切到本机之后 bg_run 返回 404」的根因就在这儿。
 *
 * 远程 → 本机时，新执行器（本机）**已经拿着新 token 连上了**，这时才收旧的远程那一套。原来收的方式是
 * `forget(sessionId)` —— 它按会话 id 作废**所有** token，于是刚发给本机执行器的那把也一起作废：
 * tools/list 在 session/new 时已经拿到了（模型看得到 bg_run），之后每一次调用都 404。
 *
 * 所以换位置时 `keepToken`：只停掉上一台机器那批中转代理（本机进程），token 留给新执行器；
 * 真的断开会话（detach / 删除）才 `forget`。
 */
export function releaseSessionTools(
  server: Pick<LocalMcpServer, 'forget' | 'setProxies'> | undefined,
  sessionId: string,
  opts: { keepToken?: boolean; reason?: string } = {},
): void {
  if (!server) return;
  if (opts.keepToken) server.setProxies(sessionId, []);
  else server.forget(sessionId, opts.reason);
}

/** 一份 stdio 转发配置的指纹：命令 / 参数 / env 有一处变了就得换进程。 */
function stdioKey(spec: StdioProxySpec): string {
  const env = Object.entries(spec.env || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify([spec.command, spec.args || [], env]);
}

export function startLocalMcp(deps: LocalMcpDeps, port = 0): Promise<LocalMcpServer> {
  const sessions = new Map<string, LocalMcpSession>();   // token -> session
  /** 作废的 token -> 哪条会话、为什么（只为给还拿着它的后端一句看得懂的错误）。 */
  const retired = new Map<string, { sessionId: string; reason: string }>();
  const retire = (token: string, sessionId: string, reason: string): void => {
    retired.delete(token);
    retired.set(token, { sessionId, reason });
    while (retired.size > RETIRED_TOKENS_MAX) retired.delete(retired.keys().next().value as string);
  };
  /** `<sessionId>\0<名字>` -> 那个被代理的本机 MCP。 */
  const proxies = new Map<string, ForwardProxy>();
  /** 每个 stdio 代理是按哪份配置起的（`setProxies` 据此判断能不能接着用）。 */
  const proxyKeys = new WeakMap<ForwardProxy, string>();
  /** 执行器重建期间停放着的 stdio 代理（见 `parkProxies`）。 */
  const parked = new Map<string, { proxy: StdioProxy; timer: NodeJS.Timeout }>();
  /** 每条会话最后一次 `setProxies` 给的配置（`snapshotTools` 记下、`restoreTools` 还原用） */
  const lastSpecs = new Map<string, ProxySpec[]>();
  const stopProxies = (sessionId: string): void => {
    for (const [k, v] of proxies) {
      if (k.startsWith(`${sessionId}\u0000`)) { v.stop(); proxies.delete(k); }
    }
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    /* `/mcp/<token>` = KiroLex 自己那组工具；`/mcp/<token>/<名字>` = 转发本机那个 MCP */
    const m = /^\/mcp\/([0-9a-f]{32})(?:\/([\w.-]{1,40}))?$/.exec(url.pathname);
    const gone = m && !sessions.has(m[1]) ? retired.get(m[1]) : undefined;
    if (gone) {
      /* 这把 token 发出去过、后来作废了：对方是这条会话的某个后端 —— 说清楚为什么，日志里记下来 */
      retiredReply(req, res, gone, m![2], deps);
      return;
    }
    if (!m || !sessions.has(m[1])) {
      /* 不说为什么：能敲到这个端口的东西不该从错误消息里学到 token 的形状 */
      deps.log('warn', `kirolex-local 拒绝请求 HTTP 404（不认识的地址）sessionId=未知 method=${req.method}`);
      res.writeHead(404).end();
      return;
    }
    const session = sessions.get(m[1])!;
    const proxyName = m[2];
    const proxy = proxyName ? proxies.get(`${session.sessionId}\u0000${proxyName}`) : undefined;
    if (proxyName && !proxy) {
      deps.log('warn', `kirolex-local 拒绝请求 HTTP 404（这条会话没有转发「${proxyName}」）sessionId=${session.sessionId}`);
      res.writeHead(404).end();
      return;
    }
    if (req.method === 'GET') {
      /* 有些客户端会开一条 SSE 通道等服务端主动推。我们没有要推的东西，但也不能报错 —— 挂着即可。 */
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(': ok\n\n');
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 8 * 1024 * 1024) req.destroy(); });
    req.on('end', async () => {
      let msg: any;
      try { msg = JSON.parse(body); } catch {
        res.writeHead(400).end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32700, message: 'parse error' } }));
        return;
      }
      try {
        /* 转发的那些：**原样**送进本机那个 server，把它的答复原样送回 —— 中间不解释语义 */
        /*
          HTTP 型：上游答了（不是 JSON-RPC error）→ `onProxyOk`；**转发本身失败**（连不上 / 超时 / 鉴权 / 会话重建失败，
          `send` 的 error）→ `onProxyFail`，主进程据此重新开始退避探测（已挂上的上游中途掉线也能自己恢复）。
          上游正常答了一个 JSON-RPC error（工具自己报错）不算掉线。
        */
        /* 单条请求被上游业务性拒绝（4xx + JSON-RPC 错误体）时，原样写回的那份 */
        let passBack: ProxyPassthrough | undefined;
        const route = (one: any): Promise<any | null> => {
          if (!proxy) return handleRpc(one, session, deps);
          if (!(proxy instanceof HttpProxy)) return proxy.call(one);
          return proxy.send(one).then(({ answer, error, unavailable, passthrough }) => {
            try {
              /* 只有真的说明上游不可用的失败才进「转发失败 → 后台探测 → 提示」；这一条被上游拒了不算 */
              if (error && unavailable) deps.onProxyFail?.(session.sessionId, proxyName!, error);
              else if (!error && answer && typeof answer === 'object' && !answer.error) deps.onProxyOk?.(session.sessionId, proxyName!);
            } catch { /* 记状态出错不能连累转发 */ }
            if (passthrough && !Array.isArray(msg)) passBack = passthrough;
            return answer;
          });
        };
        const out = Array.isArray(msg)
          ? (await Promise.all(msg.map(route))).filter(Boolean)
          : await route(msg);
        if (passBack) { res.writeHead(passBack.status, { 'content-type': passBack.contentType }).end(passBack.body); return; }
        if (out === null || (Array.isArray(out) && out.length === 0)) { res.writeHead(202).end(); return; }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      } catch (err: any) {
        deps.log('warn', `local mcp 调用失败：${err?.message || err}`);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: String(err?.message || err) },
        }));
      }
    });
  });
  return new Promise((resolve) => {
    /* **只听 127.0.0.1** —— 这是整条通道的第一道边界：外面进不来，只有反向隧道能进 */
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actual = typeof addr === 'object' && addr ? addr.port : port;
      deps.log('info', `local mcp 起在 127.0.0.1:${actual}`);
      resolve({
        port: () => actual,
        register(session) {
          for (const [t, s] of sessions) if (s.sessionId === session.sessionId) { sessions.delete(t); retire(t, s.sessionId, RETIRED_REPLACED); }
          const token = newToken();
          sessions.set(token, session);
          return token;
        },
        setProxies(sessionId, specs) {
          lastSpecs.set(sessionId, [...specs]);
          /*
            同一份配置的 stdio 代理**接着用**（还活着的、或者执行器重建前停放着的）：重连 / 重新准备时
            不再把热着的进程杀掉重起 —— 慢启动的 MCP 每重起一次就是又一次可能的 CONNECT_TIMEOUT。
          */
          const keep = new Map<string, ForwardProxy>();
          for (const spec of specs) {
            if (!spec?.name || spec.type === 'http' || !spec.command) continue;
            const k = `${sessionId}\u0000${spec.name}`;
            const fp = stdioKey(spec);
            const live = proxies.get(k);
            if (live instanceof StdioProxy && proxyKeys.get(live) === fp) { keep.set(k, live); continue; }
            const parkedOne = parked.get(k);
            if (parkedOne && proxyKeys.get(parkedOne.proxy) === fp) {
              clearTimeout(parkedOne.timer);
              parked.delete(k);
              keep.set(k, parkedOne.proxy);
            }
          }
          for (const [k, v] of proxies) {
            if (k.startsWith(`${sessionId}\u0000`) && keep.get(k) !== v) { v.stop(); proxies.delete(k); }
          }
          for (const spec of specs) {
            if (!spec?.name) continue;
            const k = `${sessionId}\u0000${spec.name}`;
            if (spec.type === 'http') {
              if (!spec.url) continue;
              proxies.set(k, new HttpProxy(spec, deps.log));
              continue;
            }
            if (!spec.command) continue;
            const kept = keep.get(k);
            if (kept) { proxies.set(k, kept); continue; }
            const name = spec.name;
            const p: StdioProxy = new StdioProxy(spec, deps.log, {
              retry: deps.forwardRetry,
              decodeStderr: deps.decodeStderr,
              onState: (state, reason) => {
                /* 已经被换掉 / 停放着的那个报的不算：会话现在用的不是它 */
                if (proxies.get(k) !== p) return;
                deps.onProxyState?.(sessionId, name, state, reason);
              },
            });
            proxyKeys.set(p, stdioKey(spec));
            proxies.set(k, p);
          }
        },
        async readyProxies(sessionId, opts = {}) {
          const deadline = opts.deadlineMs ?? FORWARD_READY_DEADLINE_MS;
          const mine = [...proxies].filter(([k, v]) => k.startsWith(`${sessionId}\u0000`) && v instanceof StdioProxy);
          return Promise.all(mine.map(([, v]) => (v as StdioProxy).ready(deadline)));
        },
        parkProxies(sessionId) {
          for (const [k, v] of proxies) {
            if (!k.startsWith(`${sessionId}\u0000`) || !(v instanceof StdioProxy)) continue;
            proxies.delete(k);
            const old = parked.get(k);
            if (old) { clearTimeout(old.timer); old.proxy.stop(); }
            const timer = setTimeout(() => { if (parked.get(k)?.proxy === v) { parked.delete(k); v.stop(); } }, FORWARD_PARK_MS);
            timer.unref?.();
            parked.set(k, { proxy: v, timer });
          }
        },
        forget(sessionId, reason) {
          for (const [t, s] of sessions) if (s.sessionId === sessionId) { sessions.delete(t); retire(t, sessionId, reason || RETIRED_RELEASED); }
          /* 会话没了，那个浏览器也不该继续开着 */
          stopProxies(sessionId);
          lastSpecs.delete(sessionId);
        },
        snapshotTools(sessionId) {
          for (const [t, s] of sessions) if (s.sessionId === sessionId) return { sessionId, token: t, session: s, specs: [...(lastSpecs.get(sessionId) || [])] };
          return { sessionId, token: null, session: null, specs: [...(lastSpecs.get(sessionId) || [])] };
        },
        restoreTools(snap) {
          const sid = snap.sessionId;
          for (const [t, s] of sessions) if (s.sessionId === sid && t !== snap.token) { sessions.delete(t); retire(t, sid, RETIRED_REPLACED); }
          if (snap.token && snap.session) { retired.delete(snap.token); sessions.set(snap.token, snap.session); }
          (this as LocalMcpServer).setProxies(sid, snap.specs);
        },
        urlPathFor(sessionId) {
          for (const [t, s] of sessions) if (s.sessionId === sessionId) return `/mcp/${t}`;
          return undefined;
        },
        stop() {
          for (const [, v] of proxies) v.stop();
          proxies.clear();
          for (const [, v] of parked) { clearTimeout(v.timer); v.proxy.stop(); }
          parked.clear();
          try { server.close(); } catch {}
        },
      });
    });
  });
}
