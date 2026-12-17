import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import crypto from 'node:crypto';
import {
  deriveKeys, newMasterKey, encryptObject, decryptObject, encryptSegment, decryptSegment, encryptPath, decryptPath,
  checkKeyLength, encodeRecoveryCode, decodeRecoveryCode, wrapRecoveryCode, unwrapRecoveryCode, isWrappedExport,
  buildKeycheck, keycheckMatches, encryptMetaValue, decryptMetaValue, S3CryptoError, OBJECT_OVERHEAD, compareUtf8,
} from '../src/main/s3Crypto.ts';

/*
 * 客户端加密的原语：内容 AES-256-GCM（AAD 绑对象名）、对象名逐段确定性加密、恢复码、口令包裹导出、keycheck。
 */

const MK = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
const K = deriveKeys(MK);

describe('内容加解密', () => {
  test('往返；格式 = KLXE | 01 | keyId | nonce | 密文 | tag', () => {
    const plain = Buffer.from('{"hello":"世界"}');
    const enc = encryptObject(K, 'sessions/s1/record.json', plain);
    assert.equal(enc.subarray(0, 4).toString(), 'KLXE');
    assert.equal(enc[4], 1);
    assert.deepEqual(enc.subarray(5, 13), K.keyId);
    assert.equal(enc.length, plain.length + OBJECT_OVERHEAD);
    assert.ok(!enc.includes(Buffer.from('hello')));
    assert.deepEqual(decryptObject(K, 'sessions/s1/record.json', enc), plain);
  });

  test('每次 nonce 不同（同明文两次加密结果不同）', () => {
    const a = encryptObject(K, 'x', Buffer.from('same'));
    const b = encryptObject(K, 'x', Buffer.from('same'));
    assert.notDeepEqual(a, b);
  });

  test('改任何一个字节都解不开', () => {
    const enc = encryptObject(K, 'catalog.json', Buffer.from('some content here'));
    for (let i = 0; i < enc.length; i++) {
      const bad = Buffer.from(enc);
      bad[i] ^= 0x01;
      assert.throws(() => decryptObject(K, 'catalog.json', bad), S3CryptoError, `byte ${i}`);
    }
  });

  test('换 AAD（对象名）解不开 —— 不能把一个对象换成另一个对象的密文', () => {
    const enc = encryptObject(K, 'sessions/a/record.json', Buffer.from('a'));
    assert.throws(() => decryptObject(K, 'sessions/b/record.json', enc), S3CryptoError);
  });

  test('换 keyId（别的钥匙）解不开；头里的 keyId 被改成本机的也解不开', () => {
    const other = deriveKeys(newMasterKey());
    const enc = encryptObject(other, 'n', Buffer.from('secret'));
    assert.throws(() => decryptObject(K, 'n', enc), /different key/);
    const forged = Buffer.from(enc);
    K.keyId.copy(forged, 5);
    assert.throws(() => decryptObject(K, 'n', forged), S3CryptoError);
  });

  test('明文 / 太短 / magic 不对 —— 报错，不当明文用', () => {
    assert.throws(() => decryptObject(K, 'n', Buffer.from('{"plain":"json object that is long enough to pass"}')), /bad magic/);
    assert.throws(() => decryptObject(K, 'n', Buffer.from('KLXE')), S3CryptoError);
  });

  test('元数据值也加密，绑在对象名和元数据名上', () => {
    const v = encryptMetaValue(K, 'sessions/s/snapshot/1.jsonl.zst', 'kl-sha256', 'abc123');
    assert.ok(!v.includes('abc123'));
    assert.equal(decryptMetaValue(K, 'sessions/s/snapshot/1.jsonl.zst', 'kl-sha256', v), 'abc123');
    assert.throws(() => decryptMetaValue(K, 'sessions/s/snapshot/2.jsonl.zst', 'kl-sha256', v), S3CryptoError);
    assert.throws(() => decryptMetaValue(K, 'sessions/s/snapshot/1.jsonl.zst', 'kl-encoding', v), S3CryptoError);
  });

  test('7MB 会话快照加解密耗时（写进总结）', () => {
    const big = crypto.randomBytes(7 * 1024 * 1024);
    const t0 = performance.now();
    const enc = encryptObject(K, 'sessions/big/snapshot/1.jsonl.zst', big);
    const t1 = performance.now();
    const back = decryptObject(K, 'sessions/big/snapshot/1.jsonl.zst', enc);
    const t2 = performance.now();
    assert.ok(back.equals(big));
    console.log(`7MB snapshot: encrypt ${(t1 - t0).toFixed(1)} ms, decrypt ${(t2 - t1).toFixed(1)} ms`);
    assert.ok(t2 - t0 < 2000, 'encrypt + decrypt 7MB within 2s');
  });
});

