/**
 * 会话交付物的历史版本（src/main/fileHistory.ts）：
 * 只管会话 files/ 里的文件、按会话 id + 相对路径存；覆盖前存一版、内容相同不存、每份最多 10 版、超过 30 天清掉、大文件照样存；
 * 每一轮前后 / 写完之后记下「当时那一版」，所以模型只发「已完成」、脚本生成、文件没在预览里开着，覆盖之前那一版也找得回来；
 * 恢复前当前内容必须找得回来，否则不恢复；历史目录不进 📦 产出、不进 S3 同步；接线和弹窗。
 */
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HISTORY_DIR, MAX_VERSIONS, MAX_AGE_MS, sessionFileOf, saveVersion, snapshotFile, recordCurrentVersions, listVersions, findVersion,
  currentHashFor, restoreVersion, pruneAllHistory, waitForRecording, ViewerHistory, snapshotFileAsync, type SessionFile,
} from '../src/main/fileHistory.ts';
import { recordWrite, emptyOutputs, defaultKeyOutput, editInPlaceNote } from '../src/main/sessionOutputs.ts';
import { planUpload } from '../src/main/s3Sync.ts';
import { historyPreviewKind, historyReasonKey, formatBytes, historyWhen, historyViewState } from '../src/renderer/fileHistoryView.ts';

let home = '';
let kx = '';
let root = '';
let sessions = '';
let filesDir = '';
const SID = 's_1797480377709_hist';
const T0 = Date.UTC(2026, 11, 22, 8, 0, 0);
const at = (rel: string): SessionFile => ({ sessionId: SID, rel, abs: path.join(filesDir, ...rel.split('/')) });
const contents = (t: SessionFile, now = T0 + 99_000) => listVersions(root, t, now).map((v) => fs.readFileSync(v.blob, 'utf-8'));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-history-'));
  kx = path.join(home, '.kirolex');
  root = path.join(kx, HISTORY_DIR);
  sessions = path.join(kx, 'sessions');
  filesDir = path.join(sessions, SID, 'files');
  fs.mkdirSync(path.join(filesDir, 'report'), { recursive: true });
});
afterEach(() => {
  /* blob 是只读的：先放开再删（Windows 上只读文件删不掉） */
  const unlock = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) unlock(p); else try { fs.chmodSync(p, 0o644); } catch { /* */ } } };
  try { unlock(home); } catch { /* */ }
  fs.rmSync(home, { recursive: true, force: true });
});

describe('范围：只管会话 files/ 里的文件，按会话 id + 相对路径存', () => {
  test('files/ 里的认得出会话和相对路径；会话目录本身、项目目录、别的本机文件都不算', () => {
    assert.deepEqual(sessionFileOf(sessions, path.join(filesDir, 'report', '周报.docx')), { sessionId: SID, rel: 'report/周报.docx', abs: path.join(filesDir, 'report', '周报.docx') });
    assert.equal(sessionFileOf(sessions, path.join(sessions, SID, 'record.json')), null);
    assert.equal(sessionFileOf(sessions, path.join(home, 'project', 'a.md')), null);
    assert.equal(sessionFileOf(sessions, path.join(kx, 'memory', 'global.md')), null);
    assert.equal(sessionFileOf(sessions, filesDir), null);
  });
  test('历史放在 file-history/<会话 id>/ 下', () => {
    fs.writeFileSync(at('a.md').abs, 'x');
    snapshotFile(root, at('a.md'), 'model', T0);
    assert.deepEqual(fs.readdirSync(root), [SID]);
  });
});

