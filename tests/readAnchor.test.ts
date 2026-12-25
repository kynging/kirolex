/**
 * 阅读位置按**内容锚点**记（第 17 轮追加，用户 2026-12-25：「为什么每次切回会话它会复原回第一页」）。
 *
 * 守的是（`zoomAnchor.ts` 的 ReadAnchor + `tabScroll.ts` 的 restoreToAnchor + `sessionFileTabs.ts` 的存档）：
 *   - 记的是第几页 + 页内比例 / 第几块 + 块内比例，不是像素；缩放 1 → 1.5、预览栏 360 → 900、修订视图 ↔ 页面视图、
 *     「修订 | 最终效果」（修订视图多出来的整段删除块不算块）换过之后，按锚点定回去还是同一页、同一段；
 *   - 切会话重挂载：内容还没排好时不乱滚，等就绪事件（PREVIEW_READY）来了才按锚点定位；用户一动就停；
 *   - 按（会话, 文件）落盘：存档里写锚点、不写像素；旧存档只有像素的读出来当兼容回退；
 *   - App 不再把 scrollTop 当作主要的持久化位置。
 *
 * happy-dom 不排版：给一个布局替身 —— 每个元素在内容里的位置 / 高度写在 data-y / data-h 上（缩放前的像素），
 * 乘一个整体比例 S、减去滚动量就是它在屏幕上的位置；没写 data-h 的是没显示出来的（0×0）。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Window } from 'happy-dom';
import { docxScale, PT_PX } from '../src/renderer/docxPage.ts';
import { parseSavedSessionTabs, restoreSessionTabs, serializeSessionTabs } from '../src/renderer/sessionFileTabs.ts';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const win = new Window({ url: 'file:///app/index.html' });
const g = globalThis as any;
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'CustomEvent', 'Event']) {
  Object.defineProperty(g, key, { value: key === 'window' ? win : (win as any)[key], configurable: true, writable: true });
}
g.requestAnimationFrame ||= (cb: () => void) => setTimeout(cb, 0);
const { applyReadAnchor, captureReadAnchor, cleanReadAnchor, PREVIEW_READY, signalPreviewReady } = await import('../src/renderer/zoomAnchor.ts');
const { restoreToAnchor } = await import('../src/renderer/tabScroll.ts');

/** 布局替身 */
let S = 1;
const VIEW_H = 600;
(win as any).HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  if (this.classList.contains('host')) return { top: 0, bottom: VIEW_H, left: 0, right: 800, width: 800, height: VIEW_H, x: 0, y: 0 };
  const h = this.dataset.h;
  if (h === undefined) return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0 };
  const host = this.closest('.host') as HTMLElement;
  const top = Number(this.dataset.y) * S - (host?.scrollTop || 0);
  return { top, bottom: top + Number(h) * S, left: 10, right: 10 + 500 * S, width: 500 * S, height: Number(h) * S, x: 10, y: top };
};
function makeHost(): HTMLElement {
  const host = document.createElement('div');
  host.className = 'host';
  let st = 0;
  Object.defineProperty(host, 'scrollTop', { configurable: true, get: () => st, set: (v: number) => { st = Math.max(0, v); } });
  Object.defineProperty(host, 'scrollLeft', { configurable: true, get: () => 0, set: () => {} });
  document.body.appendChild(host);
  return host;
}
/** 页面视图：n 页，每页高 h、页间 gap（缩放前） */
function pageView(host: HTMLElement, n: number, h: number, gap = 10) {
  host.innerHTML = Array.from({ length: n }, (_, i) => `<div class="pv-pdf-box" data-y="${i * (h + gap)}" data-h="${h}"><canvas></canvas></div>`).join('');
}
/** Word 修订视图：docx-preview 的结构，每页一个 section，里面若干段 */
function flowView(host: HTMLElement, n: number, h: number, paras: number, gap = 12) {
  host.innerHTML = '<div class="rev-flow-wrap"><div class="rev-flow kx-docx-host"><div class="kx-docx-wrapper">' + Array.from({ length: n }, (_, i) => {
    const y0 = i * (h + gap);
    const ps = Array.from({ length: paras }, (_, k) => `<p data-y="${y0 + 100 + k * 60}" data-h="48">第 ${i + 1} 页第 ${k + 1} 段</p>`).join('');
    return `<section class="kx-docx" data-y="${y0}" data-h="${h}">${ps}</section>`;
  }).join('') + '</div></div></div>';
}

