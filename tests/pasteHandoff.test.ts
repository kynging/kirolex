import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { handOffWithPastes, withoutSubmitted, type HandoffPaste, type PasteHandoffHost } from '../src/renderer/pasteHandoff.ts';
import { recoverOutbox, rekeyOutboxEntry, directOutboxEntry, withOutboxEntry, withoutQueuedEntries, pendingSteerIds, type Outbox } from '../src/renderer/sendOutbox.ts';

/**
 * 第 9 轮审查：
 *   1. 带粘贴块提交时，读回粘贴原文（readPaste，一次 IPC）期间输入框照样能打字、粘贴、切会话 —— 读完原来无条件 `setInput('')`：
 *      期间打的字没了；切了会话的话还清空了**另一条会话**的输入框。现在只清提交的那部分、只动提交那条会话的草稿。
 *   2. 忙时 Enter 那条在 handleSteerMessage 的第一个 await 之前整条记账，交给谁账就跟着记在谁的 id 下（rekeyOutboxEntry）。
 */

const PLACE = (seq: number) => `[ 粘贴 #${seq} · 3 行 ]`;
const referenced = (text: string, blocks: readonly HandoffPaste[]) => blocks.filter((b) => text.includes(`#${b.seq} `));

/** 一个假的输入框：一格（属于某条会话）+ 每条会话存着的草稿 / 粘贴块 —— 和 ChatArea 那几样同形 */
class FakeComposer implements PasteHandoffHost<HandoffPaste> {
  session: string | null;
  input = '';
  drafts: Record<string, string> = {};
  pastes: Record<string, HandoffPaste[]> = {};
  constructor(session: string) { this.session = session; }
  composerSession() { return this.session; }
  readInput() { return this.input; }
  writeInput(text: string) { this.input = text; }
  readDraft(sid: string | null) { return (sid && this.drafts[sid]) || ''; }
  writeDraft(sid: string | null, text: string) { if (sid) this.drafts[sid] = text; }
  readPastes(sid: string | null) { return (sid && this.pastes[sid]) || []; }
  writePastes(sid: string | null, blocks: HandoffPaste[]) { if (sid) this.pastes[sid] = blocks; }
  referenced(text: string, blocks: readonly HandoffPaste[]) { return referenced(text, blocks); }
  /** 切会话：和 ChatArea 的 layout effect 一样，旧的存起来、新的放进来 */
  switchTo(sid: string) { if (this.session) this.drafts[this.session] = this.input; this.session = sid; this.input = this.drafts[sid] || ''; }
}

/** 延迟的 readPaste：测试手动放行（模拟主进程被卡住时那次 IPC） */
function delayedHydrate() {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const hydrate = async (blocks: HandoffPaste[]) => { await gate; return blocks.map((b) => ({ ...b, content: `原文 #${b.seq}` })); };
  return { hydrate, release };
}

const block = (seq: number): HandoffPaste => ({ seq, path: `/pastes/${seq}.txt`, lines: 3, chars: 30 });

