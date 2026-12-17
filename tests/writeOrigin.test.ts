/**
 * 右侧预览「这次变化是谁写的」—— `src/main/writeOrigin.ts`。
 *
 * 守的是：**只按内容哈希判**。KiroLex 写之前记下「写完应该是什么」的哈希，watcher 收到变化时对得上 = KiroLex 写的
 * （预览直接更新 + 动画），对不上 = 外部修改（出提示条，不自动重载）。模型的写文件工具不经过 KiroLex 写盘，
 * 但工具调用里带着它要写什么，按写之前的正文算出写完的样子再记哈希。跑命令（execute）不认 —— 命令跑着的时候
 * 用户在别的编辑器里改了文件，必须照样是外部修改。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { WriteLedger, contentHash, toolEdits, editCandidates } from '../src/main/writeOrigin.ts';

const P = process.platform === 'win32' ? 'C:\\work\\a.md' : '/work/a.md';
const DIR = process.platform === 'win32' ? 'C:\\work' : '/work';

describe('哈希对得上 = KiroLex 写的', () => {
  test('写前记下哈希 → 同样内容的变化算 KiroLex；别的内容算外部', () => {
    const l = new WriteLedger();
    l.expect(P, contentHash('v2'));
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    assert.equal(l.classify(P, contentHash('user typed')), 'external');
  });

  test('没记过的文件一律外部；读不到内容（删了 / 太大）也算外部 —— 证明不了是 KiroLex 写的', () => {
    const l = new WriteLedger();
    assert.equal(l.classify(P, contentHash('x')), 'external');
    l.expect(P, contentHash('x'));
    assert.equal(l.classify(P, null), 'external');
  });

  test('字符串和同样 UTF-8 字节算出同一个哈希（写盘用字符串、watcher 读回来是字节）', () => {
    assert.equal(contentHash('中文 ✓'), contentHash(Buffer.from('中文 ✓', 'utf-8')));
  });

  test('记下的哈希过期就不算了', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now, ttlMs: 5000 });
    l.expect(P, contentHash('v2'));
    now += 6000;
    assert.equal(l.classify(P, contentHash('v2')), 'external');
  });

  test('Windows 上路径大小写不同也是同一份文件', { skip: process.platform !== 'win32' }, () => {
    const l = new WriteLedger();
    l.expect('C:\\Work\\A.md', contentHash('v'));
    assert.equal(l.classify('c:\\work\\a.md', contentHash('v')), 'kirolex');
  });
});

/** 模拟一次工具调用：认出改动、按写之前的正文算候选、全记下 */
function noteTool(l: WriteLedger, update: Parameters<typeof toolEdits>[0], pres: string[]) {
  for (const e of toolEdits(update)) for (const c of editCandidates(pres, e)) l.expect(e.path, contentHash(c));
}

