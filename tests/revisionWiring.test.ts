/**
 * 预览栏修订模式的接线和页上画法（源码扫描 + `pdfTextDiff.ts` 的纯函数）。
 *
 * 守的是：
 *   - PdfView 不再在每次新版本时整份替换改动状态（不是「上一版 → 这一版」，而是和盘上钉住的基准整份比）；
 *   - 改动状态持久化不依赖组件内 state：PdfView / 文本预览挂载时从盘上的记录（`revision:get`）算回同一份列表；
 *   - 删除不再画横贯整行的红线（`.pv-del` 撑满），改成插入符 / 细虚线 + 常显的删除线原文标签；
 *   - 修改项渲染了原文删除线标签（不只是悬停 title）；
 *   - 显示模式四种：所有标记 / 简单标记 / 无标记 / 原始版本 —— 各有源码断言和画法断言；
 *   - 审阅窗格和页上标记来自同一份数据；
 *   - Word / PPT 单处拒绝交给会话、走 Word 实时改的队列，不自己拼 docx XML；全部撤销才直接写回快照。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { revisionMarks, revisionDraw, rightMargin, groupLines, type FlatLine } from '../src/renderer/pdfTextDiff.ts';
import { diffRevisions, attributeChanges, type RevBase } from '../src/renderer/revisionModel.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PDF = read('src', 'renderer', 'components', 'PdfView.tsx');
const LAYER = read('src', 'renderer', 'components', 'PreviewChangeLayer.tsx');
const UI = read('src', 'renderer', 'components', 'RevisionUi.tsx');
const CLIENT = read('src', 'renderer', 'revisionClient.ts');
const RV = read('src', 'renderer', 'components', 'ReviewPane.tsx');
const MAIN = read('src', 'main', 'index.ts');
const CSS = read('src', 'renderer', 'styles', 'global.css');
const APP = read('src', 'renderer', 'App.tsx');

/** 一行文字 → 每个字一个框（宽 10、高 12，从 x0 起） */
function line(text: string, y: number, x0 = 50): FlatLine['line'] {
  return groupLines([{ str: text, x: x0, y, w: Array.from(text).length * 10, h: 12 }])[0];
}

