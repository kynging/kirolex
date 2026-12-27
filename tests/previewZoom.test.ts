import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  ZOOM_STEPS, ZOOM_MIN, ZOOM_MAX, zoomFactor, stepZoom, wheelZoom, zoomPercent, anchorScroll, previewZoomKey,
  readZoomStore, writeZoomStore, PREVIEW_ZOOM_KEEP,
} from '../src/renderer/previewZoom.ts';

/** 预览栏原地缩放（2026-12-25：「review 现在无法缩放」）。 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

describe('档位、−/＋、滚轮', () => {
  test('下拉档位：50% 75% 100% 125% 150% 200% 300%（另加「适合宽度」）', () => {
    assert.deepEqual([...ZOOM_STEPS], [0.5, 0.75, 1, 1.25, 1.5, 2, 3]);
    assert.equal(ZOOM_MIN, 0.5);
    assert.equal(ZOOM_MAX, 3);
  });
  test('适合宽度 = 1 倍；别的按数（夹在 50%–300%）', () => {
    assert.equal(zoomFactor('fit'), 1);
    assert.equal(zoomFactor(1.5), 1.5);
    assert.equal(zoomFactor(9), 3);
    assert.equal(zoomFactor(0.1), 0.5);
  });
  test('＋ / − 跳到下一档 / 上一档；从适合宽度出发按 100% 算；到头停住', () => {
    assert.equal(stepZoom('fit', 1), 1.25);
    assert.equal(stepZoom('fit', -1), 0.75);
    assert.equal(stepZoom(1.1, 1), 1.25);
    assert.equal(stepZoom(1.1, -1), 1);
    assert.equal(stepZoom(3, 1), 3);
    assert.equal(stepZoom(0.5, -1), 0.5);
  });
  test('Ctrl/⌘ + 滚轮：往上滚放大、往下滚缩小；捏合的小 delta 缩得细；夹在范围里', () => {
    assert.ok(wheelZoom(1, -100) > 1.2);
    assert.ok(wheelZoom(1, 100) < 0.8);
    const pinch = wheelZoom(1, -3);
    assert.ok(pinch > 1 && pinch < 1.02);
    assert.equal(wheelZoom(3, -500), 3);
    assert.equal(wheelZoom(0.5, 500), 0.5);
  });
  test('显示：适合宽度给 null（显示「适合宽度」），别的是百分比', () => {
    assert.equal(zoomPercent('fit'), null);
    assert.equal(zoomPercent(1.25), '125%');
    assert.equal(zoomPercent(1.284), '128%');
  });
});

describe('缩放后保持阅读位置（以指针 / 视口中心为锚）', () => {
  test('锚点下面那一点缩放前后在屏幕上不动', () => {
    /* 内容里 y = 1000 的那一点在可见区域 y = 200 处（scrollTop 800）；放大 2 倍后它在内容 2000，滚到 1800 它还在 200 */
    assert.deepEqual(anchorScroll({ left: 0, top: 800, px: 100, py: 200, ratio: 2 }), { left: 100, top: 1800 });
    /* 缩小：不滚成负的 */
    assert.deepEqual(anchorScroll({ left: 0, top: 10, px: 0, py: 300, ratio: 0.5 }), { left: 0, top: 0 });
  });
});

