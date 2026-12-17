/**
 * 右侧预览栏「📦 产出」的判定和落盘（src/main/sessionOutputs.ts）。
 * 守的是：默认规则（文档 / 图片算关键，脚本 / 配置 / 状态 / 备份 / 隐藏 / 环境 / 缓存不算）、三级优先级（用户 > 模型 > 默认）、
 * outputs.json 读写（tmp + rename、坏文件不炸）、跨电脑同步后按本机 files 目录换算路径（找不到标「本机没有」）、N 只计显示的。
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  OUTPUTS_FILE, emptyOutputs, parseOutputs, readOutputs, writeOutputs, defaultKeyOutput, shownBy, recordWrite, markOutput,
  outputRows, mergeOutputs, writtenPaths, outputsFromTranscript, resolveOutputPath, relInFiles, parseMarkArgs,
  outputsNote, outputsToolDefs, isOutputsTool, type OutputsDoc,
} from '../src/main/sessionOutputs.ts';

const HOME = path.join(os.tmpdir(), 'kx-outputs-home');
const KX = path.join(HOME, '.kirolex');
const FILES = path.join(KX, 'sessions', 's_1', 'files');
const ctx = { filesDir: FILES, kirolexHome: KX };
const f = (...p: string[]) => path.join(FILES, ...p);

describe('默认规则：哪些文件算关键产出', () => {
  test('文档类和图片算关键', () => {
    for (const name of ['方案.md', 'report.docx', 'deck.pptx', 'data.xlsx', 'paper.pdf', 'index.html', 'rows.csv', 'chart.png', 'photo.JPG', 'a.jpeg', 'b.gif', 'c.webp', 'd.svg']) {
      assert.equal(defaultKeyOutput(f(name), ctx), true, name);
    }
  });
  test('脚本 / 配置 / 状态 / 日志不算', () => {
    for (const name of ['run.sh', 'app.js', 'tool.mjs', 'fetch.py', 'go.command', 'state.json', 'ci.yml', 'out.log', 'noext']) {
      assert.equal(defaultKeyOutput(f(name), ctx), false, name);
    }
  });
  test('.bak-* / .tmp / 隐藏文件不算', () => {
    for (const name of ['方案.md.bak-1', '方案.md.bak-20261217', 'x.bak', 'draft.md.tmp', '.notes.md', '~$report.docx']) {
      assert.equal(defaultKeyOutput(f(name), ctx), false, name);
    }
  });
  test('点开头目录、envs/、缓存目录、依赖目录里的文件不算', () => {
    assert.equal(defaultKeyOutput(f('.kirolex-tool-output', 'out.md'), ctx), false);
    assert.equal(defaultKeyOutput(f('sub', '.cache', 'a.md'), ctx), false);
    assert.equal(defaultKeyOutput(f('envs', 'x', 'README.md'), ctx), false);
    assert.equal(defaultKeyOutput(f('pip-cache', 'a.html'), ctx), false);
    assert.equal(defaultKeyOutput(f('node_modules', 'pkg', 'README.md'), ctx), false);
    assert.equal(defaultKeyOutput(f('.venv', 'lib', 'a.html'), ctx), false);
    assert.equal(defaultKeyOutput(f('report', '周报.md'), ctx), true, '普通子目录照样算');
  });
  test('KiroLex 自己的目录（记忆、环境目录、别的会话）不算；用户指定的本机路径算', () => {
    assert.equal(defaultKeyOutput(path.join(KX, 'memory', 'global.md'), ctx), false);
    assert.equal(defaultKeyOutput(path.join(KX, 'envs', 's_1', 'a.md'), ctx), false);
    assert.equal(defaultKeyOutput(path.join(KX, 'sessions', 's_2', 'files', 'a.md'), ctx), false);
    assert.equal(defaultKeyOutput(path.join(HOME, 'Documents', '交付', '方案.docx'), ctx), true);
    assert.equal(defaultKeyOutput(path.join(HOME, 'proj', '.github', 'a.md'), ctx), false);
  });
  test('Windows 路径大小写不同也认得出在 files/ 里', () => {
    assert.equal(relInFiles('C:\\Users\\A\\.kirolex\\sessions\\s\\files\\Sub\\a.md', 'c:\\users\\a\\.kirolex\\sessions\\s\\files'), 'Sub/a.md');
    assert.equal(relInFiles('/home/a/x.md', '/home/a/files'), null);
  });
});

describe('三级优先级：用户 > 模型 > 默认', () => {
  test('模型标记盖过默认规则', () => {
    let doc = recordWrite(emptyOutputs(), { path: f('build.py'), at: 1 }, ctx);
    assert.equal(shownBy(doc.entries[0], ctx).shown, false);
    doc = markOutput(doc, 'model', f('build.py'), { key: true, note: '一键构建脚本', at: 2 }, ctx);
    assert.deepEqual(shownBy(doc.entries[0], ctx), { shown: true, by: 'model' });
    doc = markOutput(doc, 'model', f('build.py'), { key: false, at: 3 }, ctx);
    assert.equal(shownBy(doc.entries[0], ctx).shown, false);
  });
  test('用户标记永远优先，模型之后再标也改不了', () => {
    let doc = recordWrite(emptyOutputs(), { path: f('方案.md'), at: 1 }, ctx);
    doc = markOutput(doc, 'user', f('方案.md'), { key: false, at: 2 }, ctx);
    doc = markOutput(doc, 'model', f('方案.md'), { key: true, at: 3 }, ctx);
    assert.deepEqual(shownBy(doc.entries[0], ctx), { shown: false, by: 'user' });
    doc = markOutput(doc, 'user', f('方案.md'), { key: true, at: 4 }, ctx);
    assert.deepEqual(shownBy(doc.entries[0], ctx), { shown: true, by: 'user' });
    /* 取消用户标记 → 回到模型的 */
    doc = markOutput(doc, 'user', f('方案.md'), { key: false, at: 5, cleared: true }, ctx);
    assert.deepEqual(shownBy(doc.entries[0], ctx), { shown: true, by: 'model' });
  });
  test('模型给的 note 留着，标 key:false 不带 note 时也不丢之前的', () => {
    let doc = markOutput(emptyOutputs(), 'model', f('a.md'), { key: true, note: '最终版', at: 1 }, ctx);
    assert.equal(doc.entries[0].model?.note, '最终版');
    assert.equal(doc.entries[0].writes, 0, '模型标的、没经写文件工具写过的文件也能进来');
  });
  test('outputs_mark 参数校验', () => {
    assert.deepEqual(parseMarkArgs({ path: 'a.md', key: true, note: ' 说明 ' }), { ok: true, path: 'a.md', key: true, note: '说明' });
    assert.equal(parseMarkArgs({ path: 'a.md' }).ok, false);
    assert.equal(parseMarkArgs({ key: true }).ok, false);
    assert.equal(parseMarkArgs({ path: 'a.md', key: 'yes' }).ok, false);
  });
});

