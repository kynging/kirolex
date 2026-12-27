/**
 * **右侧预览栏「📦 产出」**：按会话列出模型写过的关键产出文件（方案、报告、文档、图片…）——
 * 「老打印很累」（2026-12-17）：交付物原来只能在聊天记录里翻，或者靠模型每轮重复打印路径。
 *
 * 收录：这条会话里模型用写文件工具写过的本机文件（本机会话的 Write / Edit / fs_write / apply_patch 等，
 * 远程会话经 `local_write` 写回本机的），从工具调用记录里取，落盘到会话目录的 `outputs.json`
 * （换后端 / 重启 / 跨电脑同步后还在；同步时 files/ 里的按本机 files 目录换算，找不到的标「本机没有」）。
 * KiroLex 自己的目录（记忆、环境目录、别的会话）不收。
 *
 * 显示哪些（前面的优先）：用户右键标的 > 模型 `outputs_mark` 标的 > 默认规则（`defaultKeyOutput`）。
 * 不显示的也留着记录（列表底部「另有 N 个文件未显示」）。只记、只列 —— **从不删除或移动文件**。
 *
 * 纯逻辑 + 只读写 outputs.json 一个文件（目录作为参数传入），不 import electron；测试 `tests/sessionOutputs.test.ts`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { isEnvPath } from './envFiles.ts';

export const OUTPUTS_FILE = 'outputs.json';

/**
 * 一次标记：关键 / 不显示，什么时候标的；模型标的可以带一句说明。
 * `cleared`：用户「取消我的标记」—— 记成一条带时间的取消（不是删掉字段），合并时按时间和别的副本里的旧标记比，旧标记不会复活。
 */
export interface OutputMark { key: boolean; at: number; note?: string; cleared?: true }

export interface OutputEntry {
  /** 写的时候的绝对路径（写它的那台电脑上的） */
  path: string;
  /** 在会话 files/ 里时：相对 files/ 的路径（`/` 分隔）—— 换电脑按本机 files 目录换算 */
  rel?: string;
  /** 最后一次是哪台电脑写的（设备 ID）—— 文件不在时分「本机没有」和「已删除」 */
  device?: string;
  firstAt: number;
  lastAt: number;
  /** 改过几次（按工具调用数，同一次调用的多条更新只算一次） */
  writes: number;
  /** 最近几次调用的 id（去重用） */
  calls?: string[];
  /** 模型 `outputs_mark` 的标记 */
  model?: OutputMark;
  /** 用户右键的标记（永远优先） */
  user?: OutputMark;
  /**
   * 「清空已删除」的墓碑：什么时候从列表里移除的。**比最后一次写入（`lastAt`）新就不显示**；之后同一路径又写出来（`lastAt` 更新）照常回来。
   * 合并时取两边较新的（`mergeOutputs`），别的电脑上的旧副本不会把它复活；超过 `DISMISS_KEEP_MS` 的连条目一起真删掉（`purgeDismissed`）。
   */
  dismissedAt?: number;
}

export interface OutputsDoc {
  v: 1;
  /** 已经从 transcript 的工具调用记录回填过（功能上线前的老会话只回填一次） */
  scanned?: boolean;
  entries: OutputEntry[];
}

export interface OutputsCtx {
  /** 这台电脑上这条会话的 files/ */
  filesDir: string;
  /** `~/.kirolex` —— 里面除了这条会话的 files/ 都是 KiroLex 自己的东西，不收 */
  kirolexHome?: string;
  /** 会话另选的本机工作目录（record.localDir，和 files/ 不同时才给）—— 这里面的文件也算会话自己的 */
  workDir?: string;
}

const MAX_CALL_IDS = 20;
const MAX_NOTE = 200;

export function emptyOutputs(): OutputsDoc {
  return { v: 1, entries: [] };
}

// ---------------------------------------------------------------- 路径

