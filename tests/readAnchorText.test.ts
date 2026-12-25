/**
 * 阅读位置：纯文本 / 代码预览（整份文件是一个 pre）重新断行之后回到同一行；以及「刚滚完就切显示模式 / 拉栏宽」时
 * 记 / 不记、马上换算 / 暂缓补做的判断（`ReadPositionKeeper`，App 用的就是它）—— 第 17 轮追加的审查意见。
 *
 * happy-dom 不排版：给一个 pre 的布局替身 —— 每个字 8px 宽、每一行 20px 高，源文件的一行按预览栏宽度折成几行；
 * caretRangeFromPoint 和 Range 的位置都按这个算（和浏览器一样：给一个点 → 那一行开头的字；给一个字 → 它所在那一行）。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { Window } from 'happy-dom';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

const win = new Window({ url: 'file:///app/index.html' });
const g = globalThis as any;
for (const key of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'CustomEvent', 'Event']) {
  Object.defineProperty(g, key, { value: key === 'window' ? win : (win as any)[key], configurable: true, writable: true });
}
g.requestAnimationFrame ||= (cb: () => void) => setTimeout(cb, 0);
const { applyReadAnchor, captureReadAnchor } = await import('../src/renderer/zoomAnchor.ts');
const { ReadPositionKeeper, READ_ACTIVE_MS } = await import('../src/renderer/tabScroll.ts');

/* 一份长短行混着的文件：前 60 行里每 5 行有一行很长（宽栏一行放得下，窄栏要折好几行），后面都是短行 */
const SRC = Array.from({ length: 120 }, (_, i) => (i < 60 && i % 5 === 2 ? `${i + 1}: ${'长行内容，'.repeat(24)}` : `${i + 1}: short`)).join('\n');
const LINES = SRC.split('\n');
const CW = 8;
const ROW = 20;
const VIEW_H = 400;
let W = 360;

/** pre 的布局替身 */
const cpr = () => Math.max(1, Math.floor(W / CW));
const rowsOf = (len: number) => Math.max(1, Math.ceil(len / cpr()));
function rowOfOffset(off: number): number {
  let pos = 0;
  let rows = 0;
  for (const l of LINES) {
    if (off <= pos + l.length) return rows + Math.min(rowsOf(l.length) - 1, Math.floor((off - pos) / cpr()));
    rows += rowsOf(l.length);
    pos += l.length + 1;
  }
  return rows;
}
function offsetOfRow(row: number): number {
  let pos = 0;
  let rows = 0;
  for (const l of LINES) {
    const n = rowsOf(l.length);
    if (row < rows + n) return pos + (row - rows) * cpr();
    rows += n;
    pos += l.length + 1;
  }
  return SRC.length;
}
const totalRows = () => LINES.reduce((s, l) => s + rowsOf(l.length), 0);
const lineOfOffset = (off: number) => SRC.slice(0, off).split('\n').length;

const host = document.createElement('div');
host.className = 'workspace-file-modal-body';
let st = 0;
Object.defineProperty(host, 'scrollTop', { configurable: true, get: () => st, set: (v: number) => { st = Math.max(0, v); } });
Object.defineProperty(host, 'scrollLeft', { configurable: true, get: () => 0, set: () => {} });
host.innerHTML = '<div class="pv-change-host"><div class="pv-rev-src"><pre class="workspace-viewer-content"></pre></div></div>';
const pre = host.querySelector('pre')!;
pre.textContent = SRC;
document.body.appendChild(host);
const text = pre.firstChild as Text;
const rect = (top: number, h: number, w = W) => ({ top, bottom: top + h, left: 0, right: w, width: w, height: h, x: 0, y: top });
(win as any).HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
  if (this === host) return rect(0, VIEW_H);
  if (this === pre) return rect(-st, totalRows() * ROW);
  return rect(0, 0, 0);
};
(win as any).Range.prototype.getBoundingClientRect = function (this: Range) {
  if (this.startContainer !== text) return rect(0, 0, 0);
  return rect(rowOfOffset(this.startOffset) * ROW - st, ROW, CW);
};
(document as any).caretRangeFromPoint = (_x: number, y: number) => {
  const r = document.createRange();
  r.setStart(text, Math.min(SRC.length, offsetOfRow(Math.floor((y + st) / ROW))));
  return r;
};
/** 视口顶边那一行是源文件第几行 */
const topLine = () => lineOfOffset(offsetOfRow(Math.floor((1 + st) / ROW)));

