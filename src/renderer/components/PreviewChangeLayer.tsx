import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useT } from '../hooks/useLang';
import { previewChangeDecision, shouldAutoJump, stepIndex, type PreviewSeen } from '../previewChanges';
import { attributeChanges, markShown, relocateIndex, diffRevisions, displayAfterSettle, displayPlan, revisionBarShown, labelWidthPx, layoutLineLabels, rejectChanges, truncateLabel, type RevBase, type RevDisplay, type RevItem } from '../revisionModel';
import {
  acceptRevisions, compareFor, finalizeRevision, getDisplay, rejectAllRevisions, setDisplay as saveDisplay, stopCompare,
  syncRevision, useRevisionVersion, type RevisionRecord,
} from '../revisionClient';
import { historyWhen } from '../fileHistoryView';
import { MarkdownView } from './ChatArea';
import { RevisionBar, RevisionPanel, RevOldLabel, useRevisionKeys, type RevActions } from './RevisionUi';

/**
 * **右侧预览：修订模式（照 Word「审阅 → 修订」）** —— 包在 Markdown / 代码 / 纯文本预览外面的一层。
 *
 * 以**基准版本**（这条会话第一次在预览栏打开这份文件时的那一版，`~/.kirolex/revisions/` 落盘）为起点，标出「基准 → 当前」的
 * **全部**差别（revisionModel.ts）—— 不是只标上一次写入：
 *   - 新增 / 修改后的新文字：绿底 + 左边绿色细条；修改的那一处常显一个红色删除线的原文小标签（不用悬停就能看到「原来是 A」）；
 *   - 删除：原位一个红色插入符 + 常显的删除线原文标签；整段删掉的是一条细的红色虚线 +「删了一段：…」；
 *   - 最近一次写入（「本次」）先亮一下、颜色更深、带左侧细条，之前累计的更淡；原文标签都留着，直到「定稿」；
 *   - 顶部条「累计 M 处改动（未定稿）· 本次 N 处 · ↑ ↓ · 接受 / 拒绝 · 定稿 · 全部撤销 · 修订列表 · 显示模式」；
 *   - 新一次写入落地时先跳到本次第一处 —— 用户正在滚 / 选字 / 写字时不跳，只在顶部条上说一声。
 * 「拒绝」一处 = KiroLex 直接把这一处改回原文写回文件（不经模型，`reviewWriteFile` 写前备份）。
 * 系统开了「减少动态效果」时只高亮不做动画（CSS 的 `prefers-reduced-motion`，滚动也不平滑）。
 * 大文件不比（>2MB / >20000 行 / 截断了又没有整份正文），顶部条只说「已更新」。
 *
 * 位置靠 DOM 量：Markdown 按块上的源文件行号（`data-sl` / `data-el`，`mdSourceLines.ts`），代码 / 纯文本按 `<pre>` 里的文字行。
 * 标记是叠上去的绝对定位层，不改正文的 DOM（Markdown 的块、代码高亮的 span 都是 React 管的）。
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
/** 原文标签多高（px）—— 放在那一行上方 */
const LABEL_H = 15;

