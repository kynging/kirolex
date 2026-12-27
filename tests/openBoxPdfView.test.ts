import assert from 'node:assert/strict';
import { describe, test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * 第 21 轮（审查意见）：前一条修改让 Word 从两页缩成一页，而用户正在第二页底下写页级意见 —— 那一行不能被卸掉。
 * **真的 PdfView**（esbuild 打包、happy-dom 里渲染），pdf.js 换成一个假的（按字节给几页文字）：
 * `keepPage` 那一页没了也留着那一行，页底下正在写的 textarea 还是同一个 DOM 节点、字不变，页的位置换成一行说明；
 * 不给 `keepPage`（以前的样子）那一行就跟着页一起没了 —— 证明这条测试真的测到了这件事。
 */
const abs = (p: string) => path.join(process.cwd(), p).replace(/\\/g, '/');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-box-pv-'));

const FAKE_PDFJS = `
const fake = globalThis.__pdf;
export const GlobalWorkerOptions = {};
export const Util = { transform: (a) => a };
const pageOf = (text, size) => ({
  getViewport: ({ scale }) => ({ width: size[0] * scale, height: size[1] * scale, transform: [1, 0, 0, 1, 0, 0] }),
  getTextContent: async () => ({ items: [{ str: text, hasEOL: false }] }),
  render: () => ({ promise: Promise.resolve(), cancel() {} }),
});
export function getDocument({ data }) {
  const key = new TextDecoder().decode(data);
  const pages = fake.versions[key];
  const size = (fake.sizes && fake.sizes[key]) || [600, 800];
  const doc = { numPages: pages.length, getPage: async (n) => pageOf(pages[n - 1], size), destroy() {} };
  /* fake.hold：解析先压着（PdfView 在等 getDocument().promise），测试调 fake.release() 才给结果 */
  if (fake.hold) return { promise: new Promise((resolve) => { fake.release = () => resolve(doc); }), destroy() {} };
  return { promise: Promise.resolve(doc), destroy() {} };
}
export class TextLayer {
  constructor(o) { this.o = o; }
  async render() { const s = document.createElement('span'); s.textContent = this.o.textContentSource.items.map((i) => i.str).join(''); this.o.container.append(s); }
  cancel() {}
}
`;

describe('真 PdfView：文档变短、正在写的那一页没了 —— 那一行留着，框还是同一个节点', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  fs.writeFileSync(path.join(dir, 'fakePdfjs.mjs'), FAKE_PDFJS);
  const entry = path.join(dir, 'entry.tsx');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { PdfView } from '${abs('src/renderer/components/PdfView.tsx')}';`,
    `import { LangProvider } from '${abs('src/renderer/hooks/useLang.tsx')}';`,
    'export { React, createRoot, PdfView, LangProvider };',
    'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{
      name: 'fake-pdfjs',
      setup(b) {
        b.onResolve({ filter: /\?url$/ }, () => ({ path: 'url-stub', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default "";', loader: 'js' }));
        b.onResolve({ filter: /^pdfjs-dist$/ }, () => ({ path: path.join(dir, 'fakePdfjs.mjs') }));
      },
    }],
  });

  const win = new Window({ url: 'file:///app/index.html' });
  (win as any).kiroUiState = { initial: {}, set: () => {} };
  (globalThis as any).__pdf = {
    versions: { 'pdf-v1': ['第一页的文字。', '第二页的文字。'], 'pdf-v2': ['改完之后只剩一页了。'], 'pdf-v3': ['第一页换成横版了。'] },
    /* v3：页面大小也变了（横版，页高只有原来的一半） */
    sizes: { 'pdf-v3': [600, 400] },
  };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'HTMLCanvasElement', 'Element', 'Node', 'Text', 'Event', 'MouseEvent', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'matchMedia', 'NodeFilter', 'getSelection']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  g.ResizeObserver = class { observe() {} disconnect() {} };
  /* 每一页都「进了视口」（文字层、画页都照常走） */
  g.IntersectionObserver = (win as any).IntersectionObserver = class { cb: any; constructor(cb: any) { this.cb = cb; } observe(el: any) { this.cb([{ isIntersecting: true, target: el }]); } disconnect() {} };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const mod = createRequire(import.meta.url)(out);
  const { React, createRoot, act, PdfView, LangProvider } = mod;
  const doc = win.document;
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  after(async () => {
    try { await act(async () => { root.unmount(); }); } catch {}
    win.close();
    await esbuild.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });
  const settle = async (n = 8) => { for (let i = 0; i < n; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
  const bytes1 = new TextEncoder().encode('pdf-v1');
  const bytes2 = new TextEncoder().encode('pdf-v2');
  /* 第二页底下正在写的页级意见框（ReviewPane 的 pageToolRow 在这个位置放 liveBox） */
  const belowFor = (p: number) => (p === 2 ? React.createElement('textarea', { className: 'page2-box', defaultValue: '' }) : null);
  const render = (bytes: Uint8Array, keepPage?: number) => root.render(React.createElement(LangProvider, { lang: 'zh' },
    React.createElement(PdfView, { bytes, belowFor, keepPage })));
  const box = () => doc.querySelector('.page2-box') as any;

  test('两页的时候第二页底下有框；用户写了一半', async () => {
    await act(async () => { render(bytes1, 2); });
    await settle();
    assert.equal(doc.querySelectorAll('.rv-pdf-row:not(.rv-pdf-probe)').length, 2);
    const ta = box();
    assert.ok(ta, '第二页底下的框没出来');
    ta.__kxTag = 'mine';
    ta.value = '这一页的版式要改成两栏';
  });

  test('文档缩成一页：那一行留着（同一个 DOM 节点、字不变），页的位置换成「这一页已经没有了」', async () => {
    const before = box();
    await act(async () => { render(bytes2, 2); });
    await settle();
    const ta = box();
    assert.ok(ta === before, '第二页底下的框被卸载 / 换了节点');
    assert.equal(ta.__kxTag, 'mine');
    assert.equal(ta.value, '这一页的版式要改成两栏');
    const rows = doc.querySelectorAll('.rv-pdf-row:not(.rv-pdf-probe)');
    assert.equal(rows.length, 2);
    const gone = rows[1].querySelector('.rv-pdf-gone-page') as any;
    assert.ok(gone, '没有「这一页已经没有了」的说明');
    assert.match(gone.textContent, /第 2 页已经没有了/);
    /* 还在的那一页照常是页 */
    assert.ok(rows[0].querySelector('canvas.rv-pdf-page'), '还在的那一页没画出来');
    assert.equal(rows[0].querySelector('.rv-pdf-gone-page'), null);
  });

  test('解析期间用户开始组字（getDocument 还没回来）：解析回来也先不换上 —— 组字结束前页数、页高（框的纵向位置就由它们定）、框的节点都不变；组字结束才换上', async () => {
    /* 回到两页那一版，第二页底下的框开着、写了字 */
    await act(async () => { render(bytes1, 2); });
    await settle();
    const ta = box();
    assert.ok(ta, '第二页底下的框没出来');
    ta.__kxTag = 'mine2';
    ta.value = '写了一半';
    const layout = () => JSON.stringify({
      rows: doc.querySelectorAll('.rv-pdf-row:not(.rv-pdf-probe)').length,
      pages: Array.from(doc.querySelectorAll('canvas.rv-pdf-page')).map((c: any) => c.style.height),
      gone: !!doc.querySelector('.rv-pdf-gone-page'),
    });
    const before = layout();
    assert.match(before, /"rows":2/);
    /* 会话改完了：新一版的字节到了，PdfView 开始解析（压着不回来） */
    const pdf = (globalThis as any).__pdf;
    pdf.hold = true;
    const bytes3 = new TextEncoder().encode('pdf-v3');
    await act(async () => { render(bytes3, 2); });
    await settle(3);
    assert.ok(typeof pdf.release === 'function', '没有走到解析那一步');
    /* 解析期间用户开始组字 */
    await act(async () => { ta.dispatchEvent(new (win as any).Event('compositionstart', { bubbles: true })); });
    /* 解析回来了：一页、页高减半 */
    await act(async () => { pdf.release(); });
    await settle();
    assert.ok(box() === ta, '组字中框被卸载 / 换了节点');
    assert.equal(box().value, '写了一半');
    assert.equal(layout(), before, '组字中就换上了新一版（页数 / 页高变了，框跟着挪）');
    /* 组字结束：换上 —— 只剩一页（页高变了），第二页那一行留着占位，框还是那一个 */
    await act(async () => { ta.dispatchEvent(new (win as any).Event('compositionend', { bubbles: true })); });
    await settle();
    const after1 = layout();
    assert.notEqual(after1, before, '组字结束后新一版没换上');
    assert.match(after1, /"rows":2/);
    assert.match(after1, /"gone":true/);
    assert.equal(JSON.parse(after1).pages.length, 1);
    assert.notEqual(JSON.parse(after1).pages[0], JSON.parse(before).pages[0], '页高没变');
    assert.ok(box() === ta, '组字结束后框换了节点');
    assert.equal(box().value, '写了一半');
    pdf.hold = false;
  });

  test('框关上之后（不再 keepPage）那一行才去掉 —— 以前就是这一步直接发生在重载时，框跟着没了', async () => {
    await act(async () => { render(bytes2, undefined); });
    await settle();
    assert.equal(doc.querySelectorAll('.rv-pdf-row:not(.rv-pdf-probe)').length, 1);
    assert.ok(box() === null, '页没了、框也关了，那一行应该去掉');
  });
});
