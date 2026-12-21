import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from '../src/main/acp-client.ts';
import { formatLogLine } from '../src/main/logger.ts';
import {
  capText, capErrorMessage, capStoredToolCalls, promptErrorTexts, shrinkToolUpdate,
  LOG_LINE_MAX, ERROR_TEXT_MAX, TOOL_UPDATE_STRING_MAX,
} from '../src/main/hugePayload.ts';
import { writeFailureBundle, _resetCooldown, BUNDLE_PROMPT_MAX } from '../src/main/failureBundle.ts';
import { LocalHost } from '../src/main/hostOps.ts';
import { saveFullToolOutput } from '../src/main/toolOutputCap.ts';

/*
 * 「读 PDF 返回 20MB base64，主进程卡死 100 多秒，整段原文还被写进日志」（2026-12-21，Mac）：
 * 一个工具结果 2000 万字符，后端回 422 时又把整段塞进错误消息。这里用同样大小的载荷守住：
 *   - ACP stdout 的逐行解析是线性的（原来每块都整段 split，平方级）；
 *   - 日志一行有上限；一轮出错时的 err.message / err.data 先截再用；诊断包有上限；
 *   - 发给界面的工具调用里超长字符串截掉、完整的落盘；界面带回来整份重写 transcript 时同样截。
 * 时间断言留了很宽的余量（修之前同样的输入在这台机器上是 5 秒以上，修之后几百毫秒）。
 */

const BIG = 20 * 1024 * 1024;
const b64 = crypto.randomBytes(Math.ceil((BIG * 3) / 4)).toString('base64').slice(0, BIG);

function toolUpdateLine(text: string): Buffer {
  return Buffer.from(JSON.stringify({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 's', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text } }] } },
  }) + '\n');
}

describe('ACP stdout：一行 20MB 不拖死主进程', () => {
  test('20MB 单行按 8KB 一块喂进来：解析出完整的一条，用时远低于修之前（平方级）', () => {
    const c = new AcpClient('m');
    const got: any[] = [];
    c.on('update', (d) => got.push(d));
    const buf = toolUpdateLine(b64);
    const t0 = Date.now();
    for (let i = 0; i < buf.length; i += 8192) c.feedStdout(buf.subarray(i, i + 8192));
    const ms = Date.now() - t0;
    assert.equal(got.length, 1);
    assert.equal(got[0].update.content[0].content.text.length, BIG);
    assert.ok(ms < 3000, `解析 20MB 单行用了 ${ms}ms`);
  });

  test('接上 toolUpdateFilter（index.ts 的接法）：往下交的那条已经截过，不是 20MB', () => {
    const c = new AcpClient('m');
    c.toolUpdateFilter = (params) => shrinkToolUpdate(params, { save: () => '/tmp/full.txt' }).data;
    const got: any[] = [];
    c.on('update', (d) => got.push(d));
    const buf = toolUpdateLine(b64);
    for (let i = 0; i < buf.length; i += 65536) c.feedStdout(buf.subarray(i, i + 65536));
    assert.equal(got.length, 1);
    assert.ok(JSON.stringify(got[0]).length < 2 * TOOL_UPDATE_STRING_MAX);
    assert.equal(got[0].update.toolCallId, 't1');
  });

  test('一个汉字被拆在两块里、一块里有多行：都按原样解出来', () => {
    const c = new AcpClient('m');
    const got: string[] = [];
    c.on('update', (d) => got.push(d.update.content.text));
    const mk = (text: string) => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n';
    const buf = Buffer.from(mk('你好世界') + mk('第二行') + 'not json\n' + mk('三'));
    const cut = buf.indexOf(Buffer.from('好')) + 1;   // 切在「好」的第一个字节之后
    c.feedStdout(buf.subarray(0, cut));
    c.feedStdout(buf.subarray(cut, cut + 3));
    c.feedStdout(buf.subarray(cut + 3));
    assert.deepEqual(got, ['你好世界', '第二行', '三']);
  });

  test('后端错误里带着 20MB：Error.message 已截到几 KB，原长写在里面', () => {
    const c: any = new AcpClient('m');
    let rejected: any;
    c.pendingRequests.set(7, { resolve: () => {}, reject: (e: any) => { rejected = e; }, timer: setTimeout(() => {}, 0), idleMs: 0 });
    const msg = `Internal error: Prompt is too long · automatic compaction failed: API Error: 422 {"detail":[{"input":"${b64}"}]}`;
    c.feedStdout(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, error: { code: -32603, message: msg } }) + '\n'));
    assert.ok(rejected instanceof Error);
    assert.ok(rejected.message.length <= ERROR_TEXT_MAX + 100, `message ${rejected.message.length}`);
    assert.match(rejected.message, /^Internal error: Prompt is too long/);
    assert.match(rejected.message, new RegExp(`原长 ${msg.length} 字符`));
  });
});

