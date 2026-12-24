/**
 * Word / PPT / PDF 预览：一页里具体改了哪几个字 —— `src/renderer/pdfTextDiff.ts`（纯）。
 *
 * 守的是：pdf.js 的文字项按行合并；两版按行比、改了的行再按字比，产出增 / 改 / 删的矩形（比例坐标）；
 * 取不到文字 / 文字项太多 → 退回页级（调用方照旧给页角标）。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { groupLines, diffPageText, toTextItems, changeAnchor, MAX_PAGE_ITEMS, type PdfTextItem } from '../src/renderer/pdfTextDiff.ts';

const PAGE = { width: 600, height: 800 };
/** 一行字：左上角 (x, y)，每个字 10 宽、12 高（一项里平分宽度） */
const item = (str: string, x: number, y: number): PdfTextItem => ({ str, x, y, w: Array.from(str).length * 10, h: 12 });
const page = (...lines: string[]) => lines.map((s, i) => item(s, 50, 100 + i * 30));

describe('文字项按行合并', () => {
  test('同一基线的几项拼成一行（按 x 排，中间有空隙补空格）；不同基线分行，从上到下', () => {
    const lines = groupLines([
      item('world', 120, 100),          // 同一行，排在后面
      item('Hello', 50, 101),           // 基线差 1 —— 还是同一行
      item('第二行', 50, 130),
    ]);
    assert.deepEqual(lines.map((l) => l.text), ['Hello world', '第二行']);
    assert.equal(lines[0].boxes.length, Array.from('Hello world').length, '每个字一个框（含补的空格）');
    assert.equal(lines[0].boxes[6].x, 120, 'w 的框从那一项的 x 开始');
  });

  test('紧挨着的两项不补空格', () => {
    const lines = groupLines([item('Fo', 50, 100), item('o', 70, 100)]);
    assert.equal(lines[0].text, 'Foo');
  });

  test('pdf.js 的文字项：transform 的 e/f 是基线起点，字号取 c、d 的长度；空串（换行标记）丢掉', () => {
    const items = toTextItems([
      { str: 'Hi', width: 20, height: 12, tx: [12, 0, 0, 12, 50, 112] },
      { str: '', width: 0, height: 0, tx: [12, 0, 0, 12, 0, 0] },
    ]);
    assert.deepEqual(items, [{ str: 'Hi', x: 50, y: 100, w: 20, h: 12 }]);
  });
});

describe('行 diff + 行内字符 diff → 矩形', () => {
  test('一页里改一句、加一段、删一行：3 处；改的那句只标改了的那几个字', () => {
    /* 删一行和加一段不挨着（挨着就合成一处修改了） */
    const b2 = page('第一段开头', '原来的句子要改', '中间一行', '要删掉的一行', '最后一行');
    const a2 = page('第一段开头', '原来的句子已改', '中间一行', '最后一行', '新加的一段');
    const d = diffPageText(b2, a2, PAGE);
    assert.equal(d.fallback, false);
    if (d.fallback) return;
    assert.equal(d.changes, 3);
    const kinds = d.marks.map((m) => m.kind).sort();
    assert.deepEqual(kinds, ['add', 'del', 'mod']);
    const mod = d.marks.find((m) => m.kind === 'mod')!;
    /* 「要改」→「已改」：只有「已」那一个字（第 6 个字，x = 50 + 5*10 = 100，宽 10） */
    assert.ok(Math.abs(mod.x * PAGE.width - 100) < 0.01, `x=${mod.x * PAGE.width}`);
    assert.ok(Math.abs(mod.w * PAGE.width - 10) < 0.01, `w=${mod.w * PAGE.width}`);
    assert.equal(mod.original, '要');
    const add = d.marks.find((m) => m.kind === 'add')!;
    assert.ok(Math.abs(add.y * PAGE.height - (100 + 4 * 30)) < 0.01, '新加的一段在第 5 行的位置');
    const del = d.marks.find((m) => m.kind === 'del')!;
    assert.equal(del.original, '要删掉的一行');
    assert.ok(del.y * PAGE.height >= 100 + 3 * 30 - 0.01, '删除线在原来那行该在的地方（「最后一行」上沿）');
  });

  test('同一行里两处改动各出一个框', () => {
    const d = diffPageText(page('alpha beta gamma'), page('alpha BETA gamma!'), PAGE);
    assert.equal(d.fallback, false);
    if (d.fallback) return;
    assert.equal(d.changes, 1, '同一行算一处');
    const mods = d.marks.filter((m) => m.kind === 'mod');
    assert.ok(mods.length >= 2, JSON.stringify(mods));
  });

  test('行里只删了几个字：那个位置留一道删除线，挂着删掉的字', () => {
    const d = diffPageText(page('保留这些字删掉这些'), page('保留这些字'), PAGE);
    assert.equal(d.fallback, false);
    if (d.fallback) return;
    const del = d.marks.find((m) => m.kind === 'del')!;
    assert.equal(del.original, '删掉这些');
    assert.ok(Math.abs(del.x * PAGE.width - (50 + 5 * 10)) < 0.01, '在这一行末尾');
  });

  test('矩形是比例坐标（0–1）—— 缩略图和放大视图叠上去都对得上', () => {
    const d = diffPageText(page('a'), page('a', 'b'), PAGE);
    assert.equal(d.fallback, false);
    if (d.fallback) return;
    for (const m of d.marks) for (const v of [m.x, m.y, m.w, m.h]) assert.ok(v >= 0 && v <= 1, String(v));
    assert.equal(changeAnchor(d.marks, 0)?.kind, 'add');
  });

  test('一样 → 0 处', () => {
    const d = diffPageText(page('x', 'y'), page('x', 'y'), PAGE);
    assert.deepEqual(d, { fallback: false, marks: [], changes: 0 });
  });
});

