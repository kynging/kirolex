import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ResendLedger, decideResendGate, resendLogLine } from '../src/main/resendLedger.ts';
import { planTranscriptRewrite } from '../src/main/transcriptRewrite.ts';
import { InFlightPrompts, decidePromptDedupe, messageIdStatus } from '../src/main/promptDedupe.ts';
import { planRetry } from '../src/main/promptRetry.ts';
import { decideTurnRecovery, findRecoveryTarget, rerunTargetIndex, recoveryClaimOutcome, type TurnPeek } from '../src/renderer/turnRecovery.ts';
import { appendAgentText } from '../src/renderer/liveReply.ts';
import { mergeAssistantFinalIntoTurn } from '../src/renderer/assistantFinal.ts';

/**
 * 远程会话 SSH 断开后自动重发：**两条重发路径并发**，问题从记录里消失、回复覆盖上一轮的回答。
 *
 * 实测（会话 s_1796268512263_7yy5ng，2026-12-04 06:12–06:15 UTC，远程 kiro）：发「现在cloudtrail还有个federated user…」
 * 时 SSH 复用连接超时（ssh exit 255），这一轮 0 工具、无产出。渲染层断线重连后 recoverInterruptedTurn → rerunFromMessage
 * （截 transcript + 新 id）发了一次；主进程 promptRetry 对同一轮也自动重发。之后 transcript 里两条用户消息都没了，
 * 上一轮「这个包含command id吗」的回复 msg_1796363470401 的正文变成了新问题的回答（replyTo 也改了）。
 *
 * 守的是：同一轮只许一条重发路径（主进程账本判）、自动重发沿用原 id、流式回复不并进上一轮完整收尾的回复、
 * rewriteTranscript 不改盘上完整回复的正文也不丢盘上更新的消息。
 */

const SID = 's_1796268512263_7yy5ng';
const PREV_Q = 'user_1796363463714_d7rx2c';
const PREV_A = 'msg_1796363470401';
const PREV_A_TEXT = '你给我的那份 CSV 里有 command id 这一列，每行都有。';
const Q = 'user_1796364775308_r25mmv';
const Q_TEXT = '现在cloudtrail还有个federated user在访问，这个是怎么进来的';
const SSH_ERR = 'SSH connection closed (ssh exit 255): lost the connection to the remote. KiroLex reconnects; the turn is resent automatically only if it had produced nothing yet.';

type Disk = { id: string; role: 'user' | 'assistant'; content: string; ts: number; replyTo?: string; replyComplete?: true };
type UiMsg = { id: string; role: 'user' | 'assistant'; content: string; timestamp: number; replyTo?: string; replyComplete?: true };

describe('主进程重发账本（resendLedger）', () => {
  test('主进程还在处理这一条 → 渲染层自动恢复判 main-owned，不放行', () => {
    const g = decideResendGate({ origin: 'renderer-recover', mainInFlight: true, claim: null, status: 'unanswered' });
    assert.equal(g.verdict, 'main-owned');
  });

  test('主进程不在处理、盘上还没开始做 → 放行，并且沿用原 id（sameId）', () => {
    assert.deepEqual(decideResendGate({ origin: 'renderer-recover', mainInFlight: false, claim: null, status: 'unanswered' }), { verdict: 'granted', sameId: true });
    assert.deepEqual(decideResendGate({ origin: 'renderer-recover', mainInFlight: false, claim: null, status: 'absent' }), { verdict: 'granted', sameId: true });
  });

  test('已经开始做过（出过字 / 跑过工具）→ 不自动重发（不换 id、不截记录，交给用户点重跑）', () => {
    assert.deepEqual(decideResendGate({ origin: 'renderer-recover', mainInFlight: false, claim: null, status: 'started' }), { verdict: 'started', sameId: false });
    /* 用户自己点的重跑照样放行 */
    assert.equal(decideResendGate({ origin: 'user-rerun', mainInFlight: false, claim: null, status: 'started' }).verdict, 'granted');
  });

  test('盘上已经答过 → answered；渲染层另一条路登记着 → held', () => {
    assert.equal(decideResendGate({ origin: 'renderer-recover', mainInFlight: false, claim: null, status: 'answered' }).verdict, 'answered');
    const claim = { origin: 'renderer-recover' as const, at: 0 };
    assert.equal(decideResendGate({ origin: 'renderer-recover', mainInFlight: false, claim, status: 'unanswered' }).verdict, 'held');
  });

  test('反之亦然：这一条被换成新 id 重发了（用户重跑）→ 主进程的自动重发让位；沿用原 id 的那次不挡主进程（同一条链）', () => {
    assert.equal(decideResendGate({ origin: 'main-retry', mainInFlight: true, claim: { origin: 'user-rerun', newId: 'user_new', at: 0 }, status: 'unanswered', superseded: true }).verdict, 'held');
    assert.equal(decideResendGate({ origin: 'main-retry', mainInFlight: true, claim: { origin: 'user-rerun', newId: Q, at: 0 }, status: 'unanswered', superseded: false }).verdict, 'granted');
    assert.equal(decideResendGate({ origin: 'main-retry', mainInFlight: true, claim: { origin: 'renderer-recover', newId: Q, at: 0 }, status: 'unanswered' }).verdict, 'granted');
    assert.equal(decideResendGate({ origin: 'main-retry', mainInFlight: true, claim: null, status: 'unanswered' }).verdict, 'granted');
  });

  test('用户重跑永远放行；换了新 id 记下「被取代」，放开登记后仍在（主进程的重发可能晚到）', () => {
    let now = 1000;
    const ledger = new ResendLedger({ now: () => now, ttlMs: 60_000 });
    assert.equal(decideResendGate({ origin: 'user-rerun', mainInFlight: true, claim: null, status: 'unanswered' }).verdict, 'granted');
    ledger.set(SID, Q, 'user-rerun', 'user_new');
    assert.equal(ledger.get(SID, Q)?.origin, 'user-rerun');
    ledger.release(SID, Q, 'user-rerun');
    assert.equal(ledger.get(SID, Q), null);
    assert.equal(ledger.supersededBy(SID, Q), 'user_new');
    now += 61_000;
    assert.equal(ledger.supersededBy(SID, Q), null, '过了 TTL 作废');
  });

  test('沿用原 id 的不算被取代；只放自己那份登记', () => {
    const ledger = new ResendLedger();
    ledger.set(SID, Q, 'renderer-recover', Q);
    assert.equal(ledger.supersededBy(SID, Q), null);
    ledger.release(SID, Q, 'user-rerun');
    assert.equal(ledger.get(SID, Q)?.origin, 'renderer-recover', '别的发起方放不掉这份');
  });

  test('登记过时自动作废 —— 渲染层重载没来得及放开不会永远挡住', () => {
    let now = 0;
    const ledger = new ResendLedger({ now: () => now, ttlMs: 1000 });
    ledger.set(SID, Q, 'renderer-recover');
    now = 1001;
    assert.equal(ledger.get(SID, Q), null);
  });

  test('重发日志一行带发起方、原 id、新 id', () => {
    assert.equal(resendLogLine('main-retry', SID, Q, Q, 'attempt=1'), `[resend] origin=main-retry sessionId=${SID} from=${Q} to=${Q} attempt=1`);
    assert.match(resendLogLine('user-rerun', SID, Q, 'user_new'), /origin=user-rerun .*from=user_1796364775308_r25mmv to=user_new/);
  });
});

