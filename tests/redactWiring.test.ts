import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createControlServer } from '../src/main/controlServer.ts';

/*
 * 凭证脱敏的接线（redact.ts / redactSweep.ts / configSecrets.ts）：
 *   · 落盘的地方都过脱敏：transcript 追加 / 整份重写、history.md、last-injection.md、events.jsonl、日志、诊断包、粘贴、draft-pastes；
 *   · 发给引擎的不过（sendPromptOnce 里没有脱敏调用）；
 *   · files/、attachments/、memory 的写入不过脱敏；
 *   · 控制入口 `POST /redact` 缺省只预览，要 token。
 */

const src = (p: string) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p.split('/')), 'utf8');
const M = src('main/index.ts');
const S = src('main/sessionStore.ts');

const fnBody = (text: string, head: string, len = 3000): string => {
  const i = text.indexOf(head);
  assert.ok(i >= 0, `找不到 ${head}`);
  return text.slice(i, i + len);
};

describe('写入前脱敏的接线', () => {
  test('transcript：追加的那一行、整份重写的列表都先脱敏', () => {
    assert.match(fnBody(S, 'export function appendMessage('), /appendFileSync\(transcriptPath\(id\), redactRecordLine\(msg\)/);
    assert.match(fnBody(S, 'export function rewriteTranscript(', 4000), /messages = messages\.map\(\(m\) => redactDeep\(m\)\.value\);\s*\n[^\n]*\n\s*messages = guardedRewriteList/);
  });

  test('history.md（同步 / 异步）、last-injection.md 写盘前脱敏', () => {
    assert.match(fnBody(S, 'export function writeHistoryFile(', 400), /writeFileSync\(tmp, redactString\(text\)/);
    assert.match(fnBody(S, 'export async function writeHistoryFileAsync(', 600), /writeFile\(tmp, redactString\(text\)/);
    assert.match(fnBody(S, 'export function writeLastInjection(', 1500), /header \+ redactString\(snapshot\)/);
  });

  test('events.jsonl、日志、诊断包', () => {
    assert.match(src('main/eventLog.ts'), /appendFileSync\(file, `\$\{redactRecordLine\(event\)\}/);
    assert.match(src('main/logger.ts'), /line = redactString\(line\) \+ '\\n';/);
    const fb = src('main/failureBundle.ts');
    assert.match(fb, /'prompt\.txt'\), redactString\(/);
    assert.match(fb, /'meta\.json'\), JSON\.stringify\(redactDeep\(/);
    assert.match(fb, /writeFileSync\(to, redactFileText\(to, text\)\.text\)/);
  });

  test('粘贴文件和 draft-pastes.json 写盘前脱敏', () => {
    assert.match(fnBody(M, "ipcMain.handle('app:save-paste-text'", 1200), /const onDisk = redactString\(body\);\s*\n\s*fs\.writeFileSync\(filePath, onDisk/);
    assert.match(fnBody(M, 'function saveDraftPastes(', 400), /JSON\.stringify\(redactDeep\(map\)\.value, null, 2\)/);
  });

  test('发给引擎的不脱敏：sendPromptOnce 里没有任何脱敏调用', () => {
    const i = M.indexOf('async function sendPromptOnce(');
    assert.ok(i >= 0);
    /* 它是缩进在 whenReady 里的函数：到同一层的下一个函数 / handler 为止 */
    const ends = ['\n  async function ', '\n  function ', '\n  ipcMain.handle('].map((h) => M.indexOf(h, i + 10)).filter((n) => n > i);
    const body = M.slice(i, Math.min(...ends));
    assert.ok(body.length > 2000 && body.includes('sendPrompt('), '截到的应该是 sendPromptOnce 的函数体');
    assert.doesNotMatch(body, /redact(String|Deep|Text|RecordLine|FileText)\(/);
  });

  test('侧栏改写重试：盘上回复里有遮掉的凭证就不拿它写回用户的文件，照常重发', () => {
    assert.match(fnBody(M, 'function storedReplyFor(', 800), /if \(text\.includes\(REDACTED\)\) \{[\s\S]*?return null;/);
  });

  test('记忆、附件、会话 files/ 的写入不脱敏', () => {
    assert.doesNotMatch(src('main/memory.ts'), /redact/);
    assert.doesNotMatch(src('main/s3Sync.ts'), /redact/);
  });

  test('IPC / preload / 控制入口 / 启动迁移都接上了', () => {
    assert.match(M, /ipcMain\.handle\('app:redact-records', \(_event, opts\?: \{ dryRun\?: boolean \}\) => runRedactSweep\(opts\?\.dryRun !== false\)\)/);
    assert.match(M, /redact: \(o\) => runRedactSweep\(o\.dryRun\)/);
    assert.match(src('main/preload.ts'), /redactRecords: \(opts\?: \{ dryRun\?: boolean \}\) => ipcRenderer\.invoke\('app:redact-records', opts\)/);
    assert.match(M, /try \{ migrateConfigSecretsOnBoot\(\); \}/);
    /* S3 配置读写过钥匙串那一层 */
    assert.match(fnBody(M, 'function loadSyncConfig(', 500), /revealSection\('s3Sync'/);
    assert.match(fnBody(M, 'function saveSyncConfig(', 500), /sealSection\('s3Sync', next, configSecretBox\)/);
  });
});

describe('控制入口 POST /redact', () => {
  test('要 token；缺省 / dryRun:true 只预览，只有 dryRun:false 才执行；坏 JSON 400', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kctl-redact-')), 'control.json');
    const calls: boolean[] = [];
    const srv = await createControlServer({
      onQuit: () => {}, file,
      redact: async ({ dryRun }) => { calls.push(dryRun); return { ok: true, dryRun, totalFiles: 2, totalHits: 3, files: [] }; },
    });
    try {
      const url = `http://127.0.0.1:${srv.port}/redact`;
      const auth = { Authorization: `Bearer ${srv.token}` };
      assert.equal((await fetch(url, { method: 'POST' })).status, 401);
      const a = await fetch(url, { method: 'POST', headers: auth });
      assert.equal(a.status, 200);
      assert.equal((await a.json()).dryRun, true);
      await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ dryRun: true }) });
      const b = await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ dryRun: false }) });
      assert.deepEqual(await b.json(), { ok: true, dryRun: false, totalFiles: 2, totalHits: 3, files: [] });
      assert.equal((await fetch(url, { method: 'POST', headers: auth, body: '{bad' })).status, 400);
      assert.deepEqual(calls, [true, true, false]);
    } finally { await srv.close(); }
  });

  test('没注入 redact → 404', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kctl-redact-')), 'control.json');
    const srv = await createControlServer({ onQuit: () => {}, file });
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/redact`, { method: 'POST', headers: { Authorization: `Bearer ${srv.token}` } });
      assert.equal(r.status, 404);
    } finally { await srv.close(); }
  });
});
