/**
 * **本机控制入口** —— 给 agent-board 的「拉取并重启」用：让外部工具请 KiroLex 走正常流程退出。
 *
 * 只听 127.0.0.1 的一个随机端口；端口、token、pid 写在 `~/.kirolex/control.json`，退出时删掉。
 *
 * - `GET /ping`  → 200 `{"ok":true,"pid":…,"busy":<忙的会话数>}`，等待退出期间再加 `"pendingQuit":true`，
 *   等待刷新期间加 `"pendingReload":true`。不要 token。
 * - `POST /quit` → 要 `Authorization: Bearer <token>`，否则 401。
 *   - 没有会话在跑 → 202 `{"quitting":true}`，然后调 `onQuit`。
 *   - 有 → 202 `{"quitting":false,"waiting":<数量>}`，进入「等待退出」：`onPendingChange(true)` 让 index.ts
 *     停掉排队消息和定时 / 循环任务的新一轮，每秒查一次，全部空下来再调 `onQuit`。
 *   - `?force=1` → 不等，直接 `onQuit`（备用）。
 * - `POST /reload` → 要 token。**只重新加载窗口**（更新只改了界面时用），规则和 `/quit` 一样：
 *   - 没有会话在跑 → 200 `{"ok":true}`，然后调 `onReload`。
 *   - 有 → 202 `{"reloading":false,"waiting":<数量>}`，进入「等待刷新」（同一套等待：停掉新一轮），
 *     全部空下来先 `onPendingChange(false)` 恢复，再调 `onReload`。
 *   - `?force=1` → 不等，也是 200 `{"ok":true}`。
 *   - 已经在等退出 → 照样回等待（反正要退了）；在等刷新时来了 `/quit` → 改成等退出。
 *   - 没传 `onReload` → 501。
 *   会话、kiro-cli 进程都在主进程里，刷新不碰它们；界面状态靠 ui-state.json 恢复。
 * - `POST /quit/cancel` → 要 token。取消等待（退出或刷新都算），`onPendingChange(false)` 恢复排队和定时任务。
 * - **读会话 / 发消息**（`controlSessions.ts`，全部要 token；设置里的开关关着时一律 403 `{error:'disabled'}`）：
 *   - `GET /sessions[?q=]` → 会话列表（不含消息内容）；
 *   - `GET /sessions/:id/tail?n=10` → 最近 n 条（≤50），正文截到 8000 字，工具调用只给一行标题；
 *   - `GET /sessions/:id/status` → `{busy, turnStartedAt, queued, lastMessageAt}`；
 *   - `POST /sessions/:id/send` `{text, mode?:'auto'|'next'}` → 交给界面按 Enter 的同一套路由发
 *     （`{accepted:true, messageId, routed:'sent'|'steer'|'queued'}`）；界面没就绪 503 `{error:'ui-not-ready'}`。
 *   - `POST /sessions/:id/new-backend` → 换新的后端会话（和 EmptyResponse / 「写成文字」反复发作同一套，上下文带过去），
 *     `{ok:true, backendSessionId}`；这一轮还在跑 409 `{error:'busy'}`，换不了 502 `{error:'swap-failed'}`。
 *   - `POST /sessions/:id/answer` `{questionId?, action?:'accept'|'decline', answers?}` → 回答模型的提问（tail 里
 *     `role:'question'`、`[question pending]` 的那条），`{ok:true, questionId, status}`；没有挂着的 404 `{error:'no-question'}`，
 *     挂着好几张又没给 questionId 409 `{error:'ambiguous'}`，答案不合要求 400 `{error:'invalid', missing, invalid}`。
 *   会话不存在 / KiroLex Advanced 的会话 → 404。日志只记路由、会话 id、字数，不记正文、不记 token。
 * - **云端备份**（要 token；没传 `s3` = 404）：
 *   - `POST /s3/migrate` `{ids?: string[]}` → 把桶里的会话备份迁到新格式（增量日志 + 快照），等跑完回汇总
 *     `{ok, migrated, skipped, failed:[{id, why}]}`；
 *   - `POST /s3/migrate-encrypted` `{deleteV1?: boolean, onlyStray?: boolean}` → 客户端加密：把 v1/ 明文逐个加密迁到 v2/（下载回来解密比对），
 *     `deleteV1:true` = 全部核对通过后删 v1 明文（任何一个不通过就一个都不删）；回 `{ok, migrated, skipped, failed:[{key, why}], deleted?}`；
 *   - `GET /s3/sessions/:id/export` → 这条会话云上那份（快照 + log 重放、解压后）的明文 transcript JSONL（`text/plain`）；
 *     还是老格式 404 `{error:'old-format'}`。
 * - **外部 MCP 客户端**（`/ext-mcp/…`，要 token；没传 `extMcp` = 404）：kirolex-mcp（Amazon Quick 本地连接器）读 / 搜 / 发消息，
 *   开关 `extMcpRead` / `extMcpSend`（默认关），见 `handleExtMcp` 和 docs/CONTROL_ENTRY.md。
 * - `POST /redact` `{dryRun?: boolean}`（要 token；没传 `redact` = 404）→ 清理记录里的凭证（redactSweep.ts），缺省 / `dryRun:true` 只预览不改；
 *   回和设置页同一份汇总 `{ok, dryRun, scanned, files:[{rel, hits, samples}], totalFiles, totalHits, backupDir?, sessions, errors}`。
 * - 其它一律 404。
 *
 * **用户正在用的会话不能被打断** —— 所以默认是等，不是退。
 *
 * `onQuit` 由 index.ts 传进来，就是托盘「Quit」那条路径（`isQuitting = true; app.quit()`），
 * 这样 `before-quit` 会照常断开每条 kiro-cli 会话、释放会话锁 —— 不能 `process.exit`。
 *
 * 这里不 import electron，单测能直接起。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { blocksQuit, type BusySession } from './busySessions.ts';
import {
  checkAnswerBody, checkSendBody, filterByTitle, parseTailCount, tailEntries,
  type AnswerBodyCheck, type ControlAnswerResult, type ControlRouted, type ControlSendMode, type ControlSessionSummary, type ControlTailEntry, type TranscriptLike,
} from './controlSessions.ts';
import { searchSessions } from './sessionSearch.ts';
import { contextWindow } from './contentSearch.ts';
import { parseSince } from './sessionCalls.ts';
import {
  EXT_LIST_MAX, checkExtSendArgs, extMcpHeader, waitForExtReply,
  type ExtApp, type ExtMcpExtraTool, type ExtSessionSummary, type ExtWaitOutcome,
} from './extMcp.ts';
import { EXT_MCP_TOOLS } from './extMcpTools.ts';

export const CONTROL_FILE = path.join(os.homedir(), '.kirolex', 'control.json');
export const QUIT_POLL_MS = 1000;

/* ───────────────────────── 等待退出 / 刷新 ───────────────────────── */