const isWinish = (p: string): boolean => /^[A-Za-z]:/.test(p) || /^[\\/]{2}/.test(p);
function normPath(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+/g, (m, i) => (i === 0 && m.length >= 2 ? '//' : '/')).replace(/\/\.(?=\/|$)/g, '').replace(/\/+$/, '');
}
function cmpForm(p: string, ci: boolean): string {
  return ci ? p.toLowerCase() : p;
}
function within(abs: string, dir: string): string | null {
  if (!abs || !dir) return null;
  const a = normPath(abs), d = normPath(dir);
  const ci = isWinish(a) || isWinish(d);
  const ac = cmpForm(a, ci), dc = cmpForm(d, ci);
  if (ac === dc) return '';
  return ac.startsWith(`${dc}/`) ? a.slice(d.length + 1) : null;
}

/** 在这条会话的 files/ 里 → 相对路径（`/` 分隔，大小写按原样）；不在 → null。Windows 路径比较时不分大小写。 */
export function relInFiles(abs: string, filesDir: string): string | null {
  const rel = within(abs, filesDir);
  return rel ? rel : null;
}

/**
 * 规范化一个路径再比：先按字面消掉 `..` / `.`（path.resolve），再把**最近一个存在的上级**换成真实路径（跟着符号链接走），
 * 剩下还不存在的那几段原样接回去 —— 已经删掉的文件也能比，`files/../x`、指到别处的符号链接都绕不过去。
 */
