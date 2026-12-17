/**
 * **用量跨电脑合并**：每台电脑把**自己跑的**那些轮按月写到 S3 `v1/usage/<设备 ID>/<年-月>.jsonl.zst`，统计页把各台的合起来。
 * 不 import electron（`tests/usageSync.test.ts` 用 FakeS3 跑真实的 s3Client）。
 *
 *   · 对象里**只有数字和 id**：会话 id / 标题 / 项目、消息 id、时间、引擎、模型、credits / 美元 / 上下文 —— 没有任何消息正文。
 *     文件是 JSONL（zstd 3）：第一行是头（设备、主机名、月份），然后每条会话一行（标题 / 项目），然后每天一行（当天合计 + 每轮的数）。
 *   · 加密：凭证由 index.ts 过 `applyEncryptionGate` 取（和备份同步同一份）—— 开了客户端加密就挂着 `crypt`，
 *     这里照旧用逻辑名，s3Client 换成 `v2/<密文名>`、内容 AES-256-GCM。
 *   · 条件写入：桶里已有 → `If-Match` 它的 ETag，没有 → `If-None-Match: *`；被抢先写了（412）→ 重新读、合并、再写。
 *     写之前先把桶里那份（本机以前传的）并进来，本机 index.db 重建过 / 会话删了也不会把以前的数覆盖掉。
 *   · 只传变了的月份（`state` 记每个月上次传上去的内容摘要）。
 */
import crypto from 'crypto';
import { getObject, getObjectWithEtag, listObjects, putObjectIf, type S3Creds } from './s3Client.ts';
import { joinPrefix, LAYOUT } from './s3Sync.ts';
import { unzstd, zstd } from './sessionLog.ts';
import { mergeUsageRows, monthKey, type UsageRow } from './usageRows.ts';
import type { SessionMeta } from './usageReport.ts';

export const USAGE_FILE_KIND = 'kirolex-usage';
export const USAGE_FILE_VERSION = 1;

const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;

export function usageRoot(prefix: string | undefined): string {
  return `${joinPrefix(prefix)}${LAYOUT}/usage/`;
}

export function usageKey(prefix: string | undefined, device: string, month: string): string {
  if (!SAFE_ID.test(device)) throw new Error(`bad device id: ${device}`);
  if (!MONTH_RE.test(month)) throw new Error(`bad month: ${month}`);
  return `${usageRoot(prefix)}${device}/${month}.jsonl.zst`;
}

/** `…/usage/<设备>/<年-月>.jsonl.zst` → 设备 + 月；别的 → null */
export function parseUsageKey(prefix: string | undefined, key: string): { device: string; month: string } | null {
  const root = usageRoot(prefix);
  if (!key.startsWith(root)) return null;
  const m = /^([A-Za-z0-9_-]{1,120})\/(\d{4}-\d{2})\.jsonl\.zst$/.exec(key.slice(root.length));
  return m ? { device: m[1], month: m[2] } : null;
}

export interface MonthFile {
  device: string;
  host: string;
  month: string;
  updatedAt: number;
  rows: UsageRow[];
  meta: Record<string, SessionMeta>;
}

type Turn = [string, number, string, string, number | null, number | null, number | null, number | null, number];

const n4 = (v: number | null): number | null => (v === null ? null : Math.round(v * 1e6) / 1e6);

/** 一个月的文件内容（只收 `device` 在这个月跑的那些行）。`updatedAt` 只进头那一行 */
export function buildMonthFile(o: { device: string; host: string; month: string; rows: UsageRow[]; meta: Record<string, SessionMeta>; updatedAt: number }): string {
  return `${JSON.stringify({ kind: USAGE_FILE_KIND, v: USAGE_FILE_VERSION, device: o.device, host: o.host, month: o.month, updatedAt: o.updatedAt })}\n${monthBody(o)}`;
}