describe('按（会话, 文件）记住', () => {
  test('键是 会话 + 文件；读的时候坏值当没有', () => {
    assert.equal(previewZoomKey('s1', 'C:/a.docx'), 's1\nC:/a.docx');
    assert.equal(previewZoomKey(undefined, 'C:/a.docx'), '\nC:/a.docx');
    assert.deepEqual(readZoomStore(null), {});
    assert.deepEqual(readZoomStore('坏的'), {});
    assert.deepEqual(readZoomStore(JSON.stringify({ a: 1.5, b: 'x', c: 99 })), { a: 1.5, c: 3 });
  });
  test('写：适合宽度 = 删掉这一格（新打开的文件默认就是它）；别的会话 / 别的文件不动；记太多丢最早的', () => {
    let m = writeZoomStore({}, 's1\na', 1.5);
    m = writeZoomStore(m, 's2\na', 2);
    assert.deepEqual(m, { 's1\na': 1.5, 's2\na': 2 });
    m = writeZoomStore(m, 's1\na', 'fit');
    assert.deepEqual(m, { 's2\na': 2 });
    let big: Record<string, number> = {};
    for (let i = 0; i < PREVIEW_ZOOM_KEEP + 5; i += 1) big = writeZoomStore(big, `k${i}`, 1.25);
    assert.equal(Object.keys(big).length, PREVIEW_ZOOM_KEEP);
    assert.ok(!('k0' in big));
    assert.ok(`k${PREVIEW_ZOOM_KEEP + 4}` in big);
  });
});

