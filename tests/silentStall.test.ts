/**
 * 模型静默卡住（没有输出、没有在跑的工具、没有错误）：提示卡 / 自动重发一次 / 二次卡住改出恢复卡（`silentStall.ts`），
 * 自动重发并入卡住期间的 steer（`stallSteers.ts`），以及 WEDGED 写下的提示经过整份重写 transcript 仍在（`transcriptRewrite.ts`）。
 *
 * 实测（会话 s_1796268512263_7yy5ng「易宝安全事故」，2026-12-03）：三次 local_bash 之后后端再没有任何输出，界面只写「安静中」；
 * 621 秒后判卡死、自动重发同一个问题又是零输出，用户插的两句 steer 没有并进重发，「被中断」的说明事后在记录里也找不到。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  silentStallAction, liveStallClock, splitMinSec, isSilentStallNoteGroup, isSilentStallRepeatGroup, isRevisionPromptText,
  SILENT_STALL_RESEND_GROUP, SILENT_STALL_REPEAT_GROUP,
} from '../src/main/silentStall.ts';
import { isRecoveryNoteGroup } from '../src/main/sessionRecovery.ts';
import { planTranscriptRewrite } from '../src/main/transcriptRewrite.ts';
import { adoptStallSteers } from '../src/renderer/stallSteers.ts';
import { consumedSteersText, isReviseRequest } from '../src/renderer/turnRecovery.ts';
import { decideStopSwitchFollowUp, turnBaseIndex, turnProduced, turnOriginOf } from '../src/renderer/stopSwitchFollowUp.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf-8');

describe('silentStallAction：该显示提示卡、自动重发一次还是弹恢复卡', () => {
  const quiet = { quietSeconds: 312, noticeSeconds: 300, openTools: 0, produced: false, wedged: false, isAutoResend: false };
  const wedged = { ...quiet, quietSeconds: 621, wedged: true };

  test('还在跑、没有打开的工具调用、安静过了门槛 → 提示卡', () => {
    assert.equal(silentStallAction(quiet), 'notice');
    assert.equal(silentStallAction({ ...quiet, quietSeconds: 300 }), 'notice');
  });
  test('还没到门槛 → 不提示', () => {
    assert.equal(silentStallAction({ ...quiet, quietSeconds: 299 }), 'none');
  });
  test('有打开的工具调用 → 不提示、也不重发（那是正当的忙，或者交给工具无进度那条）', () => {
    assert.equal(silentStallAction({ ...quiet, openTools: 1 }), 'none');
    assert.equal(silentStallAction({ ...quiet, openTools: 2, quietSeconds: 5000 }), 'none');
    assert.equal(silentStallAction({ ...wedged, openTools: 1 }), 'none');
    assert.equal(silentStallAction({ ...wedged, openTools: 1, isAutoResend: true }), 'none');
  });
  test('首次卡住（produced=false、没有打开的工具调用）→ 自动重发一次', () => {
    assert.equal(silentStallAction(wedged), 'auto-resend');
  });
  test('自动重发的那一轮又卡住 → 不再重发，弹恢复卡', () => {
    assert.equal(silentStallAction({ ...wedged, isAutoResend: true }), 'recovery-card');
  });
  test('已经出过文字 / 跑过工具的一轮：规则不变，不自动重发', () => {
    assert.equal(silentStallAction({ ...wedged, produced: true }), 'none');
    assert.equal(silentStallAction({ ...wedged, ranTools: true }), 'none');
    assert.equal(silentStallAction({ ...wedged, produced: true, isAutoResend: true }), 'none');
  });
  test('自动重发关着（设置里关了 / 循环的一轮 / 侧栏改写）→ 不重发', () => {
    assert.equal(silentStallAction({ ...wedged, resendAllowed: false }), 'none');
  });
});

describe('提示卡上的数字每秒往前走', () => {
  test('安静秒数加上收到之后过去的时间，自动中断倒计时减掉它、到 0 停住', () => {
    assert.deepEqual(liveStallClock({ quietSeconds: 312, interruptInSeconds: 288 }, 0), { quietSeconds: 312, interruptInSeconds: 288 });
    assert.deepEqual(liveStallClock({ quietSeconds: 312, interruptInSeconds: 288 }, 5400), { quietSeconds: 317, interruptInSeconds: 283 });
    assert.deepEqual(liveStallClock({ quietSeconds: 590, interruptInSeconds: 10 }, 60_000), { quietSeconds: 650, interruptInSeconds: 0 });
  });
  test('自动中断关着（null）原样', () => {
    assert.deepEqual(liveStallClock({ quietSeconds: 400, interruptInSeconds: null }, 3000), { quietSeconds: 403, interruptInSeconds: null });
  });
  test('N 分 M 秒', () => {
    assert.deepEqual(splitMinSec(312), { min: 5, sec: 12 });
    assert.deepEqual(splitMinSec(59), { min: 0, sec: 59 });
  });
});

describe('提示的分组', () => {
  test('二次卡住那条画成恢复卡（SafeguardCard），自动重发那条不是', () => {
    assert.equal(isRecoveryNoteGroup(SILENT_STALL_REPEAT_GROUP), true);
    assert.equal(isSilentStallRepeatGroup(SILENT_STALL_REPEAT_GROUP), true);
    assert.equal(isRecoveryNoteGroup(SILENT_STALL_RESEND_GROUP), false);
    assert.equal(isSilentStallNoteGroup(SILENT_STALL_RESEND_GROUP), true);
    assert.equal(isSilentStallNoteGroup('backend-session-swap:card'), false);
  });
  test('改写那一轮的判据和渲染层的 isReviseRequest 一致', () => {
    for (const s of ['【改写 · a.md 第 3 行】改短一点', '[Revision] shorter', '[Revision · a.md] x', '普通问题', 'Revision please']) {
      assert.equal(isRevisionPromptText(s), isReviseRequest(s), s);
    }
  });
});

describe('自动重发并入卡住期间的 steer', () => {
  const msgs = [
    { id: 'u0', role: 'user', content: '上一个问题' },
    { id: 'a0', role: 'assistant', content: '上一个回答' },
    { id: 'u1', role: 'user', content: '这些 SSM 命令是攻击者执行的吗？' },
    { id: 'steer_1', role: 'user', content: '先看第三条', steer: 'pending' as const },
    { id: 'steer_2', role: 'user', content: '还卡着吗', steer: 'pending' as const },
  ];
  const pending = [
    { msgId: 'steer_1', content: '先看第三条', attachments: [] },
    { msgId: 'steer_2', content: '还卡着吗', attachments: [] },
  ];

  test('没被吃的 steer 标成已并入，重发的正文是原问题 + 这两句', () => {
    const r = adoptStallSteers(msgs, pending);
    assert.deepEqual(r.adopted.map((s) => s.msgId), ['steer_1', 'steer_2']);
    assert.deepEqual(r.keep, []);
    assert.equal(consumedSteersText(r.messages, 2), '这些 SSM 命令是攻击者执行的吗？\n先看第三条\n还卡着吗');
  });
  test('不并的话（原来的行为）重发只有原问题 —— 这就是被丢的那两句', () => {
    assert.equal(consumedSteersText(msgs, 2), '这些 SSM 命令是攻击者执行的吗？');
  });
  test('夹着 KiroLex 提示（「已中断并自动重发一次」）照样并进去、提示本身不拼进去', () => {
    const withNote = [...msgs, { id: 'n1', role: 'user', content: '⚠️ 这一轮 10 分钟没有输出，已中断并自动重发一次。', kirolex: true }];
    const r = adoptStallSteers(withNote, pending);
    assert.equal(consumedSteersText(r.messages, 2), '这些 SSM 命令是攻击者执行的吗？\n先看第三条\n还卡着吗');
  });
  test('IPC 结果还没回来的（inFlight）不动，留给原来的规则', () => {
    const r = adoptStallSteers(msgs, [pending[0], { ...pending[1], inFlight: true }]);
    assert.deepEqual(r.adopted.map((s) => s.msgId), ['steer_1']);
    assert.deepEqual(r.keep.map((s) => s.msgId), ['steer_2']);
    assert.equal(r.messages.find((m) => m.id === 'steer_2')?.steer, 'pending');
    assert.equal(consumedSteersText(r.messages, 2), '这些 SSM 命令是攻击者执行的吗？\n先看第三条');
  });
  test('没有 steer：原样', () => {
    const r = adoptStallSteers(msgs, []);
    assert.deepEqual(r.adopted, []);
    assert.deepEqual(r.messages, msgs);
  });
});

describe('WEDGED 写下的提示经过一次 rewriteTranscript 后仍在盘上', () => {
  const note = { id: 'u_1_note', role: 'user', content: '⚠️ 这一轮 10 分钟没有输出，已中断并自动重发一次。', kirolex: true, noteGroup: SILENT_STALL_RESEND_GROUP };
  const card = { id: 'u_2_note', role: 'user', content: '⚠️ 同一上下文连续两次无输出卡住', kirolex: true, noteGroup: SILENT_STALL_REPEAT_GROUP };
  const disk = [
    { id: 'u0', role: 'user', content: '上一个问题' },
    { id: 'a0', role: 'assistant', content: '上一个回答', replyTo: 'u0', replyComplete: true as const },
    { id: 'u1', role: 'user', content: '这些 SSM 命令是攻击者执行的吗？' },
    note,
    { id: 'a1', role: 'assistant', content: '答案', replyTo: 'u1', replyComplete: true as const },
  ];

  test('渲染层那份列表里没有这条提示（重发时界面那份是按 sameId 重排过的）→ 照样留下', () => {
    const given = [disk[0], disk[1], disk[2], disk[4]];
    const plan = planTranscriptRewrite(disk, given);
    assert.ok(plan.kept.some((m) => m.id === note.id), '提示还在');
    assert.ok(!plan.dropped.includes(note.id));
  });
  test('截断点在它前面（之后用户编辑重跑 / 回滚这条问题）→ 照样留下', () => {
    const plan = planTranscriptRewrite([...disk, card], [disk[0], disk[1]], { cutAt: 'u1' });
    assert.ok(plan.kept.some((m) => m.id === note.id), '自动重发那条还在');
    assert.ok(plan.kept.some((m) => m.id === card.id), '恢复卡那条还在');
    assert.deepEqual(plan.keptStall, [note.id, card.id]);
    assert.ok(plan.dropped.includes('u1') && plan.dropped.includes('a1'), '截断点之后别的照旧丢');
  });
  test('普通 KiroLex 提示在截断点之后照旧丢（只保静默卡住这两种）', () => {
    const other = { id: 'u_3_note', role: 'user', content: '🔀 换了后端会话', kirolex: true, noteGroup: 'backend-session-swap:card' };
    const plan = planTranscriptRewrite([...disk, other], [disk[0], disk[1]], { cutAt: 'u1' });
    assert.ok(plan.dropped.includes(other.id));
  });
});

describe('提示卡上的「切换并重发」/「压缩后重发」：工具已经跑完之后才静默，也原样重发原问题', () => {
  /* 这次事故的形状：三次 local_bash 都跑完了（这一轮有工具调用），之后再没有任何输出 */
  const msgs = [
    { id: 'user_1', role: 'user' as const, content: '这些 SSM 命令是攻击者执行的吗？' },
    { id: 'a_1', role: 'assistant' as const, content: '', toolCalls: [{ toolCallId: 't1' }, { toolCallId: 't2' }, { toolCallId: 't3' }] },
  ];
  const idx = turnBaseIndex(msgs);

  test('这一轮算「已有产出」', () => {
    assert.equal(idx, 0);
    assert.equal(turnProduced(msgs, idx), true);
  });
  test('你点的「切换并重发」（resendAsIs）：原样重发，用新 id（同一个 id 已经算开始做过了）', () => {
    const plan = decideStopSwitchFollowUp({ produced: turnProduced(msgs, idx), origin: turnOriginOf(msgs[idx]), switched: 'ok', resendAsIs: true });
    assert.equal(plan.action, 'resend');
    assert.equal(plan.newId, true);
    assert.equal(plan.prefill, false);
  });
  test('还没产出：原样重发、沿用同一个 id', () => {
    const plan = decideStopSwitchFollowUp({ produced: false, origin: 'user', switched: 'ok', resendAsIs: true });
    assert.equal(plan.action, 'resend');
    assert.equal(plan.newId, undefined);
  });
  test('不是你点的（普通「停止并切换」等自动路径）：已有产出照旧只续写，不重发', () => {
    assert.equal(decideStopSwitchFollowUp({ produced: true, origin: 'user', switched: 'ok' }).action, 'continue');
    assert.equal(decideStopSwitchFollowUp({ produced: true, origin: 'user', switched: 'ok', resendAsIs: false }).action, 'continue');
  });
  test('切换没成 / 循环的一轮：resendAsIs 不改变它们', () => {
    assert.equal(decideStopSwitchFollowUp({ produced: true, origin: 'user', switched: 'failed', resendAsIs: true }).action, 'none');
    assert.equal(decideStopSwitchFollowUp({ produced: true, origin: 'loop', switched: 'ok', resendAsIs: true }).action, 'driver');
  });
});