export interface QuitCoordinatorOptions {
  onQuit: () => void;
  /** `POST /reload`：让所有窗口重新加载界面（index.ts 里是 `webContents.reloadIgnoringCache()`） */
  onReload?: () => void;
  /** 现在忙的会话；默认谁都不忙 */
  getBusy?: () => BusySession[];
  /** 进入 / 离开「等待」—— index.ts 据此暂停 / 恢复排队和定时任务 */
  onPendingChange?: (pending: boolean) => void;
  pollMs?: number;
  log?: (msg: string) => void;
}

export type QuitDecision = { quitting: true } | { quitting: false; waiting: number };
export type ReloadDecision = { reloading: true } | { reloading: false; waiting: number };
export type PendingAction = 'quit' | 'reload';

export interface QuitCoordinator {
  /** `force` 时不等 */
  request: (force?: boolean) => QuitDecision;
  /** 等所有会话空下来再刷新窗口；`force` 时不等 */
  requestReload: (force?: boolean) => ReloadDecision;
  /** 取消等待（退出或刷新）；返回之前是不是在等 */
  cancel: () => boolean;
  /** 在等（退出或刷新） */
  readonly pending: boolean;
  /** 在等的是哪一个 */
  readonly pendingAction: PendingAction | null;
  /** 已经调过 onQuit 了 */
  readonly quitting: boolean;
  /** 停掉计时器（不调任何回调） */
  dispose: () => void;
}

export function createQuitCoordinator(opts: QuitCoordinatorOptions): QuitCoordinator {
  const getBusy = opts.getBusy ?? (() => []);
  const pollMs = opts.pollMs ?? QUIT_POLL_MS;
  const log = opts.log ?? (() => {});
  let timer: NodeJS.Timeout | null = null;
  let action: PendingAction | null = null;
  let quitting = false;

  /** 真的还在跑、要等的那些 —— 判不出来就当它在忙（宁可多等一秒，不能打断） */
  const blocking = (): number => {
    try { return getBusy().filter(blocksQuit).length; } catch { return 1; }
  };
  const stopTimer = () => { if (timer) { clearInterval(timer); timer = null; } };
  const setAction = (next: PendingAction | null) => {
    const was = action !== null;
    action = next;
    if (was === (next !== null)) return;
    try { opts.onPendingChange?.(next !== null); } catch { /* 回调不该挡住退出 */ }
  };
  const quitNow = () => {
    if (quitting) return;
    quitting = true;
    stopTimer();
    // 先让 202 发出去再退
    setImmediate(() => { try { opts.onQuit(); } catch { /* 退出路径不抛 */ } });
  };
  /** 刷新完就回到平常：先恢复排队和定时任务（新界面起来时读到的是「没在等」），再刷新 */
  const reloadNow = () => {
    stopTimer();
    setAction(null);
    setImmediate(() => { try { opts.onReload?.(); } catch (err: any) { log(`reload failed: ${err?.message || err}`); } });
  };
  const startWaiting = (next: PendingAction) => {
    setAction(next);
    if (timer) return;
    timer = setInterval(() => {
      if (blocking() > 0) return;
      log(`all sessions idle -> ${action}`);
      if (action === 'quit') quitNow(); else reloadNow();
    }, pollMs);
    timer.unref?.();
  };

  return {
    request(force = false) {
      if (quitting) return { quitting: true };
      const waiting = blocking();
      if (force || waiting === 0) {
        log(`quit ${force ? 'forced' : 'requested, nothing busy'} -> quitting`);
        quitNow();
        return { quitting: true };
      }
      log(`quit requested, ${waiting} session(s) busy -> waiting`);
      startWaiting('quit');   // 在等刷新的话改成等退出
      return { quitting: false, waiting };
    },
    requestReload(force = false) {
      const waiting = blocking();
      if (quitting) return { reloading: false, waiting };
      if (action === 'quit') {
        log('reload requested while waiting to quit -> keep waiting to quit');
        return { reloading: false, waiting: Math.max(waiting, 1) };
      }
      if (force || waiting === 0) {
        log(`reload ${force ? 'forced' : 'requested, nothing busy'} -> reloading`);
        reloadNow();
        return { reloading: true };
      }
      log(`reload requested, ${waiting} session(s) busy -> waiting`);
      startWaiting('reload');
      return { reloading: false, waiting };
    },
    cancel() {
      if (action === null || quitting) return false;
      const was = action;
      stopTimer();
      setAction(null);
      log(`pending ${was} cancelled`);
      return true;
    },
    get pending() { return action !== null; },
    get pendingAction() { return action; },
    get quitting() { return quitting; },
    dispose: stopTimer,
  };
}

