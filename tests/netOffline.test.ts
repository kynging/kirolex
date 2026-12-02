import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  classifyBackendError, isOfflineError, modelNameInError, netBackoffMs, NET_BACKOFF_MS, waitUntilOnline,
  pickSwapCandidates, modelSwapPlan, actualFailedModel, needsModelAlign, reportedModelOf, afterPrimeFailure,
  offlineResendAllowed, isUnsentReport, offlineUnsentText, netOfflineLine, netBackOnlineLine,
} from '../src/main/netOffline.ts';
import { setUiLang } from '../src/main/uiText.ts';

/**
 * 断网时本机 kiro 会话恢复不了（2026-12-02「发票」那次）：网络错误被当成「历史坏了」/「模型不可用」，
 * 乱换后端会话和模型，最后消息悬空。这里守的是：网络类错误单独分一类，其他照旧。
 */
describe('错误分类', () => {
  test('那次日志里的几种网络报错 → offline', () => {
    const cases = [
      'Internal error — Encountered an error in the response stream: An unknown error occurred: dispatch failure',
      'Failed to refresh builder id access token: dispatch failure … ConnectError("dns error")',
      'ConverseStreamError { kind: NoToken }',
      'error sending request for url (https://q.us-east-1.amazonaws.com/)',
      'hyper::Error(Connect, ConnectError("tcp connect error", Os { code: 61 }))',
      'Connection refused (os error 61)',
      'connect ECONNREFUSED 127.0.0.1:443',
      'getaddrinfo ENOTFOUND oidc.us-east-1.amazonaws.com',
      'connection timed out',
      'operation timed out',
      'timeout while connecting to the endpoint',
    ];
    for (const c of cases) assert.equal(classifyBackendError(c), 'offline', c);
  });

  test("「The model 'X' is not available」→ model-unavailable，并读得出模型名", () => {
    const msg = "Internal error — The model 'claude-opus-5.5' is not available. Please use '/model' to select a different model";
    assert.equal(classifyBackendError(msg), 'model-unavailable');
    assert.equal(modelNameInError(msg), 'claude-opus-5.5');
    assert.equal(modelNameInError('Internal error'), null);
  });

  test('其他 Internal error 保持原行为（other）', () => {
    for (const c of [
      'Internal error',
      'Internal error — Kiro failed to generate a response',
      'Internal error — err=EmptyResponse',
      'Prompt already in progress',
      'ValidationException: Input is too long',
    ]) {
      assert.equal(classifyBackendError(c), 'other', c);
      assert.equal(isOfflineError(c), false, c);
    }
  });
});

describe('等网络回来', () => {
  test('退避 5s → 10s → 30s → 60s 封顶', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 9].map(netBackoffMs), [5000, 10000, 30000, 60000, 60000, 60000]);
    assert.deepEqual([...NET_BACKOFF_MS], [5000, 10000, 30000, 60000]);
  });

  test('按退避探测，通了就返回 online', async () => {
    const slept: number[] = [];
    let probes = 0;
    const r = await waitUntilOnline({
      probe: async () => (++probes >= 3),
      sleep: async (ms) => { slept.push(ms); },
      cancelled: () => false,
    });
    assert.equal(r, 'online');
    assert.equal(probes, 3);
    assert.deepEqual(slept, [5000, 10000, 30000]);
  });

  test('探测抛错算没通；等的时候你按了停止 → cancelled', async () => {
    let stop = false;
    let probes = 0;
    const r = await waitUntilOnline({
      probe: async () => { probes++; if (probes === 2) stop = true; throw new Error('dns'); },
      sleep: async () => {},
      cancelled: () => stop,
    });
    assert.equal(r, 'cancelled');
    assert.equal(probes, 2);
  });
});

