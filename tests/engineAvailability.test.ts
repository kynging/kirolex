/**
 * 没有会话 / 本机没配好引擎时的几条判断（`src/renderer/engineAvailability.ts`）：
 *   · 新建会话默认用哪个引擎 —— 只在本机检测到的里选，不再无条件回落到 kiro-cli；
 *   · 一个都没有时给 null（界面引导去 设置 → 机器 → 本机）；
 *   · 本机没设 kiro 启动命令时不去问 kiro 的模型 / agent 清单（不然 `acp:list-models` 在后台反复报错）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickNewChatEngine, kiroListsAllowed, showNoSessionState } from '../src/renderer/engineAvailability.ts';

const st = (kiro: string, claude: string, codex: string) => [
  { engine: 'kiro' as const, state: kiro as any },
  { engine: 'claude' as const, state: claude as any },
  { engine: 'codex' as const, state: codex as any },
];

test('只配了 claude：记住的是 kiro（默认值）也用 claude，不回落到 kiro-cli', () => {
  assert.equal(pickNewChatEngine('kiro', st('missing', 'ok', 'missing')), 'claude');
});

test('只配了 codex：用 codex', () => {
  assert.equal(pickNewChatEngine('kiro', st('missing', 'missing', 'ok')), 'codex');
  assert.equal(pickNewChatEngine('claude', st('missing', 'missing', 'ok')), 'codex');
});

test('记住的那个能用就用它', () => {
  assert.equal(pickNewChatEngine('codex', st('ok', 'ok', 'ok')), 'codex');
  assert.equal(pickNewChatEngine('kiro', st('ok', 'ok', 'missing')), 'kiro');
});

test('记住的那个装了但没登录：仍用它（选它多半就是要去登录，不能一选就被弹回别的）', () => {
  assert.equal(pickNewChatEngine('kiro', st('not-logged-in', 'ok', 'missing')), 'kiro');
  assert.equal(pickNewChatEngine('codex', st('ok', 'ok', 'not-logged-in')), 'codex');
});

test('记住的那个没装：换成能直接用的，优先于只是装了没登录的', () => {
  assert.equal(pickNewChatEngine('kiro', st('missing', 'not-logged-in', 'ok')), 'codex');
});

test('都只是装了没登录：仍按记住的 / 顺序给一个（界面会提示登录），不当成一个都没有', () => {
  assert.equal(pickNewChatEngine('kiro', st('missing', 'not-logged-in', 'missing')), 'claude');
  assert.equal(pickNewChatEngine('codex', st('missing', 'not-logged-in', 'not-logged-in')), 'codex');
});

test('一个都没检测到：null（引导去设置），不默认 kiro', () => {
  assert.equal(pickNewChatEngine('kiro', st('missing', 'missing', 'missing')), null);
});

test('还没拿到成功的检测结果（检测中 / 检测失败）：null，不拿记住的（全新配置下就是 kiro）去起', () => {
  assert.equal(pickNewChatEngine('codex', undefined), null);
  assert.equal(pickNewChatEngine('kiro', undefined), null);
});

test('本机没设 kiro 启动命令：不问本机 kiro 的清单；配置还没读到也先不问', () => {
  assert.equal(kiroListsAllowed('local', { loaded: true, localBins: undefined }), false);
  assert.equal(kiroListsAllowed('local', { loaded: true, localBins: { claude: 'claude' } }), false);
  assert.equal(kiroListsAllowed('local', { loaded: false }), false);
  assert.equal(kiroListsAllowed('local', { loaded: true, localBins: { kiro: '/usr/local/bin/kiro-cli' } }), true);
});

test('本机 kiro 状态已是 ✅（刚装好、配置还没重读）：可以问', () => {
  assert.equal(kiroListsAllowed('local', { loaded: true, localBins: undefined }, 'ok'), true);
  assert.equal(kiroListsAllowed('local', { loaded: true, localBins: undefined }, 'missing'), false);
});

test('远端机器的清单不受本机配置影响（远程会话逻辑不变）', () => {
  assert.equal(kiroListsAllowed('tokyo', { loaded: true, localBins: undefined }), true);
  assert.equal(kiroListsAllowed('tokyo', { loaded: false }), true);
});

test('空状态：只有已加载完且一条会话都没有时才显示（加载中不闪空状态）', () => {
  assert.equal(showNoSessionState({ hydrated: true, sessionCount: 0 }), true);
  assert.equal(showNoSessionState({ hydrated: false, sessionCount: 0 }), false);
  assert.equal(showNoSessionState({ hydrated: true, sessionCount: 3 }), false);
});

/* ── 接线（App.tsx 不能 import，按源码扫）── */
import fs from 'node:fs';
import path from 'node:path';
const APP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
const sliceFrom = (anchor: string, len: number) => {
  const i = APP.indexOf(anchor);
  assert.ok(i >= 0, `找不到 ${anchor}`);
  return APP.slice(i, i + len);
};

test('接线：本机没设 kiro 启动命令时 refreshModels / refreshAgents 不发 IPC', () => {
  const models = sliceFrom('const refreshModels = useCallback(', 900);
  assert.match(models, /machine === 'local' && !localKiroListsRef\.current[\s\S]*?return;[\s\S]*?listModels\(/);
  const agents = sliceFrom('const refreshAgents = useCallback(', 400);
  assert.match(agents, /machine === 'local' && !localKiroListsRef\.current\) return;[\s\S]*?listKiroAgents\(/);
  assert.match(APP, /localKiroListsRef\.current = localKiroLists;/);
});

test('接线：新建会话两条入口都用 newChatEngineFor 挑出来的引擎，不再直接传记住的 newChatEngine', () => {
  for (const anchor of ['const handleNewSessionInProject = useCallback(', 'const handleCreateChat = useCallback(']) {
    const body = sliceFrom(anchor, 1400);
    assert.match(body, /newChatEngineFor\(/, anchor);
    assert.match(body, /if \(!engine\)/, anchor);
    assert.doesNotMatch(body, /engine: newChatEngine\b/, anchor);
  }
});

test('接线：一条会话都没有时主区域渲染 NoSessionState 而不是 ChatArea', () => {
  const block = sliceFrom('{!splitActive ? (', 900);
  assert.match(block, /showNoSessionState\(\{ hydrated, sessionCount: sessions\.length \}\)[\s\S]*?<NoSessionState[\s\S]*?renderPane\(panes\[0\] \|\| currentSessionId, true, false\)/);
});

test('接线：新建会话框在检测中 / 检测失败时「创建」不可点，失败时能重新检测', () => {
  assert.match(APP, /onClick=\{handleCreateChat\} disabled=\{!newChatEngineShown\}/);
  assert.match(APP, /noLocalEngine && localDetect === 'failed' && \([\s\S]{0,700}?engineStore\.load\('local', true\)/);
  assert.match(APP, /noLocalEngine && localDetect === 'checking' && \(/);
});
