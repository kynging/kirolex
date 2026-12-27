import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { typingIn } from '../src/renderer/tabScroll.ts';

/**
 * 第 21 轮（2026-12-27）：「修改过程中会打断正在写的 comment」—— 真 PdfView / App 这一侧的接线
 * （ReviewPane 那一侧用真组件跑在 openBoxReload.test.ts 里；真 PdfView 要 pdf.js / canvas，这里看源码）。
 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const PV = read('src/renderer/components/PdfView.tsx');
const RV = read('src/renderer/components/ReviewPane.tsx');
const FLOW = read('src/renderer/components/RevisionFlow.tsx');
const OB = read('src/renderer/components/OpenBoxLayer.tsx');
const APP = read('src/renderer/App.tsx');
const CSS = read('src/renderer/styles/global.css');

describe('PdfView：正在写的框的落脚处不随页 / 修订视图重画', () => {
  test('滚动容器 .rv-pdf-pages 的第一个孩子是那个空层（在页行、修订视图前面，不在它们下面），挂上 / 卸掉各报一次', () => {
    const host = PV.slice(PV.indexOf('        className="rv-pdf-pages"'));
    const layer = host.indexOf('{quoteOn && <div className="pv-open-layer" ref={openLayerRef} />}');
    assert.ok(layer > 0);
    assert.ok(layer < host.indexOf('{flowActive && cur && ('), '层要在修订视图前面');
    assert.ok(layer < host.indexOf('{doc && !flowActive && Array.from({ length: Math.max(pages, keepPage || 0) }'), '层要在页行前面');
    assert.ok(PV.includes('quoteRef.current?.onOpenLayer?.(openLayerRef.current);'));
    assert.ok(PV.includes('return () => { quoteRef.current?.onOpenLayer?.(null); };'));
    assert.ok(PV.includes('}, [quoteOn]);'));
  });
  test('框不再挂在页的文字层 / 修订视图里（那两处重画时会把它卸掉）', () => {
    assert.ok(!PV.includes('QuoteFloat'));
    assert.ok(!/\bbox\?: React\.ReactNode/.test(PV));
    assert.ok(!FLOW.includes('<FloatBox'));
  });
  test('有框开着：不自动换视图（重载后出现第一处改动也不切到修订视图，页底下 / 讲稿里的框不被卸掉）；「改成对这一页的意见」可以要回页面视图', () => {
    assert.ok(PV.includes("if (!editing) heldModeRef.current = items.length > 0 ? 'flow' : 'page';"));
    assert.ok(PV.includes('const viewPref = viewChoice ?? (editing ? heldModeRef.current : null);'));
    assert.ok(PV.includes("useEffect(() => { if (pageViewSeq) setViewPref('page'); }, [pageViewSeq]);"));
    assert.ok(RV.includes('editing={editingBox}'));
    assert.ok(RV.includes('const editingBox = openAt !== null || insertAt !== null || editAt !== null || noteOpenAt !== null || quoteOpen !== null || !!directEdit || !!noteEdit;'));
  });
  test('文档变短、正在写的那一页没了：那一行留着（按页号的 key 不变），页的位置换成一行说明，页底下 / 讲稿那一格原样不动', () => {
    assert.ok(PV.includes('{doc && !flowActive && Array.from({ length: Math.max(pages, keepPage || 0) }, (_, i) => ('));
    const row = PV.slice(PV.indexOf('<div className="rv-pdf-row" key={i}>'), PV.indexOf('{/* 量「适合宽度」的量尺'));
    /* 页 / 说明在同一个位置二选一，后面的页底下、讲稿那一格位置不变 —— React 按位置对上，框不重建 */
    assert.ok(row.indexOf('{i < pages ? (') < row.indexOf('{belowFor && <div className="rv-pdf-below">{belowFor(i + 1)}</div>}'));
    /* 占位那一行保持那一页原来的高度（页底下的框不往上跳） */
    assert.ok(row.includes('<div className="rv-pdf-gone-page" role="status" style={pageHeightsRef.current[i] ? { minHeight: pageHeightsRef.current[i] } : undefined}>'));
    assert.ok(PV.includes('if (i < pages) pageHeightsRef.current[i] = (el as HTMLElement).offsetHeight;'));
    /* 组字中取回来的新一版先不换上（ReviewPane），组字结束再换 */
    assert.ok(RV.includes('      await afterComposing();\n      if (cancelled) return;'));
    assert.ok(RV.includes("document.addEventListener('compositionstart', start, true);"));
    assert.ok(row.includes('<div className="rv-pdf-side">{sideFor(i + 1)}</div>'));
    assert.ok(RV.includes('const keepPage = openAt ?? insertAt ?? noteOpenAt ?? noteEdit?.page ?? 0;'));
    assert.ok(RV.includes('keepPage={keepPage}'));
  });
  test('组字中顶部条第一次出现先不出（它会把整个滚动容器往下推、正在拼字的框在屏幕上跟着动）；组字事件从 portal 进来的框冒泡上来', () => {
    assert.ok(PV.includes("root.addEventListener('compositionstart', on, true);"));
    assert.ok(PV.includes("root.addEventListener('compositionend', off, true);"));
    assert.ok(PV.includes('const showBar = hasRev && (barShownRef.current || !composingIn);'));
    assert.ok(PV.includes('{showBar && barOpen && ('));
    assert.ok(!PV.includes('{hasRev && barOpen && ('));
  });
  test('层叠在页上面（页格子 z-index 3）、不占地方；框的宽度按层宽算', () => {
    assert.match(CSS, /\.pv-open-layer \{ position: relative; flex: 0 0 auto; height: 0; margin-bottom: -8px; z-index: 10; pointer-events: none; \}/);
    assert.match(CSS, /\.pv-open-box \{ position: absolute; left: 0; top: 0; width: 100%; height: 0; \}/);
  });
});