describe('覆盖前存一版', () => {
  test('存的是盘上旧的那一版；内容相同不存；文件不在不存，0 字节的空文件照样存（清空 ≠ 不存在）', () => {
    const t = at('方案.md');
    fs.writeFileSync(t.abs, 'v1');
    assert.ok(snapshotFile(root, t, 'model', T0));
    fs.writeFileSync(t.abs, 'v2');
    assert.equal(snapshotFile(root, at('nope.md'), 'model', T0), null);
    fs.writeFileSync(at('empty.md').abs, '');
    assert.ok(snapshotFile(root, at('empty.md'), 'model', T0), '空文件也是一版');
    assert.equal(listVersions(root, at('empty.md'), T0)[0].size, 0);
    assert.ok(snapshotFile(root, t, 'external', T0 + 1000));
    assert.equal(snapshotFile(root, t, 'kirolex', T0 + 2000), 'exists', 'v2 已经存过了');
    fs.writeFileSync(t.abs, 'v1');
    assert.equal(snapshotFile(root, t, 'kirolex', T0 + 3000), 'exists', '和更早的某一版一样也不存（不多一份）');
    /* 又看到了 v1：它那一版的时间刷新成现在，排到最新（见下面「时间刷新成现在」那条） */
    assert.deepEqual(contents(t), ['v1', 'v2'], '新的在前');
  });
  test('列表不含和当前内容一样的那一版（那不是历史）；一版都没有 = 空（预览栏不显示「🕘 历史」）', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'only');
    snapshotFile(root, t, 'seen', T0);
    assert.equal(listVersions(root, t, T0, currentHashFor(root, t)).length, 0);
    fs.writeFileSync(t.abs, 'second');
    assert.deepEqual(listVersions(root, t, T0, currentHashFor(root, t)).map((v) => fs.readFileSync(v.blob, 'utf-8')), ['only']);
  });
  test('blob 带原扩展名、只读（docx / pptx 也能照样预览，预览时改不了它）', () => {
    const t = at('TAP.docx');
    fs.writeFileSync(t.abs, Buffer.from([0x50, 0x4b, 3, 4]));
    snapshotFile(root, t, 'model', T0);
    const [v] = listVersions(root, t, T0);
    assert.equal(path.extname(v.blob), '.docx');
    if (process.platform !== 'win32') assert.equal(fs.statSync(v.blob).mode & 0o222, 0);
    else assert.throws(() => fs.writeFileSync(v.blob, 'x'), '只读文件写不进去');
  });
  test('大文件照样存（没有大小上限，按块复制）', () => {
    const t = at('big.pptx');
    const big = Buffer.alloc(25 * 1024 * 1024, 7);
    fs.writeFileSync(t.abs, big);
    assert.ok(snapshotFile(root, t, 'model', T0));
    const [v] = listVersions(root, t, T0);
    assert.equal(fs.statSync(v.blob).size, big.length);
    assert.equal(v.size, big.length);
  });
  test('每份文件最多留 10 版，多了删最早的（blob 一起删）', () => {
    const t = at('a.md');
    for (let i = 0; i < MAX_VERSIONS + 3; i += 1) assert.ok(saveVersion(root, t, Buffer.from(`v${i}`), 'model', T0 + i * 1000));
    const list = listVersions(root, t, T0 + 99_000);
    assert.equal(list.length, MAX_VERSIONS);
    assert.equal(fs.readFileSync(list[list.length - 1].blob, 'utf-8'), 'v3');
    assert.equal(fs.readdirSync(path.dirname(list[0].blob)).filter((n) => n !== 'index.json').length, MAX_VERSIONS);
  });
  test('超过 30 天的清掉：列表不显示，启动扫一遍时删掉（空了的目录整个删）', () => {
    saveVersion(root, at('a.md'), Buffer.from('old'), 'model', T0);
    saveVersion(root, at('b.md'), Buffer.from('b'), 'model', T0);
    saveVersion(root, at('a.md'), Buffer.from('new'), 'model', T0 + MAX_AGE_MS);
    assert.deepEqual(contents(at('a.md'), T0 + MAX_AGE_MS + 1), ['new']);
    assert.equal(pruneAllHistory(root, T0 + MAX_AGE_MS + 1), 2);
    assert.equal(fs.readdirSync(path.join(root, SID)).length, 1, 'b.md 那一份整个删掉了');
    assert.equal(listVersions(root, at('a.md'), T0 + MAX_AGE_MS + 1).length, 1);
  });
});

describe('不靠通知时机：一轮前后 / 写完之后记下当时那一版', () => {
  test('文件没在预览里开着、模型只发了「已完成」（写之前没机会存）：覆盖之前那一版照样找得回来', async () => {
    const t = at('report/周报.docx');
    fs.writeFileSync(t.abs, '第一版');
    /* 一轮开始前：files/ 里每份文件此刻的内容记下来 */
    assert.equal(await recordCurrentVersions(root, SID, filesDir, ['report/周报.docx'], T0), 1);
    /* 这一轮模型直接覆盖写（没有任何写之前的钩子） */
    fs.writeFileSync(t.abs, '第二版');
    /* 一轮结束后：写出来的这一版也记下 */
    assert.equal(await recordCurrentVersions(root, SID, filesDir, ['report/周报.docx'], T0 + 1000), 1);
    fs.writeFileSync(t.abs, '第三版');
    assert.deepEqual(listVersions(root, t, T0 + 2000, currentHashFor(root, t)).map((v) => fs.readFileSync(v.blob, 'utf-8')), ['第二版', '第一版']);
  });
  test('同一时刻连写两次、长度一样（size + mtime 分不出）：照样认出内容变了', async () => {
    const t = at('a.md');
    const when = new Date();
    fs.writeFileSync(t.abs, 'AAAA');
    fs.utimesSync(t.abs, when, when);
    await recordCurrentVersions(root, SID, filesDir, ['a.md'], T0);
    fs.writeFileSync(t.abs, 'BBBB');
    fs.utimesSync(t.abs, when, when);
    assert.equal(await recordCurrentVersions(root, SID, filesDir, ['a.md'], T0 + 1), 1, '内容变了就要记');
    assert.deepEqual(listVersions(root, t, T0 + 2, currentHashFor(root, t)).map((v) => fs.readFileSync(v.blob, 'utf-8')), ['AAAA']);
  });
  test('文件很久没变、它那一版刚过 30 天（每天的清理还没跑）：一轮开始前照样确认它还在，之后被脚本覆盖、一轮结束再记，覆盖前的内容找得回来', async () => {
    const t = at('report/方案.docx');
    fs.writeFileSync(t.abs, '原稿');
    /* 文件是很久以前写的（mtime 在过去）：这样「没变就跳过」那条快路真的会走到 */
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(t.abs, old, old);
    assert.equal(await recordCurrentVersions(root, SID, filesDir, ['report/方案.docx'], T0), 1);
    /* 31 天后的一轮：文件一直没变 */
    const later = T0 + MAX_AGE_MS + 60_000;
    await recordCurrentVersions(root, SID, filesDir, ['report/方案.docx'], later);
    const cur = listVersions(root, t, later).find((v) => fs.readFileSync(v.blob, 'utf-8') === '原稿');
    assert.ok(cur, '轮前那一下没有跳过：原稿那一版还在保留期里');
    assert.ok(later - cur!.at <= MAX_AGE_MS);
    /* 这一轮里模型用脚本覆盖（没有任何写之前的钩子），一轮结束再记 */
    fs.writeFileSync(t.abs, '脚本改过的稿子');
    await recordCurrentVersions(root, SID, filesDir, ['report/方案.docx'], later + 1000);
    const back = listVersions(root, t, later + 2000, currentHashFor(root, t)).map((v) => fs.readFileSync(v.blob, 'utf-8'));
    assert.deepEqual(back, ['原稿'], '覆盖前的内容找得回来');
    assert.equal(pruneAllHistory(root, later + 3000), 0, '每天的清理跑了也还在');
  });
  test('没变的文件：当前那一版的 blob 不见了（被删 / 坏了）→ 下一次记的时候重新存', async () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'keep');
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(t.abs, old, old);
    await recordCurrentVersions(root, SID, filesDir, ['a.md'], T0);
    const [v] = listVersions(root, t, T0);
    fs.chmodSync(v.blob, 0o644);
    fs.rmSync(v.blob);
    assert.equal(listVersions(root, t, T0 + 1).length, 0);
    await recordCurrentVersions(root, SID, filesDir, ['a.md'], T0 + 1000);
    assert.deepEqual(listVersions(root, t, T0 + 2000).map((x) => fs.readFileSync(x.blob, 'utf-8')), ['keep']);
  });
  test('没变的文件不重复记', async () => {
    fs.writeFileSync(at('a.md').abs, 'same');
    assert.equal(await recordCurrentVersions(root, SID, filesDir, ['a.md'], T0), 1);
    assert.equal(await recordCurrentVersions(root, SID, filesDir, ['a.md'], T0 + 1000), 0);
    assert.equal(listVersions(root, at('a.md'), T0 + 2000).length, 1);
  });
});

