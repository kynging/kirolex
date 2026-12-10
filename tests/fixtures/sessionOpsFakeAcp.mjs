/*
 * 假的 kiro-cli ACP 执行器（tests/sessionOpsMatrixE2e.test.ts 用；从 sendLossFakeAcp.mjs 拷出来，多了 newDelayMs / loadDelayMs）：主进程起的是 `<kiro bin> acp --model <m>`，测试把 kiro bin 配成 node、
 * 把应用的工作目录设成沙盒，于是这里以 `node acp …` 跑起来（沙盒里有一份同名拷贝）。
 *
 * 行为由同目录的 ctl.json 控制（随时可改）：
 *   mode: 'ok'   —— 正常应答；
 *         'fail' —— 一起来就退出（模拟远端连不上：每次重连都失败）；
 *         'slow' —— initialize 拖 initDelayMs 才回（模拟挂载卡很久）；
 *   dropRunning: true —— 正在跑的这个进程自己退出（模拟断线；之后新起的按 mode）；
 *   newDelayMs / loadDelayMs: session/new / session/load 拖多久才回（模拟新建 / 重连在路上）；
 *   promptMs: 一轮跑多久才回 end_turn（默认 30ms；调长了就是「这一轮还在跑」，测忙时 Enter）。
 * 每收到一条 session/prompt，把它的文字追加进 prompts.jsonl（{ pid, text }），回一段 agent_message_chunk 和 end_turn。
 * 起来时把命令行参数记进 spawned.jsonl（{ pid, argv }），session/new / session/load 应答时记进 sessions.jsonl（{ pid, event, sessionId }）：
 * 测试据此找到这条会话现在挂在哪个进程上，核对它实际用的 --model / --agent。
 * 提示里有 `PERM-<标记>`：先发一条 session/request_permission，等 3 s 看客户端有没有自己答（自动批准）——
 * 结果记进 permissions.jsonl（{ mark, outcome: 'auto-allowed' | 'not-answered' }），然后照常结束这一轮。
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.cwd();
const ctlPath = path.join(dir, 'ctl.json');
const readCtl = () => { try { return JSON.parse(fs.readFileSync(ctlPath, 'utf8')); } catch { return { mode: 'ok' }; } };
const startedAt = Date.now();
fs.appendFileSync(path.join(dir, 'spawned.jsonl'), JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\n');
/* 我们发出去、等客户端回的请求（request_permission） */
let ownId = 900000;
const waiting = new Map();
const ctl0 = readCtl();
if (ctl0.mode === 'fail') {
  process.stderr.write('fake-kiro: cannot reach the remote machine (no such host)\n');
  process.exit(1);
}

const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const note = (sessionId, update) => out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
let n = 0;
let buf = '';

/* 断线：控制文件里 dropRunning 的时间戳晚于这个进程起来的时间 → 自己退出 */
setInterval(() => {
  const c = readCtl();
  if (c.dropRunning && c.dropRunning > startedAt) process.exit(0);
}, 150);

process.stdin.on('data', (d) => {
  buf += d.toString();
  const lines = buf.split('\n');
  buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    if (m.id === undefined || m.id === null) continue;   // 通知
    if (m.method === undefined) { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } continue; }   // 我们发出去的请求的回复
    handle(m);
  }
});
process.stdin.on('end', () => process.exit(0));

function handle(m) {
  const c = readCtl();
  if (m.method === 'initialize') {
    const reply = () => out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
    if (c.mode === 'slow') setTimeout(reply, c.initDelayMs || 8000); else reply();
    return;
  }
  if (m.method === 'session/new') {
    const reply = () => {
      const sessionId = `cli-${process.pid}-${++n}`;
      fs.appendFileSync(path.join(dir, 'sessions.jsonl'), JSON.stringify({ pid: process.pid, event: 'new', sessionId }) + '\n');
      out({ jsonrpc: '2.0', id: m.id, result: { sessionId } });
    };
    if (c.newDelayMs) setTimeout(reply, c.newDelayMs); else reply();
    return;
  }
  if (m.method === 'session/load') {
    const reply = () => {
      fs.appendFileSync(path.join(dir, 'sessions.jsonl'), JSON.stringify({ pid: process.pid, event: 'load', sessionId: m.params?.sessionId }) + '\n');
      out({ jsonrpc: '2.0', id: m.id, result: {} });
    };
    if (c.loadDelayMs) setTimeout(reply, c.loadDelayMs); else reply();
    return;
  }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
    fs.appendFileSync(path.join(dir, 'prompts.jsonl'), JSON.stringify({ pid: process.pid, at: Date.now(), text }) + '\n');
    note(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到。' } });
    const mark = (text.match(/PERM-[A-Za-z0-9_]+/) || [])[0];
    if (mark) {
      const rid = ++ownId;
      const done = (outcome) => {
        fs.appendFileSync(path.join(dir, 'permissions.jsonl'), JSON.stringify({ mark, outcome }) + '\n');
        out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      };
      const timer = setTimeout(() => { waiting.delete(rid); done('not-answered'); }, 3000);
      waiting.set(rid, (reply) => {
        clearTimeout(timer);
        done(reply?.result?.outcome?.optionId === 'allow' ? 'auto-allowed' : `answered:${JSON.stringify(reply?.result || reply?.error)}`);
      });
      out({ jsonrpc: '2.0', id: rid, method: 'session/request_permission', params: {
        sessionId: m.params.sessionId,
        toolCall: { toolCallId: `t${rid}`, kind: 'execute', title: 'run tests', rawInput: { command: 'npm test' } },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
      } });
      return;
    }
    setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }), c.promptMs || 30);
    return;
  }
  if (m.method === 'session/cancel') { out({ jsonrpc: '2.0', id: m.id, result: {} }); return; }
  out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
}
