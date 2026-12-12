/**
 * **「已经交给主进程、还没确认」的消息账本（落盘）** —— 第 7 轮「远程会话断线、自动重连后，在输入框发的消息被直接吞掉」。
 *
 * 一条消息从输入框到主进程落盘（transcript）之间有一段只活在渲染层内存里：
 *   - 直接发：乐观气泡 + `acp:prompt` 在途；会话没连着时主进程在落盘之前就拒收（`Session not connected`），渲染层接着重连重发，
 *     远端连不上时这一等就是几分钟（那次主进程还被同步调用卡了 5–15 分钟）；
 *   - 排空队列：条目先从（落盘的）队列里拿出来，再去挂执行器、发送 —— 失败了才放回去。
 * 这段时间里窗口整页 reload（那次 03:56 就有一次）或者应用重启，消息就既不在队列、也不在 transcript：静默消失。
 *
 * 所以交出去之前先记进这本账（ui-state 的 `kirolex-send-outbox`，和队列一样落盘），交出去的结果回来了（成功 / 失败都已经另行处理成
 * 可见的样子）再划掉。窗口起来时对一遍：transcript 里已经有这条（主进程落盘了，轮次恢复归 turnRecovery 管）→ 划掉；没有 → 放回这条会话的
 * 队列（可见的排队卡片，`restored`，同一个消息 id —— 主进程按 id 去重，不会多发）。会话的 transcript 读不到 / 会话还没加载 → 先留着下次再对。
 *
 * 纯模块，测试直接 import。
 */
import type { RetryBatch } from './queueRetry.ts';

export const OUTBOX_KEY = 'kirolex-send-outbox';

/**
 * 排队卡片上「没发出去、等你决定」的原因（第 7 轮审查：发不出去的消息不再塞回那个只有一格的输入框 —— 几条一起退回时只剩最后一条、
 * 附件和粘贴块也丢了 —— 而是留在可见、落盘的排队卡片里，原文、附件、粘贴块都在，卡片上点「发送」才发）：
 *   - `unsent`：主进程说「没发出去」而且没落盘（断网时你停止了等待 / 重建历史没完成），窗口随后刷新了 —— 你停止了，就不替你自动再发；
 *   - `archived`：会话归档了，不接消息 —— 取消归档后点「发送」；
 *   - `looping`：这条会话正在循环 —— 停了循环再点「发送」。
 */
export type QueueHold = 'unsent' | 'archived' | 'looping';

/** 和 App 的 QueuedMessage 同形的那几样（这里不 import App） */
export interface OutboxQueueItem {
  id: string;
  content: string;
  /** 这一条**等你决定**、不自动发（见 App 的 QueuedMessage.held） */
  held?: QueueHold;
  attachments: any[];
  pastes?: any[];
  createdAt: number;
  restored?: boolean;
  afterRebuild?: boolean;
  retryBatch?: RetryBatch;
  fromHandoff?: string;
  /** 编辑重跑等超时进队列的那张：发它时覆盖的那条（App 的 QueuedMessage.rerunOf） */
  rerunOf?: string;
}

export interface OutboxEntry {
  /** 交给主进程时用的消息 id（主进程按它落盘、去重） */
  messageId: string;
  /** 直接发的一条 / 排空时一批 */
  via: 'direct' | 'queue';
  /** 放回队列时用的条目（直接发的那条也存成一个排队条目的样子） */
  items: OutboxQueueItem[];
  at: number;
  /**
   * 主进程说「这条没发出去」而且**还没落盘**（断网时你停止了等待 / 重建历史没完成）：气泡标了「没发出去 · 重发」，
   * 但那个气泡只在内存里。不自动重发（你停止了就是不要它自己再发）—— 刷新 / 重启后它退回输入框、出一句提示。
   */
  hold?: 'unsent';
  /**
   * 这条已经**安排**放回 / 放进了排队卡片（setQueues 只是排了一次 React 更新，卡片还没落盘）：账留着，
   * 等队列落盘那段写进 ui-state、而且这一条的**每一个**条目（整批）都在写下去的队列里，才划掉（withoutQueuedEntries）。
   * 在那之前窗口刷新 / 重启：账上的放回队列（同 id 不重复）。
   */
  awaitCard?: true;
}

export type Outbox = Record<string, OutboxEntry[]>;

export function readOutbox(raw: string | null | undefined): Outbox {
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Outbox = {};
    for (const [sid, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const kept = list.filter((e: any) => e && typeof e.messageId === 'string' && Array.isArray(e.items) && e.items.length
        && e.items.every((it: any) => it && typeof it.id === 'string' && typeof it.content === 'string'));
      if (kept.length) out[sid] = kept as OutboxEntry[];
    }
    return out;
  } catch { return {}; }
}