describe('记录写入', () => {
  test('同一次调用的多条更新只算一次，换一次调用再加一', () => {
    let doc = recordWrite(emptyOutputs(), { path: f('a.md'), at: 1, callId: 'c1' }, ctx);
    doc = recordWrite(doc, { path: f('a.md'), at: 2, callId: 'c1' }, ctx);
    assert.equal(doc.entries[0].writes, 1);
    doc = recordWrite(doc, { path: f('a.md'), at: 5, callId: 'c2' }, ctx);
    assert.equal(doc.entries[0].writes, 2);
    assert.equal(doc.entries[0].lastAt, 5);
    assert.equal(doc.entries[0].firstAt, 1);
    assert.equal(doc.entries[0].rel, 'a.md');
  });
  test('从工具调用里取写过的路径：读 / 失败的不算；远程会话只认 local_write', () => {
    assert.deepEqual(writtenPaths({ kind: 'edit', status: 'completed', locations: [f('a.md')], diffs: [{ path: f('a.md'), newText: 'x' }] }, {}), [f('a.md')]);
    assert.deepEqual(writtenPaths({ kind: 'read', status: 'completed', locations: [f('a.md')] }, {}), []);
    assert.deepEqual(writtenPaths({ kind: 'edit', status: 'failed', locations: [f('a.md')] }, {}), []);
    assert.deepEqual(writtenPaths({ kind: 'edit', status: 'completed', diffs: [{ path: 'rel.md', newText: '' }] }, { cwd: FILES }), [f('rel.md')]);
    assert.deepEqual(writtenPaths({ kind: 'edit', status: 'completed', locations: ['/remote/x.md'] }, { remote: true }), [], '远端自己的写文件工具写在那台机器上');
    assert.deepEqual(writtenPaths({ kind: 'other', title: 'local_write', status: 'completed', locations: [f('b.md')] }, { remote: true }), [f('b.md')]);
  });
  test('从 transcript 回填：按调用 id 去重、带上时间', () => {
    const msgs = [
      { role: 'assistant', ts: 10, toolCalls: [{ toolCallId: 't1', kind: 'edit', status: 'completed', locations: [f('方案.md')], startedAt: 8 }] },
      { role: 'assistant', ts: 20, toolCalls: [
        { toolCallId: 't2', kind: 'edit', status: 'completed', locations: [f('方案.md')] },
        { toolCallId: 't3', kind: 'read', status: 'completed', locations: [f('x.md')] },
      ] },
    ];
    const doc = outputsFromTranscript(msgs, { ...ctx, device: 'D1' });
    assert.equal(doc.scanned, true);
    assert.equal(doc.entries.length, 1);
    assert.equal(doc.entries[0].writes, 2);
    assert.equal(doc.entries[0].firstAt, 8);
    assert.equal(doc.entries[0].lastAt, 20);
    assert.equal(doc.entries[0].device, 'D1');
  });
});

