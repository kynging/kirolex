import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  recentSessionsToWarm, lastProjectWarmStats, startupWarmPrefs, startupWarmLogLine,
  sessionsToWarm, projectsToCollapse, remoteWarmCut, IDLE_DAYS, REMOTE_WARM_PER_HOST_DEFAULT,
} from '../src/renderer/projectActivity.ts';
import { sanitizeRendererDiag } from '../src/main/rendererDiag.ts';

/*
  「启动时自动连接最近用过的所有未归档会话（不限 project）」（2026-12-21，推翻 2026-08 的「只预热上一个活跃的
  project 和 unassigned」）。新的默认（mode=recent）：所有没归档、最近 N 天（默认 7）动过的会话都连，跨 project
  和未分组；落屏那条无论如何都连、排最前；总数仍受执行器上限约束，超了按最后活动倒序截。旧行为（lastProject）保留成选项。
*/
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(2026, 11, 21, 9, 0, 0).getTime();
const s = (id: string, projectId: string | undefined, daysAgo: number, extra: Record<string, unknown> = {}) =>
  ({ id, projectId, timestamp: NOW - daysAgo * DAY, ...extra });

/* 需求第 7 条那组：两个 project 都有 3 天内的会话 + 一个 10 天前的 project + 已归档的近期会话 + 未分组 */
const all = [
  s('a1', '周报', 1), s('a2', '周报', 3), s('a-old', '周报', 20),
  s('b1', '博客', 0.5), s('b2', '博客', 2.5),
  s('c1', '上个月的', 10), s('c2', '上个月的', 12),
  s('arch', '周报', 0.2, { archived: true }),
  s('u1', undefined, 1.5), s('u-old', undefined, 40),
];

describe('新默认（recent）：最近 N 天用过的、没归档的都连，不限 project', () => {
  test('两个近期 project 的近期会话 + 未分组近期会话都选；10 天前的和归档的不选', () => {
    const r = recentSessionsToWarm(all, { now: NOW, limit: 20 });
    assert.deepEqual([...r.ids].sort(), ['a1', 'a2', 'b1', 'b2', 'u1']);
    assert.equal(r.picked, 5);
    assert.equal(r.skippedArchived, 1);
    assert.equal(r.capped, 0);
  });

  test('按最后活动倒序', () => {
    assert.deepEqual(recentSessionsToWarm(all, { now: NOW, limit: 20 }).ids, ['b1', 'a1', 'u1', 'b2', 'a2']);
  });

  test('落屏那条无论多旧都连，且排最前（归档的除外）', () => {
    assert.deepEqual(recentSessionsToWarm(all, { now: NOW, limit: 20, keepId: 'c1' }).ids[0], 'c1');
    assert.ok(!recentSessionsToWarm(all, { now: NOW, limit: 20, keepId: 'arch' }).ids.includes('arch'));
  });

  test('超过 limit：按时间倒序截断，落屏那条一定在内', () => {
    const r = recentSessionsToWarm(all, { now: NOW, limit: 3, keepId: 'a2' });
    assert.deepEqual(r.ids, ['a2', 'b1', 'a1']);
    assert.equal(r.picked, 3);
    assert.equal(r.capped, 2);   // u1、b2 被上限截掉
  });

  test('分屏里可见的优先于别的近期会话（落屏那条之后）', () => {
    const r = recentSessionsToWarm(all, { now: NOW, limit: 3, keepId: 'a2', visible: ['a2', 'c2'] });
    assert.deepEqual(r.ids, ['a2', 'c2', 'b1']);
  });

  test('N 天可改：days=1 只剩一天内的', () => {
    assert.deepEqual([...recentSessionsToWarm(all, { now: NOW, limit: 20, days: 1 }).ids].sort(), ['a1', 'b1']);
  });

  test('pending_ 占位和没 id 的不连', () => {
    const r = recentSessionsToWarm([s('pending_x', undefined, 0), { id: '', timestamp: NOW } as any, s('ok', undefined, 0)], { now: NOW, limit: 20 });
    assert.deepEqual(r.ids, ['ok']);
  });

  test('limit 0 / 空列表', () => {
    assert.deepEqual(recentSessionsToWarm(all, { now: NOW, limit: 0 }).ids, []);
    assert.deepEqual(recentSessionsToWarm([], { now: NOW, limit: 5 }).ids, []);
  });
});

