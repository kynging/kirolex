/**
 * **会话增量同步的纯逻辑**（format 2）——「会话同步改成增量日志：S3 只传新增消息（zstd 压缩的 log 块 + snapshot）」。
 *
 * 云端布局（每条会话，`v1/sessions/<id>/` 下）：
 *   · `log/<设备>/<seq 8 位>.jsonl.zst` —— 那台设备每轮新增的操作，写一次不再改（If-None-Match: *）；
 *   · `snapshot.json` —— 当前快照指针（If-Match 条件写）：快照 key + 它已包含到每台设备的 seq；
 *   · `snapshot/<时间>-<设备>.jsonl.zst` —— 压实后的完整 transcript（纯 JSONL，DuckDB `read_json(..., compression='zstd')` 能直接读）；
 *   · `record.json` 照旧整份传（几 KB）。不再上传 `transcript.jsonl` / `history.md` 整文件。
 *
 * ## transcript 的「一条」是一行，不是一个消息 id
 *
 * transcript 不全是一 id 一行：中断后重发会复用同一个用户消息 id 再写一行，补记用量（`usageForMessageId`）也是单独一行。
 * 所以这里的单位是**行**，每行一个 key：有 `id` 的用 id，同一 id 第 n 次出现是 `id#n`；没有 id 的（解析不了的行）用内容摘要。
 * 内容 hash 按行的原文算 —— 物化出来的 transcript 和本机那份逐行原文一致（换行统一成 `\n`，空行不算）。
 *
 * ## 操作
 *   · `put`：新增或整行替换一行（同 key 再来一次 = 改写，例如一轮结束补 turnUsage）；
 *   · `cut`：去掉 `drop` 里列出的那些行（重跑 / 回滚截掉末尾、或中间删了几行）。只删**生成它的那台看到过**的行 ——
 *     另一台同时追加、还没被看到的消息不会被这次截断带走（这是和「丢掉 after 之后的所有消息」唯一的区别，`after` 只作记录）。
 *   · `hlc` = 混合逻辑时钟（毫秒 + 计数 + 设备），全局可比。新的行插在「最后一条 hlc 比它小的行」后面
 *     （按 hlc 顺序重放时就是追加在末尾）；同 key 的替换只认 hlc 更大的那次。
 *
 * 不 import electron，不碰网络和数据库 —— 都是能直接单测的纯函数。
 */

import crypto from 'crypto';
import zlib from 'zlib';
import { promisify } from 'util';
import { joinPrefix, LAYOUT } from './s3Sync.ts';

/** catalog 条目 / 快照指针里的格式号。只认 2；没有 = 老的整文件备份，待迁移。 */
export const LOG_FORMAT = 2;
/** zstd 压缩级别（实测 7 MB transcript：level 3 比 gzip 6 小 19%、快 3 倍）。 */
export const ZSTD_LEVEL = 3;
/** 某台设备自上次快照以来的 log 超过这么多块 / 这么多字节就压实。 */
export const COMPACT_BLOCKS = 50;
export const COMPACT_BYTES = 2 * 1024 * 1024;
/** 被新快照覆盖的 log 块 / 旧快照多久之后才真的删。 */
export const GC_DELAY_MS = 7 * 86_400_000;
/** 一次差异里「重传末尾」超过这么多字节就改成生成快照（只在顺序乱了时用得到）。 */
export const MAX_TAIL_REPUT_BYTES = 256 * 1024;

/* ------------------------------------------------------------------ 行 */

export interface Entry { key: string; line: string; hash: string }

export function lineHash(line: string): string {
  return crypto.createHash('sha256').update(line, 'utf-8').digest('hex').slice(0, 32);
}

export function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(typeof buf === 'string' ? Buffer.from(buf, 'utf-8') : buf).digest('hex');
}

/**
 * transcript 原文 → 行列表。空行不算；`\r\n` 的 `\r` 去掉。最后一段没有换行结尾、又解析不了 = 正在写的半行（`torn`），这一轮不算它。
 */