/* ───────────────────────── HTTP ───────────────────────── */

export interface ControlSessionStatus {
  busy: boolean;
  turnStartedAt: number | null;
  queued: number;
  lastMessageAt: number | null;
}

export type ControlSendResult =
  | { ok: true; messageId: string; routed: ControlRouted; steerFailed?: string }
  | { ok: false; status: number; error: string };

/** `/sessions…` 那几条路由的数据来源，index.ts 注入。会话不存在 / 不许碰（advanced 的）一律当不存在。 */
export interface ControlSessionAccess {
  /** 设置里的开关（默认关）。每次请求都现读 */
  enabled: () => boolean;
  list: () => ControlSessionSummary[];
  exists: (id: string) => boolean;
  tail: (id: string, n: number) => ControlTailEntry[];
  status: (id: string) => ControlSessionStatus;
  /** 交给界面按 Enter 的同一套路由发；界面没就绪就 `{ok:false, status:503, error:'ui-not-ready'}` */
  send: (id: string, text: string, mode: ControlSendMode) => Promise<ControlSendResult>;
  /** 换新的后端会话；不传 = 501 */
  newBackend?: (id: string) => Promise<ControlNewBackendResult>;
  /** 回答模型的提问；不传 = 501 */
  answer?: (id: string, body: Extract<AnswerBodyCheck, { ok: true }>) => ControlAnswerResult;
}

export type ControlNewBackendResult =
  | { ok: true; backendSessionId: string }
  | { ok: false; status: number; error: string };

/** `/s3/…` 那几条路由（index.ts 注入）。 */
export interface ControlS3Access {
  migrate: (ids?: string[]) => Promise<unknown>;
  /** 云上那份的明文 transcript；老格式 / 没有 → null */
  exportSession: (id: string) => Promise<string | null>;
  /** 客户端加密：v1 明文迁到 v2 密文 / 删 v1 明文。回 `{ok, migrated, skipped, failed:[{key, why}], deleted?, error?}` */
  migrateEncrypted?: (o: { deleteV1?: boolean; onlyStray?: boolean }) => Promise<unknown>;
}

/**
 * `/ext-mcp/…` 的数据来源（index.ts 注入）—— 外部 MCP 客户端（Amazon Quick 等经 kirolex-mcp）读 / 搜 / 发消息。
 * 和 `/sessions…` 分开：开关不同（`extMcpRead` / `extMcpSend`，都默认关）、发出去的带「📨 来自 Quick（外部 MCP）」来源标记、
 * 能阻塞等回复。会话不存在 / 删了的当不存在。
 */
export interface ExtMcpAccess {
  /** 「允许外部 MCP 客户端读取会话」（默认关）。每次请求现读 */
  readEnabled: () => boolean;
  /** 「允许外部 MCP 客户端发消息」（默认关；依赖读，两个都开才算开） */
  sendEnabled: () => boolean;
  /** 这是哪一版 KiroLex */
  app: () => ExtApp;
  list: () => ExtSessionSummary[];
  get: (id: string) => ExtSessionSummary | null;
  transcript: (id: string) => TranscriptLike[];
  /** 整份记录（含 /clear 之前的）—— read 带 around 时用；不给 = 同 transcript */
  transcriptAll?: (id: string) => TranscriptLike[];
  /** 本机 index.db 内容搜索（同 sessions_search）；不给 = 搜不了 */
  search?: (q: { query: string; limit: number; sessions: string[]; since?: number }) => Promise<Array<{ sessionId: string; messageId: string; role: string; ts: number; snippet: string }>>;
  /** 交给界面按 Enter 的同一套路由发 */
  send: (id: string, text: string, mode: ControlSendMode) => Promise<ControlSendResult>;
  /** 这条会话现在忙不忙（跑着一轮 / 有排队） */
  isBusy: (id: string) => boolean;
  /** 这条会话正在流式生成、还没落盘的回答（只读快照）—— waitReply 超时时带上已生成的部分 */
  liveReply?: (id: string) => string;
  /** `[ext-mcp] tool=… session=… -> …`（不记正文） */
  log: (msg: string) => void;
  now?: () => number;
  /** 等回复时多久看一次（测试调小） */
  pollMs?: number;
  newCallId?: () => string;
  /** 内置 4 个之外的工具（`GET /ext-mcp/tools` 列出、`POST /ext-mcp/call` 分派）；不给 = 没有 */
  tools?: ExtMcpExtraTool[];
}