describe('带粘贴块提交：读回原文期间继续打字', () => {
  test('延迟 readPaste 期间追加的文字留在输入框里，发出去的是提交那一刻的文字 + 读回了原文的粘贴块', async () => {
    const c = new FakeComposer('A');
    const submitted = `看这段 ${PLACE(1)}`;
    c.input = submitted;
    c.pastes.A = [block(1)];
    const { hydrate, release } = delayedHydrate();
    const sent: Array<{ text: string; pastes: HandoffPaste[] }> = [];
    const done = handOffWithPastes(c, 'A', submitted, [block(1)], hydrate, (text, pastes) => sent.push({ text, pastes }));
    /* 等的时候：文字还在框里（刷新也不丢），用户接着打字 */
    assert.equal(c.input, submitted);
    c.input = `${submitted}\n还有一件事`;
    release();
    await done;
    assert.deepEqual(sent.map((x) => x.text), [submitted]);
    assert.equal(sent[0].pastes[0].content, '原文 #1');
    assert.equal(c.input, '还有一件事', '期间打的字留下，提交的那段清掉');
    assert.deepEqual(c.pastes.A, [], '提交带走的粘贴块清掉');
  });

  test('期间又粘贴了一块：新的那块和它的占位符都留下，带走的那块清掉', async () => {
    const c = new FakeComposer('A');
    const submitted = `第一段 ${PLACE(1)}`;
    c.input = submitted;
    c.pastes.A = [block(1)];
    const { hydrate, release } = delayedHydrate();
    const sent: string[] = [];
    const done = handOffWithPastes(c, 'A', submitted, [block(1)], hydrate, (text) => sent.push(text));
    c.input = `${submitted} 第二段 ${PLACE(2)}`;
    c.pastes.A = [block(1), block(2)];
    release();
    await done;
    assert.deepEqual(sent, [submitted]);
    assert.equal(c.input, `第二段 ${PLACE(2)}`);
    assert.deepEqual(c.pastes.A.map((b) => b.seq), [2]);
  });

  test('没再动：提交的整段清空（和以前一样）', async () => {
    const c = new FakeComposer('A');
    const submitted = PLACE(1);
    c.input = submitted;
    c.pastes.A = [block(1)];
    const { hydrate, release } = delayedHydrate();
    const done = handOffWithPastes(c, 'A', submitted, [block(1)], hydrate, () => {});
    release();
    await done;
    assert.equal(c.input, '');
    assert.deepEqual(c.pastes.A, []);
  });

  test('期间改了提交的那几个字：发出去的是提交那一刻的；改过的那份原样留在框里，一个字不丢', () => {
    assert.equal(withoutSubmitted('看这段吧', '看这段'), '吧');
    assert.equal(withoutSubmitted('先说 看这段', '看这段'), '先说');
    assert.equal(withoutSubmitted('看那段', '看这段'), '看那段');
  });
});

describe('带粘贴块提交：读回原文期间切了会话', () => {
  test('切到 B：B 的输入框一个字都不动；A 存着的草稿只清掉提交的那段', async () => {
    const c = new FakeComposer('A');
    const submitted = `A 的消息 ${PLACE(1)}`;
    c.input = submitted;
    c.pastes.A = [block(1)];
    c.drafts.B = 'B 写了一半';
    c.pastes.B = [block(7)];
    const { hydrate, release } = delayedHydrate();
    const sent: string[] = [];
    const done = handOffWithPastes(c, 'A', submitted, [block(1)], hydrate, (text) => sent.push(text));
    c.switchTo('B');
    c.input += '，接着写';
    release();
    await done;
    assert.deepEqual(sent, [submitted], '发出去的还是 A 的那条');
    assert.equal(c.input, 'B 写了一半，接着写', 'B 的输入框没被清空');
    assert.deepEqual(c.pastes.B.map((b) => b.seq), [7], 'B 的粘贴块不动');
    assert.equal(c.drafts.A, '', 'A 存着的草稿里提交的那段清掉了');
    assert.deepEqual(c.pastes.A, []);
    /* 切回 A：不会再看到已经发出去的那段 */
    c.switchTo('A');
    assert.equal(c.input, '');
  });

  test('切走又切回来、期间在 A 打了字：只清提交的那段', async () => {
    const c = new FakeComposer('A');
    const submitted = `问题 ${PLACE(1)}`;
    c.input = submitted;
    c.pastes.A = [block(1)];
    const { hydrate, release } = delayedHydrate();
    const done = handOffWithPastes(c, 'A', submitted, [block(1)], hydrate, () => {});
    c.switchTo('B');
    c.switchTo('A');
    c.input += ' 补充';
    release();
    await done;
    assert.equal(c.input, '补充');
  });
});

