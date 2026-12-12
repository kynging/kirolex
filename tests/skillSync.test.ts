/**
 * KiroLex 自己的 skill 目录 `~/.kirolex/skills/` 随 S3 同步（`src/main/skillSync.ts`）。
 * 两台设备 = 两个临时 home + 同一个内存假桶。
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  syncSkills, validSkillName, skillSyncableRel, parseSkillManifest, listKirolexSkills, deleteLocalSkill,
  sourceBrowseUrl, skillReportLine, SKILL_FILE_MAX, SKILL_MANIFEST,
} from '../src/main/skillSync.ts';
import { listCloudTrash, restoreFromCloudTrash, deletionsFromTrashNames, runCloudCleanup, DAY_MS, type BucketOps } from '../src/main/cloudTrash.ts';

const tmps: string[] = [];
afterEach(() => { while (tmps.length) fs.rmSync(tmps.pop()!, { recursive: true, force: true }); });

function home(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-skill-'));
  tmps.push(d);
  return d;
}

function fakeBucket() {
  const data = new Map<string, Buffer>();
  /* 服务器修改时间：写入那一刻的测试时钟（`clock`，和 syncSkills 的 now 同一条时间线） */
  const stamps = new Map<string, number>();
  const rawSet = data.set.bind(data);
  data.set = (k: string, v: Buffer) => { stamps.set(k, clock); return rawSet(k, v); };
  const etag = (b: Buffer) => `"${crypto.createHash('md5').update(b).digest('hex')}"`;
  const b: BucketOps & { data: Map<string, Buffer> } = {
    data,
    async list(prefix) { return [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, size: data.get(key)!.length, etag: etag(data.get(key)!), lastModified: new Date(stamps.get(key) || 0).toISOString() })); },
    async get(key) { return data.has(key) ? Buffer.from(data.get(key)!) : null; },
    async put(key, body) { data.set(key, Buffer.from(body)); },
    async del(key) { data.delete(key); },
    async getWithEtag(key) { return data.has(key) ? { body: Buffer.from(data.get(key)!), etag: etag(data.get(key)!) } : null; },
    async putIf(key, body, _t, cond) {
      const cur = data.get(key);
      if ('ifMatch' in cond ? !cur || etag(cur) !== cond.ifMatch : !!cur) return 'conflict';
      data.set(key, Buffer.from(body));
      return 'ok';
    },
    async delIf(key, e) { const cur = data.get(key); if (!cur || etag(cur) !== e) return 'conflict'; data.delete(key); return 'ok'; },
    async delVersion() { /* 不用 */ },
    async listVersions() { return []; },
    async listVersionKeys(p) { return [...data.keys()].filter((k) => k.startsWith(p)); },
  };
  return b;
}

function writeSkill(h: string, name: string, files: Record<string, string | Buffer>) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(h, 'skills', name, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
}
const read = (h: string, name: string, rel: string) => fs.readFileSync(path.join(h, 'skills', name, ...rel.split('/')), 'utf-8');
const manifest = JSON.stringify({ schemaVersion: 1, name: 'waf', source: 'https://github.com/chenghit/aws-waf-rules-reviewer', commit: '48625c3', entry: 'AGENTS.md', description: 'WAF review' });

let clock = Date.now();
const sync = (h: string, bucket: BucketOps, machine: string) => syncSkills({ bucket, prefix: 'kl', home: h, now: (clock += 1000), machine });
const trashNames = (h: string) => { try { return fs.readdirSync(path.join(h, 'trash')); } catch { return []; } };
/** 本机 trash 里有没有这个 skill（`trash/skill-<时间>/<名>`），而且这个名字不会被当成会话的删除记录 */
const trashedSkill = (h: string, name: string) => {
  const names = trashNames(h);
  assert.deepEqual(deletionsFromTrashNames(names), {});
  return names.some((n) => n.startsWith('skill-') && fs.existsSync(path.join(h, 'trash', n, name, 'AGENTS.md')));
};

