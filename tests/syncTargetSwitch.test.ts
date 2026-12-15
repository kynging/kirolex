import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { planUpload, keyFor, ensureStateTarget, readState, writeState, syncTargetId, type SyncTarget } from '../src/main/s3Sync.ts';
import { pushSession, cloudTranscript, type LogBucket, type LogCtx, type LocalSession } from '../src/main/sessionLogSync.ts';
import { HlcClock } from '../src/main/sessionLog.ts';
import { openSyncDb, syncDbFileFor, type SyncDb } from '../src/main/syncDb.ts';

/*
 * 审查：换了备份桶 / 前缀之后，新位置要能**完整**恢复会话 —— 对话（增量日志 + 快照）、record.json、files/ 附件都要在。
 * 按 index.ts runS3Sync 的顺序走一轮：状态表（readStateFor）→ planUpload 整份传 record.json / files/ → 对话 pushSession → writeStateFor。
 */

class Bucket implements LogBucket {
  objs = new Map<string, { body: Buffer; meta: Record<string, string>; etag: string }>();
  n = 0;
  async get(key: string) { const o = this.objs.get(key); return o ? { body: Buffer.from(o.body), meta: { ...o.meta }, etag: o.etag } : null; }
  async put(key: string, body: Buffer, o: { type: string; meta?: Record<string, string>; cond?: any }) {
    const cur = this.objs.get(key);
    if (o.cond && 'ifNoneMatch' in o.cond && cur) return 'conflict' as const;
    if (o.cond && 'ifMatch' in o.cond && (!cur || cur.etag !== o.cond.ifMatch)) return 'conflict' as const;
    this.objs.set(key, { body: Buffer.from(body), meta: { ...(o.meta || {}) }, etag: `"${++this.n}"` });
    return 'ok' as const;
  }
  async list(prefix: string, after?: string) { return [...this.objs.keys()].filter((k) => k.startsWith(prefix) && (!after || k > after)).sort().map((key) => ({ key, size: this.objs.get(key)!.body.length })); }
  async del(key: string) { this.objs.delete(key); }
}

test('先同步到 old，改成 new：record.json、files/ 和对话都传到 new，能完整恢复；切回 old 对话接着增量', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-target-'));
  try {
    const sdir = path.join(home, 'sessions', 's1');
    fs.mkdirSync(path.join(sdir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(sdir, 'record.json'), JSON.stringify({ id: 's1', title: 't' }));
    fs.writeFileSync(path.join(sdir, 'files', 'chart.png'), 'png');
    fs.writeFileSync(path.join(sdir, 'transcript.jsonl'), '{"id":"m1"}\n{"id":"m2"}\n');
    const statePath = path.join(home, 's3-sync-state.json');
    const bucket = new Bucket();
    const dbs = new Map<string, SyncDb>();
    let t = Date.parse('2026-12-15T00:00:00Z');
    const local: LocalSession = {
      shared: false,
      stat: () => { const st = fs.statSync(path.join(sdir, 'transcript.jsonl')); return { size: st.size, mtime: Math.floor(st.mtimeMs) }; },
      read: () => fs.readFileSync(path.join(sdir, 'transcript.jsonl'), 'utf-8'),
      append: () => { throw new Error('no'); }, rewrite: () => { throw new Error('no'); }, isBusy: () => false,
    };
    const target = (prefix: string): SyncTarget => ({ region: 'cn-northwest-1', bucket: 'kyn-files', prefix });
    /** 一轮同步（和 runS3Sync 同一个顺序） */
    const round = async (prefix: string) => {
      ensureStateTarget(statePath, target(prefix));
      const state = readState(statePath);
      const plan = planUpload(home, ['s1'], state, { projects: [] });
      for (const rel of plan.upload) {
        await bucket.put(keyFor(prefix, rel), fs.readFileSync(path.join(home, rel)), { type: 'x' });
        const st = fs.statSync(path.join(home, rel));
        state[rel] = { size: st.size, mtimeMs: Math.floor(st.mtimeMs) };
      }
      const file = syncDbFileFor(target(prefix));
      if (!dbs.has(file)) dbs.set(file, openSyncDb(home, target(prefix)));
      const ctx: LogCtx = { bucket, db: dbs.get(file)!, prefix, device: 'A', clock: new HlcClock('A', () => (t += 5)), now: () => (t += 5), log: () => {} };
      const up = await pushSession(ctx, 's1', local);
      writeState(statePath, state);
      return { files: plan.upload.map((r) => r.split(path.sep).join('/')), up, ctx };
    };
    const first = await round('old');
    assert.deepEqual(first.files.sort(), ['sessions/s1/files/chart.png', 'sessions/s1/record.json']);
    /* 换前缀：本机文件一个都没变，新位置照样整份传 */
    const moved = await round('new');
    assert.deepEqual(moved.files.sort(), ['sessions/s1/files/chart.png', 'sessions/s1/record.json'], '新位置的 record.json / 附件不能因为「本机没变」被跳过');
    assert.equal(moved.up.established, 'migrated');
    /* 恢复路径要的东西都在 new 下：record.json、附件、对话（快照 + log 重放） */
    assert.ok(bucket.objs.has('new/v1/sessions/s1/record.json'));
    assert.ok(bucket.objs.has('new/v1/sessions/s1/files/chart.png'));
    const restored = await cloudTranscript(moved.ctx, 's1');
    assert.deepEqual(restored!.cloud.view.map((r) => r.key), ['m1', 'm2']);
    /* 同一个目标下一轮：没变的不再传 */
    assert.deepEqual((await round('new')).files, []);
    /* 切回 old：整份上传的状态表换回 old 那份（本机文件没变 → 不重传）；对话接着 old 那份状态增量（不当第一次） */
    fs.appendFileSync(path.join(sdir, 'transcript.jsonl'), '{"id":"m3"}\n');
    const back = await round('old');
    assert.deepEqual(back.files, [], 'old 的状态表还在：没变的文件不重传');
    assert.equal(back.up.established, undefined);
    assert.equal(back.up.up, 1);
    assert.deepEqual((await cloudTranscript(back.ctx, 's1'))!.cloud.view.map((r) => r.key), ['m1', 'm2', 'm3']);
    for (const db of dbs.values()) db.close();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('老数据（状态表旁边还没有目标标记）当成就是现在这个目标：升级之后不整份重传；换目标 = 那个目标的表（没用过是空的）', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-target-'));
  try {
    const statePath = path.join(home, 's3-sync-state.json');
    fs.writeFileSync(statePath, JSON.stringify({ 'sessions/s1/record.json': { size: 1, mtimeMs: 1 } }));
    const tgt = { region: 'r', bucket: 'b', prefix: 'p' };
    assert.equal(ensureStateTarget(statePath, tgt), false, '老数据：当成现在这个目标');
    assert.equal(Object.keys(readState(statePath)).length, 1);
    assert.equal(fs.readFileSync(`${statePath}.target`, 'utf-8'), syncTargetId(tgt));
    assert.equal(ensureStateTarget(statePath, { ...tgt, prefix: '/p/' }), false, '前缀首尾的 / 不算');
    assert.equal(ensureStateTarget(statePath, { ...tgt, prefix: 'other' }), true);
    assert.equal(Object.keys(readState(statePath)).length, 0, '换了目标 = 空表');
    ensureStateTarget(statePath, tgt);
    assert.equal(Object.keys(readState(statePath)).length, 1, '换回来 = 原来那份');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
