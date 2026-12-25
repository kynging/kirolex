/**
 * 文本 / Markdown：预览栏宽度变了（正文重新断行）→ PreviewChangeLayer 发就绪事件 → 按阅读位置的锚点（第几块 + 块内比例）换算回去。
 * 没有修订、有修订（修订插在拷贝里）、最终效果三种都要（第 17 轮追加的审查意见）。
 *
 * 真组件：esbuild 打包 PreviewChangeLayer.tsx，在 happy-dom 里渲染。happy-dom 不排版、ResizeObserver 不会自己报：
 *   - 布局替身：每一段的高度 = 按容器宽度折出来的行数 × 24px，段落在各自容器里往下排（藏着的容器 0×0）；
 *   - ResizeObserver 替身：记下谁观察了谁，测试里「改宽度」之后照浏览器那样回调它。
 * 预览栏收到就绪事件按锚点定位的那一段，和 App 里的 onReady 一样（App 的接线见 readAnchor.test.ts 的源码断言）。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

describe('文本 / Markdown：改预览栏宽度之后自动按锚点回到同一段', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-anchor-resize-'));
  const entry = path.join(dir, 'entry.tsx');
  const abs = (p: string) => path.join(process.cwd(), p).replace(/\\/g, '/');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { PreviewChangeLayer } from '${abs('src/renderer/components/PreviewChangeLayer.tsx')}';`,
    `import { LangProvider } from '${abs('src/renderer/hooks/useLang.tsx')}';`,
    `import { PREVIEW_READY, applyReadAnchor, captureReadAnchor } from '${abs('src/renderer/zoomAnchor.ts')}';`,
    `import { setDisplay } from '${abs('src/renderer/revisionClient.ts')}';`,
    'export { React, createRoot, PreviewChangeLayer, LangProvider, PREVIEW_READY, applyReadAnchor, captureReadAnchor, setDisplay };',
    'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });

  const N = 40;
  const line = (i: number) => `第 ${i + 1} 段：本次评审通过了登录页的改版方案，香港区域用 Resilience Hub 和 FIS 评估与演练，每季度一次巡检。`;
  const cur = Array.from({ length: N }, (_, i) => line(i));
  /* 基准：第 5 段改过（有修订时修订插在拷贝里） */
  const base = cur.map((l, i) => (i === 4 ? l.replace('巡检', '复盘') : l));
  const fileText = cur.join('\n');
  const win = new Window({ url: 'file:///app/index.html' });
  const records: Record<string, unknown> = {
    '/x/plain.md': null,
    '/x/rev.md': { v: 1, path: '/x/rev.md', sessionId: 's1', createdAt: 1, updatedAt: 1, base: { lines: base }, stored: [], seq: 0 },
  };
  (win as any).kiroApi = {
    revisionGet: async (_s: string, p: string) => records[p] ?? null,
    revisionPut: async (_s: string, _p: string, r: unknown) => r,
    revisionWriter: async () => null,
    revisionPending: async () => ({}),
    onWorkspaceFileChanged: () => () => {},
    openExternal: async () => {},
  };
  (win as any).kiroUiState = { initial: {}, set: () => {} };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Text', 'Event', 'CustomEvent', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'matchMedia', 'NodeFilter']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  /* ResizeObserver 替身：记下谁观察了谁 */
  const observers: Array<{ cb: () => void; els: Element[] }> = [];
  g.ResizeObserver = class { cb: () => void; els: Element[] = []; constructor(cb: () => void) { this.cb = cb; observers.push(this as any); } observe(el: Element) { this.els.push(el); } disconnect() { this.els = []; } };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { React, createRoot, act, PreviewChangeLayer, LangProvider, PREVIEW_READY, applyReadAnchor, captureReadAnchor, setDisplay } = createRequire(import.meta.url)(out);

  /* 布局替身：容器宽 W；一段的高度 = 行数 × 24（一个字 14px）；段落在自己的容器里往下排；藏着的 0×0 */
  let W = 360;
  const VIEW_H = 500;
  const hOf = (p: Element) => Math.ceil((Array.from(p.textContent || '').length * 14) / W) * 24;
  const hidden = (el: Element) => !!el.closest('[hidden], [data-rev-hidden]');
  (win as any).HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const z = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
    if (this.classList.contains('workspace-file-modal-body')) return { ...z, bottom: VIEW_H, right: W, width: W, height: VIEW_H };
    if (this.tagName !== 'P' || hidden(this)) return z;
    let y = 0;
    for (let s = this.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === 'P') y += hOf(s);
    const host = this.closest('.workspace-file-modal-body') as HTMLElement;
    const top = y - (host?.scrollTop || 0);
    const h = hOf(this);
    return { ...z, top, bottom: top + h, right: W, width: W, height: h, y: top };
  };
  const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };

  async function run(file: string, display: 'all' | 'none') {
    setDisplay('s1', file, display);
    W = 360;
    const host = document.createElement('div');
    host.className = 'workspace-file-modal-body';
    let st = 0;
    Object.defineProperty(host, 'scrollTop', { configurable: true, get: () => st, set: (v: number) => { st = Math.max(0, v); } });
    Object.defineProperty(host, 'scrollLeft', { configurable: true, get: () => 0, set: () => {} });
    document.body.appendChild(host);
    const root = createRoot(host);
    const children = React.createElement('div', { className: 'workspace-viewer-md' }, cur.map((l, i) => React.createElement('p', { key: i }, l)));
    await act(async () => {
      root.render(React.createElement(LangProvider, { lang: 'zh' },
        React.createElement(PreviewChangeLayer, { tabId: file, text: fileText, mode: 'md', variant: 'md', path: file, fileText, ownerSessionId: 's1', ready: true, children })));
    });
    await settle();
    /* 用户读到第 21 段的中间 */
    const shownPs = () => Array.from(host.querySelectorAll('p')).filter((p) => !hidden(p));
    const first = () => shownPs().find((p) => p.getBoundingClientRect().bottom > 1)!;
    const target = shownPs()[20];
    host.scrollTop = target.getBoundingClientRect().top + host.scrollTop + target.getBoundingClientRect().height / 2;
    assert.equal(first().textContent, line(20));
    const anchor = captureReadAnchor(host)!;
    assert.equal(anchor.block, 20);
    /* App 的 onReady：收到就绪事件按锚点定位 */
    let readies = 0;
    host.addEventListener(PREVIEW_READY, () => { readies += 1; applyReadAnchor(host, anchor); });
    const pxBefore = host.scrollTop;
    /* 预览栏变宽：正文重新断行（每段从 3 行变成 1 行），浏览器报 ResizeObserver */
    W = 900;
    const wrap = host.querySelector('.pv-change-host')!;
    const ro = observers.filter((o) => o.els.includes(wrap));
    assert.ok(ro.length > 0, '正文那一层在观察自己的布局变化');
    await act(async () => { for (const o of ro) o.cb(); await new Promise((r) => setTimeout(r, 30)); });
    assert.ok(readies > 0, '宽度变了：发了就绪事件');
    assert.notEqual(Math.round(host.scrollTop), Math.round(pxBefore), '像素变了（重新断行）');
    assert.equal(first().textContent, line(20), '还是第 21 段');
    const after = captureReadAnchor(host)!;
    assert.equal(after.block, 20);
    assert.ok(Math.abs(after.bf! - anchor.bf!) < 0.05, '块内同一个比例');
    await act(async () => { root.unmount(); });
    host.remove();
    return { flow: false };
  }

  test('没有修订的 Markdown', async () => { await run('/x/plain.md', 'all'); });
  test('有修订（所有标记：修订插在拷贝里）', async () => { await run('/x/rev.md', 'all'); });
  test('最终效果', async () => { await run('/x/rev.md', 'none'); });

  test('收尾', async () => {
    win.close();
    await esbuild.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });
});
