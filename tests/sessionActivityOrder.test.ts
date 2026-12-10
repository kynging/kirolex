import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  countsAsActivity, nextLastActivity, lastActivityOfTranscriptText, backfillLastActivity, mergeLastActivity,
} from '../src/main/sessionActivity.ts';
import { mergeRecords } from '../src/main/transcriptMerge.ts';
import {
  sortSessionsForDisplay, reorderDeferred, activitySnapshot, snapshotStale, planActivityApply, REORDER_MIN_INTERVAL_MS,
} from '../src/renderer/sessionOrder.ts';

/*
  「侧栏的会话不会按最近活跃自动排序」（2026-12-10）：
  项目组 / 未分组 / 已归档里，没置顶的按 lastActivityAt 倒序；置顶的在组首、保持手动顺序。
  lastActivityAt = 最后一条对话消息的 ts，主进程写消息时更新；改名 / 置顶 / 连接这些不动它。
*/

const ids = (arr: { id: string }[]) => arr.map((s) => s.id);

describe('sortSessionsForDisplay：组内顺序', () => {
  test('置顶的在前，并保持手动顺序（就是数组顺序，不按活跃时间）', () => {
    const arr = [
      { id: 'a', lastActivityAt: 100 },
      { id: 'p2', pinned: true, lastActivityAt: 10 },
      { id: 'b', lastActivityAt: 300 },
      { id: 'p1', pinned: true, lastActivityAt: 999 },
    ];
    assert.deepEqual(ids(sortSessionsForDisplay(arr)), ['p2', 'p1', 'b', 'a']);
  });

  test('其余按 lastActivityAt 倒序：最近有动静的排最前', () => {
    const arr = [{ id: 'old', lastActivityAt: 1 }, { id: 'mid', lastActivityAt: 50 }, { id: 'new', lastActivityAt: 99 }];
    assert.deepEqual(ids(sortSessionsForDisplay(arr)), ['new', 'mid', 'old']);
  });

  test('时间相同按 id 排，输入顺序怎么变结果都一样（稳定）', () => {
    const a = [{ id: 'c', lastActivityAt: 5 }, { id: 'a', lastActivityAt: 5 }, { id: 'b', lastActivityAt: 5 }];
    const b = [...a].reverse();
    assert.deepEqual(ids(sortSessionsForDisplay(a)), ['a', 'b', 'c']);
    assert.deepEqual(ids(sortSessionsForDisplay(b)), ['a', 'b', 'c']);
  });

  test('还没有记录的新会话按建出来的时刻（timestamp）排；不改输入数组', () => {
    const arr = [{ id: 'x', lastActivityAt: 10 }, { id: 'pending_1', timestamp: 20 }];
    const copy = JSON.stringify(arr);
    assert.deepEqual(ids(sortSessionsForDisplay(arr)), ['pending_1', 'x']);
    assert.equal(JSON.stringify(arr), copy);
  });

  test('快照里冻住的时间优先于会话身上的新时间（操作期间不跳位置）', () => {
    const arr = [{ id: 'a', lastActivityAt: 10 }, { id: 'b', lastActivityAt: 20 }];
    const snap = activitySnapshot(arr);
    const later = [{ id: 'a', lastActivityAt: 30 }, { id: 'b', lastActivityAt: 20 }];
    assert.deepEqual(ids(sortSessionsForDisplay(later, snap)), ['b', 'a'], '还是冻住时的顺序');
    assert.equal(snapshotStale(snap, later), true);
    assert.deepEqual(ids(sortSessionsForDisplay(later, activitySnapshot(later))), ['a', 'b'], '换成新快照后 a 排到组首');
    assert.equal(snapshotStale(activitySnapshot(later), later), false);
    assert.equal(snapshotStale(snap, [...arr, { id: 'n', lastActivityAt: 1 }]), true, '快照里还没有的会话也算要更新');
  });

  test('三类组都用同一个函数，搜索结果也是', () => {
    const SB = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'Sidebar.tsx'), 'utf8');
    assert.match(SB, /const sortForDisplay = \(arr: Session\[\]\) => sortSessionsForDisplay\(arr, shownActivity\);/);
    assert.match(SB, /const archivedSessions = sortForDisplay\(visible\.filter\(\(s\) => s\.archived\)\);/);
    assert.match(SB, /const unassigned = sortForDisplay\(activeSessions\.filter\(\(s\) => !s\.projectId\)\);/);
    assert.match(SB, /const projectSessions = \(p: string\) => sortForDisplay\(activeSessions\.filter\(\(s\) => s\.projectId === p\)\);/);
    /* 搜索时 visible 是命中的那些，分组同样过 sortForDisplay */
    assert.match(SB, /const visible = search\.idle \? rows : \[\.\.\.search\.hits, \.\.\.offSearch\.hits\];/);
    /* 三类组用起来：项目、未分组、已归档各一组数据，排序规则一致 */
    const groups = {
      project: [{ id: 'p', pinned: true, lastActivityAt: 1 }, { id: 'q', lastActivityAt: 2 }, { id: 'r', lastActivityAt: 3 }],
      unassigned: [{ id: 'u1', lastActivityAt: 2 }, { id: 'u2', pinned: true, lastActivityAt: 1 }, { id: 'u3', lastActivityAt: 3 }],
      archived: [{ id: 'z1', lastActivityAt: 1 }, { id: 'z2', lastActivityAt: 9 }],
    };
    assert.deepEqual(ids(sortSessionsForDisplay(groups.project)), ['p', 'r', 'q']);
    assert.deepEqual(ids(sortSessionsForDisplay(groups.unassigned)), ['u2', 'u3', 'u1']);
    assert.deepEqual(ids(sortSessionsForDisplay(groups.archived)), ['z2', 'z1']);
  });
});