describe('一轮开始前一定等记录做完再放模型出去', () => {
  test('记录比 3 秒（这里缩成 20ms）还慢：照样等它做完才放行，中途说一声', async () => {
    const order: string[] = [];
    let slow = 0;
    await waitForRecording(async () => { await new Promise((r) => setTimeout(r, 120)); order.push('recorded'); }, { slowMs: 20, onSlow: () => { slow += 1; order.push('slow-notice'); } });
    order.push('released');
    assert.deepEqual(order, ['slow-notice', 'recorded', 'released'], '先记完再放行（不是等 slowMs 就放）');
    assert.equal(slow, 1);
  });
  test('记得快：不提示；记录出错：照样放行（存不了历史不挡发消息）', async () => {
    let slow = 0;
    await waitForRecording(async () => {}, { slowMs: 50, onSlow: () => { slow += 1; } });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(slow, 0);
    await waitForRecording(async () => { throw new Error('disk'); }, { slowMs: 50 });
  });
  test('真的扫一个慢的 files/：模型在放行之后才覆盖，每份文件覆盖前的内容都在', async () => {
    const rels = Array.from({ length: 30 }, (_, i) => `f${i}.md`);
    for (const r of rels) fs.writeFileSync(at(r).abs, `原稿 ${r}`);
    /* 每份文件之间人为拖慢一点：整个记录比 slowMs 长 */
    const slowRecord = async () => {
      for (const r of rels) { await recordCurrentVersions(root, SID, filesDir, [r], T0); await new Promise((x) => setTimeout(x, 5)); }
    };
    let noticed = false;
    await waitForRecording(slowRecord, { slowMs: 30, onSlow: () => { noticed = true; } });
    assert.ok(noticed);
    /* 放行之后模型（脚本）把所有文件都覆盖了 */
    for (const r of rels) fs.writeFileSync(at(r).abs, '改过');
    for (const r of rels) {
      assert.deepEqual(listVersions(root, at(r), T0 + 1, currentHashFor(root, at(r))).map((v) => fs.readFileSync(v.blob, 'utf-8')), [`原稿 ${r}`], r);
    }
  });
});

