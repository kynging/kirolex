/**
 * 跨会话内容搜索的本机索引（src/main/searchIndex.ts，~/.kirolex/index.db）。
 * 守的是：只读新增行、改写后整条重建、中文子串命中（2 字退回 LIKE）、工具输出只索引前 8 KB、
 * files/ 不索引、库删了 / 坏了自动重建、分片读和一次读完结果一样。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SearchIndex, docFromLine, makeSnippet, parseQuery, clipUtf8, ftsTrigramAvailable,
  TOOL_OUTPUT_INDEX_BYTES, INDEX_DB_FILE,
} from '../src/main/searchIndex.ts';

let dir = '';
let dbFile = '';
let idx: SearchIndex;

function tfile(id: string): string {
  return path.join(dir, 'sessions', id, 'transcript.jsonl');
}
function line(m: Record<string, unknown>): string {
  return `${JSON.stringify(m)}\n`;
}
function write(id: string, msgs: Record<string, unknown>[]): void {
  fs.mkdirSync(path.dirname(tfile(id)), { recursive: true });
  fs.writeFileSync(tfile(id), msgs.map(line).join(''));
}
function append(id: string, msgs: Record<string, unknown>[]): void {
  fs.appendFileSync(tfile(id), msgs.map(line).join(''));
}
/** mtime 精确到毫秒：同一毫秒里改两次会被当成没变 —— 测试里把 mtime 往后拨一点 */
function bumpMtime(id: string, ms = 5000): void {
  const st = fs.statSync(tfile(id));
  const t = new Date(st.mtimeMs + ms);
  fs.utimesSync(tfile(id), t, t);
}
const ids = (r: { hits: { messageId: string }[] }) => r.hits.map((h) => h.messageId);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-searchidx-'));
  dbFile = path.join(dir, INDEX_DB_FILE);
  idx = SearchIndex.open(dbFile);
});
afterEach(() => {
  idx.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('运行时', () => {
  test('这份 node:sqlite 带 FTS5 + trigram（Electron 44 / Node 24 都带）', () => {
    assert.equal(ftsTrigramAvailable(), true);
  });
});

describe('增量', () => {
  test('追加行只索引新增的那几行；没变 = unchanged', () => {
    write('s_a', [
      { id: 'u1', role: 'user', content: '第一条：部署脚本', ts: 1000 },
      { id: 'a1', role: 'assistant', content: '好的', ts: 1001 },
    ]);
    const first = idx.syncSession('s_a', tfile('s_a'));
    assert.equal(first.kind, 'rebuilt');
    assert.equal(first.rows, 2);
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'unchanged');

    append('s_a', [{ id: 'u2', role: 'user', content: '第二条：回滚方案', ts: 2000 }]);
    bumpMtime('s_a');
    const second = idx.syncSession('s_a', tfile('s_a'));
    assert.equal(second.kind, 'appended');
    assert.equal(second.rows, 1, '只读了新增的那一行');
    assert.equal(idx.stats().rows, 3);
    assert.deepEqual(ids(idx.search({ query: '回滚方案' })), ['u2']);
    assert.deepEqual(ids(idx.search({ query: '部署脚本' })), ['u1']);
  });

  test('分片读（maxBytes）和一次读完结果一样；没读完 more=true，接着读', () => {
    const msgs = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `第 ${i} 条消息 关键字${i}号`, ts: 1000 + i }));
    write('s_a', msgs);
    let calls = 0;
    let r;
    do { r = idx.syncSession('s_a', tfile('s_a'), { maxBytes: 200 }); calls++; } while (r.more && calls < 100);
    assert.ok(calls > 3, `分成了 ${calls} 片`);
    assert.equal(idx.stats().rows, 40);
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'unchanged');
    assert.deepEqual(ids(idx.search({ query: '关键字17号' })), ['m17']);
  });

  test('末尾没写完的半行先不读，写完了再读', () => {
    write('s_a', [{ id: 'u1', role: 'user', content: '完整的一行', ts: 1 }]);
    fs.appendFileSync(tfile('s_a'), '{"id":"u2","role":"user","content":"半行');
    const r = idx.syncSession('s_a', tfile('s_a'));
    assert.equal(r.more, false);
    assert.equal(r.rows, 1);
    fs.appendFileSync(tfile('s_a'), '写完了","ts":2}\n');
    bumpMtime('s_a');
    const r2 = idx.syncSession('s_a', tfile('s_a'));
    assert.equal(r2.kind, 'appended');
    assert.deepEqual(ids(idx.search({ query: '半行写完了' })), ['u2']);
  });
});

