/**
 * 修订条「修订 | 最终效果」切换（第 16 轮）。
 *
 * 真组件：esbuild 打包 RevisionUi.tsx / PreviewChangeLayer.tsx / revisionClient.ts，在 happy-dom 里渲染。守的是：
 *   - 两段切换是修订条的第一个子元素，选中的那段高亮（aria-pressed）；点它切到所有标记 / 无标记；
 *   - 简单标记、原始版本在旁边的「▾」里；
 *   - Alt+Shift+M（⌥⇧M）在修订和最终效果之间切换，只在这个预览栏有焦点时生效；
 *   - 最终效果下条上只留切换、「N 处修订已隐藏」和 ⋯（没有 ↑ ↓ / 接受 / 拒绝）；正文里一个修订标记都没有；
 *   - 排不下（预览栏 360px）时整条不换行：切换、↑ ↓、接受 / 拒绝还在，其余进「⋯」；宽度够了再平铺回去；
 *   - 选择按（会话, 文件）记住，「重启」（重新加载模块、从磁盘那份读）之后还在；没选过 = 修订。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

describe('修订 | 最终效果', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-final-'));
  const entry = path.join(dir, 'entry.tsx');
  const abs = (p: string) => path.join(process.cwd(), p).replace(/\\/g, '/');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { RevisionBar, isToggleMarkupKey } from '${abs('src/renderer/components/RevisionUi.tsx')}';`,
    `import { PreviewChangeLayer } from '${abs('src/renderer/components/PreviewChangeLayer.tsx')}';`,
    `import { LangProvider } from '${abs('src/renderer/hooks/useLang.tsx')}';`,
    `import { getDisplay, setDisplay } from '${abs('src/renderer/revisionClient.ts')}';`,
    'export { React, createRoot, RevisionBar, isToggleMarkupKey, PreviewChangeLayer, LangProvider, getDisplay, setDisplay };',
    'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });

  const win = new Window({ url: 'file:///app/index.html' });
  /* 「磁盘上」的那份界面状态（preload 启动时交给渲染端的快照 + 写回） */
  const disk: Record<string, string> = { 'kirolex-rev-display': JSON.stringify({ 's1\n/x/doc.md': 'none' }) };
  (win as any).kiroUiState = { initial: { ...disk }, set: (k: string, v: string | null) => { if (v === null) delete disk[k]; else disk[k] = v; } };
  const record = {
    v: 1, path: '/x/doc.md', sessionId: 's1', createdAt: 1, updatedAt: 1,
    base: { lines: ['# 标题', '旧的正文内容。', '删掉的一段。'] }, stored: [], seq: 0,
  };
  (win as any).kiroApi = {
    revisionGet: async () => record,
    revisionPut: async (_s: string, _p: string, r: unknown) => r,
    revisionWriter: async () => null,
    revisionPending: async () => ({}),
    onWorkspaceFileChanged: () => () => {},
    openExternal: async () => {},
  };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'Element', 'Node', 'Text', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'NodeFilter']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  if (!g.ResizeObserver) g.ResizeObserver = class { observe() {} disconnect() {} };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const req = createRequire(import.meta.url);
  const mod = req(out);
  const { React, createRoot, act, RevisionBar, isToggleMarkupKey, PreviewChangeLayer, LangProvider } = mod;

  /* 假版面：修订条要多宽（平铺 / 收起）、预览栏给它多宽 */
  let avail = 1200;
  const FULL_W = 900;
  const COMPACT_W = 330;
  Object.defineProperty((win as any).HTMLElement.prototype, 'scrollWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('pv-rev-bar') ? (this.classList.contains('compact') || this.classList.contains('final') ? COMPACT_W : FULL_W) : 0; } });
  Object.defineProperty((win as any).HTMLElement.prototype, 'clientWidth', { configurable: true, get(this: HTMLElement) { return this.classList.contains('pv-rev-bar') ? avail : 0; } });

  const items = [
    { id: 'a', kind: 'mod', from: 2, to: 2, old: '旧', new: '新', page: 1, recent: true, source: { origin: 'kirolex', sessionId: 's1' }, at: 1 },
    { id: 'b', kind: 'del', from: 3, to: 2, old: '删掉的一段。', new: '', page: 1, recent: false, source: { origin: 'kirolex', sessionId: 's1' }, at: 1 },
  ];
  const calls: string[] = [];
  const noop = () => {};
  const actions = { accept: () => calls.push('accept'), reject: () => calls.push('reject'), finalize: () => calls.push('finalize'), rejectAll: () => calls.push('rejectAll') };
  const panel = document.createElement('div');
  panel.className = 'workspace-file-panel';
  const inside = document.createElement('button');
  inside.textContent = 'inside';
  const outside = document.createElement('button');
  outside.textContent = 'outside';
  const host = document.createElement('div');
  panel.append(inside, host);
  document.body.append(panel, outside);
  const root = createRoot(host);
  let display = 'all';
  const setDisplay = (m: string) => { calls.push(`display:${m}`); display = m; void draw(); };
  const draw = () => act(async () => {
    root.render(React.createElement(LangProvider, { lang: 'zh' },
      React.createElement(RevisionBar, {
        items, pos: { i: 0, n: 2 }, current: items[0], go: noop, focusId: noop, actions, name: 'doc.md',
        display, setDisplay, panelOpen: false, togglePanel: noop, onHide: noop,
      })));
  });
  const bar = () => document.querySelector('.pv-rev-bar') as HTMLElement;
  const btn = (scope: ParentNode, text: string) => Array.from(scope.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === text) as HTMLElement | undefined;
  const click = (el: Element) => act(async () => { el.dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
  const press = (target: Element) => act(async () => {
    (target as HTMLElement).focus();
    document.dispatchEvent(new (win as any).KeyboardEvent('keydown', { key: 'Í', code: 'KeyM', altKey: true, shiftKey: true, bubbles: true }));
  });

  test('两段切换是修订条第一个子元素；选中的那段高亮；点了切到所有标记 / 无标记；简单标记、原始版本在「▾」里', async () => {
    await draw();
    const first = bar().firstElementChild as HTMLElement;
    assert.ok(first.classList.contains('pv-rev-seg'), '第一个子元素是两段切换');
    const [mk, fin] = Array.from(first.querySelectorAll('button')) as HTMLElement[];
    assert.equal(mk.textContent, '修订');
    assert.equal(fin.textContent, '最终效果');
    assert.equal(mk.getAttribute('aria-pressed'), 'true');
    assert.ok(mk.classList.contains('on'));
    assert.equal(fin.getAttribute('aria-pressed'), 'false');
    assert.match(fin.title, /Alt\+Shift\+M \/ ⌥⇧M/, 'title 写明快捷键');
    const modes = first.nextElementSibling as HTMLSelectElement;
    assert.ok(modes.classList.contains('pv-rev-modes'), '「▾」紧挨着切换');
    assert.deepEqual(Array.from(modes.options).map((o) => o.value), ['all', 'simple', 'none', 'original']);
    await click(fin);
    assert.equal(calls.at(-1), 'display:none');
    await draw();
    await click(bar().querySelector('.pv-rev-seg-btn')!);
    assert.equal(calls.at(-1), 'display:all');
  });

  test('Alt+Shift+M（⌥⇧M，按 code 认）：修订 ↔ 最终效果；焦点不在这个预览栏里不管', async () => {
    display = 'all';
    await draw();
    await press(inside);
    assert.equal(calls.at(-1), 'display:none');
    await draw();
    await press(inside);
    assert.equal(calls.at(-1), 'display:all');
    const n = calls.length;
    await press(outside);
    assert.equal(calls.length, n, '焦点在别处：不切');
    assert.equal(isToggleMarkupKey({ altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, code: 'KeyM' }), true);
    assert.equal(isToggleMarkupKey({ altKey: true, shiftKey: false, ctrlKey: false, metaKey: false, code: 'KeyM' }), false);
    assert.equal(isToggleMarkupKey({ altKey: true, shiftKey: true, ctrlKey: true, metaKey: false, code: 'KeyM' }), false);
  });

  test('最终效果：条上只留切换、「N 处修订已隐藏」和 ⋯；没有 ↑ ↓ / 接受 / 拒绝；定稿等在 ⋯ 里', async () => {
    display = 'none';
    await draw();
    const b = bar();
    assert.ok(b.classList.contains('final'));
    assert.ok(b.firstElementChild!.classList.contains('pv-rev-seg'));
    assert.match(b.textContent || '', /2 处修订已隐藏/);
    for (const x of ['↑', '↓', '✓ 接受', '↶ 拒绝', '✓→', '↶→', '定稿', '全部撤销', '✕']) assert.equal(btn(b, x), undefined, `条上没有「${x}」`);
    assert.equal(b.querySelector('.pv-rev-legend, del, ins'), null, '没有图例 / 修订样式');
    const more = btn(b, '⋯')!;
    assert.ok(more, '有 ⋯');
    await click(more);
    const menu = document.querySelector('.pv-rev-menu')!;
    assert.ok(menu, '⋯ 打开');
    for (const x of ['定稿', '全部撤销', '修订列表', '✕']) assert.ok(btn(menu, x), `⋯ 里有「${x}」`);
    assert.equal(btn(menu, '✓→'), undefined, '最终效果下不逐处接受');
    await click(btn(menu, '定稿')!);
    assert.equal(document.querySelector('.pv-rev-menu'), null, '点了里面的按钮就关上');
    assert.ok(document.body.textContent!.includes('定稿（接受所有修订）？'), '定稿照常先问');
  });

  test('窄（预览栏 360px）：整条不换行，切换 / ↑ ↓ / 接受 / 拒绝还在，✓→ ↶→ 定稿 全部撤销 修订列表 图例进「⋯」；宽了再平铺', async () => {
    display = 'all';
    avail = 360;
    await draw();
    await draw();
    const b = bar();
    assert.ok(b.classList.contains('compact'), '排不下就收起来');
    assert.ok(b.firstElementChild!.classList.contains('pv-rev-seg'), '切换还在最前面');
    for (const x of ['↑', '↓', '✓ 接受', '↶ 拒绝', '⋯', '✕']) assert.ok(btn(b, x), `条上还有「${x}」`);
    for (const x of ['✓→', '↶→', '定稿', '全部撤销', '修订列表', '图例 ▾', '图例 ▸']) assert.equal(btn(b, x), undefined, `「${x}」进了 ⋯`);
    await click(btn(b, '⋯')!);
    const menu = document.querySelector('.pv-rev-menu')!;
    for (const x of ['✓→', '↶→', '定稿', '全部撤销', '修订列表']) assert.ok(btn(menu, x), `⋯ 里有「${x}」`);
    assert.ok(Array.from(menu.querySelectorAll('button')).some((x) => /图例/.test(x.textContent || '')), '⋯ 里有图例');
    assert.match(menu.querySelector('.pv-rev-menu-info')?.textContent || '', /累计 2 处改动（未定稿）/, '⋯ 第一行是计数（条上缩没了也看得到）');
    await click(btn(menu, '✓→')!);
    assert.equal(calls.at(-1), 'accept', '⋯ 里的按钮照常能用');
    /* CSS：一行、不换行 */
    const css = read('src/renderer/styles/global.css');
    assert.match(css, /\.pv-rev-bar \{ flex-wrap: nowrap; overflow: hidden; white-space: nowrap; \}/);
    assert.match(css, /\.pv-rev-bar > \* \{ flex: none; \}/);
    /* 宽度够了：平铺回去 */
    avail = 1200;
    await draw();
    assert.ok(!bar().classList.contains('compact'));
    for (const x of ['✓→', '↶→', '定稿', '全部撤销', '修订列表']) assert.ok(btn(bar(), x), `平铺：「${x}」在条上`);
    assert.equal(btn(bar(), '⋯'), undefined);
  });

  test('选择按（会话, 文件）记住：别的会话 / 别的文件不受影响；「重启」后从磁盘那份读回；没选过 = 修订（所有标记）', async () => {
    await act(async () => { root.unmount(); });
    assert.equal(mod.getDisplay('s1', '/x/doc.md'), 'none', '启动时那份');
    assert.equal(mod.getDisplay('s2', '/x/doc.md'), 'all', '别的会话没选过：修订');
    mod.setDisplay('s2', '/x/a.docx', 'none');
    mod.setDisplay('s2', '/x/b.pptx', 'simple');
    assert.equal(mod.getDisplay('s2', '/x/a.docx'), 'none');
    assert.equal(mod.getDisplay('s1', '/x/a.docx'), 'all');
    assert.equal(mod.getDisplay('s2', '/x/b.pptx'), 'simple');
    mod.setDisplay('s1', '/x/doc.md', 'all');
    assert.equal(mod.getDisplay('s1', '/x/doc.md'), 'all');
    /* 重启：新的一份模块，从「磁盘」那份快照起步 */
    (win as any).kiroUiState.initial = { ...disk };
    delete req.cache[req.resolve(out)];
    const fresh = req(out);
    assert.equal(fresh.getDisplay('s2', '/x/a.docx'), 'none', '重启后还是最终效果');
    assert.equal(fresh.getDisplay('s2', '/x/b.pptx'), 'simple');
    assert.equal(fresh.getDisplay('s1', '/x/doc.md'), 'all');
    assert.equal(fresh.getDisplay('s9', '/x/new.docx'), 'all', '有修订的文件第一次打开：修订');
  });

  test('最终效果下正文里不画任何修订标记（文本 / Markdown：del / ins / 修订线 / pv-rev-* 标记都没有）', async () => {
    mod.setDisplay('s1', '/x/doc.md', 'none');
    const host2 = document.createElement('div');
    host2.className = 'workspace-file-modal-body';
    panel.appendChild(host2);
    const root2 = createRoot(host2);
    const fileText = '# 标题\n新的正文内容。';
    const children = React.createElement('div', null, React.createElement('h1', null, '标题'), React.createElement('p', null, '新的正文内容。'));
    await act(async () => {
      root2.render(React.createElement(LangProvider, { lang: 'zh' },
        React.createElement(PreviewChangeLayer, { tabId: 't1', text: fileText, mode: 'md', variant: 'md', path: '/x/doc.md', fileText, ownerSessionId: 's1', ready: true, children })));
    });
    for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    const b = host2.querySelector('.pv-rev-bar.final');
    assert.ok(b, '有修订（未定稿）：修订条在，处于最终效果');
    assert.match(b!.textContent || '', /处修订已隐藏/);
    const marks = Array.from(host2.querySelectorAll('del, ins, .rev-bar, .rev-del-block, .rev-warn, .rev-flow, [class*="pv-rev-"], [class*="pv-pdf-mark"]'))
      .filter((el) => !el.closest('.pv-rev-bar') && !el.classList.contains('pv-rev-src'));
    assert.deepEqual(marks.map((el) => el.className), [], '正文里没有任何修订标记');
    assert.equal(host2.querySelector('.pv-rev-src')!.textContent, '标题新的正文内容。', '只显示当前版本');
    /* 切回修订：标记回来 */
    await act(async () => { (Array.from(host2.querySelectorAll('.pv-rev-seg-btn'))[0] as HTMLElement).dispatchEvent(new (win as any).MouseEvent('click', { bubbles: true })); });
    for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    assert.ok(host2.querySelector('.pv-rev-flow del.rev-del'), '修订：del 回来了');
    assert.equal(mod.getDisplay('s1', '/x/doc.md'), 'all', '记住了');
    await act(async () => { root2.unmount(); });
  });

  test('源码：PPT / PDF / Word 页面视图在最终效果下什么都不画；Word 类文件的最终效果走 PDF 页面视图', () => {
    const PDF = read('src/renderer/components/PdfView.tsx');
    const PTD = read('src/renderer/pdfTextDiff.ts');
    assert.match(PDF, /const flowActive = wordFlow && flowMode === 'flow' && \(display === 'all' \|\| display === 'simple'\);/, '最终效果不进修订视图（流式），用页面视图');
    assert.match(PDF, /const hasComments = !flowActive && display === 'all' && /, '最终效果不让出批注列');
    assert.match(PTD, /if \(display !== 'all'\) return \{ marks: \[\], labels: \[\], bars: \[\] \};/, '无标记：页上不画标记 / 批注框 / 修订线');
    assert.match(PDF, /getDisplay\(revision\.sessionId, revision\.path\)/);
    assert.match(PDF, /saveDisplay\(revision\.sessionId, revision\.path, m\)/);
    const LAYER = read('src/renderer/components/PreviewChangeLayer.tsx');
    assert.match(LAYER, /getDisplay\(sessionId, path\)/);
    assert.match(LAYER, /saveDisplay\(sessionId, path, m\)/);
  });

  test('收尾', async () => {
    win.close();
    await esbuild.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });
});
