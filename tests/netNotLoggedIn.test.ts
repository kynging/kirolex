import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  waitUntilOnline, offlineRouteAfterLoginCheck, notLoggedInUnsentText, isUnsentReport, classifyWithCliLog,
  netNotLoggedInLine, netRetargetLine, offlineResendAllowed,
} from '../src/main/netOffline.ts';
import { kiroLoginOffer } from '../src/renderer/kiroLoginView.ts';
import { setUiLang } from '../src/main/uiText.ts';

/**
 * 第 2 轮（2026-12-11，远端 tokyo-arm）：kiro-cli `whoami` = Not logged in，每一轮报 `Internal error … dispatch failure`，
 * 被当成断网一直等（探测看预检的模型清单，没登录时为空 → 永远 still offline），同一时段预检已经报了 18 次 not-logged-in；
 * 两条会话切到 tokyo-ec2 之后，等待还拿着旧目标探测，会话一直「正忙」。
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

describe('没登录不算断网', () => {
  const DISPATCH = 'Internal error — Encountered an error in the response stream: An unknown error occurred: dispatch failure';

  test('dispatch failure 照旧分成网络类；预检 not-logged-in → 登录卡片，其他（ok / 连不上 / 问不出来）→ 照旧等网络', () => {
    assert.equal(classifyWithCliLog(DISPATCH, null), 'offline');
    assert.equal(offlineRouteAfterLoginCheck('not-logged-in'), 'login-card');
    /* 真断网（预检 unreachable）的现有行为不变 */
    assert.equal(offlineRouteAfterLoginCheck('unreachable'), 'wait-network');
    assert.equal(offlineRouteAfterLoginCheck('ok'), 'wait-network');
    assert.equal(offlineRouteAfterLoginCheck('unknown'), 'wait-network');
  });

  test('「没登录、没发出去」那句：渲染端两条判据都认（挂登录卡片 + 标可重发），中英两种都认', () => {
    for (const lang of ['zh', 'en'] as const) {
      setUiLang(lang);
      const text = notLoggedInUnsentText('tokyo-arm');
      assert.equal(kiroLoginOffer(text), true, `${lang}: 登录卡片`);
      assert.equal(isUnsentReport(text), true, `${lang}: 没发出去 + 重发`);
      assert.match(text, /tokyo-arm/);
    }
    setUiLang('zh');
  });

  test('已经在等网络时探测发现没登录：立刻结束（不再按退避循环）', async () => {
    let probes = 0;
    const slept: number[] = [];
    const r = await waitUntilOnline({
      probe: async () => { probes++; return probes >= 2 ? 'not-logged-in' : false; },
      sleep: async (ms) => { slept.push(ms); },
      cancelled: () => false,
    });
    assert.equal(r, 'not-logged-in');
    assert.equal(probes, 2);
    assert.deepEqual(slept, [5000, 10000]);
  });

  test('接线（prompt）：网络类错误先查登录，没登录就不进 waitForNetwork、抛「没登录、没发出去」', () => {
    const at = M.indexOf("const offlineText = `${err?.message || ''}${detail}`;");
    const body = M.slice(at, M.indexOf("const failKey = entry.cliSessionId || '';", at));
    /* 登录检查按会话当前的目标做（checkOnCurrentTarget：检查期间换了目标就丢掉重查） */
    assert.match(body, /const login = await checkOnCurrentTarget\(\{\s*check: \(\) => kiroLoginCheck\(currentProfile\(\)\),\s*targetKey: \(\) => netTargetKeyOf\(currentProfile\(\)\),/);
    const checkAt = body.indexOf("if (offlineRouteAfterLoginCheck(login.result) === 'login-card') {");
    const waitAt = body.indexOf('back = await waitForNetwork(');
    const holdAt = body.indexOf('netWaits.set(sessionId, wait);');
    assert.ok(checkAt > 0 && holdAt > checkAt && waitAt > checkAt, '先查登录，再登记等待 / 等网络');
    const branch = body.slice(checkAt, body.indexOf('}', checkAt));
    assert.match(branch, /logger\.warn\('net', netNotLoggedInLine\(machineLabelOf\(currentProfile\(\)\), sessionId, 'prompt'\)\);/);
    assert.match(branch, /throw new Error\(notLoggedInUnsentText\(machineLabelOf\(currentProfile\(\)\)\)\);/);
    /* 等着等着发现没登录：同一句 */
    assert.match(body, /if \(back === 'not-logged-in'\) throw new Error\(notLoggedInUnsentText\(machineLabelOf\(profileNow\(\)\)\)\);/);
  });

  test('接线（prime）：没登录 → 这次重建收场（primeGaveUp，不会一直正忙）、等着的那条不发（netStopped → 没发出去）', () => {
    const loop = between(M, 'async function primeHistoryPlanned(', '// Success is the ONLY thing that clears the flag.');
    const b = between(loop, 'if (offline) {', "if (step.route === 'model') {");
    assert.match(b, /entry\.primeGaveUp = true;[\s\S]*return \{ ok: false, error: notLoggedInUnsentText\(machineLabelOf\(entry\.profile\)\), netStopped: true \}/);
    const checkAt = b.indexOf("if (offlineRouteAfterLoginCheck(primeLogin) === 'login-card') {");
    /* 检查期间执行器被换掉：不采信，回到循环顶上（按执行器换了收场） */
    assert.match(b, /const primeLogin = await kiroLoginCheck\(entry\.profile\);\s*\n\s*\/\*[^\n]*\*\/\s*\n\s*if \(sessionClients\.get\(sessionId\) !== entry\) \{[\s\S]{0,200}continue;\s*\}/);
    assert.ok(checkAt > 0 && checkAt < b.indexOf('entry.primeNetWaiting = true;'));
    assert.match(b, /if \(primeBack === 'not-logged-in'\) return notLoggedIn\(\);/);
  });

  test('接线：预检失败带上判定；登录检查远端看预检、本机看 whoami（本机连端点都不通时不下没登录的结论）', () => {
    assert.match(M, /throw Object\.assign\(new Error\(verdict\.message\), \{ preflightCode: verdict\.code \}\);/);
    const c = between(M, 'async function kiroLoginCheck(', '\n}\n');
    assert.match(c, /await remotePreflight\(profile\.remote, \{ force: true \}\)/);
    assert.match(c, /code === 'not-logged-in' \? 'not-logged-in' : code === 'unreachable' \? 'unreachable' : 'unknown'/);
    assert.match(c, /engineStatusesFor\('local', true\)/);
    assert.match(c, /\(await probeHttpsReachable\(\)\) \? 'not-logged-in' : 'unreachable'/);
    const p = between(M, 'async function netProbeFor(', '\n}\n');
    assert.match(p, /err\?\.preflightCode === 'not-logged-in' \? 'not-logged-in' : false/);
  });

  test('渲染端：没登录那句 → 会话里挂「登录 kiro」卡片（连接失败提示那条）+ 标没发出去 / 重发', () => {
    const U = read('renderer', 'hooks', 'useAcp.ts');
    const f = between(U, 'const unsentWhy = (sid: string | null | undefined, msg: string) => {', '\n  };');
    assert.match(f, /if \(kiroLoginOffer\(msg\)\) mutateSessionMessages\(sid, \(prev\) => replaceConnectFailureNotices\(prev, connectFailureNotice\(msg, undefined, uiLangNow\(\)\)\)\);/);
    /* 三处「没发出去」都走它（普通发送、重连后重发、排队发送） */
    assert.equal(U.split('unsentWhy(').length - 1, 3, '调用 3 处');
    /* ChatArea 在连接失败提示上挂登录卡片的那一句还在（没改卡片本身） */
    assert.match(read('renderer', 'components', 'ChatArea.tsx'), /kiroLoginOffer\(message\.content\)\) return <KiroLoginCard target=\{\{ sessionId \}\} compact \/>;/);
  });

  test('日志行', () => {
    assert.equal(netNotLoggedInLine('tokyo-arm', 's1', 'prompt'), '[net] not offline: tokyo-arm not logged in -> login card sessionId=s1 where=prompt');
    assert.equal(netRetargetLine('s1', 'switch remote target', 'retargeted'), '[net] wait retargeted by switch-remote-target sessionId=s1');
    assert.equal(netRetargetLine('s1', 'switch-remote-target', 'cancelled'), '[net] wait cancelled by switch-remote-target sessionId=s1');
  });
});