describe('锚点：记第几页 / 第几块，换了布局按锚点定回去', () => {
  test('页面视图：缩放 1 → 1.5 之后还是第 3 页、页内同一个比例', () => {
    const host = makeHost();
    S = 1;
    pageView(host, 6, 1000);
    host.scrollTop = 2 * 1010 + 300;
    const a = captureReadAnchor(host)!;
    assert.equal(a.page, 2);
    assert.equal(a.pages, 6);
    assert.ok(Math.abs(a.pf! - 301 / 1000) < 1e-6);
    S = 1.5;
    assert.ok(applyReadAnchor(host, a));
    const b = captureReadAnchor(host)!;
    assert.equal(b.page, 2);
    assert.ok(Math.abs(b.pf! - a.pf!) < 1e-3, '页内比例不变');
    assert.ok(Math.abs(host.scrollTop - (2 * 1010 + 300) * 1.5) < 2, '像素按实际布局补偿（不是原来那个 scrollTop）');
    host.remove();
  });

  test('Word 修订视图（按真实页面分页）：预览栏 360 → 900（整体缩放系数变了）之后还是同一页、同一段', () => {
    const host = makeHost();
    const A4 = 595.3 * PT_PX;
    S = docxScale(360, A4, 1);
    flowView(host, 4, 1123, 12);
    host.scrollTop = (1 * (1123 + 12) + 100 + 5 * 60 + 10) * S;
    const a = captureReadAnchor(host)!;
    assert.equal(a.page, 1);
    const firstPara = () => {
      const top = host.getBoundingClientRect().top + 1;
      return Array.from(host.querySelectorAll('p')).find((p) => p.getBoundingClientRect().bottom > top)!.textContent;
    };
    const before = firstPara();
    assert.equal(before, '第 2 页第 6 段');
    S = docxScale(900, A4, 1);
    assert.ok(applyReadAnchor(host, a));
    assert.equal(captureReadAnchor(host)!.page, 1, '同一页');
    assert.equal(firstPara(), before, '同一段');
    host.remove();
  });

  test('修订视图 ↔ 页面视图：同一页、页内同一个比例（两边页高不一样也对）', () => {
    const host = makeHost();
    S = 1;
    flowView(host, 3, 1123, 12);
    host.scrollTop = 2 * (1123 + 12) + 561;
    const a = captureReadAnchor(host)!;
    assert.equal(a.page, 2);
    /* 切到页面视图（PDF 页高另一个数） */
    pageView(host, 3, 842, 8);
    assert.ok(applyReadAnchor(host, a));
    const b = captureReadAnchor(host)!;
    assert.equal(b.page, 2, '页面视图也是第 3 页');
    assert.ok(Math.abs(b.pf! - a.pf!) < 2e-3);
    /* 再切回修订视图 */
    flowView(host, 3, 1123, 12);
    assert.ok(applyReadAnchor(host, b));
    assert.equal(captureReadAnchor(host)!.page, 2);
    host.remove();
  });

  test('修订视图没分页（一整张）↔ 页面视图多页：按全文比例落到对应那一页', () => {
    const host = makeHost();
    S = 1;
    pageView(host, 4, 1000, 0);
    host.scrollTop = 2 * 1000 + 499;
    const a = captureReadAnchor(host)!;
    assert.equal(a.page, 2);
    host.innerHTML = '<section class="kx-docx" data-y="0" data-h="8000"></section>';
    assert.ok(applyReadAnchor(host, a));
    assert.ok(Math.abs(host.scrollTop - 8000 * (2.5 / 4)) < 2, '全文 62.5% 处');
    const b = captureReadAnchor(host)!;
    pageView(host, 4, 1000, 0);
    assert.ok(applyReadAnchor(host, b));
    assert.equal(captureReadAnchor(host)!.page, 2, '回到第 3 页');
    host.remove();
  });

  test('文本 / Markdown：首个可见块；「修订」多出来的整段删除块不算，切「最终效果」还是同一段', () => {
    const host = makeHost();
    S = 1;
    const blocks = (withDel: boolean) => {
      let y = 0;
      const out: string[] = [];
      for (let i = 0; i < 30; i += 1) {
        if (withDel && i === 3) { out.push(`<p class="rev-del-block" data-y="${y}" data-h="40"><del>删掉的一段</del></p>`); y += 40; }
        out.push(`<p data-y="${y}" data-h="40">第 ${i + 1} 段</p>`);
        y += 40;
      }
      /* 修订视图：正文那份藏着（hidden，量出来 0×0），显示的是插了修订的拷贝 */
      return `<div class="pv-change-host"><div class="pv-rev-bar pv-change-bar"><p>不算块</p></div><div class="pv-rev-src">${withDel ? '<p>藏着的正文</p>' : out.join('')}</div>${withDel ? `<div class="pv-rev-flow">${out.join('')}</div>` : ''}</div>`;
    };
    host.innerHTML = blocks(false);
    host.scrollTop = 9 * 40 + 10;
    const a = captureReadAnchor(host)!;
    assert.equal(a.block, 9);
    assert.equal(a.page, undefined, '没有页');
    host.innerHTML = blocks(true);
    assert.ok(applyReadAnchor(host, a));
    const top = host.getBoundingClientRect().top + 1;
    const first = Array.from(host.querySelectorAll('.pv-rev-flow p')).find((p) => p.getBoundingClientRect().bottom > top)!;
    assert.equal(first.textContent, '第 10 段', '同一段（不被前面多出来的删除块错开）');
    host.innerHTML = blocks(false);
    assert.ok(applyReadAnchor(host, a));
    assert.equal(captureReadAnchor(host)!.block, 9);
    host.remove();
  });

  test('目标还没有高度（页还没量出来 / 内容还没渲染）：不滚，返回 false', () => {
    const host = makeHost();
    host.innerHTML = '<div class="pv-pdf-box"></div><div class="pv-pdf-box"></div>';
    assert.equal(applyReadAnchor(host, { page: 1, pf: 0.5, pages: 2 }), false);
    assert.equal(host.scrollTop, 0);
    host.remove();
  });
});

