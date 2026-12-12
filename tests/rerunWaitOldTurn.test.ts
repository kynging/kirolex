import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  rerunAfterOldTurn,
  waitOldTurnEnd,
  isBusyRejection,
  oldTurnStillRunning,
  queuedRerunTarget,
  planQueuedRerunCut,
  RERUN_WAIT_MS,
  type RerunStep,
} from '../src/renderer/rerunWait.ts';

/**
 * 编辑消息后「重跑」：旧一轮还没真正停下就发新消息（2026-12-12 实测，会话 s_1794837780239_8x1xl3）。
 * cancel 只发出取消请求，后端那一轮 ~60 秒后才结束；原来马上发 → 主进程 busy 拒收 → 借断线那条
 * renderer-recover 再发一次 → 仍 busy → 消息停在「没发出去」，静默丢失。
 * 这里守：重跑先等主进程确认旧一轮结束再发、只发一次；等超时 / 仍被拒就进 KiroLex 队列，空了自动发出。
 */

/** 假时钟 + 假主进程：`busyUntil` 之前占用理由报 turn，之前来的 prompt 按「正忙」拒收（中文版的文字，和实测一致） */
function fakeMain(busyUntil: number) {
  let now = 0;
  const prompts: number[] = [];
  const recovers: number[] = [];
  const BUSY_ZH = '要等当前这一轮（包括上下文压缩）跑完，才能发送排队的消息。';
  return {
    now: () => now,
    sleep: async (ms: number) => { now += ms; },
    probe: async () => (now < busyUntil ? 'turn' : null),
    prompts,
    recovers,
    /** 模拟 sendMessage：调 prompt；被 busy 拒收时有 onBusy 就交回，没有就走 renderer-recover（老行为） */
    send: async (onBusy?: (why: string) => void) => {
      prompts.push(now);
      if (now < busyUntil) {
        if (onBusy && isBusyRejection(BUSY_ZH)) { onBusy(BUSY_ZH); return; }
        recovers.push(now);
      }
    },
  };
}

