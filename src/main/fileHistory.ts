/**
 * **会话交付物的历史版本**（测试 `tests/fileHistory.test.ts`）——「我想要的是一份文件直接在线编辑修改，而不是显示多份」（2026-12-22）：
 * 交付物只留一份文件、在原文件上改，旧内容由 KiroLex 自己留，预览栏「🕘 历史」里只读地看每一版、点「恢复这一版」恢复。
 *
 * **范围：只管会话 `files/` 里的文件**（`sessionFileOf`）。项目目录等别的本机文件不备份。
 *
 * 存在哪：`~/.kirolex/file-history/<会话 id>/<相对路径摘要>/`：`index.json`（相对路径、每一版的时间 / 大小 / 哈希 / 来源、
 * 上一次看到的 size + mtime）+ 每一版一个只读的 blob（`<id><原扩展名>`，扩展名留着是为了 docx / pptx / pdf 能照样转 PDF 预览）。
 * 不在会话目录里、不进 📦 产出、不进 S3 白名单（s3Sync 只传列出来的那几棵树）。
 *
 * **怎么保证覆盖之前的那一版一定在**：不只靠「写之前」那一下（模型的写文件工具不一定先发「开始」的通知，脚本生成的文件根本没有通知），
 * 还在每一轮开始前、结束后、每次写文件工具完成后，把 files/ 里**内容变了的**文件当前这一版记下来（`recordCurrentVersions`，
 * 按 size + mtime 先筛，没变的只 stat 一下）。于是任何一次覆盖之前，旧的那一版都已经在里面了。
 * 列表上**不显示和当前内容相同的那一版**（那不是「历史」）。
 *
 * 规则：内容和已有的某一版相同就不存；每份文件最多留 `MAX_VERSIONS` 版、超过 `MAX_AGE_MS` 的删掉；大文件照样存（按块复制、按块算哈希，
 * 不整份读进内存）。恢复（`restoreVersion`）是唯一写原文件的地方：当前内容既不在历史里、也没存成功 → **不恢复**，报错。
 * 纯 fs，不 import electron，根目录作为参数传入。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const HISTORY_DIR = 'file-history';
export const MAX_VERSIONS = 10;
export const MAX_AGE_MS = 30 * 24 * 3600_000;
const CHUNK = 1024 * 1024;
/**
 * 「没变就跳过」最多信多久：当前内容那一版超过这么久没刷新，就算文件没变也重新确认一次（刷新时间 / 不见了就重新存）。
 * 每一轮开始前都会记一次，所以一轮里当前内容那一版最多一天前刷新过 —— 离 30 天的清理远得很，覆盖之前它一定还在。
 */
export const REFRESH_AFTER_MS = 24 * 3600_000;

/**
 * 这一版是怎么存下来的（显示用）：模型的写文件工具写之前 / KiroLex 自己写之前（local_write、批注写回、改讲稿）/
 * 预览发现文件在盘上变了 / 恢复之前 / 一轮开始前、结束后或写文件工具完成后记下的当时那一版
 */
export type HistoryReason = 'model' | 'kirolex' | 'external' | 'changed' | 'restore' | 'seen' | 'base';

/**
 * `pinned`：预览栏修订模式的**基准版本**（revisionStore.ts）—— 钉住的这一版不参与每文件 `MAX_VERSIONS` 份 / `MAX_AGE_MS` 的轮换清理，
 * 「定稿」之后才解除（`pinVersion(..., false)`），之后照常轮换。
 */
export interface HistoryItem { id: string; at: number; size: number; hash: string; reason: HistoryReason; ext: string; pinned?: boolean; pinnedBy?: string[] }
/** `seen`：上一次看到这份文件时的 size / mtime / 内容哈希，和记下的时刻 `at`（判断能不能信它，见 `seenStill`） */
interface Seen { size: number; mtimeMs: number; hash: string; at: number }
interface HistoryIndex { v: 2; rel: string; items: HistoryItem[]; seen?: Seen }

/**
 * 记下的哈希还能不能代表盘上这份文件：size + mtime 都一样，**而且记的时候文件已经至少 2 秒没动了**（git 的「racily clean」那条：
 * 同一毫秒里连写两次、长度又一样，size + mtime 分不出来，这时候必须重算）。
 */