describe('改写后整条重建', () => {
  test('截短（rollback / 编辑重跑）→ rebuilt，被截掉的搜不到了', () => {
    write('s_a', [
      { id: 'u1', role: 'user', content: '保留的消息', ts: 1 },
      { id: 'u2', role: 'user', content: '被回滚的消息', ts: 2 },
    ]);
    idx.syncSession('s_a', tfile('s_a'));
    write('s_a', [{ id: 'u1', role: 'user', content: '保留的消息', ts: 1 }]);
    bumpMtime('s_a');
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'rebuilt');
    assert.deepEqual(ids(idx.search({ query: '被回滚的' })), []);
    assert.deepEqual(ids(idx.search({ query: '保留的消息' })), ['u1']);
  });

  test('中间插进别的行（同步合并）、文件变长 → 末行对不上，rebuilt', () => {
    write('s_a', [
      { id: 'u1', role: 'user', content: '本机第一条', ts: 1 },
      { id: 'u3', role: 'user', content: '本机第三条', ts: 3 },
    ]);
    idx.syncSession('s_a', tfile('s_a'));
    write('s_a', [
      { id: 'u1', role: 'user', content: '本机第一条', ts: 1 },
      { id: 'u2', role: 'user', content: '别的电脑插进来的', ts: 2 },
      { id: 'u3', role: 'user', content: '本机第三条', ts: 3 },
    ]);
    bumpMtime('s_a');
    const r = idx.syncSession('s_a', tfile('s_a'));
    assert.equal(r.kind, 'rebuilt');
    assert.equal(idx.stats().rows, 3, '没有重复的行');
    assert.deepEqual(ids(idx.search({ query: '别的电脑插进来' })), ['u2']);
  });

  test('等长改写（脱敏清理之类）→ rebuilt，旧文字搜不到', () => {
    write('s_a', [{ id: 'u1', role: 'user', content: 'token=abcdefgh1234', ts: 1 }]);
    idx.syncSession('s_a', tfile('s_a'));
    write('s_a', [{ id: 'u1', role: 'user', content: 'token=[REDACTED]xx', ts: 1 }]);
    bumpMtime('s_a');
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'rebuilt');
    assert.deepEqual(ids(idx.search({ query: 'abcdefgh' })), []);
    assert.deepEqual(ids(idx.search({ query: 'REDACTED' })), ['u1']);
  });

  test('前面某条等长改写、末行没动、再追加一条 → 不是 appended，整条重建：旧文字搜不到、新文字和追加的都搜得到', () => {
    write('s_a', [
      { id: 'u1', role: 'user', content: 'password=OLDSECRET123 前面那条', ts: 1 },
      { id: 'a1', role: 'assistant', content: '末行保持不变', ts: 2 },
    ]);
    idx.syncSession('s_a', tfile('s_a'));
    write('s_a', [
      { id: 'u1', role: 'user', content: 'password=[REDACTED]xy 前面那条', ts: 1 },   // 和原来等长
      { id: 'a1', role: 'assistant', content: '末行保持不变', ts: 2 },
      { id: 'u2', role: 'user', content: '后来追加的一条', ts: 3 },
    ]);
    bumpMtime('s_a');
    const r = idx.syncSession('s_a', tfile('s_a'));
    assert.equal(r.kind, 'rebuilt');
    assert.deepEqual(ids(idx.search({ query: 'OLDSECRET' })), []);
    assert.deepEqual(ids(idx.search({ query: 'REDACTED' })), ['u1']);
    assert.deepEqual(ids(idx.search({ query: '后来追加' })), ['u2']);
    assert.equal(idx.stats().rows, 3);
  });

  test('首次全量分片读到一半时前缀被改写 → 下一片发现、整条重建', () => {
    const msgs = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, role: 'user', content: `原文第${i}条消息内容`, ts: i }));
    write('s_a', msgs);
    assert.equal(idx.syncSession('s_a', tfile('s_a'), { maxBytes: 200 }).more, true);
    write('s_a', msgs.map((m, i) => (i === 0 ? { ...m, content: '改写第0条消息内容' } : m)));
    bumpMtime('s_a');
    let r = idx.syncSession('s_a', tfile('s_a'), { maxBytes: 200 });
    assert.equal(r.kind, 'rebuilt');
    while (r.more) r = idx.syncSession('s_a', tfile('s_a'), { maxBytes: 200 });
    assert.deepEqual(ids(idx.search({ query: '原文第0条' })), []);
    assert.deepEqual(ids(idx.search({ query: '改写第0条' })), ['m0']);
    assert.equal(idx.stats().rows, 30);
  });

  test('凭证清理改写之后，旧文字不留在 index.db 文件里（secure_delete + FTS5 secure-delete）', () => {
    const secret = 'AKIAQWERTYUIOPSECRET99';
    write('s_a', [{ id: 'u1', role: 'user', content: `key=${secret} 以及一些别的文字 ${'填充 '.repeat(3000)}`, ts: 1 }]);
    idx.syncSession('s_a', tfile('s_a'));
    write('s_a', [{ id: 'u1', role: 'user', content: 'key=[REDACTED:aws-key] 以及一些别的文字', ts: 1 }]);
    bumpMtime('s_a');
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'rebuilt');
    idx.close();
    const bytes = fs.readdirSync(dir).filter((f) => f.startsWith(INDEX_DB_FILE)).map((f) => fs.readFileSync(path.join(dir, f)).toString('latin1')).join('');
    assert.ok(!bytes.includes(secret), '旧的凭证原文还在库文件里');
    assert.ok(!bytes.includes('QWERTYUIOP'), '倒排里的片段也不该留');
    idx = SearchIndex.open(dbFile);
  });

  test('transcript 没了 → 这条会话的索引删掉', () => {
    write('s_a', [{ id: 'u1', role: 'user', content: '会被删掉的会话', ts: 1 }]);
    idx.syncSession('s_a', tfile('s_a'));
    fs.rmSync(path.dirname(tfile('s_a')), { recursive: true });
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'removed');
    assert.equal(idx.stats().sessions, 0);
    assert.deepEqual(ids(idx.search({ query: '被删掉的' })), []);
  });
});

