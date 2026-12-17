import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { diffForPreview, previewChangeDecision, shouldAutoJump, splitShown, stepIndex, type PreviewDiff, type PreviewHunk, type PreviewSeen } from '../previewChanges';

/**
 * **右侧预览：模型改文件时标出改了哪里** —— 包在 Markdown / 代码 / 纯文本预览外面的一层。
 *
 * 同一个标签的正文从盘上重新读进来（`changedAt` 刚推过）、而且和上次看到的不一样时：按行比（`previewChanges.ts`），
 * 在正文上叠几层不挡鼠标的标记 ——
 *   - 新增：淡入 + 左边绿色细条；修改：底色高亮约 1.5 秒后渐隐 + 细条；移动：新位置细条 + 原位置一道虚线；
 *   - 删除：一道红色细线（点开看原文），几秒后收成很短的一截；下一次改动时全部清掉；
 *   - 自动平滑滚到第一处改动 —— 用户正在滚 / 选字 / 写字时不跳，只在顶部条上说一声；
 *   - 顶部小条「本次改了 N 处 ↑ ↓ ✕」逐处跳转。
 * 系统开了「减少动态效果」时只高亮不做动画（CSS 的 `prefers-reduced-motion`，滚动也不平滑）。
 * 大文件不比（>2MB / >20000 行），顶部条只说「已更新」。
 *
 * 位置靠 DOM 量：Markdown 按块上的源文件行号（`data-sl` / `data-el`，`mdSourceLines.ts`），代码 / 纯文本按 `<pre>` 里的文字行。
 * 标记是叠上去的绝对定位层，不改正文的 DOM（Markdown 的块、代码高亮的 span 都是 React 管的）。
 */

/** 每个标签上次看到的正文（标签切走再切回来、预览被临时卸掉都不算改动）。 */
const seen = new Map<string, PreviewSeen>();
const SEEN_MAX = 24;
function remember(tabId: string, v: PreviewSeen): void {
  seen.delete(tabId);
  seen.set(tabId, v);
  while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as string);
}

/** 正文是在这么久之内从盘上读进来的才标 —— 退出批注、切回原文这类"看到的正文变了"不是这次的改动。 */
const FRESH_MS = 4000;
/** 删除那道红线多久后收短 */
const DEL_SHRINK_MS = 4000;

interface Box { top: number; height: number }
interface Mark { hunk: PreviewHunk; box: Box; from?: Box }
interface Batch { tabId: string; gen: number; diff: PreviewDiff; open: boolean; held: boolean }

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** `<pre>` 里每一行文字的位置（代码高亮把文字切成很多 span，按文字偏移在文本节点里找）。 */
function textLineBoxes(root: HTMLElement, wrapTop: number) {
  const pre = (root.querySelector('pre') as HTMLElement | null) || root;
  const nodes: Text[] = [];
  const starts: number[] = [];
  let total = 0;
  const walker = document.createTreeWalker(pre, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push(n as Text);
    starts.push(total);
    total += (n as Text).data.length;
  }
  const lineStarts = [0];
  nodes.forEach((n, i) => {
    for (let k = n.data.indexOf('\n'); k !== -1; k = n.data.indexOf('\n', k + 1)) lineStarts.push(starts[i] + k + 1);
  });
  const locate = (off: number): [Text, number] | null => {
    if (!nodes.length) return null;
    let lo = 0;
    let hi = nodes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= off) lo = mid; else hi = mid - 1;
    }
    return [nodes[lo], Math.min(off - starts[lo], nodes[lo].data.length)];
  };
  const rectOf = (a: number, b: number): Box | null => {
    const s = locate(a);
    const e = locate(b);
    if (!s || !e) return null;
    const r = document.createRange();
    r.setStart(s[0], s[1]);
    r.setEnd(e[0], e[1]);
    const rect = r.getBoundingClientRect();
    if (!rect.height) return null;
    return { top: rect.top - wrapTop, height: rect.height };
  };
  const lineCount = lineStarts.length;
  /** 第 from–to 行（从 1 起）占的框；不含最后一行的换行（否则框会多出下一行的开头） */
  const lines = (from: number, to: number): Box | null => {
    if (from > lineCount) return null;
    const a = lineStarts[from - 1];
    const lastEnd = to < lineCount ? lineStarts[to] - 1 : total;
    const b = lastEnd > a ? lastEnd : Math.min(a + 1, total);
    return rectOf(a, b);
  };
  /** 第 L 行之前那条缝（删除 / 移走的位置） */
  const gap = (line: number): Box | null => {
    if (line <= lineCount) { const b = lines(line, line); if (b) return { top: b.top, height: 0 }; }
    const last = lines(lineCount, lineCount);
    return last ? { top: last.top + last.height, height: 0 } : null;
  };
  return { lines, gap };
}

