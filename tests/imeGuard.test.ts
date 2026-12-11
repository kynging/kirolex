import assert from 'node:assert/strict';
import { describe, test, mock } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createImeGuard, IME_LONGTASK_MS, rebaseInsert, rebaseReplace } from '../src/renderer/imeGuard.ts';

/**
 * 输入框的输入法组字保护（2026-12-11 Mac「中文输入法下打 ClickHouse，打到第 6 个字母左右组字被打断」）：
 *   - 纯逻辑：组字中程序改 value / 选区 / 焦点推迟到 compositionend 之后、`[ime]` 日志只在组字中 / 出异常时写；
 *   - 真组件：esbuild 打包 ChatArea.tsx 里的 ChatInputBox，在 happy-dom 里渲染，派发 composition / input 事件 ——
 *     组字期间父组件重渲染 + 草稿保存定时器到点 + 会话列表更新（新的 props 身份）：textarea 还是同一个节点、value 没被程序改写、
 *     没有 focus / blur、草稿没存；compositionend 之后草稿照常保存。
 */

const fixedNow = () => Date.UTC(2026, 11, 11, 8, 0, 0);

describe('createImeGuard', () => {
  const make = (sid: string | null = 's_1') => {
    const lines: string[] = [];
    const guard = createImeGuard({ log: (l) => lines.push(l), sessionId: () => sid, now: fixedNow });
    return { guard, lines };
  };

  test('不在组字：程序改动立刻做，不写日志', () => {
    const { guard, lines } = make();
    let ran = 0;
    assert.equal(guard.program('slash-accept', 'value', () => { ran += 1; }), true);
    guard.afterComposition('draft-save', () => { ran += 1; });
    guard.focusChange('blur', 'to=-');
    guard.longTask(500);
    guard.checkRender({ value: 'a', domValue: 'b', disabled: false });
    guard.note('session-swap');
    assert.equal(ran, 2);
    assert.deepEqual(lines, []);
  });

  test('组字中：程序改动推迟到 compositionend 之后（同一来源只做最后一次），每条带 sessionId 和时间', () => {
    const { guard, lines } = make();
    const order: string[] = [];
    guard.compositionStart(3);
    assert.equal(guard.isComposing(), true);
    assert.equal(guard.program('handoff-input-draft', 'value', () => order.push('handoff-1')), false);
    assert.equal(guard.program('handoff-input-draft', 'value', () => order.push('handoff-2')), false);
    guard.afterComposition('draft-save', () => order.push('draft'));
    for (let i = 0; i < 6; i++) guard.compositionUpdate();
    assert.deepEqual(order, [], '组字中一件都不做');
    guard.compositionEnd(9, 6);
    assert.equal(guard.isComposing(), false);
    assert.deepEqual(order, ['handoff-2', 'draft']);
    assert.deepEqual(lines, [
      'compositionstart sessionId=s_1 t=2026-12-11T08:00:00.000Z len=3',
      'program-value sessionId=s_1 t=2026-12-11T08:00:00.000Z src=handoff-input-draft deferred=1',
      'program-value sessionId=s_1 t=2026-12-11T08:00:00.000Z src=handoff-input-draft deferred=1',
      'compositionend sessionId=s_1 t=2026-12-11T08:00:00.000Z len=9 data=6 updates=6 dur=0ms deferred=handoff-input-draft,draft-save after=program-value,program-value',
    ]);
  });

  test('each：同一来源的每一次都留、按先后做（粘贴插入），草稿保存照旧只留最后一次', () => {
    const { guard, lines } = make();
    const order: string[] = [];
    guard.compositionStart(0);
    guard.program('paste-insert', 'value', () => order.push('paste-1'), { each: true });
    guard.afterComposition('draft-save', () => order.push('draft-1'));
    guard.program('paste-insert', 'value', () => order.push('paste-2'), { each: true });
    guard.afterComposition('draft-save', () => order.push('draft-2'));
    guard.compositionEnd(0, 0);
    assert.deepEqual(order, ['paste-1', 'draft-2', 'paste-2']);
    assert.match(lines.at(-1)!, / deferred=paste-insert,draft-save,paste-insert /);
  });

  test('组字中的异常都记：React 要改 value、禁用、长任务（≥ 阈值）、focus、换会话；compositionend 那行带 after=', () => {
    const { guard, lines } = make();
    guard.checkRender({ value: '', domValue: '', disabled: false });
    guard.compositionStart(0);
    guard.checkRender({ value: 'cl', domValue: 'cl', disabled: false });
    assert.equal(lines.length, 1, 'value 一致、没禁用：不写');
    guard.checkRender({ value: '', domValue: 'click', disabled: true });
    guard.longTask(IME_LONGTASK_MS - 1);
    guard.longTask(320.4);
    guard.focusChange('focus', '');
    guard.note('session-swap', 'from=s_0');
    guard.compositionEnd(5, 5);
    const events = lines.map((l) => l.split(' ')[0]);
    assert.deepEqual(events, ['compositionstart', 'react-value-rewrite', 'disabled-changed', 'longtask', 'focus', 'session-swap', 'compositionend']);
    assert.match(lines[1], /dom=5 state=0/);
    assert.match(lines[3], /ms=320/);
    assert.match(lines[6], /after=react-value-rewrite,disabled-changed,longtask,focus,session-swap$/);
  });

  test('组字中 blur / textarea 被卸载：记一行并当组字已结束（推迟的事照做，不会一直压着）；之后重新挂上来也记', () => {
    const { guard, lines } = make(null);
    const nodeA = {};
    const nodeB = {};
    guard.attach(nodeA);
    guard.compositionStart(0);
    let saved = 0;
    guard.afterComposition('draft-save', () => { saved += 1; });
    guard.attach(null);
    assert.equal(guard.isComposing(), false);
    assert.equal(saved, 1);
    guard.attach(nodeB);
    assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['compositionstart', 'textarea-unmount', 'composition-lost', 'textarea-remount']);
    assert.match(lines[0], /sessionId=- /);

    lines.length = 0;
    guard.compositionStart(0);
    guard.afterComposition('draft-save', () => { saved += 1; });
    guard.focusChange('blur', 'to=div.sidebar windowFocused=1');
    assert.equal(guard.isComposing(), false);
    assert.equal(saved, 2);
    assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['compositionstart', 'blur', 'composition-lost']);
    assert.match(lines[1], /to=div\.sidebar windowFocused=1/);

    lines.length = 0;
    guard.attach(nodeB);
    guard.compositionStart(0);
    guard.attach(nodeA);
    assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['compositionstart', 'textarea-replaced']);
  });
});

