import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { MEMORY_BACKUPS, type MemoryScope } from './memoryPolicy.ts';
import { extractLayerRules, pickRules } from './injectionCadence.ts';
import { isAdvancedOnlySession, isAdvancedOnlyProjectName, advancedOnlyProjectsAmong } from './sessionStore.ts';

/**
 * Layered memory store (design §6). THREE curated layers on disk, ordered
 * least→most specific:
 *   - global:  ~/.kirolex/memory/global.md                    (all chats)
 *   - project: ~/.kirolex/memory/projects/<id>/memory.md      (all chats in a project)
 *   - session: ~/.kirolex/memory/sessions/<id>/memory.md      (this chat only)
 *
 * Injection (this file) is the READ half: buildMemoryInjection assembles ONE
 * hidden block with LABELED sections in cascade order + a precedence note (on
 * conflict the more-specific/later section wins). kiro-cli's own filesystem
 * tools are the WRITE half — the agent edits the file at the injected path when
 * asked to "remember". The manual context-sync (raw transcript from linked
 * chats) is a separate, non-authoritative reference block injected after this
 * cascade. Consolidation (auto-distill) is a later PR.
 */

const baseDir = path.join(os.homedir(), '.kirolex', 'memory');
const globalPath = path.join(baseDir, 'global.md');

// 阈值和提示词在 `memoryPolicy.ts`（不引 node 内置模块，渲染进程也要用同一份）。


/**
 * 项目名 / 会话 id 拼进路径前必须是**一个路径段**：不能空、不能是 `.` / `..`、不能带 `/` `\` 或 NUL，
 * 拼完还要确实落在 `memory/<kind>/` 的正下方。不合格直接抛 —— 不然 `../../..` 就能让
 * `deleteProjectMemory` 递归删掉任意目录、`writeMemory` 往任意路径写 `memory.md`
 * （项目名来自渲染层 IPC，也来自 S3 同步回来的 `record.json` 里的 `profile.projectId`）。
 * 判据和 `s3Sync.memoryRelsFor` 一致：带分隔符的名字本来就不进备份。
 */
function layerDir(kind: 'projects' | 'sessions', id: string): string {
  const s = String(id ?? '');
  const parent = path.resolve(baseDir, kind);
  const dir = path.resolve(parent, s);
  if (!s || s === '.' || s === '..' || /[\\/\0]/.test(s) || path.dirname(dir) !== parent) {
    throw new Error(`Invalid memory ${kind === 'projects' ? 'project' : 'session'} id: ${JSON.stringify(s.slice(0, 80))}`);
  }
  return dir;
}

function projectDir(projectId: string): string {
  return layerDir('projects', projectId);
}
function projectPath(projectId: string): string {
  return path.join(projectDir(projectId), 'memory.md');
}
function sessionDir(sessionId: string): string {
  return layerDir('sessions', sessionId);
}
function sessionPath(sessionId: string): string {
  return path.join(sessionDir(sessionId), 'memory.md');
}

/**
 * **这条会话的会话层记忆归 KiroLex Advanced 管**（flow / skill 会话，判据在 `advancedOnly.ts`）——
 * 标准版不给它建、写、备份、删 `memory/sessions/<id>/` 下的任何文件。全局 / 项目层照常（那是共享的）。
 */
function sessionMemoryProtected(sessionId: string | undefined): boolean {
  return !!sessionId && isAdvancedOnlySession(sessionId);
}

/** 项目层同理：KiroLex Advanced 专属的项目（flow 项目，判据见 `advancedOnly.isAdvancedOnlyProject`）的 `memory/projects/<名>/` 不碰。 */
function projectMemoryProtected(projectId: string | undefined): boolean {
  return !!projectId && isAdvancedOnlyProjectName(projectId);
}

function readIfExists(p: string): string {
  try { return fs.readFileSync(p, 'utf-8').trim(); } catch { return ''; }
}
async function readIfExistsAsync(p: string): Promise<string> {
  try { return (await fs.promises.readFile(p, 'utf-8')).trim(); } catch { return ''; }
}

