/**
 * **会话增量同步的流程**（format 2，纯逻辑见 `sessionLog.ts`，本机状态见 `syncDb.ts`）。
 *
 * 每轮、每条会话：
 *   1. **上传**（`pushSession`）：transcript 的大小 / 修改时间没变就什么都不读；变了就和 `msg_index` 比出操作，
 *      先进 `pending_ops`（和新索引同一个事务），再作为本机下一块 `log/<设备>/<seq>.jsonl.zst` 条件写上去（If-None-Match: *）。
 *      上传失败 → 操作留在 pending_ops，下轮先补传；传上去了但本机没记下（崩了）→ 下轮同一块再写碰到 412，内容摘要一样就当成功，不重复。
 *   2. **第一次**（`establish`）：桶里还没有快照指针 = 老格式，用本机 transcript（和桶里老的 `transcript.jsonl` 取全集）生成第一个快照，
 *      **下载回来解压逐条比对**一致后才写指针、把老的整文件移进云端回收站（`trash-legacy/`，保留 365 天）；
 *      已经有指针（别的电脑先迁移了 / 本机 sync.db 丢了）= 接上：物化云上那份，本机多出来的照常作为操作传上去。
 *   3. **拉取**（`pullSession`，只对开了「在其他电脑上同步」的）：catalog 的 `logHead` 说某台设备有新块才 LIST（StartAfter 上次读到的 key）、
 *      下载、校验 sha256、按 hlc 应用。纯追加且会话空闲 → 直接追加到本机 transcript，不断开执行器；有截断 / 替换 / 插队 → 走改写（调用方断开执行器、
 *      本机那份先进回收站）；会话正忙 → 推迟到下一轮（游标不动）。落后到需要的块已被压实删掉 → 从快照重新接上。
 *   4. **压实**（`compactIfNeeded`）：本机自上次快照以来超过 50 块或 2 MB → 物化云上那份生成新快照（条件写指针），
 *      下载回来比对通过才把它覆盖的本机 log 块 / 旧快照记进 gc，7 天后才真的删（`runGc`）。
 *
 * S3 和本机文件都经接口注入 —— 测试用内存里的假桶、临时目录跑端到端。不 import electron。
 */

import { joinPrefix, LAYOUT } from './s3Sync.ts';
import {
  type CutMarks, applyOps, byHlc, COMPACT_BLOCKS, COMPACT_BYTES, CorruptObject, decodeBody, decodeOps, diffEntries, encodeBody, encodeOps,
  entriesText, GC_DELAY_MS, HlcClock, legacyKeys, logDir, logKey, parsePointer, pointerKey, sameEntries, seqOfLogKey,
  sessionBase, SHA_META, sha256Hex, mergeHeads, versionsKeyOf, linePayload, snapshotKey, transcriptEntries, unionForSnapshot, viewFromEntries, LOG_FORMAT,
  type Entry, type IndexRow, type LogOp, type SnapshotPointer, type ViewRow,
} from './sessionLog.ts';
import type { SyncDb } from './syncDb.ts';
import { orderTurns } from './turnOrder.ts';

/* ------------------------------------------------------------------ 注入 */

export type PutCond = { ifMatch: string } | { ifNoneMatch: '*' };

export interface LogBucket {
  get(key: string): Promise<{ body: Buffer; meta: Record<string, string>; etag: string } | null>;
  put(key: string, body: Buffer, o: { type: string; meta?: Record<string, string>; cond?: PutCond }): Promise<'ok' | 'conflict'>;
  /** 一个前缀下的对象（StartAfter：只要字典序在它后面的） */
  list(prefix: string, startAfter?: string): Promise<Array<{ key: string; size: number }>>;
  del(key: string): Promise<void>;
  /** 只有对象还是 etag 那一版才删；不给 = 直接删 */
  delIf?(key: string, etag: string): Promise<'ok' | 'conflict' | 'unsupported'>;
}

/** 本机那条会话（index.ts 接真文件 / 执行器状态；测试用临时目录）。 */
export interface LocalSession {
  stat(): { size: number; mtime: number } | null;
  read(): string | null;
  /** 纯追加这些行（文件末尾没换行先补一个） */
  append(lines: string[]): void;
  /** 整份改写（调用方：断开执行器、原来那份先进本机回收站） */
  rewrite(text: string, why: string): void;
  /**
   * 正在跑一轮 / 正在接上 / 正在换执行器。**不是推迟同步的理由**（2026-12-16「同步和会话应该是两回事」）：
   * 忙的时候照常合并（只写一行日志）；真正防覆盖的是写入前紧挨着的 unchangedSince。改写时忙的会话不断开执行器（见 index.ts 的 logLocal）。
   */
  isBusy(): boolean;
  /** 开了「在其他电脑上同步」：别的设备的改动要写进本机 */
  shared: boolean;
}

export type LogLevel = 'info' | 'warn';

export interface LogCtx {
  bucket: LogBucket;
  db: SyncDb;
  prefix?: string;
  device: string;
  clock: HlcClock;
  now: () => number;
  log: (level: LogLevel, msg: string) => void;
}

export const LOG_CONTENT_TYPE = 'application/zstd';
/** 迁移时老的整文件移进这里（不进会话的云端回收站界面 —— 那是整条会话的）。 */
export const LEGACY_TRASH_DIR = 'trash-legacy';
export const LEGACY_TRASH_DAYS = 365;

export function legacyTrashRoot(prefix?: string): string {
  return `${joinPrefix(prefix)}${LAYOUT}/${LEGACY_TRASH_DIR}/`;
}

/* ------------------------------------------------------------------ 结果 */

export interface PushResult {
  up: number; bytes: number; cut: number; replaced: number;
  snapshot?: string;
  established?: 'migrated' | 'joined';
  deferred?: string;
  /** 本机这一轮之后的 log 头（catalog 的 logHead 用） */
  head: number;
  /** 这一轮写过 / 接上的快照的校验信息（catalog 的 check 用） */
  check?: StateCheck;
}

/** 快照本身的校验信息：log 头 = 快照覆盖到的；给了快照里的行就带上内容摘要。 */
const checkOf = (p: SnapshotPointer, entries?: Entry[]): StateCheck => ({
  key: p.key, msgs: p.msgs, lastKey: p.lastKey, heads: { ...p.covers }, ...(entries ? { digest: stateDigest(entries) } : null),
});

/**
 * **本机索引就是云上那份**（mirror）：本机知道的云上状态（快照 + 它应用过的 log）和本机索引一模一样。
 * 只有这时本机才能替 catalog 写「重放到这批 log 头应该是几行、内容摘要是什么」（localCheck）。存在 sync.db 的 meta 里。
 */
function setMirror(ctx: LogCtx, id: string, on: boolean): void { ctx.db.setMeta(`mirror:${id}`, on ? '1' : '0'); }

/**
 * **这一轮之后写进 catalog 的最终校验**（不只是快照）：本机索引是云上那份（mirror）、没有没传上去的操作、别的设备在 catalog 里的头
 * 本机都已经应用到了 → 记下这批 log 头、重放出来的行数、末条、内容摘要。恢复 / 移到云端时按同一批头重放，对不上就拒绝。
 * 判断不了（没开跨电脑同步、别的设备有本机没拉的新块…）→ null（catalog 里保留原来那份）。
 */
export function localCheck(ctx: LogCtx, id: string, catalogHeads: Record<string, number> | undefined): StateCheck | null {
  const st = ctx.db.state(id);
  if (!st.established || ctx.db.getMeta(`mirror:${id}`) !== '1' || ctx.db.pending(id).length) return null;
  const seen = ctx.db.snapshotSeen(id);
  if (!seen) return null;
  const cursors = ctx.db.cursors(id);
  /* 只按本机**真的应用过**的位置（游标）算，不按快照覆盖到的 —— 本机写的快照可能包含本机还没拉的块（见 appliedStart） */
  const startOf = (dev: string): number => cursors.get(dev)?.lastSeq ?? 0;
  for (const [d, h] of Object.entries(catalogHeads || {})) if (d !== ctx.device && Number(h) > startOf(d)) return null;
  const heads: Record<string, number> = {};
  for (const [d, c] of cursors) heads[d] = c.lastSeq;
  heads[ctx.device] = Math.max(heads[ctx.device] ?? 0, st.ownSeq);
  const index = ctx.db.index(id);
  return { key: seen.key, heads, msgs: index.length, lastKey: index.length ? index[index.length - 1].key : null, digest: stateDigest(index) };
}