describe('退回页级', () => {
  test('取文字失败（null）→ fallback', () => {
    assert.deepEqual(diffPageText(null, page('a'), PAGE), { fallback: true, reason: 'error' });
  });

  test('两版都没有文字（扫描件 / 纯图片页）→ fallback', () => {
    assert.deepEqual(diffPageText([], [], PAGE), { fallback: true, reason: 'no-text' });
  });

  test('单页文字项超过 5000 → fallback（不逐字比）', () => {
    const many = Array.from({ length: MAX_PAGE_ITEMS + 1 }, (_, i) => item(`w${i}`, (i % 50) * 12, Math.floor(i / 50) * 14));
    assert.deepEqual(diffPageText(many, page('a'), PAGE), { fallback: true, reason: 'too-many-items' });
  });

  test('页数变化：新加的页没有旧版（调用方传 null）→ fallback，照旧页级标', () => {
    assert.equal(diffPageText(null, null, PAGE).fallback, true);
  });
});

describe('页对页、逐处列表', async () => {
  const { pagePairs, pdfChangeList } = await import('../src/renderer/previewChanges.ts');

  test('变了的页对上旧版同一页；中间插进来的页没有旧页（整页新加）', () => {
    assert.deepEqual(pagePairs(['a', 'b', 'c'], ['a', 'B', 'c']), [{ page: 2, old: 2 }]);
    assert.deepEqual(pagePairs(['a', 'b', 'c'], ['a', 'x', 'b', 'c']), [{ page: 2, old: null }]);
    assert.deepEqual(pagePairs(['a', 'b', 'c'], ['a', 'B', 'C2', 'c']), [{ page: 2, old: 2 }, { page: 3, old: null }]);
    assert.deepEqual(pagePairs(null, ['a']), [], '第一次打开没得比');
  });

  test('逐处列表：页内的每一处 + 退回页级的整页各算一处，按页排；顶部条写的页号', () => {
    const { list, pages } = pdfChangeList({ 3: 2, 1: 1 }, [5]);
    assert.deepEqual(list, [{ page: 1, change: 0 }, { page: 3, change: 0 }, { page: 3, change: 1 }, { page: 5, change: null }]);
    assert.deepEqual(pages, [1, 3, 5]);
  });
});

test('量过字形宽度的文字项按比例分宽度（窄字窄、宽字宽），不平分', () => {
  const items = toTextItems([{ str: 'iW', width: 30, height: 12, tx: [12, 0, 0, 12, 0, 112] }], () => [1, 2]);
  const [line] = groupLines(items);
  assert.deepEqual(line.boxes.map((b) => b.w), [10, 20]);
  assert.deepEqual(line.boxes.map((b) => b.x), [0, 10]);
});

describe('取字路径的性能保护（extractPageItems：getTextContent 之后、转换和测量之前）', async () => {
  const { extractPageItems, EXTRACT_BATCH } = await import('../src/renderer/pdfTextDiff.ts');
  const raw = (n: number) => Array.from({ length: n }, (_, i) => ({ str: `w${i}`, width: 20, height: 12, transform: [12, 0, 0, 12, (i % 40) * 14, 800 - Math.floor(i / 40) * 14], fontName: 'g_d0_f1' }));

  test('文字项超过 5000：直接退回页级 —— 一次坐标换算、一次量字形宽度都不做', async () => {
    let transforms = 0;
    let measures = 0;
    let pauses = 0;
    const res = await extractPageItems(raw(MAX_PAGE_ITEMS + 1), {
      transform: (m) => { transforms += 1; return m; },
      measure: () => { measures += 1; return null; },
      pause: async () => { pauses += 1; },
    });
    assert.deepEqual(res, { items: null, tooMany: true });
    assert.equal(transforms, 0);
    assert.equal(measures, 0);
    assert.equal(pauses, 0);
  });

  test('允许处理的页：每批之间让出主线程；量过的宽度用上；空串（换行标记）不转换', async () => {
    let pauses = 0;
    let measures = 0;
    const items = [...raw(EXTRACT_BATCH * 2 + 10), { str: '', width: 0, height: 0, transform: [0, 0, 0, 0, 0, 0] }];
    const res = await extractPageItems(items, {
      transform: (m) => [m[0], m[1], -m[2], -m[3], m[4], 820 - m[5]],
      measure: (_font, str) => { measures += 1; return Array.from(str).map(() => 1); },
      pause: async () => { pauses += 1; },
    });
    assert.equal(res.tooMany, undefined);
    assert.equal(res.items?.length, EXTRACT_BATCH * 2 + 10);
    assert.equal(pauses, 2, '三批，中间歇两次');
    assert.equal(measures, EXTRACT_BATCH * 2 + 10);
  });

  test('正好 5000 项还处理（上限是「超过」）', async () => {
    const res = await extractPageItems(raw(MAX_PAGE_ITEMS), { transform: (m) => m, measure: () => null, pause: async () => {} });
    assert.equal(res.items?.length, MAX_PAGE_ITEMS);
  });
});