describe('切会话重挂载：等就绪事件再按锚点定位；用户一动就停', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  test('内容还没排好时不乱滚；就绪事件来了才定到第 4 页；之后用户滚轮一动就不再拉回', async () => {
    S = 1;
    const body = makeHost();
    const anchor = { page: 3, pf: 0.25, pages: 5 };
    /* 刚挂上：页的盒子在，但还没有真实高度 */
    body.innerHTML = Array.from({ length: 5 }, () => '<div class="pv-pdf-box"></div>').join('');
    let stopped = 0;
    const stop = restoreToAnchor(body, (h) => applyReadAnchor(h, anchor), () => { stopped += 1; }, 5000, PREVIEW_READY);
    await sleep(20);
    assert.equal(body.scrollTop, 0, '没排好：不动');
    /* 页量出了真实高度 → PdfView 发就绪事件 */
    Array.from(body.querySelectorAll<HTMLElement>('.pv-pdf-box')).forEach((p, i) => { p.dataset.y = String(i * 1010); p.dataset.h = '1000'; });
    signalPreviewReady(body.querySelector('.pv-pdf-box'));
    assert.ok(Math.abs(body.scrollTop - (3 * 1010 + 250)) < 2, '第 4 页 1/4 处');
    /* 前面的页高度又变了（缩放 / 量准了）→ 再发一次就绪，跟着补 */
    S = 1.2;
    signalPreviewReady(body.querySelector('.pv-pdf-box'));
    assert.ok(Math.abs(body.scrollTop - (3 * 1010 + 250) * 1.2) < 2);
    /* 用户自己滚 */
    body.dispatchEvent(new (win as any).Event('wheel'));
    assert.equal(stopped, 1, '停了');
    body.scrollTop = 40;
    signalPreviewReady(body.querySelector('.pv-pdf-box'));
    assert.equal(body.scrollTop, 40, '不再拉回');
    stop();
    assert.equal(stopped, 1);
    body.remove();
    S = 1;
  });

  test('就绪事件一直不来：超时兜底停下', async () => {
    const body = makeHost();
    let stopped = false;
    restoreToAnchor(body, () => false, () => { stopped = true; }, 30, PREVIEW_READY);
    await sleep(60);
    assert.ok(stopped);
    body.remove();
  });
});

