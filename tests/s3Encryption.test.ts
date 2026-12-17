import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  putObject, putObjectMeta, getObjectMeta, getObjectWithEtag, listObjects, deleteObject, deleteObjectIf, setEncryptionRequired, physicalKeyOf, type S3Creds,
} from '../src/main/s3Client.ts';
import { deriveKeys, newMasterKey, decryptPath, looksEncrypted } from '../src/main/s3Crypto.ts';
import {
  migrateToEncrypted, deleteV1Plaintext, gateEncryption, EncryptionGate, findStrayPlaintext, withCrypt, READY_REL, RECORD_REL, readRecord, classifyV1Plaintext,
} from '../src/main/s3Encryption.ts';
import { saveMasterKey, loadMasterKey, hasMasterKey, keyFilePath, type SafeStore } from '../src/main/s3EncryptionKey.ts';
import { pushSession, pullSession, type LogBucket, type LocalSession, type LogCtx } from '../src/main/sessionLogSync.ts';
import { HlcClock, transcriptEntries } from '../src/main/sessionLog.ts';
import { SyncDb } from '../src/main/syncDb.ts';
import { FakeS3 } from './helpers/fakeS3.ts';

/*
 * 加密迁移端到端：假 S3（内存，支持条件写和前缀 List）+ s3Client 的真实加密层。
 */