export interface PullResult {
  down: number; added: number; replaced: number; cut: number;
  applied?: 'append' | 'rewrite';
  deferred?: string;
  rejoined?: boolean;
}

/* ------------------------------------------------------------------ 读对象 */

/** 下载 + 解压 + 核对 sha256；不对就重下一次，仍不对就抛 CorruptObject（不应用）。 */
export async function fetchVerified(ctx: LogCtx, key: string): Promise<Buffer> {
  let last: unknown;
  for (let i = 0; i < 2; i++) {
    const got = await ctx.bucket.get(key);
    if (!got) throw new CorruptObject(`missing object ${key}`);
    try { return await decodeBody(got.body, got.meta); } catch (err) {
      if (!(err instanceof CorruptObject)) throw err;
      last = err;
      ctx.log('warn', `log 对象校验不通过（${err.message}），重新下载一次：${key}`);
    }
  }
  throw new CorruptObject(`${(last as Error)?.message || 'corrupt'}: ${key}`);
}

export async function readPointer(ctx: LogCtx, id: string): Promise<{ ptr: SnapshotPointer; etag: string } | null> {
  const got = await ctx.bucket.get(pointerKey(ctx.prefix, id));
  if (!got) return null;
  const ptr = parsePointer(got.body.toString('utf-8'));
  if (!ptr) throw new CorruptObject(`unreadable snapshot.json for ${id}`);
  return { ptr, etag: got.etag };
}

export interface CloudState {
  ptr: SnapshotPointer;
  etag: string;
  view: ViewRow[];
  /** 每台设备读到的最后一块（含快照已覆盖的） */
  heads: Record<string, number>;
  lastKeys: Record<string, string>;
  ops: number;
  /** 快照本身那一份（校验用） */
  snapshotEntries: Entry[];
  /** 快照那一份带上逐行版本（重放的起点） */
  base: ViewRow[];
  /** 重放之后的删除标记（快照带的 + 这些 log 里的 cut） */
  cuts: CutMarks;
  /** 快照之后的每条操作和它来自哪台设备的第几块（只重放到某个 logHead 时用，见 cloudTranscript） */
  tagged: Array<{ dev: string; seq: number; op: LogOp }>;
}

/**
 * **一份状态的内容摘要**（和顺序无关）：每行的 key + 内容 hash 排序后的 sha256。catalog 的 check 记它，
 * 恢复 / 移到云端时按同一批 log 头重放出来的那份要和它一样（不只看快照）。
 */
export function stateDigest(rows: Array<{ key: string; hash: string }>): string {
  return sha256Hex(rows.map((r) => `${r.key}:${r.hash}`).sort().join('\n')).slice(0, 32);
}

/** catalog 条目里的校验信息：哪批 log 头（每台设备读到第几块）、重放出来几行、末条、内容摘要。 */
export interface StateCheck { key: string; msgs: number; lastKey: string | null; heads?: Record<string, number>; digest?: string }

/** 只重放到 `heads`（每台设备第几块，没列的设备 = 只用快照里的）为止。 */
export function replayUpTo(cloud: CloudState, heads: Record<string, number>): ViewRow[] {
  const ops = cloud.tagged.filter((t) => t.seq <= (heads[t.dev] ?? 0)).map((t) => t.op);
  return applyOps(cloud.base, ops, cloud.ptr.cuts || {}).view;
}

/** 一台设备在 `start` 之后的块（必须从 start+1 连续）；缺块 → 抛。 */
function contiguous(keys: string[], start: number, dev: string): Array<{ key: string; seq: number }> {
  const out = keys.map((key) => ({ key, seq: seqOfLogKey(key) ?? -1 })).filter((x) => x.seq > start).sort((a, b) => a.seq - b.seq);
  let want = start + 1;
  for (const x of out) {
    if (x.seq !== want) throw new LogGap(`log of ${dev} jumps from ${want - 1} to ${x.seq}`);
    want++;
  }
  return out;
}

export class LogGap extends Error {}

/**
 * **物化云上那份**：快照（校验 sha256）+ 所有设备在快照之后的 log 块（逐块校验），按 hlc 重放。没有指针 → null。
 */
export async function materializeCloud(ctx: LogCtx, id: string): Promise<CloudState | null> {
  const got = await readPointer(ctx, id);
  if (!got) return null;
  const { ptr, etag } = got;
  const plain = await fetchVerified(ctx, ptr.key);
  if (ptr.sha256 && ptr.sha256 !== sha256Hex(plain)) throw new CorruptObject(`snapshot sha256 differs from snapshot.json: ${ptr.key}`);
  const snapshotEntries = transcriptEntries(plain.toString('utf-8')).entries;
  const base = viewFromEntries(snapshotEntries);
  if (ptr.versions) {
    /* 逐行版本：和快照正文一一对应（行数不一样 / 摘要不对 = 坏了，不用） */
    const vplain = await fetchVerified(ctx, ptr.versions.key);
    if (ptr.versions.sha256 && sha256Hex(vplain) !== ptr.versions.sha256) throw new CorruptObject(`versions sha256 differs from snapshot.json: ${ptr.versions.key}`);
    let arr: unknown;
    try { arr = JSON.parse(vplain.toString('utf-8')); } catch { arr = null; }
    if (!Array.isArray(arr) || arr.length !== base.length) throw new CorruptObject(`versions of ${ptr.key} do not match its lines`);
    arr.forEach((v, i) => {
      const [h, lh] = Array.isArray(v) ? v : [];
      base[i] = { ...base[i], hlc: typeof h === 'string' ? h : '', lineHlc: typeof lh === 'string' ? lh : '' };
      if (base[i].lineHlc) ctx.clock.observe(base[i].lineHlc);
    });
  }
  const byDev = new Map<string, string[]>();
  const logBase = `${sessionBase(ctx.prefix, id)}log/`;
  for (const o of await ctx.bucket.list(logBase)) {
    const dev = o.key.slice(logBase.length).split('/')[0];
    if (!dev || seqOfLogKey(o.key) === null) continue;
    if (!byDev.has(dev)) byDev.set(dev, []);
    byDev.get(dev)!.push(o.key);
  }
  const heads: Record<string, number> = { ...ptr.covers };
  const lastKeys: Record<string, string> = {};
  const ops: LogOp[] = [];
  const tagged: CloudState['tagged'] = [];
  for (const [dev, keys] of byDev) {
    const start = ptr.covers[dev] ?? 0;
    for (const x of contiguous(keys, start, dev)) {
      const got = decodeOps(await fetchVerified(ctx, x.key));
      ops.push(...got);
      for (const op of got) tagged.push({ dev, seq: x.seq, op });
      heads[dev] = x.seq;
      lastKeys[dev] = x.key;
    }
    if (!lastKeys[dev]) {
      const all = keys.filter((k) => (seqOfLogKey(k) ?? -1) <= start).sort();
      if (all.length) lastKeys[dev] = all[all.length - 1];
    }
  }
  for (const op of ops) ctx.clock.observe(op.hlc);
  if (ptr.hlcMax) ctx.clock.observe(ptr.hlcMax);
  noteEpoch(ctx, id, ptr.epoch);
  const res = applyOps(base, ops, ptr.cuts || {});
  return { ptr, etag, view: res.view, heads, lastKeys, ops: ops.length, snapshotEntries, base, cuts: res.cuts, tagged };
}

/* ------------------------------------------------------------------ 写快照 */

export type SnapshotWrite = { ok: true; ptr: SnapshotPointer; entries: Entry[] } | { ok: false; conflict?: boolean; why: string };

/**
 * **写一个快照**：传快照对象 → **下载回来解压、逐条比对 key 和内容 hash** → 条件写指针。
 * 比对不一致 / 指针被别人抢先改了 → 删掉刚传的快照对象，不 ok（调用方下一轮重试）。返回的 `entries` 是快照里的规范行（索引用它）。
 */