describe('outputs.json 读写和跨电脑', () => {
  let dir = '';
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });

  test('写了能读回来；没有 / 坏文件读成空的', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-outputs-'));
    assert.deepEqual(readOutputs(dir), emptyOutputs());
    let doc = recordWrite(emptyOutputs(), { path: f('a.md'), at: 1, device: 'D1' }, ctx);
    doc = markOutput(doc, 'user', f('a.md'), { key: false, at: 2 }, ctx);
    writeOutputs(dir, doc);
    assert.ok(fs.existsSync(path.join(dir, OUTPUTS_FILE)));
    assert.deepEqual(fs.readdirSync(dir), [OUTPUTS_FILE], '没留下临时文件');
    assert.deepEqual(readOutputs(dir), doc);
    fs.writeFileSync(path.join(dir, OUTPUTS_FILE), '{半个');
    assert.deepEqual(readOutputs(dir), emptyOutputs());
    assert.deepEqual(parseOutputs(JSON.stringify({ v: 1, entries: [{ nope: 1 }, { path: 'x', firstAt: 1, lastAt: 1, writes: 1 }] })).entries.length, 1);
  });

  test('同步到另一台电脑：files 里的按本机 files 目录换算；找不到的是「本机没有」，本机写过又没了的是「已删除」', () => {
    const otherFiles = 'C:\\Users\\b\\.kirolex\\sessions\\s_1\\files';
    let doc = recordWrite(emptyOutputs(), { path: path.join(FILES, 'report', '周报.md'), at: 1, device: 'MAC' }, ctx);
    doc = recordWrite(doc, { path: path.join(FILES, 'gone.md'), at: 2, device: 'MAC' }, ctx);
    doc = recordWrite(doc, { path: path.join(FILES, 'mine.md'), at: 3, device: 'WIN' }, ctx);
    const local = { filesDir: otherFiles, kirolexHome: 'C:\\Users\\b\\.kirolex' };
    assert.equal(resolveOutputPath(doc.entries[0], otherFiles), path.join(otherFiles, 'report', '周报.md'));
    const present = new Set([path.join(otherFiles, 'report', '周报.md')]);
    const view = outputRows(doc, { ...local, device: 'WIN', stat: (p) => (present.has(p) ? { mtimeMs: 100 } : null) });
    const by = Object.fromEntries(view.rows.map((r) => [r.name, r]));
    assert.equal(by['周报.md'].state, 'ok');
    assert.equal(by['周报.md'].path, path.join(otherFiles, 'report', '周报.md'));
    assert.equal(by['周报.md'].lastAt, 100, '有文件时最后修改时间用盘上的');
    assert.equal(by['gone.md'].state, 'absent');
    assert.equal(by['mine.md'].state, 'deleted');
  });

  test('N 只计显示的；最近修改的在上', () => {
    let doc = emptyOutputs();
    doc = recordWrite(doc, { path: f('a.md'), at: 1 }, ctx);
    doc = recordWrite(doc, { path: f('b.py'), at: 2 }, ctx);
    doc = recordWrite(doc, { path: f('c.pdf'), at: 3 }, ctx);
    doc = recordWrite(doc, { path: f('d.md.bak-1'), at: 4 }, ctx);
    const view = outputRows(doc, { ...ctx, device: '', stat: () => null });
    assert.equal(view.shown, 2);
    assert.equal(view.hidden, 2);
    assert.deepEqual(view.rows.filter((r) => r.shown).map((r) => r.name), ['c.pdf', 'a.md']);
  });

  test('两台电脑的 outputs.json 合并：并集，次数取大，标记谁后标听谁', () => {
    let a: OutputsDoc = recordWrite(emptyOutputs(), { path: f('a.md'), at: 1, callId: 'x' }, ctx);
    a = markOutput(a, 'user', f('a.md'), { key: false, at: 5 }, ctx);
    let b: OutputsDoc = recordWrite(emptyOutputs(), { path: f('a.md'), at: 3, callId: 'x' }, ctx);
    b = recordWrite(b, { path: f('a.md'), at: 4, callId: 'y' }, ctx);
    b = markOutput(b, 'user', f('a.md'), { key: true, at: 2 }, ctx);
    b = recordWrite(b, { path: f('z.md'), at: 9 }, ctx);
    const m = mergeOutputs(a, b);
    assert.equal(m.entries.length, 2);
    const e = m.entries.find((x) => x.rel === 'a.md')!;
    assert.equal(e.writes, 2);
    assert.equal(e.lastAt, 4);
    assert.equal(e.user?.key, false, '本机后标的赢');
    assert.deepEqual(mergeOutputs(m, m), m, '再合一次不变（不来回改写）');
  });

  test('取消我的标记后和还带着旧标记的副本合并：旧标记不复活；之后另一边再标的照样生效', () => {
    let mine: OutputsDoc = recordWrite(emptyOutputs(), { path: f('draft.md'), at: 1 }, ctx);
    mine = markOutput(mine, 'user', f('draft.md'), { key: false, at: 2 }, ctx);
    const old = mine;   // 另一台电脑 / 备份里还是「不显示」
    mine = markOutput(mine, 'user', f('draft.md'), { key: false, at: 3, cleared: true }, ctx);
    assert.deepEqual(shownBy(mine.entries[0], ctx), { shown: true, by: 'default' }, '取消后回到默认规则');
    for (const m of [mergeOutputs(mine, old), mergeOutputs(old, mine)]) {
      assert.deepEqual(shownBy(m.entries[0], ctx), { shown: true, by: 'default' }, '两个方向合并都不复活');
    }
    /* 取消记录能落盘读回来 */
    assert.deepEqual(parseOutputs(JSON.stringify(mine)), mine);
    /* 另一边在取消之后又标了：按时间，它赢 */
    const later = markOutput(old, 'user', f('draft.md'), { key: false, at: 9 }, ctx);
    assert.deepEqual(shownBy(mergeOutputs(mine, later).entries[0], ctx), { shown: false, by: 'user' });
  });

  test('模型补标的（命令生成、没经写文件工具）文件记下来源电脑：同步到没有它的电脑显示「本机没有」', () => {
    const doc = markOutput(emptyOutputs(), 'model', f('out', 'chart.png'), { key: true, at: 1, note: '图' }, ctx, 'MAC');
    assert.equal(doc.entries[0].device, 'MAC');
    const otherFiles = path.join(os.tmpdir(), 'kx-other', 'sessions', 's_1', 'files');
    const onWin = outputRows(doc, { filesDir: otherFiles, device: 'WIN', stat: () => null });
    assert.equal(onWin.rows[0].state, 'absent');
    const onMac = outputRows(doc, { ...ctx, device: 'MAC', stat: () => null });
    assert.equal(onMac.rows[0].state, 'deleted', '在写它的那台上没了才是「已删除」');
  });
});

describe('模型工具和会话说明', () => {
  test('outputs_mark 工具定义', () => {
    const defs = outputsToolDefs();
    assert.deepEqual(defs.map((d) => d.name), ['outputs_mark']);
    assert.deepEqual(defs[0].inputSchema.required, ['path', 'key']);
    assert.ok(isOutputsTool('outputs_mark'));
    assert.ok(!isOutputsTool('local_write'));
  });
  test('会话说明那句：交付给用户的文件调 outputs_mark 标为关键，中间文件不用管', () => {
    const s = outputsNote();
    assert.match(s, /outputs_mark/);
    assert.match(s, /关键/);
    assert.match(s, /中间文件不用管/);
  });
});