describe('换模型认准后端实际在用的模型', () => {
  test('报错里的模型名和 profile 不一致 → 不换模型（realign：把后端会话设回 profile 的模型）', () => {
    assert.equal(modelSwapPlan({ errorModel: 'claude-opus-5.5', profileModel: 'deepseek-3.2' }), 'realign');
    assert.equal(modelSwapPlan({ errorModel: 'deepseek-3.2', profileModel: 'deepseek-3.2' }), 'swap');
    assert.equal(modelSwapPlan({ errorModel: null, profileModel: 'deepseek-3.2' }), 'swap');
  });

  test('failedModel 用后端实际的：报错点名 > 后端会话报的 > profile', () => {
    assert.equal(actualFailedModel({ errorModel: 'claude-opus-5.5', backendModel: 'x', profileModel: 'deepseek-3.2' }), 'claude-opus-5.5');
    assert.equal(actualFailedModel({ errorModel: null, backendModel: 'glm-5', profileModel: 'deepseek-3.2' }), 'glm-5');
    assert.equal(actualFailedModel({ profileModel: 'deepseek-3.2' }), 'deepseek-3.2');
  });

  test('session/new 之后：报的模型和 profile 不一样 / 没报 → 设回 profile 的模型；一样就不设', () => {
    assert.equal(needsModelAlign({ reported: 'claude-opus-5.5', wanted: 'deepseek-3.2' }), true);
    assert.equal(needsModelAlign({ reported: null, wanted: 'deepseek-3.2' }), true);
    assert.equal(needsModelAlign({ reported: 'deepseek-3.2', wanted: 'deepseek-3.2' }), false);
    assert.equal(needsModelAlign({ reported: 'x', wanted: '' }), false);
    assert.equal(reportedModelOf({ sessionId: 's', models: { currentModelId: 'claude-opus-5.5' } }), 'claude-opus-5.5');
    assert.equal(reportedModelOf({ sessionId: 's' }), null);
  });
});

describe('重建历史里换模型的候选（和 attach 同一口径）', () => {
  const order = ['claude-opus-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra', 'deepseek-3.2', 'glm-5', 'minimax-m2.5'];
  test('跳过不在本机清单里的、已证实跑不了的、试过的', () => {
    const c = pickSwapCandidates({
      order,
      failed: 'deepseek-3.2',
      tried: new Set(['deepseek-3.2']),
      listed: ['grok-4.7', 'deepseek-3.2', 'minimax-m2.5', 'minimax-m2.1', 'glm-5', 'qwen3-coder-next'],
      dead: new Set(['claude-opus-5.5', 'gpt-5.6-sol', 'gpt-5.6-terra']),
    });
    assert.deepEqual(c, ['glm-5', 'minimax-m2.5']);
    assert.ok(!c.includes('gpt-5.6-sol') && !c.includes('gpt-5.6-terra'));
  });

  test('没有候选就不换（空数组）', () => {
    assert.deepEqual(pickSwapCandidates({ order, failed: 'deepseek-3.2', listed: ['deepseek-3.2'] }), []);
  });

  test('清单没问到（空）→ 不按清单筛，只跳过死模型', () => {
    assert.deepEqual(pickSwapCandidates({ order, failed: 'deepseek-3.2', listed: [], dead: new Set(['claude-opus-5.5']) }),
      ['gpt-5.6-sol', 'gpt-5.6-terra', 'glm-5', 'minimax-m2.5']);
  });
});

describe('消息不能悬空', () => {
  test('重建期间执行器被换掉（换模型）→ 自动重发；否则 / 次数用光 → 报「没发出去」', () => {
    assert.equal(afterPrimeFailure({ executorReplaced: true, attempt: 0, maxAttempts: 3 }), 'resend');
    assert.equal(afterPrimeFailure({ executorReplaced: true, attempt: 3, maxAttempts: 3 }), 'report-unsent');
    assert.equal(afterPrimeFailure({ executorReplaced: false, attempt: 0, maxAttempts: 3 }), 'report-unsent');
  });

  test('断网自动重发只一次，且出过字 / 跑过工具的不重发', () => {
    assert.equal(offlineResendAllowed({ producedText: false, toolsRan: 0, alreadyResent: false }), true);
    assert.equal(offlineResendAllowed({ producedText: true, toolsRan: 0, alreadyResent: false }), false);
    assert.equal(offlineResendAllowed({ producedText: false, toolsRan: 2, alreadyResent: false }), false);
    assert.equal(offlineResendAllowed({ producedText: false, toolsRan: 0, alreadyResent: true }), false);
  });

  test('「没发出去」两种语言都认得出（渲染端据此给「重发」）', () => {
    for (const lang of ['zh', 'en'] as const) {
      setUiLang(lang);
      assert.equal(isUnsentReport(offlineUnsentText('stopped', 'dispatch failure')), true, lang);
      assert.equal(isUnsentReport(offlineUnsentText('still-offline', 'dispatch failure')), true, lang);
    }
    setUiLang('zh');
    assert.equal(isUnsentReport('重建历史没完成（模型不可用），这条消息没发出。重建还在自动重试。'), true);
    assert.equal(isUnsentReport('History was not rebuilt (x), so this message was not sent. Send again to retry.'), true);
    assert.equal(isUnsentReport('Internal error'), false);
  });
});

