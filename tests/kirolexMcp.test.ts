import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createControlServer, type ControlServer, type ExtMcpAccess } from '../src/main/controlServer.ts';
import {
  EXT_MCP_SOURCE_ID, EXT_WAIT_MAX_SEC, checkExtSendArgs, extMcpHeader, isExtMcpSource, waitForExtReply, windowsLauncher,
  type ExtSessionSummary,
} from '../src/main/extMcp.ts';
import { findReply, parseHeader, sessionSegments, splitSessionHeader } from '../src/main/sessionCalls.ts';
import type { TranscriptLike } from '../src/main/controlSessions.ts';
import { extMcpConnectorFor, installKirolexMcpFiles } from '../src/main/extMcpInstall.ts';
import ts from 'typescript';

/*
 * kirolex-mcp：Amazon Quick 等外部 MCP 客户端经本机 stdio MCP 服务器读 / 搜 / 发消息到 KiroLex 会话。
 * 这里用一个最小的 MCP stdio 客户端起真的 kirolex-mcp（src/main/kirolexMcp.ts），对一个真的控制入口（createControlServer +
 * 假的 ExtMcpAccess）跑 initialize / tools/list / 每个工具；钉住：两个开关关着时的错误、token 不出现在任何输出、waitReply 超时路径。
 */

const ROOT = path.join(import.meta.dirname, '..');
const SCRIPT = path.join(ROOT, 'src', 'main', 'kirolexMcp.ts');

/* ───────────────────────── 假会话 ───────────────────────── */

function fakeSessions() {
  const summaries: ExtSessionSummary[] = [
    { id: 's_1_alpha', title: '周报整理', project: 'office', engine: 'kiro', location: 'local', busy: false, archived: false, lastActivity: '2026-12-17T01:00:00.000Z' },
    { id: 's_2_beta', title: 'agent board 修复', project: 'board', engine: 'claude', location: 'dev-box', busy: true, archived: false, lastActivity: '2026-12-16T01:00:00.000Z' },
    { id: 's_3_old', title: '旧会话', project: null, engine: 'codex', location: 'local', busy: false, archived: true, lastActivity: null },
    { id: 's_4_flow', title: 'flow 主会话', project: 'flows', engine: 'kiro', location: 'local', busy: false, archived: false, lastActivity: null, advancedFlow: true },
  ];
  const transcripts = new Map<string, TranscriptLike[]>(summaries.map((s) => [s.id, [
    { id: `${s.id}_u1`, role: 'user', content: `你好 ${s.title}`, ts: 1000 },
    { id: `${s.id}_a1`, role: 'assistant', content: '收到', ts: 2000, toolCalls: [{ title: 'read file', content: 'SECRET OUTPUT' }] },
  ]]));
  const busy = new Set<string>(['s_2_beta']);
  const sent: Array<{ id: string; text: string; mode: string }> = [];
  /** 正在流式生成、还没落盘的回答（真的主进程里是 entry.assistantBuf，整轮结束才写进 transcript） */
  const live = new Map<string, string>();
  /** 发出去之后怎么办：'reply' = 落盘这条 + 一条回复、空下来；'hang' = 一直忙，回答只生成了一半、还在缓冲里没落盘 */
  let behaviour: 'reply' | 'hang' = 'reply';
  const flags = { read: false, send: false };
  const logs: string[] = [];
  const access: ExtMcpAccess = {
    readEnabled: () => flags.read,
    sendEnabled: () => flags.read && flags.send,
    app: () => 'standard',
    list: () => summaries.filter((s) => !s.advancedFlow),
    get: (id) => summaries.find((s) => s.id === id) ?? null,
    transcript: (id) => transcripts.get(id) ?? [],
    search: async (q) => (q.query === '周报' ? q.sessions.filter((id) => id === 's_1_alpha').map((id) => ({ sessionId: id, messageId: `${id}_u1`, role: 'user', ts: 1000, snippet: '你好 周报整理' })) : []),
    send: async (id, text, mode) => {
      sent.push({ id, text, mode });
      const list = transcripts.get(id)!;
      list.push({ id: `user_xs_${Date.now()}`, role: 'user', content: text, ts: Date.now() });
      if (behaviour === 'reply') {
        list.push({ id: `a_${Date.now()}`, role: 'assistant', content: '这是回复', ts: Date.now() });
      } else {
        busy.add(id);
        live.set(id, '正在生成的前半段回答');
      }
      return { ok: true, messageId: `user_xs_${Date.now()}`, routed: 'sent' };
    },
    isBusy: (id) => busy.has(id),
    liveReply: (id) => live.get(id) ?? '',
    log: (m) => logs.push(m),
    pollMs: 20,
  };
  return { access, flags, sent, logs, busy, setBehaviour: (b: 'reply' | 'hang') => { behaviour = b; } };
}

/* ───────────────────────── 最小 MCP stdio 客户端 ───────────────────────── */

