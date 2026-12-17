/**
 * **编程环境不放会话 files/** ——「.venv 和任何编程环境相关的东西都不要放在会话的 files 目录里」（2026-12-17）。
 *
 * 实测本机 `~/.kirolex/sessions` 3.2 GB，其中 files/ 占 3.29 GB，KiroLex 自己的记录只有 ~52 MB：
 * 大头是模型在 files/ 里建的 `.venv`、`node_modules`、`site-packages`、安装包（AWSCLIV2.pkg 60 MB）、构建产物。
 * 它们会被备份到 S3、跟着会话恢复 / 迁移，还拖慢扫描。
 *
 * 两层：
 *   · 每轮注入一条硬规则（`envRuleText`），让模型把这些放进 KiroLex 给的环境目录
 *     `~/.kirolex/envs/<会话id>/`（远程会话：远端缓存目录下的 `envs/<会话id>`，`remoteEnvsDir`）；
 *   · 兜底：files/ 里已经有的，`s3Sync.walkSessionFiles` 不列（= 不备份、不算移到云端的完整性），
 *     会话里给一条提示，用户点了「移到环境目录」才搬（`moveEnvEntries`）。
 *
 * **不删用户文件**：这里没有任何删除；搬 = rename（跨盘时拷完再删源，仍是搬）。
 * 环境目录不在 S3 白名单里，不进备份、不跨电脑；会话删除时由 index.ts 一起移进回收站（`envTrashDirFor`）。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 按名字就算环境的目录（小写比较 —— Windows / macOS 默认文件系统不分大小写）。 */
const ENV_DIR_NAMES = new Set([
  '.venv', 'venv', 'env', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox',
  'site-packages', 'cdk.out', '.next', '.turbo', '.gradle',
]);
/** 只在工程目录（`isProjectDir`）里才算的构建产物目录 —— 别处的 `dist/` / `build/` 可能就是交付物。 */
const PROJECT_OUTPUT_DIRS = new Set(['target', 'build', 'dist']);
/** 认工程目录的标志文件。需求点名的是 package.json / pyproject；`target/` 是 Rust / Maven 的，顺带认它们的清单。 */
const PROJECT_MARKERS = ['package.json', 'pyproject.toml', 'setup.py', 'Cargo.toml', 'pom.xml', 'build.gradle', 'build.gradle.kts'];
/** 安装包。 */
const INSTALLER_EXT = /\.(pkg|dmg|msi|exe)$/i;

export function isEnvDirName(name: string, inProject: boolean): boolean {
  const n = String(name || '').toLowerCase();
  return ENV_DIR_NAMES.has(n) || (inProject && PROJECT_OUTPUT_DIRS.has(n));
}

export function isInstallerName(name: string): boolean {
  return INSTALLER_EXT.test(String(name || ''));
}

/** 这个目录是不是一个工程（直接含 package.json / pyproject.toml 之类）。读不了 = 不是。 */
export function isProjectDir(abs: string): boolean {
  let kids: string[];
  try { kids = fs.readdirSync(abs); } catch { return false; }
  const lower = new Set(kids.map((k) => k.toLowerCase()));
  return PROJECT_MARKERS.some((m) => lower.has(m.toLowerCase()));
}

/** 目录项 `name`（在 `parentAbs` 下）是不是环境条目。`inProject` 不给就现查 `parentAbs`。 */
export function isEnvEntry(parentAbs: string, name: string, isDir: boolean, inProject?: boolean): boolean {
  if (!isDir) return isInstallerName(name);
  const lower = String(name || '').toLowerCase();
  if (ENV_DIR_NAMES.has(lower)) return true;
  if (!PROJECT_OUTPUT_DIRS.has(lower)) return false;
  return inProject ?? isProjectDir(parentAbs);
}

/**
 * 一条相对路径（`/` 和 `\` 都认）是否落在环境条目里：任一层目录名命中，或者文件名是安装包。
 * `target / build / dist` 要问 `isProject(上一层的相对路径)`，不给就当不在工程里。
 */
export function isEnvPath(rel: string, isProject?: (dirRel: string) => boolean): boolean {
  const parts = String(rel || '').split(/[\\/]+/).filter((x) => x && x !== '.');
  if (!parts.length) return false;
  if (isInstallerName(parts[parts.length - 1])) return true;
  for (let i = 0; i < parts.length - 1; i++) {
    const inProject = PROJECT_OUTPUT_DIRS.has(parts[i].toLowerCase()) && !!isProject && isProject(parts.slice(0, i).join('/'));
    if (isEnvDirName(parts[i], inProject)) return true;
  }
  return false;
}

