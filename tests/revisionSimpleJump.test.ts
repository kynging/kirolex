/**
 * 简单标记下逐处跳转到**纯删除**（第 14 轮审查）：简单标记把 del / 整段删除块 display:none，量出来是 0×0、在容器顶上，
 * 以前 ↑↓ / Alt+↑↓ 拿这个坐标滚，会滚到正文开头。现在按它所在的那一段（整段删除按它后面那一段）定位。
 *
 * 真组件：esbuild 打包 PreviewChangeLayer.tsx，在 happy-dom 里渲染（Markdown 预览，修订插在拷贝里）。happy-dom 不排版，
 * 这里给 getBoundingClientRect 一个假的版面：第 N 段在 y = N×50；简单标记下没展开的删除是 0×0（和 display:none 一样）。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

describe('简单标记：跳到文档后部的纯删除', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-simple-jump-'));
  const entry = path.join(dir, 'entry.tsx');
  const comp = path.join(process.cwd(), 'src/renderer/components/PreviewChangeLayer.tsx').replace(/\\/g, '/');
  const lang = path.join(process.cwd(), 'src/renderer/hooks/useLang.tsx').replace(/\\/g, '/');
  const flowMod = path.join(process.cwd(), 'src/renderer/revisionFlow.ts').replace(/\\/g, '/');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { PreviewChangeLayer } from '${comp}';`,
    `import { LangProvider } from '${lang}';`,
    `import { revAnchor } from '${flowMod}';`,
    'export { React, createRoot, PreviewChangeLayer, LangProvider, revAnchor };', 'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });

  const N = 20;
  const cur = Array.from({ length: N }, (_, i) => `段落 ${i + 1}。`);
  /* 基准：第 15 段末尾多一句（行内纯删除），第 17、18 段之间多一整段（整段删除） */
  const base = cur.flatMap((l, i) => (i === 14 ? [`${l}这句删掉了。`] : i === 16 ? [l, '整段删掉的一段。'] : [l]));
  const fileText = cur.join('\n');
  const file = '/x/doc.md';
  const win = new Window({ url: 'file:///app/index.html' });
  const record = { v: 1, path: file, sessionId: 's1', createdAt: 1, updatedAt: 1, base: { lines: base }, stored: [], seq: 0 };
  (win as any).kiroApi = {
    revisionGet: async () => record,
    revisionPut: async (_s: string, _p: string, r: unknown) => r,
    revisionWriter: async () => null,
    revisionPending: async () => ({}),
    onWorkspaceFileChanged: () => () => {},
    openExternal: async () => {},
  };
  /* 显示模式按（会话, 文件）记：键是「会话\n路径」 */
  (win as any).kiroUiState = { initial: { 'kirolex-rev-display': JSON.stringify({ [`s1\n${file}`]: 'simple' }) }, set: () => {} };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Text', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'NodeFilter']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  if (!g.ResizeObserver) g.ResizeObserver = class { observe() {} disconnect() {} };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;

  /* 假版面：段落按「段落 N」排在 y = N×50；简单标记下没展开的删除（行内 / 整段）是 0×0；段里的行内元素跟着它那一段 */
  const rect = (top: number, h: number, w: number) => ({ top, bottom: top + h, left: 0, right: w, width: w, height: h, x: 0, y: top, toJSON() {} });
  const hidden = (el: Element) => !!el.closest('.rev-simple') && (el.matches('del.rev-del') || el.matches('.rev-del-block')) && !el.closest('.rev-open');
  (win as any).Element.prototype.getBoundingClientRect = function (this: Element) {
    for (let x: Element | null = this; x; x = x.parentElement) if (hidden(x)) return rect(0, 0, 0);
    const p = this.closest('p');
    const m = /段落 (\d+)/.exec(p?.textContent || '');
    if (m) return rect(Number(m[1]) * 50, 24, 400);
    /* 展开了的整段删除块：在它后面那一段上面半格 */
    if (p?.classList.contains('rev-del-block')) return rect(Number(/段落 (\d+)/.exec(p.nextElementSibling?.textContent || '')?.[1] || 0) * 50 - 25, 24, 400);
    return rect(0, 0, 0);
  };

  const { React, createRoot, act, PreviewChangeLayer, LangProvider, revAnchor } = createRequire(import.meta.url)(out);
  const host = document.createElement('div');
  host.className = 'workspace-file-modal-body';
  const scrolls: number[] = [];
  (host as any).scrollTo = (o: { top: number }) => { scrolls.push(o.top); };
  document.body.appendChild(host);
  const root = createRoot(host);
  const children = React.createElement('div', null, cur.map((l, i) => React.createElement('p', { key: i }, l)));
  const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };

  test('↓ 跳到第 15 段末尾的删除：滚到第 15 段，不是正文开头；再 ↓（Alt+↓）跳到整段删除：滚到它后面那一段', async () => {
    await act(async () => {
      root.render(React.createElement(LangProvider, { lang: 'zh' },
        React.createElement(PreviewChangeLayer, { tabId: 't1', text: fileText, mode: 'md', variant: 'md', path: file, fileText, ownerSessionId: 's1', ready: true, children })));
    });
    await settle();
    const flow = document.querySelector('.pv-rev-flow.rev-simple')!;
    assert.ok(flow, '简单标记的修订视图');
    const dels = Array.from(flow.querySelectorAll('del.rev-del'));
    assert.equal(dels.length, 2, '两处删除都插进去了');
    assert.ok(flow.querySelector('.rev-del-block'), '整段删除插成块');
    assert.equal(dels[0].getBoundingClientRect().height, 0, '简单标记下删除藏着（假版面）');

    const down = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '↓') as HTMLElement;
    assert.ok(down, '顶部条有 ↓');
    await act(async () => { down.dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    assert.equal(scrolls.at(-1), 15 * 50, '滚到第 15 段');

    /* Alt+↓：焦点在预览里 */
    (document.querySelector('.pv-change-host') as HTMLElement).focus();
    await act(async () => { document.dispatchEvent(new (win as any).KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })); });
    assert.equal(scrolls.at(-1), 18 * 50, '整段删除藏着：滚到它后面那一段（第 18 段）');
    assert.ok(scrolls.every((y) => y > 0), '没有滚到正文开头');
  });

  test('修订线：整段删除藏着时画在它后面那一段旁边（不在文档顶上）；点它展开原来那一段，线跟着挪到删除块上；再点收起', async () => {
    const bars = () => Array.from(document.querySelectorAll('.rev-flow-bars .rev-bar')) as HTMLElement[];
    const tops = () => bars().map((b) => parseFloat(b.style.top)).sort((a, b) => a - b);
    assert.deepEqual(tops(), [15 * 50, 18 * 50], '第 15 段（行内删除）一条、第 18 段旁边（整段删除）一条，顶上没有孤立的线');
    const blk = document.querySelector('.pv-rev-flow .rev-del-block')!;
    const bar = bars().find((b) => parseFloat(b.style.top) === 18 * 50)!;
    assert.equal(bar.dataset.revBar, (blk.querySelector('del') as HTMLElement).dataset.revId, '这条线就是那处整段删除');
    assert.equal(parseFloat(bar.style.height), 16, '借后面那一段的位置时只画一小截');
    await act(async () => { bar.dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    assert.ok(blk.classList.contains('rev-open'), '点线展开整段删除');
    assert.deepEqual(tops(), [15 * 50, 18 * 50 - 25], '展开后线画在删除块本身旁边');
    const again = bars().find((b) => b.dataset.revBar === bar.dataset.revBar)!;
    await act(async () => { again.dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    assert.ok(!blk.classList.contains('rev-open'), '再点收起');
    assert.deepEqual(tops(), [15 * 50, 18 * 50]);
  });

  test('revAnchor：看得见的就用它自己；藏着的行内删除用所在段；整段删除块用后面（没有就前面）看得见的一段', () => {
    const box = document.createElement('div');
    box.className = 'rev-simple';
    box.innerHTML = '<p>段落 3。<ins class="rev-ins">新</ins><del class="rev-del">旧</del></p><p class="rev-del-block"><del class="rev-del">整段</del></p><p>段落 4。</p>'
      + '<p class="rev-del-block"><del class="rev-del">末尾整段</del></p>';
    document.body.appendChild(box);
    /* 比的是 DOM 节点：用 ===（assert.equal 失败时会去打印整棵 happy-dom 对象，卡住） */
    const [p3, blk1, p4, blk2] = Array.from(box.children);
    assert.ok(revAnchor(p3.querySelector('ins'), box) === p3.querySelector('ins'));
    assert.ok(revAnchor(p3.querySelector('del'), box) === p3);
    assert.ok(revAnchor(blk1.querySelector('del'), box) === p4);
    assert.ok(revAnchor(blk2.querySelector('del'), box) === p4, '后面没有了就用前面那一段');
    blk1.classList.add('rev-open');
    assert.ok(revAnchor(blk1.querySelector('del'), box) === blk1.querySelector('del'), '展开了就用它自己');
    box.remove();
  });

  test('收尾', async () => {
    await act(async () => { root.unmount(); });
    win.close();
    await esbuild.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });
});
