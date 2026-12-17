import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  putObject, getObject, getObjectIfExists, putObjectIf, putObjectMeta, getObjectMeta, getObjectWithEtag, deleteObject, deleteObjectIf,
  listObjects, listCommonPrefixes, listObjectVersions, listVersionedKeys, prefixDeletedAt, putKeycheck, getKeycheck, setEncryptionRequired,
  type S3Creds,
} from '../src/main/s3Client.ts';
import { deriveKeys, newMasterKey, decryptObject, decryptPath, buildKeycheck } from '../src/main/s3Crypto.ts';
import { FakeS3 } from './helpers/fakeS3.ts';

/*
 * s3Client 的加密层：调用方照旧用逻辑 key（p/v1/...），桶里只有 p/v2/<逐段密文> 和密文内容。
 */

const base: S3Creds = { accessKeyId: 'AKIA', secretAccessKey: 's', region: 'us-east-1', bucket: 'b' };
const K = deriveKeys(newMasterKey());
const crypt = { keys: K, logicalRoot: 'p/v1/', physicalRoot: 'p/v2/' };
const C: S3Creds = { ...base, crypt };

let s3: FakeS3;
beforeEach(async () => { s3 = await new FakeS3().start(); });
afterEach(() => { s3.stop(); mock.restoreAll(); setEncryptionRequired(false); });

describe('读写', () => {
  test('PUT：名字逐段加密在 v2/ 下、内容是 KLXE 密文、content-type 不泄漏；GET 回明文', async () => {
    const key = 'p/v1/sessions/s1/files/报告 (最终版).md';
    await putObject(C, key, Buffer.from('# 你好'), 'text/markdown');
    const [phys] = s3.keys();
    assert.ok(phys.startsWith('p/v2/'));
    assert.ok(!phys.includes('sessions') && !phys.includes('报告'));
    assert.equal(decryptPath(K, phys.slice('p/v2/'.length)), 'sessions/s1/files/报告 (最终版).md');
    const o = s3.objs.get(phys)!;
    assert.equal(o.body.subarray(0, 4).toString(), 'KLXE');
    assert.equal(o.type, 'application/octet-stream');
    assert.equal(decryptObject(K, 'sessions/s1/files/报告 (最终版).md', o.body).toString(), '# 你好');
    assert.equal((await getObject(C, key)).toString(), '# 你好');
    assert.equal(await getObjectIfExists(C, 'p/v1/sessions/s1/none'), null);
  });

  test('元数据值加密存、读回来解密', async () => {
    const key = 'p/v1/sessions/s1/snapshot/1.jsonl.zst';
    await putObjectMeta(C, key, Buffer.from('zzz'), 'application/zstd', { 'kl-encoding': 'zstd', 'kl-sha256': 'abc' });
    const o = s3.objs.get(s3.keys()[0])!;
    assert.ok(o.meta['x-amz-meta-kl-sha256'] && o.meta['x-amz-meta-kl-sha256'] !== 'abc');
    assert.ok(!Object.values(o.meta).includes('zstd'));
    const back = await getObjectMeta(C, key);
    assert.deepEqual(back!.meta, { 'kl-encoding': 'zstd', 'kl-sha256': 'abc' });
    assert.equal(back!.body.toString(), 'zzz');
  });

  test('条件写照常：If-None-Match 抢不到 → conflict；If-Match 旧 etag → conflict；删除 If-Match', async () => {
    const key = 'p/v1/schedules/leases/job1.json';
    assert.equal(await putObjectIf(C, key, Buffer.from('a'), 'application/json', { ifNoneMatch: '*' }), 'ok');
    assert.equal(await putObjectIf(C, key, Buffer.from('b'), 'application/json', { ifNoneMatch: '*' }), 'conflict');
    const cur = (await getObjectWithEtag(C, key))!;
    assert.equal(cur.body.toString(), 'a');
    assert.equal(await putObjectIf(C, key, Buffer.from('c'), 'application/json', { ifMatch: cur.etag }), 'ok');
    assert.equal(await putObjectIf(C, key, Buffer.from('d'), 'application/json', { ifMatch: cur.etag }), 'conflict');
    assert.equal(await deleteObjectIf(C, key, cur.etag), 'conflict');
    const now = (await getObjectWithEtag(C, key))!;
    assert.equal(now.body.toString(), 'c');
    assert.equal(await deleteObjectIf(C, key, now.etag), 'ok');
    assert.equal(s3.keys().length, 0);
  });

  test('别的钥匙写的 / 被换过的密文 / 明文：读的时候报错，不当明文用', async () => {
    const key = 'p/v1/catalog.json';
    await putObject(C, key, Buffer.from('{}'));
    const phys = s3.keys()[0];
    /* 把另一个对象的密文挪到这个名字下 */
    await putObject(C, 'p/v1/other.json', Buffer.from('{"x":1}'));
    const other = s3.keys().find((k) => k !== phys)!;
    s3.objs.set(phys, { ...s3.objs.get(other)! });
    await assert.rejects(getObject(C, key), /decryption failed/);
    s3.objs.set(phys, { ...s3.objs.get(other)!, body: Buffer.from('{"plain":"text that is long enough to look like data"}') });
    await assert.rejects(getObject(C, key), /bad magic/);
    const C2: S3Creds = { ...base, crypt: { ...crypt, keys: deriveKeys(newMasterKey()) } };
    await assert.rejects(getObject(C2, 'p/v1/other.json'), /404|NoSuchKey|failed/);   // 名字都对不上
  });

  test('逻辑根之外的 key 拒绝；加密后超过 1024 字节报错（带文件名）', async () => {
    await assert.rejects(putObject(C, 'p/other/x', Buffer.from('x')), /outside the encrypted root/);
    const long = `p/v1/sessions/s1/files/${'很长的名字'.repeat(60)}.txt`;
    await assert.rejects(putObject(C, long, Buffer.from('x')), (e: any) => /1024/.test(e.message) && e.message.includes(long));
    assert.equal(s3.keys().length, 0);
  });
});

