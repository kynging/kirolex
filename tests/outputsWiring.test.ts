/**
 * 「📦 产出」的接线：标题栏按钮什么时候不渲染、预览栏标签排在最左边、会话说明里有 outputs_mark 那句、
 * kirolex-local 上列出 / 转发 outputs_mark、local_write 写回本机的文件记进产出、outputs.json 跟着 S3 同步。
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  outputsCount, showOutputsButton, outputsTabVisible, parseClosed, withFlag, serializeClosed, shortWhen, type OutputsList,
} from '../src/renderer/outputsView.ts';
import { toolDefs, callTool, type LocalMcpDeps } from '../src/main/localMcp.ts';
import { planUpload, SESSION_UPLOAD_FILES } from '../src/main/s3Sync.ts';

const SRC = path.join(import.meta.dirname, '..', 'src');
const APP = fs.readFileSync(path.join(SRC, 'renderer', 'App.tsx'), 'utf-8');
const MAIN = fs.readFileSync(path.join(SRC, 'main', 'index.ts'), 'utf-8');

const list = (shown: number, hidden: number): OutputsList => ({
  rows: Array.from({ length: shown + hidden }, (_, i) => ({
    key: `f:${i}.md`, path: `/f/${i}.md`, name: `${i}.md`, dir: 'files', lastAt: i, writes: 1, shown: i < shown, by: 'default' as const, state: 'ok' as const,
  })),
  shown, hidden,
});

describe('标题栏「📦 N」和预览栏标签什么时候出现', () => {
  test('N 只计显示的；N = 0 或开关关了按钮不出现', () => {
    assert.equal(outputsCount(list(2, 5), true), 2);
    assert.equal(showOutputsButton(list(2, 5), true), true);
    assert.equal(showOutputsButton(list(0, 5), true), false, 'N = 0 不显示按钮');
    assert.equal(showOutputsButton(list(3, 0), false), false, '设置里关了不显示');
    assert.equal(outputsCount(list(3, 0), false), 0);
    assert.equal(showOutputsButton(undefined, true), false);
  });
  test('标签：开关开着、没被关掉、有记录才出现（只有未显示的也出现，好在那里设为关键）', () => {
    assert.equal(outputsTabVisible(list(0, 2), true, false), true);
    assert.equal(outputsTabVisible(list(1, 0), true, true), false, '这条会话关掉了');
    assert.equal(outputsTabVisible(list(1, 0), false, false), false, '设置里关了');
    assert.equal(outputsTabVisible(list(0, 0), true, false), false);
  });
  test('关掉状态按会话记、能存能读', () => {
    let m = withFlag({}, 's_a', true);
    assert.deepEqual(m, { s_a: true });
    assert.equal(withFlag(m, 's_a', true), m, '没变回原对象');
    m = withFlag(m, 's_b', true);
    assert.deepEqual(parseClosed(serializeClosed(m)), m);
    assert.equal(serializeClosed(withFlag(withFlag(m, 's_a', false), 's_b', false)), null);
    assert.deepEqual(parseClosed('坏的'), {});
  });
  test('时间短写', () => {
    const now = new Date(2026, 11, 17, 18, 0).getTime();
    assert.equal(shortWhen(new Date(2026, 11, 17, 9, 5).getTime(), now), '09:05');
    assert.equal(shortWhen(new Date(2026, 2, 1, 9, 5).getTime(), now), '03-01 09:05');
    assert.equal(shortWhen(new Date(2025, 2, 1).getTime(), now), '2025-03-01');
  });
});

describe('界面接线（源码）', () => {
  test('预览栏标签行里，「📦 产出」排在所有文件标签前面', () => {
    const at = APP.indexOf('<div className="file-tabs" role="tablist"');
    assert.ok(at > 0);
    const block = APP.slice(at, at + 4000);
    const outputs = block.indexOf('{outputsTabEl}');
    const files = block.indexOf('fileTabs.map(');
    assert.ok(outputs > 0 && files > 0 && outputs < files, '产出标签要在 fileTabs.map 之前渲染');
    assert.ok(!block.slice(block.indexOf('>') + 1, outputs).includes('<div'), '它是标签行里的第一个');
    const el = APP.indexOf('const outputsTabEl = ');
    assert.match(APP.slice(el, el + 400), /const outputsTabEl = outputsTab && currentSessionId \? \(\s*<div\s*role="tab"[\s\S]*className=\{`file-tab outputs-tab/, '产出标签受 outputsTab（开关 / 关掉 / 有记录）控制');
  });
  test('标题栏按钮：N = 0 或开关关时直接不渲染；标题栏和单格两处都用它', () => {
    const at = APP.indexOf('const renderOutputsButton = ');
    assert.ok(at > 0);
    const fn = APP.slice(at, at + 600);
    assert.match(fn, /if \(!sid \|\| !showOutputsButton\(list, outputsEnabled\)\) return null;/);
    assert.match(APP, /const outputsEnabled = settings\.showOutputs !== false;/);
    assert.match(APP, /<span className="chat-pane-title"[^\n]*\n\s*\{renderOutputsButton\(sid, false\)\}/);
    assert.match(APP, /const corner = renderOutputsButton\(sid, true\);/);
  });
  test('点文件标签 / 开文件就从产出列表切回文件；显示列表时文件正文只藏不卸', () => {
    const at = APP.indexOf('const setActiveTabFor = useCallback(');
    assert.match(APP.slice(at, at + 300), /if \(id !== null\) setOutputsActiveBy\(\(prev\) => withFlag\(prev, key, false\)\);/);
    assert.match(APP, /className="workspace-file-modal-body"\n[^\n]*\n\s*data-outputs-covered=\{outputsActive \|\| undefined\}/);
    /* 没有文件标签、只开着产出时另有一块面板，排在原来那块后面（别的测试按第一个 workspace-file-panel 切片） */
    const first = APP.indexOf('className="workspace-file-panel"');
    const solo = APP.indexOf('{outputsActive && !fileViewerLoading && !fileViewer && !previewHidden && (');
    assert.ok(first > 0 && solo > first);
    /* 关面板 / 删除归档会话：那几条的产出列表也收起 */
    const drop = APP.indexOf('const dropTabsOf = useCallback(');
    assert.match(APP.slice(drop, drop + 800), /setOutputsActiveBy\(\(prev\) => sessionIds\.reduce\(\(m, sid\) => withFlag\(m, tabKeyOf\(sid\), false\), prev\)\);/);
  });
  test('只有未显示的文件（N = 0，标题栏没按钮）、也没开文件预览时：预览栏右边缘的 ◀ 照样出来，点了打开产出列表', () => {
    const at = APP.indexOf('<div className="file-collapse-area">');
    const seg = APP.slice(at - 80, at + 900);
    assert.match(seg, /\{\(previewHasContent \|\| outputsTab\) && \(\s*<div className="file-collapse-area">/);
    assert.match(seg, /if \(!previewHasContent && currentSessionId\) \{ openOutputsFor\(currentSessionId\); return; \}/);
    assert.match(seg, /\{previewHidden \|\| !previewHasContent \? '◀' : '▶'\}/);
    /* outputsTab 不看 N：只有未显示的记录也算（见上面 outputsTabVisible 的用例） */
    assert.equal(outputsTabVisible(list(0, 3), true, false), true);
    assert.equal(showOutputsButton(list(0, 3), true), false);
  });
  test('设置「其他功能」里有「显示 📦 产出」开关', () => {
    const dlg = fs.readFileSync(path.join(SRC, 'renderer', 'components', 'SettingsDialog.tsx'), 'utf-8');
    assert.match(dlg, /\{ key: 'showOutputs', store: 'settings', group: 'Interface',\s*\n\s*label: 'Show 📦 outputs',/);
  });
  test('右键菜单不提供删除文件', () => {
    const panel = fs.readFileSync(path.join(SRC, 'renderer', 'components', 'OutputsPanel.tsx'), 'utf-8');
    assert.doesNotMatch(panel, /onDelete|deleteFile|unlink|trash|removeFile|rmSync/i);
    assert.doesNotMatch(panel, /t\('Delete(?!d')/,'菜单里没有「删除」项');
  });
});

describe('主进程接线（源码）', () => {
  test('每轮的会话说明里拼 outputs_mark 那句（本机 / 远程都拼，开关关了不拼）', () => {
    const at = MAIN.indexOf('const xs = sessionSearchNote(');
    assert.ok(at > 0);
    assert.match(MAIN.slice(at, at + 600), /if \(injectSettings\.showOutputs !== false\) prompt = \[\{ type: 'text', text: outputsNote\(\) \}, \.\.\.prompt\];/);
  });
  test('本机会话的写文件工具调用（completed）记进 outputs.json；远程会话不记它自己的写文件工具', () => {
    assert.match(MAIN, /if \(!remoteHost && status === 'completed'\) noteOutputWrites\(sessionId, writtenPaths\(next, \{ cwd: String\(entry\.cwd \|\| ''\) \}\), toolCallId\);/);
  });
  test('kirolex-local 挂上 outputs（outputs_mark + local_write 写回本机）', () => {
    assert.match(MAIN, /outputs: outputsMcpTools,/);
  });
  test('IPC：outputs:list / outputs:mark', () => {
    assert.match(MAIN, /ipcMain\.handle\('outputs:list'/);
    assert.match(MAIN, /ipcMain\.handle\('outputs:mark'/);
    /* 取消我的标记 = 带时间的取消记录（同步合并时旧标记不复活） */
    assert.match(MAIN, /markOutputKey\(doc, 'user', key, mark === null \? \{ key: false, at: Date\.now\(\), cleared: true \} : \{ key: mark, at: Date\.now\(\) \}\)/);
    /* 模型补标的新条目记下这台电脑 */
    assert.match(MAIN, /markOutput\(doc, 'model', abs, \{[^\n]*\}, ctx, usageSelfId\(\)\)/);
  });
});

describe('kirolex-local 工具', () => {
  let dir = '';
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });

  test('本地会话（browserOnly）和远程会话都列 outputs_mark；不给 deps.outputs 就不列', () => {
    assert.ok(toolDefs({ browserOnly: true, outputs: true }).some((d) => d.name === 'outputs_mark'));
    assert.ok(toolDefs({ outputs: true }).some((d) => d.name === 'outputs_mark'));
    assert.ok(!toolDefs({ browserOnly: true }).some((d) => d.name === 'outputs_mark'));
  });

  test('outputs_mark 转给 deps.outputs.call；local_write 写成功后报 wrote', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-outputs-mcp-'));
    const calls: any[] = [];
    const wrote: Array<[string, string]> = [];
    const deps: LocalMcpDeps = {
      log: () => {}, notice: () => {},
      outputs: {
        call: async (name, args, sid, workdir) => { calls.push({ name, args, sid, workdir }); return { text: 'ok' }; },
        wrote: (sid, file) => { wrote.push([sid, file]); },
      },
    };
    const local = { sessionId: 's_l', workdir: dir, browserOnly: true };
    const r = await callTool('outputs_mark', { path: 'a.md', key: true }, local, deps);
    assert.equal(r.isError, undefined);
    assert.deepEqual(calls, [{ name: 'outputs_mark', args: { path: 'a.md', key: true }, sid: 's_l', workdir: dir }]);

    const remote = { sessionId: 's_r', workdir: dir };
    await callTool('local_write', { path: 'report.md', content: '# hi' }, remote, deps);
    assert.deepEqual(wrote, [['s_r', path.join(dir, 'report.md')]]);
  });
});

