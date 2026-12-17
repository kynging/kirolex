/**
 * **S3 客户端加密的开关、门禁和迁移**（原语在 `s3Crypto.ts`，读写换密文在 `s3Client.ts` 的 `crypt`）。
 *
 * 布局：明文时代的一切在 `<prefix>v1/`；加密后全部在 `<prefix>v2/<逐段密文>`，调用方仍用 `v1/...` 的逻辑名（s3Client 换）。
 * 所以本机的同步状态（sync.db、s3-sync-state.json）对加密后的桶照样成立 —— v2 是 v1 逐字节的密文镜像，不用重新整份传。
 *
 * ## 门禁（`gateEncryption`，每次取同步凭证都过一遍）
 *   · 本机有钥匙：云端 keycheck 必须存在且对得上（keyId + check 都对），迁移完成标记（加密的 `.kirolex-encryption-ready.json`）必须在 →
 *     凭证挂上 `crypt`，之后所有读写只走 v2。keycheck 对不上 → **拒绝读写**（「本机的加密密钥和云端不一致」），不许覆盖。
 *     keycheck 没有 / 迁移没做完 → 暂停同步，等迁移。
 *   · 本机没钥匙：云端有 keycheck → 暂停所有同步，等输入恢复码（**不许回退去写 v1**）；没有 → 明文照旧（加密默认关）。
 *
 * ## 迁移（`migrateToEncrypted`，可中断、可重跑）
 *   逐个对象：读 v1 明文 → 加密写 v2（If-None-Match: *；已经有了且解密后一致 = skipped）→ 下载回来解密、和原文逐字节比对通过才算 migrated。
 *   比对通过的记进本机的迁移记录（key → v1 的 ETag）。全部通过才写迁移完成标记（之后这个桶切到 v2）。
 *   删 v1 明文（`deleteV1Plaintext`）单独做：每个 v1 对象都必须在记录里、ETag 没变（迁移之后没人改过），v2 那份存在且解得开 ——
 *   任何一个不满足就一个都不删。每个对象一行 `encmigrate key=<明文名> ok|skip|fail(原因)`。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  type S3Creds, type S3Crypt, getKeycheck, putKeycheck, getObjectMeta, putObjectMetaIfEtag, getObjectIfExists, getObjectWithEtag, putObjectIf, putObjectIfEtag, listObjects,
  deleteObjectIf, deleteObjectVersion, deleteObjectVersionIf, listObjectVersions, listVersionedKeys,
} from './s3Client.ts';
import { type DerivedKeys, ENC_LAYOUT, KEYCHECK_NAME, buildKeycheck, keycheckMatches } from './s3Crypto.ts';
import { joinPrefix, LAYOUT } from './s3Sync.ts';
import { RoundAbandoned } from './syncRound.ts';

/** 逻辑名（`v1/` 之后那段）：这个对象在，说明迁移全部比对通过、这个桶已经切到加密格式。 */
export const READY_REL = '.kirolex-encryption-ready.json';

export function cryptFor(keys: DerivedKeys, prefix?: string): S3Crypt {
  return { keys, logicalRoot: `${joinPrefix(prefix)}${LAYOUT}/`, physicalRoot: `${joinPrefix(prefix)}${ENC_LAYOUT}/` };
}

/** 去掉 crypt 的那份（迁移读 / 删 v1 明文用；加密打开后它写不了，见 s3Client 的 `setEncryptionRequired`）。 */
export function plainView(creds: S3Creds): S3Creds {
  const { crypt: _drop, ...rest } = creds;
  return rest;
}

export function withCrypt(creds: S3Creds, keys: DerivedKeys, prefix?: string): S3Creds {
  return { ...creds, crypt: cryptFor(keys, prefix) };
}

export type CloudKeyState = 'none' | 'match' | 'mismatch';

export async function cloudKeyState(creds: S3Creds, prefix: string | undefined, keys: DerivedKeys | null): Promise<{ state: CloudKeyState; exists: boolean }> {
  const raw = await getKeycheck(plainView(creds), `${joinPrefix(prefix)}${ENC_LAYOUT}/`);
  if (!raw) return { state: 'none', exists: false };
  if (!keys) return { state: 'mismatch', exists: true };
  return { state: keycheckMatches(keys, raw) ? 'match' : 'mismatch', exists: true };
}

export type GateState = 'off' | 'on' | 'need-key' | 'mismatch' | 'needs-migration' | 'key-error';

export interface GateResult { state: GateState; creds?: S3Creds; problem?: string }