describe('重跑：等旧一轮真正结束再发', () => {
  test('cancel 后后端 30 秒才结束：旧一轮结束后发出一次，中间不走 renderer-recover', async () => {
    const m = fakeMain(30_000);
    const log: Array<{ step: RerunStep; afterMs?: number; reason?: string }> = [];
    let cancels = 0, prepared = -1, queued = 0;
    const ticks: number[] = [];
    const out = await rerunAfterOldTurn({
      oldTurnLive: true,
      cancel: async () => { cancels++; },
      probe: m.probe, now: m.now, sleep: m.sleep,
      onTick: (ms) => ticks.push(ms),
      prepare: async () => { prepared = m.now(); },
      send: (onBusy) => m.send(onBusy),
      enqueue: () => { queued++; },
      log: (step, extra) => log.push({ step, ...extra }),
    });
    assert.equal(out, 'sent');
    assert.equal(cancels, 1);
    assert.deepEqual(m.prompts, [30_000], '只发一次，而且是在旧一轮结束之后');
    assert.equal(m.recovers.length, 0, '不借用断线那条 renderer-recover');
    assert.equal(queued, 0);
    assert.ok(prepared >= 30_000, '截记录也在旧一轮结束之后');
    assert.ok(ticks.length >= 29 && ticks[ticks.length - 1] >= 29_000, '等待期间每秒刷新已用时间');
    assert.deepEqual(log.map((l) => l.step), ['cancel-sent', 'waiting-old-turn', 'old-turn-ended', 'sent']);
    assert.equal(log[2].afterMs, 30_000);
  });

  test('没有正在跑的一轮：不取消、不等，直接发', async () => {
    const m = fakeMain(0);
    let cancels = 0;
    const steps: RerunStep[] = [];
    const out = await rerunAfterOldTurn({
      oldTurnLive: false, cancel: async () => { cancels++; },
      probe: m.probe, now: m.now, sleep: m.sleep,
      prepare: async () => {}, send: (b) => m.send(b), enqueue: () => {}, log: (s) => steps.push(s),
    });
    assert.equal(out, 'sent');
    assert.equal(cancels, 0);
    assert.deepEqual(m.prompts, [0]);
    assert.deepEqual(steps, ['sent']);
  });

  test('等待超时：不发，进 KiroLex 队列；忙结束后由排空发出（只发一次）', async () => {
    const m = fakeMain(RERUN_WAIT_MS + 40_000);
    const queue: string[] = [];
    const log: Array<{ step: RerunStep; afterMs?: number; reason?: string }> = [];
    const out = await rerunAfterOldTurn({
      oldTurnLive: true, cancel: async () => {},
      probe: m.probe, now: m.now, sleep: m.sleep,
      prepare: async () => {},
      send: (b) => m.send(b),
      enqueue: (reason) => { queue.push(reason); },
      log: (step, extra) => log.push({ step, ...extra }),
    });
    assert.equal(out, 'queued');
    assert.deepEqual(queue, ['timeout']);
    assert.equal(m.prompts.length, 0, '超时不硬发');
    assert.deepEqual(log.map((l) => l.step), ['cancel-sent', 'waiting-old-turn', 'timeout', 'queued']);
    assert.ok((log[2].afterMs ?? 0) >= RERUN_WAIT_MS);
    assert.equal(log[3].reason, 'timeout');
    // 排空（App 的 drain：后端被占就跳过）：忙着时不发，空了发一次
    const drain = async () => {
      if (!queue.length || oldTurnStillRunning(await m.probe())) return;
      queue.shift();
      await m.send();
    };
    await drain();
    assert.equal(m.prompts.length, 0, '还忙着，排空不动');
    await m.sleep(40_000);
    await drain();
    await drain();
    assert.equal(m.prompts.length, 1, '忙结束后发出，只发一次');
    assert.equal(m.recovers.length, 0);
  });

  test('等到了、发的时候仍被 busy 拒收：进队列，不走 renderer-recover', async () => {
    let now = 0;
    const queue: string[] = [];
    const steps: RerunStep[] = [];
    let recovered = 0;
    const out = await rerunAfterOldTurn({
      oldTurnLive: true, cancel: async () => {},
      probe: async () => null, now: () => now, sleep: async (ms) => { now += ms; },
      prepare: async () => {},
      send: async (onBusy) => {
        const msg = 'Wait for the active turn (including context compaction) to finish before sending the queued message.';
        if (isBusyRejection(msg)) onBusy(msg); else recovered++;
      },
      enqueue: (r) => queue.push(r),
      log: (s) => steps.push(s),
    });
    assert.equal(out, 'queued');
    assert.deepEqual(queue, ['busy']);
    assert.equal(recovered, 0);
    assert.deepEqual(steps, ['cancel-sent', 'waiting-old-turn', 'old-turn-ended', 'queued']);
  });

  test('acp:cancel 自己要等 10 秒才返回（还抛「等停下来超时」）：90 秒从发出取消那一刻算，状态行一开始就显示', async () => {
    const m = fakeMain(95_000);
    const steps: Array<{ step: RerunStep; afterMs?: number }> = [];
    const ticks: number[] = [];
    const queue: string[] = [];
    const out = await rerunAfterOldTurn({
      oldTurnLive: true,
      /* 按假时钟等满 10 秒才返回（时钟由等待里的 sleep 推着走） */
      cancel: async () => { while (m.now() < 10_000) await Promise.resolve(); throw new Error('等当前这一轮停下来超时了。'); },
      probe: m.probe, now: m.now, sleep: m.sleep,
      onTick: (ms) => ticks.push(ms),
      prepare: async () => {}, send: (b) => m.send(b), enqueue: (r) => { queue.push(r); },
      log: (step, extra) => steps.push({ step, ...extra }),
    });
    assert.equal(ticks[0], 0, '按下就显示「正在停止上一轮」');
    assert.equal(out, 'queued');
    assert.deepEqual(queue, ['timeout']);
    assert.equal(m.prompts.length, 0);
    assert.deepEqual(steps.map((s) => s.step), ['cancel-sent', 'waiting-old-turn', 'timeout', 'queued']);
    assert.ok((steps[1].afterMs ?? 0) >= 10_000, 'cancel 本身用了 10 秒');
    assert.ok(ticks.some((ms) => ms > 0 && ms < 10_000), 'cancel 那 10 秒里秒数也在走');
    const after = steps[2].afterMs ?? 0;
    assert.ok(after >= RERUN_WAIT_MS && after < RERUN_WAIT_MS + 2_000, `从取消那一刻算满 90 秒，不是 100 秒（${after}）`);
  });

  test('问不到主进程（老版本 / IPC 失败）：当作不忙，不卡住', async () => {
    const r = await waitOldTurnEnd({ probe: async () => { throw new Error('no ipc'); }, now: () => 0, sleep: async () => {} });
    assert.equal(r.ended, true);
  });

  test('busy 拒收的中英文字都认；换模型的「等切换完成」不算', () => {
    assert.ok(isBusyRejection('要等当前这一轮（包括上下文压缩）跑完，才能发送排队的消息。'));
    assert.ok(isBusyRejection("Error invoking remote method 'acp:prompt': Error: Wait for the active turn (including context compaction) to finish before sending the queued message."));
    assert.ok(!isBusyRejection('Waiting for the model change to finish'));
    assert.ok(!isBusyRejection('Process exited'));
  });
});

