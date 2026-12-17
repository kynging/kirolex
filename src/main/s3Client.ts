/**
 * **S3 的三个操作**（PutObject / GetObject / ListObjectsV2），直接走 https + SigV4。
 *
 * 为什么不装 SDK：见 `awsSigV4.ts` 文件头。这里只做"把请求发出去、把错误说清楚"。
 *
 * ## 错误必须说清是哪一类
 *
 * S3 的失败都是 HTTP 状态码 + 一小段 XML，而这几类的**处理方式完全不同**：
 *   · 403 `SignatureDoesNotMatch` → 代码/时钟问题，换 AKSK 没用；
 *   · 403 `AccessDenied` → 凭证或 bucket policy 问题，换代码没用；
 *   · 404 `NoSuchBucket` → 名字或 region 写错了；
 *   · 301 `PermanentRedirect` → **region 不对**（S3 会把正确的 region 放在 XML 里告诉你）。
 * 全都笼统报成"上传失败"的话，人只能一个个猜。所以 `S3Error` 带上 `code` 和 `hint`。
 */

import https from 'https';
import { signRequest } from './awsSigV4.ts';
import { tr } from './uiText.ts';
import {
  type DerivedKeys, S3CryptoError, encryptObject, decryptObject, encryptMetaValue, decryptMetaValue, encryptPath, encryptSegment, decryptPath,
  checkKeyLength, compareUtf8, OBJECT_OVERHEAD, KEYCHECK_NAME,
} from './s3Crypto.ts';

export interface S3Creds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  bucket: string;
  /** 自定义 endpoint（MinIO / S3 兼容存储）。不填按 AWS 规则拼。 */
  endpoint?: string;
  /**
   * 临时凭证（AWS profile / 默认凭证链）才有：S3 说凭证过期 / 无效时，清掉缓存重取一份（`awsProfileCreds.ts`）。
   * 参数是失败的那个 AccessKeyId —— 并发失败的请求只让缓存清一次。
   */
  refresh?: (failedKeyId: string) => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>;
  /**
   * 这份凭证所属的那一轮同步还算不算数：被看门狗放弃了就抛（`syncRound.ts` 的 `RoundAbandoned`）。
   * 每个请求**发出前、收到响应后**都调 —— 被放弃那一轮晚到的读取拿不到结果，之后的写 / 删也发不出去，
   * 不管调用它的子流程里有没有自己的 try/catch。子流程改本机文件之前用 `checkLive` 再核对一次。
   */
  live?: () => void;
  /** 真有数据在流动时调（上传分块交给系统后 / 下载每收到一块）—— 同步那一轮接到看门狗上：正常在传的大文件不算卡住。 */
  progress?: () => void;
  /**
   * **客户端加密**（`s3Crypto.ts`）：挂着它，调用方照旧用逻辑 key（`<prefix>v1/...`），这里换成 `<prefix>v2/<逐段密文>`；
   * PUT 的内容 / 元数据加密，GET 回来的解密，List 回来的名字解密、按明文重排。逻辑根之外的 key 一律拒绝。
   */
  crypt?: S3Crypt;
}

export interface S3Crypt {
  keys: DerivedKeys;
  /** 调用方看到的根：`<prefix>v1/` */
  logicalRoot: string;
  /** 桶里真实的根：`<prefix>v2/`（这一段不加密） */
  physicalRoot: string;
}

/**
 * **开了加密之后不许有明文写**：本机有加密密钥 / 云端已经是加密格式时由 index.ts 打开。打开后没挂 `crypt` 的凭证 PUT 一律抛 ——
 * 迁移读 v1 明文用的那份凭证只读 / 删，写不了。唯一的例外是 `putKeycheck`（明文名、内容里只有 keyId 和一段密文）。
 */
let encryptionRequired = false;
export function setEncryptionRequired(on: boolean): void { encryptionRequired = on; }
export function isEncryptionRequired(): boolean { return encryptionRequired; }

function logicalRest(c: S3Crypt, key: string): string {
  if (!key.startsWith(c.logicalRoot)) throw new S3CryptoError(`refusing to access a path outside the encrypted root while encryption is on: ${key}`);
  return key.slice(c.logicalRoot.length);
}

/** 逻辑 key → 桶里的 key。超过 1024 字节抛（带上是哪个文件）。 */
export function physicalKeyOf(c: S3Crypt, key: string): { physical: string; rest: string } {
  const rest = logicalRest(c, key);
  const physical = c.physicalRoot + encryptPath(c.keys, rest);
  checkKeyLength(physical, key);
  return { physical, rest };
}

/** 列表用的前缀：完整的段加密，最后那半段（没以 / 结尾的部分）留给解密后按明文过滤。 */
function physicalListPrefix(c: S3Crypt, prefix: string): string {
  if (c.logicalRoot.startsWith(prefix)) return c.physicalRoot;
  const complete = logicalRest(c, prefix).split('/').slice(0, -1);
  return c.physicalRoot + (complete.length ? `${complete.map((s) => encryptSegment(c.keys, s)).join('/')}/` : '');
}

/** 桶里的 key → 逻辑 key。keycheck / 根之外的 → null；解不开的 → 抛（不当明文用）。 */
export function logicalKeyOf(c: S3Crypt, physical: string): string | null {
  if (!physical.startsWith(c.physicalRoot)) return null;
  const rest = physical.slice(c.physicalRoot.length);
  if (!rest || rest === KEYCHECK_NAME) return null;
  return c.logicalRoot + decryptPath(c.keys, rest);
}