export function canonPath(p: string): string {
  const abs = path.resolve(String(p || ''));
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * **会话自己的路径**：这台电脑上这条会话的 files/，以及会话另选的本机工作目录（`workDir`）里的文件 ——「以后确保只有在会话自己路径下的
 * 东西才算生成物」（2026-12-27）。复制到 ~/Downloads、~/Desktop、/tmp、~/work、别的会话目录、远程机器路径的一律不算。
 * 两边都先 `canonPath` 再用 `within` 比（Windows 不分大小写）；目录本身不算（得是里面的文件）。
 */
export function inSessionPath(abs: string, ctx: OutputsCtx): boolean {
  if (!abs) return false;
  const a = canonPath(abs);
  for (const dir of [ctx.filesDir, ctx.workDir]) {
    if (!dir) continue;
    const rel = within(a, canonPath(dir));
    if (rel) return true;
  }
  return false;
}

/** 会话路径以外的条目整条去掉（加载时 / 合并时；只改记录，不碰文件）。没有就回原对象 */
export function pruneOutsideSession(doc: OutputsDoc, ctx: OutputsCtx): OutputsDoc {
  const entries = doc.entries.filter((e) => inSessionPath(resolveOutputPath(e, ctx.filesDir), ctx));
  return entries.length === doc.entries.length ? doc : { ...doc, entries };
}

/** KiroLex 自己的目录（`~/.kirolex` 里、这条会话 files/ 以外）：记忆、环境目录、别的会话…… */
function isInternal(abs: string, ctx: OutputsCtx): boolean {
  if (!ctx.kirolexHome) return false;
  return within(abs, ctx.kirolexHome) !== null && relInFiles(abs, ctx.filesDir) === null;
}

/** 条目在这台电脑上的路径：files/ 里的按本机 files 目录换算，别的原样 */
export function resolveOutputPath(e: OutputEntry, filesDir: string): string {
  return e.rel ? path.join(filesDir, ...e.rel.split('/')) : e.path;
}

function keyOf(abs: string, rel: string | null): string {
  if (rel) return `f:${rel}`;
  const n = normPath(abs);
  return `a:${cmpForm(n, isWinish(n))}`;
}
/** 列表一行的键（右键标记时用它找回条目） */
export function entryKey(e: OutputEntry): string {
  return keyOf(e.path, e.rel || null);
}

// ---------------------------------------------------------------- 默认规则

/** 文档类 + 图片 —— 默认算关键 */
const KEY_EXTS = new Set(['.md', '.markdown', '.docx', '.doc', '.pptx', '.ppt', '.xlsx', '.xls', '.pdf', '.html', '.htm', '.csv',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp']);

/**
 * 默认规则：文档类（.md .docx .pptx .xlsx .pdf .html .csv）和图片算关键；
 * 其余（脚本 / 配置 / 状态文件 .sh .js .mjs .py .command .json .yml .log …、没扩展名的）、`.bak-*`、`.tmp`、
 * 隐藏文件、点开头目录里的、环境目录 envs/、缓存目录、依赖目录（envFiles.ts 的名字表）里的一律不算。
 */
export function defaultKeyOutput(abs: string, ctx: OutputsCtx): boolean {
  if (isInternal(abs, ctx)) return false;
  const rel = relInFiles(abs, ctx.filesDir);
  const segs = (rel ?? normPath(abs)).split('/').filter((s) => s && !/^[A-Za-z]:$/.test(s));
  const name = segs[segs.length - 1] || '';
  const lower = name.toLowerCase();
  if (!name || name.startsWith('.') || name.startsWith('~$')) return false;
  if (/\.bak(-|$)/.test(lower) || /\.tmp$/.test(lower)) return false;
  const dirs = segs.slice(0, -1);
  if (dirs.some((d) => d.startsWith('.') || d.toLowerCase() === 'envs' || /cache/i.test(d))) return false;
  if (isEnvPath(segs.join('/'))) return false;
  return KEY_EXTS.has(path.extname(lower));
}

/** 这一条显示不显示、按谁说的：用户 > 模型 > 默认规则 */
export function shownBy(e: OutputEntry, ctx: OutputsCtx): { shown: boolean; by: 'user' | 'model' | 'default' } {
  const user = live(e.user), model = live(e.model);
  if (user) return { shown: user.key, by: 'user' };
  if (model) return { shown: model.key, by: 'model' };
  return { shown: defaultKeyOutput(resolveOutputPath(e, ctx.filesDir), ctx), by: 'default' };
}

// ---------------------------------------------------------------- 记录 / 标记

function findIndex(doc: OutputsDoc, key: string): number {
  return doc.entries.findIndex((e) => entryKey(e) === key);
}

/**
 * 记一次写入。同一次调用（`callId`）的多条更新只算一次 —— 重复的原样返回 `doc`（调用方据此不写盘）。
 * KiroLex 自己目录里的不记。
 */
export function recordWrite(doc: OutputsDoc, w: { path: string; at: number; callId?: string; device?: string }, ctx: OutputsCtx): OutputsDoc {
  /* 只记会话自己路径里的写入（files/ 或会话工作目录）；KiroLex 自己的目录也不记 */
  if (!w.path || !inSessionPath(w.path, ctx) || isInternal(w.path, ctx)) return doc;
  const rel = relInFiles(w.path, ctx.filesDir);
  const i = findIndex(doc, keyOf(w.path, rel));
  if (i < 0) {
    const e: OutputEntry = {
      path: w.path, ...(rel ? { rel } : {}), ...(w.device ? { device: w.device } : {}),
      firstAt: w.at, lastAt: w.at, writes: 1, ...(w.callId ? { calls: [w.callId] } : {}),
    };
    return { ...doc, entries: [...doc.entries, e] };
  }
  const cur = doc.entries[i];
  if (w.callId && cur.calls?.includes(w.callId)) return doc;
  const next: OutputEntry = {
    ...cur, path: w.path, writes: cur.writes + 1,
    firstAt: Math.min(cur.firstAt, w.at), lastAt: Math.max(cur.lastAt, w.at),
    ...(w.device ? { device: w.device } : {}),
  };
  if (w.callId) next.calls = [...(cur.calls || []), w.callId].slice(-MAX_CALL_IDS);
  const entries = doc.entries.slice();
  entries[i] = next;
  return { ...doc, entries };
}

function withMark(e: OutputEntry, who: 'model' | 'user', mark: OutputMark | null): OutputEntry {
  const next = { ...e };
  if (!mark) { delete next[who]; return next; }
  const note = mark.note ?? (who === 'model' ? e.model?.note : undefined);
  next[who] = mark.cleared ? { key: false, at: mark.at, cleared: true } : { key: mark.key, at: mark.at, ...(note ? { note } : {}) };
  return next;
}

/** 生效的标记（取消了的不算） */
function live(m?: OutputMark): OutputMark | undefined {
  return m && !m.cleared ? m : undefined;
}

/**
 * 模型 / 用户标记一份文件（`mark.cleared` = 取消这一级的标记，带时间记下来；`null` = 直接去掉，只给内部用）。
 * 还没记过的文件也收进来（模型可能是用命令生成的），写入次数 0，记下是哪台电脑（`device`，别的电脑上没有时标「本机没有」）。
 */
export function markOutput(doc: OutputsDoc, who: 'model' | 'user', abs: string, mark: OutputMark | null, ctx: OutputsCtx, device?: string): OutputsDoc {
  /* 会话路径以外的（复制到 ~/Downloads 的副本等）不建条目、不标 —— 模型那一路在 index.ts 里先报错 */
  if (!inSessionPath(abs, ctx)) return doc;
  const rel = relInFiles(abs, ctx.filesDir);
  const i = findIndex(doc, keyOf(abs, rel));
  if (i < 0) {
    if (!mark) return doc;
    const at = mark.at;
    const e = withMark({ path: abs, ...(rel ? { rel } : {}), ...(device ? { device } : {}), firstAt: at, lastAt: at, writes: 0 }, who, mark);
    return { ...doc, entries: [...doc.entries, e] };
  }
  const entries = doc.entries.slice();
  entries[i] = withMark(entries[i], who, mark);
  return { ...doc, entries };
}

/** 按列表的键标记（右键菜单）—— 只改已有的条目；找不到原样返回 */
export function markOutputKey(doc: OutputsDoc, who: 'model' | 'user', key: string, mark: OutputMark | null): OutputsDoc {
  const i = findIndex(doc, key);
  if (i < 0) return doc;
  const entries = doc.entries.slice();
  entries[i] = withMark(entries[i], who, mark);
  return { ...doc, entries };
}

// ---------------------------------------------------------------- 列表

export interface OutputRow {
  key: string;
  /** 这台电脑上的路径 */
  path: string;
  name: string;
  /** 所在目录（短写：`files/report`、`~/Documents/交付`、`…/a/b`） */
  dir: string;
  /** 最后修改时间：文件在就用盘上的，不在就用最后一次写入的时间 */
  lastAt: number;
  writes: number;
  note?: string;
  shown: boolean;
  by: 'user' | 'model' | 'default';
  /** ok；deleted = 这台电脑写过、现在没了；absent = 别的电脑写的、这台上没有 */
  state: 'ok' | 'deleted' | 'absent';
}

function shortDir(e: OutputEntry, abs: string, home?: string): string {
  if (e.rel) {
    const d = e.rel.split('/').slice(0, -1).join('/');
    return d ? `files/${d}` : 'files';
  }
  const dir = normPath(path.dirname(abs));
  const h = home ? within(dir, home) : null;
  if (h !== null) return h ? `~/${h}` : '~';
  const segs = dir.split('/').filter(Boolean);
  return segs.length > 3 ? `…/${segs.slice(-2).join('/')}` : dir;
}

/**
 * 预览栏的列表：每条的本机路径、短目录、时间、次数、note、显示不显示、文件在不在。最近修改的在上。
 * `shown` = 标题栏 📦 N 的 N（只计显示的），`hidden` = 「另有 N 个文件未显示」。
 */
/** 这一条被「清空已删除」移除了、之后也没再写过 */
export function isDismissed(e: OutputEntry): boolean {
  return typeof e.dismissedAt === 'number' && e.dismissedAt >= e.lastAt;
}

/** 墓碑留多久（之后连条目一起删掉） */
export const DISMISS_KEEP_MS = 30 * 24 * 3600_000;

/**
 * **「清空已删除」**：给这些条目（列表上 state=deleted 的那几行的 key）记墓碑 `dismissedAt = now`。只改记录，不碰任何文件。
 * 已经有更新墓碑的不动；找不到的 key 跳过。没变就回原对象。
 */
export function dismissOutputs(doc: OutputsDoc, keys: readonly string[], now: number): OutputsDoc {
  const want = new Set(keys);
  let changed = false;
  const entries = doc.entries.map((e) => {
    if (!want.has(entryKey(e)) || (e.dismissedAt ?? -1) >= now) return e;
    changed = true;
    return { ...e, dismissedAt: now };
  });
  return changed ? { ...doc, entries } : doc;
}

/** 墓碑超过 30 天、之后也没再写过的条目真删掉（没变就回原对象） */
export function purgeDismissed(doc: OutputsDoc, now: number): OutputsDoc {
  const entries = doc.entries.filter((e) => !(isDismissed(e) && now - (e.dismissedAt as number) > DISMISS_KEEP_MS));
  return entries.length === doc.entries.length ? doc : { ...doc, entries };
}

export function outputRows(
  doc: OutputsDoc,
  ctx: OutputsCtx & { device: string; home?: string; stat: (p: string) => { mtimeMs: number } | null },
): { rows: OutputRow[]; shown: number; hidden: number } {
  /* 被「清空已删除」移除的不列（之后又写出来的照常列）；会话路径以外的不列（不论谁标过） */
  const rows: OutputRow[] = doc.entries.filter((e) => !isDismissed(e) && inSessionPath(resolveOutputPath(e, ctx.filesDir), ctx)).map((e) => {
    const abs = resolveOutputPath(e, ctx.filesDir);
    const st = ctx.stat(abs);
    const { shown, by } = shownBy(e, ctx);
    const note = e.model?.note;
    return {
      key: entryKey(e), path: abs, name: path.basename(abs.replace(/\\/g, '/')), dir: shortDir(e, abs, ctx.home),
      lastAt: st ? st.mtimeMs : e.lastAt, writes: e.writes, ...(note ? { note } : {}), shown, by,
      state: st ? 'ok' : e.device && ctx.device && e.device !== ctx.device ? 'absent' : 'deleted',
    };
  });
  rows.sort((a, b) => b.lastAt - a.lastAt);
  const shown = rows.filter((r) => r.shown).length;
  return { rows, shown, hidden: rows.length - shown };
}

// ---------------------------------------------------------------- 从工具调用里取

/** 本机会话里算「写文件」的工具名（kind 不是 edit 时也认） */
const WRITE_TOOL_RE = /^(write|edit|multiedit|notebookedit|fs_write|apply_patch|str_replace_based_edit_tool|create_file|write_file)$/i;

export interface ToolCallLike {
  toolCallId?: string;
  kind?: string;
  title?: string;
  toolName?: string;
  status?: string;
  locations?: Array<string | { path?: string }>;
  diffs?: Array<{ path?: string; newText?: string }>;
  startedAt?: number;
  endedAt?: number;
}

/**
 * 一次工具调用写了哪些本机文件。失败的不算；读 / 搜 / 跑命令的不算（跑命令写了什么认不出来）。
 * 远程会话（`remote`）只认 `local_write` —— 它自己的写文件工具写在那台机器上，不在本机。
 */
export function writtenPaths(call: ToolCallLike, opts: { cwd?: string; remote?: boolean }): string[] {
  if (!call || call.status === 'failed') return [];
  const name = `${call.toolName || ''} ${call.title || ''}`;
  if (opts.remote) {
    if (!/local_write/i.test(name)) return [];
  } else if (call.kind !== 'edit' && !WRITE_TOOL_RE.test(String(call.toolName || ''))) {
    return [];
  }
  const raw = [
    ...(call.diffs || []).map((d) => d?.path),
    ...(call.locations || []).map((l) => (typeof l === 'string' ? l : l?.path)),
  ];
  const out: string[] = [];
  for (const p of raw) {
    if (typeof p !== 'string' || !p) continue;
    const abs = path.isAbsolute(p) || isWinish(p) ? p : opts.cwd ? path.resolve(opts.cwd, p) : '';
    if (abs && !out.includes(abs)) out.push(abs);
  }
  return out;
}

/** 功能上线前的老会话：从 transcript 的工具调用记录回填一次（按调用 id 去重） */
export function outputsFromTranscript(
  messages: Array<{ role?: string; ts?: number; toolCalls?: ToolCallLike[] }>,
  ctx: OutputsCtx & { device?: string; remote?: boolean },
  base: OutputsDoc = emptyOutputs(),
): OutputsDoc {
  let doc = base;
  for (const m of messages) {
    for (const call of m?.toolCalls || []) {
      const at = Number(call.endedAt) || Number(call.startedAt) || Number(m.ts) || 0;
      for (const p of writtenPaths(call, { cwd: ctx.filesDir, remote: ctx.remote })) {
        doc = recordWrite(doc, { path: p, at, ...(call.toolCallId ? { callId: call.toolCallId } : {}), ...(ctx.device ? { device: ctx.device } : {}) }, ctx);
      }
    }
  }
  return { ...doc, scanned: true };
}

// ---------------------------------------------------------------- 合并（两台电脑的 outputs.json）

function newerMark(a?: OutputMark, b?: OutputMark): OutputMark | undefined {
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
}

/**
 * 并集：次数取大、时间取两头，标记各级谁后标听谁（一样新用 a 的）。再合一次不变。
 * 给了 `ctx`：合完去掉会话路径以外的条目（别的电脑上的旧版本传来的外部条目不复活）。
 */
export function mergeOutputs(a: OutputsDoc, b: OutputsDoc, ctx?: OutputsCtx): OutputsDoc {
  const out = mergeOutputsRaw(a, b);
  return ctx ? pruneOutsideSession(out, ctx) : out;
}
function mergeOutputsRaw(a: OutputsDoc, b: OutputsDoc): OutputsDoc {
  const entries = a.entries.slice();
  for (const e of b.entries) {
    const i = findIndex({ v: 1, entries }, entryKey(e));
    if (i < 0) { entries.push(e); continue; }
    const cur = entries[i];
    const calls = [...new Set([...(cur.calls || []), ...(e.calls || [])])].slice(-MAX_CALL_IDS);
    const later = e.lastAt > cur.lastAt ? e : cur;
    const model = newerMark(cur.model, e.model);
    const user = newerMark(cur.user, e.user);
    /* 墓碑取两边较新的：旧副本没有墓碑也不会把清掉的那条复活（是否显示仍按「墓碑新于最后一次写入」判） */
    const dismissedAt = Math.max(cur.dismissedAt ?? -1, e.dismissedAt ?? -1);
    const merged: OutputEntry = {
      path: later.path, ...(cur.rel ? { rel: cur.rel } : {}), ...(later.device ? { device: later.device } : {}),
      firstAt: Math.min(cur.firstAt, e.firstAt), lastAt: Math.max(cur.lastAt, e.lastAt), writes: Math.max(cur.writes, e.writes),
      ...(calls.length ? { calls } : {}), ...(model ? { model } : {}), ...(user ? { user } : {}),
      ...(dismissedAt >= 0 ? { dismissedAt } : {}),
    };
    entries[i] = merged;
  }
  return { v: 1, ...(a.scanned || b.scanned ? { scanned: true } : {}), entries };
}

// ---------------------------------------------------------------- 落盘

function cleanMark(m: any): OutputMark | undefined {
  if (!m || typeof m !== 'object' || typeof m.key !== 'boolean') return undefined;
  const at = Number(m.at) || 0;
  if (m.cleared === true) return { key: false, at, cleared: true };
  const note = typeof m.note === 'string' && m.note.trim() ? m.note.trim().slice(0, MAX_NOTE) : undefined;
  return { key: m.key, at, ...(note ? { note } : {}) };
}

/** 读 outputs.json 的内容；看不懂的条目丢掉，整份看不懂 = 空的 */
export function parseOutputs(raw: string | null | undefined): OutputsDoc {
  let j: any;
  try { j = JSON.parse(raw || 'null'); } catch { return emptyOutputs(); }
  if (!j || typeof j !== 'object' || !Array.isArray(j.entries)) return emptyOutputs();
  const entries: OutputEntry[] = [];
  for (const e of j.entries) {
    if (!e || typeof e.path !== 'string' || !e.path) continue;
    const model = cleanMark(e.model);
    const user = cleanMark(e.user);
    const calls = Array.isArray(e.calls) ? e.calls.filter((c: unknown) => typeof c === 'string').slice(-MAX_CALL_IDS) : [];
    entries.push({
      path: e.path,
      ...(typeof e.rel === 'string' && e.rel ? { rel: e.rel.replace(/\\/g, '/') } : {}),
      ...(typeof e.device === 'string' && e.device ? { device: e.device } : {}),
      firstAt: Number(e.firstAt) || 0, lastAt: Number(e.lastAt) || 0, writes: Math.max(0, Math.floor(Number(e.writes) || 0)),
      ...(calls.length ? { calls } : {}), ...(model ? { model } : {}), ...(user ? { user } : {}),
      ...(Number.isFinite(Number(e.dismissedAt)) && e.dismissedAt !== null && e.dismissedAt !== undefined ? { dismissedAt: Number(e.dismissedAt) } : {}),
    });
  }
  return { v: 1, ...(j.scanned ? { scanned: true } : {}), entries };
}

export function readOutputs(sessionDir: string): OutputsDoc {
  try { return parseOutputs(fs.readFileSync(path.join(sessionDir, OUTPUTS_FILE), 'utf-8')); } catch { return emptyOutputs(); }
}

/** 写 outputs.json：临时文件 + rename（崩溃不留半个文件） */
export function writeOutputs(sessionDir: string, doc: OutputsDoc): void {
  const file = path.join(sessionDir, OUTPUTS_FILE);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
  try { fs.renameSync(tmp, file); } catch (err) { try { fs.unlinkSync(tmp); } catch { /* 已经没了 */ } throw err; }
}

// ---------------------------------------------------------------- 模型工具 / 会话说明

export const OUTPUTS_TOOL = 'outputs_mark';

export function isOutputsTool(name: string): boolean {
  return name === OUTPUTS_TOOL;
}

export function outputsToolDefs(): Array<{ name: string; description: string; inputSchema: any }> {
  return [{
    name: OUTPUTS_TOOL,
    description: '把一份文件标为这条会话的**关键产出**（交付给用户的方案、报告、文档、图片、最终脚本等），'
      + '它会出现在用户 KiroLex 右侧预览栏的「📦 产出」列表里，用户点一下就能打开 —— 不用每轮在回复里重复打印路径。'
      + '`key: false` = 不在列表里显示（例如被默认规则算成关键的中间文档）。中间文件不用管。只是标记，不读写文件内容。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径（用户本机上的；相对路径相对这条会话的 files 目录）' },
        key: { type: 'boolean', description: 'true = 关键产出（显示在列表里）；false = 不显示' },
        note: { type: 'string', description: `一句话说明这是什么（显示在列表里，最多 ${MAX_NOTE} 字）` },
      },
      required: ['path', 'key'],
    },
  }];
}