describe('渲染层恢复：主进程重试进行中 → adopt / stand-down，不 rerun', () => {
  const base = { busyReason: null, streaming: false, cancelled: false, attempts: 0, maxAttempts: 10 };
  test('主进程在自动重发（还没开跑）→ stand-down', () => {
    const d = decideTurnRecovery({ ...base, peek: { live: false, messageId: null, text: '', startedAt: null }, resendGate: 'main-owned' });
    assert.deepEqual(d, { action: 'stand-down', reason: 'main-retry in progress' });
  });
  test('主进程重发的那一轮已经在跑 → adopt（接管显示，不重发）', () => {
    const peek: TurnPeek = { live: true, messageId: 'a_1', text: '正在查', startedAt: 1 };
    assert.equal(decideTurnRecovery({ ...base, peek, resendGate: 'main-owned' }).action, 'adopt');
  });
  test('已调用工具、还没有回复正文时断线：不发送、不截断、不生成新 id', () => {
    const disk: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: PREV_A, role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true },
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
    ];
    const before = JSON.stringify(disk);
    /* 主进程在这一轮第一次调工具时记下 started（noteTurnStarted → startedMessageIds），然后 SSH 断开、主进程这一轮收场 */
    const started = new Set([Q]);
    const status = messageIdStatus(disk, Q, started);
    assert.equal(status, 'started');
    /* 主进程自己的自动重发也不会发（跑过工具） */
    assert.equal(planRetry({ error: SSH_ERR, attempt: 0, producedText: false, toolsRan: 1, remote: true }).retry, false);
    /* 渲染层断线重连后的恢复：问账本 → started → stand-down，不 rerun */
    const ui: UiMsg[] = disk.map((m) => ({ id: m.id, role: m.role, content: m.content, timestamp: m.ts }));
    const found = findRecoveryTarget(ui, { interrupted: true });
    assert.equal(found.kind, 'unanswered');
    const gate = decideResendGate({ origin: 'renderer-recover', mainInFlight: false, claim: null, status });
    assert.equal(gate.verdict, 'started');
    const d = decideTurnRecovery({ ...base, peek: { live: false, messageId: null, text: '', startedAt: null }, resendGate: gate.verdict });
    assert.deepEqual(d, { action: 'stand-down', reason: 'already started' });
    /* 没有发送就没有截断、没有新 id：记录原样，账本里也没有「被取代」 */
    assert.equal(JSON.stringify(disk), before);
    assert.equal(new ResendLedger().supersededBy(SID, Q), null);
  });

  test('账本问不到（IPC 没有 / 抛错）：不当成放行 —— 暂停等账本；只有明确放行且能沿用原 id 才发', () => {
    assert.equal(recoveryClaimOutcome(null), 'wait-ledger');
    assert.equal(recoveryClaimOutcome(undefined), 'wait-ledger');
    assert.equal(recoveryClaimOutcome({ verdict: 'granted', sameId: true }), 'same-id');
    assert.equal(recoveryClaimOutcome({ verdict: 'granted', sameId: false }), 'refused', '放行但不能沿用原 id：也不换 id 重跑');
    for (const v of ['main-owned', 'held', 'answered', 'started']) assert.equal(recoveryClaimOutcome({ verdict: v, sameId: true }), 'refused', v);
  });

  test('接线：账本问不到时不重发、不截断、不生成新 id（恢复只剩沿用原 id 那一条发送路径）', () => {
    const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
    const rec = ACP.slice(ACP.indexOf('const recoverInterruptedTurn = '), ACP.indexOf('const claimRecoveryResend = '));
    /* 决策这一步：问不到账本 → 暂停并盯着，不往下走 */
    assert.match(rec, /const ledgerUnknown = !gate && decision\.action === 'resend';/);
    assert.match(rec, /if \(ledgerUnknown\) \{ watchMainResend\(sid, target\.id, opts\); return; \}/);
    /* 发送只剩 sameId 那一条（不截记录、不换 id）；不再有不带 sameId 的自动重发 */
    const sends = rec.match(/rerunFromMessageRef\.current\?\.\(target\.id, resendText, \{[^}]*\}, sid\)/g) || [];
    assert.deepEqual(sends, ['rerunFromMessageRef.current?.(target.id, resendText, { carryMark: true, sameId: true }, sid)']);
    const claim = ACP.slice(ACP.indexOf('const claimRecoveryResend = '), ACP.indexOf('const watchMainResend = '));
    assert.match(claim, /const outcome = recoveryClaimOutcome\(claim\);/);
    assert.match(claim, /if \(outcome === 'same-id'\) return 'same-id';/);
    assert.match(claim, /if \(outcome === 'wait-ledger' \|\| claim\?\.verdict === 'main-owned'\) watchMainResend\(sid, messageId, opts\);/);
    const watch = ACP.slice(ACP.indexOf('const watchMainResend = '), ACP.indexOf('const rerunFromMessageRef = useRef'));
    assert.match(watch, /if \(!gate \|\| gate\.verdict === 'main-owned'\) continue;/);
    /* sendMessage 里断线重连后的那次重发：也要明确放行，问不到账本就标「没发出去」 */
    const inline = ACP.slice(ACP.indexOf("setSessionActivity(sid, t('Reconnecting to chat…'));"), ACP.indexOf("setSessionActivity(sid, t('Reconnected, resending…'));"));
    assert.match(inline, /if \(!gate\) \{ markUnsent\(sid!, userMessageId\); return; \}/);
    assert.match(inline, /if \(gate\.verdict !== 'granted'\) return;/);
  });

  test('接线：恢复判到 started 就标成被打断（给「重跑」），不往 rerunFromMessage 走', () => {
    const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
    const rec = ACP.slice(ACP.indexOf('const recoverInterruptedTurn = '), ACP.indexOf('const watchMainResend = '));
    assert.match(rec, /if \(gate\?\.verdict === 'started'\) markTurnInterrupted\(sid\);\n\s+return;/);
    assert.match(rec, /if \(claim\?\.verdict === 'started'\) markTurnInterrupted\(sid\);\n\s+return 'refused';/);
  });

  test('另一条路在重发 / 已经答过 → stand-down；问不到账本 = 原来的行为（resend）', () => {
    const peek = { live: false, messageId: null, text: '', startedAt: null };
    assert.equal(decideTurnRecovery({ ...base, peek, resendGate: 'held' }).action, 'stand-down');
    assert.equal(decideTurnRecovery({ ...base, peek, resendGate: 'answered' }).action, 'stand-down');
    assert.equal(decideTurnRecovery({ ...base, peek, resendGate: null }).action, 'resend');
    assert.equal(decideTurnRecovery({ ...base, peek, resendGate: 'granted' }).action, 'resend');
  });
});

