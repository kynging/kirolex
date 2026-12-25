import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { placeQuoteFloat, quoteBadgeSpot } from '../src/renderer/quoteFloat.ts';

/**
 * 选中文字批注的框**出现在选中的文字下面**（2026-12-24 第 11 轮：「不要放到这一页的下面」）——
 * 选区矩形 → 框的位置（页这一格里的像素坐标）：选区最后一行的底边往下、靠左对齐选区起点；
 * 放不下就翻到选区上方；左右夹在这一格里不出界。
 */
const area = { w: 600, h: 800 };
const box = { w: 300, h: 120 };

describe('框放在哪', () => {
  test('选区最后一行的底边往下一点、左边对齐选区起点', () => {
    const rects = [
      { x: 120, y: 200, w: 400, h: 20 },   // 第一行（选区起点在这一行）
      { x: 40, y: 224, w: 200, h: 20 },    // 最后一行
    ];
    assert.deepEqual(placeQuoteFloat({ rects, box, area, gap: 6, margin: 4 }), { left: 120, top: 224 + 20 + 6, above: false });
  });
  test('下面放不下 → 翻到选区上方（第一行的顶边往上）', () => {
    const rects = [{ x: 100, y: 700, w: 200, h: 20 }];
    assert.deepEqual(placeQuoteFloat({ rects, box, area, gap: 6, margin: 4 }), { left: 100, top: 700 - 6 - 120, above: true });
  });
  test('上下都放不下：还是放下面（宁可超出这一页底边，也不盖住选中的字）', () => {
    const tall = { w: 300, h: 790 };
    const rects = [{ x: 100, y: 300, w: 200, h: 20 }];
    assert.deepEqual(placeQuoteFloat({ rects, box: tall, area, gap: 6, margin: 4 }), { left: 100, top: 326, above: false });
  });
  test('左右夹在这一格里：太靠右就往左挪，太靠左也不出左边', () => {
    assert.equal(placeQuoteFloat({ rects: [{ x: 500, y: 100, w: 60, h: 20 }], box, area, gap: 6, margin: 4 }).left, 600 - 300 - 4);
    assert.equal(placeQuoteFloat({ rects: [{ x: -10, y: 100, w: 60, h: 20 }], box, area, gap: 6, margin: 4 }).left, 4);
  });
  test('预览栏放大后页比栏宽：框夹在这一页看得见的那一段里（不出预览栏）', () => {
    const wide = { w: 1200, h: 1600 };
    /* 看得见的是页内 300–800 这一段；选区起点在 700 → 框往左挪到 800 - 300 - 4 */
    assert.equal(placeQuoteFloat({ rects: [{ x: 700, y: 100, w: 60, h: 20 }], box, area: wide, view: { left: 300, right: 800 }, gap: 6, margin: 4 }).left, 800 - 300 - 4);
    /* 选区起点在看得见那一段左边之外 → 贴着看得见的左边 */
    assert.equal(placeQuoteFloat({ rects: [{ x: 100, y: 100, w: 60, h: 20 }], box, area: wide, view: { left: 300, right: 800 }, gap: 6, margin: 4 }).left, 304);
  });
  test('框比这一格还宽：贴左边', () => {
    assert.equal(placeQuoteFloat({ rects: [{ x: 200, y: 100, w: 60, h: 20 }], box: { w: 700, h: 100 }, area, gap: 6, margin: 4 }).left, 4);
  });
  test('还没量出框多大（0×0）：照样按选区给一个位置（量完再算一次）', () => {
    assert.deepEqual(placeQuoteFloat({ rects: [{ x: 50, y: 60, w: 10, h: 20 }], box: { w: 0, h: 0 }, area, gap: 6, margin: 4 }), { left: 50, top: 86, above: false });
  });
  test('没有矩形（这段字还没量出来）→ null', () => {
    assert.equal(placeQuoteFloat({ rects: [], box, area }), null);
  });
});

describe('状态标记放在哪', () => {
  test('这段高亮最后一块的末尾（右上角），按占这一页的比例给', () => {
    assert.deepEqual(quoteBadgeSpot([{ x: 0.1, y: 0.2, w: 0.5, h: 0.02 }, { x: 0.05, y: 0.23, w: 0.3, h: 0.02 }]), { x: 0.35, y: 0.23 });
    assert.equal(quoteBadgeSpot([]), null);
  });
});

describe('接线：选中文字批注的框跟着选区，不再从页底下（quoteRows / belowFor）出来', () => {
  const RV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ReviewPane.tsx'), 'utf8');
  const PV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/PdfView.tsx'), 'utf8');
  test('开着的那条的框交给 PdfView，画在这段高亮旁边（QuoteFloat 按 placeQuoteFloat 摆）', () => {
    const marks = RV.slice(RV.indexOf('marksFor: (page) =>'), RV.indexOf('onSelect: setQuoteSel,'));
    assert.ok(marks.includes('box: quoteOpen === k ? quoteBox(k, hit.page) : undefined,'));
    assert.ok(marks.includes('badge: quoteOpen === k ? undefined : quoteBadge(k),'));
    assert.ok(PV.includes('const at = placeQuoteFloat({ rects: px, box: size, area, view, gap: 6, margin: 4 });'));
  });
  test('页底下那份列表只列找不到位置的那几条（原文已变 / 页没了 / 还没核对）', () => {
    const rows = RV.slice(RV.indexOf('const quoteRows = '), RV.indexOf('const quoteBar = '));
    assert.ok(rows.includes('.filter((k) => !queued.has(k) && !located[k] && quoteListPage(quotePage(k), pageCount || 0) === page)'));
  });
  test('页底下那一行里不再列在页上有位置的那几条的排队 / 已改好（它们在高亮旁边的标记里）', () => {
    const row = RV.slice(RV.indexOf('const pageToolRow = '), RV.indexOf('const noteToolRow'));
    assert.ok(row.includes('const busy = jobs.filter((j) => j.line === page && j.kind !== \'note\' && j.kind !== \'whole\' && !pinnedJob(j));'));
    const done = RV.slice(RV.indexOf('const liveDoneRows = '), RV.indexOf('\n  ));\n', RV.indexOf('const liveDoneRows = ')));
    assert.ok(done.includes('!(d.key && quoteSpot(d.key))'));
  });
  test('状态标记：悬停或点开一个小浮层（原文、意见、重试 / 撤销 / 接着改）', () => {
    const badge = RV.slice(RV.indexOf('const quoteBadge = '), RV.indexOf('const quoteBox = '));
    for (const k of ["t('Retry')", "t('Undo this mark')", "t('Keep editing')"]) assert.ok(badge.includes(k), k);
    assert.ok(PV.includes('className={`pv-quote-status pv-quote-status-${spec.tone}'));
  });
});
