/**
 * 修订模式的「实际是哪条会话写的」—— `src/main/writeSource.ts`（纯）。
 *
 * 守的是：会话 B 改会话 A 正在预览的文件时，来源记 B（不拿预览所属的会话顶替）：
 *   - 模型写文件工具登记的 key 带着会话 → 按哈希判成 KiroLex 时用它；
 *   - 命令 / 批注认领的结论带着会话 → 用它；
 *   - KiroLex 自己写盘（没有会话的登记）→ 问此刻谁在跑命令 / 处理批注；都没有 = 会话不明；
 *   - 外部修改 → 外部；旁听不改判定结果。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WriteSources, listenLedger, sessionOfKey } from '../src/main/writeSource.ts';
import { WriteLedger } from '../src/main/writeOrigin.ts';

const FILE = path.resolve('/tmp/kirolex-ws/report.docx');

describe('写入来源', () => {
  test('登记 key → 会话（KiroLex 自己写盘的 anon: 没有会话）', () => {
    assert.equal(sessionOfKey('s_B:call_7|0'), 's_B');
    assert.equal(sessionOfKey('anon:3'), undefined);
    assert.equal(sessionOfKey(undefined), undefined);
  });

  test('会话 B 的写文件工具改了文件：按哈希判成 KiroLex，来源是 B', () => {
    const ws = new WriteSources();
    const ledger = listenLedger(new WriteLedger(), ws, () => 1000);
    ledger.expect(FILE, 'h-new', 's_B:call_1|0');
    const origin = ledger.classify(FILE, 'h-new');
    assert.equal(origin, 'kirolex', '旁听不改判定');
    ws.noteVerdict(FILE, { origin, by: 'hash' }, 1000, () => ({ session: 's_A', by: 'review' }));
    assert.deepEqual(ws.lastFor(FILE, 1000), { origin: 'kirolex', session: 's_B', by: 'hash', at: 1000 });
  });

  test('命令 / 批注认领的结论里有会话：用它', () => {
    const ws = new WriteSources();
    ws.noteVerdict(FILE, { origin: 'kirolex', by: 'command', session: 's_C' }, 5, () => null);
    assert.equal(ws.lastFor(FILE, 5)?.session, 's_C');
  });

  test('KiroLex 自己写盘（没有会话的登记）：问此刻谁在处理这份文件；没人就会话不明', () => {
    const ws = new WriteSources();
    const ledger = listenLedger(new WriteLedger(), ws, () => 0);
    ledger.expect(FILE, 'h1');
    ws.noteVerdict(FILE, { origin: ledger.classify(FILE, 'h1'), by: 'hash' }, 0, () => ({ session: 's_D', by: 'review' }));
    assert.equal(ws.lastFor(FILE, 0)?.session, 's_D');
    ledger.expect(FILE, 'h2');
    ws.noteVerdict(FILE, { origin: ledger.classify(FILE, 'h2'), by: 'hash' }, 1, () => null);
    const w = ws.lastFor(FILE, 1)!;
    assert.equal(w.origin, 'kirolex');
    assert.equal(w.session, undefined);
  });

  test('外部修改 → 外部；太久以前的不算', () => {
    const ws = new WriteSources();
    ws.noteVerdict(FILE, { origin: 'external' }, 0);
    assert.equal(ws.lastFor(FILE, 10)?.origin, 'external');
    assert.equal(ws.lastFor(FILE, 10 + 120_001), null);
  });
});

describe('接线（源码扫描）', () => {
  const MAIN = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  const CLIENT = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'revisionClient.ts'), 'utf8');

  test('主进程旁听 writeLedger 和 decideOrigin（判定照旧），revision:writer 给出最近一次的写入者', () => {
    assert.match(MAIN, /const writeLedger = new WriteLedger\(\);\n[\s\S]{0,400}listenLedger\(writeLedger, writeSources\);/);
    assert.match(MAIN, /const v = decideOriginRaw\(byHash, activity, file\);\n\s*try \{ writeSources\.noteVerdict\(file, v, Date\.now\(\), \(\) => activity\.attribute\(file\)\); \}/);
    assert.match(MAIN, /return abs \? writeSources\.lastFor\(abs, Date\.now\(\)\) : null;/);
  });

  test('渲染端：来源问主进程的实际写入者，不拿预览所属的会话顶替；批注只认那条会话自己的', () => {
    assert.match(CLIENT, /w = \(await window\.kiroApi\.revisionWriter\?\.\(sid, path\)\) \?\? null;/);
    assert.match(CLIENT, /const session = w\?\.session;/);
    assert.match(CLIENT, /fresh\.commentSession === session/);
    assert.doesNotMatch(CLIENT, /\.\.\.\(sid \? \{ sessionId: sid \} : \{\}\)/);
  });
});
