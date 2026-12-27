/**
 * 「📦 产出」的接线：聊天区「📦 N」胶囊什么时候不渲染、点它弹出浮层（点一行在预览栏开文件、Esc / 点外面收起、不出窗口）、
 * 预览栏里不再有产出标签（◀ 恢复原样）、会话说明里有 outputs_mark 那句、kirolex-local 上列出 / 转发 outputs_mark、
 * local_write 写回本机的文件记进产出、outputs.json 跟着 S3 同步。
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { outputsCount, showOutputsButton, placeOutputsPopover, shortWhen, type OutputsList } from '../src/renderer/outputsView.ts';
import { toolDefs, callTool, type LocalMcpDeps } from '../src/main/localMcp.ts';
import { planUpload, SESSION_UPLOAD_FILES } from '../src/main/s3Sync.ts';

const SRC = path.join(import.meta.dirname, '..', 'src');
const APP = fs.readFileSync(path.join(SRC, 'renderer', 'App.tsx'), 'utf-8');
const MAIN = fs.readFileSync(path.join(SRC, 'main', 'index.ts'), 'utf-8');
const POP = fs.readFileSync(path.join(SRC, 'renderer', 'components', 'OutputsPopover.tsx'), 'utf-8');
const CSS = fs.readFileSync(path.join(SRC, 'renderer', 'styles', 'global.css'), 'utf-8');

const list = (shown: number, hidden: number): OutputsList => ({
  rows: Array.from({ length: shown + hidden }, (_, i) => ({
    key: `f:${i}.md`, path: `/f/${i}.md`, name: `${i}.md`, dir: 'files', lastAt: i, writes: 1, shown: i < shown, by: 'default' as const, state: 'ok' as const,
  })),
  shown, hidden,
});

describe('「📦 N」胶囊什么时候出现', () => {
  test('N 只计显示的；N = 0 或开关关了胶囊不出现', () => {
    assert.equal(outputsCount(list(2, 5), true), 2);
    assert.equal(showOutputsButton(list(2, 5), true), true);
    assert.equal(showOutputsButton(list(0, 5), true), false, 'N = 0 不显示');
    assert.equal(showOutputsButton(list(3, 0), false), false, '设置里关了不显示');
    assert.equal(outputsCount(list(3, 0), false), 0);
    assert.equal(showOutputsButton(undefined, true), false);
  });
  test('时间短写', () => {
    const now = new Date(2026, 11, 17, 18, 0).getTime();
    assert.equal(shortWhen(new Date(2026, 11, 17, 9, 5).getTime(), now), '09:05');
    assert.equal(shortWhen(new Date(2026, 2, 1, 9, 5).getTime(), now), '03-01 09:05');
    assert.equal(shortWhen(new Date(2025, 2, 1).getTime(), now), '2025-03-01');
  });
});

describe('浮层放哪：在胶囊下方，窗口窄时不出窗口', () => {
  const pill = { left: 900, right: 950, top: 40, bottom: 60 };
  test('默认在胶囊正下方、右边和胶囊对齐', () => {
    const p = placeOutputsPopover({ anchor: pill, width: 340, viewportWidth: 1400, viewportHeight: 860 });
    assert.deepEqual(p, { left: 950 - 340, width: 340, top: 64, maxHeight: 860 - 8 - 64 });
  });
  test('胶囊靠左：往右挪，不出左边', () => {
    const p = placeOutputsPopover({ anchor: { left: 10, right: 60, top: 40, bottom: 60 }, width: 340, viewportWidth: 1400, viewportHeight: 860 });
    assert.equal(p.left, 8);
  });
  test('窗口比浮层还窄：宽度收到窗口里、两边留边', () => {
    const p = placeOutputsPopover({ anchor: { left: 200, right: 250, top: 40, bottom: 60 }, width: 340, viewportWidth: 300, viewportHeight: 860 });
    assert.equal(p.width, 300 - 16);
    assert.equal(p.left, 8);
    assert.ok(p.left + p.width <= 300 - 8);
  });
  test('下面放不下、上面宽敞：翻到胶囊上方；高度不超出窗口（多的在浮层里滚）', () => {
    const p = placeOutputsPopover({ anchor: { left: 900, right: 950, top: 700, bottom: 720 }, width: 340, viewportWidth: 1400, viewportHeight: 800 });
    assert.equal(p.top, undefined);
    assert.equal(p.bottom, 800 - 700 + 4);
    assert.equal(p.maxHeight, 700 - 4 - 8);
  });
});

describe('界面接线（源码）', () => {
  test('预览栏不再渲染产出标签，也没有只为它存在的状态 / 样式', () => {
    for (const gone of ['outputs-tab', 'outputsTabEl', 'outputsBodyEl', 'outputsActiveBy', 'outputsClosed', 'OUTPUTS_CLOSED_KEY', 'openOutputsFor', 'closeOutputsTab', 'previewHasContent', 'data-outputs-covered']) {
      assert.ok(!APP.includes(gone), `App.tsx 里不该再有 ${gone}`);
    }
    assert.ok(!/outputs-tab|data-outputs-covered|\.outputs-body\b/.test(CSS), '样式也删掉了');
    const at = APP.indexOf('<div className="file-tabs" role="tablist"');
    assert.match(APP.slice(at, at + 400), /aria-label=\{t\('Open files'\)\}>\s*\{fileTabs\.length === 0 && fileViewerLoading && \(/, '标签行第一个就是原来的文件标签');
  });
  test('预览栏右边缘的 ◀：预览栏里没有文件时不出现，只管收起 / 放出预览栏', () => {
    const at = APP.indexOf('<div className="file-collapse-area">');
    const seg = APP.slice(at - 80, at + 700);
    assert.match(seg, /\{\(fileViewerLoading \|\| fileViewer\) && \(\s*<div className="file-collapse-area">/);
    assert.match(seg, /\{previewHidden \? '◀' : '▶'\}/);
    assert.doesNotMatch(seg, /outputs/i);
    assert.match(APP, /previewOpen: !!\(fileViewerLoading \|\| fileViewer\) && !fileViewerHidden,/);
  });
  test('胶囊：N = 0 或开关关时不渲染；分屏标题栏和单格右上角两处；点它开 / 关浮层', () => {
    const at = APP.indexOf('const renderOutputsButton = ');
    assert.ok(at > 0);
    const fn = APP.slice(at, at + 1400);
    assert.match(fn, /if \(!sid \|\| !showOutputsButton\(list, outputsEnabled\)\) return null;/);
    assert.match(fn, /if \(outputsPop\?\.sid === sid\) \{ setOutputsPop\(null\); return; \}/, '再点一次收起');
    assert.match(fn, /setOutputsPop\(\{ sid, anchor: \{ left: r\.left, right: r\.right, top: r\.top, bottom: r\.bottom \} \}\);/, '按胶囊的位置弹出');
    assert.match(APP, /const outputsEnabled = settings\.showOutputs !== false;/);
    assert.match(APP, /<span className="chat-pane-title"[^\n]*\n\s*\{renderOutputsButton\(sid, false\)\}/);
    assert.match(APP, /const corner = renderOutputsButton\(sid, true\);/);
  });
  test('浮层：点一行 = 收起浮层并在预览栏打开这个文件（归那条会话）；标记照旧走 outputs:mark', () => {
    const at = APP.indexOf('<OutputsPopover');
    assert.ok(at > 0);
    const seg = APP.slice(at, at + 1400);
    assert.match(APP.slice(at - 120, at), /\{outputsPop && outputsEnabled && \(\s*$/);
    assert.match(seg, /onOpen=\{\(row\) => \{[\s\S]*setOutputsPop\(null\);[\s\S]*void openFileInApp\(row\.path, sid\);/);
    assert.match(seg, /onClose=\{closeOutputsPop\}/);
    assert.match(seg, /window\.kiroApi\.outputsMark\?\.\(sid, row\.key, mark\)/);
  });
  test('浮层：Esc / 点外面 / 窗口变大小收起；点胶囊自己交给胶囊；挂在 body 上、fixed，不被预览栏和横幅盖住', () => {
    assert.match(POP, /const esc = \(e: KeyboardEvent\) => \{ if \(e\.key === 'Escape'\) onClose\(\); \};/);
    assert.match(POP, /if \(box\.current\?\.contains\(el as Node\)\) return;\s*\n\s*if \(el\?\.closest\?\.\('\.outputs-btn'\)\) return;\s*\n\s*onClose\(\);/);
    assert.match(POP, /document\.addEventListener\('pointerdown', outside, true\);/);
    assert.match(POP, /window\.addEventListener\('resize', onClose\);/);
    assert.match(POP, /return createPortal\(/);
    assert.match(POP, /placeOutputsPopover\(\{ anchor, width: WIDTH, viewportWidth: window\.innerWidth, viewportHeight: window\.innerHeight \}\)/);
    assert.match(POP, /<OutputsPanel compact /, '同一份列表：未显示的折叠在「另有 N 个」里，右键标记照旧');
    assert.match(CSS, /\.outputs-popover \{[^}]*position: fixed;[^}]*z-index: 2900;/);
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
    /* 取并集；第 18 轮起合完去掉会话路径以外的条目 */
    assert.match(MAIN, /const both = mergeOutputs\(mine, parseOutputs\(ob\.toString\('utf-8'\)\), outputsCtxFor\(sessionId\)\);/);
    const restore = MAIN.indexOf("ipcMain.handle('s3:restore'");
    assert.match(MAIN.slice(restore, restore + 6000), /if \(existed && abs === path\.join\(localDir, OUTPUTS_FILE\)\) \{ restoreMergeOutputs\(localDir, body\); restored \+= 1; continue; \}/);
    assert.match(MAIN, /writeOutputs\(localDir, mergeOutputs\(readOutputs\(localDir\), parseOutputs\(body\.toString\('utf-8'\)\), outputsCtxFor\(path\.basename\(localDir\)\)\)\);/);
  });
});
