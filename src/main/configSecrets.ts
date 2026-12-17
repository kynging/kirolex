/**
 * **config.json 里的凭证进钥匙串**（2026-12-17）。
 *
 * config.json 里凡是凭证类字段（表 `CONFIG_SECRET_FIELDS`）不留明文：值经 Electron `safeStorage` 加密（macOS 落在 Keychain
 * 保护的密钥下、Windows DPAPI、Linux keyring），config.json 里只留密文（`<字段>Cipher`）—— 离开这台机器的钥匙串就解不开。
 * S3 的 Secret Access Key 原来就是这样存的（`secretCipher`）；这里把 Access Key ID 也收进来，以后的 token 加一行表项即可。
 *
 * - 读：`revealSection` 把密文解回内存里的明文字段（调用方照旧读 `cfg.accessKeyId`，其他代码一行不改）；
 * - 写：`sealSection` 把明文字段换成密文再落盘；
 * - 启动：`migrateConfigSecrets` 把已有的明文迁过去。**safeStorage 不可用时保持原样**（不删、不改），
 *   返回 `pending` 让界面提示「还有明文凭证没能收进钥匙串」—— 不能为了"不留明文"把用户的凭证弄丢。
 *
 * 纯函数，加解密由 index.ts 注入（这里不 import electron，测试用假的）。
 */

export interface SecretBox {
  available: () => boolean;
  /** 明文 → 可以写进 JSON 的密文（base64） */
  encrypt: (plain: string) => string;
  /** 解不开返回 ''（换了机器 / 钥匙串被重置） */
  decrypt: (cipher: string) => string;
}

export interface SecretField {
  section: string;
  /** 内存里的明文字段名 */
  field: string;
  /** config.json 里的密文字段名 */
  cipher: string;
  /** 读的时候要不要解回明文字段（`secretAccessKey` 不解：用的地方自己按需解 `secretCipher`，明文不在内存里常驻） */
  reveal: boolean;
}

export const CONFIG_SECRET_FIELDS: readonly SecretField[] = [
  { section: 's3Sync', field: 'accessKeyId', cipher: 'accessKeyIdCipher', reveal: true },
  { section: 's3Sync', field: 'secretAccessKey', cipher: 'secretCipher', reveal: false },
];

const fieldsOf = (section: string) => CONFIG_SECRET_FIELDS.filter((f) => f.section === section);
const hasPlain = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** 读：密文解回明文字段（只给 `reveal` 的那些）。不改传进来的对象。 */
export function revealSection<T extends Record<string, any>>(section: string, obj: T, box: SecretBox): T {
  if (!obj || typeof obj !== 'object') return obj;
  let out: any = null;
  for (const f of fieldsOf(section)) {
    if (!f.reveal || hasPlain(obj[f.field]) || !hasPlain(obj[f.cipher])) continue;
    let plain = '';
    try { plain = box.decrypt(obj[f.cipher]); } catch { plain = ''; }
    /* 解不开（换了机器 / 钥匙串暂时打不开）：字段留空缺 —— 之后保存别的设置时密文原样留着，不会被当成「清空」删掉 */
    if (!plain) continue;
    out ??= { ...obj };
    out[f.field] = plain;
  }
  return out ?? obj;
}

/**
 * 写：明文字段换成密文。safeStorage 不可用 → 明文原样留着（和以前一样能用），`pending` 里列出来。
 * 明文是空串 = 用户清掉了 → 密文也删掉。
 */
export function sealSection<T extends Record<string, any>>(section: string, obj: T, box: SecretBox): { value: T; sealed: string[]; pending: string[] } {
  const sealed: string[] = [];
  const pending: string[] = [];
  if (!obj || typeof obj !== 'object') return { value: obj, sealed, pending };
  const out: any = { ...obj };
  const ok = (() => { try { return box.available(); } catch { return false; } })();
  for (const f of fieldsOf(section)) {
    if (!(f.field in out)) continue;
    const v = out[f.field];
    if (!hasPlain(v)) {
      /* 空的明文字段：reveal 出来的空值 / 用户清空 —— 不落盘；reveal 的字段清空时密文跟着删 */
      delete out[f.field];
      if (f.reveal && v === '') delete out[f.cipher];
      continue;
    }
    if (!ok) { pending.push(`${section}.${f.field}`); continue; }
    out[f.cipher] = box.encrypt(v.trim());
    delete out[f.field];
    sealed.push(`${section}.${f.field}`);
  }
  return { value: out, sealed, pending };
}

/** 整份 config 里还有哪些明文凭证（`section.field`） */
export function plaintextSecrets(cfg: any): string[] {
  const out: string[] = [];
  for (const f of CONFIG_SECRET_FIELDS) if (hasPlain(cfg?.[f.section]?.[f.field])) out.push(`${f.section}.${f.field}`);
  return out;
}

/** 启动时迁移：明文 → 密文。`changed` = 要写回 config.json；`pending` = 没能迁（safeStorage 不可用），原样保留。 */
export function migrateConfigSecrets(cfg: any, box: SecretBox): { cfg: any; changed: boolean; migrated: string[]; pending: string[] } {
  if (!cfg || typeof cfg !== 'object') return { cfg, changed: false, migrated: [], pending: [] };
  const plain = plaintextSecrets(cfg);
  if (!plain.length) return { cfg, changed: false, migrated: [], pending: [] };
  const next = { ...cfg };
  const migrated: string[] = [];
  const pending: string[] = [];
  for (const section of [...new Set(CONFIG_SECRET_FIELDS.map((f) => f.section))]) {
    if (!next[section] || typeof next[section] !== 'object') continue;
    if (!fieldsOf(section).some((f) => hasPlain(next[section][f.field]))) continue;
    const r = sealSection(section, next[section], box);
    if (r.sealed.length) next[section] = r.value;
    migrated.push(...r.sealed);
    pending.push(...r.pending);
  }
  return { cfg: migrated.length ? next : cfg, changed: migrated.length > 0, migrated, pending };
}