/** CommonPrefixes 那种以 / 结尾的。 */
function logicalPrefixOf(c: S3Crypt, physical: string): string | null {
  if (!physical.startsWith(c.physicalRoot) || !physical.endsWith('/')) return null;
  const rest = physical.slice(c.physicalRoot.length, -1);
  return rest ? `${c.logicalRoot}${decryptPath(c.keys, rest)}/` : c.logicalRoot;
}

/**
 * **唯一的加密入口**：挂着 `crypt` 的凭证，对象请求的 key 在这里换成密文名；PUT 的 body 在这里经 `encryptObject`、
 * 元数据值经 `encryptMetaValue`、content-type 统一成 octet-stream（不泄漏是什么格式）。没挂 crypt、而加密已打开 → PUT 抛。
 */
function sealRequest(
  creds: S3Creds, method: 'GET' | 'PUT' | 'HEAD' | 'DELETE', path: string, query: Record<string, string>, payload: Buffer, headers: Record<string, string>,
): { path: string; payload: Buffer; headers: Record<string, string>; rest?: string } {
  const c = creds.crypt;
  if (!c) {
    if (method === 'PUT' && encryptionRequired) throw new S3CryptoError(`refusing to upload unencrypted data while encryption is on: ${path.slice(1)}`);
    return { path, payload, headers };
  }
  if (path === '/') {
    /* List：前缀由各个 list 函数换成密文前缀；没换的（会列出明文区）直接拒绝 */
    if (!String(query.prefix ?? '').startsWith(c.physicalRoot)) throw new S3CryptoError(`refusing to list outside the encrypted root: ${query.prefix}`);
    return { path, payload, headers };
  }
  const { physical, rest } = physicalKeyOf(c, path.slice(1));
  if (method !== 'PUT') return { path: `/${physical}`, payload, headers, rest };
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (lk.startsWith('x-amz-meta-')) h[lk] = encryptMetaValue(c.keys, rest, lk.slice('x-amz-meta-'.length), v);
    else if (lk === 'content-type') h[lk] = 'application/octet-stream';
    else h[k] = v;
  }
  return { path: `/${physical}`, payload: encryptObject(c.keys, rest, payload), headers: h, rest };
}

/** GET 成功的响应：内容和元数据解密。解不开 → 抛（tag / keyId / magic 不对都算），绝不当明文用。 */
function openResponse(c: S3Crypt, rest: string, r: RawResult): RawResult {
  if (r.status < 200 || r.status >= 300) return r;
  const headers: RawResult['headers'] = {};
  for (const [k, v] of Object.entries(r.headers)) {
    const lk = k.toLowerCase();
    headers[lk] = lk.startsWith('x-amz-meta-') ? decryptMetaValue(c.keys, rest, lk.slice('x-amz-meta-'.length), String(Array.isArray(v) ? v[0] : v ?? '')) : v;
  }
  return { status: r.status, body: decryptObject(c.keys, rest, r.body), headers };
}

/** 这份凭证所属的那一轮同步被放弃了就抛（没挂 `live` 的凭证永远算数）。改本机文件 / 状态之前调。 */
export function checkLive(creds: S3Creds): void {
  creds.live?.();
}

/** 同 `checkLive`，不抛：还算数 → true。 */
export function isLive(creds: S3Creds): boolean {
  try { creds.live?.(); return true; } catch { return false; }
}

/** 这些错误码说明是凭证本身（过期 / 被换掉了），值得重取一次再试。 */
export const REFRESH_CODES = new Set(['ExpiredToken', 'InvalidToken', 'TokenRefreshRequired', 'SignatureDoesNotMatch']);

/** 这个失败要不要重取凭证再试（只看 400 / 403 + 上面那几个码）。 */
export function shouldRefreshCreds(status: number, xml: string): boolean {
  return (status === 400 || status === 403) && REFRESH_CODES.has(parseS3ErrorCode(xml));
}