describe('日志', () => {
  test('[net] offline / back online', () => {
    assert.match(netOfflineLine('s1', 'dispatch failure', 'prompt'), /^\[net\] offline sessionId=s1 .*reason=dispatch failure/);
    assert.match(netBackOnlineLine('s1', 'prime', 12_000), /^\[net\] back online sessionId=s1 where=prime after=12s/);
  });
});

import { classifyWithCliLog, notePrimeFailure, primeChunkOk, offlineRetryDelayMs, modelRetryDelayMs, type BackendErrorKind } from '../src/main/netOffline.ts';
import { primeVerdict } from '../src/main/primeRetry.ts';

describe('ACP 只报笼统 Internal error、kiro-cli 日志里才是网络错', () => {
  test('笼统 Internal error + 日志里的 dispatch failure / dns error / NoToken → offline', () => {
    for (const cli of [
      '连不上模型服务，检查网络/VPN。\u001ekiro-cli 日志：Failed to refresh builder id access token: dispatch failure … ConnectError("dns error")',
      "Can't reach the model service. Check your network/VPN. kiro-cli log: ConverseStreamError { kind: NoToken }",
    ]) {
      assert.equal(classifyWithCliLog('Internal error', cli), 'offline', cli);
      assert.equal(classifyWithCliLog('Internal error — Kiro failed to generate a response', cli), 'offline', cli);
    }
  });
  test('日志里不是网络错 / 没有日志 / ACP 不是笼统错误 → 照旧', () => {
    assert.equal(classifyWithCliLog('Internal error', 'kiro-cli log: err=EmptyResponse'), 'other');
    assert.equal(classifyWithCliLog('Internal error', ''), 'other');
    assert.equal(classifyWithCliLog('Internal error', null), 'other');
    /* 「已有一轮在跑」不是这次失败本身的病，日志里那条网络错不归给它 */
    assert.equal(classifyWithCliLog('Internal error: Prompt already in progress', 'dispatch failure'), 'other');
    /* ACP 自己点名了模型不可用：以它为准 */
    assert.equal(classifyWithCliLog("The model 'x' is not available", 'dispatch failure'), 'model-unavailable');
  });
});

/**
 * 按重建循环的真实顺序喂失败（index.ts primeHistoryPlanned 的 catch）：只有 route === 'verdict' 才进 primeVerdict（拆块 / 放弃）。
 * 守的是：断网多少轮、模型不可用又没换成多少轮，都不会拆块、不会 GAVE UP，一直重试同一块。
 */
