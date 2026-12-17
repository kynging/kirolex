/**
 * **S3 备份的客户端加密**（2026-12-17「密钥只留在用户电脑上，AWS 只能拿到密文；对象内容和对象名都加密」）。纯函数，只用 node:crypto。
 *
 *   · 主密钥 MK：32 字节随机数（`newMasterKey`），不从口令推导。本机怎么存见 `s3EncryptionKey.ts`。
 *   · 子密钥：HKDF-SHA256(MK) 派生 Kc（内容，info "kirolex/v2/content"）、Kn（对象名，"kirolex/v2/name"）；
 *     keyId = HMAC-SHA256(MK, "kirolex/v2/keyid") 前 8 字节 —— 只用来认出「是不是同一把钥匙」，推不出 MK。
 *   · 内容（`encryptObject`）：magic "KLXE" | 0x01 | keyId(8) | nonce(12) | 密文 | tag(16)，AES-256-GCM(Kc)，
 *     AAD = magic + version + keyId + 明文逻辑对象名 —— 把 A 的密文挪到 B 的名字下解不开。
 *   · 对象名（`encryptSegment`）：每段确定性可逆加密 —— nonce = HMAC-SHA256(Kn, 段)[0..12]，AES-256-GCM(Kn, nonce)，
 *     base32 小写无填充（nonce‖密文‖tag）。同一段永远同一个密文，所以固定名读写 / 条件写 / 按前缀 List 都照常可用。
 *   · 恢复码（`encodeRecoveryCode`）：Crockford Base32(MK ‖ CRC-16)，每 4 个字符一组用 - 分隔。
 *     CRC-16 对 ≤16 位的连续错误一定报错，一个字符错最多影响 5 位 —— 单字符错一定抓得到（截断 SHA-256 只是「大概率」）。
 *   · 口令包裹导出（`wrapRecoveryCode`）：Argon2id（m=64MiB, t=3, p=1）；运行时没有 argon2（Electron 用的 BoringSSL 没有）就 scrypt（N=2^17, r=8, p=1）。
 *
 * 解密失败（tag / keyId / magic 不对）一律抛 `S3CryptoError`，**绝不**当明文用。错误信息里不带任何密钥材料。
 */

import crypto from 'node:crypto';

export class S3CryptoError extends Error {}

export const MAGIC = Buffer.from('KLXE', 'ascii');
export const VERSION = 0x01;
const KEYID_LEN = 8;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const HEADER_LEN = MAGIC.length + 1 + KEYID_LEN + NONCE_LEN;
/** 密文比明文多的字节数（List 回来的大小减掉它 = 原来那份的大小）。 */
export const OBJECT_OVERHEAD = HEADER_LEN + TAG_LEN;
/** S3 对 key 的上限（UTF-8 字节）。 */
export const S3_KEY_MAX_BYTES = 1024;
/** 加密后的根：这一段不加密。 */
export const ENC_LAYOUT = 'v2';
/** 唯一一个明文名的对象（在 `<prefix>v2/` 下）。 */
export const KEYCHECK_NAME = 'kirolex-keycheck.json';
const KEYCHECK_PLAIN = 'kirolex-keycheck';

export interface DerivedKeys { kc: Buffer; kn: Buffer; keyId: Buffer }

export function newMasterKey(): Buffer {
  return crypto.randomBytes(32);
}

export function deriveKeys(mk: Buffer): DerivedKeys {
  if (!Buffer.isBuffer(mk) || mk.length !== 32) throw new S3CryptoError('master key must be 32 bytes');
  const hk = (info: string) => Buffer.from(crypto.hkdfSync('sha256', mk, Buffer.alloc(0), info, 32));
  return {
    kc: hk('kirolex/v2/content'),
    kn: hk('kirolex/v2/name'),
    keyId: crypto.createHmac('sha256', mk).update('kirolex/v2/keyid').digest().subarray(0, KEYID_LEN),
  };
}

function aadFor(keyId: Buffer, name: string): Buffer {
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), keyId, Buffer.from(name, 'utf-8')]);
}

/** 内容加密：`name` = 明文逻辑对象名（`v1/` 之后那段），进 AAD。 */
export function encryptObject(keys: DerivedKeys, name: string, plain: Buffer): Buffer {
  const nonce = crypto.randomBytes(NONCE_LEN);
  const c = crypto.createCipheriv('aes-256-gcm', keys.kc, nonce, { authTagLength: TAG_LEN });
  c.setAAD(aadFor(keys.keyId, name));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([MAGIC, Buffer.from([VERSION]), keys.keyId, nonce, ct, c.getAuthTag()]);
}

