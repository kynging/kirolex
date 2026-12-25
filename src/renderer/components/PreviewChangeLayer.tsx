import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { usePreviewZoom } from '../previewZoomContext';
import { previewChangeDecision, shouldAutoJump, stepIndex, type PreviewSeen } from '../previewChanges';
import { attributeChanges, markShown, relocateIndex, diffRevisions, displayAfterSettle, displayPlan, revisionBarShown, rejectChanges, type RevBase, type RevDisplay, type RevItem } from '../revisionModel';
import { applyFlow, revAnchor, transplantFlow } from '../revisionFlow';
import { signalPreviewReady } from '../zoomAnchor';
import {
  acceptRevisions, compareFor, finalizeRevision, getDisplay, rejectAllRevisions, setDisplay as saveDisplay, stopCompare,
  syncRevision, useRevisionVersion, type RevisionRecord,
} from '../revisionClient';
import { historyWhen } from '../fileHistoryView';
import { MarkdownView } from './ChatArea';
import { RevFlowBars, RevisionBar, RevisionPanel, barsFromPlaced, flashRevision, toggleRevBlocks, useRevHoverPop, useRevisionKeys, type RevActions, type RevBar } from './RevisionUi';

/**
 * **右侧预览：修订模式（照 Word「审阅 → 修订」）** —— 包在 Markdown / 代码 / 纯文本预览外面的一层。
 *
 * 以**基准版本**（这条会话第一次在预览栏打开这份文件时的那一版，`~/.kirolex/revisions/` 落盘）为起点，标出「基准 → 当前」的
 * **全部**差别（revisionModel.ts）—— 不是只标上一次写入：
 *   - 照 Word「所有标记」：修订**插进文字流**（revisionFlow.ts）—— 删除 / 被替换的原文是原位置的 `<del>`（修订色删除线，占正常宽度），
 *     新文字是 `<ins>`（修订色下划线，无底色无框），修改 = 先 del 后 ins；有改动的段落左边距一条修订线（最近一次写入的加粗）；
 *     没有任何盖在正文上的东西；悬停 / 点中一处出「✓ 接受 / ↶ 拒绝」小浮层；简单标记只显示当前版本，点修订线展开那一段；
 *   - 顶部条「累计 M 处改动（未定稿）· 本次 N 处 · ↑ ↓ · 接受 / 拒绝 · 定稿 · 全部撤销 · 修订列表 · 显示模式」；
 *   - 新一次写入落地时先跳到本次第一处 —— 用户正在滚 / 选字 / 写字时不跳，只在顶部条上说一声。
 * 「拒绝」一处 = KiroLex 直接把这一处改回原文写回文件（不经模型，`reviewWriteFile` 写前备份）。
 * 系统开了「减少动态效果」时只高亮不做动画（CSS 的 `prefers-reduced-motion`，滚动也不平滑）。
 * 大文件不比（>2MB / >20000 行 / 截断了又没有整份正文），顶部条只说「已更新」。
 *
 * 正文照常由 React 渲染（藏起来），修订插在它的一份拷贝里 —— 不动 React 管着的 DOM；位置直接量插进去的元素。
 */

/** 每个标签上次看到的正文（只给大文件的「已更新」用：大文件不做修订比对）。 */
const seen = new Map<string, PreviewSeen>();
const SEEN_MAX = 24;
function remember(tabId: string, v: PreviewSeen): void {
  seen.delete(tabId);
  seen.set(tabId, v);
  while (seen.size > SEEN_MAX) seen.delete(seen.keys().next().value as string);
}

/** 正文是在这么久之内从盘上读进来的才标 —— 退出批注、切回原文这类"看到的正文变了"不是这次的改动。 */
const FRESH_MS = 4000;

interface Box { top: number; height: number }
interface Mark { item: RevItem; box: Box }

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

/** 文件正文 → 修订比对用的行（行尾的 `\r` 不算改动） */
const linesOf = (s: string): RevBase => ({ lines: String(s ?? '').replace(/\r\n/g, '\n').split('\n') });

