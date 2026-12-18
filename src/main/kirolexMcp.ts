/**
 * **kirolex-mcp** —— 本机 stdio MCP 服务器，让 Amazon Quick 桌面版（本地连接器）等外部 MCP 客户端读 / 搜 / 发消息到 KiroLex 会话。
 *
 * 怎么跑：用 KiroLex 自带的 Electron 当 node（`ELECTRON_RUN_AS_NODE=1 <KiroLex 可执行文件> ~/.kirolex/bin/kirolex-mcp.js`），
 * 不要求另装 node。KiroLex 每次启动把这份（编译后的 dist/main/kirolexMcp.js）拷到 `~/.kirolex/bin/kirolex-mcp.js`，
 * 并写一份可导入的配置 `~/.kirolex/kirolex-mcp.json`（index.ts `installKirolexMcp`）。
 *
 * - token 由这里自己从 `~/.kirolex/control.json` 读（每次调用现读：KiroLex 重启、标准版 / advanced 换着开都跟得上），
 *   不出现在命令参数、客户端配置、输出、日志里。
 * - KiroLex 没在运行（control.json 不在 / 那个 pid 没了 / 连不上）→ 工具回「KiroLex 未运行」。
 * - 读 / 发各有一个开关（设置 → ⚙️ 其他功能，默认都关），关着时回的错误说怎么打开。
 *
 * **只用 node 内置模块，仓库里只 import 纯数据的 extMcpTools.ts** —— 两份会一起被拷到 ~/.kirolex/bin/ 去跑。
 * Windows 上 Quick 里填的是系统的 cmd.exe + 启动入口 kirolex-mcp.cmd（便携版每次解压的位置可能不同，见 extMcp.ts windowsLauncher）。
 * 协议：MCP stdio（每行一条 JSON-RPC 2.0）。只实现 initialize / ping / tools/list / tools/call。
 * 工具清单由正在运行的 KiroLex 决定（`GET /ext-mcp/tools`，标准版 / advanced 各列各的），连不上 / 出错时退回内置的 4 个；
 * 内置 4 个走各自的路由，不认识的工具名一律转发 `POST /ext-mcp/call`，由 KiroLex 决定支持与否。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EXT_MCP_TOOLS as TOOLS } from './extMcpTools.ts';

const SERVER_NAME = 'kirolex-mcp';
const SERVER_VERSION = '1.0.0';
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const READ_SWITCH = '「允许外部 MCP 客户端读取会话」';
const SEND_SWITCH = '「允许外部 MCP 客户端发消息」';
const WHERE = 'KiroLex → 设置 → ⚙️ 其他功能';

function controlFile(): string {
  return path.join(os.homedir(), '.kirolex', 'control.json');
}

/* ───────────────────────── 控制入口 ───────────────────────── */

class ToolError extends Error {}

const NOT_RUNNING = 'KiroLex 未运行：没有找到正在运行的 KiroLex（~/.kirolex/control.json 不在、对应进程已退出或连不上）。请先打开 KiroLex 再试。';

function readControl(): { port: number; token: string; pid: number } {
  let raw: any;
  try { raw = JSON.parse(fs.readFileSync(controlFile(), 'utf8')); } catch { throw new ToolError(NOT_RUNNING); }
  const port = Number(raw?.port);
  const pid = Number(raw?.pid);
  if (!Number.isInteger(port) || port <= 0 || typeof raw?.token !== 'string' || !raw.token) throw new ToolError(NOT_RUNNING);
  if (Number.isInteger(pid) && pid > 0) {
    try { process.kill(pid, 0); } catch (err: any) { if (err?.code !== 'EPERM') throw new ToolError(NOT_RUNNING); }
  }
  return { port, token: raw.token, pid };
}