function mcpClient(home: string, cmd: { command: string; args: string[]; env?: Record<string, string> } = { command: process.execPath, args: [SCRIPT] }) {
  const child: ChildProcessWithoutNullStreams = spawn(cmd.command, cmd.args, {
    env: { ...process.env, HOME: home, USERPROFILE: home, ...(cmd.env || {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  let buf = '';
  let nextId = 1;
  const waiters = new Map<number, (msg: any) => void>();
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => { err += c; });
  child.stdout.on('data', (c: string) => {
    out += c;
    buf += c;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiters.get(msg.id)?.(msg);
      waiters.delete(msg.id);
    }
  });
  const request = (method: string, params?: unknown, timeoutMs = 20_000): Promise<any> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等 ${method} 的回包超时；stderr=${err}`)), timeoutMs);
      waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) })}\n`);
    });
  };
  const notify = (method: string) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  const callTool = async (name: string, args: unknown) => (await request('tools/call', { name, arguments: args })).result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  const close = () => new Promise<void>((done) => { child.once('exit', () => done()); child.stdin.end(); });
  return { request, notify, callTool, close, output: () => out + err };
}

describe('kirolex-mcp ↔ 控制入口 /ext-mcp/…', () => {
  let home = '';
  let srv: ControlServer;
  let fake: ReturnType<typeof fakeSessions>;
  let client: ReturnType<typeof mcpClient>;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-mcp-'));
    fake = fakeSessions();
    srv = await createControlServer({ onQuit: () => {}, file: path.join(home, '.kirolex', 'control.json'), extMcp: fake.access });
    client = mcpClient(home);
  });
  after(async () => {
    await client.close();
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('initialize：回服务器信息和 tools 能力，协议版本按客户端的来', async () => {
    const r = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(r.result.protocolVersion, '2025-03-26');
    assert.equal(r.result.serverInfo.name, 'kirolex-mcp');
    assert.ok(r.result.capabilities.tools);
    client.notify('notifications/initialized');
    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});
  });

  test('tools/list：正好 4 个工具，inputSchema 的必填项和类型对', async () => {
    const r = await client.request('tools/list');
    const tools = r.result.tools as Array<{ name: string; inputSchema: any; description: string }>;
    assert.deepEqual(tools.map((x) => x.name).sort(), ['list_sessions', 'read_session', 'search_sessions', 'send_to_session']);
    const by = Object.fromEntries(tools.map((x) => [x.name, x.inputSchema]));
    for (const s of Object.values(by)) assert.equal(s.type, 'object');
    assert.equal(by.list_sessions.properties.query.type, 'string');
    assert.equal(by.list_sessions.required, undefined);
    assert.deepEqual(by.read_session.required, ['id']);
    assert.equal(by.read_session.properties.n.maximum, 50);
    assert.equal(by.read_session.properties.around.type, 'string');
    assert.deepEqual(by.search_sessions.required, ['query']);
    assert.deepEqual(Object.keys(by.search_sessions.properties).sort(), ['limit', 'query', 'sessionId', 'since']);
    assert.deepEqual(by.send_to_session.required, ['id', 'text']);
    assert.deepEqual(by.send_to_session.properties.mode.enum, ['auto', 'next']);
    assert.equal(by.send_to_session.properties.waitReply.type, 'boolean');
    assert.equal(by.send_to_session.properties.timeoutSec.maximum, 1800);
  });

  test('两个开关都关着：读 / 搜 / 发都回明确的错误，说怎么打开', async () => {
    fake.flags.read = false; fake.flags.send = false;
    for (const [name, args] of [['list_sessions', {}], ['read_session', { id: 's_1_alpha' }], ['search_sessions', { query: '周报' }]] as const) {
      const r = await client.callTool(name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.content[0].text, /允许外部 MCP 客户端读取会话/);
      assert.match(r.content[0].text, /其他功能/);
    }
    const s = await client.callTool('send_to_session', { id: 's_1_alpha', text: 'hi' });
    assert.equal(s.isError, true);
    assert.match(s.content[0].text, /允许外部 MCP 客户端读取会话/);
    assert.equal(fake.sent.length, 0);
  });

  test('只开读：发消息回「允许外部 MCP 客户端发消息」没开（依赖读）', async () => {
    fake.flags.read = true; fake.flags.send = false;
    const s = await client.callTool('send_to_session', { id: 's_1_alpha', text: 'hi' });
    assert.equal(s.isError, true);
    assert.match(s.content[0].text, /允许外部 MCP 客户端发消息/);
    assert.equal(fake.sent.length, 0);
  });

  test('list_sessions：带 app、各字段齐；query 按标题 / 项目 / id 前缀过滤', async () => {
    fake.flags.read = true;
    const all = JSON.parse((await client.callTool('list_sessions', {})).content[0].text);
    assert.equal(all.app, 'standard');
    assert.equal(all.sessions.length, 3);
    const beta = all.sessions.find((s: any) => s.id === 's_2_beta');
    assert.deepEqual(Object.keys(beta).sort(), ['archived', 'busy', 'engine', 'id', 'lastActivity', 'location', 'project', 'title']);
    assert.equal(beta.busy, true);
    assert.equal(beta.location, 'dev-box');
    const byTitle = JSON.parse((await client.callTool('list_sessions', { query: '周报' })).content[0].text);
    assert.deepEqual(byTitle.sessions.map((s: any) => s.id), ['s_1_alpha']);
    const byProject = JSON.parse((await client.callTool('list_sessions', { query: 'board' })).content[0].text);
    assert.deepEqual(byProject.sessions.map((s: any) => s.id), ['s_2_beta']);
    const byId = JSON.parse((await client.callTool('list_sessions', { query: 's_3_o' })).content[0].text);
    assert.deepEqual(byId.sessions.map((s: any) => s.id), ['s_3_old']);
  });

  test('read_session：格式同 tail（工具调用只给一行标题，不给输出）；around 读那条前后；不存在的回错误', async () => {
    const r = JSON.parse((await client.callTool('read_session', { id: 's_1_alpha', n: 5 })).content[0].text);
    assert.equal(r.session.id, 's_1_alpha');
    assert.deepEqual(r.messages.map((m: any) => m.role), ['user', 'assistant']);
    assert.equal(r.messages[1].text, '[tool] read file\n收到');
    assert.ok(!JSON.stringify(r).includes('SECRET OUTPUT'));
    const a = JSON.parse((await client.callTool('read_session', { id: 's_1_alpha', n: 1, around: 's_1_alpha_a1' })).content[0].text);
    assert.deepEqual(a.messages.map((m: any) => m.id), ['s_1_alpha_a1']);
    const missing = await client.callTool('read_session', { id: 's_9_none' });
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /没有这条会话/);
    // advanced flow 会话：读得到
    const flow = await client.callTool('read_session', { id: 's_4_flow' });
    assert.equal(flow.isError, undefined);
  });

  test('search_sessions：走注入的 index.db 查询，带标题、ISO 时间；since 看不懂回错误', async () => {
    const r = JSON.parse((await client.callTool('search_sessions', { query: '周报' })).content[0].text);
    assert.deepEqual(r.hits, [{ sessionId: 's_1_alpha', title: '周报整理', messageId: 's_1_alpha_u1', role: 'user', ts: new Date(1000).toISOString(), snippet: '你好 周报整理' }]);
    const bad = await client.callTool('search_sessions', { query: '周报', since: 'not a date' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /since/);
  });

  test('send_to_session：带「📨 来自 Quick（外部 MCP）」来源标记发出；斜杠命令 / 超长 / 归档 / advanced flow 拒绝', async () => {
    fake.flags.read = true; fake.flags.send = true;
    const ok = JSON.parse((await client.callTool('send_to_session', { id: 's_1_alpha', text: '帮我总结一下' })).content[0].text);
    assert.equal(ok.status, 'sent');
    assert.equal(ok.routed, 'sent');
    const last = fake.sent.at(-1)!;
    assert.equal(last.mode, 'auto');
    const header = parseHeader(last.text);
    assert.equal(header?.sessionId, EXT_MCP_SOURCE_ID);
    assert.equal(header?.depth, 0);
    assert.ok(header?.callId);
    assert.ok(last.text.endsWith('\n帮我总结一下'));
    const before = fake.sent.length;
    for (const [args, re] of [
      [{ id: 's_1_alpha', text: '/clear' }, /斜杠命令/],
      [{ id: 's_1_alpha', text: 'x'.repeat(20001) }, /20000/],
      [{ id: 's_3_old', text: 'hi' }, /已归档/],
      [{ id: 's_4_flow', text: 'hi' }, /Advanced/],
      [{ id: 's_1_alpha', text: 'hi', mode: 'now' }, /mode/],
    ] as const) {
      const r = await client.callTool('send_to_session', args);
      assert.equal(r.isError, true, JSON.stringify(args).slice(0, 60));
      assert.match(r.content[0].text, re);
    }
    assert.equal(fake.sent.length, before, '被拒的一条都没发');
  });

  test('send_to_session waitReply：这一轮结束后返回回复', async () => {
    fake.setBehaviour('reply');
    const r = JSON.parse((await client.callTool('send_to_session', { id: 's_1_alpha', text: '现在几点', waitReply: true, timeoutSec: 30 })).content[0].text);
    assert.equal(r.status, 'replied');
    assert.equal(r.reply, '这是回复');
  });

  test('send_to_session waitReply 超时：返回已有的部分 + 「仍在运行」', async () => {
    fake.setBehaviour('hang');
    const t0 = Date.now();
    const r = JSON.parse((await client.callTool('send_to_session', { id: 's_1_alpha', text: '慢慢来', waitReply: true, timeoutSec: 1 })).content[0].text);
    assert.equal(r.status, 'timeout');
    assert.match(r.note, /仍在运行/);
    // 盘上只有发出去的那条（回答还在流式生成、没落盘）：已生成的部分要带回来
    assert.equal(r.reply, '正在生成的前半段回答');
    assert.ok(Date.now() - t0 >= 900, '真的等到了期限');
  });

  test('日志：每次调用一行 tool=… session=… -> …，不记正文', () => {
    assert.ok(fake.logs.some((l) => /^tool=list_sessions session=- -> \d+$/.test(l)));
    assert.ok(fake.logs.some((l) => /^tool=read_session session=s_1_alpha -> 2$/.test(l)));
    assert.ok(fake.logs.some((l) => /^tool=send_to_session session=s_1_alpha -> sent chars=\d+ mode=auto$/.test(l)));
    assert.ok(fake.logs.some((l) => /^tool=send_to_session session=s_1_alpha -> sent wait=timeout /.test(l)));
    assert.ok(fake.logs.some((l) => / -> 403 read-disabled$/.test(l)));
    const all = fake.logs.join('\n');
    assert.ok(!all.includes('帮我总结一下'));
    assert.ok(!all.includes(srv.token));
  });

  test('token 不出现在 kirolex-mcp 的任何输出（stdout / stderr）里', () => {
    assert.ok(client.output().length > 0);
    assert.ok(!client.output().includes(srv.token));
  });
});