describe('预览盯着的文件：打开时存原稿（小文件当场、大文件排队），「改之前那一版」记在盘上不放内存', () => {
  const statOf = (f: string) => { try { const st = fs.statSync(f); return { size: st.size, mtimeMs: st.mtimeMs }; } catch { return null; } };
  /** 和主进程同一套：小的同步 snapshotFile，大的按流 snapshotFileAsync（`gate` 让大文件那一下停在「正在记录」） */
  const viewer = (o: { bigBytes?: number; log?: string[]; gate?: Promise<void>; started?: () => void } = {}) => new ViewerHistory({
    stat: statOf,
    recordNow: (f) => !!snapshotFile(root, sessionFileOf(sessions, f)!, 'seen', T0),
    recordQueued: async (f, expect) => {
      o.started?.();
      if (o.gate) await o.gate;
      const r = await snapshotFileAsync(root, sessionFileOf(sessions, f)!, 'seen', T0);
      if (!r) return false;
      if (!expect) return true;
      const st = statOf(f);
      return !!st && st.size === expect.size && st.mtimeMs === expect.mtimeMs;
    },
    log: (m) => o.log?.push(m),
    bigBytes: o.bigBytes,
  });
  test('小文件（16MB 以下）打开时当场存原稿，不进队列（setWatched 一返回原稿就在）', () => {
    const t = at('方案.md');
    fs.writeFileSync(t.abs, '原稿');
    const h = viewer();
    void h.setWatched([t.abs]);
    assert.deepEqual(listVersions(root, t, T0 + 1).map((v) => fs.readFileSync(v.blob, 'utf-8')), ['原稿'], '同步存好，不用等');
  });
  test('回归：大文件 A 正在记录时打开没有历史的小文件 B，B 打开后马上被外部改写 —— B 的原稿在、是改写前的、能从「🕘 历史」恢复', async () => {
    const A = at('deck.pptx');
    const B = at('notes.md');
    fs.writeFileSync(A.abs, Buffer.alloc(4096, 1));
    fs.writeFileSync(B.abs, 'B 的原稿');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = false;
    const h = viewer({ bigBytes: 1024, gate, started: () => { started = true; } });
    const recordingA = h.setWatched([A.abs]);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(started, 'A 正在记录');
    void h.setWatched([A.abs, B.abs]);
    /* B 打开后马上被外部改写（A 还卡在记录里） */
    fs.writeFileSync(B.abs, '外部改写之后');
    const list = listVersions(root, B, T0 + 1, currentHashFor(root, B));
    assert.deepEqual(list.map((v) => fs.readFileSync(v.blob, 'utf-8')), ['B 的原稿'], '原稿快照在，内容是改写前的');
    /* 「🕘 历史」里点「恢复这一版」 */
    assert.deepEqual(restoreVersion(root, B, list[0].id, T0 + 2), { ok: true });
    assert.equal(fs.readFileSync(B.abs, 'utf-8'), 'B 的原稿');
    release();
    await recordingA;
  });
  test('大文件排队期间已经变了：不存、日志里记「原稿未能留存」（带路径），历史里没有它', async () => {
    const A = at('a.pdf');
    const C = at('c.pptx');
    fs.writeFileSync(A.abs, Buffer.alloc(4096, 1));
    fs.writeFileSync(C.abs, Buffer.alloc(4096, 2));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const log: string[] = [];
    const h = viewer({ bigBytes: 1024, gate, log });
    const done = h.setWatched([A.abs, C.abs]);
    /* C 还在 A 后面排着：被改了 */
    fs.writeFileSync(C.abs, Buffer.alloc(8192, 3));
    release();
    await done;
    assert.equal(log.length, 1);
    assert.match(log[0], /原稿未能留存/);
    assert.ok(log[0].includes(C.abs), log[0]);
    assert.equal(listVersions(root, C, T0 + 1).length, 0, '读到的新内容没有被当成原稿存');
    assert.equal(listVersions(root, A, T0 + 1).length, 1, 'A 照常存好');
  });
  test('打开 A → 关掉标签 → 外面改成 B → 重新打开（看到 B）→ 外面再改成 C：B 在历史里，能恢复', async () => {
    const t = at('方案.md');
    const h = viewer();
    fs.writeFileSync(t.abs, 'A');
    await h.setWatched([t.abs]);
    await h.setWatched([]);
    fs.writeFileSync(t.abs, 'B');
    await h.setWatched([t.abs]);
    fs.writeFileSync(t.abs, 'C');
    await h.changed(t.abs);
    const b = listVersions(root, t, T0 + 1, currentHashFor(root, t)).find((v) => fs.readFileSync(v.blob, 'utf-8') === 'B');
    assert.ok(b, 'B 在历史里');
    assert.equal(restoreVersion(root, t, b!.id, T0 + 2).ok, true);
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'B');
  });
  test('大文件一次只记一份（不会一起读进内存）；排队中关掉的不再记；没在监听里的变化不记', async () => {
    let active = 0;
    let peak = 0;
    const done: string[] = [];
    const files = ['a.pdf', 'b.pptx', 'c.docx', 'd.pdf'].map((n) => at(n).abs);
    for (const f of files) fs.writeFileSync(f, Buffer.alloc(2048, 1));
    const h = new ViewerHistory({
      stat: statOf, recordNow: () => true, log: () => {}, bigBytes: 1024,
      recordQueued: async (f) => {
        active += 1; peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 15));
        done.push(path.basename(f));
        active -= 1;
        return true;
      },
    });
    const all = h.setWatched(files);
    await h.setWatched(files.slice(0, 3));
    await all;
    assert.equal(peak, 1, '同一时刻最多读一份');
    assert.deepEqual(done, ['a.pdf', 'b.pptx', 'c.docx']);
    await h.changed(at('d.pdf').abs);
    assert.deepEqual(done, ['a.pdf', 'b.pptx', 'c.docx'], '没在监听里的变化不记');
  });
  test('大文件走按流算哈希 + 异步复制（不整份读进内存），内容完整、不留临时文件', async () => {
    const t = at('deck.pptx');
    fs.writeFileSync(t.abs, Buffer.alloc(17 * 1024 * 1024, 3));
    const h = viewer();
    await h.setWatched([t.abs]);
    const [v] = listVersions(root, t, T0 + 1);
    assert.equal(fs.statSync(v.blob).size, 17 * 1024 * 1024);
    assert.ok(!fs.readdirSync(path.dirname(v.blob)).some((n) => n.startsWith('.incoming-')));
  });
  test('接线：16MB 分界；小文件同步存、大文件排队按流存且核对打开时的 size / mtime；没存成记日志', () => {
    const LIB = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'fileHistory.ts'), 'utf-8');
    assert.match(LIB, /export const BIG_FILE_BYTES = 16 \* 1024 \* 1024;/);
    const MAIN = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf-8');
    const rec = MAIN.slice(MAIN.indexOf('const viewerHistory = new ViewerHistory({'), MAIN.indexOf('const viewerHistory = new ViewerHistory({') + 1400);
    assert.match(rec, /recordNow: \(file\) => \{[\s\S]*snapshotFile\(FILE_HISTORY_ROOT, t, 'seen', Date\.now\(\)\)/);
    assert.match(rec, /recordQueued: async \(file, expect\) => \{[\s\S]*await snapshotFileAsync\(FILE_HISTORY_ROOT, t, 'seen', Date\.now\(\)\)/);
    assert.match(rec, /return st\.size === expect\.size && st\.mtimeMs === expect\.mtimeMs;/);
    assert.match(rec, /log: \(message\) => logger\.warn\('history', message\),/);
    assert.match(MAIN, /void viewerHistory\.setWatched\(\[\.\.\.viewerSeen\.keys\(\)\]\.filter\(\(f\) => !!sessionFileOf\(HISTORY_SESSIONS_BASE, f\)\)\);/);
    assert.match(MAIN, /await viewerHistory\.changed\(file\);/);
    assert.doesNotMatch(MAIN, /historyBaselines|historyRemember\(|const historyBaseline = new Map/);
  });
});

