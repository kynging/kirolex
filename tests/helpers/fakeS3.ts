/**
 * 内存里的假 S3（真 http 服务 + 把 https.request 转过去）：s3Client 的真实代码（签名、分页、条件写、元数据、加密层）照常跑。
 * 支持：PUT（If-None-Match: * / If-Match）、GET（带 ETag 和 x-amz-meta-*）、DELETE（If-Match、?versionId）、
 * ListObjectsV2（prefix / delimiter / start-after / 翻页）、ListObjectVersions（没开版本控制：每个对象一个 VersionId=null 的版本）。
 */
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { mock } from 'node:test';
import type { AddressInfo } from 'node:net';

export interface FakeObject { body: Buffer; etag: string; meta: Record<string, string>; type: string; at: number }

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cmp = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export class FakeS3 {
  objs = new Map<string, FakeObject>();
  log: string[] = [];
  pageSize = 1000;
  /** 返回 true → 这个请求回 500（模拟网络 / 存储出错）。 */
  /** 返回 true → 500；返回错误码字符串（如 'AccessDenied'）→ 403 带这个码（模拟缺权限）。q = 查询参数（versions / versionId…）。 */
  fail: ((method: string, key: string, q: URLSearchParams) => boolean | string) | null = null;
  /** GET 时改内容（模拟比对失败）。 */
  corrupt: ((key: string) => boolean) | null = null;
  /** GET 回 404（模拟「列得出来、下载不到」）。 */
  missingOnGet: ((key: string) => boolean) | null = null;
  /**
   * 版本控制（打开之后才有真实 VersionId；打开之前写的那一版是 VersionId=null，和真 S3 一样）。
   * versions：每个 key 从旧到新的所有版本 / 删除标记。没开过版本控制时 listVersions 照旧按当前对象给 null 版本。
   */
  versioning = false;
  /** 版本控制暂停（打开过、后来暂停）：新写 / 删除都用 VersionId=null，覆盖原来的 null 版本。 */
  suspended = false;
  /** 存储不认带 If-Match 的删除（回 501）。 */
  condDeleteUnsupported = false;
  /** 每个请求处理之前调（测试用它模拟「旧电脑恰好在这时写了」）。 */
  beforeHandle: ((method: string, key: string, q: URLSearchParams) => void) | null = null;
  versions = new Map<string, Array<{ id: string; obj?: FakeObject; marker?: boolean; at: number }>>();
  private server: http.Server | null = null;
  private seq = 0;

  async start(): Promise<this> {
    this.server = await new Promise<http.Server>((resolve) => {
      const s = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => this.handle(req, Buffer.concat(chunks), res));
      });
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (this.server.address() as AddressInfo).port;
    mock.method(https, 'request', (opts: any, cb: any) => http.request({ ...opts, host: '127.0.0.1', port }, cb));
    return this;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
  }

  /** 直接写一个对象（和 PUT 同样的版本语义）。 */
  store(key: string, body: Buffer, meta: Record<string, string> = {}, type = ''): { etag: string; vid: string } {
    const etag = '"' + crypto.createHash('md5').update(body).update(String(++this.seq)).digest('hex') + '"';
    const obj = { body, etag, meta, type, at: Date.now() };
    this.objs.set(key, obj);
    /* 暂停版本控制（suspended）：新写的 VersionId 是 null，覆盖掉原来的 null 版本；真实 ID 的旧版本留着 */
    const vid = this.versioning && !this.suspended ? 'v' + (++this.seq) : 'null';
    const hist = (this.versions.get(key) || []).filter((v) => (this.versioning && !this.suspended) || v.id !== 'null');
    hist.push({ id: vid, obj, at: Date.now() });
    this.versions.set(key, hist);
    return { etag, vid };
  }

  keys(prefix = ''): string[] {
    return [...this.objs.keys()].filter((k) => k.startsWith(prefix)).sort(cmp);
  }

  private handle(req: http.IncomingMessage, body: Buffer, res: http.ServerResponse): void {
    const u = new URL(req.url || '/', 'http://x');
    const key = u.pathname.slice(1).split('/').map(decodeURIComponent).join('/');
    const method = req.method || 'GET';
    this.log.push(`${method} ${key || u.search}`);
    const xml = (status: number, s: string) => { res.writeHead(status, { 'content-type': 'application/xml' }); res.end(s); };
    const err = (status: number, code: string) => xml(status, `<Error><Code>${code}</Code></Error>`);
    this.beforeHandle?.(method, key, u.searchParams);
    const bad = this.fail?.(method, key, u.searchParams);
    if (typeof bad === 'string') { err(403, bad); return; }
    if (bad) { err(500, 'InternalError'); return; }
    if (!key) {
      if (u.searchParams.has('versions')) { this.listVersions(u, xml); return; }
      this.listV2(u, xml);
      return;
    }
    const cur = this.objs.get(key);
    if (method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && cur) { err(412, 'PreconditionFailed'); return; }
      const im = req.headers['if-match'];
      if (im && (!cur || cur.etag !== im)) { err(412, 'PreconditionFailed'); return; }
      const meta: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (k.startsWith('x-amz-meta-')) meta[k] = String(v);
      const { etag, vid } = this.store(key, body, meta, String(req.headers['content-type'] || ''));
      res.writeHead(200, { etag, 'x-amz-version-id': vid });
      res.end();
      return;
    }
    if (method === 'GET' || method === 'HEAD') {
      if (!cur || this.missingOnGet?.(key)) { err(404, 'NoSuchKey'); return; }
      let b = cur.body;
      if (this.corrupt?.(key)) { b = Buffer.from(b); b[b.length - 1] ^= 0xff; }
      res.writeHead(200, { etag: cur.etag, 'content-length': String(b.length), 'x-amz-version-id': (this.versions.get(key) || []).at(-1)?.id || 'null', ...cur.meta });
      res.end(method === 'HEAD' ? undefined : b);
      return;
    }
    if (method === 'DELETE') {
      const im = req.headers['if-match'];
      if (im && this.condDeleteUnsupported) { err(501, 'NotImplemented'); return; }
      const vid = u.searchParams.get('versionId');
      const hist = this.versions.get(key) || [];
      if (vid !== null && im) {
        /* 按版本的条件删：核对的是这个版本的 ETag（删除标记没有 ETag → 不匹配） */
        const v = hist.find((x) => x.id === vid);
        if (v && v.obj?.etag !== im) { err(412, 'PreconditionFailed'); return; }
      } else if (im && cur && cur.etag !== im) { err(412, 'PreconditionFailed'); return; }
      if (vid !== null) {
        /* 删一个具体版本（含 null）：删完当前对象 = 剩下最新的那个（删除标记 = 没有） */
        const rest = hist.filter((v) => v.id !== vid);
        if (rest.length) this.versions.set(key, rest); else this.versions.delete(key);
        const top = rest[rest.length - 1];
        if (top?.obj) this.objs.set(key, top.obj); else this.objs.delete(key);
        res.writeHead(204);
        res.end();
        return;
      }
      if (this.suspended) {
        /* 暂停版本控制：删除标记的 VersionId 是 null，替换掉原来的 null 版本 */
        this.versions.set(key, [...hist.filter((v) => v.id !== 'null'), { id: 'null', marker: true, at: Date.now() }]);
      } else if (this.versioning) { hist.push({ id: `m${++this.seq}`, marker: true, at: Date.now() }); this.versions.set(key, hist); }
      else this.versions.delete(key);
      this.objs.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    err(405, 'MethodNotAllowed');
  }

  private listV2(u: URL, xml: (s: number, b: string) => void): void {
    const prefix = u.searchParams.get('prefix') || '';
    const delim = u.searchParams.get('delimiter');
    const after = u.searchParams.get('continuation-token') || u.searchParams.get('start-after') || '';
    const rows: Array<{ key: string } | { prefix: string }> = [];
    const seenPrefixes = new Set<string>();
    for (const k of this.keys(prefix)) {
      if (after && cmp(k, after) <= 0) continue;
      if (delim && after.endsWith(delim) && k.startsWith(after)) continue;   // 上一页最后是这个公共前缀
      if (delim) {
        const i = k.indexOf(delim, prefix.length);
        if (i >= 0) {
          const p = k.slice(0, i + delim.length);
          if (!seenPrefixes.has(p)) { seenPrefixes.add(p); rows.push({ prefix: p }); }
          continue;
        }
      }
      rows.push({ key: k });
    }
    const page = rows.slice(0, this.pageSize);
    const truncated = rows.length > page.length;
    const last = page[page.length - 1];
    const lastKey = last ? ('key' in last ? last.key : last.prefix) : '';
    const body = page.map((r) => 'key' in r
      ? `<Contents><Key>${esc(r.key)}</Key><LastModified>${new Date(this.objs.get(r.key)!.at).toISOString()}</LastModified><ETag>${esc(this.objs.get(r.key)!.etag).replace(/"/g, '&quot;')}</ETag><Size>${this.objs.get(r.key)!.body.length}</Size></Contents>`
      : `<CommonPrefixes><Prefix>${esc(r.prefix)}</Prefix></CommonPrefixes>`).join('');
    xml(200, `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${esc(lastKey)}</NextContinuationToken>` : ''}${body}</ListBucketResult>`);
  }

  /** 桶里还留着的所有版本（含删除标记）的 key —— 测试「明文版本有没有删干净」用。 */
  versionedKeys(prefix = ''): string[] {
    return [...this.versions.keys()].filter((k) => k.startsWith(prefix)).sort(cmp);
  }

  private listVersions(u: URL, xml: (s: number, b: string) => void): void {
    const prefix = u.searchParams.get('prefix') || '';
    if (this.versioning || [...this.versions.values()].some((h) => h.some((v) => v.id !== 'null'))) {
      const rows: string[] = [];
      for (const k of this.versionedKeys(prefix)) {
        const hist = this.versions.get(k)!;
        hist.slice().reverse().forEach((v, i) => {
          const inner = `<Key>${esc(k)}</Key><VersionId>${v.id}</VersionId><IsLatest>${i === 0}</IsLatest><LastModified>${new Date(v.at).toISOString()}</LastModified>${v.obj ? `<ETag>${v.obj.etag.replace(/"/g, '&quot;')}</ETag>` : ''}`;
          rows.push(v.marker ? `<DeleteMarker>${inner}</DeleteMarker>` : `<Version>${inner}</Version>`);
        });
      }
      xml(200, `<ListVersionsResult><IsTruncated>false</IsTruncated>${rows.join('')}</ListVersionsResult>`);
      return;
    }
    const body = this.keys(prefix).map((k) => `<Version><Key>${esc(k)}</Key><VersionId>null</VersionId><IsLatest>true</IsLatest><LastModified>${new Date(this.objs.get(k)!.at).toISOString()}</LastModified><ETag>${this.objs.get(k)!.etag.replace(/"/g, '&quot;')}</ETag></Version>`).join('');
    xml(200, `<ListVersionsResult><IsTruncated>false</IsTruncated>${body}</ListVersionsResult>`);
  }
}