export function parseMarkArgs(args: any): { ok: true; path: string; key: boolean; note?: string } | { ok: false; error: string } {
  const p = typeof args?.path === 'string' ? args.path.trim() : '';
  if (!p) return { ok: false, error: 'outputs_mark 需要 path（文件路径）' };
  if (typeof args?.key !== 'boolean') return { ok: false, error: 'outputs_mark 需要 key：true（关键产出）或 false（不显示）' };
  const note = typeof args?.note === 'string' ? args.note.trim().slice(0, MAX_NOTE) : '';
  return { ok: true, path: p, key: args.key, ...(note ? { note } : {}) };
}

/** 每轮拼在 prompt 前面的那一句（本机 / 远程会话都拼，index.ts `sendPromptOnce`） */
export function outputsNote(): string {
  return '[产出] 交付给用户的文件（方案、报告、文档、最终脚本等）写在这条会话的 files/ 目录（或会话工作目录）里，写好后调用 kirolex-local 的 outputs_mark {path, key: true, note: "一句话说明"} 标为关键，'
    + '用户在「📦 产出」里就能直接打开，不用在回复里重复打印路径；中间文件不用管。只标 files/ 里的原件 —— 复制到别处（~/Downloads、/tmp 等）的副本不用标，标了也不收。';
}

/**
 * 单独一段（和上面那句分开）：**交付物一份文件、在原文件上改** ——「我想要的是一份文件直接在线编辑修改，而不是显示多份」（2026-12-22）。
 * 实测模型每改一次 Word 就另存 v0.2 … v0.10 九份。旧版本由 KiroLex 自动留（fileHistory.ts，预览栏「🕘 历史」）。
 * 本机 / 远程会话都拼，「显示 📦 产出」关掉时也拼（这条和那个列表无关，index.ts `sendPromptOnce`）。
 */
export function editInPlaceNote(): string {
  return '[产出] 交付给用户的文件，文件名不要带版本号（不要 v1 / v0.x / _v2 / _new / _final / (1) 这类）；'
    + '修改已经交给用户的文件时，直接在原文件上改（同一路径覆盖写）。KiroLex 会自动保留每次修改前的历史版本，用户在预览栏「🕘 历史」里能查看和恢复；'
    + '只有用户明确要求另存一份时才另存。';
}