export function withOutboxEntry(box: Outbox, sessionId: string, entry: OutboxEntry): Outbox {
  const rest = (box[sessionId] || []).filter((e) => e.messageId !== entry.messageId);
  return { ...box, [sessionId]: [...rest, entry] };
}

/** 把账上那条标成「没发出去、等你决定」（见 OutboxEntry.hold） */
export function holdOutboxEntry(box: Outbox, sessionId: string, messageId: string): Outbox {
  const list = box[sessionId];
  if (!list?.some((e) => e.messageId === messageId)) return box;
  return { ...box, [sessionId]: list.map((e) => (e.messageId === messageId ? { ...e, hold: 'unsent' as const } : e)) };
}

/** 这条已经安排进了排队卡片：卡片（整批）落盘之后再划（见 OutboxEntry.awaitCard） */
export function awaitQueueCard(box: Outbox, sessionId: string, messageId: string): Outbox {
  const list = box[sessionId];
  if (!list?.some((e) => e.messageId === messageId)) return box;
  return { ...box, [sessionId]: list.map((e) => (e.messageId === messageId ? { ...e, awaitCard: true as const } : e)) };
}

export function withoutOutboxEntry(box: Outbox, sessionId: string, messageId: string): Outbox {
  const list = box[sessionId];
  if (!list?.some((e) => e.messageId === messageId)) return box;
  const rest = list.filter((e) => e.messageId !== messageId);
  const next = { ...box };
  if (rest.length) next[sessionId] = rest; else delete next[sessionId];
  return next;
}

/** 直接发的那条存成一个排队条目：id 就是消息 id，封成「一批」—— 放回队列再发时还是同一个 id、不和别的合并 */
export function directOutboxEntry(messageId: string, item: Omit<OutboxQueueItem, 'id' | 'retryBatch'>, at = Date.now()): OutboxEntry {
  return { messageId, via: 'direct', at, items: [{ ...item, id: messageId, retryBatch: { id: messageId, size: 1 } }] };
}

/** 排空时那一批：封上这一批的 id，放回去再发时原样（同一批、同一个 id） */
export function queueOutboxEntry(messageId: string, items: readonly OutboxQueueItem[], at = Date.now()): OutboxEntry {
  return { messageId, via: 'queue', at, items: items.map((it) => ({ ...it, retryBatch: { id: messageId, size: items.length } })) };
}

/**
 * 窗口起来时对账。`onDisk(sid)`：这条会话 transcript 里的消息 id；读不到（会话还没加载 / 读失败）给 null —— 那就先留着。
 * 返回：要放回队头的条目（按原来交出去的顺序、标 `restored`）、主进程已经落盘的（划掉）、还对不了的（留在账上）。
 */
export function recoverOutbox(
  box: Outbox,
  onDisk: (sessionId: string) => ReadonlySet<string> | null,
): {
  requeue: Record<string, OutboxQueueItem[]>;
  /** 放回了队列的那几条账（按账的 id —— 换过 id 的那条和它放回队列的条目 id 不一样），调用方据此划掉 */
  requeued: Record<string, string[]>;
  onDisk: Array<{ sessionId: string; messageId: string }>;
  /** 标了「没发出去、等你决定」的那几条（已经放进 requeue、带 held）—— 调用方据此出提示 */
  held: Array<{ sessionId: string; messageId: string }>;
  keep: Outbox;
} {
  const requeue: Record<string, OutboxQueueItem[]> = {};
  const requeued: Record<string, string[]> = {};
  const done: Array<{ sessionId: string; messageId: string }> = [];
  const held: Array<{ sessionId: string; messageId: string }> = [];
  const keep: Outbox = {};
  for (const [sid, list] of Object.entries(box)) {
    const ids = onDisk(sid);
    if (!ids) { keep[sid] = list; continue; }
    for (const e of [...list].sort((a, b) => a.at - b.at)) {
      if (ids.has(e.messageId)) { done.push({ sessionId: sid, messageId: e.messageId }); continue; }
      /* 「没发出去、等你决定」：原样（原文、附件、粘贴块）放回可见的排队卡片，标 held —— 不自动发，卡片上点「发送」 */
      if (e.hold === 'unsent') held.push({ sessionId: sid, messageId: e.messageId });
      (requeued[sid] ||= []).push(e.messageId);
      (requeue[sid] ||= []).push(...e.items.map((it) => ({ ...it, restored: true, ...(e.hold === 'unsent' ? { held: 'unsent' as const } : {}) })));
    }
  }
  return { requeue, requeued, onDisk: done, held, keep };
}

