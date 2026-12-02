import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { cancelMarksInterrupted, bottomBarFor } from '../src/renderer/unsentBar.ts';
import { isUnsentReport, offlineUnsentText } from '../src/main/netOffline.ts';

/**
 * 普通消息：断网 → 等网络时按停止 → 显示「没发出去 + 重发」→ 点重发。按 useAcp 的真实顺序走一遍状态
 * （cancelStream 先回来、prompt 的「没发出去」随后到；markUnsent / markInterrupted / rerunInterruptedTurn 的语义照 useAcp）。
 */
function sim() {
  const st = { streaming: true, interrupted: false, rerunOffer: null as string | null, unsent: false, reran: [] as string[] };
  const bar = () => bottomBarFor({ streaming: st.streaming, turnInterrupted: st.interrupted, rerunOffer: !!st.rerunOffer, unsent: st.unsent });
  const markUnsent = (msgId: string) => { st.interrupted = false; st.rerunOffer = msgId; st.unsent = true; };
  /* cancelStream：removeStreaming，然后只有该当「打断」时才 markTurnInterrupted */
  const stop = (res: any) => { st.streaming = false; if (cancelMarksInterrupted(res)) st.interrupted = true; };
  /* sendMessage 的 catch：认出「没发出去」→ markUnsent */
  const promptRejected = (msg: string, msgId: string) => { st.streaming = false; if (isUnsentReport(msg)) markUnsent(msgId); };
  /* 底栏「重发」：rerunInterruptedTurn → clearRerunOffer（连 unsent 一起清）→ rerun 那条 */
  const resend = () => { const id = st.rerunOffer!; st.rerunOffer = null; st.unsent = false; st.reran.push(id); st.streaming = true; };
  return { st, bar, stop, promptRejected, resend, markUnsent };
}

describe('普通消息断网 → 停止 → 显示重发 → 重发', () => {
  test('停了等网络（stoppedNetWait）不标中断；随后「没发出去」到了 → 底栏是「没发出去 + 重发」，点了就重发那条', () => {
    const s = sim();
    s.stop({ idle: true, stoppedNetWait: true });
    assert.equal(s.st.interrupted, false, '停了等网络不是打断了一轮');
    s.promptRejected(offlineUnsentText('stopped', 'dispatch failure'), 'user_1');
    assert.equal(s.bar(), 'unsent');
    s.resend();
    assert.deepEqual(s.st.reran, ['user_1']);
    assert.equal(s.bar(), null, '重发出去了：底栏收掉（这一轮在流式）');
  });
  test('就算中断状态先被标上（别的路径），markUnsent 会清掉它；「没发出去」也优先显示', () => {
    const s = sim();
    s.stop({ idle: false });   // 普通停止：标中断
    assert.equal(s.bar(), 'interrupted');
    s.promptRejected(offlineUnsentText('stopped', 'x'), 'user_2');
    assert.equal(s.st.interrupted, false);
    assert.equal(s.bar(), 'unsent');
    assert.equal(bottomBarFor({ streaming: false, turnInterrupted: true, rerunOffer: true, unsent: true }), 'unsent');
  });
  test('对照：普通停止、真在跑的那一轮 → 照旧是「被打断」；放弃等压缩不标中断', () => {
    assert.equal(cancelMarksInterrupted({}), true);
    assert.equal(cancelMarksInterrupted({ stoppedCompact: true }), false);
    assert.equal(bottomBarFor({ streaming: false, turnInterrupted: true, rerunOffer: false, unsent: false }), 'interrupted');
    assert.equal(bottomBarFor({ streaming: false, turnInterrupted: false, rerunOffer: true, unsent: false }), 'rerun');
    assert.equal(bottomBarFor({ streaming: true, turnInterrupted: true, rerunOffer: true, unsent: true }), null);
  });
});

describe('接线', () => {
  const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
  test('cancelStream：stoppedNetWait 不走 markTurnInterrupted；markUnsent 清中断覆盖状态', () => {
    const U = read('renderer', 'hooks', 'useAcp.ts');
    const c = U.slice(U.indexOf('const cancelStream = useCallback('), U.indexOf('const forceStop = useCallback('));
    assert.match(c, /if \(!cancelMarksInterrupted\(res\)\) return;\s*\n\s*markTurnInterrupted\(sessionForCancel\);/);
    const m = U.slice(U.indexOf('const markUnsent = (sid: string, msgId: string) => {'), U.indexOf('const clearRerunOffer = (sid: string) => {'));
    assert.match(m, /overwriteTargetRef\.current\.delete\(sid\);/);
    assert.match(m, /setInterruptedSessionIds\(/);
  });
  test('ChatArea：两条底栏都按 bottomBarFor 显示', () => {
    const C = read('renderer', 'components', 'ChatArea.tsx');
    assert.match(C, /\{\(bar === 'rerun' \|\| bar === 'unsent'\) && interruptedRerun && \(/);
    assert.match(C, /\{bar === 'interrupted' && \(/);
  });
});