describe('对象名逐段加密', () => {
  test('确定性：同输入同输出；不同段不同输出；只用小写 base32 字符', () => {
    assert.equal(encryptSegment(K, 'sessions'), encryptSegment(K, 'sessions'));
    assert.notEqual(encryptSegment(K, 'sessions'), encryptSegment(K, 'session'));
    assert.notEqual(encryptSegment(K, 'a'), encryptSegment(K, 'b'));
    assert.match(encryptSegment(K, 'catalog.json'), /^[a-z2-7]+$/);
    assert.notEqual(encryptSegment(deriveKeys(newMasterKey()), 'sessions'), encryptSegment(K, 'sessions'));
  });

  test('可逆：中文、空格、括号、emoji、空段', () => {
    for (const p of ['sessions/s1/files/报告 (最终版).md', 'memory/projects/我的 项目/memory.md', 'a/(b)/[c] {d}/😀.txt', 'x//y', 'pasted/2026-12-17 10.00.00.png']) {
      const enc = encryptPath(K, p);
      assert.equal(enc.split('/').length, p.split('/').length);
      assert.ok(!/[一-鿿 ()]/.test(enc));
      assert.equal(decryptPath(K, enc), p);
    }
  });

  test('别的钥匙 / 乱改的段解不开', () => {
    const enc = encryptSegment(K, 'record.json');
    assert.throws(() => decryptSegment(deriveKeys(newMasterKey()), enc), S3CryptoError);
    assert.throws(() => decryptSegment(K, enc.slice(0, -2) + (enc.endsWith('a') ? 'b' : 'a') + enc.slice(-1)), S3CryptoError);
    assert.throws(() => decryptSegment(K, 'record.json'), S3CryptoError);
  });

  test('超过 1024 字节报错，信息里带是哪个文件', () => {
    const long = `sessions/s1/files/${'很长的文件名'.repeat(40)}.md`;
    const enc = `v2/${encryptPath(K, long)}`;
    assert.ok(Buffer.byteLength(enc) > 1024);
    assert.throws(() => checkKeyLength(enc, long), (e: any) => e instanceof S3CryptoError && e.message.includes(long) && /1024/.test(e.message));
    assert.doesNotThrow(() => checkKeyLength(`v2/${encryptPath(K, 'sessions/s1/record.json')}`, 'sessions/s1/record.json'));
  });

  test('按 UTF-8 字节序比较（和 S3 一样）', () => {
    assert.ok(compareUtf8('a', 'b') < 0);
    assert.ok(compareUtf8('￿', '😀') < 0);   // UTF-16 比较里 😀(d83d) < ￿，UTF-8 里相反
  });
});

describe('恢复码', () => {
  test('编码 / 解码往返；4 个一组用 - 分隔；Crockford 字母', () => {
    for (let i = 0; i < 20; i++) {
      const mk = newMasterKey();
      const code = encodeRecoveryCode(mk);
      assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){13}[0-9A-HJKMNP-TV-Z]{3}$/);
      assert.deepEqual(decodeRecoveryCode(code), mk);
      assert.deepEqual(decodeRecoveryCode(code.toLowerCase().replace(/-/g, ' ')), mk);
    }
  });

  test('任意位置改错一个字符都能抓出来', () => {
    const code = encodeRecoveryCode(MK).replace(/-/g, '');
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    let tried = 0;
    for (let i = 0; i < code.length; i++) {
      for (const ch of alphabet) {
        if (ch === code[i]) continue;
        const bad = code.slice(0, i) + ch + code.slice(i + 1);
        assert.throws(() => decodeRecoveryCode(bad), S3CryptoError, `pos ${i} -> ${ch}`);
        tried++;
      }
    }
    assert.equal(tried, 55 * 31);
  });

  test('长度不对 / 非法字符', () => {
    assert.throws(() => decodeRecoveryCode('ABCD-EFGH'), /55/);
    assert.throws(() => decodeRecoveryCode(encodeRecoveryCode(MK).replace(/^./, 'U')), S3CryptoError);
  });

  test('口令包裹导出往返；错口令失败（scrypt）', () => {
    const code = encodeRecoveryCode(MK);
    const file = wrapRecoveryCode(code, 'correct horse', 'scrypt');
    assert.ok(isWrappedExport(file));
    assert.ok(!file.includes(code));
    const j = JSON.parse(file);
    assert.equal(j.kdf.name, 'scrypt');
    assert.equal(j.kdf.N, 1 << 17);
    assert.equal(Buffer.from(j.salt, 'base64').length, 16);
    assert.equal(unwrapRecoveryCode(file, 'correct horse'), code);
    assert.throws(() => unwrapRecoveryCode(file, 'wrong'), /wrong passphrase/);
    /* 改了文件头里的参数也打不开（参数进了 AAD） */
    const tampered = JSON.stringify({ ...j, salt: crypto.randomBytes(16).toString('base64') });
    assert.throws(() => unwrapRecoveryCode(tampered, 'correct horse'), S3CryptoError);
  });

  test('口令包裹导出往返（Argon2id，运行时有才测）', { skip: typeof (crypto as any).argon2Sync !== 'function' }, () => {
    const code = encodeRecoveryCode(MK);
    const file = wrapRecoveryCode(code, 'pw', 'argon2id');
    const j = JSON.parse(file);
    assert.deepEqual(j.kdf, { name: 'argon2id', memory: 65536, passes: 3, parallelism: 1 });
    assert.equal(unwrapRecoveryCode(file, 'pw'), code);
    assert.throws(() => unwrapRecoveryCode(file, 'pw2'), /wrong passphrase/);
  });
});

describe('keycheck', () => {
  test('同一把钥匙对得上；两把不同的 MK 对不上；改过的对不上', () => {
    const kc = JSON.stringify(buildKeycheck(K));
    assert.ok(keycheckMatches(K, kc));
    assert.ok(!keycheckMatches(deriveKeys(newMasterKey()), kc));
    const j = JSON.parse(kc);
    assert.ok(!keycheckMatches(K, JSON.stringify({ ...j, keyId: '00'.repeat(8) })));
    assert.ok(!keycheckMatches(K, JSON.stringify({ ...j, check: buildKeycheck(deriveKeys(newMasterKey())).check })));
    assert.ok(!keycheckMatches(K, 'garbage'));
    assert.equal(j.format, 2);
    assert.equal(j.keyId, K.keyId.toString('hex'));
  });
});