describe('接线（源码断言）', () => {
  const MAIN = read('src/main/index.ts');
  const ACP = read('src/renderer/hooks/useAcp.ts');
  const CHAT = read('src/renderer/components/ChatArea.tsx');
  const APP = read('src/renderer/App.tsx');

  test('看门狗：提示卡出现时记 silent-stall shown（带 quiet 和 ctx），判卡死时按 silentStallAction 分三路', () => {
    assert.match(MAIN, /silent-stall shown sessionId=\$\{sessionId\} quiet=\$\{[^}]+\}s ctx=/);
    const wedge = MAIN.slice(MAIN.indexOf('const stallMid = e.currentUserMessageId;'));
    const body = wedge.slice(0, wedge.indexOf("mainWindow?.webContents.send('acp:turn-wedged'") + 400);
    assert.match(body, /silentStallAction\(\{/);
    assert.match(body, /isAutoResend: !!stallMid && silentStallResent\.get\(sessionId\) === stallMid/);
    assert.match(body, /noteSilentStallResend\(sessionId, quietSeconds\)/, '自动重发前在会话里落一条持久提示');
    assert.match(body, /e\.wedgeNote = undefined;/, '自动重发那一轮不写半截回复（否则账本当成「已经开始做了」）');
    assert.match(body, /silent-stall repeated -> recovery card/);
    assert.match(body, /noteSilentStallRepeated\(sessionId, quietSeconds\)/);
    assert.match(body, /silentStall: 'resend'/);
    assert.match(body, /silentStall: 'repeated'/);
  });
  test('两条提示都是 KiroLex 提示、带静默卡住的分组（落盘，transcriptRewrite 规则 4 保着）', () => {
    for (const fn of ['function noteSilentStallResend(', 'function noteSilentStallRepeated(']) {
      const body = MAIN.slice(MAIN.indexOf(fn), MAIN.indexOf('\n}\n', MAIN.indexOf(fn)));
      assert.match(body, /noteInSession\(/);
      assert.match(body, /SILENT_STALL_(RESEND|REPEAT)_GROUP/);
    }
  });
  test('交给渲染层重发的那一轮：主进程自己不再重发、只有用量的那条不落', () => {
    assert.match(MAIN, /if \(entry\.silentStallHandoff && entry\.silentStallHandoff === entry\.currentUserMessageId\) \{[\s\S]{0,200}throw err;/);
    assert.match(MAIN, /if \(entry && stallHandoffOnly\(entry\)\) \{ entry\.lastAcpMessageId = undefined; return; \}/);
    assert.match(MAIN, /function stallHandoffOnly\(entry: SessionEntry\): boolean \{\n  return !!entry\.silentStallHandoff && !entry\.assistantBuf/);
  });
  test('渲染层 onTurnWedged：repeated 不重发；resend 先把卡住期间的 steer 并进来', () => {
    const h = ACP.slice(ACP.indexOf('const removeTurnWedged = window.kiroApi.onTurnWedged'));
    const body = h.slice(0, h.indexOf('const removeDisconnected'));
    assert.match(body, /if \(silentStall === 'repeated'\) \{ setSessionActivity\(sid, null\); return; \}/);
    assert.ok(body.indexOf("silentStall === 'repeated'") < body.indexOf('recoverInterruptedTurn('), '在重发之前返回');
    assert.match(body, /if \(silentStall === 'resend'\) adoptSteersForStallResend\(sid\);/);
    assert.ok(body.indexOf('adoptSteersForStallResend(sid)') < body.indexOf('recoverInterruptedTurn('));
    const adopt = ACP.slice(ACP.indexOf('const adoptSteersForStallResend = '));
    assert.match(adopt.slice(0, 900), /adoptStallSteers\(/);
    assert.match(adopt.slice(0, 900), /persistSteer\?\.\(sid, item\.content, item\.msgId/);
  });
  test('onTurnQuiet → stall 状态 → ChatArea 在没有打开的工具调用时渲染 SilentStallCard', () => {
    const q = ACP.slice(ACP.indexOf('const removeTurnQuiet = window.kiroApi.onTurnQuiet'));
    assert.match(q.slice(0, 600), /setSessionStall\(sid, \{/);
    assert.match(APP, /stall=\{focused \? turnStall : \(view\?\.stall \|\| null\)\}/);
    assert.match(CHAT, /\{isStreaming && stall && stall\.openTools === 0 && \(\s*<SilentStallCard/);
  });
  test('提示卡的按钮走既有路由：cancel / 切引擎 + stopAndSwitchNow / new-backend / compact', () => {
    const use = CHAT.slice(CHAT.indexOf('<SilentStallCard'), CHAT.indexOf('/>', CHAT.indexOf('<SilentStallCard')));
    assert.match(use, /onStop=\{onCancel\}/);
    assert.match(use, /onSwitchEngine=\{onStallSwitchEngine\}/);
    assert.match(use, /onNewBackend=\{onStallNewBackend\}/);
    assert.match(use, /onCompact=\{onStallCompact\}/);
    const card = CHAT.slice(CHAT.indexOf('const SilentStallCard = memo'), CHAT.indexOf('// Kiro CLI does not expose exact per-turn token counts'));
    for (const label of ['Stop now', 'Stop and switch engine', 'Stop and start a new backend session', 'Stop, compact, and resend']) {
      assert.ok(card.includes(`t('${label}')`), label);
    }
    assert.match(card, /onCompact && currentEngine === 'kiro'/, '压缩后重发只有 kiro 有');
    assert.match(card, /interruptInSeconds/, '写出距离自动中断还有多久');
    assert.match(card, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 1000\)/, '每秒刷新');

    assert.match(APP, /onStallSwitchEngine=\{async \(engine, label\) => \(sid \? handleStallSwitchEngine\(sid, engine, label\) : undefined\)\}/);
    assert.match(APP, /onStallNewBackend=\{async \(\) => \(sid \? handleStallNewBackend\(sid\) : undefined\)\}/);
    assert.match(APP, /onStallCompact=\{async \(\) => \(sid \? stopCompactAndResend\(sid\) : undefined\)\}/);
    const sw = APP.slice(APP.indexOf('const handleStallSwitchEngine = useCallback'));
    assert.match(sw.slice(0, 700), /switchEngine\?\.\(sid, engine\)/);
    assert.match(sw.slice(0, 900), /await stopAndSwitchNow\(sid, label, \{ resendAsIs: true \}\)/);
    const sn = ACP.slice(ACP.indexOf('const stopAndSwitchNow = useCallback'));
    const snBody = sn.slice(0, sn.indexOf('\n  }, []);'));
    assert.match(snBody, /resendAsIs: !!opts\?\.resendAsIs/);
    assert.match(snBody, /if \(plan\.newId\) await rerunFromMessageRef\.current\?\.\(base\.id, withConsumedSteers\(msgs, idx\), \{ messageId: rerunIdFor\(base\.id\) \}, sid\);/);
    assert.match(snBody, /if \(opts\?\.resendAsIs\) adoptSteersForStallResend\(sid\);/);
    const nb = APP.slice(APP.indexOf('const handleStallNewBackend = useCallback'));
    assert.match(nb.slice(0, 400), /await handleStopStream\(sid\);[\s\S]*newBackendSession\?\.\(sid\)/);
    const cp = ACP.slice(ACP.indexOf('const stopCompactAndResend = useCallback'));
    assert.match(cp.slice(0, 4000), /window\.kiroApi\.cancel\(sid/);
    assert.match(cp.slice(0, 4000), /sendQueuedMessageRef\.current\(sid, command, \[\], \{ maintenance: true \}\)/);
    assert.match(cp.slice(0, 4000), /rerunFromMessageRef\.current\?\.\(base\.id, resendText, \{ carryMark: true, sameId: true \}, sid\)/);
    assert.match(cp.slice(0, 4000), /switched: 'ok', resendAsIs: true \}\);\n\s*if \(plan\.newId\) await rerunFromMessageRef\.current\?\.\(base\.id, resendText, \{ messageId: rerunIdFor\(base\.id\) \}, sid\);/);
    assert.ok(!cp.slice(0, cp.indexOf('\n  }, []);')).includes('SWITCH_CONTINUE_PROMPT'), '压缩后重发不再只发续写');
  });
});