function seenStill(seen: Seen | undefined, st: { size: number; mtimeMs: number }): seen is Seen {
  return !!seen && seen.size === st.size && seen.mtimeMs === st.mtimeMs && seen.at - st.mtimeMs > 2000;
}

/** 会话 files/ 里的一份文件 */
export interface SessionFile { sessionId: string; rel: string; abs: string }

const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

const norm = (p: string): string => path.resolve(p).replace(/\\/g, '/');
const ci = (p: string): string => (/^[A-Za-z]:/.test(p) || process.platform === 'win32' ? p.toLowerCase() : p);

/** 这个路径是不是某条会话 `files/` 里的文件（`sessionsBase` = `~/.kirolex/sessions`）；不是 = null */
export function sessionFileOf(sessionsBase: string, file: string): SessionFile | null {
  if (!file || !sessionsBase) return null;
  const base = norm(sessionsBase);
  const abs = norm(file);
  if (!ci(abs).startsWith(`${ci(base)}/`)) return null;
  const parts = abs.slice(base.length + 1).split('/');
  if (parts.length < 3 || parts[1] !== 'files' || !/^[A-Za-z0-9_-]{1,120}$/.test(parts[0])) return null;
  const rel = parts.slice(2).join('/');
  if (!rel || rel.split('/').some((s) => s === '..' || s === '')) return null;
  return { sessionId: parts[0], rel, abs: path.resolve(file) };
}

function dirOf(root: string, t: SessionFile): string {
  return path.join(root, t.sessionId, sha(ci(t.rel)).slice(0, 24));
}

function readIndex(dir: string, rel: string): HistoryIndex {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf-8'));
    if (j && Array.isArray(j.items)) {
      const items = j.items.filter((it: any) => it && typeof it.id === 'string' && /^[\w-]+$/.test(it.id) && typeof it.hash === 'string')
        .map((it: any) => ({ id: it.id, at: Number(it.at) || 0, size: Number(it.size) || 0, hash: it.hash, reason: it.reason || 'kirolex', ext: typeof it.ext === 'string' ? it.ext : '', ...(it.pinned === true ? { pinned: true } : {}), ...(Array.isArray(it.pinnedBy) && it.pinnedBy.length ? { pinnedBy: it.pinnedBy.filter((h: unknown) => typeof h === 'string') } : {}) }));
      const seen = j.seen && typeof j.seen.hash === 'string' ? { size: Number(j.seen.size) || 0, mtimeMs: Number(j.seen.mtimeMs) || 0, hash: j.seen.hash, at: Number(j.seen.at) || 0 } : undefined;
      return { v: 2, rel: typeof j.rel === 'string' ? j.rel : rel, items, ...(seen ? { seen } : {}) };
    }
  } catch { /* 没有 / 坏了 = 空的 */ }
  return { v: 2, rel, items: [] };
}