describe('OpenBoxLayer：量不到就沿用上一次的位置；组字中不挪', () => {
  test('文字层还是上一版的（偏移对不上原文）不量 —— 不会把框挪到错的地方', () => {
    assert.ok(OB.includes('if (squash(text.slice(t.start, t.end)) !== squash(t.quote)) return null;'));
  });
  test('组字中不量，compositionend 再量', () => {
    assert.ok(OB.includes('if (!wrap || composingRef.current) return;'));
    assert.ok(OB.includes('onCompositionEnd={() => { composingRef.current = false; setComposing(false); measureRef.current(); }}'));
    /* 冻住的是框实际的摆法（FloatBox 自己变高、栏宽变了也不重摆），提示行组字结束再换 */
    assert.ok(OB.includes('frozen={composing}'));
    assert.ok(OB.includes('if (!composing) noticeRef.current = notice;'));
    const FB = read('src/renderer/components/FloatBox.tsx');
    assert.ok(FB.includes('if (!frozen || !shownRef.current) shownRef.current = { at, maxW };'));
  });
  test('FloatBox 只挂一次（placed 有了就不再变回 null）；提示和框里的东西放在同一个 FloatBox 里', () => {
    assert.ok(OB.includes('{placed && ('));
    assert.ok(!/setPlaced\(null\)/.test(OB));
    assert.match(OB, /\{noticeRef\.current\}\s*\{children\}/);
  });
});