export async function writeSnapshot(
  ctx: LogCtx, id: string, entries: Array<Entry & { hlc?: string; lineHlc?: string }>, covers: Record<string, number>, cond: PutCond, prev?: SnapshotPointer | null, cuts: CutMarks = {}, bumpEpoch = false,
): Promise<SnapshotWrite> {
  const text = entriesText(entries);
  const canonical = transcriptEntries(text).entries;
  const plain = Buffer.from(text, 'utf-8');
  const enc = await encodeBody(plain);
  const key = snapshotKey(ctx.prefix, id, ctx.device, ctx.now());
  if (await ctx.bucket.put(key, enc.body, { type: LOG_CONTENT_TYPE, meta: enc.meta, cond: { ifNoneMatch: '*' } }) !== 'ok') {
    return { ok: false, why: `snapshot key already exists: ${key}` };
  }
  let back: Entry[] | null = null;
  try { back = transcriptEntries((await fetchVerified(ctx, key)).toString('utf-8')).entries; } catch (err: any) {
    if (!(err instanceof CorruptObject)) throw err;
    back = null;
  }
  if (!back || !sameEntries(back, canonical)) {
    try { await ctx.bucket.del(key); } catch { /* 留着也不会被指向 */ }
    return { ok: false, why: 'snapshot read back differs from the source' };
  }
  /*
    **逐行版本**（[插入 hlc, 内容 hlc]，和正文按行对应）：压实前后按 hlc 重放结果要一样 —— 没有它，压实之后才到的更早的改写会盖掉快照里更新的那一版。
    全是空的（迁移来的第一个快照）就不写。同样下载回来比对过才算数。
  */
  const vrows = entries.map((e) => [e.hlc || '', e.lineHlc || '']);
  let versions: SnapshotPointer['versions'];
  if (vrows.some(([h, lh]) => h || lh)) {
    const vkey = versionsKeyOf(key);
    const venc = await encodeBody(Buffer.from(JSON.stringify(vrows), 'utf-8'));
    const dropBoth = async (): Promise<void> => { for (const k of [key, vkey]) { try { await ctx.bucket.del(k); } catch { /* 留着也不会被指向 */ } } };
    if (await ctx.bucket.put(vkey, venc.body, { type: LOG_CONTENT_TYPE, meta: venc.meta, cond: { ifNoneMatch: '*' } }) !== 'ok') {
      await dropBoth();
      return { ok: false, why: `snapshot versions key already exists: ${vkey}` };
    }
    let vback: string | null = null;
    try { vback = (await fetchVerified(ctx, vkey)).toString('utf-8'); } catch (err: any) { if (!(err instanceof CorruptObject)) throw err; }
    if (vback !== JSON.stringify(vrows)) { await dropBoth(); return { ok: false, why: 'snapshot versions read back differ from the source' }; }
    versions = { key: vkey, sha256: venc.sha };
  }
  const ptr: SnapshotPointer = {
    format: LOG_FORMAT, key, covers, msgs: canonical.length, lastKey: canonical.length ? canonical[canonical.length - 1].key : null,
    sha256: enc.sha, bytes: plain.length, zbytes: enc.body.length, at: ctx.now(), by: ctx.device, hlcMax: ctx.clock.last(),
    /* 删除标记跟着快照走：压实之后才到的、更早的 put 也不复活被删的行（快照里还在的行不用记） */
    cuts: Object.fromEntries(Object.entries(cuts).filter(([k]) => !canonical.some((e) => e.key === k))),
    ...(versions ? { versions } : null),
    /* 代数：改了内容的快照（bumpEpoch）加一，压实沿用上一个的 */
    epoch: (Number(prev?.epoch) || 0) + (bumpEpoch ? 1 : 0),
  };
  const r = await ctx.bucket.put(pointerKey(ctx.prefix, id), Buffer.from(JSON.stringify(ptr, null, 2), 'utf-8'), { type: 'application/json', cond });
  if (r !== 'ok') {
    for (const k of [key, versions?.key]) if (k) { try { await ctx.bucket.del(k); } catch { /* 同上 */ } }
    return { ok: false, conflict: true, why: 'snapshot.json was changed by another device' };
  }
  noteEpoch(ctx, id, ptr.epoch);
  /* 被新快照取代的旧快照（连同它的逐行版本）7 天后才删 */
  if (prev?.key && prev.key !== key) ctx.db.scheduleGc(id, [prev.key, ...(prev.versions?.key ? [prev.versions.key] : [])], ctx.now() + GC_DELAY_MS);
  return { ok: true, ptr, entries: canonical };
}

/* ------------------------------------------------------------------ 上传 */

const rowsOf = (v: Array<{ key: string; hash: string; hlc?: string; lineHlc?: string }>): IndexRow[] =>
  v.map((r) => ({ key: r.key, hash: r.hash, hlc: r.hlc ?? '', lineHlc: r.lineHlc ?? '' }));

/** 读本机 transcript：前后两次 stat 一样才把这次的大小 / 时间当成「处理过的」（读的中途又写了 = 下轮再读）。 */
function readLocal(local: LocalSession): { entries: Entry[]; torn: boolean; stat: { size: number; mtime: number } | null } | null {
  const s0 = local.stat();
  if (!s0) return null;
  const text = local.read();
  if (text === null) return null;
  const s1 = local.stat();
  const { entries, torn } = transcriptEntries(text);
  const stable = !!s1 && s1.size === s0.size && s1.mtime === s0.mtime && !torn;
  return { entries, torn, stat: stable ? s1 : null };
}

/**
 * **本机 transcript 还是不是之前读到的那份**（下载 / 等网络之后、写本机文件之前紧挨着调，中间不能有 await）：
 * 重新读一遍逐行比。这期间渲染层写了新消息 / 改写了 → false，调用方不写、不推进游标。
 */
function unchangedSince(local: LocalSession, before: Entry[]): boolean {
  const text = local.read();
  if (text === null) return before.length === 0;
  const now = transcriptEntries(text);
  return !now.torn && sameEntries(now.entries, before);
}

/** 会话正在跑一轮时照常写本机（不推迟）：记一行，以后好确认。紧挨着写入之前调。 */
function noteBusyMerge(ctx: LogCtx, id: string, local: LocalSession, n: number): void {
  if (local.isBusy()) ctx.log('info', `log sid=${id} 应用 ${n} 条（会话忙，照常合并）`);
}

/** 把 pending_ops 作为本机下一块传上去。没有就什么都不做。返回传了几条 / 多少字节。 */
export async function flushPending(ctx: LogCtx, id: string): Promise<{ ops: number; bytes: number; cut: number }> {
  const ops = ctx.db.pending(id);
  if (!ops.length) return { ops: 0, bytes: 0, cut: 0 };
  const enc = await encodeBody(encodeOps(ops));
  let seq = ctx.db.state(id).ownSeq + 1;
  let key = '';
  for (let attempt = 0; ; attempt++) {
    key = logKey(ctx.prefix, id, ctx.device, seq);
    if (await ctx.bucket.put(key, enc.body, { type: LOG_CONTENT_TYPE, meta: enc.meta, cond: { ifNoneMatch: '*' } }) === 'ok') break;
    const existing = await ctx.bucket.get(key);
    /* 上次传上去了、本机没记下（崩了 / 写库失败）：内容一样 = 就是这一块，不重复传 */
    if (existing && existing.meta?.[SHA_META] === enc.sha) break;
    if (attempt >= 2) throw new Error(`log seq ${seq} of ${id} is taken and could not find a free one`);
    /* 这个 seq 被占了（本机 sync.db 丢过）：接在本机目录里最大的那块后面 */
    const max = Math.max(seq, ...(await ctx.bucket.list(logDir(ctx.prefix, id, ctx.device))).map((o) => seqOfLogKey(o.key) ?? 0));
    seq = max + 1;
  }
  const st = ctx.db.state(id);
  ctx.db.tx(() => {
    ctx.db.clearPending(id, ops.map((o) => o.hlc));
    ctx.db.setState(id, { ownSeq: seq, ownBlocks: st.ownBlocks + 1, ownBytes: st.ownBytes + enc.body.length, updatedAt: ctx.now() });
    ctx.db.setCursor(id, { device: ctx.device, lastSeq: seq, lastKey: key });
    ctx.db.setMeta('hlc', ctx.clock.last());
  });
  return { ops: ops.length, bytes: enc.body.length, cut: ops.filter((o) => o.op === 'cut').reduce((s, o) => s + (o as any).drop.length, 0) };
}

/**
 * **这一轮上传这条会话**：第一次就迁移 / 接上（`establish`）；之后只传和 `msg_index` 比出来的那几条。
 */