function writeIndex(dir: string, idx: HistoryIndex): void {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, 'index.json');
  const tmp = `${f}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(idx, null, 2));
  try { fs.renameSync(tmp, f); } catch (err) { try { fs.unlinkSync(tmp); } catch { /* 没了 */ } throw err; }
}

function blobOf(dir: string, it: { id: string; ext: string }): string {
  return path.join(dir, `${it.id}${it.ext}`);
}

function removeFile(f: string): void {
  try { fs.chmodSync(f, 0o644); } catch { /* 没了 */ }
  try { fs.unlinkSync(f); } catch { /* 没了 */ }
}

/** 按块算一份文件的哈希（大文件不整份读进内存） */
export function hashFileSync(file: string): string {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

/** 按块把 src 的内容写进 dest（dest 保留它自己的权限 —— 不会因为 blob 是只读的就把用户的文件也变成只读） */
function copyContentSync(src: string, dest: string): void {
  const inFd = fs.openSync(src, 'r');
  try {
    const outFd = fs.openSync(dest, 'w');
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      for (;;) {
        const n = fs.readSync(inFd, buf, 0, CHUNK, null);
        if (n <= 0) break;
        let off = 0;
        while (off < n) off += fs.writeSync(outFd, buf, off, n - off);
      }
    } finally { fs.closeSync(outFd); }
  } finally { fs.closeSync(inFd); }
}

/**
 * 留最近 `MAX_VERSIONS` 版、去掉超过 `MAX_AGE_MS` 的（删掉的 blob 一并删）；返回留下的。
 * `protect`：这一版这次不删（恢复正在用它 —— 满 10 份时先存当前内容，不能顺手把要恢复的那一版裁掉）。
 */
function prune(dir: string, items: HistoryItem[], now: number, protect?: string): HistoryItem[] {
  const sorted = [...items].sort((a, b) => b.at - a.at);
  /* 钉住的（修订模式的基准）不算在 10 份里、也不按 30 天删 */
  const rotating = sorted.filter((it) => !it.pinned);
  const keepIds = new Set(rotating.filter((it, i) => it.id === protect || (i < MAX_VERSIONS && now - it.at <= MAX_AGE_MS)).map((it) => it.id));
  const keep = sorted.filter((it) => it.pinned || keepIds.has(it.id));
  const kept = new Set(keep.map((it) => it.id));
  for (const it of sorted) if (!kept.has(it.id)) removeFile(blobOf(dir, it));
  return keep;
}

/** 往这份文件的历史里加一版（`write(blob)` 负责把内容写进 blob）。内容已有 = 不加，返回 'exists'；写不成 = null */
function addVersion(root: string, t: SessionFile, hash: string, size: number, reason: HistoryReason, now: number,
  write: (blob: string) => void, seen?: { size: number; mtimeMs: number; at: number }, protect?: string): HistoryItem | 'exists' | null {
  try {
    const dir = dirOf(root, t);
    const idx = readIndex(dir, t.rel);
    idx.rel = t.rel;
    if (seen) idx.seen = { ...seen, hash };
    /* 索引里有、blob 却没了的那几版不算数（去掉，下面照常重新存） */
    idx.items = idx.items.filter((it) => fs.existsSync(blobOf(dir, it)));
    const same = idx.items.find((it) => it.hash === hash);
    if (same) {
      /*
        已经有这一版：它就是「刚刚又看到的内容」—— 时间刷新成现在（还在保留期里、排在最新），再整理。
        不刷新的话：这一版刚过 30 天、每天那次清理还没跑，恢复前「当前内容已经在历史里」就是一句空话 —— 恢复后的整理随手把它删掉。
      */
      if (same.at < now) same.at = now;
      idx.items = prune(dir, idx.items, now, protect);
      writeIndex(dir, idx);
      return idx.items.some((it) => it.hash === hash) ? 'exists' : null;
    }
    fs.mkdirSync(dir, { recursive: true });
    const id = `${now.toString(36)}-${hash.slice(0, 8)}`;
    const it: HistoryItem = { id, at: now, size, hash, reason, ext: path.extname(t.rel).toLowerCase().replace(/[^.\w]/g, '') };
    const blob = blobOf(dir, it);
    write(blob);
    /* 只读：预览历史那一版（docx / pptx 也走 deck 预览）不可能顺手把它改了 */
    try { fs.chmodSync(blob, 0o444); } catch { /* 文件系统不支持就算了 */ }
    idx.items = prune(dir, [...idx.items, it], now, protect);
    writeIndex(dir, idx);
    return idx.items.some((x) => x.id === id) ? it : null;
  } catch {
    return null;
  }
}

/** 把这份内容（内存里的，例如 watcher 留着的上一版）存成一版。0 字节也是一版（清空了的文件也要能恢复回去）。出错不抛 */
export function saveVersion(root: string, t: SessionFile, content: Buffer, reason: HistoryReason, now: number): HistoryItem | 'exists' | null {
  return addVersion(root, t, sha(content), content.length, reason, now, (blob) => fs.writeFileSync(blob, content));
}

/**
 * 盘上此刻的内容存成一版（覆盖之前调；也用来记「当时那一版」）。文件不在 / 是目录 → null；已经有这一版 → 'exists'。
 * 0 字节的照样存（清空 ≠ 不存在）；大文件照样存（按块复制）。出错不抛 —— 存不了历史不能挡住写文件本身。
 * `protect`：存的时候不许被裁掉的那一版（见 `prune`）。
 */
export function snapshotFile(root: string, t: SessionFile, reason: HistoryReason, now: number, protect?: string): HistoryItem | 'exists' | null {
  try {
    const st = fs.statSync(t.abs);
    if (!st.isFile()) return null;
    const hash = hashFileSync(t.abs);
    return addVersion(root, t, hash, st.size, reason, now, (blob) => fs.copyFileSync(t.abs, blob), { size: st.size, mtimeMs: st.mtimeMs, at: Date.now() }, protect);
  } catch {
    return null;
  }
}

/** 按流算哈希（异步，大文件不卡主进程、不整份进内存） */
export function hashFileAsync(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    fs.createReadStream(file, { highWaterMark: CHUNK })
      .on('data', (c) => h.update(c))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}

/**
 * 同 `snapshotFile`，但全程异步：按流算哈希、异步复制到临时文件，复制完核对文件期间没变过（size + mtime）才收进历史；
 * 中途变了就这一次不收（变化本身会再触发一次记录）。
 */
export async function snapshotFileAsync(root: string, t: SessionFile, reason: HistoryReason, now: number): Promise<HistoryItem | 'exists' | null> {
  let tmp = '';
  try {
    const st = await fs.promises.stat(t.abs);
    if (!st.isFile()) return null;
    const hash = await hashFileAsync(t.abs);
    const dir = dirOf(root, t);
    const known = readIndex(dir, t.rel).items.some((it) => it.hash === hash && fs.existsSync(blobOf(dir, it)));
    if (!known) {
      await fs.promises.mkdir(dir, { recursive: true });
      tmp = path.join(dir, `.incoming-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await fs.promises.copyFile(t.abs, tmp);
    }
    const after = await fs.promises.stat(t.abs);
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) return null;
    const r = addVersion(root, t, hash, st.size, reason, now, (blob) => { if (tmp) fs.renameSync(tmp, blob); }, { size: st.size, mtimeMs: st.mtimeMs, at: Date.now() });
    tmp = '';
    return r;
  } catch {
    return null;
  } finally {
    if (tmp) removeFile(tmp);
  }
}

