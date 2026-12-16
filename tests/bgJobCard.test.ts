import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { bgCardStatus, bgMetaItems, type BgJobRow } from '../src/renderer/bgJobsView.ts';

/**
 * 后台命令横幅展开后是一张完整的卡（2026-12-15：展开内容没有背景，直接浮在聊天背景上，和下面的消息分不开）。
 * 守的是：本机 / 别的电脑同一套卡片；状态只看左侧竖条；命令 / 输出是等宽代码块（命令横向滚动、输出限高约 12 行并滚到底）；
 * 工作目录 / jobId / 状态 / 已用时间是一行「标签: 值」。
 */

const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf-8');
const CSS = read('../src/renderer/styles/global.css');
const CHAT = read('../src/renderer/components/ChatArea.tsx');
const rule = (sel: string) => {
  const at = CSS.indexOf(`${sel} {`);
  assert.ok(at >= 0, `missing CSS ${sel}`);
  return CSS.slice(at, CSS.indexOf('}', at));
};

const row = (over: Partial<BgJobRow>): BgJobRow => ({
  jobId: 'bg_1', sessionId: 's1', kind: 'run', label: 'l', command: 'c', state: 'running', startedAt: 0, endedAt: null,
  exitCode: null, pid: null, events: 0, ...over,
});

describe('状态竖条的颜色档', () => {
  test('在跑 / 失联 / 失败（没能运行、超时、限流、退出码非 0）/ 正常结束', () => {
    assert.equal(bgCardStatus(row({}), 0), 'running');
    const el = { runnerName: 'm', updatedAt: 0, staleAfterMs: 1000, cwd: '/', tail: null, timeoutMs: 1, stopRequested: false, rerun: null, localCwd: '/', rerunHash: 'h' };
    assert.equal(bgCardStatus(row({ elsewhere: el }), 5000), 'lost');
    for (const state of ['failed', 'timeout', 'rate-limited']) assert.equal(bgCardStatus(row({ state }), 0), 'failed');
    assert.equal(bgCardStatus(row({ state: 'exited', exitCode: 2 }), 0), 'failed');
    assert.equal(bgCardStatus(row({ state: 'exited', exitCode: 0 }), 0), 'ended');
    assert.equal(bgCardStatus(row({ state: 'stopped' }), 0), 'ended');
  });
});

describe('「标签: 值」那一行', () => {
  test('工作目录、jobId、状态、已用时间、开始、最长；没给 cwd 的不出现', () => {
    const items = bgMetaItems({ jobId: 'bg_x', cwd: 'D:\\p', status: '运行中', startedAt: 0, timeoutMs: 3600_000 }, 90_000, 'zh');
    assert.deepEqual(items.map((i) => i.key), ['cwd', 'job', 'status', 'elapsed', 'started', 'limit']);
    assert.equal(items.find((i) => i.key === 'cwd')!.value, 'D:\\p');
    assert.equal(items.find((i) => i.key === 'job')!.value, 'bg_x');
    assert.equal(items.find((i) => i.key === 'elapsed')!.value, '1 分钟');
    assert.deepEqual(bgMetaItems({ jobId: 'bg_x', status: 's', startedAt: 0 }, 0, 'en').map((i) => i.key), ['job', 'status', 'elapsed', 'started']);
    /* 结束了的按结束时刻算已用时间 */
    assert.equal(bgMetaItems({ jobId: 'b', status: 's', startedAt: 0, endedAt: 30_000 }, 99_999_999, 'en').find((i) => i.key === 'elapsed')!.value, '30s');
  });
});

describe('卡片样式', () => {
  test('一张卡：浮起层底色 + 1px 边框 + 圆角；标题行透明、不另画边框（展开时和内容连成一块）', () => {
    const card = rule('.bg-job-card');
    assert.match(card, /background: var\(--bg-job-card\)/);
    assert.match(card, /border: 1px solid var\(--border\)/);
    assert.match(card, /border-radius: 8px/);
    assert.match(card, /box-shadow: inset 3px 0 0 var\(--bg-job-stripe\)/);
    assert.match(rule('.bg-job-card > .bg-job-row'), /background: transparent; border: 0; border-radius: 0/);
  });

  test('状态只换竖条颜色，沿用现有状态色', () => {
    assert.ok(CSS.includes('.bg-job-card[data-status="running"] { --bg-job-stripe: var(--success); }'));
    assert.ok(CSS.includes('.bg-job-card[data-status="failed"] { --bg-job-stripe: var(--error); }'));
    assert.ok(CSS.includes('.bg-job-card[data-status="lost"] { --bg-job-stripe: var(--warning); }'));
    assert.ok(!/\.bg-job-card\[data-status="[a-z]+"\] \{[^}]*background:/.test(CSS), '状态整块变色了');
  });

  test('命令：等宽、深一档底色、不折行横向滚动；输出：等宽、限高约 12 行可滚动', () => {
    const both = rule('.bg-job-command,\n.bg-job-tail');
    assert.match(both, /font-family: var\(--mono-font\)/);
    assert.match(both, /background: var\(--bg-job-code/);
    const cmd = rule('.bg-job-command');
    assert.match(cmd, /white-space: pre;/);
    assert.match(cmd, /overflow: auto/);
    const tailAt = CSS.indexOf('.bg-job-tail {\n  white-space');
    const tail = CSS.slice(tailAt, CSS.indexOf('}', tailAt));
    assert.ok(tail.length > 20, '没有输出末尾那条单独的规则');
    assert.match(tail, /max-height: calc\(12 \* 1\.5em \+ 12px\)/);
    assert.match(tail, /overflow-y: auto/);
    assert.match(rule('.bg-job-meta'), /flex-wrap: wrap/);
  });

  test('深色 / 浅色各有一档代码块底色；高对比度和系统强制配色有单独规则', () => {
    assert.ok(CSS.includes(':where([data-theme="light"]) .bg-job-card { --bg-job-code:'));
    assert.ok(CSS.includes('@media (prefers-contrast: more) {\n  .bg-job-card, .bg-job-command, .bg-job-tail { border-color: var(--border-strong); }'));
    assert.ok(CSS.includes('@media (forced-colors: active) {\n  .bg-job-card, .bg-job-command, .bg-job-tail'));
  });

  test('接线：本机和别的电脑的卡片都是 .bg-job-card + data-status；输出末尾用 BgTail（自动滚到底），标签行用 BgMeta', () => {
    assert.ok(CHAT.includes("className={`bg-job-local bg-job-card${open ? ' open' : ''}`} data-status={bgCardStatus(job, now)}"));
    assert.ok(CHAT.includes("className={`bg-job-remote bg-job-card${lost ? ' lost' : ''}${running ? '' : ' ended'}`} data-status={bgCardStatus(job, bgNow)}"));
    assert.ok(CHAT.includes('{!running && <BgTail text={e.tail || t(\'(no output)\')} />}'));
    const tail = CHAT.slice(CHAT.indexOf('const BgTail: React.FC'), CHAT.indexOf('const LocalBgJob: React.FC'));
    assert.ok(tail.includes('el.scrollTop = el.scrollHeight;'));
    assert.ok(tail.includes("box.addEventListener('toggle', onToggle);"));
    assert.ok(CHAT.includes('<BgMeta items={bgMetaItems({'));
  });
});