describe('按（会话, 文件）落盘；旧存档的像素当兼容回退', () => {
  const tabs = [
    { id: 't1', path: '/p/a.docx', ownerSessionId: 'A' },
    { id: 't2', path: '/p/b.md', ownerSessionId: 'A' },
    { id: 't3', path: '/p/a.docx', ownerSessionId: 'B' },
  ];
  test('存档里写锚点、不写像素；同一份文件不同会话各记各的', () => {
    const anchors: Record<string, any> = { 'A\n/p/a.docx': { page: 4, pf: 0.5, pages: 9 }, 'B\n/p/a.docx': { page: 1, pf: 0, pages: 9 }, 'A\n/p/b.md': { block: 12, bf: 0.3 } };
    const raw = serializeSessionTabs(tabs as any, { A: 't1', B: 't3' }, () => 999, (t: any) => anchors[`${t.ownerSessionId}\n${t.path}`])!;
    const saved = JSON.parse(raw);
    assert.deepEqual(saved.sessions.A.tabs[0], { path: '/p/a.docx', raw: false, anchor: { page: 4, pf: 0.5, pages: 9 } }, '有锚点就不写 scroll');
    assert.deepEqual(saved.sessions.B.tabs[0].anchor, { page: 1, pf: 0, pages: 9 });
    assert.deepEqual(saved.sessions.A.tabs[1].anchor, { block: 12, bf: 0.3 });
    /* 读回来（重启）：锚点挂回新标签 id */
    let n = 0;
    const r = restoreSessionTabs(parseSavedSessionTabs(raw, null), () => `n${n++}`, 20);
    const byPath = (sid: string, p: string) => r.tabs.find((t) => t.ownerSessionId === sid && t.path === p)!.id;
    assert.deepEqual(r.anchors[byPath('A', '/p/a.docx')], { page: 4, pf: 0.5, pages: 9 });
    assert.deepEqual(r.anchors[byPath('B', '/p/a.docx')], { page: 1, pf: 0, pages: 9 });
    assert.deepEqual(r.scroll, {}, '没有像素');
  });

  test('旧存档只有像素：读出来当兼容回退（scroll），没有锚点；还没记到锚点时照样留着它', () => {
    const old = JSON.stringify({ v: 2, sessions: { A: { tabs: [{ path: '/p/a.docx', scroll: 1834 }], activePath: '/p/a.docx' } } });
    const r = restoreSessionTabs(parseSavedSessionTabs(old, null), () => 'x1', 20);
    assert.deepEqual(r.scroll, { x1: 1834 });
    assert.deepEqual(r.anchors, {});
    const again = JSON.parse(serializeSessionTabs([{ id: 'x1', path: '/p/a.docx', ownerSessionId: 'A' }] as any, { A: 'x1' }, () => 1834, () => null)!);
    assert.equal(again.sessions.A.tabs[0].scroll, 1834);
    assert.equal(again.sessions.A.tabs[0].anchor, undefined);
  });

  test('坏的锚点当没有', () => {
    assert.equal(cleanReadAnchor(null), null);
    assert.equal(cleanReadAnchor({ page: -1 }), null);
    assert.equal(cleanReadAnchor({ page: 1.5 }), null);
    assert.deepEqual(cleanReadAnchor({ page: 2, pf: 7, pages: 3 }), { page: 2, pf: 1, pages: 3 });
    assert.deepEqual(cleanReadAnchor({ block: 3 }), { block: 3, bf: 0 });
  });
});

describe('阅读位置单独落盘：关掉标签 / 预览栏不丢，重启后再打开回到原处', async () => {
  const { READ_ANCHOR_KEEP, readAnchorStore, writeAnchorStore } = await import('../src/renderer/zoomAnchor.ts');
  test('滚动 → 关闭预览（标签存档里没有它了）→ 重启（从 ui-state 那张表读）→ 重新打开：回到第 10 段', () => {
    const host = makeHost();
    S = 1;
    host.innerHTML = Array.from({ length: 30 }, (_, i) => `<p data-y="${i * 40}" data-h="40">第 ${i + 1} 段</p>`).join('');
    host.scrollTop = 9 * 40 + 20;
    /* 滚动：记锚点，单独那张表落盘 */
    const disk: Record<string, string> = {};
    let map = writeAnchorStore({}, 'A\n/p/notes.md', captureReadAnchor(host)!);
    disk['kirolex-read-anchors'] = JSON.stringify(map);
    /* 关闭预览：开着的标签存档里没有它了（关标签只删打开状态） */
    assert.equal(serializeSessionTabs([], {}, () => 0, () => null), null);
    /* 重启：从磁盘读回那张表；重新打开那份文件，内容排好后按锚点定位 */
    map = readAnchorStore(disk['kirolex-read-anchors']);
    const a = map['A\n/p/notes.md'];
    assert.deepEqual(a, { block: 9, bf: 0.525 });
    assert.equal(map['B\n/p/notes.md'], undefined, '别的会话没记');
    host.scrollTop = 0;
    assert.ok(applyReadAnchor(host, a));
    assert.equal(captureReadAnchor(host)!.block, 9);
    host.remove();
  });
  test('表：坏值当没有；刚记的挪到最后；超过上限丢最早的', () => {
    assert.deepEqual(readAnchorStore('nope'), {});
    assert.deepEqual(readAnchorStore('[1,2]'), {});
    assert.deepEqual(readAnchorStore(JSON.stringify({ k: { page: -3 }, j: { block: 2, bf: 0.5 } })), { j: { block: 2, bf: 0.5 } });
    let m: Record<string, any> = {};
    for (let i = 0; i < READ_ANCHOR_KEEP + 5; i += 1) m = writeAnchorStore(m, `s\n/f${i}`, { block: i, bf: 0 });
    assert.equal(Object.keys(m).length, READ_ANCHOR_KEEP);
    assert.equal(m['s\n/f0'], undefined, '最早的丢了');
    m = writeAnchorStore(m, 's\n/f10', { block: 99, bf: 0 });
    assert.equal(Object.keys(m).at(-1), 's\n/f10', '刚记的在最后');
  });
  test('源码：启动时从那张表读；记位置时写那张表；关标签 / 关面板只删打开状态（像素回退），不删阅读位置', () => {
    const APP = read('src', 'renderer', 'App.tsx');
    assert.match(APP, /const \[readAnchorsAtStart\] = useState\(\(\) => readAnchorStore\(uiGet\(READ_ANCHOR_STORE\)\)\);/);
    assert.match(APP, /readAnchorRef\.current = writeAnchorStore\(readAnchorRef\.current, previewZoomKey\(tab\.ownerSessionId, tab\.path\), a\);/);
    assert.match(APP, /const persistReadAnchors = \(\) => \{ try \{ uiSet\(READ_ANCHOR_STORE, JSON\.stringify\(readAnchorRef\.current\)\); \} catch \{\} \};/);
    const close = APP.slice(APP.indexOf('const closeFileTab = useCallback('), APP.indexOf('const dropTabsOf = useCallback('));
    const drop = APP.slice(APP.indexOf('const dropTabsOf = useCallback('), APP.indexOf('setLoadingBySession', APP.indexOf('const dropTabsOf = useCallback(')));
    assert.doesNotMatch(close + drop, /readAnchorRef/, '关标签 / 关面板不碰阅读位置');
  });
});