/**
 * **记下 files/ 里这些文件当前那一版**（一轮开始前 / 结束后 / 写文件工具完成后）：size + mtime 和上次看到的一样就只 stat 一下，
 * 变了才算哈希、内容是新的才存。返回存下了几版。异步按文件让出，不一口气卡住主进程。
 */
export async function recordCurrentVersions(root: string, sessionId: string, filesDir: string, rels: readonly string[], now: number): Promise<number> {
  let added = 0;
  for (const rel of rels) {
    const t: SessionFile = { sessionId, rel: rel.replace(/\\/g, '/'), abs: path.join(filesDir, rel) };
    try {
      const st = await fs.promises.stat(t.abs);
      if (!st.isFile()) continue;
      const idx = readIndex(dirOf(root, t), t.rel);
      if (seenStill(idx.seen, st)) {
        /* 没变：但当前内容那一版得真的还在、而且近期刷新过 —— 否则往下走一遍（已有 = 刷新时间，不见了 = 重新存） */
        const dir = dirOf(root, t);
        const cur = idx.items.find((it) => it.hash === idx.seen!.hash);
        if (cur && now - cur.at <= REFRESH_AFTER_MS && fs.existsSync(blobOf(dir, cur))) continue;
      }
      const r = await snapshotFileAsync(root, t, 'seen', now);
      if (r && r !== 'exists') added += 1;
    } catch { /* 读不到就下次 */ }
  }
  return added;
}

/**
 * 这份文件的历史版本，新的在前（超过 30 天的不算）。`currentHash` 给了就去掉和当前内容一样的那一版（那不是「历史」）。
 */
export function listVersions(root: string, t: SessionFile, now: number, currentHash?: string | null): Array<HistoryItem & { blob: string }> {
  const dir = dirOf(root, t);
  return readIndex(dir, t.rel).items
    .filter((it) => (it.pinned || now - it.at <= MAX_AGE_MS) && it.hash !== currentHash && fs.existsSync(blobOf(dir, it)))
    .sort((a, b) => b.at - a.at)
    .map((it) => ({ ...it, blob: blobOf(dir, it) }));
}

