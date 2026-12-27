/**
 * 📦 产出浮层「清空已删除（N）」（src/main/sessionOutputs.ts 的 dismissOutputs / purgeDismissed，IPC outputs:clear-deleted）：
 * 只清 state=deleted 的、absent（别的电脑上的）不动；墓碑带时间，和别的电脑 / 备份里的旧副本合并后不复活；
 * 同一路径又写出来就重新出现；墓碑 30 天后连条目一起删掉；计数跟着变。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  emptyOutputs, recordWrite, outputRows, dismissOutputs, purgeDismissed, mergeOutputs, parseOutputs, isDismissed, DISMISS_KEEP_MS, type OutputsDoc,
} from '../src/main/sessionOutputs.ts';
import { deletedCount } from '../src/renderer/outputsView.ts';

const FILES = path.join('C:', 'Users', 'a', '.kirolex', 'sessions', 's_1', 'files');
const ctx = { filesDir: FILES, kirolexHome: path.join('C:', 'Users', 'a', '.kirolex') };
const f = (n: string) => path.join(FILES, n);
const T0 = Date.UTC(2026, 11, 24, 8, 0, 0);

/** 方案.md 在；旧草稿.md / 草图.png 这台写过、现在没了（deleted）；mac.md 是别的电脑写的、这台没有（absent） */
function seed(): OutputsDoc {
  let doc = emptyOutputs();
  doc = recordWrite(doc, { path: f('方案.md'), at: T0, device: 'WIN' }, ctx);
  doc = recordWrite(doc, { path: f('旧草稿.md'), at: T0 + 1, device: 'WIN' }, ctx);
  doc = recordWrite(doc, { path: f('草图.png'), at: T0 + 2, device: 'WIN' }, ctx);
  doc = recordWrite(doc, { path: f('mac.md'), at: T0 + 3, device: 'MAC' }, ctx);
  return doc;
}
const present = new Set([f('方案.md')]);
const view = (doc: OutputsDoc) => outputRows(doc, { ...ctx, device: 'WIN', stat: (p) => (present.has(p) ? { mtimeMs: T0 } : null) });
/** 和 IPC outputs:clear-deleted 一样：只拿此刻 state=deleted 的那几行 */
const clearDeleted = (doc: OutputsDoc, now: number) => dismissOutputs(doc, view(doc).rows.filter((r) => r.state === 'deleted').map((r) => r.key), now);