describe('接线', () => {
  const APP = read('src/renderer/App.tsx');
  const PV = read('src/renderer/components/PdfView.tsx');
  const CTL = read('src/renderer/components/PreviewZoomControl.tsx');
  const CSS = read('src/renderer/styles/global.css');
  test('预览栏工具条有缩放控件：−、下拉（适合宽度 + 各档位）、＋', () => {
    assert.ok(APP.includes('<PreviewZoomControl'));
    assert.ok(CTL.includes("<option value=\"fit\">{t('Fit width')}</option>"));
    assert.ok(CTL.includes('{ZOOM_STEPS.map((s) => <option key={s} value={String(s)}>{Math.round(s * 100)}%</option>)}'));
    assert.ok(CTL.includes('onClick={() => onChange(stepZoom(value, -1))}'));
    assert.ok(CTL.includes('onClick={() => onChange(stepZoom(value, 1))}'));
  });
  test('Ctrl/⌘ + 滚轮在预览栏里被拦下（不冒到窗口的界面缩放），改的是预览的缩放比', () => {
    const wheel = APP.slice(APP.indexOf('const onPreviewWheel = '), APP.indexOf('\n    };\n', APP.indexOf('const onPreviewWheel = ')));
    assert.ok(wheel.includes('if (!e.ctrlKey && !e.metaKey) return;'));
    assert.ok(wheel.includes('e.preventDefault();'));
    assert.ok(wheel.includes('e.stopPropagation();'));
    assert.ok(!wheel.includes('uiZoom'));
    assert.ok(APP.includes("body.addEventListener('wheel', onPreviewWheel, { passive: false, capture: true });"));
  });
  test('Ctrl/⌘ + = / − / 0：焦点在预览栏里时给预览缩放，不在时照旧是界面缩放', () => {
    const keys = APP.slice(APP.indexOf("const off = (window as any).kiroApi?.onUiZoomKey?.("), APP.indexOf('return () => { try { off?.(); }', APP.indexOf("const off = (window as any).kiroApi?.onUiZoomKey?.(")));
    assert.ok(keys.includes('if (previewZoomKeyRef.current?.(action)) return;'));
    assert.ok(keys.indexOf('previewZoomKeyRef') < keys.indexOf('stepUiZoom('));
  });
  test('按（会话, 文件）读写；新打开的文件默认适合宽度', () => {
    assert.ok(APP.includes('const previewZoomVal: ZoomValue = previewZoomAt(previewZoomKey(fileViewer?.ownerSessionId, fileViewer?.path || \'\'));'));
    assert.ok(APP.includes('uiSet(PREVIEW_ZOOM_STORE, JSON.stringify(next));'));
  });
  test('PDF：页宽 = 缩放比 × 适合宽度，canvas 按停下来之后的宽度重画（不是 CSS transform 拉伸）', () => {
    const page = PV.slice(PV.indexOf('const PdfPage'), PV.indexOf('\n  return (\n', PV.indexOf('const PdfPage')));
    assert.ok(page.includes('const width = Math.round(fitWidth * zoom.z);'));
    assert.ok(page.includes('const drawWidth = Math.round(fitWidth * zoom.draw);'));
    /* 画的那一段按停下来之后的宽度（它里面的 width 就是 drawWidth），乘 dpr 重画位图 */
    assert.ok(page.includes('const width = drawWidth;'));
    assert.ok(page.includes('const viewport = page.getViewport({ scale: (drawWidth / base.width) * dpr });'));
    assert.ok(page.includes('}, [doc, index, drawWidth, near]);'));
    /* 页那一格放大时按页宽给死（超出就横着滚） */
    assert.ok(PV.includes('const pageW = Math.round(col.pageW * zoom.z);'));
    assert.ok(PV.includes("const cellStyle: React.CSSProperties | undefined = zoomed ? { flex: '0 0 auto', width: pageW + col.colW + 2 } : undefined;"));
    assert.doesNotMatch(PV, /transform:\s*`?scale\(/);
  });
  test('文字层 --scale-factor 跟着排版宽度；只重画看得见及相邻的页', () => {
    /* 排版比例一变当场改（第 21 轮：选区框不再挂在页上，这里不用再量页的大小） */
    assert.ok(PV.includes("el.style.setProperty('--scale-factor', String(scale));\n  }, [scale]);"));
    assert.ok(PV.includes('<PdfTextLayer doc={doc} index={index} scale={width / baseW} renderScale={drawWidth / baseW} active={near}'));
    assert.ok(PV.includes('(entries) => { setNear(entries.some((e) => e.isIntersecting)); },'));
  });
  test('适合宽度用一行看不见的量尺量（页变宽了也不会反过来改适合宽度）', () => {
    assert.ok(PV.includes('className="rv-pdf-row rv-pdf-probe"'));
    assert.ok(CSS.includes('.rv-pdf-probe {'));
  });
  test('流式视图和文本用 CSS zoom（只缩正文，修订线 / 标记在正文外面量、跟着重量）', () => {
    assert.ok(CSS.includes('zoom: var(--pv-zoom, 1);'));
    assert.ok(APP.includes("['--pv-zoom' as any]: previewZoomFactor"));
  });
  test('放大层代码仍然不存在', () => {
    for (const k of ['PdfZoom', 'setZoomAt', 'zoomAt', 'lastZoom']) assert.ok(!PV.includes(k), k);
  });
});

describe('缩放后保持阅读位置：按内容锚点（那一页 / 那个字）的实际位置补偿，不按倍数估', async () => {
  const { compensateScroll, anchorScroll } = await import('../src/renderer/previewZoom.ts');
  /** 预览栏：可见区域顶在屏幕 y = 100，高 600 */
  const hostTop = 100;

  test('多页 + 页间距 + 页底工具（这两样不跟着缩放）：放大后指针底下还是同一页的同一处', () => {
    const pageH = (z: number) => 700 * z;
    const fixed = 8 + 30;                                        // 页间距 8 + 页底那一行工具 30（不缩放）
    const pageTop = (i: number, z: number) => i * (pageH(z) + fixed);
    const scroll0 = pageTop(12, 1) + 250;                       // 读到第 13 页（下标 12）里面
    const at = { x: 300, y: 400 };                              // 指针在屏幕 y = 400
    const contentY = scroll0 + (at.y - hostTop);
    const idx = Math.floor(contentY / (pageH(1) + fixed));
    const fy = (contentY - pageTop(idx, 1)) / pageH(1);
    /* 放大到 2 倍：浏览器保持原来的 scrollTop，量这一页此刻在屏幕上的位置 */
    const z = 2;
    const rect = { left: 0, top: hostTop + pageTop(idx, z) - scroll0, width: 1000, height: pageH(z) };
    const to = compensateScroll({ left: 0, top: scroll0, at, fx: 0.3, fy, rect: { ...rect, left: at.x - 0.3 * 1000 } });
    const yAfter = hostTop + pageTop(idx, z) + fy * pageH(z) - to.top;
    assert.ok(Math.abs(yAfter - at.y) < 0.001, `那一处回到指针底下（差 ${yAfter - at.y}px）`);
    /* 只按倍数估会差出去（越靠后的页差得越多）—— 这正是要修的 */
    const naive = anchorScroll({ left: 0, top: scroll0, px: 0, py: at.y - hostTop, ratio: z });
    const yNaive = hostTop + pageTop(idx, z) + fy * pageH(z) - naive.top;
    assert.ok(Math.abs(yNaive - at.y) > 300, `按倍数估差了 ${Math.round(yNaive - at.y)}px`);
  });

  test('流式正文 / 文本重新换行：放大后正在读的那个字回到指针底下（它换到了别的行也一样）', () => {
    const width = 480;                                          // 预览栏宽度不变，字变大 → 每行装的字变少
    const charW = (z: number) => 12 * z;
    const lineH = (z: number) => 20 * z;
    const perLine = (z: number) => Math.floor(width / charW(z));
    const charTop = (k: number, z: number) => Math.floor(k / perLine(z)) * lineH(z);
    const k = 4321;                                             // 指针底下那个字是第 4321 个
    const scroll0 = charTop(k, 1) - 280;
    const at = { x: 200, y: hostTop + 280 + 6 };                // 指针在那一行里偏下一点
    const fy = (at.y - (hostTop + charTop(k, 1) - scroll0)) / lineH(1);
    const z = 1.5;
    const rect = { left: 0, top: hostTop + charTop(k, z) - scroll0, width: charW(z), height: lineH(z) };
    const to = compensateScroll({ left: 0, top: scroll0, at, fx: 0, fy, rect });
    const yAfter = hostTop + charTop(k, z) + fy * lineH(z) - to.top;
    assert.ok(Math.abs(yAfter - at.y) < 0.001, `那个字回到指针底下（差 ${yAfter - at.y}px）`);
    /* 重新换行之后行数不是按倍数变的：只按倍数估会跳到别的句子 */
    const naive = anchorScroll({ left: 0, top: scroll0, px: 0, py: at.y - hostTop, ratio: z });
    const yNaive = hostTop + charTop(k, z) + fy * lineH(z) - naive.top;
    assert.ok(Math.abs(yNaive - at.y) > lineH(z) * 3, `按倍数估差了 ${Math.round(yNaive - at.y)}px`);
  });

  test('滚动不会补成负的', () => {
    assert.deepEqual(compensateScroll({ left: 0, top: 10, at: { x: 0, y: 500 }, fx: 0, fy: 0, rect: { left: 0, top: 100, width: 10, height: 10 } }), { left: 0, top: 0 });
  });

  test('接线：缩放前记下锚点（那一页 / 那个字），排好版后按它的实际位置补偿；量不到才按倍数估', () => {
    const APP = read('src/renderer/App.tsx');
    const ZA = read('src/renderer/zoomAnchor.ts');
    assert.ok(APP.includes('? g.anchor : captureZoomAnchor(host, point);'));
    assert.ok(APP.includes('zoomAnchorRef.current = { host, left: host.scrollLeft, top: host.scrollTop, px, py, ratio, at: point, anchor };'));
    assert.ok(APP.includes('const rect = a.anchor ? zoomAnchorRect(a.anchor) : null;'));
    assert.ok(APP.includes('? compensateScroll({ left: a.host.scrollLeft, top: a.host.scrollTop, at: a.at, fx: a.anchor.fx, fy: a.anchor.fy, rect })\n      : anchorScroll(a);'));
    assert.ok(ZA.includes("const page = hit.closest('.pv-pdf-box');"));
    assert.ok(ZA.includes('caretRangeFromPoint'));
  });
});
