import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 「发票」那次（2026-12-02）断网恢复不了的接线：index.ts / useAcp.ts 不能 import，按源码锚定一段断言。
 * 判据本身在 `netOffline.ts`（tests/netOffline.test.ts）。
 */
const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
const M = read('main', 'index.ts');
const between = (s: string, a: string, b: string) => {
  const i = s.indexOf(a);
  assert.ok(i >= 0, `找不到锚点：${a}`);
  const j = s.indexOf(b, i + a.length);
  assert.ok(j > i, `找不到结束锚点：${b}`);
  return s.slice(i, j);
};

describe('prompt：网络错误不判 poisoned、不换后端会话，等网络回来重发一次', () => {
  const at = M.indexOf("const offlineText = `${err?.message || ''}${detail}`;");
  test('offline 分支在失败计数和 staleVerdict（换后端会话）之前', () => {
    assert.ok(at > 0);
    const failKeyAt = M.indexOf("const failKey = entry.cliSessionId || '';", at);
    const verdictAt = M.indexOf('const verdict = staleVerdict({', at);
    assert.ok(failKeyAt > at && verdictAt > failKeyAt, 'offline 分支要在 cliFailStreak / bareFailStreak 计数和 staleVerdict 之前');
    const body = M.slice(at, failKeyAt);
    /* ACP 只报笼统 Internal error 时，同一个 catch 里先读好的 kiro-cli 日志那条（cliWhy）也算进分类 */
    assert.match(body, /classifyWithCliLog\(offlineText, cliWhy\) === 'offline'/);
    const cliAt = M.lastIndexOf('const cliWhy = await cliErrorContext(diagHost(entry.profile.remote));', at);
    assert.ok(cliAt > 0 && at - cliAt < 8000, 'cliWhy 在同一个 catch 里先读好');
    assert.match(body, /offlineResendAllowed\(/);
    /* 探测按会话当前的 profile（切换远端目标后探新目标，见 netNotLoggedIn.test.ts） */
    assert.match(body, /waitForNetwork\(sessionId, profileNow, 'prompt'/);
    assert.match(body, /emitNetStatus\(sessionId, true, offlineWaitText\(ms\)\)/);
    /* 停止 → 没发出去；回来了重发一次（标记已重发） */
    assert.match(body, /if \(back === 'cancelled'\) throw new Error\(offlineUnsentText\('stopped'/);
    assert.match(body, /netResentPrompts\.add\(resendKey\);[\s\S]*return await sendPromptOnce\(/);
    assert.doesNotMatch(body, /recreateBackendSession|swapSessionModel/);
  });

  test('acp:cancel：等网络时按停止 = 不等了', () => {
    const c = between(M, "ipcMain.handle('acp:cancel', async (", 'if (entry.priming) {');
    assert.match(c, /const netWait = netWaits\.get\(sessionId\);\s*if \(netWait\) \{\s*netWait\.cancelled = true;/);
  });

  test('等网络按退避探测，回来后本机模型清单重取一次；日志 [net] offline / back online', () => {
    const w = between(M, 'async function waitForNetwork(', '\n}\n');
    assert.match(w, /netOfflineLine\(/);
    assert.match(w, /netBackOnlineLine\(/);
    assert.match(w, /waitUntilOnline\(/);
    assert.match(w, /localModelIdsCache = null;/);
  });
});

describe('prime：网络错误不 SPLIT、不 swap、不 GAVE UP，等网络回来从同一块继续', () => {
  const loop = between(M, 'async function primeHistoryPlanned(', '// Success is the ONLY thing that clears the flag.');
  test('失败计数走 notePrimeFailure（断网 / 模型不可用不计入，行为见 netOffline.test.ts）；笼统 Internal error 看 kiro-cli 日志', () => {
    assert.match(loop, /const step = notePrimeFailure\(\{ sameChunkFailures, busyWaits, offlineRounds, modelWaits \}, \{ stillBusy, kind \}\);/);
    assert.match(loop, /const offline = step\.route === 'net-wait';/);
    assert.match(loop, /kind = classifyWithCliLog\(msg, cliWhy\);/);
    assert.doesNotMatch(loop, /PRIME_MAX_OFFLINE_ROUNDS|offlineRounds < /, '断网不设轮数上限');
  });
  test('模型不可用没换成：按退避重试原模型、continue，不进 primeVerdict', () => {
    const b = between(loop, "if (step.route === 'model') {", 'const verdict = primeVerdict({');
    assert.match(b, /const wait = modelRetryDelayMs\(modelWaits\);[\s\S]*await cancellableSleep\(wait, [\s\S]*continue;\s*\}\s*$/);
  });
  test('offline 分支在换模型和 primeVerdict（拆块 / 放弃）之前，只等网络、不动游标、continue 同一块', () => {
    const at = loop.indexOf('if (offline) {');
    assert.ok(at > 0);
    /* 等网络那一段（没登录 / 停止这两条收场分支另有测试，netNotLoggedIn.test.ts）：只等、不动游标、不换模型、不拆块 */
    const end = loop.indexOf('if (entry.primeNetWaitStopped) {', at);
    const body = loop.slice(loop.indexOf('entry.primeNetWaiting = true;', at), end);
    assert.ok(body.length > 0);
    /* 没停：continue 同一块（游标没动） */
    assert.match(loop.slice(end, loop.indexOf('continue;', end) + 'continue;'.length), /\n\s*\}\s*continue;$/);
    /* 重建挂在这个执行器上：探它自己的 profile（被换掉时 cancelled） */
    assert.match(body, /waitForNetwork\(sessionId, \(\) => entry\.profile, 'prime'/);
    assert.match(body, /offlinePrimeText\(ms\)/);
    assert.doesNotMatch(body, /primeCursor|splice|swapSessionModel|primeVerdict|primeGaveUp/);
    assert.ok(at < loop.indexOf("if (step.route === 'model') {"), 'offline 先于换模型');
    assert.ok(at < loop.indexOf('const verdict = primeVerdict({'), 'offline 先于拆块 / 放弃');
  });
});

describe('换模型认准后端实际在用的模型', () => {
  test('换后端会话（recreateBackendSession）之后把 kiro 后端会话设回 entry.profile.model', () => {
    const r = between(M, 'async function recreateBackendSession(', '\n}\n');
    assert.match(r, /await alignBackendModel\(sessionId, entry, made\.sessionId, made,/);
    const a = between(M, 'async function alignBackendModel(', '\n}\n');
    assert.match(a, /const wanted = entry\.profile\.model;/);
    assert.match(a, /needsModelAlign\(\{ reported, wanted \}\)/);
    assert.match(a, /await entry\.client\.setSessionModel\(cliSessionId, wanted\);/);
    assert.match(a, /actual=.*profile=/);
    assert.match(read('main', 'acp-client.ts'), /sendRequest\('session\/set_model', \{ sessionId, modelId \}/);
  });

  test('attach / 换机器 / 换模型起的 kiro 执行器都挂上 armKiroModelAlign：之后每次 session/new 都按执行器的模型对齐（行为见 newSessionModelAlign.test.ts）', () => {
    const lines = M.split('\n');
    const kiroClients = lines.map((l, i) => (/^\s+const client = new AcpClient\((model|profile\.model), shellEnv, profile\.kiroAgent,/.test(l) ? i : -1)).filter((i) => i >= 0);
    assert.ok(kiroClients.length >= 5, `只找到 ${kiroClients.length} 处`);
    for (const i of kiroClients) assert.match(lines[i + 1], /armKiroModelAlign\(client, sessionId\);/, `index.ts:${i + 2}`);
    /* attach 的 resume 失败后新起（resumeOrFresh 的 newSession）用的就是 connectWithModelFallback 起的那个 client */
    const conn = between(M, 'async function connectWithModelFallback(', '\n}\n');
    assert.match(conn, /armKiroModelAlign\(client, sessionId\);/);
    assert.match(read('main', 'acp-client.ts'), /if \(this\.engine === 'kiro' && this\.onNewSessionModel && r\?\.sessionId\) await this\.alignNewSessionModel\(r\);/);
  });

  test('prime：failedModel 用报错里点名的；和 profile 不一致 → 设回 profile 的模型、不换模型', () => {
    const b = between(M, "if (step.route === 'model') {", 'const verdict = primeVerdict({');
    assert.match(b, /const failedModel = actualFailedModel\(\{ errorModel, backendModel: entry\.backendModel \?\? entry\.client\.modelOfSession\(entry\.cliSessionId\), profileModel: entry\.profile\.model \}\);/);
    assert.match(b, /modelSwapPlan\(\{ errorModel, profileModel: entry\.profile\.model \}\) === 'realign'/);
    assert.match(b, /setSessionModel\(entry\.cliSessionId, entry\.profile\.model\)/);
    /* 对不上时候选为空 = 不换 */
    assert.match(b, /const candidates = errorModel && errorModel !== entry\.profile\.model \? \[\] : pickSwapCandidates\(/);
    assert.doesNotMatch(b, /const failedModel = entry\.profile\.model;/);
  });

  test('prompt：同样认准报错里的模型，对不上不换模型', () => {
    const b = between(M, "if (engineOf(entry.profile) === 'kiro' && isModelUnavailableError(text) && modelSwaps < MAX_MODEL_SWAPS) {", 'throw err;\n          } finally {');
    assert.match(b, /actualFailedModel\(/);
    /* 对不对得上由 promptModelStep（内部用 modelSwapPlan）判，行为见 netOffline.test.ts */
    assert.match(b, /const modelStep = promptModelStep\(\{ kind: failKind, errorModel, profileModel: entry\.profile\.model,/);
    const realignAt = b.indexOf("modelStep === 'realign'");
    const swapAt = b.indexOf('swapSessionModel(');
    assert.ok(realignAt > 0 && swapAt > realignAt, '先判对不对得上，再换模型');
  });
});

describe('prime 里换模型的候选和 attach 同一口径', () => {
  test('按本机 / 远端清单筛、跳过已证实跑不了的；没候选不换并在会话里说一句', () => {
    const b = between(M, "if (step.route === 'model') {", 'const verdict = primeVerdict({');
    assert.match(b, /pickSwapCandidates\(\{[\s\S]*order: MODEL_FALLBACK_ORDER,[\s\S]*await remotePreflight\(entry\.profile\.remote\)[\s\S]*await localModelIds\(\),[\s\S]*dead: deadModelsFor\(machineKeyOf\(entry\.profile\)\),/);
    assert.match(b, /if \(candidates\.length && tried\.size <= PRIME_MAX_MODEL_SWAPS\) \{/);
    assert.match(b, /noteInSession\(sessionId, trConcat\(entry\.primeLastError/);
  });
});

describe('重建 / 换模型结束后消息不悬空', () => {
  test('重建期间执行器被换掉（换模型）→ 等着的那条按新执行器重走（同一个 attempt，用户消息才会落盘）', () => {
    const b = between(M, 'const entryBeforePrime = entry;', '// The user opted out (Stop).');
    assert.match(b, /const afterPrime = postPrimeAction\(\{/);
    assert.match(b, /if \(afterPrime === 'resend-on-new-executor'\) \{/);
    assert.match(b, /return await sendPromptOnce\(sessionId, prompt, projectId, display, _model, attempt\);/);
  });
  test('重建中换了模型、auto-start 还占着 primeInFlight：结束时新执行器还欠着就再排一次', () => {
    const d = between(M, 'function drainPrimeQueue(): void {', 'function schedulePrime(');
    assert.match(d, /primeInFlight\.delete\(sessionId\);[\s\S]*now !== entry && now\.needsHistoryPrime[\s\S]*schedulePrime\(sessionId\);/);
  });
  test('渲染端：主进程报「没发出去」→ 标在消息上、给「重发」，不再插一个死气泡', () => {
    const U = read('renderer', 'hooks', 'useAcp.ts');
    assert.match(U, /\} else if \(isUnsentReport\(msg\)\) \{\s*[\s\S]{0,200}markUnsent\(sid!, userMessageId\);/);
    /* 「上一轮还在收尾，这条没发出」那句原来只进状态行、随即被 finally 清掉 */
    assert.match(U, /noteError\(sid, t\('⏳ The previous turn is still wrapping up, so this was not sent; resend it shortly'\)\);\s*markUnsent\(sid!, userMessageId\);/);
    const C = read('renderer', 'components', 'ChatArea.tsx');
    assert.match(C, /interruptedRerun\.unsent \? t\('Resend'\) : t\('Rerun'\)/);
    assert.match(read('renderer', 'App.tsx'), /unsent: unsentSessionIds\.includes\(sid\)/);
  });
  test('渲染端显示「网络断开，恢复后自动重发」', () => {
    const U = read('renderer', 'hooks', 'useAcp.ts');
    assert.match(U, /window\.kiroApi\.onNetStatus\?\.\(\(\{ sessionId: sid, offline, text \}\) => \{[\s\S]{0,120}if \(offline && text\) setSessionActivity\(sid, text\);/);
    assert.match(read('main', 'preload.ts'), /ipcRenderer\.on\('acp:net-status', handler\);/);
  });
});

describe('重建历史在等网络时按停止：结束这次发送，不发用户消息', () => {
  test('acp:cancel：重建在等网络 → 只标 primeNetWaitStopped，不设 primeAbandoned（不走「放弃重建、不带历史接着发」）', () => {
    const c = between(M, "ipcMain.handle('acp:cancel', async (", 'if (entry.priming) {');
    const at = c.indexOf("=== 'stop-prime-net-wait') {");
    assert.ok(at > 0);
    const branch = c.slice(at, c.indexOf('return { idle: false, stoppedNetWait: true };', at));
    assert.match(branch, /entry\.primeNetWaitStopped = true;/);
    assert.doesNotMatch(branch, /primeAbandoned/);
  });
  test('prime 的等网络认 primeNetWaitStopped，停了就以 netStopped 收场（不 continue 去发下一块）', () => {
    const loop = between(M, 'async function primeHistoryPlanned(', '// Success is the ONLY thing that clears the flag.');
    const b = between(loop, 'if (offline) {', "if (step.route === 'model') {");
    assert.match(b, /const primeCancelled = \(\) => !!entry\.primeAbandoned \|\| !!entry\.primeNetWaitStopped \|\|/);
    assert.match(b, /entry\.primeNetWaiting = true;/);
    assert.match(b, /if \(entry\.primeNetWaitStopped\) \{[\s\S]*return \{ ok: false, error: offlineUnsentText\('stopped', msg\), netStopped: true \}/);
  });
  test('sendPromptOnce：netStopped → 在「不带历史接着发」和用户消息落盘 / 发送之前就抛「没发出去」', () => {
    const b = between(M, 'const entryBeforePrime = entry;', '// Kiro CLI performs context compaction inside the active session/prompt');
    assert.match(b, /netStopped: \(primed as any\)\.netStopped,/);
    const stopAt = b.indexOf("if (afterPrime === 'unsent-net-stopped') {");
    const withoutAt = b.indexOf("if (afterPrime === 'proceed-without-history') {");
    const resendAt = b.indexOf("if (afterPrime === 'resend-on-new-executor') {");
    assert.ok(stopAt > 0 && withoutAt > stopAt && resendAt > stopAt, '先判停了等网络，再判别的');
    assert.match(b.slice(stopAt, resendAt), /throw new Error\(/);
    /* 用户消息落盘 / session/prompt 都在这段之后 */
    const fnFrom = M.indexOf('const entryBeforePrime = entry;');
    assert.ok(M.indexOf('store.appendMessage(sessionId, {', fnFrom) > fnFrom + b.length);
  });
});

import { PrepHolds, canEvict } from '../src/main/sendPrep.ts';
import { offlineUnsentText, isUnsentReport } from '../src/main/netOffline.ts';

describe('等网络的会话算占用：不被空闲回收、不算空闲', () => {
  test('行为：等网络期间占着 sendPrepHolds → 执行器容量回收（canEvict）跳过它；等完放开才能收', () => {
    const holds = new PrepHolds();
    const idleEntry = { busy: false };   // 内层 finally 已经把 busy 清掉了
    assert.equal(canEvict('s_wait', idleEntry, undefined, holds), true, '对照：不占住就会被当成空闲收掉');
    const release = holds.hold('s_wait');
    assert.equal(canEvict('s_wait', idleEntry, undefined, holds), false, '等网络时不能被回收');
    release();
    assert.equal(canEvict('s_wait', idleEntry, undefined, holds), true);
  });
  test('接线：offline 分支在等之前占住、在 finally 里统一放开；busyReasonFor / getBusySessions 认 netWaits', () => {
    const at = M.indexOf("const offlineText = `${err?.message || ''}${detail}`;");
    const body = M.slice(at, M.indexOf("const failKey = entry.cliSessionId || '';", at));
    const holdAt = body.indexOf('const releaseNetHold = sendPrepHolds.hold(sessionId);');
    const waitAt = body.indexOf('back = await waitForNetwork(');
    assert.ok(holdAt > 0 && waitAt > holdAt, '先占住再等');
    assert.match(body, /\} finally \{\s*if \(netWaits\.get\(sessionId\) === wait\) netWaits\.delete\(sessionId\);\s*releaseNetHold\(\);/);
    assert.match(between(M, 'function busyReasonFor(sessionId: string): BusyReason {', '\n}\n'), /if \(netWaits\.has\(sessionId\)\) return 'turn';/);
    assert.match(between(M, 'function getBusySessions(): BusySession[] {', '\n}\n'), /for \(const id of netWaits\.keys\(\)\) turns\.add\(id\);/);
    /* 容量回收用的就是 sendPrepHolds */
    assert.match(M, /if \(!canEvict\(id, e, excludeId, sendPrepHolds\)\) continue;/);
  });
});

describe('排队消息在等网络时按停止：不再重连重发、不放回队列，标「没发出去」+「重发」', () => {
  const U = read('renderer', 'hooks', 'useAcp.ts');
  const A = read('renderer', 'App.tsx');
  const q = between(U, 'const sendQueuedMessage = useCallback(async (', '\n  }, [');
  test('停止后主进程报的那句就是 isUnsentReport 认的（普通发送 / 重建两种等网络都是这一句）', () => {
    assert.equal(isUnsentReport(offlineUnsentText('stopped', 'dispatch failure')), true);
  });
  test('sendQueuedMessage：「没发出去」进不重连的那组（不 loadSession、不再 prompt）；气泡留着、标重发、抛给排空', () => {
    const cond = between(q, 'if (\n', ') {\n        deliveryError = firstError;');
    assert.match(cond, /\|\| isUnsentReport\(message\)/);
    const unsentAt = q.indexOf('if (deliveryError && isUnsentReport(String(deliveryError?.message || deliveryError))) {');
    assert.ok(unsentAt > 0);
    const undoAt = q.indexOf('undoOptimistic();', unsentAt);
    const branch = q.slice(unsentAt, q.indexOf('throw deliveryError;', unsentAt));
    assert.match(branch, /markUnsent\(sessionId, userMessageId\);/);
    assert.ok(undoAt < 0 || undoAt > unsentAt + branch.length, '没发出去那条不收回气泡');
  });
  test('App 排空：认出「没发出去」就不放回队列（在 setQueuesBySession 放回之前 return）', () => {
    const c = between(A, 'Promise.resolve(sendQueuedMessage(sessionId, deliveredContent, attachments, sendOpts))', '.finally(() => {');
    const unsentAt = c.indexOf('if (isUnsentReport(String(error?.message || error))) {');
    const requeueAt = c.indexOf('setQueuesBySession((prev) => {');
    assert.ok(unsentAt > 0 && requeueAt > unsentAt);
    assert.match(c.slice(unsentAt, requeueAt), /queueBackoffRef\.current\.ok\(sessionId\);\s*return;/);
  });
});

describe('prompt 内层：先认断网，再谈「连着空响应换模型」', () => {
  test('分类（含 kiro-cli 日志）在空响应换模型之前；offline 直接交给外层等网络，不 swap、不动 modelSwaps', () => {
    const at = M.indexOf('let failKind = classifyBackendError(text);');
    assert.ok(at > 0);
    const swapAt = M.indexOf("const swapped = await swapSessionModel(sessionId, failedModel, `prompt ${sessionId} 空响应`, triedModels);", at);
    const gateAt = M.indexOf("if (engineOf(entry.profile) === 'kiro' && isBareInternalError(text) && bareStreak >= POISONED_AFTER && !producedThisTurn", at);
    assert.ok(gateAt > at && swapAt > gateAt, '分类 → 闸 → 换模型');
    const head = M.slice(at, gateAt);
    assert.match(head, /failKind = classifyWithCliLog\(text, await cliErrorContext\(diagHost\(entry\.profile\.remote\)\)/);
    const offlineAt = head.indexOf("failKind === 'offline') {");
    assert.ok(offlineAt > 0);
    const branch = head.slice(offlineAt, head.indexOf('throw err;', offlineAt));
    assert.doesNotMatch(branch, /modelSwaps|emptySwaps|swapSessionModel/);
    assert.doesNotMatch(M.slice(at, gateAt), /modelSwaps\+\+/);
    /* 外层的断网分支在失败计数 / 换后端会话之前（见上面那组），所以这里交出去就是等网络、恢复后重发 */
    assert.ok(M.indexOf("const offlineText = `${err?.message || ''}${detail}`;", at) > swapAt);
  });
});

describe('prompt 内层：报错点名了不可用的模型 → 不走空响应换模型，先认准实际模型', () => {
  test('空响应换模型整段包在 failKind !== model-unavailable 里；模型分支先判 promptModelStep，modelSwaps++ 只在真换之前', () => {
    const wrapAt = M.indexOf("if (failKind !== 'model-unavailable') {");
    assert.ok(wrapAt > 0);
    const emptyAt = M.indexOf("if (engineOf(entry.profile) === 'kiro' && isBareInternalError(text) && bareStreak >= POISONED_AFTER && !producedThisTurn", wrapAt);
    const closeAt = M.indexOf('}   // failKind !== model-unavailable', wrapAt);
    const modelAt = M.indexOf("if (engineOf(entry.profile) === 'kiro' && isModelUnavailableError(text) && modelSwaps < MAX_MODEL_SWAPS) {", wrapAt);
    assert.ok(emptyAt > wrapAt && closeAt > emptyAt && modelAt > closeAt, '空响应换模型在包裹里，模型分支在包裹外');
    const b = M.slice(modelAt, M.indexOf("const swapped = await swapSessionModel(sessionId, failedModel, `prompt ${sessionId}`, triedModels);", modelAt));
    const stepAt = b.indexOf('const modelStep = promptModelStep({ kind: failKind,');
    const reportAt = b.indexOf("if (modelStep === 'report') throw err;");
    const realignAt = b.indexOf("if (modelStep === 'realign' && entry.cliSessionId) {");
    const countAt = b.indexOf('modelSwaps++;');
    assert.ok(stepAt > 0 && reportAt > stepAt && realignAt > reportAt && countAt > realignAt, '先判 → 对不上只对齐 / 照实报 → 真换才计次');
    assert.equal(b.split('modelSwaps++;').length - 1, 1, '只在真换之前计一次');
  });
});