/**
 * **钉住 / 解除钉住某一版**（修订模式的基准，见 `HistoryItem.pinned`）。找不到这一版（已经被轮换掉 / blob 没了）给 false。
 * **按持有者记**（`holder` = 哪条会话的修订记录；`pinnedBy`）：同一份会话文件被两条会话当基准、内容又一样时它们引用同一版，
 * 一方定稿只去掉自己那一份，**还有别人持有就一直钉着**；没人持有了才解除，之后照常参与轮换（下一次整理时超龄 / 超份数就删）。
 * 不给 holder = 老的写法，按 `*` 这一个持有者算。
 */
export function pinVersion(root: string, t: SessionFile, id: string, on: boolean, now: number, holder = '*'): boolean {
  try {
    const dir = dirOf(root, t);
    const idx = readIndex(dir, t.rel);
    const it = idx.items.find((x) => x.id === id);
    if (!it || !fs.existsSync(blobOf(dir, it))) return false;
    const holders = new Set(it.pinnedBy || (it.pinned ? ['*'] : []));
    if (on) holders.add(holder); else holders.delete(holder);
    if (holders.size) { it.pinned = true; it.pinnedBy = [...holders]; } else { delete it.pinned; delete it.pinnedBy; }
    /* 解除时刷新一下时间：刚定稿的基准不该因为早就过了 30 天而当场被删 */
    if (!on && it.at < now) it.at = now;
    idx.items = prune(dir, idx.items, now);
    writeIndex(dir, idx);
    return true;
  } catch {
    return false;
  }
}

/** 内容是这个哈希的那一版（blob 还在的；找不到 = null）—— 存快照时「已经有这一版」要知道是哪一版 */
export function versionByHash(root: string, t: SessionFile, hash: string): HistoryItem | null {
  const dir = dirOf(root, t);
  return readIndex(dir, t.rel).items.find((it) => it.hash === hash && fs.existsSync(blobOf(dir, it))) || null;
}

/** 当前内容的哈希（文件不在 = null） */
export function currentHashOf(file: string): string | null {
  try { return fs.statSync(file).isFile() ? hashFileSync(file) : null; } catch { return null; }
}

/** 某一版：元数据 + blob 路径（找不到 = null）。内容由调用方按需读（大文件不整份读） */
export function findVersion(root: string, t: SessionFile, id: string): { item: HistoryItem; blob: string } | null {
  if (!/^[\w-]+$/.test(String(id || ''))) return null;
  const dir = dirOf(root, t);
  const it = readIndex(dir, t.rel).items.find((x) => x.id === id);
  if (!it || !fs.existsSync(blobOf(dir, it))) return null;
  return { item: it, blob: blobOf(dir, it) };
}

/**
 * **恢复这一版**：当前内容先得**确定能找回来** —— 已经是历史里的某一版，或者这次存成功了；都不是就**不恢复**，回错误。
 * 文件已经不在（被删了）没有可丢的，直接恢复；**空文件不是「不在」**，照样先存一版（0 字节也能恢复回去）。
 * 存当前内容时要恢复的那一版受保护（满 10 份时不会被裁掉）；恢复成功后它就是当前内容，记成最新的一版再整理，不会被裁掉。`beforeWrite(hash)`：写之前调（主进程登记「这是 KiroLex 写的」，预览直接更新并标出改动）。
 */