/** Markdown：按块上的源文件行号找元素（只取最里层那几个），框是它们合起来的范围。 */
function mdLineBoxes(root: HTMLElement, wrapTop: number) {
  const items = [...root.querySelectorAll<HTMLElement>('[data-sl]')].map((el) => ({
    el, sl: Number(el.dataset.sl), el2: Number(el.dataset.el),
  })).filter((x) => Number.isFinite(x.sl) && Number.isFinite(x.el2));
  const boxOf = (els: HTMLElement[]): Box | null => {
    let top = Infinity;
    let bottom = -Infinity;
    for (const el of els) {
      const r = el.getBoundingClientRect();
      if (!r.height && !r.width) continue;
      top = Math.min(top, r.top);
      bottom = Math.max(bottom, r.bottom);
    }
    return Number.isFinite(top) ? { top: top - wrapTop, height: Math.max(2, bottom - top) } : null;
  };
  const gap = (line: number): Box | null => {
    const next = items.find((x) => x.sl >= line);
    if (next) { const b = boxOf([next.el]); if (b) return { top: b.top - 3, height: 0 }; }
    const r = root.getBoundingClientRect();
    return { top: r.bottom - wrapTop, height: 0 };
  };
  const lines = (from: number, to: number): Box | null => {
    const hits = items.filter((x) => x.sl <= to && x.el2 >= from);
    const leaf = hits.filter((x) => !hits.some((y) => y !== x && x.el.contains(y.el)));
    const b = boxOf(leaf.map((x) => x.el));
    if (b) return b;
    /* 改的只是块和块之间的空行：在下一块前面标一小截 */
    const g = gap(from);
    return g ? { top: g.top, height: 4 } : null;
  };
  return { lines, gap };
}

