/**
 * 第 20 轮（用户 2026-12-25 实测）：kiro 远程会话用 local_bash 在本机重新生成 docx，预览仍弹「文件在 KiroLex 外被修改了」。
 *
 * 原因：kiro 给 MCP 工具调用的标题是 `Running: @kirolex-local/local_bash`（kind 为空），`bareToolName` 认不出 → 不算命令，
 * 来源判断没登记这条命令。守的是：
 *   1. 三家引擎的真实标题都认得出是命令（`bareToolName` / `isCommandCall`）；
 *   2. 不再只靠标题：`local_bash` 由 KiroLex 自己执行，执行前后自己登记（localMcp 的 `commandRunning`）—— 标题认不出也算；
 *   3. 后台任务（bg_run / watch）以任务的起止为准（`OriginActivity.syncBackground`）。
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bareToolName, isCommandCall, commandToolKind } from '../src/main/toolTrace.ts';
import { OriginActivity, decideOrigin, backgroundRuns, COMMAND_GRACE_MS } from '../src/main/writeOrigin.ts';
import { BgJobManager } from '../src/main/bgJobs.ts';
import { callTool } from '../src/main/localMcp.ts';
import { fileChangeAction } from '../src/renderer/externalChange.ts';

const win = process.platform === 'win32';
const FILES = win ? 'C:\\Users\\k\\.kirolex\\sessions\\s_1797480377709_jo6e6k\\files' : '/Users/keyinan/.kirolex/sessions/s_1797480377709_jo6e6k/files';
const DOCX = win ? `${FILES}\\Yeepay FY2027 TAP.docx` : `${FILES}/Yeepay FY2027 TAP.docx`;
const SID = 's_1797480377709_jo6e6k';

describe('三家引擎的真实工具标题', () => {
  test('kiro：「Running: @kirolex-local/local_bash」「Running: mcp__…」「Running local_bash from kirolex-local」', () => {
    assert.equal(bareToolName('Running: @kirolex-local/local_bash'), 'local_bash');
    assert.equal(bareToolName('Running: mcp__kirolex-local__bg_run'), 'bg_run');
    assert.equal(bareToolName('Running local_bash from kirolex-local'), 'local_bash');
    assert.equal(isCommandCall({ title: 'Running: @kirolex-local/local_bash' }), true, '实测：kind 为空，只有这个标题');
    assert.equal(commandToolKind({ title: 'Running: @kirolex-local/watch' }), 'watch');
  });

  test('Claude Code：mcp__kirolex-local__local_bash；Codex：kirolex-local.local_bash / kirolex-local/local_bash', () => {
    assert.equal(bareToolName('mcp__kirolex-local__local_bash'), 'local_bash');
    assert.equal(bareToolName('kirolex-local.local_bash'), 'local_bash');
    assert.equal(bareToolName('kirolex-local/local_bash'), 'local_bash');
    assert.equal(isCommandCall({ toolName: 'mcp__kirolex-local__local_bash' }), true);
  });

  test('描述性标题照旧不是工具名（kiro 的「Running: ls」冒号后面是命令本身）', () => {
    assert.equal(bareToolName('Running: ls -la'), undefined);
    assert.equal(bareToolName('Read src/x.ts'), undefined);
    assert.equal(isCommandCall({ title: 'Running: @kirolex-local/local_read' }), false, 'local_read 不是命令');
  });
});

describe('真实时序：start → localmcp 执行 → 文件变化 → completed', () => {
  test('引擎的工具调用（标题已认得）+ localMcp 自己登记：06:46:20 开始、06:46:22 docx 变了 → kirolex（by=command）', () => {
    let now = Date.parse('2026-12-25T06:46:20.098Z');
    const a = new OriginActivity({ now: () => now });
    /* [tool] start … Running: @kirolex-local/local_bash —— 工具调用这条路（noteCommandOrigin 的判据） */
    const call = { title: 'Running: @kirolex-local/local_bash' };
    if (isCommandCall(call)) a.commandStart(`${SID}:R51PWpm3`, { session: SID, roots: [FILES], command: call.title });
    now = Date.parse('2026-12-25T06:46:20.415Z');
    /* [localmcp] local_bash … —— KiroLex 自己执行前登记 */
    a.commandStart(`${SID}:local:1`, { session: SID, roots: [FILES], command: "cd ~/.kirolex/envs/x/work && /usr/bin/python3 - <<'EOF'" });
    now = Date.parse('2026-12-25T06:46:22.108Z');
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'kirolex', by: 'command', session: SID });
    now = Date.parse('2026-12-25T06:46:24.377Z');
    a.commandEnd(`${SID}:local:1`);
    a.commandEnd(`${SID}:R51PWpm3`);
    now += COMMAND_GRACE_MS + 1;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' }, '命令结束 10 秒后的变化照旧算外部');
  });

  test('只有 localMcp 登记、引擎的标题认不出（任何格式）也判 kirolex', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    if (isCommandCall({ title: 'Something weird' })) assert.fail('这种标题不该认成命令');
    a.commandStart(`${SID}:local:7`, { session: SID, roots: [FILES], command: 'python3 gen.py' });
    now += 1500;
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
  });

  test('有批注时：真正的外部修改照旧先问（保护不变）；命令期间的变化不问', () => {
    const a = new OriginActivity();
    const external = decideOrigin('external', a, DOCX);
    assert.equal(fileChangeAction({ origin: external.origin, pendingMarks: 2 }), 'prompt');
    a.commandStart(`${SID}:local:8`, { session: SID, roots: [FILES], command: 'python3 gen.py' });
    const byCommand = decideOrigin('external', a, DOCX);
    assert.equal(fileChangeAction({ origin: byCommand.origin, pendingMarks: 2 }), 'reload');
  });
});

