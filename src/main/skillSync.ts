/**
 * **KiroLex 自己的 skill 目录 `~/.kirolex/skills/<名>/`** —— 存放 + 随 S3 备份跨电脑同步（这一期没有界面；列表 / 删除的纯函数留给后续任务用）。
 * 这一期**不装进任何引擎**（不拷到 `~/.kiro/skills` 等），也**不改 skill 原件**（只在同步时整份覆盖 / 移进 trash）。
 *
 * 桶里的布局：`<prefix>/v1/skills/<名>/<相对路径>`；删除记录 `<prefix>/v1/skills/.tombstones/<名>.json`。
 *
 * 逐文件的判据**就是 agent-profiles 那一套**（`agentProfileSync.ts` 的 `syncProfileFiles`，每个 skill 调一次）：
 * 按内容摘要判断谁改过；只有一边改过用那一边（拉之前本机旧文件进 trash）；两边都改过 / 第一次同步两边不同 → 冲突，
 * 两边都不覆盖，桶里那份存成 `skills/.conflicts/<时间>/<名>/<相对路径>`；上传带 ETag 条件。
 *
 * 在它上面多一层「整个 skill」的规矩：
 *   · **删除**（`deleteLocalSkill` / 用户直接删目录）：本机记一条删除 → 下一轮按**最后一次修改生效**裁决（`decideLocalDeletion`）：
 *     桶里那份在删除之后又被改过 → 删除作废、拉回本机；否则条件写（If-None-Match / If-Match）删除记录、桶里那份移进云端回收站
 *     （`cloudTrash.ts` 的 `trash/skill.<名>__<时间>/skills/<名>/…`，按 cloudTrashDays 到期清空）；
 *     别的电脑看到删除记录 → 本机那份移进本机 trash（不直接 rm）。
 *   · **删掉的不能被还没同步到删除记录的电脑传回来**：先列桶、再读删除记录（删除那边是先写记录、后删文件，
 *     所以看见文件没了就一定看得见记录）；每个文件上传前后都再看一眼记录。有记录时的例外 ——
 *     本机这份在删除之后又被改过（和上次同步的内容不同、而且修改时间晚于删除时间）：最后一次修改生效，删掉记录、照常传；桶里有文件的服务器修改时间晚于记录，同样撤掉记录。
 *   · 大小：单文件 ≤ 5 MB、单个 skill ≤ 50 MB，超了整个 skill 这一轮不传不拉，状态里写原因。
 *   · `.git/`、`node_modules/`、`.DS_Store`、`*.tmp`、`~` 结尾的不同步；`.kirolex-skill.json` 要同步。
 *
 * 纯逻辑：不碰 electron，桶经 `BucketOps` 注入（测试用内存假桶 + 临时目录）；`index.ts` 每轮 S3 同步调 `syncSkills`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { syncProfileFiles, contentHash, type ProfileMarks } from './agentProfileSync.ts';
import { cloudTrashRoot, trashDirName, TRASH_META, SKILL_TRASH_PREFIX, type BucketOps, type TrashMeta } from './cloudTrash.ts';
import { joinPrefix, LAYOUT } from './s3Sync.ts';

export const SKILLS_REL = 'skills';
export const SKILL_CONFLICTS_DIR = '.conflicts';
export const SKILL_TOMBSTONES_DIR = '.tombstones';
export const SKILL_MANIFEST = '.kirolex-skill.json';
export const SKILL_DEFAULT_ENTRY = 'SKILL.md';
export const SKILL_FILE_MAX = 5 * 1024 * 1024;
export const SKILL_TOTAL_MAX = 50 * 1024 * 1024;
/** 每个 skill 上次同步完两边的内容摘要 + 状态（本机，不上传）。 */
export const SKILL_STATE_FILE = 's3-skills-state.json';
/** 本机删掉、还没写进桶里的 skill（名字 → 删除时间）。 */
export const SKILL_DELETIONS_FILE = 'skills-deleted.json';

const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
/** skill 名：只收 `[A-Za-z0-9._-]`，不收 `..`；点开头的留给 `.conflicts` / `.tombstones`。 */
export function validSkillName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name) && !name.includes('..') && !name.startsWith('.');
}

const EXCLUDED_DIRS = new Set(['.git', 'node_modules']);
/** skill 里的这个相对路径（`/` 分隔）要不要同步。 */
export function skillSyncableRel(rel: string): boolean {
  if (!rel || rel.includes('\\') || rel.startsWith('/')) return false;
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || EXCLUDED_DIRS.has(p))) return false;
  if (parts[parts.length - 1] === '.DS_Store') return false;
  return !/\.tmp$|~$/.test(rel);
}

/* ------------------------------------------------------------------ 清单 */

export interface SkillManifest { schemaVersion: 1; name: string; source?: string; commit?: string; entry: string; description?: string }
export type ManifestState =
  | { state: 'ok'; manifest: SkillManifest }
  | { state: 'missing' }
  | { state: 'invalid'; error: string };

const optStr = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';

