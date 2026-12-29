/**
 * 远程 Linux 会话输入框下方的终端面板 —— 每条会话一份的状态（纯逻辑，不碰 DOM / IPC，测试直接 import）。
 *
 *   · 「终端」按钮 = `toggle`：还没开 → 开（要连 ssh）；开着显示 → 收起；收起了 → 原样显示。
 *   · ▾ 收起 = `collapse`：面板隐藏，ssh 和终端内容都留着。
 *   · ✕ 关闭 = `close`：断开 ssh、清空面板（下次再开是一条新连接）。
 *   · 切会话：状态按 sessionId 存，别的会话没开就没有面板；切回来原样。
 *   · 高度按会话记住（px），存本机 ui-state（`kirolex-terminal-heights`，不同步）；默认聊天窗格高度的 35%。
 *     上下都留最小高度：聊天消息区 ≥ 160px，终端 ≥ 120px（`clampTerminalHeight`）。
 */

export type TerminalConn = { state: 'connecting' | 'connected' | 'closed'; code?: number | null; error?: string };

export interface TerminalPanelState {
  /** 开着（有一条终端，可能收起了）。 */
  open: boolean;
  /** 面板显示着（没收起）。 */
  visible: boolean;
  conn: TerminalConn;
  machine?: string;
}

export const TERMINAL_MIN_HEIGHT = 120;
export const CHAT_MESSAGES_MIN_HEIGHT = 160;
export const TERMINAL_DEFAULT_RATIO = 0.35;
export const TERMINAL_HEIGHTS_KEY = 'kirolex-terminal-heights';

/**
 * 终端高度的上下限。`space` = 消息区和终端两者现在一共占的高度（输入框那一块不跟着变）：
 * 终端最多到 `space - 160`（消息区留 160），最少 120；地方实在不够时终端保底 120。
 */
export function clampTerminalHeight(want: number, space: number): number {
  const w = Number.isFinite(want) ? Math.round(want) : TERMINAL_MIN_HEIGHT;
  const max = Math.max(TERMINAL_MIN_HEIGHT, Math.floor(space) - CHAT_MESSAGES_MIN_HEIGHT);
  return Math.min(max, Math.max(TERMINAL_MIN_HEIGHT, w));
}

/** 没记过高度的会话：聊天窗格高度的 35%（再过一遍上下限由调用方按实际空间做）。 */
export function defaultTerminalHeight(paneHeight: number): number {
  return Math.max(TERMINAL_MIN_HEIGHT, Math.round((Number(paneHeight) || 0) * TERMINAL_DEFAULT_RATIO));
}

/**
 * 一个面板的高度：用户想要多高（拖动中 = 正在拖的那个值；否则 = 记下的值；都没有 = 窗格的 35%），
 * 每次都按**现在**的空间夹一次。
 *
 * 拖动中要用拖动的值：拖动改了终端高度 → 消息区跟着变 → 消息区的 ResizeObserver 回调又来重算，
 * 这时记下的值还是旧的（松手才存），拿它算就会把面板拉回去（拖动回弹、闪动）。
 * 空间变小（拉高输入框）只是把显示的高度夹小，「想要的」不变 —— 空间回来了终端也跟着回来。
 */
export function createTerminalHeight(stored: () => number | undefined, save: (px: number) => void) {
  let dragging: number | null = null;
  return {
    /** 现在该显示多高（ResizeObserver / 初次显示时调）。 */
    current(space: number, paneHeight: number): number {
      return clampTerminalHeight(dragging ?? stored() ?? defaultTerminalHeight(paneHeight), space);
    },
    /** 拖动中：拖到的高度（已按空间夹好），之后的重算都以它为准。 */
    drag(want: number, space: number): number {
      dragging = clampTerminalHeight(want, space);
      return dragging;
    },
    /** 松手：存下拖到的高度。没拖动过就什么都不做。 */
    dragEnd(): void {
      if (dragging === null) return;
      const v = dragging;
      dragging = null;
      save(v);
    },
    get dragging(): boolean { return dragging !== null; },
  };
}

export type ToggleResult = 'start' | 'show' | 'hide';

export interface TerminalPanelsDeps {
  loadHeights?: () => Record<string, number>;
  saveHeights?: (heights: Record<string, number>) => void;
}

const CLOSED: TerminalPanelState = { open: false, visible: false, conn: { state: 'closed' } };

export function createTerminalPanels(deps: TerminalPanelsDeps = {}) {
  let states = new Map<string, TerminalPanelState>();
  let heights: Record<string, number> | null = null;
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of [...listeners]) l(); };
  const set = (sid: string, next: TerminalPanelState) => {
    states = new Map(states);
    states.set(sid, next);
    emit();
  };
  const loadHeights = (): Record<string, number> => {
    if (!heights) {
      try { heights = { ...(deps.loadHeights?.() || {}) }; } catch { heights = {}; }
    }
    return heights;
  };
  return {
    get(sid: string | null | undefined): TerminalPanelState {
      return (sid && states.get(sid)) || CLOSED;
    },
    /** 「终端」按钮。 */
    toggle(sid: string): ToggleResult {
      const cur = states.get(sid);
      if (!cur?.open) { set(sid, { open: true, visible: true, conn: { state: 'connecting' } }); return 'start'; }
      set(sid, { ...cur, visible: !cur.visible });
      return cur.visible ? 'hide' : 'show';
    },
    /** ▾ 收起：只藏面板，连接留着。 */
    collapse(sid: string): void {
      const cur = states.get(sid);
      if (cur?.open && cur.visible) set(sid, { ...cur, visible: false });
    },
    /** ✕ 关闭：调用方负责断开 ssh、扔掉终端内容。 */
    close(sid: string): void {
      if (!states.has(sid)) return;
      states = new Map(states);
      states.delete(sid);
      emit();
    },
    setConn(sid: string, conn: TerminalConn): void {
      const cur = states.get(sid);
      if (cur?.open) set(sid, { ...cur, conn });
    },
    setMachine(sid: string, machine: string | undefined): void {
      const cur = states.get(sid);
      if (cur?.open && cur.machine !== machine) set(sid, { ...cur, machine });
    },
    openIds(): string[] {
      return [...states.entries()].filter(([, s]) => s.open).map(([id]) => id);
    },
    height(sid: string): number | undefined {
      const h = loadHeights()[sid];
      return typeof h === 'number' && h > 0 ? h : undefined;
    },
    setHeight(sid: string, px: number): void {
      const all = loadHeights();
      const v = Math.round(px);
      if (all[sid] === v) return;
      all[sid] = v;
      try { deps.saveHeights?.({ ...all }); } catch { /* 存不上就只在这一次运行里记着 */ }
      emit();
    },
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    /** useSyncExternalStore 用：每次变化都换一个新 Map。 */
    snapshot(): ReadonlyMap<string, TerminalPanelState> {
      return states;
    },
  };
}

export type TerminalPanels = ReturnType<typeof createTerminalPanels>;
