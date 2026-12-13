/**
 * 「归档的会话不应该有同步按钮」（用户 2026-12-13）。
 *
 * 本机已归档的会话：侧栏右键没有「🔗 在其他电脑上同步」、没有 🔗 小标识；恢复页没有「自动同步：开/关」和
 * 「开启自动同步」，顶部计数和「全部开启自动同步」不算它；主进程不从桶里合并它（crossDevice 标记保留，
 * 取消归档后照原设置恢复）；IPC 拒绝给它开同步。判断以本机 record.archived 为准。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { crossDeviceEntryShown, crossDeviceBadgeShown } from '../src/renderer/crossDeviceView.ts';
import { restoreCounts } from '../src/renderer/backupGroups.ts';
import { planBucketMerges } from '../src/main/s3Pull.ts';

describe('crossDeviceEntryShown / crossDeviceBadgeShown：归档 × crossDevice', () => {
  const cases: Array<[boolean, boolean, boolean, boolean]> = [
    // archived, crossDevice, 显示右键入口, 显示 🔗
    [false, false, true, false],
    [false, true, true, true],
    [true, false, false, false],
    [true, true, false, false],
  ];
  for (const [archived, crossDevice, entry, badge] of cases) {
    test(`archived=${archived} crossDevice=${crossDevice} → 入口 ${entry}、🔗 ${badge}`, () => {
      assert.equal(crossDeviceEntryShown({ archived, crossDevice }), entry);
      assert.equal(crossDeviceBadgeShown({ archived, crossDevice }), badge);
    });
  }
  test('没有 archived 字段 = 没归档', () => {
    assert.equal(crossDeviceEntryShown({}), true);
  });
});

describe('restoreCounts：不计入本机已归档的', () => {
  test('本机已归档的不算「没开自动同步」，也不进「全部开启」的名单', () => {
    const c = restoreCounts([
      { id: 'a', existsLocally: true, crossDevice: false },
      { id: 'b', existsLocally: true, crossDevice: false, localArchived: true },
      { id: 'c', existsLocally: true, crossDevice: true, localArchived: true },
      { id: 'd', existsLocally: false },
    ]);
    assert.equal(c.localNoSync, 1);
    assert.deepEqual(c.localNoSyncIds, ['a']);
    /* 「云上 N 条：本机没有 A 条，已在本机 B 条」仍然按事实数（归档的也在本机） */
    assert.deepEqual([c.total, c.notLocal, c.local], [4, 1, 3]);
  });
  test('云上归档、本机没归档的照常算（判断以本机为准）', () => {
    assert.deepEqual(restoreCounts([{ id: 'a', existsLocally: true, archived: true, crossDevice: false }]).localNoSyncIds, ['a']);
  });
});

describe('planBucketMerges：本机已归档的不合并', () => {
  const NOW = 1_700_000_000_000;
  const catalog = { version: 1, entries: [
    { id: 'x', title: 'x', updatedAt: NOW - 10, uploadedAt: NOW - 10, from: 'other-pc', crossDevice: true },
  ] } as any;
  test('archived=true 且 crossDevice=true → 跳过', () => {
    const flags = new Map([['x', { crossDevice: true, archived: true }]]);
    assert.deepEqual(planBucketMerges(catalog, ['x'], 'this-pc', {}, NOW, flags), []);
  });
  test('取消归档后（archived=false）重新纳入，crossDevice 没被改', () => {
    const flag = { crossDevice: true, archived: true };
    const flags = new Map([['x', flag]]);
    assert.equal(planBucketMerges(catalog, ['x'], 'this-pc', {}, NOW, flags).length, 0);
    flag.archived = false;
    assert.deepEqual(planBucketMerges(catalog, ['x'], 'this-pc', {}, NOW, flags).map((e) => e.id), ['x']);
    assert.equal(flag.crossDevice, true);
  });
  test('没归档、crossDevice=true → 照常合并', () => {
    assert.equal(planBucketMerges(catalog, ['x'], 'this-pc', {}, NOW, new Map([['x', { crossDevice: true }]])).length, 1);
  });
});

describe('接线', () => {
  const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
  const SB = read('src/renderer/components/Sidebar.tsx');
  const UI = read('src/renderer/components/BackupDialog.tsx');
  const MI = read('src/main/index.ts');
  test('侧栏：右键入口和 🔗 都按 crossDeviceEntryShown / crossDeviceBadgeShown', () => {
    assert.match(SB, /\{crossDeviceBadgeShown\(session\) && <span className="session-pin session-cross-device"/);
    assert.match(SB, /!ctxSession\.id\.startsWith\('pending_'\) && onToggleCrossDevice && crossDeviceEntryShown\(ctxSession\) &&/);
    assert.match(SB, /ctxSession\.id\.startsWith\('pending_'\) && onToggleCrossDevice && crossDeviceEntryShown\(ctxSession\) &&/);
  });
  test('恢复页：本机已归档的不显示自动同步状态和按钮', () => {
    assert.match(UI, /const autoSyncShown = e\.existsLocally && crossDeviceEntryShown\(\{ archived: e\.localArchived \}\);/);
    assert.match(UI, /\{autoSyncShown && \(/);
    assert.match(UI, /\{autoSyncShown && !e\.crossDevice && \(/);
  });
  test('主进程：恢复页列表带上本机的 archived；合并计划带上本机 archived', () => {
    assert.match(MI, /localArchived: !!recById\.get\(e\.id\)\?\.archived,/);
    assert.match(MI, /const localFlags = new Map\(sessions\.map\(\(r\) => \[r\.id, \{ crossDevice: r\.crossDevice, crossDeviceChangedAt: r\.crossDeviceChangedAt, archived: r\.archived \}\]\)\);/);
  });
  test('IPC：已归档的会话「开启同步」直接拒绝', () => {
    const at = MI.indexOf("ipcMain.handle('acp:set-cross-device'");
    const body = MI.slice(at, MI.indexOf('\n  });\n', at));
    assert.match(body, /if \(on && rec\.archived\) return \{ ok: false, error: tr\(/);
    /* 拒绝在写记录之前 */
    assert.ok(body.indexOf('if (on && rec.archived)') < body.indexOf('writeRecordKeepUpdatedAt'));
  });
});
