/**
 * 修订模式第 9 轮：照 Word「所有标记」的样子（用户 2026-12-25 实测反馈「效果依然很奇怪」）。
 *
 * 守的是：
 *   - 三种文件都**没有任何盖在正文上的元素**：不再有浮动的原文标签（RevOldLabel / pv-rev-inline / pv-rev-label，left = wrapW * 0.4 那种）；
 *   - Word 类文件在「所有标记 / 简单标记」下用可重排的修订视图（docx-preview 渲染当前版本，修订插进文字流）；
 *   - PPT / PDF：页面右侧的批注列（页面缩小让出这一栏；窄到页面 < 240px 才折成页边小气泡），批注框按 y 排、互不重叠，
 *     连线 / 删除插入符用删除点的真实 x；新文字只画细下划线，不要底色、不要描边；
 *   - 一个修订色（--rev-color，深浅主题各一个）；del 删除线、ins 下划线，无底色无框；
 *   - docx 字节只给这条会话的预览读过的 Word 类文件；docx-preview 写进依赖。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { commentColumn, commentPopOpen, layoutCommentColumn, layoutComments, revisionMarks, groupLines, PAGE_MIN_W, type FlatLine } from '../src/renderer/pdfTextDiff.ts';
import { diffRevisions } from '../src/renderer/revisionModel.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const PDF = read('src', 'renderer', 'components', 'PdfView.tsx');
const LAYER = read('src', 'renderer', 'components', 'PreviewChangeLayer.tsx');
const UI = read('src', 'renderer', 'components', 'RevisionUi.tsx');
const FLOWV = read('src', 'renderer', 'components', 'RevisionFlow.tsx');
const RV = read('src', 'renderer', 'components', 'ReviewPane.tsx');
const MAIN = read('src', 'main', 'index.ts');
const CSS = read('src', 'renderer', 'styles', 'global.css');

describe('PPT / PDF：页面右侧的批注列', () => {
  test('有批注：页面缩小、让出右侧一栏；窄到页面 < 240px 才折成页边小气泡；没有批注 = 页面占满', () => {
    const wide = commentColumn(800, true);
    assert.equal(wide.mode, 'column');
    assert.equal(wide.pageW + wide.colW, 800);
    assert.ok(wide.colW >= 150 && wide.colW <= 240);
    assert.ok(wide.pageW >= PAGE_MIN_W);
    /* 原来「窄就退回行内标签」：现在 420px 宽照样是批注列 */
    assert.equal(commentColumn(420, true).mode, 'column');
    const narrow = commentColumn(300, true);
    assert.equal(narrow.mode, 'bubbles');
    assert.ok(narrow.pageW < 300 && narrow.colW > 0);
    assert.deepEqual(commentColumn(800, false), { mode: 'none', pageW: 800, colW: 0 });
  });

  test('批注框按 y 往下摞、互不重叠、不出页底；连线从删除点的真实 x / y 出发连到框的左边', () => {
    const labels = [{ id: 'a', x: 120, y: 100 }, { id: 'b', x: 300, y: 104 }, { id: 'c', x: 80, y: 990 }];
    const out = layoutComments(labels, { pageW: 500, pageH: 1000, colW: 200, h: 22 });
    const sorted = [...out].sort((p, q) => p.top - q.top);
    for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].top >= sorted[i - 1].top + 22, '不重叠');
    assert.ok(out.every((b) => b.top >= 0 && b.top + 22 <= 1000), '不出页底');
    assert.ok(out.every((b) => b.left >= 500), '框在页面右边的批注列里，不压在页面上');
    assert.deepEqual(out.map((b) => [b.line.x1, b.line.y1]), labels.map((l) => [l.x, l.y]));
    assert.ok(out.every((b) => b.line.x2 === b.left));
  });

  test('删除插入符用删除点的真实 x（那个字的左边），不是固定位置', () => {
    const line = groupLines([{ str: '价格是百元整。', x: 50, y: 100, w: 70, h: 12 }])[0];
    const flat: FlatLine[] = [{ page: 1, line }];
    const items = diffRevisions({ lines: ['价格是一百元整。'] }, { lines: ['价格是百元整。'], pageOf: [1] });
    const [m] = revisionMarks(items, flat, { 1: { width: 500, height: 800 } })[1];
    assert.equal(m.kind, 'del');
    assert.ok(Math.abs(m.x * 500 - line.boxes[3].x) < 1e-6, '插在「百」字左边');
    assert.equal(m.w, 0);
  });

  test('源码：标记层只画细下划线 / 细插入符，原文进批注框（RevBalloon），窄的时候是页边小气泡', () => {
    assert.match(PDF, /const cls = `pv-pdf-mark \$\{caret \? 'pv-rev-caret' : 'pv-rev-under'\}/);
    assert.match(PDF, /layoutCommentColumn\(labels, \{ pageW, pageH, colW: rev\.col\.colW, h: BALLOON_H \}\)/);
    assert.match(PDF, /rev\.col\.mode === 'bubbles' && labels\.length > 0/);
    assert.match(PDF, /const col = commentColumn\(width, hasComments\);/);
    assert.match(CSS, /\.pv-pdf-mark\.pv-rev-under \{ border-bottom: 1px solid var\(--rev-color\); border-radius: 0; \}/);
    /* 下划线在字的框的下沿（不能把框压成 0 高 —— 那样线会画在字的上沿，看着像删除线） */
    assert.doesNotMatch(CSS, /\.pv-pdf-mark\.pv-rev-under \{[^}]*height: auto/);
  });
});

describe('没有任何盖在正文上的元素', () => {
  test('不再有浮动的原文标签（RevOldLabel / pv-rev-inline / pv-rev-label / left = wrapW * 0.4）', () => {
    for (const [name, src] of [['PdfView', PDF], ['PreviewChangeLayer', LAYER], ['RevisionUi', UI]] as const) {
      assert.doesNotMatch(src, /RevOldLabel|pv-rev-inline|pv-rev-label|wrapW \* 0\.4|layoutLineLabels/, name);
    }
    assert.doesNotMatch(CSS, /\.pv-rev-label|\.pv-rev-inline|\.pv-del-caret|\.pv-del-sep/);
  });

  test('新文字不要底色、不要圆角框、不要描边；一个修订色（深浅主题各一个）', () => {
    assert.match(CSS, /del\.rev-del, ins\.rev-ins \{ color: var\(--rev-color\); background: none; border: 0; border-radius: 0; box-shadow: none; \}/);
    assert.match(CSS, /ins\.rev-ins \{ text-decoration: underline;/);
    const root = CSS.slice(CSS.indexOf(':root {'), CSS.indexOf('}', CSS.indexOf(':root {')));
    const light = CSS.slice(CSS.indexOf('[data-theme="light"] {'), CSS.indexOf('}', CSS.indexOf('[data-theme="light"] {')));
    assert.match(root, /--rev-color: #/);
    assert.match(light, /--rev-color: #/);
    /* 最近一次不用描边：修订线加粗、审阅窗格标「最新」、跳过去时闪一下底色 */
    assert.match(CSS, /\.rev-bar\.recent \{ width: 4px;/);
    assert.match(UI, /\{r\.recent && <span className="pv-rev-row-new">\{t\('Latest'\)\}<\/span>\}/);
    assert.doesNotMatch(CSS, /\.pv-pdf-mark\.current \{ outline/);
  });

  test('图例一行：删除 新增 | 修订线', () => {
    assert.match(UI, /<del className="rev-del">\{t\('Deleted'\)\}<\/del> <ins className="rev-ins">\{t\('Inserted'\)\}<\/ins> \| <span className="pv-rev-legend-bar" \/>\{t\('Change bar'\)\}/);
  });
});

describe('Word 类文件：修订视图（可重排，修订插进文字流）', () => {
  test('有未定稿修订时默认修订视图；无标记 / 原始版本 / 页级退回 / 渲染不了时用页面视图；顶部条能切', () => {
    assert.match(PDF, /const wordFlow = revOn && !!revision\?\.loadDocx && !!revView && !revView\.pageLevel && !flowWhy;/);
    assert.match(PDF, /const flowMode = viewPref \?\? \(items\.length > 0 \? 'flow' : 'page'\);/);
    assert.match(PDF, /const flowActive = wordFlow && flowMode === 'flow' && \(display === 'all' \|\| display === 'simple'\);/);
    assert.match(PDF, /<RevisionFlowView load=\{revision!\.loadDocx!\} reloadKey=\{bytes\} items=\{items\} cur=\{cur\.doc\}/);
    assert.match(UI, /<option value="flow">\{t\('Revision view'\)\}<\/option>/);
    assert.match(UI, /<option value="page">\{t\('Page view'\)\}<\/option>/);
  });

  test('docx-preview 渲染当前版本，再插修订（applyFlow）；简单标记只显示当前版本、点修订线展开；悬停出接受 / 拒绝', () => {
    assert.match(FLOWV, /const \{ renderAsync \} = await import\('docx-preview'\);/);
    assert.match(FLOWV, /const res = applyFlow\(box, items, cur, \{ recent: \(id\) => recent\.has\(id\) \}\);/);
    assert.match(FLOWV, /if \(display === 'simple'\) \{ toggleRevBlocks\(blocksRef\.current, ids\); measureRef\.current\(\); return; \}/);
    assert.match(FLOWV, /const pop = useRevHoverPop\(\(\) => boxRef\.current, byId, actions\);/);
    assert.match(LAYER, /const hoverPop = useRevHoverPop\(\(\) => \(inPlace \? srcRef\.current : flowRef\.current\), byIdMap, readOnly \? null : actions\);/);
  });

  test('只有 Word 类文件给 docx 字节；主进程只给这条会话的预览读过的文件，.doc / .odt / .rtf 先经 soffice 转成 docx', () => {
    assert.match(RV, /\.\.\.\(WORD_LIVE_RE\.test\(path\) \? \{ loadDocx: async \(\) => \{/);
    const at = MAIN.indexOf("ipcMain.handle('preview:docx-bytes'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /if \(!\/\\\.\(docx\|doc\|odt\|rtf\)\$\/i\.test\(file\)\) return \{ ok: false, why: 'not-a-word-file' \};/);
    assert.match(body, /if \(!wasReviewed\(sessionId, file\)\) return \{ ok: false, why: 'not-opened' \};/);
    assert.match(body, /'--convert-to', 'docx'/);
  });

  test('docx-preview 写进依赖（package.json 和 lock）', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(pkg.dependencies['docx-preview'], 'package.json');
    assert.match(read('package-lock.json'), /"node_modules\/docx-preview"/);
  });
});

describe('批注多到一列放不下 / 窄栏跳转', () => {
  const overlaps = (boxes: Array<{ top: number }>, h: number, gap: number) => {
    const t = boxes.map((b) => b.top).sort((a, b) => a - b);
    return t.some((v, i) => i > 0 && v < t[i - 1] + h + gap - 1e-6);
  };

  test('30 条批注、页高 450：摆出来的框互不重叠，放不下的进最后一格「还有 N 处」，一条不丢', () => {
    const labels = Array.from({ length: 30 }, (_, i) => ({ id: `c${i}`, x: 50 + i, y: 10 + i * 14 }));
    const { boxes, more } = layoutCommentColumn(labels, { pageW: 400, pageH: 450, colW: 200, h: 22, gap: 4 });
    assert.equal(overlaps(boxes, 22, 4), false, '不重叠');
    assert.ok(more, '有「还有 N 处」入口');
    assert.ok(boxes.every((b) => b.top >= 0 && b.top + 22 <= more!.top - 4 + 1e-6), '都在入口上面');
    assert.ok(more!.top + 22 <= 450, '入口不出页底');
    assert.equal(boxes.length + more!.ids.length, 30, '一条不丢');
    assert.equal(new Set([...boxes.map((b) => b.id), ...more!.ids]).size, 30);
    /* 按 y 留上面的，下面的进列表 */
    assert.ok(more!.ids.includes('c29'));
  });

  test('放得下就全摆，没有入口；极端：一格都只够放一个', () => {
    const labels = [{ id: 'a', x: 1, y: 10 }, { id: 'b', x: 1, y: 20 }];
    assert.equal(layoutCommentColumn(labels, { pageW: 400, pageH: 450, colW: 200, h: 22 }).more, null);
    const tiny = layoutCommentColumn(labels, { pageW: 400, pageH: 30, colW: 200, h: 22 });
    assert.equal(tiny.boxes.length, 0);
    assert.deepEqual(tiny.more!.ids, ['a', 'b']);
  });

  test('窄栏气泡 / 「还有 N 处」：点开，或者跳到了里面的某一处（逐处跳转 / 审阅窗格设的是那一处的 id）都展开', () => {
    assert.equal(commentPopOpen('page-bubble:a', 'page-bubble:a', ['a', 'b']), true);
    assert.equal(commentPopOpen('b', 'page-bubble:a', ['a', 'b']), true, '跳到这一页的某一处删除 → 自动展开');
    assert.equal(commentPopOpen('z', 'page-bubble:a', ['a', 'b']), false, '别的页的不展开');
    assert.equal(commentPopOpen(null, 'page-bubble:a', ['a']), false);
  });

  test('源码：气泡和「还有 N 处」都按 commentPopOpen 判开不开；跳到的那一行高亮、在列表里滚到它', () => {
    assert.match(PDF, /const bubbleOpen = commentPopOpen\(rev\.openId, bubbleKey, labels\.map\(\(l\) => l\.id\)\);/);
    assert.match(PDF, /const moreOpen = !!colLay\.more && commentPopOpen\(rev\.openId, moreKey, colLay\.more\.ids\);/);
    assert.match(PDF, /const hit = id === rev\.openId \|\| id === rev\.current;/);
    assert.match(PDF, /layoutCommentColumn\(labels, \{ pageW, pageH, colW: rev\.col\.colW, h: BALLOON_H \}\)/);
    /* 跳转时设的就是那一处的 id（有原文的） */
    assert.match(PDF, /setOpenId\(id && byId\[id\]\?\.old \? id : null\);/);
  });
});

describe('Word 修订视图里照样能选字提意见（第 11 轮）', () => {
  test('选区回调：文字层取不到（修订视图里没有文字层）就按修订视图的选区找回位置，交给原来那个 onSelect', () => {
    assert.match(PDF, /api\.onSelect\(selectionInLayer\(rootRef\.current\) \?\? \(flowActiveRef\.current \? flowQuoteSelection\(rootRef\.current, quoteTextsRef\.current\) : null\)\);/);
    const fn = PDF.slice(PDF.indexOf('function flowQuoteSelection('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /const picked = flowSelection\(box, range\);/);
    assert.match(body, /const loc = locateText\(texts, picked\.text, picked\.before, picked\.after\);/);
    assert.match(body, /return \{ page: loc\.page, start: loc\.start, end: loc\.end, text: texts\[loc\.page - 1\], rect:/);
    assert.match(PDF, /if \(!cancelled\) quoteTextsRef\.current = texts;/);
  });

  test('已有的批注在修订视图里标出来、状态标记接在后面；正在写的那一条也标出来，框按它贴在那段字正下方（第 14 轮：不再停靠在顶上；第 21 轮：框在不随视图重画的层上）', () => {
    assert.match(PDF, /for \(const m of quoteLayer\.marksFor\(p\)\) \{/);
    assert.match(PDF, /badge: <QuoteInlineBadge spec=\{m\.badge\} \/>/);
    assert.match(PDF, /active: m\.active, \.\.\.\(m\.badge \? \{ badge: <QuoteInlineBadge spec=\{m\.badge\} \/> \} : \{\}\),/);
    assert.doesNotMatch(PDF, /rev-flow-quote-dock|flowOpenBox/);
    /* 框不在修订视图里（它重画时会被卸掉），在 PdfView 的 pv-open-layer 上，按这里标出来的 mark[data-quote-key] 量位置 */
    assert.doesNotMatch(FLOWV, /<FloatBox|boxAt/);
    assert.match(FLOWV, /m\.dataset\.quoteKey = q\.key;/);
    assert.match(PDF, /cur=\{cur\.doc\} quotes=\{flowQuotes\}/);
    assert.match(FLOWV, /const last = markFlowText\(box, q\.quote, q\.before, q\.after, \(\) => \{/);
    assert.match(FLOWV, /return q\?\.badge \? createPortal\(q\.badge, sl\.el, sl\.key\) : null;/);
  });
});
