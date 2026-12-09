import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { queueUntilConnected, queueUntilAttached, isNotConnectedError, QueuedSendRefused, queuedSendRefusal, newComposerMessageId } from '../src/renderer/connectingSend.ts';
import { pickQueuedBatch, sealRetryBatch } from '../src/renderer/queueRetry.ts';
import { queuedBatch } from '../src/renderer/queueBatch.ts';
import {
  OUTBOX_KEY, readOutbox, withOutboxEntry, withoutOutboxEntry, holdOutboxEntry, directOutboxEntry, queueOutboxEntry, recoverOutbox, requeueAtHead,
  withoutQueuedEntries, composerQueueEntry, releaseHeld, sendableHead, awaitQueueCard,
  type Outbox, type OutboxQueueItem,
} from '../src/renderer/sendOutbox.ts';
import { isUnsentReport } from '../src/main/netOffline.ts';
import { formatSendTrace, sanitizeSendTrace, SEND_STEPS } from '../src/main/sendLog.ts';

/**
 * **逻辑层复现**：远程会话断线 → 自动重连多次失败 → 主进程长时间阻塞 → 重连成功但 context NOT in backend（owed snapshot）→ 渲染层整页 reload
 * （第 7 轮，用户 2026-12-09：「易宝安全事故」s_1796268512263_7yy5ng，kiro，远程 tokyo-graviton 经 SSM；那段时间发的消息「直接被吃」）。
 * 真起应用、真走 App / useAcp / IPC / 主进程 / ACP 的那一份在 tests/sendLossE2e.test.ts；这里用 App / useAcp 调的同一组纯函数
 * 把时间线和各种边界（多条、多个会话、只有附件、带粘贴块）一条条走完，跑得快、不依赖构建。
 *
 * 根因：
 *   1. 断开（没挂着执行器）时按 Enter 走「直接发」：乐观气泡只在内存里；主进程在**落盘之前**就拒了（`Session not connected`，而且
 *      在 `[prompt] received` 那行之前，所以日志里什么都不留）；渲染层接着自己重连重发，一等几分钟，这期间窗口 reload 就没了。
 *   2. 排空队列：条目先从（落盘的）队列里拿出来、再去挂执行器发送，失败了才放回去 —— 挂执行器卡住时 reload，同样没了。
 *   3. 排空时会话还没从磁盘读回来（窗口刚刷新）：`sendQueuedMessage` 直接 return，排空当成发成功。
 *   4. 按 Enter 之后、决定走哪条路之前要等 `focusSession`（一次 IPC）：主进程被卡住时这条消息只活在那个等着的闭包里。
 */

type Outcome = 'delivered' | 'queued' | 'held' | 'LOST';

function gate() {
  let open!: () => void;
  const p = new Promise<void>((r) => { open = r; });
  return { wait: () => p, open: () => open() };
}
const tick = () => new Promise((r) => setImmediate(r));
async function settle(n = 20) { for (let i = 0; i < n; i++) await tick(); }

/** 假主进程：只模拟和这件事有关的语义 */
class FakeMain {
  attached = false;
  reachable = true;
  attachGate: ReturnType<typeof gate> | null = null;
  /** 主进程被同步调用卡住：所有 IPC 都要等它放开 */
  blockGate: ReturnType<typeof gate> | null = null;
  contextOwed = false;
  transcript: Array<{ id: string; content: string }> = [];
  rideAlongs: string[] = [];
  unsentBeforePersist = new Set<string>();
  ipcReceived: string[] = [];
  private async ipc() { if (this.blockGate) await this.blockGate.wait(); }
  async focusSession(): Promise<void> { await this.ipc(); }
  async loadSession(): Promise<void> {
    await this.ipc();
    if (this.attachGate) await this.attachGate.wait();
    if (!this.reachable) throw new Error("Error invoking remote method 'acp:load-session': Error: ssh: Could not resolve hostname: no such host");
    this.attached = true;
    this.contextOwed = true;
  }
  async prompt(messageId: string, content: string): Promise<void> {
    await this.ipc();
    this.ipcReceived.push(messageId);
    if (!this.attached) throw new Error("Error invoking remote method 'acp:prompt': Error: Session not connected");
    if (this.unsentBeforePersist.has(messageId)) throw new Error('Network was down, so this message was not sent (you stopped waiting). Press Resend to send it again.');
    if (this.transcript.some((m) => m.id === messageId)) throw new Error('This message was already sent and answered, so it was not sent again.');
    this.transcript.push({ id: messageId, content });
    if (this.contextOwed) { this.rideAlongs.push(messageId); this.contextOwed = false; }
  }
  drop() { this.attached = false; }
}

class UiState {
  data: Record<string, string> = {};
  get(k: string) { return this.data[k] ?? null; }
  set(k: string, v: string) { this.data[k] = v; }
}

type QItem = OutboxQueueItem;
const QUEUES = 'kirolex-queues';

/** 假渲染层：照 App 的 submitFromComposer / handleSendMessage / handleQueueMessage / 排空 / 队列落盘 / outbox 恢复 的顺序走 */
class FakeRenderer {
  dead = false;
  attached = new Set<string>();
  connecting = new Set<string>();
  sessionsLoaded = true;
  notices: Array<{ sid: string; text: string }> = [];
  /** React 的 state（还没落盘的队列）；persist() = 队列落盘那段 effect */
  private pendingQueues: Record<string, QItem[]> | null = null;
  private queueSending = new Set<string>();
  readonly ui: UiState;
  readonly main: FakeMain;
  constructor(ui: UiState, main: FakeMain) { this.ui = ui; this.main = main; }