/** 头之后的部分（比较「内容变没变」用：不含 updatedAt） */
function monthBody(o: { device: string; month: string; rows: UsageRow[]; meta: Record<string, SessionMeta> }): string {
  const rows = o.rows.filter((r) => r.device === o.device && monthKey(r.ts) === o.month)
    .sort((a, b) => a.ts - b.ts || (a.session < b.session ? -1 : a.session > b.session ? 1 : a.msgId < b.msgId ? -1 : 1));
  const sessions = [...new Set(rows.map((r) => r.session))].sort();
  const lines: string[] = [];
  for (const s of sessions) {
    const m = o.meta[s] || {};
    lines.push(JSON.stringify({ kind: 'session', s, title: String(m.title || ''), project: String(m.project || '') }));
  }
  const byDay = new Map<string, Map<string, Turn[]>>();
  for (const r of rows) {
    const d = new Date(r.ts);
    const day = `${o.month}-${String(d.getDate()).padStart(2, '0')}`;
    let ss = byDay.get(day);
    if (!ss) { ss = new Map(); byDay.set(day, ss); }
    let list = ss.get(r.session);
    if (!list) { list = []; ss.set(r.session, list); }
    list.push([r.msgId, r.ts, r.engine, r.model, n4(r.credits), n4(r.usd), n4(r.ctxPct), r.ctxDelta, Number.isFinite(r.rev) ? r.rev! : r.ts]);
  }
  for (const day of [...byDay.keys()].sort()) {
    const ss = byDay.get(day)!;
    let credits = 0; let usd = 0; let turns = 0;
    const sessionsOut: Array<{ s: string; turns: Turn[] }> = [];
    for (const s of [...ss.keys()].sort()) {
      const list = ss.get(s)!;
      for (const t of list) { turns++; credits += t[4] ?? 0; usd += t[5] ?? 0; }
      sessionsOut.push({ s, turns: list });
    }
    lines.push(JSON.stringify({ kind: 'day', day, totals: { turns, credits: n4(credits), usd: n4(usd) }, sessions: sessionsOut }));
  }
  return lines.length ? `${lines.join('\n')}\n` : '';
}

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 读回来（坏行跳过；头不对 → null） */
export function parseMonthFile(text: string): MonthFile | null {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  let head: any;
  try { head = JSON.parse(lines[0]); } catch { return null; }
  if (!head || head.kind !== USAGE_FILE_KIND || typeof head.device !== 'string' || !SAFE_ID.test(head.device) || !MONTH_RE.test(String(head.month))) return null;
  const out: MonthFile = { device: head.device, host: String(head.host || ''), month: String(head.month), updatedAt: Number(head.updatedAt) || 0, rows: [], meta: {} };
  for (const l of lines.slice(1)) {
    let o: any;
    try { o = JSON.parse(l); } catch { continue; }
    if (o?.kind === 'session' && typeof o.s === 'string') {
      out.meta[o.s] = { title: String(o.title || ''), project: String(o.project || '') };
    } else if (o?.kind === 'day' && Array.isArray(o.sessions)) {
      for (const s of o.sessions) {
        if (!s || typeof s.s !== 'string' || !Array.isArray(s.turns)) continue;
        for (const t of s.turns) {
          if (!Array.isArray(t) || typeof t[0] !== 'string' || !Number.isFinite(Number(t[1]))) continue;
          out.rows.push({
            device: out.device, session: s.s, msgId: t[0], ts: Number(t[1]), engine: String(t[2] || 'kiro'), model: String(t[3] || ''),
            credits: numOrNull(t[4]), usd: numOrNull(t[5]), ctxPct: numOrNull(t[6]), ctxDelta: numOrNull(t[7]), rev: numOrNull(t[8]) ?? Number(t[1]),
          });
        }
      }
    }
  }
  return out;
}

export async function encodeMonthFile(text: string): Promise<Buffer> {
  return zstd(Buffer.from(text, 'utf-8'));
}
export async function decodeMonthFile(body: Buffer): Promise<MonthFile | null> {
  try { return parseMonthFile((await unzstd(body)).toString('utf-8')); } catch { return null; }
}

/** 每个月上次传上去的内容摘要（本机，不同步） */
export interface UploadState { months: Record<string, string> }

const digest = (s: string) => crypto.createHash('sha256').update(s, 'utf-8').digest('hex').slice(0, 32);

/** 本机这些行（已经把「不知道哪台」算成本机）里属于 `device` 的，按月 */
export function ownMonths(rows: UsageRow[], device: string): string[] {
  return [...new Set(rows.filter((r) => r.device === device).map((r) => monthKey(r.ts)))].sort();
}

/** 本机有没传上去的月份吗（只比本机的内容摘要，不连网 —— 退出前据此决定要不要等一次上传） */
export function pendingMonths(rows: UsageRow[], device: string, meta: Record<string, SessionMeta>, state: UploadState | null | undefined): string[] {
  return ownMonths(rows, device).filter((month) => {
    const mine = rows.filter((r) => r.device === device && monthKey(r.ts) === month);
    return state?.months?.[month] !== digest(monthBody({ device, month, rows: mine, meta }));
  });
}

export interface UploadResult { uploaded: string[]; unchanged: string[]; failed: Array<{ month: string; error: string }>; state: UploadState }

/**
 * 把本机跑的那些轮传上去（只传变了的月份）。`rows`：本机 index.db 里的（device 已解析）；`meta`：会话标题 / 项目。
 */
