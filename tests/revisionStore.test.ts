/**
 * 预览栏修订模式的落盘 —— `src/main/revisionStore.ts` + `fileHistory.ts` 的「钉住基准」。
 *
 * 守的是：改动记录按（会话, 文件）落盘，重新读回来一样（切会话 / 重新挂载 / 重启都从盘上恢复，来源字段也在）；
 * 文字层超过 5MB 不存、退回页级；基准快照钉住后不参与 10 份 / 30 天轮换；「拒绝所有修订」= 写回基准快照、字节一致；
 * 「定稿」后基准 = 当前、列表为空、快照解除钉住。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRecord, writeRecord, normalizeRecord, recordFile, pinPlan, afterRejectAll, pendingCounts, removeRecord, type RevisionRecord } from '../src/main/revisionStore.ts';
import { snapshotFile, pinVersion, listVersions, restoreVersion, MAX_VERSIONS, MAX_AGE_MS, type SessionFile } from '../src/main/fileHistory.ts';
import { diffRevisions, attributeChanges, finalizeBase } from '../src/renderer/revisionModel.ts';

let tmp = '';
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-rev-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const rec = (file: string, over: Partial<RevisionRecord> = {}): RevisionRecord => ({
  v: 1, path: file, sessionId: 's1', createdAt: 1, updatedAt: 1, base: { lines: ['a', 'b'] }, stored: [], seq: 0, ...over,
});

describe('改动记录落盘', () => {
  test('写进去读回来一样（含来源）—— 切会话再切回、重新挂载都从这里恢复', () => {
    const root = path.join(tmp, 'revisions');
    const file = path.join(tmp, 'doc.md');
    const base = { lines: ['一', '二'] };
    const cur = { lines: ['壹', '二', '三'] };
    const { stored } = attributeChanges([], diffRevisions(base, cur), { seq: 1, at: 5, source: { origin: 'kirolex', sessionId: 's1', commentId: 'wl_1', commentLabel: '💬「一」' } });
    writeRecord(root, rec(file, { base, stored, seq: 1 }));
    const back = readRecord(root, 's1', file)!;
    assert.deepEqual(back.base, base);
    assert.deepEqual(back.stored, stored);
    assert.equal(back.stored[0].source.commentId, 'wl_1');
    /* 别的会话看不到这一份（按会话 + 文件记） */
    assert.equal(readRecord(root, 's2', file), null);
    /* 从盘上恢复的列表和之前算的一模一样 */
    const again = attributeChanges(back.stored, diffRevisions(back.base!, cur), null, back.seq);
    assert.deepEqual(again.stored, stored);
  });

  test('文字层超过上限 → 不存文字层、记原因（退回页级）', () => {
    const root = path.join(tmp, 'revisions');
    const file = path.join(tmp, 'big.pdf');
    const out = writeRecord(root, rec(file, { base: { lines: ['x'.repeat(2000)] } }), 1000);
    assert.equal(out.base, null);
    assert.equal(out.baseWhy, 'too-large');
    assert.equal(readRecord(root, 's1', file)!.base, null);
  });

  test('规整：坏字段丢掉，路径 / 会话以调用方为准', () => {
    const r = normalizeRecord({ base: { lines: [1, 2] }, stored: [{ id: 'a', source: { origin: 'bogus' } }, null] }, 's1', '/x', 9);
    assert.equal(r.base, null);
    assert.equal(r.stored.length, 1);
    assert.equal(r.stored[0].source.origin, 'unknown');
  });

  test('有改动才钉住快照', () => {
    assert.equal(pinPlan({ stored: [], snapshot: { id: 'a', hash: 'h', pinned: false } }), 'none');
    assert.equal(pinPlan({ stored: [{ id: 'x', seq: 1, at: 1, source: { origin: 'unknown' } }], snapshot: { id: 'a', hash: 'h', pinned: false } }), 'pin');
    assert.equal(pinPlan({ stored: [{ id: 'x', seq: 1, at: 1, source: { origin: 'unknown' } }], snapshot: { id: 'a', hash: 'h', pinned: true } }), 'none');
  });

  test('标签小圆点：未定稿的改动数', () => {
    const root = path.join(tmp, 'revisions');
    const a = path.join(tmp, 'a.md');
    const b = path.join(tmp, 'b.md');
    writeRecord(root, rec(a, { stored: [{ id: 'x', seq: 1, at: 1, source: { origin: 'external' } }] }));
    writeRecord(root, rec(b));
    assert.deepEqual(pendingCounts(root, 's1', [a, b]), { [a]: 1 });
    removeRecord(root, 's1', a);
    assert.deepEqual(pendingCounts(root, 's1', [a, b]), {});
    assert.ok(recordFile(root, 's1', a).includes(path.join('revisions', 's1')));
  });
});