describe('模型的写文件工具：按工具调用里写的内容算哈希', () => {
  test('Claude Code Write（diff 没有 oldText）：整份新内容', () => {
    const l = new WriteLedger();
    noteTool(l, { diffs: [{ path: P, newText: 'hello\n' }] }, ['old']);
    assert.equal(l.classify(P, contentHash('hello\n')), 'kirolex');
  });

  test('Claude Code Edit（diff 是一段换一段）：按写之前的正文算出写完的样子', () => {
    const l = new WriteLedger();
    const before = 'alpha\nbeta\ngamma\n';
    noteTool(l, { diffs: [{ path: P, oldText: 'beta', newText: 'BETA' }] }, [before]);
    assert.equal(l.classify(P, contentHash('alpha\nBETA\ngamma\n')), 'kirolex');
  });

  test('Edit 进行中用户在别的编辑器里也改了一处：盘上结果和模型那次改动对不上 → 外部', () => {
    const l = new WriteLedger();
    noteTool(l, { diffs: [{ path: P, oldText: 'beta', newText: 'BETA' }] }, ['alpha\nbeta\ngamma\n']);
    assert.equal(l.classify(P, contentHash('alpha\nBETA\ngamma\nuser line\n')), 'external');
  });

  test('kiro fs_write 的 rawInput：create / str_replace / append / insert', () => {
    const l = new WriteLedger();
    noteTool(l, { rawInput: { command: 'create', path: P, file_text: 'new file' } }, []);
    assert.equal(l.classify(P, contentHash('new file')), 'kirolex');
    noteTool(l, { rawInput: { command: 'str_replace', path: P, old_str: 'file', new_str: 'doc' } }, ['new file']);
    assert.equal(l.classify(P, contentHash('new doc')), 'kirolex');
    noteTool(l, { rawInput: { command: 'append', path: P, new_str: 'tail' } }, ['new doc\n']);
    assert.equal(l.classify(P, contentHash('new doc\ntail')), 'kirolex');
    noteTool(l, { rawInput: { command: 'insert', path: P, insert_line: 1, new_str: 'mid' } }, ['a\nb']);
    assert.equal(l.classify(P, contentHash('a\nmid\nb')), 'kirolex');
  });

  test('相对路径按会话工作目录解析；远程会话（没有本机工作目录）只认绝对路径', () => {
    assert.equal(toolEdits({ rawInput: { file_path: 'a.md', content: 'x' }, cwd: DIR })[0].path, P);
    assert.deepEqual(toolEdits({ rawInput: { file_path: 'a.md', content: 'x' }, cwd: '' }), []);
  });

  test('Claude Code MultiEdit：几处按顺序都换完', () => {
    const l = new WriteLedger();
    noteTool(l, { rawInput: { file_path: P, edits: [{ old_string: 'a', new_string: 'A' }, { old_string: 'c', new_string: 'C' }] } }, ['a b c']);
    assert.equal(l.classify(P, contentHash('A b C')), 'kirolex');
  });

  test('原文里找不到要换的那段 → 没有候选，这次变化按外部修改提示（不冒认）', () => {
    assert.deepEqual(editCandidates(['xyz'], { path: P, kind: 'replace', oldText: 'beta', newText: 'BETA' }), []);
  });
});

describe('跑命令（execute）期间的修改', () => {
  test('命令不带任何写入内容 → 不记哈希；命令跑着的时候用户在别的编辑器里改了文件 → 外部修改', () => {
    const l = new WriteLedger();
    noteTool(l, { rawInput: { command: 'npm test' } as any, cwd: DIR }, ['before']);
    assert.deepEqual(toolEdits({ rawInput: { command: 'npm test' }, cwd: DIR }), []);
    assert.equal(l.classify(P, contentHash('user edited in VS Code')), 'external');
  });
});

