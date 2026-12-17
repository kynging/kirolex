import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createControlServer } from '../src/main/controlServer.ts';
import { missingZh } from '../src/renderer/i18n.ts';

/*
 * 客户端加密的接线：控制入口 POST /s3/migrate-encrypted、取凭证过门禁、IPC / preload、设置页、文案。
 */

const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', ...p), 'utf8');

test('POST /s3/migrate-encrypted 要 token；deleteV1 / onlyStray 只认 true；回汇总', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kctl-enc-')), 'control.json');
  const calls: unknown[] = [];
  const srv = await createControlServer({
    onQuit: () => {}, file,
    s3: {
      migrate: async () => ({}),
      exportSession: async () => null,
      migrateEncrypted: async (o) => { calls.push(o); return { ok: true, migrated: 3, skipped: 1, failed: [] }; },
    },
  });
  try {
    const url = `http://127.0.0.1:${srv.port}/s3/migrate-encrypted`;
    const auth = { Authorization: `Bearer ${srv.token}` };
    assert.equal((await fetch(url, { method: 'POST' })).status, 401);
    const r = await fetch(url, { method: 'POST', headers: auth });
    assert.deepEqual(await r.json(), { ok: true, migrated: 3, skipped: 1, failed: [] });
    await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ deleteV1: true }) });
    await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ deleteV1: 'yes', onlyStray: true }) });
    assert.equal((await fetch(url, { method: 'POST', headers: auth, body: '{bad' })).status, 400);
    assert.deepEqual(calls, [{}, { deleteV1: true, onlyStray: false }, { deleteV1: false, onlyStray: true }]);
  } finally { await srv.close(); }
});

