/**
 * **右侧预览里一份文件变了 —— 是 KiroLex 写的，还是外面改的？**（PURE，测试 `tests/writeOrigin.test.ts`）
 *
 * KiroLex 自己的写入（本会话模型的写文件工具、`local_write`、侧栏批注写回、改讲稿的脚本……）是默认改动入口：
 * 预览直接更新并标出改了哪里。别的来源（别的编辑器、外部程序、git 切换）也实时重载，只有那份文件上有没提交的批注 / 草稿时先出提示条问一句。
 *
 * 判据**只有内容哈希**：写之前（或写的同时）记下「写完之后这份文件应该是什么内容」的哈希（`expect`），
 * watcher 收到变化时读出盘上内容算哈希（`classify`）—— 对得上 = `kirolex`，对不上 = `external`。
 *   - KiroLex 自己写盘的地方，要写的内容就在手里，直接记；
 *   - 模型的写文件工具不经过 KiroLex 写盘（执行器自己写），但 ACP 的工具调用里带着它要写什么：
 *     整份新内容（Write / create）、或者「把哪段换成哪段」（Edit / str_replace / diff）。按写之前那一版正文把这次改动
 *     算出来（`editCandidates`），记下结果的哈希；
 *   - 跑命令（execute）不知道它会写什么、写成什么样 —— 按哈希认不出。第 16 轮（2026-12-24）起另按**会话此刻在干什么**认：
 *     命令进行中（及结束后 10 秒）这条会话目录下 / 命令里提到的文件、批注处理期间那份文件的变化算 KiroLex 的
 *     （`OriginActivity` / `decideOrigin`，见文件末尾）；对不上的照旧按外部修改处理。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type ChangeOrigin = 'kirolex' | 'external';

/** 内容哈希 —— 字符串按 UTF-8 算，和写盘、读回来的字节一致。 */
export function contentHash(content: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(typeof content === 'string' ? Buffer.from(content, 'utf-8') : content).digest('hex');
}

/**
 * 盘上一份文件的内容哈希，**多大都算**：流式读（不整份读进内存、不卡主进程）。和 `contentHash` 同一个算法，
 * 所以 KiroLex 写一份 50MB 的文件时登记的哈希，watcher 照样对得上 —— 来源判断不因为文件大而变成"外部修改"。
 * 读不到给 null。
 */
export function hashFileStreaming(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    const h = createHash('sha256');
    fs.createReadStream(file)
      .on('data', (chunk) => h.update(chunk))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', () => resolve(null));
  });
}

/**
 * 和 `hashFileStreaming` 一样流式算哈希，顺手把正文也拼出来（不超过 `maxText` 字节时）—— 大文件的「写之前那一版」靠它留。
 */
export function hashAndReadStreaming(file: string, maxText: number): Promise<{ hash: string; text: string | null } | null> {
  return new Promise((resolve) => {
    const h = createHash('sha256');
    let chunks: Buffer[] | null = [];
    let size = 0;
    fs.createReadStream(file)
      .on('data', (chunk) => {
        const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        h.update(b);
        size += b.length;
        if (chunks && size <= maxText) chunks.push(b); else chunks = null;
      })
      .on('end', () => resolve({ hash: h.digest('hex'), text: chunks ? Buffer.concat(chunks).toString('utf-8') : null }))
      .on('error', () => resolve(null));
  });
}

/**
 * 预览盯着的文件**最近两版正文** —— 模型的 Edit / str_replace 只给「哪段换成哪段」，要对着写之前那一版算出写完的样子；
 * 工具的通知可能在写盘之后才到，那时盘上已经是新的了，只能靠这里留着的旧版。
 * **大文件也留**（大文件只是不做逐行 diff，来源照样要认得出）：单份不超过 `perFileMax`，总量超过 `totalMax` 就把最久没动过的文件整份丢掉。
 */
export class OriginTextCache {
  private perFileMax: number;
  private totalMax: number;
  private texts = new Map<string, string[]>();
  private total = 0;