describe('纯文本 / 代码（一个 pre）：重新断行之后回到同一行', () => {
  test('360 → 900：记的是字的位置，回到源文件同一行；只按整块高度的比例会差好几行', () => {
    W = 360;
    st = rowOfOffset(SRC.indexOf('\n63: ') + 1) * ROW + 5;   // 读到第 63 行（长行前后）
    assert.equal(topLine(), 63);
    const a = captureReadAnchor(host)!;
    assert.equal(a.block, 0, '整份文件是一块');
    assert.equal(lineOfOffset(a.chr!), 63, '记下的是第 63 行开头那个字');
    W = 900;
    assert.ok(applyReadAnchor(host, a));
    assert.equal(topLine(), 63, '重新断行之后还是第 63 行');
    /* 对照：只按块内比例（旧做法）会落到别的行 */
    W = 360;
    st = rowOfOffset(SRC.indexOf('\n63: ') + 1) * ROW + 5;
    const byRatio = { block: 0, bf: captureReadAnchor(host)!.bf };
    W = 900;
    applyReadAnchor(host, byRatio);
    assert.ok(Math.abs(topLine() - 63) >= 3, `只按比例：落到第 ${topLine()} 行（差了好几行）`);
  });

  test('900 → 360 也一样；行内比例（lf）跟着那一行', () => {
    W = 900;
    st = rowOfOffset(SRC.indexOf('\n101: ') + 1) * ROW + 10;
    const a = captureReadAnchor(host)!;
    assert.equal(lineOfOffset(a.chr!), 101);
    assert.ok(Math.abs(a.lf! - 11 / 20) < 1e-6);
    W = 360;
    assert.ok(applyReadAnchor(host, a));
    assert.equal(topLine(), 101);
    assert.equal(st % ROW, 10, '那一行里同一个位置');
  });

  test('顶上盖着钉住的工具条（💬 批注 那一行）：往下挪着找到正文的字，重新断行后按同一点对齐，还是那一行', () => {
    const bar = document.createElement('div');
    bar.className = 'rv-toggle-bar';
    bar.textContent = '💬 批注';
    host.insertBefore(bar, host.firstChild);
    const TOOLBAR = 30;
    const orig = (document as any).caretRangeFromPoint;
    (document as any).caretRangeFromPoint = (x: number, y: number) => {
      if (y < TOOLBAR) { const r = document.createRange(); r.setStart(bar.firstChild!, 0); return r; }
      return orig(x, y);
    };
    try {
      W = 360;
      /* 工具条底下（第一行看得见的）是第 63 行 */
      st = rowOfOffset(SRC.indexOf('\n63: ') + 1) * ROW - TOOLBAR;
      const a = captureReadAnchor(host)!;
      assert.ok(a.chr !== undefined, '记下了字的位置（没有因为顶上是工具条就退回比例）');
      assert.ok(a.cy! >= TOOLBAR, '试中的那一点在工具条下面');
      const lineUnderBar = () => lineOfOffset(offsetOfRow(Math.floor((a.cy! + 1 + st) / ROW)));
      assert.equal(lineUnderBar(), 63);
      W = 900;
      assert.ok(applyReadAnchor(host, a));
      assert.equal(lineUnderBar(), 63, '重新断行后工具条底下还是第 63 行');
    } finally {
      (document as any).caretRangeFromPoint = orig;
      bar.remove();
    }
  });

  test('修订视图插进 pre 里的删除文字不算（切「最终效果」字号不错开）', () => {
    W = 900;
    st = rowOfOffset(SRC.indexOf('\n40: ') + 1) * ROW;
    const a = captureReadAnchor(host)!;
    /* 修订视图：pre 前面插了一段删除（del.rev-del）—— 这里只检查数字的时候跳过它 */
    const del = document.createElement('del');
    del.className = 'rev-del';
    del.textContent = '删掉的'.repeat(30);
    pre.insertBefore(del, pre.firstChild);
    const b = captureReadAnchor(host)!;
    assert.equal(b.chr, a.chr, '同一个字号');
    del.remove();
  });
});