const base: S3Creds = { accessKeyId: 'AKIA', secretAccessKey: 's', region: 'us-east-1', bucket: 'b' };
const P = 'p';
let s3: FakeS3;
const dirs: string[] = [];
function tmp(): string { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-enc-')); dirs.push(d); return d; }
beforeEach(async () => { s3 = await new FakeS3().start(); });
afterEach(() => { s3.stop(); mock.restoreAll(); setEncryptionRequired(false); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** v1 下每一类对象各放几个（和真实桶的顶层目录对应）。 */
const V1: Array<[string, string, Record<string, string>?]> = [
  ['catalog.json', '{"entries":[{"id":"s1"}]}'],
  ['sessions/s1/record.json', '{"id":"s1"}'],
  ['sessions/s1/snapshot.json', '{"key":"snapshot/1.jsonl.zst"}'],
  ['sessions/s1/snapshot/1.jsonl.zst', 'ZSTD-SNAPSHOT', { 'kl-encoding': 'zstd', 'kl-sha256': 'aa11' }],
  ['sessions/s1/log/devA/000001.jsonl.zst', 'ZSTD-LOG-1', { 'kl-encoding': 'zstd', 'kl-sha256': 'bb22' }],
  ['sessions/s1/log/devA/000002.jsonl.zst', 'ZSTD-LOG-2', { 'kl-encoding': 'zstd', 'kl-sha256': 'cc33' }],
  ['sessions/s1/files/报告 (最终版) [2].md', '# 报告'],
  ['sessions/s1/history.md', '# history'],
  ['sessions/adv1/flow.json', '{"advanced":true}'],
  ['memory/global.md', '- 全局记忆'],
  ['memory/projects/我的项目/memory.md', '- 项目记忆'],
  ['memory/sessions/s1/memory.md', '- 会话记忆'],
  ['skills/review/SKILL.md', '# skill'],
  ['agent-profiles/coder.json', '{}'],
  ['appearance.json', '{"theme":"dark"}'],
  ['schedules/job1.json', '{"cron":"0 9 * * *"}'],
  ['schedules/leases/job1.json', '{"owner":"devA"}'],
  ['bg-jobs/j1.json', '{}'],
  ['attachments/s1/a.png', 'PNG'],
  ['pasted/p1.txt', 'pasted text'],
  ['conflicts/s1/devB/transcript.jsonl', '{}'],
  ['devices/devA.json', '{"sessions":[]}'],
  ['trash/s9__1734000000000/record.json', '{"id":"s9"}'],
  ['trash-legacy/s1/1734000000000/transcript.jsonl', '{}'],
];

async function seedV1(): Promise<void> {
  for (const [rel, body, meta] of V1) {
    if (meta) await putObjectMeta(base, `${P}/v1/${rel}`, Buffer.from(body), 'application/zstd', meta);
    else await putObject(base, `${P}/v1/${rel}`, Buffer.from(body), 'application/json');
  }
}

function opts(keys: ReturnType<typeof deriveKeys>, recordFile: string, logs: string[] = []) {
  return { creds: base, keys, prefix: P, recordFile, log: (_l: string, m: string) => logs.push(m) };
}

describe('迁移到加密格式', () => {
  test('v1 下各类对象全部迁到 v2：名字和内容都是密文；比对通过；重跑全部 skipped；删 v1 之后 v2 完好', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    const logs: string[] = [];
    const r = await migrateToEncrypted(opts(K, rf, logs));
    assert.deepEqual(r.failed, []);
    assert.equal(r.migrated, V1.length);
    assert.ok(r.ok);
    /* 每个对象一行日志 */
    for (const [rel] of V1) assert.ok(logs.includes(`encmigrate key=v1/${rel} ok`), rel);
    /* v2 下：除了 keycheck，每个名字都是逐段密文、每个内容都是 KLXE 密文 */
    const v2 = s3.keys(`${P}/v2/`);
    assert.equal(v2.length, V1.length + 3);   // + keycheck + 迁移完成标记 + 共用的迁移记录（也是密文）
    for (const k of v2) {
      if (k === `${P}/v2/kirolex-keycheck.json`) continue;
      const rest = k.slice(`${P}/v2/`.length);
      assert.match(rest, /^[a-z2-7/]+$/, k);
      assert.ok(looksEncrypted(s3.objs.get(k)!.body), k);
      assert.equal(s3.objs.get(k)!.type, 'application/octet-stream');
      for (const v of Object.values(s3.objs.get(k)!.meta)) assert.ok(!['zstd', 'aa11', 'bb22', 'cc33'].includes(v));
      const plain = decryptPath(K, rest);
      assert.ok(plain === READY_REL || plain === RECORD_REL || V1.some(([rel]) => rel === plain), plain);
    }
    /* 经加密视图读回来和原文逐字节一致，元数据一致 */
    const enc = withCrypt(base, K, P);
    for (const [rel, body, meta] of V1) {
      const o = (await getObjectMeta(enc, `${P}/v1/${rel}`))!;
      assert.equal(o.body.toString(), body, rel);
      if (meta) assert.deepEqual(o.meta, meta);
    }
    assert.deepEqual((await listObjects(enc, `${P}/v1/sessions/s1/files/`)).map((o) => o.key), [`${P}/v1/sessions/s1/files/报告 (最终版) [2].md`]);
    /* v1 一个不少 */
    assert.equal(s3.keys(`${P}/v1/`).length, V1.length);
    /* 重跑：全部 skipped（已存在且解密后一致） */
    const again = await migrateToEncrypted(opts(K, rf));
    assert.equal(again.migrated, 0);
    assert.equal(again.skipped, V1.length);
    assert.deepEqual(again.failed, []);
    /* 删 v1 明文 */
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.deepEqual(del.failed, []);
    assert.equal(del.deleted, V1.length);
    assert.deepEqual(s3.keys(`${P}/v1/`), []);
    assert.equal(s3.keys(`${P}/v2/`).length, V1.length + 3);
    assert.equal((await getObjectMeta(enc, `${P}/v1/catalog.json`))!.body.toString(), V1[0][1]);
  });

  test('有一个对象比对失败：汇总 failed=1，删 v1 拒绝执行、v1 一个不少；修好后重跑可以继续', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const enc = withCrypt(base, K, P);
    const rf = path.join(tmp(), 'rec.json');
    const victimRel = V1[Math.floor(Math.random() * V1.length)][0];
    let victimPhys = '';
    s3.corrupt = (k) => {
      if (!k.startsWith(`${P}/v2/`) || k.endsWith('kirolex-keycheck.json')) return false;
      try { return decryptPath(K, k.slice(`${P}/v2/`.length)) === victimRel && !!(victimPhys = k); } catch { return false; }
    };
    const r = await migrateToEncrypted(opts(K, rf));
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].key, `v1/${victimRel}`);
    assert.equal(r.ok, false);
    /* 没比对通过 → 没有迁移完成标记，门禁不放行 */
    assert.equal((await gateEncryption(base, P, K)).state, 'needs-migration');
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.ok(del.error || del.failed.length);
    assert.equal(del.deleted, 0);
    assert.equal(s3.keys(`${P}/v1/`).length, V1.length);
    /* 修好再跑：剩下那个迁过去，其余 skipped */
    s3.corrupt = null;
    const again = await migrateToEncrypted(opts(K, rf));
    assert.deepEqual(again.failed, []);
    assert.equal(again.migrated, 1);
    assert.equal((await gateEncryption(base, P, K)).state, 'on');
    assert.ok(victimPhys);
  });

  test('v2 里原本就有、但用这把钥匙读不出来的对象：报失败，绝不删除', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const enc = withCrypt(base, K, P);
    const key = `${P}/v1/memory/global.md`;
    await putObject(enc, key, Buffer.from('- 别的设备写的'));
    const phys = physicalKeyOf(enc.crypt!, key).physical;
    const broken = Buffer.from(s3.objs.get(phys)!.body);
    broken[broken.length - 1] ^= 0xff;
    s3.objs.set(phys, { ...s3.objs.get(phys)!, body: broken });
    const r = await migrateToEncrypted(opts(K, path.join(tmp(), 'rec.json')));
    assert.deepEqual(r.failed.map((f) => f.key), ['v1/memory/global.md']);
    assert.match(r.failed[0].why, /already has an object/);
    assert.ok(s3.objs.has(phys), '原有对象还在');
    assert.ok(s3.objs.get(phys)!.body.equals(broken), '内容一个字节没动');
    assert.ok(!s3.log.includes(`DELETE ${phys}`));
  });

  test('自己刚传的那份读回不一致，清理之前别的设备更新了它：按这次上传的 ETag 条件删被拒，新版本保留', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const enc = withCrypt(base, K, P);
    const key = `${P}/v1/catalog.json`;
    const phys = physicalKeyOf(enc.crypt!, key).physical;
    let other = Buffer.alloc(0);
    /* 读回时传坏（别的设备写进来的那份不受影响） */
    s3.corrupt = (k) => k === phys && !s3.objs.get(phys)!.body.equals(other);
    let raced = false;
    s3.beforeHandle = (m, k) => {
      if (!raced && m === 'DELETE' && k === phys) { raced = true; other = Buffer.from('别的设备刚写的密文'); s3.store(phys, other); }
    };
    const r = await migrateToEncrypted(opts(K, path.join(tmp(), 'rec.json')));
    assert.ok(raced, '走到了清理那一步');
    assert.deepEqual(r.failed.map((f) => f.key), ['v1/catalog.json']);
    assert.ok(s3.objs.get(phys)!.body.equals(other), '别的设备的新版本没被删');
    /* 没被抢的情况：清理自己那份（按 ETag 条件删）照常生效 —— 见上面「有一个对象比对失败…修好后重跑可以继续」 */
  });

  test('删 v1 之前 v1 又被改了（ETag 变了）→ 一个都不删', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    await migrateToEncrypted(opts(K, rf));
    await putObject(base, `${P}/v1/memory/global.md`, Buffer.from('- 旧电脑又写了'));
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.deepEqual(del.failed.map((f) => f.key), ['v1/memory/global.md']);
    assert.equal(del.deleted, 0);
    assert.equal(s3.keys(`${P}/v1/`).length, V1.length);
  });

  test('某个文件加密后名字超过 1024 字节：报错并写出是哪个文件，不截断、不跳过', async () => {
    const long = `sessions/s1/files/${'很长的名字'.repeat(50)}.md`;
    await putObject(base, `${P}/v1/${long}`, Buffer.from('x'));
    const logs: string[] = [];
    const K = deriveKeys(newMasterKey());
    const r = await migrateToEncrypted(opts(K, path.join(tmp(), 'rec.json'), logs));
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].why, /1024/);
    assert.ok(logs.some((l) => l.startsWith(`encmigrate key=v1/${long} fail(`) && l.includes(long)));
  });

  test('名字里有 & < > " \' 的文件（列表里是 XML 实体）：真的下载、加密、比对通过，删 v1 也删得掉', async () => {
    const odd: Array<[string, string]> = [
      ['sessions/s1/files/A&B.md', 'amp'],
      ['sessions/s1/files/a<b>c.md', 'lt gt'],
      ['memory/projects/R&D "x"/memory.md', 'quote'],
      ["pasted/it's & <ok>.txt", 'apos'],
    ];
    for (const [rel, body] of odd) await putObject(base, `${P}/v1/${rel}`, Buffer.from(body));
    /* 明文列表把实体还原成原来的 key */
    assert.deepEqual((await listObjects(base, `${P}/v1/`)).map((o) => o.key).sort(), odd.map(([rel]) => `${P}/v1/${rel}`).sort());
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    const r = await migrateToEncrypted(opts(K, rf));
    assert.deepEqual(r.failed, []);
    assert.equal(r.migrated, odd.length);
    assert.equal(r.skipped, 0);
    const enc = withCrypt(base, K, P);
    for (const [rel, body] of odd) assert.equal((await getObjectMeta(enc, `${P}/v1/${rel}`))!.body.toString(), body, rel);
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.deepEqual(del.failed, []);
    assert.equal(del.deleted, odd.length);
    assert.deepEqual(s3.keys(`${P}/v1/`), []);
  });

  test('列得出来、下载不到的对象算失败（不算 skipped）：不写迁移完成标记、门禁不放行', async () => {
    await seedV1();
    s3.missingOnGet = (k) => k === `${P}/v1/memory/global.md`;
    const K = deriveKeys(newMasterKey());
    const r = await migrateToEncrypted(opts(K, path.join(tmp(), 'rec.json')));
    assert.deepEqual(r.failed.map((f) => f.key), ['v1/memory/global.md']);
    assert.equal(r.ok, false);
    assert.equal((await gateEncryption(base, P, K)).state, 'needs-migration');
  });

  test('桶开着版本控制：删 v1 时当前版本、旧版本、开版本控制之前的 null 版本、删除标记全部删掉，不留明文版本', async () => {
    await seedV1();                      // 版本控制打开之前写的：VersionId=null
    s3.versioning = true;
    await putObject(base, `${P}/v1/memory/global.md`, Buffer.from('- 第二版'));   // 一个真实版本 + 下面的 null 版本
    await putObject(base, `${P}/v1/catalog.json`, Buffer.from('{"entries":[]}'));
    assert.ok(s3.versions.get(`${P}/v1/memory/global.md`)!.some((v) => v.id === 'null'));
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.deepEqual(del.failed, []);
    assert.deepEqual(del.notes, []);
    assert.equal(del.deleted, V1.length);
    assert.deepEqual(s3.keys(`${P}/v1/`), []);
    assert.deepEqual(s3.versionedKeys(`${P}/v1/`), [], '任何明文版本 / 删除标记都不留');
    /* 加密那份完好，读到的是最新版本 */
    assert.equal((await getObjectMeta(withCrypt(base, K, P), `${P}/v1/memory/global.md`))!.body.toString(), '- 第二版');
  });

  test('当前是删除标记、只剩历史明文版本的对象（普通列表里看不见）：也按版本列表找出来清掉', async () => {
    await seedV1();
    s3.versioning = true;
    await putObject(base, `${P}/v1/attachments/deleted.txt`, Buffer.from('已删除但历史里还有的明文'));
    await deleteObject(base, `${P}/v1/attachments/deleted.txt`);
    assert.ok(!s3.keys(`${P}/v1/`).includes(`${P}/v1/attachments/deleted.txt`));
    assert.ok(s3.versionedKeys(`${P}/v1/`).includes(`${P}/v1/attachments/deleted.txt`));
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    const logs: string[] = [];
    const del = await deleteV1Plaintext(opts(K, rf, logs));
    assert.deepEqual(del.failed, []);
    assert.equal(del.ok, true);
    assert.equal(del.deleted, V1.length + 1);
    assert.ok(logs.some((l) => l.startsWith('encmigrate key=v1/attachments/deleted.txt deleted')));
    assert.deepEqual(s3.versionedKeys(`${P}/v1/`), [], '历史明文版本也不留');
  });

  /** 旧电脑恰好在删这个 key 的第一个 DELETE 发出之前写了新内容（版本快照已经拍好之后）。 */
  function writeDuringDelete(key: string, body: string): void {
    let done = false;
    s3.beforeHandle = (m, k) => { if (!done && m === 'DELETE' && k === key) { done = true; s3.store(key, Buffer.from(body)); } };
  }
  async function expectKept(K: ReturnType<typeof deriveKeys>, rf: string, key: string, body: string, del: Awaited<ReturnType<typeof deleteV1Plaintext>>) {
    assert.equal(del.ok, false);
    assert.deepEqual(del.failed.map((f) => f.key), [key.slice(`${P}/`.length)]);
    assert.match(del.failed[0].why, /new content/);
    assert.equal(s3.objs.get(key)?.body.toString(), body, '新内容还在');
    assert.ok(s3.versions.get(key)!.some((v) => v.obj?.body.toString() === body), '新版本没被删');
    /* 设置页会提示「有电脑还在写明文」，可以再迁过来 */
    assert.deepEqual(await findStrayPlaintext(base, P, K, rf), [key]);
    const again = await migrateToEncrypted({ ...opts(K, rf), only: new Set([key]) });
    assert.deepEqual(again.failed.map((f) => f.why).filter((w) => !/different content/.test(w)), []);
  }

  test('开着版本控制、删当前对象时旧电脑新写了一版：新版本保留、算失败、提示重新迁移', async () => {
    await seedV1();
    s3.versioning = true;
    const victim = `${P}/v1/memory/global.md`;
    await putObject(base, victim, Buffer.from('- 第二版'));
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    writeDuringDelete(victim, '- 旧电脑新写的');
    const del = await deleteV1Plaintext(opts(K, rf));
    await expectKept(K, rf, victim, '- 旧电脑新写的', del);
    assert.equal(del.deleted, V1.length - 1);
    /* 别的 key 照常清干净，旧的那几版（含 null 版本）也删了，只留新写的那一版 */
    assert.deepEqual(s3.versionedKeys(`${P}/v1/`), [victim]);
    assert.deepEqual(s3.versions.get(victim)!.map((v) => v.obj?.body.toString()), ['- 旧电脑新写的']);
  });

  test('只剩历史版本的对象，枚举之后又被写了：新内容保留、算失败', async () => {
    await seedV1();
    s3.versioning = true;
    const ghost = `${P}/v1/attachments/deleted.txt`;
    await putObject(base, ghost, Buffer.from('旧明文'));
    await deleteObject(base, ghost);
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    writeDuringDelete(ghost, '又写回来的新内容');
    const del = await deleteV1Plaintext(opts(K, rf));
    await expectKept(K, rf, ghost, '又写回来的新内容', del);
    assert.ok(!s3.versions.get(ghost)!.some((v) => v.obj?.body.toString() === '旧明文'), '旧明文版本删掉了');
  });

  test('没开版本控制：删之前旧电脑覆盖了 → 按 ETag 条件删被拒，新内容保留', async () => {
    await seedV1();
    const victim = `${P}/v1/catalog.json`;
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    writeDuringDelete(victim, '{"entries":["旧电脑"]}');
    const del = await deleteV1Plaintext(opts(K, rf));
    await expectKept(K, rf, victim, '{"entries":["旧电脑"]}', del);
    assert.deepEqual(s3.keys(`${P}/v1/`), [victim]);
  });

  test('版本控制暂停的桶：最后一次列举之后、DELETE 之前旧电脑覆盖了 null 版本 → 条件删被拒，新内容保留', async () => {
    await seedV1();                     // null 版本
    s3.versioning = true;
    const victim = `${P}/v1/memory/global.md`;
    await putObject(base, victim, Buffer.from('- 第二版'));   // 真实版本，null 那版成了历史版本
    s3.suspended = true;
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    /* 这个 key 的第一个 DELETE 就是 ?versionId=null 那个：发出之前（已经列举过、确认 null 不是最新之后）旧电脑写入 → 覆盖 null 版本 */
    let sawNullDelete = false;
    s3.beforeHandle = (m, k, q) => {
      if (!sawNullDelete && m === 'DELETE' && k === victim && q.get('versionId') === 'null') { sawNullDelete = true; s3.store(victim, Buffer.from('- 旧电脑新写的')); }
    };
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.ok(sawNullDelete);
    await expectKept(K, rf, victim, '- 旧电脑新写的', del);
    assert.equal(s3.versions.get(victim)!.find((v) => v.id === 'null')?.obj?.body.toString(), '- 旧电脑新写的', '覆盖进来的 null 版本没被删');
    /* 别的 key：内容版本全删了（剩下的只有没有内容的 null 删除标记） */
    for (const k of s3.versionedKeys(`${P}/v1/`)) if (k !== victim) assert.ok(s3.versions.get(k)!.every((v) => v.marker), k);
  });

  test('存储不认条件删除：versionId=null 的版本一个都不删、报失败，不退回直接删；删的时候新写的内容也保留', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    s3.condDeleteUnsupported = true;
    const victim = `${P}/v1/catalog.json`;
    writeDuringDelete(victim, '{"entries":["旧电脑"]}');
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.equal(del.ok, false);
    assert.equal(del.deleted, 0);
    assert.equal(del.failed.length, V1.length);
    assert.ok(del.failed.every((f) => /conditional deletes/.test(f.why)), JSON.stringify(del.failed[0]));
    assert.equal(s3.keys(`${P}/v1/`).length, V1.length, 'v1 一个不少');
    assert.equal(s3.objs.get(victim)!.body.toString(), '{"entries":["旧电脑"]}');
    /* 记录留着，界面还能重试 */
    assert.equal(Object.keys(readRecord(rf, K.keyId.toString('hex')).objects).length, V1.length);
  });

  test('缺 ListBucketVersions：确认不了有没有遗留 → 一个都不删、报不成功，记录留着可以重试', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    s3.fail = (m, _k, q) => (m === 'GET' && q.has('versions') ? 'AccessDenied' : false);
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.equal(del.ok, false);
    assert.match(del.error!, /ListBucketVersions/);
    assert.equal(del.deleted, 0);
    assert.equal(s3.keys(`${P}/v1/`).length, V1.length);
    assert.equal(Object.keys(readRecord(rf, K.keyId.toString('hex')).objects).length, V1.length);
    /* 补好权限再删：成功 */
    s3.fail = null;
    const again = await deleteV1Plaintext(opts(K, rf));
    assert.equal(again.ok, true);
    assert.deepEqual(s3.versionedKeys(`${P}/v1/`), []);
  });

  test('部分历史版本删不掉（缺 DeleteObjectVersion）：那个 key 算失败、不算已删，记录留着；补好权限后重试清干净', async () => {
    await seedV1();
    s3.versioning = true;
    const victim = `${P}/v1/memory/global.md`;
    await putObject(base, victim, Buffer.from('- 第二版'));
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'rec.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rf))).failed, []);
    s3.fail = (m, k, q) => (m === 'DELETE' && q.has('versionId') && k === victim ? 'AccessDenied' : false);
    const del = await deleteV1Plaintext(opts(K, rf));
    assert.equal(del.ok, false);
    assert.deepEqual(del.failed.map((f) => f.key), ['v1/memory/global.md']);
    assert.match(del.failed[0].why, /ListBucketVersions|DeleteObjectVersion/);
    assert.equal(del.deleted, V1.length - 1);
    assert.ok(s3.versionedKeys(`${P}/v1/`).includes(victim), '明文旧版本还在 → 不能报成功');
    const rec = readRecord(rf, K.keyId.toString('hex'));
    assert.ok(victim in rec.objects, '留在迁移记录里，界面还能点删除重试');
    assert.equal(Object.keys(rec.objects).length, 1);
    s3.fail = null;
    const again = await deleteV1Plaintext(opts(K, rf));
    assert.deepEqual(again.failed, []);
    assert.equal(again.ok, true);
    assert.deepEqual(s3.versionedKeys(`${P}/v1/`), []);
  });
});