export function transcriptEntries(text: string): { entries: Entry[]; torn: boolean } {
  const parts = String(text || '').split('\n');
  const lastOpen = parts.length > 0 && parts[parts.length - 1] !== '';
  const seen = new Map<string, number>();
  const entries: Entry[] = [];
  let torn = false;
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i].replace(/\r$/, '');
    if (!line.trim()) continue;
    let id: string | null = null;
    let parsed = false;
    try {
      const o = JSON.parse(line);
      parsed = true;
      if (o && typeof o === 'object' && typeof o.id === 'string' && o.id) id = o.id;
    } catch { /* 解析不了 */ }
    if (!parsed && lastOpen && i === parts.length - 1) { torn = true; continue; }
    const base = id ?? `~${lineHash(line).slice(0, 16)}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    entries.push({ key: n === 1 ? base : `${base}#${n}`, line, hash: lineHash(line) });
  }
  return { entries, torn };
}

export function entriesText(entries: Array<{ line: string }>): string {
  return entries.length ? `${entries.map((e) => e.line).join('\n')}\n` : '';
}

/** 两份行列表是不是同一份（逐条比 key 和内容 hash）。 */
export function sameEntries(a: Array<{ key: string; hash: string }>, b: Array<{ key: string; hash: string }>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].key !== b[i].key || a[i].hash !== b[i].hash) return false;
  return true;
}

/* ------------------------------------------------------------------ 混合逻辑时钟 */

/** `000001765432100000-000000-<设备>`：字符串直接比大小就是时间顺序（同一毫秒按计数，再按设备）。 */
export function formatHlc(ms: number, counter: number, device: string): string {
  return `${String(Math.max(0, Math.floor(ms))).padStart(15, '0')}-${String(counter).padStart(6, '0')}-${device}`;
}

export function parseHlc(h: string): { ms: number; counter: number; device: string } | null {
  const m = /^(\d{15})-(\d{6})-(.+)$/.exec(String(h || ''));
  return m ? { ms: Number(m[1]), counter: Number(m[2]), device: m[3] } : null;
}

export class HlcClock {
  private ms = 0;
  private counter = 0;
  private device: string;
  private wall: () => number;
  constructor(device: string, wall: () => number = Date.now, last?: string | null) {
    this.device = device;
    this.wall = wall;
    if (last) this.observe(last);
  }
  /** 下一个时刻（严格大于之前给出的和看到过的）。 */
  tick(): string {
    const now = this.wall();
    if (now > this.ms) { this.ms = now; this.counter = 0; } else this.counter += 1;
    return formatHlc(this.ms, this.counter, this.device);
  }
  /** 看到别处的时刻：之后给出的都比它大（本机时钟慢也不会排到它前面）。 */
  observe(h: string): void {
    const p = parseHlc(h);
    if (!p) return;
    if (p.ms > this.ms || (p.ms === this.ms && p.counter > this.counter)) { this.ms = p.ms; this.counter = p.counter; }
  }
  last(): string { return formatHlc(this.ms, this.counter, this.device); }
}

/* ------------------------------------------------------------------ 操作 */

export interface PutOp { op: 'put'; id: string; after: string | null; msg?: unknown; raw?: string; hlc: string }
export interface CutOp { op: 'cut'; after: string | null; drop: string[]; hlc: string }
export type LogOp = PutOp | CutOp;
export type DraftOp = Omit<PutOp, 'hlc'> | Omit<CutOp, 'hlc'>;

/** 一行 → put 的正文：能原样往返的放 `msg`（JSON 对象，便于直接读），否则放原文 `raw`。 */
export function linePayload(line: string): { msg: unknown } | { raw: string } {
  try {
    const o = JSON.parse(line);
    if (JSON.stringify(o) === line) return { msg: o };
  } catch { /* 原文 */ }
  return { raw: line };
}

export function putLine(op: PutOp): string {
  return typeof op.raw === 'string' ? op.raw : JSON.stringify(op.msg);
}