describe('中文子串 / 短词', () => {
  beforeEach(() => {
    write('s_a', [
      { id: 'u1', role: 'user', content: '今天我们讨论跨会话搜索功能的设计', ts: 10 },
      { id: 'a1', role: 'assistant', content: 'The Quick brown FOX', ts: 11 },
      { id: 'u2', role: 'user', content: '索引 100% 完成_了', ts: 12 },
    ]);
    idx.syncSession('s_a', tfile('s_a'));
  });

  test('3 字以上按子串命中（trigram），带片段和高亮位置', () => {
    const r = idx.search({ query: '会话搜' });
    assert.deepEqual(ids(r), ['u1']);
    const h = r.hits[0];
    assert.equal(h.role, 'user');
    assert.equal(h.ts, 10);
    assert.equal(h.field, 'body');
    const [s, e] = h.ranges[0];
    assert.equal(h.snippet.slice(s, e), '会话搜');
  });

  test('2 字 / 1 字的词退回 LIKE 照样命中', () => {
    assert.deepEqual(ids(idx.search({ query: '会话' })), ['u1']);
    assert.deepEqual(ids(idx.search({ query: '搜' })), ['u1']);
    assert.deepEqual(ids(idx.search({ query: '不存在' })), []);
  });

  test('大小写不敏感；多个词都要有；LIKE 的 % _ 当字面量', () => {
    assert.deepEqual(ids(idx.search({ query: 'quick fox' })), ['a1']);
    assert.deepEqual(ids(idx.search({ query: 'quick 会话' })), []);
    assert.deepEqual(ids(idx.search({ query: '0%' })), ['u2']);
    assert.deepEqual(ids(idx.search({ query: '%' })), ['u2']);
    assert.deepEqual(ids(idx.search({ query: '成_' })), ['u2']);
    assert.deepEqual(ids(idx.search({ query: 'n_' })), [], '_ 不是通配符');
  });

  test('FTS 语法字符当字面量（不抛）', () => {
    assert.doesNotThrow(() => idx.search({ query: '"AND" OR (x*' }));
  });
});

