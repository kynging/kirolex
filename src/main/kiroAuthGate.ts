/**
 * **kiro-cli 没登录**（2026-12-12，Mac 本机 kiro-cli 3.10.2，`whoami` = Not logged in）—— PURE（`tests/kiroAuthGate.test.ts`）。
 *
 * kiro-cli 没登录时 ACP 回的是原文 `Authentication required. Not logged in. Set the KIRO_API_KEY environment variable or run
 * \`kiro-cli login\` first. Then reconnect to start the Kiro agent.`。原来只有 Claude Code / Codex 的这类错误被换成人话
 * （acp-client `adapterAuthMessage`），kiro 的原样甩到会话里：渲染层的「登录 kiro」卡片只认远端预检那句
 * 「kiro-cli on X is not logged in」，于是本机会话只有一句英文报错，而且 attach 一次次重试同样失败。
 *
 * 这里：认出 kiro 的这句原文 → 换成和远端预检同一个说法（「<机器> 上的 kiro-cli 没登录」，`kiroLoginOffer` 认得，挂卡片）；
 * 本机 attach 因为没登录失败一次之后，短时间内再 attach 直接给同一句、不再起 kiro-cli（`KiroAuthGate`），登上之后放开。
 */
import { tr } from './uiText.ts';

/** kiro-cli 的「没登录」原文（ACP error 的 message / data）。只认明确的说法，不拿裸的 -32000 当没登录。 */
export function isKiroNotLoggedInError(err: { message?: unknown; data?: unknown } | string | null | undefined): boolean {
  const text = typeof err === 'string' ? err : `${String(err?.message ?? '')} ${typeof err?.data === 'string' ? err.data : ''}`;
  if (/authentication required/i.test(text) && /not logged in|kiro-cli login|KIRO_API_KEY/i.test(text)) return true;
  return /\bNot logged in\b[^\n]{0,80}\bkiro-cli login\b/i.test(text);
}

/**
 * 给人看的那一句：本机说「这台电脑」，远端说那台机器。说法和远端预检的 not-logged-in 一致 —— 渲染层 `kiroLoginOffer`
 * 认「kiro-cli on … is not logged in」/「上的 kiro-cli 没登录」，据此在提示下面挂「登录 kiro」卡片（登上后自动重连）。
 */
export function kiroNotLoggedInText(host?: string | null): string {
  return host
    ? tr('kiro-cli on {host} is not logged in. Click "Log in to kiro" on the card below: it opens a terminal that logs in on that machine with a device code. Once logged in, this chat reconnects by itself.', { host })
    : tr('kiro-cli on this computer is not logged in. Click "Log in to kiro" on the card below: it opens a terminal that runs kiro-cli login on this computer. Once logged in, this chat reconnects by itself.');
}

/** 日志行（scope `kiro-login`）。 */
export function kiroLocalNotLoggedInLine(sessionId: string, where: 'attach' | 'prompt' | 'attach-skipped', extra = ''): string {
  return `[kiro-login] local not-logged-in sessionId=${sessionId} where=${where}${extra ? ` ${extra}` : ''}`;
}

/**
 * **本机 attach 别一次次重试**：一次 attach 因为没登录失败之后，`windowMs` 内再来的 attach 直接给同一句话、不再起 kiro-cli
 * （起一次要好几秒，而结论不会变）。登上了（本机引擎状态查到 kiro = ok、或者 attach 成功）→ `clear()`，卡片的自动重连照常走。
 */
export class KiroAuthGate {
  private blockedAt: number | null = null;
  private readonly windowMs: number;
  constructor(windowMs = 60_000) { this.windowMs = windowMs; }
  block(now: number): void { this.blockedAt = now; }
  clear(): void { this.blockedAt = null; }
  /** 现在还挡着吗：挡着就返回挡了多久（毫秒），否则 null。 */
  blockedFor(now: number): number | null {
    if (this.blockedAt === null) return null;
    const ago = now - this.blockedAt;
    if (ago >= this.windowMs) { this.blockedAt = null; return null; }
    return ago;
  }
}