export const PreviewChangeLayer: React.FC<{
  tabId: string;
  /** 显示出来的正文 —— 和渲染出来的行一一对应（Markdown 是源文件，美化过的 JSON 是美化后的那份） */
  text: string;
  mode: 'md' | 'text';
  /** 视图变体（渲染 / 原文 / 美化 JSON）—— 变了不算改动 */
  variant: string;
  /** 这一版是什么时候从盘上读进来的（`FileTab.changedAt`）—— 大文件只在刚读进来时说「已更新」 */
  changedAt?: number;
  /**
   * 原文件超过逐处比对的上限（预览被截断、或者 >2MB，见 `previewTooLarge`）—— 文件变了只说「已更新」，不做修订比对。
   * 这时正文可能一模一样（只改了截断之后的部分），所以靠 `stamp`（盘上文件的大小 + 修改时间）认出变没变。
   */
  large?: boolean;
  stamp?: string;
  /**
   * 整份正文（预览被截断、但原文件不超过 2MB 时主进程给的，见 `workspace:read` 的 `fullText`）—— 按它比，
   * 截断之后的改动也算得出来：显示出来的那部分照常标、能跳，截断之后的只在列表 / 计数里。不给 = 就按 `fileText` 比。
   */
  diffText?: string;
  /** 修订模式：打开这份文件的会话（改动记录按会话 + 文件记）、文件路径、文件的原文（不是美化过的那份） */
  ownerSessionId?: string;
  path: string;
  fileText: string;
  /** 正文已经从盘上读进来了（重启后开回来、还没读过的标签是空的 —— 拿空正文当基准会把全文标成新增） */
  ready?: boolean;
  /** 顶部条挂在哪（预览栏顶上 💬 / 原文 那一行）；没有就自己钉在正文上方 */
  barSlot?: HTMLElement | null;
  /** 自动跳之前调一下 —— 停掉还在进行的"滚回上次位置"，免得两边抢 */
  beforeJump?: () => void;
  children: React.ReactNode;
}> = ({ tabId, text, mode, variant, changedAt, large = false, stamp, diffText, ownerSessionId: sessionId, path, fileText, ready = true, barSlot, beforeJump, children }) => {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  /** 大文件：变了只说「已更新」 */
  const [skipped, setSkipped] = useState<{ tabId: string; open: boolean } | null>(null);
  /**
   * **基准 → 当前的全部改动** —— 按盘上的记录算出来的视图（`syncRevision`）：切会话再切回、这一层被卸掉又挂上、重启之后都按
   * 盘上那份算回同一份列表；不放在这个组件的 state 里当「真」的那份。
   */
  const [view, setView] = useState<{ tabId: string; items: RevItem[]; record: RevisionRecord | null; compare?: { when: string } } | null>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const marksRef = useRef<Mark[]>([]);
  marksRef.current = marks;
  const [idx, setIdx] = useState(-1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [barOpen, setBarOpen] = useState(true);
  const [held, setHeld] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [display, setDisplayState] = useState<RevDisplay>(() => getDisplay(sessionId, path));
  /* 显示模式按（会话, 文件）记住：换了会话 / 文件就读那一份的 */
  useEffect(() => { setDisplayState(getDisplay(sessionId, path)); }, [sessionId, path]);
  const [jumpGen, setJumpGen] = useState(0);
  const lastSeqRef = useRef<{ tabId: string; seq: number } | null>(null);
  const lastInputRef = useRef(0);
  const changedAtRef = useRef(changedAt);
  changedAtRef.current = changedAt;
  const revVersion = useRevisionVersion();
  /** 比对用的那份正文（截断了但有整份正文时按整份） */
  const basis = diffText ?? fileText;
  const curRef = useRef<RevBase>(linesOf(basis));
  curRef.current = linesOf(basis);

  /* 大文件：和这个标签上次看到的比，变了就说「已更新」 */
  useLayoutEffect(() => {
    if (!large) { setSkipped((s) => (s && s.tabId === tabId ? null : s)); return; }
    const prev = seen.get(tabId);
    remember(tabId, { variant, text: basis, stamp });
    const fresh = Date.now() - (changedAtRef.current || 0) <= FRESH_MS;
    const decision = previewChangeDecision(prev, { variant, text: basis, stamp, large, fresh });
    const diff = decision === 'skipped' ? { skipped: true, hunks: [] } : null;
    if (diff) setSkipped({ tabId, open: true });
  }, [tabId, text, variant, stamp, large, diffText]);

  /* 修订：和盘上的基准整份比（第一次打开时这一版就是基准） */
  useEffect(() => {
    if (large || !ready) return;
    let live = true;
    const cur = curRef.current;
    void (async () => {
      const cmp = compareFor(sessionId, path);
      if (cmp) {
        const r = await window.kiroApi.historyRead?.(sessionId, path, cmp.id).catch(() => null);
        if (!live) return;
        if (r?.ok && typeof r.text === 'string') {
          const { items } = attributeChanges([], diffRevisions(linesOf(r.text), cur), null);
          setView({ tabId, items, record: null, compare: { when: historyWhen(cmp.at, Date.now()) } });
          setBarOpen(true);
          return;
        }
        setNote(t('Could not load that version for comparison'));
      }
      const v = await syncRevision({ sid: sessionId, path, cur });
      if (!live) return;
      setView({ tabId, items: v.items, record: v.record });
      const seq = v.record?.seq ?? 0;
      const last = lastSeqRef.current;
      if (last && last.tabId === tabId && seq > last.seq) { setBarOpen(true); setJumpGen((g) => g + 1); }
      lastSeqRef.current = { tabId, seq };
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, basis, large, ready, sessionId, path, revVersion]);

  /* 用户在预览里动手（滚轮、拖滚动条、按键、触摸）的时间 —— 刚动过就不自动跳 */
  useEffect(() => {
    const host = wrapRef.current?.closest('.workspace-file-modal-body') as HTMLElement | null;
    if (!host) return;
    const onInput = (e: Event) => {
      const el = e.target as HTMLElement | null;
      if (el?.closest?.('.rv-toggle-bar, .pv-change-bar, .pv-rev-panel')) return;   // 点提示条 / 顶部条上的按钮不算在看正文
      lastInputRef.current = Date.now();
    };
    const evs = ['wheel', 'pointerdown', 'keydown', 'touchstart'] as const;
    for (const ev of evs) host.addEventListener(ev, onInput, { capture: true, passive: true });
    return () => { for (const ev of evs) host.removeEventListener(ev, onInput, true); };
  }, []);

  const live = view && view.tabId === tabId ? view : null;
  const items = live?.items || [];
  /** 显示出来的就是文件原文（美化过的 JSON 不是 —— 那时行号对不上，只给列表 / 计数，不在正文上画） */
  const drawable = variant !== 'pretty';
  /*
    **修订插进文字流**（照 Word「所有标记」）：正文照常渲染在一个藏起来的容器里（React 管它），渲染好之后**拷一份**到修订容器里，
    再把修订插进去（`applyFlow`：原文 `<del>`、新文字 `<ins>`，修改 = 先 del 后 ins）—— 不改 React 管着的那份 DOM。
    截断的预览只插显示出来的那部分（`markShown`），之后的只在列表 / 计数里。位置（逐处跳转、自动跳）直接量插进去的元素；
    左边距修订线按段落量。图片加载、面板拖宽之后重新量。
  */
  const plan0 = displayPlan(display);
  const flowOn = !!live && drawable && items.length > 0 && (plan0.marks || plan0.bars);
  /*
    批注模式（variant="review"，正文是 ReviewPane 的逐块列表，每块带 💬 / ＋ / ✕ / ✎ / 撤销这些 React 按钮）：**不拷整份**（拷出来的按钮
    没有 React 事件，点了没用）—— 插好修订的那份只把每块的**正文部分**搬回真的 DOM（transplantFlow），按钮、正在写的框都还是真的。
  */
  const inPlace = variant === 'review';
  const flowOnCopy = flowOn && !inPlace;
  const undoRef = useRef<(() => void) | null>(null);
  const srcRef = useRef<HTMLDivElement | null>(null);
  /** 拷贝 / 搬进去的正文没有 React 的事件：链接自己接（外链交给系统浏览器，别的不跳走） */
  const onFlowLink = (e: Event) => {
    const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) void window.kiroApi.openExternal?.(href, sessionId);
  };
  const flowRef = useRef<HTMLDivElement | null>(null);
  const [bars, setBars] = useState<RevBar[]>([]);
  const blocksRef = useRef<Map<string, Element>>(new Map());
  const remeasureRef = useRef<() => void>(() => {});
  const flowSig = items.map((x) => `${x.id}${x.recent ? '*' : ''}`).join('|');
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const src = srcRef.current;
    const flow = flowRef.current;
    /* 上一次搬进真 DOM 的那几块先拿掉（重新插之前、关掉修订视图时） */
    undoRef.current?.();
    undoRef.current = null;
    /* 没有要插的修订（最终效果 / 没有改动）：正文就是 React 渲染出来的那份，此刻就排好了 —— 发就绪事件（App 按阅读位置定位） */
    if (!flowOn || !wrap || !src || (!inPlace && !flow)) { setMarks([]); setBars([]); signalPreviewReady(wrapRef.current); return; }
    const shown = String(text ?? '').split('\n').length;
    const visible = items.filter((it) => markShown(it, shown, curRef.current.lines.length));
    const recent = new Set(items.filter((x) => x.recent).map((x) => x.id));
    const remeasure = () => {
      const top0 = wrap.getBoundingClientRect().top;
      const out: Mark[] = [];
      for (const it of visible) {
        const box = inPlace ? src : flow!;
        const el = box.querySelector(`[data-rev-id="${CSS.escape(it.id)}"]`);
        if (!el) continue;
        const r = revAnchor(el, box).getBoundingClientRect();
        out.push({ item: it, box: { top: r.top - top0, height: r.height } });
      }
      setMarks(out);
      /* 批注模式：修订线按真 DOM 里那一块（li）量（插修订的那份拷贝没挂在页面上） */
      const live = inPlace
        ? placed.map((p) => ({ id: p.id, block: src.querySelector(`[data-rev-id="${CSS.escape(p.id)}"]`)?.closest('li[data-sl]') ?? null }))
        : placed;
      setBars(barsFromPlaced(live, wrap, (id) => recent.has(id)));
    };
    remeasureRef.current = remeasure;
    /*
      插修订：批注模式是一份不挂在页面上的拷贝（插好之后只把每块的正文部分搬回真 DOM，transplantFlow），其余是修订容器本身。
      对齐用**显示出来的那份正文**（`text`）：修订的行号按整份文件算，但显示的那部分行号和整份一样；截断时整份比显示的多出一大截，
      拿整份去对会对不上。Markdown 渲染出来的字（没有 # / - / ** 这些标记）按字对齐过去。
    */
    let placed: ReturnType<typeof applyFlow>['placed'] = [];
    /** 批注模式：自己动 DOM 的那一会儿（MutationObserver 不把它当成 React 改了正文） */
    let applying = false;
    const annotate = () => {
      if (inPlace) {
        applying = true;
        undoRef.current?.();
        undoRef.current = null;
        const target = src.cloneNode(true) as HTMLElement;
        placed = applyFlow(target, visible, linesOf(text), { recent: (id) => recent.has(id) }).placed;
        undoRef.current = transplantFlow(src, target, 'li[data-sl]', '.rv-review-md, pre.rv-review-text');
        /* 搬进去的正文里的链接没有 React 事件：自己接（外链交给系统浏览器，别的不跳走） */
        for (const part of Array.from(src.querySelectorAll('.rev-flow-part'))) part.addEventListener('click', onFlowLink);
        mo?.takeRecords();
        applying = false;
      } else {
        flow!.replaceChildren(...Array.from((src.cloneNode(true) as HTMLElement).childNodes));
        placed = applyFlow(flow!, visible, linesOf(text), { recent: (id) => recent.has(id) }).placed;
      }
      blocksRef.current = new Map(placed.filter((p) => p.block).map((p) => [p.id, p.block!]));
      remeasure();
      /* 修订插好了：发就绪事件（App 按阅读位置的锚点定位） */
      signalPreviewReady(wrap);
    };
    /*
      **批注模式：React 改了真正文就重新搬一遍**——例如点 ✎ 时 ReviewPane 把同一个 div 从正文换成编辑框（class 变成 rv-edit-slot）、
      正文重新渲染：先把搬进去的拿掉、藏起来的放出来，下一帧按此刻的 DOM 重新插（正在编辑的那一块正文部分已经不是正文，不搬、不藏，
      编辑框照常看得见）。只看会影响正文的变化（增删节点、文字、正文那一块或藏起来那一块的 class），li 的悬停 class 不算；自己动的不算。
    */
    let mo: MutationObserver | null = null;
    let again = 0;
    if (inPlace) {
      mo = new MutationObserver((recs) => {
        if (applying) return;
        const relevant = recs.some((r) => {
          if (r.type !== 'attributes') return !(r.target as Element)?.closest?.('.rev-flow-part, .pv-rev-hover');
          const el = r.target as Element;
          return el.hasAttribute?.('data-rev-hidden') || !!el.matches?.('.rv-review-md, pre.rv-review-text, .rv-edit-slot');
        });
        if (!relevant || again) return;
        /* 先马上放出来（编辑框不能有一帧是藏着的），下一帧再插 */
        applying = true;
        undoRef.current?.();
        undoRef.current = null;
        mo?.takeRecords();
        applying = false;
        again = requestAnimationFrame(() => { again = 0; annotate(); });
      });
    }
    annotate();
    mo?.observe(src, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['class'] });
    let frame = 0;
    const ro = new ResizeObserver(() => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; remeasure(); }); });
    ro.observe(inPlace ? src : flow!);
    return () => { ro.disconnect(); mo?.disconnect(); if (frame) cancelAnimationFrame(frame); if (again) cancelAnimationFrame(again); remeasureRef.current = () => {}; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowOn, flowSig, text, mode, variant]);
  /* 换显示模式（所有标记 ↔ 简单标记）：删除藏起来 / 露出来，修订线和跳转位置重新量 */
  useLayoutEffect(() => { remeasureRef.current(); signalPreviewReady(wrapRef.current); }, [display]);
  /*
    **正文布局变了也发就绪事件**（预览栏变宽 / 变窄重新断行、图片加载完）：有没有修订、所有标记 / 最终效果都一样 ——
    App 收到按阅读位置的锚点（第几块 + 块内比例）换算回去。一帧最多发一次。
  */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === 'undefined') return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; signalPreviewReady(wrap); });
    });
    ro.observe(wrap);
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, []);
  /* 预览栏缩放（正文是 CSS zoom）：块的位置变了、ResizeObserver 不一定报 —— 修订线 / 标记重新量 */
  const zoomZ = usePreviewZoom().z;
  useLayoutEffect(() => { remeasureRef.current(); }, [zoomZ]);
  /* 卸载时把搬进真 DOM 的拿掉 */
  useEffect(() => () => { undoRef.current?.(); undoRef.current = null; }, []);
  /* 拷出来的那份没有 React 的事件：链接自己接（外链交给系统浏览器，别的不跳走） */
  useEffect(() => {
    const flow = flowRef.current;
    if (!flow) return;
    flow.addEventListener('click', onFlowLink);
    return () => flow.removeEventListener('click', onFlowLink);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowOnCopy, sessionId]);
  const scrollToMark = useCallback((m: Mark | undefined, smooth: boolean) => {
    const wrap = wrapRef.current;
    const host = wrap?.closest('.workspace-file-modal-body') as HTMLElement | null;
    if (!wrap || !host || !m) return;
    const hostRect = host.getBoundingClientRect();
    const y = wrap.getBoundingClientRect().top + m.box.top - hostRect.top + host.scrollTop;
    /* 顶上钉着一两条（💬 / 原文、修订条）—— 留出它们的高度，再往上留一点上下文 */
    const top = Math.max(0, y - Math.min(120, host.clientHeight / 4));
    host.scrollTo({ top, behavior: smooth && !reducedMotion() ? 'smooth' : 'auto' });
  }, []);

  /* 新的一次写入落地、量好之后：自动滚到本次第一处（已经在视口里就不动）—— 用户正在看 / 选字 / 写字时不跳，只在顶部条上说 */
  const jumpedGen = useRef(0);
  useEffect(() => {
    if (!jumpGen || !marks.length || jumpedGen.current === jumpGen) return;
    const firstIdx = items.findIndex((x) => x.recent);
    const first = marks.find((m) => m.item.recent);
    if (firstIdx < 0 || !first) return;
    jumpedGen.current = jumpGen;
    const wrap = wrapRef.current;
    const host = wrap?.closest('.workspace-file-modal-body') as HTMLElement | null;
    if (!wrap || !host) return;
    const hostRect = host.getBoundingClientRect();
    const y = wrap.getBoundingClientRect().top + first.box.top;
    if (y >= hostRect.top + 40 && y + Math.min(first.box.height, 40) <= hostRect.bottom) { setIdx(firstIdx); return; }
    const sel = window.getSelection();
    const panel = host.closest('.workspace-file-panel');
    const hasSelection = !!sel && !sel.isCollapsed && !!sel.anchorNode && !!panel?.contains(sel.anchorNode);
    const active = document.activeElement as HTMLElement | null;
    const editing = !!active && !!panel?.contains(active) && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable);
    if (!shouldAutoJump({ now: Date.now(), lastUserInputAt: lastInputRef.current, hasSelection, editing })) { setHeld(true); return; }
    setHeld(false);
    setIdx(firstIdx);
    /*
      隔两帧再滚：预览栏在正文变了之后会先「滚回这个标签上次的位置」（App 的 restoreScroll，第一帧就设 scrollTop），
      父组件的 effect 在这个之后才跑 —— 当场滚的话平滑滚动刚起步就被它打断。
    */
    const gen = jumpGen;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (jumpedGen.current !== gen) return;
      beforeJump?.();
      scrollToMark(marksRef.current.find((m) => m.item.recent) || first, true);
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpGen, marks, scrollToMark, beforeJump]);

  /** 跳之前当场量这一处（显示模式刚换过、量好的位置可能是旧的）；简单标记下藏着的删除按它所在的那一段量（revAnchor） */
  const markNow = (it: RevItem): Mark | undefined => {
    const wrap = wrapRef.current;
    const box = inPlace ? srcRef.current : flowRef.current;
    const el = box?.querySelector(`[data-rev-id="${CSS.escape(it.id)}"]`);
    if (!wrap || !box || !el) return marksRef.current.find((m) => m.item.id === it.id);
    const r = revAnchor(el, box).getBoundingClientRect();
    return { item: it, box: { top: r.top - wrap.getBoundingClientRect().top, height: r.height } };
  };
  const focusAt = (i: number) => {
    const it = items[i];
    if (!it) return;
    setIdx(i);
    setOpenId(it.old ? it.id : null);
    beforeJump?.();
    scrollToMark(markNow(it), true);
    window.setTimeout(() => flashRevision(inPlace ? srcRef.current : flowRef.current, it.id), 350);
  };
  const go = (dir: 1 | -1) => {
    const next = stepIndex(idx, items.length, dir);
    if (next < 0) return;
    setHeld(false);
    navTargetRef.current = null;
    focusAt(next);
  };
  useRevisionKeys(() => wrapRef.current, go, items.length > 0);
  /*
    **逐处跳转按 id 认，不按序号**（同 PdfView）：「并移到下一处」记下目标 id，列表更新、标记量好之后按 id 重新找（`relocateIndex`），
    找到就滚过去、展开原文；没有目标时跟着原来那一处走，末尾那一处没了就夹在范围里。
  */
  const itemIds = items.map((x) => x.id);
  const navTargetRef = useRef<string | null>(null);
  const navCurRef = useRef<string | null>(null);
  useEffect(() => { navCurRef.current = itemIds[idx] ?? null; }, [idx]); // eslint-disable-line react-hooks/exhaustive-deps
  const focusId = (id: string | null) => {
    navTargetRef.current = id;
    const i = id ? itemIds.indexOf(id) : -1;
    if (i >= 0) focusAt(i);
  };
  useEffect(() => {
    if (!live) return;
    const target = navTargetRef.current;
    const i = relocateIndex(itemIds, { target, curId: navCurRef.current, idx });
    if (target && i >= 0 && itemIds[i] === target && marks.some((m) => m.item.id === target)) {
      navTargetRef.current = null;
      focusAt(i);
    } else if (i !== idx) setIdx(i);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [marks]);
  const setDisplay = (m: RevDisplay) => { setDisplayState(m); saveDisplay(sessionId, path, m); };

  /** 写回文件（拒绝 / 拒绝所有修订）：KiroLex 直接写（不经模型，写前备份、写入前核对盘上还是这一版） */
  const writeBack = async (next: string): Promise<string | null> => {
    if (!sessionId) return t('Undoing changes needs the chat that opened this file');
    const eol = /\r\n/.test(fileText) ? '\r\n' : '\n';
    try {
      /* 允许写回空内容（基准是空文件 / 只有空白）；写前备份、核对盘上还是这一版照旧（revision:write-text） */
      const r: any = await window.kiroApi.revisionWriteText?.(sessionId, path, next.replace(/\n/g, eol), fileText);
      return r?.ok ? null : String(r?.error || t('unknown reason'));
    } catch (err: any) { return String(err?.message || err); }
  };
  const readOnly = !!live?.compare;
  /* 预览只显示了前一截（截断）时不能拿它写回 —— 那会把后面那截删掉 */
  const canWrite = !!sessionId && typeof diffText !== 'string';
  const actions: RevActions = {
    accept: (chosen) => {
      if (!chosen.length) return;
      const cur = curRef.current;
      void acceptRevisions(sessionId, path, cur, chosen).then((v) => setView((cv) => (cv && cv.tabId === tabId ? { ...cv, items: v.items, record: v.record } : cv)));
    },
    reject: (chosen) => {
      if (!chosen.length) return;
      if (!canWrite) { setNote(sessionId ? t('This preview is truncated, so KiroLex will not write the file back') : t('Undoing changes needs the chat that opened this file')); return; }
      const next = rejectChanges(curRef.current, chosen).lines.join('\n');
      setNote(null);
      void writeBack(next).then((why) => { if (why) setNote(t('Could not undo: {why} (click Reject again to retry)', { why })); });
    },
    finalize: () => {
      void finalizeRevision(sessionId, path, curRef.current).then(() => { setIdx(-1); setOpenId(null); setDisplay(displayAfterSettle(display)); });
    },
    rejectAll: () => {
      setNote(null);
      /* 一律写回钉住的基准快照（字节一致，和 Word / PPT / PDF 同一条路）—— 接受过的那几处也一起撤回，确认框里写明 */
      void rejectAllRevisions(sessionId, path).then((err) => { if (err) setNote(t('Reject all failed: {error}', { error: err })); else { setIdx(-1); setOpenId(null); setDisplay(displayAfterSettle(display)); } });
    },
  };

  const plan = displayPlan(display);
  const snap = live?.record?.snapshot;
  /* 截断的预览：显示出来的那部分之后的改动只在列表 / 计数里（顶部条上说有几处） */
  const beyond = items.filter((x) => !markShown(x, String(text ?? '').split('\n').length, curRef.current.lines.length)).length;
  /* 显示模式不是默认的时候顶部条也留着（改动清空了也能切回来，见 revisionBarShown） */
  const showBar = !!live && revisionBarShown({ total: items.length, compare: !!live.compare, display });
  const bar = skipped && skipped.tabId === tabId && skipped.open ? (
    <div className={`pv-change-bar${barSlot ? '' : ' pv-inline'}`} role="status">
      <span className="pv-change-text">{t('Updated (large file, so changes are not marked one by one)')}</span>
      <button type="button" className="pv-change-btn" title={t('Hide')} onClick={() => setSkipped((s) => (s ? { ...s, open: false } : s))}>✕</button>
    </div>
  ) : showBar && barOpen ? (
    <RevisionBar
      className={barSlot ? '' : 'pv-inline'}
      items={items} pos={{ i: idx, n: items.length }} current={idx >= 0 ? items[idx] : undefined} go={go} focusId={focusId} actions={actions}
      name={path.split(/[\\/]/).pop() || path} held={held}
      display={display} setDisplay={setDisplay}
      panelOpen={panelOpen} togglePanel={() => setPanelOpen((v) => !v)}
      rejectWhy={canWrite ? null : sessionId ? t('This preview is truncated, so KiroLex will not write the file back') : t('Undoing changes needs the chat that opened this file')}
      rejectAllWhy={!snap ? t('Reject all is unavailable: the baseline snapshot of this file could not be kept (see the log)')
        : snap.missing ? t('Reject all is unavailable: the baseline snapshot of this file is no longer in 🕘 History') : null}
      acceptedBefore={!!live?.record && live.record.pristine !== undefined}
      compare={live!.compare ? { when: live!.compare.when, close: () => stopCompare(sessionId, path) } : null}
      busyNote={note || (!drawable ? t('Marks are drawn in the raw view') : beyond > 0 ? t('{n} of them are past the truncated preview (open the file to see them)', { n: beyond }) : null)}
      onHide={() => setBarOpen(false)}
    />
  ) : showBar ? (
    <button type="button" className="pv-change-btn pv-rev-reopen" onClick={() => setBarOpen(true)}>{t('Tracked changes ({n})', { n: items.length })}</button>
  ) : null;
  const curId = idx >= 0 ? items[idx]?.id : null;
  const byIdMap: Record<string, RevItem> = Object.fromEntries(items.map((x) => [x.id, x]));
  const hoverPop = useRevHoverPop(() => (inPlace ? srcRef.current : flowRef.current), byIdMap, readOnly ? null : actions);

  return (
    <div className={`pv-change-host${flowOn && inPlace ? ' pv-rev-inplace' : ''}`} ref={wrapRef} tabIndex={-1}>
      {bar && (barSlot ? createPortal(bar, barSlot) : bar)}
      {live && panelOpen && (
        <RevisionPanel items={items} currentId={curId} ownerSid={sessionId} actions={actions} readOnly={readOnly} onClose={() => setPanelOpen(false)}
          onJump={(id) => { if (display !== 'all') setDisplay('all'); const i = items.findIndex((x) => x.id === id); if (i >= 0) window.requestAnimationFrame(() => focusAt(i)); }} />
      )}
      {plan.showBase ? <RevisionBaseText key={snap?.id || 'none'} sessionId={sessionId} path={path} markdown={mode === 'md'} /> : (
        <>
          {/* 正文照常渲染（React 管）；修订视图开着时藏起来，显示的是插了修订的那一份拷贝 */}
          <div ref={srcRef} className={`pv-rev-src${flowOn && inPlace ? ` rev-flow${plan.bars ? ' rev-simple' : ''}` : ''}`} hidden={flowOnCopy}>{children}</div>
          {flowOnCopy && <div ref={flowRef} className={`rev-flow pv-rev-flow${plan.bars ? ' rev-simple' : ''}`} />}
        </>
      )}
      {flowOn && !plan.showBase && (
        <RevFlowBars bars={bars} onBar={(id, ids) => {
          /* 简单标记：点修订线展开 / 收起这一段的修订（展开的整段删除露出来，重新量线）；所有标记：跳到这一处 */
          if (plan.bars) { toggleRevBlocks(blocksRef.current, ids); remeasureRef.current(); return; }
          const i = items.findIndex((x) => x.id === id);
          if (i >= 0) focusAt(i);
        }} />
      )}
      {hoverPop}
    </div>
  );
};

/** 原始版本（只读）：钉住的基准快照的正文 */
const RevisionBaseText: React.FC<{ sessionId?: string; path: string; markdown: boolean }> = ({ sessionId, path, markdown }) => {
  const t = useT();
  const [text, setText] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void window.kiroApi.revisionReadBase?.(sessionId, path).then((r) => { if (live) setText(r?.ok && typeof r.text === 'string' ? r.text : null); }).catch(() => { if (live) setText(null); });
    return () => { live = false; };
  }, [sessionId, path]);
  if (text === undefined) return <div className="workspace-hint">{t('Loading…')}</div>;
  if (text === null) return <div className="workspace-hint">{t('The baseline snapshot of this file is not available, so the original version cannot be shown.')}</div>;
  return (
    <div className="pv-rev-original">
      {markdown ? <MarkdownView content={text} /> : <pre className="workspace-viewer-content">{text}</pre>}
    </div>
  );
};