describe('kirolex-mcp：KiroLex 没在运行', () => {
  test('control.json 不在 → 工具回「KiroLex 未运行」', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-mcp-off-'));
    const client = mcpClient(home);
    try {
      await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
      const r = await client.callTool('list_sessions', {});
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /KiroLex 未运行/);
    } finally {
      await client.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('control.json 里的 pid 已经没了 / 端口连不上 → 也是「KiroLex 未运行」，不泄露 token', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-mcp-stale-'));
    fs.mkdirSync(path.join(home, '.kirolex'));
    const token = 'deadbeef'.repeat(8);
    // 端口 1 上没人听；pid 取当前进程（活着）→ 走「连不上」那条
    fs.writeFileSync(path.join(home, '.kirolex', 'control.json'), JSON.stringify({ port: 1, token, pid: process.pid }));
    const client = mcpClient(home);
    try {
      const r = await client.callTool('read_session', { id: 's_1_alpha' });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /KiroLex 未运行/);
      assert.ok(!client.output().includes(token));
    } finally {
      await client.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('kirolex-mcp：工具清单由正在运行的 KiroLex 提供（/ext-mcp/tools、/ext-mcp/call）', () => {
  let home = '';
  let srv: ControlServer;
  let fake: ReturnType<typeof fakeSessions>;
  let client: ReturnType<typeof mcpClient>;
  const extra = { on: false };
  const calls: Array<Record<string, unknown>> = [];
  const BUILTIN = ['list_sessions', 'read_session', 'search_sessions', 'send_to_session'];

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-mcp-tools-'));
    fake = fakeSessions();
    fake.access.tools = [
      {
        def: { name: 'start_flow', description: '假的扩展工具', inputSchema: { type: 'object', properties: { flow: { type: 'string' } } } },
        call: async (args) => { calls.push(args); return { text: `started ${String(args.flow)}` }; },
      },
      {
        def: { name: 'gated_tool', description: '有自己开关的扩展工具', inputSchema: { type: 'object', properties: {} } },
        enabled: () => extra.on,
        disabledHint: '请打开「gated 开关」',
        call: async () => ({ text: 'gated ok' }),
      },
      // 和内置重名：忽略，不会重复出现、也不会顶掉内置的
      { def: { name: 'list_sessions', description: '冒名', inputSchema: { type: 'object' } }, call: async () => ({ text: 'fake' }) },
    ];
    srv = await createControlServer({ onQuit: () => {}, file: path.join(home, '.kirolex', 'control.json'), extMcp: fake.access });
    client = mcpClient(home);
    await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
  });
  after(async () => {
    await client.close();
    await srv.close();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const names = async () => ((await client.request('tools/list')).result.tools as Array<{ name: string }>).map((t) => t.name);

  test('读开关关着（/ext-mcp/tools 回 403）→ 退回内置的 4 个', async () => {
    fake.flags.read = false; fake.flags.send = false;
    assert.deepEqual((await names()).sort(), [...BUILTIN].sort());
  });

  test('只开读：清单来自 KiroLex —— 不含 send_to_session、含注册的扩展工具、不含开关关着的扩展工具、重名的不重复', async () => {
    fake.flags.read = true; fake.flags.send = false; extra.on = false;
    const list = await names();
    assert.deepEqual(list, ['list_sessions', 'read_session', 'search_sessions', 'start_flow']);
    const desc = ((await client.request('tools/list')).result.tools as Array<{ name: string; description: string }>).find((t) => t.name === 'list_sessions')!.description;
    assert.notEqual(desc, '冒名');
  });

  test('读 + 发都开、扩展工具开关开：都列出来', async () => {
    fake.flags.read = true; fake.flags.send = true; extra.on = true;
    assert.deepEqual(await names(), [...BUILTIN, 'start_flow', 'gated_tool']);
  });

  test('不认识的工具名转发 /ext-mcp/call：注册了的由主进程执行，参数原样带过去', async () => {
    fake.flags.read = true;
    const r = await client.callTool('start_flow', { flow: 'weekly' });
    assert.equal(r.isError, undefined);
    assert.equal(r.content[0].text, 'started weekly');
    assert.deepEqual(calls.at(-1), { flow: 'weekly' });
    assert.ok(fake.logs.some((l) => l === 'tool=start_flow session=- -> ok'));
  });

  test('主进程没注册的工具 → isError「这个版本的 KiroLex 不支持 <name>」', async () => {
    fake.flags.read = true;
    const r = await client.callTool('no_such_tool', {});
    assert.equal(r.isError, true);
    assert.equal(r.content[0].text, '这个版本的 KiroLex 不支持 no_such_tool。');
  });

  test('扩展工具自己的开关关着 → isError + 它的提示；读开关关着 → 回读开关的提示', async () => {
    fake.flags.read = true; extra.on = false;
    const g = await client.callTool('gated_tool', {});
    assert.equal(g.isError, true);
    assert.match(g.content[0].text, /gated 开关/);
    fake.flags.read = false;
    const r = await client.callTool('start_flow', { flow: 'x' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /允许外部 MCP 客户端读取会话/);
  });

  test('HTTP：/ext-mcp/tools、/ext-mcp/call 要 token；坏请求体 400', async () => {
    fake.flags.read = true;
    const base = `http://127.0.0.1:${srv.port}`;
    assert.equal((await fetch(`${base}/ext-mcp/tools`)).status, 401);
    assert.equal((await fetch(`${base}/ext-mcp/call`, { method: 'POST', body: '{}' })).status, 401);
    const auth = { Authorization: `Bearer ${srv.token}` };
    const bad = await fetch(`${base}/ext-mcp/call`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'start_flow', arguments: [1] }) });
    assert.equal(bad.status, 400);
    const j = await (await fetch(`${base}/ext-mcp/call`, { method: 'POST', headers: auth, body: JSON.stringify({ name: 'nope' }) })).json();
    assert.deepEqual(j, { ok: true, isError: true, text: '这个版本的 KiroLex 不支持 nope。' });
  });

  test('旧版 KiroLex（没有 /ext-mcp/tools、/ext-mcp/call）：清单退回内置 4 个，不认识的工具回「不支持」', async () => {
    const oldHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-mcp-old-'));
    const old = await createControlServer({ onQuit: () => {}, file: path.join(oldHome, '.kirolex', 'control.json') });
    const c = mcpClient(oldHome);
    try {
      assert.deepEqual(((await c.request('tools/list')).result.tools as Array<{ name: string }>).map((t) => t.name).sort(), [...BUILTIN].sort());
      const r = await c.callTool('start_flow', {});
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /不支持 start_flow/);
    } finally {
      await c.close();
      await old.close();
      fs.rmSync(oldHome, { recursive: true, force: true });
    }
  });

  test('KiroLex 没在运行：清单退回内置 4 个，不认识的工具回「KiroLex 未运行」', async () => {
    const offHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-mcp-off2-'));
    const c = mcpClient(offHome);
    try {
      assert.deepEqual(((await c.request('tools/list')).result.tools as Array<{ name: string }>).map((t) => t.name).sort(), [...BUILTIN].sort());
      const r = await c.callTool('start_flow', {});
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /KiroLex 未运行/);
    } finally {
      await c.close();
      fs.rmSync(offHome, { recursive: true, force: true });
    }
  });
});

