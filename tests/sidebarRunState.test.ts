import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BgJobRow, BgElsewhere } from '../src/renderer/bgJobsView.ts';
import {
  sidebarRunState, sidebarBgBySession, bgBadgeTooltip, replyBadgeTooltip, collapsedBgCount,
} from '../src/renderer/sidebarRunState.ts';
import { sortSessionsForDisplay } from '../src/renderer/sessionOrder.ts';

/**
 * 侧栏区分「有后台任务在跑」和空闲（2026-12-17）：
 *   · 一行的运行指示只有一个主状态：正忙 > 后台任务 > 等回复 > 空闲（只决定状态灯的悬停文字）；🔄 / 📨 图标独立显示（正忙时也不被替换）；
 *   · 别的电脑上的后台任务也算（标电脑名），结束的只在 30 分钟内、结束消息还没同步过来时算（同会话顶部横幅）；
 *   · 折叠的组标题汇总 🔄N（N = 组内有后台任务的会话数）；
 *   · 后台任务状态变化不触发侧栏重排（排序只看 lastActivityAt）。
 */

const MIN = 60_000;
const row = (over: Partial<BgJobRow>): BgJobRow => ({
  jobId: 'bg_1', sessionId: 's1', kind: 'run', label: 'build', command: 'npm run build', state: 'running',
  startedAt: 0, endedAt: null, exitCode: null, pid: 1, events: 0, ...over,
});
const away = (over: Partial<BgElsewhere> = {}): BgElsewhere => ({
  runnerName: 'Office-PC', updatedAt: 0, staleAfterMs: 10 * MIN, cwd: '/w', tail: null, timeoutMs: 30 * MIN,
  stopRequested: false, rerun: null, localCwd: 'C:\\w', rerunHash: 'h', ...over,
});

describe('主状态优先级：正忙 > 后台任务 > 等回复 > 空闲', () => {
  test('四种组合', () => {
    assert.equal(sidebarRunState({ busy: true, bgCount: 2, replyWaits: 1 }), 'busy');
    assert.equal(sidebarRunState({ busy: false, bgCount: 1, replyWaits: 1 }), 'bg');
    assert.equal(sidebarRunState({ busy: false, bgCount: 0, replyWaits: 1 }), 'waiting');
    assert.equal(sidebarRunState({ busy: false, bgCount: 0, replyWaits: 0 }), 'idle');
    assert.equal(sidebarRunState({ busy: true, bgCount: 0, replyWaits: 0 }), 'busy');
  });
});

describe('每条会话的后台任务（本机 + 别的电脑）', () => {
  test('本机只算还在跑的；按会话分组、按开始时间排', () => {
    const m = sidebarBgBySession([
      row({ jobId: 'b', startedAt: 20 }),
      row({ jobId: 'a', startedAt: 10, kind: 'watch' }),
      row({ jobId: 'done', state: 'exited', endedAt: 30 }),
      row({ jobId: 'x', sessionId: 's2' }),
    ], 100);
    assert.deepEqual(m.get('s1')!.map((j) => j.jobId), ['a', 'b']);
    assert.deepEqual(m.get('s2')!.map((j) => j.jobId), ['x']);
    assert.equal(m.has('s3'), false);
  });

  test('别的电脑上在跑的计入（失联的照样计入，同横幅）', () => {
    const m = sidebarBgBySession([
      row({ jobId: 'r', elsewhere: away({ updatedAt: 0 }) }),
    ], 60 * MIN);
    assert.deepEqual(m.get('s1')!.map((j) => j.jobId), ['r']);
  });

  test('别的电脑上结束了的：30 分钟内、结束消息没同步过来才算，之后消失', () => {
    const ended = row({ jobId: 'e', state: 'exited', exitCode: 0, endedAt: 10 * MIN, elsewhere: away({ updatedAt: 10 * MIN }) });
    assert.deepEqual(sidebarBgBySession([ended], 30 * MIN).get('s1')!.map((j) => j.jobId), ['e']);
    assert.equal(sidebarBgBySession([ended], 41 * MIN).has('s1'), false);
    const recorded = row({ ...ended, elsewhere: away({ updatedAt: 10 * MIN, endRecorded: true }) });
    assert.equal(sidebarBgBySession([recorded], 11 * MIN).has('s1'), false);
    assert.equal(sidebarBgBySession([ended], 11 * MIN, new Set(['e'])).has('s1'), false);
  });
});

describe('悬停说明', () => {
  test('🔄：几个、各自标签、已跑多久、在哪台电脑', () => {
    const tip = bgBadgeTooltip([
      row({ jobId: 'a', label: 'build', startedAt: 0 }),
      row({ jobId: 'b', label: 'tail log', kind: 'watch', startedAt: 0, elsewhere: away() }),
    ], 5 * MIN, 'zh');
    assert.match(tip, /2 个后台任务/);
    assert.match(tip, /build/);
    assert.match(tip, /tail log/);
    assert.match(tip, /5 分钟/);
    assert.match(tip, /本机/);
    assert.match(tip, /Office-PC/);
  });

  test('别的电脑上结束了的写结束，失联的写失联', () => {
    const tip = bgBadgeTooltip([
      row({ jobId: 'e', state: 'exited', exitCode: 1, endedAt: 2 * MIN, elsewhere: away({ updatedAt: 2 * MIN }) }),
      row({ jobId: 'l', elsewhere: away({ updatedAt: 0 }) }),
    ], 20 * MIN, 'zh');
    assert.match(tip, /退出码 1/);
    assert.match(tip, /失联/);
  });

  test('📨：在等哪条会话、等了多久', () => {
    const tip = replyBadgeTooltip([{ id: 'w', to: 's9', toTitle: '后端修复', minutes: 7, deadline: 0 }], 'zh');
    assert.match(tip, /后端修复/);
    assert.match(tip, /7 分钟/);
  });
});

