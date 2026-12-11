/**
 * **「登录 kiro」卡片挂在哪条消息上**（PURE，`tests/kiroLoginNotice.test.ts`）。
 *
 * 第 13 轮（2026-12-12，Mac）：主进程已经把 attach 失败原因换成「本机上的 kiro-cli 没登录…」（kiroAuthGate.ts），可会话里还是没有卡片 ——
 * ChatArea 只在**连接失败提示**（connectFailureNotice）上挂卡片，而启动 / 后台预热 / 点开 / 预热侧栏那几条 attach 失败时只标红、不写提示，
 * 发送时重连失败的那条判据又只认 Claude Code / Codex 的「没登录」。整份日志一条 `[kiro-login] card shown` 都没有。
 *
 * 这里：失败原因 `kiroLoginOffer` 认得 → 在那条会话里放（替换）一条连接失败提示；别的原因不动（那几条路原来就只标红）。
 */
import type { Lang } from './i18n.ts';
import { connectFailureNotice, isConnectFailureNotice, replaceConnectFailureNotices } from './connectFailure.ts';
import { kiroLoginOffer } from './kiroLoginView.ts';

type Msg = Parameters<typeof replaceConnectFailureNotices>[0][number];

/** 这次失败要不要在会话里放「没连上：…kiro-cli 没登录」那条（它上面挂登录卡片）。 */
export function needsKiroLoginNotice(why: string | null | undefined): boolean {
  return kiroLoginOffer(why);
}

/** 放（替换）那条提示：会话里只留一条连接失败提示（旧的换成这次的原因），别的消息原样。 */
export function withConnectFailureNotice(msgs: Msg[], why: string, now: number, lang: Lang): Msg[] {
  return replaceConnectFailureNotices(msgs, connectFailureNotice(why, now, lang));
}

/** 会话里现在有没有能挂登录卡片的那条（ChatArea `AdapterInstallAction` 的同一个条件）。 */
export function hasKiroLoginNotice(msgs: readonly Pick<Msg, 'role' | 'content'>[]): boolean {
  return msgs.some((m) => isConnectFailureNotice(m) && kiroLoginOffer(m.content));
}