export interface ControlServerOptions extends QuitCoordinatorOptions {
  /** 写 `{port, token, pid}` 的地方；默认 `~/.kirolex/control.json` */
  file?: string;
  token?: string;
  pid?: number;
  /** 不传 = 没有 `/sessions…` 路由（404） */
  sessions?: ControlSessionAccess;
  /** 不传 = 没有 `/ext-mcp/…` 路由（404） */
  extMcp?: ExtMcpAccess;
  /** 不传 = 没有 `/s3/…` 路由（404） */
  s3?: ControlS3Access;
  /** `POST /redact`：清理记录里的凭证（index.ts 注入 runRedactSweep）。不传 = 404 */
  redact?: (o: { dryRun: boolean }) => Promise<unknown>;
}

export interface ControlServer {
  port: number;
  token: string;
  file: string;
  quit: QuitCoordinator;
  close: () => Promise<void>;
}

/** 常量时间比较，长度不同直接 false */
function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header || '');
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(token);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

/** 请求体上限：20000 字的 UTF-8 加上 JSON 转义也远小于它 */
const MAX_BODY_BYTES = 256 * 1024;

function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (c: Buffer) => {
      if (done) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { done = true; resolve(null); return; }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', () => { if (!done) { done = true; resolve(null); } });
  });
}

/** 和 sessionStore.safeId 同一个形状；别的一律当不存在 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SESSION_ROUTE_RE = /^\/sessions\/([^/]+)\/(tail|status|send|new-backend|answer)$/;

/**
 * `/sessions…`：已过 token。返回 false = 不是这几条路由。
 * 日志只记「路由 + 会话 id + 字数 + 结果」—— 不记正文，不记 token。
 */
async function handleSessions(
  req: http.IncomingMessage, res: http.ServerResponse, u: URL,
  access: ControlSessionAccess, log: (msg: string) => void,
): Promise<boolean> {
  const method = req.method || 'GET';
  const isList = u.pathname === '/sessions';
  const m = SESSION_ROUTE_RE.exec(u.pathname);
  if (!isList && !m) return false;
  const action = isList ? 'list' : m![2];
  const wantMethod = action === 'send' || action === 'new-backend' || action === 'answer' ? 'POST' : 'GET';
  if (method !== wantMethod) return false;
  let enabled = false;
  try { enabled = access.enabled(); } catch { enabled = false; }
  if (!enabled) { send(res, 403, { ok: false, error: 'disabled' }); return true; }
  if (isList) {
    const list = filterByTitle(access.list(), u.searchParams.get('q'));
    log(`GET /sessions -> ${list.length}`);
    send(res, 200, list);
    return true;
  }
  let id = '';
  try { id = decodeURIComponent(m![1]); } catch { id = ''; }
  if (!SESSION_ID_RE.test(id) || !access.exists(id)) {
    log(`${method} /sessions/:id/${action} session=${SESSION_ID_RE.test(id) ? id : '<invalid>'} -> 404`);
    send(res, 404, { ok: false, error: 'not-found' });
    return true;
  }
  if (action === 'tail') {
    const n = parseTailCount(u.searchParams.get('n'));
    log(`GET /sessions/:id/tail session=${id} n=${n}`);
    send(res, 200, access.tail(id, n));
    return true;
  }
  if (action === 'status') {
    send(res, 200, access.status(id));
    return true;
  }
  if (action === 'new-backend') {
    if (!access.newBackend) { send(res, 501, { ok: false, error: 'not-supported' }); return true; }
    let r: ControlNewBackendResult;
    try { r = await access.newBackend(id); } catch { r = { ok: false, status: 500, error: 'swap-failed' }; }
    log(`POST /sessions/:id/new-backend session=${id} -> ${r.ok ? 'ok' : `${r.status} ${r.error}`}`);
    if (!r.ok) send(res, r.status, { ok: false, error: r.error });
    else send(res, 200, { ok: true, backendSessionId: r.backendSessionId });
    return true;
  }
  if (action === 'answer') {
    if (!access.answer) { send(res, 501, { ok: false, error: 'not-supported' }); return true; }
    const rawAnswer = await readBody(req);
    let parsed: unknown = null;
    try { parsed = rawAnswer === null ? null : JSON.parse(rawAnswer); } catch { parsed = null; }
    const checkedAnswer = checkAnswerBody(parsed);
    if (!checkedAnswer.ok) {
      log(`POST /sessions/:id/answer session=${id} -> 400 ${checkedAnswer.error}`);
      send(res, 400, { ok: false, error: checkedAnswer.error });
      return true;
    }
    let r: ControlAnswerResult;
    try { r = access.answer(id, checkedAnswer); } catch { r = { ok: false, status: 500, error: 'answer-failed' }; }
    log(`POST /sessions/:id/answer session=${id} action=${checkedAnswer.action} -> ${r.ok ? r.status : `${r.status} ${r.error}`}`);
    if (!r.ok) send(res, r.status, { ok: false, error: r.error, ...(r.missing ? { missing: r.missing } : null), ...(r.invalid ? { invalid: r.invalid } : null) });
    else send(res, 200, { ok: true, questionId: r.questionId, status: r.status });
    return true;
  }
  const raw = await readBody(req);
  if (raw === null) {
    log(`POST /sessions/:id/send session=${id} -> 413`);
    send(res, 413, { ok: false, error: 'too-large' });
    return true;
  }
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { body = null; }
  const checked = checkSendBody(body);
  if (!checked.ok) {
    log(`POST /sessions/:id/send session=${id} -> 400 ${checked.error}`);
    send(res, 400, { ok: false, error: checked.error });
    return true;
  }
  let result: ControlSendResult;
  try { result = await access.send(id, checked.text, checked.mode); } catch { result = { ok: false, status: 500, error: 'send-failed' }; }
  const chars = checked.text.length;
  if (!result.ok) {
    log(`POST /sessions/:id/send session=${id} chars=${chars} mode=${checked.mode} -> ${result.status} ${result.error}`);
    send(res, result.status, { ok: false, error: result.error });
    return true;
  }
  log(`POST /sessions/:id/send session=${id} chars=${chars} mode=${checked.mode} -> ${result.routed}${result.steerFailed ? ` (steer failed: ${result.steerFailed})` : ''}`);
  send(res, 200, {
    accepted: true, messageId: result.messageId, routed: result.routed,
    ...(result.steerFailed ? { steerFailed: result.steerFailed } : null),
  });
  return true;
}

