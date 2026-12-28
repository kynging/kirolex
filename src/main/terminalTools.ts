/**
 * **「终端工具」**（终端窗口 ⋯ 菜单里那一项）—— 通用配置，不写任何具体工具的专用代码。
 *
 * 每一项 = 名字、检查命令、安装命令、提示文字。打开终端时对每项在远端跑一次检查命令（另一条一次性 ssh，
 * 静默、不进终端画面），退出码 0 = 已装；没装的显示「未安装 · 安装」。点安装先弹框给出**安装命令全文**，
 * 用户确认后才在这个终端里执行（用户看得见输出）。
 *
 * 配置只存本机 `~/.kirolex/terminal-tools.json`（不在 S3 同步白名单里，不跨电脑），初始为空，不内置任何工具。
 *
 * 「确认后才执行」由 `InstallGate` 在主进程里守：渲染层先 `request` 拿到一张一次性的票（连同要执行的全文），
 * 弹框确认后拿票来 `confirm`，主进程才把**票上那份**命令写进终端。不经确认（没有票 / 票过期 / 票用过）什么都不写。
 *
 * 纯模块：不 import electron，路径作为参数传入。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

export interface TerminalTool {
  id: string;
  name: string;
  /** 远端跑，退出码 0 = 已装。空 = 不检查（状态未知，照样能点安装）。 */
  checkCommand: string;
  installCommand: string;
  hint: string;
}

export const MAX_TOOLS = 50;
const MAX_FIELD = 4000;

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** 坏项丢掉：名字和安装命令必须有；字段裁到上限；id 缺 / 重复就补一个。 */
export function normalizeTools(raw: unknown): TerminalTool[] {
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.tools) ? (raw as any).tools : [];
  const out: TerminalTool[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const field = (k: string) => String((item as any)[k] ?? '').slice(0, MAX_FIELD);
    const name = field('name').trim();
    const installCommand = field('installCommand').trim();
    if (!name || !installCommand) continue;
    let id = field('id').trim();
    if (!ID_RE.test(id) || seen.has(id)) id = `t_${crypto.randomBytes(6).toString('hex')}`;
    seen.add(id);
    out.push({ id, name, checkCommand: field('checkCommand').trim(), installCommand, hint: field('hint').trim() });
    if (out.length >= MAX_TOOLS) break;
  }
  return out;
}

export function terminalToolsFile(home: string): string {
  return path.join(home, '.kirolex', 'terminal-tools.json');
}

/** 没有文件 / 坏文件 = 空列表（初始就是空的）。 */
export function readTerminalTools(file: string): TerminalTool[] {
  try { return normalizeTools(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { return []; }
}

/** 写临时文件 + rename。返回规范化之后真正存下的那份。 */
export function writeTerminalTools(file: string, raw: unknown): TerminalTool[] {
  const tools = normalizeTools(raw);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ tools }, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return tools;
}

function shq(s: string): string { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

/** 一行一项的检查结果标记。 */
const CHECK_MARK = 'KIROLEX_TOOL';

/**
 * 所有检查命令拼成**一个**脚本（一条 ssh 跑完，SSM 下少握手几次）：每项在自己的 `bash -lc` 里跑
 * （登录 shell 才找得到 ~/.local/bin 里装的东西），输出全部丢掉，只打 `KIROLEX_TOOL <序号> <退出码>`。
 * 有 `timeout` 就每项限 20 秒，免得一条卡住的检查拖住整张表。没有检查命令的项不在里面。
 */
export function toolsCheckScript(tools: TerminalTool[]): string {
  const lines = ['T=""; command -v timeout >/dev/null 2>&1 && T="timeout 20"'];
  tools.forEach((tool, i) => {
    if (!tool.checkCommand) return;
    lines.push(`$T bash -lc ${shq(tool.checkCommand)} </dev/null >/dev/null 2>&1; echo "${CHECK_MARK} ${i} $?"`);
  });
  return lines.join('\n');
}

export type ToolStatus = 'installed' | 'missing' | 'unknown';

/** 检查脚本的输出 → 每项的状态（按 id）。没出现在输出里的（没检查命令 / 连不上）是 unknown。 */
export function parseToolChecks(out: string, tools: TerminalTool[]): Record<string, ToolStatus> {
  const res: Record<string, ToolStatus> = {};
  for (const tool of tools) res[tool.id] = 'unknown';
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = new RegExp(`^${CHECK_MARK} (\\d+) (\\d+)\\s*$`).exec(line.trim());
    if (!m) continue;
    const tool = tools[Number(m[1])];
    if (tool) res[tool.id] = Number(m[2]) === 0 ? 'installed' : 'missing';
  }
  return res;
}

/**
 * 安装前必须确认。`request` 只发票、不执行；`confirm` 凭票执行票上那份命令（`run` 是往终端里写的那个函数），
 * 一张票只能用一次、`ttlMs` 后作废。
 */
export class InstallGate {
  private readonly tickets = new Map<string, { command: string; at: number }>();
  private readonly run: (command: string) => boolean;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(run: (command: string) => boolean, opts: { ttlMs?: number; now?: () => number } = {}) {
    this.run = run;
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  request(tool: TerminalTool | undefined): { token: string; command: string; name: string } | null {
    if (!tool?.installCommand) return null;
    const token = crypto.randomBytes(16).toString('hex');
    this.tickets.set(token, { command: tool.installCommand, at: this.now() });
    return { token, command: tool.installCommand, name: tool.name };
  }

  /** 用户在确认框里点了「安装」。票不对 / 过期 / 用过 → false，什么都不写。 */
  confirm(token: unknown): boolean {
    const key = String(token || '');
    const ticket = this.tickets.get(key);
    this.tickets.delete(key);
    if (!ticket || this.now() - ticket.at > this.ttlMs) return false;
    /* 一行一条命令、回车执行；多行的安装命令每行都是一次回车，和用户自己粘贴进去一样 */
    return this.run(`${ticket.command.replace(/\r?\n/g, '\r')}\r`);
  }

  /** 用户在确认框里点了取消：作废那张票。 */
  cancel(token: unknown): void {
    this.tickets.delete(String(token || ''));
  }
}
