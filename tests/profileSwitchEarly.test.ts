import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyBeforeStart, settleOnCreated } from '../src/main/creationSwitches.ts';

/*
  **新建中 / 连接中 / 恢复后重连中就能换 agent 和模型**（第 7 轮，用户 2026-12-18：
  「新会话还是恢复会话又不能立刻修改 agent，必须等会话建立了才行」）。
  行为在真起应用的 profileSwitchEarlyE2e.test.ts 里验；这里是不起应用就能跑的几处纯逻辑和接线。
*/

const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
const C = strip(fs.readFileSync(new URL('../src/renderer/components/ChatArea.tsx', import.meta.url), 'utf8'));
const H = strip(fs.readFileSync(new URL('../src/renderer/hooks/useAcp.ts', import.meta.url), 'utf8'));
const M = strip(fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'));
const ZH = fs.readFileSync(new URL('../src/renderer/i18nZh/chat.ts', import.meta.url), 'utf8');
const after = (src: string, anchor: string, n: number) => { const at = src.indexOf(anchor); assert.ok(at >= 0, anchor); return src.slice(at, at + n); };

describe('三个下拉不再要求「已连接」', () => {
  test('agent / kiro 模型 / Claude Code·Codex 模型：只在没有会话、或同一项正在切时禁用', () => {
    const agent = after(C, 'className="composer-select composer-agent-select"', 400);
    assert.match(agent, /disabled=\{!currentSessionId \|\| switchingAgent\}/);
    const kiroModel = after(C, 'onChange={(event) => onModelChange(event.target.value)}', 300);
    assert.match(kiroModel, /disabled=\{!currentSessionId \|\| switchingModel\}/);
    const engineModel = after(C, 'onChange={(event) => void onEngineModelChange(event.target.value)}', 300);
    assert.match(engineModel, /disabled=\{!currentSessionId \|\| !engineModels\?\.options\.length \|\| engineModelBusy\}/);
    for (const s of [agent, kiroModel, engineModel]) assert.doesNotMatch(s.slice(0, s.indexOf('>')), /status !== 'connected'/);
  });

  test('还没连上时登记的切换，徽标说「连上后切换到 X」', () => {
    assert.match(C, /<PendingSwitchBadge target=\{pendingTargetForPeople\(pendingSwitch, \['agent'\]\)\} onCancel=\{\(\) => onCancelPendingSwitch\?\.\('agent'\)\} untilConnected=\{!sessionConnected\}( switching=\{switchingNotTurn\})? \/>/);
    assert.match(C, /onCancel=\{\(\) => onCancelPendingSwitch\?\.\(nonKiro \? 'engineModel' : 'model'\)\} untilConnected=\{!sessionConnected\}( switching=\{switchingNotTurn\})? \/>/);
    assert.match(C, /t\('⏳ Switches to \{target\} once connected', \{ target \}\)/);
    assert.ok(ZH.includes(`'⏳ Switches to {target} once connected': '⏳ 连上后切换到 {target}'`));
    /* 会话里那张「这一轮还在跑…停止这一轮并立即切换」的卡：没连上时没有一轮可停，不画 */
    assert.match(after(C, 'function PendingSwitchCard(', 1200), /if \(connecting\) return null;/);
    assert.match(after(C, 'const pendingCard = hasPendingSwitch ? {', 400), /connecting: !sessionConnected( \|\| switchingNotTurn)?,/);
  });
});

describe('creationSwitches：执行器还没起时选的，起的时候就用', () => {
  test('agent + 模型 + Claude Code / Codex 的模型都并进 profile；远端的 agent 在备好本地工具之后不再改', () => {
    const p: any = { model: 'sonnet', preferredModel: 'sonnet', engine: 'kiro' };
    applyBeforeStart(p, { kiroAgent: 'reviewer', model: 'haiku' });
    assert.equal(p.kiroAgent, 'reviewer');
    assert.equal(p.model, 'haiku');
    assert.equal(p.preferredModel, 'haiku');
    const r: any = { engine: 'kiro' };
    applyBeforeStart(r, { kiroAgent: 'reviewer', model: 'haiku' }, { agent: false });
    assert.equal(r.kiroAgent, undefined, '远端：agent 配置已经写到那台机器上了');
    assert.equal(r.model, 'haiku');
    const c: any = { engine: 'claude', engineModels: { codex: 'gpt' } };
    applyBeforeStart(c, { engineModel: 'opus' });
    assert.deepEqual(c.engineModels, { codex: 'gpt', claude: 'opus' });
  });
  test('起执行器之前选的模型：建好时不再登记二次切换；起之后才选的照旧建好后切', () => {
    const client = { setPermissionMode() {} };
    const p: any = { model: 'sonnet', preferredModel: 'sonnet' };
    applyBeforeStart(p, { model: 'haiku' });
    assert.deepEqual(settleOnCreated(p, client, { model: 'haiku' }), {});
    assert.deepEqual(settleOnCreated({ model: 'sonnet' }, client, { model: 'haiku' }), { model: 'haiku' });
    const c: any = { engine: 'codex' };
    assert.deepEqual(settleOnCreated(c, client, { engineModel: 'gpt-5' }), {}, 'Claude Code / Codex 的模型接上时就设上，不换执行器');
    assert.deepEqual(c.engineModels, { codex: 'gpt-5' });
  });
});

describe('主进程接线', () => {
  test('新建：本机 kiro 起执行器前先问到模型清单，再并新建期间选的；起执行器前再并一次', () => {
    const h = M.slice(M.indexOf("ipcMain.handle('acp:new-session'"), M.indexOf("ipcMain.handle('acp:get-create-stages'"));
    const list = h.indexOf("if (!profile.remote?.sshHost && engine === 'kiro') await localModelIds();");
    const first = h.indexOf('applyBeforeStart(profile, creationSwitches.peek(kiroLexId));');
    const second = h.indexOf('applyBeforeStart(profile, creationSwitches.peek(kiroLexId), { agent: !profile.remote?.sshHost });');
    const start = h.indexOf("connectWithModelFallback(profile, 'new-session'");
    assert.ok(list > 0 && first > list && second > first && start > second);
    assert.ok(h.indexOf('creationSpawned.add(kiroLexId);') > second && h.indexOf('creationSpawned.add(kiroLexId);') < start);
  });
  test('换模型 / 换 agent 的入口：新建中 / 连接中先登记（不等挂载锁），带回选的值', () => {
    assert.match(M, /ipcMain\.handle\('acp:switch-model', \(_event, sessionId: string, model: string\) =>\s*switchBeforeMounted\(sessionId, 'model',[^\n]*\{ model: model\.trim\(\) \|\| DEFAULT_MODEL \}\) \?\? switchModelImpl\(sessionId, model\)\);/);
    assert.match(M, /ipcMain\.handle\('acp:switch-kiro-agent', \(_event, sessionId: string, agentName: string\) =>\s*switchBeforeMounted\(sessionId, 'agent',[^\n]*\{ kiroAgent: agentName\.trim\(\) \}\) \?\? switchKiroAgentImpl\(sessionId, agentName\)\);/);
    const fn = after(M, 'function switchBeforeMounted(', 900);
    assert.match(fn, /const creating = creations\.creating\(sessionId\) && !sessionClients\.get\(sessionId\);/);
    assert.match(fn, /if \(!creating && !attachingSessions\.has\(sessionId\) && !mountLock\.busy\(sessionId\) && !remoteRecovery\.inFlight\(sessionId\)\) return null;/);
    assert.match(fn, /queueSwitchWhileBusy\(sessionId, kind, value, label\)/);
    /* Claude Code / Codex 的模型：新建中也记进这次新建 */
    assert.match(after(M, 'function switchWhileCreating(', 1200), /kind === 'engineModel' && value\?\.category === 'model' \? \{ engineModel: String\(value\?\.value \|\| ''\) \}/);
  });
  test('每次换 agent / 模型都记一行 [profile-switch]', () => {
    const log = after(M, 'function logProfileSwitch(', 600);
    assert.match(log, /logger\.info\('profile-switch', `field=\$\{field\} phase=\$\{phase\} applied=\$\{applied\}/);
    assert.match(M, /logProfileSwitch\(sessionId, kind, 'creating', creationSpawned\.has\(sessionId\) && \(kind === 'model' \|\| kind === 'agent'\) \? 'on-connect' : 'at-create', label\)/);
    assert.match(M, /if \(kind\) logProfileSwitch\(sessionId, kind, 'connecting', 'on-connect', label \|\| ''\);/);
    assert.match(M, /logProfileSwitch\(sessionId, 'model', 'connected', 'now', normalizedModel\);/);
    assert.match(M, /logProfileSwitch\(sessionId, 'agent', 'connected', 'now', normalizedAgent \|\| ''\);/);
    assert.match(M, /logProfileSwitch\(sessionId, 'model', 'connected', 'now', value\);/);
  });
});

describe('渲染层：还没连上时不先连、再切', () => {
  test('新建中 / 连接中：直接交给主进程（和这一轮在跑一样）', () => {
    assert.match(H, /const stillMounting = \(sid: string\): boolean => creatingRef\.current\.has\(sid\) \|\| connectingRef\.current\.has\(sid\);/);
    assert.equal((H.match(/if \(streamingIdsRef\.current\.has\(sessionId\) \|\| stillMounting\(sessionId\)\) \{/g) || []).length, 2);
  });
  test('休眠的：先切（只写记录），再按新记录连上 —— 不再先按旧的连上', () => {
    for (const [anchor, call] of [
      ['const changeSessionAgent = useCallback(', 'window.kiroApi.switchKiroAgent(sessionId, kiroAgent)'],
      ['const changeSessionModel = useCallback(', 'window.kiroApi.switchModel(sessionId, model)'],
    ] as const) {
      const body = after(H, anchor, 4500);
      const rest = body.slice(body.indexOf('const wasAttached = attachedIdsRef.current.has(sessionId);'));
      const sw = rest.indexOf(`const result = await ${call};`);
      const attach = rest.indexOf('if (!wasAttached && result?.ok && result.dormant) {');
      const load = rest.indexOf('await window.kiroApi.loadSession(sessionId, attachCwdFor(sessionId), modelForSession(sessionId))');
      assert.ok(sw >= 0 && attach > sw && load > attach, `${anchor}：先切、再连`);
    }
  });
});