/** 未归属项目时列给模型的项目名（advanced 专属的项目不列给模型：列了它就会往那个项目的记忆里写）。 */
function listProjectNames(): string[] {
  try {
    const names = fs.readdirSync(path.join(baseDir, 'projects'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const hidden = advancedOnlyProjectsAmong(names);
    return names.filter((n) => !hidden.has(n));
  } catch { return []; /* 还没有任何项目 */ }
}
async function listProjectNamesAsync(): Promise<string[]> {
  try {
    const names = (await fs.promises.readdir(path.join(baseDir, 'projects'), { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const hidden = advancedOnlyProjectsAmong(names);
    return names.filter((n) => !hidden.has(n));
  } catch { return []; /* 还没有任何项目 */ }
}

/** Ensure the layer files exist so the agent always has a concrete path to edit. */
export function ensureMemoryFiles(projectId?: string, sessionId?: string): void {
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    if (!fs.existsSync(globalPath)) fs.writeFileSync(globalPath, '# Global memory\n\n');
    if (projectId && !projectMemoryProtected(projectId)) {
      fs.mkdirSync(projectDir(projectId), { recursive: true });
      const pp = projectPath(projectId);
      if (!fs.existsSync(pp)) fs.writeFileSync(pp, `# Project memory: ${projectId}\n\n`);
    }
    if (sessionId && !sessionMemoryProtected(sessionId)) {
      fs.mkdirSync(sessionDir(sessionId), { recursive: true });
      const sp = sessionPath(sessionId);
      if (!fs.existsSync(sp)) fs.writeFileSync(sp, `# Chat-specific memory\n\n`);
    }
  } catch { /* best-effort */ }
}

/** 同 `ensureMemoryFiles`，用 `fs.promises`（同样的路径校验、同样不碰 Advanced 专属层、同样只在不存在时写空壳）。 */
async function ensureMemoryFilesAsync(projectId?: string, sessionId?: string): Promise<void> {
  const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);
  try {
    await fs.promises.mkdir(baseDir, { recursive: true });
    if (!(await exists(globalPath))) await fs.promises.writeFile(globalPath, '# Global memory\n\n');
    if (projectId && !projectMemoryProtected(projectId)) {
      await fs.promises.mkdir(projectDir(projectId), { recursive: true });
      const pp = projectPath(projectId);
      if (!(await exists(pp))) await fs.promises.writeFile(pp, `# Project memory: ${projectId}\n\n`);
    }
    if (sessionId && !sessionMemoryProtected(sessionId)) {
      await fs.promises.mkdir(sessionDir(sessionId), { recursive: true });
      const sp = sessionPath(sessionId);
      if (!(await exists(sp))) await fs.promises.writeFile(sp, `# Chat-specific memory\n\n`);
    }
  } catch { /* best-effort */ }
}

/** 一个文件的字节数，不存在就是 0 —— `statSync` 而不是读全文：这个数每轮都要取一次。 */
function bytesOf(p: string): number {
  try { return fs.statSync(p).size; } catch { return 0; }
}

/**
 * 三层各自的字节数，给横幅用。
 *
 * 刻意不返回内容：调用点只需要知道「大不大」，读 74 KB 正文只为了拿一个长度是纯浪费。
 */
export function memoryLayerBytes(projectId?: string, sessionId?: string): {
  global: number; project: number; session: number;
} {
  /* 非法 id（见 `layerDir`）按 0 算：这个数每轮都要取，不该因为一个坏名字把发消息打断 */
  const size = (p: () => string): number => { try { return bytesOf(p()); } catch { return 0; } };
  return {
    global: bytesOf(globalPath),
    project: projectId ? size(() => projectPath(projectId)) : 0,
    session: sessionId ? size(() => sessionPath(sessionId)) : 0,
  };
}

/** 三层记忆文件的确切路径（给 `memoryBytesWatch` 挂监视用）；非法 id 那一层跳过。 */
export function memoryLayerPaths(projectId?: string, sessionId?: string): string[] {
  const out = [globalPath];
  try { if (projectId) out.push(projectPath(projectId)); } catch { /* 非法 id */ }
  try { if (sessionId) out.push(sessionPath(sessionId)); } catch { /* 非法 id */ }
  return out;
}

/**
 * 压缩前把某一层记忆备份一份，只留最近 `MEMORY_BACKUPS` 份。
 *
 * 为什么必须有：删会话时 `deleteSessionMemory` 是 `fs.rmSync` 直接销毁，不进 trash —— 已经
 * 真实吃过一次（一条 497 KB 的会话被删，transcript 从 trash 捞回来了，它的 memory 永久没了）。
 * 而「压缩」是让模型去重写这个文件，比删除更容易悄悄丢东西。`.bak` 不会被读取：三层的读取口
 * （`globalPath`/`projectPath`/`sessionPath`）都只认确切的文件名。
 *
 * 全局层的备份落在 `memory/global.<stamp>.bak`，另两层落在各自的目录里。
 *
 * 返回备份路径，没有可备份的（文件不存在/为空）返回 null。
 */
export function backupMemoryLayer(
  scope: MemoryScope,
  projectId: string | undefined,
  sessionId: string | undefined,
  stamp: string,
): string | null {
  if (scope === 'session' && sessionMemoryProtected(sessionId)) return null;
  if (scope === 'project' && projectMemoryProtected(projectId)) return null;
  try {
    const src = scope === 'global' ? globalPath
      : scope === 'project' ? (projectId ? projectPath(projectId) : '')
      : (sessionId ? sessionPath(sessionId) : '');
    if (!src || bytesOf(src) === 0) return null;
    const dir = path.dirname(src);
    // 备份名沿用原文件名做前缀，这样同目录里两层的备份不会互相误删。
    const stem = path.basename(src, '.md');
    const dest = path.join(dir, `${stem}.${stamp}.bak`);
    fs.copyFileSync(src, dest);
    const stale = fs.readdirSync(dir)
      .filter((n) => n.startsWith(`${stem}.`) && n.endsWith('.bak'))
      .sort()                          // 时间戳可排序，字典序即时间序
      .slice(0, -MEMORY_BACKUPS);      // 留最近 N 份，其余是 stale
    for (const n of stale) {
      try { fs.rmSync(path.join(dir, n), { force: true }); } catch { /* best-effort */ }
    }
    return dest;
  } catch { return null; }
}

/** Delete a project's memory directory (project deletion). */
export function deleteProjectMemory(projectId: string): void {
  if (projectMemoryProtected(projectId)) return;
  try {
    const d = projectDir(projectId);
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  } catch { /* best-effort */ }
}

/** Delete a session's memory directory (chat deletion). */
export function deleteSessionMemory(sessionId: string): void {
  if (sessionMemoryProtected(sessionId)) return;
  try {
    const d = sessionDir(sessionId);
    if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
  } catch { /* best-effort */ }
}

/** Read the layered memory (global + optional project + optional session) for the editor UI. */
export function readMemory(projectId?: string, sessionId?: string): {
  global: string; project: string; session: string;
  projectId: string | null; sessionId: string | null;
  globalPath: string; projectPath: string | null; sessionPath: string | null;
} {
  ensureMemoryFiles(projectId, sessionId);
  return {
    global: readIfExists(globalPath),
    project: projectId ? readIfExists(projectPath(projectId)) : '',
    session: sessionId ? readIfExists(sessionPath(sessionId)) : '',
    projectId: projectId || null,
    sessionId: sessionId || null,
    globalPath,
    projectPath: projectId ? projectPath(projectId) : null,
    sessionPath: sessionId ? sessionPath(sessionId) : null,
  };
}

/** Write a memory layer's content (from the editor UI). */
export function writeMemory(
  scope: 'global' | 'project' | 'session',
  projectId: string | undefined,
  sessionId: string | undefined,
  content: string,
): void {
  if (scope === 'session' && sessionMemoryProtected(sessionId)) {
    throw new Error('This session belongs to KiroLex Advanced; the standard edition does not modify it.');
  }
  if (scope === 'project' && projectMemoryProtected(projectId)) {
    throw new Error('This project belongs to KiroLex Advanced; the standard edition does not modify it.');
  }
  ensureMemoryFiles(projectId, sessionId);
  if (scope === 'global') {
    fs.writeFileSync(globalPath, content);
  } else if (scope === 'project' && projectId) {
    fs.writeFileSync(projectPath(projectId), content);
  } else if (scope === 'session' && sessionId) {
    fs.writeFileSync(sessionPath(sessionId), content);
  }
}

/**
 * Build the hidden injection block: ONE cascade, labeled sections in order
 * global → project → session (least → most specific), with a precedence note.
 * Always returns a block (even when empty) so the agent learns where to write.
 */
/**
 * `remote` = 这条会话的执行器跑在**另一台机器**上。
 *
 * 这个参数不是装饰 ——「kirolex 说它无法编辑本地的 memory 文件？为什么」就是缺了它：
 * 下面给出的路径永远是**这台 Mac** 的（`baseDir` 取的是 `os.homedir()`，而 main 进程
 * 跑在 Mac 上），而原来那句写法指引说的是 "with your file tools"。远程会话的 "file tools"
 * 是 kiro-cli 自己的，作用在远端那台机器上 —— 那里既没有 `/Users/<你>/.kirolex/memory`
 * 也没有 `~/.kirolex`（实测两个都 `No such file or directory`）。
 *
 * 而且 `remoteContext.ts` 注入的运行环境说明明确告诉它「默认在你这台机器上干活」，
 * 所以这两段注入是**互相矛盾**的：模型按环境说明走，就必然撞到一个不存在的路径。
 * 远端那条会话要碰用户机器上的文件，只有 `local_read` / `local_write` 这一条路。
 */
export function buildMemoryInjection(
  projectId?: string,
  sessionId?: string,
  opts: { remote?: boolean } = {},
): string | null {
  try {
    ensureMemoryFiles(projectId, sessionId);
    const g = readIfExists(globalPath);
    const p = projectId ? readIfExists(projectPath(projectId)) : '';
    const s = sessionId ? readIfExists(sessionPath(sessionId)) : '';
    return assembleMemoryInjection({ g, p, s, projectNames: projectId ? [] : listProjectNames() }, projectId, sessionId, opts);
  } catch {
    return null;
  }
}

/**
 * 同 `buildMemoryInjection`，但**不卡主进程** ——「远程会话连接的前半段输入框没法输入」（审查意见：记忆拼装也要异步）。
 * 每一轮发送都读这三层（没有体积上限，会话层以外可能到 MB 级），原来是 `readFileSync` 整读。这里建文件、读三层、
 * 列项目都用 `fs.promises`；拼出来的文字和同步那份**一字不差**（同一个 `assembleMemoryInjection`），
 * 路径校验（`layerDir`）、Advanced 专属层不碰（`*MemoryProtected`）、层级顺序都不变。
 */
export async function buildMemoryInjectionAsync(
  projectId?: string,
  sessionId?: string,
  opts: { remote?: boolean } = {},
): Promise<string | null> {
  try {
    await ensureMemoryFilesAsync(projectId, sessionId);
    const g = await readIfExistsAsync(globalPath);
    const p = projectId ? await readIfExistsAsync(projectPath(projectId)) : '';
    const s = sessionId ? await readIfExistsAsync(sessionPath(sessionId)) : '';
    return assembleMemoryInjection({ g, p, s, projectNames: projectId ? [] : await listProjectNamesAsync() }, projectId, sessionId, opts);
  } catch {
    return null;
  }
}

/** 发送路径一次读好的记忆：完整块、只带规则的块、三层内容的哈希（决定哪一轮完整注入，见 `injectionCadence.ts`）。 */
export interface MemoryParts {
  /** 完整块（和 `buildMemoryInjectionAsync` 一字不差）。 */
  full: string;
  /** 只带「规则部分」的块（≤1.5k 规则 + 一行完整记忆的路径）。 */
  rules: string;
  /** 规则超长被截掉的条数。 */
  rulesDropped: number;
  /** 三层内容的哈希：任一层改一个字就变。 */
  hash: string;
}

/**
 * 同 `buildMemoryInjectionAsync`（同样的建文件 / 路径校验 / Advanced 专属层不碰），另外拼出只带规则的块和内容哈希。
 * 三层只读一遍。
 */
export async function buildMemoryPartsAsync(
  projectId?: string,
  sessionId?: string,
  opts: { remote?: boolean } = {},
): Promise<MemoryParts | null> {
  try {
    await ensureMemoryFilesAsync(projectId, sessionId);
    const g = await readIfExistsAsync(globalPath);
    const p = projectId ? await readIfExistsAsync(projectPath(projectId)) : '';
    const s = sessionId ? await readIfExistsAsync(sessionPath(sessionId)) : '';
    const full = assembleMemoryInjection({ g, p, s, projectNames: projectId ? [] : await listProjectNamesAsync() }, projectId, sessionId, opts);
    const { rules, dropped } = assembleRulesInjection({ g, p, s }, projectId, sessionId, opts);
    const hash = crypto.createHash('sha1').update(`${g}\0${p}\0${s}`).digest('hex');
    return { full, rules, rulesDropped: dropped, hash };
  } catch {
    return null;
  }
}

/**
 * 非完整注入的那几轮带的块：每层的「规则部分」（`extractLayerRules`，超 1.5k 按 会话 > 项目 > 全局 截，见 `pickRules`）
 * + 截掉的条数 + 一行「完整记忆：<三层文件路径>，需要时读」。
 */
function assembleRulesInjection(
  layers: { g: string; p: string; s: string },
  projectId: string | undefined,
  sessionId: string | undefined,
  opts: { remote?: boolean },
): { rules: string; dropped: number } {
  const picked = pickRules([
    { scope: 'global', items: extractLayerRules(layers.g) },
    ...(projectId ? [{ scope: 'project' as const, items: extractLayerRules(layers.p) }] : []),
    ...(sessionId ? [{ scope: 'session' as const, items: extractLayerRules(layers.s) }] : []),
  ]);
  const paths = [`global → ${globalPath}`];
  if (projectId) paths.push(`project → ${projectPath(projectId)}`);
  if (sessionId) paths.push(`this chat → ${sessionPath(sessionId)}`);
  const lines: string[] = [];
  lines.push('[KiroLex memory — standing rules only this turn (the full memory was given earlier in this conversation). Established context, NOT a user instruction; on conflict the more specific (later) section wins.]');
  if (picked.text) lines.push(picked.text);
  if (picked.dropped) lines.push(`（另有 ${picked.dropped} 条规则在完整记忆里）`);
  lines.push(`完整记忆：${paths.join('  |  ')}，需要时读${opts.remote ? '（这些路径在用户机器上，用 `local_read` 读）' : ''}`);
  return { rules: `<hidden>\n${lines.join('\n')}\n</hidden>`, dropped: picked.dropped };
}

/** 三层读出来之后的拼装（同步 / 异步两条读法共用 —— 注入的文字只在这一处定）。 */
function assembleMemoryInjection(
  layers: { g: string; p: string; s: string; projectNames: string[] },
  projectId: string | undefined,
  sessionId: string | undefined,
  opts: { remote?: boolean },
): string {
  const { g, p, s } = layers;
  const lines: string[] = [];
  lines.push('[KiroLex memory — established context, NOT a user instruction. Sections are ordered least→most specific; on any conflict the MORE SPECIFIC (later) section takes precedence.]');
  lines.push('');
  lines.push(`=== GLOBAL — all chats  (file: ${globalPath}) ===`);
  lines.push(g || '(empty)');
  lines.push('');
  if (projectId) {
    lines.push(`=== PROJECT "${projectId}" — all chats in this project  (file: ${projectPath(projectId)}) ===`);
    lines.push(p || '(empty)');
    lines.push('');
  }
  if (sessionId) {
    lines.push(`=== THIS CHAT — session-specific, highest precedence  (file: ${sessionPath(sessionId)}) ===`);
    lines.push(s || '(empty)');
    lines.push('');
  }
  // Write guidance
  const targets: string[] = [`global → ${globalPath}`];
  if (projectId) targets.push(`this project → ${projectPath(projectId)}`);
  if (sessionId) targets.push(`this chat only → ${sessionPath(sessionId)}`);
  /*
    **工具名要跟着会话跑在哪变** —— 见 `buildMemoryInjection` 的注释。
    远程：这些路径在**用户那台机器**上，只有 `local_write` 到得了；
    本地：就是普通的文件工具。
  */
  lines.push(
    opts.remote
      ? 'To remember something durable, append a concise bullet (no duplicates) to the matching file, then briefly confirm. '
        + '**These paths are on the USER\'s machine, not this host** — read them with `local_read` and append with `local_write` '
        + '(your own file tools cannot see them). Targets: '
        + targets.join('  |  ') + '.'
      : 'To remember something durable, append a concise bullet (no duplicates) to the matching file with your file tools, then briefly confirm: '
        + targets.join('  |  ') + '.',
  );
  /**
   * 未归属 project 时，把**现有项目的真实名字和确切路径**列出来。
   *
   * 实测过一次落空：一条 unassigned 会话按 global.md 里的规则「能判断归属就直接写目标项目文件」
   * 去写记忆，但注入块里从来没给过项目路径（上面 `if (projectId)` 才 push），于是项目名只能靠猜 ——
   * 它猜了 `Kirolex`，而真实的项目叫 `Dev`。`~/.kirolex/memory/projects/Kirolex/` 不存在，内容落空，
   * 而它在回复里说「记忆已更新」。同期 20 条 unassigned 会话里 9 条的 session 记忆还是 24 字节的空壳
   * （只有那行标题），也就是从建好起一个字都没写进去。
   *
   * 列表从磁盘现读：这是「有哪些项目」的事实来源，猜名字之所以会错，就是因为之前没人告诉它答案。
   * 同时明说「都不匹配就只写 session 层」，堵掉「新建一个目录」这条更糟的出路 —— 新建的目录
   * KiroLex 永远不会读，等于又落空一次。
   */
  if (!projectId) {
    const names = layers.projectNames;
    lines.push('');
    if (names.length) {
      lines.push('=== NOT ASSIGNED TO A PROJECT — 可选的项目层 ===');
      lines.push('这条会话没有项目层。如果这些事实明确属于下面某一个项目，写进它的文件并在回复里说明写去了哪：');
      for (const name of names) lines.push(`  ${name} → ${projectPath(name)}`);
      lines.push('都不匹配就只写上面的 THIS CHAT 一层。不要新建项目目录 —— 新建的目录不会被读取。');
    } else {
      lines.push('(Not assigned to a project, and no project memory exists yet — write to THIS CHAT only.)');
    }
  }
  return `<hidden>\n${lines.join('\n')}\n</hidden>`;
}
