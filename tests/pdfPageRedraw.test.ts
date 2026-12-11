import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { pdfPageNeedsDraw } from '../src/renderer/pdfPageDraw.ts';

/**
 * PPT/PDF 预览：文件改过之后总览页不重画（2026-12-11，Mac）。
 *
 * `PdfPage` 原来只记「按多宽画过」（`drawnAt.current === width` 就 return），换了 doc 不清零 ——
 * 文件一改、`PdfView` 换上新 doc，宽度没变，于是每页都短路，canvas 上留着旧那份。
 * 放大图没有这个短路，切会话再切回来是重新挂载，所以那两处是新的。
 */
describe('pdfPageNeedsDraw：画没画过要按「哪个 doc + 多宽」算', () => {
  const a = { name: 'old' };
  const b = { name: 'new' };

  test('还没画过 → 画', () => {
    assert.equal(pdfPageNeedsDraw(null, a, 600), true);
  });
  test('同 doc 同宽度 → 不画', () => {
    assert.equal(pdfPageNeedsDraw({ doc: a, width: 600 }, a, 600), false);
  });
  test('新 doc 同宽度 → 画', () => {
    assert.equal(pdfPageNeedsDraw({ doc: a, width: 600 }, b, 600), true);
  });
  test('同 doc 宽度变了 → 画', () => {
    assert.equal(pdfPageNeedsDraw({ doc: a, width: 600 }, a, 720), true);
  });
  test('宽度还没量出来（0）或没有 doc → 不画', () => {
    assert.equal(pdfPageNeedsDraw(null, a, 0), false);
    assert.equal(pdfPageNeedsDraw(null, null, 600), false);
  });
});

describe('PdfPage 源码：画页 effect 不再只按宽度短路', () => {
  const PDF = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/PdfView.tsx'), 'utf8');
  const start = PDF.indexOf('const PdfPage');
  /* 组件自己的 JSX 那句 return —— 不能只找 'return ('，cleanup 里的 `return () =>` 也长这样 */
  const end = PDF.indexOf('\n  return (\n', start);
  assert.ok(start >= 0 && end > start, '找不到 PdfPage');
  const body = PDF.slice(start, end);

  test('没有 `drawnAt.current === width` 这种只看宽度的短路', () => {
    assert.doesNotMatch(body, /drawnAt\.current\s*===\s*width/);
    assert.match(body, /pdfPageNeedsDraw\(\s*drawnAt\.current\s*,\s*doc\s*,\s*width\s*\)/);
  });
  test('画完记下 doc 和宽度', () => {
    assert.match(body, /drawnAt\.current\s*=\s*\{\s*doc\s*,\s*width\s*\}/);
  });
  test('先画到离屏 canvas，画完才换上去 —— 重画期间旧画面不闪白', () => {
    assert.match(body, /document\.createElement\('canvas'\)/);
    assert.match(body, /drawImage\(/);
  });
  test('cleanup 仍然取消正在画的任务，旧 doc 的结果不会晚到盖住新的', () => {
    assert.match(body, /task\?\.cancel\?\.\(\)/);
  });
});
