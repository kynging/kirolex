import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isPendingSessionId, pendingCarryOver, PENDING_LATER_TEXT } from '../src/renderer/pendingSession.ts';
import { profileAfterReconnect } from '../src/main/reconnectRecord.ts';
import { keepRecordPlacement } from '../src/main/config.ts';

/*
  **新会话还在启动时对它做的操作不能静默丢、也不能事后被盖回**（用户 2026-12-10，Mac 标准版 1280aec）。
  行为在真起应用的整张矩阵里验（sessionOpsMatrixE2e.test.ts：界面、record.json、执行器、重启后）；这里是几处纯逻辑，
  和接线的快速检查（不起应用就能跑，改坏了先在这里报）。
*/

describe('pendingCarryOver：pending 会话建出真 id 时要补写到记录上的', () => {
  test('改过的标题（手动改的要记改名时刻）、置顶；还是默认 New Chat 的不写', () => {
    assert.deepEqual(pendingCarryOver({ title: '我的名字', pinned: true }, true), { title: '我的名字', manualTitle: true, pinned: true });
    assert.deepEqual(pendingCarryOver({ title: 'fork:周报' }, false), { title: 'fork:周报' }, '分叉自带的名字也写：界面上显示的就是它');
    assert.deepEqual(pendingCarryOver({ title: 'New Chat' }, false), {});
    /* 手动改的名字碰巧以 New Chat 开头：照样带上，记成手动改名 */
    assert.deepEqual(pendingCarryOver({ title: 'New Chat for work', pinned: true }, true), { title: 'New Chat for work', manualTitle: true, pinned: true });
    assert.deepEqual(pendingCarryOver({ title: 'New Chat' }, true), { title: 'New Chat', manualTitle: true });
    assert.deepEqual(pendingCarryOver(undefined, true), {});
  });
  test('isPendingSessionId', () => {
    assert.equal(isPendingSessionId('pending_dup_1_x'), true);
    assert.equal(isPendingSessionId('s_1_x'), false);
    assert.equal(isPendingSessionId(null), false);
  });
});

describe('acp:new-session 建成写盘：盘上记录 + 本次新建定下的字段，项目以盘上为准', () => {
  test('新建期间移到 Alpha / 改名进了记录 → 建成时不被开始时那份 profile 盖回；引擎 / 实际模型 / 机器照写', () => {
    const createdFrom = { engine: 'kiro', model: 'claude-opus-5', preferredModel: 'claude-opus-5', permissionMode: 'ask' } as any;
    const latest = { ...createdFrom, projectId: 'Alpha' } as any;                       // 期间 acp:move-session 写的
    const built = { ...createdFrom, model: 'claude-sonnet-4.5', remote: { sshHost: 'tokyo' } } as any;   // 新建定下来的
    const out: any = keepRecordPlacement(profileAfterReconnect(latest, createdFrom, built), latest);
    assert.equal(out.projectId, 'Alpha');
    assert.equal(out.model, 'claude-sonnet-4.5');
    assert.deepEqual(out.remote, { sshHost: 'tokyo' });
    assert.equal(out.engine, 'kiro');
  });
  test('新建期间移出到未分组（unassigned）：建成时还是未分组', () => {
    const createdFrom = { engine: 'kiro', model: 'm', projectId: 'Alpha' } as any;
    const latest = { engine: 'kiro', model: 'm', unassigned: true } as any;
    const out: any = keepRecordPlacement(profileAfterReconnect(latest, createdFrom, { ...createdFrom }), latest);
    assert.equal(out.projectId, undefined);
    assert.equal(out.unassigned, true);
  });
});