describe('keycheck / 门禁', () => {
  test('两把不同的 MK：后来的那把迁移被拒绝、什么都不写；门禁拒绝读写', async () => {
    await seedV1();
    const K1 = deriveKeys(newMasterKey());
    const K2 = deriveKeys(newMasterKey());
    await migrateToEncrypted(opts(K1, path.join(tmp(), 'r1.json')));
    const before = s3.keys(`${P}/v2/`);
    const r = await migrateToEncrypted(opts(K2, path.join(tmp(), 'r2.json')));
    assert.equal(r.ok, false);
    assert.match(r.error!, /does not match/);
    assert.deepEqual(s3.keys(`${P}/v2/`), before);
    const g = await gateEncryption(base, P, K2);
    assert.equal(g.state, 'mismatch');
    assert.equal(g.creds, undefined);
    assert.match(g.problem!, /does not match/);
    const del = await deleteV1Plaintext(opts(K2, path.join(tmp(), 'r2.json')));
    assert.equal(del.deleted, 0);
    assert.equal(s3.keys(`${P}/v1/`).length, V1.length);
  });

  test('云端已加密、本机没钥匙 → 暂停（need-key），不给凭证，不会回退写 v1', async () => {
    const K = deriveKeys(newMasterKey());
    await migrateToEncrypted(opts(K, path.join(tmp(), 'r.json')));
    const g = await gateEncryption(base, P, null);
    assert.equal(g.state, 'need-key');
    assert.equal(g.creds, undefined);
    assert.match(g.problem!, /recovery code/);
  });

  test('都没开 → off，凭证原样；本机有钥匙但云端还没迁 → needs-migration；迁完 → on 且挂上 crypt', async () => {
    assert.equal((await gateEncryption(base, P, null)).state, 'off');
    const K = deriveKeys(newMasterKey());
    assert.equal((await gateEncryption(base, P, K)).state, 'needs-migration');
    await migrateToEncrypted(opts(K, path.join(tmp(), 'r.json')));
    const g = await gateEncryption(base, P, K);
    assert.equal(g.state, 'on');
    assert.equal(g.creds!.crypt!.physicalRoot, 'p/v2/');
  });

  test('有电脑还在写明文：切换后 v1 新出现的对象被认出来，「把这些也迁过来」只迁它们', async () => {
    await seedV1();
    const K = deriveKeys(newMasterKey());
    const rf = path.join(tmp(), 'r.json');
    await migrateToEncrypted(opts(K, rf));
    assert.deepEqual(await findStrayPlaintext(base, P, K, rf), []);
    await putObject(base, `${P}/v1/sessions/s1/log/oldPc/000001.jsonl.zst`, Buffer.from('old pc'));
    const stray = await findStrayPlaintext(base, P, K, rf);
    assert.deepEqual(stray, [`${P}/v1/sessions/s1/log/oldPc/000001.jsonl.zst`]);
    const r = await migrateToEncrypted({ ...opts(K, rf), only: new Set(stray) });
    assert.equal(r.migrated, 1);
    assert.equal(r.skipped, 0);
    assert.deepEqual(await findStrayPlaintext(base, P, K, rf), []);
    assert.ok(readRecord(rf, K.keyId.toString('hex')).objects[stray[0]]);
  });
});

