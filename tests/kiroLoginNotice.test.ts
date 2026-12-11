import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { needsKiroLoginNotice, withConnectFailureNotice, hasKiroLoginNotice } from '../src/renderer/kiroLoginNotice.ts';
import { isConnectFailureNotice, connectFailureNotice, historyBeforeNotice } from '../src/renderer/connectFailure.ts';
import { cleanIpcError } from '../src/renderer/sessionRequestStatus.ts';
import { kiroLoginOffer } from '../src/renderer/kiroLoginView.ts';
import { kiroNotLoggedInText } from '../src/main/kiroAuthGate.ts';
import { setUiLang } from '../src/main/uiText.ts';

/**
 * 第 13 轮（2026-12-12，Mac 85d2b65）：主进程已经把 attach 失败换成「本机上的 kiro-cli 没登录…」，会话里却没有「登录 kiro」卡片 ——
 * 启动 / 后台预热的 attach 失败只标红、不写连接失败提示；发送重连失败的判据不认 kiro。整份日志没有一条 `[kiro-login] card shown`。
 */
const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
const between = (s: string, a: string, b: string) => {
  const i = s.indexOf(a);
  assert.ok(i >= 0, `找不到锚点：${a}`);
  const j = s.indexOf(b, i + a.length);
  assert.ok(j > i, `找不到结束锚点：${b}`);
  return s.slice(i, j);
};
/* 渲染层收到的就是 Electron 包过一层的那句 */
const ipcWrapped = (msg: string) => new Error(`Error invoking remote method 'acp:load-session': Error: ${msg}`);
const history = [
  { id: 'u1', role: 'user', content: '新发票弄一下', timestamp: 1 },
  { id: 'a1', role: 'assistant', content: '好的', timestamp: 2 },
] as any[];

describe('失败原因认得「kiro-cli 没登录」→ 会话里放连接失败提示（ChatArea 挂登录卡片的条件）', () => {
  test('本机 / 远端的统一说法、中英文、经过 IPC 包装之后都认；别的原因不认', () => {
    for (const lang of ['zh', 'en'] as const) {
      setUiLang(lang);
      for (const text of [kiroNotLoggedInText(), kiroNotLoggedInText('tokyo-arm')]) {
        assert.equal(needsKiroLoginNotice(cleanIpcError(ipcWrapped(text))), true, `${lang}: ${text}`);
      }
    }
    setUiLang('zh');
    assert.equal(needsKiroLoginNotice(cleanIpcError(ipcWrapped('Cannot connect to tokyo-arm'))), false);
    assert.equal(needsKiroLoginNotice(cleanIpcError(ipcWrapped('Claude Code is not logged in on the machine running this session.'))), false);
  });

  test('模拟启动预热 attach 抛出「本机上的 kiro-cli 没登录…」：后台会话先读历史，再放提示 → 历史还在、有一条 connectFailureNotice 且 kiroLoginOffer 为真', async () => {
    setUiLang('zh');
    const err = ipcWrapped(kiroNotLoggedInText());
    const why = cleanIpcError(err);
    assert.equal(needsKiroLoginNotice(why), true);
    /* useAcp.noteConnectFailure 的顺序：没缓存的后台会话先 historyBeforeNotice 读盘，再 withConnectFailureNotice */
    const seeded = await historyBeforeNotice(undefined, async () => history as any);
    const msgs = withConnectFailureNotice((seeded || []) as any, why, 10, 'zh');
    assert.deepEqual(msgs.slice(0, 2).map((m: any) => m.id), ['u1', 'a1'], '历史没丢');
    const notices = msgs.filter((m: any) => isConnectFailureNotice(m));
    assert.equal(notices.length, 1);
    assert.equal(kiroLoginOffer(notices[0].content), true);
    assert.equal(hasKiroLoginNotice(msgs), true);
  });

  test('模拟发送时重连失败（同一句）：放的也是带卡片的连接失败提示，不是一个答不了的错误气泡；再失败一次只换不叠', () => {
    const why = cleanIpcError(ipcWrapped(kiroNotLoggedInText()));
    const once = withConnectFailureNotice(history as any, why, 10, 'zh');
    const twice = withConnectFailureNotice(once, why, 20, 'zh');
    assert.equal(twice.filter((m: any) => isConnectFailureNotice(m)).length, 1, '只留一条');
    assert.equal(hasKiroLoginNotice(twice), true);
    /* 对照：普通错误气泡不是连接失败提示，挂不了卡片 */
    assert.equal(hasKiroLoginNotice([...history, { id: 'err_1', role: 'assistant', content: `⚠️ ${why}`, timestamp: 3 }] as any), false);
    /* 旧的「没连上」（别的原因）被这一次换掉 */
    const replaced = withConnectFailureNotice([...history, connectFailureNotice('Cannot connect', 5, 'zh')] as any, why, 10, 'zh');
    assert.equal(replaced.filter((m: any) => isConnectFailureNotice(m)).length, 1);
    assert.equal(hasKiroLoginNotice(replaced), true);
  });
});