function call(method: 'GET' | 'POST', pathAndQuery: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; json: any }> {
  const ctl = readControl();
  const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: ctl.port, method, path: pathAndQuery,
      headers: { Authorization: `Bearer ${ctl.token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        let json: any = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode || 0, json });
      });
      res.on('error', () => reject(new ToolError(NOT_RUNNING)));
    });
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', (err: any) => reject(new ToolError(err?.message === 'timeout' ? 'KiroLex 没有及时响应（30 秒），稍后再试。' : NOT_RUNNING)));
    if (data) req.write(data);
    req.end();
  });
}

/** 控制入口回的错误码 → 给模型 / 用户看的话 */
function explain(status: number, json: any): string {
  const code = String(json?.error || '');
  switch (code) {
    case 'read-disabled': return `KiroLex 没有允许外部 MCP 客户端读取会话（默认关）。请在 ${WHERE} 里打开${READ_SWITCH}后再试。`;
    case 'send-disabled': return `KiroLex 没有允许外部 MCP 客户端发消息（默认关）。请在 ${WHERE} 里打开${SEND_SWITCH}（它依赖${READ_SWITCH}，两个都要开）后再试。`;
    case 'not-found': return '没有这条会话（不存在或已删除）。用 list_sessions 找 id。';
    case 'no-message': return '这条会话里没有这个 id 的消息（可能被回滚了）。不给 around 就读最近的。';
    case 'archived': return '这条会话已归档，不能发消息（可以读）。请用户先在 KiroLex 里把它移出归档。';
    case 'advanced-flow': return '这条会话属于 KiroLex Advanced 的 flow，不能从外部发消息（可以读）。';
    case 'slash-command': return '不能发斜杠命令（/clear、/stop、/model …）：它们是 KiroLex 界面自己的操作，不是消息。';
    case 'too-long': return 'text 太长：单条最多 20000 字。拆成几条，或写进文件再让会话去读。';
    case 'empty-text': return 'text 不能是空的。';
    case 'bad-mode': return 'mode 只能是 auto 或 next。';
    case 'bad-wait-reply': return 'waitReply 要是 true / false。';
    case 'bad-json': return '参数格式不对。';
    case 'too-large': return '请求太大。';
    case 'empty-query': return 'search_sessions 需要 query（要找的文字）。';
    case 'bad-since': return 'since 看不懂：给 ISO 日期 / 时间（如 2026-12-01 或 2026-12-01T08:00），或毫秒时间戳。';
    case 'search-unavailable': return '这台机器上的内容搜索现在不可用。';
    case 'steer-failed': return `会话正在回答，但没能把这条追加进它这一轮（${String(json?.reason || '未知原因')}）。会话那边没有收到；消息在 KiroLex 里标红等用户处理。可以稍后用 mode: "next" 重发。`;
    case 'ui-not-ready': return 'KiroLex 的窗口还没就绪（没打开 / 正在刷新），没发出去。稍后再试。';
    case 'ui-timeout': return 'KiroLex 界面 15 秒没回应 —— 可能已经发出去了，先用 read_session 看一眼再决定要不要重发。';
    case 'loop-running': return '这条会话正被一个循环占着，没发。等循环跑完或用户停掉之后再发。';
    case 'unauthorized': return 'KiroLex 刚刚重启过（凭据已更换），请重试一次。';
    case 'not found': return '正在运行的 KiroLex 版本太旧，不支持外部 MCP 客户端。请更新 KiroLex。';
    default: return `KiroLex 返回错误（${status}${code ? ` ${code}` : ''}）。`;
  }
}

function q(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') sp.set(k, String(v));
  const s = sp.toString();
  return s ? `?${s}` : '';
}

function needId(args: any): string {
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (!id) throw new ToolError('需要 id（会话 id，用 list_sessions 找）。');
  return id;
}

function dur(sec: number): string {
  return sec % 60 === 0 ? `${sec / 60} 分钟` : `${sec} 秒`;
}

async function runTool(name: string, args: any): Promise<string> {
  const ok = (r: { status: number; json: any }) => {
    if (r.status !== 200 || !r.json?.ok) throw new ToolError(explain(r.status, r.json));
    return r.json;
  };
  switch (name) {
    case 'list_sessions': {
      const j = ok(await call('GET', `/ext-mcp/sessions${q({ q: typeof args?.query === 'string' ? args.query.trim() : '' })}`));
      return JSON.stringify({ app: j.app, sessions: j.sessions, ...(j.more ? { more: j.more, note: `还有 ${j.more} 条没列，给 query 缩小范围。` } : {}) }, null, 1);
    }
    case 'read_session': {
      const id = needId(args);
      const j = ok(await call('GET', `/ext-mcp/sessions/${encodeURIComponent(id)}/read${q({ n: args?.n, around: typeof args?.around === 'string' ? args.around.trim() : '' })}`));
      return JSON.stringify({ app: j.app, session: j.session, messages: j.messages }, null, 1);
    }
    case 'search_sessions': {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) throw new ToolError(explain(400, { error: 'empty-query' }));
      const j = ok(await call('GET', `/ext-mcp/search${q({
        query, sessionId: typeof args?.sessionId === 'string' ? args.sessionId.trim() : '', since: args?.since, limit: args?.limit,
      })}`));
      return JSON.stringify({ app: j.app, hits: j.hits }, null, 1);
    }
    case 'send_to_session': {
      const id = needId(args);
      if (typeof args?.text !== 'string') throw new ToolError(explain(400, { error: 'empty-text' }));
      const waitReply = args?.waitReply === true;
      const body = {
        text: args.text,
        ...(args?.mode !== undefined ? { mode: args.mode } : {}),
        ...(args?.waitReply !== undefined ? { waitReply: args.waitReply } : {}),
        ...(args?.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
      };
      /* 等回复时这次请求要挂到这一轮结束（最多 30 分钟）：不设 HTTP 超时 */
      const j = ok(await call('POST', `/ext-mcp/sessions/${encodeURIComponent(id)}/send`, body, waitReply ? 0 : 30_000));
      const routed = ({ sent: '会话空闲，已直接发出', steer: '会话正在回答，已追加进它这一轮', queued: '已排进会话的队列，这一轮结束后发' } as Record<string, string>)[j.routed] || j.routed;
      if (!j.wait) return JSON.stringify({ status: 'sent', routed: j.routed, messageId: j.messageId, note: `${routed}。要看回复用 read_session，或下次带 waitReply: true。` }, null, 1);
      const w = j.wait;
      const t = Number(args?.timeoutSec);
      const waited = Number.isFinite(t) && t > 0 ? Math.min(1800, Math.max(1, Math.round(t))) : 600;
      const note = ({
        replied: '这一轮结束了，reply 是它的回复。',
        interrupted: '这一轮中途断了（连接断开 / 执行器退出），没有做完；reply 是已产出的部分。',
        timeout: `等了 ${dur(waited)}，会话仍在运行；reply 是目前已有的部分。之后用 read_session 看完整回复。`,
        gone: '还没回复，这条会话就被删除了。',
        aborted: '等待被取消。',
      } as Record<string, string>)[w.status] || '';
      return JSON.stringify({ status: w.status, routed: j.routed, messageId: j.messageId, reply: w.reply, note }, null, 1);
    }
    default: {
      const r = await call('POST', '/ext-mcp/call', { name, arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {} });
      /* 还没有 /ext-mcp/call 的旧版 KiroLex */
      if (r.status === 404 && r.json?.error === 'not found') throw new ToolError(`这个版本的 KiroLex 不支持 ${name}。`);
      const j = ok(r);
      if (j.isError) throw new ToolError(String(j.text || `这个版本的 KiroLex 不支持 ${name}。`));
      return String(j.text ?? '');
    }
  }
}

/** 工具清单：问正在运行的 KiroLex；没运行 / 开关关着 / 旧版 / 出错 → 内置的 4 个 */
async function listTools(): Promise<unknown[]> {
  try {
    const r = await call('GET', '/ext-mcp/tools', undefined, 5_000);
    if (r.status === 200 && r.json?.ok && Array.isArray(r.json.tools)) return r.json.tools;
  } catch { /* 退回内置 */ }
  return TOOLS;
}

/* ───────────────────────── MCP stdio ───────────────────────── */

function write(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handle(msg: any): Promise<void> {
  const isRequest = msg && typeof msg === 'object' && 'id' in msg && msg.id !== null && typeof msg.method === 'string';
  if (!isRequest) return; // 通知（notifications/initialized、cancelled…）和回包不用回
  const reply = (result: unknown) => write({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code: number, message: string) => write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'initialize': {
      const asked = String(msg.params?.protocolVersion || '');
      return reply({
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        instructions: '读 / 搜 / 发消息到用户本机的 KiroLex 会话。先 list_sessions 或 search_sessions 找到会话，再 read_session / send_to_session。',
      });
    }
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: await listTools() });
    case 'tools/call': {
      const name = String(msg.params?.name || '');
      if (!name) return fail(-32602, 'Unknown tool: ');
      try {
        const text = await runTool(name, msg.params?.arguments ?? {});
        return reply({ content: [{ type: 'text', text }] });
      } catch (err: any) {
        const text = err instanceof ToolError ? err.message : `kirolex-mcp 内部错误：${String(err?.message || err)}`;
        return reply({ content: [{ type: 'text', text }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buf += chunk;
  for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
    const line = buf.slice(0, nl).replace(/\r$/, '').trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg: any;
    try { msg = JSON.parse(line); } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); continue; }
    void handle(msg).catch(() => { /* 已在 handle 里回过 */ });
  }
});
process.stdin.on('end', () => process.exit(0));
