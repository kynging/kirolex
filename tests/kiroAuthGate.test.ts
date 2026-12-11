import assert from 'node:assert/strict';
import { describe, test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isKiroNotLoggedInError, kiroNotLoggedInText, kiroLocalNotLoggedInLine, KiroAuthGate } from '../src/main/kiroAuthGate.ts';
import { resumeOrFresh } from '../src/main/attachCancel.ts';
import { isUnsentReport } from '../src/main/netOffline.ts';
import { sanitizeRendererDiag, RENDERER_LOG_SCOPES } from '../src/main/rendererDiag.ts';
import { kiroLoginOffer, kiroLoginLogLine } from '../src/renderer/kiroLoginView.ts';
import { setUiLang } from '../src/main/uiText.ts';
import { AcpClient, setLocalKiroBin } from '../src/main/acp-client.ts';

/**
 * 第 3 轮（2026-12-12，Mac 本机 kiro-cli 3.10.2 没登录）：attach 报 kiro-cli 原文
 * `Authentication required. Not logged in. Set the KIRO_API_KEY environment variable or run \`kiro-cli login\` first. …`，
 * 会话里只有这句英文、没有「登录 kiro」卡片（卡片只认远端预检那句），attach 还一次次重试同样失败。
 */
const RAW = 'Authentication required. Not logged in. Set the KIRO_API_KEY environment variable or run `kiro-cli login` first. Then reconnect to start the Kiro agent.';
const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
const between = (s: string, a: string, b: string) => {
  const i = s.indexOf(a);
  assert.ok(i >= 0, `找不到锚点：${a}`);
  const j = s.indexOf(b, i + a.length);
  assert.ok(j > i, `找不到结束锚点：${b}`);
  return s.slice(i, j);
};

describe('认出 kiro-cli 没登录，换成统一说法', () => {
  test('kiro-cli 原文 → 没登录；别的 -32000 / 笼统错误不算', () => {
    assert.equal(isKiroNotLoggedInError({ message: RAW }), true);
    assert.equal(isKiroNotLoggedInError(RAW), true);
    assert.equal(isKiroNotLoggedInError({ message: 'Internal error', data: RAW }), true, 'data 里的原文也认');
    assert.equal(isKiroNotLoggedInError({ message: 'Internal error' }), false);
    assert.equal(isKiroNotLoggedInError({ message: 'Session is active in another process (PID 3)' }), false);
    assert.equal(isKiroNotLoggedInError({ message: 'dispatch failure' }), false, '断网不是没登录（仍走等网络）');
  });

  test('统一说法：本机 / 远端都让渲染层挂「登录 kiro」卡片（kiroLoginOffer），发送时算「没发出去」（isUnsentReport，不自己重连重发、可重发）', () => {
    for (const lang of ['zh', 'en'] as const) {
      setUiLang(lang);
      for (const text of [kiroNotLoggedInText(), kiroNotLoggedInText('tokyo-arm')]) {
        assert.equal(kiroLoginOffer(text), true, `${lang}: ${text}`);
        assert.equal(isUnsentReport(text), true, `${lang}: ${text}`);
      }
    }
    setUiLang('zh');
    assert.match(kiroNotLoggedInText(), /本机上的 kiro-cli 没登录/);
    assert.match(kiroNotLoggedInText('tokyo-arm'), /tokyo-arm 上的 kiro-cli 没登录/);
  });

  test('兜底：kiroLoginOffer 也认 kiro-cli 的原文（主进程没换说法的旧提示）；远端预检那句照旧认（第 2 轮不回退）', () => {
    assert.equal(kiroLoginOffer(RAW), true);
    assert.equal(kiroLoginOffer('kiro-cli on ec2-user@i-080b is not logged in. Click "Log in to kiro" on the card below'), true);
    assert.equal(kiroLoginOffer('Claude Code is not logged in on the machine running this session.'), false);
    assert.equal(kiroLoginOffer('Cannot connect to tokyo-arm'), false);
  });
});

