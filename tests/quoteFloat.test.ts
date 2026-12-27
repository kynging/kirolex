import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { placeQuoteFloat, quoteBadgeSpot, fracToPx, floatMaxWidth } from '../src/renderer/quoteFloat.ts';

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
  test('上下都放不下：放在空间大的那一边、框内部滚动（maxH），不盖住选中的字', () => {
    const tall = { w: 300, h: 790 };
    /* 选区在 300：下面还有 800-4-326=470，上面 294-4=290 → 放下面，最高 470 */
    assert.deepEqual(placeQuoteFloat({ rects: [{ x: 100, y: 300, w: 200, h: 20 }], box: tall, area, gap: 6, margin: 4 }), { left: 100, top: 326, above: false, maxH: 470 });
    /* 选区在 600：下面 800-4-626=170，上面 594-4=590 → 放上面，框底边贴着选区顶边 */
    assert.deepEqual(placeQuoteFloat({ rects: [{ x: 100, y: 600, w: 200, h: 20 }], box: tall, area, gap: 6, margin: 4 }), { left: 100, top: 594 - 590, above: true, maxH: 590 });
  });
  test('按预览栏**可见区**判断（不是整页高、不是窗口高）：页很长，但选区离可见区底边近 → 放上面', () => {
    const longPage = { w: 600, h: 3000 };
    /* 可见区是页内 1000–1500；选区在 1450（离可见区底边只剩 50）→ 下面放不下 120 高的框 → 正上方 */
    const at = placeQuoteFloat({ rects: [{ x: 80, y: 1430, w: 100, h: 20 }], box, area: longPage, view: { left: 0, right: 600, top: 1000, bottom: 1500 }, gap: 6, margin: 4 });
    assert.deepEqual(at, { left: 80, top: 1430 - 6 - 120, above: true });
    /* 同一个选区，可见区往下挪了（滚动之后）→ 下面够了 → 正下方 */
    const at2 = placeQuoteFloat({ rects: [{ x: 80, y: 1430, w: 100, h: 20 }], box, area: longPage, view: { left: 0, right: 600, top: 1300, bottom: 1900 }, gap: 6, margin: 4 });
    assert.deepEqual(at2, { left: 80, top: 1456, above: false });
  });
  test('框底刚好贴着可见区底边也算放得下；多一像素就翻上去', () => {
    const v = { left: 0, right: 600, top: 0, bottom: 500 };
    /* below = 354 + 20 + 6 = 380；380 + 116 = 496 = 500 - 4 → 正好 */
    assert.equal(placeQuoteFloat({ rects: [{ x: 0, y: 354, w: 10, h: 20 }], box: { w: 100, h: 116 }, area, view: v, gap: 6, margin: 4 })!.above, false);
    assert.equal(placeQuoteFloat({ rects: [{ x: 0, y: 354, w: 10, h: 20 }], box: { w: 100, h: 117 }, area, view: v, gap: 6, margin: 4 })!.above, true);
  });
  test('缩放后：比例坐标按新的页大小换成像素再摆（框还是贴着选区）', () => {
    const frac = [{ x: 0.2, y: 0.5, w: 0.1, h: 0.01 }];
    const at1 = placeQuoteFloat({ rects: fracToPx(frac, { w: 500, h: 700 }), box, area: { w: 500, h: 700 }, gap: 6, margin: 4 })!;
    const at2 = placeQuoteFloat({ rects: fracToPx(frac, { w: 1000, h: 1400 }), box, area: { w: 1000, h: 1400 }, gap: 6, margin: 4 })!;
    assert.deepEqual(at1, { left: 100, top: 350 + 7 + 6, above: false });
    assert.deepEqual(at2, { left: 200, top: 700 + 14 + 6, above: false });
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

describe('窄预览栏 + 放大：框不宽过看得见的那一块（审查意见）', () => {
  /* 预览栏 320px 宽、页放大到 900px、横向滚在最左；选区在页上 x=40 */
  const view = { left: 0, right: 320, top: 0, bottom: 600 };
  const area = { w: 900, h: 1300 };
  test('最大宽度 = 可见宽度减两边留白；比页还窄时按页', () => {
    assert.equal(floatMaxWidth({ view, area, margin: 4 }), 312);
    assert.equal(floatMaxWidth({ view: { left: 0, right: 2000 }, area: { w: 500, h: 700 }, margin: 4 }), 492);
    assert.equal(floatMaxWidth({ area: { w: 500, h: 700 }, margin: 4 }), 492);
  });
  test('框按这个宽度摆：左右都在可见区里（不会 left=4、右边到 444）', () => {
    const w = Math.min(440, floatMaxWidth({ view, area, margin: 4 }));
    const at = placeQuoteFloat({ rects: [{ x: 40, y: 100, w: 200, h: 20 }], box: { w, h: 180 }, area, view, gap: 6, margin: 4 })!;
    assert.ok(at.left >= 4 && at.left + w <= 316, JSON.stringify(at));
  });
  test('横着滚到中间：最大宽度不变，框夹在那一段里', () => {
    const v2 = { left: 300, right: 620, top: 0, bottom: 600 };
    const w = Math.min(440, floatMaxWidth({ view: v2, area, margin: 4 }));
    const at = placeQuoteFloat({ rects: [{ x: 500, y: 100, w: 80, h: 20 }], box: { w, h: 180 }, area, view: v2, gap: 6, margin: 4 })!;
    assert.equal(w, 312);
    assert.ok(at.left >= 304 && at.left + w <= 616, JSON.stringify(at));
  });
  test('变窄换行后框变高：按新高度重新判上下（下面放不下就到上面）', () => {
    const rects = [{ x: 40, y: 380, w: 200, h: 20 }];
    assert.equal(placeQuoteFloat({ rects, box: { w: 312, h: 180 }, area, view, gap: 6, margin: 4 })!.above, false);
    assert.equal(placeQuoteFloat({ rects, box: { w: 312, h: 260 }, area, view, gap: 6, margin: 4 })!.above, true);
  });
  test('接线：FloatBox 和工具条都按可见宽度限宽；工具条放不下一排就折行', () => {
    const FB = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/FloatBox.tsx'), 'utf8');
    assert.ok(FB.includes('const maxW = floatMaxWidth({ view, area, margin: 4 });'));
    assert.ok(FB.includes('maxWidth: shown.maxW,'));
    const RV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ReviewPane.tsx'), 'utf8');
    assert.ok(RV.includes("const barMaxW = floatMaxWidth({ view, area: barArea, margin: 4 });"));
    assert.ok(RV.includes("maxWidth: barMaxW, flexWrap: 'wrap'"));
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
  test('开着的那条的框贴在这段高亮旁边（第 21 轮：框在 pv-open-layer 上、OpenBoxLayer 量位置，再按 placeQuoteFloat 摆）', () => {
    const marks = RV.slice(RV.indexOf('marksFor: (page) =>'), RV.indexOf('onSelect: setQuoteSel,'));
    assert.ok(!marks.includes('box:'));
    assert.ok(marks.includes('badge: quoteOpen === k ? undefined : quoteBadge(k),'));
    assert.ok(RV.includes('{openSel.dx ? directEditBox(openPage) : quoteBox(openSel.key, openPage)}'));
    /* 摆法在共用的 FloatBox 里（页面视图、修订视图都用它，第 14 轮）：页面视图把比例坐标换成像素交给它 */
    const FB = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/FloatBox.tsx'), 'utf8');
    assert.ok(FB.includes('const at = placeQuoteFloat({ rects, box: { w: Math.min(size.w, maxW), h: size.h }, area, view, gap: 6, margin: 4 });'));
    const OB = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/OpenBoxLayer.tsx'), 'utf8');
    assert.ok(OB.includes('<FloatBox rects={placed.rects} area={placed.area} containerSel=".pv-open-layer" frozen={composing}>'));
    assert.ok(!PV.includes('QuoteFloat'));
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