/** 界面 / 错误里用的固定说法（翻译在 uiTextZh）。 */
export const MSG = {
  mismatch: 'The encryption key on this computer does not match the cloud backup. Nothing is read or written until you enter the right recovery code.',
  needKey: 'The cloud backup is encrypted. Enter the recovery code in Settings → Backup → Client-side encryption; S3 sync is paused on this computer until then.',
  needsMigration: 'Client-side encryption is on but the cloud backup has not been fully migrated yet. Run "Migrate to the encrypted format" in Settings → Backup; S3 sync is paused until it succeeds.',
} as const;

/**
 * 取同步凭证之后过一遍：该挂 crypt 就挂上，该停就给 problem。
 * `keys` = 本机钥匙（没有 = null；有但解不开由调用方给 keyError）。
 */
export async function gateEncryption(creds: S3Creds, prefix: string | undefined, keys: DerivedKeys | null, opts: { keyError?: string; tr?: (s: string) => string } = {}): Promise<GateResult> {
  const t = opts.tr || ((s: string) => s);
  if (opts.keyError) return { state: 'key-error', problem: opts.keyError };
  const kc = await cloudKeyState(creds, prefix, keys);
  if (!keys) return kc.exists ? { state: 'need-key', problem: t(MSG.needKey) } : { state: 'off', creds };
  if (kc.state === 'mismatch') return { state: 'mismatch', problem: t(MSG.mismatch) };
  if (kc.state === 'none') return { state: 'needs-migration', problem: t(MSG.needsMigration) };
  const enc = withCrypt(creds, keys, prefix);
  const ready = await getObjectIfExists(enc, `${enc.crypt!.logicalRoot}${READY_REL}`);
  if (!ready) return { state: 'needs-migration', problem: t(MSG.needsMigration) };
  return { state: 'on', creds: enc };
}

/**
 * **门禁结果缓存**：只缓存 'on'（已经确认云端 keycheck 对得上、迁移已完成 —— 这个状态不会被别的电脑撤回：keycheck 不许覆盖）。
 * **'off' 永远不缓存**：别的电脑随时可能建立 keycheck、迁到加密格式；拿一分钟前的「没加密」放行新一轮，就会继续往 v1 传明文。
 * 所以没开加密时每次取同步凭证都重新看一眼云端 keycheck（一个很小的 GET）。
 */
export class EncryptionGate {
  private cache: { target: string; at: number } | null = null;
  private readonly onTtlMs: number;
  private readonly now: () => number;
  constructor(onTtlMs = 5 * 60_000, now: () => number = Date.now) {
    this.onTtlMs = onTtlMs;
    this.now = now;
  }

  async check(creds: S3Creds, prefix: string | undefined, keys: DerivedKeys | null, opts: { target: string; keyError?: string; tr?: (s: string) => string }): Promise<GateResult & { cached?: boolean }> {
    const target = `${opts.target}:${keys ? keys.keyId.toString('hex') : '-'}`;
    const hit = this.cache;
    if (keys && !opts.keyError && hit && hit.target === target && this.now() - hit.at < this.onTtlMs) {
      return { state: 'on', creds: withCrypt(creds, keys, prefix), cached: true };
    }
    const g = await gateEncryption(creds, prefix, keys, opts);
    this.cache = g.state === 'on' ? { target, at: this.now() } : null;
    return g;
  }

  clear(): void { this.cache = null; }
}

/* ── 迁移记录（本机，按备份目标一份） ─────────────────────────────────────── */

export interface MigrateRecord { keyId: string; objects: Record<string, string>; at?: number; deletedAt?: number }

export function readRecord(file: string, keyId: string): MigrateRecord {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (j?.keyId === keyId && j.objects && typeof j.objects === 'object') return j;
  } catch { /* 没有 / 坏了 = 空 */ }
  return { keyId, objects: {} };
}

export function writeRecord(file: string, rec: MigrateRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(rec));
  fs.renameSync(tmp, file);
}

/**
 * 迁移记录在云端的那份（逻辑名，经 crypt 加密存进 v2/）—— **所有电脑共用**：A 机跑的迁移，B 机判断「新写的明文」时读这份。
 * 2026-12-17：Mac 上迁移 2590 个、Windows 没跑迁移也没有本机记录，把 v1/ 下全部 2590 个当成「有电脑在写明文」。
 */
export const RECORD_REL = '.kirolex-encmigrate-record.json';