describe('attach 因为没登录失败：不进重试循环', () => {
  const fail = () => Promise.reject(Object.assign(new Error(kiroNotLoggedInText()), { kiroNotLoggedIn: true }));

  test('resumeOrFresh：fatal 的错 → 不重试 resume、不新起后端会话，原样抛出', async () => {
    let resumes = 0;
    let fresh = 0;
    let gaveUp = 0;
    await assert.rejects(resumeOrFresh({
      tryResume: () => { resumes++; return fail(); },
      newSession: async () => { fresh++; return 'new'; },
      checkpoint: () => {},
      definitiveMiss: () => false,
      fatal: (e) => !!e?.kiroNotLoggedIn,
      onGiveUp: () => { gaveUp++; },
    }), /kiro-cli/);
    assert.equal(resumes, 1, '只试一次');
    assert.equal(fresh, 0, '不新起');
    assert.equal(gaveUp, 0);
  });

  test('对照：不是 fatal（例如笼统的 load 失败）照旧重试一次再新起；不给 fatal 是老行为', async () => {
    let resumes = 0;
    const r = await resumeOrFresh({
      tryResume: () => { resumes++; return Promise.reject(new Error('Internal error')); },
      newSession: async () => 'new-1',
      checkpoint: () => {},
      definitiveMiss: () => false,
      fatal: (e) => !!e?.kiroNotLoggedIn,
    });
    assert.deepEqual(r, { fresh: true, cliSessionId: 'new-1' });
    assert.equal(resumes, 2);
  });

  test('第二次 resume 才报没登录：也不新起', async () => {
    let n = 0;
    let fresh = 0;
    await assert.rejects(resumeOrFresh({
      tryResume: () => (++n === 1 ? Promise.reject(new Error('timeout')) : fail()),
      newSession: async () => { fresh++; return 'x'; },
      checkpoint: () => {},
      definitiveMiss: () => false,
      fatal: (e) => !!e?.kiroNotLoggedIn,
    }));
    assert.equal(fresh, 0);
  });

  test('闸：没登录确认一次之后 1 分钟内的 attach 直接挡下（不再起 kiro-cli）；登上（clear）/ 过了窗口就放开', () => {
    const g = new KiroAuthGate(60_000);
    assert.equal(g.blockedFor(0), null);
    g.block(1_000);
    assert.equal(g.blockedFor(5_000), 4_000);
    assert.equal(g.blockedFor(61_000), null, '过了窗口自己放开');
    g.block(100_000);
    g.clear();
    assert.equal(g.blockedFor(100_001), null);
  });
});

describe('日志', () => {
  test('[kiro-login] local not-logged-in / 卡片出现 / 登录完成 / 重连结果', () => {
    assert.equal(kiroLocalNotLoggedInLine('s_1787336819256_i1zjvo', 'attach'), '[kiro-login] local not-logged-in sessionId=s_1787336819256_i1zjvo where=attach');
    assert.equal(kiroLoginLogLine('card shown', { sessionId: 's1' }), '[kiro-login] card shown sessionId=s1');
    assert.equal(kiroLoginLogLine('login done', { machine: 'local' }), '[kiro-login] login done machine=local');
    assert.equal(kiroLoginLogLine('reconnect failed', { sessionId: 's1' }, 'Session not\nconnected'), '[kiro-login] reconnect failed sessionId=s1 Session not connected');
    /* 渲染层发过来的这一行主进程收（scope 白名单里有 kiro-login） */
    assert.ok((RENDERER_LOG_SCOPES as readonly string[]).includes('kiro-login'));
    assert.deepEqual(sanitizeRendererDiag({ scope: 'kiro-login', line: '[kiro-login] card shown sessionId=s1' }), { scope: 'kiro-login', line: '[kiro-login] card shown sessionId=s1' });
  });
});

/* 真的 AcpClient 对一个没登录的假 kiro：session/new / load 回 -32000 Authentication required —— 错误换成统一说法、标上 kiroNotLoggedIn */
const FAKE = String.raw`
let buf = '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const AUTH = { code: -32000, message: "Authentication required. Not logged in. Set the KIRO_API_KEY environment variable or run kiro-cli login first. Then reconnect to start the Kiro agent." };
process.stdin.on('data', (d) => {
  buf += d.toString(); const lines = buf.split('\n'); buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    if (m.method === 'session/new' || m.method === 'session/load') out({ jsonrpc: '2.0', id: m.id, error: AUTH });
  }
});
`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-auth-'));
fs.writeFileSync(path.join(dir, 'acp'), FAKE);
after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录 */ } });

describe('AcpClient：kiro 没登录的错误换成统一说法', () => {
  test('本机 kiro：session/new 和 session/load 都回「本机上的 kiro-cli 没登录…」并带 kiroNotLoggedIn，原文留在 data', async () => {
    setLocalKiroBin(process.execPath);
    const cwd = process.cwd();
    process.chdir(dir);
    let client: AcpClient;
    try {
      client = new AcpClient('m', process.env as Record<string, string>);
      await client.connect();
    } finally { process.chdir(cwd); }
    setUiLang('zh');
    try {
      for (const call of [() => client.newSession(dir), () => client.loadSession('old', dir)]) {
        await assert.rejects(call(), (e: any) => {
          assert.equal(e.message, kiroNotLoggedInText());
          assert.equal(e.kiroNotLoggedIn, true);
          assert.match(String(e.data), /Authentication required/);
          assert.equal(kiroLoginOffer(e.message), true);
          return true;
        });
      }
    } finally { await client!.disconnect(); }
  });
});

