/**
 * transcript 里**同一个用户消息 id 出现两次**（中断后重发复用了原 id，老版本又追加了一行）——
 * 「切会话后别的会话的消息残留在聊天区」（2026-12-11，Mac，会话 s_1787652926969_0d8mpo 第 602 / 607 行）。
 *
 * 两条一模一样的 key（`${sid}:${id}`）是兄弟节点时，React 换列表会漏删其中一个：那一组（原消息 + 三条追加指令）
 * 留在 `.chat-messages` 里，之后切到哪条会话都挂着。实测（真起应用，`.agent-board/repro/dupKeyRepro.mjs`）：
 * Stripe → B → Stripe → B → 空会话，空会话里出现了 Stripe 那一组。
 *
 * 这里守三件事：
 *   ① 读盘时同 id 的用户消息并成一条（重发：最后那份正文和时间，追加指令仍归它），显示 key 唯一；
 *   ② 重发路径不再往 transcript 里追加一个已经在里面的用户消息 id；
 *   ③ 消息列表按会话 id 整体重挂（就算哪天又出现重复 key，也带不到下一条会话）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseTranscriptText, parseTranscriptTextChunked, userLineAlreadyInTranscript } from '../src/main/transcriptParse.ts';
import { decidePromptDedupe, messageIdStatusInText } from '../src/main/promptDedupe.ts';
import { userTurnBubbles } from '../src/renderer/steerSplit.ts';
import { uniqueKeys } from '../src/renderer/uniqueKeys.ts';

const X = 'user_1789108828319_ors3tj';
const BASE = '重命名为Stripe_AI_AWS.pptx并放到downloads根目录。把之前的东西都删了';
const lines = (rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** 和那条会话同一个形状：原消息、三条并进它的追加指令、一条提示、同 id 重发、回复 */
const stripe = (resendContent: string) => lines([
  { id: 'user_a0', role: 'user', content: '早先的问题', ts: 1000 },
  { id: 'msg_a0', role: 'assistant', content: '早先的回答', ts: 1001, replyTo: 'user_a0', replyComplete: true },
  { id: X, role: 'user', content: BASE, ts: 1789108828326 },
  { id: 'steer_1', role: 'user', content: '追加 1', ts: 1789108840000, mergeIntoMessageId: X },
  { id: 'steer_2', role: 'user', content: '追加 2', ts: 1789108850000, mergeIntoMessageId: X },
  { id: 'steer_3', role: 'user', content: '追加 3', ts: 1789108860000, mergeIntoMessageId: X },
  { id: 'note_1', role: 'user', content: '⚠️ 这一轮被中断了，重发', ts: 1789109000000, kirolex: true },
  { id: X, role: 'user', content: resendContent, ts: 1789109057071 },
  { id: 'msg_done', role: 'assistant', content: '已经重命名并移动好了。', ts: 1789109100000, replyTo: X, replyComplete: true },
]);

test('① 同 id 的用户消息读出来只有一条：留在原位置，正文 / 时间取最后那份，三条追加指令仍归它', () => {
  /* 重发的正文 = 原文 + 已被吃掉的追加指令（consumedSteersText 用 \n 接） */
  const msgs = parseTranscriptText(stripe([BASE, '追加 1', '追加 2', '追加 3'].join('\n')));
  assert.deepEqual(msgs.map((m) => m.id), ['user_a0', 'msg_a0', X, 'note_1', 'msg_done']);
  const x = msgs.find((m) => m.id === X)!;
  assert.equal(x.ts, 1789109057071, '时间是重发那份的');
  assert.deepEqual(x.steerParts?.map((p) => p.id), ['steer_1', 'steer_2', 'steer_3']);
  const bubbles = userTurnBubbles({ id: x.id, content: x.content, timestamp: x.ts, steerParts: x.steerParts }, []);
  assert.deepEqual(bubbles.map((b) => [b.text, b.isSteer]), [[BASE, false], ['追加 1', true], ['追加 2', true], ['追加 3', true]]);
  /* 回复配对：回复指着的那条在、而且只有一条 */
  assert.equal(msgs.filter((m) => m.id === msgs.find((r) => r.id === 'msg_done')!.replyTo).length, 1);
});