describe('extMcp 纯逻辑', () => {
  test('来源标记：和会话之间调用同一种格式，界面拆得出「📨 来自 Quick（外部 MCP）」标签；认得出是外部来源', () => {
    const text = `${extMcpHeader('abc123', true)}\n正文`;
    const split = splitSessionHeader(text);
    assert.equal(split?.sessionId, EXT_MCP_SOURCE_ID);
    assert.match(split!.label, /^📨 /);
    assert.equal(split?.rest, '正文');
    const segs = sessionSegments(text)!;
    assert.equal(segs[0].kind, 'from');
    assert.ok(isExtMcpSource((segs[0] as any).sessionId));
    assert.ok(!isExtMcpSource('s_1_alpha'));
  });

  test('参数：slash / 超长 / 坏 mode 拒绝；timeoutSec 默认 600、上限 1800', () => {
    assert.deepEqual(checkExtSendArgs({ text: '/stop' }), { ok: false, error: 'slash-command' });
    assert.deepEqual(checkExtSendArgs({ text: 'x'.repeat(20001) }), { ok: false, error: 'too-long' });
    assert.deepEqual(checkExtSendArgs({ text: 'hi', waitReply: 'yes' }), { ok: false, error: 'bad-wait-reply' });
    const d = checkExtSendArgs({ text: ' hi ' });
    assert.deepEqual(d, { ok: true, value: { text: 'hi', mode: 'auto', waitReply: false, timeoutSec: 600 } });
    const big = checkExtSendArgs({ text: 'hi', waitReply: true, timeoutSec: 99999 });
    assert.equal(big.ok && big.value.timeoutSec, EXT_WAIT_MAX_SEC);
  });

  test('等回复：按调用编号认那条，回复里不混进下一条用户消息之后的内容；对方被删 → gone', async () => {
    const header = extMcpHeader('call1', true);
    const list: TranscriptLike[] = [
      { id: 'u1', role: 'user', content: `${header}\n问题`, ts: 5000 },
      { id: 'a1', role: 'assistant', content: '答案', ts: 6000 },
      { id: 'u2', role: 'user', content: '用户自己的新问题', ts: 7000 },
      { id: 'a2', role: 'assistant', content: '别的', ts: 8000 },
    ];
    assert.equal(findReply(list, `📨 ⟨session:${EXT_MCP_SOURCE_ID} · depth:0 · call:call1⟩`, 5000).reply, '答案');
    let now = 5000;
    const deps = { now: () => now, sleep: async (ms: number) => { now += ms; }, transcript: () => list, isBusy: () => false, exists: () => true };
    assert.deepEqual(await waitForExtReply(deps, { id: 's', callId: 'call1', since: 5000, timeoutSec: 10 }), { status: 'replied', reply: '答案' });
    assert.equal((await waitForExtReply({ ...deps, exists: () => false }, { id: 's', callId: 'call1', since: 5000, timeoutSec: 10 })).status, 'gone');
  });

  test('等回复超时：带上已有的部分', async () => {
    const list: TranscriptLike[] = [
      { id: 'u1', role: 'user', content: `${extMcpHeader('c2', true)}\n问题`, ts: 5000 },
      { id: 'a1', role: 'assistant', content: '一半', ts: 6000 },
    ];
    let now = 5000;
    const r = await waitForExtReply(
      { now: () => now, sleep: async (ms) => { now += ms; }, transcript: () => list, isBusy: () => true, exists: () => true },
      { id: 's', callId: 'c2', since: 5000, timeoutSec: 3 },
    );
    assert.deepEqual(r, { status: 'timeout', reply: '一半' });
  });

  test('等回复超时、回答还没落盘：盘上已有的 + 缓冲里正在生成的；这条还没进记录 / 后面已有下一条用户消息时不拼缓冲', async () => {
    const header = extMcpHeader('c3', true);
    let now = 5000;
    const base = { now: () => now, sleep: async (ms: number) => { now += ms; }, isBusy: () => true, exists: () => true, liveReply: () => '还在写的第二段' };
    // 只有发出去的那条：整段回答都在缓冲里
    const onlyUser: TranscriptLike[] = [{ id: 'u1', role: 'user', content: `${header}\n问题`, ts: 5000 }];
    assert.deepEqual(await waitForExtReply({ ...base, transcript: () => onlyUser }, { id: 's', callId: 'c3', since: 5000, timeoutSec: 2 }),
      { status: 'timeout', reply: '还在写的第二段' });
    // 盘上已有一段（之前那一轮里落过盘的），缓冲里是接着生成的：两段都要，不重复
    now = 5000;
    const withPart: TranscriptLike[] = [...onlyUser, { id: 'a1', role: 'assistant', content: '第一段', ts: 6000 }];
    assert.deepEqual(await waitForExtReply({ ...base, transcript: () => withPart }, { id: 's', callId: 'c3', since: 5000, timeoutSec: 2 }),
      { status: 'timeout', reply: '第一段\n\n还在写的第二段' });
    // 这条还没进记录（还在排队）：正在跑的那一轮不是它的
    now = 5000;
    assert.deepEqual(await waitForExtReply({ ...base, transcript: () => [] }, { id: 's', callId: 'c3', since: 5000, timeoutSec: 2 }),
      { status: 'timeout', reply: '' });
    // 后面已经有下一条用户消息：正在跑的是那一条的
    now = 5000;
    const followed: TranscriptLike[] = [...withPart, { id: 'u2', role: 'user', content: '用户自己的', ts: 7000 }];
    assert.deepEqual(await waitForExtReply({ ...base, transcript: () => followed }, { id: 's', callId: 'c3', since: 5000, timeoutSec: 2 }),
      { status: 'replied', reply: '第一段' });
  });

  test('给 Quick 的「命令 + 参数」（mac）：KiroLex 自带的可执行文件 + ELECTRON_RUN_AS_NODE=1，里面没有 token', () => {
    const c = extMcpConnectorFor({ platform: 'darwin', execPath: '/Applications/KiroLex.app/Contents/MacOS/KiroLex', binDir: '/Users/u/.kirolex/bin', configFile: '/Users/u/.kirolex/kirolex-mcp.json' });
    assert.equal(c.command, '/Applications/KiroLex.app/Contents/MacOS/KiroLex');
    assert.deepEqual(c.args, ['/Users/u/.kirolex/bin/kirolex-mcp.js']);
    assert.deepEqual(c.env, { ELECTRON_RUN_AS_NODE: '1' });
    assert.deepEqual(c.config.mcpServers.kirolex, { command: c.command, args: c.args, env: c.env });
    assert.ok(!/token/i.test(JSON.stringify(c)));
  });

  test('给 Quick 的「命令 + 参数」（Windows）：系统 cmd.exe + 固定的启动入口，和 KiroLex 这次从哪启动无关', () => {
    const a = extMcpConnectorFor({ platform: 'win32', execPath: 'C:\\Users\\u\\AppData\\Local\\Temp\\2abc\\KiroLex.exe', binDir: 'C:\\Users\\u\\.kirolex\\bin', configFile: 'C:\\Users\\u\\.kirolex\\kirolex-mcp.json', comSpec: 'C:\\WINDOWS\\system32\\cmd.exe' });
    const b = extMcpConnectorFor({ platform: 'win32', execPath: 'C:\\Users\\u\\AppData\\Local\\Temp\\9xyz\\KiroLex.exe', binDir: 'C:\\Users\\u\\.kirolex\\bin', configFile: 'C:\\Users\\u\\.kirolex\\kirolex-mcp.json', comSpec: 'C:\\WINDOWS\\system32\\cmd.exe' });
    assert.equal(a.command, 'C:\\WINDOWS\\system32\\cmd.exe');
    assert.deepEqual(a.args, ['/d', '/c', 'C:\\Users\\u\\.kirolex\\bin\\kirolex-mcp.cmd']);
    assert.deepEqual(a.env, {});
    assert.deepEqual(a, b, '换了解压目录，Quick 里的配置一个字都不变');
    const cmd = windowsLauncher('C:\\Users\\张三\\AppData\\Local\\Temp\\2abc\\KiroLex.exe');
    assert.ok(cmd.startsWith('@echo off\r\nchcp 65001 >nul\r\n'), '先关回显、换 UTF-8，stdout 上不能有多余的字');
    assert.match(cmd, /set "KIROLEX_EXE=C:\\Users\\张三\\AppData\\Local\\Temp\\2abc\\KiroLex\.exe"/);
    assert.match(cmd, /set ELECTRON_RUN_AS_NODE=1/);
    assert.match(cmd, /powershell\.exe .*-File "%~dp0kirolex-mcp-offline\.ps1"/);
  });
});