export function createControlServer(opts: ControlServerOptions): Promise<ControlServer> {
  const file = opts.file ?? CONTROL_FILE;
  const token = opts.token ?? crypto.randomBytes(32).toString('hex');
  const pid = opts.pid ?? process.pid;
  const quit = createQuitCoordinator(opts);
  const busyCount = () => { try { return (opts.getBusy?.() ?? []).length; } catch { return 0; } };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const route = `${req.method} ${u.pathname}`;
    if (route === 'GET /ping') {
      const pend = quit.pendingAction;
      return send(res, 200, {
        ok: true, pid, busy: busyCount(),
        ...(pend === 'quit' ? { pendingQuit: true } : null),
        ...(pend === 'reload' ? { pendingReload: true } : null),
      });
    }
    if (route === 'POST /quit' || route === 'POST /quit/cancel') {
      if (!tokenMatches(req.headers.authorization, token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      if (route === 'POST /quit/cancel') return send(res, 200, { ok: true, cancelled: quit.cancel() });
      const force = ['1', 'true'].includes(u.searchParams.get('force') || '');
      return send(res, 202, quit.request(force));
    }
    if (route === 'POST /reload') {
      if (!tokenMatches(req.headers.authorization, token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      if (!opts.onReload) return send(res, 501, { ok: false, error: 'reload not supported' });
      const force = ['1', 'true'].includes(u.searchParams.get('force') || '');
      const decision = quit.requestReload(force);
      // 立即刷新 → 200 {ok:true}；要等 → 202 {reloading:false, waiting}
      return decision.reloading ? send(res, 200, { ok: true }) : send(res, 202, decision);
    }
    if (opts.s3 && u.pathname.startsWith('/s3/')) {
      if (!tokenMatches(req.headers.authorization, token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      void handleS3(req, res, u, opts.s3, opts.log ?? (() => {})).then((handled) => {
        if (!handled) send(res, 404, { ok: false, error: 'not found' });
      }).catch((err) => { if (!res.headersSent) send(res, 500, { ok: false, error: String(err?.message || err) }); });
      return;
    }
    if (route === 'POST /redact' && opts.redact) {
      if (!tokenMatches(req.headers.authorization, token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      void handleRedact(req, res, opts.redact, opts.log ?? (() => {})).catch((err) => { if (!res.headersSent) send(res, 500, { ok: false, error: String(err?.message || err) }); });
      return;
    }
    if (opts.extMcp && u.pathname.startsWith('/ext-mcp/')) {
      if (!tokenMatches(req.headers.authorization, token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      void handleExtMcp(req, res, u, opts.extMcp).then((handled) => {
        if (!handled) send(res, 404, { ok: false, error: 'not found' });
      }).catch(() => { if (!res.headersSent) send(res, 500, { ok: false, error: 'internal' }); });
      return;
    }
    if (opts.sessions && (u.pathname === '/sessions' || u.pathname.startsWith('/sessions/'))) {
      if (!tokenMatches(req.headers.authorization, token)) return send(res, 401, { ok: false, error: 'unauthorized' });
      void handleSessions(req, res, u, opts.sessions, opts.log ?? (() => {})).then((handled) => {
        if (!handled) send(res, 404, { ok: false, error: 'not found' });
      }).catch(() => { if (!res.headersSent) send(res, 500, { ok: false, error: 'internal' }); });
      return;
    }
    send(res, 404, { ok: false, error: 'not found' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const port = (server.address() as { port: number }).port;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ port, token, pid }), { mode: 0o600 });
      } catch (err) {
        quit.dispose();
        server.close();
        return reject(err);
      }
      let closed: Promise<void> | null = null;
      const close = () => closed ??= new Promise<void>((done) => {
        quit.dispose();
        removeControlFile(file, pid);
        server.close(() => done());
        server.closeAllConnections?.();
      });
      resolve({ port, token, file, quit, close });
    });
  });
}

/* ───────────────────────── /ext-mcp/… ───────────────────────── */

const EXT_SESSION_ROUTE_RE = /^\/ext-mcp\/sessions\/([^/]+)\/(read|send)$/;
const EXT_SEARCH_DEFAULT = 20;
const EXT_SEARCH_MAX = 100;
const EXT_TOOL_OF: Record<string, string> = { list: 'list_sessions', read: 'read_session', search: 'search_sessions', send: 'send_to_session' };

function countParam(raw: string | null, def: number, max: number): number {
  const n = Math.floor(Number(raw));
  if (raw == null || raw === '' || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(1, n));
}

/**
 * `/ext-mcp/…`：已过 token。返回 false = 不是这几条路由。每次调用一行日志 `tool=… session=… -> …`，不记正文、不记 token。
 *   - `GET  /ext-mcp/sessions?q=` → `{ok, app, sessions, more}`（list_sessions）
 *   - `GET  /ext-mcp/sessions/:id/read?n=&around=` → `{ok, app, session, messages}`（read_session，格式同 tail）
 *   - `GET  /ext-mcp/search?query=&sessionId=&since=&limit=` → `{ok, app, hits}`（search_sessions）
 *   - `POST /ext-mcp/sessions/:id/send` `{text, mode?, waitReply?, timeoutSec?}` → `{ok, messageId, routed, wait?}`（send_to_session；
 *     waitReply 时阻塞到这一轮结束 / 超时）
 * 开关关着 403 `read-disabled` / `send-disabled`；已归档 / advanced flow 会话 409 `archived` / `advanced-flow`。
 */
async function handleExtMcp(req: http.IncomingMessage, res: http.ServerResponse, u: URL, access: ExtMcpAccess): Promise<boolean> {
  const method = req.method || 'GET';
  if (u.pathname === '/ext-mcp/tools' || u.pathname === '/ext-mcp/call') return handleExtMcpTools(req, res, u, access);
  const m = EXT_SESSION_ROUTE_RE.exec(u.pathname);
  const route = u.pathname === '/ext-mcp/sessions' ? 'list' : u.pathname === '/ext-mcp/search' ? 'search' : m ? m[2] : null;
  if (!route) return false;
  if (method !== (route === 'send' ? 'POST' : 'GET')) return false;
  const tool = EXT_TOOL_OF[route];
  const log = (session: string, result: string) => { try { access.log(`tool=${tool} session=${session} -> ${result}`); } catch { /* 日志不挡 */ } };
  const on = (f: () => boolean) => { try { return f(); } catch { return false; } };
  if (!on(access.readEnabled)) { log('-', '403 read-disabled'); send(res, 403, { ok: false, error: 'read-disabled' }); return true; }
  const app = access.app();

  if (route === 'list') {
    const all = access.list();
    const hits = searchSessions(all.map((s) => ({ ...s, projectId: s.project ?? undefined })), u.searchParams.get('q') || '').hits;
    const shown = hits.slice(0, EXT_LIST_MAX).map(({ projectId: _p, ...s }) => s);
    log('-', String(shown.length));
    send(res, 200, { ok: true, app, sessions: shown, more: Math.max(0, hits.length - shown.length) });
    return true;
  }

  if (route === 'search') {
    const query = (u.searchParams.get('query') || '').trim();
    const only = (u.searchParams.get('sessionId') || '').trim();
    if (!query) { log(only || '-', '400 empty-query'); send(res, 400, { ok: false, error: 'empty-query' }); return true; }
    if (!access.search) { log(only || '-', '501 search-unavailable'); send(res, 501, { ok: false, error: 'search-unavailable' }); return true; }
    const since = parseSince(u.searchParams.get('since'));
    if (since === 'bad') { log(only || '-', '400 bad-since'); send(res, 400, { ok: false, error: 'bad-since' }); return true; }
    const limit = countParam(u.searchParams.get('limit'), EXT_SEARCH_DEFAULT, EXT_SEARCH_MAX);
    const visible = access.list();
    const byId = new Map(visible.map((s) => [s.id, s]));
    if (only && !byId.has(only)) { log(only, '404 not-found'); send(res, 404, { ok: false, error: 'not-found' }); return true; }
    const hits = await access.search({ query, limit, sessions: only ? [only] : visible.map((s) => s.id), ...(since !== undefined ? { since } : {}) });
    const out = hits.slice(0, limit).map((h) => ({
      sessionId: h.sessionId, title: byId.get(h.sessionId)?.title || 'New Chat', messageId: h.messageId,
      role: h.role, ts: new Date(h.ts).toISOString(), snippet: h.snippet,
    }));
    log(only || '-', String(out.length));
    send(res, 200, { ok: true, app, hits: out });
    return true;
  }

  let id = '';
  try { id = decodeURIComponent(m![1]); } catch { id = ''; }
  const valid = SESSION_ID_RE.test(id);
  const target = valid ? access.get(id) : null;
  if (!target) { log(valid ? id : '<invalid>', '404 not-found'); send(res, 404, { ok: false, error: 'not-found' }); return true; }

  if (route === 'read') {
    const n = parseTailCount(u.searchParams.get('n'));
    const around = (u.searchParams.get('around') || '').trim();
    let messages: ControlTailEntry[];
    if (around) {
      const all = access.transcriptAll ? access.transcriptAll(id) : access.transcript(id);
      const win = contextWindow(all as Array<TranscriptLike & { steerParts?: unknown }>, around, around, n);
      if (!win) { log(id, '404 no-message'); send(res, 404, { ok: false, error: 'no-message' }); return true; }
      messages = tailEntries(win.items, win.items.length);
    } else {
      messages = tailEntries(access.transcript(id), n);
    }
    log(id, String(messages.length));
    send(res, 200, { ok: true, app, session: target, messages });
    return true;
  }

  // send_to_session
  if (!on(access.sendEnabled)) { log(id, '403 send-disabled'); send(res, 403, { ok: false, error: 'send-disabled' }); return true; }
  if (target.archived) { log(id, '409 archived'); send(res, 409, { ok: false, error: 'archived' }); return true; }
  if (target.advancedFlow) { log(id, '409 advanced-flow'); send(res, 409, { ok: false, error: 'advanced-flow' }); return true; }
  const raw = await readBody(req);
  if (raw === null) { log(id, '413 too-large'); send(res, 413, { ok: false, error: 'too-large' }); return true; }
  let body: unknown = null;
  try { body = JSON.parse(raw); } catch { body = null; }
  const checked = checkExtSendArgs(body);
  if (!checked.ok) { log(id, `400 ${checked.error}`); send(res, 400, { ok: false, error: checked.error }); return true; }
  const a = checked.value;
  const now = access.now ?? Date.now;
  const callId = access.newCallId?.() ?? `${now().toString(36)}${crypto.randomBytes(4).toString('hex')}`;
  /* 起点取在发出去之前：发送确认可能晚于落盘（同 session_send） */
  const sentAt = now();
  let r: ControlSendResult;
  try { r = await access.send(id, `${extMcpHeader(callId, a.waitReply)}\n${a.text}`, a.mode); } catch { r = { ok: false, status: 500, error: 'send-failed' }; }
  const meta = `chars=${a.text.length} mode=${a.mode}${a.waitReply ? ` wait=${a.timeoutSec}s` : ''}`;
  if (!r.ok) { log(id, `${r.status} ${r.error} ${meta}`); send(res, r.status, { ok: false, error: r.error }); return true; }
  if (r.steerFailed) {
    log(id, `409 steer-failed ${meta}`);
    send(res, 409, { ok: false, error: 'steer-failed', reason: r.steerFailed, messageId: r.messageId });
    return true;
  }
  if (!a.waitReply) {
    log(id, `${r.routed} ${meta}`);
    send(res, 200, { ok: true, messageId: r.messageId, routed: r.routed });
    return true;
  }
  /* 调用方断开（Quick 取消了这次调用 / kirolex-mcp 退出）就不再等 */
  let gone = false;
  res.on('close', () => { if (!res.writableEnded) gone = true; });
  const outcome: ExtWaitOutcome = await waitForExtReply({
    now, sleep: (ms) => new Promise((done) => { setTimeout(done, ms); }),
    transcript: access.transcript, isBusy: access.isBusy, exists: (sid) => !!access.get(sid), aborted: () => gone,
    ...(access.liveReply ? { liveReply: access.liveReply } : {}),
  }, { id, callId, since: sentAt, timeoutSec: a.timeoutSec, ...(access.pollMs ? { pollMs: access.pollMs } : {}) });
  log(id, `${r.routed} wait=${outcome.status} ${meta}`);
  if (!gone) send(res, 200, { ok: true, messageId: r.messageId, routed: r.routed, wait: outcome });
  return true;
}

const EXT_BUILTIN_NAMES = new Set(EXT_MCP_TOOLS.map((t) => t.name));

/** 注册表里能用的工具（和内置重名的忽略，同名只取第一个） */
function extraTools(access: ExtMcpAccess): ExtMcpExtraTool[] {
  const seen = new Set<string>();
  return (access.tools ?? []).filter((t) => {
    const name = t?.def?.name;
    if (typeof name !== 'string' || !name || EXT_BUILTIN_NAMES.has(name) || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/**
 * 工具清单和扩展工具分派（kirolex-mcp 的 tools/list 和不认识的 tools/call）。同样要 token、同样受读开关约束。
 *   - `GET  /ext-mcp/tools` → `{ok, app, tools}`：内置 4 个（发开关关着时不含 send_to_session）+ 注册表里开关开着的
 *   - `POST /ext-mcp/call` `{name, arguments}` → `{ok, text, isError?}`：没注册 = isError「这个版本的 KiroLex 不支持 <name>」；
 *     工具自己的开关关着 = isError + 它的 disabledHint
 */
async function handleExtMcpTools(req: http.IncomingMessage, res: http.ServerResponse, u: URL, access: ExtMcpAccess): Promise<boolean> {
  const method = req.method || 'GET';
  const isList = u.pathname === '/ext-mcp/tools';
  if (method !== (isList ? 'GET' : 'POST')) return false;
  const log = (tool: string, result: string) => { try { access.log(`tool=${tool} session=- -> ${result}`); } catch { /* 日志不挡 */ } };
  const on = (f: () => boolean) => { try { return f(); } catch { return false; } };
  if (!on(access.readEnabled)) { log(isList ? 'tools/list' : 'call', '403 read-disabled'); send(res, 403, { ok: false, error: 'read-disabled' }); return true; }

  if (isList) {
    const send_ = on(access.sendEnabled);
    const tools = [
      ...EXT_MCP_TOOLS.filter((t) => send_ || t.name !== 'send_to_session'),
      ...extraTools(access).filter((t) => !t.enabled || on(t.enabled)).map((t) => t.def),
    ];
    log('tools/list', String(tools.length));
    send(res, 200, { ok: true, app: access.app(), tools });
    return true;
  }

  const raw = await readBody(req);
  if (raw === null) { log('call', '413 too-large'); send(res, 413, { ok: false, error: 'too-large' }); return true; }
  let body: any = null;
  try { body = JSON.parse(raw); } catch { body = null; }
  const name = typeof body?.name === 'string' ? body.name : '';
  const args = body?.arguments;
  if (!name || (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args)))) {
    log('call', '400 bad-json'); send(res, 400, { ok: false, error: 'bad-json' }); return true;
  }
  const tool = extraTools(access).find((t) => t.def.name === name);
  if (!tool) {
    log(name.slice(0, 80), 'unsupported');
    send(res, 200, { ok: true, isError: true, text: `这个版本的 KiroLex 不支持 ${name}。` });
    return true;
  }
  if (tool.enabled && !on(tool.enabled)) {
    log(name, 'disabled');
    send(res, 200, { ok: true, isError: true, text: tool.disabledHint || `KiroLex 里 ${name} 的开关没开。` });
    return true;
  }
  let out: { text: string; isError?: boolean };
  try { out = await tool.call(args ?? {}); } catch (err: any) { out = { text: `${name} 出错：${String(err?.message || err)}`, isError: true }; }
  log(name, out.isError ? 'error' : 'ok');
  send(res, 200, { ok: true, text: String(out?.text ?? ''), ...(out?.isError ? { isError: true } : {}) });
  return true;
}

async function handleS3(req: http.IncomingMessage, res: http.ServerResponse, u: URL, s3: ControlS3Access, log: (msg: string) => void): Promise<boolean> {
  if (req.method === 'POST' && u.pathname === '/s3/migrate') {
    let body = '';
    for await (const c of req) {
      body += c;
      if (body.length > 1_000_000) { send(res, 413, { ok: false, error: 'too large' }); return true; }
    }
    let ids: string[] | undefined;
    if (body.trim()) {
      try {
        const j = JSON.parse(body);
        if (Array.isArray(j?.ids)) ids = j.ids.filter((x: unknown) => typeof x === 'string' && /^[\w.-]{1,120}$/.test(x));
      } catch { send(res, 400, { ok: false, error: 'invalid json' }); return true; }
    }
    log(`POST /s3/migrate ids=${ids ? ids.length : 'all'}`);
    send(res, 200, await s3.migrate(ids));
    return true;
  }
  if (req.method === 'POST' && u.pathname === '/s3/migrate-encrypted' && s3.migrateEncrypted) {
    let body = '';
    for await (const c of req) {
      body += c;
      if (body.length > 10_000) { send(res, 413, { ok: false, error: 'too large' }); return true; }
    }
    let o: { deleteV1?: boolean; onlyStray?: boolean } = {};
    if (body.trim()) {
      try { const j = JSON.parse(body); o = { deleteV1: j?.deleteV1 === true, onlyStray: j?.onlyStray === true }; } catch { send(res, 400, { ok: false, error: 'invalid json' }); return true; }
    }
    log(`POST /s3/migrate-encrypted deleteV1=${!!o.deleteV1} onlyStray=${!!o.onlyStray}`);
    send(res, 200, await s3.migrateEncrypted(o));
    return true;
  }
  const m = /^\/s3\/sessions\/([\w.-]{1,120})\/export$/.exec(u.pathname);
  if (req.method === 'GET' && m && !/^\.+$/.test(m[1])) {
    log(`GET /s3/sessions/${m[1]}/export`);
    const text = await s3.exportSession(m[1]);
    if (text === null) { send(res, 404, { ok: false, error: 'old-format' }); return true; }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
    return true;
  }
  return false;
}

/** `POST /redact`：body 可空；只有明确 `dryRun:false` 才真改（缺省预览，误调用不改任何文件） */
async function handleRedact(req: http.IncomingMessage, res: http.ServerResponse, redact: (o: { dryRun: boolean }) => Promise<unknown>, log: (msg: string) => void): Promise<void> {
  let body = '';
  for await (const c of req) {
    body += c;
    if (body.length > 10_000) { send(res, 413, { ok: false, error: 'too large' }); return; }
  }
  let dryRun = true;
  if (body.trim()) {
    try { dryRun = JSON.parse(body)?.dryRun !== false; } catch { send(res, 400, { ok: false, error: 'invalid json' }); return; }
  }
  log(`POST /redact dryRun=${dryRun}`);
  send(res, 200, await redact({ dryRun }));
}

/** 只删自己写的那份 —— 另一个实例（比如刚起来的新进程）已经覆盖了的话不动它 */
export function removeControlFile(file: string, pid: number): void {
  try {
    const cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (cur?.pid !== pid) return;
  } catch { /* 读不出来也照删 */ }
  try { fs.rmSync(file, { force: true }); } catch { /* 删不掉就算了 */ }
}
