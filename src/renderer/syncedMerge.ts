/**
 * **会话正在跑一轮时，同步合并进来的消息并进界面正在显示的那份** —— PURE。
 *
 * 「同步和会话应该是两回事」（2026-12-16）：同步不再等这一轮结束；可原来收到「盘上变了」就扔掉缓存、整页重读、
 * 重新 attach —— 正在流式显示的回复、工具调用指示都会被清掉。这里只动同步改到的那几条（主进程按改写前后算的
 * `synced`，见 `main/syncedDiff.ts`），其余消息（包括正在流式的回复）保持原来那个对象：
 *
 * - **顺序以盘上为准**（主进程按问题的时间排组、回答跟着它的问题，`main/turnOrder.ts`）：界面上有的、盘上也有的（按 id）
 *   按盘上的先后排；新来的放进盘上的位置。
 * - 正在流式时，**内部列表里正在跑的这一轮整块留在最后**：这一轮的用户消息 + 盘上属于它的那几条 + 只在界面上的（正在跑的回复、
 *   没被吃的追加指令）—— 流式的正文 / 工具调用 / 收尾都按「末尾那条」写，所以后续的字只会进它自己的回答。
 *   **画的时候按盘上的顺序**：盘上排在这一轮之后的（另一台更晚的问答，`TurnTail.after`）由 `displayTurnOrder` 挪回这一轮后面。
 * - 其余只在界面上的跟着界面上它前面那条盘上也有的消息（界面上助手消息的 id 可能和盘上的不同：分段 / 临时 id）。
 * - 没了的（别的设备截掉）：去掉；变了的（同 id 改写 / 补记）：换成盘上那份。
 * - 已经在界面上的不再插第二条。什么都没变时原数组原样返回。
 */
export interface SyncedDiff { added: string[]; removed: string[]; changed: string[] }

type Row = { id: string; role?: string; kirolex?: boolean; steer?: unknown };
const isQuestion = (m: Row): boolean => m.role === 'user' && !m.kirolex && !m.steer;

/**
 * **正在跑的这一轮在界面上画在哪**：内部列表里这一轮留在最后（流式 / 收尾都按「末尾那条」写），`after` 是盘上排在这一轮
 * 之后的那几条（另一台更晚的问答）—— 画的时候挪到这一轮后面（`displayTurnOrder`）。
 */
export interface TurnTail { turn: string; after: string[] }

export function mergeSyncedIntoLive<T extends Row>(live: T[], disk: T[], diff: SyncedDiff, opts: { streaming: boolean }): T[] {
  return mergeSyncedWithTail(live, disk, diff, opts).list;
}

export function mergeSyncedWithTail<T extends Row>(live: T[], disk: T[], diff: SyncedDiff, opts: { streaming: boolean }): { list: T[]; tail: TurnTail | null } {
  const removed = new Set(diff.removed || []);
  const changed = new Set(diff.changed || []);
  const added = new Set(diff.added || []);
  const diskById = new Map(disk.map((m) => [m.id, m]));
  const base: T[] = [];
  for (const m of live) {
    if (removed.has(m.id)) continue;
    const fresh = changed.has(m.id) ? diskById.get(m.id) : undefined;
    base.push(fresh || m);
  }
  const baseById = new Map(base.map((m) => [m.id, m]));
  /* 这一轮：界面上最后一条盘上也有的问题；正在流式时它后面只在界面上的那些放到这一轮的末尾 */
  let turnAt = -1;
  if (opts.streaming) for (let k = base.length - 1; k >= 0 && turnAt < 0; k--) if (isQuestion(base[k]) && diskById.has(base[k].id)) turnAt = k;
  const inflight: T[] = [];
  const after = new Map<string | null, T[]>();   // 只在界面上的 → 跟着界面上它前面那条盘上也有的（null = 最前面）
  let anchor: string | null = null;
  base.forEach((m, k) => {
    if (diskById.has(m.id)) { anchor = m.id; return; }
    if (turnAt >= 0 && k > turnAt) { inflight.push(m); return; }
    if (!after.has(anchor)) after.set(anchor, []);
    after.get(anchor)!.push(m);
  });
  const out: T[] = [...(after.get(null) || [])];
  for (const d of disk) {
    const m = baseById.get(d.id) || (added.has(d.id) ? d : undefined);
    if (!m) continue;
    out.push(m, ...(after.get(d.id) || []));
  }
  let tail: TurnTail | null = null;
  if (turnAt >= 0) {
    /*
      正在跑的这一轮（问题 + 盘上属于它的 + 只在界面上的那些）在**内部列表**里整块放在最后：流式的正文 / 工具调用 / 收尾一律写进
      末尾那条（appendAgentText / attachFileChangeToLatestTurn / assistant-final），这一轮后面要是排着另一台的问答，后续的字会写进
      人家的气泡里。画的时候由 displayTurnOrder 按盘上的顺序把那几条挪回这一轮后面。
    */
    const q = out.indexOf(base[turnAt]);
    let end = q + 1;
    if (q >= 0) while (end < out.length && !(isQuestion(out[end]) && diskById.has(out[end].id))) end++;
    const block = q >= 0 ? out.splice(q, end - q) : [];
    /* 盘上排在这一轮之后的：内部挪到这一轮前面，画的时候再挪回它后面 */
    const later = q >= 0 ? out.slice(q) : [];
    if (later.length) tail = { turn: base[turnAt].id, after: later.map((m) => m.id) };
    out.push(...block, ...inflight);
  }
  return { list: out.length === live.length && out.every((m, i) => m === live[i]) ? live : out, tail };
}

/**
 * **画的顺序**：把 `tail.after` 那几条挪到这一轮（`tail.turn` 那条问题 + 它后面直到下一个真问题之前的）后面 ——
 * 界面按问题的时间显示（本机 q1 和正在生成的回答在另一台更晚的 q2 问答前面），内部列表不动（流式照样写进 q1 的回答）。
 * 这一轮之后又发了新的问题：新问题排在挪回来的那几条后面（它们比新问题早）。找不到这一轮 / 没有要挪的 → 原数组。
 */
export function displayTurnOrder<T extends Row>(list: T[], tail: TurnTail | null | undefined): T[] {
  if (!tail || !tail.after.length) return list;
  const move = new Set(tail.after);
  const moved = list.filter((m) => move.has(m.id));
  if (!moved.length) return list;
  const rest = list.filter((m) => !move.has(m.id));
  const q = rest.findIndex((m) => m.id === tail.turn);
  if (q < 0) return list;
  let end = q + 1;
  while (end < rest.length && !isQuestion(rest[end])) end++;
  const out = [...rest.slice(0, end), ...moved, ...rest.slice(end)];
  return out.every((m, i) => m === list[i]) ? list : out;
}