describe('恢复这一版', () => {
  test('当前内容先存一版（还能恢复回来），再写回那一版；写之前先调 beforeWrite', () => {
    const t = at('方案.md');
    fs.writeFileSync(t.abs, 'first');
    snapshotFile(root, t, 'model', T0);
    fs.writeFileSync(t.abs, 'second');
    const [first] = listVersions(root, t, T0 + 1, currentHashFor(root, t));
    const seen: string[] = [];
    assert.deepEqual(restoreVersion(root, t, first.id, T0 + 1000, (h) => seen.push(h)), { ok: true });
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'first');
    assert.deepEqual(seen, [first.hash]);
    const after = listVersions(root, t, T0 + 2000, currentHashFor(root, t));
    assert.equal(after[0].reason, 'restore');
    assert.equal(fs.readFileSync(after[0].blob, 'utf-8'), 'second', '恢复错了还能恢复回来');
  });
  test('恢复不会把用户的文件变成只读（blob 是只读的）', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'one');
    snapshotFile(root, t, 'model', T0);
    fs.writeFileSync(t.abs, 'two');
    const [v] = listVersions(root, t, T0, currentHashFor(root, t));
    assert.equal(restoreVersion(root, t, v.id, T0 + 1).ok, true);
    fs.writeFileSync(t.abs, 'still writable');
  });
  test('当前内容存不下来、也不在历史里 → 不恢复，文件不动', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'one');
    snapshotFile(root, t, 'model', T0);
    fs.writeFileSync(t.abs, 'two (只在盘上)');
    const [v] = listVersions(root, t, T0, currentHashFor(root, t));
    /* 历史目录写不进去：把 index.json 换成一个目录，存当前内容必然失败 */
    const idx = path.join(path.dirname(v.blob), 'index.json');
    const saved = fs.readFileSync(idx);
    fs.rmSync(idx); fs.mkdirSync(idx); fs.writeFileSync(path.join(idx, 'x'), '');
    const r = restoreVersion(root, t, v.id, T0 + 1000);
    assert.deepEqual(r, { ok: false, error: 'version-not-found' }, '索引读不出来 = 找不到那一版，也不动文件');
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'two (只在盘上)');
    fs.rmSync(idx, { recursive: true, force: true }); fs.writeFileSync(idx, saved);
    /* 能读、但写不进去：blob 目录只读 → 存当前内容失败 */
    const dir = path.dirname(v.blob);
    const realAdd = fs.copyFileSync;
    (fs as any).copyFileSync = () => { throw new Error('disk full'); };
    try {
      const r2 = restoreVersion(root, t, v.id, T0 + 2000);
      assert.deepEqual(r2, { ok: false, error: 'current-not-saved' });
      assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'two (只在盘上)', '没恢复');
    } finally { (fs as any).copyFileSync = realAdd; }
    assert.ok(fs.existsSync(dir));
  });
  test('当前内容已经在历史里（存不存都找得回来）→ 照常恢复；文件被删了也照常恢复', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'one');
    snapshotFile(root, t, 'model', T0);
    fs.writeFileSync(t.abs, 'two');
    snapshotFile(root, t, 'seen', T0 + 1);
    const one = listVersions(root, t, T0 + 2).find((v) => fs.readFileSync(v.blob, 'utf-8') === 'one')!;
    const realAdd = fs.copyFileSync;
    (fs as any).copyFileSync = () => { throw new Error('disk full'); };
    try { assert.equal(restoreVersion(root, t, one.id, T0 + 3).ok, true); } finally { (fs as any).copyFileSync = realAdd; }
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'one');
    fs.rmSync(t.abs);
    const two = listVersions(root, t, T0 + 4).find((v) => fs.readFileSync(v.blob, 'utf-8') === 'two')!;
    assert.equal(restoreVersion(root, t, two.id, T0 + 5).ok, true);
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'two');
  });
  test('已经有 10 份、当前内容还不在历史里：恢复最早那一版照样成功，选中的那一版不会被裁掉', () => {
    const t = at('a.md');
    for (let i = 0; i < MAX_VERSIONS; i += 1) saveVersion(root, t, Buffer.from(`v${i}`), 'model', T0 + i * 1000);
    fs.writeFileSync(t.abs, 'current (还没进历史)');
    const list = listVersions(root, t, T0 + 99_000, currentHashFor(root, t));
    assert.equal(list.length, MAX_VERSIONS);
    const oldest = list[list.length - 1];
    assert.equal(fs.readFileSync(oldest.blob, 'utf-8'), 'v0');
    assert.deepEqual(restoreVersion(root, t, oldest.id, T0 + 100_000), { ok: true });
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'v0', '恢复成了选中的那一版');
    const after = listVersions(root, t, T0 + 100_001, currentHashFor(root, t)).map((v) => fs.readFileSync(v.blob, 'utf-8'));
    assert.equal(after[0], 'current (还没进历史)', '恢复前的内容在，能再恢复回来');
    assert.ok(after.length <= MAX_VERSIONS);
    /* 恢复出来的那一版（当前内容）没被裁掉：之后再被覆盖，它照样在历史里 */
    fs.writeFileSync(t.abs, 'later');
    assert.ok(listVersions(root, t, T0 + 100_002, currentHashFor(root, t)).some((v) => fs.readFileSync(v.blob, 'utf-8') === 'v0'));
    assert.ok(listVersions(root, t, T0 + 100_002).length <= MAX_VERSIONS);
  });
  test('当前是 0 字节的空文件：恢复前先存这个空版本，恢复之后还能再恢复回空文件', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'content');
    snapshotFile(root, t, 'model', T0);
    fs.writeFileSync(t.abs, '');
    const [v] = listVersions(root, t, T0 + 1, currentHashFor(root, t));
    assert.equal(fs.readFileSync(v.blob, 'utf-8'), 'content');
    assert.deepEqual(restoreVersion(root, t, v.id, T0 + 1000), { ok: true });
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'content');
    const back = listVersions(root, t, T0 + 2000, currentHashFor(root, t));
    assert.equal(back[0].size, 0, '空的那一版在列表里');
    assert.equal(back[0].reason, 'restore');
    assert.deepEqual(restoreVersion(root, t, back[0].id, T0 + 3000), { ok: true });
    assert.equal(fs.statSync(t.abs).size, 0, '恢复回了空文件');
  });
  test('当前内容在历史里有一版、但那一版刚过 30 天（每天的清理还没跑）：恢复另一版之后，恢复前的内容照样找得回来', () => {
    const t = at('a.md');
    /* T0：当前内容 'current' 记进了历史 */
    fs.writeFileSync(t.abs, 'current');
    snapshotFile(root, t, 'seen', T0);
    /* 一个月后：另有一版较新的 'other'；当前内容仍是 'current'，它那一版刚过 30 天 */
    saveVersion(root, t, Buffer.from('other'), 'model', T0 + MAX_AGE_MS);
    const now = T0 + MAX_AGE_MS + 1000;
    const other = listVersions(root, t, now, currentHashFor(root, t)).find((v) => fs.readFileSync(v.blob, 'utf-8') === 'other')!;
    assert.deepEqual(restoreVersion(root, t, other.id, now), { ok: true });
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'other');
    /* 撤回：恢复前的 'current' 还在（时间刷新成恢复的时刻，没被当成过期的删掉），能恢复回去 */
    const back = listVersions(root, t, now + 1, currentHashFor(root, t)).find((v) => fs.readFileSync(v.blob, 'utf-8') === 'current');
    assert.ok(back, '恢复前的内容还在历史里');
    assert.ok(now + 1 - back!.at <= MAX_AGE_MS, '在保留期里');
    assert.equal(pruneAllHistory(root, now + 2), 0, '每天的清理跑了也不删它');
    assert.deepEqual(restoreVersion(root, t, back!.id, now + 3), { ok: true });
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'current');
  });
  test('又看到已有的那一版内容：时间刷新成现在（不会因为最早存的时间早就被裁掉）', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'A');
    snapshotFile(root, t, 'seen', T0);
    for (let i = 1; i < MAX_VERSIONS; i += 1) saveVersion(root, t, Buffer.from(`v${i}`), 'model', T0 + i * 1000);
    /* 现在正好 10 份、盘上还是 'A'（最早那一版）：再记一次 = 刷新它；之后再来一版，满了裁掉的是别的最早那一版 */
    assert.equal(snapshotFile(root, t, 'seen', T0 + 99_000), 'exists');
    saveVersion(root, t, Buffer.from('v10'), 'model', T0 + 100_000);
    const list = listVersions(root, t, T0 + 100_001);
    assert.equal(list.length, MAX_VERSIONS);
    assert.equal(fs.readFileSync(list[1].blob, 'utf-8'), 'A', 'A 刷新之后排在 v10 后面、其他的前面');
    assert.ok(!list.some((v) => fs.readFileSync(v.blob, 'utf-8') === 'v1'), '裁掉的是 v1');
  });
  test('id 不对 / 带路径的 id 拒绝', () => {
    const t = at('a.md');
    fs.writeFileSync(t.abs, 'x');
    assert.equal(restoreVersion(root, t, 'nope', T0).ok, false);
    assert.equal(findVersion(root, t, '../index'), null);
    assert.equal(fs.readFileSync(t.abs, 'utf-8'), 'x');
  });
});

