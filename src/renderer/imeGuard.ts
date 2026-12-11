/**
 * **输入框的输入法组字保护 + `[ime]` 诊断**（2026-12-11 Mac 反馈：系统拼音下在输入框里打 ClickHouse 这种长英文单词，
 * 打到第 6 个字母左右候选 / 组字突然没了，后面的字母直接上屏或者重新开始组字；Windows 上没人报过）。
 *
 * macOS 上 Chromium 遇到这些情况会取消正在进行的组字：textarea 被重新挂载、组字期间程序改了 value / 选区、
 * 焦点离开再回来、DOM 节点被换掉。读代码没找到确定的真因，所以两件事一起做：
 *   1. **保护**：组字中（compositionstart → compositionend）程序不改输入框的 value / 选区 / 焦点 —— 要改的推迟到 compositionend 之后；
 *      草稿保存也推迟到那时（`afterComposition`）。
 *   2. **日志**（主日志 `[ime]`，每行带 sessionId 和时间）：compositionstart / compositionend（value 长度、这次组字多少次更新、多久），
 *      以及组字期间出现的：textarea 卸载 / 重新挂载、程序要改 value / 选区 / focus（带来源标签、推迟了）、原生 focus / blur、
 *      React 要把 value 写成和 DOM 不一样的、输入框被禁用、渲染层长任务。不在组字期间就不写（不是每个按键都写）。
 *      下次复现时看 compositionend 之前那几行就知道是哪一步打断的。
 *
 * `createImeGuard` 是纯逻辑（不碰 DOM，tests/imeGuard.test.ts 直接测）；`useImeGuard` 是 ChatInputBox 用的接线。
 */
import { useCallback, useEffect, useMemo, useRef, type RefObject } from 'react';
import { logRendererDiag } from './rendererLag.ts';

export type ImeProgramKind = 'value' | 'selection' | 'focus';

export interface ImeGuardDeps {
  log: (line: string) => void;
  /** 输入框此刻属于哪条会话 */
  sessionId: () => string | null;
  now?: () => number;
}

export interface ImeGuard {
  isComposing(): boolean;
  compositionStart(valueLen: number): void;
  compositionUpdate(): void;
  compositionEnd(valueLen: number, dataLen: number): void;
  /**
   * 程序要动输入框（改文字 / 选区 / 焦点）：不在组字就立刻做、返回 true；组字中记一行、推迟到 compositionend 之后、返回 false。
   * 同一个 label 默认只留最后一次（例如交接草稿：只有最新那份有意义）；`each: true` 的每次都留、按先后依次做（例如粘贴插入：每一段都要进框）。
   */
  program(label: string, kind: ImeProgramKind, fn: () => void, opts?: { each?: boolean }): boolean;
  /** 组字结束后要做的事（草稿保存）：不在组字就立刻做；组字中推迟，不单独记日志（compositionend 那行带 deferred=） */
  afterComposition(label: string, fn: () => void): void;
  /** textarea 的 ref 回调：组字中被卸载 / 换了一个节点要记下来 */
  attach(node: object | null): void;
  /** 原生 focus / blur（组字中才记） */
  focusChange(kind: 'focus' | 'blur', detail: string): void;
  /** 渲染这一次：组字中 React 要写的 value 和 DOM 里的不一样、或者输入框被禁用了 */
  checkRender(state: { value: string; domValue: string | null; disabled: boolean }): void;
  /** 组字中渲染层的长任务 */
  longTask(ms: number): void;
  /** 组字中发生的其它事（例如输入框换到了别的会话） */
  note(event: string, detail?: string): void;
  /** 不管在不在组字都记一行（推迟的事到点时输入框已经换了会话、放弃 / 改写进原会话草稿） */
  report(event: string, detail?: string): void;
}

/** 长任务超过这么久才记（PerformanceObserver 'longtask' 本身是 ≥ 50ms） */
export const IME_LONGTASK_MS = 100;

