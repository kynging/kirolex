/*
 * 假的 kiro-cli ACP 执行器（tests/sendLossE2e.test.ts 用；和 fakeKiroAcp.mjs 不是一份）：主进程起的是 `<kiro bin> acp --model <m>`，测试把 kiro bin 配成 node、
 * 把应用的工作目录设成沙盒，于是这里以 `node acp …` 跑起来（沙盒里有一份同名拷贝）。
 *
 * 行为由同目录的 ctl.json 控制（随时可改）：
 *   mode: 'ok'   —— 正常应答；
 *         'fail' —— 一起来就退出（模拟远端连不上：每次重连都失败）；
 *         'slow' —— initialize 拖 initDelayMs 才回（模拟挂载卡很久）；
 *   dropRunning: true —— 正在跑的这个进程自己退出（模拟断线；之后新起的按 mode）；
 *   promptMs: 一轮跑多久才回 end_turn（默认 30ms；调长了就是「这一轮还在跑」，测忙时 Enter）。
 * 每收到一条 session/prompt，把它的文字追加进 prompts.jsonl（{ pid, text }），回一段 agent_message_chunk 和 end_turn。
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.cwd();
const ctlPath = path.join(dir, 'ctl.json');
const readCtl = () => { try { return JSON.parse(fs.readFileSync(ctlPath, 'utf8')); } catch { return { mode: 'ok' }; } };
const startedAt = Date.now();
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
    if (m.id === undefined || m.id === null) continue;   // 通知 / 我们发出去的请求的回复
    if (m.method === undefined) continue;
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
    out({ jsonrpc: '2.0', id: m.id, result: { sessionId: `cli-${process.pid}-${++n}` } });
    return;
  }
  if (m.method === 'session/load') {
    out({ jsonrpc: '2.0', id: m.id, result: {} });
    return;
  }
  if (m.method === 'session/prompt') {
    const text = (m.params?.prompt || []).map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
    fs.appendFileSync(path.join(dir, 'prompts.jsonl'), JSON.stringify({ pid: process.pid, at: Date.now(), text }) + '\n');
    note(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到。' } });
    setTimeout(() => out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }), c.promptMs || 30);
    return;
  }
  if (m.method === 'session/cancel') { out({ jsonrpc: '2.0', id: m.id, result: {} }); return; }
  out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
}