describe('ChatArea 用的就是这份交接', () => {
  const CHAT = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'ChatArea.tsx'), 'utf8');
  test('handleSend / handleQueue 都经 handOffWithPastes，按提交那条会话挡重复 Enter', () => {
    assert.equal(CHAT.split('void handOffWithPastes(pasteHost(), sessionId, text, referenced, hydratePasteContents, (text, pastes) => {').length - 1, 2);
    assert.equal(CHAT.split('}).finally(() => { pasteHandoffRef.current.delete(sessionId); });').length - 1, 2);
    assert.match(CHAT, /readDraft: \(sid\) => \(sid && composerDrafts\[sid\]\) \|\| '',/);
    assert.match(CHAT, /readPastes: \(sid\) => \(sid \? \(draftPastes\[sid\] \|\| \[\]\) : \[\]\),/);
  });
});

describe('忙时 Enter 的账跟着交接走（rekeyOutboxEntry）', () => {
  const SID = 's_1';
  const MID = 'user_1_aaaaaa';
  const base = (): Outbox => withOutboxEntry({}, SID, directOutboxEntry(MID, { content: '运行中按的 Enter', attachments: [{ name: 'a.png' }], createdAt: 1 }, 1));

  test('按下就记了账：窗口这时刷新（还在等 focusSession / busyEnterFor）→ 放回可见的排队卡片', () => {
    const r = recoverOutbox(base(), () => new Set());
    assert.deepEqual(r.requeue[SID].map((it) => [it.id, it.content, it.attachments.length]), [[MID, '运行中按的 Enter', 1]]);
  });

  test('交给了排队卡片：账换成卡片的 id，卡片落盘后划掉；放回时同 id 不重复', () => {
    const box = rekeyOutboxEntry(base(), SID, MID, 'queue_9', { itemId: 'queue_9' });
    assert.equal(box[SID][0].messageId, 'queue_9');
    assert.equal(box[SID][0].items[0].id, 'queue_9');
    assert.deepEqual(withoutQueuedEntries(box, { [SID]: [{ id: 'queue_9' }] }), {});
    const after = rekeyOutboxEntry(base(), SID, MID, 'queue_9', { itemId: 'queue_9', afterRebuild: true });
    assert.equal(after[SID][0].items[0].afterRebuild, true);
  });

  test('交给了 steer：pending steer 落了盘（orphan）→ 对账时由它那段放回，账上这条不放第二遍；没落盘 → 账上这条放回', () => {
    const box = rekeyOutboxEntry(base(), SID, MID, 'steer_1_aaaaaa');
    const orphans = pendingSteerIds(JSON.stringify({ [SID]: [{ content: '运行中按的 Enter', attachments: [], msgId: 'steer_1_aaaaaa' }] }));
    assert.deepEqual(recoverOutbox(box, () => orphans).requeue, {});
    const back = recoverOutbox(box, () => new Set());
    assert.equal(back.requeue[SID][0].id, MID, '放回队列用的还是原来那条（同一个消息 id）');
    assert.deepEqual(back.requeued[SID], ['steer_1_aaaaaa'], '按账的 id 划掉（不是放回队列的条目 id）');
  });

  test('交给了适配器：主进程还记着这个 handoff id → 不放第二遍', () => {
    const box = rekeyOutboxEntry(base(), SID, MID, 'user_2_handof');
    assert.deepEqual(recoverOutbox(box, () => new Set(['user_2_handof'])).requeue, {});
  });

  test('pendingSteerIds：读不了 / 不是那个形状就当没有', () => {
    assert.equal(pendingSteerIds('not json').size, 0);
    assert.equal(pendingSteerIds(null).size, 0);
    assert.deepEqual([...pendingSteerIds(JSON.stringify({ a: [{ msgId: 'steer_x' }, { content: 'no id' }] }))], ['steer_x']);
  });
});