export async function pushSession(ctx: LogCtx, id: string, local: LocalSession): Promise<PushResult> {
  const st0 = ctx.db.state(id);
  if (!st0.established) return establish(ctx, id, local);
  const flushed = await flushPending(ctx, id);
  const res: PushResult = { up: flushed.ops, bytes: flushed.bytes, cut: flushed.cut, replaced: 0, head: ctx.db.state(id).ownSeq };
  const s = local.stat();
  const st = ctx.db.state(id);
  if (!s || (s.size === st.tSize && s.mtime === st.tMtime)) {
    await compactIfNeeded(ctx, id, res);
    return res;
  }
  let cur = readLocal(local);
  if (!cur) return res;
  /*
    **开了跨电脑同步的，上传前按轮排好**（turnOrder）：本机这一轮的回答完成时追加在末尾，中间要是已经合并进了另一台的问答，
    就和它的问题分开了 —— 挪回它的问题后面再传（读和写之间没有 await，不会盖掉这期间写的）。顺序变了下面照常按「顺序变了」传。
  */
  if (local.shared && !cur.torn) {
    const ordered = orderTurns(cur.entries);
    if (ordered !== cur.entries) {
      ctx.log('info', `log sid=${id} 按消息时间整理顺序（回答挪回它的问题后面），改写本机后上传`);
      local.rewrite(entriesText(ordered), 'order');
      cur = readLocal(local);
      if (!cur) return res;
    }
  }
  const index = ctx.db.index(id);
  const d = diffEntries(index, cur.entries);
  if (d.kind === 'none') {
    ctx.db.setState(id, { tSize: cur.stat?.size ?? -1, tMtime: cur.stat?.mtime ?? -1 });
    await compactIfNeeded(ctx, id, res);
    return res;
  }
  if (d.kind === 'snapshot') {
    ctx.log('info', `log sid=${id} 顺序变了（${d.why}），改成生成快照`);
    const w = await rebaseSnapshot(ctx, id, cur.entries, index, cur.stat);
    return { ...res, snapshot: w?.key, ...(w ? { check: checkOf(w) } : null), head: ctx.db.state(id).ownSeq };
  }
  const ops: LogOp[] = d.ops.map((o) => ({ ...o, hlc: ctx.clock.tick() }) as LogOp);
  const applied = applyOps(index.map((r) => ({ ...r, line: '' })), ops, ctx.db.cuts(id));
  const next = applied.view;
  if (!sameEntries(next, cur.entries)) {
    /* 增量算出来的和本机对不上（不该发生）：改成快照，写日志 */
    ctx.log('warn', `log sid=${id} 增量结果和本机 transcript 对不上，改成生成快照`);
    const w = await rebaseSnapshot(ctx, id, cur.entries, index, cur.stat);
    return { ...res, snapshot: w?.key, ...(w ? { check: checkOf(w) } : null), head: ctx.db.state(id).ownSeq };
  }
  ctx.db.tx(() => {
    ctx.db.addPending(id, ops);
    ctx.db.replaceIndex(id, rowsOf(next));
    ctx.db.mergeCuts(id, applied.cuts);
    ctx.db.setState(id, { tSize: cur.stat?.size ?? -1, tMtime: cur.stat?.mtime ?? -1, updatedAt: ctx.now() });
    ctx.db.setMeta('hlc', ctx.clock.last());
  });
  const f = await flushPending(ctx, id);
  res.up += f.ops; res.bytes += f.bytes; res.cut += f.cut; res.replaced += d.replaced;
  res.head = ctx.db.state(id).ownSeq;
  await compactIfNeeded(ctx, id, res);
  return res;
}

/** 顺序乱了、增量太大：先把没传的补传，再以「本机为主 + 云上独有的」生成新快照。返回新指针；没写成 → null。 */
async function rebaseSnapshot(ctx: LogCtx, id: string, entries: Entry[], index: IndexRow[], stat: { size: number; mtime: number } | null): Promise<SnapshotPointer | null> {
  await flushPending(ctx, id);
  const cloud = await materializeCloud(ctx, id);
  if (!cloud) throw new Error(`snapshot.json of ${id} disappeared`);
  const removedHere = new Set(index.map((r) => r.key).filter((k) => !entries.some((e) => e.key === k)));
  /*
    逐行版本跟着写进快照：云上那一版内容一样就用云上的版本，本机索引里内容一样就用索引的；
    本机改过、还没作为操作传过的行记一个新时刻（比云上任何一版都新 —— 本机这次就是最后一次改它）。
  */
  const cloudRow = new Map(cloud.view.map((r) => [r.key, r]));
  const idxRow = new Map(index.map((r) => [r.key, r]));
  const content = unionForSnapshot(entries, cloud.view, removedHere).map((e) => {
    const v = cloudRow.get(e.key)?.hash === e.hash ? cloudRow.get(e.key)! : idxRow.get(e.key)?.hash === e.hash ? idxRow.get(e.key)! : null;
    if (v) return { ...e, hlc: v.hlc, lineHlc: v.lineHlc };
    const t = ctx.clock.tick();
    return { ...e, hlc: cloudRow.get(e.key)?.hlc ?? idxRow.get(e.key)?.hlc ?? t, lineHlc: t };
  });
  const cuts = { ...cloud.cuts, ...ctx.db.cuts(id) };
  /* 改了内容（顺序）的快照：代数加一 —— 别的设备没有新的 log 块可拉，靠 catalog 的 snapEpoch 发现、重新接上 */
  const w = await writeSnapshot(ctx, id, content, cloud.heads, { ifMatch: cloud.etag }, cloud.ptr, cuts, true);
  if (!w.ok) { ctx.log('warn', `log sid=${id} 快照没写成（${w.why}），下轮再试`); return null; }
  await scheduleOwnGc(ctx, id, w.ptr);
  const versionOf = new Map(content.map((e) => [e.key, e]));
  const localRows = viewFromEntries(transcriptEntries(entriesText(entries)).entries)
    .map((r) => ({ ...r, hlc: versionOf.get(r.key)?.hlc ?? '', lineHlc: versionOf.get(r.key)?.lineHlc ?? '' }));
  ctx.db.tx(() => {
    ctx.db.replaceIndex(id, rowsOf(localRows));
    ctx.db.mergeCuts(id, cuts);
    const mirror = sameEntries(localRows, w.entries);
    setMirror(ctx, id, mirror);
    ctx.db.setState(id, { tSize: stat?.size ?? -1, tMtime: stat?.mtime ?? -1, ownBlocks: 0, ownBytes: 0, updatedAt: ctx.now() });
    ctx.db.setSnapshotSeen(id, { key: w.ptr.key, covers: w.ptr.covers, etag: '', at: w.ptr.at });
    /* 快照里有本机没有的（别的设备的块本机还没拉）：读取进度不动，下面照常拉；本机这份就是快照才能推进 */
    if (mirror) { advanceCursors(ctx, id, cloud); setAppliedEpoch(ctx, id, w.ptr.epoch); }
  });
  return w.ptr;
}

/**
 * **快照代数**：`ptrEpoch:<id>` = 本机见过（读到 / 写过）的最大快照代数，写进 catalog 的 snapEpoch 让别的设备知道；
 * `epoch:<id>` = 本机这份已经按哪一代快照对齐过。前者比后者大（catalog 说的也算）= 有一次改了内容的快照本机还没跟上。
 */
function noteEpoch(ctx: LogCtx, id: string, epoch: number | undefined): void {
  const e = Number(epoch) || 0;
  if (e > (Number(ctx.db.getMeta(`ptrEpoch:${id}`)) || 0)) ctx.db.setMeta(`ptrEpoch:${id}`, String(e));
}
function setAppliedEpoch(ctx: LogCtx, id: string, epoch: number | undefined): void {
  ctx.db.setMeta(`epoch:${id}`, String(Number(epoch) || 0));
  noteEpoch(ctx, id, epoch);
}
/** 本机见过的最大快照代数（catalog 条目的 snapEpoch 用；0 = 还没有改过内容的快照）。 */
export function knownEpoch(ctx: LogCtx, id: string): number { return Number(ctx.db.getMeta(`ptrEpoch:${id}`)) || 0; }
function appliedEpoch(ctx: LogCtx, id: string): number { return Number(ctx.db.getMeta(`epoch:${id}`)) || 0; }

/** 别的设备的读取进度推到云上那份的头（只在本机索引就是云上那份时调）。 */
function advanceCursors(ctx: LogCtx, id: string, cloud: { heads: Record<string, number>; lastKeys: Record<string, string> }): void {
  const cursors = ctx.db.cursors(id);
  for (const [dev, seq] of Object.entries(cloud.heads)) {
    if (dev === ctx.device || seq <= (cursors.get(dev)?.lastSeq ?? 0)) continue;
    ctx.db.setCursor(id, { device: dev, lastSeq: seq, lastKey: cloud.lastKeys[dev] || logKey(ctx.prefix, id, dev, seq) });
  }
}

