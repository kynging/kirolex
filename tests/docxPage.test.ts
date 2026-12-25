/**
 * Word 修订视图按 docx 的真实页面排版（第 17 轮：「拉宽的话每一行上显示的字也很多，应该和原本 Word 的实际效果保持一致」）。
 *
 * 守的是：页宽是 docx 的物理页宽（A4 = 595.3pt），预览栏宽度只改整体缩放（适合宽度系数 × 预览栏缩放比，`docxScale` 一处算），
 * 断行（每段几行）不跟着预览栏宽度变；docx-preview 按真实页面渲染（ignoreWidth: false、breakPages: true）；
 * 字体本机没有时补近似字体；样式表里不再有把 section 宽度 / 边距清零的规则；修订线在纸张左边距里。
 *
 * 组件那几条：esbuild 打包真的 RevisionFlow.tsx（docx-preview 换成一个按 docx-preview 的输出结构写 HTML 的替身），在 happy-dom 里渲染；
 * happy-dom 不排版，给一个布局替身：预览栏宽度可调，页的布局宽度 = section 上写的物理宽度，一段几行 = 字宽总和 ÷ 版心宽度。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  DOCX_GUTTER, PT_PX, cssLengthPx, cssWithFontFallbacks, docxBarLeft, docxFitScale, docxPageWidthPx, docxScale, withFontFallbacks,
} from '../src/renderer/docxPage.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const A4 = 595.3 * PT_PX;

describe('页宽 / 缩放（纯函数）', () => {
  test('CSS 长度：pt / px / in / cm / mm；认不出 = null', () => {
    assert.ok(Math.abs(cssLengthPx('595.3pt')! - 793.73) < 0.01);
    assert.equal(cssLengthPx('90pt'), 120);
    assert.equal(cssLengthPx('12px'), 12);
    assert.equal(cssLengthPx('1in'), 96);
    assert.ok(Math.abs(cssLengthPx('2.54cm')! - 96) < 1e-9);
    assert.equal(cssLengthPx('auto'), null);
    assert.equal(cssLengthPx(''), null);
  });

  test('页宽：各页里最宽的那页，按 section 上写的物理宽度；没写再用量出来的', () => {
    assert.ok(Math.abs(docxPageWidthPx([{ styleWidth: '595.3pt' }, { styleWidth: '841.9pt' }]) - 841.9 * PT_PX) < 0.01, '横向那一节更宽');
    assert.equal(docxPageWidthPx([{ styleWidth: '', offsetWidth: 700 }]), 700);
    assert.equal(docxPageWidthPx([]), 0);
  });

  test('A4、预览栏 360px / 900px：页宽一样，只是缩放系数不同（一页正好放满预览栏）', () => {
    const s360 = docxScale(360, A4, 1);
    const s900 = docxScale(900, A4, 1);
    assert.ok(Math.abs(A4 * s360 - (360 - 2 * DOCX_GUTTER)) < 1e-6);
    assert.ok(Math.abs(A4 * s900 - (900 - 2 * DOCX_GUTTER)) < 1e-6);
    assert.ok(s900 > s360);
    assert.ok(Math.abs(s900 / s360 - (900 - 2 * DOCX_GUTTER) / (360 - 2 * DOCX_GUTTER)) < 1e-9, '拉宽 = 整页按比例变大');
  });

  test('最终比例 = 适合宽度系数 × 预览栏缩放比（只有这一处算）；量不到页宽 / 栏宽时 = 缩放比本身', () => {
    assert.equal(docxScale(900, A4, 1.5), docxFitScale(900, A4) * 1.5);
    assert.equal(docxScale(900, A4, 0.5), docxFitScale(900, A4) * 0.5);
    assert.equal(docxScale(0, A4, 1.25), 1.25);
    assert.equal(docxScale(900, 0, 2), 2);
    assert.equal(docxScale(900, A4, NaN), docxFitScale(900, A4));
  });

  test('修订线在纸张左边距里：页左边 + 左边距（缩放后）的一半，至少离纸边 4px', () => {
    assert.equal(docxBarLeft(10, 120, 0.5), 10 + 30);
    assert.equal(docxBarLeft(10, 120, 1), 10 + 60);
    assert.ok(docxBarLeft(10, 120, 1) < 10 + 120, '在左边距之内');
    assert.equal(docxBarLeft(0, 0, 1), 4);
  });
});

describe('字体回退', () => {
  test('宋体 → SimSun / Songti SC；微软雅黑 → PingFang SC / Microsoft YaHei；等线 → PingFang SC / DengXian；Calibri / Arial 按系统近似', () => {
    assert.match(withFontFallbacks('宋体'), /^宋体, 'SimSun', 'Songti SC', 'STSong', serif$/);
    assert.match(withFontFallbacks("'Microsoft YaHei'"), /'PingFang SC'/);
    assert.match(withFontFallbacks('微软雅黑'), /'Microsoft YaHei', 'PingFang SC'/);
    assert.match(withFontFallbacks('等线'), /'DengXian', 'PingFang SC'/);
    assert.match(withFontFallbacks('Calibri'), /'Carlito', 'Helvetica Neue', 'Arial', sans-serif$/);
    assert.match(withFontFallbacks('Arial'), /'Helvetica'/);
    /* 原来的在最前面；已有的不重复；不认识的、带 var() 的不动 */
    assert.match(withFontFallbacks('SimSun, 宋体'), /^SimSun, 宋体, 'Songti SC'/);
    assert.equal(withFontFallbacks('Wingdings'), 'Wingdings');
    assert.equal(withFontFallbacks('var(--docx-minorHAnsi-font)'), 'var(--docx-minorHAnsi-font)');
  });

  test('样式表里的 font-family 和主题字体变量都补上', () => {
    const css = cssWithFontFallbacks('.kx-docx { --docx-minorHAnsi-font: Calibri; } p.a { font-family: 宋体; color: red }');
    assert.match(css, /--docx-minorHAnsi-font: Calibri, 'Carlito'/);
    assert.match(css, /font-family: 宋体, 'SimSun', 'Songti SC', 'STSong', serif; color: red/);
  });
});