describe('日志 / 错误原文 / 诊断包都有上限', () => {
  test('capText：没超原样；超了留头尾和原长', () => {
    assert.equal(capText('abc', 10), 'abc');
    const s = capText('a'.repeat(100) + 'TAIL', 30);
    assert.ok(s.startsWith('a'.repeat(20)));
    assert.ok(s.endsWith('TAIL'));
    assert.match(s, /原长 104 字符/);
  });

  test('prompt error 那一行：20MB 的 err.message + 20MB 的 err.data，一行不超过上限、写得出原长，而且很快', () => {
    const err: any = new Error(`Internal error: Prompt is too long: ${b64}`);
    err.data = { detail: [{ type: 'document', source: { type: 'base64', data: b64 } }] };
    const t0 = Date.now();
    capErrorMessage(err);
    const { detail } = promptErrorTexts(err);
    const line = formatLogLine('WARN', 'prompt', `error sessionId=s 工具=1 最大工具输出=${BIG}字符: ${err.message}${detail}`);
    const ms = Date.now() - t0;
    assert.ok(err.message.length <= ERROR_TEXT_MAX + 100);
    assert.ok(detail.length <= ERROR_TEXT_MAX + 100);
    assert.ok(line.length <= LOG_LINE_MAX + 100, `日志行 ${line.length} 字符`);
    assert.match(line, /^\S+ \[WARN\] \[prompt\] error sessionId=s/);
    assert.match(line, /原长 \d+ 字符/);
    assert.ok(ms < 1500, `截断 + 组日志行用了 ${ms}ms`);
  });

  test('logger 的 extra（对象 / Error）同样截', () => {
    assert.ok(formatLogLine('INFO', 'x', 'm', { blob: b64 }).length <= LOG_LINE_MAX + 100);
    assert.ok(formatLogLine('ERROR', 'x', 'm', new Error(b64)).length <= LOG_LINE_MAX + 100);
    assert.equal(formatLogLine('INFO', 'x', 'short', undefined, 'T'), 'T [INFO] [x] short\n');
  });

  test('失败现场存档：prompt.txt 和 meta.json 的错误原文都有上限', async () => {
    _resetCooldown();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'huge-fb-'));
    const dir = await writeFailureBundle({
      sessionId: 's_huge', promptText: `读 5 个 PDF ${b64}`, error: `Internal error ${b64}`,
      host: new LocalHost({ TMPDIR: home, HOME: home } as any), home, now: 1_000_000,
    });
    assert.ok(dir);
    const prompt = fs.readFileSync(path.join(dir!, 'prompt.txt'), 'utf8');
    assert.ok(prompt.length <= BUNDLE_PROMPT_MAX + 100, `prompt.txt ${prompt.length}`);
    assert.ok(prompt.startsWith('读 5 个 PDF'));
    const meta = JSON.parse(fs.readFileSync(path.join(dir!, 'meta.json'), 'utf8'));
    assert.ok(meta.error.length <= 4100);
    assert.match(meta.error, /原长 \d+ 字符/);
    assert.equal(meta.promptChars, `读 5 个 PDF ${b64}`.length);
  });
});