/** 校验一条从桶里读到的操作；形状不对 → null（整块拒收，见 decodeBlock）。 */
export function validOp(o: any): LogOp | null {
  if (!o || typeof o !== 'object' || typeof o.hlc !== 'string' || !parseHlc(o.hlc)) return null;
  const after = o.after === null || typeof o.after === 'string' ? o.after : null;
  if (o.op === 'put' && typeof o.id === 'string' && o.id && (typeof o.raw === 'string' || o.msg !== undefined)) {
    return typeof o.raw === 'string' ? { op: 'put', id: o.id, after, raw: o.raw, hlc: o.hlc } : { op: 'put', id: o.id, after, msg: o.msg, hlc: o.hlc };
  }
  if (o.op === 'cut' && Array.isArray(o.drop) && o.drop.every((k: unknown) => typeof k === 'string')) return { op: 'cut', after, drop: o.drop, hlc: o.hlc };
  return null;
}

/* ------------------------------------------------------------------ 本机改了什么 */

/** 本机上次同步时的那份（`msg_index`）里的一行。`hlc` = 这行最初插进来的时刻（快照里来的为空串 = 最早）。 */
export interface IndexRow { key: string; hash: string; hlc: string; lineHlc: string }

export type DiffResult =
  | { kind: 'none' }
  | { kind: 'ops'; ops: DraftOp[]; puts: number; replaced: number; cut: number }
  /** 顺序乱了（中间插进了新行 / 行换了位置），增量表达代价太大 —— 改成生成一个新快照 */
  | { kind: 'snapshot'; why: string };

/**
 * **本机 transcript 和上次同步时比，改了什么**（不依赖渲染层怎么写文件）：
 *   · 索引里有、现在没了 → `cut`（列出这些 key）；
 *   · 同 key 内容 hash 变了 → `put`（替换）；
 *   · 新 key（都在末尾）→ `put`（追加）；
 *   · 留下来的行顺序变了、或新行插在中间 → 末尾那段整段重传（cut + 重新 put），超过 `MAX_TAIL_REPUT_BYTES` 就改成快照。
 */
export function diffEntries(index: IndexRow[], cur: Entry[]): DiffResult {
  const idxPos = new Map(index.map((r, i) => [r.key, i]));
  const curKeys = new Set(cur.map((e) => e.key));
  const removed = index.filter((r) => !curKeys.has(r.key)).map((r) => r.key);
  /* 顺序检查：留下来的行在索引里的位置严格递增，并且新行都在最后一条留下来的行之后 */
  let ordered = true;
  let lastPos = -1;
  let sawNew = false;
  for (const e of cur) {
    const p = idxPos.get(e.key);
    if (p === undefined) { sawNew = true; continue; }
    if (sawNew || p <= lastPos) { ordered = false; break; }
    lastPos = p;
  }
  const ops: DraftOp[] = [];
  if (!ordered) {
    /* 从第一处不一样的地方起，末尾整段重放：去掉索引里那之后的所有行，再按本机顺序重新 put */
    let p = 0;
    while (p < index.length && p < cur.length && index[p].key === cur[p].key) p++;
    const tail = cur.slice(p);
    const bytes = tail.reduce((s, e) => s + Buffer.byteLength(e.line), 0);
    if (bytes > MAX_TAIL_REPUT_BYTES) return { kind: 'snapshot', why: `order changed at line ${p + 1}, tail ${bytes} B` };
    const drop = index.slice(p).map((r) => r.key);
    if (drop.length) ops.push({ op: 'cut', after: p > 0 ? index[p - 1].key : null, drop });
    let prev = p > 0 ? cur[p - 1].key : null;
    for (const e of tail) { ops.push({ op: 'put', id: e.key, after: prev, ...linePayload(e.line) }); prev = e.key; }
    return { kind: 'ops', ops, puts: tail.length, replaced: 0, cut: drop.length };
  }
  if (removed.length) {
    const first = idxPos.get(removed[0])!;
    ops.push({ op: 'cut', after: first > 0 ? index[first - 1].key : null, drop: removed });
  }
  let replaced = 0;
  let puts = 0;
  let prev: string | null = null;
  for (const e of cur) {
    const p = idxPos.get(e.key);
    if (p === undefined) { ops.push({ op: 'put', id: e.key, after: prev, ...linePayload(e.line) }); puts++; }
    else if (index[p].hash !== e.hash) { ops.push({ op: 'put', id: e.key, after: prev, ...linePayload(e.line) }); replaced++; }
    prev = e.key;
  }
  if (!ops.length) return { kind: 'none' };
  return { kind: 'ops', ops, puts, replaced, cut: removed.length };
}

