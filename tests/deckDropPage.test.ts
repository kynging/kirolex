import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * PPT / PDF 预览里「删掉这一页」的入口 ——「为什么 ppt 的编辑界面上面还显示了所有页面的删除按钮？
 * 这个不需要了」（2026-12-08）。
 *
 * 顶上那一排（`rv-review-pagerow`）和讲稿栏页头里的那个都拿掉，只留每页底下那一行里、紧挨 ＋ 右边的那个
 * （`pageToolRow`；放大图里也走它）。不在图上（`overlayFor`）、不在讲稿栏页头（`sideFor`）。
 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const PANE = read('src/renderer/components/ReviewPane.tsx');
const PDF = read('src/renderer/components/PdfView.tsx');
const CSS = read('src/renderer/styles/global.css');

const between = (src: string, from: string, to: string) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到 ${from}`);
  const b = src.indexOf(to, a);
  assert.ok(b > a, `找不到 ${to}`);
  return src.slice(a, b);
};

describe('删掉这一页：只在每页底下、＋ 的右边', () => {
  test('顶上那一排页码 + 删除按钮没了（组件和样式都没了）', () => {
    assert.ok(!PANE.includes('rv-review-pagerow'));
    assert.ok(!CSS.includes('rv-review-pagerow'));
  });

  test('dropPageBtn 只在 pageToolRow 的工具行里调用一次，位于 ＋ 后面', () => {
    const calls = PANE.match(/dropPageBtn\(/g) || [];
    assert.equal(calls.length, 1, `dropPageBtn( 被调用了 ${calls.length} 次`);
    const row = between(PANE, 'const pageToolRow', 'const noteToolRow');
    const tools = between(row, '<div className="rv-review-tools">', 'markChip(');
    const plus = tools.indexOf('>＋</button>');
    const drop = tools.indexOf('dropPageBtn(page)');
    assert.ok(plus > 0 && drop > plus, '✕ 要在 ＋ 后面、同一个 rv-review-tools 里');
    // 有 job 在跑的页不给（沿用原来的判定）
    assert.match(row, /const canDrop = !jobs\.some\(\(j\) => j\.line === page\);/);
    assert.ok(tools.includes('{canDrop && dropPageBtn(page)}'));
    // 已标删的页开着框时也留着「↩ 保留」
    assert.ok(row.includes('((!open && !adding) || (canDrop && dropped[page]))'));
  });

  test('不在讲稿栏页头、不在图上的标记里；PdfView 没有专门的角标接口', () => {
    const head = between(PANE, 'className="rv-page-head"', '</div>');
    assert.ok(!head.includes('dropPageBtn'));
    const overlay = between(PANE, 'overlayFor={(page) => {', '/>\n        </div>');
    assert.ok(!overlay.includes('dropPageBtn'));
    assert.ok(!PDF.includes('cornerFor'));
    assert.ok(!CSS.includes('rv-pdf-corner'));
  });

  test('按钮带 nopan nodrag、stopPropagation，标题写第几页，点击照旧标记', () => {
    const btn = between(PANE, 'const dropPageBtn', 'const pageToolRow');
    assert.ok(btn.includes('nopan nodrag'));
    assert.ok(btn.includes('e.stopPropagation()'));
    assert.ok(btn.includes("bumpMark(`drop:${page}`)"));
    assert.ok(btn.includes("'Delete page {page} (slide and notes together, submitted together when you click \"✓ Confirm\")'"));
    assert.ok(btn.includes('aria-label'));
    assert.ok(btn.includes("t('↩ Keep')"));
  });

  test('样式：✕ 和 💬 / ＋ 一样是 20×20 方块，只有「↩ 保留」按字撑宽', () => {
    assert.ok(CSS.includes('.rv-review .rv-page-tools .rt-block-drop'));
    assert.ok(!/\.rv-review \.rt-block-drop\.rv-drop-page \{[^}]*width: auto/.test(CSS));
    assert.match(CSS, /\.rv-review \.rt-block-drop\.rv-drop-page\.on \{[^}]*width: auto/);
  });
});