export interface EnvEntry {
  /** 相对 files/ 的路径（本机分隔符）。 */
  rel: string;
  kind: 'dir' | 'file';
  bytes: number;
  files: number;
}

/** 一棵目录有多大（不跟符号链接；venv 里的 python 是链接）。数到 `cap` 个文件就停，避免扫一个巨型 node_modules 扫到天荒地老。 */
async function sizeOfTree(abs: string, cap: number): Promise<{ bytes: number; files: number }> {
  let bytes = 0;
  let files = 0;
  const stack = [abs];
  while (stack.length && files < cap) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      try { bytes += (await fs.promises.lstat(p)).size; files += 1; } catch { /* 刚被删 */ }
    }
  }
  return { bytes, files };
}

/**
 * 列出 files/ 里的环境条目和大小（提示用）。找到环境目录就不再往里走；别的以点开头的目录（`.git` 等）不进。
 * `files/` 不存在 → 空。
 */
export async function scanEnvFiles(filesDir: string, opts: { maxFilesPerEntry?: number } = {}): Promise<{ entries: EnvEntry[]; bytes: number; files: number }> {
  const cap = opts.maxFilesPerEntry ?? 500_000;
  const entries: EnvEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    const abs = rel ? path.join(filesDir, rel) : filesDir;
    let ents: fs.Dirent[];
    try { ents = await fs.promises.readdir(abs, { withFileTypes: true }); } catch { return; }
    const inProject = ents.some((e) => e.isFile() && PROJECT_MARKERS.some((m) => m.toLowerCase() === e.name.toLowerCase()));
    for (const e of ents) {
      const childRel = rel ? path.join(rel, e.name) : e.name;
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      if (isEnvEntry(abs, e.name, isDir, inProject)) {
        if (isDir) entries.push({ rel: childRel, kind: 'dir', ...(await sizeOfTree(path.join(abs, e.name), cap)) });
        else {
          try { entries.push({ rel: childRel, kind: 'file', bytes: (await fs.promises.stat(path.join(abs, e.name))).size, files: 1 }); } catch { /* 刚被删 */ }
        }
        continue;
      }
      if (isDir && !e.name.startsWith('.')) await walk(childRel);
    }
  };
  await walk('');
  return {
    entries,
    bytes: entries.reduce((s, e) => s + e.bytes, 0),
    files: entries.reduce((s, e) => s + e.files, 0),
  };
}

/** 目标已被占：`name-2`、`name-3`…（文件保留扩展名）—— 绝不覆盖环境目录里已有的东西。 */
function freeTarget(target: string, isDir: boolean): string {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = isDir ? '' : path.extname(target);
  const stem = path.basename(target, ext);
  for (let i = 2; ; i++) {
    const cand = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(cand)) return cand;
  }
}

/**
 * 用户点了「移到环境目录」：把 files/ 下的这些环境条目搬到 `envDir` 下同样的相对位置，原位置不留东西
 * （不做符号链接 —— Windows 上要权限）。每一条都在这里重新核对：必须在 files/ 里、而且确实是环境条目 ——
 * 渲染层给的路径不直接信。跨盘（EXDEV）拷完再删源；拷失败就把拷了一半的目标清掉、源不动。
 */
export function moveEnvEntries(filesDir: string, envDir: string, rels: string[]): { moved: Array<{ from: string; to: string }>; failed: Array<{ rel: string; error: string }> } {
  const moved: Array<{ from: string; to: string }> = [];
  const failed: Array<{ rel: string; error: string }> = [];
  const root = path.resolve(filesDir);
  for (const rel of rels) {
    try {
      if (!rel || path.isAbsolute(rel)) throw new Error('not a relative path');
      const src = path.resolve(root, rel);
      const back = path.relative(root, src);
      if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error('outside files/');
      const st = fs.lstatSync(src);
      if (!st.isDirectory() && !st.isFile()) throw new Error('not a file or directory');
      if (!isEnvEntry(path.dirname(src), path.basename(src), st.isDirectory())) throw new Error('not an environment entry');
      const target = freeTarget(path.join(envDir, back), st.isDirectory());
      fs.mkdirSync(path.dirname(target), { recursive: true });
      try {
        fs.renameSync(src, target);
      } catch (err: any) {
        if (err?.code !== 'EXDEV') throw err;
        try { fs.cpSync(src, target, { recursive: true, verbatimSymlinks: true }); } catch (cpErr) {
          try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 尽力 */ }
          throw cpErr;
        }
        fs.rmSync(src, { recursive: true, force: true });
      }
      moved.push({ from: back, to: target });
    } catch (err: any) {
      failed.push({ rel: String(rel), error: err?.code || err?.message || String(err) });
    }
  }
  return { moved, failed };
}