describe('源码', () => {
  const FLOWV = read('src', 'renderer', 'components', 'RevisionFlow.tsx');
  const CSS = read('src', 'renderer', 'styles', 'global.css');
  test('renderAsync 按真实页面：ignoreWidth / ignoreHeight 为 false、breakPages / inWrapper 为 true；渲染完补字体回退', () => {
    const at = FLOWV.indexOf('await renderAsync(');
    const opts = FLOWV.slice(at, FLOWV.indexOf('});', at));
    assert.match(opts, /ignoreWidth: false/);
    assert.match(opts, /ignoreHeight: false/);
    assert.match(opts, /breakPages: true/);
    assert.match(opts, /inWrapper: true/);
    assert.doesNotMatch(opts, /ignoreWidth: true|breakPages: false/);
    assert.match(FLOWV, /applyFontFallbacks\(stage\);\n\s*if \(live\) setHtml\(stage\.innerHTML\);/);
    /* 整体缩放只走 docxScale（适合宽度 × 预览栏缩放比） */
    assert.match(FLOWV, /const scale = docxScale\(availW, pageW, zoomZ\);/);
    assert.match(FLOWV, /style=\{\{ zoom: scale \}\}/);
  });

  test('样式表：不再把 section.kx-docx 的宽度 / 边距清零；每页一张白纸（阴影、页间留白）', () => {
    assert.doesNotMatch(CSS, /section\.kx-docx[^{]*\{[^}]*width:\s*auto/);
    assert.doesNotMatch(CSS, /section\.kx-docx[^{]*\{[^}]*padding:\s*0/);
    assert.match(CSS, /\.kx-docx-host \.kx-docx-wrapper > section\.kx-docx \{\n\s*flex: none; background: white; margin: 0 0 12px; border: 0; border-radius: 0; box-shadow: 0 1px 4px rgba\(0, 0, 0, \.25\);/);
  });
});

describe('组件：RevisionFlowView 在两个预览栏宽度下', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docx-page-'));
  const entry = path.join(dir, 'entry.tsx');
  const abs = (p: string) => path.join(ROOT, p).replace(/\\/g, '/');
  /* docx-preview 的替身：按它真实的输出结构写（wrapper > section，section 上写页宽 / 页高 / 页边距），记下收到的参数 */
  const stub = path.join(dir, 'docx-stub.mjs');
  fs.writeFileSync(stub, `export async function renderAsync(_b, body, style, opts) {
    globalThis.__docxOpts = opts;
    style.insertAdjacentHTML('beforeend', '<style>.kx-docx { --docx-minorHAnsi-font: Calibri; } .kx-docx p { font-family: 宋体; }</style>');
    body.insertAdjacentHTML('beforeend', '<div class="kx-docx-wrapper"><section class="kx-docx" style="padding: 72pt 90pt; width: 595.3pt; min-height: 841.9pt;"><article>'
      + '<p><span style="font-family: 宋体">' + '没有修订的一段话，'.repeat(12) + '</span></p>'
      + '<p><span style="font-family: 微软雅黑">负责人：SRE 团队牵头，业务方配合验证。</span></p>'
      + '</article></section></div>');
  }`);
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { RevisionFlowView } from '${abs('src/renderer/components/RevisionFlow.tsx')}';`,
    `import { PreviewZoomContext } from '${abs('src/renderer/previewZoomContext.ts')}';`,
    `import { LangProvider } from '${abs('src/renderer/hooks/useLang.tsx')}';`,
    `import { diffRevisions, attributeChanges } from '${abs('src/renderer/revisionModel.ts')}';`,
    'export { React, createRoot, RevisionFlowView, PreviewZoomContext, LangProvider, diffRevisions, attributeChanges };',
    'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(ROOT, 'node_modules')], alias: { 'docx-preview': stub },
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });
  const win = new Window({ url: 'file:///app/index.html' });
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Text', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'NodeFilter', 'Range']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  if (!g.ResizeObserver) g.ResizeObserver = class { observe() {} disconnect() {} };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { React, createRoot, act, RevisionFlowView, PreviewZoomContext, LangProvider, diffRevisions, attributeChanges } = createRequire(import.meta.url)(out);

  /* 布局替身：预览栏给修订视图多宽（avail）；页的布局宽度 = section 上写的物理宽度（不跟预览栏变） */
  let avail = 360;
  const P = (win as any).HTMLElement.prototype;
  Object.defineProperty(P, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('rev-flow-wrap') ? avail : 0; } });
  Object.defineProperty(P, 'offsetWidth', { configurable: true, get(this: HTMLElement) { return this.tagName === 'SECTION' ? (cssLengthPx(this.style.width) ?? 0) : 0; } });
  /** 一段几行：每个字 16px（12pt），版心宽 = 页的布局宽度 − 左右页边距 */
  const lineCount = (p: Element) => {
    const sec = p.closest('section') as HTMLElement;
    const textW = sec.offsetWidth - 2 * (cssLengthPx(sec.style.paddingLeft) ?? 0);
    return Math.ceil((Array.from(p.textContent || '').length * 16) / textW);
  };

  const base = { lines: ['没有修订的一段话，'.repeat(12), '负责人：SRE 团队牵头。'] };
  const cur = { lines: ['没有修订的一段话，'.repeat(12), '负责人：SRE 团队牵头，业务方配合验证。'] };
  const all = diffRevisions(base, cur);
  const { items } = attributeChanges(attributeChanges([], all, { seq: 1, at: 1, source: { origin: 'kirolex', sessionId: 's1' } }).stored, all, null, 1);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const settle = async () => { for (let i = 0; i < 8; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };
  const mount = async (w: number, z: number) => {
    avail = w;
    const root = createRoot(host);
    await act(async () => {
      root.render(React.createElement(LangProvider, { lang: 'zh' }, React.createElement(PreviewZoomContext.Provider, { value: { z, draw: z } },
        React.createElement(RevisionFlowView, { load: async () => new Uint8Array([1]), reloadKey: 1, items, cur, display: 'all', actions: null, onBar: () => {}, onUnavailable: () => {} }))));
    });
    await settle();
    const box = host.querySelector('.kx-docx-host') as HTMLElement;
    const sec = box.querySelector('section.kx-docx') as HTMLElement;
    const plain = box.querySelector('section.kx-docx p') as HTMLElement;
    const r = { zoom: Number(box.style.zoom), width: sec.style.width, layoutW: sec.offsetWidth, lines: lineCount(plain), box, sec };
    return { ...r, unmount: () => act(async () => { root.unmount(); }) };
  };

  test('docx-preview 收到的参数：按真实页面（页宽 / 页高 / 分页 / wrapper）', async () => {
    const m = await mount(360, 1);
    const o = (globalThis as any).__docxOpts;
    assert.equal(o.ignoreWidth, false);
    assert.equal(o.ignoreHeight, false);
    assert.equal(o.breakPages, true);
    assert.equal(o.inWrapper, true);
    assert.ok(m.box.querySelector('.kx-docx-wrapper > section.kx-docx'), '每页一个 section，包在 wrapper 里');
    assert.ok(m.box.querySelector('ins.rev-ins'), '修订照旧插在文字流里');
    await m.unmount();
  });

  test('A4、预览栏 360px 和 900px：section 的布局宽度一样（595.3pt），只改缩放系数；没有修订的那段行数一样', async () => {
    const a = await mount(360, 1);
    const sa = { zoom: a.zoom, width: a.width, layoutW: a.layoutW, lines: a.lines };
    await a.unmount();
    const b = await mount(900, 1);
    const sb = { zoom: b.zoom, width: b.width, layoutW: b.layoutW, lines: b.lines };
    await b.unmount();
    assert.equal(sa.width, '595.3pt');
    assert.equal(sb.width, '595.3pt');
    assert.equal(sa.layoutW, sb.layoutW, '页的布局宽度不跟预览栏变');
    assert.equal(sa.lines, sb.lines, '断行不变');
    assert.ok(sa.lines > 1);
    assert.ok(Math.abs(sa.zoom - docxScale(360, A4, 1)) < 1e-6, '360px：缩放 = 适合宽度系数');
    assert.ok(Math.abs(sb.zoom - docxScale(900, A4, 1)) < 1e-6, '900px：缩放 = 适合宽度系数');
    assert.ok(sb.zoom > sa.zoom, '拉宽 = 整页按比例变大');
  });

  test('预览栏缩放比乘在适合宽度上（同一个比例，不是两套）', async () => {
    const m = await mount(900, 1.5);
    assert.ok(Math.abs(m.zoom - docxFitScale(900, A4) * 1.5) < 1e-6);
    await m.unmount();
  });

  test('字体：渲染出来的 HTML 里补上了近似字体（行内 style 和 <style> 里的主题字体）', async () => {
    const m = await mount(900, 1);
    const spans = Array.from(m.box.querySelectorAll('span[style]')) as HTMLElement[];
    assert.ok(spans.some((s) => /Songti SC/.test(s.style.fontFamily)), '宋体 → Songti SC');
    assert.ok(spans.some((s) => /PingFang SC/.test(s.style.fontFamily)), '微软雅黑 → PingFang SC');
    const css = Array.from(m.box.querySelectorAll('style')).map((s) => s.textContent).join('\n');
    assert.match(css, /--docx-minorHAnsi-font: Calibri, 'Carlito'/);
    await m.unmount();
  });

  test('收尾', async () => {
    win.close();
    await esbuild.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });
});