/** 解析 `.kirolex-skill.json`：坏 JSON / 缺 schemaVersion、name / 字段类型不对 → invalid，不抛。 */
export function parseSkillManifest(text: string | null | undefined): ManifestState {
  if (text === null || text === undefined) return { state: 'missing' };
  let v: any;
  try { v = JSON.parse(text); } catch (e: any) { return { state: 'invalid', error: `JSON 读不懂：${e?.message || e}` }; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { state: 'invalid', error: '不是一个 JSON 对象' };
  if (v.schemaVersion !== 1) return { state: 'invalid', error: 'schemaVersion 不是 1' };
  if (typeof v.name !== 'string' || !v.name.trim()) return { state: 'invalid', error: '缺 name' };
  for (const k of ['source', 'commit', 'entry', 'description']) {
    if (!optStr(v[k])) return { state: 'invalid', error: `${k} 不是字符串` };
  }
  const entry = (v.entry || SKILL_DEFAULT_ENTRY).trim();
  if (!skillSyncableRel(entry)) return { state: 'invalid', error: 'entry 不是 skill 里的相对路径' };
  if (v.commit !== undefined && !/^[0-9a-fA-F]{4,64}$/.test(v.commit)) return { state: 'invalid', error: 'commit 不是 sha' };
  return {
    state: 'ok',
    manifest: {
      schemaVersion: 1, name: v.name, entry,
      ...(v.source ? { source: v.source } : null),
      ...(v.commit ? { commit: v.commit } : null),
      ...(v.description ? { description: v.description } : null),
    },
  };
}

/** 来源仓库在浏览器里打开的地址：只给 http(s)；`git@host:a/b.git` 换成 `https://host/a/b`。别的 → null。 */
export function sourceBrowseUrl(source: string | undefined): string | null {
  if (!source) return null;
  const s = source.trim();
  const ssh = /^git@([\w.-]+):([\w./-]+?)(\.git)?$/.exec(s);
  if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
  if (/^https?:\/\/[^\s]+$/i.test(s)) return s.replace(/\.git$/, '');
  return null;
}

/* ------------------------------------------------------------------ 本机 */

export interface LocalSkillFiles { files: string[]; bytes: number; tooBig?: string; newestMtime: number; sizes: Record<string, number> }

/** 一个 skill 目录里要同步的文件 + 大小；超限时给原因。 */
export function scanSkillDir(dir: string): LocalSkillFiles {
  const files: string[] = [];
  let bytes = 0;
  let newestMtime = 0;
  const sizes: Record<string, number> = {};
  let tooBig: string | undefined;
  const walk = (d: string, rel: string) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!EXCLUDED_DIRS.has(e.name)) walk(path.join(d, e.name), r); continue; }
      if (!e.isFile() || !skillSyncableRel(r)) continue;
      let st: fs.Stats;
      try { st = fs.statSync(path.join(d, e.name)); } catch { continue; }
      if (st.size > SKILL_FILE_MAX && !tooBig) tooBig = `${r} 有 ${mb(st.size)}，超过单文件上限 ${mb(SKILL_FILE_MAX)}`;
      bytes += st.size;
      newestMtime = Math.max(newestMtime, st.mtimeMs);
      sizes[r] = st.size;
      files.push(r);
    }
  };
  walk(dir, '');
  if (!tooBig && bytes > SKILL_TOTAL_MAX) tooBig = `一共 ${mb(bytes)}，超过单个 skill 上限 ${mb(SKILL_TOTAL_MAX)}`;
  return { files: files.sort(), bytes, newestMtime, sizes, ...(tooBig ? { tooBig } : null) };
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** `~/.kirolex/skills` 下的 skill 目录名（点开头的 `.conflicts` 等不算）。名字不合规的另外列出来。 */
export function listSkillDirs(root: string): { names: string[]; invalid: string[] } {
  const names: string[] = [];
  const invalid: string[] = [];
  let ents: fs.Dirent[] = [];
  try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch { /* 还没有 */ }
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    (validSkillName(e.name) ? names : invalid).push(e.name);
  }
  return { names: names.sort(), invalid: invalid.sort() };
}

/* ------------------------------------------------------------------ 本机状态 */

export interface SkillStatusRec { lastSyncAt?: number; tooBig?: string; raced?: boolean }
export interface SkillSyncState { marks: Record<string, ProfileMarks>; skills: Record<string, SkillStatusRec> }

export function readSkillState(file: string): SkillSyncState {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const marks: Record<string, ProfileMarks> = {};
    for (const [name, m] of Object.entries<any>(v?.marks || {})) {
      if (!validSkillName(name) || !m || typeof m !== 'object') continue;
      marks[name] = {};
      for (const [rel, x] of Object.entries<any>(m)) {
        if (typeof x?.localHash === 'string' && typeof x?.remoteHash === 'string') marks[name][rel] = { localHash: x.localHash, remoteHash: x.remoteHash };
      }
    }
    const skills: Record<string, SkillStatusRec> = {};
    for (const [name, s] of Object.entries<any>(v?.skills || {})) {
      if (!validSkillName(name) || !s || typeof s !== 'object') continue;
      skills[name] = {
        ...(Number(s.lastSyncAt) > 0 ? { lastSyncAt: Number(s.lastSyncAt) } : null),
        ...(typeof s.tooBig === 'string' ? { tooBig: s.tooBig } : null),
        ...(s.raced ? { raced: true } : null),
      };
    }
    return { marks, skills };
  } catch { return { marks: {}, skills: {} }; }
}

function writeJsonAtomic(file: string, v: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(v));
  fs.renameSync(tmp, file);
}

export function readSkillDeletions(file: string): Record<string, number> {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const out: Record<string, number> = {};
    for (const [k, at] of Object.entries<any>(v || {})) if (validSkillName(k) && Number(at) > 0) out[k] = Number(at);
    return out;
  } catch { return {}; }
}

const stampOf = (now: number) => new Date(now).toISOString().replace(/[:.]/g, '-');

/**
 * 把一个 skill 目录挪进 `~/.kirolex/trash/skill-<时间>/<名>`（不直接删）。返回新位置。
 * 不用会话那种 `<id>__<时间>` 的名字：那是本机会话删除记录的格式（`deletionsFromTrashNames`），会被当成删了一条会话。
 */
function moveToLocalTrash(home: string, src: string, name: string, now: number): string {
  const dst = path.join(home, 'trash', `skill-${stampOf(now)}`, name);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.renameSync(src, dst); } catch {
    fs.cpSync(src, dst, { recursive: true });
    fs.rmSync(src, { recursive: true, force: true });
  }
  return dst;
}

/**
 * **删一个 skill**（给后续的界面 / 命令用）：本机那份挪进 `~/.kirolex/trash/`，记一条删除（下一轮同步写进桶里、桶里那份进云端回收站）。
 * 返回挪到了哪里。
 */
export function deleteLocalSkill(home: string, name: string, now: number): string {
  if (!validSkillName(name)) throw new Error('skill 名字不对');
  const dir = path.join(home, SKILLS_REL, name);
  if (!fs.existsSync(dir)) throw new Error(`没有 ${name} 这个 skill`);
  const file = path.join(home, SKILL_DELETIONS_FILE);
  writeJsonAtomic(file, { ...readSkillDeletions(file), [name]: now });
  return moveToLocalTrash(home, dir, name, now);
}

/* ------------------------------------------------------------------ 列表（给后续的界面用） */

export type SkillSyncStatus = 'synced' | 'pending' | 'conflict' | 'too-big' | 'invalid-name';
export interface SkillListItem {
  name: string;
  dir: string;
  manifest: ManifestState;
  files: number;
  bytes: number;
  status: SkillSyncStatus;
  reason?: string;
  lastSyncAt?: number;
  /** 冲突副本（绝对路径的目录，`.conflicts/<时间>/<名>`）。 */
  conflictCopies: string[];
}