export async function uploadOwnUsage(o: {
  creds: S3Creds; prefix: string | undefined; device: string; host: string;
  rows: UsageRow[]; meta: Record<string, SessionMeta>; state: UploadState | null | undefined; now: number;
  /** 只看这些月（不给 = 本机有数据的所有月） */
  months?: string[];
}): Promise<UploadResult> {
  const state: UploadState = { months: { ...(o.state?.months || {}) } };
  const res: UploadResult = { uploaded: [], unchanged: [], failed: [], state };
  const months = o.months ?? ownMonths(o.rows, o.device);
  for (const month of months) {
    const mine = o.rows.filter((r) => r.device === o.device && monthKey(r.ts) === month);
    if (!mine.length) continue;
    const localDigest = digest(monthBody({ device: o.device, month, rows: mine, meta: o.meta }));
    if (state.months[month] === localDigest) { res.unchanged.push(month); continue; }
    try {
      const key = usageKey(o.prefix, o.device, month);
      let wrote = false;
      for (let attempt = 0; attempt < 3 && !wrote; attempt++) {
        const cur = await getObjectWithEtag(o.creds, key);
        const prev = cur ? await decodeMonthFile(cur.body) : null;
        /* 桶里那份（本机以前传的）并进来：本机现在没有的轮留着；同一轮两边都有时按版本（rev）取新的 ——
           本机重扫 / 记录比云端旧时不能把云端已经补记过的花费改回旧数（mergeUsageRows 同一台名下取 rev 大的） */
        const merged = mergeUsageRows([mine, prev?.device === o.device ? prev.rows : []]);
        const meta = { ...(prev?.meta || {}), ...o.meta };
        const body = monthBody({ device: o.device, month, rows: merged, meta });
        if (prev && monthBody({ device: o.device, month, rows: prev.rows, meta: prev.meta }) === body) { wrote = true; res.unchanged.push(month); break; }
        const text = `${JSON.stringify({ kind: USAGE_FILE_KIND, v: USAGE_FILE_VERSION, device: o.device, host: o.host, month, updatedAt: o.now })}\n${body}`;
        const put = await putObjectIf(o.creds, key, await encodeMonthFile(text), 'application/zstd', cur ? { ifMatch: cur.etag } : { ifNoneMatch: '*' });
        if (put === 'ok') { wrote = true; res.uploaded.push(month); }
      }
      if (!wrote) throw new Error('conditional write kept conflicting');
      state.months[month] = localDigest;
    } catch (err: any) {
      res.failed.push({ month, error: String(err?.message || err).split('\n')[0] });
    }
  }
  return res;
}

/** 别的电脑传上来的（按对象 key 缓存，ETag 没变就不重新下载） */
export interface RemoteCache { entries: Record<string, { etag: string; file: MonthFile }> }

/**
 * 拉别的电脑的用量：列 `usage/`，自己那台默认跳过；`months` 给了就只要这些月。桶里没有了的从缓存里去掉。
 * `includeSelf`：本机自己那份也拉回来 —— 云端那份可能比本机 index.db 新（上传时按版本保留了云端已补记的数）、
 * 也可能有本机已经没有的轮（索引重建后读不到的），本机统计要和它合并（`mergeUsageRows` 按版本去重）。
 */
export async function fetchOthersUsage(o: {
  creds: S3Creds; prefix: string | undefined; self: string; cache: RemoteCache | null | undefined; months?: string[]; includeSelf?: boolean;
}): Promise<{ cache: RemoteCache; downloaded: number; failed: string[] }> {
  const entries = await listObjects(o.creds, usageRoot(o.prefix));
  const want = o.months ? new Set(o.months) : null;
  const prev = o.cache?.entries || {};
  const next: RemoteCache = { entries: {} };
  let downloaded = 0;
  const failed: string[] = [];
  for (const e of entries) {
    const k = parseUsageKey(o.prefix, e.key);
    if (!k || (k.device === o.self && !o.includeSelf)) continue;
    const old = prev[e.key];
    if (old && e.etag && old.etag === e.etag) { next.entries[e.key] = old; continue; }
    if (want && !want.has(k.month)) { if (old) next.entries[e.key] = old; continue; }
    try {
      const file = await decodeMonthFile(await getObject(o.creds, e.key));
      if (file && file.device === k.device && file.month === k.month) { next.entries[e.key] = { etag: e.etag || '', file }; downloaded++; }
      else failed.push(e.key);
    } catch {
      failed.push(e.key);
      if (old) next.entries[e.key] = old;
    }
  }
  return { cache: next, downloaded, failed };
}

/** 缓存里所有电脑的行 + 主机名 + 会话标题 */
export function remoteRows(cache: RemoteCache | null | undefined): { rows: UsageRow[]; hosts: Record<string, string>; meta: Record<string, SessionMeta> } {
  const rows: UsageRow[] = [];
  const hosts: Record<string, string> = {};
  const meta: Record<string, SessionMeta> = {};
  for (const { file } of Object.values(cache?.entries || {})) {
    rows.push(...file.rows);
    if (file.host) hosts[file.device] = file.host;
    for (const [s, m] of Object.entries(file.meta)) if (!meta[s] || m.title) meta[s] = m;
  }
  return { rows, hosts, meta };
}