describe('PdfView 里真正动版面的几步也等组字结束（取字节之后还要解析、取文字、算修订，用户可能在这中间开始组字）', () => {
  test('换上解析好的文档、交页文字、出修订标记之前都等 compositionend；等完再查一次是不是已经作废', () => {
    assert.ok(PV.includes('        await afterComposing();\n        if (cancelled) return;\n        docSrcRef.current = bytes;'));
    assert.ok(PV.includes('      await afterComposing();\n      if (!cancelled && src) quoteRef.current?.onTexts(texts, src);'));
    assert.ok(PV.includes('          await afterComposing();\n          if (cancelled || seq !== loadSeqRef.current) return;\n          curRef.current = { ...text, prints };'));
    assert.ok(PV.includes('for (const w of composeWaitersRef.current.splice(0)) w();'));
  });
  test('修订重算：syncRevision 回来（中间有异步读写）之后、真正换上修订结果之前再等一次组字结束；等完只换上最新那一次、还是这一份文档的', () => {
    const rc = PV.slice(PV.indexOf('const recompute = useCallback(async () => {'), PV.indexOf('useEffect(() => { if (revOn) void recompute(); }'));
    assert.ok(rc.includes('const gen = ++recomputeGenRef.current;'));
    assert.ok(rc.includes('const stillMine = () => mountedRef.current && curRef.current === cur && gen === recomputeGenRef.current;'));
    const sync = rc.indexOf('const v = await syncRevision(');
    const wait = rc.indexOf('await afterComposing();\n    if (!stillMine()) return;\n    const rec = v.record;');
    assert.ok(sync > 0 && wait > sync, '要在 syncRevision 回来之后等');
    assert.ok(wait < rc.indexOf('setRevView({ items: v.items, fallback, removed, pageLevel: v.pageLevel, record: rec });'));
    /* 「与历史版本比较」那一支同样等 */
    assert.ok(rc.indexOf('await afterComposing();\n        if (!stillMine()) return;\n        const { items } = attributeChanges([], diffRevisions(other.doc, cur.doc), null);') > 0);
  });
});

describe('重载失败（已经有一版在显示）：不换成整页错误界面', () => {
  test('整页错误只在还没有能显示的东西时出；失败原因那一行在预览下面（放在上面会把整页往下推、框跟着挪）', () => {
    assert.ok(RV.includes('const why = bytes ? null : loadWhy;'));
    const deck = RV.slice(RV.indexOf('  if (isDeck) {\n    return ('));
    assert.ok(deck.indexOf('<PdfView') < deck.indexOf('{loadWhy && <p className="rv-review-warn rv-reload-why" role="status">'));
  });
});

describe('重载不按阅读位置去滚、不抢焦点', () => {
  test('用户正在预览里的框里打字：就绪事件不按锚点滚（立刻滚、停下来补滚都走这一处）', () => {
    const fn = APP.slice(APP.indexOf('reapplyReadRef.current = () => {'), APP.indexOf('const onScrollInput = '));
    assert.ok(fn.includes('if (typingIn(body, document.activeElement)) return;'));
    assert.ok(fn.indexOf('typingIn(') < fn.indexOf('applyReadAnchor('));
    assert.ok(APP.includes('new ReadPositionKeeper(() => reapplyReadRef.current())'));
  });
  const el = (tag: string, extra: Record<string, unknown> = {}) => ({ tagName: tag, ...extra }) as unknown as Element;
  const inside = (yes: boolean) => ({ contains: () => yes });
  test('typingIn：预览里的 textarea / 文字输入框 / 可编辑区域算；按钮、复选框、预览外面的不算', () => {
    assert.equal(typingIn(inside(true), el('TEXTAREA')), true);
    assert.equal(typingIn(inside(true), el('INPUT', { type: 'text' })), true);
    assert.equal(typingIn(inside(true), el('INPUT', { type: '' })), true);
    assert.equal(typingIn(inside(true), el('DIV', { isContentEditable: true })), true);
    assert.equal(typingIn(inside(true), el('INPUT', { type: 'checkbox' })), false);
    assert.equal(typingIn(inside(true), el('BUTTON')), false);
    assert.equal(typingIn(inside(true), el('DIV')), false);
    assert.equal(typingIn(inside(false), el('TEXTAREA')), false);
    assert.equal(typingIn(null, el('TEXTAREA')), false);
    assert.equal(typingIn(inside(true), null), false);
  });
});