/** 冲突副本目录：`skills/.conflicts/<时间>/<名>/`。 */
export function listSkillConflictDirs(root: string, name: string): string[] {
  const base = path.join(root, SKILL_CONFLICTS_DIR);
  const out: string[] = [];
  let stamps: string[] = [];
  try { stamps = fs.readdirSync(base); } catch { return out; }
  for (const s of stamps.sort()) {
    const d = path.join(base, s, name);
    try { if (fs.statSync(d).isDirectory()) out.push(d); } catch { /* 没有 */ }
  }
  return out;
}

/** 本机 skill 列表 + 同步状态（只读，给后续的界面用）。 */
export function listKirolexSkills(home: string): SkillListItem[] {
  const root = path.join(home, SKILLS_REL);
  const st = readSkillState(path.join(home, SKILL_STATE_FILE));
  const { names, invalid } = listSkillDirs(root);
  const items: SkillListItem[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    let mtext: string | null = null;
    try { mtext = fs.readFileSync(path.join(dir, SKILL_MANIFEST), 'utf-8'); } catch { mtext = null; }
    const scan = scanSkillDir(dir);
    const conflictCopies = listSkillConflictDirs(root, name);
    const marks = st.marks[name] || {};
    const rec = st.skills[name] || {};
    let status: SkillSyncStatus;
    let reason: string | undefined;
    if (scan.tooBig || rec.tooBig) { status = 'too-big'; reason = scan.tooBig || rec.tooBig; }   // rec：上一轮同步时按两边一起算出来的（桶里的单文件 / 合起来超限）
    else {
      const hashes = new Map<string, string | undefined>();
      for (const rel of scan.files) {
        try { hashes.set(rel, contentHash(fs.readFileSync(path.join(dir, ...rel.split('/'))))); } catch { hashes.set(rel, undefined); }
      }
      /* 冲突没解决：本机还是冲突时那份、桶里是另一份（marks 里两边不同只会是冲突留下的；任意一边再改就按常规传 / 拉） */
      const unresolved = scan.files.some((rel) => { const m = marks[rel]; return !!m && m.localHash !== m.remoteHash && hashes.get(rel) === m.localHash; });
      const same = scan.files.length === Object.keys(marks).length && scan.files.every((rel) => {
        const m = marks[rel];
        return !!m && hashes.get(rel) === m.localHash && m.localHash === m.remoteHash;
      });
      status = conflictCopies.length || unresolved ? 'conflict' : same && rec.lastSyncAt ? 'synced' : 'pending';
    }
    items.push({ name, dir, manifest: parseSkillManifest(mtext), files: scan.files.length, bytes: scan.bytes, status, ...(reason ? { reason } : null), ...(rec.lastSyncAt ? { lastSyncAt: rec.lastSyncAt } : null), conflictCopies });
  }
  for (const name of invalid) {
    items.push({ name, dir: path.join(root, name), manifest: { state: 'missing' }, files: 0, bytes: 0, status: 'invalid-name', reason: '名字只能用字母、数字和 . _ -（不能有 ..、不能以 . 开头），不同步', conflictCopies: [] });
  }
  return items;
}

/* ------------------------------------------------------------------ 同步 */

export interface SkillTombstone { schemaVersion: 1; name: string; deletedAt: number; by: string }

export interface SkillSyncReport {
  uploaded: number;
  pulled: number;
  conflicts: Array<{ name: string; rel: string; copy: string }>;
  /** 本机删的、写进桶里的（桶里那份进了云端回收站）。 */
  deletedRemote: string[];
  /** 别的电脑删的、本机这份挪进了 trash。 */
  deletedLocal: string[];
  /** 本机删了、但桶里那份在删除之后又被改过：最后一次修改生效，保留桶里的、拉回本机。 */
  keptRemote: string[];
  /** 删除之后又改过、按最后一次修改生效重新传的。 */
  revived: string[];
  tooBig: Array<{ name: string; reason: string }>;
  raced: string[];
  errors: string[];
}

export interface SkillSyncCtx {
  bucket: Pick<BucketOps, 'list' | 'get' | 'put' | 'del' | 'getWithEtag' | 'putIf' | 'delIf'>;
  prefix?: string;
  /** `~/.kirolex`。 */
  home: string;
  now: number;
  /** 这台机器（写进删除记录 / 回收站说明）。 */
  machine: string;
  /** 改本机之前调一下（index.ts 用它拦掉被看门狗放弃的那一轮：抛错即停）。 */
  beforeLocalWrite?: () => void;
}

export function skillsKeyRoot(prefix?: string): string {
  return `${joinPrefix(prefix)}${LAYOUT}/${SKILLS_REL}/`;
}
const tombKey = (prefix: string | undefined, name: string) => `${skillsKeyRoot(prefix)}${SKILL_TOMBSTONES_DIR}/${name}.json`;

function parseTombstone(raw: Buffer | null, name: string): SkillTombstone | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw.toString('utf-8'));
    /* 读不懂的记录也当作「删过」（时间按 0）：宁可不传，不可把删掉的传回来 */
    return { schemaVersion: 1, name, deletedAt: Number(v?.deletedAt) || 0, by: String(v?.by || '') };
  } catch { return { schemaVersion: 1, name, deletedAt: 0, by: '' }; }
}