export class S3Error extends Error {
  status: number;
  code: string;
  hint: string;
  constructor(status: number, code: string, message: string, hint: string) {
    super(message);
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

/** `<Code>AccessDenied</Code>` 里那个词。拿不到就空串。 */
export function parseS3ErrorCode(xml: string): string {
  return (String(xml || '').match(/<Code>([^<]+)<\/Code>/) || [, ''])[1] || '';
}

/** 那几类失败各自该往哪儿看。**不泛化**：一句"上传失败"等于让人逐个猜。 */
export function hintFor(status: number, code: string, xml = ''): string {
  if (code === 'SignatureDoesNotMatch') {
    return tr("Signature mismatch. This is usually **not** a wrong AKSK (that would be AccessDenied/InvalidAccessKeyId); more likely this computer's clock is off by more than 15 minutes, or the region doesn't match where the bucket actually lives.");
  }
  if (code === 'InvalidAccessKeyId') return tr('Access Key ID not found. Check for stray spaces or line breaks.');
  if (code === 'AccessDenied') {
    return tr('The credentials are valid but lack permission. This key needs `s3:PutObject` / `s3:GetObject` / `s3:ListBucket` on this bucket.');
  }
  if (code === 'NoSuchBucket') return tr('Bucket not found. The name is wrong, or it belongs to another account.');
  if (code === 'PermanentRedirect' || status === 301) {
    const real = (xml.match(/<Region>([^<]+)<\/Region>/) || [])[1];
    return real
      ? tr('The bucket is not in this region. S3 says it is in `{region}`.', { region: real })
      : tr('The bucket is not in this region.');
  }
  if (code === 'RequestTimeTooSkewed') return tr("This computer's clock is too far off from AWS (>15 minutes). Check the system time.");
  if (status === 404) return tr('The object or bucket does not exist.');
  return '';
}

/**
 * **中国区的域名后缀不一样** ——「getaddrinfo ENOTFOUND kyn-files.s3.cn-northwest-1.amazonaws.com」
 * 「中国区的url之类和海外不一样哦，你应该对 cn-north-1 和 cn-northwest-1 分开处理」。
 *
 * AWS 中国是**独立分区**（`aws-cn`），域名后缀是 `.amazonaws.com.cn`：
 *
 *   · `cn-north-1`（北京）     → `<bucket>.s3.cn-north-1.amazonaws.com.cn`
 *   · `cn-northwest-1`（宁夏） → `<bucket>.s3.cn-northwest-1.amazonaws.com.cn`
 *
 * 少这个 `.cn` 的表现正是用户看到的那条：DNS 根本解析不出来（`ENOTFOUND`），
 * 而那条报错长得像"网络有问题"，不像"域名拼错了"——所以下面 `hintFor` 那边也要认这个错。
 *
 * 判据用 `cn-` 前缀而不是把两个区名写死：这是分区的规则，不是这两个区的特例
 * （将来加区也是 `cn-` 开头）。签名那边不用改 —— `aws-cn` 的 SigV4 scope 仍然是
 * `<region>/s3/aws4_request`，和主分区同一个形状。
 */
export function isChinaRegion(region?: string): boolean {
  return /^cn-/.test(String(region || '').trim().toLowerCase());
}

/** 这个区的 S3 域名后缀。 */
export function s3Suffix(region?: string): string {
  return isChinaRegion(region) ? 'amazonaws.com.cn' : 'amazonaws.com';
}

/**
 * DNS 解析不了时给一句**能照着改**的提示。
 *
 * 三种可能，按"改起来最便宜"排：桶名拼错 → 区写错 → 中国区/海外的后缀混了。
 * 最后这一条要点名，因为它是唯一一个"看起来完全正常"的错法。
 */
export function dnsHint(creds: S3Creds, host: string): string {
  const parts = [
    tr('This domain name could not be resolved, so the request never reached AWS. It is usually not a network problem but one of these three:'),
    tr('· The bucket name is misspelled (currently `{bucket}`);', { bucket: creds.bucket || tr('(empty)') }),
    tr('· The region is wrong (currently `{region}`);', { region: creds.region || tr('(empty)') }),
  ];
  if (isChinaRegion(creds.region)) {
    parts.push(tr('· China regions (the `aws-cn` partition) use the domain suffix `.amazonaws.com.cn`. KiroLex already builds it that way (`{host}`); if you typed an address into the endpoint field next to "Key prefix", check that it is not missing `.cn`.', { host }));
  } else {
    parts.push(tr('· If this bucket is in a **China region** (Beijing `cn-north-1` / Ningxia `cn-northwest-1`), the region must be one of those two. China is a separate partition with the domain suffix `.amazonaws.com.cn`; a non-China region produces a domain that does not exist.'));
  }
  return parts.join('\n');
}

export function hostFor(creds: S3Creds): string {
  if (creds.endpoint) return creds.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  /* us-east-1 也用带 region 的 host：它同样有效，而少一条分支就少一个只在某个区触发的 bug */
  return `${creds.bucket}.s3.${creds.region}.${s3Suffix(creds.region)}`;
}

interface RawResult { status: number; body: Buffer; headers: Record<string, string | string[] | undefined> }

/** 上传分块写的块大小（每块交给系统后报一次进展）。 */
const UPLOAD_CHUNK_BYTES = 64 * 1024;

/**
 * 发一个请求。临时凭证（有 `creds.refresh`）被 S3 以 ExpiredToken / InvalidToken / SignatureDoesNotMatch 拒掉时，
 * 重取一份凭证（写回 `creds`，同一轮后面的请求直接用新的）再发**一次**。AK/SK 没有 refresh，行为不变。
 */
async function request(
  creds: S3Creds,
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE',
  path: string,
  query: Record<string, string>,
  payload: Buffer,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 120_000,
): Promise<RawResult> {
  const sealed = sealRequest(creds, method, path, query, payload, extraHeaders);
  const r = await send(creds, method, sealed.path, query, sealed.payload, sealed.headers, timeoutMs);
  return creds.crypt && sealed.rest !== undefined && method === 'GET' ? openResponse(creds.crypt, sealed.rest, r) : r;
}

/** 真正发出去（凭证过期重取一次）。**只有 `request` 和 `getKeycheck` / `putKeycheck` 调它** —— 别的地方直调就绕过了加密。 */
async function send(
  creds: S3Creds,
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE',
  path: string,
  query: Record<string, string>,
  payload: Buffer,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 120_000,
): Promise<RawResult> {
  checkLive(creds);
  const r = await requestOnce(creds, method, path, query, payload, extraHeaders, timeoutMs);
  checkLive(creds);
  if (!creds.refresh || !shouldRefreshCreds(r.status, r.body.toString('utf-8'))) return r;
  const fresh = await creds.refresh(creds.accessKeyId);
  checkLive(creds);
  creds.accessKeyId = fresh.accessKeyId;
  creds.secretAccessKey = fresh.secretAccessKey;
  creds.sessionToken = fresh.sessionToken;
  return requestOnce(creds, method, path, query, payload, extraHeaders, timeoutMs).then((again) => { checkLive(creds); return again; });
}

function requestOnce(
  creds: S3Creds,
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE',
  path: string,
  query: Record<string, string>,
  payload: Buffer,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 120_000,
): Promise<RawResult> {
  const host = hostFor(creds);
  const headers = signRequest({
    method, host, path, query, payload, region: creds.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
    headers: { ...extraHeaders, 'content-length': String(payload.length) },
  });
  const qs = Object.keys(query).length
    ? `?${Object.keys(query).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`).join('&')}`
    : '';
  return new Promise((resolve0, reject0) => {
    /*
      **到响应头为止的硬截止，按「没有进展」算**：`timeout` 只是 socket 空闲超时 —— DNS 解析 / 建连 / TLS 挂住时它来不来取决于
      socket 的事件；看门狗只放锁、不取消请求，挂在 catalogQueue 里的一项会把后面的都堵住。所以从发请求开始另起一个计时器，
      到点销毁请求、明确 reject：
        · 建连之前写不出任何东西 → DNS / 建连 / TLS 挂住，从发请求起 timeoutMs 到点；
        · 上传每一块真的写出去（write 回调）就续期 —— 慢网下持续在传的大文件不会被固定总时长掐断（审查意见 2026-11-26：
          原来按 120s + 大小 / 32 KB/s 算，8 MB 以 16 KB/s 在传，第 376 秒被掐断、下一轮从头传）；停住不动 timeoutMs 到点；
        · 最后一块写出去之后，等响应头最多 timeoutMs；
        · 收到响应头就清掉 —— 正文阶段由 socket 空闲超时 + 下面的「收到一半断了」兜，不给正文设总时长。
    */
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let gotResponse = false;
    const clearDeadline = (): void => { if (deadline) { clearTimeout(deadline); deadline = null; } };
    const resolve = (v: RawResult): void => { clearDeadline(); resolve0(v); };
    const reject = (e: unknown): void => { clearDeadline(); reject0(e); };
    const req = https.request({
      host, method, path: `${path.split('/').map(encodeURIComponent).join('/')}${qs}`, headers, timeout: timeoutMs,
    }, (res) => {
      gotResponse = true;
      clearDeadline();
      const chunks: Buffer[] = [];
      res.on('data', (c) => { chunks.push(c); creds.progress?.(); });
      res.on('end', () => resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks), headers: res.headers }));
      /*
        **正文收到一半连接断了**（睡眠唤醒 / 换网时对面 RST）：req 不再报 'error'、res 也不会 'end'，
        socket 已经销毁、空闲超时也不会再来 —— 不接住这里，这个 Promise 永远不结束，整轮同步占着 syncRunning 卡死（2026-11-26 Mac）。
      */
      res.on('error', reject);
      res.on('close', () => { if (!res.complete) reject(new Error(tr('S3 connection closed before the response finished'))); });
    });
    const armDeadline = (): void => {
      if (gotResponse) return;
      clearDeadline();
      deadline = setTimeout(() => {
        deadline = null;
        const err = new Error(tr('S3 request got no response within {sec}s', { sec: timeoutMs / 1000 }));
        req.destroy(err);
        reject(err);
      }, timeoutMs);
    };
    armDeadline();
    req.on('timeout', () => { req.destroy(new Error(tr('S3 request got no response within {sec}s', { sec: timeoutMs / 1000 }))); });
    /*
      **DNS 失败要说清它不是"网络坏了"** —— 实测用户拿到的是
      `getaddrinfo ENOTFOUND kyn-files.s3.cn-northwest-1.amazonaws.com`，
      而那句话看起来像断网，其实是**域名拼不出来**：桶名错、区写错，或者中国区少了 `.cn`。
      原样抛给界面的代价是人跑去查网络，而问题在配置的三个字里。
    */
    req.on('error', (err: any) => {
      if (err?.code === 'ENOTFOUND' || err?.code === 'EAI_AGAIN') {
        reject(new S3Error(0, err.code, tr('Cannot reach {host} ({code})', { host, code: err.code }), dnsHint(creds, host)));
        return;
      }
      reject(err);
    });
    /*
      分块写、每块交给系统之后报一次进展（`creds.progress`）：一整块 write 下去，慢网下传十几分钟期间整轮看门狗什么都收不到，
      会把正常在传的大文件当成卡住。尊重背压（write 返回 false 就等 'drain'）。
    */
    let off = 0;
    const pump = (): void => {
      while (off < payload.length) {
        const chunk = payload.subarray(off, off + UPLOAD_CHUNK_BYTES);
        off += chunk.length;
        if (!req.write(chunk, () => { armDeadline(); creds.progress?.(); })) { req.once('drain', pump); return; }
      }
      req.end();
    };
    pump();
  });
}

function check(r: RawResult, what: string): RawResult {
  if (r.status >= 200 && r.status < 300) return r;
  const xml = r.body.toString('utf-8');
  const code = parseS3ErrorCode(xml) || `HTTP_${r.status}`;
  throw new S3Error(r.status, code, tr('{what} failed ({status} {code})', { what, status: r.status, code }), hintFor(r.status, code, xml));
}

/** 加密根下那个明文名的 keycheck（`<prefix>v2/kirolex-keycheck.json`）。不存在 → null。 */
export async function getKeycheck(creds: S3Creds, physicalRoot: string): Promise<Buffer | null> {
  const key = `${physicalRoot}${KEYCHECK_NAME}`;
  const r = await send(creds, 'GET', `/${key}`, {}, Buffer.alloc(0));
  if (r.status === 404) return null;
  return check(r, tr('Download {key}', { key })).body;
}

/** 写 keycheck（只在还没有时写，If-None-Match: *）。**唯一不经加密的 PUT**：内容只有 keyId 和一段 AES-GCM 密文。 */
export async function putKeycheck(creds: S3Creds, physicalRoot: string, body: Buffer): Promise<'ok' | 'conflict'> {
  const key = `${physicalRoot}${KEYCHECK_NAME}`;
  const r = await send(creds, 'PUT', `/${key}`, {}, body, { 'content-type': 'application/json', 'if-none-match': '*' });
  if (r.status === 412 || r.status === 409) return 'conflict';
  check(r, tr('Upload {key}', { key }));
  return 'ok';
}

export async function putObject(creds: S3Creds, key: string, body: Buffer, contentType = 'application/octet-stream'): Promise<void> {
  check(await request(creds, 'PUT', `/${key}`, {}, body, { 'content-type': contentType }), tr('Upload {key}', { key }));
}

export async function getObject(creds: S3Creds, key: string): Promise<Buffer> {
  return check(await request(creds, 'GET', `/${key}`, {}, Buffer.alloc(0)), tr('Download {key}', { key })).body;
}

/**
 * 删一个对象 ——「测试应该是写完然后删除」。
 *
 * S3 的 DELETE 对**不存在的 key** 也回 204，所以这个函数在"本来就没有"时也算成功 ——
 * 这正是幂等清理想要的语义（重复调用不会变成错误）。
 */
export async function deleteObject(creds: S3Creds, key: string): Promise<void> {
  check(await request(creds, 'DELETE', `/${key}`, {}, Buffer.alloc(0)), tr('Delete {key}', { key }));
}

/**
 * **按版本删**：只有对象还是 `etag` 那一版才删（DELETE 带 `If-Match`）。被别人改过 → 412 → `'conflict'`，不删。
 * 云端自动清理删原件用它：只删自己复制进回收站的那一版，别的设备后来传的新内容不会被删掉。
 * 存储不支持条件删除（501 / NotImplemented）→ `'unsupported'`，调用方自己决定怎么退。
 */
export async function deleteObjectIf(creds: S3Creds, key: string, etag: string): Promise<'ok' | 'conflict' | 'unsupported'> {
  const r = await request(creds, 'DELETE', `/${key}`, {}, Buffer.alloc(0), { 'if-match': etag });
  if (r.status === 412) return 'conflict';
  if (r.status === 404) return 'ok';                // 已经没了
  const code = parseS3ErrorCode(r.body.toString('utf-8'));
  if (r.status === 501 || code === 'NotImplemented') return 'unsupported';
  check(r, tr('Delete {key}', { key }));
  return 'ok';
}

/** 对象不存在时返回 `null`（而不是抛）—— "还没有"是正常状态，不是错误。 */
export async function getObjectIfExists(creds: S3Creds, key: string): Promise<Buffer | null> {
  const r = await request(creds, 'GET', `/${key}`, {}, Buffer.alloc(0));
  if (r.status === 404) return null;
  return check(r, tr('Download {key}', { key })).body;
}

/** 和 `getObjectIfExists` 一样，另外带回 ETag —— 给条件写入（`putObjectIf`）用。 */
export async function getObjectWithEtag(creds: S3Creds, key: string): Promise<{ body: Buffer; etag: string; versionId?: string } | null> {
  const r = await request(creds, 'GET', `/${key}`, {}, Buffer.alloc(0));
  if (r.status === 404) return null;
  const ok = check(r, tr('Download {key}', { key }));
  const etag = ok.headers.etag;
  /*
    桶开过版本控制才有这个头。"null" 也原样带回：那是开版本控制**之前**写进去的那一版（或者暂停时写的），它是一个真实存在的版本，
    要删干净就得按 versionId=null 删 —— 丢了它，调用方只能按 ETag 删，开着版本控制的桶里那只会加一个删除标记。
    要判断"桶开着没有"的调用方自己把 "null" 当成没开（见 cloudTrash.ts 的 realVersionId）。
  */
  const vid = String((Array.isArray(ok.headers['x-amz-version-id']) ? ok.headers['x-amz-version-id'][0] : ok.headers['x-amz-version-id']) || '');
  return { body: ok.body, etag: String(Array.isArray(etag) ? etag[0] : etag || ''), ...(vid ? { versionId: vid } : null) };
}

/**
 * **删一个具体版本**（DELETE ?versionId=）—— 云端自动清理删原件用：只删复制进回收站的那一版（和更早的），
 * 之后别的设备 / 恢复写进来的是新版本，VersionId 不同，碰不到。
 */
export async function deleteObjectVersion(creds: S3Creds, key: string, versionId: string): Promise<void> {
  check(await request(creds, 'DELETE', `/${key}`, { versionId }, Buffer.alloc(0)), tr('Delete {key}', { key }));
}

/**
 * **按版本、按 ETag 条件删**（DELETE ?versionId= 带 If-Match）—— 删 v1 明文删 versionId=null 那版用：暂停版本控制的桶里新写会覆盖 null 版本，
 * 先查再删之间被覆盖的话，条件对不上 → 412 → 'conflict'，新内容不会被删。存储不认条件删除 → 'unsupported'（调用方不许退回直接删）。
 */
export async function deleteObjectVersionIf(creds: S3Creds, key: string, versionId: string, etag: string): Promise<'ok' | 'conflict' | 'unsupported'> {
  const r = await request(creds, 'DELETE', `/${key}`, { versionId }, Buffer.alloc(0), { 'if-match': etag });
  if (r.status === 412) return 'conflict';
  if (r.status === 404) return 'ok';
  const code = parseS3ErrorCode(r.body.toString('utf-8'));
  if (r.status === 501 || code === 'NotImplemented' || (r.status === 400 && /^Invalid(Argument|Request)$/.test(code))) return 'unsupported';
  check(r, tr('Delete {key}', { key }));
  return 'ok';
}

/**
 * 一个前缀下**所有有版本的 key**（包括当前是删除标记、普通列表里看不见的那些）—— 回收站彻底删除用：
 * 中途失败过的话，有的 key 只剩"删除标记 + 旧版本"，普通列表里没有它，不这样枚举就永远没人清。翻不完 → 抛。
 */
export async function listVersionedKeys(creds: S3Creds, prefix: string, maxPages = 50): Promise<string[]> {
  const keys = new Set<string>();
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  const c = creds.crypt;
  for (let page = 0; page < maxPages; page++) {
    const query: Record<string, string> = { versions: '', prefix: c ? physicalListPrefix(c, prefix) : prefix };
    if (keyMarker) query['key-marker'] = keyMarker;
    if (versionMarker) query['version-id-marker'] = versionMarker;
    const xml = check(await request(creds, 'GET', '/', query, Buffer.alloc(0)), tr('List {prefix}', { prefix })).body.toString('utf-8');
    for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
      const raw = unescapeXml((m[2].match(/<Key>([^<]*)<\/Key>/) || [])[1] || '');
      const k = c ? logicalKeyOf(c, raw) : raw;
      if (k && k.startsWith(prefix)) keys.add(k);
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return c ? [...keys].sort(compareUtf8) : [...keys];
    keyMarker = (xml.match(/<NextKeyMarker>([^<]*)<\/NextKeyMarker>/) || [])[1];
    versionMarker = (xml.match(/<NextVersionIdMarker>([^<]*)<\/NextVersionIdMarker>/) || [])[1];
    if (!keyMarker) return [...keys];
    keyMarker = unescapeXml(keyMarker);
  }
  throw new Error(`${prefix} 下的版本太多，列不完`);
}

/**
 * 这一个 key 的所有版本和删除标记（\`isDeleteMarker\`），**从新到旧**（S3 ListObjectVersions 对同一个 key 就是这个顺序，
 * Version 和 DeleteMarker 按时间交错排在一起）。版本太多、翻页翻不完 → 抛（拿不准，调用方别删）。
 */
export async function listObjectVersions(creds: S3Creds, key: string, maxPages = 20): Promise<Array<{ versionId: string; isLatest: boolean; lastModified: string; isDeleteMarker?: boolean; etag?: string }>> {
  const out: Array<{ versionId: string; isLatest: boolean; lastModified: string; isDeleteMarker?: boolean; etag?: string }> = [];
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  /* 加密时按密文名整条匹配（同一个明文名永远是同一个密文名） */
  const want = creds.crypt ? physicalKeyOf(creds.crypt, key).physical : key;
  for (let page = 0; page < maxPages; page++) {
    const query: Record<string, string> = { versions: '', prefix: want };
    if (keyMarker) query['key-marker'] = keyMarker;
    if (versionMarker) query['version-id-marker'] = versionMarker;
    const xml = check(await request(creds, 'GET', '/', query, Buffer.alloc(0)), tr('List {prefix}', { prefix: key })).body.toString('utf-8');
    for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
      const block = m[2];
      if (unescapeXml((block.match(/<Key>([^<]*)<\/Key>/) || [])[1] || '') !== want) continue;   // 前缀碰巧相同的别的 key
      out.push({
        versionId: (block.match(/<VersionId>([^<]*)<\/VersionId>/) || [])[1] || '',
        isLatest: /<IsLatest>true<\/IsLatest>/.test(block),
        /* 版本的 ETag（删除标记没有）—— 删 v1 明文时用它核对「最新那版就是迁移过的那版」 */
        ...(/<ETag>/.test(block) ? { etag: unescapeXml((block.match(/<ETag>([^<]*)<\/ETag>/) || [])[1] || '') } : null),
        lastModified: (block.match(/<LastModified>([^<]*)<\/LastModified>/) || [])[1] || '',
        ...(m[1] === 'DeleteMarker' ? { isDeleteMarker: true } : null),
      });
    }
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return out;
    keyMarker = (xml.match(/<NextKeyMarker>([^<]*)<\/NextKeyMarker>/) || [])[1];
    versionMarker = (xml.match(/<NextVersionIdMarker>([^<]*)<\/NextVersionIdMarker>/) || [])[1];
    if (!keyMarker) return out;
    keyMarker = unescapeXml(keyMarker);
  }
  throw new Error(`${key} 的版本太多，列不完`);
}

/**
 * **条件写入** —— 只在桶里那份还是我刚读到的那份（`ifMatch` = 它的 ETag）、或者桶里还没有（`ifNoneMatch: '*'`）时才写。
 * 别人在这期间传过 → S3 回 412（并发写同一个 key 时也可能回 409）→ 返回 `'conflict'`，调用方重新下载、合并再试。
 * 其他失败照常抛。
 */
export async function putObjectIf(
  creds: S3Creds, key: string, body: Buffer, contentType: string,
  cond: { ifMatch: string } | { ifNoneMatch: '*' },
): Promise<'ok' | 'conflict'> {
  const h: Record<string, string> = { 'content-type': contentType };
  if ('ifMatch' in cond) h['if-match'] = cond.ifMatch; else h['if-none-match'] = '*';
  const r = await request(creds, 'PUT', `/${key}`, {}, body, h);
  if (r.status === 412 || r.status === 409) return 'conflict';
  check(r, tr('Upload {key}', { key }));
  return 'ok';
}

/** 同 `putObjectIf`，成功时带回新对象的 ETag（定时任务的租约续约要 If-Match 它，见 scheduleLease.ts）。 */
export async function putObjectIfEtag(
  creds: S3Creds, key: string, body: Buffer, contentType: string,
  cond: { ifMatch: string } | { ifNoneMatch: '*' },
): Promise<{ ok: true; etag: string } | { ok: false }> {
  const h: Record<string, string> = { 'content-type': contentType };
  if ('ifMatch' in cond) h['if-match'] = cond.ifMatch; else h['if-none-match'] = '*';
  const r = await request(creds, 'PUT', `/${key}`, {}, body, h);
  if (r.status === 412 || r.status === 409) return { ok: false };
  const ok = check(r, tr('Upload {key}', { key }));
  const etag = ok.headers.etag;
  return { ok: true, etag: String(Array.isArray(etag) ? etag[0] : etag || '') };
}

/**
 * **带自定义元数据的写**（会话增量同步的 log 块 / 快照：`x-amz-meta-kl-encoding=zstd`、`x-amz-meta-kl-sha256=<原文摘要>`）。
 * 给了 `cond` 就是条件写（同 `putObjectIf`）：被别人抢先写过 → 'conflict'。
 */
export async function putObjectMeta(
  creds: S3Creds, key: string, body: Buffer, contentType: string, meta: Record<string, string> = {},
  cond?: { ifMatch: string } | { ifNoneMatch: '*' },
): Promise<'ok' | 'conflict'> {
  const h: Record<string, string> = { 'content-type': contentType };
  for (const [k, v] of Object.entries(meta)) h[`x-amz-meta-${k.toLowerCase()}`] = v;
  if (cond) { if ('ifMatch' in cond) h['if-match'] = cond.ifMatch; else h['if-none-match'] = '*'; }
  const r = await request(creds, 'PUT', `/${key}`, {}, body, h);
  if (cond && (r.status === 412 || r.status === 409)) return 'conflict';
  check(r, tr('Upload {key}', { key }));
  return 'ok';
}

/**
 * 同 `putObjectMeta` 的条件写，成功时带回这次写入的 ETag —— 加密迁移清理「自己刚传坏的那份」时只按这个 ETag 条件删，
 * 别的电脑在这期间更新过的版本删不到。
 */
export async function putObjectMetaIfEtag(
  creds: S3Creds, key: string, body: Buffer, contentType: string, meta: Record<string, string>,
  cond: { ifMatch: string } | { ifNoneMatch: '*' },
): Promise<{ ok: true; etag: string } | { ok: false }> {
  const h: Record<string, string> = { 'content-type': contentType };
  for (const [k, v] of Object.entries(meta)) h[`x-amz-meta-${k.toLowerCase()}`] = v;
  if ('ifMatch' in cond) h['if-match'] = cond.ifMatch; else h['if-none-match'] = '*';
  const r = await request(creds, 'PUT', `/${key}`, {}, body, h);
  if (r.status === 412 || r.status === 409) return { ok: false };
  const ok = check(r, tr('Upload {key}', { key }));
  const etag = ok.headers.etag;
  return { ok: true, etag: String(Array.isArray(etag) ? etag[0] : etag || '') };
}

/** 下载并带回 ETag 和自定义元数据（`x-amz-meta-*`，键去掉前缀、小写）。不存在 → null。 */
export async function getObjectMeta(creds: S3Creds, key: string): Promise<{ body: Buffer; etag: string; meta: Record<string, string> } | null> {
  const r = await request(creds, 'GET', `/${key}`, {}, Buffer.alloc(0));
  if (r.status === 404) return null;
  const ok = check(r, tr('Download {key}', { key }));
  const meta: Record<string, string> = {};
  for (const [k, v] of Object.entries(ok.headers)) {
    if (k.toLowerCase().startsWith('x-amz-meta-')) meta[k.toLowerCase().slice('x-amz-meta-'.length)] = String(Array.isArray(v) ? v[0] : v ?? '');
  }
  const etag = ok.headers.etag;
  return { body: ok.body, etag: String(Array.isArray(etag) ? etag[0] : etag || ''), meta };
}

export interface S3Entry { key: string; size: number; lastModified: string; /** 对象的 ETag（带引号，和 GET 回的一样）。 */ etag?: string }

/** 列一个前缀下的所有对象（自动翻页 —— 一页 1000 个，超了不翻就是静默少数据）。 */
export async function listObjects(creds: S3Creds, prefix: string, startAfter?: string): Promise<S3Entry[]> {
  const out: S3Entry[] = [];
  let token: string | undefined;
  const c = creds.crypt;
  do {
    const query: Record<string, string> = { 'list-type': '2', prefix: c ? physicalListPrefix(c, prefix) : prefix };
    /*
      会话增量同步：只列某台设备上次读到的那块之后的（sessionLogSync.pullSession）。
      加密时密文名的顺序和明文无关：整个目录列回来、解密后按明文过滤 / 排序。
    */
    if (startAfter && !token && !c) query['start-after'] = startAfter;
    if (token) query['continuation-token'] = token;
    const xml = check(await request(creds, 'GET', '/', query, Buffer.alloc(0)), tr('List {prefix}', { prefix })).body.toString('utf-8');
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const block = m[1];
      const raw = (block.match(/<Key>([^<]*)<\/Key>/) || [])[1];
      if (!raw) continue;
      const key = c ? logicalKeyOf(c, unescapeXml(raw)) : unescapeXml(raw);   // S3 把 & < > 等写成实体，原样用就下载不到
      if (!key) continue;
      if (c && (!key.startsWith(prefix) || (startAfter && compareUtf8(key, startAfter) <= 0))) continue;
      const size = Number((block.match(/<Size>(\d+)<\/Size>/) || [, '0'])[1]);
      out.push({
        key,
        size: c ? Math.max(0, size - OBJECT_OVERHEAD) : size,
        lastModified: (block.match(/<LastModified>([^<]*)<\/LastModified>/) || [, ''])[1],
        etag: ((block.match(/<ETag>([^<]*)<\/ETag>/) || [, ''])[1] || '').replace(/&quot;/g, '"') || undefined,
      });
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = truncated ? (xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/) || [])[1] : undefined;
  } while (token);
  /* 解密后按明文重排（S3 的序是 UTF-8 字节序），不依赖桶返回的密文顺序 */
  return c ? out.sort((a, b) => compareUtf8(a.key, b.key)) : out;
}

/** ListObjectsV2 带 delimiter 的那一页里的 CommonPrefixes。 */
export function parseCommonPrefixes(xml: string): string[] {
  return [...xml.matchAll(/<CommonPrefixes>\s*<Prefix>([^<]*)<\/Prefix>\s*<\/CommonPrefixes>/g)].map((m) => unescapeXml(m[1]));
}

const unescapeXml = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** 一个前缀下一层的"子目录"（`delimiter=/` 的 CommonPrefixes，自动翻页）—— 一次 list 就知道哪些会话还有文件。 */
export async function listCommonPrefixes(creds: S3Creds, prefix: string): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  const c = creds.crypt;
  do {
    const query: Record<string, string> = { 'list-type': '2', prefix: c ? physicalListPrefix(c, prefix) : prefix, delimiter: '/' };
    if (token) query['continuation-token'] = token;
    const xml = check(await request(creds, 'GET', '/', query, Buffer.alloc(0)), tr('List {prefix}', { prefix })).body.toString('utf-8');
    for (const p of parseCommonPrefixes(xml)) {
      const lp = c ? logicalPrefixOf(c, p) : p;
      if (lp && (!c || lp.startsWith(prefix))) out.push(lp);
    }
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    token = truncated ? (xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/) || [])[1] : undefined;
  } while (token);
  return c ? out.sort(compareUtf8) : out;
}

/**
 * ListObjectVersions 的一页：最新版本里有没有活的对象、最新的 delete marker 是什么时候打的。
 * 只看 `IsLatest`：一个 key 删了又传回来，它的旧 delete marker 不算数。
 */
export function parseVersionsPage(xml: string, keep?: (key: string) => boolean): { live: boolean; latestMarkerAt: number } {
  let live = false;
  let latestMarkerAt = 0;
  for (const m of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g)) {
    if (!/<IsLatest>true<\/IsLatest>/.test(m[2])) continue;
    if (keep && !keep(unescapeXml((m[2].match(/<Key>([^<]*)<\/Key>/) || [])[1] || ''))) continue;
    if (m[1] === 'Version') { live = true; continue; }
    const t = Date.parse((m[2].match(/<LastModified>([^<]*)<\/LastModified>/) || [])[1] || '');
    if (Number.isFinite(t)) latestMarkerAt = Math.max(latestMarkerAt, t);
  }
  return { live, latestMarkerAt };
}

/**
 * 一个前缀下的东西是什么时候被删掉的（桶开了版本控制才看得出来）：还有活的对象 → `'live'`；
 * 最新版本全是 delete marker → 最晚那个的时刻；什么都没有（没开版本控制）→ null。
 * 一条会话的 transcript 每轮一个版本，版本可能很多 —— 最多翻 `maxPages` 页，翻不完就当看不出来（null）。
 */
export async function prefixDeletedAt(creds: S3Creds, prefix: string, maxPages = 5): Promise<number | 'live' | null> {
  let keyMarker: string | undefined;
  let versionMarker: string | undefined;
  let latestMarkerAt = 0;
  const c = creds.crypt;
  const keep = c ? (raw: string) => (logicalKeyOf(c, raw) || '').startsWith(prefix) : undefined;
  for (let page = 0; page < maxPages; page++) {
    const query: Record<string, string> = { versions: '', prefix: c ? physicalListPrefix(c, prefix) : prefix };
    if (keyMarker) query['key-marker'] = keyMarker;
    if (versionMarker) query['version-id-marker'] = versionMarker;
    const xml = check(await request(creds, 'GET', '/', query, Buffer.alloc(0)), tr('List {prefix}', { prefix })).body.toString('utf-8');
    const p = parseVersionsPage(xml, keep);
    if (p.live) return 'live';
    latestMarkerAt = Math.max(latestMarkerAt, p.latestMarkerAt);
    if (!/<IsTruncated>true<\/IsTruncated>/.test(xml)) return latestMarkerAt || null;
    keyMarker = (xml.match(/<NextKeyMarker>([^<]*)<\/NextKeyMarker>/) || [])[1];
    versionMarker = (xml.match(/<NextVersionIdMarker>([^<]*)<\/NextVersionIdMarker>/) || [])[1];
    if (!keyMarker) return latestMarkerAt || null;
    keyMarker = unescapeXml(keyMarker);
  }
  return null;
}