describe('App 接线（读源码）：忙时 Enter 在第一个 await 之前记账', () => {
  const APP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  const steer = APP.slice(APP.indexOf('const handleSteerMessage = useCallback('));
  const body = steer.slice(0, steer.indexOf('\n  }, ['));
  test('steerWithLedger 在 focusSession / busyEnterFor 之前；判定那几段原样', () => {
    const ledger = body.indexOf('if (composerId && !ledgered && steerSid) return steerWithLedger(composerId, steerSid, text, pastes, () => handleSteerMessageRef.current?.(text, pastes, paneSid, ctl, composerId));');
    assert.ok(ledger > 0);
    assert.ok(ledger < body.indexOf('await focusSession(steerSid)'));
    assert.ok(ledger < body.indexOf('await busyEnterFor(sessionId, steerEngine)'));
    const w = APP.slice(APP.indexOf('const steerWithLedger = async ('));
    const fn = w.slice(0, w.indexOf('\n  };'));
    assert.ok(fn.indexOf('updateOutbox((box) => withOutboxEntry(box, sid, directOutboxEntry(composerId, {') < fn.indexOf('await run();'), '先记账再走判定');
    assert.match(fn, /content: text\.trim\(\), attachments: \[\.\.\.attachedFor\(sid\)\], \.\.\.\(pastes\?\.length \? \{ pastes \} : \{\}\)/);
    assert.match(fn, /if \(l && !l\.queued\) updateOutbox\(\(box\) => withoutOutboxEntry\(box, l\.sid, l\.key\)\);/);
  });
  test('交给谁，账就记在谁的 id 下', () => {
    assert.match(body, /if \(composerId\) steerLedgerMove\(composerId, parkedId, \{ queueCard: true, afterRebuild: true \}\);/);
    assert.match(body, /if \(composerId\) steerLedgerMove\(composerId, queuedId, \{ queueCard: true \}\);/);
    assert.match(body, /if \(composerId\) steerLedgerMove\(composerId, handoffId\);/);
    assert.match(body, /const steerId = ctl \? controlMessageId\('steer', undefined, ctl\.origin\) : composerId\?\.replace\(\/\^user_\/, 'steer_'\);\s*if \(composerId && steerId\) steerLedgerMove\(composerId, steerId\);/);
  });
  test('handleSendMessage 转成 steer 时把输入框的 id 交过去；submitFromComposer 不抢着划', () => {
    assert.match(APP, /if \(composerId && sid && !text\.trim\(\)\.startsWith\('\/'\) && busyBySession\[sid\] === 'turn'\) noteSteerSubmit\(sid, composerId\);/);
    assert.match(APP, /if \(durable && !steerLedgerRef\.current\.has\(messageId\) && !composerQueuedRef\.current\.delete\(messageId\)\)/);
  });
  test('对账时把落盘的 pending steer、主进程记着的 handoff 算作已交出去', () => {
    assert.match(APP, /orphanSteerIdsRef\.current = pendingSteerIds\(uiGet\(PENDING_STEERS_KEY\)\);/);
    assert.match(APP, /for \(const ids of Object\.values\(onDisk\)\) if \(ids\) for \(const id of handedOver\) ids\.add\(id\);/);
  });
});