const bareEtag = (e?: string) => String(e || '').replace(/^W\//, '').replace(/"/g, '');

/**
 * 桶里一个 skill 的对象移进云端回收站。`objs` 是**裁决时**列到的那一份（带 ETag），`expect` 是裁决依据的删除记录。
 *   ① 逐个带 ETag 读：和裁决时的 ETag 对不上 / 已经没了（裁决之后有人动过）→ `changed`，一个都不动；
 *   ② 复制进回收站，写说明 —— **删原件之前**就在说明里记下这次移动（`moving` + 裁决依据的删除时间 + 每个原件的 ETag）：
 *      从这一刻起中途出什么事（条件冲突、网络断、程序退出），说明文件都是这次移动的记录，
 *      下一轮任何一台电脑都会接着把它做完或者撤回（`settleSkillMove` / `resumeSkillMoves`）；带着它的这一份不会被到期清空；
 *   ③ 交给 `settleSkillMove`：删除还成立、原件都没变 → 按裁决时的 ETag 删原件；否则（或删的途中冲突 / 出错）→ 整次撤回。
 * 返回：`moved` 做完了；`changed` 撤回干净了（调用方重新裁决）；`incomplete` 撤回没做完（这个 skill 这一轮别再动，下一轮接着撤）；
 * `unsupported` 云存储不支持条件删除，原件没删、已撤回（删除记录留着，报给用户；不重试）。
 */
async function moveRemoteSkillToCloudTrash(
  ctx: SkillSyncCtx, name: string, objs: RemoteObj[], reason: string, expect: SkillTombstone,
): Promise<{ result: 'moved' | 'changed' | 'incomplete' | 'unsupported'; moved: number }> {
  if (!objs.length) return { result: 'moved', moved: 0 };
  const { bucket, prefix, now } = ctx;
  const src = `${skillsKeyRoot(prefix)}${name}/`;
  const dir = trashDirName(`${SKILL_TRASH_PREFIX}${name}`, now);
  const dst = `${cloudTrashRoot(prefix)}${dir}/`;
  const got: Array<{ o: RemoteObj; body: Buffer }> = [];
  for (const o of objs) {
    const g = await bucket.getWithEtag(o.key);
    if (!g) return { result: 'changed', moved: 0 };
    if (o.etag && g.etag && bareEtag(o.etag) !== bareEtag(g.etag)) return { result: 'changed', moved: 0 };
    got.push({ o: { ...o, etag: o.etag || g.etag }, body: g.body });
  }
  const copies: string[] = [];
  const delCopies = async () => { for (const k of copies) { try { await bucket.del(k); } catch { /* 回收站里多一份不要紧 */ } } };
  let meta: TrashMeta;
  try {
    let bytes = 0;
    for (const { o, body } of got) {
      const to = `${dst}${SKILLS_REL}/${name}/${o.key.slice(src.length)}`;
      await bucket.put(to, body);
      copies.push(to);
      bytes += body.length;
    }
    meta = {
      id: `${SKILL_TRASH_PREFIX}${name}`, kind: 'skill', trashedAt: now, by: ctx.machine, reason, deletedBy: [ctx.machine],
      entry: { id: `${SKILL_TRASH_PREFIX}${name}`, title: `Skill: ${name}`, updatedAt: now, bytes, syncedAt: 0 },
      objects: got.length,
      moving: true,
      skillMove: { name, expectDeletedAt: expect.deletedAt, originals: got.map(({ o }) => ({ key: o.key, ...(o.etag ? { etag: o.etag } : null) })) },
    };
    await bucket.put(`${dst}${TRASH_META}`, Buffer.from(JSON.stringify(meta, null, 2)), 'application/json');
  } catch (err) { await delCopies(); throw err; }   // 原件一个都还没动：撤掉副本就是撤回
  const r = await settleSkillMove(ctx, dir, meta);
  return { result: r === 'forward' ? 'moved' : r === 'undone' ? 'changed' : r, moved: r === 'forward' ? got.length : 0 };
}

/**
 * **把一次 skill 移动做完，或者整次撤回**（说明文件里有 `skillMove` 记录、带 `moving` / `undoPending` 的那一份）。
 *   · 往前做：没标过撤回、删除记录还在且不早于裁决依据的那条、每个原件要么已经删了要么还是记录里的那一版 →
 *     按记录里的 ETag 条件删剩下的原件，全删完把说明上的 `moving` 去掉（这一份照常按保留天数到期）。
 *     删的途中冲突（有人传了新版）→ 标 `undoPending`，改成撤回；只是网络出错 → 不撤回（撤回会让文件拿到新的修改时间、被当成新修改），记录留着下一轮接着删；
 *   · 撤回：回收站里的每个文件按 If-None-Match: * 写回原位置（已经有的 = 没删的原件或别人新传的，不盖），
 *     全部写回才删掉回收站这一份；有写不回去的 → 说明文件留着（带 `undoPending`，回收站不会清空它），返回 `incomplete`。
 * 不抛：网络错误都折成 `incomplete`（记录还在，下一轮接着做）。
 */
async function settleSkillMove(ctx: SkillSyncCtx, dir: string, metaIn: TrashMeta): Promise<'forward' | 'undone' | 'incomplete' | 'unsupported'> {
  const { bucket, prefix } = ctx;
  const mv = metaIn.skillMove!;
  const base = `${cloudTrashRoot(prefix)}${dir}/`;
  const metaKey = `${base}${TRASH_META}`;
  let meta: TrashMeta = { ...metaIn };
  const writeMeta = async (m: TrashMeta) => { meta = m; await bucket.put(metaKey, Buffer.from(JSON.stringify(m, null, 2)), 'application/json'); };
  /* 云存储不支持按 ETag 条件删除：**不退回成普通删除**（那样会删掉核对之后别的电脑刚传的新版）→ 原件不删、整次撤回 */
  let unsupported = false;
  try {
    if (!meta.undoPending) {
      const tomb = parseTombstone(await bucket.get(tombKey(prefix, mv.name)), mv.name);
      let forward = !!tomb && tomb.deletedAt >= mv.expectDeletedAt;
      if (forward) {
        /* 移动期间有人往这个 skill 里传了新文件（不在记录里）：它比删除新，往前做会只剩它一个 → 撤回 */
        const known = new Set(mv.originals.map((o) => o.key));
        if ((await listRemoteSkill(bucket, prefix, mv.name)).some((o) => !known.has(o.key))) forward = false;
      }
      if (forward) {
        for (const o of mv.originals) {
          const cur = await bucket.getWithEtag(o.key);
          if (cur && o.etag && bareEtag(cur.etag) !== bareEtag(o.etag)) { forward = false; break; }
        }
      }
      if (forward) {
        let conflict = false;
        try {
          for (const o of mv.originals) {
            const r = o.etag ? await bucket.delIf(o.key, o.etag) : 'unsupported';
            if (r === 'unsupported') { unsupported = true; conflict = true; break; }
            /* 'conflict' 也可能是早就删掉了（上一轮删到一半）：没了就不算冲突 */
            if (r === 'conflict' && await bucket.getWithEtag(o.key)) { conflict = true; break; }
          }
        } catch {
          /*
            删到一半出了网络错误（不是有人改过）：**不撤回** —— 撤回会把删掉的文件重新写一遍，拿到新的服务器修改时间，
            下一轮就会被当成「删除之后又有人改过」，把删除撤掉、整个 skill 又回来。记录（moving）原样留着，
            这个 skill 这一轮不动，下一轮（任何一台电脑）按记录接着往前删；那时真有人改过，才走撤回。
          */
          return 'incomplete';
        }
        if (!conflict) {
          const { moving: _m, ...rest } = meta;
          try { await writeMeta(rest); } catch { /* 去掉 moving 没写上：只是多保护一轮，下一轮会再走一遍这里（原件都没了，直接收尾） */ }
          return 'forward';
        }
      }
      await writeMeta({ ...meta, undoPending: true });
    }
    /* 撤回：回收站里的每个文件写回原位置（已经有的不盖），全部写回才撤掉回收站这一份 */
    const inner = `${base}${SKILLS_REL}/${mv.name}/`;
    const keys = (await bucket.list(base)).map((o) => o.key).filter((k) => k.startsWith(base));
    const dstRoot = `${skillsKeyRoot(prefix)}${mv.name}/`;
    for (const k of keys.filter((k) => k.startsWith(inner))) {
      const body = await bucket.get(k);
      if (!body) return 'incomplete';
      const r = await bucket.putIf(`${dstRoot}${k.slice(inner.length)}`, body, 'application/octet-stream', { ifNoneMatch: '*' });
      void r;   // 'conflict' = 原位置已经有了（没删掉的原件 / 别人新传的）：保留它
    }
    for (const k of keys.filter((k) => k !== metaKey)) await bucket.del(k);
    await bucket.del(metaKey);
    return unsupported ? 'unsupported' : 'undone';
  } catch { return 'incomplete'; }
}

/**
 * **每轮开头：接着处理上一轮（任何一台电脑）没做完的 skill 移动** —— 回收站里带 `moving` / `undoPending` 的 skill 那几份。
 * 返回这一轮还没处理完的 skill 名：这些 skill 桶里可能正缺文件，这一轮不能拉、不能传、不能撤删除记录。
 */
export async function resumeSkillMoves(ctx: SkillSyncCtx): Promise<Set<string>> {
  const { bucket, prefix } = ctx;
  const root = `${cloudTrashRoot(prefix)}${SKILL_TRASH_PREFIX}`;
  const blocked = new Set<string>();
  const dirs = new Set<string>();
  for (const o of await bucket.list(root)) {
    if (o.key.startsWith(root) && o.key.endsWith(`/${TRASH_META}`)) dirs.add(o.key.slice(cloudTrashRoot(prefix).length).split('/')[0]);
  }
  for (const dir of [...dirs].sort()) {
    let meta: TrashMeta | null = null;
    try { meta = JSON.parse((await bucket.get(`${cloudTrashRoot(prefix)}${dir}/${TRASH_META}`))?.toString('utf-8') || 'null'); } catch { meta = null; }
    if (!meta || meta.kind !== 'skill' || !meta.skillMove || !validSkillName(meta.skillMove.name)) continue;
    if (!meta.moving && !meta.undoPending) continue;
    if (await settleSkillMove(ctx, dir, meta) === 'incomplete') blocked.add(meta.skillMove.name);
  }
  return blocked;
}

/**
 * **撤掉一条删除记录**（最后一次修改生效：本机 / 桶里有比删除更新的修改，时间 `newerThan`）。每次都重新读记录：
 *   · 记录已经没了 → `withdrawn`；
 *   · 现在的记录不早于 `newerThan`（读完之后别的电脑写了更新的删除）→ `newer`，带上它，调用方按它裁决，**不撤**；
 *   · 否则按它的 ETag 条件删；条件失败（又被改了）→ 重读重判；几次都不成 → `raced`，这一轮不动；
 *   · 云存储不支持条件删除 → `unsupported`：记录不撤（不用普通删除冒险）。
 */
export async function withdrawTombstone(
  bucket: SkillSyncCtx['bucket'], prefix: string | undefined, name: string, newerThan: number,
): Promise<{ result: 'withdrawn' } | { result: 'newer'; tomb: SkillTombstone } | { result: 'raced' } | { result: 'unsupported' }> {
  const key = tombKey(prefix, name);
  for (let i = 0; i < TOMBSTONE_WRITE_TRIES; i++) {
    const cur = await bucket.getWithEtag(key);
    if (!cur) return { result: 'withdrawn' };
    const t = parseTombstone(cur.body, name)!;
    if (t.deletedAt >= newerThan) return { result: 'newer', tomb: t };
    const r = await bucket.delIf(key, cur.etag);
    if (r === 'ok') return { result: 'withdrawn' };
    /* 存储不支持条件删除：不退回成普通删除（读完之后别的电脑可能刚写了更新的删除）→ 记录留着，报给调用方 */
    if (r === 'unsupported') return { result: 'unsupported' };
  }
  return { result: 'raced' };
}

/**
 * 一轮 skill 同步。出错的 skill 记进 `errors`，不影响别的 skill；桶读不了直接抛（这一轮不传）。
 */
export async function syncSkills(ctx: SkillSyncCtx): Promise<SkillSyncReport> {
  const { bucket, prefix, home, now } = ctx;
  const report: SkillSyncReport = { uploaded: 0, pulled: 0, conflicts: [], deletedRemote: [], deletedLocal: [], keptRemote: [], revived: [], tooBig: [], raced: [], errors: [] };
  const root = path.join(home, SKILLS_REL);
  const stateFile = path.join(home, SKILL_STATE_FILE);
  const delFile = path.join(home, SKILL_DELETIONS_FILE);
  const keyRoot = skillsKeyRoot(prefix);
  const guard = () => ctx.beforeLocalWrite?.();

  /*
    本机这边先看清楚（还没碰桶）：用户直接删掉的目录（上次同步过、现在没了）**第一次发现就写进删除文件**，删除时间 = 这一刻。
    这一轮后面碰桶失败了，下一轮读到的还是这个时间 —— 不会每次重试都拿一个更晚的时间，把这期间别的电脑传的更新判成「比删除早」。
    写的时候重读一遍删除文件再合并：同步途中界面上又删的（`deleteLocalSkill`）不会被盖掉。
  */
  const state = readSkillState(stateFile);
  const { names: localNames } = listSkillDirs(root);
  const localSet = new Set(localNames);
  const deletions = readSkillDeletions(delFile);
  const found = Object.keys(state.marks).filter((name) => Object.keys(state.marks[name]).length && !localSet.has(name) && !(name in deletions));
  if (found.length) {
    guard();
    const cur = readSkillDeletions(delFile);
    for (const name of found) if (!(name in cur)) cur[name] = now;
    writeJsonAtomic(delFile, cur);
    Object.assign(deletions, cur);
  }

  /* ⓪ 上一轮（任何一台电脑）没做完的 skill 移动先接着做完 / 撤回 —— 在列桶之前，下面列到的就是收拾过的样子 */
  const blocked = await resumeSkillMoves(ctx);
  if (blocked.size) report.raced.push(...[...blocked].sort());

  /* ① 先列桶里的文件，② 再读删除记录：删除那边先写记录后删文件，所以这里看到文件少了，就一定看得到记录 */
  const remote = new Map<string, RemoteObj[]>();
  for (const o of await bucket.list(keyRoot)) {
    if (!o.key.startsWith(keyRoot)) continue;
    const rest = o.key.slice(keyRoot.length);
    const slash = rest.indexOf('/');
    if (slash <= 0) continue;
    const name = rest.slice(0, slash);
    if (!validSkillName(name) || !skillSyncableRel(rest.slice(slash + 1))) continue;
    if (!remote.has(name)) remote.set(name, []);
    remote.get(name)!.push(o);
  }
  const tombs = new Map<string, SkillTombstone>();
  const tombRoot = `${keyRoot}${SKILL_TOMBSTONES_DIR}/`;
  for (const o of await bucket.list(tombRoot)) {
    const m = /^([^/]+)\.json$/.exec(o.key.slice(tombRoot.length));
    if (!m || !validSkillName(m[1])) continue;
    const t = parseTombstone(await bucket.get(o.key), m[1]);
    if (t) tombs.set(m[1], t);
  }


  /*
    ③ 本机的删除：界面删的（删除文件里有）+ 用户直接删的目录（上次同步过、现在目录没了，删除时间按发现的这一刻）。
    **最后一次修改生效**（`decideLocalDeletion`）：桶里这个 skill 最新的修改晚于本机删除 → 别的电脑后来又改过，
    保留桶里那份、拉回本机，不写删除记录；否则写 / 更新删除记录（条件写），再把桶里那份移进云端回收站。
  */
  const resolvedDeletes: string[] = [];
  const at0 = { ...deletions };
  for (const [name, at] of Object.entries(deletions)) {
    if (blocked.has(name)) continue;   // 上一次移动还没收拾完：删除留着下一轮
    try {
      /* 裁决 → 移进回收站；移的时候发现裁决之后桶里又变了（新版本 / 记录被撤或重写）→ 重新裁决 */
      let d: Awaited<ReturnType<typeof decideLocalDeletion>> = { result: 'raced' };
      for (let i = 0; i < TOMBSTONE_WRITE_TRIES; i++) {
        d = await decideLocalDeletion(ctx, name, at);
        if (d.result !== 'deleted') break;
        const mv = await moveRemoteSkillToCloudTrash(ctx, name, d.objs, `skill ${name} 在 ${ctx.machine} 上删掉了`, d.tomb);
        if (mv.result === 'moved') break;
        d = { result: 'raced' };
        if (mv.result === 'unsupported') { d = { result: 'unsupported' }; break; }
        if (mv.result === 'incomplete') { blocked.add(name); break; }   // 撤回没做完：桶里可能缺文件，这一轮别再动它
      }
      if (d.result === 'unsupported') { report.errors.push(unsupportedMsg(name)); continue; }   // 删除留着，下一轮再试
      if (d.result === 'raced') { report.raced.push(name); continue; }
      resolvedDeletes.push(name);
      if (d.result === 'kept-remote') {
        /*
          桶里那份更新：这条删除作废，下面按常规把它拉回本机（本机没有 → 拉）。
          **上次同步留下的 marks 也一起作废**：它们说的是「本机有过这些文件」，留着的话，拉回来之前出错（下载失败 / 只拉了一半）
          再遇上本机目录不在，下一轮会被当成用户又删了一次（时间更晚），反倒把桶里这份新版删掉。
          清掉之后下一轮就是「本机没同步过、桶里有」→ 接着拉；拉了一半的，已一致的文件不动、缺的补上。
          marks 和删除文件都在本轮末尾写盘，先写 marks 再去掉删除记录：中途退出最多是下一轮再裁决一次（结果一样）。
        */
        delete state.marks[name];
        delete state.skills[name];
        delete deletions[name];
        tombs.delete(name);
        remote.set(name, d.objs);
        report.keptRemote.push(name);
        continue;
      }
      tombs.set(name, d.tomb);
      remote.delete(name);
      delete state.marks[name];
      delete state.skills[name];
      report.deletedRemote.push(name);
    } catch (err: any) { report.errors.push(`${name}：${err?.message || err}`); }
  }

  const all = [...new Set([...localNames, ...remote.keys()])].sort();
  for (const name of all) {
    /* 本机删了的（删除记录这一轮写没写进桶都一样）：本机没有就不拉回来 */
    if (name in deletions && !localSet.has(name)) continue;
    if (blocked.has(name)) continue;   // 有一次移动没收拾完（桶里可能缺文件）：不拉、不传、不撤删除记录，下一轮再说
    try {
      const dir = path.join(root, name);
      let tomb = tombs.get(name);
      /* 删除记录之后桶里又有人改过（服务器修改时间晚于删除）：最后一次修改生效 —— 撤掉记录（条件删），照常同步 */
      const remoteNewest = (remote.get(name) || []).reduce((m, o) => Math.max(m, modifiedAt(o)), 0);
      if (tomb && remoteNewest > tomb.deletedAt) {
        const w = await withdrawTombstone(bucket, prefix, name, remoteNewest);
        if (w.result === 'unsupported') { report.errors.push(unsupportedMsg(name)); continue; }
        if (w.result === 'raced') { report.raced.push(name); continue; }
        if (w.result === 'newer') { tomb = w.tomb; tombs.set(name, tomb); }   // 读完之后又有人删了、而且比这些修改都新：删除生效
        else { tombs.delete(name); tomb = undefined; report.keptRemote.push(name); }
      }
      const marks = state.marks[name] || {};
      let scan = localSet.has(name) ? scanSkillDir(dir) : null;
      if (tomb) {
        if (scan) {
          const changed = scan.files.length !== Object.keys(marks).length || scan.files.some((rel) => {
            try { return contentHash(fs.readFileSync(path.join(dir, ...rel.split('/')))) !== marks[rel]?.localHash; } catch { return true; }
          });
          let revive = changed && scan.newestMtime > tomb.deletedAt;
          if (revive) {
            /* 删了之后本机又改过：最后一次修改生效 —— 先（条件）撤掉删除记录，再照常传；读完之后有更新的删除 → 删除生效 */
            const w = await withdrawTombstone(bucket, prefix, name, scan.newestMtime);
            if (w.result === 'unsupported') { report.errors.push(unsupportedMsg(name)); continue; }
            if (w.result === 'raced') { report.raced.push(name); continue; }
            if (w.result === 'newer') { tomb = w.tomb; tombs.set(name, tomb); revive = false; }
          }
          if (revive) {
            tombs.delete(name);
            report.revived.push(name);
          } else {
            guard();
            moveToLocalTrash(home, dir, name, now);
            localSet.delete(name);
            scan = null;
            report.deletedLocal.push(name);
          }
        }
        if (tombs.has(name)) {
          /* 删掉了，桶里却还有（删原件那一步没做完 / 别的电脑在删之前刚传过）：接着移进云端回收站 */
          const mv = await moveRemoteSkillToCloudTrash(ctx, name, remote.get(name) || [], `skill ${name} 已删除（${tomb.by || '另一台电脑'}），收拾桶里剩下的`, tomb);
          if (mv.result === 'unsupported') report.errors.push(unsupportedMsg(name));
          else if (mv.result !== 'moved') report.raced.push(name);   // 列桶之后又变了 / 撤回没做完：下一轮重新裁决
          delete state.marks[name];
          delete state.skills[name];
          continue;
        }
      }
      const remoteObjs = remote.get(name) || [];
      const src = `${keyRoot}${name}/`;
      const reason = sizeProblem(scan, remoteObjs.map((o) => ({ rel: o.key.slice(src.length), size: Number(o.size) || 0 })));
      if (reason) {
        report.tooBig.push({ name, reason });
        state.skills[name] = { ...state.skills[name], tooBig: reason };
        continue;
      }
      const keyOf = (rel: string) => `${src}${rel}`;
      const absOf = (rel: string) => path.join(dir, ...rel.split('/'));
      const r = await syncProfileFiles({
        listRemote: async () => remoteObjs.map((o) => o.key.slice(src.length)),
        get: (rel) => bucket.getWithEtag(keyOf(rel)),
        put: async (rel, body, cond) => {
          /*
            **每个文件**上传前后都看一眼删除记录（列桶之后别的电脑可能刚删了它）：
            · 传之前已经有 → 这个和后面的都不传；
            · 传完才看到（对方在我们检查和上传之间删的）→ 我们刚传的可能把删掉的又建了出来：
              这个 skill 桶里剩下的立刻移进云端回收站，后面的不传。删除那边是先写记录、再列桶、再移，
              所以记录之前落地的由删除那边移走，记录之后落地的由这里移走 —— 哪种都不会留在原位置。
          */
          if (await bucket.get(tombKey(prefix, name))) throw new SkillDeletedMeanwhile();
          const r = await bucket.putIf(keyOf(rel), body, 'application/octet-stream', cond);
          const after = r === 'ok' ? parseTombstone(await bucket.get(tombKey(prefix, name)), name) : null;
          if (after) {
            await moveRemoteSkillToCloudTrash(ctx, name, await listRemoteSkill(bucket, prefix, name), `skill ${name} 已删除，收拾删除时正好在传的文件`, after);
            throw new SkillDeletedMeanwhile();
          }
          return r;
        },
        listLocal: () => scan?.files || [],
        readLocal: (rel) => { try { return fs.readFileSync(absOf(rel)); } catch { return undefined; } },
        writeLocal: (rel, body) => {
          guard();
          const abs = absOf(rel);
          if (fs.existsSync(abs)) {
            const bak = path.join(home, 'trash', `skills-sync-${stampOf(now)}`, name, ...rel.split('/'));
            fs.mkdirSync(path.dirname(bak), { recursive: true });
            fs.copyFileSync(abs, bak);
          }
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          const tmp = `${abs}.kirolex-${process.pid}.tmp`;
          fs.writeFileSync(tmp, body);
          fs.renameSync(tmp, abs);
        },
        writeConflictCopy: (rel, body) => {
          guard();
          const abs = path.join(root, SKILL_CONFLICTS_DIR, stampOf(now), name, ...rel.split('/'));
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, body);
          return abs;
        },
        readMarks: () => marks,
        writeMarks: (m) => { state.marks[name] = m; },
      }, { syncable: skillSyncableRel, maxFile: SKILL_FILE_MAX });
      report.uploaded += r.uploaded.length;
      report.pulled += r.pulled.length;
      for (const c of r.conflicts) report.conflicts.push({ name, rel: c.rel, copy: c.copy });
      if (r.raced.length) report.raced.push(name);
      state.skills[name] = { lastSyncAt: now, ...(r.raced.length ? { raced: true } : null) };
    } catch (err: any) {
      if (err instanceof SkillDeletedMeanwhile) { report.raced.push(name); continue; }
      report.errors.push(`${name}：${err?.message || err}`);
    }
  }

  guard();
  writeJsonAtomic(stateFile, state);
  /* 删除文件只去掉这一轮裁决完的（写进桶里了 / 桶里更新、作废了）：同步途中又删的（时间不一样）留着下一轮 */
  if (resolvedDeletes.length) {
    const cur = readSkillDeletions(delFile);
    for (const n of resolvedDeletes) if (cur[n] === at0[n]) delete cur[n];
    writeJsonAtomic(delFile, cur);
  }
  return report;
}