describe('操作时不跳位置 + 最多每秒排一次', () => {
  test('菜单开着 / 拖动中 / 改名弹窗开着 / 鼠标在侧栏上 —— 任一个都推迟', () => {
    const idle = { menuOpen: false, dragging: false, renaming: false, hovering: false };
    assert.equal(reorderDeferred(idle), false);
    for (const k of ['menuOpen', 'dragging', 'renaming', 'hovering'] as const) {
      assert.equal(reorderDeferred({ ...idle, [k]: true }), true, k);
    }
  });

  test('推迟时不换快照；放开后立刻（或凑满一秒）换', () => {
    assert.equal(planActivityApply({ stale: true, deferred: true, now: 5000, lastAppliedAt: 0 }), null);
    assert.equal(planActivityApply({ stale: false, deferred: false, now: 5000, lastAppliedAt: 0 }), null);
    assert.deepEqual(planActivityApply({ stale: true, deferred: false, now: 5000, lastAppliedAt: 0 }), { delayMs: 0 });
    assert.deepEqual(planActivityApply({ stale: true, deferred: false, now: 5300, lastAppliedAt: 5000 }), { delayMs: REORDER_MIN_INTERVAL_MS - 300 });
  });

  test('接线：Sidebar 用菜单 / 拖动 / 改名 / 悬停判推迟，悬停跟着 mouseenter / mouseleave', () => {
    const SB = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'Sidebar.tsx'), 'utf8');
    const at = SB.indexOf('const reorderHeld = reorderDeferred({');
    assert.ok(at > 0);
    const block = SB.slice(at, at + 1200);
    assert.match(block, /menuOpen: !!contextMenu \|\| !!projectMenu,/);
    assert.match(block, /dragging: activeId !== null,/);
    assert.match(block, /renaming: !!renamePopup \|\| !!projectRenamePopup,/);
    assert.match(block, /hovering,/);
    assert.match(block, /planActivityApply\(\{ stale: activityStale, deferred: reorderHeld,/);
    assert.match(block, /\}, \[activityStale, reorderHeld\]\);/);
    assert.match(SB, /<div className="sidebar" onMouseEnter=\{\(\) => setHovering\(true\)\} onMouseLeave=\{\(\) => setHovering\(false\)\}>/);
  });
});

describe('拖动：没置顶的组内拖动不再调顺序', () => {
  const SB = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'Sidebar.tsx'), 'utf8');
  test('同组拖动时只有「置顶拖到置顶上」才走 onReorderSessions；跨项目照常 moveInto', () => {
    const at = SB.indexOf('if ((dragged.projectId ?? null) === targetProject) {');
    const end = SB.indexOf('moveInto(sessionId, targetProject);', at);
    assert.ok(at > 0 && end > at);
    const block = SB.slice(at, end);
    const guard = block.indexOf('if (!dragged.pinned || !sessions.find((x) => x.id === overId)?.pinned) return;');
    const reorder = block.indexOf('onReorderSessions?.(arrayMove(sessions, from, to));');
    assert.ok(guard > 0 && reorder > guard, '非置顶的在调用 onReorderSessions 之前就 return');
    assert.equal((SB.match(/onReorderSessions\?\.\(/g) || []).length, 1, '别处没有调它');
  });
});

