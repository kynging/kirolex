import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { orderTurns } from '../src/main/turnOrder.ts';
import { transcriptEntries, entriesText } from '../src/main/sessionLog.ts';

/*
  合并进来的消息按消息时间排、一问一答不拆开（用户 2026-12-16）。实测 kyn-desktop s_1792550941538_1eubnn（北京时间）：
  本机 17:49:04 问 ystgtc、17:51:18 答 a_…678813；Mac 17:49:54 问 dlpg1e、17:50:53 答 a_…653081。
  原来本机合并后是 ystgtc → dlpg1e → a_…678813 → a_…653081（两个问题挨着、两个回答顺序和实际时间相反）。
*/
export const Q1 = { id: 'user_1797414544849_ystgtc', role: 'user', content: '本机的问题', ts: 1797414544849 };
export const A1 = { id: 'a_1797414678813', role: 'assistant', content: '本机的回答', ts: 1797414678813, replyTo: Q1.id, replyComplete: true, turnUsage: { in: 10, out: 20 } };
export const Q2 = { id: 'user_1797414593955_dlpg1e', role: 'user', content: 'Mac 的问题', ts: 1797414593955 };
export const A2 = { id: 'a_1797414653081', role: 'assistant', content: 'Mac 的回答', ts: 1797414653081, replyTo: Q2.id, replyComplete: true };

const ent = (...ms: object[]) => transcriptEntries(ms.map((m) => `${JSON.stringify(m)}\n`).join('')).entries;
const ids = (es: Array<{ key: string }>) => es.map((e) => e.key);

describe('orderTurns：按问题的时间排组，回答跟着它回答的问题', () => {
  test('实测那四条：不管合并前是什么顺序，结果都是 ystgtc → a_…678813 → dlpg1e → a_…653081', () => {
    const want = [Q1.id, A1.id, Q2.id, A2.id];
    for (const order of [[Q1, Q2, A1, A2], [Q1, Q2, A2, A1], [Q2, A2, Q1, A1], [Q1, A1, Q2, A2], [Q2, Q1, A2, A1]]) {
      assert.deepEqual(ids(orderTurns(ent(...order))), want, order.map((m) => m.id).join(','));
    }
  });
  test('只挪行、不改行：replyComplete / turnUsage 原样留着；已经排好的原数组返回', () => {
    const out = orderTurns(ent(Q1, Q2, A1, A2));
    assert.deepEqual(JSON.parse(out.find((e) => e.key === A1.id)!.line), A1);
    const sorted = ent(Q1, A1, Q2, A2);
    assert.equal(orderTurns(sorted), sorted);
  });
  test('幂等：排过一次再排不变', () => {
    const once = orderTurns(ent(Q2, A2, { id: 'n1', role: 'assistant', content: '提示', ts: 5, kirolex: true }, Q1, A1));
    assert.deepEqual(ids(orderTurns(once)), ids(once));
  });
  test('同一轮的 steer / 补记 / KiroLex 提示 / 没 replyTo 的助手消息跟着它前面那条所在的那一轮；第一个问题之前的行留在最前面', () => {
    const head = { id: 'h0', role: 'assistant', content: '开场', ts: 1 };
    const steer = { id: 'st1', role: 'user', content: '补一句', ts: Q1.ts + 5, mergeIntoMessageId: Q1.id };
    const note = { id: 'note1', role: 'user', content: '⏳ 已排队', ts: Q1.ts + 6, kirolex: true };
    const usage = { id: 'u1', role: 'user', content: '', ts: A1.ts + 9, usageForMessageId: A1.id };
    const plain = { id: 'p1', role: 'assistant', content: '没有 replyTo 的老回答', ts: Q2.ts + 1 };
    const out = orderTurns(ent(head, Q1, steer, note, Q2, plain, A1, usage, A2));
    assert.deepEqual(ids(out), ['h0', Q1.id, 'st1', 'note1', A1.id, 'u1', Q2.id, 'p1', A2.id]);
  });
  test('ts 相同按 id 稳定排；没有 ts 的问题跟着它前面那一组', () => {
    const a = { id: 'user_b', role: 'user', content: 'b', ts: 100 };
    const b = { id: 'user_a', role: 'user', content: 'a', ts: 100 };
    assert.deepEqual(ids(orderTurns(ent(a, b))), ['user_a', 'user_b']);
    const noTs = { id: 'user_old', role: 'user', content: '老记录' };
    assert.deepEqual(ids(orderTurns(ent({ id: 'user_x', role: 'user', content: 'x', ts: 200 }, noTs, b))), ['user_a', 'user_x', 'user_old']);
  });
  test('坏行 / 没 id 的行跟着前面那一行', () => {
    const text = `${JSON.stringify(Q2)}\nnot json\n${JSON.stringify(Q1)}\n`;
    const out = orderTurns(transcriptEntries(text).entries);
    assert.equal(entriesText(out), `${JSON.stringify(Q1)}\n${JSON.stringify(Q2)}\nnot json\n`);
  });
});