describe('基准快照：钉住 / 拒绝所有修订 / 定稿', () => {
  const setup = () => {
    const sessions = path.join(tmp, 'sessions');
    const hist = path.join(tmp, 'file-history');
    const abs = path.join(sessions, 's1', 'files', 'report.docx');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const t: SessionFile = { sessionId: 's1', rel: 'report.docx', abs };
    return { hist, abs, t };
  };

  test('钉住的基准不参与 10 份 / 30 天轮换', () => {
    const { hist, abs, t } = setup();
    fs.writeFileSync(abs, Buffer.from([0, 1, 2, 3, 250]));
    const base = snapshotFile(hist, t, 'base', 1000);
    assert.ok(base && base !== 'exists');
    assert.equal(pinVersion(hist, t, (base as any).id, true, 1000), true);
    for (let i = 0; i < MAX_VERSIONS + 5; i += 1) {
      fs.writeFileSync(abs, `v${i}`);
      snapshotFile(hist, t, 'seen', 2000 + i);
    }
    const now = 1000 + MAX_AGE_MS + 10_000;
    snapshotFile(hist, t, 'seen', now);
    const list = listVersions(hist, t, now);
    assert.ok(list.some((v) => v.id === (base as any).id && v.pinned), '钉住的那一版还在');
  });

  test('拒绝所有修订 = 写回基准快照，字节一致；记录回到快照原样、列表清空', () => {
    const { hist, abs, t } = setup();
    const original = Buffer.from([80, 75, 3, 4, 0, 9, 8, 7, 255, 254]);
    fs.writeFileSync(abs, original);
    const base = snapshotFile(hist, t, 'base', 1000) as any;
    pinVersion(hist, t, base.id, true, 1000);
    fs.writeFileSync(abs, Buffer.from('model rewrote it'));
    const r = restoreVersion(hist, t, base.id, 2000);
    assert.equal(r.ok, true);
    assert.deepEqual(fs.readFileSync(abs), original);
    const before = rec(abs, { base: { lines: ['accepted'] }, pristine: { lines: ['orig'] }, stored: [{ id: 'x', seq: 1, at: 1, source: { origin: 'unknown' } }] });
    const after = afterRejectAll(before, 3000);
    assert.deepEqual(after.base, { lines: ['orig'] });
    assert.deepEqual(after.stored, []);
    /* 恢复之后快照那一版仍然钉着（直到定稿） */
    assert.ok(listVersions(hist, t, 2000).some((v) => v.id === base.id && v.pinned));
  });

  test('定稿后：基准 = 当前、列表为空、基准快照解除钉住', () => {
    const { hist, abs, t } = setup();
    fs.writeFileSync(abs, 'old');
    const base = snapshotFile(hist, t, 'base', 1000) as any;
    pinVersion(hist, t, base.id, true, 1000);
    fs.writeFileSync(abs, 'new');
    const cur = { lines: ['new'] };
    const f = finalizeBase(cur);
    assert.deepEqual(f.base, cur);
    assert.deepEqual(f.stored, []);
    assert.equal(pinVersion(hist, t, base.id, false, 2000), true);
    const it = listVersions(hist, t, 2000).find((v) => v.id === base.id);
    assert.ok(it && !it.pinned, '解除钉住');
  });

  test('钉一版已经不在的 → false（调用方记原因）', () => {
    const { hist, t } = setup();
    assert.equal(pinVersion(hist, t, 'nope', true, 1), false);
  });
});

