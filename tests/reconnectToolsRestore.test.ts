import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startLocalMcp, RETIRED_REPLACED, type LocalMcpServer } from '../src/main/localMcp.ts';
import { BgJobManager } from '../src/main/bgJobs.ts';
import { callWakeTool, type WakeHost } from '../src/main/wakeTools.ts';
import { setUiLang } from '../src/main/uiText.ts';
import { ReconnectGuard } from '../src/main/reconnectSupersede.ts';

/*
  **切换途中选回原值：留下的执行器的工具连接不能被那次放弃的准备弄坏**（第 14 轮审查意见）——
  远程会话换引擎：`ensureLocalTools` 给新执行器 `register` 一把新 token（同一条会话的旧 token 随之作废）、`setProxies` 换转发。
  这时选回原来的引擎：这次重连被顶掉，下一批发现「没变」不再重连 —— 留下的旧执行器手里那把 token 已经作废，local_* / bg_* 调不通。
  修法：准备之前 `snapshotTools`，这次重连收尾时旧执行器还在就 `restoreTools`（index.ts snapshotToolsForReconnect / settleToolsAfterReconnect）。
  这里真起 local MCP（HTTP），按真的 token 生命周期走。
*/

const SID = 's_1796300000000_toolsr';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function harness() {
  setUiLang('zh');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tools-restore-'));
  const bg = new BgJobManager({ wake: () => {}, note: () => {}, changed: () => {}, log: () => {} });
  const host: WakeHost = {
    now: () => Date.now(),
    createSchedule: () => ({ ok: true, id: 'x', describe: '', nextRunAt: 0 }) as any,
    listSchedules: () => [],
    deleteSchedule: () => ({ ok: true }),
    bg,
    cwdFor: (_sid, fallback) => fallback,
    markOutputSeen: () => {},
  };
  const server = await startLocalMcp({
    log: () => {},
    notice: () => {},
    wake: { call: (name, args, sid, workdir) => callWakeTool(name, args, sid, workdir, host) },
  });
  cleanups.push(async () => { await bg.stopAll(); server.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* Windows */ } });
  return { server, dir };
}
let rpcId = 0;
async function rpc(server: LocalMcpServer, urlPath: string, method: string, params?: any): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://127.0.0.1:${server.port()}${urlPath}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const toolsOk = async (server: LocalMcpServer, urlPath: string) => (await rpc(server, urlPath, 'tools/list')).status === 200;

describe('localMcp：snapshotTools / restoreTools', () => {
  test('放弃的准备换了 token 和转发 → 还原后旧执行器那把 token 又能用，新登记的那把作废，转发配置回到旧的', async () => {
    const { server, dir } = await harness();
    /* 旧执行器（远程 Claude Code）：登记、连上；转发一个本机 MCP */
    server.register({ sessionId: SID, workdir: dir });
    const oldUrl = server.urlPathFor(SID)!;
    const oldSpecs = [{ type: 'http' as const, name: 'miaoxiang', url: 'http://127.0.0.1:9/mcp' }];
    server.setProxies(SID, oldSpecs);
    assert.ok(await toolsOk(server, oldUrl));
    const snap = server.snapshotTools(SID);
    /* 换引擎的准备（ensureLocalTools）：新 token、新转发 —— 旧 token 当场作废 */
    server.register({ sessionId: SID, workdir: dir });
    const newUrl = server.urlPathFor(SID)!;
    server.setProxies(SID, []);
    assert.notEqual(newUrl, oldUrl);
    const broken = await rpc(server, oldUrl, 'tools/list');
    assert.equal(broken.status, 404, '没还原之前：旧执行器的工具调不通（这就是审查意见说的问题）');
    assert.match(broken.body.error.message, /暂时不可用/);
    /* 选回原来的引擎：这次重连被顶掉，旧执行器留着 → 还原 */
    server.restoreTools(snap);
    assert.ok(await toolsOk(server, oldUrl), '旧执行器那把 token 又能用了');
    const call = await rpc(server, oldUrl, 'tools/call', { name: 'bg_run', arguments: { command: `"${process.execPath}" -e "1"` } });
    assert.equal(call.status, 200);
    assert.notEqual(call.body.result?.isError, true, `bg_* 能调：${JSON.stringify(call.body.result)}`);
    assert.equal(server.urlPathFor(SID), oldUrl);
    const gone = await rpc(server, newUrl, 'tools/list');
    assert.equal(gone.status, 404, '放弃的那次登记的 token 作废');
    assert.ok(String(gone.body.error.message).includes(RETIRED_REPLACED.slice(0, 12)));
    assert.deepEqual(server.snapshotTools(SID).specs, oldSpecs, '转发配置回到旧执行器那份');
  });

  test('原来没有登记（本机 kiro 会话）：还原 = 把这次准备登记的作废', async () => {
    const { server, dir } = await harness();
    const snap = server.snapshotTools(SID);
    assert.equal(snap.token, null);
    server.register({ sessionId: SID, workdir: dir });
    const url = server.urlPathFor(SID)!;
    server.restoreTools(snap);
    assert.equal(server.urlPathFor(SID), undefined);
    assert.equal((await rpc(server, url, 'tools/list')).status, 404);
  });
});