  get queues(): Record<string, QItem[]> { return this.pendingQueues ?? JSON.parse(this.ui.get(QUEUES) || '{}'); }
  get persistedQueues(): Record<string, QItem[]> { return JSON.parse(this.ui.get(QUEUES) || '{}'); }
  private setQueues(fn: (q: Record<string, QItem[]>) => Record<string, QItem[]>) { if (!this.dead) this.pendingQueues = fn(this.queues); }
  /** 队列落盘那段 effect：写进 ui-state，然后按 id 划掉账上进了队列的那几条 */
  persist() {
    if (this.dead || !this.pendingQueues) return;
    this.ui.set(QUEUES, JSON.stringify(this.pendingQueues));
    this.updateOutbox((b) => withoutQueuedEntries(b, this.pendingQueues!));
    this.pendingQueues = null;
  }
  get outbox(): Outbox { return readOutbox(this.ui.get(OUTBOX_KEY)); }
  private updateOutbox(fn: (b: Outbox) => Outbox) { if (!this.dead) this.ui.set(OUTBOX_KEY, JSON.stringify(fn(this.outbox))); }

  private enqueue(sid: string, item: QItem, fromComposer: boolean) {
    if (fromComposer) this.updateOutbox((b) => withOutboxEntry(b, sid, composerQueueEntry(item)));
    this.setQueues((q) => ({ ...q, [sid]: [...(q[sid] || []), item] }));
  }

  /** 输入框按 Enter（submitFromComposer：先记账，再 handleSendMessage） */
  async enter(sid: string, text: string, attachments: any[] = [], pastes?: any[]): Promise<void> {
    const messageId = newComposerMessageId();
    const item = { content: text, attachments, ...(pastes ? { pastes } : {}), createdAt: Date.now() };
    this.updateOutbox((b) => withOutboxEntry(b, sid, directOutboxEntry(messageId, item)));
    let queued = false;
    let held = false;
    try {
      await this.main.focusSession();     // handleSendMessage 开头那一下 IPC
      if (this.dead) return;
      const facts = { appStatus: 'connected' as const, sessionConnecting: this.connecting.has(sid), startupPending: false };
      if (queueUntilConnected({ ...facts, text, busy: null })
        || queueUntilAttached({ text, busy: null, attached: this.attached.has(sid), sessionId: sid })) {
        this.enqueue(sid, { id: messageId, ...item }, true);
        queued = true;
        return;
      }
      try {
        await this.main.prompt(messageId, text);
      } catch (err: any) {
        if (this.dead) return;
        const msg = String(err?.message || err);
        if (isNotConnectedError(msg)) {
          this.attached.delete(sid);
          this.enqueue(sid, directOutboxEntry(messageId, item).items[0], false);
          this.updateOutbox((b) => awaitQueueCard(b, sid, messageId));
          queued = true;
        } else if (isUnsentReport(msg)) {
          held = true;
        } else {
          throw err;
        }
      }
    } finally {
      if (!this.dead && !queued) this.updateOutbox((b) => (held ? holdOutboxEntry(b, sid, messageId) : withoutOutboxEntry(b, sid, messageId)));
    }
  }

  /** 排空一次（App 的排空 effect + useAcp.sendQueuedMessage） */
  /** `crashBeforePersist`：结果回来、安排好放回队列、账也处理完之后，队列落盘那段 effect 还没跑就死了（刷新 / 重启） */
  async drain(sid: string, opts: { crashBeforePersist?: boolean } = {}): Promise<'sent' | 'requeued' | 'skipped'> {
    const queue = this.queues[sid] || [];
    if (!queue.length || queue[0].held || this.queueSending.has(sid) || this.connecting.has(sid)) return 'skipped';
    const picked = pickQueuedBatch(queue, false, (q, m) => queuedBatch(sendableHead(q), m));
    const consumed = picked.items;
    this.queueSending.add(sid);
    this.updateOutbox((b) => withOutboxEntry(b, sid, queueOutboxEntry(picked.messageId, consumed)));
    this.setQueues((q) => ({ ...q, [sid]: (q[sid] || []).filter((it) => !consumed.some((c) => c.id === it.id)) }));
    this.persist();
    let result: 'sent' | 'requeued' = 'sent';
    try {
      const refused = queuedSendRefusal(this.sessionsLoaded ? {} : undefined, sid);
      if (refused) throw refused;
      if (!this.attached.has(sid)) {
        this.connecting.add(sid);
        try { await this.main.loadSession(); } finally { this.connecting.delete(sid); }
        if (this.dead) return 'skipped';
        this.attached.add(sid);
      }
      await this.main.prompt(picked.messageId, consumed.map((c) => c.content).join('\n\n'));
    } catch {
      if (this.dead) return 'skipped';
      result = 'requeued';
      const restored = sealRetryBatch(consumed, picked.messageId);
      this.setQueues((q) => ({ ...q, [sid]: [...restored, ...(q[sid] || []).filter((it) => !restored.some((r) => r.id === it.id))] }));
    } finally {
      if (!this.dead) {
        this.queueSending.delete(sid);
        /* 放回了队列的：等卡片（整批）落盘再划 —— 和 App 的 queueSettled 一样 */
        this.updateOutbox((b) => (result === 'requeued' ? awaitQueueCard(b, sid, picked.messageId) : withoutOutboxEntry(b, sid, picked.messageId)));
        if (opts.crashBeforePersist) this.dead = true; else this.persist();
      }
    }
    return result;
  }