/** 本机目录里被这个快照覆盖的块记进 gc（7 天后删）。 */
async function scheduleOwnGc(ctx: LogCtx, id: string, ptr: SnapshotPointer): Promise<void> {
  const mine = ptr.covers[ctx.device] ?? 0;
  if (mine <= 0) return;
  const keys = (await ctx.bucket.list(logDir(ctx.prefix, id, ctx.device))).map((o) => o.key).filter((k) => (seqOfLogKey(k) ?? Infinity) <= mine);
  ctx.db.scheduleGc(id, keys, ctx.now() + GC_DELAY_MS);
}

/** 本机自上次快照以来超过 50 块或 2 MB → 压实。 */
export async function compactIfNeeded(ctx: LogCtx, id: string, res?: PushResult): Promise<string | null> {
  const st = ctx.db.state(id);
  if (st.ownBlocks <= COMPACT_BLOCKS && st.ownBytes <= COMPACT_BYTES) return null;
  if (ctx.db.pending(id).length) return null;
  const cloud = await materializeCloud(ctx, id);
  if (!cloud) return null;
  const cuts = { ...cloud.cuts, ...ctx.db.cuts(id) };
  const w = await writeSnapshot(ctx, id, cloud.view, cloud.heads, { ifMatch: cloud.etag }, cloud.ptr, cuts);
  if (!w.ok) { ctx.log('warn', `log sid=${id} 压实没成（${w.why}），下轮再试`); return null; }
  await scheduleOwnGc(ctx, id, w.ptr);
  ctx.db.tx(() => {
    ctx.db.setState(id, { ownBlocks: 0, ownBytes: 0, updatedAt: ctx.now() });
    ctx.db.setSnapshotSeen(id, { key: w.ptr.key, covers: w.ptr.covers, etag: '', at: w.ptr.at });
    ctx.db.mergeCuts(id, cuts);
    /*
      **压实不推进读取进度**：快照覆盖到的是云上的头（可能含别的设备本机还没拉的块），本机应用到哪只看游标 ——
      只有本机这份和快照一模一样时（那些块的内容本机都已经有了）才把游标推到快照覆盖的位置。
    */
    const mirror = sameEntries(ctx.db.index(id), w.entries);
    setMirror(ctx, id, mirror);
    if (mirror) { advanceCursors(ctx, id, cloud); setAppliedEpoch(ctx, id, w.ptr.epoch); }
  });
  ctx.log('info', `log sid=${id} 压实：新快照 ${w.ptr.key}（${w.ptr.msgs} 条，${w.ptr.bytes}→${w.ptr.zbytes} B），覆盖的块 ${GC_DELAY_MS / 86_400_000} 天后删`);
  if (res) { res.snapshot = w.ptr.key; res.check = checkOf(w.ptr, w.entries); }
  return w.ptr.key;
}

/* ------------------------------------------------------------------ 迁移 / 接上 */

/**
 * 迁移时用哪份当第一个快照：本机覆盖了桶里的（桶里的行本机都有）→ 本机；本机的都在桶里 → 桶里的顺序、同 key 用本机那行；
 * 两边各有独有的 → 本机为主 + 桶里独有的插在它在桶里的前一行后面。不丢任何一边的行。
 */
export function chooseMigrationSource(local: Entry[] | null, legacy: Entry[] | null): { entries: Entry[]; from: 'local' | 'bucket' | 'union' } {
  const l = local || [];
  const b = legacy || [];
  if (!b.length) return { entries: l, from: 'local' };
  if (!l.length) return { entries: b, from: 'bucket' };
  const lk = new Map(l.map((e) => [e.key, e]));
  const bk = new Set(b.map((e) => e.key));
  if (b.every((e) => lk.has(e.key))) return { entries: l, from: 'local' };
  if (l.every((e) => bk.has(e.key))) return { entries: b.map((e) => lk.get(e.key) || e), from: 'bucket' };
  return { entries: unionForSnapshot(l, viewFromEntries(b), new Set()), from: 'union' };
}

/** 把老的整文件移进 `trash-legacy/<id>__<时间>/`（先复制再删原件；原件这期间被改过 → 不删，下次再处理）。 */
export async function trashLegacy(
  ctx: LogCtx, id: string, items: Array<{ key: string; body: Buffer; etag: string }>, reason: string,
): Promise<{ moved: number; kept: string[] }> {
  if (!items.length) return { moved: 0, kept: [] };
  const iso = new Date(ctx.now()).toISOString();
  const dir = `${legacyTrashRoot(ctx.prefix)}${id}__${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}-${iso.slice(20, 23)}/`;
  for (const it of items) {
    const name = it.key.slice(it.key.lastIndexOf('/') + 1);
    await ctx.bucket.put(`${dir}${name}`, it.body, { type: name.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'application/x-ndjson' });
  }
  await ctx.bucket.put(`${dir}.kirolex-trash.json`, Buffer.from(JSON.stringify({
    id, trashedAt: ctx.now(), keepDays: LEGACY_TRASH_DAYS, by: ctx.device, reason, files: items.map((i) => i.key),
  }, null, 2)), { type: 'application/json' });
  let moved = 0;
  const kept: string[] = [];
  for (const it of items) {
    const r = ctx.bucket.delIf && it.etag ? await ctx.bucket.delIf(it.key, it.etag) : 'unsupported';
    if (r === 'conflict') { kept.push(it.key); continue; }
    if (r === 'unsupported') await ctx.bucket.del(it.key);
    moved++;
  }
  return { moved, kept };
}

/** 本机建立这条会话的新格式状态：索引 / 游标 / 快照。 */
function adopt(
  ctx: LogCtx, id: string, rows: IndexRow[], stat: { size: number; mtime: number } | null,
  cloud: { ptr: SnapshotPointer; heads: Record<string, number>; lastKeys: Record<string, string>; cuts?: CutMarks },
  /** 索引是不是就是云上那份（见 setMirror） */
  mirror: boolean,
): void {
  ctx.db.tx(() => {
    ctx.db.replaceIndex(id, rows);
    ctx.db.mergeCuts(id, { ...(cloud.ptr.cuts || {}), ...(cloud.cuts || {}) });
    setMirror(ctx, id, mirror);
    for (const [dev, seq] of Object.entries(cloud.heads)) {
      if (dev === ctx.device) continue;
      ctx.db.setCursor(id, { device: dev, lastSeq: seq, lastKey: cloud.lastKeys[dev] || logKey(ctx.prefix, id, dev, seq) });
    }
    const mine = cloud.heads[ctx.device] ?? 0;
    if (mine > 0) ctx.db.setCursor(id, { device: ctx.device, lastSeq: mine, lastKey: cloud.lastKeys[ctx.device] || logKey(ctx.prefix, id, ctx.device, mine) });
    ctx.db.setState(id, { established: true, tSize: stat?.size ?? -1, tMtime: stat?.mtime ?? -1, ownSeq: Math.max(mine, ctx.db.state(id).ownSeq), ownBlocks: 0, ownBytes: 0, updatedAt: ctx.now() });
    ctx.db.setSnapshotSeen(id, { key: cloud.ptr.key, covers: cloud.ptr.covers, etag: '', at: cloud.ptr.at });
    /* 本机按这一代快照对齐过了（迁移 / 接上 / 重新接上都走这里） */
    setAppliedEpoch(ctx, id, cloud.ptr.epoch);
    ctx.db.setMeta('hlc', ctx.clock.last());
  });
}

/**
 * **本机第一次在新格式下同步这条会话**：
 *   · 桶里没有快照指针 → 迁移：本机 + 桶里老的 transcript.jsonl 取全集生成第一个快照（下载回来比对通过才写指针），老文件移进回收站；
 *   · 有指针 → 接上：物化云上那份；开了跨电脑同步的，云上有、本机没有的行写进本机（改写；会话忙也照常，下载期间本机又写了才下轮）；
 *     本机多出来的行留给下面的普通上传（作为操作传上去）。
 */