describe('lastActivityAt 的口径（main/sessionActivity.ts）', () => {
  test('对话消息算；KiroLex 自己的提示（连接 / 重连 / 换模型）和补记花费不算', () => {
    assert.equal(countsAsActivity({ role: 'user', ts: 5 }), true);
    assert.equal(countsAsActivity({ role: 'assistant', ts: 5 }), true);
    assert.equal(countsAsActivity({ role: 'user', ts: 5, kirolex: true }), false);
    assert.equal(countsAsActivity({ role: 'assistant', ts: 5, usageForMessageId: 'a1' }), false);
    assert.equal(countsAsActivity({ role: 'user' }), false);
  });

  test('只往后走：同步拉下来的旧消息不把它拉早', () => {
    assert.equal(nextLastActivity(100, { role: 'user', ts: 200 }), 200);
    assert.equal(nextLastActivity(300, { role: 'assistant', ts: 200 }), 300);
    assert.equal(nextLastActivity(undefined, { role: 'user', ts: 7 }), 7);
    assert.equal(nextLastActivity(100, { role: 'user', ts: 999, kirolex: true }), 100);
    assert.equal(nextLastActivity(undefined, { role: 'user', ts: 999, kirolex: true }), undefined);
  });

  test('老会话从 transcript 补：最后一条对话消息的 ts；没有消息用 createdAt', () => {
    const text = [
      JSON.stringify({ id: 'u1', role: 'user', content: 'hi', ts: 100 }),
      JSON.stringify({ id: 'a1', role: 'assistant', content: 'yo', ts: 250 }),
      JSON.stringify({ id: 'n1', role: 'user', content: '♻️ 重连', ts: 900, kirolex: true }),
      '{"torn',
    ].join('\r\n');
    assert.equal(lastActivityOfTranscriptText(text), 250);
    assert.equal(backfillLastActivity({ createdAt: 10, updatedAt: 5000 }, text), 250);
    assert.equal(backfillLastActivity({ createdAt: 10, updatedAt: 5000 }, ''), 10);
    assert.equal(backfillLastActivity({ lastActivityAt: 77, createdAt: 10 }, text), null, '已经有了不补');
  });

  test('跨电脑合并记录：取较新的那个，不跟 updatedAt', () => {
    assert.equal(mergeLastActivity(5, 9), 9);
    assert.equal(mergeLastActivity(undefined, 9), 9);
    assert.equal(mergeLastActivity(undefined, undefined), undefined);
    const local = { id: 's', updatedAt: 9000, lastActivityAt: 100, title: 't', profile: {} };
    const remote = { id: 's', updatedAt: 1000, lastActivityAt: 500, title: 't', profile: {} };
    assert.equal(mergeRecords(local, remote).lastActivityAt, 500);
    assert.equal(mergeRecords(remote, local).lastActivityAt, 500);
  });
});

