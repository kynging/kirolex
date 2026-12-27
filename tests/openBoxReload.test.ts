import assert from 'node:assert/strict';
import { describe, test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

/**
 * 第 21 轮（2026-12-27）：「修改过程中会打断正在写的 comment」。
 *
 * 真的 ReviewPane（esbuild 打包、happy-dom 里渲染）+ 一个照 PdfView 接口做的替身（真 PdfView 要 pdf.js / canvas）：替身和 PdfView
 * 一样在滚动容器里放一个不随页重画的 `.pv-open-layer`、每页一个文字层、页底下一栏，按 `onTexts` 交页文字。
 * 模拟 Word 实时改：前一条意见改完文档 → `changedAt` 变 → ReviewPane 重取 PDF（新的一份）→ 页文字先清空（`setPageTexts(null)`）→ 新文字到了。
 * 守的是：正在写的框**是同一个 DOM 节点**、写好的字不变；原文被改掉后框还在、顶上有「这段原文已被改动」和两个选项；组字中不挪位置。
 */
const abs = (p: string) => path.join(process.cwd(), p).replace(/\\/g, '/');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-box-'));
after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

/* PdfView 的替身：只做 ReviewPane 用到的那几件事 */
const FAKE_PDFVIEW = `
import React, { useEffect, useRef } from 'react';
const fake = (globalThis as any).__fake;
export const quoteSpot = () => undefined;
export const PdfView = (props: any) => {
  const { bytes, quoteLayer, belowFor } = props;
  const layerRef = useRef<HTMLDivElement | null>(null);
  const qlRef = useRef(quoteLayer);
  qlRef.current = quoteLayer;
  fake.props = props;
  useEffect(() => { qlRef.current?.onOpenLayer?.(layerRef.current); return () => qlRef.current?.onOpenLayer?.(null); }, []);
  /* 新的一份字节：等测试说「文字层排好了」再交页文字（真 PdfView 是 pdf.js 解析完、取完文字才交） */
  useEffect(() => { fake.emitTexts = () => { if (fake.emitted === bytes) return; fake.emitted = bytes; qlRef.current?.onTexts(fake.texts, bytes); }; }, [bytes]);
  return (
    <div className="rv-pdf">
      <div className="rv-pdf-pages">
        <div className="pv-open-layer" ref={layerRef} />
        {fake.texts.map((tx: string, i: number) => (
          <div className="rv-pdf-row" key={i}>
            <div className="rv-pdf-cell">
              <div className="pv-pdf-box">
                <div className="textLayer" data-quote-page={i + 1}>{tx}</div>
                <div className="fake-marks">{(quoteLayer?.marksFor(i + 1) || []).map((m: any) => <span key={m.key} data-mark={m.key} data-active={m.active ? '1' : '0'} />)}</div>
              </div>
              <div className="rv-pdf-below">{belowFor?.(i + 1)}</div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
};
`;

describe('框开着时文档重载：框不卸载、草稿不变；原文被改后框还在并带提示；组字中不挪', async () => {
  const esbuild = await import('esbuild');
  const { Window } = await import('happy-dom');
  const fakePath = path.join(dir, 'FakePdfView.tsx');
  fs.writeFileSync(fakePath, FAKE_PDFVIEW);
  const entry = path.join(dir, 'entry.tsx');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { ReviewPane } from '${abs('src/renderer/components/ReviewPane.tsx')}';`,
    `import { LangProvider } from '${abs('src/renderer/hooks/useLang.tsx')}';`,
    'export { React, createRoot, ReviewPane, LangProvider };',
    'export const act = React.act;',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.css': 'empty', '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"development"' },
    plugins: [{
      name: 'fake-pdfview',
      setup(b) {
        b.onResolve({ filter: /^\.\/PdfView$/ }, (a) => (a.importer.replace(/\\/g, '/').endsWith('components/ReviewPane.tsx') ? { path: fakePath } : undefined));
        b.onResolve({ filter: /\?url$/ }, () => ({ path: 'url-stub', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default "";', loader: 'js' }));
      },
    }],
  });

  const win = new Window({ url: 'file:///app/index.html' });
  (win as any).kiroUiState = { initial: {}, set: () => {} };
  /* 文档的几版（每页一段文字）。选中的那段是「规范客户服务流程」 */
  const V1 = ['第一条 为提高客户满意度，规范客户服务流程，明确各部门职责，根据公司实际情况，制定本规定。'];
  /* 开头加了几个字（离选中那段较远，上下文照样对得上）：原文还在，位置挪了 */
  const V2 = [`（修订稿）${V1[0]}`];
  const V3 = ['第一条 为提高客户满意度，统一服务标准，明确各部门职责，根据公司实际情况，制定本规定。'];   // 原文被改掉了
  const fake: any = { texts: V1, version: 1 };
  (globalThis as any).__fake = fake;
  const sent: string[] = [];
  const api: any = {
    /* `fake.fail`：这一次转换失败（模拟重载失败） */
    previewDeck: async () => (fake.fail ? { ok: false, why: '转换器这一次没跑成（测试）' } : { ok: true, pdf: `v${fake.version}.pdf`, pages: 1, notes: null, editable: false, pdfHash: `h${fake.version}` }),
    previewPdfBytes: async () => ({ ok: true, base64: Buffer.from(`pdf-v${fake.version}`).toString('base64') }),
    reviewBackupFile: async () => ({ ok: true }),
    getBusyMap: async () => ({}),
    onSessionBusy: () => () => {},
    onAssistantFinal: () => () => {},
    onWorkspaceFileChanged: () => () => {},
    revisionGet: async () => null,
    revisionWriter: async () => null,
    revisionPending: async () => ({}),
  };
  (win as any).kiroApi = new Proxy(api, { get: (o, k) => (k in o ? o[k] : async () => ({ ok: true })) });
  /* 选区量出来的位置：happy-dom 没有排版 —— 按选中那段在文字节点里的偏移给一个矩形（偏移变了位置就变） */
  (win as any).Range.prototype.getClientRects = function () {
    const x = this.startOffset * 10;
    return [{ left: x, top: 100, right: x + 80, bottom: 120, width: 80, height: 20, x, y: 100 }];
  };
  const g = globalThis as any;
  for (const key of ['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLTextAreaElement', 'HTMLInputElement', 'Element', 'Node', 'Text', 'Event', 'KeyboardEvent', 'MouseEvent', 'FocusEvent', 'InputEvent', 'CompositionEvent', 'CustomEvent', 'getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame', 'MutationObserver', 'ResizeObserver', 'matchMedia', 'NodeFilter', 'getSelection', 'atob', 'btoa']) {
    const value = key === 'window' ? win : (win as any)[key];
    if (value === undefined) continue;
    Object.defineProperty(g, key, { value: typeof value === 'function' && /^[a-z]/.test(key) ? value.bind(win) : value, configurable: true, writable: true });
  }
  /*
    happy-dom 没有排版：给框要用到的那几样一个确定的尺寸 —— 滚动容器（可见区 1000×300，内容 1000×2000）、
    框本身（宽 440，高 `layout.floatH`，测试里改它模拟「框变高了」）。ResizeObserver 由测试手动触发（`fireResize`）。
  */
  const layout = { floatH: 120 };
  const HE = (win as any).HTMLElement.prototype;
  const rectOf = (x: number, y: number, w: number, h: number) => ({ left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, x, y });
  const baseRect = HE.getBoundingClientRect;
  HE.getBoundingClientRect = function (this: any) {
    if (this.classList?.contains('rv-pdf-pages')) return rectOf(0, 0, 1000, 300);
    if (this.classList?.contains('pv-quote-float')) return rectOf(0, 0, 440, layout.floatH);
    if (this.classList?.contains('pv-open-layer')) return rectOf(0, 0, 1000, 0);
    return baseRect.call(this);
  };
  const dim = (name: string, pick: (el: any) => number | undefined) => {
    const base = Object.getOwnPropertyDescriptor(HE, name) || Object.getOwnPropertyDescriptor((win as any).Element.prototype, name);
    Object.defineProperty(HE, name, { configurable: true, get(this: any) { const v = pick(this); return v ?? (base?.get ? base.get.call(this) : 0); } });
  };
  dim('clientWidth', (el) => (el.classList?.contains('rv-pdf-pages') ? 1000 : undefined));
  dim('clientHeight', (el) => (el.classList?.contains('rv-pdf-pages') ? 300 : undefined));
  dim('scrollWidth', (el) => (el.classList?.contains('rv-pdf-pages') ? 1000 : undefined));
  dim('scrollHeight', (el) => (el.classList?.contains('rv-pdf-pages') ? 2000 : el.classList?.contains('pv-quote-float') ? layout.floatH : undefined));
  const resizeCbs = new Set<() => void>();
  g.ResizeObserver = (win as any).ResizeObserver = class { cb: () => void; constructor(cb: () => void) { this.cb = cb; } observe() { resizeCbs.add(this.cb); } disconnect() { resizeCbs.delete(this.cb); } };
  const fireResize = async () => { await act(async () => { for (const cb of [...resizeCbs]) cb(); }); };
  if (!g.CSS) g.CSS = { escape: (s: string) => s };
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const req = createRequire(import.meta.url);
  const mod = req(out);
  const { React, createRoot, act, ReviewPane, LangProvider } = mod;

  const doc = win.document;
  const host = doc.createElement('div');
  doc.body.appendChild(host);
  const root = createRoot(host);
  const PATH = 'C:/demo/客户服务管理规定.docx';
  const render = (changedAt: number) => root.render(React.createElement(LangProvider, { lang: 'zh' },
    React.createElement(ReviewPane, { path: PATH, sessionId: 's1', changedAt, onSubmit: (p: string) => { sent.push(p); } })));
  const settle = async (n = 6) => { for (let i = 0; i < n; i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
  /** 文档重载：盘上换成下一版 → changedAt 变 → ReviewPane 重取 PDF（页文字先清空）→ 稍后文字层排好、交新文字 */
  let changed = 1;
  const reload = async (texts: string[], beforeTexts?: () => void) => {
    fake.version += 1;
    changed += 1;
    await act(async () => { render(changed); });
    await settle();
    beforeTexts?.();
    fake.texts = texts;
    await act(async () => { fake.emitTexts(); });
    await settle();
  };
  const box = () => doc.querySelector('.pv-open-layer textarea') as any;
  const anchorOf = () => (doc.querySelector('.pv-open-layer .pv-open-box') as any)?.getAttribute('data-anchor');
  /** 框**实际**摆在哪：浮层的 style（left / top / 限宽限高）+ 上下；textarea 前面有几个元素（提示行插进来会把它往下推） */
  const floatAt = () => {
    const el = doc.querySelector('.pv-open-layer .pv-quote-float') as any;
    return el ? `${el.getAttribute('style')}|${el.className}` : null;
  };
  const textareaAt = () => {
    const ta = box();
    const fl = doc.querySelector('.pv-open-layer .pv-quote-float') as any;
    if (!ta || !fl) return null;
    /* 从浮层到 textarea 一路上，前面每一层有几个兄弟 —— 前面多插了东西这个就变 */
    const path: number[] = [];
    for (let n: any = ta; n && n !== fl; n = n.parentElement) { let k = 0; for (let p = n.previousElementSibling; p; p = p.previousElementSibling) k += 1; path.push(k); }
    return path.join('/');
  };
  const typeInto = async (el: any, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor((win as any).HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(el, value);
      el.dispatchEvent(new (win as any).Event('input', { bubbles: true }));
    });
  };

  /* 不管哪一步失败都收干净（不然 happy-dom 的窗口、esbuild 的进程留着，测试进程退不出去） */
  after(async () => {
    try { await act(async () => { root.unmount(); }); } catch {}
    win.close();
    await esbuild.stop();
    for (const h of (process as any)._getActiveHandles()) if (h?.constructor?.name === 'MessagePort') h.close();
  });

  let ta0: any = null;
  test('打开：框在不随页重画的 pv-open-layer 上（不在页底下那一栏），草稿在框里', async () => {
    await act(async () => { render(changed); });
    await settle();
    await act(async () => { fake.emitTexts(); });
    await settle();
    /* 选中「规范客户服务流程」→ 工具条 → 💬 改这里 */
    const quote = '规范客户服务流程';
    const start = V1[0].indexOf(quote);
    await act(async () => { fake.props.quoteLayer.onSelect({ page: 1, start, end: start + quote.length, text: V1[0], rect: { left: 100, top: 100, right: 180, bottom: 120 } }); });
    await settle(2);
    const barBtn = doc.querySelector('.rv-quote-bar button') as any;
    assert.ok(barBtn, '选中之后没有工具条');
    await act(async () => { barBtn.click(); });
    await settle();
    ta0 = box();
    assert.ok(ta0, '框没出在 pv-open-layer 上');
    ta0.__kxTag = 'mine';
    await typeInto(ta0, '改成「统一服务标准」');
    assert.equal(ta0.value, '改成「统一服务标准」');
    assert.equal(doc.querySelectorAll('.rv-pdf-below textarea').length, 0);
    assert.ok(anchorOf(), '框没有按选区摆');
  });

  /* 注意：describe 体里的 await 会在所有 test 之前跑完 —— 每一步的重载都放进各自的 test 里，按顺序一步步来 */
  test('重载（页文字先清空再给新值）：框是同一个 DOM 节点、字不变；核对期间沿用上一次的位置，新文字到了挪到新位置', async () => {
    const anchorV1 = anchorOf();
    let midReload: any = null;
    let midValue = '';
    let midAnchor: string | null = null;
    let midTexts: unknown = 'unset';
    await reload(V2, () => {
      /* 页文字清空了、新文字还没到的这一段：框也必须还在（以前这时退到页底下那一栏，重新挂载） */
      midReload = box();
      midValue = midReload?.value;
      midAnchor = anchorOf();
      midTexts = doc.querySelector('.fake-marks [data-active="1"]');
    });
    /* 真的经过了「页文字清空」那一段：正在写的那条的高亮此刻不在（located 是空的） */
    assert.ok(midTexts === null, '没有经过页文字清空的那一段');
    assert.equal(midAnchor, anchorV1, '核对期间框没有沿用上一次的位置');
    assert.ok(midReload === ta0, '页文字清空期间框被卸载 / 换了节点');
    assert.equal(midValue, '改成「统一服务标准」');
    const ta = box();
    assert.ok(ta === ta0, '新文字到了之后框被重建');
    assert.equal(ta.__kxTag, 'mine');
    assert.equal(ta.value, '改成「统一服务标准」');
    assert.equal(doc.querySelectorAll('.rv-pdf-below textarea').length, 0);
    assert.ok(doc.querySelector('.rv-box-gone') === null, '提示还在');
    /* V2 里这段字往后挪了（开头多了几个字）：框跟着锚点挪 */
    assert.notEqual(anchorOf(), anchorV1);
  });

  test('框开着 → 这一次重载失败 → 再重载成功：框始终是同一个节点、字不变；失败时照旧显示上一版、原因在最下面一行，不换成整页错误', async () => {
    const value = box().value;
    const bytesBefore = fake.props.bytes;
    fake.fail = true;
    await reload(fake.texts);
    assert.ok(box() === ta0, '重载失败时框被卸载 / 换了节点');
    assert.equal(box().value, value);
    assert.ok(doc.querySelector('.rv-review-blocked') === null, '换成了整页错误界面');
    assert.ok(fake.props.bytes === bytesBefore, '上一版没留着');
    const warn = doc.querySelector('.rv-reload-why') as any;
    assert.ok(warn, '没有说重载失败');
    assert.match(warn.textContent, /最新一版没能加载出来（转换器这一次没跑成（测试））/);
    /* 再变一次、这次成功：新一版换上，失败那一行消失，框还是那一个 */
    fake.fail = false;
    await reload(fake.texts);
    assert.ok(box() === ta0, '重载成功后框被重建');
    assert.equal(box().value, value);
    assert.ok(fake.props.bytes !== bytesBefore, '重试成功后新一版没换上');
    assert.ok(doc.querySelector('.rv-reload-why') === null, '成功之后失败提示还在');
  });

  test('组字中会话改完了文档：新一版先不换上（页 / 讲稿 / 标记都不重排、框不挪）；组字结束才换上、框再挪', async () => {
    const before = anchorOf();
    const bytesBefore = fake.props.bytes;
    await act(async () => { ta0.dispatchEvent(new (win as any).Event('compositionstart', { bubbles: true })); });
    /* 原文还在、位置又挪了（再往前插几个字） */
    const V2b = [`（第二稿）${V2[0]}`];
    await reload(V2b);
    assert.ok(fake.props.bytes === bytesBefore, '组字中就把新一版换上了');
    assert.ok(box() === ta0, '框换了节点');
    assert.equal(anchorOf(), before, '组字中框被挪了');
    await act(async () => { ta0.dispatchEvent(new (win as any).Event('compositionend', { bubbles: true })); });
    await settle();
    assert.ok(fake.props.bytes !== bytesBefore, '组字结束后新一版没换上');
    await act(async () => { fake.emitTexts(); });
    await settle();
    assert.notEqual(anchorOf(), before, '组字结束后没有按新位置摆');
    assert.ok(box() === ta0, '框换了节点');
  });

  test('组字中原文被改掉、框又变高：浮层实际的位置 / 上下 / 限高不变，提示行先不插（textarea 不被往下推）；组字结束才出提示、才重摆', async () => {
    const at0 = floatAt();
    const ta0At = textareaAt();
    assert.ok(at0 && ta0At, '框没摆出来');
    assert.doesNotMatch(at0!, /max-height|capped/);
    /*
      新一版在组字**之前**就换上了、它的页文字在组字**中间**才到（真 PdfView 解析 / 取文字要一会儿）—— 文字一到发现原文被改掉了。
      这种「换上」挡不住，框自己得冻住、提示行得等。
    */
    fake.version += 1;
    changed += 1;
    await act(async () => { render(changed); });
    await settle();
    await act(async () => { ta0.dispatchEvent(new (win as any).Event('compositionstart', { bubbles: true })); });
    fake.texts = ['（第三稿）第一条 为提高客户满意度，全部重新写过，明确各部门职责，根据公司实际情况，制定本规定。'];
    await act(async () => { fake.emitTexts(); });
    await settle();
    /* 框自己又变高了（字多了一行）：下面放不下、上面也放不下 → 不冻住的话会限高（capped） */
    layout.floatH = 400;
    await fireResize();
    await settle(2);
    assert.ok(box() === ta0, '框换了节点');
    assert.equal(floatAt(), at0, '组字中浮层被重摆了');
    assert.equal(textareaAt(), ta0At, '组字中 textarea 的位置变了');
    assert.ok(doc.querySelector('.pv-open-layer .rv-box-gone') === null, '组字中就插了提示行');
    await act(async () => { ta0.dispatchEvent(new (win as any).Event('compositionend', { bubbles: true })); });
    await settle(2);
    await fireResize();
    await settle(2);
    assert.ok(doc.querySelector('.pv-open-layer .rv-box-gone'), '组字结束后没有出提示');
    assert.notEqual(floatAt(), at0, '组字结束后没有按最新的重摆');
    assert.match(floatAt()!, /capped/);
    assert.ok(box() === ta0, '框换了节点');
    layout.floatH = 120;
    await fireResize();
    await settle(2);
  });

  test('原文被改掉、找不到了：框还在（同一个节点、字不变），留在原处，顶上「这段原文已被改动」+「对新内容重新选择」「改成对这一页的意见」；没有自动发出去', async () => {
    const anchorBeforeGone = anchorOf();
    await reload(V3);
    const ta = box();
    assert.ok(ta === ta0, '框换了节点');
    assert.equal(ta.value, '改成「统一服务标准」');
    assert.equal(anchorOf(), anchorBeforeGone, '原文找不到时框被挪走了');
    const gone = doc.querySelector('.pv-open-layer .rv-box-gone') as any;
    assert.ok(gone, '没有「原文已被改动」的提示');
    assert.match(gone.textContent, /这段原文已被改动/);
    const labels = Array.from(gone.querySelectorAll('button')).map((b: any) => b.textContent);
    assert.deepEqual(labels, ['对新内容重新选择', '改成对这一页的意见']);
    assert.equal(sent.length, 0);
  });

  test('对新内容重新选择：写好的字留着，选一段新的字之后挂到那里（同一个框，提示消失）', async () => {
    const gone = doc.querySelector('.pv-open-layer .rv-box-gone') as any;
    await act(async () => { (gone.querySelectorAll('button')[0] as any).click(); });
    await settle(2);
    assert.match((doc.querySelector('.rv-box-gone') as any).textContent, /重新选/);
    const q2 = '统一服务标准';
    const s2 = V3[0].indexOf(q2);
    await act(async () => { fake.props.quoteLayer.onSelect({ page: 1, start: s2, end: s2 + q2.length, text: V3[0], rect: { left: 0, top: 0, right: 1, bottom: 1 } }); });
    await settle();
    assert.ok(doc.querySelector('.rv-quote-bar') === null, '重新选择时不该出工具条');
    assert.ok(box() === ta0, '框换了节点');
    assert.equal(box().value, '改成「统一服务标准」');
    assert.equal(doc.querySelector('.rv-box-gone'), null);
    assert.ok(doc.querySelector('.fake-marks [data-active="1"]'), '新选区上没有高亮');
  });

  test('改成对这一页的意见：字带着原文并进这一页的 💬 框，选区框关掉', async () => {
    /* 再改一次文档，让新挂上的那段也找不到 */
    await reload(['第一条 全部重写了。']);
    const gone = doc.querySelector('.pv-open-layer .rv-box-gone') as any;
    assert.ok(gone);
    await act(async () => { (gone.querySelectorAll('button')[1] as any).click(); });
    await settle();
    assert.ok(box() === null, '选区框还开着');
    const page = doc.querySelector('.rv-pdf-below textarea') as any;
    assert.ok(page, '页级的 💬 框没打开');
    assert.match(page.value, /统一服务标准/);
    assert.match(page.value, /改成「统一服务标准」/);
    assert.equal(sent.length, 0);
  });

  test('页级 💬 框开着时重载：同一个节点、字不变（行按页号排，不随新文档重建）', async () => {
    const page0 = doc.querySelector('.rv-pdf-below textarea') as any;
    page0.__kxTag = 'page';
    const v = page0.value;
    await reload(['第一条 又改了一次。']);
    const page1 = doc.querySelector('.rv-pdf-below textarea') as any;
    assert.ok(page1 === page0, '页级框换了节点');
    assert.equal(page1.value, v);
    /* 有框开着：告诉 PdfView 别自动换视图（换到修订视图会卸掉页底下的框） */
    assert.equal(fake.props.editing, true);
    /* 这一页上有框开着：告诉 PdfView 页没了也留着这一行（真 PdfView 的那一半见 openBoxPdfView.test.ts） */
    assert.equal(fake.props.keepPage, 1);
  });

});