describe('等网络时切换远端目标：按新目标探测、不再一直正忙', () => {
  /**
   * 按 index.ts waitForNetwork 的接法组装：探测每次现取「会话当前的 profile」，sleep 被 retargetNetWaits 的 wake 打断。
   * 旧目标 graviton 永远不通（没登录前的那种空清单），新目标 tokyo-ec2 是好的。
   */
  test('切到新目标 → 马上按新目标再探（不睡满 60s）→ online，未发出的那条按 offlineResendAllowed 可在新目标上重发一次', async () => {
    const session = { profile: { remote: { sshHost: 'graviton' } } };
    const wait: { cancelled: boolean; wake?: boolean } = { cancelled: false };
    const probed: string[] = [];
    const slept: number[] = [];
    let switched = false;
    const r = await waitUntilOnline({
      probe: async () => { const host = session.profile.remote.sshHost; probed.push(host); return host === 'tokyo-ec2'; },
      sleep: async (ms) => {
        slept.push(ms);
        /* 第三次等待中途切换远端（adoptExecutor → retargetNetWaits：换 profile、置 wake） */
        if (slept.length === 3 && !switched) { switched = true; session.profile = { remote: { sshHost: 'tokyo-ec2' } }; wait.wake = true; }
        if (wait.wake) wait.wake = false;   // 被叫醒：不睡满
      },
      cancelled: () => wait.cancelled,
    });
    assert.equal(r, 'online');
    assert.deepEqual(probed, ['graviton', 'graviton', 'tokyo-ec2'], '切换之后探的是新目标，不是进入等待时那一份');
    assert.equal(offlineResendAllowed({ producedText: false, toolsRan: 0, alreadyResent: false }), true);
  });

  test('切换期间会话没了 / 你按了停止 → cancelled（随后报没发出去，会话不再 busy）', async () => {
    const wait = { cancelled: false };
    let n = 0;
    const r = await waitUntilOnline({
      probe: async () => false,
      sleep: async () => { if (++n === 2) wait.cancelled = true; },
      cancelled: () => wait.cancelled,
    });
    assert.equal(r, 'cancelled');
  });

  test('接线：探测按会话当前 profile；执行器换了 / 换后端会话都叫醒等待；等完统一放开占用', () => {
    const w = between(M, 'async function waitForNetwork(', '\n}\n');
    assert.match(w, /profileNow: \(\) => AgentProfile,/);
    assert.match(w, /probe: \(\) => netProbeFor\(profileNow\(\)\),/);
    assert.match(w, /await cancellableSleep\(ms, \(\) => opts\.cancelled\(\) \|\| !!opts\.wake\?\.wake\);/);
    const at = M.indexOf("const offlineText = `${err?.message || ''}${detail}`;");
    const body = M.slice(at, M.indexOf("const failKey = entry.cliSessionId || '';", at));
    assert.match(body, /const profileNow = \(\) => sessionClients\.get\(sessionId\)\?\.profile \?\? enteredProfile;/);
    assert.match(body, /back = await waitForNetwork\(sessionId, profileNow, 'prompt',/);
    assert.match(body, /wake: wait,/);
    /* 结束（回来了 / 停了 / 没登录 / 会话没了）都在 finally 里放开占用、广播不忙 */
    assert.match(body, /\} finally \{\s*if \(netWaits\.get\(sessionId\) === wait\) netWaits\.delete\(sessionId\);\s*releaseNetHold\(\);\s*emitNetStatus\(sessionId, false\);\s*emitSessionBusy\(sessionId\);/);
    const adopt = between(M, 'function adoptExecutor(sessionId: string, entry: SessionEntry, what: string): void {', '\n}\n');
    assert.match(adopt, /sessionClients\.set\(sessionId, entry\);\s*\n\s*\/\*[^\n]*\*\/\s*\n\s*retargetNetWaits\(sessionId, what, previous\);/);
    assert.match(adopt, /entry\.primeNetWaiting = false;/);
    assert.match(between(M, 'async function recreateBackendSession(', '\n}\n'), /retargetNetWaits\(sessionId, trigger\);/);
    const rt = between(M, 'function retargetNetWaits(', '\n}\n');
    assert.match(rt, /w\.wake = true; logger\.info\('net', netRetargetLine\(sessionId, trigger, 'retargeted'\)\);/);
    assert.match(rt, /netRetargetLine\(sessionId, trigger, 'cancelled'\)/);
    /* 切换远端目标就是 adoptExecutor(…, 'switch remote target') */
    assert.match(M, /adoptExecutor\(sessionId, nextEntry, 'switch remote target'\);/);
    /* prime 的等网络挂在旧执行器上：换掉就 cancelled（新执行器自己重建，等着的那条按新执行器重走） */
    const loop = between(M, 'async function primeHistoryPlanned(', '// Success is the ONLY thing that clears the flag.');
    assert.match(loop, /const primeCancelled = \(\) => !!entry\.primeAbandoned \|\| !!entry\.primeNetWaitStopped \|\| sessionClients\.get\(sessionId\) !== entry;/);
  });
});

describe('切换之后才回来的旧探测结果：丢掉，按新目标马上重探', () => {
  /**
   * 探测是异步的（远端预检一次几秒）：对 tokyo-arm 的探测还在路上时切到 tokyo-ec2，旧结果随后才回来。
   * probe 每次按「当前目标」发出（index.ts netProbeFor(profileNow())），targetKey 同样现取。
   */
  function harness(results: Record<string, Array<boolean | 'not-logged-in'>>) {
    const session = { target: 'tokyo-arm' };
    const probed: string[] = [];
    const stale: string[] = [];
    let release: (() => void) | null = null;
    const probe = (): Promise<boolean | 'not-logged-in'> => {
      const host = session.target;
      probed.push(host);
      const r = results[host].shift() ?? false;
      /* 对旧目标的第一次探测挂住，等测试切完目标再放它回来 */
      if (host === 'tokyo-arm' && probed.length === 1) return new Promise((res) => { release = () => res(r); });
      return Promise.resolve(r);
    };
    return { session, probed, stale, probe, releaseOld: () => release?.() };
  }

  test('旧目标的 not-logged-in 在切换后才回来 → 不采信；新目标（已登录）重探 → online（随后在新目标上重发）', async () => {
    const h = harness({ 'tokyo-arm': ['not-logged-in'], 'tokyo-ec2': [true] });
    const done = waitUntilOnline({
      probe: h.probe,
      sleep: async () => {},
      cancelled: () => false,
      targetKey: () => h.session.target,
      onStale: (from, to, result) => h.stale.push(`${from}->${to}:${result}`),
    });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.probed, ['tokyo-arm'], '旧探测还在路上');
    h.session.target = 'tokyo-ec2';   // 切换远端目标
    h.releaseOld();                   // 旧结果这时才回来：not-logged-in
    assert.equal(await done, 'online');
    assert.deepEqual(h.stale, ['tokyo-arm->tokyo-ec2:not-logged-in']);
    assert.deepEqual(h.probed, ['tokyo-arm', 'tokyo-ec2'], '丢掉之后马上按新目标重探（没再睡一段）');
  });

  test('旧目标的 online 在切换后才回来 → 不采信；新目标没登录 → not-logged-in（说的是新目标）', async () => {
    const h = harness({ 'tokyo-arm': [true], 'tokyo-ec2': ['not-logged-in'] });
    const slept: number[] = [];
    const done = waitUntilOnline({
      probe: h.probe,
      sleep: async (ms) => { slept.push(ms); },
      cancelled: () => false,
      targetKey: () => h.session.target,
      onStale: (from, to, result) => h.stale.push(`${from}->${to}:${result}`),
    });
    await new Promise((r) => setImmediate(r));
    h.session.target = 'tokyo-ec2';
    h.releaseOld();
    assert.equal(await done, 'not-logged-in');
    assert.deepEqual(h.stale, ['tokyo-arm->tokyo-ec2:true']);
    assert.deepEqual(h.probed, ['tokyo-arm', 'tokyo-ec2']);
    assert.deepEqual(slept, [5000], '重探不额外睡');
  });

  test('没切换：结果照常采信（不给 targetKey 也是老行为）', async () => {
    assert.equal(await waitUntilOnline({ probe: async () => 'not-logged-in', sleep: async () => {}, cancelled: () => false, targetKey: () => 'tokyo-arm' }), 'not-logged-in');
    assert.equal(await waitUntilOnline({ probe: async () => true, sleep: async () => {}, cancelled: () => false }), 'online');
  });

  test('接线：waitForNetwork 给 targetKey（引擎 + 机器，按当前 profile 现取），丢掉旧结果时记一行', () => {
    const w = between(M, 'async function waitForNetwork(', '\n}\n');
    /* 键的内容（引擎 + 机器）在 netTargetKeyOf，见下面「同一个目标键」那条 */
    assert.match(w, /targetKey: \(\) => netTargetKeyOf\(profileNow\(\)\),/);
    assert.match(w, /onStale: \(from, to, result\) => logger\.info\('net', `\[net\] stale probe dropped sessionId=/);
  });
});

import { checkOnCurrentTarget } from '../src/main/netOffline.ts';

describe('进入等网络前那次登录检查：检查期间切换了目标，旧机器的结果丢掉、按新目标重查', () => {
  /* 对旧机器的登录检查挂住，测试切完目标再放它回来（远端预检一次几秒） */
  function harness(results: Record<string, string>) {
    const session = { target: 'tokyo-arm' };
    const checked: string[] = [];
    let release: (() => void) | null = null;
    const check = (): Promise<string> => {
      const host = session.target;
      checked.push(host);
      if (host === 'tokyo-arm' && checked.length === 1) return new Promise((res) => { release = () => res(results[host]); });
      return Promise.resolve(results[host]);
    };
    return { session, checked, check, releaseOld: () => release?.() };
  }

  test('旧机器的 not-logged-in 在切到已登录的新机器之后才回来 → 不采信；新机器查得 ok → 照旧进等网络（随后在新机器上重发）', async () => {
    const h = harness({ 'tokyo-arm': 'not-logged-in', 'tokyo-ec2': 'ok' });
    const stale: string[] = [];
    const done = checkOnCurrentTarget({ check: h.check, targetKey: () => h.session.target, onStale: (from, to, r) => stale.push(`${from}->${to}:${r}`) });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(h.checked, ['tokyo-arm'], '旧检查还在路上');
    h.session.target = 'tokyo-ec2';
    h.releaseOld();
    const got = await done;
    assert.equal(got.result, 'ok');
    assert.equal(got.target, 'tokyo-ec2');
    assert.equal(offlineRouteAfterLoginCheck(got.result as any), 'wait-network', '不提前结束这一轮');
    assert.deepEqual(stale, ['tokyo-arm->tokyo-ec2:not-logged-in']);
    assert.deepEqual(h.checked, ['tokyo-arm', 'tokyo-ec2']);
  });

  test('旧机器的 ok 回来时已经切到没登录的新机器 → 不采信；按新机器得到 not-logged-in（登录卡片说的是新机器）', async () => {
    const h = harness({ 'tokyo-arm': 'ok', 'tokyo-ec2': 'not-logged-in' });
    const done = checkOnCurrentTarget({ check: h.check, targetKey: () => h.session.target });
    await new Promise((r) => setImmediate(r));
    h.session.target = 'tokyo-ec2';
    h.releaseOld();
    const got = await done;
    assert.equal(got.result, 'not-logged-in');
    assert.equal(got.target, 'tokyo-ec2');
  });

  test('没切换：一次就采信', async () => {
    let n = 0;
    const got = await checkOnCurrentTarget({ check: async () => { n++; return 'not-logged-in'; }, targetKey: () => 'tokyo-arm' });
    assert.equal(got.result, 'not-logged-in');
    assert.equal(n, 1);
  });

  test('接线：等网络和登录检查用同一个目标键（引擎 + 机器）', () => {
    assert.match(between(M, 'function netTargetKeyOf(', '\n}\n'), /return `\$\{engineOf\(p\)\}\|\$\{p\.remote\?\.sshHost \|\| 'local'\}`;/);
    assert.match(between(M, 'async function waitForNetwork(', '\n}\n'), /targetKey: \(\) => netTargetKeyOf\(profileNow\(\)\),/);
  });
});

import { netProbeKind } from '../src/main/netOffline.ts';

describe('等网络时切到远端 Claude Code / Codex：按新引擎判断，不拿 kiro 的预检 / 登录状态卡住它', () => {
  test('探测方式按当前引擎选：kiro 远端看预检、kiro 本机看端点 + whoami、Claude Code / Codex 新执行器起来就算可用', () => {
    assert.equal(netProbeKind('kiro', true), 'kiro-remote-preflight');
    assert.equal(netProbeKind('kiro', false), 'kiro-local');
    assert.equal(netProbeKind('claude', true), 'executor-ok');
    assert.equal(netProbeKind('codex', true), 'executor-ok');
    assert.equal(netProbeKind('codex', false), 'executor-ok');
  });

  /**
   * 按 index.ts netProbeFor 的分派组装探测：等待中把会话从远端 kiro（tokyo-arm，断网）切到同一台 / 另一台机器上可用的 Codex，
   * 那台机器上的 kiro 没登录（预检会报 not-logged-in）或者根本没装（预检报 missing-tools）—— 都不该影响 Codex。
   */
  for (const kiroThere of ['not-logged-in', 'missing-tools'] as const) {
    test(`新目标是远端 Codex、那台机器的 kiro ${kiroThere} → online（随后在 Codex 上重发一次），不出登录卡片、不一直等`, async () => {
      const session = { engine: 'kiro', host: 'tokyo-arm' };
      const kiroPreflight: Record<string, string> = { 'tokyo-arm': 'unreachable', 'tokyo-ec2': kiroThere };
      const preflightCalls: string[] = [];
      const probe = async (): Promise<boolean | 'not-logged-in'> => {
        const kind = netProbeKind(session.engine, true);
        if (kind === 'executor-ok') return true;
        preflightCalls.push(session.host);
        const code = kiroPreflight[session.host];
        return code === 'ok' ? true : code === 'not-logged-in' ? 'not-logged-in' : false;
      };
      let sleeps = 0;
      const r = await waitUntilOnline({
        probe,
        sleep: async () => { if (++sleeps === 2) { session.engine = 'codex'; session.host = 'tokyo-ec2'; } },
        cancelled: () => false,
        targetKey: () => `${session.engine}|${session.host}`,
      });
      assert.equal(r, 'online');
      assert.deepEqual(preflightCalls, ['tokyo-arm'], '切到 Codex 之后不再跑 kiro 的预检');
      assert.equal(offlineResendAllowed({ producedText: false, toolsRan: 0, alreadyResent: false }), true);
    });
  }

  test('接线：netProbeFor 先按引擎分派；登录检查对非 kiro 不下「没登录」', () => {
    const p = between(M, 'async function netProbeFor(', '\n}\n');
    const kindAt = p.indexOf('const kind = netProbeKind(engineOf(profile), !!profile.remote?.sshHost);');
    assert.ok(kindAt > 0 && kindAt < p.indexOf('remotePreflight('), '先看引擎，再决定跑不跑 kiro 的预检');
    assert.match(p, /if \(kind === 'executor-ok'\) return true;/);
    assert.match(between(M, 'async function kiroLoginCheck(', '\n}\n'), /if \(engineOf\(profile\) !== 'kiro'\) return 'unknown';/);
    /* 'unknown' → 照旧进等网络（不出登录卡片） */
    assert.equal(offlineRouteAfterLoginCheck('unknown'), 'wait-network');
  });
});
