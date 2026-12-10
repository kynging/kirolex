/**
 * **会话的最近活跃时间（`SessionRecord.lastActivityAt`）** —— PURE，sessionStore / 同步合并 / 测试共用一个口径。
 *
 * 侧栏按它倒序排（置顶的除外，见 renderer/sessionOrder.ts）——「侧栏的会话不会按最近活跃自动排序」（2026-12-10）。
 * 它是这条会话**最后一条对话消息的 ts**：你发的、回复、定时唤醒、后台命令结果、别的会话发来的、跨电脑同步拉下来的
 * （按消息自己的 ts，不按拉下来的时刻）都算。不算：KiroLex 自己说的话（`kirolex: true` —— 连接 / 重连 / 换模型 /
 * 换后端会话之类的提示）、补记花费的事件（`usageForMessageId`）；改名、置顶、移项目、备份同步、追问建议根本不写消息，
 * 也就碰不到它。
 */

export interface ActivityMessageLike {
  role?: unknown;
  ts?: unknown;
  kirolex?: unknown;
  usageForMessageId?: unknown;
}

/** 这条消息算不算「活跃」 */
export function countsAsActivity(m: ActivityMessageLike | null | undefined): boolean {
  if (!m || typeof m !== 'object') return false;
  if (m.role !== 'user' && m.role !== 'assistant') return false;
  if (m.kirolex === true) return false;
  if (m.usageForMessageId) return false;
  const ts = Number(m.ts);
  return Number.isFinite(ts) && ts > 0;
}

/** 写进一条消息之后的 lastActivityAt：不算活跃的消息原样返回；只往后走，不往回退（同步拉下来的旧消息不把它拉早） */
export function nextLastActivity(prev: unknown, m: ActivityMessageLike): number | undefined {
  const p = Number(prev);
  const has = Number.isFinite(p) && p > 0;
  if (!countsAsActivity(m)) return has ? p : undefined;
  const ts = Number(m.ts);
  return has && p >= ts ? p : ts;
}

/** 一串消息里最后一次活跃；一条都不算 → null */
export function lastActivityOfMessages(msgs: Iterable<ActivityMessageLike>): number | null {
  let at: number | null = null;
  for (const m of msgs) {
    if (!countsAsActivity(m)) continue;
    const ts = Number(m.ts);
    if (at === null || ts > at) at = ts;
  }
  return at;
}

/** transcript.jsonl 原文里最后一次活跃（容忍 `\r\n`、坏行、开头被截掉半行）；一条都不算 → null */
export function lastActivityOfTranscriptText(text: string): number | null {
  const out: ActivityMessageLike[] = [];
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch { /* 坏行 / 被截掉的半行 */ }
  }
  return lastActivityOfMessages(out);
}

/**
 * **老会话第一次加载时补上**：transcript 里最后一条算活跃的消息的 ts；没有就用 createdAt（再没有用 updatedAt）。
 * 记录里已经有合法值就原样返回（`null` = 不用补）。
 */
export function backfillLastActivity(rec: { lastActivityAt?: unknown; createdAt?: unknown; updatedAt?: unknown }, transcriptText: string): number | null {
  const cur = Number(rec?.lastActivityAt);
  if (Number.isFinite(cur) && cur > 0) return null;
  const fromTranscript = lastActivityOfTranscriptText(transcriptText);
  if (fromTranscript !== null) return fromTranscript;
  const created = Number(rec?.createdAt);
  if (Number.isFinite(created) && created > 0) return created;
  const updated = Number(rec?.updatedAt);
  return Number.isFinite(updated) && updated > 0 ? updated : 0;
}

/** 两份记录合并（跨电脑同步 / 恢复）：取较新的那个；两边都没有 → undefined */
export function mergeLastActivity(a: unknown, b: unknown): number | undefined {
  const x = Number(a);
  const y = Number(b);
  const ok = (v: number) => Number.isFinite(v) && v > 0;
  if (ok(x) && ok(y)) return Math.max(x, y);
  if (ok(x)) return x;
  if (ok(y)) return y;
  return undefined;
}