/**
 * **共用的迁移记录**：云端那份是准的，本机文件只作缓存。
 *   · 读：云端有 → 用它（顺手写本机缓存）；云端没有、本机有（这个修复之前跑的迁移）→ 用本机那份，下次 save 时传上去。
 *   · 写：按读到的 ETag 条件写；被别的电脑抢先写过 → 重读云端那份，把这次的增删（set / remove）再套上去重试。
 */
export class SharedRecord {
  rec: MigrateRecord;
  private etag: string | null;
  private readonly key: string;
  private readonly file: string;
  private readonly sets = new Map<string, string>();
  private readonly dels = new Set<string>();

  private constructor(rec: MigrateRecord, etag: string | null, key: string, file: string) {
    this.rec = rec;
    this.etag = etag;
    this.key = key;
    this.file = file;
  }

  static async load(enc: S3Creds, file: string, keyId: string): Promise<SharedRecord> {
    const key = `${enc.crypt!.logicalRoot}${RECORD_REL}`;
    const got = await getObjectWithEtag(enc, key);
    const cloud = got ? parseRecord(got.body, keyId) : null;
    const local = readRecord(file, keyId);
    const sr = new SharedRecord(cloud || local, got ? got.etag : null, key, file);
    if (cloud) { try { writeRecord(file, cloud); } catch { /* 缓存写不进去不要紧 */ } }
    else for (const [k, v] of Object.entries(local.objects)) sr.sets.set(k, v);   // 本机那份（老迁移）：下次 save 传上去
    return sr;
  }

  /** 有还没写上云的改动（含「云端没有、本机老迁移的那份」）。 */
  get pending(): boolean { return this.sets.size > 0 || this.dels.size > 0; }

  set(k: string, v: string): void { this.rec.objects[k] = v; this.sets.set(k, v); this.dels.delete(k); }
  remove(k: string): void { delete this.rec.objects[k]; this.dels.add(k); this.sets.delete(k); }

  async save(enc: S3Creds): Promise<void> {
    try { writeRecord(this.file, this.rec); } catch { /* 缓存 */ }
    for (let i = 0; i < 6; i++) {
      const r = await putObjectIfEtag(enc, this.key, Buffer.from(JSON.stringify(this.rec)), 'application/json', this.etag ? { ifMatch: this.etag } : { ifNoneMatch: '*' });
      if (r.ok) {
        this.etag = r.etag;
        this.sets.clear();
        this.dels.clear();
        try { writeRecord(this.file, this.rec); } catch { /* 缓存 */ }
        return;
      }
      const got = await getObjectWithEtag(enc, this.key);
      const base = (got && parseRecord(got.body, this.rec.keyId)) || { keyId: this.rec.keyId, objects: {} };
      for (const [k, v] of this.sets) base.objects[k] = v;
      for (const k of this.dels) delete base.objects[k];
      base.at = Math.max(Number(base.at) || 0, Number(this.rec.at) || 0) || undefined;
      base.deletedAt = Math.max(Number(base.deletedAt) || 0, Number(this.rec.deletedAt) || 0) || undefined;
      this.rec = base;
      this.etag = got ? got.etag : null;
    }
    throw new Error('the shared migration record kept changing under concurrent updates; try again');
  }
}

function parseRecord(body: Buffer, keyId: string): MigrateRecord | null {
  try {
    const j = JSON.parse(body.toString('utf-8'));
    if (j?.keyId === keyId && j.objects && typeof j.objects === 'object') return j;
  } catch { /* 坏了 = 当没有 */ }
  return null;
}

/* ── 迁移 ─────────────────────────────────────────────────────────────── */

export interface EncMigrateSummary {
  ok: boolean;
  migrated: number;
  skipped: number;
  failed: Array<{ key: string; why: string }>;
  /** 删 v1 那一步删掉了几个 */
  deleted?: number;
  notes?: string[];
  error?: string;
}

export interface EncMigrateOpts {
  creds: S3Creds;
  keys: DerivedKeys;
  prefix?: string;
  recordFile: string;
  log: (level: 'info' | 'warn', msg: string) => void;
  /** 只迁这些逻辑 key（「把这些也迁过来」）；不给 = v1 下全部 */
  only?: Set<string>;
  concurrency?: number;
}

const sameMeta = (a: Record<string, string>, b: Record<string, string>): boolean => {
  const ka = Object.keys(a).sort();
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
};

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  let abort: unknown = null;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length && !abort) {
      const x = items[i++];
      try { await fn(x); } catch (err) { abort = err; }
    }
  }));
  if (abort) throw abort;
}

