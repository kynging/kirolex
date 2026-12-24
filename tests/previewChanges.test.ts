/**
 * 右侧预览「这次改了哪里」—— `src/renderer/previewChanges.ts`（纯）。
 *
 * 守的是：按行比出 增 / 删 / 改 / 移动，行号是新文件里的（预览据此定位、标颜色、逐处跳转）；
 * 大文件（>2MB 或 >20000 行）不比，只说「已更新」；deck 只能按页比（每页画出来的指纹）。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { diffForPreview, changeCount, changedPages, printAllPages, PrintBaseline, previewTooLarge, previewChangeDecision, splitShown, shouldAutoJump, stepIndex, DIFF_MAX_LINES } from '../src/renderer/previewChanges.ts';

const lines = (...xs: string[]) => xs.join('\n');

describe('行 diff', () => {
  test('一样 → 没有改动', () => {
    const d = diffForPreview('a\nb', 'a\nb');
    assert.equal(d.skipped, false);
    assert.deepEqual(d.hunks, []);
  });

  test('新增：新文件里占的行、kind = add', () => {
    const d = diffForPreview(lines('a', 'b', 'c'), lines('a', 'b', 'new1', 'new2', 'c'));
    assert.equal(d.hunks.length, 1);
    assert.deepEqual({ kind: d.hunks[0].kind, from: d.hunks[0].from, to: d.hunks[0].to }, { kind: 'add', from: 3, to: 4 });
  });

  test('删除：空区间，from 是原文该插回去的那一行，带着原文（红线点开看）', () => {
    const d = diffForPreview(lines('a', 'gone', 'b'), lines('a', 'b'));
    assert.equal(d.hunks.length, 1);
    const h = d.hunks[0];
    assert.equal(h.kind, 'del');
    assert.equal(h.from, 2);
    assert.equal(h.to, 1);
    assert.equal(h.original, 'gone');
  });

  test('修改：同一处有删有增 = mod，原文留着', () => {
    const d = diffForPreview(lines('a', 'old', 'c'), lines('a', 'NEW', 'c'));
    assert.equal(d.hunks.length, 1);
    assert.deepEqual({ kind: d.hunks[0].kind, from: d.hunks[0].from, to: d.hunks[0].to, original: d.hunks[0].original }, { kind: 'mod', from: 2, to: 2, original: 'old' });
  });

  test('移动：一段原样挪到别处 = 一处 move（新位置 + 原来在哪），不是一删一增两处', () => {
    const before = lines('# 标题', '第一段', '第二段', '第三段');
    const after = lines('# 标题', '第二段', '第三段', '第一段');
    const d = diffForPreview(before, after);
    assert.equal(d.hunks.length, 1, JSON.stringify(d.hunks));
    const h = d.hunks[0];
    assert.equal(h.kind, 'move');
    assert.equal(h.from, 4);
    assert.equal(h.to, 4);
    assert.equal(h.original, '第一段');
    assert.equal(h.movedFromAt, 2, '原来那一段在新文件里该在第 2 行之前');
    assert.equal(changeCount(d), 1);
  });

  test('空行挪了不算移动（太容易误配）', () => {
    const d = diffForPreview(lines('a', '', 'b', 'c'), lines('a', 'b', 'c', ''));
    assert.ok(d.hunks.every((h) => h.kind !== 'move'));
  });

  test('几处改动按新文件里的先后排好，数得出「本次改了 N 处」', () => {
    const before = lines('1', '2', '3', '4', '5', '6', '7', '8');
    const after = lines('1', 'two', '3', '4', '4.5', '5', '6', '8');
    const d = diffForPreview(before, after);
    assert.deepEqual(d.hunks.map((h) => h.kind), ['mod', 'add', 'del']);
    assert.deepEqual(d.hunks.map((h) => h.from), [2, 5, 8]);
    assert.equal(changeCount(d), 3);
  });

  test('CRLF 的文件照样按行比（行尾不算改动）', () => {
    const d = diffForPreview('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n');
    assert.equal(d.hunks.length, 1);
    assert.equal(d.hunks[0].from, 2);
    assert.equal(d.hunks[0].original, 'b');
  });
});

describe('大文件跳过 diff', () => {
  test('超过 20000 行：skipped，不给逐处改动', () => {
    const big = Array.from({ length: DIFF_MAX_LINES + 5 }, (_, i) => `line ${i}`).join('\n');
    const d = diffForPreview(big, big + '\nmore');
    assert.equal(d.skipped, true);
    assert.deepEqual(d.hunks, []);
  });

  test('超过 2MB：skipped', () => {
    const big = 'x'.repeat(2 * 1024 * 1024 + 10);
    const d = diffForPreview('small', big);
    assert.equal(d.skipped, true);
  });

  test('跳过时也快：两万多行不该做 LCS', () => {
    const a = Array.from({ length: 30000 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 30000 }, (_, i) => `b${i}`).join('\n');
    const t0 = Date.now();
    diffForPreview(a, b);
    assert.ok(Date.now() - t0 < 500);
  });
});

describe('deck 按页比', () => {
  test('哪几页的指纹变了；中间插一页不会把后面全标成改了', () => {
    assert.deepEqual(changedPages(['a', 'b', 'c'], ['a', 'B', 'c']), { changed: [2], removed: 0 });
    assert.deepEqual(changedPages(['a', 'b', 'c'], ['a', 'x', 'b', 'c']), { changed: [2], removed: 0 });
    assert.deepEqual(changedPages(['a', 'b', 'c'], ['a', 'c']), { changed: [], removed: 1 });
    assert.deepEqual(changedPages(null, ['a']), { changed: [], removed: 0 }, '第一次打开没得比');
  });
});

describe('自动跳到第一处改动', () => {
  test('用户正在滚 / 选中文字 / 写字时不跳', () => {
    const now = 10_000;
    assert.equal(shouldAutoJump({ now, lastUserInputAt: 0, hasSelection: false, editing: false }), true);
    assert.equal(shouldAutoJump({ now, lastUserInputAt: now - 300, hasSelection: false, editing: false }), false);
    assert.equal(shouldAutoJump({ now, lastUserInputAt: 0, hasSelection: true, editing: false }), false);
    assert.equal(shouldAutoJump({ now, lastUserInputAt: 0, hasSelection: false, editing: true }), false);
  });

  test('↑ ↓ 逐处跳转，到头绕回来', () => {
    assert.equal(stepIndex(-1, 3, 1), 0);
    assert.equal(stepIndex(2, 3, 1), 0);
    assert.equal(stepIndex(0, 3, -1), 2);
    assert.equal(stepIndex(0, 0, 1), -1);
  });
});

describe('deck 长文档：每一页都比（分批在后台算，不截断）', () => {
  test('400 页的文档：400 页都算到，每 20 页歇一下', async () => {
    let pauses = 0;
    const got = await printAllPages(400, async (p) => `p${p}`, { batch: 20, pause: async () => { pauses += 1; }, stop: () => false });
    assert.equal(got?.length, 400);
    assert.equal(got?.[399], 'p400');
    assert.equal(pauses, 19);
  });

  test('第 301 页以后改了也标得出来（页号条里有、角标靠它）', async () => {
    const before = await printAllPages(400, async (p) => `p${p}`, { batch: 50, pause: async () => {}, stop: () => false });
    const after = await printAllPages(400, async (p) => (p === 320 || p === 399 ? `p${p}-changed` : `p${p}`), { batch: 50, pause: async () => {}, stop: () => false });
    assert.deepEqual(changedPages(before, after!), { changed: [320, 399], removed: 0 });
  });

  test('换了文档就放弃（给 null，不和半截指纹比）', async () => {
    let n = 0;
    const got = await printAllPages(100, async (p) => { n = p; return `p${p}`; }, { batch: 10, pause: async () => {}, stop: () => n >= 30 });
    assert.equal(got, null);
  });
});

describe('deck 指纹基准：算的期间又更新了一次', () => {
  test('第一份算到一半被第二次更新顶掉：第二份照样和原来那份完整基准比，两次改动的页都标出来', () => {
    const b = new PrintBaseline();
    const open = b.start();
    assert.equal(b.finish(open, ['a', 'b', 'c', 'd']), null, '第一次打开没得比');
    const first = b.start();          // 第一次更新：第 2 页变了，指纹还没算完……
    const second = b.start();         // ……第二次更新又到了，第 4 页也变了
    assert.equal(b.finish(first, ['a', 'B', 'c', 'd']), null, '被顶掉的那份作废');
    assert.deepEqual(b.finish(second, ['a', 'B', 'c', 'D']), { changed: [2, 4], removed: 0 });
  });

  test('作废的那份不会变成基准', () => {
    const b = new PrintBaseline();
    b.finish(b.start(), ['a', 'b']);
    const stale = b.start();
    const fresh = b.start();
    b.finish(stale, ['x', 'y']);
    assert.deepEqual(b.finish(fresh, ['a', 'b']), { changed: [], removed: 0 });
  });
});

describe('大文件按整份文件算（预览只读了前 512KB）', () => {
  test('截断了、或者原文件超过 2MB → 不逐处标', () => {
    assert.equal(previewTooLarge({ size: 100, truncated: false }), false);
    assert.equal(previewTooLarge({ size: 600 * 1024, truncated: true }), true, '截断的正文不能拿来 diff');
    assert.equal(previewTooLarge({ size: 3 * 1024 * 1024 }), true);
    assert.equal(previewTooLarge({}), false);
  });

  test('只改了 512KB 之后的部分：预览正文一模一样，但文件变了（大小 / 修改时间）→ 照样说「已更新」，不 diff', () => {
    const prev = { variant: 'plain', text: 'first 512KB…', stamp: '3000000|1' };
    assert.equal(previewChangeDecision(prev, { variant: 'plain', text: 'first 512KB…', stamp: '3000020|2', large: true, fresh: true }), 'skipped');
    assert.equal(previewChangeDecision(prev, { variant: 'plain', text: 'first 512KB…', stamp: '3000000|1', large: true, fresh: true }), 'none', '⟳ 刷新但文件没变：不说');
    assert.equal(previewChangeDecision(prev, { variant: 'plain', text: 'changed head', stamp: '3000020|2', large: true, fresh: true }), 'skipped', '大文件就算正文变了也不 diff');
    assert.equal(previewChangeDecision(prev, { variant: 'plain', text: 'x', stamp: '9|9', large: true, fresh: false }), 'clear', '不是刚从盘上读进来的不算这次改动');
  });

  test('小文件照旧：正文变了且刚读进来 → diff；第一次看到 / 换了视图 → 不比', () => {
    const prev = { variant: 'md', text: 'a', stamp: '1|1' };
    assert.equal(previewChangeDecision(prev, { variant: 'md', text: 'b', stamp: '1|2', large: false, fresh: true }), 'diff');
    assert.equal(previewChangeDecision(prev, { variant: 'md', text: 'a', stamp: '1|2', large: false, fresh: true }), 'none');
    assert.equal(previewChangeDecision(undefined, { variant: 'md', text: 'b', large: false, fresh: true }), 'none');
    assert.equal(previewChangeDecision(prev, { variant: 'plain', text: 'b', large: false, fresh: true }), 'none');
  });
});

describe('512KB～2MB 的文件：预览只显示前 512KB，但按整份正文比', () => {
  const big = (n: number, mark: (i: number) => string = (i) => `line ${i}`) =>
    Array.from({ length: n }, (_, i) => mark(i + 1)).join('\n');

  test('有整份正文就不算大文件（照常逐处标）；没有整份、或者超过 2MB 才只说「已更新」', () => {
    assert.equal(previewTooLarge({ size: 600 * 1024, truncated: true, fullText: 'x' }), false);
    assert.equal(previewTooLarge({ size: 600 * 1024, truncated: true, fullText: null }), true);
    assert.equal(previewTooLarge({ size: 3 * 1024 * 1024, truncated: true, fullText: 'x' }), true);
  });

  test('600KB、1000 行的 Markdown：只改开头 → 那一处在显示出来的部分里，能标、能跳', () => {
    const before = big(1000, (i) => `${'正文'.repeat(150)} ${i}`);        // ~600KB
    assert.ok(before.length > 512 * 1024 / 3 && before.split('\n').length === 1000);
    const after = before.replace('正文正文', '改过的开头');
    const shown = after.slice(0, 1000);                                  // 预览显示的那一截
    const d = diffForPreview(before, after);
    assert.equal(d.skipped, false);
    const { visible, beyond } = splitShown(d.hunks, shown);
    assert.equal(visible.length, 1);
    assert.equal(visible[0].from, 1);
    assert.equal(beyond, 0);
  });

  test('只改了截断之后的部分：预览正文一模一样，但按整份比出了改动 —— 数在「截断之后」，不漏', () => {
    const before = big(1000);
    const after = before.replace('line 990', 'line 990 changed');
    const shown = before.split('\n').slice(0, 300).join('\n');           // 预览只显示到第 300 行
    const d = diffForPreview(before, after);
    const { visible, beyond } = splitShown(d.hunks, shown);
    assert.equal(visible.length, 0);
    assert.equal(beyond, 1);
    assert.equal(changeCount(d), 1);
  });

  test('前后都改了：前面的能标，后面的数出来', () => {
    const before = big(1000);
    const after = before.replace('line 5\n', 'line 5 edited\n').replace('line 800', 'line 800 edited');
    const { visible, beyond } = splitShown(diffForPreview(before, after).hunks, before.split('\n').slice(0, 300).join('\n'));
    assert.deepEqual(visible.map((h) => h.from), [5]);
    assert.equal(beyond, 1);
  });
});

describe('逐处跳转：放大视图开着时在放大视图里定位', async () => {
  const { zoomJumpPlan, centerScroll, isInView } = await import('../src/renderer/previewChanges.ts');

  test('没开放大视图 → 在页列表里滚；开着 → 放大视图切到那一页、滚到那一处（不在当前页就翻过去）', () => {
    assert.deepEqual(zoomJumpPlan(null, { page: 3, change: 1 }), { mode: 'list' });
    assert.deepEqual(zoomJumpPlan(3, { page: 3, change: 1 }), { mode: 'zoom', page: 3, key: '3:1', switchPage: false });
    assert.deepEqual(zoomJumpPlan(2, { page: 3, change: 0 }), { mode: 'zoom', page: 3, key: '3:0', switchPage: true });
    assert.deepEqual(zoomJumpPlan(2, { page: 5, change: null }), { mode: 'zoom', page: 5, key: null, switchPage: true }, '退回页级的整页：翻过去、滚到页顶');
  });

  test('滚到可见区域中间：纵向居中；页比容器宽（放大之后）横向也居中', () => {
    const host = { top: 100, left: 0, height: 600, width: 700 };
    /* 标记在内容里 y = 1500（相对容器顶 1400 + 已滚 0）、x = 900 */
    const el = { top: 1500, left: 900, height: 20, width: 40 };
    const to = centerScroll(host, el, { top: 0, left: 0, clientHeight: 600, clientWidth: 700 });
    assert.equal(to.top, 1400 - 300 + 10);
    assert.equal(to.left, 900 - 350 + 20);
    assert.deepEqual(centerScroll(host, { top: 120, left: 10, height: 10, width: 10 }, { top: 0, left: 0, clientHeight: 600, clientWidth: 700 }), { top: 0, left: 0 }, '不滚成负的');
  });

  test('已经整块看得见 → 自动跳不动', () => {
    const host = { top: 0, left: 0, height: 600, width: 700 };
    assert.equal(isInView(host, { top: 100, left: 100, height: 20, width: 40 }), true);
    assert.equal(isInView(host, { top: 590, left: 100, height: 20, width: 40 }), false);
    assert.equal(isInView(host, { top: 100, left: 690, height: 20, width: 40 }), false, '横向滚出去了也算看不见');
  });
});
