import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createControlServer } from '../src/main/controlServer.ts';

/*
 * 控制入口的云端备份路由：`POST /s3/migrate`（一次性迁移到新格式）、`GET /s3/sessions/:id/export`（云上那份解压成明文）。
 * 都要 token；没注入 s3 就 404。
 */

test('POST /s3/migrate 要 token，带上 ids 交给迁移、回汇总；export 回明文 / 老格式 404', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kctl-s3-')), 'control.json');
  const calls: Array<string[] | undefined> = [];
  const srv = await createControlServer({
    onQuit: () => {}, file,
    s3: {
      migrate: async (ids) => { calls.push(ids); return { ok: true, migrated: ids || ['a', 'b'], skipped: [], failed: [] }; },
      exportSession: async (id) => (id === 's_new' ? '{"id":"m1"}\n' : null),
    },
  });
  try {
    const url = (p: string) => `http://127.0.0.1:${srv.port}${p}`;
    const auth = { Authorization: `Bearer ${srv.token}` };
    assert.equal((await fetch(url('/s3/migrate'), { method: 'POST' })).status, 401);
    const all = await fetch(url('/s3/migrate'), { method: 'POST', headers: auth });
    assert.equal(all.status, 200);
    assert.deepEqual((await all.json()).migrated, ['a', 'b']);
    const some = await fetch(url('/s3/migrate'), { method: 'POST', headers: auth, body: JSON.stringify({ ids: ['s_1', '../x', 's_2'] }) });
    assert.deepEqual((await some.json()).migrated, ['s_1', 's_2']);   // 不合规的 id 丢掉
    assert.deepEqual(calls, [undefined, ['s_1', 's_2']]);
    assert.equal((await fetch(url('/s3/migrate'), { method: 'POST', headers: auth, body: '{bad' })).status, 400);
    const ex = await fetch(url('/s3/sessions/s_new/export'), { headers: auth });
    assert.equal(ex.status, 200);
    assert.match(ex.headers.get('content-type') || '', /text\/plain/);
    assert.equal(await ex.text(), '{"id":"m1"}\n');
    assert.equal((await fetch(url('/s3/sessions/s_old/export'), { headers: auth })).status, 404);
    assert.equal((await fetch(url('/s3/sessions/s_new/export'))).status, 401);
  } finally { await srv.close(); }
});

test('没注入 s3 → /s3/… 一律 404', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kctl-s3-')), 'control.json');
  const srv = await createControlServer({ onQuit: () => {}, file });
  try {
    const r = await fetch(`http://127.0.0.1:${srv.port}/s3/migrate`, { method: 'POST', headers: { Authorization: `Bearer ${srv.token}` } });
    assert.equal(r.status, 404);
  } finally { await srv.close(); }
});