/** 本机环境目录：`<home>/.kirolex/envs/<会话id>`。 */
export function envsDirFor(home: string, sessionId: string): string {
  return path.join(home, '.kirolex', 'envs', sessionId);
}

/** 远端环境目录：远端缓存根（`~/.cache/kirolex`，见 remoteWriteGuard）下的 `envs/<会话id>` —— 写缓存不会被拦。 */
export function remoteEnvsDir(remoteHome: string, sessionId: string): string {
  return path.posix.join(String(remoteHome || '~').replace(/\/+$/, '') || '~', '.cache', 'kirolex', 'envs', sessionId);
}

/**
 * 会话删除时环境目录进回收站的位置：`trash/envs-<时间>/<id>`。和 `offload-<时间>` 一样不带 `__`，
 * 不会被 `deletionsFromTrashNames` 认成删除记录；30 天后随回收站一起清（`pruneSessionTrash` 看顶层的 mtime）。
 */
export function envTrashDirFor(home: string, sessionId: string, now: number): string {
  const iso = new Date(now).toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
  return path.join(home, '.kirolex', 'trash', `envs-${stamp}`, sessionId);
}

/**
 * 每轮注入的那条硬规则（本机会话用；远程会话另有一句，见 remoteContext.ts）。
 * `join` 按环境目录所在机器的路径风格拼示例路径（本机 `path.join`）。
 */
export function envRuleText(envDir: string, filesDir: string, join: (...p: string[]) => string = path.join): string {
  return `[编程环境] 硬规则：虚拟环境、依赖目录（node_modules / site-packages）、包缓存、构建产物、下载的安装包，`
    + `一律放进这条会话的环境目录 \`${envDir}\`，**不要放进 \`${filesDir}\`**（那里只放交付物和源码，会备份到云端、跟着会话迁移）。`
    + `用法：\`python -m venv "${join(envDir, '.venv')}"\`；\`npm install --prefix "${join(envDir, '<工程名>')}"\`；`
    + `包缓存设 \`NPM_CONFIG_CACHE=${join(envDir, 'npm-cache')}\`、\`PIP_CACHE_DIR=${join(envDir, 'pip-cache')}\`；`
    + `\`pip install --target\` / 安装包下载 / 构建输出也指到这个目录下。目录不存在就先建。`;
}

/** 认工程目录的标志文件名（给只有一串相对路径、没有真目录可读的调用方用，例如云上的对象名）。 */
export function isProjectMarkerName(name: string): boolean {
  const n = String(name || '').toLowerCase();
  return PROJECT_MARKERS.some((m) => m.toLowerCase() === n);
}

/**
 * 同步地列出 files/ 里的环境条目（相对 files/）—— 和 `scanEnvFiles` 同一套走法（找到就不往里走、点开头的目录不进），
 * 只是不算大小。移到云端的完整性核对按它排除、移走前按它把环境挪进环境目录（sessionOffload.ts），两处口径一致。
 */
export function listEnvEntries(filesDir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const abs = rel ? path.join(filesDir, rel) : filesDir;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    const inProject = ents.some((e) => e.isFile() && isProjectMarkerName(e.name));
    for (const e of ents) {
      const childRel = rel ? path.join(rel, e.name) : e.name;
      const isDir = e.isDirectory();
      if (!isDir && !e.isFile()) continue;
      if (isEnvEntry(abs, e.name, isDir, inProject)) { out.push(childRel); continue; }
      if (isDir && !e.name.startsWith('.')) walk(childRel);
    }
  };
  walk('');
  return out;
}

/* ------------------------------------------------------------------ 远端环境目录进回收站 */

/**
 * 远程会话的环境目录在远端（`remoteEnvsDir`）。删会话时它也要进回收站 —— 远端的回收站
 * `~/.cache/kirolex/trash/envs-<时间>/<id>`（和本机 `envTrashDirFor` 同一个形状），只 `mv`，不删；
 * 回收站里超过 30 天的 `envs-*` 顺手清掉（和本机回收站同一个期限）。
 * 处理了哪条就回一行 `KIROLEX_ENV_TRASH <id>`（目录本来就不在也算处理完）。
 */