  release(sid: string, id: string) { this.setQueues((q) => ({ ...q, [sid]: releaseHeld(q[sid] || [], id) })); this.persist(); }

  /** 窗口起来后对一遍账（App 的 outbox 恢复 effect） */
  /** `crashBeforePersist`：安排好放回队列、账也处理完之后，队列落盘那段 effect 还没跑就死了 */
  recover(opts: { crashBeforePersist?: boolean } = {}) {
    const ids = new Set(this.main.transcript.map((m) => m.id));
    const r = recoverOutbox(this.outbox, () => ids);
    for (const { sessionId, messageId } of r.onDisk) this.updateOutbox((b) => withoutOutboxEntry(b, sessionId, messageId));
    for (const [sessionId, items] of Object.entries(r.requeue)) {
      this.setQueues((q) => ({ ...q, [sessionId]: requeueAtHead(q[sessionId] || [], items) }));
      for (const id of r.requeued[sessionId] || []) this.updateOutbox((b) => awaitQueueCard(b, sessionId, id));
    }
    for (const h of r.held) this.notices.push({ sid: h.sessionId, text: 'not sent before reload; waiting in the queue' });
    if (opts.crashBeforePersist) this.dead = true; else this.persist();
  }
}

/** 整页 reload：旧渲染层死掉（在途的 await 回来也不再动任何东西、没落盘的 state 没了），新的只从落盘的 ui-state 起来 */
function reload(old: FakeRenderer): FakeRenderer {
  old.dead = true;
  const fresh = new FakeRenderer(old.ui, old.main);
  fresh.recover();
  return fresh;
}

const SID = 's_1796268512263_7yy5ng';
const SID2 = 's_1796268000000_other';

function outcomeOf(r: FakeRenderer, text: string, sid = SID): Outcome {
  if (r.main.transcript.some((m) => m.content.split('\n\n').includes(text))) return 'delivered';
  const card = (r.persistedQueues[sid] || []).find((q) => q.content === text);
  if (card) return card.held ? 'held' : 'queued';
  return 'LOST';
}
function assertNoneLost(r: FakeRenderer, texts: string[], phase: string, sid = SID) {
  for (const t of texts) assert.notEqual(outcomeOf(r, t, sid), 'LOST', `${phase}：「${t}」静默消失了（不在 transcript、不在落盘的队列卡片里）`);
}