/** 是不是本格式的密文（只看头，不验证）。 */
export function looksEncrypted(body: Buffer): boolean {
  return body.length >= OBJECT_OVERHEAD && body.subarray(0, MAGIC.length).equals(MAGIC);
}

export function decryptObject(keys: DerivedKeys, name: string, body: Buffer): Buffer {
  if (body.length < OBJECT_OVERHEAD) throw new S3CryptoError(`not an encrypted object (${body.length} bytes): ${name}`);
  if (!body.subarray(0, MAGIC.length).equals(MAGIC)) throw new S3CryptoError(`not an encrypted object (bad magic): ${name}`);
  if (body[MAGIC.length] !== VERSION) throw new S3CryptoError(`unknown encryption version ${body[MAGIC.length]}: ${name}`);
  const keyId = body.subarray(MAGIC.length + 1, MAGIC.length + 1 + KEYID_LEN);
  if (!keyId.equals(keys.keyId)) throw new S3CryptoError(`encrypted with a different key (keyId ${keyId.toString('hex')}): ${name}`);
  const nonce = body.subarray(MAGIC.length + 1 + KEYID_LEN, HEADER_LEN);
  const tag = body.subarray(body.length - TAG_LEN);
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', keys.kc, nonce, { authTagLength: TAG_LEN });
    d.setAAD(aadFor(keys.keyId, name));
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body.subarray(HEADER_LEN, body.length - TAG_LEN)), d.final()]);
  } catch {
    throw new S3CryptoError(`decryption failed (tampered, or stored under another name): ${name}`);
  }
}

/* ── 元数据（x-amz-meta-*）：值里有原文摘要，也加密 ─────────────────────────────── */

export function encryptMetaValue(keys: DerivedKeys, name: string, metaKey: string, value: string): string {
  return encryptObject(keys, `meta:${metaKey}:${name}`, Buffer.from(value, 'utf-8')).toString('base64');
}

export function decryptMetaValue(keys: DerivedKeys, name: string, metaKey: string, value: string): string {
  return decryptObject(keys, `meta:${metaKey}:${name}`, Buffer.from(value, 'base64')).toString('utf-8');
}

/* ── base32 ─────────────────────────────────────────────────────────────── */

const RFC_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function base32Encode(buf: Buffer, alphabet: string): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

/** 反过来；末尾补的那几位必须是 0（不然同一份字节有好几种写法，单字符错也可能漏过）。 */
function base32Decode(s: string, lookup: (ch: string) => number): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of s) {
    const v = lookup(ch);
    if (v < 0) throw new S3CryptoError(`invalid character ${JSON.stringify(ch)}`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
    value &= (1 << bits) - 1;
  }
  if (bits >= 5 || value !== 0) throw new S3CryptoError('invalid base32 padding');
  return Buffer.from(out);
}

const rfcLookup = (ch: string): number => RFC_ALPHABET.indexOf(ch);

/* ── 对象名 ─────────────────────────────────────────────────────────────── */

export function encryptSegment(keys: DerivedKeys, seg: string): string {
  const plain = Buffer.from(seg, 'utf-8');
  const nonce = crypto.createHmac('sha256', keys.kn).update(plain).digest().subarray(0, NONCE_LEN);
  const c = crypto.createCipheriv('aes-256-gcm', keys.kn, nonce, { authTagLength: TAG_LEN });
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return base32Encode(Buffer.concat([nonce, ct, c.getAuthTag()]), RFC_ALPHABET);
}

export function decryptSegment(keys: DerivedKeys, enc: string): string {
  let raw: Buffer;
  try { raw = base32Decode(enc, rfcLookup); } catch { throw new S3CryptoError(`not an encrypted name segment: ${enc.slice(0, 60)}`); }
  if (raw.length < NONCE_LEN + TAG_LEN) throw new S3CryptoError(`not an encrypted name segment: ${enc.slice(0, 60)}`);
  const nonce = raw.subarray(0, NONCE_LEN);
  let plain: Buffer;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', keys.kn, nonce, { authTagLength: TAG_LEN });
    d.setAuthTag(raw.subarray(raw.length - TAG_LEN));
    plain = Buffer.concat([d.update(raw.subarray(NONCE_LEN, raw.length - TAG_LEN)), d.final()]);
  } catch { throw new S3CryptoError(`name segment does not decrypt with this key: ${enc.slice(0, 60)}`); }
  /* 确定性：nonce 必须正好是明文的 HMAC —— 不是本规则造出来的名字不认 */
  if (!crypto.createHmac('sha256', keys.kn).update(plain).digest().subarray(0, NONCE_LEN).equals(nonce)) {
    throw new S3CryptoError(`name segment is not deterministic: ${enc.slice(0, 60)}`);
  }
  return plain.toString('utf-8');
}