/** 桶里一个 skill 现在的对象（只要能同步的路径）。 */
async function listRemoteSkill(bucket: SkillSyncCtx['bucket'], prefix: string | undefined, name: string): Promise<RemoteObj[]> {
  const src = `${skillsKeyRoot(prefix)}${name}/`;
  return (await bucket.list(src)).filter((o) => o.key.startsWith(src) && skillSyncableRel(o.key.slice(src.length)));
}

/**
 * 整个 skill 的大小检查（本机和桶里两边一起看）：任一边有单个文件超过 5 MB，或者同步完的文件集合
 * （两边的并集，同一个文件按大的那边算）超过 50 MB → 原因；没问题 → undefined。超了整个 skill 这一轮不传不拉。
 */
export function sizeProblem(local: LocalSkillFiles | null, remote: Array<{ rel: string; size: number }>): string | undefined {
  if (local?.tooBig) return local.tooBig;
  const big = remote.find((o) => o.size > SKILL_FILE_MAX);
  if (big) return `桶里的 ${big.rel} 有 ${mb(big.size)}，超过单文件上限 ${mb(SKILL_FILE_MAX)}`;
  const merged = new Map<string, number>(Object.entries(local?.sizes || {}));
  for (const o of remote) merged.set(o.rel, Math.max(merged.get(o.rel) || 0, o.size));
  const total = [...merged.values()].reduce((a, b) => a + b, 0);
  if (total > SKILL_TOTAL_MAX) {
    const remoteTotal = remote.reduce((a, o) => a + o.size, 0);
    return remoteTotal > SKILL_TOTAL_MAX
      ? `桶里那份一共 ${mb(remoteTotal)}，超过单个 skill 上限 ${mb(SKILL_TOTAL_MAX)}`
      : `本机和桶里合起来一共 ${mb(total)}，超过单个 skill 上限 ${mb(SKILL_TOTAL_MAX)}`;
  }
  return undefined;
}