describe('自动恢复严格按领取账本时的原 id 找重跑目标（rerunTargetIndex）', () => {
  const list = [
    { id: PREV_Q, role: 'user', content: '这个包含command id吗' },
    { id: PREV_A, role: 'assistant', content: PREV_A_TEXT },
    { id: Q, role: 'user', content: Q_TEXT },
  ];
  test('领取后缓存被重新对齐、缺了原问题：自动恢复找不到就让位，不退回到上一条问题', () => {
    const realigned = list.filter((m) => m.id !== Q);
    assert.equal(rerunTargetIndex(realigned, Q, { strict: true }), -1);
    assert.equal(rerunTargetIndex(list, Q, { strict: true }), 2);
  });
  test('自动恢复给的 id 落在 steer / KiroLex 提示上也不往回挪到别的 id', () => {
    const withSteer = [...list, { id: 'steer_1', role: 'user', content: '补一句', steer: 'consumed' as const }];
    assert.equal(rerunTargetIndex(withSteer, 'steer_1', { strict: true }), -1);
  });
  test('你手动点的重跑照旧：id 不在了退回最近一条基础问题，落在 steer 上回到这一轮的基础那条', () => {
    assert.equal(rerunTargetIndex(list.filter((m) => m.id !== Q), Q), 0);
    const withSteer = [...list, { id: 'steer_1', role: 'user', content: '补一句', steer: 'consumed' as const }];
    assert.equal(rerunTargetIndex(withSteer, 'steer_1'), 2);
  });
  test('接线：rerunFromMessage 对自动恢复（carryMark）用 strict', () => {
    const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
    const at = ACP.indexOf('const rerunFromMessage = useCallback(');
    const body = ACP.slice(at, at + 3000);
    assert.match(body, /const strict = !!override\?\.carryMark;/);
    assert.match(body, /rerunTargetIndex\(current, messageId, \{ strict \}\)/);
    assert.doesNotMatch(body, /for \(let i = current\.length - 1; i >= 0; i--\)/, '不再有就地的「退回最近一条」');
  });
});

describe('流式回复永远落在这一轮自己的助手消息上', () => {
  const prev: UiMsg[] = [
    { id: PREV_Q, role: 'user', content: '这个包含command id吗', timestamp: 1 },
    { id: PREV_A, role: 'assistant', content: PREV_A_TEXT, timestamp: 2, replyTo: PREV_Q, replyComplete: true },
  ];
  const fresh = (content: string): UiMsg => ({ id: 'msg_live', role: 'assistant', content, timestamp: 3 });

  test('列表最后一条是上一轮完整收尾的回复：chunk 新开一条，不接在它后面', () => {
    const next = appendAgentText(prev, '你说的 federated user', fresh);
    assert.equal(next.length, 3);
    assert.equal(next[1].content, PREV_A_TEXT);
    assert.equal(next[2].content, '你说的 federated user');
  });

  test('同 id、不同正文的权威正文再来一次：已经完整收尾的回答逐字不变', () => {
    const done: UiMsg[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'old', timestamp: 2, replyTo: PREV_Q, replyComplete: true },
    ];
    const merged = mergeAssistantFinalIntoTurn(done, 'a1', 'different new answer');
    assert.ok(merged);
    assert.equal(merged!.list, done, '列表原样返回');
    assert.equal(merged!.list[1].content, 'old');
    /* 分段：同一轮里已经完整收尾的那段也不碰 */
    const segs: UiMsg[] = [...done, { id: 'a2', role: 'assistant', content: '💭 想一想', timestamp: 3 }, { id: 'a3', role: 'assistant', content: '第二段', timestamp: 4 }];
    const m2 = mergeAssistantFinalIntoTurn(segs, 'a3', 'old第二段还有尾巴', undefined, [3]);
    assert.ok(m2);
    assert.equal(m2!.list[1].content, 'old');
  });

  test('接线：assistant-final 处理里，已经完整收尾的那条正文和标记都不动', () => {
    const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
    const at = ACP.indexOf('const removeAssistantFinal = window.kiroApi.onAssistantFinal');
    const body = ACP.slice(at, at + 3000);
    assert.ok(body.indexOf('if (list[idx].replyComplete) return list;') > body.indexOf('const { idx } = merged;'));
    assert.ok(body.indexOf('if (list[idx].replyComplete) return list;') < body.indexOf('next[idx] = { ...next[idx], ...marks };'));
  });

  test('还没收尾的这一轮照旧接着写', () => {
    const live = appendAgentText(prev, 'a', fresh);
    assert.equal(appendAgentText(live, 'b', fresh)[2].content, 'ab');
  });

  test('一轮结束的权威正文 id 对不上时，不认上一轮完整收尾的回复（返回 null，由调用方新开一条）', () => {
    assert.equal(mergeAssistantFinalIntoTurn(prev, 'a_main', 'federated 的回答'), null);
    const live = appendAgentText(prev, 'federated', fresh);
    const merged = mergeAssistantFinalIntoTurn(live, 'a_main', 'federated 的回答');
    assert.ok(merged);
    assert.equal(merged!.idx, 2);
    assert.equal(merged!.list[1].content, PREV_A_TEXT);
  });
});