/** 一条相对路径（按 / 切开）逐段加密。 */
export function encryptPath(keys: DerivedKeys, rel: string): string {
  return rel.split('/').map((s) => encryptSegment(keys, s)).join('/');
}

export function decryptPath(keys: DerivedKeys, enc: string): string {
  return enc.split('/').map((s) => decryptSegment(keys, s)).join('/');
}

/** 整条 key 超过 S3 上限就抛（带上是哪个文件）—— 不截断、不跳过。 */
export function checkKeyLength(physical: string, logical: string): void {
  const n = Buffer.byteLength(physical, 'utf-8');
  if (n > S3_KEY_MAX_BYTES) {
    throw new S3CryptoError(`encrypted object name is ${n} bytes, over the S3 limit of ${S3_KEY_MAX_BYTES}: ${logical}`);
  }
}

/** S3 按 UTF-8 字节序排 key；解密后按明文重排时用同一个序（JS 的字符串比较是 UTF-16，遇到补充平面字符会不一样）。 */
export function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf-8'), Buffer.from(b, 'utf-8'));
}

/* ── keycheck ───────────────────────────────────────────────────────────── */

export interface Keycheck { format: 2; keyId: string; check: string }

export function buildKeycheck(keys: DerivedKeys): Keycheck {
  return { format: 2, keyId: keys.keyId.toString('hex'), check: encryptObject(keys, KEYCHECK_PLAIN, Buffer.from(KEYCHECK_PLAIN)).toString('base64') };
}

/** 云端那份和本机钥匙对不对得上：keyId 一样、check 能用 Kc 解开成那个固定串。 */
export function keycheckMatches(keys: DerivedKeys, raw: Buffer | string): boolean {
  try {
    const j = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf-8') : raw);
    if (j?.format !== 2 || j.keyId !== keys.keyId.toString('hex') || typeof j.check !== 'string') return false;
    return decryptObject(keys, KEYCHECK_PLAIN, Buffer.from(j.check, 'base64')).toString('utf-8') === KEYCHECK_PLAIN;
  } catch { return false; }
}

/* ── 恢复码 ─────────────────────────────────────────────────────────────── */