describe('接线（源码断言）', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, 'src', ...p), 'utf8');

  test('主进程：两个开关默认 false；控制入口挂上 extMcp；发送依赖读；按 Enter 同一套路由、带会话来源标记', () => {
    const main = read('main', 'index.ts');
    assert.match(main, /extMcpRead: false,/);
    assert.match(main, /extMcpSend: false,/);
    assert.match(main, /extMcp: extMcpAccess,/);
    assert.match(main, /sendEnabled: \(\) => isFeatureEnabled\('extMcpRead'\) && isFeatureEnabled\('extMcpSend'\)/);
    const at = main.indexOf('const extMcpAccess: ExtMcpAccess = {');
    assert.ok(at > 0);
    assert.match(main.slice(at, at + 3000), /return forwardToUi\(id, text, mode, 'xs'\);/);
    assert.match(main, /logger\.info\('ext-mcp', msg\)/);
    assert.match(main, /installKirolexMcp\(\);/);
  });

  test('设置「⚙️ 其他功能」：两个开关、默认关，发消息依赖读', () => {
    const s = read('renderer', 'components', 'SettingsDialog.tsx');
    assert.match(s, /DEFAULT_OFF_FEATURES = new Set\(\[[^\]]*'extMcpRead'[^\]]*\]\)/);
    assert.match(s, /DEFAULT_OFF_FEATURES = new Set\(\[[^\]]*'extMcpSend'[^\]]*\]\)/);
    assert.match(s, /key: 'extMcpRead', store: 'feature'/);
    assert.match(s, /key: 'extMcpSend', store: 'feature'.*requires: 'extMcpRead'/s);
    assert.match(s, /<ExtMcpSettings/);
  });

  test('界面：来自外部 MCP 的消息显示 📨 标签但不给「打开那条会话」', () => {
    const chat = read('renderer', 'components', 'ChatArea.tsx');
    assert.match(chat, /isExtMcpSource\(sessionId\)/);
    assert.match(chat, /isExtMcpSource\(view\.from\.sessionId\)/);
  });
});

