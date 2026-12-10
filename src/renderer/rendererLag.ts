/**
 * **渲染层卡顿监控 + 右键菜单日志**的渲染层一侧（格式在 main/rendererDiag.ts）。只发不等、出错不管 —— 诊断不许影响界面本身。
 *
 * 卡顿：PerformanceObserver('longtask') —— 浏览器自己量的长任务，不加定时器、不轮询；≥ 200ms 的写一行 `[rendererlag]`，
 * 带上当时的阶段（当前会话 / 正在新建 / 正在连接 / 最近一次 setSessions 的来源）。阶段由 useAcp 登记一个取值函数（`setRendererPhaseSource`），
 * 只在真的要记一行时才调用。
 */
import { formatCtxMenuLine, formatRendererLagLine, type CtxMenuEvent, type RendererDiagScope, type RendererPhase } from '../main/rendererDiag.ts';

export const RENDERER_LAG_THRESHOLD_MS = 200;

export function logRendererDiag(scope: RendererDiagScope, line: string): void {
  try { (window as any).kiroApi?.logRendererDiag?.({ scope, line }); } catch { /* 诊断失败不影响界面 */ }
}

export function logCtxMenu(event: CtxMenuEvent, f: Parameters<typeof formatCtxMenuLine>[1]): void {
  logRendererDiag('ctxmenu', formatCtxMenuLine(event, f));
}

type PhaseSource = () => Omit<RendererPhase, 'setSessions'>;
let phaseSource: PhaseSource | null = null;
let lastSetSessions: { src: string; at: number } | null = null;

/** useAcp 改会话列表时记一笔来源（只记最近一次：一个字符串 + 一个时间戳） */
export function noteSetSessions(src: string, now: number = Date.now()): void {
  lastSetSessions = { src, at: now };
}

export function setRendererPhaseSource(fn: PhaseSource | null): void {
  phaseSource = fn;
}

export function currentRendererPhase(): RendererPhase {
  let base: Omit<RendererPhase, 'setSessions'> = { current: null, creating: [], attaching: [] };
  try { if (phaseSource) base = phaseSource(); } catch { /* 取不到就按空的记 */ }
  return { ...base, setSessions: lastSetSessions };
}

/**
 * 开始监控；返回停止函数。环境里没有 PerformanceObserver / 不支持 longtask 时什么也不做。
 * `Observer` / `now` / `log` 可以换（测试用）。
 */
export function startRendererLagMonitor(opts: {
  log?: (line: string) => void;
  thresholdMs?: number;
  Observer?: any;
  now?: () => number;
} = {}): () => void {
  const Obs = opts.Observer ?? (globalThis as any).PerformanceObserver;
  const threshold = opts.thresholdMs ?? RENDERER_LAG_THRESHOLD_MS;
  const log = opts.log ?? ((line: string) => logRendererDiag('rendererlag', line));
  const now = opts.now ?? Date.now;
  if (typeof Obs !== 'function') return () => {};
  if (Array.isArray(Obs.supportedEntryTypes) && !Obs.supportedEntryTypes.includes('longtask')) return () => {};
  let obs: any;
  try {
    obs = new Obs((list: any) => {
      for (const e of list.getEntries()) {
        if (e.duration >= threshold) log(formatRendererLagLine(e.duration, currentRendererPhase(), now()));
      }
    });
    obs.observe({ type: 'longtask' });
  } catch {
    return () => {};
  }
  return () => { try { obs.disconnect(); } catch { /* 已经停了 */ } };
}