/** 确认 / 建立 keycheck。云端已有别的钥匙的 → 'mismatch'（不覆盖）。 */
export async function ensureKeycheck(creds: S3Creds, prefix: string | undefined, keys: DerivedKeys, create: boolean): Promise<'ok' | 'mismatch' | 'missing'> {
  const plain = plainView(creds);
  const root = `${joinPrefix(prefix)}${ENC_LAYOUT}/`;
  const raw = await getKeycheck(plain, root);
  if (raw) return keycheckMatches(keys, raw) ? 'ok' : 'mismatch';
  if (!create) return 'missing';
  if (await putKeycheck(plain, root, Buffer.from(JSON.stringify(buildKeycheck(keys)))) === 'ok') return 'ok';
  const again = await getKeycheck(plain, root);   // 同时有人写了：再核一遍
  return again && keycheckMatches(keys, again) ? 'ok' : 'mismatch';
}

export async function migrateToEncrypted(o: EncMigrateOpts): Promise<EncMigrateSummary> {
  const sum: EncMigrateSummary = { ok: false, migrated: 0, skipped: 0, failed: [] };
  const plain = plainView(o.creds);
  const enc = withCrypt(plain, o.keys, o.prefix);
  const root = enc.crypt!.logicalRoot;
  const kc = await ensureKeycheck(plain, o.prefix, o.keys, true);
  if (kc !== 'ok') { sum.error = MSG.mismatch; o.log('warn', 'encmigrate 中止：本机的加密密钥和云端 keycheck 不一致'); return sum; }
  /* 迁移记录写进云端（加密），别的电脑判断「新写的明文」时读它；本机文件只作缓存 */
  const sr = await SharedRecord.load(enc, o.recordFile, o.keys.keyId.toString('hex'));
  const all = (await listObjects(plain, root)).filter((x) => !o.only || o.only.has(x.key));
  let sinceSave = 0;
  let saving: Promise<void> = Promise.resolve();
  /* 排成一队写（并发的几路迁移不会同时写记录）；写不进去只记日志，本机缓存照样有 —— 这一轮被放弃时下面每个请求都会自己抛 */
  const save = (): Promise<void> => (saving = saving.then(() => sr.save(enc)).catch((err: any) => {
    if (!(err instanceof RoundAbandoned)) o.log('warn', `encmigrate 迁移记录写不进云端：${err?.message || err}`);
  }));
  await pool(all, o.concurrency ?? 4, async (obj) => {
    const name = obj.key.slice(joinPrefix(o.prefix).length);
    let status: 'ok' | 'skip' | 'fail' = 'fail';
    let why = '';
    try {
      const src = await getObjectMeta(plain, obj.key);
      if (!src) { why = 'listed in v1 but could not be downloaded'; }   // 不当 skipped：漏一个也不许写迁移完成标记
      else {
        const put = await putObjectMetaIfEtag(enc, obj.key, src.body, 'application/octet-stream', src.meta, { ifNoneMatch: '*' });
        /*
          读回比对失败时的清理**只针对这次自己传上去的那一份**：上传成功（不是 conflict）、按这次写入的 ETag 条件删 ——
          原本就在的 v2 对象（conflict）一律不删、只报失败；别的电脑在这期间更新过 → 条件对不上 → 保留。
        */
        const cleanupOwn = async (): Promise<void> => {
          if (!put.ok || !put.etag) return;
          try {
            const r = await deleteObjectIf(enc, obj.key, put.etag);
            if (r !== 'ok') o.log('warn', `encmigrate key=${name} 读回不一致的那份没清（${r === 'conflict' ? '期间被别的设备更新过，保留新版本' : '存储不认条件删除，保留'}）`);
          } catch (err: any) {
            if (err instanceof RoundAbandoned) throw err;
          }
        };
        let back: Awaited<ReturnType<typeof getObjectMeta>> = null;
        try { back = await getObjectMeta(enc, obj.key); } catch (err: any) {
          if (err instanceof RoundAbandoned) throw err;
          why = String(err?.message || err).split('\n')[0];
          if (put.ok) await cleanupOwn();
          else why = `v2 already has an object that cannot be read with this key: ${why}`;
        }
        if (!why) {
          const same = !!back && back.body.equals(src.body) && sameMeta(back.meta, src.meta);
          if (same) {
            status = put.ok ? 'ok' : 'skip';
            sr.set(obj.key, src.etag);
          } else if (!put.ok) {
            why = 'v2 already has different content';
          } else {
            why = back ? 'read-back mismatch' : 'missing in v2 after upload';
            await cleanupOwn();
          }
        }
      }
    } catch (err: any) {
      if (err instanceof RoundAbandoned) throw err;
      why = String(err?.message || err).split('\n')[0];
    }
    if (status === 'ok') sum.migrated++;
    else if (status === 'skip') sum.skipped++;
    else sum.failed.push({ key: name, why });
    o.log(status === 'fail' ? 'warn' : 'info', `encmigrate key=${name} ${status === 'fail' ? `fail(${why})` : status}${status === 'skip' && why ? `(${why})` : ''}`);
    if (++sinceSave >= 50) { sinceSave = 0; void save(); }
  });
  sr.rec.at = Date.now();
  await save();
  if (!sum.failed.length) {
    /* 全部比对通过 → 这个桶切到加密格式（别的电脑导入钥匙后看到它才开始用 v2） */
    await putObjectIf(enc, `${root}${READY_REL}`, Buffer.from(JSON.stringify({ format: 2, at: Date.now() })), 'application/json', { ifNoneMatch: '*' });
  }
  sum.ok = !sum.failed.length;
  o.log(sum.ok ? 'info' : 'warn', `encmigrate 汇总：迁移 ${sum.migrated}、跳过 ${sum.skipped}、失败 ${sum.failed.length}`);
  return sum;
}