describe('大文件：来源判断不看文件大小', () => {
  test('9MB 的文件 KiroLex 写进去：流式算出的哈希和写之前登记的一样 → KiroLex；外部改一个字节 → 外部', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { hashFileStreaming } = await import('../src/main/writeOrigin.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-bighash-'));
    try {
      const file = path.join(dir, 'big.txt');
      const content = 'x'.repeat(9 * 1024 * 1024) + '\n中文结尾';
      const l = new WriteLedger();
      l.expect(file, contentHash(content));
      fs.writeFileSync(file, content);
      assert.equal(l.classify(file, await hashFileStreaming(file)), 'kirolex');
      fs.appendFileSync(file, '!');
      assert.equal(l.classify(file, await hashFileStreaming(file)), 'external');
      assert.equal(await hashFileStreaming(path.join(dir, 'missing')), null);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('登记的写入是一次性凭证：对上一次就作废，历史版本不能一直当来源证明', () => {
  test('模型先写 v1 再写 v2，用户之后在外部编辑器把文件恢复成 v1 → 外部修改（要提示）', () => {
    const l = new WriteLedger();
    l.expect(P, contentHash('v1'), 's1:t1|a');
    assert.equal(l.classify(P, contentHash('v1')), 'kirolex');
    l.expect(P, contentHash('v2'), 's1:t2|a');
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    assert.equal(l.classify(P, contentHash('v1')), 'external', '用户恢复旧版本');
  });

  test('同一个哈希只能证明一次：KiroLex 写了 v2，用户改走又改回 v2 → 第二次是外部', () => {
    const l = new WriteLedger();
    l.expect(P, contentHash('v2'));
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    assert.equal(l.classify(P, contentHash('user')), 'external');
    assert.equal(l.classify(P, contentHash('v2')), 'external');
  });

  test('同一次工具调用后面的更新（in_progress / completed）不能把用过的凭证又登记回来', () => {
    const l = new WriteLedger();
    l.expect(P, contentHash('v1'), 's1:t1|a');          // pending 那条更新
    assert.equal(l.classify(P, contentHash('v1')), 'kirolex');
    l.expect(P, contentHash('v1'), 's1:t1|a');          // completed 那条更新又带着同样的改动
    l.expect(P, contentHash('v2'), 's1:t2|a');
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    assert.equal(l.classify(P, contentHash('v1')), 'external');
  });

  test('对上一张凭证时，这份文件更早登记、没对上的那些一起作废（文件已经走过它们了）', () => {
    const l = new WriteLedger();
    l.expect(P, [contentHash('guess A'), contentHash('guess B')], 's1:t1|a');   // 这次改动算出两种可能
    l.expect(P, contentHash('v2'), 's1:t2|a');
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    assert.equal(l.classify(P, contentHash('guess A')), 'external');
  });

  test('还没落盘的写入不受别的变化影响：先来一次外部修改，模型那次写入落盘时照样认得', () => {
    const l = new WriteLedger();
    l.expect(P, contentHash('model'), 's1:t1|a');
    assert.equal(l.classify(P, contentHash('user typed')), 'external');
    assert.equal(l.classify(P, contentHash('model')), 'kirolex');
  });

  test('迟迟没对上的凭证一分钟后作废', () => {
    let now = 0;
    const l = new WriteLedger({ now: () => now });
    l.expect(P, contentHash('v1'));
    now = 61_000;
    assert.equal(l.classify(P, contentHash('v1')), 'external');
  });
});

describe('同一次 local_write 从两个入口登记（工具调用的 rawInput + localMcp 写盘前的 willWrite）', () => {
  /* 真实的两条入口：noteToolWriteOrigin 用 toolEdits(rawInput) → editCandidates → 带调用键、调用开始时间登记；willWrite 匿名登记写入内容 */
  const viaToolCall = (l: WriteLedger, content: string, call: string, since: number) => {
    for (const e of toolEdits({ rawInput: { path: P, content }, cwd: DIR })) {
      l.expect(e.path, editCandidates([''], e).map((c) => contentHash(c)), `${call}|${e.path}`, since);
    }
  };
  const viaWillWrite = (l: WriteLedger, content: string) => l.expect(P, contentHash(content));

  test('工具调用的更新先到、willWrite 后到：只有一张凭证；外部改走再恢复成模型那一版 → 外部', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now });
    viaToolCall(l, 'model wrote', 's1:t1', 1000);
    now = 1010; viaWillWrite(l, 'model wrote');
    now = 1200;
    assert.equal(l.classify(P, contentHash('model wrote')), 'kirolex');
    assert.equal(l.classify(P, contentHash('user edit')), 'external');
    assert.equal(l.classify(P, contentHash('model wrote')), 'external');
  });

  test('willWrite 先到、工具调用的更新后到（调用在那之前就开始了）：同样只有一张', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now });
    viaWillWrite(l, 'model wrote');
    now = 1010; viaToolCall(l, 'model wrote', 's1:t1', 990);
    now = 1200;
    assert.equal(l.classify(P, contentHash('model wrote')), 'kirolex');
    assert.equal(l.classify(P, contentHash('user edit')), 'external');
    assert.equal(l.classify(P, contentHash('model wrote')), 'external');
  });

  test('工具调用的完成通知在 watcher 已经对上之后才到（调用早就开始了）：不会再登记回来', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now });
    viaWillWrite(l, 'model wrote');
    now = 1200;
    assert.equal(l.classify(P, contentHash('model wrote')), 'kirolex');
    now = 1500; viaToolCall(l, 'model wrote', 's1:t1', 990);   // 这次调用 990 就开始了 —— 说的是已经对上的那一次
    now = 2000;
    assert.equal(l.classify(P, contentHash('user edit')), 'external');
    assert.equal(l.classify(P, contentHash('model wrote')), 'external');
  });
});