describe('rewriteTranscript 的保护（planTranscriptRewrite）', () => {
  const disk: Disk[] = [
    { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
    { id: PREV_A, role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true },
  ];

  test('传入改了 content 的 replyComplete 助手消息 → 盘上内容不变', () => {
    const given: Disk[] = [disk[0], { ...disk[1], content: '被改写的内容', replyTo: Q }];
    const plan = planTranscriptRewrite(disk, given);
    assert.equal(plan.kept[1].content, PREV_A_TEXT);
    assert.equal(plan.kept[1].replyTo, PREV_Q);
    assert.deepEqual(plan.protectedComplete, [PREV_A]);
  });

  test('盘上比列表新的用户消息 / 回复（主进程刚 appendMessage 的）不丢', () => {
    const d2: Disk[] = [...disk,
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'a_main', role: 'assistant', content: 'federated 的回答', ts: 4, replyTo: Q, replyComplete: true }];
    const plan = planTranscriptRewrite(d2, disk);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A, Q, 'a_main']);
    assert.deepEqual(plan.keptNewer, [Q, 'a_main']);
    assert.deepEqual(plan.dropped, []);
  });

  test('实测那份错位的列表：上一轮回复被换了正文、新问题不在 → 上一轮原样、新问题和它的回复都在', () => {
    const d2: Disk[] = [...disk,
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'a_main', role: 'assistant', content: 'federated 的回答', ts: 4, replyTo: Q, replyComplete: true }];
    const given: Disk[] = [disk[0], { ...disk[1], content: 'federated 的回答', replyTo: Q }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => [m.id, m.content]), [[PREV_Q, disk[0].content], [PREV_A, PREV_A_TEXT], [Q, Q_TEXT], ['a_main', 'federated 的回答']]);
  });

  test('界面把这一轮的回复错挂在上一轮下面（界面自己的 id）：不写两遍，回复跟着它的问题', () => {
    const d2: Disk[] = [...disk,
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'a_main', role: 'assistant', content: 'federated 的回答', ts: 4, replyTo: Q, replyComplete: true }];
    const given: Disk[] = [...disk, { id: 'msg_live', role: 'assistant', content: 'federated 的回答', ts: 5 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A, Q, 'a_main']);
  });

  test('跨轮同样的正文：界面只知道上一轮（界面 id），盘上下一轮回答正文一样 → 两轮的回答都留着', () => {
    const d2: Disk[] = [
      { id: 'u1', role: 'user', content: '问一', ts: 1 },
      { id: 'a1', role: 'assistant', content: 'OK', ts: 2, replyTo: 'u1', replyComplete: true },
      { id: 'u2', role: 'user', content: '问二', ts: 3 },
      { id: 'a2', role: 'assistant', content: 'OK', ts: 4, replyTo: 'u2', replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui1', role: 'assistant', content: 'OK', ts: 2 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), ['u1', 'ui1', 'u2', 'a2']);
    assert.equal(messageIdStatus(plan.kept, 'u1'), 'answered');
    assert.equal(messageIdStatus(plan.kept, 'u2'), 'answered');
  });

  test('跨轮正文包含关系：上一轮回答是下一轮回答的一部分 → 上一轮回答不被当成错挂删掉', () => {
    const d2: Disk[] = [
      { id: 'u1', role: 'user', content: '问一', ts: 1 },
      { id: 'a1', role: 'assistant', content: 'OK', ts: 2, replyTo: 'u1', replyComplete: true },
      { id: 'u2', role: 'user', content: '问二', ts: 3 },
      { id: 'a2', role: 'assistant', content: 'OK，另外还有一点', ts: 4, replyTo: 'u2', replyComplete: true }];
    /* 界面那条没有标记、也没有完整收尾标记 */
    const given: Disk[] = [d2[0], { id: 'ui1', role: 'assistant', content: 'OK', ts: 2 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), ['u1', 'ui1', 'u2', 'a2']);
    /* 界面那条已经完整收尾 / replyTo 指着自己那一轮：同样不动 */
    const given2: Disk[] = [d2[0], { id: 'ui1', role: 'assistant', content: 'OK', ts: 2, replyTo: 'u1' }];
    assert.deepEqual(planTranscriptRewrite(d2, given2).kept.map((m) => m.id), ['u1', 'ui1', 'u2', 'a2']);
    /* 盘上上一轮没有回复时也不删（宁可多一条，不丢回答） */
    const d3: Disk[] = [d2[0], d2[2], d2[3]];
    assert.deepEqual(planTranscriptRewrite(d3, given).kept.map((m) => m.id), ['u1', 'ui1', 'u2', 'a2']);
  });

  test('界面上同一轮的回复用的是自己的 id（kiro 流式常见）：盘上那份不另接，不重复', () => {
    const d2: Disk[] = [...disk,
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'a_main', role: 'assistant', content: 'federated 的回答', ts: 4, replyTo: Q, replyComplete: true }];
    const given: Disk[] = [...disk, { id: Q, role: 'user', content: Q_TEXT, ts: 3 }, { id: 'msg_live', role: 'assistant', content: 'federated 的回答', ts: 5 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A, Q, 'msg_live']);
  });

  test('两边助手 id 不同、界面漏收了尾巴（只有前半截）：保留盘上完整回答和完成标记，不被半截顶掉', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: '第一段。第二段（结尾）。', ts: 2, replyTo: PREV_Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a', role: 'assistant', content: '第一段。', ts: 2 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, 'disk-a']);
    assert.equal(plan.kept[1].content, '第一段。第二段（结尾）。');
    assert.equal(plan.kept[1].replyComplete, true);
    assert.equal(plan.kept[1].replyTo, PREV_Q);
    assert.deepEqual(plan.restoredReplies, ['disk-a']);
    assert.deepEqual(plan.dropped, []);
  });

  test('两边 id 不同、界面正文完整但没带标记：写界面那条，回复归属和完成标记跟过去；之后的流式文字不接到这条旧回答上', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a', role: 'assistant', content: PREV_A_TEXT, ts: 2 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, 'ui-a']);
    assert.equal(plan.kept[1].replyTo, PREV_Q);
    assert.equal(plan.kept[1].replyComplete, true);
    assert.equal(messageIdStatus(plan.kept, PREV_Q), 'answered', '这一问还算答过了');
    /* 重写后读回来的列表再收到下一轮的流式文字：新开一条，旧回答逐字不变 */
    const ui: UiMsg[] = plan.kept.map((m) => ({ id: m.id, role: m.role, content: m.content, timestamp: m.ts, ...(m.replyTo ? { replyTo: m.replyTo } : {}), ...(m.replyComplete ? { replyComplete: true as const } : {}) }));
    const next = appendAgentText(ui, '新一轮的回答', (content) => ({ id: 'msg_new', role: 'assistant' as const, content, timestamp: 3 }));
    assert.equal(next.length, 3);
    assert.equal(next[1].content, PREV_A_TEXT);
    assert.equal(next[2].content, '新一轮的回答');
  });

  test('列表漏掉了中间那条问题、却有它的回答（不传 cutAt）：问题按盘上顺序补回，不被删掉', () => {
    const d2: Disk[] = [...disk,
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'a_main', role: 'assistant', content: 'federated 的回答', ts: 4, replyTo: Q, replyComplete: true }];
    const given: Disk[] = [disk[0], disk[1], d2[3]];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A, Q, 'a_main']);
    assert.deepEqual(plan.dropped, []);
    assert.deepEqual(plan.restoredUsers, [Q]);
    assert.equal(messageIdStatus(plan.kept, Q), 'answered');
  });

  test('列表漏掉的问题在截断点及之后：不补（编辑重跑就是要去掉它）', () => {
    const d2: Disk[] = [...disk, { id: Q, role: 'user', content: Q_TEXT, ts: 3 }];
    const plan = planTranscriptRewrite(d2, disk, { cutAt: Q });
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A]);
    assert.deepEqual(plan.restoredUsers, []);
  });

  test('界面那条已经带 replyTo、只是没有完成标记：照样补上完成标记，之后的流式文字不接到旧回答上', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a', role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q }];
    const plan = planTranscriptRewrite(d2, given);
    assert.equal(plan.kept[1].replyTo, PREV_Q);
    assert.equal(plan.kept[1].replyComplete, true);
    assert.equal(messageIdStatus(plan.kept, PREV_Q), 'answered');
    const ui: UiMsg[] = plan.kept.map((m) => ({ id: m.id, role: m.role, content: m.content, timestamp: m.ts, ...(m.replyComplete ? { replyComplete: true as const } : {}) }));
    const next = appendAgentText(ui, '新一轮', (content) => ({ id: 'msg_new', role: 'assistant' as const, content, timestamp: 3 }));
    assert.equal(next[1].content, PREV_A_TEXT);
    assert.equal(next[2].content, '新一轮');
  });

  test('界面那条的 replyTo 指着别的问题：不给它补这一问的完成标记', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a', role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: 'user_other' }];
    const plan = planTranscriptRewrite(d2, given);
    assert.equal(plan.kept[1].replyTo, 'user_other');
    assert.equal(plan.kept[1].replyComplete, undefined);
  });

  test('界面那一轮被思考块切成几段（id 都和盘上不同）：每段补上归属，完成标记落在最后一段', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: '第一段。第二段。', ts: 2, replyTo: PREV_Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a1', role: 'assistant', content: '第一段。', ts: 2 }, { id: 'ui-a2', role: 'assistant', content: '第二段。', ts: 2 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => [m.id, m.replyTo, m.replyComplete]), [[PREV_Q, undefined, undefined], ['ui-a1', PREV_Q, undefined], ['ui-a2', PREV_Q, true]]);
    const ui: UiMsg[] = plan.kept.map((m) => ({ id: m.id, role: m.role, content: m.content, timestamp: m.ts, ...(m.replyComplete ? { replyComplete: true as const } : {}) }));
    const next = appendAgentText(ui, '新的', (content) => ({ id: 'msg_new', role: 'assistant' as const, content, timestamp: 3 }));
    assert.equal(next[2].content, '第二段。');
    assert.equal(next[3].content, '新的');
  });

  test('同样的半截出现在列表中段（后面还有别的轮）：也按轮对齐换回盘上完整的，顺序不变', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: '第一段。第二段（结尾）。', ts: 2, replyTo: PREV_Q, replyComplete: true },
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'disk-b', role: 'assistant', content: '回答二', ts: 4, replyTo: Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a', role: 'assistant', content: '第一段。', ts: 2 }, d2[2], { id: 'ui-b', role: 'assistant', content: '回答二', ts: 4 }];
    const plan = planTranscriptRewrite(d2, given);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, 'disk-a', Q, 'ui-b']);
  });

  test('编辑重跑时界面上一轮只有半截：截断点之前的完整回答照样留住；截断点之后的不动', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'disk-a', role: 'assistant', content: '第一段。第二段（结尾）。', ts: 2, replyTo: PREV_Q, replyComplete: true },
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'disk-b', role: 'assistant', content: '回答二', ts: 4, replyTo: Q, replyComplete: true }];
    const given: Disk[] = [d2[0], { id: 'ui-a', role: 'assistant', content: '第一段。', ts: 2 }];
    const plan = planTranscriptRewrite(d2, given, { cutAt: Q });
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, 'disk-a']);
    assert.deepEqual(plan.dropped, [Q, 'disk-b']);
  });

  test('用户主动的编辑重跑（cutAt）：截断点及之后的照旧丢掉', () => {
    const d2: Disk[] = [...disk,
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 },
      { id: 'a_main', role: 'assistant', content: 'federated 的回答', ts: 4, replyTo: Q, replyComplete: true }];
    const plan = planTranscriptRewrite(d2, disk, { cutAt: Q });
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A]);
    assert.deepEqual(plan.dropped, [Q, 'a_main']);
  });

  test('编辑重跑时，列表里上一轮回复是界面 id、盘上是主进程 id：不把盘上那份再接一遍', () => {
    const d2: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: 'a_disk', role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true },
      { id: Q, role: 'user', content: Q_TEXT, ts: 3 }];
    const given: Disk[] = [d2[0], { id: 'msg_ui', role: 'assistant', content: PREV_A_TEXT, ts: 2 }];
    const plan = planTranscriptRewrite(d2, given, { cutAt: Q });
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, 'msg_ui']);
  });

  test('并进列表里某条的事件行（steer 合并）不另接 —— 否则读回来并两次', () => {
    const d2: (Disk & { mergeIntoMessageId?: string })[] = [...disk, { id: 'steer_1', role: 'user', content: '补充一句', ts: 3, mergeIntoMessageId: PREV_Q }];
    const plan = planTranscriptRewrite(d2, disk);
    assert.deepEqual(plan.kept.map((m) => m.id), [PREV_Q, PREV_A]);
  });
});