describe('超长工具结果：发给界面 / 记账之前截掉，完整的落盘', () => {
  test('20MB 工具输出：截到上限、完整的交给 save、diff / rawInput 不动、rawOutput 里的长字符串也截；报出原始长度', () => {
    const saved: string[] = [];
    const diff = { type: 'diff', path: '/a.txt', oldText: '', newText: 'x'.repeat(TOOL_UPDATE_STRING_MAX + 10) };
    const data = {
      sessionId: 's',
      update: {
        sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', title: 'Read /Users/x/7月.pdf',
        content: [{ type: 'content', content: { type: 'text', text: b64 } }, diff],
        rawOutput: { type: 'document', source: { data: b64 } },
        /* 写大文件的入参：writeOrigin 要按它算写完的样子，不能截 */
        rawInput: { file_path: '/a.txt', content: diff.newText },
      },
    };
    const t0 = Date.now();
    const r = shrinkToolUpdate(data, { save: (t) => { saved.push(t); return '/tmp/full.txt'; } });
    const ms = Date.now() - t0;
    assert.equal(r.cut, true);
    assert.equal(r.maxText, BIG);
    const text = r.data.update.content[0].content.text;
    assert.ok(text.length <= TOOL_UPDATE_STRING_MAX, `截完 ${text.length}`);
    assert.match(text, /完整内容已存到 \/tmp\/full\.txt/);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].length, BIG);
    assert.equal(r.data.update.content[1], diff, 'diff 块原样');
    assert.equal(r.data.update.rawInput, data.update.rawInput, 'rawInput 原样');
    assert.ok(r.data.update.rawOutput.source.data.length <= TOOL_UPDATE_STRING_MAX);
    assert.equal(r.data.update.title, 'Read /Users/x/7月.pdf');
    assert.equal(r.data.update.toolCallId, 't1');
    assert.equal(data.update.content[0].content.text.length, BIG, '原对象不改');
    assert.ok(JSON.stringify(r.data).length < 4 * TOOL_UPDATE_STRING_MAX);
    assert.ok(ms < 1000, `截断用了 ${ms}ms`);
  });

  test('没超长的：原样返回同一个对象；不是工具调用的不碰', () => {
    const small = { update: { sessionUpdate: 'tool_call_update', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] } };
    const r = shrinkToolUpdate(small);
    assert.equal(r.data, small);
    assert.equal(r.cut, false);
    assert.equal(r.maxText, 2);
    const chunk = { update: { sessionUpdate: 'agent_message_chunk', content: { text: b64 } } };
    assert.equal(shrinkToolUpdate(chunk).data, chunk);
  });

  test('截过的再走一遍不再变（幂等）', () => {
    const r1 = shrinkToolUpdate({ update: { sessionUpdate: 'tool_call', content: [{ type: 'content', content: { type: 'text', text: b64 } }] } }, { save: () => '/x/' + 'p'.repeat(300) });
    const r2 = shrinkToolUpdate(r1.data);
    assert.equal(r2.cut, false);
    assert.equal(r2.data, r1.data);
  });

  test('界面带回来整份重写 transcript：工具输出截到上限，别的不动', () => {
    const m = { id: 'a1', role: 'assistant', content: 'hi', ts: 1, toolCalls: [{ toolCallId: 't', title: 'Read', status: 'completed', content: b64 }, { toolCallId: 'u', title: 'ls', status: 'completed', content: 'a\nb' }] };
    const out = capStoredToolCalls(m);
    assert.ok(out.toolCalls[0].content.length <= TOOL_UPDATE_STRING_MAX + 100);
    assert.equal(out.toolCalls[1], m.toolCalls[1]);
    assert.equal(m.toolCalls[0].content.length, BIG, '原对象不改');
    const plain = { id: 'u1', role: 'user', content: 'x', ts: 1 };
    assert.equal(capStoredToolCalls(plain), plain);
  });
});