export async function establish(ctx: LogCtx, id: string, local: LocalSession): Promise<PushResult> {
  const res: PushResult = { up: 0, bytes: 0, cut: 0, replaced: 0, head: 0 };
  const cur = readLocal(local);
  if (!cur) return res;   // 还没有对话（新建的空会话）：没什么可传
  if (cur.torn) return { ...res, deferred: 'transcript is being written' };
  const got = await readPointer(ctx, id);
  if (!got) {
    const lk = legacyKeys(ctx.prefix, id);
    const legacy = await ctx.bucket.get(lk.transcript);
    const legacyEntries = legacy ? transcriptEntries(legacy.body.toString('utf-8')).entries : null;
    const src = chooseMigrationSource(cur.entries, legacyEntries);
    const w = await writeSnapshot(ctx, id, src.entries, {}, { ifNoneMatch: '*' }, null);
    if (!w.ok) {
      if (w.conflict) return establish(ctx, id, local);   // 别的设备刚迁移了：接上它的
      ctx.log('warn', `log sid=${id} 迁移没成（${w.why}），老文件不动，下轮再试`);
      return { ...res, deferred: w.why };
    }
    let stat = cur.stat;
    let rows = rowsOf(viewFromEntries(transcriptEntries(entriesText(cur.entries)).entries));
    let caughtUp = true;
    if (src.from !== 'local' && local.shared) {
      /*
        桶里有本机没有的行、又开了跨电脑同步：本机也补上（本机那份先进回收站；会话忙也照常补）。等网络期间本机又写了 →
        这次不改写（那样会盖掉刚写的），按本机现在这份建立，标成「还没对齐快照」，下一轮把本机的传上去之后再按云上那份对齐。
      */
      if (unchangedSince(local, cur.entries)) {
        noteBusyMerge(ctx, id, local, w.entries.length - cur.entries.length);
        local.rewrite(entriesText(w.entries), 'migrate');
        stat = local.stat();
        rows = rowsOf(viewFromEntries(w.entries));
      } else { caughtUp = false; stat = null; }
    }
    adopt(ctx, id, rows, stat, { ptr: w.ptr, heads: {}, lastKeys: {} }, sameEntries(rows, w.entries));
    if (!caughtUp) ctx.db.setMeta(`epoch:${id}`, '-1');   // 低于任何快照代数：下一次拉取按云上那份整份对齐
    const legacyItems: Array<{ key: string; body: Buffer; etag: string }> = [];
    if (legacy) legacyItems.push({ key: lk.transcript, body: legacy.body, etag: legacy.etag });
    const hist = await ctx.bucket.get(lk.history);
    if (hist) legacyItems.push({ key: lk.history, body: hist.body, etag: hist.etag });
    const t = await trashLegacy(ctx, id, legacyItems, 'migrated to format 2 (log + snapshot)');
    ctx.log('info', `log sid=${id} 迁移到新格式：快照 ${w.ptr.key}（${w.ptr.msgs} 条，来源 ${src.from}，${legacy?.body.length ?? 0}→${w.ptr.zbytes} B）`
      + `${t.moved ? `，老文件 ${t.moved} 个移进 ${LEGACY_TRASH_DIR}/` : ''}${t.kept.length ? `，${t.kept.length} 个这期间被改过、没删` : ''}`);
    return { ...res, established: 'migrated', snapshot: w.ptr.key, check: checkOf(w.ptr, w.entries), head: ctx.db.state(id).ownSeq };
  }
  /* 接上别人（或本机以前）建好的 */
  const cloud = await materializeCloud(ctx, id);
  if (!cloud) return { ...res, deferred: 'snapshot.json disappeared' };
  const cloudByKey = new Map(cloud.view.map((r) => [r.key, r]));
  let entries = cur.entries;
  let stat = cur.stat;
  /* 本机还留着、云上已经被删掉的行（有删除标记）：不当成本机新写的传回去，开了跨电脑同步的本机也删掉 */
  const cutHere = (e: Entry): boolean => !cloudByKey.has(e.key) && !!cloud.cuts[e.key];
  const missingHere = cloud.view.filter((r) => !entries.some((e) => e.key === r.key));
  if (local.shared && (missingHere.length || entries.some(cutHere))) {
    /* 会话忙也照常接上；下载期间本机又写了：按旧那份算出来的合集会盖掉刚写的 —— 这次不接上，下一轮重来 */
    if (!unchangedSince(local, cur.entries)) return { ...res, deferred: 'local transcript changed while downloading' };
    entries = unionForSnapshot(entries.filter((e) => !cutHere(e)), cloud.view, new Set());
    noteBusyMerge(ctx, id, local, missingHere.length);
    local.rewrite(entriesText(entries), 'join');
    stat = local.stat();
    entries = transcriptEntries(entriesText(entries)).entries;
  }
  /*
    索引 = 本机这份里和云上一致的那些行（本机独有 / 内容不同的留给普通上传当操作传上去）。
    云上删过的行（没开跨电脑同步、本机文件不动的那种）也记进索引 —— 当成「已同步」，不会被当成新行传回去复活。
  */
  const rows: IndexRow[] = [];
  for (const e of entries) {
    const c = cloudByKey.get(e.key);
    if (c && c.hash === e.hash) rows.push({ key: e.key, hash: e.hash, hlc: c.hlc, lineHlc: c.lineHlc });
    else if (cutHere(e)) rows.push({ key: e.key, hash: e.hash, hlc: '', lineHlc: '' });
  }
  adopt(ctx, id, rows, null, cloud, sameEntries(rows, cloud.view));   // 大小记 -1：下面马上按索引比一次
  ctx.log('info', `log sid=${id} 接上云端新格式（快照 ${cloud.ptr.key} + ${cloud.ops} 条操作，${cloud.view.length} 行；本机 ${entries.length} 行）`);
  const after = await pushSession(ctx, id, local);
  return { check: checkOf(cloud.ptr), ...after, established: 'joined' };
}

/* ------------------------------------------------------------------ 拉取 */

/**
 * **把别的设备的新 log 拉进本机**（只对开了跨电脑同步的会话调）。`heads` = catalog 里这条的 `logHead`（只用来判断有没有新块；真正读到哪按 LIST）。
 */