describe('逻辑层复现：断线 → 重连失败 → 主进程卡住 → 重连成功但 context owed → 整页 reload，期间发的消息一条都不丢', () => {
  test('整条时间线（每个阶段发一条）', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    let r = new FakeRenderer(ui, main);
    const sent: string[] = [];

    main.attached = true; r.attached.add(SID);
    sent.push('m0 正常连着');
    await r.enter(SID, 'm0 正常连着');
    assert.equal(outcomeOf(r, 'm0 正常连着'), 'delivered');

    /* 1. 断线：断开状态下按 Enter → 进可见的队列（原来走直接发） */
    main.drop(); r.attached.delete(SID);
    sent.push('m1 断开时发的');
    await r.enter(SID, 'm1 断开时发的');
    r.persist();
    assert.equal(outcomeOf(r, 'm1 断开时发的'), 'queued');
    assert.equal(main.ipcReceived.some((id) => id.startsWith('user_')), true);
    assertNoneLost(r, sent, '断线');

    /* 1b. 渲染层以为还连着：直接发 → 主进程落盘前拒收 → 交还 → 进可见的队列 */
    r.attached.add(SID);
    sent.push('m1b 以为还连着');
    await r.enter(SID, 'm1b 以为还连着');
    r.persist();
    assert.equal(outcomeOf(r, 'm1b 以为还连着'), 'queued');

    /* 2. 自动重连多次失败：排着的消息不能被清掉 */
    main.reachable = false;
    for (let i = 0; i < 11; i++) {
      assert.equal(await r.drain(SID), 'requeued', `第 ${i + 1} 次重连失败：放回队列`);
      if (i === 5) { sent.push('m2 重连失败期间发的'); await r.enter(SID, 'm2 重连失败期间发的'); r.persist(); }
    }
    assert.deepEqual((r.persistedQueues[SID] || []).map((q) => q.content), ['m1 断开时发的', 'm1b 以为还连着', 'm2 重连失败期间发的']);
    assertNoneLost(r, sent, '重连失败');

    /* 3. 主进程长时间同步阻塞：所有 IPC 都卡住。排空取出第一条去挂执行器；这期间再按 Enter（卡在 focusSession） */
    main.reachable = true;
    const block = gate();
    main.blockGate = block;
    const inFlight = r.drain(SID);
    await settle();
    sent.push('m3 主进程卡住时发的');
    const pendingEnter = r.enter(SID, 'm3 主进程卡住时发的');
    await settle();
    assert.equal(Object.values(r.outbox).flat().length, 2, '在途的那批和卡在 focusSession 的那条都记在账上');

    /* 4. 渲染层整页 reload —— 在途的 await 永远回不来了 */
    r = reload(r);
    assertNoneLost(r, sent, 'reload 之后');
    assert.equal(outcomeOf(r, 'm3 主进程卡住时发的'), 'queued', '卡在 focusSession 的那条从账上放回了队列');
    assert.equal(r.attached.size, 0);

    /* 5. 主进程放开；接回来了（context NOT in this backend） */
    block.open();
    main.blockGate = null;
    await inFlight; await pendingEnter;
    sent.push('m4 重连成功后发的');
    await r.enter(SID, 'm4 重连成功后发的');
    r.persist();
    assert.equal(outcomeOf(r, 'm4 重连成功后发的'), 'queued');

    /* 6. 排空依次发出 —— 全部送到，各一次，接回来后的第一条带上历史快照 */
    for (let i = 0; i < 12 && (r.queues[SID] || []).length; i++) assert.notEqual(await r.drain(SID), 'requeued');
    for (const t of sent) assert.equal(outcomeOf(r, t), 'delivered', `「${t}」最后发给了后端`);
    const contents = main.transcript.flatMap((m) => m.content.split('\n\n'));
    assert.equal(new Set(contents).size, contents.length, '没有一条发了两遍');
    assert.equal(contents.indexOf('m1 断开时发的') < contents.indexOf('m2 重连失败期间发的'), true, '顺序不变');
    assert.equal(main.rideAlongs.length, 1);
    assert.deepEqual(r.outbox, {}, '账上清空');
  });

  test('排空时会话列表还没读回来：不能把条目当成发成功吞掉（原来 sendQueuedMessage 直接 return）', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    let r = new FakeRenderer(ui, main);
    await r.enter(SID, 'q1'); r.persist();
    r = reload(r);
    r.sessionsLoaded = false;
    assert.equal(await r.drain(SID), 'requeued');
    assert.equal(outcomeOf(r, 'q1'), 'queued');
    r.sessionsLoaded = true;
    assert.equal(await r.drain(SID), 'sent');
    assert.equal(outcomeOf(r, 'q1'), 'delivered');
  });

  test('队列还没落盘时 reload：账上那条（输入框交过来的）放回来 —— 卡片落盘之前不划账', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    let r = new FakeRenderer(ui, main);
    await r.enter(SID, '刚进队列');   // 不 persist：React 还没写盘
    assert.equal(Object.values(r.outbox).flat().length, 1, '账还在');
    r = reload(r);
    assert.equal(outcomeOf(r, '刚进队列'), 'queued');
    assert.deepEqual(r.outbox, {});
  });

  test('第 11 轮审查：恢复时「安排了放回队列、队列还没落盘」就刷新 / 重启 —— 整批还在账上，下次照样放回，最后各发一次', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    /* 上一次运行：一批两条正在发（已经离开落盘的队列、记在账上）时窗口没了 */
    ui.set(OUTBOX_KEY, JSON.stringify({ [SID]: [queueOutboxEntry('batch_1', [
      { id: 'qa', content: '在途 A', attachments: [], createdAt: 1 },
      { id: 'qb', content: '在途 B', attachments: [], createdAt: 2 },
    ], 1)] }));
    let r = new FakeRenderer(ui, main);
    r.recover({ crashBeforePersist: true });
    assert.equal(Object.values(r.outbox).flat().length, 1, '队列落盘之前账不划');
    assert.deepEqual(r.persistedQueues, {}, '（这时卡片确实还没落盘）');
    r = reload(r);
    assert.equal(outcomeOf(r, '在途 A'), 'queued');
    assert.equal(outcomeOf(r, '在途 B'), 'queued');
    assert.deepEqual(r.outbox, {}, '卡片（整批）落盘之后才划');
    main.attached = true;
    r.attached.add(SID);
    while ((await r.drain(SID)) === 'sent') { /* 发完为止 */ }
    /* 封成一批的两条照原样一起发（同一个批 id）：各出现一次 */
    assert.deepEqual(main.transcript.flatMap((m) => m.content.split('\n\n')).sort(), ['在途 A', '在途 B'], '各发一次');
  });

  test('第 11 轮审查：排空失败、catch 安排放回队列之后、队列落盘之前刷新 —— 账还在，下次放回，最后发一次', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    let r = new FakeRenderer(ui, main);
    await r.enter(SID, '连不上时排的'); r.persist();
    main.reachable = false;
    assert.equal(await r.drain(SID, { crashBeforePersist: true }), 'requeued');
    assert.equal(Object.values(r.outbox).flat().length, 1, '放回队列的卡片落盘之前账不划');
    assert.equal((r.persistedQueues[SID] || []).length, 0, '（落盘的队列里这时没有它：排空时拿出来了，放回还没写盘）');
    r = reload(r);
    assert.equal(outcomeOf(r, '连不上时排的'), 'queued');
    main.reachable = true;
    assert.equal(await r.drain(SID), 'sent');
    assert.equal(main.transcript.filter((m) => m.content === '连不上时排的').length, 1);
    assert.deepEqual(r.outbox, {});
  });

  test('主进程说「没发出去」（落盘之前）的几条 —— 多条、两个会话、只有附件、带粘贴块：reload 后全都留在可见的卡片里（原文、附件、粘贴块都在），不自动重发', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    let r = new FakeRenderer(ui, main);
    main.attached = true; r.attached.add(SID); r.attached.add(SID2);
    const att = { id: 'a1', name: 'shot.png', path: 'C:/x/shot.png' };
    const paste = { seq: 1, lines: 3, chars: 20, path: 'C:/p/1.txt', content: 'a\nb\nc' };
    main.unsentBeforePersist = { has: () => true } as any;   // 这几条主进程都说没发出去
    await r.enter(SID, 'u1 第一条');
    await r.enter(SID, '', [att]);                            // 只有附件
    await r.enter(SID2, 'u3 另一条会话 [ 粘贴 #1 · 3 行 ]', [], [paste]);
    r = reload(r);
    const q1 = r.persistedQueues[SID] || [];
    const q2 = r.persistedQueues[SID2] || [];
    assert.deepEqual(q1.map((q) => [q.content, q.held]), [['u1 第一条', 'unsent'], ['', 'unsent']]);
    assert.deepEqual(q1[1].attachments, [att], '只有附件的那条：附件在');
    assert.deepEqual(q2.map((q) => [q.content, q.held]), [['u3 另一条会话 [ 粘贴 #1 · 3 行 ]', 'unsent']]);
    assert.deepEqual(q2[0].pastes, [paste], '粘贴块（含原文）在');
    assert.equal(r.notices.length, 3, '每条都说一声');
    assert.deepEqual(r.outbox, {}, '卡片落盘了才划账');
    /* 不自动发：队头在等你决定，排空不动；点了「发送」才发 */
    main.unsentBeforePersist = new Set();
    assert.equal(await r.drain(SID), 'skipped');
    r.release(SID, q1[0].id);
    assert.equal(await r.drain(SID), 'sent');
    assert.equal(outcomeOf(r, 'u1 第一条'), 'delivered');
    assert.equal(await r.drain(SID), 'skipped', '第二条还在等你决定');
  });

  test('reload 时账上那条其实已经落盘了（主进程接住了、正在跑）：不再放回队列（不重发），交给轮次恢复', async () => {
    const ui = new UiState();
    const main = new FakeMain();
    const r = new FakeRenderer(ui, main);
    main.attached = true; r.attached.add(SID);
    main.transcript.push({ id: 'user_1_x', content: 'running' });
    ui.set(OUTBOX_KEY, JSON.stringify(withOutboxEntry(readOutbox(ui.get(OUTBOX_KEY)), SID, directOutboxEntry('user_1_x', { content: 'running', attachments: [], createdAt: 0 }))));
    const fresh = reload(r);
    assert.equal((fresh.persistedQueues[SID] || []).length, 0);
    assert.deepEqual(fresh.outbox, {});
  });
});