describe('index.ts 接线', () => {
  const M = read('src', 'main', 'index.ts');
  const fn = (start: string) => { const at = M.indexOf(start); assert.ok(at > 0, start); return M.slice(at, M.indexOf('\n}\n', at)); };

  test('所有同步取凭证都过加密门禁；只有迁移 / 加密设置自己核 keycheck（ungated）', () => {
    assert.match(fn('async function resolveSyncCredsNow('), /return opts\.ungated \? r : applyEncryptionGate\(r\);/);
    const ungated = [...M.matchAll(/resolveSyncCredsNow\(\{ ungated: true \}\)/g)].length;
    assert.equal(ungated, 4, 'migrateEncrypted、encryptionStatus、s3:enc-begin、importRecoveryCode');
    const gate = fn('async function applyEncryptionGate(');
    assert.match(gate, /setEncryptionRequired\(g\.state !== 'off'\)/);
    /* 门禁走 EncryptionGate（只缓存 on）；index.ts 里不再有自己缓存的 off 状态 */
    assert.match(gate, /await encGate\.check\(r\.creds, r\.cfg\.prefix, keys,/);
    assert.match(M, /const encGate = new EncryptionGate\(\);/);
    assert.doesNotMatch(M, /ENC_OFF_TTL_MS|encGateCache/);
    assert.match(gate, /if \(g\.problem \|\| !g\.creds\) return \{ \.\.\.r, creds: undefined, problem: g\.problem \};/);
  });

  test('迁移共用 syncLock（runSyncItem）；deleteV1 单独一步', () => {
    const m = fn('function migrateEncrypted(');
    assert.match(m, /runSyncItem\(syncRounds, syncLock, op,/);
    assert.match(m, /if \(o\.deleteV1\) sum = await deleteV1Plaintext\(args\);/);
    for (const ch of ['s3:enc-status', 's3:enc-begin', 's3:enc-confirm', 's3:enc-import', 's3:enc-import-file', 's3:enc-show-code', 's3:enc-export', 's3:enc-migrate']) {
      assert.ok(M.includes(`ipcMain.handle('${ch}'`), ch);
    }
    assert.match(M, /migrateEncrypted: \(o\) => migrateEncrypted\(o\)/);
  });

  test('同步完成后的刷新（不查云端）也给出剩余明文数量和上次查到的云端状态 ——「删除 v1 明文」不会被误禁用', () => {
    const s = fn('async function encryptionStatus(');
    const checkBlock = s.slice(s.indexOf('if (check) {'), s.indexOf('const pendingV1'));
    assert.ok(s.indexOf('const pendingV1') > s.indexOf('if (check) {'), 'pendingV1 在 if (check) 之后、之外算');
    assert.doesNotMatch(checkBlock, /pendingV1/);
    assert.match(s, /const pendingV1 = keys \? Object\.keys\(readRecord\(encRecordFile\(null, cfg\.prefix\)/);
    assert.match(s, /lastEncCloud\?\.target === target \? lastEncCloud\.cloud : 'unknown'/);
    assert.match(checkBlock, /lastEncCloud = \{ target, cloud \};/);
    /* 界面收到 s3:sync-done 调的正是不查云端的那个 */
    assert.match(read('src', 'renderer', 'components', 'BackupEncryption.tsx'), /onS3SyncDone\?\.\(\(\) => \{ void load\(false\); \}\)/);
  });

  test('确认之前钥匙不落盘：s3:enc-confirm 核对那一组之后才 saveMasterKey，再迁移', () => {
    const at = M.indexOf("ipcMain.handle('s3:enc-confirm'");
    const h = M.slice(at, M.indexOf('ipcMain.handle(', at + 10));
    assert.ok(h.indexOf('!== want') < h.indexOf('saveMasterKey('));
    assert.ok(h.indexOf('saveMasterKey(') < h.indexOf('await migrateEncrypted()'));
    const begin = M.slice(M.indexOf("ipcMain.handle('s3:enc-begin'"), at);
    assert.doesNotMatch(begin, /saveMasterKey\(/);
    assert.match(begin, /needImport: true/);
  });
});

describe('界面', () => {
  test('preload 暴露加密的几个调用；设置页里有「客户端加密」', () => {
    const P = read('src', 'main', 'preload.ts');
    for (const n of ['s3EncStatus', 's3EncBegin', 's3EncConfirm', 's3EncImport', 's3EncImportFile', 's3EncShowCode', 's3EncExport', 's3EncMigrate']) assert.ok(P.includes(`${n}:`), n);
    const S = read('src', 'renderer', 'components', 'BackupSettings.tsx');
    assert.match(S, /<BackupEncryption configured=\{backupConfigured\(cfg\)\} \/>/);
    const E = read('src', 'renderer', 'components', 'BackupEncryption.tsx');
    /* 删 v1 明文要二次确认 */
    assert.match(E, /if \(o\.deleteV1 && arm !== 'delete'\) \{ setArm\('delete'\); return; \}/);
    /* 再次查看恢复码要先点确认 */
    assert.match(E, /if \(arm !== 'show'\) \{ setArm\('show'\); return; \}/);
  });

  test('BackupEncryption 里的文案都有中文', () => {
    const E = read('src', 'renderer', 'components', 'BackupEncryption.tsx');
    const keys = new Set<string>();
    for (const m of E.matchAll(/\bt\((?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")/g)) {
      const k = (m[1] ?? m[2] ?? '').replace(/\\'/g, "'").replace(/\\"/g, '"');
      if (k) keys.add(k);
    }
    assert.ok(keys.size > 40, String(keys.size));
    assert.deepEqual(missingZh([...keys]), []);
    /* 主进程发给界面的几句也有中文 */
    const ix = M2();
    const tr = new Set<string>();
    const at = ix.indexOf('── S3 客户端加密');
    for (const m of ix.slice(at, at + 30000).matchAll(/\btr\('((?:[^'\\]|\\.)*)'/g)) tr.add(m[1].replace(/\\'/g, "'"));
    assert.ok(tr.size > 10, String(tr.size));
    assert.deepEqual(missingZh([...tr]), []);
  });
});

function M2(): string {
  const M = read('src', 'main', 'index.ts');
  const a = M.indexOf('── S3 客户端加密');
  const b = M.indexOf("ipcMain.handle('s3:enc-status'");
  return M.slice(a, a + 12000) + M.slice(b, b + 12000);
}