describe('列表', () => {
  test('解密后按明文过滤 / 排序；大小是明文大小；start-after 按明文；半截前缀；翻页', async () => {
    s3.pageSize = 2;
    const rels = ['log/A/000002.jsonl.zst', 'log/A/000010.jsonl.zst', 'log/A/000001.jsonl.zst', 'log/B/000001.jsonl.zst', 'snapshot.json', 'record.json'];
    for (const r of rels) await putObject(C, `p/v1/sessions/s1/${r}`, Buffer.from(r));
    await putObject(C, 'p/v1/sessions/s2/record.json', Buffer.from('x'));
    const a = await listObjects(C, 'p/v1/sessions/s1/log/A/');
    assert.deepEqual(a.map((o) => o.key), ['000001', '000002', '000010'].map((n) => `p/v1/sessions/s1/log/A/${n}.jsonl.zst`));
    assert.equal(a[0].size, 'log/A/000001.jsonl.zst'.length);
    const after = await listObjects(C, 'p/v1/sessions/s1/log/A/', 'p/v1/sessions/s1/log/A/000002.jsonl.zst');
    assert.deepEqual(after.map((o) => o.key), ['p/v1/sessions/s1/log/A/000010.jsonl.zst']);
    const partial = await listObjects(C, 'p/v1/sessions/s1/re');
    assert.deepEqual(partial.map((o) => o.key), ['p/v1/sessions/s1/record.json']);
    const all = await listObjects(C, 'p/v1/');
    assert.equal(all.length, 7);
    assert.deepEqual(all.map((o) => o.key), [...all.map((o) => o.key)].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
    assert.deepEqual(await listCommonPrefixes(C, 'p/v1/sessions/'), ['p/v1/sessions/s1/', 'p/v1/sessions/s2/']);
    assert.deepEqual(await listCommonPrefixes(C, 'p/v1/sessions/s1/log/'), ['p/v1/sessions/s1/log/A/', 'p/v1/sessions/s1/log/B/']);
  });

  test('keycheck 是唯一明文名的对象，列表里看不见它', async () => {
    assert.equal(await putKeycheck(base, 'p/v2/', Buffer.from(JSON.stringify(buildKeycheck(K)))), 'ok');
    assert.equal(await putKeycheck(base, 'p/v2/', Buffer.from('x')), 'conflict');
    assert.ok(s3.objs.has('p/v2/kirolex-keycheck.json'));
    assert.ok(await getKeycheck(base, 'p/v2/'));
    await putObject(C, 'p/v1/catalog.json', Buffer.from('{}'));
    assert.deepEqual((await listObjects(C, 'p/v1/')).map((o) => o.key), ['p/v1/catalog.json']);
    assert.deepEqual(await listCommonPrefixes(C, 'p/v1/'), []);
  });

  test('版本列表 / 前缀删除时间 / 有版本的 key 也走密文名', async () => {
    await putObject(C, 'p/v1/trash/s1__1/record.json', Buffer.from('r'));
    await putObject(C, 'p/v1/trash/s1__1/record.json.bak', Buffer.from('r'));
    const v = await listObjectVersions(C, 'p/v1/trash/s1__1/record.json');
    assert.equal(v.length, 1);
    assert.deepEqual(await listVersionedKeys(C, 'p/v1/trash/'), ['p/v1/trash/s1__1/record.json', 'p/v1/trash/s1__1/record.json.bak']);
    assert.equal(await prefixDeletedAt(C, 'p/v1/trash/s1__1/'), 'live');
    assert.equal(await prefixDeletedAt(C, 'p/v1/trash/s2__1/'), null);
    await deleteObject(C, 'p/v1/trash/s1__1/record.json');
    assert.deepEqual(await listVersionedKeys(C, 'p/v1/trash/'), ['p/v1/trash/s1__1/record.json.bak']);
  });
});

describe('开了加密之后没有明文写', () => {
  test('setEncryptionRequired 打开后，没挂 crypt 的凭证 PUT 抛、什么都没写；读 / 删照常（迁移读 v1 用）', async () => {
    await putObject(base, 'p/v1/catalog.json', Buffer.from('{}'));
    setEncryptionRequired(true);
    await assert.rejects(putObject(base, 'p/v1/catalog.json', Buffer.from('{"new":1}')), /unencrypted/);
    await assert.rejects(putObjectIf(base, 'p/v1/x', Buffer.from('1'), 't', { ifNoneMatch: '*' }), /unencrypted/);
    await assert.rejects(putObjectMeta(base, 'p/v1/y', Buffer.from('1'), 't', {}), /unencrypted/);
    assert.equal((await getObject(base, 'p/v1/catalog.json')).toString(), '{}');
    await putObject(C, 'p/v1/catalog.json', Buffer.from('{"enc":1}'));
    await deleteObject(base, 'p/v1/catalog.json');
    assert.deepEqual(s3.keys('p/v1/'), []);
  });

  test('源码：PUT 只经 request（sealRequest → encryptObject）发出；直发的只有 keycheck', () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 's3Client.ts'), 'utf-8');
    /* 发请求的底层只有 send → requestOnce；send 只被 request 和 keycheck 两个函数调 */
    const sendCalls = [...src.matchAll(/\bsend\(creds, '([A-Z]+)'/g)].map((m) => m[1]);
    assert.deepEqual(sendCalls.sort(), ['GET', 'PUT'], '只有 getKeycheck / putKeycheck 直接 send');
    assert.equal([...src.matchAll(/await send\(creds, method/g)].length, 1, 'request 里那一处');
    assert.equal([...src.matchAll(/requestOnce\(creds/g)].length, 2, '只在 send 里（首发 + 重取凭证后重发）');
    const putKc = src.slice(src.indexOf('export async function putKeycheck'), src.indexOf('export async function putObject('));
    assert.match(putKc, /KEYCHECK_NAME/);
    /* request 一定先过 sealRequest；sealRequest 里 PUT 的 body 一定是 encryptObject 的结果 */
    const req = src.slice(src.indexOf('async function request('), src.indexOf('async function send('));
    assert.match(req, /const sealed = sealRequest\(/);
    assert.match(req, /sealed\.payload/);
    const seal = src.slice(src.indexOf('function sealRequest('), src.indexOf('function openResponse('));
    assert.match(seal, /payload: encryptObject\(c\.keys, rest, payload\)/);
    assert.match(seal, /method === 'PUT' && encryptionRequired\) throw/);
    /* 所有导出的写函数都经 request */
    for (const fn of ['putObject', 'putObjectIf', 'putObjectIfEtag', 'putObjectMeta']) {
      const start = src.indexOf(`export async function ${fn}(`);
      const body = src.slice(start, src.indexOf('\n}\n', start));
      assert.match(body, /await request\(creds, 'PUT'/, fn);
      assert.doesNotMatch(body, /\bsend\(|requestOnce\(/, fn);
    }
  });
});
