import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  transcriptEntries, entriesText, diffEntries, applyOps, viewFromEntries, HlcClock, formatHlc, encodeBody, decodeBody,
  encodeOps, decodeOps, CorruptObject, linePayload, putLine, unionForSnapshot, logKey, seqOfLogKey, isLogLayoutKey, parsePointer,
  mergeHeads, sameEntries, SHA_META, type LogOp, type IndexRow,
} from '../src/main/sessionLog.ts';

/*
 * 会话增量同步的纯逻辑（format 2）：一行一个 key、改了什么、怎么应用、怎么编码。
 */

const L = (id: string, content = id, extra: Record<string, unknown> = {}) => JSON.stringify({ id, role: 'assistant', content, ts: 1, ...extra });
const text = (...lines: string[]) => lines.map((l) => `${l}\n`).join('');
const rows = (t: string): IndexRow[] => transcriptEntries(t).entries.map((e) => ({ key: e.key, hash: e.hash, hlc: '', lineHlc: '' }));

describe('transcriptEntries', () => {
  test('同一个 id 第二次出现是 id#2；空行、\\r 不算；正在写的半行不算', () => {
    const t = `${L('a')}\r\n\n${L('b')}\n${L('a', 'again')}\n{"id":"c","con`;
    const { entries, torn } = transcriptEntries(t);
    assert.deepEqual(entries.map((e) => e.key), ['a', 'b', 'a#2']);
    assert.equal(torn, true);
    assert.equal(entries[0].line, L('a'));
  });
  test('没有 id 的行按内容摘要当 key（同样的行第二次是 #2）', () => {
    const { entries } = transcriptEntries(text('{"x":1}', '{"x":1}', 'not json'));
    assert.equal(entries.length, 3);
    assert.match(entries[0].key, /^~/);
    assert.equal(entries[1].key, `${entries[0].key}#2`);
  });
  test('entriesText 往返', () => {
    const t = text(L('a'), L('b'));
    assert.equal(entriesText(transcriptEntries(t).entries), t);
  });
});

describe('diffEntries', () => {
  test('末尾多出来的 → put（after = 前一条）', () => {
    const before = text(L('a'), L('b'));
    const d = diffEntries(rows(before), transcriptEntries(before + text(L('c'))).entries);
    assert.equal(d.kind, 'ops');
    if (d.kind !== 'ops') return;
    assert.deepEqual(d.ops.map((o) => [o.op, (o as any).id, o.after]), [['put', 'c', 'b']]);
  });
  test('同 id 内容变了 → put 替换；没变 → none', () => {
    const before = text(L('a'), L('b'));
    assert.equal(diffEntries(rows(before), transcriptEntries(before).entries).kind, 'none');
    const d = diffEntries(rows(before), transcriptEntries(text(L('a'), L('b', 'b', { turnUsage: { in: 1 } }))).entries);
    assert.equal(d.kind === 'ops' && d.replaced, 1);
  });
  test('末尾一段没了（重跑 / 回滚）→ cut 列出被去掉的 key', () => {
    const before = text(L('a'), L('b'), L('c'));
    const d = diffEntries(rows(before), transcriptEntries(text(L('a'), L('x'))).entries);
    assert.equal(d.kind, 'ops');
    if (d.kind !== 'ops') return;
    assert.deepEqual(d.ops[0], { op: 'cut', after: 'a', drop: ['b', 'c'] });
    assert.equal((d.ops[1] as any).id, 'x');
  });
  test('中间删了一条 → cut 只列那一条', () => {
    const d = diffEntries(rows(text(L('a'), L('b'), L('c'))), transcriptEntries(text(L('a'), L('c'))).entries);
    assert.equal(d.kind === 'ops' && JSON.stringify(d.ops), JSON.stringify([{ op: 'cut', after: 'a', drop: ['b'] }]));
  });
  test('顺序乱了：小的末尾整段重传，大的改成快照', () => {
    const d = diffEntries(rows(text(L('a'), L('b'), L('c'))), transcriptEntries(text(L('a'), L('c'), L('b'))).entries);
    assert.equal(d.kind, 'ops');
    const big = 'x'.repeat(300 * 1024);
    const d2 = diffEntries(rows(text(L('a'), L('b', big), L('c', big))), transcriptEntries(text(L('a'), L('c', big), L('b', big))).entries);
    assert.equal(d2.kind, 'snapshot');
  });
});