describe('重建历史：断网 / 没候选的模型不可用，多少轮都不拆块、不放弃', () => {
  const run = (kinds: BackendErrorKind[], chunkChars = 16673) => {
    let c = primeChunkOk();
    const verdicts: string[] = [];
    const routes: string[] = [];
    for (const kind of kinds) {
      const step = notePrimeFailure(c, { stillBusy: false, kind });
      c = step.counters;
      routes.push(step.route);
      if (step.route === 'verdict') {
        verdicts.push(primeVerdict({ tries: c.sameChunkFailures, chunkChars, stillBusy: false, minChunkChars: 2000, splitAfter: 2, maxTries: 8, giveUpAtFloor: 3 }));
      }
    }
    return { c, verdicts, routes };
  };

  test('连着 20 轮网络错（超过原来的 6 轮上限）：一直 net-wait，失败次数 0，从不进拆块 / 放弃', () => {
    const r = run(Array(20).fill('offline'));
    assert.deepEqual(new Set(r.routes), new Set(['net-wait']));
    assert.equal(r.c.sameChunkFailures, 0);
    assert.equal(r.c.offlineRounds, 20);
    assert.deepEqual(r.verdicts, []);
    /* 探测说通了却还是网络错：多等的时间按退避封顶在 60s，第 7 轮以后也照样等，不转成普通失败 */
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 20].map(offlineRetryDelayMs), [0, 5000, 10000, 30000, 60000, 60000, 60000, 60000]);
  });

  test('连着 20 轮「模型不可用、没有可换的」：一直 model（按退避重试原模型），从不拆块 / 放弃', () => {
    const r = run(Array(20).fill('model-unavailable'));
    assert.deepEqual(new Set(r.routes), new Set(['model']));
    assert.equal(r.c.sameChunkFailures, 0);
    assert.deepEqual(r.verdicts, []);
    assert.deepEqual([1, 2, 3, 4, 10].map(modelRetryDelayMs), [5000, 10000, 30000, 60000, 60000]);
  });

  test('对照：其他错误照旧按 primeVerdict 拆块（原来的规则不变）', () => {
    const r = run(['other', 'other']);
    assert.deepEqual(r.verdicts, ['retry', 'split']);
  });

  test('后端还在收尾只记 busyWaits；一块成功计数清零', () => {
    const s = notePrimeFailure(primeChunkOk(), { stillBusy: true, kind: 'other' });
    assert.equal(s.counters.busyWaits, 1);
    assert.equal(s.counters.sameChunkFailures, 0);
    assert.deepEqual(primeChunkOk(), { sameChunkFailures: 0, busyWaits: 0, offlineRounds: 0, modelWaits: 0 });
  });
});

import { postPrimeAction, stopRoute } from '../src/main/netOffline.ts';

describe('重建历史在等网络时按停止：结束这次发送、不发用户消息，报「没发出去」', () => {
  const base = { ok: false, abandoned: false, executorReplaced: false, resendsUsed: 0, maxResends: 3 };
  test('停在重建的等网络上 → stop-prime-net-wait（不是放弃重建）；重建本身在跑 → abandon-prime；发送那层在等网络 → stop-net-wait', () => {
    assert.equal(stopRoute({ promptNetWaiting: false, priming: true, primeNetWaiting: true }), 'stop-prime-net-wait');
    assert.equal(stopRoute({ promptNetWaiting: false, priming: true, primeNetWaiting: false }), 'abandon-prime');
    assert.equal(stopRoute({ promptNetWaiting: true, priming: false, primeNetWaiting: false }), 'stop-net-wait');
    assert.equal(stopRoute({ promptNetWaiting: false, priming: false, primeNetWaiting: false }), 'other');
  });
  test('netStopped → unsent-net-stopped：不管别的状态如何都不进「发送」那几条路', () => {
    const sends = new Set(['proceed', 'proceed-without-history', 'resend-on-new-executor']);
    for (const abandoned of [false, true]) for (const executorReplaced of [false, true]) {
      const a = postPrimeAction({ ...base, netStopped: true, abandoned, executorReplaced });
      assert.equal(a, 'unsent-net-stopped');
      assert.ok(!sends.has(a));
    }
  });
  test('原来的语义不变：放弃重建 → 不带历史接着发；换了执行器 → 重走；没成 → 没发出去；成了 → 发', () => {
    assert.equal(postPrimeAction({ ...base, abandoned: true }), 'proceed-without-history');
    assert.equal(postPrimeAction({ ...base, executorReplaced: true }), 'resend-on-new-executor');
    assert.equal(postPrimeAction({ ...base, executorReplaced: true, resendsUsed: 3 }), 'report-unsent');
    assert.equal(postPrimeAction(base), 'report-unsent');
    assert.equal(postPrimeAction({ ...base, ok: true }), 'proceed');
    assert.equal(postPrimeAction({ ...base, ok: true, queued: true }), 'proceed');
    assert.equal(postPrimeAction({ ...base, skipped: true, ok: true }), 'proceed');
  });
});