describe('sessionStore：写消息才动 lastActivityAt（真读写，临时 HOME）', () => {
  let home = '';
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  let store: typeof import('../src/main/sessionStore.ts');
  const pushed: Array<[string, number]> = [];
  const recOf = (id: string) => JSON.parse(fs.readFileSync(path.join(home, '.kirolex', 'sessions', id, 'record.json'), 'utf8'));
  const seedOld = (id: string, lines: object[], createdAt = 50) => {
    const dir = path.join(home, '.kirolex', 'sessions', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({
      schemaVersion: 1, id, createdAt, updatedAt: 9999, title: id, profile: {}, executorState: 'detached',
    }));
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
  };

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-activity-'));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    assert.equal(os.homedir(), home);
    store = await import('../src/main/sessionStore.ts');
    store.setActivityListener((id, at) => pushed.push([id, at]));
  });
  after(() => {
    store?.setActivityListener(null);
    process.env.HOME = saved.HOME;
    process.env.USERPROFILE = saved.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });

  test('新会话：lastActivityAt = 建出来的时刻', () => {
    const rec = store.createSession('s_new', { model: 'auto' } as any);
    assert.equal(rec.lastActivityAt, rec.createdAt);
  });

  test('改名、置顶、连接（executorState / 重连提示）都不改 lastActivityAt', () => {
    store.createSession('s_keep', { model: 'auto' } as any);
    const T = Date.now() + 1000;
    store.appendMessage('s_keep', { id: 'u1', role: 'user', content: 'hi', ts: T });
    assert.equal(recOf('s_keep').lastActivityAt, T);
    pushed.length = 0;
    store.patchRecord('s_keep', { title: '新名字', titleChangedAt: 5000 });
    store.patchRecord('s_keep', { pinned: true });
    store.patchRecord('s_keep', { executorState: 'attached' });
    store.appendMessage('s_keep', { id: 'n1', role: 'user', content: '♻️ 已经换成新的后端会话', ts: T + 5000, kirolex: true });
    const rec = recOf('s_keep');
    assert.equal(rec.title, '新名字');
    assert.equal(rec.pinned, true);
    assert.equal(rec.lastActivityAt, T, '这些都不算活跃');
    assert.deepEqual(pushed, [], '也不推给侧栏');
  });

  test('定时唤醒消息、回复都会更新它，并推给侧栏', () => {
    store.createSession('s_sched', { model: 'auto' } as any);
    const T = Date.now() + 1000;
    pushed.length = 0;
    store.appendMessage('s_sched', { id: `sched_job1_r1_${T}`, role: 'user', content: '⏰ 定时任务：看看构建', ts: T });
    assert.equal(recOf('s_sched').lastActivityAt, T);
    store.appendMessage('s_sched', { id: 'a_1', role: 'assistant', content: '好了', ts: (T + 5000) });
    assert.equal(recOf('s_sched').lastActivityAt, (T + 5000));
    assert.deepEqual(pushed, [['s_sched', T], ['s_sched', (T + 5000)]]);
  });

  test('老会话第一次加载时从 transcript 补上并写回；没有消息用 createdAt；updatedAt 不动', () => {
    seedOld('s_old', [
      { id: 'u1', role: 'user', content: 'q', ts: 300 },
      { id: 'a1', role: 'assistant', content: 'a', ts: 400 },
      { id: 'n1', role: 'user', content: 'note', ts: 800, kirolex: true },
    ]);
    seedOld('s_empty', [], 42);
    const old = store.readRecord('s_old')!;
    assert.equal(store.ensureLastActivity(old), 400);
    assert.equal(recOf('s_old').lastActivityAt, 400);
    assert.equal(recOf('s_old').updatedAt, 9999);
    assert.equal(store.ensureLastActivity(store.readRecord('s_empty')!), 42);
    assert.equal(recOf('s_empty').lastActivityAt, 42);
  });

  test('同步合并进来的消息按它们自己的 ts 推（只往后走）', () => {
    seedOld('s_sync', [{ id: 'u1', role: 'user', content: 'q', ts: 300 }]);
    store.ensureLastActivity(store.readRecord('s_sync')!);
    fs.appendFileSync(path.join(home, '.kirolex', 'sessions', 's_sync', 'transcript.jsonl'),
      JSON.stringify({ id: 'r1', role: 'assistant', content: '另一台电脑上的回复', ts: 700 }) + '\n');
    pushed.length = 0;
    assert.equal(store.noteActivityFromTranscript('s_sync'), 700);
    assert.equal(recOf('s_sync').lastActivityAt, 700);
    assert.equal(recOf('s_sync').updatedAt, 9999);
    assert.deepEqual(pushed, [['s_sync', 700]]);
    assert.equal(store.noteActivityFromTranscript('s_sync'), null, '没有更新的就不动');
  });
});

describe('接线：主进程推送、渲染层跟着推送', () => {
  const read = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');
  test('index.ts 注入推送、水化时补老会话、合并后按消息 ts 推', () => {
    const M = read('src/main/index.ts');
    assert.match(M, /store\.setActivityListener\(\(sessionId, lastActivityAt\) => \{[\s\S]{0,200}'session:activity'/);
    assert.match(M, /lastActivityAt: store\.ensureLastActivity\(rec\),/);
    assert.equal((M.match(/store\.noteActivityFromTranscript\(sessionId\)/g) || []).length, 2, '桶合并 + 恢复合并');
  });
  test('useAcp 两条水化分支都带 lastActivityAt，并监听 session:activity', () => {
    const H = read('src/renderer/hooks/useAcp.ts');
    assert.match(H, /lastActivityAt: typeof rec\.lastActivityAt === 'number' \? rec\.lastActivityAt : existing\.lastActivityAt,/);
    assert.match(H, /lastActivityAt: typeof rec\.lastActivityAt === 'number' \? rec\.lastActivityAt : undefined,/);
    assert.match(H, /onSessionActivity\?\.\(\(d\) => \{/);
    assert.match(read('src/main/preload.ts'), /ipcRenderer\.on\('session:activity', h\);/);
  });
});