describe('账本 / 卡片的纯函数', () => {
  test('releaseHeld 放行同一批；sendableHead 合并到第一张等你决定的卡片之前', () => {
    const q = [
      { id: 'a', held: 'unsent' as const, retryBatch: { id: 'b1', size: 2 } },
      { id: 'b', held: 'unsent' as const, retryBatch: { id: 'b1', size: 2 } },
      { id: 'c' },
    ];
    assert.deepEqual(releaseHeld(q, 'a').map((x) => !!x.held), [false, false, false]);
    assert.deepEqual(sendableHead([{ id: 'x' }, { id: 'y', held: 'looping' as const }, { id: 'z' }]).map((x) => x.id), ['x']);
    const awaiting = awaitQueueCard({ s: [directOutboxEntry('m1', { content: 'a', attachments: [], createdAt: 0 })] }, 's', 'm1');
    assert.deepEqual(withoutQueuedEntries(awaiting, { s: [{ id: 'm1' }] }), {});
    assert.equal(Object.keys(withoutQueuedEntries(awaiting, { s: [{ id: 'm2' }] })).length, 1);
    /* 没标 awaitCard（正在发的那一批 / 直接发在途）：哪怕一份旧队列里还有同 id 的条目，也不划 */
    assert.equal(Object.keys(withoutQueuedEntries({ s: [directOutboxEntry('m1', { content: 'a', attachments: [], createdAt: 0 })] }, { s: [{ id: 'm1' }] })).length, 1);
    /* 一批两条：只有一条在落盘的队列里 → 不划；两条都在 → 划 */
    const batch = awaitQueueCard({ s: [queueOutboxEntry('b1', [{ id: 'q1', content: 'x', attachments: [], createdAt: 0 }, { id: 'q2', content: 'y', attachments: [], createdAt: 0 }])] }, 's', 'b1');
    assert.equal(Object.keys(withoutQueuedEntries(batch, { s: [{ id: 'q1' }] })).length, 1);
    assert.deepEqual(withoutQueuedEntries(batch, { s: [{ id: 'q1' }, { id: 'q2' }] }), {});
  });
  test('queuedSendRefusal', () => {
    assert.equal(queuedSendRefusal(undefined, 's1')?.reason, 'not-ready');
    assert.equal(queuedSendRefusal({}, 'pending_1')?.reason, 'not-ready');
    assert.equal(queuedSendRefusal({ archived: true }, 's1')?.reason, 'archived');
    assert.equal(queuedSendRefusal({}, 's1'), null);
    assert.ok(new QueuedSendRefused('archived', 's') instanceof Error);
  });
  test('newComposerMessageId：user_ 开头（主进程按它认「你自己发的一轮」），每次不同', () => {
    const a = newComposerMessageId(); const b = newComposerMessageId();
    assert.match(a, /^user_\d+_[a-z0-9]+$/);
    assert.notEqual(a, b);
  });
});