  constructor(opts: { perFileMax?: number; totalMax?: number } = {}) {
    this.perFileMax = opts.perFileMax ?? 64 * 1024 * 1024;
    this.totalMax = opts.totalMax ?? 256 * 1024 * 1024;
  }

  remember(file: string, text: string): void {
    if (text.length > this.perFileMax) return;
    const key = pathKey(file);
    const prev = this.texts.get(key) || [];
    if (prev[0] === text) return;
    const next = [text, ...prev].slice(0, 2);
    this.total += next.reduce((n, t) => n + t.length, 0) - prev.reduce((n, t) => n + t.length, 0);
    this.texts.delete(key);
    this.texts.set(key, next);
    for (const [k, v] of this.texts) {
      if (this.total <= this.totalMax || k === key) break;
      this.total -= v.reduce((n, t) => n + t.length, 0);
      this.texts.delete(k);
    }
  }

  get(file: string): string[] { return [...(this.texts.get(pathKey(file)) || [])]; }
  has(file: string): boolean { return this.texts.has(pathKey(file)); }
}

/** 比较用的路径键：绝对化；Windows 上不分大小写。 */
export function pathKey(file: string): string {
  const abs = path.resolve(String(file || ''));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export interface WriteLedgerOptions {
  now?: () => number;
  /** 一次登记的写入最多等多久落盘（默认 1 分钟）—— 过了还没对上就作废 */
  ttlMs?: number;
}

/**
 * 一次登记的写入（**一次性凭证**）：写完之后文件可能是这几个哈希之一（模型的 Edit 对着不同的「写之前」算出几种结果）。
 * watcher 对上其中一个就**消费掉**它 —— 连同这份文件更早登记、还没对上的那些（文件已经走过它们了）。
 * 所以历史版本不会一直当来源凭证：模型先写 v1 再写 v2，用户之后在外面把文件恢复成 v1，对不上任何待确认的写入 → 外部修改。
 */
interface PendingWrite { key: string; hashes: Set<string>; at: number }

/** 消费过的写入键记多少个（同一次工具调用后面还会再来几条更新，不能把用过的凭证又登记回来） */
const MAX_DONE_KEYS = 500;
let anonSeq = 0;

export class WriteLedger {
  private now: () => number;
  private ttlMs: number;
  private pending = new Map<string, PendingWrite[]>();
  private done = new Set<string>();
  /**
   * 每份文件最近证明过的哈希、**什么时候证明的** —— **同一次写入可能从两个入口各登记一次**（`local_write` 写盘前的
   * `willWrite`，和它那次工具调用的 rawInput），谁先谁后不一定。按写入身份认：
   *   - 另一个入口先登记、还没对上 → 并进那一张（同一个哈希不会有两张凭证）；
   *   - 已经对上了、而这次登记的写入**是在那之前开始的**（`since`，比如工具调用的完成通知晚到）→ 说的就是那一次，不再登记；
   *   - 在那之后才开始的写入（模型新的一次调用把文件写回 v1）是新的写入，照常登记。
   */
  private used = new Map<string, Map<string, number>>();

  constructor(opts: WriteLedgerOptions = {}) {
    this.now = opts.now || Date.now;
    this.ttlMs = opts.ttlMs ?? 60_000;
  }

  /**
   * 登记一次即将落盘（或刚落盘、watcher 还没看到）的写入：写完之后这份文件应该是 `hashes` 之一。
   * `key` = 这次写入是谁（同一次工具调用的几条更新用同一个 key：合进同一张凭证；已经消费过的 key 不再登记）。
   * 不给 key = 一次独立的写入（KiroLex 自己写盘）。`since` = 这次写入是什么时候开始的（工具调用第一条更新到的时候；默认此刻）。
   */
  expect(file: string, hashes: string | string[], key?: string, since?: number): void {
    const k = key ?? `anon:${++anonSeq}`;
    if (this.done.has(k)) return;
    const fk = pathKey(file);
    const now = this.now();
    const began = since ?? now;
    const used = this.usedOf(fk, now);
    const entries = (this.pending.get(fk) || []).filter((e) => now - e.at < this.ttlMs);
    const same = entries.find((e) => e.key === k);
    const others = entries.filter((e) => e !== same);
    const list = (typeof hashes === 'string' ? [hashes] : hashes).filter((h) => {
      const at = used.get(h);
      if (at !== undefined && at >= began) return false;           // 在这次写入开始之后已经证明过：就是这一次，从另一个入口到的
      return !others.some((e) => e.hashes.has(h));                 // 另一个入口已经登记了同一份内容、还没对上：一张就够
    });
    if (!list.length) { this.pending.set(fk, entries); return; }
    if (same) { for (const h of list) same.hashes.add(h); }
    else entries.push({ key: k, hashes: new Set(list), at: now });
    this.pending.set(fk, entries);
  }

  /**
   * watcher 看到的这次变化是谁的。`hash` = 此刻盘上内容的哈希；读不到（删掉了）就是外部 —— 没法证明是 KiroLex 写的。
   * 对上了就消费那张凭证（和它之前登记的），同一个哈希不能再证明第二次。
   */
  classify(file: string, hash: string | null): ChangeOrigin {
    if (!hash) return 'external';
    const fk = pathKey(file);
    const now = this.now();
    const entries = (this.pending.get(fk) || []).filter((e) => now - e.at < this.ttlMs);
    const i = entries.findIndex((e) => e.hashes.has(hash));
    if (i < 0) {
      if (entries.length) this.pending.set(fk, entries); else this.pending.delete(fk);
      return 'external';
    }
    for (const e of entries.slice(0, i + 1)) this.markDone(e.key);
    /* 后面登记的凭证里同一个哈希也划掉（同一次写入的另一个入口登记的那张），空了就整张作废 */
    const rest = entries.slice(i + 1).filter((e) => {
      e.hashes.delete(hash);
      if (e.hashes.size) return true;
      this.markDone(e.key);
      return false;
    });
    if (rest.length) this.pending.set(fk, rest); else this.pending.delete(fk);
    this.usedOf(fk, now).set(hash, now);
    return 'kirolex';
  }

  private usedOf(fk: string, now: number): Map<string, number> {
    let m = this.used.get(fk);
    if (!m) { m = new Map(); this.used.set(fk, m); }
    for (const [h, at] of m) if (now - at >= this.ttlMs) m.delete(h);
    return m;
  }

  private markDone(key: string): void {
    this.done.add(key);
    while (this.done.size > MAX_DONE_KEYS) this.done.delete(this.done.values().next().value as string);
  }
}

/** 一次写文件工具调用要做的改动（从 ACP 的 diff / rawInput 里认出来的）。 */
export type ToolEdit =
  | { path: string; kind: 'write'; text: string }
  | { path: string; kind: 'replace'; oldText: string; newText: string; all?: boolean }
  | { path: string; kind: 'append'; text: string }
  | { path: string; kind: 'insert'; line: number; text: string }
  | { path: string; kind: 'multi'; edits: Array<{ oldText: string; newText: string; all?: boolean }> };

const str = (v: unknown): v is string => typeof v === 'string';

/**
 * 从一次工具调用更新里认出它要写的内容：
 *   - ACP 的 `diff` 块（Claude Code / Codex / kiro 都用）：没有 `oldText` = 整份写入，有 = 把这段换成那段；
 *   - `rawInput`：kiro 的 fs_write（`command` = create / str_replace / append / insert）、Claude Code 的 Write / Edit / MultiEdit。
 * 相对路径按会话工作目录解析；没有工作目录（远程会话）时只认绝对路径。
 */
export function toolEdits(input: { diffs?: Array<{ path?: string; oldText?: string | null; newText?: string }>; rawInput?: any; cwd?: string }): ToolEdit[] {
  const cwd = String(input.cwd || '');
  const abs = (p: unknown): string => {
    if (!str(p) || !p) return '';
    if (path.isAbsolute(p)) return path.resolve(p);
    return cwd ? path.resolve(cwd, p) : '';
  };
  const out: ToolEdit[] = [];
  for (const d of input.diffs || []) {
    const p = abs(d?.path);
    if (!p || !str(d?.newText)) continue;
    if (d.oldText === null || d.oldText === undefined) out.push({ path: p, kind: 'write', text: d.newText });
    else if (str(d.oldText)) out.push({ path: p, kind: 'replace', oldText: d.oldText, newText: d.newText });
  }
  const r = input.rawInput;
  if (r && typeof r === 'object') {
    const p = abs(r.path ?? r.file_path ?? r.filePath);
    if (p) {
      const cmd = String(r.command || '');
      if (cmd === 'create' && str(r.file_text)) out.push({ path: p, kind: 'write', text: r.file_text });
      else if (cmd === 'str_replace' && str(r.old_str) && str(r.new_str)) out.push({ path: p, kind: 'replace', oldText: r.old_str, newText: r.new_str });
      else if (cmd === 'append' && str(r.new_str)) out.push({ path: p, kind: 'append', text: r.new_str });
      else if (cmd === 'insert' && str(r.new_str) && Number.isInteger(Number(r.insert_line))) out.push({ path: p, kind: 'insert', line: Number(r.insert_line), text: r.new_str });
      else if (!cmd && str(r.content)) out.push({ path: p, kind: 'write', text: r.content });
      else if (!cmd && str(r.old_string) && str(r.new_string)) out.push({ path: p, kind: 'replace', oldText: r.old_string, newText: r.new_string, all: !!r.replace_all });
      else if (!cmd && Array.isArray(r.edits)) {
        const edits = r.edits.filter((e: any) => str(e?.old_string) && str(e?.new_string))
          .map((e: any) => ({ oldText: e.old_string, newText: e.new_string, all: !!e.replace_all }));
        if (edits.length) out.push({ path: p, kind: 'multi', edits });
      }
    }
  }
  return out;
}

function replaceIn(pre: string, oldText: string, newText: string, all?: boolean): string | null {
  if (!oldText || !pre.includes(oldText)) return null;
  return all ? pre.split(oldText).join(newText) : pre.replace(oldText, () => newText);
}

/**
 * 这次改动写完之后文件**可能**是什么内容（每种都记哈希；写盘的结果只要是其中之一就算 KiroLex 的）。
 * `pres` = 写之前那一版正文的几个候选（此刻盘上的、预览上次读到的、再上一次的 —— 工具更新和 watcher 谁先到不一定）。
 * 算不出来（原文里找不到要换的那段）就没有候选：这次变化按外部修改处理，不冒认。
 */
export function editCandidates(pres: Array<string | null | undefined>, edit: ToolEdit): string[] {
  const out = new Set<string>();
  const bases = [...new Set(pres.filter(str))];
  switch (edit.kind) {
    case 'write':
      out.add(edit.text);
      break;
    case 'replace':
      for (const pre of bases) {
        const once = replaceIn(pre, edit.oldText, edit.newText, edit.all);
        if (once !== null) out.add(once);
        if (!edit.all) { const every = replaceIn(pre, edit.oldText, edit.newText, true); if (every !== null) out.add(every); }
      }
      /* Codex 之类给的是整份文件的前后两版：旧版就是整个原文 → 新版就是写完的样子 */
      if (bases.some((pre) => pre === edit.oldText)) out.add(edit.newText);
      break;
    case 'append':
      for (const pre of bases) {
        out.add(pre + edit.text);
        if (pre && !pre.endsWith('\n')) out.add(`${pre}\n${edit.text}`);
      }
      break;
    case 'insert':
      for (const pre of bases) {
        const lines = pre.split('\n');
        const at = Math.max(0, Math.min(lines.length, edit.line));
        out.add([...lines.slice(0, at), ...edit.text.split('\n'), ...lines.slice(at)].join('\n'));
      }
      break;
    case 'multi':
      for (const pre of bases) {
        let cur: string | null = pre;
        for (const e of edit.edits) { cur = cur === null ? null : replaceIn(cur, e.oldText, e.newText, e.all); }
        if (cur !== null) out.add(cur);
      }
      break;
  }
  return [...out];
}

/* ================================================================ 命令 / 批注进行中的修改 */

/**
 * **模型用命令改的文件也算 KiroLex 写的**（2026-12-24 第 16 轮）—— docx / pptx 这类二进制文件模型只能用命令改
 * （python-docx、pandoc、脚本：local_bash / Bash / execute_bash / bg_run …），命令写成什么样事先算不出来，按哈希认不出，
 * 原来一律当成外部修改，于是用户明明没在外面动过文件，预览栏顶上却出了「文件在 KiroLex 外被修改了」。
 *
 * 所以按**这条会话此刻在干什么**认：
 *   - 某条会话正在跑命令类工具调用（及结束后 `graceMs` 之内），变化的文件在这条会话的工作目录 / files 目录 / localDir 下，
 *     或者命令全文里出现了这个文件的路径 / 文件名 / 所在目录 → `by: 'command'`；
 *   - 这份文件有预览批注正在处理（侧栏改写从提交、排队到任务结束；Word / PPT 批注交给会话之后，到真正带着它的那一轮做完为止）→ `by: 'review'`；
 *   - 命令收尾：工具的最终状态、这一轮结束 / 出错 / 被取消、执行器没了，都算结束；一直没收尾的最多算 `COMMAND_MAX_MS`。
 *   - 其余照旧按外部修改处理（哈希对得上的仍然先按哈希认，见 `WriteLedger`）。
 */
export type OriginBy = 'hash' | 'command' | 'review';
export interface OriginVerdict { origin: ChangeOrigin; by?: OriginBy; session?: string }

/**
 * 一条正在跑的命令。`owned` = **KiroLex 自己执行的**（local_bash、后台任务 bg_run / watch）：起止由 KiroLex 自己报
 * （local_bash 执行完的 finally、后台任务从「还在跑」的名单里消失），这一轮结束 / 被取消 / 执行器断开都**不**收它 ——
 * 那些进程不跟着回复走（回复结束了后台任务照样在跑），也不套 `COMMAND_MAX_MS` 的上限。
 * 不是 owned 的 = 引擎报来的工具调用：最终状态可能丢，所以靠这一轮结束、执行器断开、上限兜底。
 */
interface CommandRun { session: string; roots: string[]; text: string; startedAt: number; endedAt?: number; owned?: boolean }
/**
 * 一条正在处理的预览批注。`job` = 侧栏改写 / 改一页版面文字：KiroLex 自己排队、自己跑的那一个任务，从提交（含排队）到它结束
 * （成功 / 失败 / 取消都算结束）。`handoff` = Word / PPT 的批注交给会话去改：要等**真正带着这条批注的那一轮**
 * （提交之后那条会话发出的下一条 prompt，或者插进正在跑那一轮的那次 steer）—— 认领之后到那一轮做完为止。
 */
interface ReviewRun { kind: 'job' | 'handoff'; session: string; file: string; at: number; claimedBy?: number; endedAt?: number }

/** 记多少个已经收尾的命令调用（防晚到的更新把它重新登记） */
const DONE_COMMANDS_MAX = 2000;
/** 命令结束后这么久之内的变化还算它的（watcher 防抖、文件系统写回有延迟） */
export const COMMAND_GRACE_MS = 10_000;
/** 一条命令一直没收到结束（取消后适配器不再发最终状态、执行器崩了……）最多算这么久，别永远把外部修改算成 KiroLex 的 */
export const COMMAND_MAX_MS = 60 * 60_000;
/** 交给会话的批注一直没有哪一轮来认领（消息没发出去 / 被丢了）最多等这么久 */
export const REVIEW_MAX_MS = 15 * 60_000;
/** 一条批注任务 / 认领它的那一轮最多算这么久（保险：结束的通知丢了也会过期） */
export const REVIEW_JOB_MAX_MS = 60 * 60_000;

const norm = (p: string) => {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

/**
 * 命令全文里**作为一个整体**出现了这个名字 / 路径（前后不是文件名里的字符）—— `a.md` 不会因为命令里有 `data.md` 就算对上。
 * 引号、空格、斜杠、`>`、`=` 之类都算边界。
 */
function mentions(text: string, name: string): boolean {
  if (!name) return false;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\w.\\-\\u4e00-\\u9fff])${esc}($|[^\\w.\\-\\u4e00-\\u9fff])`).test(text);
}

/** 一个在跑的后台任务（来源登记用）：**完整**命令和它实际的 cwd */
export interface BackgroundRun { key: string; session: string; command: string; cwd?: string }

/**
 * 后台任务（`BgJobManager.running()` 那份）→ 来源登记用的 `BackgroundRun`。`running()` 里的 `command` 是界面 / 落盘用的
 * **摘要**（最多 80 字，见 bgJobs.ts）—— 命令里在第 80 字之后才提到的文件就对不上了。所以按 jobId 从 `detail`
 * （`BgJobManager.detail`，内部只读接口）取完整命令和实际 cwd；取不到才退回摘要。
 */
export function backgroundRuns(
  running: Array<{ jobId: string; sessionId: string; command: string }>,
  detail: (sessionId: string, jobId: string) => { command: string; cwd: string } | null,
): BackgroundRun[] {
  return running.map((j) => {
    let d: { command: string; cwd: string } | null = null;
    try { d = detail(j.sessionId, j.jobId); } catch { d = null; }
    return { key: `${j.sessionId}:bg:${j.jobId}`, session: j.sessionId, command: d?.command || j.command, ...(d?.cwd ? { cwd: d.cwd } : {}) };
  });
}

/** 一条要发的 prompt（`beginPrompt` 给的）：`id` 只在真正发出去之后才有 */
export interface PromptTicket { session: string; id?: number }

export class OriginActivity {
  private now: () => number;
  private graceMs: number;
  private commands = new Map<string, CommandRun>();
  /**
   * 已经收尾的命令调用（key）—— 记录本身过了 graceMs 会被清掉，可同一个调用的更新还可能晚到（适配器补发的最终状态、重放）：
   * 认得出是已经结束的那一次，就不当成新命令重新登记。留最近 `DONE_COMMANDS_MAX` 个。
   */
  private doneCommands = new Set<string>();
  private reviews = new Map<string, ReviewRun>();
  /** 每条会话此刻在跑的 prompt（序号）—— 认领交过来的批注用 */
  private running = new Map<string, number[]>();
  private seq = 0;

  constructor(opts: { now?: () => number; graceMs?: number } = {}) {
    this.now = opts.now || Date.now;
    this.graceMs = opts.graceMs ?? COMMAND_GRACE_MS;
  }

  /** 一次命令类工具调用开始 / 又来一条更新（命令全文常常后面的更新才带全，合进去） */
  commandStart(key: string, run: { session: string; roots: string[]; command: string }, opts: { owned?: boolean } = {}): void {
    if (this.doneCommands.has(key)) return;    // 已经收尾的调用（记录可能已经清掉了），晚到的更新不让它复活
    const prev = this.commands.get(key);
    const text = [prev?.text, run.command].filter(Boolean).join('\n');
    const roots = [...new Set([...(prev?.roots || []), ...run.roots.filter(Boolean)])];
    this.commands.set(key, { session: run.session, roots, text, startedAt: prev?.startedAt ?? this.now(), ...(opts.owned || prev?.owned ? { owned: true } : {}) });
  }

  commandEnd(key: string): void {
    const c = this.commands.get(key);
    if (c && c.endedAt === undefined) c.endedAt = this.now();
    this.markCommandDone(key);
  }

  private markCommandDone(key: string): void {
    this.doneCommands.delete(key);
    this.doneCommands.add(key);
    while (this.doneCommands.size > DONE_COMMANDS_MAX) this.doneCommands.delete(this.doneCommands.values().next().value as string);
  }

  /**
   * 这条会话这一轮结束了（正常结束、出错、被取消）：它还开着的命令一律收尾 —— 取消之后 Claude / Codex 不会再发
   * 那条命令的最终状态，不收的话它会一直算「正在跑」。
   */
  sessionTurnEnded(session: string): void {
    const now = this.now();
    for (const [k, c] of this.commands) {
      /* KiroLex 自己执行的（owned）不收：它们的起止 KiroLex 自己报，回复结束了后台任务照样在跑 */
      if (c.session === session && c.endedAt === undefined && !c.owned) { c.endedAt = now; this.markCommandDone(k); }
    }
  }

  /** 这条会话的执行器没了（断开 / 回收 / 崩了）：命令、交过来还没做完的批注、在跑的 prompt 都到此为止 */
  sessionStopped(session: string): void {
    this.sessionTurnEnded(session);
    const now = this.now();
    for (const r of this.reviews.values()) if (r.session === session && r.kind === 'handoff' && r.endedAt === undefined) r.endedAt = now;
    this.running.delete(session);
  }

  /** 此刻还在跑的后台任务（bg_run / watch）的 key —— `syncBackground` 用它算出哪些刚结束 */
  private background = new Set<string>();

  /**
   * **后台任务（bg_run / watch）**：命令以后台任务的起止为准，不以那次工具调用为准（工具调用当场就返回了）。
   * `running` = 此刻还在跑的全部（`BgJobManager` 每次变化都给一份）：新出现的登记开始，不在了的登记结束（同样有 graceMs）。
   */
  syncBackground(running: BackgroundRun[], rootsFor: (session: string, cwd?: string) => string[]): void {
    const now = new Set(running.map((r) => r.key));
    for (const r of running) {
      if (this.background.has(r.key)) continue;
      this.commandStart(r.key, { session: r.session, roots: rootsFor(r.session, r.cwd), command: r.command }, { owned: true });
    }
    for (const k of this.background) if (!now.has(k)) this.commandEnd(k);
    this.background = now;
  }

  /** 一个批注任务（侧栏改写 / 改一页版面文字）提交了 —— 从这里（含排队）到 `reviewEnd`（任务结束：成功 / 失败 / 取消） */
  reviewStart(key: string, run: { session: string; file: string }): void {
    this.reviews.set(key, { kind: 'job', session: run.session, file: pathKey(run.file), at: this.now() });
  }

  reviewEnd(key: string): void {
    const r = this.reviews.get(key);
    if (r && r.endedAt === undefined) r.endedAt = this.now();
  }

  /**
   * Word / PPT 的批注要交给会话改了（备份那一下）。还没有哪一轮认领它：等这条会话**之后真正发出去**的下一条 prompt
   * （`promptSent`）或插进正在跑那一轮的 steer（`steered`）认领，那一轮做完（`promptFinished`）就结束。
   * 会话正忙时提交的：正在跑的那一轮是之前就开始的，**不认领**，它结束了也不影响这一条。
   */
  handoffStart(key: string, run: { session: string; file: string }): void {
    this.reviews.set(key, { kind: 'handoff', session: run.session, file: pathKey(run.file), at: this.now() });
  }

  /**
   * 收到一条要发的 prompt（还没发）。返回一张票：**真正发出去**时调 `promptSent`，不管成没成都在最后调 `promptFinished`。
   * 发之前就被拒掉的（会话正忙、压缩中…）只有 begin / finish、没有 sent —— 什么都不动：不认领批注，不收正在跑那一轮的命令。
   */
  beginPrompt(session: string): PromptTicket {
    return { session };
  }

  /** 这张票的 prompt 真的发出去了：之前交过来、还没被认领的批注由这一轮处理（重发不会再认领一次） */
  promptSent(t: PromptTicket): void {
    if (t.id !== undefined) return;
    const id = ++this.seq;
    t.id = id;
    this.running.set(t.session, [...(this.running.get(t.session) || []), id]);
    for (const r of this.reviews.values()) {
      if (r.session === t.session && r.kind === 'handoff' && r.endedAt === undefined && r.claimedBy === undefined) r.claimedBy = id;
    }
  }

  /** 一条消息插进了正在跑的那一轮（steer 成功）：还没被认领的批注由正在跑的这一轮处理 */
  steered(session: string): void {
    const ids = this.running.get(session) || [];
    const id = ids[ids.length - 1];
    if (id === undefined) return;
    for (const r of this.reviews.values()) {
      if (r.session === session && r.kind === 'handoff' && r.endedAt === undefined && r.claimedBy === undefined) r.claimedBy = id;
    }
  }

  /**
   * 这张票的 prompt 结束了（成功 / 失败）。**没真正发出去的**（发之前被拒）什么都不做；发出去的：它认领的批注到此结束，
   * 这条会话还开着的命令也收尾（这一轮都完了）。
   */
  promptFinished(t: PromptTicket): void {
    const id = t.id;
    if (id === undefined) return;
    const now = this.now();
    for (const r of this.reviews.values()) if (r.claimedBy === id && r.endedAt === undefined) r.endedAt = now;
    const left = (this.running.get(t.session) || []).filter((x) => x !== id);
    if (left.length) this.running.set(t.session, left); else this.running.delete(t.session);
    this.sessionTurnEnded(t.session);
  }

  /** 这份文件的这次变化能不能归到某条会话正在做的事上（不能 = null） */
  attribute(file: string): { by: 'command' | 'review'; session: string } | null {
    const now = this.now();
    this.prune(now);
    const fk = pathKey(file);
    for (const r of this.reviews.values()) {
      if (r.file === fk && this.reviewLive(r, now)) return { by: 'review', session: r.session };
    }
    const f = norm(file);
    const base = f.slice(f.lastIndexOf('/') + 1);
    const dir = f.slice(0, f.lastIndexOf('/'));
    for (const c of this.commands.values()) {
      if (!this.commandLive(c, now)) continue;
      if (c.roots.some((r) => { const n = norm(r); return !!n && (f === n || f.startsWith(n + '/')); })) return { by: 'command', session: c.session };
      const t = norm(c.text);
      if (t && (mentions(t, base) || mentions(t, dir))) return { by: 'command', session: c.session };
    }
    return null;
  }

  /** 命令此刻还算不算数：在跑（没超过上限）、或者结束不到 graceMs */
  private commandLive(c: CommandRun, now: number): boolean {
    const end = c.endedAt ?? (!c.owned && now - c.startedAt >= COMMAND_MAX_MS ? c.startedAt + COMMAND_MAX_MS : undefined);
    return end === undefined || now - end <= this.graceMs;
  }

  private reviewLive(r: ReviewRun, now: number): boolean {
    if (r.endedAt !== undefined) return now - r.endedAt <= this.graceMs;
    const cap = r.kind === 'handoff' && r.claimedBy === undefined ? REVIEW_MAX_MS : REVIEW_JOB_MAX_MS;
    return now - r.at < cap;
  }

  private prune(now: number): void {
    /* 清掉的命令记成「已结束」（含一直没收尾、超过上限的那种），晚到的更新不让它复活 */
    for (const [k, c] of this.commands) if (!this.commandLive(c, now)) { this.commands.delete(k); this.markCommandDone(k); }
    for (const [k, r] of this.reviews) if (!this.reviewLive(r, now)) this.reviews.delete(k);
  }
}

/**
 * 一次变化的最终判定：哈希对得上（`WriteLedger.classify`）先认 —— `by: 'hash'`；对不上再看有没有会话正在跑命令 / 处理批注。
 */
export function decideOrigin(byHash: ChangeOrigin, activity: OriginActivity, file: string): OriginVerdict {
  if (byHash === 'kirolex') return { origin: 'kirolex', by: 'hash' };
  const a = activity.attribute(file);
  return a ? { origin: 'kirolex', by: a.by, session: a.session } : { origin: 'external' };
}

/** 主日志的那一行（下次能直接查）：`[write-origin] <path> origin=… by=… session=…` 里 `[write-origin]` 之后那部分 */
export function originLogLine(file: string, v: OriginVerdict): string {
  return `${file} origin=${v.origin} by=${v.by ?? 'none'} session=${v.session ?? '-'}`;
}

/** 命令类工具调用的命令全文（rawInput 里的 command —— 字符串或 argv 数组 —— 没有就用标题） */
export function commandTextOf(rawInput: any, title?: string): string {
  const c = rawInput?.command ?? rawInput?.cmd ?? rawInput?.script;
  const text = Array.isArray(c) ? c.map(String).join(' ') : typeof c === 'string' ? c : '';
  return [text, title || ''].filter(Boolean).join('\n');
}