/*
  之前已攒够笼统失败（bareFailStreak 到 POISONED_AFTER）、这次是断网：prompt 内层在「连着空响应换模型」之前先分类，
  offline 直接交给外层等网络（接线见 netOfflineWiring.test.ts「prompt 内层：先认断网」）。这里守的是那一步分类认得出两种形状。
*/
describe('之前已攒够笼统失败、这次是断网：先认出断网（不进空响应换模型）', () => {
  test('Internal error 附带 dispatch failure → offline，恢复后允许重发一次', () => {
    const acp = 'Internal error — Encountered an error in the response stream: An unknown error occurred: dispatch failure';
    assert.equal(classifyWithCliLog(acp, null), 'offline');
    assert.equal(offlineResendAllowed({ producedText: false, toolsRan: 0, alreadyResent: false }), true);
  });
  test('ACP 只有笼统 Internal error、真话在 kiro-cli 日志里（dns error / NoToken）→ offline', () => {
    assert.equal(classifyWithCliLog('Internal error — Kiro failed to generate a response', 'kiro-cli log: dispatch failure … ConnectError("dns error")'), 'offline');
    assert.equal(classifyWithCliLog('Internal error', 'kiro-cli log: ConverseStreamError { kind: NoToken }'), 'offline');
  });
  test('对照：真正的连着空响应（日志里是 EmptyResponse）仍是 other —— 照旧走空响应换模型', () => {
    assert.equal(classifyWithCliLog('Internal error — Kiro failed to generate a response', 'kiro-cli log: err=EmptyResponse'), 'other');
  });
});

import { promptModelStep } from '../src/main/netOffline.ts';

/*
  此前笼统失败已攒到 POISONED_AFTER，这次报的是「Internal error — The model 'claude-opus-5.5' is not available」、profile 是 deepseek-3.2：
  isBareInternalError 对它也成立，原来会先走空响应换模型、把 deepseek-3.2 换掉。现在分类出 model-unavailable 就不走空响应那条
  （接线见 netOfflineWiring.test.ts），进「认准实际模型」：对不上只对齐、不换、不计换模型次数。
*/
describe('攒够笼统失败后报错点名的模型和 profile 不一致：不换模型、不计换模型次数', () => {
  const text = "Internal error — The model 'claude-opus-5.5' is not available. Please use '/model' to select a different model";
  test('分类是 model-unavailable（不是空响应那类 other），点名的是 claude-opus-5.5', () => {
    assert.equal(classifyWithCliLog(text, 'kiro-cli log: err=EmptyResponse'), 'model-unavailable');
    assert.equal(modelNameInError(text), 'claude-opus-5.5');
  });
  test('对不上 → realign（两次），之后 report；任何时候都不是 swap', () => {
    const step = (realigns: number) => promptModelStep({ kind: classifyBackendError(text), errorModel: modelNameInError(text), profileModel: 'deepseek-3.2', realigns, maxRealigns: 2 });
    assert.deepEqual([0, 1, 2, 5].map(step), ['realign', 'realign', 'report', 'report']);
  });
  test('对照：点名的就是 profile 的模型 → swap（按回退链换，这时才计一次）；不是模型错 → not-model', () => {
    assert.equal(promptModelStep({ kind: 'model-unavailable', errorModel: 'deepseek-3.2', profileModel: 'deepseek-3.2', realigns: 0, maxRealigns: 2 }), 'swap');
    assert.equal(promptModelStep({ kind: 'model-unavailable', errorModel: null, profileModel: 'deepseek-3.2', realigns: 0, maxRealigns: 2 }), 'swap');
    assert.equal(promptModelStep({ kind: 'other', errorModel: null, profileModel: 'deepseek-3.2', realigns: 0, maxRealigns: 2 }), 'not-model');
  });
});
