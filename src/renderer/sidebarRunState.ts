/**
 * **侧栏区分「有后台任务在跑」和空闲**（2026-12-17）—— PURE（Sidebar.tsx / App.tsx 调它）。
 *
 * 「会话里有后台任务时，左侧栏不能显示成和空闲一样」：
 *   · 一行的运行指示只有一个主状态：正忙（本轮在跑）> 有后台任务（bg_run / watch，本机或别的电脑）> 在等回复（session_send waitReply）> 空闲；
 *   · 图标独立显示在标题左侧（🔄 📨 ⏰），正忙时 🔄 / 📨 也不被替换 —— 主状态只决定状态灯的悬停文字（灯本身的样子不变）；
 *   · 算进 🔄 的和会话顶部横幅完全同一套（`bannerBgJobs`）：本机在跑的 + 别的电脑上的（在跑 / 失联照样算；
 *     结束了的只在 30 分钟内、结束消息还没同步过来、也没被收起时算）—— 点 🔄 打开会话展开的那一块里就是这几条；
 *   · 只派生一张「会话 → 任务」的表，不写进会话对象：侧栏排序（sessionOrder.ts，按 lastActivityAt）不因它重排。
 */

import { bannerBgJobs, bgElapsedText, bgEndedText, bgJobTitle, bgRunnerLost, type BgJobRow } from './bgJobsView.ts';
import { t, type Lang } from './i18n.ts';

export type SidebarRunState = 'busy' | 'bg' | 'waiting' | 'idle';

export function sidebarRunState(d: { busy: boolean; bgCount: number; replyWaits: number }): SidebarRunState {
  if (d.busy) return 'busy';
  if (d.bgCount > 0) return 'bg';
  if (d.replyWaits > 0) return 'waiting';
  return 'idle';
}

/** 每条会话该在侧栏上算进 🔄 的后台任务（同横幅的 `bannerBgJobs`）。没有的会话不在表里。 */
export function sidebarBgBySession(list: readonly BgJobRow[], now: number, dismissed?: ReadonlySet<string>): Map<string, BgJobRow[]> {
  const out = new Map<string, BgJobRow[]>();
  const ids = new Set(list.map((j) => j.sessionId));
  for (const sid of ids) {
    const rows = bannerBgJobs(list as BgJobRow[], sid, { now, dismissed });
    if (rows.length) out.set(sid, rows);
  }
  return out;
}

/** 悬停 🔄：几个后台任务，每条一行：图标 标签 · 已跑多久 / 结束状态 · 在哪台电脑。 */
export function bgBadgeTooltip(rows: readonly BgJobRow[], now: number, lang: Lang = 'zh'): string {
  const lines = rows.map((j) => {
    const e = j.elsewhere;
    const running = j.state === 'running';
    const time = running
      ? t(lang, 'running for {time}', { time: bgElapsedText(j.startedAt, now, lang) })
      : `${bgEndedText(j, lang)} · ${t(lang, 'ran {time}', { time: bgElapsedText(j.startedAt, j.endedAt ?? j.startedAt, lang) })}`;
    const where = !e ? t(lang, 'on this computer')
      : bgRunnerLost(j, now) ? t(lang, 'on {machine} (lost contact)', { machine: e.runnerName })
      : t(lang, 'on {machine}', { machine: e.runnerName });
    return `${j.kind === 'watch' ? '👀' : '🔄'} ${bgJobTitle(j)} · ${time} · ${where}`;
  });
  return [t(lang, '{n} background task(s):', { n: rows.length }), ...lines, t(lang, 'Click to open the chat and show them')].join('\n');
}

/** 悬停 📨：在等哪条会话的回复、等了多久。 */
export function replyBadgeTooltip(waits: ReadonlyArray<{ toTitle: string; minutes: number }>, lang: Lang = 'zh'): string {
  return waits.map((w) => `📨 ${t(lang, '⏳ Waiting for a reply from "{title}" ({n} min so far)', { title: w.toTitle, n: w.minutes }).replace(/^⏳\s*/, '')}`).join('\n');
}

/** 折叠的组标题上的 🔄N：组内有后台任务的会话数（不是任务数）。 */
export function collapsedBgCount(sessionIds: readonly string[], bg: ReadonlyMap<string, readonly BgJobRow[]>): number {
  return sessionIds.filter((id) => (bg.get(id)?.length ?? 0) > 0).length;
}
