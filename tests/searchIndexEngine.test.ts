/**
 * 内容搜索索引的调度（searchIndexEngine.ts）和主进程客户端（searchIndexClient.ts：worker 线程 / 主进程内兜底）。
 * 守的是：首次全量有进度、名单里没了的会话删掉、查之前跟上刚追加的消息、库文件被删 / 坏了自动重建、
 * worker 和主进程内两种跑法结果一样。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IndexEngine } from '../src/main/searchIndexEngine.ts';
import { SearchIndexClient } from '../src/main/searchIndexClient.ts';

let dir = '';
let sessionsDir = '';
let dbFile = '';

function write(id: string, msgs: Record<string, unknown>[]): void {
  const f = path.join(sessionsDir, id, 'transcript.jsonl');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, msgs.map((m) => `${JSON.stringify(m)}\n`).join(''));
}
function append(id: string, m: Record<string, unknown>): void {
  const f = path.join(sessionsDir, id, 'transcript.jsonl');
  fs.appendFileSync(f, `${JSON.stringify(m)}\n`);
  const st = fs.statSync(f);
  const t = new Date(st.mtimeMs + 5000);
  fs.utimesSync(f, t, t);
}
function drain(e: IndexEngine): void {
  for (let i = 0; i < 1000 && e.pending; i++) e.step(50);
}
async function waitFor(cond: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`等不到：${what}`);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-searchengine-'));
  sessionsDir = path.join(dir, 'sessions');
  dbFile = path.join(dir, 'index.db');
  write('s_a', [{ id: 'a1', role: 'user', content: '会话甲的独特内容', ts: 1 }]);
  write('s_b', [{ id: 'b1', role: 'assistant', content: '会话乙的独特内容', ts: 2 }]);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('IndexEngine', () => {
  test('首次全量：进度从 0/2 走到 2/2，结束后 firstBuild=false、记下用时', () => {
    const e = new IndexEngine({ dbFile, sessionsDir });
    e.setSessions(['s_a', 's_b']);
    const p0 = e.progress();
    assert.equal(p0.state, 'building');
    assert.equal(p0.firstBuild, true);
    assert.deepEqual([p0.done, p0.total], [0, 2]);
    drain(e);
    const p1 = e.progress();
    assert.equal(p1.state, 'idle');
    assert.equal(p1.firstBuild, false);
    assert.deepEqual([p1.done, p1.total, p1.sessions, p1.rows], [2, 2, 2, 2]);
    assert.equal(typeof p1.lastBuildMs, 'number');
    e.close();
  });

  test('名单里没了的会话（删了 / 变成不可见）从索引里删掉', () => {
    const e = new IndexEngine({ dbFile, sessionsDir });
    e.setSessions(['s_a', 's_b']);
    drain(e);
    e.setSessions(['s_a']);
    drain(e);
    assert.equal(e.search({ query: '会话乙' }).hits.length, 0);
    assert.equal(e.search({ query: '会话甲' }).hits.length, 1);
    e.close();
  });

  test('查之前跟上：刚追加的消息马上搜得到（不用等下一轮全量）', () => {
    const e = new IndexEngine({ dbFile, sessionsDir });
    e.setSessions(['s_a', 's_b']);
    drain(e);
    append('s_a', { id: 'a2', role: 'user', content: '刚刚说的新话', ts: 3 });
    assert.equal(e.search({ query: '刚刚说的' }).hits.length, 0, '不跟上就搜不到');
    assert.deepEqual(e.search({ query: '刚刚说的' }, ['s_a']).hits.map((h) => h.messageId), ['a2']);
    e.close();
  });

  test('索引文件被删掉 → 自动重建（重新排队全量），照样搜得到', () => {
    const e = new IndexEngine({ dbFile, sessionsDir });
    e.setSessions(['s_a', 's_b']);
    drain(e);
    e.close();
    for (const f of fs.readdirSync(dir)) if (f.startsWith('index.db')) fs.rmSync(path.join(dir, f));
    const e2 = new IndexEngine({ dbFile, sessionsDir });
    assert.equal(e2.progress().firstBuild, true);
    e2.setSessions(['s_a', 's_b']);
    drain(e2);
    assert.equal(e2.search({ query: '独特内容' }).hits.length, 2);
    e2.close();
  });

  test('非法的会话 id 不进名单（拼不出 sessions 目录外的路径）', () => {
    const e = new IndexEngine({ dbFile, sessionsDir });
    e.setSessions(['s_a', '../evil', 'a/b']);
    assert.equal(e.progress().total, 1);
    e.close();
  });
});

describe('SearchIndexClient', () => {
  for (const mode of ['inline', 'worker'] as const) {
    test(`${mode}：建好后能查，进度变成 idle`, async () => {
      const workerFile = mode === 'worker' ? path.join(import.meta.dirname, '..', 'src', 'main', 'searchIndexWorker.ts') : undefined;
      const logs: string[] = [];
      const c = new SearchIndexClient({ dbFile, sessionsDir, workerFile, log: (m) => logs.push(m) });
      c.setSessions(['s_a', 's_b']);
      c.start();
      assert.equal(c.mode, mode);
      await waitFor(() => c.progress().state === 'idle' && c.progress().sessions === 2, '建完');
      const r = await c.search({ query: '独特内容' });
      assert.deepEqual(r.hits.map((h) => h.messageId).sort(), ['a1', 'b1']);
      append('s_b', { id: 'b2', role: 'user', content: '后来补的一句话', ts: 9 });
      const r2 = await c.search({ query: '后来补的' }, ['s_b']);
      assert.deepEqual(r2.hits.map((h) => h.messageId), ['b2']);
      await c.close();
      assert.deepEqual(logs.filter((l) => /worker/.test(l)), [], 'worker 没有退回主进程');
    });
  }

  test('worker 文件不存在 → 退回主进程里跑，照样能查', async () => {
    const c = new SearchIndexClient({ dbFile, sessionsDir, workerFile: path.join(dir, 'nope.js'), log: () => {} });
    c.setSessions(['s_a', 's_b']);
    c.start();
    await waitFor(() => c.mode === 'inline', '退回主进程');
    await waitFor(() => c.progress().state === 'idle' && c.progress().sessions === 2, '建完');
    assert.equal((await c.search({ query: '会话甲' })).hits.length, 1);
    await c.close();
  });
});