describe('localMcp 的 local_bash：执行前后自己登记（不靠标题）', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-cmdorigin-'));

  test('执行之前 start、结束之后 end，同一个 key、带 cwd 和命令', async () => {
    const dir = tmp();
    try {
      const seen: Array<[string, string, string, string]> = [];
      let startedBeforeRun = false;
      const r = await callTool('local_bash', { command: win ? 'echo hi' : 'echo hi' }, { sessionId: 's9', workdir: dir }, {
        log: () => {}, notice: () => {},
        commandRunning: (sid, phase, run) => { seen.push([sid, phase, run.key, run.command]); if (phase === 'start') startedBeforeRun = true; },
      });
      assert.notEqual(r.isError, true);
      assert.ok(startedBeforeRun);
      assert.equal(seen.length, 2);
      assert.deepEqual(seen.map((x) => x[1]), ['start', 'end']);
      assert.equal(seen[0][2], seen[1][2], '同一个 key');
      assert.match(seen[0][2], /^s9:local:\d+$/);
      assert.equal(seen[0][3], 'echo hi');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('命令出错 / 超时也会 end', async () => {
    const dir = tmp();
    try {
      const phases: string[] = [];
      const deps = { log: () => {}, notice: () => {}, commandRunning: (_s: string, phase: 'start' | 'end') => { phases.push(phase); } };
      await callTool('local_bash', { command: win ? 'exit /b 3' : 'exit 3' }, { sessionId: 's9', workdir: dir }, deps);
      await callTool('local_bash', { command: win ? 'ping -n 5 127.0.0.1 >nul' : 'sleep 5', timeoutMs: 200 }, { sessionId: 's9', workdir: dir }, deps);
      assert.deepEqual(phases, ['start', 'end', 'start', 'end']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('后台任务（bg_run / watch）以任务的起止为准', () => {
  test('任务出现 → 开始；任务不在了 → 结束，10 秒后外部修改恢复按外部处理', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const roots = () => [FILES];
    a.syncBackground([{ key: `${SID}:bg:j1`, session: SID, command: 'python3 long_build.py' }], roots);
    now += 60_000;                                       // 工具调用早就返回了，任务还在跑
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
    a.syncBackground([], roots);                         // 任务结束
    now += COMMAND_GRACE_MS - 1;
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
    now += 2;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('同一个任务的重复通知不重新登记；别的任务各算各的', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const roots = () => [FILES];
    a.syncBackground([{ key: 'k1', session: SID, command: 'a' }, { key: 'k2', session: SID, command: 'b' }], roots);
    a.syncBackground([{ key: 'k2', session: SID, command: 'b' }], roots);   // k1 结束
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).by, 'command', 'k2 还在跑');
    a.syncBackground([{ key: 'k1', session: SID, command: 'a' }], roots);   // k1 不会复活（已结束的调用）、k2 结束
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });
});

describe('KiroLex 自己执行的命令不跟着回复走', () => {
  test('回复结束但后台任务继续运行：超过 10 秒后它写的文件仍算 kirolex；任务真结束 10 秒后才算外部', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const roots = () => [FILES];
    const job = [{ key: `${SID}:bg:j1`, session: SID, command: 'python3 long_build.py' }];
    a.syncBackground(job, roots);
    a.sessionTurnEnded(SID);                            // 这一轮回复结束了（index.ts 的 done / error）
    now += COMMAND_GRACE_MS + 1;
    a.syncBackground(job, roots);                       // 同一任务还在跑
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'kirolex', by: 'command', session: SID });
    now += 2 * 60 * 60_000;                             // 跑了两个小时（watch 可以很长）也不套 60 分钟上限
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
    a.syncBackground([], roots);                        // 任务真正结束
    now += COMMAND_GRACE_MS + 1;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' });
  });

  test('执行器断开（sessionStopped）也不收后台任务；引擎报来的工具调用照收', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.syncBackground([{ key: `${SID}:bg:j1`, session: SID, command: 'x' }], () => [FILES]);
    a.commandStart(`${SID}:tool1`, { session: SID, roots: [FILES], command: 'y' });
    a.sessionStopped(SID);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).by, 'command', '后台任务还在跑');
    a.syncBackground([], () => [FILES]);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external', '引擎的那条已经随断开收了，后台任务结束后都不算了');
  });

  test('local_bash（owned）跑着的时候回复被取消：命令照旧算在跑，直到 KiroLex 自己报它结束', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart(`${SID}:local:3`, { session: SID, roots: [FILES], command: 'python3 gen.py' }, { owned: true });
    a.sessionTurnEnded(SID);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
    a.commandEnd(`${SID}:local:3`);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });
});

