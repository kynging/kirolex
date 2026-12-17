/**
 * **存量清理：记录里的凭证**（设置 → 会话 →「清理记录里的凭证」、控制入口 `POST /redact {dryRun}`）。
 *
 * 写入前脱敏（redact.ts）只管以后写的；这里把已经在盘上的那些遮掉。范围和写入前脱敏**完全一样**，只限 KiroLex 自己的记录：
 *   sessions/<id>/{transcript.jsonl, events.jsonl(.1), history.md, last-injection.md}、logs/、failures/、pastes/、draft-pastes.json。
 * **不碰**：会话 files/、attachments/、memory/、config.json、工作目录 —— 用户的交付物和用户自己记下的东西。
 *
 * 先 dryRun 预览（每个文件几处、每处遮前 / 遮后前 6 个字符），确认后执行。执行时每个要改的文件先**原样抄一份**到
 * `~/.kirolex/trash/redact-<时间>/<相对路径>`，再 tmp + rename 写回遮过的版本。
 *
 * 读 → 遮 → 写在**同一段同步代码里**（中间没有 await）：transcript / 日志的追加也都在主进程同步写，所以不会有一行
 * 在读和写之间插进来又被覆盖掉。文件之间让出事件循环（`yieldFn`），几百个文件不会一次把主进程卡住。
 *
 * transcript 只改有凭证的那几行、行的 id 和顺序不变 —— 同步看到的就是「这几行内容变了」，按正常增量逻辑
 * put 替换（sessionLog.diffEntries），不会整份重传。
 *
 * 纯 fs，不 import electron；根目录作为参数传入（测试用临时目录）。
 */
import fs from 'fs';
import path from 'path';
import { redactFileText, type RedactHit, type RedactOptions } from './redact.ts';

/** 会话目录里归 KiroLex 自己的记录（files/ 等其余一律不碰） */
export const SESSION_RECORD_FILES = ['transcript.jsonl', 'events.jsonl', 'events.jsonl.1', 'history.md', 'last-injection.md'] as const;
/** 整个目录都是 KiroLex 自己的记录 */
export const RECORD_DIRS = ['logs', 'failures', 'pastes'] as const;
export const RECORD_ROOT_FILES = ['draft-pastes.json'] as const;

/** 每个文件最多给几条预览（汇总里的 hits 仍是全部处数） */
export const MAX_SAMPLES_PER_FILE = 20;
/** 比这大的文件不读（kiro-cli trace 那种十几 GB 的不在范围里；我们自己的记录到不了这么大） */
export const MAX_FILE_BYTES = 256 * 1024 * 1024;

export interface SweepFile {
  /** 相对 ~/.kirolex 的路径（`/` 分隔） */
  rel: string;
  hits: number;
  samples: Array<Pick<RedactHit, 'rule' | 'before' | 'after'>>;
}

export interface SweepSummary {
  ok: boolean;
  dryRun: boolean;
  /** 看了多少个文件 */
  scanned: number;
  /** 会改（dryRun）/ 改了的文件 */
  files: SweepFile[];
  totalFiles: number;
  totalHits: number;
  /** 执行时：原文件备份在哪（相对 ~/.kirolex 的绝对路径）；dryRun 没有 */
  backupDir?: string;
  /** 改到了哪些会话的 transcript（index.ts 据此让界面重读、刷新 history） */
  sessions: string[];
  errors: Array<{ rel: string; error: string }>;
}

export interface SweepOptions extends RedactOptions {
  dryRun: boolean;
  now?: number;
  /** 这条会话不碰（KiroLex Advanced 的会话：那边自己管） */
  skipSession?: (id: string) => boolean;
  /** 文件之间让出事件循环 */
  yieldFn?: () => Promise<void>;
}

function walkFiles(dir: string, out: string[], depth = 0): void {
  if (depth > 8) return;
  let ents: fs.Dirent[] = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(abs, out, depth + 1);
    else if (e.isFile() && !e.name.endsWith('.tmp')) out.push(abs);
  }
}

/** 要看的文件（绝对路径）。只列范围内的，files/、attachments/、memory/ 不会出现在这里。 */
export function sweepTargets(root: string, skipSession?: (id: string) => boolean): string[] {
  const out: string[] = [];
  const sdir = path.join(root, 'sessions');
  let ids: string[] = [];
  try { ids = fs.readdirSync(sdir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* 没有会话 */ }
  for (const id of ids.sort()) {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) continue;
    if (skipSession?.(id)) continue;
    for (const name of SESSION_RECORD_FILES) {
      const abs = path.join(sdir, id, name);
      try { if (fs.statSync(abs).isFile()) out.push(abs); } catch { /* 没有这份 */ }
    }
  }
  for (const d of RECORD_DIRS) walkFiles(path.join(root, d), out);
  for (const f of RECORD_ROOT_FILES) {
    const abs = path.join(root, f);
    try { if (fs.statSync(abs).isFile()) out.push(abs); } catch { /* 没有 */ }
  }
  return out;
}

function stampOf(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

const relOf = (root: string, abs: string): string => path.relative(root, abs).split(path.sep).join('/');

export async function redactSweep(root: string, opts: SweepOptions): Promise<SweepSummary> {
  /* 没明确传规则开关 = undefined：沿用 setRedactionConfig 设的（config.json 的 redaction.disabledRules），和写入前脱敏同一套 */
  const ro: RedactOptions | undefined = opts.disabled ? { disabled: opts.disabled } : undefined;
  const files: SweepFile[] = [];
  const errors: SweepSummary['errors'] = [];
  const sessions = new Set<string>();
  const targets = sweepTargets(root, opts.skipSession);
  const backupDir = opts.dryRun ? undefined : path.join(root, 'trash', `redact-${stampOf(opts.now ?? Date.now())}`);
  let totalHits = 0;
  for (const abs of targets) {
    if (opts.yieldFn) await opts.yieldFn();
    const rel = relOf(root, abs);
    try {
      /* —— 从这里到 rename 之间不许有 await（见文件头） —— */
      const st = fs.statSync(abs);
      if (st.size > MAX_FILE_BYTES) { errors.push({ rel, error: `skipped: ${st.size} bytes` }); continue; }
      const raw = fs.readFileSync(abs);
      const text = raw.toString('utf-8');
      /* 不是合法 UTF-8 的（二进制 / 别的编码）不碰：按 utf-8 解再写回去会把它改坏 */
      if (!Buffer.from(text, 'utf-8').equals(raw)) continue;
      const r = redactFileText(path.basename(abs), text, ro);
      if (!r.hits.length) continue;
      files.push({ rel, hits: r.hits.length, samples: r.hits.slice(0, MAX_SAMPLES_PER_FILE).map(({ rule, before, after }) => ({ rule, before, after })) });
      totalHits += r.hits.length;
      const m = /^sessions\/([^/]+)\/transcript\.jsonl$/.exec(rel);
      if (m) sessions.add(m[1]);
      if (opts.dryRun || !backupDir) continue;
      const bak = path.join(backupDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.writeFileSync(bak, raw);
      const tmp = `${abs}.redact-${process.pid}.tmp`;
      fs.writeFileSync(tmp, r.text, 'utf-8');
      fs.renameSync(tmp, abs);
    } catch (err: any) {
      errors.push({ rel, error: String(err?.message || err) });
    }
  }
  return {
    ok: errors.length === 0,
    dryRun: opts.dryRun,
    scanned: targets.length,
    files,
    totalFiles: files.length,
    totalHits,
    ...(backupDir && files.length ? { backupDir } : null),
    sessions: [...sessions],
    errors,
  };
}