test('① 重发只带了原文（老版本）：追加指令不丢，照旧挂在这一条后面', () => {
  const msgs = parseTranscriptText(stripe(BASE));
  const x = msgs.filter((m) => m.id === X);
  assert.equal(x.length, 1);
  const bubbles = userTurnBubbles({ id: x[0].id, content: x[0].content, timestamp: x[0].ts, steerParts: x[0].steerParts }, []);
  assert.deepEqual(bubbles.map((b) => b.text), [BASE, '追加 1', '追加 2', '追加 3']);
});

test('① 重发的正文换了拼法、已经包含全部追加指令：整条显示重发那份，不重复显示追加指令', () => {
  /* 只差空白：还是按边界拆开显示 */
  const spaced = parseTranscriptText(stripe(`${BASE}\n\n追加 1\n\n追加 2\n\n追加 3`)).filter((m) => m.id === X);
  assert.equal(spaced.length, 1);
  assert.deepEqual(spaced[0].steerParts?.map((p) => p.id), ['steer_1', 'steer_2', 'steer_3']);
  const resend = `${BASE}\n补充：追加 1、追加 2、追加 3`;
  const x = parseTranscriptText(stripe(resend)).filter((m) => m.id === X);
  assert.equal(x.length, 1);
  assert.equal(x[0].content, resend);
  assert.equal(x[0].steerParts, undefined);
});

test('① 重发之后再来的追加指令并进同一条；分片解析结果一样', async () => {
  const raw = stripe(BASE) + lines([{ id: 'steer_4', role: 'user', content: '追加 4', ts: 1789109200000, mergeIntoMessageId: X }]);
  const sync = parseTranscriptText(raw);
  const x = sync.filter((m) => m.id === X);
  assert.equal(x.length, 1);
  assert.deepEqual(x[0].steerParts?.map((p) => p.id), ['steer_1', 'steer_2', 'steer_3', 'steer_4']);
  const chunked = await parseTranscriptTextChunked(raw, { sliceMs: 0, yieldFn: async () => {} });
  assert.deepEqual(chunked, sync);
});

test('① 附件：两份的都留着（按路径去重）', () => {
  const a = { id: 'a1', name: 'a.png', path: '/tmp/a.png', isImage: true };
  const b = { id: 'b1', name: 'b.txt', path: '/tmp/b.txt' };
  const msgs = parseTranscriptText(lines([
    { id: X, role: 'user', content: BASE, ts: 1, attachments: [a] },
    { id: X, role: 'user', content: BASE, ts: 2, attachments: [a, b] },
  ]));
  assert.equal(msgs.length, 1);
  assert.deepEqual(msgs[0].attachments?.map((x) => x.path), ['/tmp/a.png', '/tmp/b.txt']);
});

test('① 不同 id 的、助手消息不受影响', () => {
  const msgs = parseTranscriptText(lines([
    { id: 'u1', role: 'user', content: 'a', ts: 1 },
    { id: 'u2', role: 'user', content: 'a', ts: 2 },
    { id: 'm1', role: 'assistant', content: 'x', ts: 3 },
    { id: 'm1', role: 'assistant', content: 'y', ts: 4 },
  ]));
  assert.deepEqual(msgs.map((m) => m.id), ['u1', 'u2', 'm1', 'm1']);
});

test('① 显示 key 唯一：重复的后几个加上序号，第一个不变', () => {
  assert.deepEqual(uniqueKeys(['s:a', 's:b', 's:a', 's:a']), ['s:a', 's:b', 's:a#2', 's:a#3']);
  assert.deepEqual(uniqueKeys(['s:a', 's:a#2', 's:a']), ['s:a', 's:a#2', 's:a#3']);
  const keys = uniqueKeys(['x', 'x', 'x#2', 'y', 'x']);
  assert.equal(new Set(keys).size, keys.length);
});