const unsupportedMsg = (name: string) =>
  `${name}：云存储不支持按版本条件删除（DELETE 带 If-Match），为了不误删别的电脑刚传的新版，这个 skill 的删除 / 撤销删除这一轮没做（文件和删除记录都原样留着）`;

/** 一个对象的服务器修改时间（毫秒，读不出 = 0）。 */
const modifiedAt = (o: { lastModified?: string }): number => Date.parse(o.lastModified || '') || 0;

/** 条件写删除记录被别人抢先改了（又删了一次 / 撤掉了），最多重读重判几次。 */
export const TOMBSTONE_WRITE_TRIES = 4;

/**
 * **本机一条删除怎么落到桶里**（最后一次修改生效）：
 *   · 桶里这个 skill 有文件的服务器修改时间晚于本机删除 → `kept-remote`：不写删除记录（别的电脑删完之后又改过 / 新传的赢）；
 *   · 否则写删除记录：没有 → If-None-Match: * 新建；有但更旧 → If-Match 它的 ETag 改成本机这次的时间；有且不更旧 → 不动它；
 *   · 条件写失败（别的电脑同时写 / 撤掉了记录）→ 从头重新读桶、重新裁决；几次都抢不到 → `raced`，删除留着下一轮。
 * 返回的 `objs` 是裁决时刚列的桶里那份（写完记录之后列的），调用方拿它移进云端回收站 / 拉回本机。
 */