describe('接线：每条 attach / 重连 / 发送路径失败时都放提示', () => {
  const U = read('renderer', 'hooks', 'useAcp.ts');
  test('helper：noteConnectFailure 标红、后台会话先读历史再写；noteIfKiroLogin 只在 kiroLoginOffer 认得时放', () => {
    const n = between(U, 'const noteConnectFailure = async (sid: string, err: unknown): Promise<void> => {', '\n  };');
    assert.match(n, /markFailed\(sid\);/);
    const seedAt = n.indexOf('await historyBeforeNotice(');
    const writeAt = n.indexOf('mutateSessionMessages(sid, (cur) => withConnectFailureNotice(cur, why, Date.now(), uiLangNow()));');
    assert.ok(seedAt > 0 && writeAt > seedAt, '先读历史再写提示');
    assert.match(n, /if \(currentSessionRef\.current !== sid\)/);
    const k = between(U, 'const noteIfKiroLogin = (sid: string, err: unknown): boolean => {', '\n  };');
    assert.match(k, /if \(!needsKiroLoginNotice\(cleanIpcError\(err\)\)\) return false;\s*void noteConnectFailure\(sid, err\);/);
  });
  test('启动 / 后台预热的 attach 失败：标红之外放提示', () => {
    assert.match(U, /if \(!attachedIdsRef\.current\.has\(s\.id\)\) markFailed\(s\.id\);\s*\n\s*\/\*[^\n]*\*\/\s*\n\s*if \(!attachedIdsRef\.current\.has\(s\.id\)\) noteIfKiroLogin\(s\.id, err\);/);
  });
  test('点开会话（含红点会话、主进程闸挡着时立刻失败）：放提示，马上看到卡片', () => {
    const sw = between(U, 'const switchSession = useCallback(', 'switchSessionRef.current = switchSession;');
    assert.match(sw, /\} catch \(err\) \{\s*\/\/ Session might not be loadable[\s\S]{0,200}noteIfKiroLogin\(sessionId, err\);/);
  });
  test('侧栏预热（warmSession）：放提示', () => {
    const w = between(U, 'const warmSession = useCallback(', 'const warmSessionRef = useRef(warmSession);');
    assert.match(w, /\} catch \(err\) \{[\s\S]{0,120}noteIfKiroLogin\(sessionId, err\);/);
  });
  test('发送时重连失败：判据加上 kiroLoginOffer，走 noteConnectFailure（不是错误气泡）', () => {
    assert.match(U, /const why = cleanIpcError\(retryErr\);\s*if \(adapterInstallOffer\(why\) \|\| engineLoginOffer\(why\) \|\| kiroLoginOffer\(why\)\) \{\s*void noteConnectFailure\(sid!, retryErr\);\s*return;/);
  });
  test('换机器重连 / 装好后重连这两条原来就放提示（不回退）；ChatArea 挂卡片的条件、卡片记 card shown 都还在', () => {
    assert.match(between(U, 'const reconnectAfterRetarget = async (sessionId: string) => {', 'reconnectAfterRetargetRef.current = reconnectAfterRetarget;'), /replaceConnectFailureNotices\(cur, connectFailureNotice\(why, undefined, uiLangNow\(\)\)\)/);
    assert.match(between(U, 'const reconnectAfterInstall = async (', 'const reconnectAfterInstallRef = useRef(reconnectAfterInstall);'), /replaceConnectFailureNotices\(cur, connectFailureNotice\(why, undefined, uiLangNow\(\)\)\)/);
    assert.match(read('renderer', 'components', 'ChatArea.tsx'), /if \(isNotice && !offer && sessionId && kiroLoginOffer\(message\.content\)\) return <KiroLoginCard target=\{\{ sessionId \}\} compact \/>;/);
    assert.match(read('renderer', 'components', 'KiroLoginCard.tsx'), /logKiroLogin\('card shown', target\)/);
  });
});