describe('不进 📦 产出、不进同步', () => {
  test('历史目录在 ~/.kirolex 里、不在会话 files/ 里：产出不收、默认规则也不算关键', () => {
    const ctx = { filesDir, kirolexHome: kx };
    fs.writeFileSync(at('a.md').abs, 'x');
    snapshotFile(root, at('a.md'), 'model', T0);
    const [v] = listVersions(root, at('a.md'), T0);
    assert.equal(recordWrite(emptyOutputs(), { path: v.blob, at: T0 }, ctx).entries.length, 0);
    assert.equal(defaultKeyOutput(v.blob, ctx), false);
  });
  test('S3 同步计划里没有 file-history', () => {
    fs.writeFileSync(path.join(sessions, SID, 'record.json'), '{}');
    fs.writeFileSync(at('a.md').abs, 'x');
    snapshotFile(root, at('a.md'), 'model', T0);
    const { upload } = planUpload(kx, [SID], {});
    assert.ok(upload.length > 0);
    assert.ok(!upload.some((rel) => rel.startsWith(HISTORY_DIR)), upload.join(','));
  });
});

describe('「🕘 历史」弹窗怎么显示', () => {
  test('docx / pptx / pdf 走 deck 预览；md 渲染；其他文本原样；二进制看不了', () => {
    assert.equal(historyPreviewKind('/a/TAP.docx', false, true), 'deck');
    assert.equal(historyPreviewKind('/a/方案.md', true, false), 'markdown');
    assert.equal(historyPreviewKind('/a/run.py', true, false), 'text');
    assert.equal(historyPreviewKind('/a/x.bin', false, false), 'none');
  });
  test('右边只显示和当前选中的那一版对得上的内容；读回来之前 / 读失败不能恢复', () => {
    assert.equal(historyViewState(null, null), 'none');
    assert.equal(historyViewState('b', null), 'loading');
    assert.equal(historyViewState('b', { id: 'a', ok: true }), 'loading', '还是上一版的内容：不显示，当成读取中');
    assert.equal(historyViewState('b', { id: 'b', ok: false }), 'error');
    assert.equal(historyViewState('b', { id: 'b', ok: true }), 'ok');
  });
  test('来源、大小、时间', () => {
    assert.equal(historyReasonKey('model'), 'Before the model edited it');
    assert.equal(historyReasonKey('changed'), 'Before it changed on disk');
    assert.equal(historyReasonKey('seen'), 'As it was then');
    assert.equal(formatBytes(2048), '2.0 KB');
    const now = new Date(2026, 11, 22, 18, 0, 0).getTime();
    assert.equal(historyWhen(new Date(2026, 11, 22, 13, 34, 5).getTime(), now), '13:34:05');
    assert.equal(historyWhen(new Date(2026, 2, 1, 9, 5).getTime(), now), '03-01 09:05');
  });
});

