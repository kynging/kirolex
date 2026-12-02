import assert from 'node:assert/strict';
import { test, describe, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient, setLocalKiroBin } from '../src/main/acp-client.ts';

/*
  「发票」那次（2026-12-02）：同一个 kiro-cli 进程里 session/new 出来的后端会话用的是 agent 文件里写死的 claude-opus-5.5，
  不是进程启动时 --model 的 deepseek-3.2。守的是：用**真的 AcpClient**（真起子进程、真走 stdio）对一个假 kiro，
  主进程挂上 onNewSessionModel 之后，每次 session/new（attach 新起 / 换后端会话都走它）都把新会话设成这个执行器的模型，
  并记下实际模型（modelOfSession）。假 kiro 把 set_model 收到的记下来，用 _session/steer 暗号读出来。
*/
const FAKE = String.raw`
const MODE = process.env.FAKE_MODE || 'agent-model';
let buf = ''; let n = 0; const setCalls = [];
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
process.stdin.on('data', (d) => {
  buf += d.toString(); const lines = buf.split('\n'); buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    if (m.method === 'session/new') {
      const sid = 'new-' + (++n);
      const current = MODE === 'already-right' ? 'deepseek-3.2' : 'claude-opus-5.5';
      out({ jsonrpc: '2.0', id: m.id, result: { sessionId: sid, models: { currentModelId: current, availableModels: [] } } });
    }
    if (m.method === 'session/set_model') {
      setCalls.push(m.params.sessionId + '=' + m.params.modelId);
      if (MODE === 'set-fails') out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
      else out({ jsonrpc: '2.0', id: m.id, result: {} });
    }
    if (m.method === '_session/steer') out({ jsonrpc: '2.0', method: '_kiro.dev/test/pong', params: { calls: setCalls.join(',') } });
  }
});
`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-model-align-'));
fs.writeFileSync(path.join(dir, 'acp'), FAKE);
after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录 */ } });

async function start(mode: string): Promise<AcpClient> {
  setLocalKiroBin(process.execPath);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const client = new AcpClient('deepseek-3.2', { ...process.env, FAKE_MODE: mode } as Record<string, string>);
    await client.connect();
    return client;
  } finally { process.chdir(cwd); }
}
function setCalls(client: AcpClient): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('假 kiro 没回 pong')), 10_000);
    const on = (data: any) => {
      if (data?.update?.method !== '_kiro.dev/test/pong') return;
      clearTimeout(timer); client.off('update', on); resolve(String(data.update.calls ?? ''));
    };
    client.on('update', on);
    try { client.steer('s', 'ping'); } catch { /* 只是递个暗号 */ }
  });
}

describe('session/new 之后认准执行器的模型（attach 新起 / 换后端会话）', () => {
  test('新会话报的是 agent 文件里的 claude-opus-5.5 → 设回 deepseek-3.2，记下实际模型', async () => {
    const client = await start('agent-model');
    try {
      const seen: any[] = [];
      client.onNewSessionModel = (info) => seen.push(info);
      const a = await client.newSession(dir);
      const b = await client.newSession(dir);   // 同一进程里第二次 session/new（换后端会话）也设
      assert.equal(await setCalls(client), `${a.sessionId}=deepseek-3.2,${b.sessionId}=deepseek-3.2`);
      assert.equal(client.modelOfSession(b.sessionId), 'deepseek-3.2');
      assert.deepEqual(seen.map((s) => [s.reported, s.actual, s.wanted]), [['claude-opus-5.5', 'deepseek-3.2', 'deepseek-3.2'], ['claude-opus-5.5', 'deepseek-3.2', 'deepseek-3.2']]);
    } finally { await client.disconnect(); }
  });

  test('报的已经是想要的模型 → 不设；没挂 onNewSessionModel → 不碰（老行为）', async () => {
    const ok = await start('already-right');
    try {
      ok.onNewSessionModel = () => {};
      const a = await ok.newSession(dir);
      assert.equal(await setCalls(ok), '');
      assert.equal(ok.modelOfSession(a.sessionId), 'deepseek-3.2');
    } finally { await ok.disconnect(); }
    const plain = await start('agent-model');
    try {
      await plain.newSession(dir);
      assert.equal(await setCalls(plain), '');
    } finally { await plain.disconnect(); }
  });

  test('set_model 失败 → session/new 照常成功，实际模型记成报的那个（之后报错点名它时不会扣给 profile 的模型）', async () => {
    const client = await start('set-fails');
    try {
      let info: any = null;
      client.onNewSessionModel = (i) => { info = i; };
      const a = await client.newSession(dir);
      assert.ok(a.sessionId);
      assert.equal(client.modelOfSession(a.sessionId), 'claude-opus-5.5');
      assert.equal(info.actual, 'claude-opus-5.5');
      assert.match(String(info.error), /Method not found/);
    } finally { await client.disconnect(); }
  });
});