describe('接线（源码扫描）', () => {
  const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
  const APP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  const MAIN = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');

  test('你点的重跑：发送前先取消并等旧一轮结束（getBusyMap），截记录在等完之后，两处发送都经 deliverRerun', () => {
    const start = ACP.indexOf('const rerunFromMessage = useCallback(');
    assert.ok(start > 0);
    const body = ACP.slice(start, ACP.indexOf('rerunFromMessageRef.current = rerunFromMessage;', start));
    const wait = body.indexOf('await stopAndWaitOldTurn(');
    assert.ok(wait > 0, '有等待旧一轮结束的那一步');
    assert.match(body.slice(wait, wait + 600), /getBusyMap/);
    assert.match(body.slice(wait, wait + 600), /cancel: stopOldTurn/);
    const fork = body.indexOf('forkBackendForEdit');
    const rewrite = body.indexOf('rewriteTranscript(');
    assert.ok(wait < fork && wait < rewrite, '分叉后端 / 截记录都在等完之后');
    assert.match(body, /await deliverRerun\(/);
    const sends = [...body.matchAll(/await (deliver\(\(onBusy\) => )?sendMessage\(/g)];
    assert.equal(sends.length, 2, '两处发送（覆盖 / 普通重跑）');
    for (const m of sends) assert.ok(m[1], '都包在 deliver 里（带 onBusy），不直接 sendMessage');
    assert.ok(sends.every((m) => (m.index ?? 0) > wait));
    /* 等超时：不在旧一轮还跑着的时候分叉 / 截记录（它收尾的半截回复会落在截断点之后、后端忙着也分不了叉）——
       卡片上带着要覆盖的那条（rerunOf），不再借按会话的 overwriteTargetRef（别的卡片会消费它、也不落盘） */
    const timeoutBranch = body.indexOf('if (userRerun && !oldEnded && rerunQueueSinkRef.current) {');
    assert.ok(timeoutBranch > wait && timeoutBranch < rewrite && timeoutBranch < fork);
    const branch = body.slice(timeoutBranch, body.indexOf('return;', timeoutBranch));
    assert.match(branch, /await deliver\(async \(\) => \{\}, /);
    assert.equal((branch.match(/rerunOf: target\.id/g) || []).length, 2, '覆盖 / 普通重跑两种卡片都带上');
    assert.doesNotMatch(branch, /overwriteTargetRef/);
    assert.ok(body.includes('...(draft.rerunOf ? { rerunOf: draft.rerunOf } : {})'), '进队列的卡片带上 rerunOf');
  });

  test('sendMessage：有 onBusy 时 busy 拒收直接交回，在 renderer-recover 重连重发之前', () => {
    const start = ACP.indexOf('const sendMessage = useCallback(');
    const body = ACP.slice(start, ACP.indexOf('const sendMessageRef = useRef(sendMessage);', start));
    const onBusy = body.indexOf('if (busyHandBack(sid!, userMessageId, msg, display)) return;');
    const recover = body.indexOf("'renderer-recover'");
    assert.ok(onBusy > 0 && recover > 0 && onBusy < recover);
    const helper = ACP.slice(ACP.indexOf('const busyHandBack = ('), start);
    assert.match(helper, /if \(!display\?\.onBusy \|\| !isBusyRejection\(msg\)\) return false;/);
    assert.match(helper, /display\.onBusy\(msg\);\s*return true;/);
  });

  test('App 接上重跑的排队出口（进同一份落盘的队列）', () => {
    assert.match(APP, /setRerunQueueSink\(/);
  });

  test('主进程把重跑的步骤写成 [rerun] 日志（app:log-rerun）', () => {
    const PRE = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'preload.ts'), 'utf8');
    assert.match(PRE, /logRerun: \(d: [^)]*\) => ipcRenderer\.send\('app:log-rerun', d\)/);
    const at = MAIN.indexOf("ipcMain.on('app:log-rerun'");
    assert.ok(at > 0);
    assert.match(MAIN.slice(at, at + 300), /if \(e\) logger\.info\('rerun', formatRerunTrace\(e\)\)/);
  });
});

describe('[rerun] 日志格式', async () => {
  const { formatRerunTrace, sanitizeSendTrace } = await import('../src/main/sendLog.ts');
  test('步骤名、sid、mid、after=Nms、reason 一行写清，能和 [send] / [prompt] 按 sid + mid 串起来', () => {
    const e = sanitizeSendTrace({ step: 'old-turn-ended', sessionId: 's_1', messageId: 'user_2', afterMs: 30012.4 })!;
    assert.equal(formatRerunTrace(e), 'old-turn-ended sid=s_1 mid=user_2 after=30012ms');
    const q = sanitizeSendTrace({ step: 'queued', sessionId: 's_1', messageId: 'user_2', reason: 'timeout' })!;
    assert.equal(formatRerunTrace(q), 'queued sid=s_1 mid=user_2 reason=timeout');
  });
});

describe('等超时进队列的那张卡片：覆盖目标跟着卡片走', () => {
  const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
  const APP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  type Card = { id: string; content: string; retryBatch?: { id: string; size: number }; rerunOf?: string };
  const rerunCard: Card = { id: 'user_new', content: '改过的问题', retryBatch: { id: 'user_new', size: 1 }, rerunOf: 'user_old' };
  const other: Card = { id: 'q_other', content: '另一条排队消息' };
  const view = [{ id: 'u0' }, { id: 'a0' }, { id: 'user_old' }, { id: 'a_partial' }];
  /** 模拟排空：一次一批（真的 pickQueuedBatch），这一批带 rerunOf 才截 */
  const drain = async (queue: Card[], merge: boolean, msgs: Array<{ id: string }>) => {
    const { pickQueuedBatch } = await import('../src/renderer/queueRetry.ts');
    const sent: Array<{ messageId: string; cut: string[] | null }> = [];
    let q = [...queue];
    let cur = [...msgs];
    while (q.length) {
      const picked = pickQueuedBatch(q, merge, (all: Card[], m: boolean) => (m ? all : all.slice(0, 1)));
      q = q.slice(picked.items.length);
      const target = queuedRerunTarget(picked.items);
      const plan = target ? planQueuedRerunCut(cur, target) : null;
      if (plan) cur = plan.retained;
      sent.push({ messageId: picked.messageId, cut: plan ? plan.retained.map((m) => m.id) : null });
      cur = [...cur, { id: picked.messageId }];
    }
    return { sent, cur };
  };

  test('照常排空：发这张时才截到原来那条之前（半截回复一起去掉），只截一次', async () => {
    const r = await drain([rerunCard], false, view);
    assert.deepEqual(r.sent, [{ messageId: 'user_new', cut: ['u0', 'a0'] }]);
    assert.deepEqual(r.cur.map((m) => m.id), ['u0', 'a0', 'user_new']);
  });

  test('取消这张卡片：标记跟着没了，后面那条无关消息照常追加，不删原来的问题', async () => {
    const r = await drain([rerunCard, other].filter((c) => c.id !== 'user_new'), false, view);
    assert.deepEqual(r.sent, [{ messageId: 'q_other', cut: null }]);
    assert.deepEqual(r.cur.map((m) => m.id), ['u0', 'a0', 'user_old', 'a_partial', 'q_other']);
  });

  test('把别的卡片挪到前面：那条照常追加、不消费覆盖；轮到这张才截（合并开着也一样，它封成单独一批）', async () => {
    for (const merge of [false, true]) {
      const r = await drain([other, rerunCard], merge, view);
      assert.deepEqual(r.sent[0], { messageId: 'q_other', cut: null }, `merge=${merge}`);
      assert.deepEqual(r.sent[1].messageId, 'user_new');
      assert.deepEqual(r.sent[1].cut, ['u0', 'a0', 'user_old', 'a_partial', 'q_other'].slice(0, 2), '截到原来那条之前');
      assert.equal(r.sent.length, 2);
    }
  });

  test('重启：卡片落盘再读回来（App 的恢复映射保留 rerunOf），恢复后照样只在发它时截', async () => {
    const disk = JSON.parse(JSON.stringify({ s1: [rerunCard] }));
    assert.equal(disk.s1[0].rerunOf, 'user_old');
    const restore = APP.slice(APP.indexOf('const [queuesBySession, setQueuesBySession] = useState<Record<string, QueuedMessage[]>>(() => {'));
    assert.ok(restore.slice(0, 3000).includes("...(typeof item.rerunOf === 'string' && item.rerunOf ? { rerunOf: item.rerunOf } : null),"), '恢复映射保留 rerunOf');
    const r = await drain(disk.s1, false, view);
    assert.deepEqual(r.sent, [{ messageId: 'user_new', cut: ['u0', 'a0'] }]);
  });

  test('发到一半失败、放回队头再发：原来那条已经截掉了 → 不再截、不再分叉', () => {
    assert.equal(planQueuedRerunCut([{ id: 'u0' }, { id: 'a0' }], 'user_old'), null);
  });

  test('接线：排空把这一批的 rerunOf 交给 sendQueuedMessage；发之前先分叉后端（原来的 forkBackendForEdit）再截记录', () => {
    const drainSrc = APP.slice(APP.indexOf('// Drain every session independently when it becomes idle.'));
    const pickAt = drainSrc.indexOf('const rerunOf = queuedRerunTarget(consumed);');
    assert.ok(pickAt > 0 && pickAt < 8000);
    const passAt = drainSrc.indexOf('...(rerunOf ? { rerunOf } : null),', pickAt);
    assert.ok(passAt > pickAt && passAt - pickAt < 400 && passAt < drainSrc.indexOf('sendQueuedMessage(sessionId, deliveredContent, attachments, sendOpts)'), 'sendOpts 带上 rerunOf');
    const qs = ACP.slice(ACP.indexOf('const sendQueuedMessage = useCallback('));
    const call = qs.indexOf('if (options?.rerunOf) await cutForQueuedRerun(sessionId, options.rerunOf, options.messageId);');
    assert.ok(call > 0 && call < qs.indexOf('const overwriteId = overwriteTargetRef.current.get(sessionId);'));
    const helper = ACP.slice(ACP.indexOf('const cutForQueuedRerun = async ('), ACP.indexOf('const sendQueuedMessage = useCallback('));
    const fork = helper.indexOf('forkBackendForEdit?.(sessionId, storedRetained.map((m) => m.id))');
    const cut = helper.indexOf('rewriteTranscript(sessionId, storedRetained, { cutAt: targetId })');
    assert.ok(helper.includes('wantsEditFork(') && fork > 0 && cut > fork, '先分叉（Claude / Codex），再截记录');
    /* 重启后这条会话的界面可能还没读回来（实测）：界面上找不到就按盘上的记录找 */
    const disk = helper.indexOf('await window.kiroApi.readTranscript(sessionId)');
    const bail = helper.indexOf('if (!storedRetained) return;');
    assert.ok(disk > 0 && bail > disk && bail < fork, '界面和盘上都找不到原来那条：不截、不分叉');
  });
});

describe('重启 / 刷新后的中断恢复：被编辑重跑卡片取代的那一条让位', () => {
  const ACP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
  const APP = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  test('恢复一开始就问：有卡片要覆盖它 → 不重发、不标中断、不放回输入框（实测重启后输入框里多出一份问题）', () => {
    const rec = ACP.slice(ACP.indexOf('const recoverInterruptedTurn = ('));
    const target = rec.indexOf('const target = msgs[base];');
    const guard = rec.indexOf('if (rerunReplaces(sid, target.id)) return;');
    assert.ok(target > 0 && guard > target && guard < rec.indexOf('markRecovering(sid, true);'));
    /* 判到 started 的那一刻再问一次（卡片可能这期间刚发出、把它截掉了） */
    const started = rec.indexOf("if (gate?.verdict === 'started') markTurnInterrupted(sid);");
    assert.ok(started > 0 && rec.lastIndexOf('if (rerunReplaces(sid, target.id)) return;', started) > guard);
    const fn = ACP.slice(ACP.indexOf('const rerunReplaces = ('), ACP.indexOf('const rerunCutDoneRef = '));
    assert.match(fn, /if \(rerunQueuedRef\.current\?\.\(sid, messageId\)\) return true;/);
    assert.match(fn, /rerunCutDoneRef\.current\.has\(/);
    assert.match(ACP, /rerunCutDoneRef\.current\.add\(`\$\{sessionId\}\n\$\{targetId\}`\);/);
  });
  test('App 把「队列里有没有卡片要覆盖这一条」交给 useAcp（读 ref，不读跟着焦点走的状态）', () => {
    assert.match(APP, /\}, \(sessionId, messageId\) => \(queuesBySessionRef\.current\[sessionId\] \|\| \[\]\)\.some\(\(q\) => q\.rerunOf === messageId\)\);/);
  });
});