describe('新默认下远程会话：不再单独砍成 2 条，只有每台机器的上限（默认 8）', () => {
  const remote = (id: string, minsAgo: number, host: string) => ({ id, timestamp: NOW - minsAgo * 60_000, remoteHost: host });
  test('同一台机器 10 条近期会话：默认连 8 条（最近的 8 条），不是 2 条', () => {
    assert.ok(REMOTE_WARM_PER_HOST_DEFAULT >= 8);
    const many = Array.from({ length: 10 }, (_, i) => remote(`r${i}`, i + 1, 'tokyo-arm'));
    const r = recentSessionsToWarm(many, { now: NOW, limit: 19 });
    assert.deepEqual(r.ids, ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7']);
    assert.equal(r.capped, 2);
  });

  test('每台单算；可见的不受每台上限约束但占名额；remoteId 优先于 remoteHost 作为机器', () => {
    const list = [
      remote('t1', 1, 'tokyo'), remote('t2', 2, 'tokyo'), remote('t3', 3, 'tokyo'),
      remote('o1', 4, 'osaka'), remote('o2', 5, 'osaka'),
      { id: 'x1', timestamp: NOW - 6 * 60_000, remoteHost: 'h-a', remoteId: 'm' },
      { id: 'x2', timestamp: NOW - 7 * 60_000, remoteHost: 'h-b', remoteId: 'm' },
      s('local', undefined, 0.5),
    ];
    const r = recentSessionsToWarm(list, { now: NOW, limit: 20, perHost: 1, keepId: 't3', visible: ['t3', 't2'] });
    assert.deepEqual(r.ids, ['t3', 't2', 'o1', 'x1', 'local']);
  });
});

describe('旧行为（lastProject）不变', () => {
  test('sessionsToWarm 照旧只热上一个活跃的 project + 未分组 + 落屏那条', () => {
    assert.deepEqual(sessionsToWarm(all, { now: NOW, limit: 20, keepId: 'b1' }), ['b1', 'b2', 'u1', 'u-old']);
  });

  test('projectsToCollapse 不传 mode / 传 lastProject 时和原来一模一样', () => {
    const before = projectsToCollapse(all, { now: NOW, keepId: 'b1' });
    assert.deepEqual(before, ['上个月的', '周报']);
    assert.deepEqual(projectsToCollapse(all, { now: NOW, keepId: 'b1', mode: 'lastProject' }), before);
  });

  test('旧模式的日志统计：picked = 最终连的数，capped = 被上限 / 远程裁剪砍掉的数', () => {
    const ids = remoteWarmCut(sessionsToWarm(all, { now: NOW, limit: 2, keepId: 'b1' }), all, { visible: ['b1'] });
    assert.deepEqual(lastProjectWarmStats(all, ids, { now: NOW, keepId: 'b1' }), { picked: 2, skippedArchived: 1, capped: 2 });
  });
});

describe('侧栏自动折叠（recent）：有近期会话的 project 不折，全部超过 N 天的才折', () => {
  test('周报、博客展开，上个月的折', () => {
    assert.deepEqual(projectsToCollapse(all, { now: NOW, mode: 'recent' }), ['上个月的']);
  });
  test('落屏那条所在的 project 不折，哪怕它旧', () => {
    assert.deepEqual(projectsToCollapse(all, { now: NOW, mode: 'recent', keepId: 'c1' }), []);
  });
  test('只剩归档的近期会话 → 照样折（归档的不连）', () => {
    assert.deepEqual(projectsToCollapse([s('z', 'Z', 1, { archived: true }), s('z2', 'Z', 30)], { now: NOW, mode: 'recent' }), ['Z']);
  });
  test('days 跟着设置走', () => {
    assert.deepEqual(projectsToCollapse(all, { now: NOW, mode: 'recent', days: 0.6 }), ['上个月的', '周报']);
  });
});

describe('recent 模式按 lastActivityAt 判「最近用过」（timestamp = record.updatedAt，改状态 / 配置也会刷新）', () => {
  /* 只改过记录（updatedAt 新）但 10 天没聊的，和最近聊过但记录很久没写的 */
  const touched = s('touched', 'P', 0.1, { lastActivityAt: NOW - 10 * DAY });
  const chatted = s('chatted', 'Q', 20, { lastActivityAt: NOW - 1 * DAY });
  const plain = s('plain', 'R', 2);                                   // 没有 lastActivityAt：退回 timestamp
  const bad = s('bad', 'R', 30, { lastActivityAt: 0 });               // 无效的 lastActivityAt：也退回 timestamp
  const list = [touched, chatted, plain, bad];

  test('筛选：10 天没聊的不连，最近聊过的连；缺 / 无效时用 timestamp', () => {
    assert.deepEqual(recentSessionsToWarm(list, { now: NOW, limit: 20 }).ids, ['chatted', 'plain']);
  });

  test('排序 / 截断按真实活动时间：updatedAt 刚刷新的不会挤掉真正最近聊过的', () => {
    const a = s('a', undefined, 0.01, { lastActivityAt: NOW - 5 * DAY });   // 记录刚写过，5 天前聊的
    const b = s('b', undefined, 6, { lastActivityAt: NOW - 0.5 * DAY });    // 半天前聊的
    const r = recentSessionsToWarm([a, b], { now: NOW, limit: 1 });
    assert.deepEqual(r.ids, ['b']);
    assert.equal(r.capped, 1);
  });

  test('侧栏折叠也用它：只被改过记录的 project 折，最近聊过的不折', () => {
    assert.deepEqual(projectsToCollapse(list, { now: NOW, mode: 'recent' }), ['P']);
  });

  test('日志的 skippedArchived 也用它', () => {
    const arch = s('arch2', 'P', 0.1, { archived: true, lastActivityAt: NOW - 10 * DAY });
    const arch2 = s('arch3', 'P', 20, { archived: true, lastActivityAt: NOW - 1 * DAY });
    assert.equal(recentSessionsToWarm([arch, arch2], { now: NOW, limit: 20 }).skippedArchived, 1);
  });

  test('旧模式不看 lastActivityAt（输出和原来一致）', () => {
    assert.deepEqual(sessionsToWarm(list, { now: NOW, limit: 20, keepId: 'touched' }), ['touched']);
    assert.deepEqual(projectsToCollapse(list, { now: NOW, keepId: 'touched' }), ['Q', 'R']);
  });
});

describe('设置：启动时自动连接', () => {
  test('没设过 = recent、7 天、每台 8', () => {
    assert.deepEqual(startupWarmPrefs(null), { mode: 'recent', days: IDLE_DAYS, perHost: REMOTE_WARM_PER_HOST_DEFAULT });
    assert.deepEqual(startupWarmPrefs('{}'), { mode: 'recent', days: 7, perHost: 8 });
    assert.deepEqual(startupWarmPrefs('not json'), { mode: 'recent', days: 7, perHost: 8 });
  });
  test('读 JSON 串或对象；天数夹在 1–30、每台夹在 1–64', () => {
    assert.deepEqual(startupWarmPrefs(JSON.stringify({ startupWarmMode: 'lastProject', startupWarmDays: 3, startupWarmPerHost: 12 })), { mode: 'lastProject', days: 3, perHost: 12 });
    assert.deepEqual(startupWarmPrefs({ startupWarmDays: 99, startupWarmPerHost: 0 }), { mode: 'recent', days: 30, perHost: 1 });
    assert.deepEqual(startupWarmPrefs({ startupWarmDays: 0, startupWarmPerHost: 500, startupWarmMode: 'bogus' }), { mode: 'recent', days: 1, perHost: 64 });
  });
});

describe('主进程日志一行', () => {
  test('格式', () => {
    assert.equal(startupWarmLogLine({ mode: 'recent', days: 7, picked: 5, skippedArchived: 1, capped: 0 }),
      'startup mode=recent days=7 picked=5 skippedArchived=1 capped=0');
  });
  test('warm 这个 scope 主进程收', () => {
    assert.deepEqual(sanitizeRendererDiag({ scope: 'warm', line: 'startup mode=recent days=7 picked=1 skippedArchived=0 capped=0' }),
      { scope: 'warm', line: 'startup mode=recent days=7 picked=1 skippedArchived=0 capped=0' });
  });
  test('接线：启动预热按设置分两路，记 [warm] 一行；Sidebar 折叠也按设置', () => {
    const U = fs.readFileSync(path.join(process.cwd(), 'src/renderer/hooks/useAcp.ts'), 'utf8');
    const at = U.indexOf('const limit = Math.max(1, cap - 1);');
    const chunk = U.slice(at, at + 6000);
    assert.match(chunk, /startupWarmPrefs\(uiGet\('kirolex-settings'\)\)/);
    assert.match(chunk, /recentSessionsToWarm\(/);
    assert.match(chunk, /logRendererDiag\('warm', startupWarmLogLine\(/);
    const S = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/Sidebar.tsx'), 'utf8');
    assert.match(S, /projectsToCollapse\(sessions, \{ now: Date\.now\(\), keepId: currentSessionId, mode: warmPrefs\.mode, days: warmPrefs\.days \}\)/);
  });
});