describe('applyOps', () => {
  const clock = (dev: string, t0: number) => { let t = t0; return new HlcClock(dev, () => t++); };
  test('按 hlc 应用：两台交替追加，结果和到达顺序无关', () => {
    const base = viewFromEntries(transcriptEntries(text(L('a'))).entries);
    const A = clock('A', 100); const B = clock('B', 101);
    const a1: LogOp = { op: 'put', id: 'a1', after: 'a', ...linePayload(L('a1')), hlc: A.tick() };
    const b1: LogOp = { op: 'put', id: 'b1', after: 'a', ...linePayload(L('b1')), hlc: B.tick() };
    const one = applyOps(applyOps(base, [a1]).view, [b1]);
    const two = applyOps(applyOps(base, [b1]).view, [a1]);
    assert.deepEqual(one.view.map((r) => r.key), ['a', 'a1', 'b1']);
    assert.deepEqual(two.view.map((r) => r.key), ['a', 'a1', 'b1']);
    assert.equal(one.appendOnly, true);
    assert.equal(two.appendOnly, false);   // 晚到的、hlc 更小的那条要插队
  });
  test('同 key 只认 hlc 更大的替换；重放同一条什么都不做', () => {
    const base = viewFromEntries(transcriptEntries(text(L('a'))).entries);
    const p1: LogOp = { op: 'put', id: 'a', after: null, ...linePayload(L('a', 'v1')), hlc: formatHlc(10, 0, 'A') };
    const p0: LogOp = { op: 'put', id: 'a', after: null, ...linePayload(L('a', 'v0')), hlc: formatHlc(5, 0, 'B') };
    const r = applyOps(base, [p1, p0]);
    assert.equal(JSON.parse(r.view[0].line).content, 'v1');
    assert.equal(applyOps(r.view, [p1]).replaced, 0);
  });
  test('cut 只删列出的、而且是在它之前写的行', () => {
    const base = viewFromEntries(transcriptEntries(text(L('a'), L('b'), L('c'))).entries);
    const cut: LogOp = { op: 'cut', after: 'a', drop: ['b', 'c'], hlc: formatHlc(10, 0, 'A') };
    const late: LogOp = { op: 'put', id: 'd', after: 'c', ...linePayload(L('d')), hlc: formatHlc(9, 0, 'B') };
    const r = applyOps(base, [cut, late]);
    assert.deepEqual(r.view.map((x) => x.key), ['a', 'd']);   // B 同时追加的 d 不被 A 的截断带走
    assert.equal(r.cut, 2);
  });
});

describe('HlcClock', () => {
  test('单调递增；看到更大的之后都比它大', () => {
    let t = 1000;
    const c = new HlcClock('A', () => t);
    const h1 = c.tick(); const h2 = c.tick();
    assert.ok(h2 > h1);
    c.observe(formatHlc(5000, 3, 'B'));
    assert.ok(c.tick() > formatHlc(5000, 3, 'B'));
    t = 9000;
    assert.ok(c.tick().startsWith('000000000009000-'));
  });
});

describe('编码', () => {
  test('zstd + sha256 往返；sha256 不符 / 解不开 → CorruptObject', async () => {
    const ops: LogOp[] = [{ op: 'put', id: 'a', after: null, ...linePayload(L('a')), hlc: formatHlc(1, 0, 'A') }];
    const enc = await encodeBody(encodeOps(ops));
    assert.equal(enc.meta['kl-encoding'], 'zstd');
    assert.deepEqual(decodeOps(await decodeBody(enc.body, enc.meta)), ops);
    await assert.rejects(decodeBody(enc.body, { ...enc.meta, [SHA_META]: '0'.repeat(64) }), CorruptObject);
    await assert.rejects(decodeBody(Buffer.from('nope'), enc.meta), CorruptObject);
  });
  test('能原样往返的行放 msg，否则放 raw', () => {
    assert.ok('msg' in linePayload(L('a')));
    const odd = '{"id":"a",  "x":1}';
    const p = linePayload(odd);
    assert.ok('raw' in p);
    assert.equal(putLine({ op: 'put', id: 'a', after: null, ...p, hlc: formatHlc(1, 0, 'A') }), odd);
  });
});

describe('其他', () => {
  test('key 布局', () => {
    const k = logKey('kl', 's_1', 'dev1', 12);
    assert.equal(k, 'kl/v1/sessions/s_1/log/dev1/00000012.jsonl.zst');
    assert.equal(seqOfLogKey(k), 12);
    assert.ok(isLogLayoutKey('kl', 's_1', k));
    assert.ok(isLogLayoutKey('kl', 's_1', 'kl/v1/sessions/s_1/snapshot.json'));
    assert.ok(!isLogLayoutKey('kl', 's_1', 'kl/v1/sessions/s_1/record.json'));
  });
  test('parsePointer 只认 format 2', () => {
    assert.equal(parsePointer('{"format":1,"key":"x","covers":{}}'), null);
    assert.equal(parsePointer('{"format":2,"key":"x","covers":{"a":3,"b":-1}}')?.covers.a, 3);
    assert.equal(parsePointer('{"format":2,"key":"x","covers":{"a":3,"b":-1}}')?.covers.b, undefined);
  });
  test('mergeHeads 每台取大的', () => {
    assert.deepEqual(mergeHeads({ a: 3, b: 1 }, { b: 4 }, undefined), { a: 3, b: 4 });
  });
  test('unionForSnapshot：本机为主 + 云上独有的插在原来的前一条后面；本机删掉的不补回', () => {
    const local = transcriptEntries(text(L('a'), L('c'))).entries;
    const cloud = viewFromEntries(transcriptEntries(text(L('a'), L('b'), L('c'), L('d'))).entries);
    assert.deepEqual(unionForSnapshot(local, cloud, new Set()).map((e) => e.key), ['a', 'b', 'c', 'd']);
    assert.deepEqual(unionForSnapshot(local, cloud, new Set(['b'])).map((e) => e.key), ['a', 'c', 'd']);
    assert.ok(sameEntries(local, local));
  });
});