test('rebaseInsert / rebaseReplace：推迟的插入 / 替换落到「现在」的文字上，后来打的字不丢', () => {
  /* 没变：和原来一样 */
  assert.deepEqual(rebaseInsert('abXYcd', 2, 4, 'abXYcd', 'P'), { text: 'abPcd', caret: 3 });
  /* 等的时候又在后面打了字：插在原位，选中的那段还在就替换，后面全留 */
  assert.deepEqual(rebaseInsert('abXY', 2, 4, 'abXYclick', 'P'), { text: 'abPclick', caret: 3 });
  assert.deepEqual(rebaseInsert('ab', 2, 2, 'abclick', 'P'), { text: 'abPclick', caret: 3 });
  /* 前面那段也被改了：接在末尾，一个字都不丢 */
  assert.deepEqual(rebaseInsert('ab', 2, 2, 'zz', 'P'), { text: 'zzP', caret: 3 });
  assert.equal(rebaseReplace('m1', '', 'm1'), '');
  assert.equal(rebaseReplace('m1', '', 'm1click'), 'click');
  assert.equal(rebaseReplace('m1', '', 'zz'), null);
});

describe('ChatInputBox 在 happy-dom 里：组字期间不被打断', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ime-composer-'));
  const entry = path.join(dir, 'entry.tsx');
  const comp = path.join(process.cwd(), 'src/renderer/components/ChatArea.tsx').replace(/\\/g, '/');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { ChatInputBox } from '${comp}';`,
    'export { React, createRoot, ChatInputBox };', 'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"' },
  });

  /* 浏览器全局：happy-dom 的 window；主进程那一侧换成记录器 */
  const win = new Window({ url: 'file:///app/index.html' });
  const diag: Array<{ scope: string; line: string }> = [];
  const uiWrites: Array<{ key: string; value: string | null }> = [];
  /** 粘贴落盘那一步由测试控制什么时候回来 */
  const pasteResolvers: Array<(v: { lines: number; chars: number; path: string } | null) => void> = [];
  (win as any).kiroApi = {
    logRendererDiag: (d: { scope: string; line: string }) => diag.push(d),
    savePasteText: () => new Promise((r) => { pasteResolvers.push(r); }),
  };
  (win as any).kiroUiState = { initial: {}, set: (key: string, value: string | null) => uiWrites.push({ key, value }) };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'HTMLElement', 'HTMLTextAreaElement', 'HTMLIFrameElement', 'Element', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'CompositionEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver', 'matchMedia']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const { React, createRoot, act, ChatInputBox } = createRequire(import.meta.url)(out);

  const noop = () => {};
  const baseProps = (over: Record<string, unknown> = {}) => ({
    sessionId: 's_1', isStreaming: false, isLooping: false, status: 'connected', sessionConnected: true, permissionMode: 'ask',
    onPermissionModeChange: noop, onSend: noop, onSteer: noop, canSteer: true, onCancel: noop, onStopLoop: noop, onQueueCommand: noop,
    /* 每次都是新数组 / 新对象：父组件 setSessions 重渲染时就是这样传下来的 */
    queuedMessages: [], restoredDraft: null, restoredInputDraft: null, onCancelQueuedMessage: noop, onEditQueuedMessage: noop,
    onMoveQueuedMessage: noop, commands: [], suggestions: [], onDropFiles: noop, onRemoveFile: noop, attachedFiles: [],
    onSlashPicker: noop, choiceChips: [], engineMode: null, enginePlan: null, permissionPending: null,
    ...over,
  });

  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (over?: Record<string, unknown>) => act(() => { root.render(React.createElement(ChatInputBox, baseProps(over))); });

  const nativeValue = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')!;
  const textarea = () => document.querySelector('textarea.composer-input') as HTMLTextAreaElement;
  /** 用户打字：走原生 setter（不经过下面的计数器）再派发 input —— 和真打字时浏览器做的一样 */
  const userTypes = (node: HTMLTextAreaElement, value: string) => act(() => {
    nativeValue.set!.call(node, value);
    node.dispatchEvent(new win.Event('input', { bubbles: true }) as any);
  });
  const composition = (node: HTMLTextAreaElement, type: string, data = '') => act(() => {
    const ev = new win.CompositionEvent(type, { bubbles: true, data });
    /* happy-dom 的 CompositionEvent 不收 data：补上（浏览器里 compositionend 的 data 就是这次上屏的字） */
    if ((ev as any).data !== data) Object.defineProperty(ev, 'data', { value: data });
    node.dispatchEvent(ev as any);
  });
  const draftWrites = () => uiWrites.filter((w) => w.key === 'kirolex-composer-drafts');

  test('打 clickhouse 的组字期间：重渲染 + 草稿定时器 + 会话列表更新都不碰 textarea；compositionend 后草稿照常保存', () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      render();
      const node = textarea();
      assert.ok(node, '输入框渲染出来了');
      node.focus();
      assert.equal(document.activeElement, node);

      /* 从这一刻起：程序（含 React）写 value / 选区 / focus / blur 都记下来 */
      const programWrites: string[] = [];
      const tracker = Object.getOwnPropertyDescriptor(node, 'value') || nativeValue;
      Object.defineProperty(node, 'value', {
        configurable: true,
        get() { return tracker.get!.call(this); },
        set(v: string) { programWrites.push(`value=${v}`); tracker.set!.call(this, v); },
      });
      const origSel = node.setSelectionRange.bind(node);
      node.setSelectionRange = ((a: number, b: number) => { programWrites.push(`select=${a},${b}`); origSel(a, b); }) as any;
      const focusEvents: string[] = [];
      node.addEventListener('focus', () => focusEvents.push('focus'));
      node.addEventListener('blur', () => focusEvents.push('blur'));
      uiWrites.length = 0;
      diag.length = 0;

      composition(node, 'compositionstart');
      const word = 'clickhouse';
      for (let i = 1; i <= word.length; i++) {
        composition(node, 'compositionupdate', word.slice(0, i));
        userTypes(node, word.slice(0, i));
        if (i === 3) render();                                         // 父组件重渲染（新的 props 身份）
        if (i === 5) act(() => { mock.timers.tick(350); });           // 草稿保存的 300ms 定时器到点
        if (i === 6) render({ queuedMessages: [], commands: [], suggestions: [] }); // 会话列表更新 / 侧栏重排 / 同步事件带来的重渲染
      }
      act(() => { mock.timers.tick(350); });

      assert.equal(textarea(), node, '还是同一个 textarea 节点（没有重新挂载）');
      assert.equal(node.value, word);
      assert.deepEqual(programWrites, [], '组字中 value / 选区没被程序改写');
      assert.deepEqual(focusEvents, [], '组字中没有 focus / blur');
      assert.equal(document.activeElement, node);
      assert.deepEqual(draftWrites(), [], '组字中草稿不存');
      const ime = diag.filter((d) => d.scope === 'ime').map((d) => d.line);
      assert.equal(ime.length, 1, `组字中只有 compositionstart 一行：${ime.join(' | ')}`);
      assert.match(ime[0], /^compositionstart sessionId=s_1 t=\S+ len=0$/);

      composition(node, 'compositionend', word);
      const saved = draftWrites();
      assert.equal(saved.length, 1, 'compositionend 之后草稿存了一次');
      assert.deepEqual(JSON.parse(saved[0].value!), { s_1: word });
      const end = diag.filter((d) => d.scope === 'ime').map((d) => d.line).at(-1)!;
      assert.match(end, /^compositionend sessionId=s_1 t=\S+ len=10 data=10 updates=10 dur=\d+ms deferred=draft-save$/);

      /* 组字结束后照常：再打一个字，300ms 后存 */
      userTypes(node, `${word} `);
      act(() => { mock.timers.tick(350); });
      assert.equal(draftWrites().length, 2);
      assert.deepEqual(programWrites, []);
      assert.deepEqual(focusEvents, []);
    } finally {
      mock.timers.reset();
    }
  });

  test('组字中到来的交接草稿（取消排队 / 被打断的那一轮）推迟到 compositionend 之后才填进输入框', () => {
    render({ sessionId: 's_2' });
    const node = textarea();
    node.focus();
    diag.length = 0;
    composition(node, 'compositionstart');
    userTypes(node, 'cli');
    render({ sessionId: 's_2', restoredInputDraft: { id: 7, text: '被打断的那一句', sessionId: 's_2' }, onConsumeRestoredInputDraft: noop });
    assert.equal(node.value, 'cli', '组字中不改');
    assert.ok(diag.some((d) => /^program-value sessionId=s_2 .* src=handoff-input-draft deferred=1$/.test(d.line)), diag.map((d) => d.line).join(' | '));
    composition(node, 'compositionend', 'cli');
    assert.equal(node.value, '被打断的那一句', '组字结束后照旧填进去');
    assert.equal(textarea(), node);
  });

  test('组字中到来的交接，组字结束前输入框已经切到别的会话：不把它填进新会话、也不算取走；切回原会话照常填进去', () => {
    const consumed: number[] = [];
    const handoff = { id: 9, text: 'A 会话被打断的那一句', sessionId: 's_a' };
    const onConsume = (id: number) => consumed.push(id);
    render({ sessionId: 's_a' });
    const node = textarea();
    node.focus();
    diag.length = 0;
    composition(node, 'compositionstart');
    userTypes(node, 'cli');
    render({ sessionId: 's_a', restoredInputDraft: handoff, onConsumeRestoredInputDraft: onConsume });
    assert.equal(node.value, 'cli');
    /* 组字中切到 B（B 有自己的草稿） */
    render({ sessionId: 's_b', restoredInputDraft: handoff, onConsumeRestoredInputDraft: onConsume });
    userTypes(node, 'B 的字');
    composition(node, 'compositionend', '');
    assert.equal(node.value, 'B 的字', 'A 的交接没有盖掉 B 的输入框');
    assert.deepEqual(consumed, [], '交接还留在 A 上');
    assert.ok(diag.some((d) => /^program-skipped sessionId=s_b .* src=handoff-input-draft from=s_a reason=session-changed$/.test(d.line)), diag.map((d) => d.line).join(' | '));
    /* 切回 A：照常填进去、取走 */
    render({ sessionId: 's_a', restoredInputDraft: handoff, onConsumeRestoredInputDraft: onConsume });
    assert.equal(node.value, handoff.text);
    assert.deepEqual(consumed, [9]);
  });

  const big = Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n');
  /** 粘贴一大段（会折叠成占位符、先落盘）。同步的 act：异步 act 在打包后的 React 里会开一个 MessageChannel，测试进程退不出去 */
  const pasteBig = (node: HTMLTextAreaElement) => act(() => {
    const ev = new win.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { items: [], files: [], getData: (t: string) => (t === 'text/plain' ? big : '') } });
    node.dispatchEvent(ev as any);
  });
  /** 最早那次粘贴的落盘回来了 */
  const savedPaste = async () => {
    pasteResolvers.shift()!({ lines: 100, chars: big.length, path: 'C:/x/paste.txt' });
    await new Promise((r) => setImmediate(r));
  };

  test('粘贴落盘的结果在组字中回来：推迟到组字结束，对着那时框里的字插，组字期间新打的字不丢', async () => {
    render({ sessionId: 's_p' });
    const node = textarea();
    node.focus();
    userTypes(node, 'ab');
    node.setSelectionRange(2, 2);
    pasteBig(node);
    assert.equal(pasteResolvers.length, 1, '粘贴在等落盘');
    composition(node, 'compositionstart');
    userTypes(node, 'abcl');
    await savedPaste();
    assert.equal(node.value, 'abcl', '组字中不插');
    userTypes(node, 'abclick');
    composition(node, 'compositionend', 'click');
    assert.equal(node.value, 'ab[ 粘贴 #1 · 100 行 ]click', '插在原位，组字期间打的 click 还在');
  });

  test('连着粘了两大段，两次落盘结果都在组字中回来：组字结束后两段按先后都在、组字期间打的字也在', async () => {
    render({ sessionId: 's_q' });
    const node = textarea();
    node.focus();
    userTypes(node, 'xy');
    node.setSelectionRange(2, 2);
    pasteBig(node);
    pasteBig(node);
    assert.equal(pasteResolvers.length, 2, '两次都在等落盘');
    composition(node, 'compositionstart');
    userTypes(node, 'xycl');
    await savedPaste();
    await savedPaste();
    assert.equal(node.value, 'xycl', '组字中不插');
    userTypes(node, 'xyclick');
    composition(node, 'compositionend', 'click');
    assert.equal(node.value, 'xy[ 粘贴 #1 · 100 行 ][ 粘贴 #2 · 100 行 ]click', '两段都在、按先后，click 也在');
  });

  test('收尾', () => {
    act(() => root.unmount());
    win.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

test('接线：ChatInputBox 的 textarea 用 useImeGuard 的 ref 和组字事件；草稿保存走 afterComposition；[ime] 进主日志白名单', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ChatArea.tsx'), 'utf8');
  const box = src.slice(src.indexOf('export const ChatInputBox = memo<'), src.indexOf('<div className="composer-toolbar">'));
  assert.match(box, /const ime = useImeGuard\(sessionId, textareaRef\);/);
  assert.match(box, /ref=\{ime\.ref\}\s+className="composer-input"/);
  assert.match(box, /ime\.guard\.afterComposition\('draft-save'/);
  for (const ev of ['onCompositionStart', 'onCompositionUpdate', 'onCompositionEnd', 'onFocus', 'onBlur']) assert.ok(box.includes(`${ev}=`), ev);
  /* 组字中会改 value / 选区 / 焦点的几处都过 imeProgram（回复里的选项按钮不用：点按钮本身就先结束了组字） */
  for (const label of ['slash-accept', 'suggestion-chip', 'handoff-queue-draft', 'handoff-input-draft', 'handoff-focus', 'paste-insert', 'paste-caret', 'paste-handoff']) {
    assert.ok(box.includes(`imeProgram('${label}'`), label);
  }
  assert.doesNotMatch(box, /\n\s*textareaRef\.current\?\.focus\(\);\n\s*\}, \[\]\);/, '没有绕过 guard 的 focus');
  assert.match(fs.readFileSync(path.join(process.cwd(), 'src/main/rendererDiag.ts'), 'utf8'), /RENDERER_DIAG_SCOPES = \['rendererlag', 'ctxmenu', 'ime'\]/);
  assert.match(fs.readFileSync(path.join(process.cwd(), 'src/main/preload.ts'), 'utf8'), /scope: 'rendererlag' \| 'ctxmenu' \| 'ime'/);
});
