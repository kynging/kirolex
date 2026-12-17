/**
 * kirolex-local 的 `sessions_search`（sessionCalls.ts）+ `session_read` 的 `around`。
 * 守的是：返回 JSON 数组 [{sessionId, title, messageId, role, ts, snippet}]（ts 是 ISO）、默认不搜当前这条会话、
 * sessionId / since / limit 原样交给索引、参数错了说清楚；搜到之后 session_read around 能看到那条前后的上下文；
 * 设置里关掉会话互相调用时也拒绝；工具在本机 / 远程（browserOnly）会话的清单里都有。
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  callSessionTool, parseSince, sessionSearchNote, sessionToolDefs, PairRateLimiter, SEARCH_DEFAULT, SEARCH_MAX,
  type SessionCallsHost, type SessionInfo,
} from '../src/main/sessionCalls.ts';
import { toolDefs } from '../src/main/localMcp.ts';
import { IndexEngine } from '../src/main/searchIndexEngine.ts';

const sessions: SessionInfo[] = [
  { id: 's_me', title: '当前会话', engine: 'kiro', location: null, busy: false, archived: false },
  { id: 's_ops', title: '运维会话', projectId: 'ops', engine: 'claude', location: 'cde-box', busy: false, archived: false },
  { id: 's_old', title: '归档的会话', engine: 'codex', location: null, busy: false, archived: true },
];

function host(over: Partial<SessionCallsHost> = {}) {
  const queries: any[] = [];
  const h: SessionCallsHost = {
    now: () => 1_000_000,
    enabled: () => true,
    list: () => sessions,
    get: (id) => sessions.find((s) => s.id === id) || null,
    transcript: () => [],
    send: async () => ({ ok: true, routed: 'sent', messageId: 'x' }),
    note: () => {},
    watchReply: () => {},
    search: async (q) => {
      queries.push(q);
      return [{ sessionId: 's_ops', messageId: 'm7', role: 'assistant', ts: Date.UTC(2026, 11, 1, 8, 0, 0), snippet: '…重启了 nginx 之后恢复' }];
    },
    ...over,
  };
  return { h, queries };
}
const call = (h: SessionCallsHost, name: string, args: any, from = 's_me') => callSessionTool(name, args, from, h, new PairRateLimiter());

describe('sessions_search', () => {
  test('返回格式：JSON 数组 [{sessionId, title, messageId, role, ts(ISO), snippet}]', async () => {
    const { h } = host();
    const r = await call(h, 'sessions_search', { query: 'nginx' });
    assert.equal(r.isError, undefined);
    const arr = JSON.parse(r.text);
    assert.deepEqual(arr, [{
      sessionId: 's_ops', title: '运维会话', messageId: 'm7', role: 'assistant', ts: '2026-12-01T08:00:00.000Z', snippet: '…重启了 nginx 之后恢复',
    }]);
  });

  test('默认搜所有能看见的会话（含归档）但不含当前这条；sessionId 只搜那一条；limit / since 交给索引', async () => {
    const { h, queries } = host();
    await call(h, 'sessions_search', { query: 'x' });
    assert.deepEqual(queries[0], { query: 'x', limit: SEARCH_DEFAULT, sessions: ['s_ops', 's_old'] });
    await call(h, 'sessions_search', { query: 'x', sessionId: 's_me', limit: 9999, since: '2026-12-01T00:00:00Z' });
    assert.deepEqual(queries[1], { query: 'x', limit: SEARCH_MAX, sessions: ['s_me'], since: Date.UTC(2026, 11, 1) });
  });

  test('参数错了说清楚：没有 query、since 看不懂、sessionId 不存在', async () => {
    const { h, queries } = host();
    assert.match((await call(h, 'sessions_search', {})).text, /需要 query/);
    assert.match((await call(h, 'sessions_search', { query: 'x', since: '昨天下午' })).text, /since 看不懂/);
    assert.match((await call(h, 'sessions_search', { query: 'x', sessionId: 's_nope' })).text, /没有这条会话/);
    assert.equal(queries.length, 0);
  });

  test('设置里关掉了会话互相调用 → 拒绝，说是用户关的', async () => {
    const { h, queries } = host({ enabled: () => false });
    const r = await call(h, 'sessions_search', { query: 'x' });
    assert.equal(r.isError, true);
    assert.match(r.text, /允许会话之间互相调用/);
    assert.equal(queries.length, 0);
  });

  test('parseSince：ISO 日期 / 毫秒 / 看不懂', () => {
    assert.equal(parseSince(undefined), undefined);
    assert.equal(parseSince(1700000000000), 1700000000000);
    assert.equal(parseSince('1700000000000'), 1700000000000);
    assert.equal(parseSince('2026-12-01T00:00:00Z'), Date.UTC(2026, 11, 1));
    assert.equal(parseSince('abc'), 'bad');
  });

  test('工具清单：本机会话和远程会话（browserOnly）都列 sessions_search；描述里说先搜再 session_read around', () => {
    const names = (defs: Array<{ name: string }>) => defs.map((d) => d.name);
    assert.ok(names(toolDefs({ sessions: true })).includes('sessions_search'));
    assert.ok(names(toolDefs({ browserOnly: true, sessions: true })).includes('sessions_search'));
    const def = sessionToolDefs().find((d) => d.name === 'sessions_search')!;
    assert.match(def.description, /session_read/);
    assert.deepEqual(def.inputSchema.required, ['query']);
    assert.ok(sessionToolDefs().find((d) => d.name === 'session_read')!.inputSchema.properties.around);
  });

  test('每轮那句提示：开着才说，说的是先 sessions_search 再 session_read', () => {
    assert.match(sessionSearchNote(true), /sessions_search[\s\S]*session_read/);
    assert.equal(sessionSearchNote(false), '');
  });
});

describe('session_read around', () => {
  const tx = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 条`, ts: 1000 + i }));

  test('around = 那条消息在中间，前后各几条', async () => {
    const { h } = host({ transcript: () => tx });
    const r = await call(h, 'session_read', { id: 's_ops', around: 'm10', n: 5 });
    assert.equal(r.isError, undefined);
    assert.match(r.text, /消息 m10 前后的 5 条/);
    for (const i of [8, 9, 10, 11, 12]) assert.ok(r.text.includes(`第 ${i} 条`), `含第 ${i} 条`);
    assert.ok(!r.text.includes('第 13 条') && !r.text.includes('第 7 条'));
  });

  test('around 在开头 / 追加指令的 id 也认；找不到 → 错误', async () => {
    const withSteer = [{ id: 'u0', role: 'user', content: '原话\n补一句', ts: 1, steerParts: [{ id: 'st1', content: '补一句', ts: 2 }] }, ...tx];
    const { h } = host({ transcript: () => withSteer });
    const r = await call(h, 'session_read', { id: 's_ops', around: 'st1', n: 3 });
    assert.match(r.text, /原话/);
    assert.match((await call(h, 'session_read', { id: 's_ops', around: 'nope' })).text, /没有 id 为 nope 的消息/);
  });
});

describe('接上真的索引：搜到 → 读上下文', () => {
  let dir = '';
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

  test('sessions_search 命中的 messageId 交给 session_read around 能读到那条', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-sstool-'));
    const sessionsDir = path.join(dir, 'sessions');
    const msgs = [
      { id: 'o1', role: 'user', content: '线上 502 了', ts: 10 },
      { id: 'o2', role: 'assistant', content: '查了一下，是 upstream 超时，重启了 nginx 之后恢复', ts: 11 },
      { id: 'o3', role: 'user', content: '好的谢谢', ts: 12 },
    ];
    fs.mkdirSync(path.join(sessionsDir, 's_ops'), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, 's_ops', 'transcript.jsonl'), msgs.map((m) => `${JSON.stringify(m)}\n`).join(''));
    const engine = new IndexEngine({ dbFile: path.join(dir, 'index.db'), sessionsDir });
    engine.setSessions(['s_ops']);
    while (engine.pending) engine.step(50);
    const { h } = host({
      transcript: () => msgs,
      search: async (q) => engine.search({ query: q.query, limit: q.limit, sessions: q.sessions, since: q.since }).hits
        .map((x) => ({ sessionId: x.sessionId, messageId: x.anchorId, role: x.role, ts: x.ts, snippet: x.snippet })),
    });
    const found = JSON.parse((await call(h, 'sessions_search', { query: '重启了 nginx' })).text);
    assert.equal(found.length, 1);
    assert.equal(found[0].messageId, 'o2');
    assert.match(found[0].snippet, /重启了 nginx/);
    const ctx = await call(h, 'session_read', { id: found[0].sessionId, around: found[0].messageId, n: 3 });
    assert.match(ctx.text, /线上 502 了/);
    assert.match(ctx.text, /好的谢谢/);
    engine.close();
  });
});

import { filterSessionsForSearch } from '../src/main/contentSearch.ts';

describe('侧栏搜内容的会话筛选（contentSearch.filterSessionsForSearch）', () => {
  const list = [
    { id: 'a', projectId: 'p1', engine: 'kiro', archived: false },
    { id: 'b', projectId: 'p2', engine: 'claude', archived: true },
    { id: 'c', projectId: null, engine: 'codex', archived: false },
  ];
  test('默认全部（含归档）；按项目 / 未分组 / 引擎 / 不含归档 / 只要归档', () => {
    assert.deepEqual(filterSessionsForSearch(list), ['a', 'b', 'c']);
    assert.deepEqual(filterSessionsForSearch(list, { project: 'p2' }), ['b']);
    assert.deepEqual(filterSessionsForSearch(list, { project: '' }), ['c']);
    assert.deepEqual(filterSessionsForSearch(list, { engine: 'claude' }), ['b']);
    assert.deepEqual(filterSessionsForSearch(list, { archived: 'exclude' }), ['a', 'c']);
    assert.deepEqual(filterSessionsForSearch(list, { archived: 'only' }), ['b']);
  });
});

import { contextWindow } from '../src/main/contentSearch.ts';

describe('/clear 之前的命中也能读上下文', () => {
  const all = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 条`, ts: 100 + i }));
  /* 清空水位线在 ts=105：读历史（transcript）只剩 c6 之后的，整份（transcriptAll）全有 */
  const afterClear = all.filter((m) => m.ts > 105);

  test('session_read around：按整份记录找（清空之前的也找得到），不带 around 照旧读清空之后的', async () => {
    const { h } = host({ transcript: () => afterClear, transcriptAll: () => all });
    const r = await call(h, 'session_read', { id: 's_ops', around: 'c2', n: 3 });
    assert.equal(r.isError, undefined);
    for (const i of [1, 2, 3]) assert.ok(r.text.includes(`第 ${i} 条`));
    const tail = await call(h, 'session_read', { id: 's_ops', n: 50 });
    assert.ok(!tail.text.includes('第 2 条'), '最近几条仍然不含清空之前的');
  });

  test('contextWindow：命中在中间；靠近两头时窗口贴边；认追加指令 id 和锚点；找不到 = null', () => {
    assert.deepEqual(contextWindow(all, 'c5', '', 3)!.items.map((m) => m.id), ['c4', 'c5', 'c6']);
    const head = contextWindow(all, 'c0', '', 3)!;
    assert.deepEqual([head.items.map((m) => m.id), head.at], [['c0', 'c1', 'c2'], 0]);
    const tail = contextWindow(all, 'c9', '', 3)!;
    assert.deepEqual([tail.items.map((m) => m.id), tail.at], [['c7', 'c8', 'c9'], 2]);
    const withSteer = [{ id: 'u0', steerParts: [{ id: 'st' }] }, { id: 'a0' }];
    assert.equal(contextWindow(withSteer, 'st', '', 1)!.items[0].id, 'u0');
    assert.equal(contextWindow(withSteer, 'gone', 'a0', 1)!.items[0].id, 'a0');
    assert.equal(contextWindow(withSteer, 'gone', 'gone2', 1), null);
  });
});