/** CRC-16/CCITT-FALSE（poly 0x1021, init 0xFFFF）。 */
export function crc16(buf: Buffer): number {
  let crc = 0xffff;
  for (const b of buf) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function encodeRecoveryCode(mk: Buffer): string {
  if (mk.length !== 32) throw new S3CryptoError('master key must be 32 bytes');
  const c = crc16(mk);
  const s = base32Encode(Buffer.concat([mk, Buffer.from([c >> 8, c & 0xff])]), CROCKFORD);
  return s.match(/.{1,4}/g)!.join('-');
}

function crockfordLookup(ch: string): number {
  const u = ch.toUpperCase();
  if (u === 'O') return 0;
  if (u === 'I' || u === 'L') return 1;
  return CROCKFORD.indexOf(u);
}

/** 解恢复码：忽略空白和 -，大小写不敏感（Crockford 规则：O→0、I/L→1）。长度 / 字符 / 校验不对 → 抛。 */
export function decodeRecoveryCode(code: string): Buffer {
  const s = String(code || '').replace(/[\s-]+/g, '');
  if (s.length !== 55) throw new S3CryptoError(`a recovery code has 55 characters (got ${s.length})`);
  const raw = base32Decode(s, crockfordLookup);
  const mk = raw.subarray(0, 32);
  if (crc16(mk) !== raw.readUInt16BE(32)) throw new S3CryptoError('recovery code checksum does not match (a character is wrong)');
  return Buffer.from(mk);
}

/** 恢复码的分组（确认「已保存」时让用户输其中一组）。 */
export function recoveryGroups(code: string): string[] {
  return code.split('-');
}

/* ── 口令包裹导出 ───────────────────────────────────────────────────────── */

export interface WrappedExport {
  format: 'kirolex-recovery-code';
  v: 1;
  kdf: { name: 'argon2id'; memory: number; passes: number; parallelism: number } | { name: 'scrypt'; N: number; r: number; p: number };
  salt: string;
  nonce: string;
  data: string;
}

export function argon2Available(): boolean {
  return typeof (crypto as any).argon2Sync === 'function' && (() => {
    try { (crypto as any).argon2Sync('argon2id', { message: 'x', nonce: Buffer.alloc(16), parallelism: 1, tagLength: 32, memory: 8, passes: 1 }); return true; } catch { return false; }
  })();
}

function kdf(pass: string, salt: Buffer, p: WrappedExport['kdf']): Buffer {
  if (p.name === 'argon2id') {
    if (typeof (crypto as any).argon2Sync !== 'function') throw new S3CryptoError('this runtime has no Argon2id; the file cannot be opened here');
    return Buffer.from((crypto as any).argon2Sync('argon2id', { message: Buffer.from(pass, 'utf-8'), nonce: salt, parallelism: p.parallelism, tagLength: 32, memory: p.memory, passes: p.passes }));
  }
  return crypto.scryptSync(Buffer.from(pass, 'utf-8'), salt, 32, { N: p.N, r: p.r, p: p.p, maxmem: 256 * 1024 * 1024 });
}

function wrapAad(w: Pick<WrappedExport, 'format' | 'v' | 'kdf' | 'salt'>): Buffer {
  return Buffer.from(JSON.stringify([w.format, w.v, w.kdf, w.salt]), 'utf-8');
}

/** 用口令把恢复码包一层（导出文件的内容）。`forceKdf` 只给测试用。 */
export function wrapRecoveryCode(code: string, passphrase: string, forceKdf?: 'argon2id' | 'scrypt'): string {
  if (!passphrase) throw new S3CryptoError('passphrase is empty');
  decodeRecoveryCode(code);   // 只包合法的
  const useArgon = forceKdf ? forceKdf === 'argon2id' : argon2Available();
  const params: WrappedExport['kdf'] = useArgon
    ? { name: 'argon2id', memory: 65536, passes: 3, parallelism: 1 }
    : { name: 'scrypt', N: 1 << 17, r: 8, p: 1 };
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(NONCE_LEN);
  const head = { format: 'kirolex-recovery-code' as const, v: 1 as const, kdf: params, salt: salt.toString('base64') };
  const c = crypto.createCipheriv('aes-256-gcm', kdf(passphrase, salt, params), nonce, { authTagLength: TAG_LEN });
  c.setAAD(wrapAad(head));
  const data = Buffer.concat([c.update(code, 'utf-8'), c.final(), c.getAuthTag()]);
  const out: WrappedExport = { ...head, nonce: nonce.toString('base64'), data: data.toString('base64') };
  return `${JSON.stringify(out, null, 2)}\n`;
}

export function isWrappedExport(text: string): boolean {
  try { return JSON.parse(text)?.format === 'kirolex-recovery-code'; } catch { return false; }
}

export function unwrapRecoveryCode(text: string, passphrase: string): string {
  let w: WrappedExport;
  try { w = JSON.parse(text); } catch { throw new S3CryptoError('not a KiroLex recovery code file'); }
  if (w?.format !== 'kirolex-recovery-code' || w.v !== 1 || !w.kdf) throw new S3CryptoError('not a KiroLex recovery code file');
  const k = w.kdf;
  const okParams = k.name === 'argon2id'
    ? [k.memory, k.passes, k.parallelism].every((n) => Number.isInteger(n) && n > 0) && k.memory <= 1 << 20
    : k.name === 'scrypt' && [k.N, k.r, k.p].every((n) => Number.isInteger(n) && n > 0) && k.N <= 1 << 20;
  if (!okParams) throw new S3CryptoError('unsupported key-derivation parameters');
  const data = Buffer.from(w.data, 'base64');
  if (data.length < TAG_LEN) throw new S3CryptoError('file is damaged');
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', kdf(passphrase, Buffer.from(w.salt, 'base64'), k), Buffer.from(w.nonce, 'base64'), { authTagLength: TAG_LEN });
    d.setAAD(wrapAad(w));
    d.setAuthTag(data.subarray(data.length - TAG_LEN));
    const code = Buffer.concat([d.update(data.subarray(0, data.length - TAG_LEN)), d.final()]).toString('utf-8');
    decodeRecoveryCode(code);
    return code;
  } catch (err) {
    if (err instanceof S3CryptoError && /no Argon2id/.test(err.message)) throw err;
    throw new S3CryptoError('wrong passphrase, or the file is damaged');
  }
}