describe('跨电脑同步', () => {
  let root = '';
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ''; });
  test('outputs.json 和 record.json 一样整份上传', () => {
    assert.ok(SESSION_UPLOAD_FILES.includes('outputs.json'));
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-outputs-sync-'));
    fs.mkdirSync(path.join(root, 'sessions', 's_1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'sessions', 's_1', 'record.json'), '{}');
    fs.writeFileSync(path.join(root, 'sessions', 's_1', 'outputs.json'), '{"v":1,"entries":[]}');
    const { upload } = planUpload(root, ['s_1'], {});
    assert.ok(upload.includes(path.join('sessions', 's_1', 'outputs.json')));
  });
  test('合并 / 恢复时 outputs.json 取并集，不整份覆盖', () => {
    const at = MAIN.indexOf('async function mergeBucketSession(');
    assert.match(MAIN.slice(at, at + 6000), /await mergeBucketOutputs\(creds, prefix, sessionId, sdir, round\);/);
    assert.match(MAIN, /const both = mergeOutputs\(mine, parseOutputs\(ob\.toString\('utf-8'\)\)\);/);
    const restore = MAIN.indexOf("ipcMain.handle('s3:restore'");
    assert.match(MAIN.slice(restore, restore + 6000), /if \(existed && abs === path\.join\(localDir, OUTPUTS_FILE\)\) \{ restoreMergeOutputs\(localDir, body\); restored \+= 1; continue; \}/);
    assert.match(MAIN, /writeOutputs\(localDir, mergeOutputs\(readOutputs\(localDir\), parseOutputs\(body\.toString\('utf-8'\)\)\)\);/);
  });
});