describe('源码：App / PdfView / RevisionFlow / PreviewChangeLayer 的接线', () => {
  const APP = read('src', 'renderer', 'App.tsx');
  test('App 不再把 scrollTop 当作主要的持久化位置：滚动时记内容锚点，恢复先按锚点、等就绪事件；像素只作旧存档的回退', () => {
    assert.doesNotMatch(APP, /fileScrollRef/);
    assert.doesNotMatch(APP, /\]\s*=\s*\(e\.target as HTMLElement\)\.scrollTop/);
    assert.match(APP, /const a = captureReadAnchor\(scrollHostOf\(body\)\);\n\s*if \(!a\) return;\n\s*readAnchorRef\.current = writeAnchorStore\(readAnchorRef\.current, previewZoomKey\(tab\.ownerSessionId, tab\.path\), a\);/);
    assert.match(APP, /\? restoreToAnchor\(node, \(host\) => applyReadAnchor\(host, anchor\), onStop, 15000, PREVIEW_READY\)\n\s*: restoreScroll\(node, legacyScrollRef\.current\[activeFileTabId\] \?\? 0, onStop, 15000\);/);
    assert.match(APP, /\(tab\) => readAnchorRef\.current\[previewZoomKey\(tab\.ownerSessionId, tab\.path\)\]\);/);
    /* 布局变了（栏宽 / 显示模式 / 视图切换）按锚点换算回去；排版变了浏览器自己挪的滚动不记 */
    assert.match(APP, /body\.addEventListener\(PREVIEW_READY, onReady\);/);
    assert.match(APP, /if \(!readKeeper\.shouldCapture\(\)\) return;/);
  });
  test('就绪事件：PdfView 页有了真实高度；RevisionFlow 渲染完、量出页宽、算好缩放；PreviewChangeLayer 修订插好', () => {
    assert.match(read('src', 'renderer', 'components', 'PdfView.tsx'), /useLayoutEffect\(\(\) => \{ if \(baseW > 0\) signalPreviewReady\(boxRef\.current\); \}, \[baseW, ratio, width\]\);/);
    assert.match(read('src', 'renderer', 'components', 'PdfView.tsx'), /signalPreviewJump\(host\);/);
    assert.match(read('src', 'renderer', 'components', 'RevisionFlow.tsx'), /if \(html !== null && pageW > 0 && availW > 0\) signalPreviewReady\(wrapRef\.current\);/);
    assert.match(read('src', 'renderer', 'components', 'PreviewChangeLayer.tsx'), /remeasure\(\);\n\s*\/\* 修订插好了：发就绪事件（App 按阅读位置的锚点定位） \*\/\n\s*signalPreviewReady\(wrap\);/);
  });
  test('收尾', () => { win.close(); });
});