describe('字段', () => {
  test('工具调用：命令 / 工具名 / 参数都索引；工具输出只索引前 8 KB', () => {
    const tail = 'TAILMARKER_beyond_8kb';
    const output = `HEADMARKER_ok\n${'x'.repeat(TOOL_OUTPUT_INDEX_BYTES)}${tail}`;
    write('s_a', [{
      id: 'a1', role: 'assistant', content: '跑了一下', ts: 5,
      toolCalls: [{ toolCallId: 't1', title: 'local_bash', status: 'completed', toolName: 'Bash', command: 'npm run build:special', input: '{"path":"src/deep/file.ts"}', content: output }],
    }]);
    idx.syncSession('s_a', tfile('s_a'));
    const cmd = idx.search({ query: 'build:special' });
    assert.deepEqual(ids(cmd), ['a1']);
    assert.equal(cmd.hits[0].field, 'tool');
    assert.deepEqual(ids(idx.search({ query: 'deep/file.ts' })), ['a1']);
    const head = idx.search({ query: 'HEADMARKER' });
    assert.deepEqual(ids(head), ['a1']);
    assert.equal(head.hits[0].field, 'output');
    assert.deepEqual(ids(idx.search({ query: 'TAILMARKER' })), [], '8 KB 之后的输出不索引');
  });

  test('clipUtf8 不切坏中文', () => {
    const s = '中'.repeat(10);   // 30 字节
    assert.equal(clipUtf8(s, 10), '中中中');
    assert.equal(clipUtf8('abc', 10), 'abc');
  });

  test('files/ 和附件的内容不索引（只读 transcript）', () => {
    write('s_a', [{ id: 'u1', role: 'user', content: '看附件', ts: 1, attachments: [{ name: 'note.txt', path: path.join(dir, 'sessions', 's_a', 'files', 'note.txt') }] }]);
    fs.mkdirSync(path.join(dir, 'sessions', 's_a', 'files'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sessions', 's_a', 'files', 'note.txt'), 'FILESECRETCONTENT');
    idx.syncSession('s_a', tfile('s_a'));
    assert.deepEqual(ids(idx.search({ query: 'FILESECRETCONTENT' })), []);
  });

  test('KiroLex 提示、补记花费的事件行不索引；追加指令按自己的 id，anchor 是并进的那条', () => {
    assert.equal(docFromLine(JSON.stringify({ id: 'n1', role: 'user', content: '⚠️ 提示', kirolex: true, ts: 1 })), null);
    assert.equal(docFromLine(JSON.stringify({ id: 'x1', role: 'user', usageForMessageId: 'a1', content: '', ts: 1 })), null);
    assert.equal(docFromLine('{"id":"broken'), null);
    const steer = docFromLine(JSON.stringify({ id: 'st1', role: 'user', content: '补一句', mergeIntoMessageId: 'u1', ts: 3 }))!;
    assert.equal(steer.msgId, 'st1');
    assert.equal(steer.anchor, 'u1');
  });
});

describe('过滤 / 分页', () => {
  beforeEach(() => {
    write('s_a', Array.from({ length: 30 }, (_, i) => ({ id: `a${i}`, role: 'user', content: `共同词 A${i}`, ts: 100 + i })));
    write('s_b', Array.from({ length: 5 }, (_, i) => ({ id: `b${i}`, role: 'assistant', content: `共同词 B${i}`, ts: 1000 + i })));
    idx.syncSession('s_a', tfile('s_a'));
    idx.syncSession('s_b', tfile('s_b'));
  });

  test('按时间倒序；limit + offset 分页，more 表示还有', () => {
    const p1 = idx.search({ query: '共同词', limit: 10 });
    assert.equal(p1.hits.length, 10);
    assert.equal(p1.more, true);
    assert.deepEqual(ids(p1).slice(0, 6), ['b4', 'b3', 'b2', 'b1', 'b0', 'a29']);
    const p4 = idx.search({ query: '共同词', limit: 10, offset: 30 });
    assert.equal(p4.hits.length, 5);
    assert.equal(p4.more, false);
  });

  test('sessions / since / until', () => {
    assert.equal(idx.search({ query: '共同词', sessions: ['s_b'] }).hits.length, 5);
    assert.equal(idx.search({ query: '共同词', sessions: [] }).hits.length, 0);
    assert.deepEqual(ids(idx.search({ query: '共同词', since: 1003 })), ['b4', 'b3']);
    assert.deepEqual(ids(idx.search({ query: '共同词', until: 101 })), ['a1', 'a0']);
  });
});

describe('库删了 / 坏了自动重建', () => {
  test('删掉 index.db 之后重开 = 空库，重新同步就又能搜到', () => {
    write('s_a', [{ id: 'u1', role: 'user', content: '重建之后还在', ts: 1 }]);
    idx.syncSession('s_a', tfile('s_a'));
    idx.close();
    for (const f of fs.readdirSync(dir)) if (f.startsWith(INDEX_DB_FILE)) fs.rmSync(path.join(dir, f));
    idx = SearchIndex.open(dbFile);
    assert.equal(idx.stats().sessions, 0);
    assert.equal(idx.syncSession('s_a', tfile('s_a')).kind, 'rebuilt');
    assert.deepEqual(ids(idx.search({ query: '重建之后' })), ['u1']);
  });

  test('文件坏了（不是 SQLite）→ open 删掉重建，回调说明原因', () => {
    idx.close();
    for (const f of fs.readdirSync(dir)) if (f.startsWith(INDEX_DB_FILE)) fs.rmSync(path.join(dir, f));
    fs.writeFileSync(dbFile, 'this is not a sqlite database at all, just garbage bytes '.repeat(100));
    const reasons: string[] = [];
    idx = SearchIndex.open(dbFile, (r) => reasons.push(r));
    assert.equal(reasons.length, 1);
    write('s_a', [{ id: 'u1', role: 'user', content: '坏库重建', ts: 1 }]);
    idx.syncSession('s_a', tfile('s_a'));
    assert.deepEqual(ids(idx.search({ query: '坏库重建' })), ['u1']);
  });

  test('表结构版本对不上 → 重建', () => {
    idx.db.prepare("UPDATE meta SET v = '0' WHERE k = 'schema'").run();
    idx.close();
    const reasons: string[] = [];
    idx = SearchIndex.open(dbFile, (r) => reasons.push(r));
    assert.match(reasons[0] || '', /schema/);
  });

  test('fileMissing：库文件被删掉了', () => {
    assert.equal(idx.fileMissing(), false);
  });
});

describe('纯函数', () => {
  test('parseQuery：空白切词、去重、分 FTS / LIKE', () => {
    assert.deepEqual(parseQuery('  会话  搜索功能 ab Ab '), { fts: ['搜索功能'], like: ['会话', 'ab'], all: ['会话', '搜索功能', 'ab'] });
    assert.deepEqual(parseQuery('').all, []);
  });
  test('makeSnippet：命中前留上下文、换行压成空格、高亮位置对得上', () => {
    const text = `${'前文'.repeat(40)}\n关键的\n句子${'后文'.repeat(100)}`;
    const s = makeSnippet(text, ['关键的'])!;
    assert.ok(s.text.startsWith('…'));
    assert.ok(s.text.endsWith('…'));
    assert.ok(!s.text.includes('\n'));
    assert.equal(s.text.slice(s.ranges[0][0], s.ranges[0][1]), '关键的');
    assert.equal(makeSnippet('abc', ['zzz']), null);
  });
});
