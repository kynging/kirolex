/**
 * **预览栏修订模式的落盘记录**（测试 `tests/revisionStore.test.ts`）—— 按（会话, 文件）一份，切会话、切标签、关掉预览栏再打开、
 * 重启 KiroLex 都从这里恢复；只有「定稿」/「拒绝所有修订」才清。纯 fs，不 import electron，根目录作为参数传入。
 *
 * 存在 `~/.kirolex/revisions/<会话 id 或 _>/<文件路径摘要>.json`（tmp + rename 写）：
 *   - `base`：基准版本的**文字层**（一行一个字符串，Word / PPT / PDF 带每行的页号）—— 比对用，算法在渲染端 `revisionModel.ts`；
 *     超过 `BASE_MAX_BYTES`（5MB）就不存（`base: null` + `baseWhy`），渲染端退回页级（`prints` 照存，只是页指纹）；
 *   - `pristine`：接受过某几处之后，基准文字层改了 —— 这里留着钉住那一版快照的原样（「拒绝所有修订」写回快照后对得上）；
 *   - `stored`：每处改动的签名 → 第几次写入、时间、**来源**（会话 / 批注 / 外部修改）；
 *   - `snapshot`：基准版本**整份文件**的快照在 `~/.kirolex/file-history` 里的哪一版（`fileHistory.ts`），出现改动后钉住
 *     （不参与 10 份 / 30 天轮换），定稿后解除。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { snapshotFileAsync, versionByHash, hashFileAsync, pinVersion, type SessionFile } from './fileHistory.ts';

export const REVISIONS_DIR = 'revisions';
export const BASE_MAX_BYTES = 5 * 1024 * 1024;

export interface RevSourceRec { origin: 'kirolex' | 'external' | 'unknown'; sessionId?: string; commentId?: string; commentLabel?: string }
export interface StoredChangeRec { id: string; seq: number; at: number; source: RevSourceRec; pos?: number }
export interface RevBaseRec { lines: string[]; pageOf?: number[] }

export interface RevisionRecord {
  v: 1;
  path: string;
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  /** 文字层基准；null = 太大 / 取不到（退回页级，原因在 `baseWhy`） */
  base: RevBaseRec | null;
  baseWhy?: string;
  /** 接受过几处之后：钉住的那份快照原样的文字层（「拒绝所有修订」之后基准回到它） */
  pristine?: RevBaseRec | null;
  /** deck：基准每一页的指纹；`opaque` = 基准里取不到文字的页 */
  prints?: string[];
  opaque?: number[];
  stored: StoredChangeRec[];
  /** 最近一次写入的序号（「本次」）和那次之后当前文字层的签名（同一版再算一遍不算新写入） */
  seq: number;
  curSig?: string;
  /** 基准整份快照（file-history 里的一版）；`missing` = 钉不住 / 不见了的原因 */
  snapshot?: { id: string; hash: string; pinned: boolean; missing?: string };
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');
const ci = (p: string): string => (/^[A-Za-z]:/.test(p) || process.platform === 'win32' ? p.toLowerCase() : p);
const safeSid = (sid: string | null | undefined): string => (/^[A-Za-z0-9_-]{1,120}$/.test(String(sid || '')) ? String(sid) : '_');

export function recordFile(root: string, sessionId: string | null | undefined, file: string): string {
  const norm = path.resolve(file).replace(/\\/g, '/');
  return path.join(root, safeSid(sessionId), `${sha(ci(norm)).slice(0, 24)}.json`);
}

const isStrArr = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');
const isNumArr = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => Number.isFinite(n));

function cleanBase(b: any): RevBaseRec | null {
  if (!b || !isStrArr(b.lines)) return null;
  return { lines: b.lines, ...(isNumArr(b.pageOf) && b.pageOf.length === b.lines.length ? { pageOf: b.pageOf } : {}) };
}

