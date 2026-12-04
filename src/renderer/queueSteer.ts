/**
 * **排队卡片第一条的 ↑：插进当前这一轮（steer）** —— PURE（`tests/queueCardSteer.test.ts`）。
 *
 * 用户 2026-12-04：队列第一条的 ↑ 永远灰着、又不说为什么，只能看到「点不动」。现在第一条的 ↑ 是 steer：
 * 走忙时 Enter 同一套判据（`busyEnterKind` / `busyEnterRoute`，App `handleSteerQueuedMessage`），成功就从队列拿掉、
 * 在聊天里按 steer 消息显示；插不进去时按钮照样显示、置灰，title 说清原因。第 2 条以后的 ↑ 仍是上移一位。
 * 附件和忙时 Enter 一样按文件路径写进 steer 文字（`steerPayload`），不另设限制。
 */

export type QueueUpMode = 'move' | 'steer' | 'steering' | 'no-turn' | 'unsupported' | 'rebuilding';

/**
 * 第 `index` 张卡片的 ↑ 是什么：
 *   · 第 2 条以后 → `move`（上移一位，不变）；
 *   · 这条会话上一条卡片的 steer 还在等结果 → `steering`（同一时刻只插一条：两条一起等、先后失败放回时顺序会颠倒）；
 *   · 正在重建历史 → `rebuilding`（那一轮是隐藏的 priming 轮，不能往里塞话）；
 *   · 没在跑一轮 / 还在连 / 在等压缩完成 → `no-turn`（连上 / 压完后自动发送）；
 *   · 引擎插不进当前这一轮（`enterKind` 是 KiroLex 队列或交给适配器排在这一轮后面）→ `unsupported`；
 *   · 否则 `steer`。
 * `running` = `composerRunning(...)`（输入框眼里「这一轮在跑」），`enterKind` = `busyEnterKind(engine, busyEnter)`。
 */
export function queueUpMode(s: {
  index: number;
  running: boolean;
  rebuilding: boolean;
  compacting: boolean;
  connecting: boolean;
  enterKind: 'steer' | 'handoff' | 'queue';
  /** 这条会话有一条卡片的 steer 正在等结果 */
  steering?: boolean;
}): QueueUpMode {
  if (s.index > 0) return 'move';
  if (s.steering) return 'steering';
  if (s.rebuilding) return 'rebuilding';
  if (!s.running || s.compacting || s.connecting) return 'no-turn';
  if (s.enterKind !== 'steer') return 'unsupported';
  return 'steer';
}

/** ↑ 的 title（`t()` 的 key，中文在 `i18nZh/chat.ts`） */
export function queueUpTitleKey(mode: QueueUpMode, hasAttachments: boolean): string {
  switch (mode) {
    case 'move': return 'Move up one';
    case 'steer': return hasAttachments
      ? 'Add to the turn that is running now (steer); attachments go along as file paths, same as pressing Enter while busy'
      : 'Add to the turn that is running now (steer)';
    case 'steering': return 'The previous message is still being added to this turn; try again once it has a result';
    case 'no-turn': return 'No turn is running right now; it sends automatically once connected / compacted';
    case 'unsupported': return 'This engine cannot add to the running turn; it sends after this turn ends';
    case 'rebuilding': return 'Rebuilding history; it sends automatically when that finishes';
  }
}

/** 取走的那条和它原来的位置（前一条的 id；`null` = 它在普通卡片的最前面） */
export interface TakenQueued<T> { queue: T[]; item: T; prevId: string | null }

/** 点了之后先把那条从队列里拿掉（等结果期间自动发送不会再把它发一遍）。不改原数组；找不到 → null */
export function takeQueuedForSteer<T extends { id: string }>(queue: T[], id: string): TakenQueued<T> | null {
  const at = queue.findIndex((i) => i.id === id);
  if (at < 0) return null;
  return { queue: [...queue.slice(0, at), ...queue.slice(at + 1)], item: queue[at], prevId: at > 0 ? queue[at - 1].id : null };
}

/**
 * steer 没成：放回原位（原来前一条之后；前一条没了就放在「重建后发送」那几条之后的队头）。
 * 已经在队列里（同一个 id）就不再放第二遍。不改原数组。
 */
export function restoreQueuedAfterSteer<T extends { id: string; afterRebuild?: boolean }>(queue: T[], taken: TakenQueued<T>): T[] {
  if (queue.some((i) => i.id === taken.item.id)) return queue;
  let at = taken.prevId ? queue.findIndex((i) => i.id === taken.prevId) + 1 : 0;
  if (at <= 0) {
    at = 0;
    while (at < queue.length && queue[at].afterRebuild) at++;
  }
  return [...queue.slice(0, at), taken.item, ...queue.slice(at)];
}

/**
 * `steerMessage` 的结果怎么处理：插进去了 → `steered`；这一轮刚好结束、适配器自己起了一轮（Codex 的 handed-off）→
 * 消息已经在它手里，也算发出去了（绝不再放回去发第二遍）；其余（这一轮已结束、重建中、不支持、写不进去、超时……）→ `restore`。
 */
export function queueSteerOutcome(res: { steered: boolean; reason?: string }): 'steered' | 'handed-off' | 'restore' {
  if (res.steered) return 'steered';
  if (res.reason === 'handed-off') return 'handed-off';
  return 'restore';
}

/** 没插进去时会话上那一句（`t()` 的 key）：消息留在队列原位 */
export function queueSteerFailureKey(reason?: string): string {
  switch (reason) {
    case 'idle': return 'This turn had already ended; the message stays in the queue and sends automatically';
    case 'priming': return 'Rebuilding history; the message stays in the queue and sends when that finishes';
    case 'unsupported':
    case 'handoff': return 'This engine cannot add to the running turn; the message stays in the queue and sends after this turn ends';
    case 'steering': return 'The previous message is still being added to this turn; this one stays in the queue';
    case 'looping': return 'A loop owns this session; the message stays in the queue';
    default: return 'Could not add it to the running turn; the message stays in the queue';
  }
}

/**
 * **steer 等结果期间，这条会话的队列不自动发送**（App 的排空 effect 看 `held`）。
 * 不挡的话：点了第一条、等结果的时候这一轮结束了，排空会先把第二条发出去；随后 steer 回 idle / 被拒 / 超时，
 * 第一条放回队头时已经被第二条越过了 —— 顺序就乱了。结果处理完（放回原位或拿掉）才放开，再叫醒排空。
 */
export class QueueSteerHold {
  private readonly counts = new Map<string, number>();
  hold(sid: string): void { this.counts.set(sid, (this.counts.get(sid) || 0) + 1); }
  release(sid: string): void {
    const n = (this.counts.get(sid) || 0) - 1;
    if (n > 0) this.counts.set(sid, n); else this.counts.delete(sid);
  }
  held(sid: string): boolean { return (this.counts.get(sid) || 0) > 0; }
}