export function createImeGuard(deps: ImeGuardDeps): ImeGuard {
  const now = deps.now ?? Date.now;
  let composing = false;
  let startedAt = 0;
  let updates = 0;
  /** 这一次组字期间出过的异常事件（compositionend 那行带上：哪一步之后结束的） */
  let incidents: string[] = [];
  let node: object | null = null;
  /** 组字中节点被卸载了：之后再挂上来的就是「重新挂载」 */
  let lostDuringComposition = false;
  /** 推迟的事，按加入先后；key 默认就是 label（同来源只留最后一次），`each` 的另编号 */
  const deferred = new Map<string, { label: string; fn: () => void }>();
  let seq = 0;
  let lastDisabled: boolean | null = null;

  const line = (event: string, extra = '') => {
    const t = now();
    deps.log(`${event} sessionId=${deps.sessionId() || '-'} t=${new Date(t).toISOString()}${extra ? ` ${extra}` : ''}`);
  };
  const incident = (event: string, extra = '') => {
    incidents.push(event);
    line(event, extra);
  };
  /** 组字结束：记一行，再把推迟的事按顺序做掉 */
  const finish = (event: string, valueLen: number | null, dataLen: number | null) => {
    const was = composing;
    composing = false;
    const pending = [...deferred.entries()];
    deferred.clear();
    const parts = [valueLen === null ? '' : `len=${valueLen}`, dataLen === null ? '' : `data=${dataLen}`, `updates=${updates}`, `dur=${was ? Math.max(0, Math.round(now() - startedAt)) : 0}ms`].filter(Boolean);
    if (!was) parts.push('nostart');
    if (pending.length) parts.push(`deferred=${pending.map(([, d]) => d.label).join(',')}`);
    if (incidents.length) parts.push(`after=${incidents.join(',')}`);
    line(event, parts.join(' '));
    incidents = [];
    for (const [, { fn }] of pending) {
      try { fn(); } catch { /* 推迟的那件事出错不影响别的 */ }
    }
  };

  return {
    isComposing: () => composing,
    compositionStart(valueLen) {
      composing = true;
      startedAt = now();
      updates = 0;
      incidents = [];
      line('compositionstart', `len=${valueLen}`);
    },
    compositionUpdate() {
      if (composing) updates += 1;
    },
    compositionEnd(valueLen, dataLen) {
      finish('compositionend', valueLen, dataLen);
    },
    program(label, kind, fn, opts) {
      if (!composing) { fn(); return true; }
      deferred.set(opts?.each ? `${label}#${++seq}` : label, { label, fn });
      incident(`program-${kind}`, `src=${label} deferred=1`);
      return false;
    },
    afterComposition(label, fn) {
      if (!composing) { fn(); return; }
      deferred.set(label, { label, fn });
    },
    attach(next) {
      if (next === node) return;
      if (next === null) {
        node = null;
        /* 节点没了，compositionend 不一定还会来：当它结束了，免得推迟的事一直压着 */
        if (composing) { lostDuringComposition = true; incident('textarea-unmount'); finish('composition-lost', null, null); }
        return;
      }
      if (node !== null && composing) incident('textarea-replaced');
      else if (lostDuringComposition) line('textarea-remount');
      lostDuringComposition = false;
      node = next;
    },
    focusChange(kind, detail) {
      if (!composing) return;
      incident(kind, detail);
      /* 正常是先 compositionend 再 blur；组字中就丢了焦点 = 组字已经没了，同上 */
      if (kind === 'blur') finish('composition-lost', null, null);
    },
    checkRender({ value, domValue, disabled }) {
      const disabledChanged = lastDisabled !== null && lastDisabled !== disabled;
      lastDisabled = disabled;
      if (!composing) return;
      if (domValue !== null && domValue !== value) incident('react-value-rewrite', `dom=${domValue.length} state=${value.length}`);
      if (disabledChanged) incident('disabled-changed', `disabled=${disabled}`);
    },
    longTask(ms) {
      if (composing && ms >= IME_LONGTASK_MS) incident('longtask', `ms=${Math.round(ms)}`);
    },
    note(event, detail) {
      if (composing) incident(event, detail);
    },
    report(event, detail) {
      line(event, detail);
    },
  };
}

/**
 * **把一段插入落到「现在」的文字上**：插入是对着 `before`（选区 selStart..selEnd）算的，可到真插的时候（粘贴等盘、组字结束）
 * 框里可能已经是 `cur` 了（用户又打了字）。前面那段没变就插在原位（选中的那段还在就替换掉）、后面全部保留；
 * 前面那段也变了就接在末尾 —— 用户新打的字一个都不丢。返回新文字和插入后光标的位置。
 */