describe('清空已删除', () => {
  test('只清 state=deleted 的；absent（别的电脑上的）和在的都不动；计数跟着变', () => {
    const before = view(seed());
    assert.equal(deletedCount(before), 2);
    assert.deepEqual(before.rows.map((r) => `${r.name}:${r.state}`).sort(), ['mac.md:absent', '方案.md:ok', '旧草稿.md:deleted', '草图.png:deleted'].sort());
    const doc = clearDeleted(seed(), T0 + 100);
    const after = view(doc);
    assert.deepEqual(after.rows.map((r) => r.name).sort(), ['mac.md', '方案.md'].sort());
    assert.equal(deletedCount(after), 0, '清完按钮就不显示了');
    assert.equal(after.shown + after.hidden, 2, '📦 N 和「另有 N 个」随之减少');
    assert.equal(doc.entries.length, 4, '记录本身留着（墓碑），不是直接删');
  });
  test('墓碑经 mergeOutputs 和旧副本（没有墓碑的）合并后不复活：两个方向都一样；落盘读回来也一样', () => {
    const old = seed();
    const mine = clearDeleted(seed(), T0 + 100);
    for (const m of [mergeOutputs(mine, old), mergeOutputs(old, mine), parseOutputs(JSON.stringify(mergeOutputs(old, mine)))]) {
      assert.deepEqual(view(m).rows.map((r) => r.name).sort(), ['mac.md', '方案.md'].sort());
    }
    assert.deepEqual(mergeOutputs(mergeOutputs(mine, old), old), mergeOutputs(mine, old), '再合一次不变');
  });
  test('同一路径的文件又被写出来（lastAt 晚于墓碑）：照常重新出现；另一台电脑上又写过的副本合并进来也会出现', () => {
    let doc = clearDeleted(seed(), T0 + 100);
    doc = recordWrite(doc, { path: f('旧草稿.md'), at: T0 + 200, device: 'WIN', callId: 'again' }, ctx);
    present.add(f('旧草稿.md'));
    try {
      assert.ok(view(doc).rows.some((r) => r.name === '旧草稿.md' && r.state === 'ok'));
    } finally { present.delete(f('旧草稿.md')); }
    const other = recordWrite(seed(), { path: f('草图.png'), at: T0 + 300, device: 'WIN', callId: 'other' }, ctx);
    const merged = mergeOutputs(clearDeleted(seed(), T0 + 100), other);
    assert.ok(view(merged).rows.some((r) => r.name === '草图.png'), '别处在墓碑之后又写过：回来');
  });
  test('墓碑 30 天后连条目一起删掉；没到 30 天、或者之后又写过的不删', () => {
    let doc = clearDeleted(seed(), T0 + 100);
    doc = recordWrite(doc, { path: f('草图.png'), at: T0 + 200, device: 'WIN', callId: 'again' }, ctx);
    assert.equal(purgeDismissed(doc, T0 + 100 + DISMISS_KEEP_MS), doc, '刚好 30 天：还留着');
    const purged = purgeDismissed(doc, T0 + 101 + DISMISS_KEEP_MS);
    assert.deepEqual(purged.entries.map((e) => path.basename(e.path)).sort(), ['mac.md', '方案.md', '草图.png'].sort());
    assert.ok(!purged.entries.some(isDismissed));
  });
  test('已经有更新墓碑的不重复记；没有 deleted 的什么都不改', () => {
    const doc = clearDeleted(seed(), T0 + 100);
    assert.equal(dismissOutputs(doc, view(seed()).rows.filter((r) => r.state === 'deleted').map((r) => r.key), T0 + 50), doc);
    assert.equal(clearDeleted(doc, T0 + 200), doc, '清过之后列表里没有 deleted 了');
  });
});

describe('接线（源码）', () => {
  const SRC = path.join(import.meta.dirname, '..', 'src');
  const MAIN = fs.readFileSync(path.join(SRC, 'main', 'index.ts'), 'utf-8');
  const POP = fs.readFileSync(path.join(SRC, 'renderer', 'components', 'OutputsPopover.tsx'), 'utf-8');
  const APP = fs.readFileSync(path.join(SRC, 'renderer', 'App.tsx'), 'utf-8');
  test('IPC 只清 state=deleted 的、记墓碑；列表时清掉过期墓碑', () => {
    const at = MAIN.indexOf("ipcMain.handle('outputs:clear-deleted'");
    assert.ok(at > 0);
    const seg = MAIN.slice(at, at + 700);
    assert.match(seg, /\.rows\.filter\(\(r\) => r\.state === 'deleted'\)\.map\(\(r\) => r\.key\)/);
    assert.match(seg, /dismissOutputs\(doc, keys, Date\.now\(\)\)/);
    assert.doesNotMatch(seg, /unlink|rmSync|file-history/, '不碰文件、不碰历史版本');
    /* 列表时清过期墓碑（第 18 轮起同一处还顺手删掉会话路径以外的条目） */
    assert.match(MAIN, /updateOutputs\(sessionId, \(doc\) => pruneOutsideSession\(purgeDismissed\(doc, Date\.now\(\)\), outputsCtxFor\(sessionId\)\)\);/);
  });
  test('浮层顶上：有「已删除」才显示「清空已删除（N）」，点了不弹确认；清完马上重取列表', () => {
    assert.match(POP, /const deleted = deletedCount\(list\);/);
    assert.match(POP, /\{deleted > 0 && \(\s*\n\s*<button type="button" className="outputs-clear-deleted" onClick=\{onClearDeleted\}/);
    assert.match(POP, /\{t\('Clear deleted \(\{n\}\)', \{ n: deleted \}\)\}/);
    assert.doesNotMatch(POP, /ConfirmDialog|confirm\(/);
    assert.match(APP, /void window\.kiroApi\.outputsClearDeleted\?\.\(sid\)\.then\(\(\) => loadOutputs\(sid\)\);/);
  });
});