describe('接线', () => {
  const M = read('main', 'index.ts');
  test('attach：本机 kiro 起 kiro-cli 之前先看闸；resume 认 fatal；失败时关闸并记 [kiro-login]；连上 / 引擎状态登上了就放开', () => {
    const gateAt = M.indexOf('const ago = localKiroAuthGate.blockedFor(Date.now());');
    const connAt = M.indexOf('started = await connectWithModelFallback(profile, `attach ${sessionId}`', gateAt);
    assert.ok(gateAt > 0 && connAt > gateAt, '闸在起执行器之前');
    assert.match(M, /fatal: \(e\) => !!e\?\.kiroNotLoggedIn,/);
    assert.match(between(M, 'function noteLocalKiroAuthFailure(', '\n}\n'), /localKiroAuthGate\.block\(Date\.now\(\)\);\s*logger\.warn\('kiro-login', kiroLocalNotLoggedInLine\(sessionId, 'attach', /);
    assert.match(M, /noteLocalKiroAuthFailure\(sessionId, err\);[^\n]*\n\s*if \(!\(err instanceof MountDriftError\)\) logger\.warn\('attach', attachFailureLine/);
    assert.match(M, /localKiroAuthGate\.block\(Date\.now\(\)\);\s*logger\.warn\('kiro-login', kiroLocalNotLoggedInLine\(sessionId, 'prompt', /);
    const es = between(M, 'async function engineStatusesFor(', '\n}\n');
    assert.match(es, /x\.engine === 'kiro' && x\.state === 'ok'[\s\S]{0,120}localKiroAuthGate\.clear\(\);/);
    assert.match(M, /engineOf\(live\.profile\) === 'kiro' && !live\.profile\.remote\?\.sshHost\) localKiroAuthGate\.clear\(\);/);
    assert.match(read('main', 'acp-client.ts'), /const kiroNotLoggedIn = this\.engine === 'kiro' && isKiroNotLoggedInError\(msg\.error\);/);
  });

  test('渲染层：连接失败提示认得统一说法就挂 KiroLoginCard（target 为该会话，登上后自动重连）；卡片记三类日志', () => {
    const C = read('renderer', 'components', 'ChatArea.tsx');
    assert.match(C, /if \(isNotice && !offer && sessionId && kiroLoginOffer\(message\.content\)\) return <KiroLoginCard target=\{\{ sessionId \}\} compact \/>;/);
    const K = read('renderer', 'components', 'KiroLoginCard.tsx');
    assert.match(K, /reconnect: \(sid\) => reconnectAfterLogin\(sid, 'kiro'\)\.then\(\(r\) => \{\s*logKiroLogin\(r\.ok \? 'reconnect ok' : 'reconnect failed'/);
    assert.match(K, /logKiroLogin\('card shown', target\)/);
    assert.match(K, /logKiroLogin\('login done', target\)/);
    assert.match(read('main', 'preload.ts'), /scope: 'rendererlag' \| 'ctxmenu' \| 'ime' \| 'kiro-login'/);
    /* 发送时报没登录：useAcp 的「没发出去」那几处（isUnsentReport 认得统一说法）→ unsentWhy 挂登录卡片 + 标可重发 */
    const U = read('renderer', 'hooks', 'useAcp.ts');
    assert.match(between(U, 'const unsentWhy = (', '\n  };'), /if \(kiroLoginOffer\(msg\)\) mutateSessionMessages\(sid, \(prev\) => replaceConnectFailureNotices\(prev, connectFailureNotice\(/);
  });

  test('设置 → 机器 → 本机、新建会话 / 没有会话时的引擎状态面板：本机 kiro 没登录有「登录」按钮，点开就是 KiroLoginCard', () => {
    const P = read('renderer', 'components', 'EngineStatusPanel.tsx');
    assert.match(P, /\{s\?\.state === 'not-logged-in' && \(\s*<button[^>]*onClick=\{\(ev\) => \{ ev\.stopPropagation\(\); if \(e === 'kiro'\) setKiroLoginOpen\(\(v\) => !v\);/);
    assert.match(P, /\{e === 'kiro' && s\?\.state === 'not-logged-in' && kiroLoginOpen && \(/);
    assert.match(P, /<KiroLoginCard target=\{\{ machine \}\} compact/);
    assert.match(read('renderer', 'components', 'RemoteSettings.tsx'), /<EngineStatusPanel machine="local"/);
    assert.match(read('renderer', 'components', 'NoSessionState.tsx'), /<EngineStatusPanel machine="local"/);
    assert.match(read('renderer', 'App.tsx'), /<EngineStatusPanel\b/);
  });
});