describe('折叠组汇总', () => {
  test('N = 组内有后台任务的会话数（不是任务数）', () => {
    const m = sidebarBgBySession([
      row({ jobId: 'a', sessionId: 's1' }),
      row({ jobId: 'b', sessionId: 's1' }),
      row({ jobId: 'c', sessionId: 's2', elsewhere: away() }),
      row({ jobId: 'd', sessionId: 'other' }),
    ], 0);
    assert.equal(collapsedBgCount(['s1', 's2', 's3'], m), 2);
    assert.equal(collapsedBgCount(['s3'], m), 0);
  });
});

describe('后台任务状态变化不触发重排', () => {
  test('排序结果和后台任务无关', () => {
    const sessions = [
      { id: 'a', lastActivityAt: 3 }, { id: 'b', lastActivityAt: 2 }, { id: 'c', lastActivityAt: 1 },
    ];
    const before = sortSessionsForDisplay(sessions).map((s) => s.id);
    // c 起了后台任务：派生的是一张单独的表，会话对象本身（含 lastActivityAt）不动
    const m = sidebarBgBySession([row({ sessionId: 'c' })], 0);
    assert.equal(m.get('c')!.length, 1);
    assert.deepEqual(sessions.map((s) => s.lastActivityAt), [3, 2, 1]);
    assert.deepEqual(sortSessionsForDisplay(sessions).map((s) => s.id), before);
  });

  test('接线：侧栏的排序输入不含后台任务 / 等回复', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'Sidebar.tsx'), 'utf8');
    const at = src.indexOf('const sortForDisplay = ');
    assert.ok(at > 0);
    const line = src.slice(at, src.indexOf('\n', at));
    assert.doesNotMatch(line, /bg|reply/i);
    // 行上的 🔄 / 📨 来自查函数，不写进会话对象
    assert.match(src, /bgFor\?\.\(s\.id\)/);
    assert.match(src, /replyWaitsFor\?\.\(s\.id\)/);
  });
});

describe('接线：点 🔄 打开会话并展开顶部横幅；状态随推送更新', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', ...p), 'utf8');
  test('App 把侧栏的表 / 等回复 / 展开信号接上', () => {
    const app = read('App.tsx');
    assert.match(app, /sidebarBgBySession\(bgJobs, bgBannerNow,/);
    assert.match(app, /bgBySession=\{sidebarBg\}/);
    assert.match(app, /replyWaitsFor=\{replyWaitsFor\}/);
    assert.match(app, /onOpenBgJobs=\{\(id\) => \{ handleSwitchSession\(id\); setBgExpand\(/);
    assert.match(app, /bgExpandSignal=\{sid && bgExpand\?\.sid === sid \? bgExpand\.n : 0\}/);
    // 数据来自推送（bg:changed / 等待登记变化），不靠轮询
    assert.match(app, /onReplyWatchesChanged\?\.\(load\)/);
    assert.match(read('hooks', 'useAcp.ts'), /onBgChanged\?\.\(refresh\)/);
  });
  test('ChatArea：本机那几条和别的电脑那几条都跟着信号展开', () => {
    const chat = read('components', 'ChatArea.tsx');
    assert.match(chat, /<BgExpandContext\.Provider value=\{bgExpandSignal \?\? 0\}>/);
    assert.match(chat, /const expandSignal = useContext\(BgExpandContext\);\s*useEffect\(\(\) => \{ if \(expandSignal\) setOpen\(true\); \}/);
    assert.match(chat, /<OpenOnBgExpand \/>\s*<FoldTail \/>\s*<\/details>/);
  });
});

describe('状态灯恢复原样、后台任务图标用 🔄（不和设置的 ⚙️ 混）', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', ...p), 'utf8');
  test('Sidebar.tsx / global.css 不再有 run-bg / run-waiting', () => {
    for (const src of [read('components', 'Sidebar.tsx'), read('styles', 'global.css')]) {
      assert.doesNotMatch(src, /run-bg|run-waiting|run-\$\{runState\}/);
    }
    assert.doesNotMatch(read('components', 'Sidebar.tsx'), /data-run-state/);
  });
  test('行图标、数字角标、折叠组汇总都用 🔄', () => {
    const src = read('components', 'Sidebar.tsx');
    assert.match(src, /className="session-bg-badge"[\s\S]{0,400}🔄\{bgCount > 1 && <span className="session-badge-count">\{bgCount\}<\/span>\}/);
    assert.match(src, /className="project-bg-sum"[^\n]*>🔄\{n\}<\/span>/);
  });
  test('Sidebar.tsx / sidebarRunState.ts 不再把 ⚙️ 当后台任务图标', () => {
    const sb = read('components', 'Sidebar.tsx');
    // 剩下的 ⚙️ 只能是设置入口那一个按钮
    const lines = sb.split('\n').filter((l) => l.includes('⚙️'));
    assert.ok(lines.every((l) => !/后台|bg|session-bg-badge|project-bg-sum/i.test(l)), lines.join('\n'));
    assert.doesNotMatch(read('sidebarRunState.ts'), /⚙️/);
  });
  test('悬停说明：bg_run 一行 🔄，watch 一行 👀', () => {
    const tip = bgBadgeTooltip([
      row({ jobId: 'a', label: 'build' }),
      row({ jobId: 'b', label: 'tail log', kind: 'watch' }),
    ], MIN, 'zh');
    assert.match(tip, /^🔄 build/m);
    assert.match(tip, /^👀 tail log/m);
    assert.doesNotMatch(tip, /⚙️/);
  });
});