describe('PdfView：累计，不是每次换掉', () => {
  test('没有「这一次改了哪几处」的整份替换；新版本到来时和盘上基准比（syncRevision）', () => {
    assert.doesNotMatch(PDF, /setTextChanges\(|compareChangedPages|setPageChanges\(/);
    assert.match(PDF, /const v = await syncRevision\(\{ sid: api\.sessionId, path: api\.path, cur: cur\.doc, prints: cur\.prints, opaque: cur\.opaque, baseWhy: cur\.baseWhy, pagesOf, gonePagesOf \}\);/);
    /* 页级退回的页也交给 syncRevision 落盘（计数 / 钉住快照 / 恢复） */
    assert.match(PDF, /const fallback = v\.fallback;/);
    assert.match(CLIENT, /const pageStored = attributePages\(rec\.stored, fallback, write, o\.gonePagesOf \? o\.gonePagesOf\(rec\) : \[\]\);\n\s*const stored = \[\.\.\.textStored, \.\.\.pageStored\];/);
    /* 视图只是按盘上记录算出来的：新的一次写入 = 记录的写入序号往前走了 */
    assert.match(PDF, /if \(lastSeqRef\.current !== null && seq > lastSeqRef\.current\) \{ setBarOpen\(true\); setJumpGen\(\(g\) => g \+ 1\); \}/);
  });

  test('改动状态从盘上恢复：挂载时读记录（revision:get），不是组件 state', () => {
    assert.match(CLIENT, /rec = \(await window\.kiroApi\.revisionGet\?\.\(sid, path\)\) \?\? null;/);
    assert.match(CLIENT, /let rec = await loadRevision\(o\.sid, o\.path\);/);
    assert.match(CLIENT, /attributeChanges\(rec\.stored\.filter\(\(x\) => !isPageId\(x\.id\)\), diffRevisions\(rec\.base, o\.cur\), write, rec\.seq\)/);
    assert.match(PDF, /useEffect\(\(\) => \{ if \(revOn\) void recompute\(\); \}, \[revVersion, revOn, recompute\]\);/);
    assert.match(LAYER, /const v = await syncRevision\(\{ sid: sessionId, path, cur \}\);/);
    /* 主进程：按（会话, 文件）读盘上的记录 */
    const at = MAIN.indexOf("ipcMain.handle('revision:get'");
    assert.ok(at > 0);
    assert.match(MAIN.slice(at, at + 300), /readRevision\(REVISIONS_ROOT, sessionId, abs\)/);
  });

  test('同一份 items 给页上标记和审阅窗格', () => {
    assert.match(PDF, /const marksByPage = revView && cur \? revisionMarks\(items, cur\.flat, cur\.size\) : \{\};/);
    assert.match(PDF, /<RevisionPanel items=\{items\}/);
    assert.match(UI, /const shown = filterChanges\(items, filter\);\n\s*const rows = reviewRows\(shown\);/);
    assert.match(LAYER, /<RevisionPanel items=\{items\}/);
  });

  test('新一次写入落地先跳到本次第一处；正在看就不跳（规则不变）', () => {
    assert.match(PDF, /const first = nav\.findIndex\(\(n\) => !!n\.id && !!byId\[n\.id\]\?\.recent\);/);
    assert.match(LAYER, /const firstIdx = items\.findIndex\(\(x\) => x\.recent\);/);
    assert.match(LAYER, /if \(!shouldAutoJump\(\{ now: Date\.now\(\), lastUserInputAt: lastInputRef\.current, hasSelection, editing \}\)\) \{ setHeld\(true\); return; \}/);
  });

  test('逐处跳到删除 / 修改处：自动展开那一处的原文全文', () => {
    assert.match(PDF, /setOpenId\(id && byId\[id\]\?\.old \? id : null\);/);
    assert.match(LAYER, /setOpenId\(it\.old \? it\.id : null\);/);
  });

  test('Alt+↑ / Alt+↓ 只在预览栏有焦点时生效', () => {
    assert.match(UI, /if \(!e\.altKey \|\| \(e\.key !== 'ArrowUp' && e\.key !== 'ArrowDown'\)\) return;/);
    assert.match(UI, /if \(!panel \|\| !active \|\| !panel\.contains\(active\)\) return;/);
    assert.match(PDF, /useRevisionKeys\(\(\) => rootRef\.current, go, revOn && nav\.length > 0\);/);
    assert.match(LAYER, /useRevisionKeys\(\(\) => wrapRef\.current, go, items\.length > 0\);/);
  });
});

describe('删除 / 修改的画法', () => {
  test('没有横贯整行的 .pv-del 红线（left / right 撑满）了', () => {
    assert.doesNotMatch(CSS, /\.pv-del \{[^}]*left: -8px; right: -4px/);
    assert.doesNotMatch(CSS, /\.pv-del-line/);
    assert.doesNotMatch(LAYER, /className=\{`pv-del\$\{/);
    /* 换成：文字流里的 del（Word / 文本 / Markdown）；PDF / PPT 上删除点一根细竖插入符 */
    assert.match(CSS, /del\.rev-del \{ text-decoration: line-through;/);
    assert.match(CSS, /\.pv-pdf-mark\.pv-rev-caret \{ width: 1\.5px !important;/);
  });

  test('修改项渲染了原文删除线标签（不只是悬停 title）', () => {
    /* 修改 = 原文的 del 插在新文字前面（文字流里，Word / 文本 / Markdown）；PDF / PPT 的原文进页边批注框 */
    const FLOW = read('src', 'renderer', 'revisionFlow.ts');
    assert.match(FLOW, /if \(op\.del && first\) \{\n\s*const d = delEl\(op\.id, op\.del, op\.recent\);\n\s*first\.parentNode!\.insertBefore\(d, first\);/);
    assert.match(PDF, /<RevBalloon key=\{`b:\$\{b\.id\}`\} item=\{rev\.items\[b\.id\]\}/);
    assert.match(UI, /<span className="pv-rev-balloon-head">\{t\('Deleted:'\)\}<\/span>/);
    /* 修改那一处的标记带原文标签锚点 */
    const flat: FlatLine[] = [{ page: 1, line: line('价格是两百元。', 100) }];
    const items = diffRevisions({ lines: ['价格是一百元。'] }, { lines: ['价格是两百元。'], pageOf: [1] });
    const marks = revisionMarks(items, flat, { 1: { width: 600, height: 800 } });
    assert.equal(marks[1].length, 1);
    assert.equal(marks[1][0].kind, 'mod');
    assert.ok(marks[1][0].label, '修改有原文标签');
  });

  test('行内删字 = 插入符（宽 0、一行高）；整段删除 = 细虚线（高 0）；新增没有原文标签', () => {
    const cur: RevBase = { lines: ['第一行', '今天好。', '第三行'], pageOf: [1, 1, 1] };
    const flat: FlatLine[] = [
      { page: 1, line: line('第一行', 100) }, { page: 1, line: line('今天好。', 120) }, { page: 1, line: line('第三行', 140) },
    ];
    const base: RevBase = { lines: ['第一行', '被删掉的一整段', '今天很好。', '第三行'] };
    const items = diffRevisions(base, cur);
    const marks = revisionMarks(items, flat, { 1: { width: 600, height: 800 } })[1];
    const del = marks.find((m) => m.kind === 'del')!;
    assert.equal(del.w, 0);
    assert.ok(del.h > 0);
    assert.ok(del.label);
    const block = marks.find((m) => m.kind === 'delblock')!;
    assert.equal(block.h, 0);
    assert.ok(block.label);
    const add = revisionMarks(diffRevisions({ lines: ['第一行'] }, { lines: ['第一行', '新的一行'], pageOf: [1, 1] }), [flat[0], { page: 1, line: line('新的一行', 120) }], { 1: { width: 600, height: 800 } })[1];
    assert.equal(add[0].kind, 'add');
    assert.equal(add[0].label, undefined);
  });

  test('页边够不够宽：按最靠右的字算', () => {
    assert.ok(Math.abs(rightMargin([line('abc', 10, 50)], 600) - (1 - 80 / 600)) < 1e-9);
    assert.equal(rightMargin([], 600), 0);
  });
});

describe('显示模式：所有标记 / 简单标记 / 无标记 / 原始版本', () => {
  const flat: FlatLine[] = [{ page: 1, line: line('价格是两百元。', 100) }, { page: 1, line: line('新加的一行', 120) }];
  const items = attributeChanges([], diffRevisions({ lines: ['价格是一百元。'] }, { lines: ['价格是两百元。', '新加的一行'], pageOf: [1, 1] }), null).items;
  const marks = revisionMarks(items, flat, { 1: { width: 600, height: 800 } })[1];
  const hasOld = (id: string) => !!items.find((x) => x.id === id)?.old;

  test('所有标记：每块标记 + 有原文的原文标签', () => {
    const d = revisionDraw('all', marks, hasOld);
    assert.equal(d.marks.length, 2);
    assert.equal(d.labels.length, 1);
    assert.equal(d.bars.length, 0);
  });

  test('简单标记：只画修订栏（每处一条），不画绿底 / 原文', () => {
    const d = revisionDraw('simple', marks, hasOld);
    assert.equal(d.marks.length, 0);
    assert.equal(d.labels.length, 0);
    assert.equal(d.bars.length, 2);
    assert.ok(d.bars.every((b) => b.y1 > b.y0));
  });

  test('无标记 / 原始版本：什么都不画', () => {
    for (const m of ['none', 'original'] as const) {
      const d = revisionDraw(m, marks, hasOld);
      assert.deepEqual(d, { marks: [], labels: [], bars: [] });
    }
  });

  test('源码：顶部条的下拉有四种；简单标记点修订栏切回所有标记；原始版本整页换成钉住的基准快照', () => {
    for (const v of ['all', 'simple', 'none', 'original']) assert.match(UI, new RegExp(`<option value="${v}">`));
    assert.match(PDF, /const draw = revisionDraw\(rev\.display, rev\.marks, \(id\) => !!rev\.items\[id\]\?\.old\);/);
    assert.match(PDF, /onBar: \(id\) => \{ setDisplay\('all'\);/);
    /* 原始版本按钉住的那一版快照重新加载（定稿换了基准就换） */
    assert.match(PDF, /\{showOriginal && <div className="pv-rev-original">\{revision!\.renderOriginal!\(revView\?\.record\?\.snapshot\?\.id\)\}<\/div>\}/);
    assert.match(RV, /renderOriginal: \(version\) => <RevisionOriginal key=\{version \|\| 'none'\} sessionId=\{sessionId\} path=\{path\} \/>,/);
    assert.match(LAYER, /\{plan\.showBase \? <RevisionBaseText key=\{snap\?\.id \|\| 'none'\} sessionId=\{sessionId\} path=\{path\} markdown=\{mode === 'md'\} \/> : \(/);
    /* 没有改动时显示模式入口不消失；定稿 / 全部撤销后原始版本切回当前版本 */
    assert.match(PDF, /revisionBarShown\(\{ total: nav\.length \+ gonePageCount\(revView\.record\?\.stored \|\| \[\]\), removed: revView\.removed, compare: !!revView\.compare, display \}\)/);
    assert.match(LAYER, /revisionBarShown\(\{ total: items\.length, compare: !!live\.compare, display \}\)/);
    assert.equal(PDF.split('setDisplay(displayAfterSettle(display))').length - 1, 2, '定稿、全部撤销');
    assert.equal(LAYER.split('setDisplay(displayAfterSettle(display))').length - 1, 2, '定稿、全部撤销（只走快照那一条）');
    /* 文本 / Markdown：所有标记、简单标记都是插了修订的那份拷贝；简单标记只显示当前版本（rev-simple），点修订线展开 */
    assert.match(LAYER, /const flowOn = !!live && drawable && items\.length > 0 && \(plan0\.marks \|\| plan0\.bars\);/);
    assert.match(LAYER, /className=\{`rev-flow pv-rev-flow\$\{plan\.bars \? ' rev-simple' : ''\}`\}/);
    /* 选择按文件记住 */
    assert.match(CLIENT, /const DISPLAY_KEY = 'kirolex-rev-display';/);
  });
});

describe('接受 / 拒绝', () => {
  test('Word / PPT 单处拒绝：交给会话（Word 实时改的同一个队列），指令写明页号 / 原文 / 现文 / 上下文，轮到时重核', () => {
    const at = RV.indexOf('const rejectViaSession = (chosen: RevItem[]) => {');
    const body = RV.slice(at, RV.indexOf('\n  };\n', at));
    assert.match(body, /queueWordLive\(`rev:\$\{first\.id\}`, 'revise', first\.page, '', async \(tag, cancelled\) => \{/);
    assert.match(body, /still = chosen\.filter\(\(c\) => rejectStillThere\(texts, c\)\);/);
    assert.match(body, /wordLivePrompt\(\{ path, line: still\.map\(rejectInstruction\)\.join\('\\n'\), tag \}\)/);
    assert.doesNotMatch(body, /word\/document\.xml|w:ins|w:del|JSZip|unzip/i, '不自己拼 docx XML');
  });

  test('文本 / Markdown 单处拒绝：KiroLex 直接写回（写前备份、核对盘上还是这一版），不经模型', () => {
    assert.match(LAYER, /const next = rejectChanges\(curRef\.current, chosen\)\.lines\.join\('\\n'\);/);
    assert.match(LAYER, /window\.kiroApi\.revisionWriteText\?\.\(sessionId, path, next\.replace\(\/\\n\/g, eol\), fileText\)/);
    /* 主进程：和批注写回同一条路（写前备份、核对 expectBase），只是允许写回空内容；必须给 expectBase */
    const at = MAIN.indexOf("ipcMain.handle('revision:write-text'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /if \(typeof text !== 'string' \|\| typeof expectBase !== 'string'\) return \{ ok: false, error: 'bad-args' \};/);
    assert.match(body, /return writeReviewFile\(sessionId, filePath, text, expectBase, true\);/);
    assert.match(MAIN, /if \(emptyWriteRefused\(text, allowEmpty\)\) return \{ ok: false, error: tr\('The content is empty, so nothing was written'\) \};/);
  });

  test('全部撤销：主进程用钉住的基准快照整份写回（restoreVersion，覆盖前当前内容进历史），登记成 KiroLex 写的', () => {
    const at = MAIN.indexOf("ipcMain.handle('revision:reject-all'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /restoreVersion\(FILE_HISTORY_ROOT, t, have\.snapshot\.id, now, \(hash\) => \{ try \{ writeLedger\.expect\(t\.abs, hash\); \}/);
    assert.match(body, /revisionAfterRejectAll\(have, now\)/);
  });

  test('定稿：解除钉住旧快照、存新的基准快照、改动清空', () => {
    const at = MAIN.indexOf("ipcMain.handle('revision:finalize'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /pinVersion\(FILE_HISTORY_ROOT, revisionTarget\(sessionId, abs\), have\.snapshot\.id, false, now, pinHolder\(sessionId\)\)/);
    assert.match(body, /rec\.stored = \[\];/);
    assert.match(body, /const snap = await revisionSnapshot\(sessionId, abs, now\);/);
  });

  test('出现改动才钉住基准快照；钉不住记原因', () => {
    const at = MAIN.indexOf("ipcMain.handle('revision:put'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /if \(revisionPinPlan\(rec\) === 'pin' && rec\.snapshot\) \{/);
    assert.match(body, /logger\.info\('revision'/);
  });
});

describe('其余接线', () => {
  test('标签旁的小圆点：有未定稿改动的标签', () => {
    assert.match(APP, /\{revPending\[pendingKey\(tab\.ownerSessionId, tab\.path\)\] \? \(\n\s*<span className="file-tab-rev-dot"/);
    assert.match(APP, /void refreshPending\(sid \|\| undefined, paths\);/);
  });

  test('「🕘 历史」里「与当前比较」：临时基准，不改钉住的基准', () => {
    assert.match(read('src', 'renderer', 'components', 'FileHistoryDialog.tsx'), /onClick=\{\(\) => onCompare\(picked\.id, picked\.at\)\}>\{t\('Compare with current'\)\}/);
    assert.match(APP, /startCompare\(tab \? tab\.ownerSessionId : h\.sessionId \|\| undefined, tab \? tab\.path : h\.path, \{ id, at \}\);/);
    /* 比较时不落盘：拿那一版当基准临时比 */
    assert.match(PDF, /const \{ items \} = attributeChanges\(\[\], diffRevisions\(other\.doc, cur\.doc\), null\);/);
    assert.match(LAYER, /const \{ items \} = attributeChanges\(\[\], diffRevisions\(linesOf\(r\.text\), cur\), null\);/);
  });

  test('新改动的来源：KiroLex 写的 → 实际发起写入的会话（主进程记的）+ 那条会话正在跑的批注；外部修改 → 外部', () => {
    assert.match(CLIENT, /const running = liveReviewItems\(ev\.path\)\.find\(\(x\) => x\.state === 'running'\);/);
    assert.match(CLIENT, /if \(origin === 'external'\) return \{ origin: 'external' \};/);
    assert.match(CLIENT, /const write = fresh \? \{ seq: rec\.seq \+ 1, at: Date\.now\(\), source: await sourceFor\(o\.sid, o\.path\) \} : null;/);
  });

  test('基准快照只存文字层（不存整份 PDF），超过 5MB 退回页级', () => {
    assert.match(PDF, /const baseWhy = !flat\.length \? 'no-text' : bytes > BASE_MAX_BYTES \? 'too-large' : undefined;/);
    assert.match(read('src', 'main', 'revisionStore.ts'), /if \(textBytes > maxBytes\) out = \{ \.\.\.rec, base: null, baseWhy: 'too-large'/);
  });
});

describe('Word / PPT 单处拒绝：轮到时一律重核（PPT 也是）', () => {
  test('Word / PDF 用批注的页文字，PPT 用修订模式记下的文字层；拿不到就不发（pending），对不上也不发（gone）', () => {
    const at = RV.indexOf('const rejectViaSession = (chosen: RevItem[]) => {');
    const body = RV.slice(at, RV.indexOf('\n  };\n', at));
    assert.match(body, /const texts = quotable \? await freshTexts\(cancelled\) : await freshDocText\(cancelled\);\n\s*if \(!texts\) return \{ ok: false, code: 'pending' \};/);
    assert.match(body, /const still = chosen\.filter\(\(c\) => rejectStillThere\(texts, c\)\);\n\s*if \(!still\.length\) return \{ ok: false, code: 'gone' \};/);
    assert.doesNotMatch(body, /let still = chosen;/, '没有不核对就发的那条路');
    /* PPT 的文字层：文件最后一次变化之后取的才算 */
    assert.match(RV, /const tx = docTextSince\(sessionId, path, fileChangedAt\.get\(normPath\(path\)\) \|\| 0\);/);
    assert.match(PDF, /noteDocText\(revRef\.current\?\.sessionId, revRef\.current\?\.path \|\| '', text\.doc\.lines\);/);
    /* 页指纹没变（文字层也没变）时也记一下，不然重核一直等不到 */
    assert.match(PDF, /\{ noteDocText\(revRef\.current\.sessionId, revRef\.current\.path, curRef\.current\.doc\.lines\); return; \}/);
  });
});

describe('基准快照存下来就钉住（不等第一处改动）', () => {
  test('第一次打开 / 定稿换基准都走 takeBaseSnapshot', () => {
    assert.match(MAIN, /const it = await takeBaseSnapshot\(FILE_HISTORY_ROOT, revisionTarget\(sessionId, abs\), now, pinHolder\(sessionId\)\);/);
    assert.equal(MAIN.split('await revisionSnapshot(sessionId, abs, now)').length - 1, 2, 'init、finalize');
  });
});

describe('页级整页删除 / 文本末尾删除的接线', () => {
  test('PdfView 把整页删掉的基准页交给 syncRevision；累计 / 本次 / 顶部条出不出都算它们', () => {
    assert.match(PDF, /removedBasePages\(r\.prints, cur\.prints\)\.filter\(\(q\) => !r\.base \|\| \(r\.opaque \|\| \[\]\)\.includes\(q\)\)/);
    assert.match(PDF, /pagesOf, gonePagesOf \}\);/);
    assert.match(PDF, /gonePages=\{gonePageCount\(revView!\.record\?\.stored \|\| \[\]\)\}/);
    assert.match(PDF, /revisionBarShown\(\{ total: nav\.length \+ gonePageCount\(revView\.record\?\.stored \|\| \[\]\)/);
    assert.match(UI, /const total = sum\.total \+ fallbackPages\.length \+ gonePages;/);
    /* 定稿 / 全部撤销按累计判断能不能点 */
    assert.match(UI, /disabled=\{!total\} title=\{t\('Accept all changes/);
    assert.match(UI, /disabled=\{!total \|\| !!rejectAllWhy\}/);
    assert.match(CLIENT, /attributePages\(rec\.stored, fallback, write, o\.gonePagesOf \? o\.gonePagesOf\(rec\) : \[\]\)/);
  });

  test('文本预览：能不能画按 markShown（末尾整段删除放行，用 gap 定位）', () => {
    assert.match(LAYER, /const visible = items\.filter\(\(it\) => markShown\(it, shown, curRef\.current\.lines\.length\)\);/);
    /* 末尾整段删除由 applyFlow 接在最后一段后面（tests/revisionFlow.test.ts「删到文末」） */
    assert.match(LAYER, /placed = applyFlow\(target, visible, linesOf\(text\), \{ recent: \(id\) => recent\.has\(id\) \}\)\.placed;/);
    assert.match(LAYER, /placed = applyFlow\(flow!, visible, linesOf\(text\), \{ recent: \(id\) => recent\.has\(id\) \}\)\.placed;/);
    /* 批注模式：React 改了真正文（例如 ✎ 换成编辑框）就先放出来、下一帧重新插（tests/revisionReviewMode.test.ts） */
    assert.match(LAYER, /mo\?\.observe\(src, \{ subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: \['class'\] \}\);/);
    /* 批注模式：插好修订的拷贝只把每块的正文部分搬回真 DOM（按钮还是真的，tests/revisionReviewMode.test.ts） */
    assert.match(LAYER, /undoRef\.current = transplantFlow\(src, target, 'li\[data-sl\]', '\.rv-review-md, pre\.rv-review-text'\);/);
  });
});

describe('全部撤销一律写回钉住的快照；钉住按会话持有', () => {
  test('文本 / Markdown 的全部撤销和 Word / PDF 同一条路（revision:reject-all），不写回「接受过的基准文字层」', () => {
    const at = LAYER.indexOf('rejectAll: () => {');
    const body = LAYER.slice(at, LAYER.indexOf('\n    },\n', at));
    assert.match(body, /void rejectAllRevisions\(sessionId, path\)/);
    assert.doesNotMatch(body, /writeBack\(/);
    /* 接受过几处时确认框写明那几处也会撤回 */
    assert.match(LAYER, /acceptedBefore=\{!!live\?\.record && live\.record\.pristine !== undefined\}/);
  });

  test('钉住 / 解除都带着这条会话（pinHolder）：一方定稿不影响另一方', () => {
    assert.match(MAIN, /takeBaseSnapshot\(FILE_HISTORY_ROOT, revisionTarget\(sessionId, abs\), now, pinHolder\(sessionId\)\)/);
    assert.match(MAIN, /rec\.snapshot\.id, true, now, pinHolder\(sessionId\)\)/);
    assert.match(MAIN, /have\.snapshot\.id, false, now, pinHolder\(sessionId\)\)/);
  });
});

describe('「并移到下一处」按 id 导航的接线；确认框挂到 body', () => {
  test('顶部条：✓→ / ↶→ 把下一处的 id 交给宿主（不再直接 go(1)）', () => {
    assert.match(UI, /const next = nextTargetId\(items\.map\(\(x\) => x\.id\), cur\.id\); actions\.accept\(\[cur\]\); focusId\(next\);/);
    assert.match(UI, /const next = nextTargetId\(items\.map\(\(x\) => x\.id\), cur\.id\); actions\.reject\(\[cur\]\); focusId\(next\);/);
    assert.doesNotMatch(UI, /actions\.reject\(\[cur\]\); go\(1\);/);
  });

  test('PdfView / 文本预览：列表更新后按 id 重新定位（relocateIndex），找到目标就定位并展开', () => {
    assert.match(PDF, /const i = relocateIndex\(navKeys, \{ target, curId: navCurRef\.current, idx: changeIdx \}\);/);
    assert.match(PDF, /focusId=\{focusId\}/);
    assert.match(LAYER, /const i = relocateIndex\(itemIds, \{ target, curId: navCurRef\.current, idx \}\);/);
    assert.match(LAYER, /focusId=\{focusId\}/);
    /* 展开原文的是 focusChange / focusAt（setOpenId） */
    assert.match(PDF, /if \(target && i >= 0 && navKeys\[i\] === target\) \{/);
    assert.match(LAYER, /if \(target && i >= 0 && itemIds\[i\] === target && marks\.some\(\(m\) => m\.item\.id === target\)\) \{/);
  });

  test('确认框挂到 document.body（不被预览栏的层级压住）', () => {
    assert.match(UI, /createPortal\(<ConfirmDialog request=\{confirm\} onClose=\{\(\) => setConfirm\(null\)\} \/>, document\.body\)/);
  });
});

test('接受时先去掉接受掉的记录、按这次基准编辑挪其余记录的位置，再对身份（rebaseStored）', () => {
  assert.match(CLIENT, /const prev = rebaseStored\(rec\.stored\.filter\(\(x\) => !isPageId\(x\.id\)\), chosen\);\n\s*const \{ items, stored \} = attributeChanges\(prev, diffRevisions\(base, cur\), null, rec\.seq\);/);
});