describe('页级退回的改动也算未定稿', () => {
  test('只有页级改动（扫描件 / 文字层超限）：钉住基准快照、标签小圆点计数都算它们', () => {
    const root = path.join(tmp, 'revisions');
    const file = path.join(tmp, 'scan.pdf');
    const stored = [{ id: 'page:3', seq: 1, at: 1, source: { origin: 'external' as const } }];
    assert.equal(pinPlan({ stored, snapshot: { id: 'a', hash: 'h', pinned: false } }), 'pin');
    writeRecord(root, rec(file, { base: null, baseWhy: 'no-text', prints: ['p1', 'p2', 'p3'], stored, seq: 1 }));
    assert.deepEqual(pendingCounts(root, 's1', [file]), { [file]: 1 });
    const back = readRecord(root, 's1', file)!;
    assert.deepEqual(back.stored, stored);
  });
});

describe('基准快照第一次打开就钉住', () => {
  test('预览关着期间连着改写十几次、又过了 30 多天：首次打开时的基准还在，能读回原样', async () => {
    const { takeBaseSnapshot } = await import('../src/main/revisionStore.ts');
    const { findVersion, pruneAllHistory } = await import('../src/main/fileHistory.ts');
    const sessions = path.join(tmp, 'sessions');
    const hist = path.join(tmp, 'file-history');
    const abs = path.join(sessions, 's1', 'files', 'deck.pptx');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const original = Buffer.from([1, 2, 3, 4, 5]);
    fs.writeFileSync(abs, original);
    const t: SessionFile = { sessionId: 's1', rel: 'deck.pptx', abs };
    const snap = await takeBaseSnapshot(hist, t, 1000);
    assert.ok(snap && snap.pinned, '存下来就钉住');
    for (let i = 0; i < MAX_VERSIONS + 5; i += 1) {
      fs.writeFileSync(abs, 'rewrite ' + i);
      snapshotFile(hist, t, 'seen', 2000 + i);
    }
    pruneAllHistory(hist, 1000 + MAX_AGE_MS + 86_400_000);
    const v = findVersion(hist, t, snap!.id);
    assert.ok(v, '基准那一版没被轮换删掉');
    assert.deepEqual(fs.readFileSync(v!.blob), original);
  });

  test('已经有同样内容的一版：用那一版并钉住', async () => {
    const { takeBaseSnapshot } = await import('../src/main/revisionStore.ts');
    const abs = path.join(tmp, 'sessions', 's1', 'files', 'a.md');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'x');
    const hist = path.join(tmp, 'file-history');
    const t: SessionFile = { sessionId: 's1', rel: 'a.md', abs };
    const first = snapshotFile(hist, t, 'seen', 10) as any;
    const snap = await takeBaseSnapshot(hist, t, 20);
    assert.equal(snap?.id, first.id);
    assert.equal(snap?.pinned, true);
  });
});

describe('拒绝可以把文件改回空的', () => {
  test('批注写回仍不写空内容；修订模式的拒绝允许（空文件 / 只有空白）', async () => {
    const { emptyWriteRefused } = await import('../src/main/revisionStore.ts');
    assert.equal(emptyWriteRefused('', false), true);
    assert.equal(emptyWriteRefused('  \n', false), true);
    assert.equal(emptyWriteRefused('', true), false);
    assert.equal(emptyWriteRefused('  \n', true), false);
    assert.equal(emptyWriteRefused(undefined, true), true);
  });

  test('空文件加了文字 / 只有空白的文件加了文字：拒绝后正文回到空 / 原来的空白', async () => {
    const { diffRevisions, rejectChanges } = await import('../src/renderer/revisionModel.ts');
    const empty = { lines: [''] };
    const cur = { lines: ['新加的一段'] };
    assert.equal(rejectChanges(cur, diffRevisions(empty, cur)).lines.join('\n'), '');
    const blank = { lines: ['  ', ''] };
    const cur2 = { lines: ['  ', '正文'] };
    assert.equal(rejectChanges(cur2, diffRevisions(blank, cur2)).lines.join('\n'), '  \n');
  });
});