/**
 * 端到端模拟（纯模块拼起来：主进程的去重 / 在途合并 / 重发判据 / 账本，渲染层的恢复判据 / 流式并入 / 整份重写）。
 * 远程会话一轮无产出时 SSH 断开 → 渲染层自动重连、要恢复这一轮，同时主进程的 catch 还在决定要不要自动重发。
 */
describe('模拟：远程会话一轮无产出时 SSH 断开 → 自动重连', () => {
  test('只发出一次重发；记录里那条问题恰好一条；回复 replyTo 指向它；上一轮回复逐字不变', async () => {
    const disk: Disk[] = [
      { id: PREV_Q, role: 'user', content: '这个包含command id吗', ts: 1 },
      { id: PREV_A, role: 'assistant', content: PREV_A_TEXT, ts: 2, replyTo: PREV_Q, replyComplete: true },
    ];
    const ledger = new ResendLedger();
    const inflight = new InFlightPrompts<{ stopReason: string }>();
    const sends: { id: string; attempt: number }[] = [];
    let rerunCalls = 0;
    let mainResends = 0;
    let rendererList: UiMsg[] = disk.map((m) => ({ id: m.id, role: m.role, content: m.content, timestamp: m.ts, ...(m.replyTo ? { replyTo: m.replyTo } : {}), ...(m.replyComplete ? { replyComplete: true as const } : {}) }));

    /* 主进程的 catch 要先去远端抄日志（实测 45 秒）才决定重发 —— 用一个闸门模拟这段时间 */
    let openCatch!: () => void;
    const catchDecided = new Promise<void>((r) => { openCatch = r; });
    let turnStarted!: () => void;
    const retryTurnRunning = new Promise<void>((r) => { turnStarted = r; });
    let finishTurn!: () => void;
    const retryTurnDone = new Promise<void>((r) => { finishTurn = r; });
    let live = false;

    const sendPromptOnce = async (mid: string, attempt: number): Promise<{ stopReason: string }> => {
      const dedupe = decidePromptDedupe({ explicitId: true, attempt, status: messageIdStatus(disk, mid) });
      if (dedupe.action === 'reject') throw new Error(`rejected ${dedupe.reason}`);
      if (attempt === 0 && dedupe.persist) disk.push({ id: mid, role: 'user', content: Q_TEXT, ts: 3 });
      sends.push({ id: mid, attempt });
      if (attempt === 0) {
        await catchDecided;
        const plan = planRetry({ error: SSH_ERR, attempt, producedText: false, toolsRan: 0, remote: true });
        assert.equal(plan.retry, true, 'SSH 断开、这一轮什么都没出：主进程该自动重发');
        const gate = decideResendGate({ origin: 'main-retry', mainInFlight: true, claim: ledger.get(SID, mid), status: 'unanswered', superseded: !!ledger.supersededBy(SID, mid) });
        assert.equal(gate.verdict, 'granted');
        assert.equal(ledger.supersededBy(SID, mid), null);
        mainResends++;
        return sendPromptOnce(mid, attempt + 1);   // 沿用原 id：不落盘、不截记录
      }
      live = true;
      turnStarted();
      await retryTurnDone;
      live = false;
      disk.push({ id: 'a_main', role: 'assistant', content: 'federated user 是从 SSO 进来的。', ts: 4, replyTo: mid, replyComplete: true });
      return { stopReason: 'end_turn' };
    };
    const acpPrompt = (mid: string) => inflight.run(SID, mid, () => sendPromptOnce(mid, 0));

    /* 渲染层：用户发出这条（乐观插入），主进程落盘 */
    rendererList = [...rendererList, { id: Q, role: 'user', content: Q_TEXT, timestamp: 3 }];
    const original = acpPrompt(Q);

    /* 断线 → 自动重连上了 → 渲染层恢复这一轮：先问主进程的账本 */
    const recover = (): 'adopt' | 'stand-down' | 'resend' => {
      const found = findRecoveryTarget(rendererList, { interrupted: true });
      assert.equal(found.kind, 'unanswered');
      const target = rendererList[(found as any).base];
      const peek: TurnPeek = { live, messageId: live ? 'a_main' : null, text: '', startedAt: live ? 4 : null };
      const gate = decideResendGate({ origin: 'renderer-recover', mainInFlight: inflight.has(SID, target.id), claim: ledger.get(SID, target.id), status: messageIdStatus(disk, target.id) });
      const decision = decideTurnRecovery({ peek, busyReason: null, streaming: false, cancelled: false, attempts: 0, maxAttempts: 10, resendGate: gate.verdict });
      if (decision.action === 'resend') {
        rerunCalls++;
      }
      return decision.action as any;
    };
    assert.equal(recover(), 'stand-down', '主进程还在决定 / 会自动重发：渲染层不 rerun');

    openCatch();
    await retryTurnRunning;
    /* 主进程重发的那一轮开跑了：渲染层（盯着的那段）接管显示，不重发 */
    assert.equal(recover(), 'adopt');

    /* 流式回复：渲染层这一刻的列表最坏情况下没有这一轮的问题（实测那份），chunk 也不许并进上一轮的回复 */
    const worst = rendererList.filter((m) => m.id !== Q);
    const streamed = appendAgentText(worst, 'federated user 是从 SSO 进来的。', (content) => ({ id: 'msg_live', role: 'assistant' as const, content, timestamp: 5 }));
    assert.equal(streamed.find((m) => m.id === PREV_A)!.content, PREV_A_TEXT);

    finishTurn();
    const res = await original;
    assert.equal(res.stopReason, 'end_turn');

    /* 收场之后再问：盘上已经答过 → 不重发 */
    const after = decideResendGate({ origin: 'renderer-recover', mainInFlight: inflight.has(SID, Q), claim: ledger.get(SID, Q), status: messageIdStatus(disk, Q) });
    assert.equal(after.verdict, 'answered');

    /* 之后某次整份重写拿的是那份错位的列表（上一轮回复被换了正文）：盘上记录照样完整 */
    const badList: Disk[] = [disk[0], { ...disk[1], content: 'federated user 是从 SSO 进来的。', replyTo: Q }];
    const plan = planTranscriptRewrite(disk, badList);
    const finalDisk = plan.kept;

    assert.equal(rerunCalls, 0, '渲染层没有 rerun');
    assert.equal(mainResends, 1, '只发出一次重发（主进程那一次）');
    assert.deepEqual(sends, [{ id: Q, attempt: 0 }, { id: Q, attempt: 1 }], '重发沿用原 id');
    assert.equal(finalDisk.filter((m) => m.role === 'user' && m.content === Q_TEXT).length, 1, '那条问题恰好一条');
    assert.equal(finalDisk.filter((m) => m.id === Q).length, 1);
    const reply = finalDisk.find((m) => m.role === 'assistant' && m.replyComplete && m.replyTo === Q);
    assert.ok(reply, '回复挂在这条问题下面');
    assert.ok(finalDisk.indexOf(reply!) > finalDisk.findIndex((m) => m.id === Q), '回复在问题后面');
    const prevReply = finalDisk.find((m) => m.id === PREV_A)!;
    assert.equal(prevReply.content, PREV_A_TEXT, '上一轮回复逐字不变');
    assert.equal(prevReply.replyTo, PREV_Q);
  });
});