/**
 * **删 v1 明文**：先逐个核对（在迁移记录里、ETag 没变、v2 那份在且解得开），全部通过才删；任何一个不满足 → 一个都不删。
 *
 * 删的范围按**版本列表**枚举整个 v1/（不只是 ListObjects 看得见的）：桶开着版本控制时，当前是删除标记、只剩历史版本的对象
 * 在普通列表里看不见，但明文还在。每个 key 的所有版本都删 —— 包括 versionId=null（开版本控制之前传的那一版）和删除标记。
 * 版本列表读不了（缺 s3:ListBucketVersions）→ 确认不了有没有遗留，一个都不删、报错。
 * 某个 key 的版本没删干净 → 算失败、留在迁移记录里（可以重试）。最后再按版本列表核一遍 v1/ 下一个版本都不剩才算成功。
 */
export async function deleteV1Plaintext(o: EncMigrateOpts): Promise<EncMigrateSummary> {
  const sum: EncMigrateSummary = { ok: false, migrated: 0, skipped: 0, failed: [], deleted: 0, notes: [] };
  const plain = plainView(o.creds);
  const enc = withCrypt(plain, o.keys, o.prefix);
  const root = enc.crypt!.logicalRoot;
  const nameOf = (key: string): string => key.slice(joinPrefix(o.prefix).length);
  const fail = (key: string, why: string): void => { sum.failed.push({ key: nameOf(key), why }); o.log('warn', `encmigrate key=${nameOf(key)} fail(${why})`); };
  const errText = (err: any): string => String(err?.message || err).split('\n')[0];
  const kc = await ensureKeycheck(plain, o.prefix, o.keys, false);
  if (kc !== 'ok') { sum.error = kc === 'mismatch' ? MSG.mismatch : MSG.needsMigration; return sum; }
  if (!await getObjectIfExists(enc, `${root}${READY_REL}`)) { sum.error = MSG.needsMigration; return sum; }
  /* 迁移记录读云端共用的那份（别的电脑跑的迁移这里也认） */
  const sr = await SharedRecord.load(enc, o.recordFile, o.keys.keyId.toString('hex'));
  const rec = sr.rec;
  const all = await listObjects(plain, root);
  /* 版本列表：包括只剩历史版本 / 删除标记的 key。读不了 = 确认不了，不删 */
  let versioned: string[];
  try { versioned = await listVersionedKeys(plain, root, 1000); } catch (err: any) {
    if (err instanceof RoundAbandoned) throw err;
    sum.error = VERSIONS_UNVERIFIED;
    sum.notes!.push(errText(err));
    o.log('warn', `encmigrate 删除 v1 明文：版本列表读不了，一个都没删（${errText(err)}）`);
    return sum;
  }
  await pool(all, o.concurrency ?? 4, async (obj) => {
    let why = '';
    if (rec.objects[obj.key] !== obj.etag) why = rec.objects[obj.key] ? 'changed in v1 since it was migrated' : 'not migrated yet';
    else {
      try {
        if (!await getObjectMeta(enc, obj.key)) why = 'missing in v2';
      } catch (err: any) {
        if (err instanceof RoundAbandoned) throw err;
        why = `v2 copy unreadable: ${errText(err)}`;
      }
    }
    if (why) fail(obj.key, why);
  });
  if (sum.failed.length) {
    o.log('warn', `encmigrate 删除 v1 明文：${sum.failed.length} 个没核对通过，一个都没删`);
    return sum;
  }
  const current = new Map(all.map((x) => [x.key, x]));
  /* 只剩历史版本的（当前是删除标记）：内容早被删掉了，没有要核对的 v2 副本，只清版本 */
  const historyOnly = versioned.filter((k) => !current.has(k));
  const cleaned = new Set<string>();
  /*
    **只删固定下来的那些版本**：每个 key 删之前先拍一份版本快照（pinned），之后只按快照里的版本 ID 删 ——
    旧电脑在删的过程中新写的版本 ID 不在快照里，永远不会被删；删完发现有这种新版本 → 保留、算失败、提示重新迁移。
      · 当前对象：快照里最新那版必须就是迁移比对过的那版（ETag 一致），不然不删；
      · 只剩历史版本的：快照里最新的必须是删除标记，不然说明又被写了，不删；
      · versionId=null 那版（没开版本控制的桶 / 开之前写的）：它是最新版时按 ETag 条件删（别人改过 → 412 不删）；
        是历史版本时，删之前再核一次它还不是最新版（暂停版本控制的桶里新写会覆盖 null 版本），并且先于其他版本删；
      · 删完剩下的只有不在快照里的删除标记（条件删时打的）→ 删掉（删除标记里没有内容）。
  */
  await pool([...all.map((x) => x.key), ...historyOnly], o.concurrency ?? 4, async (key) => {
    try {
      const obj = current.get(key);
      const pinned = await listObjectVersions(plain, key);
      const pinnedIds = new Set(pinned.map((v) => v.versionId));
      const latest = pinned.find((v) => v.isLatest) || pinned[0];
      if (obj) {
        if (!latest) { fail(key, 'not found in the version list'); return; }
        if (latest.isDeleteMarker || (latest.etag && obj.etag && !sameEtag(latest.etag, obj.etag))) { fail(key, NEW_CONTENT); return; }
      } else if (latest && !latest.isDeleteMarker) { fail(key, NEW_CONTENT); return; }
      const nullPinned = pinned.find((v) => v.versionId === 'null' && !v.isDeleteMarker);
      /*
        versionId=null 的内容版本**只用原子的 ETag 条件删**：没开 / 暂停版本控制的桶里新写会覆盖同一个 null 版本，先查再删挡不住。
        条件删除不受支持 → 保留、报失败，绝不退回直接删。
      */
      if (obj && latest.versionId === 'null') {
        const r = obj.etag ? await deleteObjectIf(plain, key, obj.etag) : 'unsupported';
        if (r === 'unsupported') { fail(key, COND_DELETE_UNSUPPORTED); return; }
        if (r === 'conflict') { fail(key, NEW_CONTENT); return; }
      }
      if (nullPinned) {
        const nul = (await listObjectVersions(plain, key)).find((v) => v.versionId === 'null');
        if (nul && !nul.isDeleteMarker) {
          const etag = nullPinned.etag || (obj && latest.versionId === 'null' ? obj.etag : '');
          const r = etag ? await deleteObjectVersionIf(plain, key, 'null', etag) : 'unsupported';
          if (r === 'unsupported') { fail(key, COND_DELETE_UNSUPPORTED); return; }
          if (r === 'conflict') { fail(key, NEW_CONTENT); return; }
        }
        /* 剩下的 null 删除标记不动：里面没有内容，而它也可能在下一刻被新写覆盖，没法原子地核对 */
      }
      /* 真实版本 ID 唯一、不会被覆盖：按快照里的 ID 删 */
      for (const v of pinned) if (v.versionId && v.versionId !== 'null') await deleteObjectVersion(plain, key, v.versionId);
      /* 删完核一遍：快照里的还在 = 没删掉；不在快照里的内容版本（含覆盖进来的新 null 版本）= 新写的，保留 */
      const verdict = (left: Array<{ versionId: string; isDeleteMarker?: boolean; etag?: string }>): string => {
        for (const v of left) {
          if (v.isDeleteMarker) continue;
          if (v.versionId === 'null') return nullPinned?.etag && v.etag && sameEtag(v.etag, nullPinned.etag) ? 'old version still in the bucket' : NEW_CONTENT;
          return pinnedIds.has(v.versionId) ? 'old version still in the bucket' : NEW_CONTENT;
        }
        return '';
      };
      const left = await listObjectVersions(plain, key);
      const why = verdict(left);
      if (why) { fail(key, why); return; }
      /* 剩下只有删除标记：真实 ID 的删掉（里面没有内容，ID 不会被别的写入复用），null 删除标记留着 */
      for (const v of left) if (v.isDeleteMarker && v.versionId && v.versionId !== 'null') await deleteObjectVersion(plain, key, v.versionId);
      const after = verdict(await listObjectVersions(plain, key));
      if (after) { fail(key, after); return; }
      cleaned.add(key);
      sum.deleted!++;
      o.log('info', `encmigrate key=${nameOf(key)} deleted${obj ? '' : '（只剩历史版本）'}`);
    } catch (err: any) {
      if (err instanceof RoundAbandoned) throw err;
      fail(key, /AccessDenied|NotImplemented/.test(errText(err)) ? `${VERSIONS_UNVERIFIED}: ${errText(err)}` : errText(err));
    }
  });
  /* 最后整个 v1/ 再按版本列表核一遍：还有任何版本（包括删的时候别的电脑新写的）都不算成功 */
  try {
    for (const k of await listVersionedKeys(plain, root, 1000)) {
      if (sum.failed.some((f) => f.key === nameOf(k))) continue;
      /* 只剩 null 删除标记（没有内容、没法原子删）不算遗留明文 */
      if ((await listObjectVersions(plain, k)).every((v) => v.isDeleteMarker && v.versionId === 'null')) continue;
      if (cleaned.delete(k)) sum.deleted!--;
      fail(k, 'still has versions in v1 after deleting');
    }
  } catch (err: any) {
    if (err instanceof RoundAbandoned) throw err;
    sum.error = VERSIONS_UNVERIFIED;
    sum.notes!.push(errText(err));
  }
  /* 迁移记录只去掉清干净的；没清干净的留着（界面据此还能点「删除 v1 明文」重试），只剩历史版本的记成 '' */
  for (const k of cleaned) sr.remove(k);
  for (const f of sum.failed) {
    const k = `${joinPrefix(o.prefix)}${f.key}`;
    if (!(k in sr.rec.objects)) sr.set(k, '');
  }
  sr.rec.deletedAt = Date.now();
  try { await sr.save(enc); } catch (err: any) {
    if (err instanceof RoundAbandoned) throw err;
    o.log('warn', `encmigrate 迁移记录写不进云端：${err?.message || err}`);
  }
  sum.ok = !sum.failed.length && !sum.error;
  o.log(sum.ok ? 'info' : 'warn', `encmigrate 删除 v1 明文：清掉 ${sum.deleted} 个 key 的全部版本、失败 ${sum.failed.length}${sum.error ? `；${sum.error}` : ''}`);
  return sum;
}