describe('模型自己把文件改回之前的版本：每一次都是新的写入', () => {
  test('三次不同的工具调用依次写 v1、v2、v1 → 三次都算 KiroLex（直接更新）', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now });
    viaCall(l, 'v1', 's1:t1', now); now += 200;
    assert.equal(l.classify(P, contentHash('v1')), 'kirolex');
    now += 300; viaCall(l, 'v2', 's1:t2', now); now += 200;
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    now += 300; viaCall(l, 'v1', 's1:t3', now); now += 200;
    assert.equal(l.classify(P, contentHash('v1')), 'kirolex');
  });

  test('local_write 两次写同样内容（中间写过别的）：两次都算 KiroLex', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now });
    for (const [content, call] of [['v1', 't1'], ['v2', 't2'], ['v1', 't3']] as const) {
      const began = now;
      viaCall(l, content, `s1:${call}`, began);
      now += 5; l.expect(P, contentHash(content));               // 同一次写入的 willWrite
      now += 200;
      assert.equal(l.classify(P, contentHash(content)), 'kirolex', content);
      now += 100; viaCall(l, content, `s1:${call}`, began);     // 晚到的完成通知
      now += 100;
    }
    assert.equal(l.classify(P, contentHash('v2')), 'external', '外部恢复历史内容照样提示');
  });

  test('外部恢复历史内容仍然提示：模型写 v1、v2 之后，用户在外部恢复 v1 → 外部', () => {
    let now = 1000;
    const l = new WriteLedger({ now: () => now });
    viaCall(l, 'v1', 's1:t1', now); now += 200;
    assert.equal(l.classify(P, contentHash('v1')), 'kirolex');
    now += 300; viaCall(l, 'v2', 's1:t2', now); now += 200;
    assert.equal(l.classify(P, contentHash('v2')), 'kirolex');
    now += 300;
    assert.equal(l.classify(P, contentHash('v1')), 'external');
  });
});

function viaCall(l: WriteLedger, content: string, call: string, since: number) {
  for (const e of toolEdits({ rawInput: { path: P, content }, cwd: DIR })) {
    l.expect(e.path, editCandidates([''], e).map((c) => contentHash(c)), `${call}|${e.path}`, since);
  }
}

describe('大文件的局部修改（Edit / str_replace）：来源照样认得出', () => {
  test('3MB 的文件留着写之前那一版：模型的 str_replace 通知晚于写盘才到，也能算出写完的样子 → KiroLex', async () => {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { OriginTextCache, hashAndReadStreaming } = await import('../src/main/writeOrigin.ts');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-bigedit-'));
    try {
      const file = path.join(dir, 'big.md');
      const before = '# 大文件\n' + 'line of text\n'.repeat(250_000) + 'TAIL old\n';   // ~3.2MB
      fs.writeFileSync(file, before);
      const cache = new OriginTextCache();
      const seen = await hashAndReadStreaming(file, 64 * 1024 * 1024);   // watcher 打开 / 上次变化时读的那一版
      assert.ok(seen && seen.text === before);
      cache.remember(file, seen!.text!);
      fs.writeFileSync(file, before.replace('TAIL old', 'TAIL new'));    // 模型写盘
      const l = new WriteLedger();
      const pres = [fs.readFileSync(file, 'utf-8'), ...cache.get(file)];  // 通知到的时候：盘上已经是新的，靠缓存里的旧版
      for (const e of toolEdits({ rawInput: { command: 'str_replace', path: file, old_str: 'TAIL old', new_str: 'TAIL new' } })) {
        l.expect(e.path, editCandidates(pres, e).map((c) => contentHash(c)), 's1:t1|big', 0);
      }
      const now = await hashAndReadStreaming(file, 0);
      assert.equal(l.classify(file, now!.hash), 'kirolex');
      assert.equal(now!.text, null, 'maxText = 0 时不拼正文');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('缓存按总量淘汰最久没动过的文件；超过单份上限的不留', async () => {
    const { OriginTextCache } = await import('../src/main/writeOrigin.ts');
    const c = new OriginTextCache({ perFileMax: 100, totalMax: 250 });
    c.remember('/a', 'a'.repeat(100));
    c.remember('/b', 'b'.repeat(100));
    c.remember('/c', 'c'.repeat(100));
    assert.equal(c.has('/a'), false, '最早的那份被挤掉');
    assert.equal(c.has('/c'), true);
    c.remember('/d', 'd'.repeat(101));
    assert.equal(c.has('/d'), false);
    c.remember('/c', 'C'.repeat(50));
    assert.deepEqual(c.get('/c').map((t) => t[0]), ['C', 'c'], '留最近两版');
  });
});