describe('接线（源码扫描）', () => {
  const MAIN = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  test('每条 update 一进来先截超长工具结果；prompt 出错先截 err.message / err.data', () => {
    assert.match(MAIN, /client\.toolUpdateFilter = \(params\) => \{\s*const r = shrinkHugeToolUpdate\(sessionId, params\);\s*if \(r\.maxText > \(entry\.maxToolOutputThisTurn \|\| 0\)\) entry\.maxToolOutputThisTurn = r\.maxText;\s*return r\.data;/);
    assert.match(fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'acp-client.ts'), 'utf8'),
      /const p = \(su === 'tool_call' \|\| su === 'tool_call_update'\) && this\.toolUpdateFilter \? this\.toolUpdateFilter\(params\) : params;[\s\S]{0,200}this\.emit\('update', this\.tagPrompt\(p \|\| \{\}\)\);/);
    const S = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'sessionStore.ts'), 'utf8');
    assert.match(S, /messages = messages\.map\(\(m\) => capStoredToolCalls\(m\)\);[\s\S]{0,300}messages = messages\.map\(\(m\) => redactDeep\(m\)\.value\);/);
    assert.match(MAIN, /capErrorMessage\(err\);\s*const detail = promptErrorTexts\(err\)\.detail;\s*\/\* 这一轮的规模跟着错误一起进日志/);
  });
});

describe('审查回归：同一秒存好几段完整输出，各是各的文件', () => {
  test('同一会话、同一秒（同一个 now）存 3 段不同的输出：3 个不同的文件，逐份读回来和原文一致', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huge-save-'));
    const now = new Date(2026, 11, 21, 2, 48, 11);
    const texts = ['A'.repeat(300_000), 'B'.repeat(400_000), `第三段 ${b64.slice(0, 500_000)}`];
    const saved = texts.map((t) => saveFullToolOutput(dir, t, now));
    await Promise.all(saved.map((s) => s.written));
    assert.equal(new Set(saved.map((s) => s.file)).size, 3, '文件名不重复');
    saved.forEach((s, i) => assert.equal(fs.readFileSync(s.file, 'utf8'), texts[i], `第 ${i + 1} 段`));
  });

  test('shrinkToolUpdate 经 save 存两段（同一秒）：提示里的两个路径不同、各自指向自己的完整内容', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huge-save2-'));
    const now = new Date(2026, 11, 21, 2, 48, 11);
    const pending: Promise<void>[] = [];
    const save = (t: string) => { const s = saveFullToolOutput(dir, t, now); pending.push(s.written); return s.file; };
    const mk = (text: string) => ({ update: { sessionUpdate: 'tool_call_update', content: [{ type: 'content', content: { type: 'text', text } }] } });
    const one = 'x'.repeat(TOOL_UPDATE_STRING_MAX + 1);
    const two = 'y'.repeat(TOOL_UPDATE_STRING_MAX + 2);
    const files = [one, two].map((t) => /完整内容已存到 (.+?)]…/.exec(shrinkToolUpdate(mk(t), { save }).data.update.content[0].content.text)![1]);
    await Promise.all(pending);
    assert.notEqual(files[0], files[1]);
    assert.equal(fs.readFileSync(files[0], 'utf8'), one);
    assert.equal(fs.readFileSync(files[1], 'utf8'), two);
  });
});