interface Box { top: number; height: number }
interface Mark { item: RevItem; box: Box }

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
  /** 第 L 行之前那条缝（删除的位置） */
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
  const [display, setDisplayState] = useState<RevDisplay>(() => getDisplay(path));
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
  /* 量位置：每次改动列表变了量一次，之后容器宽度 / 内容高度变了（图片加载、拖面板）再量 */
  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap || !live || !drawable) { setMarks([]); return; }
    const wrapTop = wrap.getBoundingClientRect().top;
    const geo = mode === 'md' ? mdLineBoxes(wrap, wrapTop) : textLineBoxes(wrap, wrapTop);
    const shown = String(text ?? '').split('\n').length;
    const out: Mark[] = [];
    /* 只标显示出来的那部分；截断之后的那几处只在列表 / 计数里 */
    for (const it of items) {
      if (!markShown(it, shown, curRef.current.lines.length)) continue;
      const box = it.whole && it.kind === 'del' ? geo.gap(it.from) : geo.lines(it.from, Math.max(it.from, it.to));
      if (box) out.push({ item: it, box });
    }
    setMarks(out);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, mode, text, drawable]);
  useLayoutEffect(() => { measure(); }, [measure]);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || !live) return;
    let frame = 0;
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; measure(); });
    });
    ro.observe(wrap);
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [live, measure]);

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

  const focusAt = (i: number) => {
    const it = items[i];
    if (!it) return;
    setIdx(i);
    setOpenId(it.old ? it.id : null);
    beforeJump?.();
    scrollToMark(marksRef.current.find((m) => m.item.id === it.id), true);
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
  const setDisplay = (m: RevDisplay) => { setDisplayState(m); saveDisplay(path, m); };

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
  /* 原文标签：同一行（同一个框）上的几个依次排开（从这一行 40% 宽处往右），放不下收成一个按钮 */
  const wrapW = wrapRef.current?.clientWidth || 600;
  /* 靠近正文末尾的标签（例如删到末尾的那一段）：展开的全文往上开，不然下面没有正文、浮层露在外面被切掉 */
  const wrapH = wrapRef.current?.clientHeight || 0;
  const upAt = (y: number) => (wrapH > 0 && y > wrapH - 260 ? ' up' : '');
  const labelRows = new Map<number, Mark[]>();
  for (const m of marks) if (m.item.old) labelRows.set(Math.round(m.box.top), [...(labelRows.get(Math.round(m.box.top)) || []), m]);

  return (
    <div className="pv-change-host" ref={wrapRef} tabIndex={-1}>
      {bar && (barSlot ? createPortal(bar, barSlot) : bar)}
      {live && panelOpen && (
        <RevisionPanel items={items} currentId={curId} ownerSid={sessionId} actions={actions} readOnly={readOnly} onClose={() => setPanelOpen(false)}
          onJump={(id) => { if (display !== 'all') setDisplay('all'); const i = items.findIndex((x) => x.id === id); if (i >= 0) window.requestAnimationFrame(() => focusAt(i)); }} />
      )}
      {plan.showBase ? <RevisionBaseText key={snap?.id || 'none'} sessionId={sessionId} path={path} markdown={mode === 'md'} /> : children}
      {live && marks.length > 0 && plan.bars && (
        <div className="pv-marks">
          {marks.map((m) => (
            <button key={`b${m.item.id}`} type="button" className={`pv-rev-change-bar${m.item.recent ? ' recent' : ''}`} data-rev-id={m.item.id}
              style={{ top: m.box.top, height: Math.max(4, m.box.height) }} title={t('Changed here (click to show all markup)')}
              onClick={() => { setDisplay('all'); const i = items.findIndex((x) => x.id === m.item.id); window.requestAnimationFrame(() => focusAt(i)); }} />
          ))}
        </div>
      )}
      {live && marks.length > 0 && plan.marks && (
        <div className="pv-marks">
          {marks.map((m) => {
            const it = m.item;
            const cls = `${it.recent ? ' recent' : ''}${curId === it.id ? ' current' : ''}`;
            if (it.kind === 'del') {
              /* 整段删掉：原位置一条细的红色虚线；行内删字：这一行左边一个红色插入符 —— 被删的原文在常显的标签里 */
              return it.whole
                ? <div key={`d${it.id}`} className={`pv-del-sep${cls}`} data-rev-id={it.id} style={{ top: m.box.top }} />
                : <div key={`d${it.id}`} className={`pv-del-caret${cls}`} data-rev-id={it.id} style={{ top: m.box.top, height: Math.max(8, m.box.height) }} />;
            }
            return (
              <div key={`m${it.id}`} className={`pv-mark pv-rev-${it.kind}${cls}`} data-rev-id={it.id} style={{ top: m.box.top, height: m.box.height }} />
            );
          })}
          {[...labelRows].map(([top, ms]) => {
            const lay = layoutLineLabels(ms.map((m) => ({ id: m.item.id, x: wrapW * 0.4, w: labelWidthPx(truncateLabel(m.item.old, m.item.whole && m.item.kind === 'del' ? 12 : undefined).text) + (m.item.whole && m.item.kind === 'del' ? 70 : 0) })), wrapW);
            const y = Math.max(0, top - LABEL_H);
            if (lay.collapsed) {
              const open = ms.some((m) => m.item.id === openId) || openId === `row:${top}`;
              return (
                <span key={`r${top}`} className={`pv-rev-label pv-rev-label-many${open ? ' open' : ''}${upAt(y)}`} style={{ right: 4, top: y }}
                  onClick={(e) => { e.stopPropagation(); setOpenId(open ? null : `row:${top}`); }}>
                  <span className="pv-rev-label-btn">{ms.every((m) => m.item.kind === 'del') ? t('−{n} deletions', { n: ms.length }) : t('Original ▸ ({n})', { n: ms.length })}</span>
                  {open && (
                    <span className="pv-rev-pop" onClick={(e) => e.stopPropagation()}>
                      {ms.map((m) => (
                        <span key={m.item.id} className="pv-rev-pop-row">
                          <del className="pv-rev-pop-old">{m.item.old}</del>
                          {m.item.new && <ins className="pv-rev-pop-new">{m.item.new}</ins>}
                          {!readOnly && (
                            <span className="pv-rev-pop-acts">
                              <button type="button" className="pv-change-btn pv-rev-accept" onClick={() => actions.accept([m.item])}>✓ {t('Accept')}</button>
                              <button type="button" className="pv-change-btn pv-rev-reject" onClick={() => actions.reject([m.item])}>↶ {t('Reject')}</button>
                            </span>
                          )}
                        </span>
                      ))}
                    </span>
                  )}
                </span>
              );
            }
            return lay.placed.map((p) => {
              const m = ms.find((x) => x.item.id === p.id)!;
              return (
                <RevOldLabel key={`l${p.id}`} item={m.item} open={openId === p.id} setOpen={(v) => setOpenId(v ? p.id : null)}
                  actions={readOnly ? null : actions} className={`pv-rev-inline flip${curId === p.id ? ' current' : ''}${upAt(y)}`}
                  style={{ left: p.x, top: y }} />
              );
            });
          })}
        </div>
      )}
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