/* ------------------------------------------------------------------ 应用操作 */

export interface ViewRow { key: string; line: string; hash: string; hlc: string; lineHlc: string }

export function viewFromEntries(entries: Entry[], hlc = ''): ViewRow[] {
  return entries.map((e) => ({ ...e, hlc, lineHlc: hlc }));
}

export const byHlc = (a: { hlc: string }, b: { hlc: string }): number => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0);

/**
 * 把一批操作（会先按 hlc 排序）应用到一份视图上。返回新视图（不改原数组）和这批是不是**纯追加**（只有新行、都落在末尾）。
 * 已经应用过的同一条 put（同 key、hlc 不比现有的大）什么都不做 —— 重放幂等。
 */
/**
 * **删除标记**（key → 删掉它的那次 cut 的 hlc）：cut 之后才到、hlc 却比它小的 put（同一行别的设备离线写的、晚上传的）不能把那一行带回来 ——
 * 不然「先收到 cut、后收到 put」和「一次按 hlc 重放」结果不一样。本机存在 sync.db（cut_marks），云上跟着快照指针走（`SnapshotPointer.cuts`）。
 */
export type CutMarks = Record<string, string>;

export function applyOps(view: ViewRow[], opsIn: LogOp[], cutsIn: CutMarks = {}): { view: ViewRow[]; appendOnly: boolean; added: number; replaced: number; cut: number; appended: ViewRow[]; cuts: CutMarks } {
  const out = view.slice();
  const cuts: CutMarks = { ...cutsIn };
  const pos = (): Map<string, number> => new Map(out.map((r, i) => [r.key, i]));
  let at = pos();
  let appendOnly = true;
  let added = 0; let replaced = 0; let cut = 0;
  const appended: ViewRow[] = [];
  for (const op of [...opsIn].sort(byHlc)) {
    if (op.op === 'cut') {
      const drop = new Set(op.drop);
      for (const k of op.drop) if (!cuts[k] || cuts[k] < op.hlc) cuts[k] = op.hlc;
      const before = out.length;
      for (let i = out.length - 1; i >= 0; i--) if (drop.has(out[i].key) && out[i].lineHlc < op.hlc) out.splice(i, 1);
      if (out.length !== before) {
        cut += before - out.length;
        appendOnly = false;
        for (let i = appended.length - 1; i >= 0; i--) if (drop.has(appended[i].key)) appended.splice(i, 1);
        at = pos();
      }
      continue;
    }
    /* 这一行在这条 put 之后被删过：晚到的旧 put 不复活它 */
    if (cuts[op.id] && op.hlc < cuts[op.id]) continue;
    const line = putLine(op);
    const hash = lineHash(line);
    const i = at.get(op.id);
    if (i !== undefined) {
      if (op.hlc <= out[i].lineHlc) continue;
      if (out[i].hash !== hash) { replaced++; appendOnly = false; }
      out[i] = { ...out[i], line, hash, lineHlc: op.hlc };
      continue;
    }
    let j = out.length;
    while (j > 0 && out[j - 1].hlc > op.hlc) j--;
    const row: ViewRow = { key: op.id, line, hash, hlc: op.hlc, lineHlc: op.hlc };
    out.splice(j, 0, row);
    added++;
    if (j !== out.length - 1) appendOnly = false; else appended.push(row);
    at = j === out.length - 1 ? (at.set(op.id, j), at) : pos();
  }
  return { view: out, appendOnly, added, replaced, cut, appended, cuts };
}