describe('两条会话拿同一版当基准：钉住按会话各自持有', () => {
  const setup2 = () => {
    const hist = path.join(tmp, 'file-history');
    const abs = path.join(tmp, 'sessions', 's1', 'files', 'shared.docx');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const original = Buffer.from([9, 8, 7, 6, 5, 4]);
    fs.writeFileSync(abs, original);
    return { hist, abs, original, t: { sessionId: 's1', rel: 'shared.docx', abs } as SessionFile };
  };

  test('A 定稿只去掉 A 那一份；之后连着改写十几次、过了 30 多天，B 的基准还在、能整份写回', async () => {
    const { takeBaseSnapshot, pinHolder } = await import('../src/main/revisionStore.ts');
    const { findVersion, pruneAllHistory } = await import('../src/main/fileHistory.ts');
    const { hist, abs, original, t } = setup2();
    const a = await takeBaseSnapshot(hist, t, 1000, pinHolder('sA'));
    const b = await takeBaseSnapshot(hist, t, 1001, pinHolder('sB'));
    assert.equal(a?.id, b?.id, '内容一样 = 同一版');
    /* A 定稿：解除 A 那一份 */
    assert.equal(pinVersion(hist, t, a!.id, false, 2000, pinHolder('sA')), true);
    for (let i = 0; i < MAX_VERSIONS + 5; i += 1) { fs.writeFileSync(abs, 'v' + i); snapshotFile(hist, t, 'seen', 3000 + i); }
    pruneAllHistory(hist, 2000 + MAX_AGE_MS + 86_400_000);
    assert.ok(findVersion(hist, t, b!.id), 'B 还持有，没被轮换删掉');
    /* B 全部撤销：用这份快照写回，字节一致 */
    assert.equal(restoreVersion(hist, t, b!.id, 2000 + MAX_AGE_MS + 86_400_000 + 1).ok, true);
    assert.deepEqual(fs.readFileSync(abs), original);
  });

  test('两边都定稿了才解除钉住，之后照常参与轮换', async () => {
    const { takeBaseSnapshot, pinHolder } = await import('../src/main/revisionStore.ts');
    const { findVersion, pruneAllHistory } = await import('../src/main/fileHistory.ts');
    const { hist, abs, t } = setup2();
    const a = await takeBaseSnapshot(hist, t, 1000, pinHolder('sA'));
    await takeBaseSnapshot(hist, t, 1001, pinHolder('sB'));
    pinVersion(hist, t, a!.id, false, 2000, pinHolder('sA'));
    pinVersion(hist, t, a!.id, false, 2000, pinHolder('sB'));
    for (let i = 0; i < MAX_VERSIONS + 5; i += 1) { fs.writeFileSync(abs, 'w' + i); snapshotFile(hist, t, 'seen', 3000 + i); }
    pruneAllHistory(hist, 2000 + MAX_AGE_MS + 86_400_000);
    assert.equal(findVersion(hist, t, a!.id), null, '没人持有了：照常被轮换删掉');
  });
});

describe('接受一处之后「全部撤销」：写回钉住的快照（字节一致），接受过的那处也撤回', () => {
  test('主进程那条路：restoreVersion 写回快照 → afterRejectAll 让基准回到快照原样、改动清空', async () => {
    const { takeBaseSnapshot, pinHolder } = await import('../src/main/revisionStore.ts');
    const { diffRevisions, acceptChanges, attributeChanges } = await import('../src/renderer/revisionModel.ts');
    const hist = path.join(tmp, 'file-history');
    const abs = path.join(tmp, 'sessions', 's1', 'files', 'notes.md');
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const v0 = '甲：一\n乙：二\n';
    fs.writeFileSync(abs, v0);
    const t: SessionFile = { sessionId: 's1', rel: 'notes.md', abs };
    const snap = await takeBaseSnapshot(hist, t, 1000, pinHolder('s1'));
    const base = { lines: v0.split('\n') };
    fs.writeFileSync(abs, '甲：壹\n乙：贰\n');
    const cur = { lines: '甲：壹\n乙：贰\n'.split('\n') };
    const cs = diffRevisions(base, cur);
    assert.equal(cs.length, 2);
    /* 接受第一处：基准文字层改了，pristine 留着原样 */
    const accepted = acceptChanges(base, [cs[0]]);
    const { stored } = attributeChanges([], diffRevisions(accepted, cur), null);
    const record = rec(abs, { base: accepted, pristine: base, stored, snapshot: { id: snap!.id, hash: snap!.hash, pinned: true } });
    /* 全部撤销 */
    assert.equal(restoreVersion(hist, t, snap!.id, 2000).ok, true);
    assert.equal(fs.readFileSync(abs, 'utf8'), v0, '两处都撤回了（包括接受过的那处）');
    const after = afterRejectAll(record, 2000);
    assert.deepEqual(after.base, base);
    assert.deepEqual(after.stored, []);
    assert.deepEqual(diffRevisions(after.base!, { lines: v0.split('\n') }), []);
  });
});
