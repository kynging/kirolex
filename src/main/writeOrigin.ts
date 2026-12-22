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
 *   - 跑命令（execute）不知道它会写什么、写成什么样 —— **不认**，它造成的变化按外部修改处理。
 *     模型命令跑着的时候你在别的编辑器里改了文件，同样是对不上 → 提示，不会被当成 KiroLex 写的直接重载。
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