/* ------------------------------------------------------------------ 编码 */

const zstdCompress = promisify(zlib.zstdCompress as any) as (buf: Buffer, opts: any) => Promise<Buffer>;
const zstdDecompress = promisify(zlib.zstdDecompress as any) as (buf: Buffer) => Promise<Buffer>;

export const ENCODING_META = 'kl-encoding';
export const SHA_META = 'kl-sha256';

export async function zstd(buf: Buffer): Promise<Buffer> {
  return zstdCompress(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL } });
}
export async function unzstd(buf: Buffer): Promise<Buffer> {
  return zstdDecompress(buf);
}

/** 压缩好的对象 + 要写进元数据的内容摘要（解压后的原文 sha256）。 */
export async function encodeBody(plain: Buffer): Promise<{ body: Buffer; meta: Record<string, string>; sha: string }> {
  const sha = sha256Hex(plain);
  return { body: await zstd(plain), meta: { [ENCODING_META]: 'zstd', [SHA_META]: sha }, sha };
}

/** 解压并核对摘要。对不上 / 解不开 → 抛（调用方重下一次，仍不对就报错不应用）。 */
export async function decodeBody(body: Buffer, meta: Record<string, string> | undefined): Promise<Buffer> {
  let plain: Buffer;
  try { plain = await unzstd(body); } catch (err: any) { throw new CorruptObject(`zstd: ${err?.message || err}`); }
  const want = meta?.[SHA_META];
  if (!want) throw new CorruptObject('no sha256 in object metadata');
  if (sha256Hex(plain) !== want) throw new CorruptObject('sha256 mismatch');
  return plain;
}

export class CorruptObject extends Error {}