export async function pullSession(
  ctx: LogCtx, id: string, local: LocalSession, heads: Record<string, number>,
  /** catalog 里这条的快照代数（snapEpoch）：比本机对齐过的大 = 别的设备写了改内容的快照，没有新块可拉也要重新接上 */
  snapEpoch = 0,
): Promise<PullResult> {
  const res: PullResult = { down: 0, added: 0, replaced: 0, cut: 0 };
  const st = ctx.db.state(id);
  if (!st.established) return { ...res, deferred: 'not established yet' };
  const cursors = ctx.db.cursors(id);
  /*
    **读到哪 = 本机真的应用过的位置**（游标；接上快照时 adopt 按快照覆盖的写好）。不拿 snapshot_seen 的 covers 兜底 ——
    本机自己压实写的快照会覆盖到本机还没拉的块，拿它当「读过了」就把那些消息跳过去了。没有游标 = 从头读（需要的块已被清理 → 从快照重新接上）。
  */
  const startOf = (dev: string): number => cursors.get(dev)?.lastSeq ?? 0;
  const devs = Object.entries(heads || {}).filter(([d, h]) => d !== ctx.device && Number(h) > startOf(d)).map(([d]) => d);
  const epochBehind = Math.max(Number(snapEpoch) || 0, knownEpoch(ctx, id)) > appliedEpoch(ctx, id);
  if (!devs.length && !epochBehind) return res;
  const cur = readLocal(local);
  if (!cur) return { ...res, deferred: 'no local transcript' };
  const index = ctx.db.index(id);
  if (!sameEntries(index, cur.entries)) return { ...res, deferred: 'local changes not uploaded yet' };
  if (epochBehind) {
    /*
      **别的设备写了改内容的快照**（顺序乱了时整份重写，没有对应的 log 块）：本机全都传上去了（上一行刚核过），
      所以按云上那份整份对齐（rebaseFromCloud：快照 + 之后的 log），之后照常按 log 拉。
    */
    ctx.log('info', `log sid=${id} 云上的快照改过内容（代数 ${Math.max(Number(snapEpoch) || 0, knownEpoch(ctx, id))} > 本机 ${appliedEpoch(ctx, id)}），按它重新对齐`);
    const r = await rebaseFromCloud(ctx, id, local, cur.entries, heads);
    return { ...r, rejoined: true };
  }
  const ops: LogOp[] = [];
  const advance: Array<{ device: string; lastSeq: number; lastKey: string }> = [];
  try {
    for (const dev of devs) {
      const start = startOf(dev);
      const after = cursors.get(dev)?.lastKey || (start > 0 ? logKey(ctx.prefix, id, dev, start) : undefined);
      const keys = (await ctx.bucket.list(logDir(ctx.prefix, id, dev), after)).map((o) => o.key);
      const blocks = contiguous(keys, start, dev);
      const last = blocks.length ? blocks[blocks.length - 1].seq : start;
      /*
        **列出来的块到不了 catalog 说的头**（包括一块都列不出来）：需要的块已经被压实删掉了（被快照覆盖）——
        不能当成「没有新的」，从快照重新接上；快照也没覆盖到那里 = 桶里真缺块，rebaseFromCloud 报错、不应用。
      */
      if (last < Number(heads[dev])) throw new LogGap(`log of ${dev} ends at ${last} in the bucket, catalog says ${heads[dev]}`);
      for (const b of blocks) {
        ops.push(...decodeOps(await fetchVerified(ctx, b.key)));
        res.down++;
      }
      if (blocks.length) advance.push({ device: dev, lastSeq: blocks[blocks.length - 1].seq, lastKey: blocks[blocks.length - 1].key });
    }
  } catch (err) {
    if (err instanceof LogGap) {
      ctx.log('info', `log sid=${id} ${err.message}，从快照重新接上`);
      const r = await rebaseFromCloud(ctx, id, local, cur.entries, heads);
      return { ...r, rejoined: true };
    }
    throw err;
  }
  for (const op of ops) ctx.clock.observe(op.hlc);
  const view: ViewRow[] = index.map((r, i) => ({ ...r, line: cur.entries[i].line }));
  const a = applyOps(view, ops, ctx.db.cuts(id));
  res.added = a.added; res.replaced = a.replaced; res.cut = a.cut;
  const changed = a.added + a.replaced + a.cut > 0;
  if (changed) {
    /*
      **会话忙也照常合并**（纯追加直接追加，要插到前面的整份改写）——这一轮的用户消息已经在盘上、传上去了（上面 sameEntries 核过），
      回复完成时照常追加在末尾。
      **下载期间本机又写了**（这一轮结束了、新消息落了盘）：按下载前那份算出来的结果会把它盖掉 ——
      这次不应用、游标不动；下一轮先把本机新写的传上去，再拉。紧挨着写入核对（中间没有 await）。
    */
    if (!unchangedSince(local, cur.entries)) return { ...res, down: 0, added: 0, replaced: 0, cut: 0, deferred: 'local transcript changed while downloading' };
    noteBusyMerge(ctx, id, local, a.added + a.replaced + a.cut);
    /*
      **按消息时间排、一问一答不拆开**（turnOrder，2026-12-16）：按 hlc 重放出来的是「谁先传上去谁在前」。排出来和它不一样 → 改写
      （纯追加只在新来的本来就排在最后时用）。索引仍记重放的那份（a.view）：下一轮上传时看到顺序变了，把本机这份传上去，两台一致。
    */
    const ordered = orderTurns(a.view);
    if (a.appendOnly && ordered === a.view) { local.append(a.appended.map((r) => r.line)); res.applied = 'append'; }
    else { local.rewrite(entriesText(ordered), 'pull'); res.applied = 'rewrite'; }
  }
  /* 写完再读一遍：和预期一致才记下大小 / 时间（这期间本机又写了 → 记 -1，下轮按索引重新比） */
  const after = changed ? readLocal(local) : cur;
  const okStat = after && sameEntries(after.entries, a.view) ? after.stat : null;
  ctx.db.tx(() => {
    /*
      **只要应用了操作就写回索引**（和游标在同一个事务里）：正文没变、只是版本更新的 put（同样的内容、更大的 hlc）也改了 lineHlc ——
      不写回的话游标已经过去了，之后再来一条版本更早的旧改写，会按旧版本比、把新内容盖掉。
    */
    if (ops.length) ctx.db.replaceIndex(id, rowsOf(a.view));
    if (changed) ctx.db.setState(id, { tSize: okStat?.size ?? -1, tMtime: okStat?.mtime ?? -1, updatedAt: ctx.now() });
    for (const c of advance) ctx.db.setCursor(id, c);
    ctx.db.mergeCuts(id, a.cuts);
    ctx.db.setMeta('hlc', ctx.clock.last());
  });
  return res;
}

/**
 * **落后太多、从快照重新接上**（拉取时发现需要的块已经被压实删掉）。前提是本机 transcript 和索引一致（全都传上去了），
 * 所以云上那份（快照 + 之后的 log）就是本机该变成的样子：**整份采用**，不取并集 —— 别的设备截掉的行不会从本机旧那份里复活。
 * 云上的 log 头还到不了 catalog 说的（快照也没覆盖）= 桶里真缺块：报错、不应用、游标不动。
 */
async function rebaseFromCloud(ctx: LogCtx, id: string, local: LocalSession, localEntries: Entry[], heads: Record<string, number>): Promise<PullResult> {
  const res: PullResult = { down: 0, added: 0, replaced: 0, cut: 0 };
  const cloud = await materializeCloud(ctx, id);
  if (!cloud) throw new Error(`snapshot.json of ${id} disappeared`);
  for (const [dev, h] of Object.entries(heads || {})) {
    if (dev !== ctx.device && (cloud.heads[dev] ?? 0) < Number(h)) {
      throw new CorruptObject(`log blocks of ${dev} are missing in the bucket (have ${cloud.heads[dev] ?? 0}, catalog says ${h})`);
    }
  }
  const have = new Map(localEntries.map((e) => [e.key, e.hash]));
  res.added = cloud.view.filter((r) => !have.has(r.key)).length;
  res.replaced = cloud.view.filter((r) => have.has(r.key) && have.get(r.key) !== r.hash).length;
  const keep = new Set(cloud.view.map((r) => r.key));
  res.cut = localEntries.filter((e) => !keep.has(e.key)).length;
  let stat: { size: number; mtime: number } | null = null;
  /* 下载期间本机又写了：不对齐（会盖掉刚写的），什么都不记，下一轮先传本机的再来 */
  const same = unchangedSince(local, localEntries);
  /* 本机写成按轮排好的那份（turnOrder）；索引记云上那份 —— 两者不同时大小记 -1，下一轮上传把排好的传上去 */
  const target = orderTurns(cloud.view);
  if (!sameEntries(localEntries, target)) {
    if (!same) return { ...res, added: 0, replaced: 0, cut: 0, deferred: 'local transcript changed while downloading' };
    noteBusyMerge(ctx, id, local, res.added + res.replaced + res.cut);
    local.rewrite(entriesText(target), 'rebase');
    res.applied = 'rewrite';
    const after = readLocal(local);
    stat = after && sameEntries(after.entries, cloud.view) ? after.stat : null;
  } else stat = same && target === cloud.view ? local.stat() : null;   // 本机这期间多了的行不在索引里，大小记 -1 让下轮按索引比出来传上去
  adopt(ctx, id, rowsOf(cloud.view), stat, cloud, true);
  return res;
}

/* ------------------------------------------------------------------ gc */

/** 到期的 log 块 / 旧快照真的删掉。返回删了几个。 */
export async function runGc(ctx: LogCtx): Promise<number> {
  let n = 0;
  for (const g of ctx.db.dueGc(ctx.now())) {
    try { await ctx.bucket.del(g.key); ctx.db.doneGc(g.key); n++; } catch (err: any) {
      ctx.log('warn', `log gc 删不掉 ${g.key}：${err?.message || err}`);
    }
  }
  return n;
}