describe('ReconnectGuard 收尾钩子：成功 / 失败 / 被顶掉都调（index.ts 据此还原工具登记）', () => {
  test('end 时调 onEnd(sessionId, 那次的切换)；同一个句柄只调一次', () => {
    const ended: string[] = [];
    const g = new ReconnectGuard<string>(() => {}, (sid, sw) => ended.push(`${sid}:${sw.kind}`));
    const a = g.begin('s', { kind: 'engine', value: { engine: 'kiro' }, label: 'Kiro' });
    g.supersede('s', 'engine->claude');
    g.end(a); g.end(a);
    const b = g.begin('s', { kind: 'remote', value: { remoteId: 't' }, label: 't' });
    g.commit('s'); g.end(b);
    assert.deepEqual(ended, ['s:engine', 's:remote']);
  });

  test('按 index.ts 的顺序：重连开始 → 备工具前记下 → 换了 token → 被顶掉（选回原值）→ 收尾时旧执行器还在就还原', async () => {
    const { server, dir } = await harness();
    server.register({ sessionId: SID, workdir: dir });
    const oldUrl = server.urlPathFor(SID)!;
    const oldEntry = { id: 'old executor' };
    let live: { id: string } | undefined = oldEntry;
    const snaps = new Map<string, { entry: unknown; mcp: ReturnType<LocalMcpServer['snapshotTools']> }>();
    const guard = new ReconnectGuard<string>(() => {}, (sid) => {
      const s = snaps.get(sid); snaps.delete(sid);
      if (s && s.entry === live) server.restoreTools(s.mcp);
    });
    const it = guard.begin(SID, { kind: 'engine', value: { engine: 'codex' }, label: 'Codex' });
    if (!snaps.has(SID)) snaps.set(SID, { entry: live, mcp: server.snapshotTools(SID) });   // ensureLocalTools 第一件事
    server.register({ sessionId: SID, workdir: dir });                                        // 给新执行器登记
    assert.equal((await rpc(server, oldUrl, 'tools/list')).status, 404);
    guard.supersede(SID, 'engine->claude');                                                   // 选回原来的
    guard.end(it);
    assert.ok(await toolsOk(server, oldUrl), '收尾后旧执行器的工具照常能用');
    /* 对照：换上了新执行器（adoptExecutor 换掉 entry）—— 不还原，新 token 留着 */
    const it2 = guard.begin(SID, { kind: 'engine', value: { engine: 'codex' }, label: 'Codex' });
    snaps.set(SID, { entry: live, mcp: server.snapshotTools(SID) });
    server.register({ sessionId: SID, workdir: dir });
    const newUrl = server.urlPathFor(SID)!;
    live = { id: 'new executor' };
    guard.end(it2);
    assert.equal(server.urlPathFor(SID), newUrl);
    assert.ok(await toolsOk(server, newUrl));
  });
});

/* ───────── 接线 ───────── */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
const M = strip(fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'));
const body = (anchor: string, n: number) => { const at = M.indexOf(anchor); assert.ok(at >= 0, anchor); return M.slice(at, at + n); };
describe('接线（index.ts）', () => {
  test('备工具前先记下（每次重连一份）；重连收尾时旧执行器还在就还原；guard 带着这个收尾钩子', () => {
    assert.match(body('async function ensureLocalTools(', 700), /const remote = profile\.remote;\s*\n\s*snapshotToolsForReconnect\(sessionId\);/);
    const snap = body('function snapshotToolsForReconnect(', 600);
    assert.match(snap, /if \(toolsBeforeReconnect\.has\(sessionId\) \|\| !reconnectGuard\.active\(sessionId\) \|\| reconnectGuard\.currentKind\(sessionId\) === 'attach'\) return;/);
    assert.match(snap, /entry: sessionClients\.get\(sessionId\),/);
    assert.match(snap, /mcp: localMcpServer\?\.snapshotTools\(sessionId\),/);
    const settle = body('function settleToolsAfterReconnect(', 1200);
    assert.match(settle, /if \(!snap\?\.entry \|\| sessionClients\.get\(sessionId\) !== snap\.entry\) return;/);
    assert.match(settle, /if \(snap\.mcp\) localMcpServer\?\.restoreTools\(snap\.mcp\);/);
    assert.match(settle, /localToolsBySession\.set\(sessionId, snap\.spec\)/);
    assert.match(M, /new ReconnectGuard<AcpClient>\([^\n]*, \(sessionId\) => settleToolsAfterReconnect\(sessionId\)\);/);
  });
});