export function encodeOps(ops: LogOp[]): Buffer {
  return Buffer.from(ops.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf-8');
}

export function decodeOps(plain: Buffer): LogOp[] {
  const out: LogOp[] = [];
  for (const line of plain.toString('utf-8').split('\n')) {
    if (!line.trim()) continue;
    let o: unknown;
    try { o = JSON.parse(line); } catch { throw new CorruptObject('unparseable op line'); }
    const v = validOp(o);
    if (!v) throw new CorruptObject('invalid op');
    out.push(v);
  }
  return out;
}

/* ------------------------------------------------------------------ key */

export function sessionBase(prefix: string | undefined, id: string): string {
  return `${joinPrefix(prefix)}${LAYOUT}/sessions/${id}/`;
}
export function logDir(prefix: string | undefined, id: string, device: string): string {
  return `${sessionBase(prefix, id)}log/${device}/`;
}
export function logKey(prefix: string | undefined, id: string, device: string, seq: number): string {
  return `${logDir(prefix, id, device)}${String(seq).padStart(8, '0')}.jsonl.zst`;
}
/** log 块 key → seq；不是这个形状 → null。 */
export function seqOfLogKey(key: string): number | null {
  const m = /\/(\d{8,})\.jsonl\.zst$/.exec(key);
  return m ? Number(m[1]) : null;
}
export function pointerKey(prefix: string | undefined, id: string): string {
  return `${sessionBase(prefix, id)}snapshot.json`;
}
export function snapshotKey(prefix: string | undefined, id: string, device: string, now: number): string {
  const iso = new Date(now).toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}-${iso.slice(20, 23)}`;
  return `${sessionBase(prefix, id)}snapshot/${stamp}-${device}.jsonl.zst`;
}
/** 老格式的整文件（迁移后移进云端回收站）。 */
export function legacyKeys(prefix: string | undefined, id: string): { transcript: string; history: string } {
  return { transcript: `${sessionBase(prefix, id)}transcript.jsonl`, history: `${sessionBase(prefix, id)}history.md` };
}
/** 增量同步自己的对象（恢复 / 移到云端时不当成会话目录里的文件下载）。 */
export function isLogLayoutKey(prefix: string | undefined, id: string, key: string): boolean {
  const b = sessionBase(prefix, id);
  if (!key.startsWith(b)) return false;
  const rest = key.slice(b.length);
  return rest === 'snapshot.json' || rest.startsWith('log/') || rest.startsWith('snapshot/');
}

/* ------------------------------------------------------------------ 快照指针 */

export interface SnapshotPointer {
  format: 2;
  key: string;
  /** 快照已经包含到每台设备的哪个 seq（重放时只取比它大的） */
  covers: Record<string, number>;
  msgs: number;
  lastKey: string | null;
  sha256: string;
  bytes: number;
  zbytes: number;
  at: number;
  by: string;
  /** 快照里最大的 hlc（之后生成的操作都比它大） */
  hlcMax?: string;
  /** 被删过的行（key → 删除那次的 hlc）：快照之后才到的、更早的 put 不能把它们带回来（见 CutMarks） */
  cuts?: CutMarks;
  /**
   * **快照里每一行的版本**（旁边一个对象 `snapshot/<…>.versions.json.zst`，按行的顺序 `[插入 hlc, 内容 hlc]`）：
   * 压实之后才上传的、更早的改写不能盖掉快照里更新的那一版；插队的位置也按它排。快照正文保持纯 transcript（DuckDB 能直接读）。
   */
  versions?: { key: string; sha256: string };
  /**
   * **快照代数**：只有「改了内容」的快照（顺序乱了时本机整份重写，见 rebaseSnapshot）才加一；压实只是把 log 收进来，代数不变。
   * catalog 条目带着它（`snapEpoch`）—— 别的设备应用过的代数比它小，就知道要按新快照重新接上（这种变化没有新的 log 块可拉）。
   */
  epoch?: number;
}

/** 快照正文的 key → 它的逐行版本对象的 key。 */
export function versionsKeyOf(snapshotKey: string): string {
  return snapshotKey.replace(/\.jsonl\.zst$/, '') + '.versions.json.zst';
}

export function parsePointer(text: string): SnapshotPointer | null {
  try {
    const p = JSON.parse(text);
    if (!p || p.format !== LOG_FORMAT || typeof p.key !== 'string' || !p.covers || typeof p.covers !== 'object') return null;
    const covers: Record<string, number> = {};
    for (const [d, s] of Object.entries(p.covers)) if (Number.isInteger(s) && (s as number) >= 0) covers[d] = s as number;
    const cuts: CutMarks = {};
    if (p.cuts && typeof p.cuts === 'object') for (const [k, h] of Object.entries(p.cuts)) if (typeof h === 'string' && parseHlc(h)) cuts[k] = h;
    return { ...p, covers, cuts };
  } catch { return null; }
}

/** 两份 logHead 合并（每台设备取大的）。 */
export function mergeHeads(...hs: Array<Record<string, number> | undefined | null>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of hs) for (const [d, s] of Object.entries(h || {})) if (Number.isFinite(s)) out[d] = Math.max(out[d] ?? 0, Number(s));
  return out;
}

/**
 * **快照内容 = 本机这份为主 + 云上有、本机没见过的行**（顺序乱了时用）：本机删掉的（索引里有、现在没了）不补回；
 * 云上独有的行插在它在云上的前一行后面（前一行本机没有就放到最后）。不丢别的设备的内容。
 */
export function unionForSnapshot(local: Entry[], cloud: ViewRow[], removedHere: Set<string>): Entry[] {
  const have = new Set(local.map((e) => e.key));
  const out: Entry[] = local.slice();
  for (let i = 0; i < cloud.length; i++) {
    const c = cloud[i];
    if (have.has(c.key) || removedHere.has(c.key)) continue;
    let j = out.length;
    for (let k = i - 1; k >= 0; k--) {
      const idx = out.findIndex((e) => e.key === cloud[k].key);
      if (idx >= 0) { j = idx + 1; break; }
    }
    out.splice(j, 0, { key: c.key, line: c.line, hash: c.hash });
    have.add(c.key);
  }
  return out;
}