function cleanSource(s: any): RevSourceRec {
  const origin = s?.origin === 'kirolex' || s?.origin === 'external' ? s.origin : 'unknown';
  const str = (v: unknown, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
  const out: RevSourceRec = { origin };
  const sid = str(s?.sessionId, 120);
  const cid = str(s?.commentId);
  const label = str(s?.commentLabel);
  if (sid) out.sessionId = sid;
  if (cid) out.commentId = cid;
  if (label) out.commentLabel = label;
  return out;
}

/** 从渲染端 / 盘上来的一份记录 → 规整过的（字段不对的丢掉）。`path` / `sessionId` 以调用方给的为准 */
export function normalizeRecord(raw: any, sessionId: string, file: string, now: number): RevisionRecord {
  const stored = Array.isArray(raw?.stored) ? raw.stored.filter((s: any) => s && typeof s.id === 'string').slice(0, 20000)
    .map((s: any) => ({ id: s.id.slice(0, 80), seq: Number(s.seq) || 0, at: Number(s.at) || 0, source: cleanSource(s.source), ...(Number.isFinite(s.pos) ? { pos: Number(s.pos) } : {}) })) : [];
  const snap = raw?.snapshot && typeof raw.snapshot.id === 'string' && /^[\w-]+$/.test(raw.snapshot.id)
    ? { id: raw.snapshot.id, hash: String(raw.snapshot.hash || ''), pinned: raw.snapshot.pinned === true, ...(raw.snapshot.missing ? { missing: String(raw.snapshot.missing).slice(0, 200) } : {}) }
    : undefined;
  return {
    v: 1, path: file, sessionId,
    createdAt: Number(raw?.createdAt) || now,
    updatedAt: now,
    base: cleanBase(raw?.base),
    ...(typeof raw?.baseWhy === 'string' && raw.baseWhy ? { baseWhy: raw.baseWhy.slice(0, 200) } : {}),
    ...(raw?.pristine !== undefined ? { pristine: cleanBase(raw.pristine) } : {}),
    ...(isStrArr(raw?.prints) ? { prints: raw.prints } : {}),
    ...(isNumArr(raw?.opaque) ? { opaque: raw.opaque } : {}),
    stored,
    seq: Number(raw?.seq) || 0,
    ...(typeof raw?.curSig === 'string' ? { curSig: raw.curSig.slice(0, 80) } : {}),
    ...(snap ? { snapshot: snap } : {}),
  };
}

export function readRecord(root: string, sessionId: string | null | undefined, file: string): RevisionRecord | null {
  try {
    const j = JSON.parse(fs.readFileSync(recordFile(root, sessionId, file), 'utf-8'));
    if (!j || j.v !== 1) return null;
    return normalizeRecord(j, safeSid(sessionId), path.resolve(file), Number(j.updatedAt) || 0);
  } catch {
    return null;
  }
}

/**
 * 写一份记录（tmp + rename）。文字层（`base` + `pristine`）合起来超过 `maxBytes` → 不存文字层，`baseWhy = 'too-large'`
 * （渲染端退回页级，并在日志里说）。返回实际存下的那份。
 */
export function writeRecord(root: string, rec: RevisionRecord, maxBytes = BASE_MAX_BYTES): RevisionRecord {
  let out = rec;
  const textBytes = Buffer.byteLength(JSON.stringify(rec.base ?? null)) + Buffer.byteLength(JSON.stringify(rec.pristine ?? null));
  if (textBytes > maxBytes) out = { ...rec, base: null, baseWhy: 'too-large', pristine: undefined, stored: [] };
  const f = recordFile(root, out.sessionId, out.path);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out));
  try { fs.renameSync(tmp, f); } catch (err) { try { fs.unlinkSync(tmp); } catch { /* 没了 */ } throw err; }
  return out;
}

export function removeRecord(root: string, sessionId: string | null | undefined, file: string): void {
  try { fs.unlinkSync(recordFile(root, sessionId, file)); } catch { /* 本来就没有 */ }
}

/**
 * 存之前该不该钉住 / 解除基准快照：有改动、还没钉 → 钉；没有改动、钉着 → 先留着（用户还没定稿，只是此刻刚好改回原样），
 * 只有定稿 / 拒绝所有修订才解除（见 index.ts 的 `revision:finalize`）。
 */
export function pinPlan(rec: Pick<RevisionRecord, 'stored' | 'snapshot'>): 'pin' | 'none' {
  return rec.stored.length > 0 && rec.snapshot && !rec.snapshot.pinned && !rec.snapshot.missing ? 'pin' : 'none';
}

/** 「拒绝所有修订」之后的记录：基准回到快照原样（接受过的那几处也撤回了），改动清空，快照照旧钉着直到定稿 */
export function afterRejectAll(rec: RevisionRecord, now: number): RevisionRecord {
  const base = rec.pristine !== undefined ? rec.pristine : rec.base;
  return { ...rec, base, pristine: undefined, stored: [], curSig: undefined, updatedAt: now };
}

/** 顶部标签旁的小圆点：这几份文件各有几处未定稿的改动 */
export function pendingCounts(root: string, sessionId: string | null | undefined, files: string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of files) {
    const r = readRecord(root, sessionId, f);
    if (r && r.stored.length) out[f] = r.stored.length;
  }
  return out;
}

/**
 * **把此刻盘上的文件存成基准快照，并当场钉住**（第一次在预览栏打开时 / 定稿换基准时）—— 不等「出现第一处改动」才钉：
 * 预览关着的那段时间文件可能被连着改写十几次、或者放了一个多月，没钉住的那一版会被 10 份 / 30 天的轮换删掉，
 * 之后原始版本、全部撤销就都没了。全程异步（大的 PDF / docx 不卡主进程）。存不了 / 钉不住 = undefined（调用方记原因）。
 */
export async function takeBaseSnapshot(historyRoot: string, t: SessionFile, now: number, holder?: string): Promise<{ id: string; hash: string; pinned: boolean } | undefined> {
  const r = await snapshotFileAsync(historyRoot, t, 'base', now);
  const it = r === 'exists' ? versionByHash(historyRoot, t, await hashFileAsync(t.abs).catch(() => '')) : r;
  if (!it) return undefined;
  const pinned = pinVersion(historyRoot, t, it.id, true, now, holder);
  return { id: it.id, hash: it.hash, pinned };
}

/** 批注写回的那道「内容是空的就不写」：修订模式的「拒绝」可以把文件改回空的（基准就是空文件 / 只有空白） */
export function emptyWriteRefused(text: unknown, allowEmpty: boolean): boolean {
  return typeof text !== 'string' || (!allowEmpty && !text.trim());
}

/** 钉住基准快照时的持有者：哪条会话的修订记录（同一版被几条会话当基准时各算各的） */
export function pinHolder(sessionId: string | null | undefined): string {
  return `rev:${/^[A-Za-z0-9_-]{1,120}$/.test(String(sessionId || '')) ? String(sessionId) : '_'}`;
}