describe('ReadPositionKeeper：刚滚完就切显示模式 / 拉栏宽 —— 记不记、马上换算还是暂缓补做', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  test('滚完 0.5 秒后切「最终效果」：切换带来的滚动不记；就绪事件马上按锚点换算回去（不被丢掉）', async () => {
    W = 360;
    let anchor: any = null;
    let applied = 0;
    const keeper = new ReadPositionKeeper(() => { applied += 1; applyReadAnchor(host, anchor); });
    /* 用户滚到第 63 行：滚动被记成锚点 */
    keeper.scrollInput();
    st = rowOfOffset(SRC.indexOf('\n63: ') + 1) * ROW;
    assert.ok(keeper.shouldCapture());
    anchor = captureReadAnchor(host);
    await sleep(500);
    /* 0.5 秒后点「最终效果」（按钮 = 界面操作），排版变了（这里用换宽度代表断行变了），浏览器把滚动夹到别处 */
    keeper.layoutAction();
    W = 900;
    st = 37;
    assert.equal(keeper.shouldCapture(), false, '切换带来的那一下滚动不记');
    keeper.ready();
    assert.equal(applied, 1, '就绪事件：马上换算（没有因为 1.5 秒内滚过就丢掉）');
    assert.equal(topLine(), 63, '回到第 63 行');
  });

  test('用户此刻正在滚时来了就绪事件：暂缓，停下来之后补做（补的是停住的那一处）', async () => {
    W = 900;
    let anchor: any = null;
    let applied = 0;
    const keeper = new ReadPositionKeeper(() => { applied += 1; applyReadAnchor(host, anchor); });
    keeper.scrollInput();
    st = rowOfOffset(SRC.indexOf('\n80: ') + 1) * ROW;
    anchor = captureReadAnchor(host);
    /* 正在滚的时候，栏宽变了（拖分隔条），就绪事件到了 */
    W = 360;
    keeper.ready();
    assert.equal(applied, 0, '正在滚：先不动');
    assert.ok(keeper.pending, '记着要补做');
    /* 还在滚（又一下滚轮），锚点跟着记 */
    keeper.scrollInput();
    st = rowOfOffset(SRC.indexOf('\n85: ') + 1) * ROW;
    anchor = captureReadAnchor(host);
    W = 900;
    await sleep(READ_ACTIVE_MS + 120);
    assert.equal(applied, 1, '停下来之后补做了一次');
    assert.equal(topLine(), 85, '停住的那一行');
    assert.equal(keeper.pending, false);
  });

  test('预览自己跳（平滑滚动）：多等一会再补；跳完之后的滚动记成新位置', async () => {
    let now = 0;
    let applied = 0;
    const keeper = new ReadPositionKeeper(() => { applied += 1; }, () => now);
    keeper.layoutAction();
    now = 10;
    keeper.scrollInput(true);
    assert.ok(keeper.shouldCapture(), '跳出来的滚动记');
    now = 300;
    keeper.ready();
    assert.equal(applied, 0, '跳的动画还在走：暂缓');
    keeper.cancel();
    now = 1000;
    keeper.ready();
    assert.equal(applied, 1);
    now = 3000;
    assert.equal(keeper.shouldCapture(), false, '过了 1.5 秒的滚动不算用户的');
  });

  test('按住滚动条拖 3 秒（超过 1.5 秒）：一路都记，松手记下最终位置；拖的途中来的就绪事件不拉回、松手后补做；切回来恢复到最终那一行', async () => {
    W = 900;
    let now = 0;
    let saved: any = null;
    let applied = 0;
    const keeper = new ReadPositionKeeper(() => { applied += 1; applyReadAnchor(host, saved); }, () => now);
    /* App 的接线：滚动事件 → shouldCapture 才记；松手 → gestureEnd 为 true 就把最终位置记下来 */
    const onScroll = () => { if (keeper.shouldCapture()) saved = captureReadAnchor(host); };
    const lineTop = (n: number) => rowOfOffset(SRC.indexOf(`\n${n}: `) + 1) * ROW;
    keeper.gestureStart();                       // 在滚动条上按下
    for (let t = 0; t <= 3000; t += 100) {
      now = t;
      st = lineTop(10 + t / 50);                  // 拖着往下走：第 10 行 → 第 70 行
      onScroll();
      if (t === 2000) {
        keeper.ready();                           // 拖的途中栏宽变了 / 图片加载完：就绪事件
        assert.equal(applied, 0, '还按着：不拉回旧锚点');
        assert.ok(keeper.pending);
      }
    }
    assert.equal(lineOfOffset(saved.chr), 70, '超过 1.5 秒照样一路记着');
    now = 3100;
    assert.equal(keeper.gestureEnd(), true, '松手');
    saved = captureReadAnchor(host);              // App：松手那一刻记最终位置
    assert.equal(lineOfOffset(saved.chr), 70);
    now = 3600;
    await sleep(READ_ACTIVE_MS + 120);
    assert.equal(applied, 1, '松手停下之后补做了那一次');
    assert.equal(topLine(), 70, '补做的是最终停住的那一处');
    /* 切会话再切回来（重挂载）：按存下的锚点恢复到第 70 行 */
    st = 0;
    W = 360;
    assert.ok(applyReadAnchor(host, saved));
    assert.equal(topLine(), 70);
    keeper.cancel();

    /* 对照：只在按下那一刻登记一次（旧做法），1.5 秒之后的就不记了 —— 停在拖到一半的地方 */
    W = 900;
    now = 0;
    let old: any = null;
    const legacy = new ReadPositionKeeper(() => {}, () => now);
    legacy.scrollInput();
    for (let t = 0; t <= 3000; t += 100) { now = t; st = lineTop(10 + t / 50); if (legacy.shouldCapture()) old = captureReadAnchor(host); }
    assert.ok(lineOfOffset(old.chr) < 45, `旧做法只记到第 ${lineOfOffset(old.chr)} 行`);
  });

  test('拖着的时候点了界面（layoutAction）：手势结束，之后的滚动不记', () => {
    let now = 0;
    const keeper = new ReadPositionKeeper(() => {}, () => now);
    keeper.gestureStart();
    now = 2500;
    assert.ok(keeper.shouldCapture());
    keeper.layoutAction();
    assert.equal(keeper.dragging, false);
    assert.equal(keeper.shouldCapture(), false);
    assert.equal(keeper.gestureEnd(), false, '已经不在拖了');
  });

  test('源码：App 用 ReadPositionKeeper —— 记位置按 shouldCapture，就绪事件交给 ready（暂缓的会补做），点界面 = layoutAction', () => {
    const APP = read('src', 'renderer', 'App.tsx');
    assert.match(APP, /const \[readKeeper\] = useState\(\(\) => new ReadPositionKeeper\(\(\) => reapplyReadRef\.current\(\)\)\);/);
    assert.match(APP, /if \(!readKeeper\.shouldCapture\(\)\) return;/);
    assert.match(APP, /const onReady = \(\) => \{ if \(!scrollRestoreStopRef\.current\) readKeeper\.ready\(\); \};/);
    assert.match(APP, /if \(inText\) readKeeper\.gestureStart\(\); else readKeeper\.layoutAction\(\);/);
    /* 按住拖是一个手势：触摸也是；松手 / 取消 / 窗口失焦时结束，并把最终位置记下来 */
    assert.match(APP, /const onTouch = \(\) => readKeeper\.gestureStart\(\);/);
    assert.match(APP, /const onRelease = \(\) => \{ if \(readKeeper\.gestureEnd\(\)\) captureReadPosition\(\); \};/);
    assert.match(APP, /for \(const ev of \['pointerup', 'pointercancel', 'touchend', 'touchcancel'\] as const\) document\.addEventListener\(ev, onRelease, true\);/);
    assert.match(APP, /window\.addEventListener\('blur', onRelease\);/);
    assert.match(APP, /document\.addEventListener\('pointerdown', onDown, true\);/, '正文外面（拖栏宽、浮层）按下也算界面操作');
    assert.doesNotMatch(APP, /readIntentUntilRef/);
  });

  test('收尾', () => { win.close(); });
});
