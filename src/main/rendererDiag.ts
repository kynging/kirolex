/**
 * **渲染层的诊断日志**（2026-12-10「新会话还在启动时，侧栏右键菜单弹出来了、点里面的项没反应」，Mac）。
 *
 * 原来渲染层既没有卡顿监控、菜单点击也不写日志，证明不了点击有没有到达 React。现在两类，经 IPC（`app:renderer-diag`，只发不等）各写一行主日志：
 *   - `[rendererlag] blocked=<ms> current=<当前会话> creating=<正在新建的> attaching=<正在连接的> setSessions=<最近一次改会话列表的来源>@-<多久以前>ms`
 *     —— 渲染层一个长任务（PerformanceObserver 'longtask'）≥ 200ms；
 *   - `[ctxmenu] open id=… | pointerdown item="…" id=… | click item="…" id=… | closed reason=… id=…` —— 侧栏右键菜单；
 *   - `[ime] compositionstart|compositionend|… sessionId=… t=…` —— 输入框的输入法组字，只在组字期间 / 出异常时写（renderer/imeGuard.ts）。
 * 和 `[mainlag]`（主进程事件循环卡住，mainLag.ts）是两个 scope：macOS 上主进程卡住时窗口收不到鼠标事件，
 * 渲染层自己卡住时事件排着 —— 看是哪一行就分得开。pointerdown / click 那一行的 `delay=` 是事件从系统发生到 React 处理隔了多久。
 *
 * 纯模块，不 import electron —— 渲染层 import 同一份格式。
 */

/** `ime`：输入框的输入法组字（renderer/imeGuard.ts，2026-12-11「Mac 中文输入法打长英文单词组字被打断」） */
export const RENDERER_DIAG_SCOPES = ['rendererlag', 'ctxmenu', 'ime'] as const;
/** 主日志收的全部 scope：上面那几个 + `kiro-login`（「登录 kiro」卡片出现 / 登录完成 / 自动重连的结果，renderer/kiroLoginView.ts `kiroLoginLogLine`，2026-12-12 本机 kiro-cli 没登录） */
export const RENDERER_LOG_SCOPES = [...RENDERER_DIAG_SCOPES, 'kiro-login', 'warm'] as const;
export type RendererDiagScope = typeof RENDERER_LOG_SCOPES[number];

const MAX_LINE = 400;

/** 主进程收到的那一份：scope 只认白名单，一行、限长（渲染层出什么都不许把日志写乱） */
export function sanitizeRendererDiag(d: unknown): { scope: RendererDiagScope; line: string } | null {
  if (!d || typeof d !== 'object') return null;
  const { scope, line } = d as { scope?: unknown; line?: unknown };
  if (typeof scope !== 'string' || !(RENDERER_LOG_SCOPES as readonly string[]).includes(scope)) return null;
  if (typeof line !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const one = line.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_LINE);
  return one ? { scope: scope as RendererDiagScope, line: one } : null;
}

/** id 列表：最多列 6 个，多的记个数；空的写 `-` */
export function idList(ids: readonly string[]): string {
  if (!ids.length) return '-';
  const head = ids.slice(0, 6).join(',');
  return ids.length > 6 ? `${head},+${ids.length - 6}` : head;
}

export interface RendererPhase {
  current: string | null;
  creating: readonly string[];
  attaching: readonly string[];
  /** 最近一次 setSessions：来源标签 + 什么时候 */
  setSessions: { src: string; at: number } | null;
}

export function formatRendererLagLine(blockedMs: number, phase: RendererPhase, now: number): string {
  const ss = phase.setSessions ? `${phase.setSessions.src}@-${Math.max(0, Math.round(now - phase.setSessions.at))}ms` : '-';
  return `blocked=${Math.round(blockedMs)} current=${phase.current || '-'} creating=${idList(phase.creating)} attaching=${idList(phase.attaching)} setSessions=${ss}`;
}

export type CtxMenuEvent = 'open' | 'pointerdown' | 'click' | 'closed';

/** 菜单项的名字：取它的文字，压成一行、限长，用 JSON 引号括起来（带空格也能整段取出来） */
export function menuItemLabel(text: string | null | undefined): string {
  return JSON.stringify(String(text || '').replace(/\s+/g, ' ').trim().slice(0, 40));
}

export function formatCtxMenuLine(event: CtxMenuEvent, f: { id: string; item?: string; reason?: string; extra?: Record<string, string | number | boolean | undefined> }): string {
  const parts: string[] = [event];
  if (event === 'pointerdown' || event === 'click') parts.push(`item=${menuItemLabel(f.item)}`);
  if (event === 'closed') parts.push(`reason=${f.reason || '-'}`);
  parts.push(`id=${f.id || '-'}`);
  for (const [k, v] of Object.entries(f.extra || {})) if (v !== undefined) parts.push(`${k}=${typeof v === 'number' ? Math.round(v) : v}`);
  return parts.join(' ');
}