/**
 * 手动重跑和主进程自动重发的交错：主进程 SSH 失败后还在诊断 / 退避（这时不算一轮，Stop 停不到它），用户点了重跑。
 * 渲染层在取消 / 截记录 / 发送之前先让主进程同步记下「原来那条被新 id 取代」；主进程每次真正交出去之前都问一次账本。
 */
describe('交错：手动重跑发生在主进程诊断 / 退避阶段', () => {
  type Ev = string;
  const mainRetry = (ledger: ResendLedger, mid: string, phases: Promise<void>[], log: Ev[], liveRef: { live: string | null }) => (async () => {
    /* 退避前那一问 */
    if (ledger.supersededBy(SID, mid)) { log.push('main:yield@before-sleep'); return 'yielded'; }
    await phases[0];                 // 诊断 + 退避
    if (ledger.supersededBy(SID, mid)) { log.push('main:yield@after-sleep'); return 'yielded'; }
    await phases[1];                 // 重发那一次里的准备（等切换 / 读快照 / 记忆）
    /* 交出去之前最后一问，紧接着 busy = true（之间没有 await） */
    if (ledger.supersededBy(SID, mid)) { log.push('main:yield@before-busy'); return 'yielded'; }
    liveRef.live = mid;
    log.push(`main:send ${mid}`);
    return 'sent';
  })();
  const userRerun = async (ledger: ResendLedger, mid: string, log: Ev[], liveRef: { live: string | null }) => {
    const newId = 'user_rerun_new';
    /* acp:resend-note：同步记账，返回原来那条是否正在跑 */
    ledger.set(SID, mid, 'user-rerun', newId);
    log.push('ui:note');
    const liveTurn = liveRef.live === mid;
    if (liveTurn) { liveRef.live = null; log.push(`ui:cancel ${mid}`); }
    log.push('ui:rewrite(cut)');
    log.push(`ui:send ${newId}`);
  };
  const gates = () => { const r: (() => void)[] = []; const p = [0, 1].map(() => new Promise<void>((res) => r.push(res))); return { p, open: (i: number) => r[i]() }; };

  test('重跑落在诊断 / 退避期间：主进程醒来就让位，原 id 不再发', async () => {
    const ledger = new ResendLedger(); const log: Ev[] = []; const live = { live: null as string | null }; const g = gates();
    const m = mainRetry(ledger, Q, g.p, log, live);
    await userRerun(ledger, Q, log, live);
    g.open(0); g.open(1);
    assert.equal(await m, 'yielded');
    assert.deepEqual(log, ['ui:note', 'ui:rewrite(cut)', `ui:send user_rerun_new`, 'main:yield@after-sleep']);
    assert.ok(!log.includes(`main:send ${Q}`));
  });

  test('重跑落在主进程已经过了退避那一问、还在准备那次重发的时候：交出去之前那一问挡住', async () => {
    const ledger = new ResendLedger(); const log: Ev[] = []; const live = { live: null as string | null }; const g = gates();
    const m = mainRetry(ledger, Q, g.p, log, live);
    g.open(0);
    await new Promise((r) => setImmediate(r));   // 主进程过了退避后那一问，停在准备阶段
    await userRerun(ledger, Q, log, live);
    g.open(1);
    assert.equal(await m, 'yielded');
    assert.equal(log[log.length - 1], 'main:yield@before-busy');
    assert.ok(!log.includes(`main:send ${Q}`));
  });

  test('重跑落在主进程那一轮已经交出去之后：渲染层先停掉那一轮，再截记录、再发新的', async () => {
    const ledger = new ResendLedger(); const log: Ev[] = []; const live = { live: null as string | null }; const g = gates();
    const m = mainRetry(ledger, Q, g.p, log, live);
    g.open(0); g.open(1);
    assert.equal(await m, 'sent');
    await userRerun(ledger, Q, log, live);
    assert.deepEqual(log, [`main:send ${Q}`, 'ui:note', `ui:cancel ${Q}`, 'ui:rewrite(cut)', 'ui:send user_rerun_new']);
    assert.equal(live.live, null, '原来那一轮停掉了，不会继续回答');
  });
});