describe('接线（源码）', () => {
  const SRC = path.join(import.meta.dirname, '..', 'src');
  const MAIN = fs.readFileSync(path.join(SRC, 'main', 'index.ts'), 'utf-8');
  const APP = fs.readFileSync(path.join(SRC, 'renderer', 'App.tsx'), 'utf-8');
  const DLG = fs.readFileSync(path.join(SRC, 'renderer', 'components', 'FileHistoryDialog.tsx'), 'utf-8');
  test('会话说明：文件名不带版本号、在原文件上改、KiroLex 自动留历史、只有用户明确要求才另存；关了「显示 📦 产出」照样注入', () => {
    const note = editInPlaceNote();
    assert.match(note, /^\[产出\]/);
    assert.match(note, /文件名不要带版本号/);
    assert.match(note, /直接在原文件上改（同一路径覆盖写）/);
    assert.match(note, /KiroLex 会自动保留每次修改前的历史版本/);
    assert.match(note, /只有用户明确要求另存一份时才另存/);
    const i = MAIN.indexOf("if (injectSettings.showOutputs !== false) prompt = [{ type: 'text', text: outputsNote() }, ...prompt];");
    assert.ok(i > 0);
    assert.match(MAIN.slice(i, i + 400), /\n\s*prompt = \[\{ type: 'text', text: editInPlaceNote\(\) \}, \.\.\.prompt\];/, '不在 showOutputs 的 if 里');
  });
  test('只在会话 files/ 里存：所有入口都先过 sessionFileOf', () => {
    const snap = MAIN.slice(MAIN.indexOf('function historySnapshot('), MAIN.indexOf('function historySnapshot(') + 300);
    assert.match(snap, /const t = sessionFileOf\(HISTORY_SESSIONS_BASE, file\);\s*\n\s*if \(t\) snapshotFile\(/);
    assert.match(MAIN, /const HISTORY_SESSIONS_BASE = path\.join\(os\.homedir\(\), '\.kirolex', 'sessions'\);/);
    assert.match(MAIN, /return sessionFileOf\(HISTORY_SESSIONS_BASE, resolveUserPath\(String\(filePath \|\| ''\), sessionId\)\);/, 'IPC 也只认 files/ 里的');
  });
  test('覆盖前的入口：KiroLex 自己写 / 改讲稿脚本 / 模型写文件工具还没完成时 / watcher', () => {
    const note = MAIN.slice(MAIN.indexOf('function noteKirolexWrite('), MAIN.indexOf('function noteKirolexWrite(') + 200);
    assert.match(note, /historySnapshot\(file, 'kirolex'\);/);
    const wr = MAIN.slice(MAIN.indexOf('function kirolexWriting<T>('), MAIN.indexOf('function kirolexWriting<T>(') + 300);
    assert.match(wr, /historySnapshot\(file, 'kirolex'\);/);
    assert.match(MAIN, /if \(!remoteHost && status !== 'completed' && status !== 'failed'\) snapshotToolTargets\(/);
    assert.match(MAIN, /if \(stamp === 'gone'\) \{ report\('external'\); return; \}\n\s*void historyOnViewerChange\(full\);/);
  });
  test('不靠通知时机的那一层：一轮开始前（等它记完再发）、结束后、写文件工具完成后、local_write 写完后', () => {
    /* 一轮开始前：和读记忆一样放在忙闸之前（闸到交出去之间不许有 await，tests/sendPrep.test.ts） */
    assert.match(MAIN, /\n\s*await historyBeforeTurn\(sessionId\);\n\s*\/\* 记忆块在忙闸\*\*之前\*\*异步读好/);
    assert.match(MAIN, /pushMemoryBytes\(sessionId, effectiveProjectId\);\n\s*void historyRecordSession\(sessionId\);/);
    /* 轮前那一下不设上限：等记录做完（慢了只提示），不再 3 秒就放行 */
    const gate = MAIN.slice(MAIN.indexOf('async function historyBeforeTurn('), MAIN.indexOf('async function historyBeforeTurn(') + 500);
    assert.match(gate, /await waitForRecording\(\(\) => historyRecordSession\(sessionId\), \{/);
    assert.doesNotMatch(gate, /Promise\.race/);
    assert.match(MAIN, /if \(!remoteHost && status === 'completed'\) historyRecordPaths\(writtenPaths\(next, \{ cwd: String\(entry\.cwd \|\| ''\) \}\)\);/);
    assert.match(MAIN, /wrote: \(sid: string, file: string\) => \{ noteOutputWrites\(sid, \[file\]\); historyRecordPaths\(\[file\]\); \},/);
    assert.match(MAIN, /walkSessionFiles\(path\.join\(os\.homedir\(\), '\.kirolex'\), filesRel\)/, '编程环境目录跳过（和备份同一张名单）');
    assert.match(MAIN, /try \{ pruneAllHistory\(FILE_HISTORY_ROOT, Date\.now\(\)\); \} catch \{\}/, '启动时清 30 天以前的');
  });
  test('IPC：列表不含当前那一版；恢复写之前登记成 KiroLex 写的', () => {
    assert.match(MAIN, /listVersions\(FILE_HISTORY_ROOT, t, Date\.now\(\), currentHashFor\(FILE_HISTORY_ROOT, t\)\)/);
    assert.match(MAIN, /restoreVersion\(FILE_HISTORY_ROOT, t, String\(id \|\| ''\), Date\.now\(\), \(hash\) => \{ try \{ writeLedger\.expect\(t\.abs, hash\); \}/);
  });
  test('预览栏「🕘 历史」：没有历史版本就不显示；换文件 / 文件重新读 / 恢复之后重新数', () => {
    assert.match(APP, /\{fileViewer && hasHistory && \(\s*\n\s*<button/);
    assert.match(APP, /const hasHistory = !!historyPath && historyCount\?\.path === historyPath && historyCount\.n > 0;/);
    assert.match(APP, /\}, \[historyPath, historyOwner, fileViewer\?\.changedAt, fileViewer\?\.mtimeMs, historyTick\]\);/);
    assert.match(APP, /onRestored=\{\(\) => \{ const h = historyFor; setHistoryTick\(\(n\) => n \+ 1\);/);
  });
  test('弹窗：只读预览（deck 不给会话 = 没有批注入口）、恢复前确认、被拒绝时说清楚', () => {
    assert.match(DLG, /<ReviewPane key=\{shown\.blob\} path=\{shown\.blob\} \/>/);
    assert.doesNotMatch(DLG, /sessionId=\{/);
    assert.match(DLG, /setConfirm\(\{/);
    assert.match(DLG, /window\.kiroApi\.historyRestore\?\.\(sessionId, path, picked\.id\)/);
    assert.match(DLG, /if \(r\?\.error === 'current-not-saved'\) setError\(/);
    /* 切换版本：旧正文立刻收起；只显示对得上的；读完之前 / 读失败恢复按钮不可点 */
    assert.match(DLG, /setView\(null\);\s*\n\s*if \(!sel\) return;/);
    assert.match(DLG, /const shown = viewState === 'ok' \? view : null;/);
    assert.match(DLG, /onClick=\{restore\} disabled=\{viewState !== 'ok'\}/);
    assert.match(DLG, /if \(!picked \|\| viewState !== 'ok'\) return;/);
    assert.match(DLG, /\.catch\(\(\) => \{ if \(live\) setView\(\{ id: sel, ok: false \}\); \}\);/);
    assert.doesNotMatch(DLG, /\{view && kind/);
  });
});