test('② 重发同一个 id：主进程判定不再落盘，appendMessage 的兜底也拦住', () => {
  const raw = lines([
    { id: X, role: 'user', content: BASE, ts: 1 },
    { id: 'steer_1', role: 'user', content: '追加 1', ts: 2, mergeIntoMessageId: X },
    { id: 'note_1', role: 'user', content: '中断', ts: 3, kirolex: true },
  ]);
  /* 「停止并切换」/ 自动恢复按原 id 重发（sameId）：盘上有、还没回 → 照发、不追加 */
  const status = messageIdStatusInText(raw, X);
  assert.equal(status, 'unanswered');
  assert.deepEqual(decidePromptDedupe({ explicitId: true, attempt: 0, status }), { action: 'send', persist: false });
  /* 兜底：不管哪条路径走到 appendMessage，同 id 的用户消息不再追加第二行 */
  assert.equal(userLineAlreadyInTranscript(raw, { id: X, role: 'user', content: BASE, ts: 9 }), true);
  assert.equal(userLineAlreadyInTranscript(raw, { id: 'note_1', role: 'user', content: '中断', ts: 9, kirolex: true }), true);
  /* 新 id、并进别的消息的事件行、助手消息、补记消耗：照常追加 */
  assert.equal(userLineAlreadyInTranscript(raw, { id: 'user_new', role: 'user', content: BASE, ts: 9 }), false);
  assert.equal(userLineAlreadyInTranscript(raw, { id: 'steer_2', role: 'user', content: '追加 2', ts: 9, mergeIntoMessageId: X }), false);
  assert.equal(userLineAlreadyInTranscript(raw, { id: X, role: 'assistant', content: 'x', ts: 9 } as any), false);
  /* id 只出现在别的字段里（mergeIntoMessageId / replyTo）不算 */
  assert.equal(userLineAlreadyInTranscript(lines([{ id: 's', role: 'user', content: 'x', ts: 1, mergeIntoMessageId: 'u9' }, { id: 'm', role: 'assistant', content: 'y', ts: 2, replyTo: 'u9' }]), { id: 'u9', role: 'user', content: 'z', ts: 3 }), false);
  /* 写到一半的最后一行不影响 */
  assert.equal(userLineAlreadyInTranscript(`${raw}{"id":"${X}","role":"us`, { id: 'user_new', role: 'user', content: 'x', ts: 9 }), false);
});

const src = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');

test('② 接线：appendMessage 追加用户消息之前先查同 id 是否已在 transcript 里', () => {
  const s = src('main', 'sessionStore.ts');
  const at = s.indexOf('export function appendMessage(');
  assert.ok(at >= 0);
  const body = s.slice(at, s.indexOf('\n}\n', at));
  const guard = body.indexOf('userMessageOnDisk(id, msg)');
  assert.ok(guard >= 0, 'appendMessage 里要先查 userMessageOnDisk');
  const helper = s.slice(s.indexOf('function userMessageOnDisk('), s.indexOf('function userMessageOnDisk(') + 600);
  assert.match(helper, /return userLineAlreadyInTranscript\(raw, msg\)/);
  assert.ok(guard < body.indexOf('fs.appendFileSync('), '要在追加之前查');
});

test('③ 消息列表按会话 id 整体重挂：分组列表包在一个 key = 会话 id 的容器里，组的 key 去重', () => {
  const s = src('renderer', 'components', 'ChatArea.tsx');
  const at = s.indexOf('{visibleGroups.map(');
  assert.ok(at >= 0);
  const before = s.slice(Math.max(0, at - 600), at);
  assert.match(before, /<div[^>]*className="chat-session-list"[^>]*key=\{`list:\$\{currentSessionId \?\? 'none'\}`\}/, '列表容器的 key 跟着会话 id 变');
  assert.match(s.slice(at, at + 1200), /key=\{visibleKeys\[/, '组的 key 用去重过的 visibleKeys');
  assert.match(s, /const visibleKeys = uniqueKeys\(visibleGroups\.map\(/);
  /* display: contents：不改版面（滚动容器还是 .chat-messages，切会话回原位置照旧） */
  const css = fs.readdirSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'styles')).map((f) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'styles', f), 'utf8')).join('\n');
  assert.match(css, /\.chat-session-list\s*\{\s*display:\s*contents;?\s*\}/);
});