/** 老文件回收站里超过 365 天的删掉（一天最多跑一次，`meta.legacyPurgeAt`）。 */
export async function purgeLegacyTrash(ctx: LogCtx): Promise<number> {
  const last = Number(ctx.db.getMeta('legacyPurgeAt') || 0);
  if (ctx.now() - last < 86_400_000) return 0;
  const root = legacyTrashRoot(ctx.prefix);
  const byDir = new Map<string, string[]>();
  for (const o of await ctx.bucket.list(root)) {
    const dir = o.key.slice(root.length).split('/')[0];
    if (!dir) continue;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir)!.push(o.key);
  }
  let n = 0;
  for (const [dir, keys] of byDir) {
    const m = /__(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})$/.exec(dir);
    const at = m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.${m[7]}Z`) : 0;
    if (!at || ctx.now() - at < LEGACY_TRASH_DAYS * 86_400_000) continue;
    for (const k of keys) { await ctx.bucket.del(k); n++; }
  }
  ctx.db.setMeta('legacyPurgeAt', String(ctx.now()));
  return n;
}

/* ------------------------------------------------------------------ 一次性迁移 */

export interface MigrateOne {
  id: string;
  status: 'ok' | 'skipped' | 'fail';
  msgs?: number;
  bytesFrom?: number;
  bytesTo?: number;
  why?: string;
  ptr?: SnapshotPointer;
  /** 写进 catalog 的校验信息（新迁移的才有；已经是新格式的沿用 catalog 里原来的） */
  check?: StateCheck;
}

/**
 * 已经是新格式、桶里却还留着老的 transcript.jsonl（别的电脑旧版本又传了一份 / 上次移动中断）：
 * 老文件里有、云上没有的行作为本机的操作补传上去，然后老文件进回收站。返回补传了几行。
 */
export async function cleanupLegacy(ctx: LogCtx, id: string): Promise<{ imported: number; moved: number } | null> {
  const lk = legacyKeys(ctx.prefix, id);
  const legacy = await ctx.bucket.get(lk.transcript);
  const hist = await ctx.bucket.get(lk.history);
  if (!legacy && !hist) return null;
  let imported = 0;
  if (legacy) {
    const cloud = await materializeCloud(ctx, id);
    if (!cloud) return null;
    const have = new Map(cloud.view.map((r) => [r.key, r.hash]));
    const extra = transcriptEntries(legacy.body.toString('utf-8')).entries.filter((e) => !have.has(e.key));
    if (extra.length) {
      let prev = cloud.view.length ? cloud.view[cloud.view.length - 1].key : null;
      const ops: LogOp[] = extra.map((e) => { const o = { op: 'put' as const, id: e.key, after: prev, ...linePayload(e.line), hlc: ctx.clock.tick() }; prev = e.key; return o; });
      const st = ctx.db.state(id);
      if (!st.ownSeq) {
        const mine = Math.max(0, ...(await ctx.bucket.list(logDir(ctx.prefix, id, ctx.device))).map((o) => seqOfLogKey(o.key) ?? 0));
        ctx.db.setState(id, { ownSeq: mine });
      }
      ctx.db.addPending(id, ops);
      await flushPending(ctx, id);
      imported = extra.length;
      /* 补传之后核对一遍：云上现在必须包含老文件的每一行 */
      const again = await materializeCloud(ctx, id);
      const now = new Set(again?.view.map((r) => r.key) || []);
      if (!extra.every((e) => now.has(e.key))) throw new Error('legacy lines are still missing after importing them');
    }
  }
  const items: Array<{ key: string; body: Buffer; etag: string }> = [];
  if (legacy) items.push({ key: lk.transcript, body: legacy.body, etag: legacy.etag });
  if (hist) items.push({ key: lk.history, body: hist.body, etag: hist.etag });
  const t = await trashLegacy(ctx, id, items, imported ? `already format 2; imported ${imported} legacy-only lines` : 'already format 2');
  return { imported, moved: t.moved };
}

/**
 * **迁移一条会话**（一次性迁移、桶里所有会话都过一遍；可中断、可重跑）：
 *   · 已经有快照指针 → 跳过（顺手清掉还留着的老文件）；
 *   · 本机有这条 → 和正常同步的第一次一样（本机 + 桶里取全集）；
 *   · 只在云上 → 用桶里的 transcript.jsonl 生成快照，下载回来比对通过才写指针、老文件进回收站。比对不一致就不动老文件。
 */
export async function migrateSession(ctx: LogCtx, id: string, local: LocalSession | null): Promise<MigrateOne> {
  const got = await readPointer(ctx, id);
  if (got) {
    const c = await cleanupLegacy(ctx, id);
    return { id, status: 'skipped', msgs: got.ptr.msgs, bytesTo: got.ptr.zbytes, why: c ? `already format 2; legacy files moved (${c.moved}), imported ${c.imported} lines` : 'already format 2', ptr: got.ptr };
  }
  if (local && local.stat()) {
    const legacy = await ctx.bucket.get(legacyKeys(ctx.prefix, id).transcript);
    const r = await establish(ctx, id, local);
    if (r.deferred || !r.established) return { id, status: 'fail', why: r.deferred || 'not established' };
    const p = await readPointer(ctx, id);
    return { id, status: 'ok', msgs: p?.ptr.msgs, bytesFrom: legacy?.body.length ?? 0, bytesTo: p?.ptr.zbytes, ptr: p?.ptr, ...(r.check ? { check: r.check } : null) };
  }
  const lk = legacyKeys(ctx.prefix, id);
  const legacy = await ctx.bucket.get(lk.transcript);
  if (!legacy) return { id, status: 'fail', why: 'no transcript.jsonl in the bucket' };
  const entries = transcriptEntries(legacy.body.toString('utf-8')).entries;
  const w = await writeSnapshot(ctx, id, entries, {}, { ifNoneMatch: '*' }, null);
  if (!w.ok) {
    if (w.conflict) return migrateSession(ctx, id, local);
    return { id, status: 'fail', why: w.why };
  }
  const items: Array<{ key: string; body: Buffer; etag: string }> = [{ key: lk.transcript, body: legacy.body, etag: legacy.etag }];
  const hist = await ctx.bucket.get(lk.history);
  if (hist) items.push({ key: lk.history, body: hist.body, etag: hist.etag });
  await trashLegacy(ctx, id, items, 'migrated to format 2 (cloud-only session)');
  return { id, status: 'ok', msgs: w.ptr.msgs, bytesFrom: legacy.body.length, bytesTo: w.ptr.zbytes, ptr: w.ptr, check: checkOf(w.ptr, w.entries) };
}

/* ------------------------------------------------------------------ 恢复 */

/**
 * **恢复用：云上这条会话的完整 transcript**（快照 + log 重放）。`check`（catalog 里记的快照消息数 / 末条）对不上 → `mismatch`，
 * 调用方在恢复页标红、不覆盖本机。
 */
export async function cloudTranscript(ctx: LogCtx, id: string, check?: StateCheck | null, logHead?: Record<string, number> | null): Promise<
  { text: string; msgs: number; lastKey: string | null; mismatch?: string; cloud: CloudState } | null
> {
  const cloud = await materializeCloud(ctx, id);
  if (!cloud) return null;
  const mismatch = verifyCloudState(cloud, check, logHead);
  const v = cloud.view;
  return { text: entriesText(v), msgs: v.length, lastKey: v.length ? v[v.length - 1].key : null, ...(mismatch ? { mismatch } : null), cloud };
}

/**
 * **核对重放出来的那份是不是完整**（恢复 / 移到云端共用）：
 *   · 快照本身：行数和 snapshot.json 记的一样；
 *   · **log 头**：每台设备在桶里的 log 至少要到 catalog 记的头（`logHead` 和 check 的 heads）—— 末尾缺块（被删 / 没传完）LIST 看不出来，
 *     只能拿 catalog 记的头比；
 *   · **最终结果**：check 带着 log 头和内容摘要时，按同一批头重放（快照 + 这些头之内的 log），行数和摘要都要对上。
 *     快照比 check 新（别的设备后来压实过）时，这一步按不了同一批头，只核对前两条。
 * 对不上 → 返回原因（调用方拒绝恢复 / 不移走本机数据）；一致 → undefined。
 */
export function verifyCloudState(cloud: CloudState, check?: StateCheck | null, logHead?: Record<string, number> | null): string | undefined {
  if (cloud.ptr.msgs !== cloud.snapshotEntries.length) return `snapshot has ${cloud.snapshotEntries.length} lines, snapshot.json says ${cloud.ptr.msgs}`;
  const expect = mergeHeads(logHead || {}, check?.heads || {});
  for (const [dev, h] of Object.entries(expect)) {
    const have = cloud.heads[dev] ?? 0;
    if (have < h) return `log of ${dev} ends at block ${have} in the bucket, catalog says ${h} (blocks missing)`;
  }
  if (!check) return undefined;
  if (check.heads && check.digest) {
    const covered = Object.entries(cloud.ptr.covers).every(([d, c]) => c <= (check.heads![d] ?? 0));
    if (!covered) return undefined;
    const sub = replayUpTo(cloud, check.heads);
    if (sub.length !== check.msgs) return `catalog says ${check.msgs} lines after replay, the bucket replays to ${sub.length}`;
    if (stateDigest(sub) !== check.digest) return 'the replayed content differs from what the catalog recorded';
    return undefined;
  }
  if (check.key === cloud.ptr.key) {
    const last = cloud.snapshotEntries.length ? cloud.snapshotEntries[cloud.snapshotEntries.length - 1].key : null;
    if (typeof check.msgs === 'number' && check.msgs !== cloud.snapshotEntries.length) return `catalog says ${check.msgs} lines, snapshot has ${cloud.snapshotEntries.length}`;
    if (check.lastKey !== undefined && check.lastKey !== last) return `catalog says the last line is ${check.lastKey}, snapshot ends with ${last}`;
  }
  return undefined;
}

/** 按 hlc 排序过的操作（导出明文时一起给人看）。 */
export function sortOps(ops: LogOp[]): LogOp[] { return [...ops].sort(byHlc); }