/**
 * **卡片落盘了才划账**：队列（`kirolex-queues`）写进 ui-state 之后调 —— 账上标了 awaitCard、而且**每一个**条目（整批）都在刚写下去的队列里的那几条划掉。
 * 「确认可见卡片接收后再清账」：在那之前窗口一刷新，账上的会放回队列（同 id 不重复）。
 * 没标 awaitCard 的（正在发的那一批、直接发在途的）不动：它们的条目可能还留在一份旧的队列里，但消息此刻在路上。
 */
export function withoutQueuedEntries(box: Outbox, queues: Record<string, ReadonlyArray<{ id: string }>>): Outbox {
  let next = box;
  for (const [sid, list] of Object.entries(box)) {
    const ids = new Set((queues[sid] || []).map((q) => q.id));
    for (const e of list) if (e.awaitCard && e.items.every((it) => ids.has(it.id))) next = withoutOutboxEntry(next, sid, e.messageId);
  }
  return next;
}

/** 输入框交过来、要进队列的那一条：按它自己的 id 记账（卡片落盘之后由 withoutQueuedEntries 划掉） */
export function composerQueueEntry(item: OutboxQueueItem, at = Date.now()): OutboxEntry {
  return { messageId: item.id, via: 'queue', at, items: [{ ...item }], awaitCard: true };
}

/** 卡片上点了「发送」：这一条（和同一批封在一起的那几条）不再等你决定 */
export function releaseHeld<T extends { id: string; held?: QueueHold; retryBatch?: RetryBatch }>(queue: readonly T[], id: string): T[] {
  const target = queue.find((q) => q.id === id);
  if (!target) return [...queue];
  const batch = target.retryBatch?.id;
  return queue.map((q) => ((q.id === id || (batch && q.retryBatch?.id === batch)) && q.held ? (({ held: _h, ...rest }) => rest as T)(q) : q));
}

/** 排空从队头取：队头在等你决定就不动这条会话（顺序不变）；取的范围到第一张等你决定的卡片为止（不把它并进一批） */
export function sendableHead<T extends { held?: QueueHold }>(queue: readonly T[]): T[] {
  const cut = queue.findIndex((q) => !!q.held);
  return cut < 0 ? [...queue] : queue.slice(0, cut);
}

/** 放回队头，已经在队列里的同 id 条目不重复放 */
export function requeueAtHead<T extends { id: string }>(queue: readonly T[], items: readonly T[]): T[] {
  const have = new Set(queue.map((q) => q.id));
  return [...items.filter((it) => !have.has(it.id)), ...queue];
}

/**
 * 账上那条换一个 id 记（忙时 Enter 那条一路被交给谁，账就跟着记在谁的 id 下 —— 窗口起来对账时按这个 id 认）：
 *   - 交给了排队卡片：`itemId` 也换成卡片的 id（卡片落盘后 withoutQueuedEntries 按它划掉；放回队列时同 id 不重复）；
 *   - 交给了 steer / 适配器：只换账的 id（落了盘的 pending steer / 主进程记着的 handoff 用这个 id），放回队列用的条目不变。
 */
export function rekeyOutboxEntry(box: Outbox, sessionId: string, fromId: string, toId: string, card?: { itemId: string; afterRebuild?: boolean }): Outbox {
  const list = box[sessionId];
  const at = list?.findIndex((e) => e.messageId === fromId) ?? -1;
  if (!list || at < 0) return box;
  const e = list[at];
  const moved: OutboxEntry = card
    ? { ...e, messageId: toId, via: 'queue', awaitCard: true, items: e.items.map(({ retryBatch: _r, ...it }) => ({ ...it, id: card.itemId, ...(card.afterRebuild ? { afterRebuild: true } : {}) })) }
    : { ...e, messageId: toId };
  return { ...box, [sessionId]: [...list.slice(0, at), moved, ...list.slice(at + 1)].filter((x, i, all) => all.findIndex((y) => y.messageId === x.messageId) === i) };
}

/** 落了盘的 pending steer（useAcp 的 `kirolex-pending-steers`）里的 steer id —— 窗口起来时它们由 orphan steer 那段放回队列，账上同 id 的不再放第二遍 */
export function pendingSteerIds(raw: string | null | undefined): Set<string> {
  const ids = new Set<string>();
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    for (const list of Object.values(parsed || {})) {
      if (Array.isArray(list)) for (const s of list) if (s && typeof (s as any).msgId === 'string') ids.add((s as any).msgId);
    }
  } catch { /* 读不了就当没有 */ }
  return ids;
}