describe('第 10 轮审查：拒为忙 / 「这一轮已结束、作为新消息发」', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', ...p), 'utf8');
  const APP = read('App.tsx');
  const ACP = read('hooks', 'useAcp.ts');
  test('直接发被主进程拒为忙（守卫在落盘之前）：两处都交还调用方（可见、落盘的队列），不再只留内存里的气泡', () => {
    const send = ACP.slice(ACP.indexOf('const sendMessage = useCallback('), ACP.indexOf('const sendQueuedMessage = useCallback('));
    assert.match(send, /send after it finishes\.'\)\);\s*if \(handBack\('busy'\)\) return;/);
    assert.match(send, /if \(handBack\('busy'\)\) \{ removeStreaming\(sid\); return; \}\s*noteError\(sid, t\('⏳ The previous turn is still wrapping up/);
  });
  test('作为新消息发：用输入框那条的 id 发、账换回这个 id；sendNowOrNext 排队时卡片也用它', () => {
    assert.match(APP, /const noteSendNow = \(\) => \{ if \(composerId\) \{ steerLedgerMove\(composerId, composerId\); noteSendNowId\(sessionId, composerId\); \} \};/);
    assert.equal(APP.split('noteSendNow();\n').length - 1, 2);
    const fn = APP.slice(APP.indexOf('const sendNowOrNext = useCallback('));
    const body = fn.slice(0, fn.indexOf('\n  }, ['));
    assert.match(body, /const composerMid = ctl \? undefined : takeSendNowId\(sessionId\);/);
    assert.match(body, /const sendId = messageId \|\| composerMid;\s*await sendQueuedMessage\(sessionId, content, attachments, display \|\| sendId \? \{ \.\.\.display, \.\.\.\(sendId \? \{ messageId: sendId \} : \{\}\) \} : undefined\);/);
    assert.match(body, /if \(composerMid\) steerLedgerMove\(composerMid, id, \{ queueCard: true \}\);/);
  });
});

describe('第 12 轮审查：忙时 Enter → 作为新消息发 → sendNowOrNext 排队（卡片 id 就是输入框那条的 id）', () => {
  const SID = 's_1';
  const MID = 'user_3_cccccc';
  /** 按 App 的顺序走：按下记账 → steer 时换记在 steer id 下 → noteSendNow 换回 MID → sendNowOrNext 排队（交给卡片，id 不变） */
  const ledgerAtCard = (cardHandoff: boolean): Outbox => {
    let box = withOutboxEntry({}, SID, directOutboxEntry(MID, { content: '运行中按的 Enter', attachments: [], createdAt: 1 }, 1));
    box = rekeyOutboxEntry(box, SID, MID, 'steer_3_cccccc');
    box = rekeyOutboxEntry(box, SID, 'steer_3_cccccc', MID);
    if (cardHandoff) box = rekeyOutboxEntry(box, SID, MID, MID, { itemId: MID });
    return box;
  };
  test('卡片落盘 → 账划掉；之后在卡片上取消（退回输入框）→ 刷新：不再放回、不再自动发', () => {
    const atCard = ledgerAtCard(true);
    assert.equal(atCard[SID][0].awaitCard, true, 'id 不变也标了「等卡片」');
    const persisted = withoutQueuedEntries(atCard, { [SID]: [{ id: MID }] });
    assert.deepEqual(persisted, {}, '卡片落盘之后账划掉了');
    /* 用户取消了那张卡片：队列里没有它了；刷新后对账 —— 账上什么都没有，不会被放回队列自动发 */
    assert.deepEqual(recoverOutbox(persisted, () => new Set()).requeue, {});
  });
  test('（修之前的样子：id 不变就不交接 → 卡片落盘后账划不掉 → 取消后刷新又被放回队列）', () => {
    const stale = withoutQueuedEntries(ledgerAtCard(false), { [SID]: [{ id: MID }] });
    assert.equal(Object.values(stale).flat().length, 1);
    assert.equal(recoverOutbox(stale, () => new Set()).requeue[SID][0].id, MID);
  });
  test('App：交给排队卡片时 id 不变也交接（标 awaitCard）；sendNowOrNext 排队用的就是这条路', () => {
    const APP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
    const fn = APP.slice(APP.indexOf('const steerLedgerMove = ('), APP.indexOf('const steerWithLedger = async ('));
    assert.match(fn, /if \(to && \(to !== l\.key \|\| card\)\) \{ const from = l\.key; updateOutbox\(\(box\) => rekeyOutboxEntry\(box, l\.sid, from, to, card \? \{ itemId: to, afterRebuild: card\.afterRebuild \} : undefined\)\); l\.key = to; \}/);
    assert.match(APP, /if \(composerMid\) steerLedgerMove\(composerMid, id, \{ queueCard: true \}\);/);
  });
});