describe('后台任务按完整命令和实际 cwd 登记（running() 里只有 80 字摘要）', () => {
  const managers: BgJobManager[] = [];
  afterEach(async () => { for (const m of managers.splice(0)) await m.stopAll(); });

  test('真起一个后台任务：命令里第 80 字之后才提到会话目录外的文件 —— 按摘要对不上（external），按完整命令对得上（kirolex）', async () => {
    const outside = path.join(os.tmpdir(), 'kirolex-outside-dir', 'Quarterly Report Final.docx');
    let running: Array<{ jobId: string; sessionId: string; command: string }> = [];
    const m = new BgJobManager({ wake: () => {}, note: () => {}, changed: (r) => { running = r; }, log: () => {} });
    managers.push(m);
    const pad = 'x'.repeat(120);
    const command = `"${process.execPath}" -e "setTimeout(() => {}, 20000)" ${pad} "${outside}"`;
    const r = m.start({ sessionId: SID, kind: 'run', command, label: '', cwd: os.tmpdir(), timeoutMs: 300_000 });
    assert.ok(r.ok);
    assert.equal(running.length, 1);
    assert.ok(running[0].command.length <= 80 && !running[0].command.includes('Quarterly'), 'running() 只有摘要（界面 / 落盘照旧）');

    let now = 1000;
    /* 只按摘要登记：命令里提到的那份文件对不上 */
    const bySummary = new OriginActivity({ now: () => now });
    bySummary.syncBackground(running.map((j) => ({ key: `${j.sessionId}:bg:${j.jobId}`, session: j.sessionId, command: j.command })), () => [FILES]);
    assert.equal(decideOrigin('external', bySummary, outside).origin, 'external');

    /* backgroundRuns：按 jobId 取完整命令和实际 cwd */
    const runs = backgroundRuns(running, (sid, jobId) => m.detail(sid, jobId));
    assert.equal(runs[0].command, command);
    assert.equal(runs[0].cwd, os.tmpdir());
    const a = new OriginActivity({ now: () => now });
    a.syncBackground(runs, (sid, cwd) => [FILES, cwd || '']);
    a.sessionTurnEnded(SID);                            // 回复结束
    now += COMMAND_GRACE_MS + 1;
    assert.deepEqual(decideOrigin('external', a, outside), { origin: 'kirolex', by: 'command', session: SID });
  });

  test('取不到详情（任务刚好没了 / 别的会话）时退回摘要，不报错', () => {
    const runs = backgroundRuns([{ jobId: 'j1', sessionId: SID, command: 'short summary' }], () => null);
    assert.deepEqual(runs, [{ key: `${SID}:bg:j1`, session: SID, command: 'short summary' }]);
    const thrown = backgroundRuns([{ jobId: 'j2', sessionId: SID, command: 'x' }], () => { throw new Error('boom'); });
    assert.equal(thrown[0].command, 'x');
  });
});
