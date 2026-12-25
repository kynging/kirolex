/**
 * 批注模式（ReviewPane 逐块列表）下有累计修订：正文显示 Word 样式的修订，**批注按钮照样能点**（第 12 轮审查）。
 *
 * 真组件：esbuild 打包 PreviewChangeLayer.tsx，在 happy-dom 里渲染，子节点是和 ReviewPane 一样的结构
 * （li[data-sl] 里一块 `.rv-review-md` 正文 + 💬 按钮）；修订记录由假的主进程给（基准是旧的正文）。
 * 守的是：修订（del / ins）插在那一块的正文里；按钮是 React 挂着的真节点（没被拷成死的副本），点了触发它的 onClick；
 * 关掉修订（定稿等）之后搬进去的正文拿掉、原来那份放出来。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

describe('批注模式 + 累计修订：按钮是真的', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-review-'));
  const entry = path.join(dir, 'entry.tsx');
  const comp = path.join(process.cwd(), 'src/renderer/components/PreviewChangeLayer.tsx').replace(/\\/g, '/');
  const lang = path.join(process.cwd(), 'src/renderer/hooks/useLang.tsx').replace(/\\/g, '/');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { PreviewChangeLayer } from '${comp}';`,
    `import { LangProvider } from '${lang}';`,
    'export { React, createRoot, PreviewChangeLayer, LangProvider };', 'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });

  const win = new Window({ url: 'file:///app/index.html' });
  const record = {
    v: 1, path: '/x/notes.md', sessionId: 's1', createdAt: 1, updatedAt: 1,
    base: { lines: ['# 标题', '旧的正文内容。'] }, stored: [], seq: 0,
  };
  (win as any).kiroApi = {
    revisionGet: async () => record,
    revisionPut: async (_s: string, _p: string, r: unknown) => r,
    revisionWriter: async () => null,
    revisionPending: async () => ({}),
    onWorkspaceFileChanged: () => () => {},
    openExternal: async () => {},
  };
  (win as any).kiroUiState = { initial: {}, set: () => {} };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Text', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'NodeFilter']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  if (!g.ResizeObserver) g.ResizeObserver = class { observe() {} disconnect() {} };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { React, createRoot, act, PreviewChangeLayer, LangProvider } = createRequire(import.meta.url)(out);

  const clicks: string[] = [];
  const fileText = '# 标题\n新的正文内容。';
  /*
    第二块照 ReviewPane 的做法：点 ✎ 时**同一个 div** 从正文（rv-review-md）换成编辑框（rv-edit-slot + textarea），再点退出换回来。
  */
  const EditableBlock = () => {
    const [editing, setEditing] = React.useState(false);
    const [draft, setDraft] = React.useState('新的正文内容。');
    return React.createElement('li', { 'data-sl': 2, 'data-el': 2 },
      React.createElement('div', { className: editing ? 'rv-edit-slot' : 'rv-review-md' },
        editing
          ? React.createElement('textarea', { className: 'edit-ta', value: draft, onChange: (e: any) => setDraft(e.target.value) })
          : React.createElement('p', null, '新的正文内容。')),
      React.createElement('button', { type: 'button', className: 'btn-2', onClick: () => clicks.push('2') }, '💬'),
      React.createElement('button', { type: 'button', className: 'btn-edit', onClick: () => setEditing((v: boolean) => !v) }, editing ? '退出' : '✎'));
  };
  const list = React.createElement('ol', { className: 'rv-review-blocks' },
    React.createElement('li', { 'data-sl': 1, 'data-el': 1, key: 1 },
      React.createElement('div', { className: 'rv-review-md' }, React.createElement('h1', null, '标题')),
      React.createElement('button', { type: 'button', className: 'btn-1', onClick: () => clicks.push('1') }, '💬')),
    React.createElement(EditableBlock, { key: 2 }));
  const host = document.createElement('div');
  host.className = 'workspace-file-modal-body';
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (display: 'review' | 'md') => act(async () => {
    root.render(React.createElement(LangProvider, { lang: 'zh' },
      React.createElement(PreviewChangeLayer, {
        tabId: 't1', text: fileText, mode: 'md', variant: display, path: '/x/notes.md', fileText, ownerSessionId: 's1', ready: true, children: list,
      })));
  });
  const settle = async () => { for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };

  test('修订插在那一块的正文里，原来那份藏起来；按钮还是 React 挂着的那一个，点了有反应', async () => {
    await render('review');
    await settle();
    const li2 = document.querySelector('li[data-sl="2"]')!;
    const del = li2.querySelector('del.rev-del');
    const ins = li2.querySelector('ins.rev-ins');
    assert.ok(del && ins, '这一块的正文里有 del / ins');
    assert.equal(del!.textContent, '旧');
    assert.equal(ins!.textContent, '新');
    assert.ok(li2.querySelector('.rv-review-md[data-rev-hidden]'), '原来那份正文藏起来');
    assert.ok(li2.querySelector('.rv-review-md.rev-flow-part'), '插了修订的那份在它旁边');
    /* 没有整份拷贝：每个按钮只有一个、真 DOM 没被藏 */
    assert.equal(document.querySelectorAll('.btn-2').length, 1);
    assert.equal((document.querySelector('.pv-rev-src') as HTMLElement).hidden, false);
    assert.equal(document.querySelector('.pv-rev-flow'), null, '批注模式不出拷贝容器');
    await act(async () => { (document.querySelector('.btn-2') as HTMLElement).dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    await act(async () => { (document.querySelector('.btn-1') as HTMLElement).dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    assert.deepEqual(clicks, ['2', '1'], '批注按钮的 React onClick 照样触发');
  });

  test('点 ✎ 直接编辑：编辑框看得见（不被藏），能输入；退出编辑后那一块的修订重新插回来', async () => {
    const click = (sel: string) => act(async () => { (document.querySelector(sel) as HTMLElement).dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    await click('.btn-edit');
    await settle();
    const li2 = () => document.querySelector('li[data-sl="2"]')!;
    const ta = li2().querySelector('textarea.edit-ta') as HTMLTextAreaElement;
    assert.ok(ta, '编辑框出来了');
    assert.equal(ta.closest('[data-rev-hidden]'), null, '编辑框没被藏起来');
    assert.equal(li2().querySelector('[data-rev-hidden]'), null);
    assert.equal(li2().querySelector('.rev-flow-part'), null, '正在编辑的那一块不再显示旧的修订副本');
    /* 输入：走原生 setter 再派发 input（和真打字一样），React 的 state 跟着变 */
    const nativeValue = Object.getOwnPropertyDescriptor((win as any).HTMLTextAreaElement.prototype, 'value')!;
    await act(async () => { nativeValue.set!.call(ta, '改过的正文'); ta.dispatchEvent(new (win as any).Event('input', { bubbles: true })); });
    await settle();
    assert.equal((li2().querySelector('textarea.edit-ta') as HTMLTextAreaElement).value, '改过的正文');
    assert.equal(li2().querySelector('textarea.edit-ta')!.closest('[data-rev-hidden]'), null, '输入之后也还看得见');
    /* 退出编辑：换回正文，修订重新插回来，按钮照样能点 */
    await click('.btn-edit');
    await settle();
    assert.ok(li2().querySelector('.rv-review-md.rev-flow-part del.rev-del'), '修订重新插回来');
    assert.ok(li2().querySelector('.rv-review-md[data-rev-hidden]'));
    assert.equal(li2().querySelector('textarea'), null);
    const before = clicks.length;
    await click('.btn-2');
    assert.equal(clicks.length, before + 1);
  });

  test('退出批注模式（换成普通 Markdown 预览）：搬进去的正文拿掉、原来那份放出来', async () => {
    await render('md');
    await settle();
    assert.equal(document.querySelector('.rev-flow-part'), null);
    assert.equal(document.querySelector('[data-rev-hidden]'), null);
  });

  test('收尾', async () => {
    await act(async () => { root.unmount(); });
    win.close();
    /* esbuild 的后台服务会让进程不退出 */
    await esbuild.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    /* 打包进来的 React 调度器等在 node 里开了 MessageChannel：收尾时关掉，进程才会退出（只是测试环境的事） */
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });
});