describe('审查回归：截断边界上的凭证照样遮掉', () => {
  const SECRET = 'Hunter2SecretValue9x';
  /** 让 password 的值从保留的尾部的第 `shift` 个字符开始（shift < 0 = 值的开头落在被扔掉的那段里） */
  const withSecretAtTail = (totalTail: number, shift: number, prefix = 20_000) =>
    'p'.repeat(prefix) + '{"password":"' + SECRET + '"}' + 'y'.repeat(Math.max(0, totalTail - shift - SECRET.length - 2));

  test('日志行：键名被截掉、值从尾部开头起（以及前后几个字符）—— 密码都不出现在日志里', () => {
    const tail = LOG_LINE_MAX - Math.floor((LOG_LINE_MAX * 2) / 3);
    for (let shift = -6; shift <= 6; shift++) {
      const line = formatLogLine('INFO', 'x', withSecretAtTail(tail, shift), undefined, 'T');
      assert.ok(line.length <= LOG_LINE_MAX + 100);
      assert.ok(!line.includes(SECRET), `shift=${shift} 时密码进了日志`);
      assert.ok(!line.includes(SECRET.slice(4)), `shift=${shift} 时密码的后半截进了日志`);
    }
    /* 没截断时照常遮 */
    assert.equal(formatLogLine('INFO', 'x', '{"password":"' + SECRET + '"}', undefined, 'T'), 'T [INFO] [x] {"password":"[已遮]"}\n');
  });

  test('值落在保留的开头末尾（键名在开头、值被切开）也遮掉', () => {
    const head = Math.floor((LOG_LINE_MAX * 2) / 3);
    for (let at = head - 8; at <= head + 2; at++) {
      const msg = 'q'.repeat(at - 'T [INFO] [x] '.length - '{"password":"'.length) + '{"password":"' + SECRET + '"}' + 'z'.repeat(30_000);
      const line = formatLogLine('INFO', 'x', msg, undefined, 'T');
      assert.ok(!line.includes(SECRET), `at=${at}`);
    }
  });

  test('错误原文 / 诊断包 / 界面截过的工具输出 / 重写 transcript：边界上的密码都遮掉', async () => {
    const errTail = ERROR_TEXT_MAX - Math.floor((ERROR_TEXT_MAX * 2) / 3);
    const err: any = new Error(withSecretAtTail(errTail, 0));
    capErrorMessage(err);
    assert.ok(!err.message.includes(SECRET), 'err.message');
    assert.ok(!promptErrorTexts({ message: 'x', data: withSecretAtTail(errTail, 0) }).detail.includes(SECRET), 'err.data');

    _resetCooldown();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'huge-fb-sec-'));
    const pTail = BUNDLE_PROMPT_MAX - Math.floor((BUNDLE_PROMPT_MAX * 2) / 3);
    const dir = await writeFailureBundle({
      sessionId: 's_sec', promptText: withSecretAtTail(pTail, 0, BUNDLE_PROMPT_MAX), error: withSecretAtTail(4000 - Math.floor(8000 / 3), 0),
      host: new LocalHost({ TMPDIR: home, HOME: home } as any), home, now: 2_000_000,
    });
    assert.ok(!fs.readFileSync(path.join(dir!, 'prompt.txt'), 'utf8').includes(SECRET), 'prompt.txt');
    assert.ok(!fs.readFileSync(path.join(dir!, 'meta.json'), 'utf8').includes(SECRET), 'meta.json');

    const keep = TOOL_UPDATE_STRING_MAX - 1024;
    const toolTail = keep - Math.floor((keep * 3) / 4);
    const shrunk = shrinkToolUpdate({ update: { sessionUpdate: 'tool_call_update', content: [{ type: 'content', content: { type: 'text', text: withSecretAtTail(toolTail, 0, TOOL_UPDATE_STRING_MAX) } }] } });
    assert.ok(!shrunk.data.update.content[0].content.text.includes(SECRET), '界面那份');

    const stTail = TOOL_UPDATE_STRING_MAX - Math.floor((TOOL_UPDATE_STRING_MAX * 2) / 3);
    const stored = capStoredToolCalls({ toolCalls: [{ content: withSecretAtTail(stTail, 0, TOOL_UPDATE_STRING_MAX) }] });
    assert.ok(!stored.toolCalls[0].content.includes(SECRET), 'transcript 那份');
  });
});
