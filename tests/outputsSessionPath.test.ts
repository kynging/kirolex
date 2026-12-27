/**
 * 「📦 产出」只收会话自己路径里的文件（第 18 轮，2026-12-27：「为什么复制到别的地方的文件还显示在生成物中」）：
 * 会话自己的路径 = 这条会话的 files/，以及会话另选的本机工作目录（record.localDir ≠ files/ 时）。
 * ~/Downloads、/tmp、别的会话 files/、files/../x、指到外面的符号链接 —— 写入不记、标记不收（outputs_mark 报错）；
 * 已有的外部条目不列、加载时删掉，合并后不复活；默认规则 / 优先级 / 墓碑不变。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  emptyOutputs, recordWrite, markOutput, outputRows, mergeOutputs, pruneOutsideSession, inSessionPath, canonPath, outputsNote,
  parseOutputs, dismissOutputs, type OutputsDoc, type OutputsCtx,
} from '../src/main/sessionOutputs.ts';

let home = '';
let ctx: OutputsCtx;
let files = '';
const T0 = Date.UTC(2026, 11, 27, 8, 0, 0);

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-outpath-')));
  const kx = path.join(home, '.kirolex');
  files = path.join(kx, 'sessions', 's_tap', 'files');
  for (const d of [files, path.join(kx, 'sessions', 's_other', 'files'), path.join(home, 'Downloads'), path.join(home, 'tmp', 'yp'), path.join(home, 'work', '周报')]) fs.mkdirSync(d, { recursive: true });
  ctx = { filesDir: files, kirolexHome: kx };
});
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

const write = (p: string, text = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
const view = (doc: OutputsDoc, c: OutputsCtx = ctx) => outputRows(doc, { ...c, device: 'WIN', stat: (p) => { try { return { mtimeMs: fs.statSync(p).mtimeMs }; } catch { return null; } } });

describe('files/ 里照常', () => {
  test('写入记下、模型 / 用户标记照常、列表里显示', () => {
    const f = write(path.join(files, 'Yeepay FY2027 TAP.docx'));
    let doc = recordWrite(emptyOutputs(), { path: f, at: T0 }, ctx);
    doc = markOutput(doc, 'model', f, { key: true, at: T0 + 1, note: '终稿' }, ctx);
    assert.equal(doc.entries.length, 1);
    assert.equal(doc.entries[0].rel, 'Yeepay FY2027 TAP.docx');
    const v = view(doc);
    assert.deepEqual(v.rows.map((r) => r.name), ['Yeepay FY2027 TAP.docx']);
    assert.equal(v.shown, 1);
  });
});

describe('会话路径以外：写入不记、标记不收', () => {
  const outside = () => ({
    downloads: write(path.join(home, 'Downloads', 'Yeepay FY2027 TAP.docx')),
    tmp: write(path.join(home, 'tmp', 'yp', 't6b.py')),
    work: write(path.join(home, 'work', '周报', 'FSI-SA-周报.md')),
    otherSession: write(path.join(home, '.kirolex', 'sessions', 's_other', 'files', 'a.md')),
    dotdot: path.join(files, '..', 'escaped.md'),
  });
  test('~/Downloads、/tmp、~/work、别的会话 files/、files/../x：recordWrite 不记', () => {
    const o = outside();
    write(path.join(files, '..', 'escaped.md'));
    let doc = emptyOutputs();
    for (const p of Object.values(o)) doc = recordWrite(doc, { path: p, at: T0 }, ctx);
    assert.equal(doc.entries.length, 0);
    for (const p of Object.values(o)) assert.equal(inSessionPath(p, ctx), false, p);
  });
  test('模型 / 用户标记会话路径以外的文件：不建条目（不论 key true / false）', () => {
    const o = outside();
    let doc = emptyOutputs();
    for (const p of Object.values(o)) {
      doc = markOutput(doc, 'model', p, { key: true, at: T0 }, ctx);
      doc = markOutput(doc, 'user', p, { key: true, at: T0 }, ctx);
    }
    assert.equal(doc.entries.length, 0);
  });
  test('files/ 里指到外面的符号链接（目录链接）绕不过去', () => {
    const link = path.join(files, 'dl');
    fs.symlinkSync(path.join(home, 'Downloads'), link, 'junction');
    const via = path.join(link, 'Yeepay FY2027 TAP.docx');
    write(path.join(home, 'Downloads', 'Yeepay FY2027 TAP.docx'));
    assert.equal(canonPath(via), path.join(fs.realpathSync(path.join(home, 'Downloads')), 'Yeepay FY2027 TAP.docx'));
    assert.equal(inSessionPath(via, ctx), false);
    assert.equal(recordWrite(emptyOutputs(), { path: via, at: T0 }, ctx).entries.length, 0);
  });
  test('已经删掉的 files/ 里的文件照样算会话路径（不在盘上也能比）；Windows 路径大小写不同也认', () => {
    assert.equal(inSessionPath(path.join(files, 'report', '已删除.md'), ctx), true);
    if (process.platform === 'win32') assert.equal(inSessionPath(path.join(files.toUpperCase(), 'a.md'), ctx), true);
  });
});

describe('会话另选了本机工作目录（record.localDir ≠ files/）', () => {
  test('工作目录里的文件算：写入记下、标记收、列表显示；工作目录外的照样不算', () => {
    const workDir = path.join(home, 'work', '周报');
    const c: OutputsCtx = { ...ctx, workDir };
    const inWork = write(path.join(workDir, 'FSI-SA-周报.md'));
    let doc = recordWrite(emptyOutputs(), { path: inWork, at: T0 }, c);
    doc = markOutput(doc, 'model', inWork, { key: true, at: T0 + 1 }, c);
    assert.equal(doc.entries.length, 1);
    assert.deepEqual(view(doc, c).rows.map((r) => r.name), ['FSI-SA-周报.md']);
    assert.equal(recordWrite(doc, { path: write(path.join(home, 'Downloads', 'x.md')), at: T0 }, c), doc);
    /* 同一份记录，不带工作目录看（例如别的会话 / 工作目录被改回 files/）：不列 */
    assert.equal(view(doc).rows.length, 0);
  });
});