/** 删的过程中旧电脑往 v1 新写了内容：保留、算失败（迁移记录对不上 → 设置页「有电脑还在写明文」→「把这些也迁过来」）。 */
/** 存储不认带 ETag 的条件删除：versionId=null 那版没法安全删，保留、报失败。 */
export const COND_DELETE_UNSUPPORTED = 'this storage does not support conditional deletes (If-Match), so the version without a version ID cannot be deleted safely; it was kept';

export const NEW_CONTENT = 'new content was written to v1 after it was migrated; it was kept. Migrate it again ("Migrate these too"), then delete';

const sameEtag = (a: string, b: string): boolean => a.replace(/^W\//, '').replace(/"/g, '') === b.replace(/^W\//, '').replace(/"/g, '');

/** 版本清理确认不了时的说法（翻译在 uiTextZh）。 */
export const VERSIONS_UNVERIFIED = 'Could not confirm that no old plaintext versions remain under v1/ (needs s3:ListBucketVersions / s3:DeleteObjectVersion). Those objects stay on the list; run the deletion again after fixing the permissions.';

/** 迁移之后又往 v1/ 写的一个明文对象：key、写入时间（S3 的 LastModified）、来自哪台设备（认得出来才有）。 */
export interface StrayPlaintext { key: string; lastModified: string; device?: string }

export interface V1Plaintext {
  /** 迁移前就有、已经迁过去的明文（还没删）—— 不是警告，可以在备份设置里删 */
  leftover: string[];
  /** 迁移之后又有电脑往 v1/ 写的 —— 警告 */
  stray: StrayPlaintext[];
  /** 看 v1/catalog.json 的设备清单：迁移之后还在往 v1 同步的设备（显示名） */
  writers: string[];
}

/** 从 key 里认设备：会话增量日志 `sessions/<id>/log/<设备>/…`、冲突旁路 `conflicts/<id>/<设备>/…`。 */
function deviceOfKey(rel: string): string | null {
  const m = /^sessions\/[^/]+\/log\/([^/]+)\//.exec(rel) || /^conflicts\/[^/]+\/([^/]+)\//.exec(rel);
  return m ? m[1] : null;
}

/**
 * **v1/ 下的明文分两种**（2026-12-17 误报：Windows 没跑迁移、没有本机记录，把 Mac 迁过的 2590 个全报成「有电脑在写明文」）：
 *   · 迁移前留下的（leftover）：在**云端共用的迁移记录**里、ETag 没变；或者 LastModified 早于 keycheck 创建时刻、v2 里有对应的加密对象
 *     （记录还没传上云的老迁移也认得出来）；
 *   · 迁移之后新写的（stray）：其余的 —— 带上写入时间和设备（key 里认得出就用 key 的，不然看 v1/catalog.json 里迁移后还在同步的设备）。
 */
export async function classifyV1Plaintext(creds: S3Creds, prefix: string | undefined, keys: DerivedKeys, recordFile: string): Promise<V1Plaintext> {
  const plain = plainView(creds);
  const enc = withCrypt(plain, keys, prefix);
  const head = joinPrefix(prefix);
  const sr = await SharedRecord.load(enc, recordFile, keys.keyId.toString('hex'));
  /* 云端还没有、本机有（这个修复之前在本机跑的迁移）：传上去，别的电脑从此也认得 */
  if (sr.pending) {
    try { await sr.save(enc); } catch (err: any) { if (err instanceof RoundAbandoned) throw err; }
  }
  const all = await listObjects(plain, `${head}${LAYOUT}/`);
  const kcAt = Date.parse((await listObjects(plain, `${head}${ENC_LAYOUT}/${KEYCHECK_NAME}`)).find((x) => x.key === `${head}${ENC_LAYOUT}/${KEYCHECK_NAME}`)?.lastModified || '') || 0;
  let v2: Set<string> | null = null;
  const leftover: string[] = [];
  const fresh: typeof all = [];
  for (const o of all) {
    if (sr.rec.objects[o.key] && o.etag && sameEtag(sr.rec.objects[o.key], o.etag)) { leftover.push(o.key); continue; }
    const at = Date.parse(o.lastModified) || 0;
    if (kcAt && at && at < kcAt) {
      v2 ??= new Set((await listObjects(enc, `${head}${LAYOUT}/`)).map((x) => x.key));
      if (v2.has(o.key)) { leftover.push(o.key); continue; }
    }
    fresh.push(o);
  }
  if (!fresh.length) return { leftover, stray: [], writers: [] };
  /* 设备名：v1/catalog.json（还没更新的电脑照旧写它）里的设备清单；迁移之后还同步过的 = 还在写 v1 的 */
  const names = new Map<string, string>();
  const writers: string[] = [];
  try {
    const raw = await getObjectIfExists(plain, `${head}${LAYOUT}/catalog.json`);
    const devices = raw ? (JSON.parse(raw.toString('utf-8'))?.devices || {}) : {};
    for (const [id, d] of Object.entries<any>(devices)) {
      const label = String(d?.host || id);
      names.set(id, label);
      if (kcAt && Number(d?.syncedAt) >= kcAt) writers.push(label);
    }
  } catch (err: any) {
    if (err instanceof RoundAbandoned) throw err;
  }
  const stray = fresh.map((o) => {
    const dev = deviceOfKey(o.key.slice(`${head}${LAYOUT}/`.length));
    const device = dev ? (names.get(dev) || dev) : writers.length === 1 ? writers[0] : undefined;
    return { key: o.key, lastModified: o.lastModified, ...(device ? { device } : null) };
  });
  return { leftover, stray, writers };
}

/** 迁移之后又往 v1/ 写的那些（「把这些也迁过来」只迁它们）。返回逻辑 key。 */
export async function findStrayPlaintext(creds: S3Creds, prefix: string | undefined, keys: DerivedKeys, recordFile: string): Promise<string[]> {
  return (await classifyV1Plaintext(creds, prefix, keys, recordFile)).stray.map((s) => s.key);
}