export interface RemoteEnvTrashItem { sshHost: string; sessionId: string; envDir: string; at: number }

const sq = (s: string): string => `'${String(s).replace(/'/g, `'\''`)}'`;

export function remoteEnvTrashScript(items: Array<{ sessionId: string; envDir: string }>, now: number): string {
  const iso = new Date(now).toISOString();
  const stamp = `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}`;
  const lines: string[] = [];
  const trashRoots = new Set<string>();
  for (const it of items) {
    /* envs/<id> 的上两层就是缓存根（…/.cache/kirolex）；回收站放在它下面 */
    const root = path.posix.dirname(path.posix.dirname(it.envDir));
    const trashRoot = path.posix.join(root, 'trash');
    trashRoots.add(trashRoot);
    const grave = path.posix.join(trashRoot, `envs-${stamp}`);
    lines.push(`if [ -d ${sq(it.envDir)} ]; then mkdir -p ${sq(grave)} && mv ${sq(it.envDir)} ${sq(path.posix.join(grave, it.sessionId))} && echo ${sq(`KIROLEX_ENV_TRASH ${it.sessionId}`)}; else echo ${sq(`KIROLEX_ENV_TRASH ${it.sessionId}`)}; fi`);
  }
  for (const t of trashRoots) lines.push(`[ -d ${sq(t)} ] && find ${sq(t)} -mindepth 1 -maxdepth 1 -type d -name 'envs-*' -mtime +30 -exec rm -rf {} + 2>/dev/null; true`);
  return lines.join('\n');
}

export function parseRemoteEnvTrash(out: string): string[] {
  const ids: string[] = [];
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^KIROLEX_ENV_TRASH ([A-Za-z0-9_-]{1,120})\s*$/.exec(line.trim());
    if (m) ids.push(m[1]);
  }
  return ids;
}

/** 待处理清单（`~/.kirolex/remote-env-trash-pending.json`）：连不上的那几条留在这里，下次连上再挪。读不了 = 空。 */
export function readRemoteEnvTrashPending(file: string): RemoteEnvTrashItem[] {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return Array.isArray(v) ? v.filter((x) => x && typeof x.sshHost === 'string' && typeof x.sessionId === 'string' && typeof x.envDir === 'string') : [];
  } catch { return []; }
}

function writePending(file: string, items: RemoteEnvTrashItem[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(items, null, 2));
  fs.renameSync(tmp, file);
}

export function queueRemoteEnvTrash(file: string, item: RemoteEnvTrashItem): void {
  const cur = readRemoteEnvTrashPending(file);
  if (cur.some((p) => p.sshHost === item.sshHost && p.sessionId === item.sessionId)) return;
  writePending(file, [...cur, item]);
}

/**
 * 把这台机器上待处理的那几条挪进远端回收站。`run` 在远端跑脚本（index.ts 给 ssh）；
 * 抛错 = 连不上 / 没跑成 → 清单原样留着（不删任何东西），返回错误说明。只划掉远端确认处理过的。
 */
export async function flushRemoteEnvTrash(file: string, sshHost: string, run: (script: string) => Promise<string>, now: number): Promise<{ done: string[]; error?: string }> {
  const mine = readRemoteEnvTrashPending(file).filter((p) => p.sshHost === sshHost);
  if (!mine.length) return { done: [] };
  let out: string;
  try { out = await run(remoteEnvTrashScript(mine, now)); } catch (err: any) {
    return { done: [], error: String(err?.message || err) };
  }
  const done = new Set(parseRemoteEnvTrash(out));
  /* 重新读一遍再划：等 ssh 的这段时间里可能又登记了别的 */
  writePending(file, readRemoteEnvTrashPending(file).filter((p) => !(p.sshHost === sshHost && done.has(p.sessionId))));
  return { done: [...done] };
}

/**
 * 「移到环境目录」只搬**提示里显示的那几条**（渲染层传来的 `view.rels`，被「忽略」过的不在里面）：
 * 渲染层的路径不直接信 —— 和现在实际扫到的环境条目取交集（同一份 `listEnvEntries` 口径），别的一概不动。
 * 分隔符两种都认（比对时统一成 `/`），返回本机分隔符的相对路径。
 */
export function pickMoveRels(requested: unknown, current: string[]): string[] {
  if (!Array.isArray(requested)) return [];
  const norm = (r: string) => r.split(/[\\/]+/).filter(Boolean).join('/');
  const want = new Set(requested.filter((r): r is string => typeof r === 'string').map(norm));
  return current.filter((rel) => want.has(norm(rel)));
}