export async function decideLocalDeletion(
  ctx: SkillSyncCtx, name: string, at: number,
): Promise<{ result: 'kept-remote'; objs: RemoteObj[] } | { result: 'deleted'; tomb: SkillTombstone; objs: RemoteObj[] } | { result: 'raced' } | { result: 'unsupported' }> {
  const { bucket, prefix } = ctx;
  const key = tombKey(prefix, name);
  for (let i = 0; i < TOMBSTONE_WRITE_TRIES; i++) {
    const objs = await listRemoteSkill(bucket, prefix, name);
    const latest = objs.reduce((m, o) => Math.max(m, modifiedAt(o)), 0);
    if (latest > at) {
      const w = await withdrawTombstone(bucket, prefix, name, latest);
      if (w.result === 'raced' || w.result === 'unsupported') return { result: w.result === 'unsupported' ? 'unsupported' : 'raced' };
      if (w.result === 'newer') return { result: 'deleted', tomb: w.tomb, objs };
      return { result: 'kept-remote', objs };
    }
    const cur = await bucket.getWithEtag(key);
    const old = cur ? parseTombstone(cur.body, name) : null;
    let tomb: SkillTombstone;
    if (old && old.deletedAt >= at) tomb = old;
    else {
      tomb = { schemaVersion: 1, name, deletedAt: at, by: ctx.machine };
      const w = await bucket.putIf(key, Buffer.from(JSON.stringify(tomb)), 'application/json', cur ? { ifMatch: cur.etag } : { ifNoneMatch: '*' });
      if (w !== 'ok') continue;
    }
    /* 记录写好之后**重新列一遍**：列桶和写记录之间别的电脑传上来的要么更新（重新裁决），要么一起移走 */
    const after = await listRemoteSkill(bucket, prefix, name);
    if (after.some((o) => modifiedAt(o) > at)) {
      /* 写记录的同时有人传了更新的：撤掉我们刚写的这条（只在它还是我们写的那版时），重新裁决 */
      if (tomb.by === ctx.machine && tomb.deletedAt === at) {
        const mine = await bucket.getWithEtag(key);
        if (mine && parseTombstone(mine.body, name)?.deletedAt === at) {
          await bucket.delIf(key, mine.etag);   // 不支持条件删除时记录留着：下面重新裁决会走到 withdrawTombstone → unsupported
        }
      }
      continue;
    }
    return { result: 'deleted', tomb, objs: after };
  }
  return { result: 'raced' };
}

type RemoteObj = { key: string; size?: number; etag?: string; lastModified?: string };

class SkillDeletedMeanwhile extends Error { constructor() { super('别的电脑刚删了它'); } }

/** 一行日志：`[s3] skills …`（logger 会加 `[s3]`）。 */
export function skillReportLine(r: SkillSyncReport): string {
  const parts = [`传了 ${r.uploaded} 个文件`, `拉了 ${r.pulled} 个`, `冲突 ${r.conflicts.length} 个`, `删除 ${r.deletedRemote.length + r.deletedLocal.length} 个`];
  if (r.revived.length) parts.push(`删后又改、重新传 ${r.revived.join('、')}`);
  if (r.tooBig.length) parts.push(`超限没传 ${r.tooBig.map((x) => `${x.name}（${x.reason}）`).join('、')}`);
  if (r.raced.length) parts.push(`这一轮没动 ${r.raced.join('、')}（有一边刚变过）`);
  if (r.errors.length) parts.push(`出错 ${r.errors.join('；')}`);
  return `skills ${parts.join('，')}`;
}
