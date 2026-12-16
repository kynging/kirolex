/**
 * **会话正在跑一轮时，同步合并进来的消息并进界面正在显示的那份** —— PURE。
 *
 * 「同步和会话应该是两回事」（2026-12-16）：同步不再等这一轮结束；可原来收到「盘上变了」就扔掉缓存、整页重读、
 * 重新 attach —— 正在流式显示的回复、工具调用指示都会被清掉。这里只动同步改到的那几条（主进程按改写前后算的
 * `synced`，见 `main/syncedDiff.ts`），其余消息（包括正在流式的回复）保持原来那个对象：
 *
 * - 新来的：插在盘上它后面最近一条界面上也有的消息（按 id）前面 —— 早于这一轮的落在这一轮的用户消息前面。
 *   后面没有能对上的（排在这一轮用户消息之后）：正在流式时插在这一轮的用户消息（以及之前同步进来的那几条）之后、正在跑的回复之前
 *   （回复完成时主进程追加在末尾，和那时盘上的顺序一致）；没在流式时放到末尾。
 *   界面上助手消息的 id 可能和盘上的不同（分段 / 临时 id），所以位置只按对得上的 id 找，不按下标。
 * - 没了的（别的设备截掉）：去掉；变了的（同 id 改写 / 补记）：换成盘上那份。
 * - 已经在界面上的不再插第二条。什么都没变时原数组原样返回。
 */
export interface SyncedDiff { added: string[]; removed: string[]; changed: string[] }

export function mergeSyncedIntoLive<T extends { id: string; role?: string }>(live: T[], disk: T[], diff: SyncedDiff, opts: { streaming: boolean }): T[] {
  const removed = new Set(diff.removed || []);
  const changed = new Set(diff.changed || []);
  const added = new Set(diff.added || []);
  const diskById = new Map(disk.map((m) => [m.id, m]));
  let touched = false;
  const out: T[] = [];
  for (const m of live) {
    if (removed.has(m.id)) { touched = true; continue; }
    const fresh = changed.has(m.id) ? diskById.get(m.id) : undefined;
    if (fresh && fresh !== m) { out.push(fresh); touched = true; } else out.push(m);
  }
  const inView = new Set(out.map((m) => m.id));
  const tail: Array<{ m: T; i: number }> = [];
  for (let i = 0; i < disk.length; i++) {
    const m = disk[i];
    if (!added.has(m.id) || inView.has(m.id)) continue;
    let at = -1;
    for (let j = i + 1; j < disk.length && at < 0; j++) {
      if (inView.has(disk[j].id)) at = out.findIndex((x) => x.id === disk[j].id);
    }
    if (at >= 0) { out.splice(at, 0, m); inView.add(m.id); } else tail.push({ m, i });
    touched = true;
  }
  /*
    后面没有能对上的（排在盘上已有的那些之后）：正在流式时至少排在这一轮的用户消息之后，并且排在盘上它前面、界面上已经有的
    那条（例如上一次同步进来的 remote1）之后 —— 不越过之前同步进来的，正在跑的回复（不在盘上）始终在它们后面。按盘上顺序逐条放。
  */
  for (const { m, i } of tail) {
    let at = out.length;
    if (opts.streaming) {
      let turn = -1;   // 这一轮的用户消息之后
      for (let k = out.length - 1; k >= 0; k--) if (out[k].role === 'user' && diskById.has(out[k].id)) { turn = k + 1; break; }
      let prev = -1;   // 盘上它前面、界面上已有的最近那条之后
      for (let j = i - 1; j >= 0 && prev < 0; j--) {
        if (inView.has(disk[j].id)) { const p = out.findIndex((x) => x.id === disk[j].id); if (p >= 0) prev = p + 1; }
      }
      if (turn >= 0 || prev >= 0) at = Math.max(turn, prev);
    }
    out.splice(at, 0, m);
    inView.add(m.id);
  }
  return touched ? out : live;
}