describe('skillSync', () => {
  test('① A 新增 skill → B 下一轮拉到，文件逐字一致（含 .kirolex-skill.json）', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { [SKILL_MANIFEST]: manifest, 'AGENTS.md': '# 入口\n', 'rules/a.md': 'x'.repeat(1000) });
    const ra = await sync(A, bucket, 'A');
    assert.equal(ra.uploaded, 3);
    assert.ok(bucket.data.has('kl/v1/skills/waf/.kirolex-skill.json'));
    const rb = await sync(B, bucket, 'B');
    assert.equal(rb.pulled, 3);
    for (const rel of [SKILL_MANIFEST, 'AGENTS.md', 'rules/a.md']) assert.equal(read(B, 'waf', rel), read(A, 'waf', rel));
    const [item] = listKirolexSkills(B);
    assert.equal(item.status, 'synced');
    assert.equal(item.manifest.state, 'ok');
    /* B 改了一个文件 → A 下一轮拉到，A 的旧文件进本机 trash */
    fs.writeFileSync(path.join(B, 'skills', 'waf', 'AGENTS.md'), '# 改过\n');
    assert.equal(listKirolexSkills(B)[0].status, 'pending');
    assert.equal((await sync(B, bucket, 'B')).uploaded, 1);
    assert.equal((await sync(A, bucket, 'A')).pulled, 1);
    assert.equal(read(A, 'waf', 'AGENTS.md'), '# 改过\n');
    assert.ok(trashNames(A).some((n) => n.startsWith('skills-sync-')));
    assert.match(skillReportLine(ra), /^skills 传了 3 个文件，拉了 0 个，冲突 0 个，删除 0 个/);
  });

  test('② 两边都改同一个文件 → 冲突副本，两边原文件都不变', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'base' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    fs.writeFileSync(path.join(A, 'skills', 'waf', 'AGENTS.md'), 'from A');
    fs.writeFileSync(path.join(B, 'skills', 'waf', 'AGENTS.md'), 'from B');
    await sync(A, bucket, 'A');
    const rb = await sync(B, bucket, 'B');
    assert.equal(rb.conflicts.length, 1);
    assert.equal(read(B, 'waf', 'AGENTS.md'), 'from B');
    assert.equal(bucket.data.get('kl/v1/skills/waf/AGENTS.md')!.toString(), 'from A');
    assert.equal(fs.readFileSync(rb.conflicts[0].copy, 'utf-8'), 'from A');
    assert.ok(rb.conflicts[0].copy.includes(path.join('skills', '.conflicts')));
    assert.ok(rb.conflicts[0].copy.endsWith(path.join('waf', 'AGENTS.md')));
    /* 冲突副本不上传 */
    assert.ok(![...bucket.data.keys()].some((k) => k.includes('.conflicts')));
    const [item] = listKirolexSkills(B);
    assert.equal(item.status, 'conflict');
    assert.equal(item.conflictCopies.length, 1);
    /* 下一轮不重复报、也不覆盖 */
    const again = await sync(B, bucket, 'B');
    assert.equal(again.conflicts.length, 0);
    assert.equal(read(B, 'waf', 'AGENTS.md'), 'from B');
    /* 删掉冲突副本也还是冲突（两边内容仍不同）；本机再改一次 → 本机这份传上去 */
    fs.rmSync(path.join(B, 'skills', '.conflicts'), { recursive: true });
    assert.equal(listKirolexSkills(B)[0].status, 'conflict');
    fs.writeFileSync(path.join(B, 'skills', 'waf', 'AGENTS.md'), 'merged');
    assert.equal((await sync(B, bucket, 'B')).uploaded, 1);
    assert.equal(listKirolexSkills(B)[0].status, 'synced');
    /* 第一次同步、两边内容不同 → 同样是冲突 */
    const C = home();
    writeSkill(C, 'waf', { 'AGENTS.md': 'from C' });
    const rc = await sync(C, bucket, 'C');
    assert.equal(rc.conflicts.length, 1);
    assert.equal(read(C, 'waf', 'AGENTS.md'), 'from C');
  });

  test('③ A 删除 → tombstone、云端进回收站、B 下一轮移进本机 trash；B 拿到 tombstone 前不传回来', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { [SKILL_MANIFEST]: manifest, 'AGENTS.md': 'hi' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    assert.ok(!fs.existsSync(path.join(A, 'skills', 'waf')));
    assert.ok(trashedSkill(A, 'waf'));
    const ra = await sync(A, bucket, 'A');
    assert.deepEqual(ra.deletedRemote, ['waf']);
    assert.ok(bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
    const trash = await listCloudTrash(bucket, 'kl', clock, 365);
    assert.equal(trash.length, 1);
    assert.equal(trash[0].meta?.kind, 'skill');
    assert.ok(trash[0].keys.some((k) => k.endsWith('/skills/waf/AGENTS.md')));
    /* 删掉的 skill 在云端回收站里不能当成会话恢复 */
    await assert.rejects(restoreFromCloudTrash(bucket, 'kl', trash[0].dir, clock, () => {}), /skill/);
    /* A 下一轮不会把它拉回来 */
    assert.equal((await sync(A, bucket, 'A')).pulled, 0);
    assert.ok(!fs.existsSync(path.join(A, 'skills', 'waf')));

    /* B 还没同步到删除记录：本机那份没改过 → 移进本机 trash，不上传 */
    const rb = await sync(B, bucket, 'B');
    assert.deepEqual(rb.deletedLocal, ['waf']);
    assert.equal(rb.uploaded, 0);
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'waf')));
    assert.ok(trashedSkill(B, 'waf'));
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
    /* 再一轮也不会回来 */
    await sync(B, bucket, 'B');
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'waf')));
  });

  test('③b 用户直接删目录也算删除；删之后又改过的那台按最后一次修改生效', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'hi' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    fs.rmSync(path.join(A, 'skills', 'waf'), { recursive: true });
    const ra = await sync(A, bucket, 'A');
    assert.deepEqual(ra.deletedRemote, ['waf']);
    /* B 在删除之后改了它（修改时间晚于删除时间）→ 撤掉删除记录、照常传 */
    const f = path.join(B, 'skills', 'waf', 'AGENTS.md');
    fs.writeFileSync(f, 'B 后来改的');
    const later = new Date(clock + 60_000);
    fs.utimesSync(f, later, later);
    const rb = await sync(B, bucket, 'B');
    assert.deepEqual(rb.revived, ['waf']);
    assert.equal(rb.uploaded, 1);
    assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    await sync(A, bucket, 'A');
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'B 后来改的');
  });

  test('③c 删除记录在列桶之后才出现：这一轮不上传', async () => {
    const bucket = fakeBucket();
    const B = home();
    writeSkill(B, 'waf', { 'AGENTS.md': 'new' });
    /* 列删除记录那一下还没看到（别的电脑紧接着才写），上传之前再看一眼时有了 → 不传 */
    const orig = bucket.list.bind(bucket);
    bucket.list = async (p: string) => (p.endsWith('.tombstones/') ? [] : orig(p));
    bucket.data.set('kl/v1/skills/.tombstones/waf.json', Buffer.from('{"deletedAt":1}'));
    const r = await sync(B, bucket, 'B');
    assert.equal(r.uploaded, 0);
    assert.deepEqual(r.raced, ['waf']);
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
  });

  test('③d A 的删除正好落在 B 上传两个文件之间：B 不把删掉的传回来，也不传后面的', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1', 'b.md': 'v1' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    /* B 改了两个文件（改在 A 删除之前） */
    for (const rel of ['AGENTS.md', 'b.md']) {
      const p = path.join(B, 'skills', 'waf', rel);
      fs.writeFileSync(p, 'B 改的');
      const past = new Date(Date.now() - 3600_000);
      fs.utimesSync(p, past, past);
    }
    /* B 传完第一个文件的那一刻，A 删掉它并同步完（写记录 + 移进云端回收站） */
    const realPutIf = bucket.putIf.bind(bucket);
    let fired = false;
    let bPuts = 0;
    bucket.putIf = async (key, body, type, cond) => {
      const r = await realPutIf(key, body, type, cond);
      if (key.startsWith('kl/v1/skills/waf/')) bPuts += 1;
      if (!fired && key.startsWith('kl/v1/skills/waf/')) {
        fired = true;
        deleteLocalSkill(A, 'waf', (clock += 1000));
        assert.deepEqual((await sync(A, bucket, 'A')).deletedRemote, ['waf']);
      }
      return r;
    };
    const rb = await sync(B, bucket, 'B');
    assert.equal(bPuts, 1, '第二个文件不传');
    assert.deepEqual(rb.raced, ['waf']);
    assert.ok(bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.deepEqual([...bucket.data.keys()].filter((k) => k.startsWith('kl/v1/skills/waf/')), [], '原位置一个都不剩');
    /* B 刚传的那个进了云端回收站（不是丢了） */
    const trash = await listCloudTrash(bucket, 'kl', clock, 365);
    assert.ok(trash.some((t) => t.keys.some((k) => k.endsWith('/skills/waf/AGENTS.md') || k.endsWith('/skills/waf/b.md'))));
    /* 下一轮：B 的修改早于删除 → 删除生效，本机那份进 trash，桶里还是空的 */
    bucket.putIf = realPutIf;
    const again = await sync(B, bucket, 'B');
    assert.deepEqual(again.deletedLocal, ['waf']);
    assert.equal(again.uploaded, 0);
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'waf')));
    assert.deepEqual([...bucket.data.keys()].filter((k) => k.startsWith('kl/v1/skills/waf/')), []);
  });

  test('④b 桶里有单个文件超过 5 MB：整个 skill 不拉，有原因', async () => {
    const bucket = fakeBucket();
    bucket.data.set('kl/v1/skills/big/SKILL.md', Buffer.from('s'));
    bucket.data.set('kl/v1/skills/big/blob.bin', Buffer.alloc(SKILL_FILE_MAX + 1));
    const B = home();
    const r = await sync(B, bucket, 'B');
    assert.equal(r.pulled, 0);
    assert.equal(r.tooBig.length, 1);
    assert.match(r.tooBig[0].reason, /桶里的 blob.bin.*单文件上限/);
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'big')));
  });

  test('④c 本机和桶里各自不到 50 MB、合起来超过：整个 skill 不传不拉，列表里有原因', async () => {
    const bucket = fakeBucket();
    const four = Buffer.alloc(4 * 1024 * 1024);
    for (let i = 0; i < 7; i++) bucket.data.set(`kl/v1/skills/mix/r${i}.bin`, four);
    const B = home();
    const local: Record<string, Buffer> = {};
    for (let i = 0; i < 7; i++) local[`l${i}.bin`] = four;
    writeSkill(B, 'mix', local);
    const r = await sync(B, bucket, 'B');
    assert.equal(r.uploaded, 0);
    assert.equal(r.pulled, 0);
    assert.match(r.tooBig[0].reason, /合起来.*上限/);
    assert.ok(![...bucket.data.keys()].some((k) => k.includes('/mix/l')));
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'mix', 'r0.bin')));
    const item = listKirolexSkills(B).find((s) => s.name === 'mix')!;
    assert.equal(item.status, 'too-big');
    assert.match(item.reason!, /合起来/);
  });

  test('③e 离线删除早于别的电脑后来的修改：不删，保留桶里那份并拉回本机，不写删除记录', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    /* A 离线时删了它 */
    deleteLocalSkill(A, 'waf', (clock += 1000));
    /* 之后 B 改了并传上去（服务器时间晚于 A 的删除） */
    fs.writeFileSync(path.join(B, 'skills', 'waf', 'AGENTS.md'), 'B 后来改的');
    assert.equal((await sync(B, bucket, 'B')).uploaded, 1);
    /* A 上线同步：B 的修改更晚 → 最后一次修改生效 */
    const ra = await sync(A, bucket, 'A');
    assert.deepEqual(ra.keptRemote, ['waf']);
    assert.deepEqual(ra.deletedRemote, []);
    assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.equal(bucket.data.get('kl/v1/skills/waf/AGENTS.md')!.toString(), 'B 后来改的');
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'B 后来改的');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8')), {}, '这条删除作废了');
    /* 再一轮也不会删 */
    await sync(A, bucket, 'A');
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'B 后来改的');
    assert.ok(bucket.data.has('kl/v1/skills/waf/AGENTS.md'));
  });

  test('③f 本机较新的删除遇到桶里旧的删除记录：更新记录的时间（条件写）', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    /* 桶里已有一条更早的删除记录（比如别的电脑很久以前删过、记录还在） */
    bucket.data.set('kl/v1/skills/.tombstones/waf.json', Buffer.from(JSON.stringify({ schemaVersion: 1, name: 'waf', deletedAt: 5, by: 'C' })));
    const at = (clock += 1000);
    deleteLocalSkill(A, 'waf', at);
    const ra = await sync(A, bucket, 'A');
    assert.deepEqual(ra.deletedRemote, ['waf']);
    const tomb = JSON.parse(bucket.data.get('kl/v1/skills/.tombstones/waf.json')!.toString());
    assert.equal(tomb.deletedAt, at);
    assert.equal(tomb.by, 'A');
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
    /* 桶里的记录比本机删除还新 → 不动它 */
    const B = home();
    writeSkill(B, 'x', { 'SKILL.md': 's' });
    await sync(B, bucket, 'B');
    bucket.data.set('kl/v1/skills/.tombstones/x.json', Buffer.from(JSON.stringify({ schemaVersion: 1, name: 'x', deletedAt: clock + 10 ** 9, by: 'C' })));
    deleteLocalSkill(B, 'x', (clock += 1000));
    await sync(B, bucket, 'B');
    assert.equal(JSON.parse(bucket.data.get('kl/v1/skills/.tombstones/x.json')!.toString()).by, 'C');
  });

  test('③g 写删除记录时条件写冲突（别的电脑同时撤掉记录、传了更新的）→ 重新裁决：保留桶里那份', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    bucket.data.set('kl/v1/skills/.tombstones/waf.json', Buffer.from(JSON.stringify({ schemaVersion: 1, name: 'waf', deletedAt: 5, by: 'C' })));
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const realPutIf = bucket.putIf.bind(bucket);
    let tries = 0;
    bucket.putIf = async (key, body, type, cond) => {
      if (key.endsWith('.tombstones/waf.json') && tries++ === 0) {
        /* A 读完记录、写之前：C 撤掉了记录，并传了一份更新的（服务器时间晚于 A 的删除） */
        bucket.data.delete(key);
        clock += 1000;
        bucket.data.set('kl/v1/skills/waf/AGENTS.md', Buffer.from('C 的新版'));
      }
      return realPutIf(key, body, type, cond);
    };
    const ra = await sync(A, bucket, 'A');
    assert.equal(tries, 1, '第一次条件写失败之后重新裁决，不再写');
    assert.deepEqual(ra.keptRemote, ['waf']);
    assert.deepEqual(ra.deletedRemote, []);
    assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'C 的新版');
  });

  test('③h 桶里有删除记录、但之后又有人改过：最后一次修改生效，撤掉记录照常同步', async () => {
    const bucket = fakeBucket();
    bucket.data.set('kl/v1/skills/.tombstones/waf.json', Buffer.from(JSON.stringify({ schemaVersion: 1, name: 'waf', deletedAt: 5, by: 'C' })));
    clock += 1000;
    bucket.data.set('kl/v1/skills/waf/AGENTS.md', Buffer.from('新的'));
    const B = home();
    const r = await sync(B, bucket, 'B');
    assert.deepEqual(r.keptRemote, ['waf']);
    assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.equal(read(B, 'waf', 'AGENTS.md'), '新的');
  });

  test('③i 本机准备按「删后又改过」撤销删除记录时，别的电脑写了更新的删除：不撤、删除生效、不重新上传', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    const t1 = (clock += 1000);
    deleteLocalSkill(A, 'waf', t1);
    await sync(A, bucket, 'A');
    /* B 在 A 删除之后改了（本机修改时间晚于 A 的删除，但早于 C 后来的删除） */
    const p = path.join(B, 'skills', 'waf', 'AGENTS.md');
    fs.writeFileSync(p, 'B 改的');
    fs.utimesSync(p, new Date(t1 + 500), new Date(t1 + 500));
    /* B 读完删除记录、条件删之前：C 写了一条更新的删除记录 */
    const tk = 'kl/v1/skills/.tombstones/waf.json';
    const realDelIf = bucket.delIf.bind(bucket);
    let hooked = 0;
    bucket.delIf = async (key, e) => {
      if (key === tk && hooked++ === 0) bucket.data.set(tk, Buffer.from(JSON.stringify({ schemaVersion: 1, name: 'waf', deletedAt: t1 + 1000, by: 'C' })));
      return realDelIf(key, e);
    };
    const rb = await sync(B, bucket, 'B');
    assert.equal(hooked >= 1, true);
    assert.deepEqual(rb.revived, []);
    assert.deepEqual(rb.deletedLocal, ['waf']);
    assert.equal(rb.uploaded, 0);
    const tomb = JSON.parse(bucket.data.get(tk)!.toString());
    assert.equal(tomb.by, 'C', 'C 那条更新的删除记录还在');
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')), '没有重新上传');
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'waf')));
  });

  test('③j 删除裁决完、搬进云端回收站之前桶里来了新版本：保留新版本（不按新 ETag 删），重新裁决后拉回本机', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const fk = 'kl/v1/skills/waf/AGENTS.md';
    const realGet = bucket.getWithEtag.bind(bucket);
    let hooked = false;
    bucket.getWithEtag = async (key) => {
      if (key === fk && !hooked) {
        /* 搬的时候第一次读这个文件之前：C 撤掉删除记录、传了新版本（服务器时间晚于 A 的删除） */
        hooked = true;
        bucket.data.delete('kl/v1/skills/.tombstones/waf.json');
        clock += 1000;
        bucket.data.set(fk, Buffer.from('C 的新版'));
      }
      return realGet(key);
    };
    const ra = await sync(A, bucket, 'A');
    assert.ok(hooked);
    assert.deepEqual(ra.deletedRemote, []);
    assert.deepEqual(ra.keptRemote, ['waf']);
    assert.equal(bucket.data.get(fk)?.toString(), 'C 的新版', '新版本留在原位置');
    assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'C 的新版');
    assert.ok(!(await listCloudTrash(bucket, 'kl', clock, 365)).some((i) => i.keys.some((k) => k.includes('/skills/waf/'))), '回收站里没有半截的副本');
  });

  test('③k 复制进回收站之后、删原件之前删除记录被撤掉并传了新版：原件不删、回收站副本撤掉，重新裁决', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const realPut = bucket.put.bind(bucket);
    let hooked = false;
    bucket.put = async (key, body, type) => {
      await realPut(key, body, type);
      if (!hooked && key.endsWith('/.kirolex-trash.json')) {
        hooked = true;
        bucket.data.delete('kl/v1/skills/.tombstones/waf.json');
        clock += 1000;
        bucket.data.set('kl/v1/skills/waf/AGENTS.md', Buffer.from('C 的新版'));
      }
    };
    const ra = await sync(A, bucket, 'A');
    assert.ok(hooked);
    assert.deepEqual(ra.keptRemote, ['waf']);
    assert.equal(bucket.data.get('kl/v1/skills/waf/AGENTS.md')?.toString(), 'C 的新版');
    assert.ok(![...bucket.data.keys()].some((k) => k.includes('/trash/')), '回收站副本撤掉了');
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'C 的新版');
  });

  test('③l 逐个删原件时中途条件冲突（别的电脑传了 b.md 新版）：整次移动撤回，已删的 AGENTS.md 补回，skill 不缺文件', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
    await sync(A, bucket, 'A');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const bk = 'kl/v1/skills/waf/b.md';
    const realDelIf = bucket.delIf.bind(bucket);
    const order: string[] = [];
    let hooked = false;
    bucket.delIf = async (key, e) => {
      if (key.startsWith('kl/v1/skills/waf/')) order.push(key);
      if (key === bk && !hooked) {
        /* AGENTS.md 已经删掉、删 b.md 之前：C 传了 b.md 新版（服务器时间晚于 A 的删除） */
        hooked = true;
        clock += 1000;
        bucket.data.set(bk, Buffer.from('C 的 b 新版'));
      }
      return realDelIf(key, e);
    };
    const ra = await sync(A, bucket, 'A');
    assert.ok(hooked);
    assert.deepEqual(order.slice(0, 2), ['kl/v1/skills/waf/AGENTS.md', bk], 'AGENTS.md 先删、b.md 删的时候冲突');
    assert.deepEqual(ra.deletedRemote, []);
    assert.deepEqual(ra.keptRemote, ['waf']);
    /* 桶里：AGENTS.md 补回来了，b.md 是 C 的新版，删除记录撤掉了，回收站里没有副本 */
    assert.equal(bucket.data.get('kl/v1/skills/waf/AGENTS.md')?.toString(), '入口 v1');
    assert.equal(bucket.data.get(bk)?.toString(), 'C 的 b 新版');
    assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    assert.ok(![...bucket.data.keys()].some((k) => k.includes('/trash/')));
    /* 本机拉回完整的一份 */
    assert.equal(read(A, 'waf', 'AGENTS.md'), '入口 v1');
    assert.equal(read(A, 'waf', 'b.md'), 'C 的 b 新版');
    /* 另一台新电脑也拿到完整的一份 */
    const B = home();
    await sync(B, bucket, 'B');
    assert.equal(read(B, 'waf', 'AGENTS.md'), '入口 v1');
    assert.equal(read(B, 'waf', 'b.md'), 'C 的 b 新版');
  });

  test('③m 撤回时原位置已被别的电脑重新建了：保留它的新版，不用旧内容盖', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
    await sync(A, bucket, 'A');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const ak = 'kl/v1/skills/waf/AGENTS.md';
    const bk = 'kl/v1/skills/waf/b.md';
    const realDelIf = bucket.delIf.bind(bucket);
    let hooked = false;
    bucket.delIf = async (key, e) => {
      if (key === bk && !hooked) {
        hooked = true;
        clock += 1000;
        bucket.data.set(bk, Buffer.from('C 的 b 新版'));
        bucket.data.set(ak, Buffer.from('C 的入口新版'));   // AGENTS.md 刚被删掉，C 又建了一份
      }
      return realDelIf(key, e);
    };
    await sync(A, bucket, 'A');
    assert.equal(bucket.data.get(ak)?.toString(), 'C 的入口新版');
    assert.equal(bucket.data.get(bk)?.toString(), 'C 的 b 新版');
    assert.equal(read(A, 'waf', 'AGENTS.md'), 'C 的入口新版');
  });

  test('③n 撤回时补回已删文件失败（网络）：记录留在云端回收站，补齐前谁都不拉半截，到期清理不删它，网络好了下一轮补齐', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
    writeSkill(A, 'old', { 'SKILL.md': 'old' });
    await sync(A, bucket, 'A');
    /* 对照：old 正常删掉、移动做完 —— 到期清理应该清它 */
    deleteLocalSkill(A, 'old', (clock += 1000));
    assert.deepEqual((await sync(A, bucket, 'A')).deletedRemote, ['old']);

    deleteLocalSkill(A, 'waf', (clock += 1000));
    const ak = 'kl/v1/skills/waf/AGENTS.md';
    const bk = 'kl/v1/skills/waf/b.md';
    const realDelIf = bucket.delIf.bind(bucket);
    const realPutIf = bucket.putIf.bind(bucket);
    let hooked = false;
    let offline = true;
    bucket.delIf = async (key, e) => {
      if (key === bk && !hooked) { hooked = true; clock += 1000; bucket.data.set(bk, Buffer.from('C 的 b 新版')); }
      return realDelIf(key, e);
    };
    /* 往 AGENTS.md 原位置补回的那一下：网络断了 */
    bucket.putIf = async (key, body, type, cond) => {
      if (offline && key === ak) throw new Error('ECONNRESET');
      return realPutIf(key, body, type, cond);
    };
    const ra = await sync(A, bucket, 'A');
    assert.ok(hooked);
    assert.ok(ra.raced.includes('waf'));
    assert.deepEqual(ra.keptRemote, [], '撤回没做完，不算恢复完成');
    assert.ok(!bucket.data.has(ak), 'AGENTS.md 这时只在回收站里');
    const pending = (await listCloudTrash(bucket, 'kl', clock, 365)).find((i) => i.meta?.skillMove?.name === 'waf')!;
    assert.ok(pending, '回收站里有这次移动的记录');
    assert.equal(pending.undoPending, true);
    assert.ok(pending.keys.some((k) => k.endsWith('/skills/waf/AGENTS.md')));
    assert.ok(!fs.existsSync(path.join(A, 'skills', 'waf')), 'A 不拉半截的');

    /* 网络还没好：新电脑 B 也补不回去 → 不拉半截的，也不撤删除记录 */
    const B = home();
    const rb0 = await sync(B, bucket, 'B');
    assert.ok(rb0.raced.includes('waf'));
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'waf')), 'B 不拉缺入口的 skill');
    assert.ok(bucket.data.has('kl/v1/skills/.tombstones/waf.json'));

    /* 到期清理（一年以后、保留 30 天）：唯一副本不清；对照的 old 照常清掉 */
    bucket.data.set('kl/v1/catalog.json', Buffer.from(JSON.stringify({ version: 1, entries: [] })));
    await runCloudCleanup(bucket, { prefix: 'kl', now: clock + 400 * DAY_MS, settings: { enabled: true, activeDays: 90, trashDays: 30 }, thisMachine: 'X', log: () => {} });
    const left = await listCloudTrash(bucket, 'kl', clock, 365);
    assert.ok(left.some((i) => i.meta?.skillMove?.name === 'waf' && i.keys.some((k) => k.endsWith('/skills/waf/AGENTS.md'))), '没撤回完的那份没被清掉');
    assert.ok(!left.some((i) => i.meta?.skillMove?.name === 'old'), '对照：做完了的照常到期清掉');

    /* 网络好了：B 下一轮先把撤回做完（AGENTS.md 补回），再按最后一次修改生效拿到完整的一份 */
    offline = false;
    const rb = await sync(B, bucket, 'B');
    assert.deepEqual(rb.keptRemote, ['waf']);
    assert.equal(bucket.data.get(ak)?.toString(), '入口 v1');
    assert.equal(bucket.data.get(bk)?.toString(), 'C 的 b 新版');
    assert.equal(read(B, 'waf', 'AGENTS.md'), '入口 v1');
    assert.equal(read(B, 'waf', 'b.md'), 'C 的 b 新版');
    assert.ok(!(await listCloudTrash(bucket, 'kl', clock, 365)).some((i) => i.meta?.skillMove?.name === 'waf'), '撤回做完，回收站那份撤掉了');
    /* A 下一轮：它那条删除作废，拉回完整的一份 */
    const ra2 = await sync(A, bucket, 'A');
    assert.deepEqual(ra2.keptRemote, ['waf']);
    assert.equal(read(A, 'waf', 'AGENTS.md'), '入口 v1');
    assert.equal(read(A, 'waf', 'b.md'), 'C 的 b 新版');
  });

  test('③o 删原件到一半网络断了、连撤回都写不进去：移动记录留着，网络好了下一轮（换一台电脑也行）接着做完', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const bk = 'kl/v1/skills/waf/b.md';
    const real = { delIf: bucket.delIf.bind(bucket), put: bucket.put.bind(bucket), putIf: bucket.putIf.bind(bucket), del: bucket.del.bind(bucket) };
    let offline = false;
    const down = () => { if (offline) throw new Error('ENETUNREACH'); };
    bucket.delIf = async (key, e) => { if (key === bk) offline = true; down(); return real.delIf(key, e); };
    bucket.put = async (key, body, type) => { down(); return real.put(key, body, type); };
    bucket.putIf = async (key, body, type, cond) => { down(); return real.putIf(key, body, type, cond); };
    bucket.del = async (key) => { down(); return real.del(key); };
    const ra = await sync(A, bucket, 'A');
    assert.ok(ra.raced.includes('waf'));
    assert.ok(!bucket.data.has('kl/v1/skills/waf/AGENTS.md'));
    assert.ok(bucket.data.has(bk));
    const rec = (await listCloudTrash(bucket, 'kl', clock, 365)).find((i) => i.meta?.skillMove?.name === 'waf')!;
    assert.equal(rec.moving, true, '删原件之前就记下了这次移动');

    /* 网络好了，B 同步：删除还成立、b.md 没变 → 接着做完（b.md 也进回收站），B 本机那份进 trash */
    offline = false;
    bucket.delIf = real.delIf;
    const rb = await sync(B, bucket, 'B');
    assert.deepEqual(rb.deletedLocal, ['waf']);
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
    const done = (await listCloudTrash(bucket, 'kl', clock, 365)).find((i) => i.meta?.skillMove?.name === 'waf')!;
    assert.equal(done.moving, false);
    assert.ok(done.keys.some((k) => k.endsWith('/skills/waf/AGENTS.md')) && done.keys.some((k) => k.endsWith('/skills/waf/b.md')));
    /* A 下一轮：删除落定 */
    const ra2 = await sync(A, bucket, 'A');
    assert.deepEqual(ra2.deletedRemote, ['waf']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8')), {});
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
  });

  for (const failure of ['写删除记录失败', '整轮连不上桶'] as const) {
    test(`③p 直接删目录 → 第一次同步${failure} → 别的电脑传了更新 → 重试沿用第一次发现的删除时间：保留云端、拉回本机`, async () => {
      const bucket = fakeBucket();
      const A = home(); const B = home();
      writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
      await sync(A, bucket, 'A');
      await sync(B, bucket, 'B');
      fs.rmSync(path.join(A, 'skills', 'waf'), { recursive: true });
      /* A 第一次发现删除的这一轮碰桶失败 */
      const real = { putIf: bucket.putIf.bind(bucket), list: bucket.list.bind(bucket) };
      if (failure === '写删除记录失败') {
        bucket.putIf = async (key, body, type, cond) => { if (key.includes('.tombstones/')) throw new Error('ECONNRESET'); return real.putIf(key, body, type, cond); };
        const r1 = await sync(A, bucket, 'A');
        assert.equal(r1.errors.length, 1);
      } else {
        bucket.list = async () => { throw new Error('ENOTFOUND'); };
        await assert.rejects(sync(A, bucket, 'A'));
      }
      const t1 = clock;
      const saved = JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8'));
      assert.equal(saved.waf, t1, '第一次发现删除的时间已经存下来了');
      assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
      bucket.putIf = real.putIf; bucket.list = real.list;
      /* 之后 B 改了、传上去（服务器时间晚于 A 第一次发现删除） */
      fs.writeFileSync(path.join(B, 'skills', 'waf', 'AGENTS.md'), 'B 后来改的');
      assert.equal((await sync(B, bucket, 'B')).uploaded, 1);
      /* A 重试（时间更晚了）：仍按 T1 裁决 → B 的更新赢 */
      const r2 = await sync(A, bucket, 'A');
      assert.deepEqual(r2.keptRemote, ['waf']);
      assert.deepEqual(r2.deletedRemote, []);
      assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
      assert.equal(bucket.data.get('kl/v1/skills/waf/AGENTS.md')?.toString(), 'B 后来改的');
      assert.equal(read(A, 'waf', 'AGENTS.md'), 'B 后来改的');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8')), {});
    });
  }

  for (const failAt of ['AGENTS.md', 'b.md'] as const) {
    test(`③r 删除作废、拉回云端新版时下载失败（坏在 ${failAt}）→ 重试不会把新版当成又删了一次：接着拉完，云端新版不动`, async () => {
      const bucket = fakeBucket();
      const A = home(); const B = home();
      writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
      await sync(A, bucket, 'A');
      await sync(B, bucket, 'B');
      /* A 直接删目录，下一轮发现、记下 T1（那一轮连不上桶）；B 之后改了两个文件并上传（T2） */
      fs.rmSync(path.join(A, 'skills', 'waf'), { recursive: true });
      const realList = bucket.list.bind(bucket);
      bucket.list = async () => { throw new Error('ENOTFOUND'); };
      await assert.rejects(sync(A, bucket, 'A'));
      bucket.list = realList;
      fs.writeFileSync(path.join(B, 'skills', 'waf', 'AGENTS.md'), '入口 B 版');
      fs.writeFileSync(path.join(B, 'skills', 'waf', 'b.md'), 'b B 版');
      clock += 1000;
      assert.equal((await sync(B, bucket, 'B')).uploaded, 2);
      /* A 同步：判定保留云端，但下载 ${failAt} 时网络错误 */
      const fk = `kl/v1/skills/waf/${failAt}`;
      const realGet = bucket.getWithEtag.bind(bucket);
      bucket.getWithEtag = async (key) => { if (key === fk) throw new Error('ECONNRESET'); return realGet(key); };
      const r1 = await sync(A, bucket, 'A');
      assert.deepEqual(r1.keptRemote, ['waf']);
      assert.equal(r1.errors.length, 1);
      bucket.getWithEtag = realGet;
      /* 重试（时间更晚）：不当成新删除，接着把云端新版拉完 */
      const r2 = await sync(A, bucket, 'A');
      assert.deepEqual(r2.deletedRemote, []);
      assert.ok(!bucket.data.has('kl/v1/skills/.tombstones/waf.json'), '没有写删除记录');
      assert.ok(!(await listCloudTrash(bucket, 'kl', clock, 365)).some((i) => i.meta?.skillMove?.name === 'waf'), '云端新版没进回收站');
      assert.equal(bucket.data.get('kl/v1/skills/waf/AGENTS.md')?.toString(), '入口 B 版');
      assert.equal(bucket.data.get('kl/v1/skills/waf/b.md')?.toString(), 'b B 版');
      assert.equal(read(A, 'waf', 'AGENTS.md'), '入口 B 版');
      assert.equal(read(A, 'waf', 'b.md'), 'b B 版');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8')), {});
      /* 再一轮也稳定 */
      const r3 = await sync(A, bucket, 'A');
      assert.deepEqual([r3.deletedRemote, r3.uploaded, r3.pulled], [[], 0, 0]);
    });
  }

  test('③s 云存储不支持条件删除、核对之后别的电脑传了新版：不退回普通删除，新版留着，回收站不留半截，删除留到下一轮并报原因', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
    await sync(A, bucket, 'A');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const ak = 'kl/v1/skills/waf/AGENTS.md';
    let hooked = false;
    /* 这个存储不支持 DELETE If-Match；第一次被要求条件删除时，C 正好传了新版 */
    bucket.delIf = async (key) => {
      if (!hooked && key.startsWith('kl/v1/skills/waf/')) { hooked = true; clock += 1000; bucket.data.set(ak, Buffer.from('C 的入口新版')); }
      return 'unsupported';
    };
    const realDel = bucket.del.bind(bucket);
    const plainDeletes: string[] = [];
    bucket.del = async (key) => { plainDeletes.push(key); return realDel(key); };
    const ra = await sync(A, bucket, 'A');
    assert.ok(hooked);
    assert.equal(bucket.data.get(ak)?.toString(), 'C 的入口新版', '新版没被删');
    assert.equal(bucket.data.get('kl/v1/skills/waf/b.md')?.toString(), 'b v1', '原件一个都没删');
    assert.ok(!plainDeletes.some((k) => k.startsWith('kl/v1/skills/')), '没有对 skill 原件 / 删除记录用普通删除');
    assert.ok(![...bucket.data.keys()].some((k) => k.includes('/trash/')), '回收站里没有半截的副本');
    assert.ok(ra.errors.some((e) => /不支持按版本条件删除/.test(e)));
    assert.deepEqual(ra.deletedRemote, []);
    assert.ok('waf' in JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8')), '删除留着');
    /* 下一轮：桶里的新版比删除新 → 要撤删除记录，但存储不支持条件删除 → 记录也不普通删，照旧报原因，新版照旧在 */
    const ra2 = await sync(A, bucket, 'A');
    assert.ok(ra2.errors.some((e) => /不支持按版本条件删除/.test(e)));
    assert.equal(bucket.data.get(ak)?.toString(), 'C 的入口新版');
    assert.ok(!plainDeletes.some((k) => k.startsWith('kl/v1/skills/')));
  });

  test('③t 云存储不支持条件删除时撤删除记录：别的电脑同时写了更新的删除，它不会被删，本机改过的也不会传回去', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': 'v1' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    const t1 = (clock += 1000);
    deleteLocalSkill(A, 'waf', t1);
    await sync(A, bucket, 'A');
    const p = path.join(B, 'skills', 'waf', 'AGENTS.md');
    fs.writeFileSync(p, 'B 改的');
    fs.utimesSync(p, new Date(t1 + 500), new Date(t1 + 500));
    const tk = 'kl/v1/skills/.tombstones/waf.json';
    /* B 读完 A 的删除记录、要撤它时：存储不支持条件删除；C 恰好写了一条更新的删除 */
    bucket.delIf = async (key) => {
      if (key === tk) bucket.data.set(tk, Buffer.from(JSON.stringify({ schemaVersion: 1, name: 'waf', deletedAt: t1 + 1000, by: 'C' })));
      return 'unsupported';
    };
    const realDel = bucket.del.bind(bucket);
    bucket.del = async (key) => { if (key === tk) assert.fail('删除记录被普通删除了'); return realDel(key); };
    const rb = await sync(B, bucket, 'B');
    assert.equal(JSON.parse(bucket.data.get(tk)!.toString()).by, 'C', '更新的删除记录还在');
    assert.equal(rb.uploaded, 0);
    assert.deepEqual(rb.revived, []);
    assert.ok(rb.errors.some((e) => /不支持按版本条件删除/.test(e)));
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')), '没有传回去');
  });

  test('③u 删第二个原件时只有一次短暂网络错误：不撤回（不让补回的文件冒充新修改），下一轮接着删完，删除不会自己撤销', async () => {
    const bucket = fakeBucket();
    const A = home(); const B = home();
    writeSkill(A, 'waf', { 'AGENTS.md': '入口 v1', 'b.md': 'b v1' });
    await sync(A, bucket, 'A');
    await sync(B, bucket, 'B');
    deleteLocalSkill(A, 'waf', (clock += 1000));
    const bk = 'kl/v1/skills/waf/b.md';
    const realDelIf = bucket.delIf.bind(bucket);
    let failed = 0;
    bucket.delIf = async (key, e) => { if (key === bk && failed++ === 0) throw new Error('ECONNRESET'); return realDelIf(key, e); };
    const r1 = await sync(A, bucket, 'A');
    assert.equal(failed, 1);
    assert.deepEqual(r1.keptRemote, [], '这一轮没有把删除撤销');
    assert.equal(r1.pulled, 0);
    assert.ok(r1.raced.includes('waf'));
    assert.ok(!fs.existsSync(path.join(A, 'skills', 'waf')));
    assert.ok(!bucket.data.has('kl/v1/skills/waf/AGENTS.md'), '已删的没有被补回');
    assert.ok(bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    const rec = (await listCloudTrash(bucket, 'kl', clock, 365)).find((i) => i.meta?.skillMove?.name === 'waf')!;
    assert.equal(rec.moving, true, '移动记录留着');
    assert.equal(rec.undoPending, false);

    /* 这时别的电脑同步：不拉半截的 */
    const C = home();
    await sync(C, bucket, 'C');
    assert.ok(!fs.existsSync(path.join(C, 'skills', 'waf')));

    /* 下一轮：接着删完，删除落定，没有任何东西被拉回来 */
    const r2 = await sync(A, bucket, 'A');
    assert.deepEqual(r2.keptRemote, []);
    assert.deepEqual(r2.deletedRemote, ['waf']);
    assert.equal(r2.pulled, 0);
    assert.deepEqual(r2.errors, []);
    assert.ok(!fs.existsSync(path.join(A, 'skills', 'waf')));
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
    assert.ok(bucket.data.has('kl/v1/skills/.tombstones/waf.json'));
    const done = (await listCloudTrash(bucket, 'kl', clock, 365)).find((i) => i.meta?.skillMove?.name === 'waf')!;
    assert.equal(done.moving, false);
    assert.ok(done.keys.some((k) => k.endsWith('/skills/waf/AGENTS.md')) && done.keys.some((k) => k.endsWith('/skills/waf/b.md')));
    /* B（还有旧副本）下一轮：删除生效，本机那份进 trash，不传回去 */
    const rb = await sync(B, bucket, 'B');
    assert.deepEqual(rb.deletedLocal, ['waf']);
    assert.equal(rb.uploaded, 0);
    assert.ok(![...bucket.data.keys()].some((k) => k.startsWith('kl/v1/skills/waf/')));
  });

  test('③q 发现直接删除写删除文件时不盖掉同步途中界面上删的那条', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'one', { 'SKILL.md': '1' });
    writeSkill(A, 'two', { 'SKILL.md': '2' });
    await sync(A, bucket, 'A');
    fs.rmSync(path.join(A, 'skills', 'one'), { recursive: true });
    /* 这一轮刚开始列桶时，界面上删了 two */
    const realList = bucket.list.bind(bucket);
    let fired = false;
    bucket.list = async (p) => { if (!fired) { fired = true; deleteLocalSkill(A, 'two', clock + 1); } return realList(p); };
    bucket.putIf = (() => { const r = bucket.putIf.bind(bucket); return async (k: string, b: Buffer, ty: string, c: any) => { if (k.includes('.tombstones/')) throw new Error('down'); return r(k, b, ty, c); }; })() as any;
    await sync(A, bucket, 'A');
    const saved = JSON.parse(fs.readFileSync(path.join(A, 'skills-deleted.json'), 'utf-8'));
    assert.ok(saved.one > 0 && saved.two > 0, '两条删除都在');
  });

  test('④ 超限的 skill 整个不传，有原因', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'big', { 'AGENTS.md': 'ok', 'blob.bin': Buffer.alloc(SKILL_FILE_MAX + 1) });
    writeSkill(A, 'small', { 'SKILL.md': 'ok' });
    const r = await sync(A, bucket, 'A');
    assert.equal(r.tooBig.length, 1);
    assert.equal(r.tooBig[0].name, 'big');
    assert.match(r.tooBig[0].reason, /blob\.bin.*单文件上限/);
    assert.ok(![...bucket.data.keys()].some((k) => k.includes('/skills/big/')));
    assert.ok(bucket.data.has('kl/v1/skills/small/SKILL.md'));
    const big = listKirolexSkills(A).find((s) => s.name === 'big')!;
    assert.equal(big.status, 'too-big');
    assert.match(big.reason!, /上限/);
    assert.equal(listKirolexSkills(A).find((s) => s.name === 'small')!.manifest.state, 'missing');
  });

  test('⑤ .git/、node_modules/、.DS_Store、*.tmp、~ 结尾不同步；.kirolex-skill.json 要同步', async () => {
    const bucket = fakeBucket();
    const A = home();
    writeSkill(A, 'waf', {
      [SKILL_MANIFEST]: manifest, 'AGENTS.md': 'a', '.git/HEAD': 'ref', 'node_modules/x/index.js': 'x',
      'sub/node_modules/y.js': 'y', '.DS_Store': 'd', 'a.tmp': 't', 'b.md~': 'b', '.hidden.md': 'h',
    });
    await sync(A, bucket, 'A');
    const keys = [...bucket.data.keys()].map((k) => k.slice('kl/v1/skills/waf/'.length)).sort();
    assert.deepEqual(keys, ['.hidden.md', SKILL_MANIFEST, 'AGENTS.md'].sort());
    assert.equal(skillSyncableRel('.git/config'), false);
    assert.equal(skillSyncableRel('a/node_modules/b'), false);
    assert.equal(skillSyncableRel(SKILL_MANIFEST), true);
  });

  test('⑥ 名字含 .. 或 / 被拒；桶里坏名字不拉；界面删除拒绝坏名字', async () => {
    for (const bad of ['..', 'a..b', 'a/b', 'a\\b', '', '.conflicts', 'a b', '中文']) assert.equal(validSkillName(bad), false, bad);
    for (const ok of ['aws-waf-rules-reviewer', 'a.b_c-1']) assert.equal(validSkillName(ok), true, ok);
    const bucket = fakeBucket();
    bucket.data.set('kl/v1/skills/a..b/SKILL.md', Buffer.from('x'));
    bucket.data.set('kl/v1/skills/../evil.md', Buffer.from('x'));
    const B = home();
    const r = await sync(B, bucket, 'B');
    assert.equal(r.pulled, 0);
    assert.ok(!fs.existsSync(path.join(B, 'skills', 'a..b')));
    assert.ok(!fs.existsSync(path.join(B, 'evil.md')));
    assert.throws(() => deleteLocalSkill(B, '../x', Date.now()), /名字/);
  });

  test('⑦ 清单解析：缺字段、坏 JSON 不崩，界面数据标清单无效', () => {
    assert.equal(parseSkillManifest(null).state, 'missing');
    assert.equal(parseSkillManifest('{bad').state, 'invalid');
    assert.equal(parseSkillManifest('[]').state, 'invalid');
    assert.equal(parseSkillManifest('{"name":"x"}').state, 'invalid');
    assert.equal(parseSkillManifest('{"schemaVersion":1}').state, 'invalid');
    assert.equal(parseSkillManifest('{"schemaVersion":1,"name":"x","entry":"../x"}').state, 'invalid');
    assert.equal(parseSkillManifest('{"schemaVersion":1,"name":"x","source":5}').state, 'invalid');
    const ok = parseSkillManifest('{"schemaVersion":1,"name":"x"}');
    assert.equal(ok.state, 'ok');
    assert.equal(ok.state === 'ok' && ok.manifest.entry, 'SKILL.md');
    const full = parseSkillManifest(manifest);
    assert.ok(full.state === 'ok' && full.manifest.entry === 'AGENTS.md' && full.manifest.commit === '48625c3');
    const h = home();
    writeSkill(h, 'broken', { [SKILL_MANIFEST]: '{not json', 'SKILL.md': 's' });
    const [item] = listKirolexSkills(h);
    assert.equal(item.manifest.state, 'invalid');
    assert.equal(sourceBrowseUrl('https://github.com/chenghit/aws-waf-rules-reviewer.git'), 'https://github.com/chenghit/aws-waf-rules-reviewer');
    assert.equal(sourceBrowseUrl('git@github.com:a/b.git'), 'https://github.com/a/b');
    assert.equal(sourceBrowseUrl('file:///etc/passwd'), null);
  });
});
