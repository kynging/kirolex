import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  migrateConfigSecrets, plaintextSecrets, revealSection, sealSection, type SecretBox,
} from '../src/main/configSecrets.ts';

/*
 * config.json 里的凭证改存 safeStorage（钥匙串），config.json 只留密文：
 *   · 已有明文自动迁移，迁移后整份 config.json 文本里不再出现明文；
 *   · safeStorage 不可用时一个字段都不动（不能把凭证弄丢），并报告 pending 让界面提示。
 */

const AK = 'AKIAIOSFODNN7EXAMPLE';
const SK = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
/* 假的 safeStorage：可逆、和明文长得不一样 */
const box = (available = true): SecretBox => ({
  available: () => available,
  encrypt: (p) => `enc:${Buffer.from(p).toString('base64')}`,
  decrypt: (c) => (c.startsWith('enc:') ? Buffer.from(c.slice(4), 'base64').toString() : ''),
});

describe('config.json 凭证迁移', () => {
  test('明文 accessKeyId / secretAccessKey 迁成密文，config.json 里不再有明文，别的字段不动', () => {
    const cfg = { executorCap: 4, s3Sync: { bucket: 'b', region: 'us-east-1', accessKeyId: AK, secretAccessKey: SK } };
    const r = migrateConfigSecrets(cfg, box());
    assert.equal(r.changed, true);
    assert.deepEqual(r.migrated.sort(), ['s3Sync.accessKeyId', 's3Sync.secretAccessKey']);
    assert.deepEqual(r.pending, []);
    const text = JSON.stringify(r.cfg);
    assert.ok(!text.includes(AK) && !text.includes(SK), text);
    assert.equal(r.cfg.executorCap, 4);
    assert.equal(r.cfg.s3Sync.bucket, 'b');
    assert.ok(r.cfg.s3Sync.accessKeyIdCipher && r.cfg.s3Sync.secretCipher);
    assert.deepEqual(plaintextSecrets(r.cfg), []);
    /* 原对象不改 */
    assert.equal(cfg.s3Sync.accessKeyId, AK);
    /* 迁完读回来：accessKeyId 解回内存；secret 照旧只给密文（用的地方自己解） */
    const shown = revealSection('s3Sync', r.cfg.s3Sync, box());
    assert.equal(shown.accessKeyId, AK);
    assert.equal(box().decrypt(shown.secretCipher), SK);
    assert.equal((shown as any).secretAccessKey, undefined);
  });

  test('safeStorage 不可用：保持原样，报告 pending（界面据此提示）', () => {
    const cfg = { s3Sync: { bucket: 'b', accessKeyId: AK } };
    const r = migrateConfigSecrets(cfg, box(false));
    assert.equal(r.changed, false);
    assert.equal(r.cfg, cfg);
    assert.deepEqual(r.pending, ['s3Sync.accessKeyId']);
    assert.deepEqual(plaintextSecrets(r.cfg), ['s3Sync.accessKeyId']);
  });

  test('没有明文：什么都不做', () => {
    const cfg = { s3Sync: { bucket: 'b', accessKeyIdCipher: 'enc:QQ==', secretCipher: 'x' } };
    const r = migrateConfigSecrets(cfg, box());
    assert.equal(r.changed, false);
    assert.equal(r.cfg, cfg);
  });

  test('保存：reveal 出来的明文写回前再封上；清空 = 密文一起删；解不开的密文保存别的设置时不丢', () => {
    const stored = { bucket: 'b', accessKeyIdCipher: box().encrypt(AK) };
    const mem = revealSection('s3Sync', stored, box());
    const saved = sealSection('s3Sync', { ...mem, intervalMinutes: 30 }, box()).value;
    assert.ok(!JSON.stringify(saved).includes(AK));
    assert.equal(revealSection('s3Sync', saved, box()).accessKeyId, AK);
    const cleared = sealSection('s3Sync', { ...mem, accessKeyId: '' }, box()).value;
    assert.equal(cleared.accessKeyIdCipher, undefined);
    assert.equal((cleared as any).accessKeyId, undefined);
    /* 别的机器的密文（解不开）：读出来字段空缺，保存别的设置时密文原样留着 */
    const foreign = { bucket: 'b', accessKeyIdCipher: 'other-machine' };
    const m2 = revealSection('s3Sync', foreign, box());
    assert.equal((m2 as any).accessKeyId, undefined);
    assert.equal(sealSection('s3Sync', { ...m2, intervalMinutes: 5 }, box()).value.accessKeyIdCipher, 'other-machine');
  });

  test('保存时 safeStorage 不可用：明文留着照旧能用，并报告 pending', () => {
    const r = sealSection('s3Sync', { bucket: 'b', accessKeyId: AK }, box(false));
    assert.equal(r.value.accessKeyId, AK);
    assert.deepEqual(r.pending, ['s3Sync.accessKeyId']);
  });
});