describe('迁移记录多台电脑共用：判断「新写的明文」', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  test('A 机迁移、B 机没跑迁移（没有本机记录）：B 不报「有电脑在写明文」，迁移前的明文算「还留着」', async () => {
    await seedV1();
    await sleep(10);
    const K = deriveKeys(newMasterKey());
    const rA = path.join(tmp(), 'rA.json');
    const rB = path.join(tmp(), 'rB.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rA))).failed, []);
    /* 记录在云端是密文 */
    const enc = withCrypt(base, K, P);
    const phys = physicalKeyOf(enc.crypt!, `${P}/v1/${RECORD_REL}`).physical;
    assert.ok(looksEncrypted(s3.objs.get(phys)!.body));
    assert.ok(!fs.existsSync(rB));
    const b = await classifyV1Plaintext(base, P, K, rB);
    assert.deepEqual(b.stray, []);
    assert.equal(b.leftover.length, V1.length);
    assert.deepEqual(await findStrayPlaintext(base, P, K, rB), []);
    /* B 的本机缓存跟着云端那份写好了：设置页剩余数量 / 删 v1 在 B 上也能用 */
    assert.equal(Object.keys(readRecord(rB, K.keyId.toString('hex')).objects).length, V1.length);
    const del = await deleteV1Plaintext(opts(K, rB));
    assert.deepEqual(del.failed, []);
    assert.equal(del.deleted, V1.length);
    /* 删完之后 A 这边看到的也是空的（记录同步去掉了） */
    const a = await classifyV1Plaintext(base, P, K, rA);
    assert.deepEqual([a.leftover.length, a.stray.length], [0, 0]);
  });

  test('迁移后旧版本电脑往 v1 写了一个对象：A、B 两台都报这一个，带写入时间和设备', async () => {
    await seedV1();
    await sleep(10);
    const K = deriveKeys(newMasterKey());
    const rA = path.join(tmp(), 'rA.json');
    const rB = path.join(tmp(), 'rB.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rA))).failed, []);
    await sleep(10);
    const late = `${P}/v1/sessions/s1/log/devOld/000099.jsonl.zst`;
    await putObject(base, late, Buffer.from('旧版本电脑写的'));
    for (const rf of [rA, rB]) {
      const r = await classifyV1Plaintext(base, P, K, rf);
      assert.deepEqual(r.stray.map((x) => x.key), [late], rf);
      assert.ok(Date.parse(r.stray[0].lastModified) > 0);
      assert.equal(r.stray[0].device, 'devOld');
      assert.equal(r.leftover.length, V1.length);
      assert.deepEqual(await findStrayPlaintext(base, P, K, rf), [late]);
    }
  });

  test('这个修复之前跑的迁移（云端没有记录、只有迁移那台的本机记录）：别的电脑按「早于 keycheck 且 v2 有」认出是旧明文；迁移那台把记录补传上云', async () => {
    await seedV1();
    await sleep(10);
    const K = deriveKeys(newMasterKey());
    const rA = path.join(tmp(), 'rA.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rA))).failed, []);
    const enc = withCrypt(base, K, P);
    const phys = physicalKeyOf(enc.crypt!, `${P}/v1/${RECORD_REL}`).physical;
    s3.objs.delete(phys);              // 模拟老版本：记录只在 A 本机
    s3.versions.delete(phys);
    const b = await classifyV1Plaintext(base, P, K, path.join(tmp(), 'rB.json'));
    assert.deepEqual(b.stray, []);
    assert.equal(b.leftover.length, V1.length);
    /* 迁移之后才写的、v2 里没有的，照样报 */
    await sleep(10);
    await putObject(base, `${P}/v1/pasted/new.txt`, Buffer.from('new'));
    assert.deepEqual((await classifyV1Plaintext(base, P, K, path.join(tmp(), 'rC.json'))).stray.map((x) => x.key), [`${P}/v1/pasted/new.txt`]);
    /* A 下一次检查：云端没有 → 把本机那份传上去 */
    await classifyV1Plaintext(base, P, K, rA);
    assert.ok(s3.objs.has(phys));
    const d = await classifyV1Plaintext(base, P, K, path.join(tmp(), 'rD.json'));
    assert.equal(d.leftover.length, V1.length);
  });

  test('v1/catalog.json 里迁移后还在同步的设备：认不出设备的对象就记在它名下', async () => {
    await seedV1();
    await sleep(10);
    const K = deriveKeys(newMasterKey());
    const rA = path.join(tmp(), 'rA.json');
    assert.deepEqual((await migrateToEncrypted(opts(K, rA))).failed, []);
    await sleep(10);
    await putObject(base, `${P}/v1/catalog.json`, Buffer.from(JSON.stringify({ entries: [], devices: {
      d1: { machine: 'd1', host: 'abc123-old-laptop', syncedAt: Date.now(), sessions: [] },
      d2: { machine: 'd2', host: 'def456-mac', syncedAt: Date.parse('2026-01-01T00:00:00Z'), sessions: [] },
    } })));
    const r = await classifyV1Plaintext(base, P, K, rA);
    assert.deepEqual(r.writers, ['abc123-old-laptop']);
    assert.deepEqual(r.stray.map((x) => [x.key, x.device]), [[`${P}/v1/catalog.json`, 'abc123-old-laptop']]);
  });
});

describe('两台电脑切换加密：没开加密的状态不缓存', () => {
  test('B 刚查到「没开」→ A 开启并迁完 → B 紧接着（同一分钟内）再同步：暂停、提示输入恢复码，v1 一个字节都不写', async () => {
    await seedV1();
    let t = Date.parse('2026-12-17T08:00:00Z');
    const gateB = new EncryptionGate(5 * 60_000, () => t);
    /* B：第一轮，云端还没加密 → 明文照常 */
    const b1 = await gateB.check(base, P, null, { target: 'B' });
    assert.equal(b1.state, 'off');
    await putObject(b1.creds!, `${P}/v1/sessions/sB/record.json`, Buffer.from('{"id":"sB"}'));
    /* A：开启加密并迁完 */
    const K = deriveKeys(newMasterKey());
    assert.deepEqual((await migrateToEncrypted(opts(K, path.join(tmp(), 'rA.json')))).failed, []);
    const v1Before = s3.keys(`${P}/v1/`).map((k) => `${k}:${s3.objs.get(k)!.etag}`);
    /* B：10 秒后的下一轮 —— 不许拿上一次的「没开」放行 */
    t += 10_000;
    const gets = s3.log.length;
    const b2 = await gateB.check(base, P, null, { target: 'B' });
    assert.ok(s3.log.slice(gets).some((l) => l === `GET ${P}/v2/kirolex-keycheck.json`), '重新看了云端 keycheck');
    assert.equal(b2.state, 'need-key');
    assert.equal(b2.creds, undefined, '不给凭证 → 这一轮什么都传不了');
    assert.match(b2.problem!, /recovery code/);
    /* index.ts 在 state !== 'off' 时打开 setEncryptionRequired：就算哪条路径还拿着旧凭证，明文写也发不出去 */
    setEncryptionRequired(b2.state !== 'off');
    await assert.rejects(putObject(base, `${P}/v1/sessions/sB/record.json`, Buffer.from('{"id":"sB","v":2}')), /unencrypted/);
    assert.deepEqual(s3.keys(`${P}/v1/`).map((k) => `${k}:${s3.objs.get(k)!.etag}`), v1Before, 'v1 没有任何新写入');
  });

  test('只缓存 on：确认过的加密状态 5 分钟内不重复查；off 每次都查', async () => {
    let t = 0;
    const gate = new EncryptionGate(5 * 60_000, () => t);
    const kcGets = () => s3.log.filter((l) => l.endsWith('kirolex-keycheck.json')).length;
    await gate.check(base, P, null, { target: 'x' });
    await gate.check(base, P, null, { target: 'x' });
    assert.equal(kcGets(), 2, 'off 不缓存');
    const K = deriveKeys(newMasterKey());
    await migrateToEncrypted(opts(K, path.join(tmp(), 'r.json')));
    const n = kcGets();
    assert.equal((await gate.check(base, P, K, { target: 'x' })).state, 'on');
    t += 60_000;
    const again = await gate.check(base, P, K, { target: 'x' });
    assert.equal(again.state, 'on');
    assert.ok(again.cached);
    assert.equal(again.creds!.crypt!.physicalRoot, 'p/v2/');
    assert.equal(kcGets(), n + 1);
    t += 5 * 60_000;
    assert.ok(!(await gate.check(base, P, K, { target: 'x' })).cached, '过期后重查');
  });
});

describe('本机钥匙存储', () => {
  const fakeSafe = (ok = true): SafeStore & { blobs: Buffer[] } => {
    const blobs: Buffer[] = [];
    const xor = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
    return {
      blobs,
      isEncryptionAvailable: () => ok,
      encryptString: (s) => { const b = xor(Buffer.from(s)); blobs.push(b); return b; },
      decryptString: (b) => xor(b).toString(),
    };
  };

  test('经 safeStorage 加密落盘，读回来同一把；文件里没有明文', () => {
    const home = tmp();
    const mk = newMasterKey();
    const safe = fakeSafe();
    saveMasterKey(home, mk, safe);
    assert.ok(hasMasterKey(home));
    const raw = fs.readFileSync(keyFilePath(home));
    assert.ok(!raw.includes(mk) && !raw.toString().includes(mk.toString('base64')) && !raw.toString().includes(mk.toString('hex')));
    assert.deepEqual(loadMasterKey(home, safe), mk);
  });

  test('safeStorage 不可用 / Linux basic_text → 拒绝开启，不落盘', () => {
    const home = tmp();
    assert.throws(() => saveMasterKey(home, newMasterKey(), fakeSafe(false)), /no encrypted storage/);
    assert.throws(() => saveMasterKey(home, newMasterKey(), { ...fakeSafe(), getSelectedStorageBackend: () => 'basic_text' }), /no encrypted storage/);
    assert.ok(!hasMasterKey(home));
    assert.equal(loadMasterKey(home, fakeSafe()), null);
  });

  test('源码：index.ts 不把主密钥写进 config / 日志', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf-8');
    assert.doesNotMatch(src, /logger\.\w+\([^)]*\b(mk|masterKey)\b/);
    assert.doesNotMatch(src, /saveSyncConfig\([^)]*\b(mk|masterKey|recoveryCode)\b/);
  });
});

/* ── 迁移后两台设备在 v2 上的增量同步 ───────────────────────────────────── */

function encLogBucket(creds: S3Creds): LogBucket {
  return {
    get: (key) => getObjectMeta(creds, key),
    put: async (key, body, o) => (await import('../src/main/s3Client.ts')).putObjectMeta(creds, key, body, o.type, o.meta, o.cond),
    list: async (p, after) => (await listObjects(creds, p, after)).map((o) => ({ key: o.key, size: o.size })),
    del: (key) => deleteObject(creds, key),
    delIf: (key, etag) => deleteObjectIf(creds, key, etag),
  };
}

let clockT = Date.parse('2026-12-17T00:00:00Z');
const now = () => (clockT += 7);

function device(creds: S3Creds, name: string) {
  const home = tmp();
  const ctx: LogCtx = { bucket: encLogBucket(creds), db: new SyncDb(':memory:'), prefix: P, device: name, clock: new HlcClock(name, now), now, log: () => {} };
  const local = (id: string): LocalSession & { file: string } => {
    const file = path.join(home, id, 'transcript.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return {
      file,
      shared: true,
      stat: () => { try { const b = fs.readFileSync(file); return { size: b.length, mtime: parseInt(crypto.createHash('md5').update(b).digest('hex').slice(0, 8), 16) }; } catch { return null; } },
      read: () => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } },
      append: (lines) => {
        const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
        fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`);
      },
      rewrite: (t) => { fs.writeFileSync(file, t); },
      isBusy: () => false,
    };
  };
  return { ctx, local };
}

const M = (id: string) => JSON.stringify({ id, role: 'assistant', content: id, ts: 1 });
const keysOf = (file: string) => transcriptEntries(fs.readFileSync(file, 'utf-8')).entries.map((e) => e.key);
async function heads(creds: S3Creds, id: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const { key } of await listObjects(creds, `${P}/v1/sessions/${id}/log/`)) {
    const m = /log\/([^/]+)\/(\d+)\.jsonl\.zst$/.exec(key);
    if (m) out[m[1]] = Math.max(out[m[1]] || 0, Number(m[2]));
  }
  return out;
}

describe('迁移后增量同步（两台设备，v2）', () => {
  test('A 追加 → B 一次轮询就拉到；反过来也一样；桶里全是密文', async () => {
    const K = deriveKeys(newMasterKey());
    await migrateToEncrypted(opts(K, path.join(tmp(), 'r.json')));
    setEncryptionRequired(true);
    const g = await gateEncryption(base, P, K);
    assert.equal(g.state, 'on');
    const A = device(g.creds!, 'A'); const B = device(g.creds!, 'B');
    const a = A.local('s'); const b = B.local('s');
    fs.writeFileSync(a.file, `${M('m1')}\n`);
    await pushSession(A.ctx, 's', a);
    fs.writeFileSync(b.file, `${M('m1')}\n`);
    await pushSession(B.ctx, 's', b);
    fs.appendFileSync(a.file, `${M('a2')}\n`);
    await pushSession(A.ctx, 's', a);
    const t0 = performance.now();
    const r = await pullSession(B.ctx, 's', b, await heads(g.creds!, 's'));   // 每分钟一次的那一轮
    const ms = performance.now() - t0;
    assert.equal(r.applied, 'append');
    assert.deepEqual(keysOf(b.file), ['m1', 'a2']);
    assert.ok(ms < 60_000);
    fs.appendFileSync(b.file, `${M('b3')}\n`);
    await pushSession(B.ctx, 's', b);
    await pullSession(A.ctx, 's', a, await heads(g.creds!, 's'));
    assert.deepEqual(keysOf(a.file), ['m1', 'a2', 'b3']);
    /* 桶里：v2 下全是密文名 + 密文内容，没有 v1 新对象 */
    assert.deepEqual(s3.keys(`${P}/v1/`), []);
    for (const k of s3.keys(`${P}/v2/`)) {
      if (k.endsWith('/kirolex-keycheck.json')) continue;
      assert.ok(!/sessions|log|snapshot/.test(k), k);
      assert.ok(looksEncrypted(s3.objs.get(k)!.body), k);
    }
  });

  test('条件写入冲突照常检测：拿旧 ETag 写指针 → 冲突', async () => {
    const K = deriveKeys(newMasterKey());
    await migrateToEncrypted(opts(K, path.join(tmp(), 'r.json')));
    const g = await gateEncryption(base, P, K);
    const A = device(g.creds!, 'A');
    const a = A.local('s');
    fs.writeFileSync(a.file, `${M('m1')}\n`);
    await pushSession(A.ctx, 's', a);
    const ptrKey = `${P}/v1/sessions/s/snapshot.json`;
    const cur = (await getObjectWithEtag(g.creds!, ptrKey))!;
    const bucket = encLogBucket(g.creds!);
    assert.equal(await bucket.put(ptrKey, cur.body, { type: 'application/json', cond: { ifMatch: cur.etag } }), 'ok');
    assert.equal(await bucket.put(ptrKey, cur.body, { type: 'application/json', cond: { ifMatch: cur.etag } }), 'conflict');
    /* 已有的 log 块：If-None-Match 抢写 → 冲突 */
    fs.appendFileSync(a.file, `${M('a2')}
`);
    await pushSession(A.ctx, 's', a);
    const [logKey] = (await listObjects(g.creds!, `${P}/v1/sessions/s/log/`)).map((o) => o.key);
    assert.ok(logKey);
    assert.equal(await bucket.put(logKey, Buffer.from('x'), { type: 'application/zstd', cond: { ifNoneMatch: '*' } }), 'conflict');
  });
});