describe('接线（源码扫描）', () => {
  const read = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '..', p), 'utf8');
  const MAIN = read('src/main/index.ts');
  const ACP = read('src/renderer/hooks/useAcp.ts');
  const STORE = read('src/main/sessionStore.ts');
  const PRELOAD = read('src/main/preload.ts');

  test('主进程：自动重发真正交出去（busy = true）之前最后问一次账本，中间没有 await；resend-note 报告原来那条是否正在跑', () => {
    const at = MAIN.indexOf('**自动重发真正交出去之前最后问一次账本**');
    assert.ok(at > 0);
    const busy = MAIN.indexOf('entry.busy = true; // in-flight turn', at);
    const between = MAIN.slice(MAIN.indexOf('if (attempt > 0) {', at), busy);
    assert.match(between, /if \(attempt > 0\) \{\s+const yielded = mainRetryYield\(sessionId, userMessageId\);/);
    assert.doesNotMatch(between.replace(/\/\*[\s\S]*?\*\//g, ''), /\bawait\b/, '检查和 busy = true 之间不许有 await');
    const note = MAIN.slice(MAIN.indexOf("ipcMain.handle('acp:resend-note'"), MAIN.indexOf("ipcMain.handle('acp:resend-release'"));
    assert.ok(note.indexOf('resendLedger.set(sid, mid, o') < note.indexOf('return { ok: true, liveTurn };'), '先同步记账再返回');
    assert.match(note, /const liveTurn = !!live\?\.busy && !live\.priming && live\.currentUserMessageId === mid;/);
  });

  test('主进程：acp:resend-gate 按 promptsInFlight + 账本 + 盘上状态判；preload 暴露三个入口', () => {
    const at = MAIN.indexOf("ipcMain.handle('acp:resend-gate'");
    assert.ok(at > 0);
    const body = MAIN.slice(at, at + 1200);
    assert.match(body, /promptsInFlight\.has\(sid, mid\)/);
    assert.match(body, /resendLedger\.get\(sid, mid\)/);
    assert.match(body, /messageIdStatusOnDisk\(sid, mid\)/);
    for (const ch of ['acp:resend-gate', 'acp:resend-note', 'acp:resend-release']) assert.ok(PRELOAD.includes(`'${ch}'`), ch);
  });

  test('主进程自动重发前问账本（两条重发分支都问），并打一行 origin=main-retry', () => {
    assert.ok((MAIN.match(/mainRetryYield\(sessionId, userMessageId\)/g) || []).length >= 3);
    assert.match(MAIN, /resendLogLine\('main-retry', sessionId, userMessageId, userMessageId/);
  });

  test('渲染层恢复：决策前问账本、发之前登记、放行时按 sameId 沿用原 id、主进程在重发就盯着它收场', () => {
    const at = ACP.indexOf('const recoverInterruptedTurn = ');
    const body = ACP.slice(at, ACP.indexOf('const rerunFromMessageRef = useRef'));
    assert.match(body, /resendGate\?\.\(sid, target\.id, 'renderer-recover'\)/);
    assert.match(body, /resendGate: gate\?\.verdict/);
    assert.match(body, /watchMainResend\(sid, target\.id, opts\)/);
    assert.match(body, /const sameId = claim === 'same-id';/);
    assert.match(body, /if \(sameId\) await rerunFromMessageRef\.current\?\.\(target\.id, resendText, \{ carryMark: true, sameId: true \}, sid\);/);
    const claimAt = body.indexOf('await claimRecoveryResend(sid, target.id, opts)');
    assert.ok(claimAt > 0 && claimAt < body.indexOf('rerunFromMessageRef.current?.(target.id'), '登记在发之前');
    assert.match(body, /if \(!adopted && claim === 'refused'\) return;/);
    const helper = ACP.slice(ACP.indexOf('const claimRecoveryResend = '), ACP.indexOf('const watchMainResend = '));
    assert.match(helper, /resendGate\?\.\(sid, messageId, 'renderer-recover', \{ claim: true \}\)/);
    assert.match(helper, /const outcome = recoveryClaimOutcome\(claim\);/);
  });

  test('rerunFromMessage：在任何取消、截记录、发送之前先等主进程记下「被取代」；主进程正在跑原来那条就先停；截短带截断点 cutAt', () => {
    const at = ACP.indexOf('const rerunFromMessage = useCallback(');
    const body = ACP.slice(at, at + 12000);
    const note = body.indexOf('await window.kiroApi.resendNote?.(sid, target.id, origin, sentId)');
    const cancel = body.indexOf('await window.kiroApi.cancel(sid, modelForSession(sid), true);');
    const rewrite = body.indexOf('await window.kiroApi.rewriteTranscript(sid, storedRetained, { cutAt: target.id });');
    /* 发送包在 deliver 里（编辑重跑：被「正忙」拒收就进队列，见 rerunWait.ts） */
    const send = body.indexOf('await deliver((onBusy) => sendMessage(');
    assert.ok(note > 0 && cancel > note && rewrite > cancel && send > rewrite, `顺序：note ${note} < cancel ${cancel} < rewrite ${rewrite} < send ${send}`);
    assert.match(body, /const oldTurnLive = streamingIdsRef\.current\.has\(sid\) \|\| \(liveOld && sentId !== target\.id\);/);
    /* 正在跑就先停：自动重发直接停，你点的重跑停掉并等它结束（stopAndWaitOldTurn 的 cancel） */
    assert.match(body, /if \(oldTurnLive\) await stopOldTurn\(\);/);
    assert.match(body, /stopAndWaitOldTurn\(\{\s*oldTurnLive,\s*cancel: stopOldTurn,/);
    assert.ok(body.indexOf('const sentId = ') < note, '新 id 在记账之前就定下');
    assert.match(body, /rewriteTranscript\(sid, storedRetained, \{ cutAt: target\.id \}\)/);
  });

  test('sessionStore.rewriteTranscript 走 planTranscriptRewrite，记前后条数和丢掉的 id，改写完整回复时 WARN', () => {
    const rw = STORE.slice(STORE.indexOf('export function rewriteTranscript('), STORE.indexOf('export function rewriteTranscript(') + 3000);
    assert.match(rw, /messages = guardedRewriteList\(id, onDisk, beforeIds, messages, opts\);/);
    assert.ok(rw.indexOf('guardedRewriteList(') < rw.indexOf('const kept = carryBackendAnchors('), '先把关再写');
    const at = STORE.indexOf('function guardedRewriteList(');
    const body = STORE.slice(at, at + 2000);
    assert.match(body, /planTranscriptRewrite\(diskMsgs, messages, opts\)/);
    assert.match(body, /logger\.warn\('transcript'/);
    assert.match(body, /before=\$\{diskMsgs\.length\} after=\$\{plan\.kept\.length\}/);
    assert.match(body, /dropped=\[/);
  });

  test('回滚给截断点（不然「不丢盘上更新的」会把回滚撤掉）', () => {
    assert.match(MAIN, /rewriteTranscript: \(kept, cutAt\) => store\.rewriteTranscript\(sid, kept, cutAt \? \{ cutAt \} : undefined\)/);
  });
});