describe('诊断日志：每一步都写主日志，带 sessionId 和同一个消息 id（不带正文）', () => {
  test('步骤齐全、格式固定、不信任 IPC 进来的东西', () => {
    for (const s of ['submit', 'route', 'enqueue', 'dequeue', 'prompt-ipc', 'prompt-done', 'prompt-failed', 'requeue', 'outbox-recovered', 'outbox-on-disk', 'dropped', 'ipc-received', 'refused']) {
      assert.ok((SEND_STEPS as readonly string[]).includes(s), s);
    }
    assert.equal(formatSendTrace({ step: 'route', sessionId: SID, messageId: 'user_1', reason: 'queue: not-attached', chars: 12 }),
      `step=route sid=${SID} mid=user_1 reason=queue: not-attached chars=12`);
    assert.equal(formatSendTrace({ step: 'dequeue', sessionId: SID, messageId: 'queue_batch_2_x', queueId: 'user_1,user_2' }), `step=dequeue sid=${SID} mid=queue_batch_2_x qid=user_1,user_2`);
    assert.equal(formatSendTrace({ step: 'prompt-failed', sessionId: SID, reason: 'a\n\nb' }).includes('\n'), false);
    assert.equal(sanitizeSendTrace({ step: 'route', sessionId: 1 })?.sessionId, undefined);
    assert.equal(sanitizeSendTrace({ noStep: true }), null);
    assert.equal('text' in (sanitizeSendTrace({ step: 'route', text: '正文' }) || {}), false);
  });

  test('接线（读源码）：同一个消息 id 从按键贯穿到分流、入队、出队、prompt；主进程一进来、拒收没连着时都记', () => {
    const read = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');
    const APP = read('src/renderer/App.tsx');
    const ACP = read('src/renderer/hooks/useAcp.ts');
    const CHAT = read('src/renderer/components/ChatArea.tsx');
    const MAIN = read('src/main/index.ts');
    const PRE = read('src/main/preload.ts');
    assert.match(PRE, /logSend: \(d: [^)]*\) => ipcRenderer\.send\('app:log-send', d\)/);
    assert.match(MAIN, /ipcMain\.on\('app:log-send', \(_event, d: unknown\) => \{\s*const e = sanitizeSendTrace\(d\);\s*if \(e\) logger\.info\('send', formatSendTrace\(e\)\);/);
    const handler = MAIN.slice(MAIN.indexOf("ipcMain.handle('acp:prompt'"));
    assert.ok(handler.indexOf("step: 'ipc-received'") > 0 && handler.indexOf("step: 'ipc-received'") < handler.indexOf('refuseAdvancedOnly(sessionId, \'prompt\')'));
    assert.match(MAIN, /step: 'refused', sessionId, messageId: display\?\.messageId, reason: 'not-connected' \}\)\);\s*throw Object\.assign\(new Error\(tr\('Session not connected'\)\)/);
    /* 输入框：按下的那一刻定 id，记 submit，交给 onSend / onQueueCommand */
    const send = CHAT.slice(CHAT.indexOf("const handleSend = useCallback((via: 'enter' | 'button' = 'enter') => {"));
    assert.match(send.slice(0, 1500), /const messageId = newComposerMessageId\(\);\s*traceSend\('submit', \{ sessionId, messageId, via:/);
    assert.match(send.slice(0, 4000), /onSend\(text, undefined, messageId\)/);
    assert.match(send.slice(0, 5000), /else onSend\(text, pastes, messageId\);/);
    const q = CHAT.slice(CHAT.indexOf("const handleQueue = useCallback((via: 'enter' | 'button' = 'enter') => {"));
    assert.match(q.slice(0, 1500), /traceSend\('submit', \{ sessionId, messageId, via: `\$\{via\} \(queue\)`/);
    assert.match(q.slice(0, 2000), /onQueueCommand\(text, undefined, messageId\)/);
    assert.match(CHAT, /onClick=\{\(\) => handleQueue\('button'\)\}/);
    assert.match(CHAT, /handleSend\('button'\)/);
    /* App：同一个 id 进 route / 卡片 id / prompt */
    assert.match(APP, /onSend=\{\(text, pastes, messageId\) => \{ void submitFromComposer\(text, pastes, sid \|\| undefined, messageId\); \}\}/);
    assert.match(APP, /onQueueMessage=\{\(text, pastes, messageId\) => handleQueueMessage\(text, pastes, sid \|\| undefined, undefined, messageId\)\}/);
    for (const re of [/traceSend\('route', \{ sessionId: sid, messageId: composerId, reason: `queue: connecting/,
      /traceSend\('route', \{ sessionId: sid, messageId: composerId, reason: `queue: \$\{failedSessionIds\.includes\(sid\) \? 'disconnected' : 'not-attached'\}`/,
      /traceSend\('route', \{ sessionId: sid, messageId: composerId, reason: 'steer: turn running'/,
      /const messageId = composerId \|\| newComposerMessageId\(\);\s*const outboxItem/,
      /traceSend\('route', \{ sessionId: sid, messageId, reason: 'direct'/,
      /id: explicitId \|\| \(ctl \?/,
      /traceSend\('enqueue', \{ sessionId, messageId: item\.id, queueId: item\.id/,
      /traceSend\('dequeue', \{ sessionId, messageId, queueId: consumed\.map\(\(item\) => item\.id\)\.join\(','\)/,
      /traceSend\('requeue', \{ sessionId, messageId, reason: failure \}\)/]) {
      assert.match(APP, re);
    }
    /* 排队那几条分流都把输入框的 id 交给紧接着的 queueMessageRef（同步，设完就用） */
    const h = APP.slice(APP.indexOf('const handleSendMessage = useCallback('), APP.indexOf('const submitFromComposer = useCallback('));
    assert.equal((h.match(/nextQueueIdRef\.current = composerId;\s*(?:\/\/[^\n]*\n\s*)?queueMessageRef\.current\?\.\(text, pastes, sid\);/g) || []).length, 4, '四处排队分流都带上 id');
    for (const re of [/traceSend\('prompt-ipc', \{ sessionId: sid, messageId: userMessageId, reason: 'direct'/, /traceSend\('prompt-ipc', \{ sessionId, messageId: userMessageId \}\)/, /traceSend\('prompt-failed'/]) {
      assert.match(ACP, re);
    }
  });
});

describe('接线（读源码）：App / useAcp 用的就是上面那几个函数', () => {
  const read = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');
  const APP = read('src/renderer/App.tsx');
  const ACP = read('src/renderer/hooks/useAcp.ts');

  test('断开 / 没 attach 时 Enter 进队列（在「连接中」那道之后、steer 之前）', () => {
    const h = APP.slice(APP.indexOf('const handleSendMessage = useCallback('));
    const connecting = h.indexOf('queueUntilConnected({ ...connectingFactsFor(sid), text, busy: busyBySession[sid] })');
    const attached = h.indexOf('queueUntilAttached({ text, busy: busyBySession[sid], attached: attachedSessionIds.includes(sid), sessionId: sid })');
    const steer = h.indexOf("busyBySession[sid] === 'turn') {");
    assert.ok(connecting > 0 && attached > connecting && steer > attached);
  });

  test('submitFromComposer：在 handleSendMessage（和它开头的 focusSession）之前记账；进了队列等卡片落盘再划；「没发出去」留账；斜杠命令不记', () => {
    const w = APP.slice(APP.indexOf('const submitFromComposer = useCallback('));
    const body = w.slice(0, w.indexOf('\n  }, ['));
    const add = body.indexOf('updateOutbox((box) => withOutboxEntry(box, sid!, directOutboxEntry(messageId, {');
    const call = body.indexOf('await handleSendMessage(text, pastes, paneSid, messageId);');
    assert.ok(add > 0 && call > add, '先记账再交给 handleSendMessage');
    assert.match(body, /content: text, attachments: \[\.\.\.attachedFor\(sid\)\], \.\.\.\(pastes\?\.length \? \{ pastes \} : \{\}\)/, '原文、附件、粘贴块都记');
    assert.match(body, /const durable = !!sid && !text\.trim\(\)\.startsWith\('\/'\);/);
    assert.match(body, /if \(durable && !steerLedgerRef\.current\.has\(messageId\) && !composerQueuedRef\.current\.delete\(messageId\)\) \{\s*const held = composerHeldRef\.current\.delete\(messageId\);\s*updateOutbox\(\(box\) => \(held \? holdOutboxEntry\(box, sid!, messageId\) : withoutOutboxEntry\(box, sid!, messageId\)\)\);/);
    /* 队列落盘那段：写盘之后按 id 划账 */
    const persist = APP.slice(APP.indexOf('/* 队列一变就落盘。'));
    assert.match(persist.slice(0, 800), /uiSet\(QUEUES_KEY, JSON\.stringify\(alive\)\);[\s\S]{0,300}updateOutbox\(\(box\) => withoutQueuedEntries\(box, alive\)\);/);
    /* 进队列：输入框的 id 先记账再 setQueues */
    const qm = APP.slice(APP.indexOf('const handleQueueMessage = useCallback('));
    assert.match(qm.slice(0, 3500), /if \(explicitId\) \{ composerQueuedRef\.current\.add\(explicitId\); updateOutbox\(\(box\) => withOutboxEntry\(box, sessionId, composerQueueEntry\(item\)\)\); \}/);
    /* useAcp：没连着 → 交还（撤乐观气泡），重连没成 → 交还 */
    assert.match(ACP, /if \(isNotConnectedError\(msg\) && handBack\('not-connected'\)\) return;/);
    assert.match(ACP, /if \(!reattached && handBack\(`reconnect failed: /);
    assert.match(ACP, /mutateSessionMessages\(sid!, \(current\) => current\.filter\(\(m\) => m\.id !== userMessageId\)\);/);
  });

  test('发不出去的不再塞回输入框（那里只有一格），留在可见的卡片里、标「等你决定」：循环中 / 归档 / 刷新前没发出去', () => {
    assert.doesNotMatch(APP, /restoreInputDraft\(/, 'App 不再往输入框退');
    assert.doesNotMatch(ACP, /restoreInputDraft:/);
    const qm = APP.slice(APP.indexOf('const handleQueueMessage = useCallback('));
    assert.match(qm.slice(0, 2500), /const held: QueueHold \| undefined = loopingIds\.includes\(sessionId\) \? 'looping' : undefined;/);
    const helpers = APP.slice(APP.indexOf('const queueDequeued = ('), APP.indexOf('// Drain every session independently when it becomes idle.'));
    assert.match(helpers, /const back = sealRetryBatch\(consumed, messageId\)\.map\(\(item\) => \(\{ \.\.\.item, held: 'archived' as const \}\)\);/);
    const rec = APP.slice(APP.indexOf('const outboxCheckedRef = useRef(false);'));
    assert.match(rec, /for \(const \{ sessionId, messageId \} of r\.held\) \{/);
    assert.match(rec, /requeueAtHead\(prev\[sessionId\] \|\| \[\], items as QueuedMessage\[\]\)/);
    /* 排空：队头在等你决定就不动；合并只合到它之前 */
    const d = APP.slice(APP.indexOf('// Drain every session independently when it becomes idle.'));
    assert.match(d.slice(0, 1500), /queue\.length === 0 \|\|\s*!!queue\[0\]\.held \|\|/);
    assert.match(APP, /function queuedBatch<T extends \{ held\?: QueueHold \}>\(queue: T\[\], merge: boolean\): T\[\] \{ return baseQueuedBatch\(sendableHead\(queue\), merge\); \}/);
    /* 卡片上：原因 + 「发送」 */
    const CHAT = read('src/renderer/components/ChatArea.tsx');
    assert.match(CHAT, /className="queue-card-held" role="status"/);
    assert.match(CHAT, /className="queue-card-resume" onClick=\{\(\) => onResumeQueuedMessage\(item\.id\)\}/);
    assert.match(APP, /onResumeQueuedMessage=\{\(queueId\) => handleResumeQueuedMessage\(queueId, sid \|\| undefined\)\}/);
  });

  test('输入框：带粘贴块的那条，读回原文之前文字和粘贴块留在框里（不先清了再等）', () => {
    const CHAT = read('src/renderer/components/ChatArea.tsx');
    const send = CHAT.slice(CHAT.indexOf("const handleSend = useCallback((via: 'enter' | 'button' = 'enter') => {"));
    const body = send.slice(0, send.indexOf('\n  }, ['));
    const hyd = body.indexOf('void handOffWithPastes(pasteHost(), sessionId, text, referenced, hydratePasteContents, (text, pastes) => {');
    assert.ok(body.indexOf('setInput(text);') > 0 && body.indexOf('setInput(text);') < hyd);
    assert.doesNotMatch(body.slice(hyd), /setInput\(''\)|persistDraftPastes\(sessionId, \[\]\)/, '读回之后不再无条件清空（只清提交的那部分，见 pasteHandoff 那几条）');
    assert.match(body, /if \(pasteHandoffRef\.current\.has\(sessionId\)\) return;/);
    const queue = CHAT.slice(CHAT.indexOf("const handleQueue = useCallback((via: 'enter' | 'button' = 'enter') => {"));
    const qbody = queue.slice(0, queue.indexOf('\n  }, ['));
    const qhyd = qbody.indexOf('void handOffWithPastes(pasteHost(), sessionId, text, referenced, hydratePasteContents, (text, pastes) => {');
    assert.ok(qhyd > 0);
    assert.doesNotMatch(qbody.slice(qhyd), /setInput\(''\)|persistDraftPastes\(sessionId, \[\]\)/);
    /* 交接用的是输入框此刻属于哪条会话、各会话存着的草稿 */
    assert.match(CHAT, /composerSession: \(\) => draftSessionRef\.current,/);
    assert.match(CHAT, /writeDraft: \(sid, text\) => stashComposerDraft\(sid, text\),/);
  });

  test('排空：取出来之前记账，结果回来划掉；没加载 / 归档 不再当成发成功', () => {
    const d = APP.slice(APP.indexOf('// Drain every session independently when it becomes idle.'));
    const add = d.indexOf('queueDequeued(sessionId, picked.messageId, consumed);');
    const remove = d.indexOf('[sessionId]: (prev[sessionId] || []).filter((item) => !consumedIds.has(item.id)),');
    assert.ok(add > 0 && remove > add);
    assert.match(d, /noteQueueRetry\(sessionId, picked\.messageId, error\);/);
    assert.match(d, /queueSettled\(sessionId, picked\.messageId, failed, heldUnsent\);/);
    /* 放回队列（排空 catch 的退避放回 → noteQueueRetry / 归档 → returnArchivedQueue）先标 awaitCard：queueSettled 见了标记不立刻划，等卡片落盘 */
    const helpers = APP.slice(APP.indexOf('const queueDequeued = ('), APP.indexOf('// Drain every session independently when it becomes idle.'));
    const retry = helpers.slice(helpers.indexOf('const noteQueueRetry = ('), helpers.indexOf('const queueSettled = ('));
    assert.match(retry, /updateOutbox\(\(box\) => awaitQueueCard\(box, sessionId, messageId\)\);/);
    const archived = helpers.slice(helpers.indexOf('const returnArchivedQueue = ('), helpers.indexOf('const noteQueueRetry = ('));
    assert.ok(archived.indexOf('awaitQueueCard(box, sessionId, messageId)') > 0 && archived.indexOf('awaitQueueCard(box, sessionId, messageId)') < archived.indexOf('setQueuesBySession('));
    assert.match(helpers, /: box\[sessionId\]\?\.some\(\(e\) => e\.messageId === messageId && e\.awaitCard\) \? box : withoutOutboxEntry\(box, sessionId, messageId\)/);
    /* noteQueueRetry 只在退避放回那条路上调，就在 setQueues 放回之前 */
    assert.ok(d.indexOf('noteQueueRetry(sessionId, picked.messageId, error);') < d.indexOf('const restored = sealRetryBatch('));
    /* 恢复：放回之后标 awaitCard，不立刻划 */
    const rec = APP.slice(APP.indexOf('const outboxCheckedRef = useRef(false);'));
    assert.match(rec.slice(0, 4000), /for \(const id of r\.requeued\[sessionId\] \|\| \[\]\) updateOutbox\(\(box\) => awaitQueueCard\(box, sessionId, id\)\);/);
    assert.doesNotMatch(rec.slice(0, 4000), /r\.requeued\[sessionId\] \|\| \[\]\) updateOutbox\(\(box\) => withoutOutboxEntry/);
    const sq = ACP.slice(ACP.indexOf('const sendQueuedMessage = useCallback('));
    assert.match(sq.slice(0, 2500), /\{ const refused = queuedSendRefusal\(session, sessionId\); if \(refused\) throw refused; \}/);
  });

  test('排队卡片写出上一次没发出去的原因', () => {
    const CHAT = read('src/renderer/components/ChatArea.tsx');
    assert.match(CHAT, /<div className="queue-stack-failure" role="status">\{t\('Last attempt did not go through: \{reason\}\. Retrying automatically\.', \{ reason: lastFailure\.replace\(/);
    assert.match(APP, /queueFailure=\{sid \? queueFailure\[sid\] : undefined\}/);
  });
});