describe('已有的外部条目：不列、加载时删掉、合并不复活', () => {
  /** 旧版本写进 outputs.json 的那种：files/ 里一条 + ~/Downloads 副本（模型标过）+ /tmp 脚本（local_write 记的） */
  const legacy = (): OutputsDoc => parseOutputs(JSON.stringify({ v: 1, scanned: true, entries: [
    { path: write(path.join(files, 'TAP.docx')), rel: 'TAP.docx', firstAt: T0, lastAt: T0, writes: 1 },
    { path: write(path.join(home, 'Downloads', 'TAP.docx')), firstAt: T0, lastAt: T0, writes: 0, model: { key: true, at: T0 } },
    { path: write(path.join(home, 'tmp', 'yp', 'ni.py')), firstAt: T0, lastAt: T0, writes: 1, user: { key: true, at: T0 } },
  ] }));
  test('outputRows / 📦 N 不再列（不论 user / model 标记）', () => {
    const v = view(legacy());
    assert.deepEqual(v.rows.map((r) => r.name), ['TAP.docx']);
    assert.equal(v.shown + v.hidden, 1);
  });
  test('加载时 pruneOutsideSession 删掉它们（只改记录：文件本身还在）；没有外部条目就原样', () => {
    const doc = legacy();
    const pruned = pruneOutsideSession(doc, ctx);
    assert.equal(pruned.entries.length, 1);
    assert.ok(fs.existsSync(path.join(home, 'Downloads', 'TAP.docx')), '文件不动');
    assert.equal(pruneOutsideSession(pruned, ctx), pruned);
  });
  test('跨电脑合并：别的电脑上的旧版本带着外部条目，合并后不复活（两个方向）；files/ 里的条目和墓碑照旧合', () => {
    const mine = pruneOutsideSession(legacy(), ctx);
    const theirs = legacy();
    for (const m of [mergeOutputs(mine, theirs, ctx), mergeOutputs(theirs, mine, ctx)]) {
      assert.deepEqual(m.entries.map((e) => path.basename(e.path)), ['TAP.docx']);
    }
    const dismissed = dismissOutputs(mine, [view(mine).rows[0].key], T0 + 10);
    assert.equal(view(mergeOutputs(dismissed, theirs, ctx)).rows.length, 0, '「清空已删除」的墓碑照旧生效');
  });
});

describe('提示词和 outputs_mark 报错（源码）', () => {
  test('outputsNote：只标 files/ 里的原件，复制到别处的副本不标', () => {
    const s = outputsNote();
    assert.match(s, /files\//);
    assert.match(s, /复制到别处（~\/Downloads、\/tmp 等）的副本不用标/);
  });
  test('outputs_mark 指向会话路径以外：返回明确错误，不静默成功；会话工作目录来自 record.localDir', () => {
    const MAIN = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf-8');
    assert.match(MAIN, /if \(!inSessionPath\(abs, ctx\)\) return \{ text: `[^`]*只有本会话 files\/（或会话工作目录）里的文件能标为产出；复制到别处的副本不用标，请标 files\/ 里的原件。`, isError: true \};/);
    const at = MAIN.indexOf('function outputsCtxFor(');
    assert.match(MAIN.slice(at, at + 600), /store\.readRecord\(sessionId\)\?\.localDir/);
  });
});