export const PreviewChangeLayer: React.FC<{
  tabId: string;
  /** 显示出来的正文 —— 和渲染出来的行一一对应（Markdown 是源文件，美化过的 JSON 是美化后的那份） */
  text: string;
  mode: 'md' | 'text';
  /** 视图变体（渲染 / 原文 / 美化 JSON）—— 变了不算改动 */
  variant: string;
  /** 这一版是什么时候从盘上读进来的（`FileTab.changedAt`）—— 只有刚读进来的才标改动 */
  changedAt?: number;
  /**
   * 原文件超过逐处比对的上限（预览被截断、或者 >2MB，见 `previewTooLarge`）—— 文件变了只说「已更新」，不 diff。
   * 这时正文可能一模一样（只改了截断之后的部分），所以靠 `stamp`（盘上文件的大小 + 修改时间）认出变没变。
   */
  large?: boolean;
  stamp?: string;
  /**
   * 整份正文（预览被截断、但原文件不超过 2MB 时主进程给的，见 `workspace:read` 的 `fullText`）—— 按它比，
   * 截断之后的改动也算得出来：显示出来的那部分照常标、能跳，截断之后的只在顶部条上数出来。不给 = 就按 `text` 比。
   */
  diffText?: string;
  /** 顶部条挂在哪（预览栏顶上 💬 / 原文 那一行）；没有就自己钉在正文上方 */
  barSlot?: HTMLElement | null;
  /** 自动跳之前调一下 —— 停掉还在进行的"滚回上次位置"，免得两边抢 */
  beforeJump?: () => void;
  children: React.ReactNode;
}> = ({ tabId, text, mode, variant, changedAt, large = false, stamp, diffText, barSlot, beforeJump, children }) => {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const marksRef = useRef<Mark[]>([]);
  marksRef.current = marks;
  const [idx, setIdx] = useState(-1);
  const [shrunk, setShrunk] = useState(false);
  const [openDel, setOpenDel] = useState<number | null>(null);
  const genRef = useRef(0);
  const lastInputRef = useRef(0);
  const changedAtRef = useRef(changedAt);
  changedAtRef.current = changedAt;

  /* 正文变了：和这个标签上次看到的比 */
  useLayoutEffect(() => {
    const prev = seen.get(tabId);
    /* 拿来比的是整份正文（有的话）—— 预览只显示了前一截时，后面改了也要算得到 */
    const basis = diffText ?? text;
    remember(tabId, { variant, text: basis, stamp });
    const fresh = Date.now() - (changedAtRef.current || 0) <= FRESH_MS;
    const decision = previewChangeDecision(prev, { variant, text: basis, stamp, large, fresh });
    if (!prev || prev.variant !== variant) { setBatch((b) => (b && b.tabId !== tabId ? null : b)); return; }
    if (decision === 'none') return;
    if (decision === 'clear') { setBatch(null); setMarks([]); return; }
    const diff: PreviewDiff = decision === 'skipped' ? { skipped: true, hunks: [] } : diffForPreview(prev.text, basis);
    if (!diff.skipped && !diff.hunks.length) return;
    genRef.current += 1;
    setBatch({ tabId, gen: genRef.current, diff, open: true, held: false });
    setIdx(-1);
    setShrunk(false);
    setOpenDel(null);
  }, [tabId, text, variant, stamp, large, diffText]);

  /* 用户在预览里动手（滚轮、拖滚动条、按键、触摸）的时间 —— 刚动过就不自动跳 */
  useEffect(() => {
    const host = wrapRef.current?.closest('.workspace-file-modal-body') as HTMLElement | null;
    if (!host) return;
    const onInput = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('.rv-toggle-bar, .pv-change-bar')) return;   // 点提示条 / 顶部条上的按钮不算在看正文
      lastInputRef.current = Date.now();
    };
    const evs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    for (const ev of evs) host.addEventListener(ev, onInput, { capture: true, passive: true });
    return () => { for (const ev of evs) host.removeEventListener(ev, onInput, true); };
  }, []);

  /* 量位置：每批改动量一次，之后容器宽度 / 内容高度变了（图片加载、拖面板）再量 */
  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap || !batch || batch.tabId !== tabId || batch.diff.skipped) { setMarks([]); return; }
    const wrapTop = wrap.getBoundingClientRect().top;
    const geo = mode === 'md' ? mdLineBoxes(wrap, wrapTop) : textLineBoxes(wrap, wrapTop);
    const out: Mark[] = [];
    /* 只标显示出来的那部分；截断之后的那几处数在顶部条上（`beyond`） */
    for (const h of splitShown(batch.diff.hunks, text).visible) {
      const box = h.kind === 'del' ? geo.gap(h.from) : geo.lines(h.from, h.to);
      if (!box) continue;
      out.push({ hunk: h, box, ...(h.kind === 'move' && h.movedFromAt ? { from: geo.gap(h.movedFromAt) || undefined } : {}) });
    }
    setMarks(out);
  }, [batch, tabId, mode, text]);
  useLayoutEffect(() => { measure(); }, [measure]);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !batch) return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; measure(); });
    });
    ro.observe(wrap);
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [batch, measure]);

  /* 删除的红线几秒后收短 */
  useEffect(() => {
    if (!batch) return;
    setShrunk(false);
    const timer = window.setTimeout(() => setShrunk(true), DEL_SHRINK_MS);
    return () => window.clearTimeout(timer);
  }, [batch?.gen]);

  const scrollToMark = useCallback((m: Mark | undefined, smooth: boolean) => {
    const wrap = wrapRef.current;
    const host = wrap?.closest('.workspace-file-modal-body') as HTMLElement | null;
    if (!wrap || !host || !m) return;
    const hostRect = host.getBoundingClientRect();
    const y = wrap.getBoundingClientRect().top + m.box.top - hostRect.top + host.scrollTop;
    /* 顶上钉着一两条（💬 / 原文、本次改了 N 处）—— 留出它们的高度，再往上留一点上下文 */
    const top = Math.max(0, y - Math.min(120, host.clientHeight / 4));
    host.scrollTo({ top, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
  }, []);

  /* 新的一批量好之后：自动滚到第一处（已经在视口里就不动）—— 用户正在看 / 选字 / 写字时不跳，只在顶部条上说 */
  const jumpedGen = useRef(0);
  useEffect(() => {
    if (!batch || !marks.length || jumpedGen.current === batch.gen) return;
    jumpedGen.current = batch.gen;
    const wrap = wrapRef.current;
    const host = wrap?.closest('.workspace-file-modal-body') as HTMLElement | null;
    if (!wrap || !host) return;
    const first = marks[0];
    const hostRect = host.getBoundingClientRect();
    const y = wrap.getBoundingClientRect().top + first.box.top;
    if (y >= hostRect.top + 40 && y + Math.min(first.box.height, 40) <= hostRect.bottom) { setIdx(0); return; }
    const sel = window.getSelection();
    const panel = host.closest('.workspace-file-panel');
    const hasSelection = !!sel && !sel.isCollapsed && !!sel.anchorNode && !!panel?.contains(sel.anchorNode);
    const active = document.activeElement as HTMLElement | null;
    const editing = !!active && !!panel?.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable);
    if (!shouldAutoJump({ now: Date.now(), lastUserInputAt: lastInputRef.current, hasSelection, editing })) {
      setBatch((b) => (b && b.gen === batch.gen ? { ...b, held: true } : b));
      return;
    }
    setIdx(0);
    /*
      隔两帧再滚：预览栏在正文变了之后会先「滚回这个标签上次的位置」（App 的 restoreScroll，第一帧就设 scrollTop），
      父组件的 effect 在这个之后才跑 —— 当场滚的话平滑滚动刚起步就被它打断。
    */
    /* 不在 cleanup 里取消：之后量位置（ResizeObserver）会换一份 marks、重跑这个 effect，那不该把这次跳转吞掉。卸载了 wrapRef 是空的，滚不了 */
    const gen = batch.gen;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (genRef.current !== gen) return;   // 这期间又来了一批，按新的那批跳
      beforeJump?.();
      scrollToMark(marksRef.current[0] || first, true);
    }));
  }, [batch, marks, scrollToMark, beforeJump]);

  const go = (dir: 1 | -1) => {
    const next = stepIndex(idx, marks.length, dir);
    if (next < 0) return;
    setIdx(next);
    setBatch((b) => (b ? { ...b, held: false } : b));
    beforeJump?.();
    scrollToMark(marks[next], true);
  };

  const live = batch && batch.tabId === tabId ? batch : null;
  const count = live ? live.diff.hunks.length : 0;
  const beyond = live && !live.diff.skipped ? splitShown(live.diff.hunks, text).beyond : 0;
  const bar = live && live.open && (live.diff.skipped || count > 0) ? (
    <div className={`pv-change-bar${barSlot ? '' : ' pv-inline'}`} role="status">
      {live.diff.skipped ? (
        <span className="pv-change-text">{t('Updated (large file, so changes are not marked one by one)')}</span>
      ) : (
        <>
          <span className="pv-change-text">
            {t('Changed {n} places this time', { n: count })}
            {idx >= 0 && marks.length > 1 ? <span className="pv-change-pos"> {idx + 1}/{marks.length}</span> : null}
          </span>
          {beyond > 0 && <span className="pv-change-held">{t('{n} of them are past the truncated preview (open the file to see them)', { n: beyond })}</span>}
          {live.held && <span className="pv-change-held">{t('You were reading, so the view did not jump')}</span>}
          <button type="button" className="pv-change-btn" title={t('Previous change')} onClick={() => go(-1)} disabled={!marks.length}>↑</button>
          <button type="button" className="pv-change-btn" title={t('Next change')} onClick={() => go(1)} disabled={!marks.length}>↓</button>
        </>
      )}
      <button type="button" className="pv-change-btn" title={t('Hide')} onClick={() => setBatch((b) => (b ? { ...b, open: false } : b))}>✕</button>
    </div>
  ) : null;

  return (
    <div className="pv-change-host" ref={wrapRef}>
      {bar && (barSlot ? createPortal(bar, barSlot) : bar)}
      {children}
      {live && !live.diff.skipped && marks.length > 0 && (
        <div className="pv-marks" key={live.gen}>
          {marks.map((m, i) => {
            const h = m.hunk;
            if (h.kind === 'del') {
              return (
                <div key={`d${i}`} className={`pv-del${shrunk ? ' shrunk' : ''}${idx === i ? ' current' : ''}`} style={{ top: m.box.top }}>
                  <button
                    type="button"
                    className="pv-del-line"
                    title={t('Something was deleted here. Click to see the original text')}
                    onClick={() => setOpenDel((cur) => (cur === i ? null : i))}
                  />
                  {openDel === i && (
                    <div className="pv-del-pop">
                      <div className="pv-del-head">
                        <span>{t('Deleted text')}</span>
                        <button type="button" className="pv-change-btn" title={t('Close')} onClick={() => setOpenDel(null)}>✕</button>
                      </div>
                      <pre>{h.original}</pre>
                    </div>
                  )}
                </div>
              );
            }
            return (
              <React.Fragment key={`m${i}`}>
                <div className={`pv-mark pv-${h.kind}${idx === i ? ' current' : ''}`} style={{ top: m.box.top, height: m.box.height }}>
                  {(h.kind === 'add' || h.kind === 'move') && <div className="pv-reveal" />}
                </div>
                {m.from && <div className="pv-move-from" style={{ top: m.from.top }} />}
              </React.Fragment>
            );
          })}
        </div>
      )}
    </div>
  );
};