/* ───────── 接线 ───────── */
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
const H = strip(fs.readFileSync(new URL('../src/renderer/hooks/useAcp.ts', import.meta.url), 'utf8'));
const S = strip(fs.readFileSync(new URL('../src/renderer/components/Sidebar.tsx', import.meta.url), 'utf8'));
const M = strip(fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8'));
const ZH = fs.readFileSync(new URL('../src/renderer/i18nZh/shell.ts', import.meta.url), 'utf8');
const fn = (src: string, anchor: string, n = 2500) => { const at = src.indexOf(anchor); assert.ok(at > 0, anchor); return src.slice(at, at + n); };

describe('pending 会话上的每一种操作：要么记下来建好时用，要么明说', () => {
  test('改模型 / 改 agent / 改权限 / 移项目 / 指派项目：记在 pending 会话自己的状态里（不再直接 return）；首条已发、真 id 在建时转给真 id', () => {
    for (const [anchor, patch, forward] of [
      ['const changeSessionModel = useCallback(', /patchPendingSession\(sessionId, \{ model \}, \(\) => sessionModelRef\.current\.set\(sessionId, model\), \(real\) =>/, /window\.kiroApi\.switchModel\(real, model\)/],
      ['const changeSessionAgent = useCallback(', /patchPendingSession\(sessionId, \{ kiroAgent: kiroAgent \|\| undefined \}, undefined, \(real\) =>/, /window\.kiroApi\.switchKiroAgent\(real, kiroAgent\)/],
      ['const changeSessionPermissionMode = useCallback(', /patchPendingSession\(sessionId, \{ permissionMode \}, undefined, \(real\) =>/, /window\.kiroApi\.switchPermissionMode\(real, permissionMode\)/],
      ['const moveSession = useCallback(', /patchPendingSession\(sessionId, \{ projectId: pid \?\? undefined \}, \(\) => duplicateProjectRef\.current\.delete\(sessionId\), \(real\) =>/, /window\.kiroApi\.moveSession\(real, pid\)/],
      ['const assignProject = useCallback(', /patchPendingSession\(sessionId, \{ projectId: pid \}, \(\) => duplicateProjectRef\.current\.delete\(sessionId\), \(real\) =>/, /window\.kiroApi\.moveSession\(real, pid\)/],
    ] as const) {
      const body = fn(H, anchor);
      assert.match(body, patch, anchor);
      assert.match(body.slice(0, 700), forward, `${anchor}：转给真 id`);
      assert.doesNotMatch(body.slice(0, 300), /startsWith\('pending_'\)\) return/, `${anchor}：不再对 pending 直接 return`);
    }
    const helper = fn(H, 'const patchPendingSession = (', 600);
    assert.match(helper, /const real = realIdForPending\(sid\);\s*if \(real && forward\) forward\(real\);/);
  });

  test('首条消息建后端：模型 / 权限 / agent / 项目随 newSession 带过去；标题 / 置顶先登记到真 id；从这一刻起 pending → 真 id 的映射生效', () => {
    const send = fn(H, 'const sendMessage = useCallback(', 20000);
    assert.match(send, /pendingAgentFor\(pendingId, newId\),\s*permissionModeForSession\(pendingId\),/);
    /* 建好换 id 时不再用发送开始时捕获的项目把这一行盖回（等待期间移过项目的话） */
    assert.match(send, /s\.id === prevId \? \{ \.\.\.s, id: sid! \} : s/);
    assert.doesNotMatch(send, /\{ \.\.\.s, id: sid!, projectId: pendingProjectId \}/);
    const helper = fn(H, 'const pendingAgentFor = (', 500);
    assert.match(helper, /pendingRealIdRef\.current\.set\(sid, realId\);[\s\S]*applyPendingCarry\(sid, realId\)/);
    const carry = fn(H, 'const applyPendingCarry = (', 800);
    assert.match(carry, /renameSessionOnDisk\?\.\(realId, carry\.title\)/);
    assert.match(carry, /markSessionTitleChanged\?\.\(realId\)/);
    assert.match(carry, /setSessionPinned\?\.\(realId, true\)/);
    /* 主进程：置顶时记录还没建 → 挂起（原来静默丢掉）；改名本来就走 patchRecord */
    const pin = fn(M, "ipcMain.handle('acp:set-session-pinned'", 900);
    assert.match(pin, /store\.patchRecord\(sessionId, \{ pinned: !!pinned \}\)/);
  });

  test('pending 改名 / 置顶 / 删除：不拿 pending_ id 去写主进程；真 id 在建时转给它', () => {
    assert.match(fn(H, 'const renameSession = useCallback('), /if \(isPendingSessionId\(sessionId\)\) \{ notePendingRename\(sessionId, title\); return; \}/);
    const rename = fn(H, 'const notePendingRename = (', 500);
    assert.match(rename, /renameSessionOnDisk\?\.\(real, title\)/);
    assert.match(rename, /markSessionTitleChanged\?\.\(real\)/);
    const pin = fn(H, 'const togglePin = useCallback(');
    assert.match(pin, /const pinTarget = isPendingSessionId\(sessionId\) \? realIdForPending\(sessionId\) : sessionId;\s*if \(pinTarget\) window\.kiroApi\.setSessionPinned/);
    assert.match(fn(H, 'const deleteSession = useCallback(', 400), /const real = realIdForPending\(sessionId\); if \(real\) void window\.kiroApi\.deleteSession\(real\)/);
  });

  test('做不了的（归档 / 跨电脑同步 / 还没发第一条时的定时任务）：明说「建好后再做」；菜单里置灰、title 写原因', () => {
    assert.match(fn(H, 'const archiveSession = useCallback(', 400), /isPendingSessionId\(sessionId\)\) return void noteError\(sessionId, t\('Available once this chat is created \(send a message first\)'\)\)/);
    assert.match(fn(H, 'const setCrossDevice = useCallback(', 400), /isPendingSessionId\(sessionId\)\) return \{ ok: false, error: t\('Available once this chat is created \(send a message first\)'\) \}/);
    const sched = fn(H, 'const createSchedule = useCallback(', 900);
    assert.match(sched, /if \(realIdForPending\(sessionId\)\) sessionId = realIdForPending\(sessionId\)!;/);
    assert.match(sched, /isPendingSessionId\(sessionId\)\) \{ noteError\(sessionId, t\('Scheduled task not created: \{reason\}', \{ reason: t\('the chat has not been created yet \(send a message first\)'\) \}\)\); return; \}/);
    const disabled = S.match(/ctxSession\.id\.startsWith\('pending_'\) && [^\n]*\n\s*<div className="context-menu-item disabled" aria-disabled="true" title=\{t\('Available once this chat is created \(send a message first\)'\)\}/g) || [];
    assert.ok(disabled.length >= 1, '跨电脑同步置灰');
    assert.match(S, /<div className="context-menu-item disabled" aria-disabled="true" title=\{t\('Available once this chat is created \(send a message first\)'\)\} onClick=\{\(e\) => e\.stopPropagation\(\)\}>\s*\{`🗄️ \$\{t\('Archive'\)\}`\}/);
    assert.ok(ZH.includes(`'${PENDING_LATER_TEXT}': '会话建好后才能用（先发一条消息）'`), '中文');
  });

  test('移动项目子菜单对 pending 会话也给（不再藏起来）', () => {
    const at = S.indexOf("<Submenu label={t('🏷️ Move to project')}>");
    assert.ok(at > 0);
    /* 它前面最近的一个 pending 守卫属于别的项（换引擎在它后面） */
    const before = S.slice(Math.max(0, at - 300), at);
    assert.doesNotMatch(before, /!ctxSession\.id\.startsWith\('pending_'\) && \(\s*<>\s*<div className="context-menu-divider" \/>\s*$/);
  });
});

describe('主进程卡住时界面不跟着等：先改界面、失败改回去', () => {
  test('移项目 / 归档 / 跨电脑同步 / 权限：先改界面，IPC 失败（或只是登记成 pending）就撤回', () => {
    const move = fn(H, 'const moveSession = useCallback(', 2000);
    const opt = move.indexOf('const revert = optimisticSessionPatch(sessionId, { projectId: pid ?? undefined, archived: false });');
    const ipc = move.indexOf('await window.kiroApi.moveSession(sessionId, pid)');
    assert.ok(opt > 0 && ipc > opt, '先改分组再等主进程');
    assert.match(move, /catch \(err\) \{ revert\(\); throw err; \}/);
    const arch = fn(H, 'const archiveSession = useCallback(', 1500);
    assert.ok(arch.indexOf('{ ...s, archived, ...(archived ? { projectId: undefined } : {}) }') < arch.indexOf('await window.kiroApi.archiveSession(sessionId, archived)'));
    const cross = fn(H, 'const setCrossDevice = useCallback(', 800);
    assert.match(cross, /const revert = optimisticSessionPatch\(sessionId, \{ crossDevice: on \}\);[\s\S]*if \(!r\?\.ok\) revert\(\);/);
    const perm = fn(H, 'const changeSessionPermissionMode = useCallback(', 1800);
    assert.match(perm, /const revert = optimisticSessionPatch\(sessionId, \{ permissionMode \}\);[\s\S]*if \(!result\?\.ok \|\| result\.pending\) revert\(\);/);
  });
});

describe('acp:new-session 接线', () => {
  test('新建开始时记下盘上那份；建成写盘走 mergeCreatedProfile（不整份替换），新建期间归档的建成后放掉执行器', () => {
    const h = M.slice(M.indexOf("ipcMain.handle('acp:new-session'"), M.indexOf("ipcMain.handle('acp:get-create-stages'"));
    const cap = h.indexOf('const createdFrom = store.readRecord(kiroLexId)?.profile;');
    assert.ok(cap > 0 && cap < h.indexOf('connectWithModelFallback('), '起执行器之前记下');
    assert.match(h, /mergeCreatedProfile\(kiroLexId, entry, rec, createdFrom\);/);
    assert.doesNotMatch(h, /\n\s*rec\.profile = profile;\n/);
    assert.match(h, /if \(rec\.archived\) void creations\.settle\(kiroLexId\)\.then\(\(\) => detachExecutor\(kiroLexId\)\);/);
    const merge = fn(M, 'function mergeCreatedProfile(', 700);
    assert.match(merge, /keepRecordPlacement\(profileAfterReconnect\(rec\.profile, createdFrom, entry\.profile\), rec\.profile\)/);
    assert.match(merge, /entry\.profile\.projectId = rec\.profile\.projectId/);
    assert.match(merge, /adoptRecordPermission\(sessionId, entry, rec\.profile\)/);
  });
});

describe('手动改过的名字不被自动起标题盖掉（哪怕它以 New Chat 开头），重启后也一样', () => {
  test('改名记下 titleManual；自动起标题看到它就不动；水化时由记录里的 titleChangedAt 恢复', () => {
    assert.match(fn(H, 'const renameSession = useCallback(', 400), /\{ \.\.\.s, title, titleManual: true \}/);
    const auto = fn(H, 'const maybeAutoTitle = (', 2500);
    assert.match(auto, /if \(record\.titleManual\) return;/);
    assert.match(auto, /const stillNew = \(\) => \{ const s = sessionsRef\.current\.find\(\(x\) => x\.id === sid\); return !s\?\.titleManual && /);
    const hydrate = fn(H, 'const hydrateFromDisk = useCallback(', 12000);
    assert.match(hydrate, /titleManual: existing\.titleManual \|\| typeof rec\.titleChangedAt === 'number'/);
    assert.match(hydrate, /titleManual: typeof rec\.titleChangedAt === 'number'/);
    const list = fn(M, "ipcMain.handle('acp:list-durable-sessions'", 2500);
    assert.match(list, /titleChangedAt: \(rec as any\)\.titleChangedAt/);
  });
});

describe('第一次建失败、再发一次：pending 期间手动改的名字不能在失败的那一次里被「用掉」', () => {
  test('applyPendingCarry 按会话自己的 titleManual 判断手动改名，不在建之前清掉标记', () => {
    const carry = fn(H, 'const applyPendingCarry = (', 900);
    assert.match(carry, /pendingCarryOver\(session, !!session\?\.titleManual \|\| renamedPendingRef\.current\.has\(pendingId\)\)/);
    assert.doesNotMatch(carry, /renamedPendingRef\.current\.delete\(/);
    /* 两次调用（第一次失败、第二次成功）结果一样 */
    const s = { title: 'New Chat for work', pinned: true, titleManual: true };
    assert.deepEqual(pendingCarryOver(s, !!s.titleManual), pendingCarryOver(s, !!s.titleManual));
    assert.deepEqual(pendingCarryOver(s, !!s.titleManual), { title: 'New Chat for work', manualTitle: true, pinned: true });
  });
});