export function restoreVersion(
  root: string, t: SessionFile, id: string, now: number, beforeWrite?: (hash: string) => void,
): { ok: true } | { ok: false; error: string } {
  const v = findVersion(root, t, id);
  if (!v) return { ok: false, error: 'version-not-found' };
  let exists = false;
  try { exists = fs.statSync(t.abs).isFile(); } catch { exists = false; }
  if (exists) {
    const saved = snapshotFile(root, t, 'restore', now, v.item.id);
    if (!saved) return { ok: false, error: 'current-not-saved' };
  }
  try {
    beforeWrite?.(v.item.hash);
    fs.mkdirSync(path.dirname(t.abs), { recursive: true });
    copyContentSync(v.blob, t.abs);
    /*
      恢复出来的就是这一版：它挪成最新的一版（时间 = 现在）再整理 —— 这样它不会被裁掉（它是当前内容，被裁掉又记成「看到过」，
      下次覆盖之前就没人再存它了）；同时记成「看到过」，下一轮开始前不再当成新内容。
    */
    try {
      const st = fs.statSync(t.abs);
      const dir = dirOf(root, t);
      const idx = readIndex(dir, t.rel);
      const items = prune(dir, idx.items.map((x) => (x.id === v.item.id ? { ...x, at: Math.max(now, ...idx.items.map((y) => y.at)) + 1 } : x)), now);
      writeIndex(dir, { ...idx, items, seen: { size: st.size, mtimeMs: st.mtimeMs, hash: v.item.hash, at: Date.now() } });
    } catch { /* 下次重新算 */ }
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

/** 启动时 / 每天扫一遍：超过 30 天的删掉，空了的目录整个删掉 */
export function pruneAllHistory(root: string, now: number): number {
  let removed = 0;
  let sessions: string[] = [];
  try { sessions = fs.readdirSync(root); } catch { return 0; }
  for (const sid of sessions) {
    const sdir = path.join(root, sid);
    let dirs: string[] = [];
    try { if (!fs.statSync(sdir).isDirectory()) continue; dirs = fs.readdirSync(sdir); } catch { continue; }
    for (const name of dirs) {
      const dir = path.join(sdir, name);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
        const idx = readIndex(dir, '');
        const keep = prune(dir, idx.items, now);
        removed += idx.items.length - keep.length;
        if (!keep.length) {
          for (const f of fs.readdirSync(dir)) removeFile(path.join(dir, f));
          try { fs.rmdirSync(dir); } catch { /* 还有别的东西就留着 */ }
        } else if (keep.length !== idx.items.length) {
          writeIndex(dir, { ...idx, items: keep });
        }
      } catch { /* 下次再扫 */ }
    }
    try { if (!fs.readdirSync(sdir).length) fs.rmdirSync(sdir); } catch { /* 留着 */ }
  }
  return removed;
}

/** 当前内容的哈希：size + mtime 和上次看到的一样就用记下的那个（大文件不用每次重算）；文件不在 = null */
export function currentHashFor(root: string, t: SessionFile): string | null {
  try {
    const st = fs.statSync(t.abs);
    if (!st.isFile()) return null;
    const seen = readIndex(dirOf(root, t), t.rel).seen;
    if (seenStill(seen, st)) return seen.hash;
    return hashFileSync(t.abs);
  } catch { return null; }
}

/**
 * **一轮开始前等记录做完**（index.ts \`historyBeforeTurn\`）：一定等 \`record\` 完成再放行 —— 记一半就把模型放出去，没记到的那几份
 * 被脚本覆盖了就再也补不回来。超过 \`slowMs\` 还没完时调一次 \`onSlow\`（会话里说一声「正在保留历史版本」，不让人以为卡住了），
 * 但照样等到做完。\`record\` 出错也放行（存不了历史不能挡住发消息）。
 */
export async function waitForRecording(record: () => Promise<unknown>, opts: { slowMs: number; onSlow?: () => void }): Promise<void> {
  let done = false;
  const timer = setTimeout(() => { if (!done) opts.onSlow?.(); }, opts.slowMs);
  try { await record(); } catch { /* 存不了历史不挡发消息 */ } finally { done = true; clearTimeout(timer); }
}

/** 预览栏打开时：这个大小以下的文件当场读、当场存原稿；以上的排队记（一次一份，大文件不一起进内存） */
export const BIG_FILE_BYTES = 16 * 1024 * 1024;

export interface FileStamp { size: number; mtimeMs: number }

/**
 * **预览盯着的文件**（index.ts 的 watcher 用）：「改之前那一版」不放内存，直接记进盘上的历史 —— 文件**进入**监听
 * （打开标签、关掉又打开）时把当前那一版记下（原稿），文件在盘上变了再把新的这一版记下。于是任何一次变化之前的那一版都已经在历史里：
 * 关着标签期间外面从 A 改成 B、再打开后改成 C，B 在打开时就记下了。
 *
 * - **小文件（`BIG_FILE_BYTES` 以下）当场记**（`recordNow`，同步），不进队列 —— 打开之后马上被改写也不会丢原稿
 *   （大文件正排着队记的时候也一样）。
 * - **大文件排队、一次一份**（`recordQueued`，按流算哈希、异步复制），多少个同时打开都不会一起读进内存。轮到它时文件已经和打开时
 *   不一样了（size / mtime 变了），读到的就不是原稿：**不存、记一条日志「原稿未能留存」**（`log`），不当成已经存好。
 * - 离开监听的文件排着的记录不再做。
 */
export class ViewerHistory {
  private readonly opts: {
    stat: (file: string) => FileStamp | null;
    recordNow: (file: string) => boolean;
    recordQueued: (file: string, expect?: FileStamp) => Promise<boolean>;
    log: (message: string) => void;
    bigBytes?: number;
  };
  private watched = new Set<string>();
  /** 排着的大文件：`expect` = 打开时的 size / mtime（这一条是记原稿的）；没有 = 文件变了之后记新的这一版 */
  private queue: Array<{ file: string; expect?: FileStamp }> = [];
  private running: Promise<void> | null = null;

  constructor(opts: ViewerHistory['opts']) {
    this.opts = opts;
  }

  private big(st: FileStamp | null): boolean {
    return !!st && st.size >= (this.opts.bigBytes ?? BIG_FILE_BYTES);
  }

  /** 换成这一组正在监听的文件：新进来的（含关掉又打开的）记原稿 —— 小的当场记，大的排队；离开的不再管 */
  setWatched(files: readonly string[]): Promise<void> {
    const next = new Set(files);
    const added = [...next].filter((f) => !this.watched.has(f));
    this.watched = next;
    this.queue = this.queue.filter((q) => next.has(q.file));
    const big: Array<{ file: string; expect?: FileStamp }> = [];
    for (const file of added) {
      const st = this.opts.stat(file);
      if (!st) continue;
      if (this.big(st)) big.push({ file, expect: st });
      else { try { this.opts.recordNow(file); } catch { /* 存不了历史不挡打开 */ } }
    }
    return this.enqueue(big);
  }

  /** 文件在盘上变了：把现在这一版记下（之前那一版在它进入监听 / 上一次变化时已经记过了）。小的当场记，大的排队 */
  changed(file: string): Promise<void> {
    if (!this.watched.has(file)) return Promise.resolve();
    if (!this.big(this.opts.stat(file))) {
      try { this.opts.recordNow(file); } catch { /* 下次再记 */ }
      return this.running || Promise.resolve();
    }
    return this.enqueue([{ file }]);
  }

  /** 排队、一个一个做；返回的 promise 在这批（以及之前排着的）都做完时完成 */
  private enqueue(items: ReadonlyArray<{ file: string; expect?: FileStamp }>): Promise<void> {
    for (const it of items) {
      /* 同一份文件同一种记录已经排着就不重复加；记原稿那条后面还能再排一条「变了之后记新的这一版」 */
      if (!this.queue.some((q) => q.file === it.file && !!q.expect === !!it.expect)) this.queue.push(it);
    }
    if (!this.running) {
      this.running = (async () => {
        while (this.queue.length) {
          const it = this.queue.shift()!;
          if (!this.watched.has(it.file)) continue;
          if (it.expect) {
            const now = this.opts.stat(it.file);
            const same = !!now && now.size === it.expect.size && now.mtimeMs === it.expect.mtimeMs;
            let ok = false;
            if (same) { try { ok = await this.opts.recordQueued(it.file, it.expect); } catch { ok = false; } }
            if (!ok) this.opts.log(`原稿未能留存：${it.file}（排队等记录期间文件已经变了，读到的不是打开时那一版，没有存）`);
          } else {
            try { await this.opts.recordQueued(it.file); } catch { /* 下次变化再记 */ }
          }
        }
      })().finally(() => { this.running = null; });
    }
    return this.running;
  }
}
