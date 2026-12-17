import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { budgetAlertText, budgetPct, deviceLabel, fmtDelta, indexSignature, parseBudgetInput, usageReloadDue } from '../src/renderer/usageView.ts';
import { t } from '../src/renderer/i18n.ts';

/*
 * 用量统计的接线：跑那一轮的电脑记在消息上、上传走备份同步那一把锁和加密门禁、退出前传一次、设置里的「用量」页签、预算提醒。
 */

const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', ...p), 'utf8');
const M = read('src', 'main', 'index.ts');

test('落盘带 turnUsage 的助手消息时记上跑这一轮的电脑（ranOn），turnUsage 本身原样', () => {
  const flush = M.slice(M.indexOf('function flushAssistant('), M.indexOf('function flushAssistant(') + 6000);
  assert.match(flush, /\.\.\.\(turnUsage \? \{ turnUsage \} : \{\}\),/);
  assert.match(flush, /\.\.\.\(turnUsage \? \{ ranOn: usageSelfId\(\) \} : \{\}\),/);
  assert.match(M, /compactUsagePatch\(w\.messageId, turnUsage, Date\.now\(\)\), ranOn: usageSelfId\(\)/);
});

test('上传 / 下载经 syncItemNow（和备份同步同一把锁、凭证过加密门禁），每小时 + 退出前', () => {
  const block = M.slice(M.indexOf('function usageSyncNow('), M.indexOf('function loadUsageBudget('));
  assert.match(block, /syncItemNow\('用量同步'/);
  assert.match(block, /uploadOwnUsage\(/);
  assert.match(block, /fetchOthersUsage\(\{[^}]*includeSelf: true \}\)/);   // 本机自己在云端保留的那份也拉回来合并
  assert.match(M, /setInterval\(\(\) => \{ void usageSyncNow\('每小时'\); \}, USAGE_SYNC_EVERY_MS\)/);
  assert.match(M, /USAGE_SYNC_EVERY_MS = 60 \* 60_000/);
  assert.match(M, /needed: usageUploadPending,/);
  assert.match(M, /cleanup: \(\) => usageSyncNow\('退出前', \{ download: false \}\)/);
  /* syncItemNow 的凭证来自 resolveSyncCredsNow（过 applyEncryptionGate） */
  assert.match(M, /function syncItemNow\([^)]*\)[^{]*\{\s*return runSyncItem\(syncRounds, syncLock, op, \{ resolveCreds: resolveSyncCredsNow/);
});

test('预算：默认不设（config.json 没有 usageBudget 就直接返回），提醒推给界面、不用系统通知', () => {
  const fn = M.slice(M.indexOf('function checkUsageBudget('), M.indexOf('function usageDeviceNames('));
  assert.match(fn, /if \(!budgetSet\(budget\)\) return;/);
  assert.match(fn, /webContents\.send\('usage:budget-alert', a\)/);
  assert.doesNotMatch(fn, /new Notification/);
  const app = read('src', 'renderer', 'App.tsx');
  assert.match(app, /onUsageBudgetAlert\?\.\(\(a: any\) => showToast\(budgetAlertText\(a, tRef\.current\)\)\)/);
});

test('IPC 三处都接了；设置里有「用量」页签', () => {
  for (const ch of ['usage:data', 'usage:refresh', 'usage:set-budget', 'usage:export-csv']) {
    assert.ok(M.includes(`ipcMain.handle('${ch}'`), ch);
    assert.ok(read('src', 'main', 'preload.ts').includes(`'${ch}'`), ch);
  }
  const sd = read('src', 'renderer', 'components', 'SettingsDialog.tsx');
  assert.match(sd, /\{ id: 'usage', label: '📊 Usage' \}/);
  assert.match(sd, /tab === 'usage' && <UsageSettings/);
});

test('首次建索引 / 升级重建期间打开用量页：读进了新东西就重新读，建完马上读；没变化不读', () => {
  const building = (rows: number) => ({ state: 'building', firstBuild: true, done: 1, total: 9, sessions: 1, rows });
  const s0 = indexSignature(building(0));
  assert.equal(usageReloadDue('', building(0), 0, 10_000), false, '第一次拿到进度：页面打开时已经读过');
  assert.equal(usageReloadDue(s0, building(0), 0, 10_000), false, '没变化');
  assert.equal(usageReloadDue(s0, building(50), 9_000, 10_000), false, '建的过程中 5 秒内最多读一次');
  assert.equal(usageReloadDue(s0, building(50), 4_000, 10_000), true);
  assert.equal(usageReloadDue(indexSignature(building(50)), { state: 'idle', firstBuild: false, sessions: 9, rows: 80 }, 9_900, 10_000), true, '建完马上读');
  assert.equal(usageReloadDue(s0, null, 0, 10_000), false);
});

test('用量页：开着时盯索引进度重新读；没开 S3 时刷新按钮照样能用（只重新读本机的）', () => {
  const U = read('src', 'renderer', 'components', 'UsageSettings.tsx');
  assert.match(U, /api\(\)\?\.searchIndexStatus\?\.\(\)\.then\(\(p: IndexProgressLike\) => \{/);
  assert.match(U, /if \(usageReloadDue\(prev, p, lastLoadAt\.current, Date\.now\(\)\)\) load\(\);/);
  assert.match(U, /const timer = setInterval\(tick, 2000\);/);
  assert.match(U, /disabled=\{refreshing\} title=/);
  assert.match(U, /try \{ if \(sync\?\.enabled\) await api\(\)\?\.usageRefresh\?\.\(\); \} finally \{ setRefreshing\(false\); load\(\); \}/);
});

test('预算提醒的文案；输入框空着 = 不设', () => {
  const zh = (k: string, v?: Record<string, string | number>) => t('zh', k, v);
  assert.equal(budgetAlertText({ kind: 'kiro', level: 80, used: 80.5, limit: 100 }, zh), '本月 Kiro credits 已到月预算的 80%：80.5 / 100');
  assert.equal(budgetAlertText({ kind: 'claude', level: 100, used: 21.5, limit: 20 }, zh), '本月 Claude Code 花费已用满月预算：$21.50 / $20.00');
  assert.equal(parseBudgetInput(''), undefined);
  assert.equal(parseBudgetInput('0'), undefined);
  assert.equal(parseBudgetInput('abc'), undefined);
  assert.equal(parseBudgetInput(' 250 '), 250);
  assert.equal(budgetPct(50, undefined), null);
  assert.equal(budgetPct(50, 200), 25);
  assert.equal(deviceLabel('dev1', { dev1: 'mac' }, 'dev1', zh), 'mac（本机）');
  assert.equal(deviceLabel('abcdef123456', {}, 'dev1', zh), 'abcdef12');
  assert.equal(fmtDelta(-12000), '-12k');
  assert.equal(fmtDelta(4000), '+4.0k');
});