/**
 * 把 kirolex-mcp 编译成和 dist/main 一样的 CommonJS（KiroLex 启动时拷到 ~/.kirolex/bin 的就是这两份），不依赖先跑过 npm run build。
 */
function compiled(name: string): string {
  const src = fs.readFileSync(path.join(ROOT, 'src', 'main', name), 'utf8');
  return ts.transpileModule(src, {
    fileName: name,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true },
  }).outputText;
}

describe('Windows 启动入口（便携版每次解压的位置不同）', { skip: process.platform !== 'win32' ? '只在 Windows 上跑' : false }, () => {
  test('同一份 Quick 配置：KiroLex 在跑 → 连上真的 kirolex-mcp；退出后可执行文件没了 → 回「KiroLex 未运行」；换个位置重新启动 → 又连上', async () => {
    // 用户目录带空格和中文：引号、代码页都要对
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex mcp 用户 '));
    const binDir = path.join(home, '.kirolex', 'bin');
    const configFile = path.join(home, '.kirolex', 'kirolex-mcp.json');
    // 「便携版解压目录」：放一份可执行文件（这里拿 node 顶替 KiroLex.exe —— 入口只管用它跑 kirolex-mcp.js）
    const unpackA = path.join(home, 'Temp', '解压A');
    fs.mkdirSync(unpackA, { recursive: true });
    const exeA = path.join(unpackA, 'KiroLex.exe');
    fs.linkSync(process.execPath, exeA);
    const install = (execPath: string) => installKirolexMcpFiles({
      platform: 'win32', execPath, binDir, configFile, comSpec: process.env.ComSpec,
      scriptSource: compiled('kirolexMcp.ts'), toolsSource: compiled('extMcpTools.ts'),
    });
    const fake = fakeSessions();
    fake.flags.read = true;
    const srv = await createControlServer({ onQuit: () => {}, file: path.join(home, '.kirolex', 'control.json'), extMcp: fake.access });
    try {
      const quick = install(exeA);
      // Quick 里存下的就是这份（之后不再改）
      const saved = JSON.parse(fs.readFileSync(configFile, 'utf8')).mcpServers.kirolex;
      assert.deepEqual(saved, { command: quick.command, args: quick.args, env: quick.env });

      // 1) KiroLex 在跑
      let client = mcpClient(home, saved);
      try {
        const init = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
        assert.equal(init.result.serverInfo.name, 'kirolex-mcp');
        const list = JSON.parse((await client.callTool('list_sessions', { query: '周报' })).content[0].text);
        assert.deepEqual(list.sessions.map((x: any) => x.id), ['s_1_alpha']);
        assert.ok(!client.output().includes(srv.token));
      } finally { await client.close(); }

      // 2) 便携版退出：解压目录被删、control.json 也删了
      await srv.close();
      fs.rmSync(unpackA, { recursive: true, force: true });
      client = mcpClient(home, saved);
      try {
        const init = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {} }, 60_000);
        assert.equal(init.result.protocolVersion, '2025-03-26');
        assert.equal(init.result.serverInfo.name, 'kirolex-mcp');
        const tools = (await client.request('tools/list', undefined, 60_000)).result.tools;
        assert.deepEqual(tools.map((x: any) => x.name).sort(), ['list_sessions', 'read_session', 'search_sessions', 'send_to_session']);
        assert.deepEqual(tools.find((x: any) => x.name === 'read_session').inputSchema.required, ['id']);
        const r = await client.callTool('read_session', { id: 's_1_alpha' });
        assert.equal(r.isError, true);
        assert.match(r.content[0].text, /KiroLex 未运行/);
      } finally { await client.close(); }

      // 3) 重新启动，解压到了另一个目录：KiroLex 启动时重写入口，Quick 那边什么都不用改
      const unpackB = path.join(home, 'Temp', '解压B');
      fs.mkdirSync(unpackB, { recursive: true });
      const exeB = path.join(unpackB, 'KiroLex.exe');
      fs.linkSync(process.execPath, exeB);
      const again = install(exeB);
      assert.deepEqual({ command: again.command, args: again.args, env: again.env }, saved);
      const srv2 = await createControlServer({ onQuit: () => {}, file: path.join(home, '.kirolex', 'control.json'), extMcp: fake.access });
      client = mcpClient(home, saved);
      try {
        const list = JSON.parse((await client.callTool('list_sessions', {})).content[0].text);
        assert.equal(list.app, 'standard');
        assert.equal(list.sessions.length, 3);
        assert.ok(!client.output().includes(srv2.token));
      } finally {
        await client.close();
        await srv2.close();
      }
    } finally {
      await srv.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