export function rebaseInsert(before: string, selStart: number, selEnd: number, cur: string, piece: string): { text: string; caret: number } {
  if (cur === before) return { text: before.slice(0, selStart) + piece + before.slice(selEnd), caret: selStart + piece.length };
  const head = before.slice(0, selStart);
  if (cur.startsWith(head)) {
    const selected = before.slice(selStart, selEnd);
    const rest = selected && cur.slice(selStart).startsWith(selected) ? cur.slice(selStart + selected.length) : cur.slice(selStart);
    return { text: head + piece + rest, caret: selStart + piece.length };
  }
  return { text: cur + piece, caret: cur.length + piece.length };
}

/**
 * **把「before 换成 next」落到「现在」的文字上**（读回粘贴原文后清掉已提交的那段）：现在还是 before 就直接换；
 * 是「before + 后来打的」就只换前一段；对不上返回 null（不动，宁可留着已提交的字，也不吞后来打的）。
 */
export function rebaseReplace(before: string, next: string, cur: string): string | null {
  if (cur === before) return next;
  if (cur.startsWith(before)) return next + cur.slice(before.length);
  return null;
}

/** 焦点去哪了（日志用）：标签 + class 的第一个 */
function describeTarget(el: unknown): string {
  const e = el as { tagName?: string; className?: unknown } | null;
  if (!e || !e.tagName) return '-';
  const cls = typeof e.className === 'string' ? e.className.trim().split(/\s+/)[0] : '';
  return `${e.tagName.toLowerCase()}${cls ? `.${cls}` : ''}`;
}

/**
 * ChatInputBox 的接线：给出 guard、textarea 的 ref 回调和要挂在 textarea 上的事件。
 * `textareaRef` 照旧由组件持有（别处 `textareaRef.current` 不用改）。
 */
export function useImeGuard(sessionId: string | null, textareaRef: RefObject<HTMLTextAreaElement | null>) {
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const guard = useMemo(() => createImeGuard({
    log: (l) => logRendererDiag('ime', l),
    sessionId: () => sessionRef.current,
  }), []);
  const observerRef = useRef<PerformanceObserver | null>(null);
  const stopLongTasks = () => { try { observerRef.current?.disconnect(); } catch { /* 诊断失败不影响输入 */ } observerRef.current = null; };
  useEffect(() => stopLongTasks, []);

  const ref = useCallback((node: HTMLTextAreaElement | null) => {
    (textareaRef as { current: HTMLTextAreaElement | null }).current = node;
    guard.attach(node);
  }, [guard, textareaRef]);

  const handlers = useMemo(() => ({
    onCompositionStart: (e: { currentTarget: HTMLTextAreaElement }) => {
      guard.compositionStart(e.currentTarget.value.length);
      /* 组字期间才看长任务（macOS 上输入法要同步问渲染层候选框位置，渲染层卡住可能就是打断的原因） */
      stopLongTasks();
      try {
        if (typeof PerformanceObserver !== 'undefined' && (PerformanceObserver.supportedEntryTypes || []).includes('longtask')) {
          const obs = new PerformanceObserver((list) => { for (const entry of list.getEntries()) guard.longTask(entry.duration); });
          obs.observe({ type: 'longtask' });
          observerRef.current = obs;
        }
      } catch { /* 没有 longtask 就不看 */ }
    },
    onCompositionUpdate: () => guard.compositionUpdate(),
    onCompositionEnd: (e: { currentTarget: HTMLTextAreaElement; data?: string }) => {
      stopLongTasks();
      guard.compositionEnd(e.currentTarget.value.length, (e.data || '').length);
    },
    onFocus: () => guard.focusChange('focus', ''),
    onBlur: (e: { relatedTarget: unknown }) => guard.focusChange('blur', `to=${describeTarget(e.relatedTarget)} windowFocused=${typeof document !== 'undefined' && document.hasFocus?.() ? 1 : 0}`),
  }), [guard]);

  return { guard, ref, handlers };
}
