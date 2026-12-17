/**
 * **会话之间互相调用** —— kirolex-local 上的 `sessions_list` / `sessions_search` / `session_read` / `session_send`（本地会话、远程会话都挂）。
 * `sessions_search` 搜的是本机所有会话的内容（`~/.kirolex/index.db`，见 searchIndex.ts），找到之后用 `session_read` 的 `around` 看上下文。
 *
 * 为什么要有：一条会话想把某件事「转交给专管它的会话」，或者「问另一个会话要它掌握的事实」，原来只能走控制入口的 HTTP
 * （给外部工具用、默认关、要模型自己去读 control.json 里的 token），发了也拿不到对方的回复。这里走主进程，不经控制入口、不要 token。
 *
 *   · `session_send` 的路由和你在输入框按 Enter 一样（界面里的 `steerRoute.enterRoute`：空闲直接发、忙时按对方引擎能力追加 / 排队）；
 *     界面没就绪就进主进程的唤醒队列，对方空了再发。
 *   · `waitReply`：不阻塞这一轮。对方那一轮结束后，把它的回复作为一条新消息唤醒**发起方**（`wakeDispatcher`，同 bg_run）；
 *     超时（默认 30 分钟、上限 2 小时）也唤醒并说明。等待登记落盘，重启后接着等。
 *   · 防循环：消息第一行带 `⟨session:<id> · depth:<n>⟩`。一条会话这一轮是被别的会话叫起来的，它再发出去就是 n+1 层，超过 3 层拒绝；
 *     不许给自己发；同一对会话 1 分钟内最多 10 次。
 *
 * 这里只有参数解释、上限、给模型和给人看的文字；会话从哪来、怎么发、怎么唤醒都由 index.ts 经 `SessionCallsHost` 注入。
 * 纯逻辑，不 import electron。
 */

import { searchSessions } from './sessionSearch.ts';
import { contextWindow } from './contentSearch.ts';
import { CONTROL_SEND_MAX, CONTROL_TAIL_DEFAULT, CONTROL_TAIL_MAX, CONTROL_TEXT_MAX, isAutoContinueMessageId, tailEntries, type ControlRouted, type ControlSendMode, type TranscriptLike } from './controlSessions.ts';
import { tr } from './uiText.ts';

/** A→B→A… 的链最多几层 */
export const CHAIN_MAX_DEPTH = 3;
/** 同一对会话（发起方 → 对方）在窗口里最多几次 */
export const PAIR_RATE = { max: 10, windowMs: 60_000 };
export const REPLY_DEFAULT_TIMEOUT_SEC = 30 * 60;
export const REPLY_MAX_TIMEOUT_SEC = 2 * 60 * 60;
/** `sessions_list` 最多列几条 */
export const LIST_MAX = 50;
/** `sessions_search` 默认 / 最多返回几条 */
export const SEARCH_DEFAULT = 20;
export const SEARCH_MAX = 100;
/** 唤醒发起方的那条回复最多带多少字 */
export const REPLY_TEXT_MAX = CONTROL_TEXT_MAX;
/** 看到对方空下来以后，再确认几次（每次一拍）才算这一轮真的结束了 —— 别在排队消息接上之前的空档里抢跑 */
export const IDLE_CONFIRM_TICKS = 2;

export interface SessionInfo {
  id: string;
  title: string;
  /** 没归到项目就是 undefined */
  projectId?: string;
  /** `kiro` / `claude` / `codex` */
  engine: string;
  /** 运行位置：`null` = 本机，否则是远程机器的显示名 */
  location: string | null;
  busy: boolean;
  archived: boolean;
}

export type SendRouted = ControlRouted;

export interface SessionCallsHost {
  now(): number;
  /** 设置「允许会话之间互相调用」（默认开） */
  enabled(): boolean;
  /** 能看见的会话（没删、不是 KiroLex Advanced 的） */
  list(): SessionInfo[];
  /** 同上，单条；删了 / 不存在 / advanced 的是 null */
  get(id: string): SessionInfo | null;
  transcript(id: string): TranscriptLike[];
  /** 整份记录（含 `/clear` 之前的）—— `session_read` 带 around 时用：sessions_search 搜得到清空之前的消息，上下文也得读得到。不给 = 同 transcript */
  transcriptAll?(id: string): TranscriptLike[];
  /** 按 Enter 的路由发给对方 */
  /** `steerFailed`：要追加进对方正在跑的那一轮，没追加进去 —— 消息在对方会话里标红、等用户选（对方模型**没收到**） */
  send(input: { from: string; to: string; text: string; mode: ControlSendMode }): Promise<{ ok: true; routed: SendRouted; messageId: string; steerFailed?: string } | { ok: false; error: string }>;
  /**
   * 内容搜索（本机索引，按时间倒序）：`sessions` = 只在这些会话里找（调用方按可见性给）。没有这一项 = 搜不了。
   * `ts` 是毫秒；`snippet` 是命中处的一段。
   */
  search?(q: { query: string; limit: number; sessions: string[]; since?: number }): Promise<Array<{ sessionId: string; messageId: string; role: string; ts: number; snippet: string }>>;
  /** 在发起方会话里留一行记录（落盘） */
  note(sessionId: string, text: string): void;
  /** 登记「等对方回复」 */
  watchReply(w: ReplyWatch): void;
}

/* ───────────────────────── 第一行的来源标记 ───────────────────────── */

/**
 * `⟨session:<发起方 id> · depth:<层数>[ · call:<这一次调用的编号>][ · reply]⟩`。
 * `call`：每次 session_send 一个新编号 —— 同一条会话连着发两条一模一样的话（同一层、都要回复）时，
 * 两次等待各认各的那条（`findReply` 按发出去的原文找，原文里带着编号就不会撞）。编号写在正文里，
 * 追加进对方那一轮、排队合并成一条都原样带着。
 */
const TOKEN_RE = /⟨session:([A-Za-z0-9_-]{1,120}) · depth:(\d{1,3})(?: · call:([A-Za-z0-9]{1,40}))?( · reply)?⟩/;

export interface SessionHeader { sessionId: string; depth: number; reply: boolean; /** 这一次调用的编号（老消息没有） */ callId?: string }

function oneLine(s: string, max = 80): string {
  const line = String(s || '').replace(/\s+/g, ' ').trim() || 'New Chat';
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function token(id: string, depth: number, reply = false, callId?: string): string {
  return `⟨session:${id} · depth:${depth}${callId ? ` · call:${callId}` : ''}${reply ? ' · reply' : ''}⟩`;
}

/** 一次 session_send 的编号（只用字母数字，放进来源标记里） */
export function newCallId(now = Date.now()): string {
  return `${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 对方收到的那条消息的第一行：从哪条会话来、第几层、要不要回；`callId` 让每次调用的原文各不相同 */
export function fromHeader(title: string, id: string, depth: number, waitReply: boolean, callId?: string): string {
  return `${tr('📨 From session "{title}"', { title: oneLine(title) })} ${token(id, depth, false, callId)} ${waitReply
    ? tr('— it is waiting for your reply: answer in this turn and the reply goes back to it automatically.')
    : tr('— it is not waiting for a reply; if you need to answer, use session_send.')}`;
}

/** 回复 / 超时唤醒发起方的那条消息的第一行 */
export function replyHeader(title: string, id: string, depth: number): string {
  return `${tr('📨 Reply from session "{title}"', { title: oneLine(title) })} ${token(id, depth, true)}`;
}

/** 只认第一行、以 📨 开头的；别处出现的同样字样不算 */
export function parseHeader(text: unknown): SessionHeader | null {
  const first = String(text ?? '').split('\n', 1)[0];
  if (!first.startsWith('📨')) return null;
  const m = TOKEN_RE.exec(first);
  if (!m) return null;
  return { sessionId: m[1], depth: Number(m[2]) || 0, reply: !!m[4], ...(m[3] ? { callId: m[3] } : {}) };
}

/**
 * 界面用：把第一行拆成「给人看的那半句」（`📨 来自会话「A」`，发送时已按当时的界面语言写好）和正文。
 * 第一行里 `⟨…⟩` 之后那句是写给对方模型的（要不要回），界面不显示。不是这种消息就是 null。
 */
export function splitSessionHeader(text: unknown): { label: string; sessionId: string; reply: boolean; rest: string } | null {
  const h = parseHeader(text);
  if (!h) return null;
  const s = String(text ?? '');
  const nl = s.indexOf('\n');
  const first = nl >= 0 ? s.slice(0, nl) : s;
  const cut = first.indexOf(' ⟨');
  return { label: (cut >= 0 ? first.slice(0, cut) : first).trim(), sessionId: h.sessionId, reply: h.reply, rest: nl >= 0 ? s.slice(nl + 1).trim() : '' };
}

export type SessionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'from'; label: string; sessionId: string; reply: boolean };

/**
 * 界面用：把一条气泡的文字拆成「正文段」和「📨 来源」段，**每一行**以 📨 开头、带来源标记的都算一个来源 ——
 * 「合并排队消息」开着时几张卡片合成一条，第一行是合并说明，别的会话发来的那几张落在中间，每张都要有自己的标签和跳转。
 * 一个来源都没有就是 null（照原样显示）。
 */
export function sessionSegments(text: unknown): SessionSegment[] | null {
  const out: SessionSegment[] = [];
  let buf: string[] = [];
  const flush = () => {
    const t = buf.join('\n').trim();
    if (t) out.push({ kind: 'text', text: t });
    buf = [];
  };
  let found = false;
  for (const line of String(text ?? '').split('\n')) {
    const m = line.startsWith('📨') ? TOKEN_RE.exec(line) : null;
    if (!m) { buf.push(line); continue; }
    found = true;
    flush();
    const cut = line.indexOf(' ⟨');
    out.push({ kind: 'from', label: (cut >= 0 ? line.slice(0, cut) : line).trim(), sessionId: m[1], reply: !!m[4] });
  }
  flush();
  return found ? out : null;
}

/**
 * 一段文字里**任何一行**带的来源标记的最大层数（没有就是 0）。
 *
 * 算层数不能只看第一行：「合并排队消息」开着时，几张排队卡片合成一条，第一行是「[N 条排队消息已合并]」，
 * 别的会话发来的那张（`📨 … ⟨session:… · depth:3⟩`）落在中间 —— 只认第一行就会把第 3 层读成 0，
 * 下一次转发又从第 1 层算起，绕过层数上限。每一行都认是安全的：正文里伪造一个标记只会让层数**更高**（更严），不会更低。
 * （界面上的「📨 来自会话」标签仍只认第一行，见 `parseHeader`。）
 */
export function maxHeaderDepth(text: unknown): number {
  let max = 0;
  for (const line of String(text ?? '').split('\n')) {
    const m = TOKEN_RE.exec(line);
    if (m) max = Math.max(max, Number(m[2]) || 0);
  }
  return max;
}

/**
 * 这条会话**这一轮**是被别的会话叫起来的第几层：看最近那条（不是 KiroLex 提示的）用户消息，
 * 连同折叠进它的追加指令、合并进它的排队消息，取其中最大的层数；不是别的会话来的就是 0。
 */
export function chainDepth(transcript: TranscriptLike[]): number {
  for (let i = transcript.length - 1; i >= 0; i--) {
    const m = transcript[i] as TranscriptLike & { kirolex?: boolean; steerParts?: Array<{ content: string }> };
    if (m.role !== 'user' || m.kirolex) continue;
    const parts = [m.content, ...(Array.isArray(m.steerParts) ? m.steerParts.map((p) => p.content) : [])];
    return Math.max(0, ...parts.map((p) => maxHeaderDepth(p)));
  }
  return 0;
}

/* ───────────────────────── 频率 ───────────────────────── */

export class PairRateLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max = PAIR_RATE.max, windowMs = PAIR_RATE.windowMs) {
    this.max = max;
    this.windowMs = windowMs;
  }
  /** 记一次；超了返回还要等几秒（这一次不记） */
  hit(from: string, to: string, now: number): { ok: true } | { ok: false; retryInSec: number } {
    const key = `${from}→${to}`;
    const kept = (this.hits.get(key) || []).filter((t) => now - t < this.windowMs);
    if (kept.length >= this.max) {
      this.hits.set(key, kept);
      return { ok: false, retryInSec: Math.max(1, Math.ceil((kept[0] + this.windowMs - now) / 1000)) };
    }
    kept.push(now);
    this.hits.set(key, kept);
    return { ok: true };
  }
}

/* ───────────────────────── 参数 ───────────────────────── */

export type SendArgs = { id: string; text: string; mode: ControlSendMode; waitReply: boolean; timeoutSec: number };

export function checkSendArgs(args: any): { ok: true; value: SendArgs } | { ok: false; error: string } {
  const id = typeof args?.id === 'string' ? args.id.trim() : '';
  if (!id) return { ok: false, error: 'session_send 需要 id（对方会话的 id，用 sessions_list 找）' };
  if (typeof args?.text !== 'string' || !args.text.trim()) return { ok: false, error: 'session_send 需要 text（要发的话），不能是空的' };
  const text = args.text.trim();
  if (text.length > CONTROL_SEND_MAX) return { ok: false, error: `text 太长：${text.length} 字，单条最多 ${CONTROL_SEND_MAX} 字。拆成几条，或者写进文件再让对方去读` };
  if (text.startsWith('/')) return { ok: false, error: '不能发斜杠命令（/clear、/stop、/model …）：它们是界面自己的操作，不是消息' };
  const mode = args?.mode === undefined || args?.mode === null || args?.mode === '' ? 'auto' : args.mode;
  if (mode !== 'auto' && mode !== 'next') return { ok: false, error: `mode 只能是 auto 或 next，收到 ${JSON.stringify(args.mode)}` };
  if (args?.waitReply !== undefined && typeof args.waitReply !== 'boolean') return { ok: false, error: 'waitReply 要是 true / false' };
  const t = Number(args?.timeoutSec);
  const timeoutSec = args?.timeoutSec === undefined || args?.timeoutSec === null || !Number.isFinite(t) || t <= 0
    ? REPLY_DEFAULT_TIMEOUT_SEC
    : Math.min(REPLY_MAX_TIMEOUT_SEC, Math.max(60, Math.round(t)));
  return { ok: true, value: { id, text, mode, waitReply: args?.waitReply === true, timeoutSec } };
}

export function readCount(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n)) return CONTROL_TAIL_DEFAULT;
  return Math.min(CONTROL_TAIL_MAX, Math.max(1, n));
}

/* ───────────────────────── 对方的回复 ───────────────────────── */

type Msg = TranscriptLike & { kirolex?: boolean; steerParts?: Array<{ content: string; ts: number }> };

/** 往前多少毫秒也算（发出去和落盘之间的时钟差） */
const SINCE_SLACK_MS = 5000;

/** 一段文字里有没有别的会话发来的来源标记（任何一行；合并排队消息时可能落在中间） */
export function hasSessionHeader(text: unknown): boolean {
  return String(text ?? '').split('\n').some((line) => line.startsWith('📨') && TOKEN_RE.test(line));
}

/**
 * 这段文字是不是发出去的那一条：整段原文还在；或者正文被改过（排队卡片里编辑过、编辑后重跑），
 * 但来源那一行的**调用编号**（同一发起方）还在 —— 编号每次调用都不一样，认它就够了。
 */
export function carriesPayload(text: unknown, payload: string): boolean {
  const s = String(text ?? '');
  if (s.includes(payload)) return true;
  const h = parseHeader(payload);
  if (!h?.callId) return false;
  return s.split('\n').some((line) => {
    if (!line.startsWith('📨')) return false;
    const m = TOKEN_RE.exec(line);
    return !!m && m[1] === h.sessionId && m[3] === h.callId && !m[4];
  });
}

/**
 * 「合并排队消息」那一条的第一行（App.tsx 用 `joinQueuedBatch` + `'[{n} queued messages merged]'`，中文表里是「【已合并 {n} 条排队消息】」），
 * 两种语言都认；`n` = 合进来的非空卡片数。
 */
const MERGED_BATCH_RE = /^(?:\[(\d{1,3}) queued messages merged\]|【已合并 (\d{1,3}) 条排队消息】)\s*$/;

/**
 * 合并的一批里有没有**对方的用户自己排的**卡片：合进来 n 张，带来源标记（📨）的只有 m 张，n > m 就有。
 * 不能按段落切：别的会话发来的正文里也可能有空行，和下一张卡片之间的分隔分不出来；张数是准的。
 */
export function mergedBatchHasOwnItems(text: unknown): boolean {
  const lines = String(text ?? '').split('\n');
  const m = MERGED_BATCH_RE.exec(lines[0] || '');
  if (!m) return false;
  const n = Number(m[1] ?? m[2]) || 0;
  const foreign = lines.filter((line) => line.startsWith('📨') && TOKEN_RE.test(line)).length;
  return n > foreign;
}

/** 带来源标记的消息 id（别的会话 / 控制入口 / 定时 / 后台唤醒 / 循环 / nudge）—— 不是对方的用户自己打的 */
const SOURCED_ID_RE = /^(?:(?:user|steer|queue)_(?:xs|ctl)_|sched_|wake_|loop_|nudge_)/;

/** 对方记录里发出去的那条在哪（最近的那条；重跑过的话就是重跑那条） */
function locatePayload(list: Msg[], payload: string, since: number): number {
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.role !== 'user' || m.kirolex) continue;
    const viaSteer = Array.isArray(m.steerParts) && m.steerParts.some((p) => carriesPayload(p.content, payload) && Number(p.ts) >= since - SINCE_SLACK_MS);
    if (viaSteer || (carriesPayload(m.content, payload) && Number(m.ts) >= since - SINCE_SLACK_MS)) return i;
  }
  return -1;
}

/**
 * 对方记录里那条消息在哪、之后的回复是什么。认的是**发出去的原文**（第一行的来源标记让它独一无二），
 * 发出去之后的 —— 直接发的、追加进那一轮的（折叠在 `steerParts` 里）、排队合并进一条的都认得。
 * `reply`：那条之后、下一条用户消息之前的助手消息正文；KiroLex 提示不算。
 * KiroLex 替这一轮发的续写（`isAutoContinueMessageId`，停止并切换之后的「接着做」）也不算下一条用户消息：它后面的回复同样是这一轮的。
 */
export function findReply(transcript: TranscriptLike[], payload: string, since: number): {
  found: boolean; reply: string; followedByUser: boolean;
  /** 这一轮里对方的用户自己也插了话（Enter 追加进这一轮，或者那条本来是用户的、📨 是追加进去的） */
  interjected?: boolean;
  /** 下一条用户消息是对方的用户自己发的（排队 / 新打的）—— 那是另起的一轮，不算这条的回复 */
  nextByUser?: boolean;
} {
  const list = transcript as Msg[];
  const idx = locatePayload(list, payload, since);
  if (idx < 0) return { found: false, reply: '', followedByUser: false };
  const base = list[idx];
  const parts = [String(base.content || ''), ...(Array.isArray(base.steerParts) ? base.steerParts.map((p) => String(p.content || '')) : [])];
  const ownPart = (p: string) => !!p.trim() && !carriesPayload(p, payload) && !hasSessionHeader(p);
  /* 合并排队消息时这条和用户自己排的拼成了一条 content（整段含着原文，ownPart 认不出来）：按张数认 */
  let interjected = parts.some(ownPart) || mergedBatchHasOwnItems(base.content);
  const out: string[] = [];
  let followedByUser = false;
  let nextByUser = false;
  for (let i = idx + 1; i < list.length; i++) {
    const m = list[i];
    if (m.kirolex) continue;
    if (m.role === 'user' && isAutoContinueMessageId(m.id)) {
      /* 续写那条（KiroLex 发的「接着做」）是这一轮的后半段：它本身不算插话，但续写期间用户 Enter 追加进去的（steerParts）算 */
      if (Array.isArray(m.steerParts) && m.steerParts.some((p) => ownPart(String(p.content || '')))) interjected = true;
      continue;
    }
    if (m.role === 'user') {
      followedByUser = true;
      nextByUser = !SOURCED_ID_RE.test(String(m.id || '')) && !hasSessionHeader(m.content);
      break;
    }
    const body = String(m.content || '').replace(/<hidden>[\s\S]*?<\/hidden>/g, '').trim();
    if (body) out.push(body);
  }
  return { found: true, reply: out.join('\n\n'), followedByUser, ...(interjected ? { interjected } : {}), ...(nextByUser ? { nextByUser } : {}) };
}

/** 「这条消息上次已经开始执行…中途断了…没有自动再发」那条 KiroLex 提示的 `noteGroup` 前缀（index.ts `promptDedupeFor`） */
export const STARTED_NOT_RESENT_GROUP = 'started-not-resent:';

/**
 * 那条消息之后（跨过后面的用户消息）的全部助手正文，以及这一轮是不是**断在半截**：
 * 那条之后有「中途断了、没有自动再发」的提示，而且提示之后对方还没出过字。
 * 重启后主进程内存里的断线记录没了，靠的就是这条落了盘的提示。
 */
export function replyProgress(transcript: TranscriptLike[], payload: string, since: number): { reply: string; cutOff: boolean } {
  const list = transcript as Array<Msg & { noteGroup?: string }>;
  const idx = locatePayload(list, payload, since);
  if (idx < 0) return { reply: '', cutOff: false };
  const out: string[] = [];
  let cutOff = false;
  for (let i = idx + 1; i < list.length; i++) {
    const m = list[i];
    if (m.kirolex) {
      if (String(m.noteGroup || '').startsWith(STARTED_NOT_RESENT_GROUP)) cutOff = true;
      continue;
    }
    if (m.role === 'user') continue;
    const body = String(m.content || '').replace(/<hidden>[\s\S]*?<\/hidden>/g, '').trim();
    if (body) { out.push(body); cutOff = false; }
  }
  return { reply: out.join('\n\n'), cutOff };
}

/** 对方最近一轮是怎么收场的（主进程记的、落盘）：正常结束 / 被断线或执行器退出打断（断开那一刻它还在跑这一轮） */
export interface TurnOutcome { state: 'completed' | 'interrupted'; at: number }

/** 收场记录留多久：等回复最长 2 小时，再多留一些（重启前后的时间差） */
export const TURN_OUTCOME_KEEP_MS = REPLY_MAX_TIMEOUT_SEC * 1000 + 60 * 60_000;

/**
 * 每条会话最近一轮的收场记录，**落盘**（重启后等回复的那边还要靠它分「被打断」和「做完了」）。
 * 接口和 Map 一样（get / set / delete）；每次改都整份写出去，读回时丢掉太旧的。
 */
export class TurnOutcomeStore {
  private readonly map = new Map<string, TurnOutcome>();
  private readonly deps: { now(): number; write(all: Record<string, TurnOutcome>): void };
  constructor(deps: { now(): number; write(all: Record<string, TurnOutcome>): void }, saved?: unknown) {
    this.deps = deps;
    const now = deps.now();
    if (saved && typeof saved === 'object') {
      for (const [id, o] of Object.entries(saved as Record<string, any>)) {
        if ((o?.state === 'completed' || o?.state === 'interrupted') && Number.isFinite(o.at) && now - o.at < TURN_OUTCOME_KEEP_MS) this.map.set(id, { state: o.state, at: o.at });
      }
    }
  }
  get(id: string): TurnOutcome | undefined { return this.map.get(id); }
  set(id: string, o: TurnOutcome): void { this.map.set(id, o); this.save(); }
  delete(id: string): void { if (this.map.delete(id)) this.save(); }
  private save(): void {
    const now = this.deps.now();
    for (const [id, o] of this.map) if (now - o.at >= TURN_OUTCOME_KEEP_MS) this.map.delete(id);
    try { this.deps.write(Object.fromEntries(this.map)); } catch { /* 落盘失败不挡 */ }
  }
}

/**
 * **这一次等待现在该怎么判**（纯函数）：
 *   · `interrupted` —— 那条消息已经在对方记录里，但对方这一轮被打断了：发起方之后最近一次收场是「打断」，
 *     或者（重启后没有内存记录时）记录里那条消息之后是「中途断了」的提示、提示之后对方没再出字；
 *   · `replied` —— 这一轮正常结束了：连续空着几拍，或者后面又来了一条用户消息（中断过的不认这一条，要等对方真的空下来）；
 *   · `wait` —— 接着等。
 */
export function replyVerdict(i: {
  found: boolean;
  followedByUser: boolean;
  idleTicks: number;
  cutOff: boolean;
  outcome: TurnOutcome | null;
  since: number;
  /** 已经给发起方发过「中断」说明的时刻 */
  interruptedAt?: number;
}): 'wait' | 'replied' | 'interrupted' {
  if (!i.found) return 'wait';
  const recent = i.outcome && i.outcome.at >= i.since - SINCE_SLACK_MS ? i.outcome : null;
  const interrupted = recent ? recent.state === 'interrupted' : i.cutOff;
  if (interrupted) return 'interrupted';
  /*
    已知中断过的：只认**确实做完了**的那一轮（中断之后记下的「正常结束」），光是空着不算 ——
    重启后、断线中，对方空着可能只是因为它还没被接回来、没人让它重跑。
  */
  if (i.interruptedAt !== undefined) {
    return recent?.state === 'completed' && recent.at >= i.interruptedAt - SINCE_SLACK_MS && i.idleTicks >= IDLE_CONFIRM_TICKS ? 'replied' : 'wait';
  }
  if (i.followedByUser) return 'replied';
  return i.idleTicks >= IDLE_CONFIRM_TICKS ? 'replied' : 'wait';
}

function clipReply(text: string): string {
  if (text.length <= REPLY_TEXT_MAX) return text;
  return `${text.slice(0, REPLY_TEXT_MAX)}\n${tr('…[cut: the reply is {n} characters, only the first {max} are here — use session_read to see the rest]', { n: text.length, max: REPLY_TEXT_MAX })}`;
}

export function formatDuration(sec: number): string {
  if (sec % 3600 === 0) return tr('{n} h', { n: sec / 3600 });
  if (sec >= 60) return tr('{n} min', { n: Math.round(sec / 60) });
  return tr('{n} s', { n: sec });
}

export interface ReplyWatch {
  id: string;
  /** 发起方 —— 回复唤醒它 */
  from: string;
  to: string;
  toTitle: string;
  /** 发给对方的原文（含第一行） */
  payload: string;
  since: number;
  deadline: number;
  timeoutSec: number;
  /** 发出去的那条在第几层；回复唤醒发起方时是 depth+1 */
  depth: number;
  /** 看到对方空着的连续拍数（不落盘） */
  idleTicks?: number;
  /** 对方那一轮被打断、已经给发起方发过说明的时刻（落盘）—— 之后接着等它真正的回复 */
  interruptedAt?: number;
  /**
   * 打断的原因是「停止并立即切换」（落盘）：这一轮在新模型上由 KiroLex 的续写（`user_kcont_`）/ 同 id 重发接着做，
   * 中间没有用户消息 —— 所以回复只取到下一条真正的用户消息为止（`findReply`），用户另起的那一轮不算；
   * 断线那条路（没有它）照旧跨着「继续」/ 重跑取。
   */
  interruptCause?: 'switch';
}

export interface ReplyWatcherDeps {
  now(): number;
  transcript(id: string): TranscriptLike[];
  /** 对方正在跑一轮 / 换执行器 / 重建历史 / 还有排着的消息 */
  isBusy(id: string): boolean;
  /** 删了 / 不存在 */
  exists(id: string): boolean;
  title(id: string): string | null;
  /** 唤醒发起方 */
  deliver(sessionId: string, text: string, watch: ReplyWatch): void;
  /** 登记变了（落盘） */
  changed?(list: ReplyWatch[]): void;
  log?(message: string): void;
  /** 对方断线了、还没接回来（断线恢复在跑 / 跑着一轮时执行器没了）—— 这期间不算「空着」 */
  connectionLost?(id: string): boolean;
  /** 对方最近一轮是怎么收场的（没有记录 = null，例如重启后） */
  lastTurn?(id: string): TurnOutcome | null;
}

/**
 * 等对方回复的那几条登记。每拍（index.ts 里一个计时器）看一遍：
 *   · 对方记录里出现了那条、而且对方**连续空着**几拍 → 这一轮结束了，把回复唤醒发起方（断线没接回来的不算空着）；
 *   · 对方这一轮被断线 / 执行器退出打断了 → 不算回复完：告诉发起方中断了、已产出的部分，接着等到原期限（`replyVerdict`）；
 *   · 过了期限 → 唤醒发起方说「没等到」；
 *   · 对方被删了 → 唤醒发起方说一声；发起方被删了 → 不再等。
 */
export class ReplyWatcher {
  private readonly watches = new Map<string, ReplyWatch>();
  private readonly deps: ReplyWatcherDeps;
  constructor(deps: ReplyWatcherDeps) {
    this.deps = deps;
  }

  add(w: ReplyWatch): void {
    this.watches.set(w.id, { ...w, idleTicks: 0 });
    this.save();
  }

  /** 重启后接着等（盘上读回来的） */
  restore(list: ReplyWatch[]): void {
    for (const w of list) if (w && w.id && w.from && w.to) this.watches.set(w.id, { ...w, idleTicks: 0 });
  }

  list(): ReplyWatch[] {
    return [...this.watches.values()].map(({ idleTicks: _i, ...rest }) => rest);
  }

  /** 这条会话删了：它发出的等待不再等 */
  dropFrom(sessionId: string): void {
    let changed = false;
    for (const [id, w] of this.watches) if (w.from === sessionId) { this.watches.delete(id); changed = true; }
    if (changed) this.save();
  }

  /**
   * 对方这一轮被**停下**了（index.ts：用户按停止 `acp:cancel` 带 `user`；「停止并立即切换」报切换结果 `acp:reply-turn-switched`）。
   * 只管停的就是那条所在的那一轮的（那条已进记录、后面没有另起一轮）；还排着没处理的不管。
   *   · `user`：告诉发起方「对方的用户停止了这一轮」+ 已产出的部分，等待结束；
   *   · `switch`：告诉发起方「对方因切换模型中断，已在新模型上继续」，等待保留到原期限（`interruptedAt`：之后只认真正做完的那一轮）。
   */
  turnStopped(to: string, cause: 'user' | 'switch'): number {
    const now = this.deps.now();
    let n = 0;
    for (const [id, w] of this.watches) {
      if (w.to !== to || !this.deps.exists(w.from)) continue;
      const transcript = this.deps.transcript(to);
      const r = findReply(transcript, w.payload, w.since);
      /* 断线中断过的那条路跨着「继续」/ 重跑等，后面有用户消息也还是它；没中断过的、切换中断的到下一条用户消息为止 */
      const acrossUsers = w.interruptedAt !== undefined && w.interruptCause !== 'switch';
      if (!r.found || (r.followedByUser && !acrossUsers)) continue;
      const partialText = acrossUsers ? replyProgress(transcript, w.payload, w.since).reply : r.reply;
      const title = this.deps.title(to) || w.toTitle;
      const head = replyHeader(title, to, w.depth + 1);
      const partial = partialText ? clipReply(partialText) : tr('(nothing yet)');
      n += 1;
      if (cause === 'user') {
        this.watches.delete(id);
        this.deps.log?.(`reply watch ${id} ${w.from} ← ${to}: stopped by its user`);
        this.deps.deliver(w.from, `${head}\n${tr('⏹️ The user of session "{title}" stopped this turn; it did not finish. Output so far: {partial}', { title: oneLine(title), partial })}\n${tr('KiroLex is no longer waiting for this reply.')}`, w);
      } else {
        w.interruptedAt = now;
        w.interruptCause = 'switch';
        w.idleTicks = 0;
        this.deps.log?.(`reply watch ${id} ${w.from} ← ${to}: interrupted to switch, continuing（接着等到期限）`);
        this.deps.deliver(w.from, `${head}\n${tr('🔀 Session "{title}" interrupted this turn to switch model and is continuing it on the new model. Output so far: {partial}', { title: oneLine(title), partial })}\n${tr('Its reply will be sent here once it finishes (KiroLex keeps waiting until the original deadline, {dur} after sending).', { dur: formatDuration(w.timeoutSec) })}`, w);
      }
    }
    if (n) this.save();
    return n;
  }

  /** 对方的用户在排队卡片里删掉了别的会话发来的这条（还没处理）：告诉发起方、等待结束。按调用编号认（卡片里编辑过也认得）。 */
  withdrawn(to: string, text: string): number {
    let n = 0;
    for (const [id, w] of this.watches) {
      if (w.to !== to || !carriesPayload(text, w.payload)) continue;
      this.watches.delete(id);
      n += 1;
      const title = this.deps.title(to) || w.toTitle;
      this.deps.log?.(`reply watch ${id} ${w.from} ← ${to}: withdrawn from its queue`);
      if (this.deps.exists(w.from)) this.deps.deliver(w.from, `${replyHeader(title, to, w.depth + 1)}\n${tr('🗑️ The user of session "{title}" cancelled this message from its queue; it was not processed. KiroLex is no longer waiting for a reply.', { title: oneLine(title) })}`, w);
    }
    if (n) this.save();
    return n;
  }

  /** 发起方的用户点了「不等了」：结束这条等待，不再唤醒。返回被结束的那条（没有就是 null）。 */
  cancel(id: string): ReplyWatch | null {
    const w = this.watches.get(id);
    if (!w) return null;
    this.watches.delete(id);
    this.save();
    const { idleTicks: _i, ...rest } = w;
    return rest;
  }

  tick(): void {
    const now = this.deps.now();
    let changed = false;
    for (const [id, w] of this.watches) {
      const done = (text: string, why: string) => {
        this.watches.delete(id);
        changed = true;
        this.deps.log?.(`reply watch ${id} ${w.from} ← ${w.to}: ${why}`);
        this.deps.deliver(w.from, text, w);
      };
      if (!this.deps.exists(w.from)) { this.watches.delete(id); changed = true; continue; }
      const title = this.deps.title(w.to) || w.toTitle;
      const head = replyHeader(title, w.to, w.depth + 1);
      if (!this.deps.exists(w.to)) {
        done(`${head}\n${tr('⚠️ Session "{title}" was deleted before it replied.', { title: oneLine(title) })}`, 'target deleted');
        continue;
      }
      const transcript = this.deps.transcript(w.to);
      const r = findReply(transcript, w.payload, w.since);
      const progress = replyProgress(transcript, w.payload, w.since);
      const idle = !this.deps.isBusy(w.to) && !this.deps.connectionLost?.(w.to);
      w.idleTicks = r.found && idle ? (w.idleTicks || 0) + 1 : 0;
      /* 切换中断后在新模型上接着做的：后面来了真正的用户消息（用户排队的另起一轮）= 原调用这一轮已经做完了，不用等用户那一轮 */
      const switched = w.interruptCause === 'switch';
      const verdict = switched && r.found && r.followedByUser ? 'replied' : replyVerdict({
        found: r.found, followedByUser: r.followedByUser, idleTicks: w.idleTicks, cutOff: progress.cutOff,
        outcome: this.deps.lastTurn?.(w.to) ?? null, since: w.since, interruptedAt: w.interruptedAt,
      });
      if (verdict === 'interrupted') {
        /* 中断着：空着的拍数不算（接回来、重跑完了要从头确认） */
        w.idleTicks = 0;
        if (w.interruptedAt === undefined) {
          w.interruptedAt = now;
          changed = true;
          this.deps.log?.(`reply watch ${id} ${w.from} ← ${w.to}: interrupted（接着等到期限）`);
          this.deps.deliver(w.from, `${head}\n${tr('⚠️ The turn in session "{title}" was cut off because its connection dropped (or its executor exited); it did not finish. Output so far: {partial}', {
            title: oneLine(title), partial: progress.reply ? clipReply(progress.reply) : tr('(nothing yet)'),
          })}\n${tr('KiroLex keeps waiting for its reply until the original deadline ({dur} after sending); if it finishes later, the reply will be sent here.', { dur: formatDuration(w.timeoutSec) })}`, w);
        }
      } else if (verdict === 'replied') {
        /* 断线中断过的：真正的回复可能在后面那几条用户消息（「继续」/ 重跑）之后，取那条之后的全部助手正文；
           切换中断的：续写不算用户消息（findReply 跳过它），到用户另起的那一轮为止 */
        const acrossUsers = w.interruptedAt !== undefined && !switched;
        const text = acrossUsers ? progress.reply : r.reply;
        /* 对方的用户插了话：说一声（回复里可能也有对那些话的回答）；用户另起的下一轮不算进来（中断过的那条路本来就跨着「继续」取） */
        const notes = [
          ...(r.interjected ? [tr('(During this turn the user of session "{title}" also added message(s) of their own; the reply may also answer those.)', { title: oneLine(title) })] : []),
          ...(r.nextByUser && !acrossUsers ? [tr('(The user of session "{title}" sent another message after this turn; that next turn is not included here.)', { title: oneLine(title) })] : []),
        ];
        done(`${head}\n${notes.length ? `${notes.join('\n')}\n` : ''}${text ? clipReply(text) : tr('(That turn ended without any reply text.)')}`, 'replied');
        continue;
      }
      if (now >= w.deadline) {
        done(`${head}\n${tr('⏰ No reply from session "{title}" within {dur} (it may still be busy or the message may still be queued). Use session_read to check on it.', { title: oneLine(title), dur: formatDuration(w.timeoutSec) })}`, 'timeout');
      }
    }
    if (changed) this.save();
  }

  private save(): void {
    try { this.deps.changed?.(this.list()); } catch { /* 落盘失败不挡唤醒 */ }
  }
}

/** 发起方会话顶部「⏳ 等「X」回复（已等 N 分钟）」那几个标记：就是 watch 列表里这条会话发出的（落盘的那份，重启后照旧） */
export interface ReplyWaitBadge { id: string; to: string; toTitle: string; minutes: number; deadline: number }
export function replyWaitBadges(list: readonly ReplyWatch[], sessionId: string, now: number): ReplyWaitBadge[] {
  return list.filter((w) => w.from === sessionId)
    .map((w) => ({ id: w.id, to: w.to, toTitle: w.toTitle, minutes: Math.max(0, Math.floor((now - w.since) / 60_000)), deadline: w.deadline }));
}

/* ───────────────────────── 工具 ───────────────────────── */

const PURPOSE = '用途：把某件事**转交给专管它的会话**（例如「agent board 的修复交给 agent board 会话」），'
  + '或者**问另一个会话要它掌握的事实**（它读过的文件、跑过的结论）。不是用来分活并行跑的：对方一次只处理一条，忙的时候排队。';
const LIMITS = `限制：不能发给自己；会话之间来回转发最多 ${CHAIN_MAX_DEPTH} 层（A→B→A… 超过就拒绝）；同一对会话 ${PAIR_RATE.windowMs / 1000} 秒内最多 ${PAIR_RATE.max} 次；`
  + '已删除 / 已归档的会话发不了；不能发斜杠命令。用户可以在设置里关掉「允许会话之间互相调用」。';

export function sessionToolDefs(): Array<{ name: string; description: string; inputSchema: any }> {
  return [
    {
      name: 'sessions_list',
      description: `列出用户的其他 KiroLex 会话（按标题 / 项目 / id 找），给 session_read / session_send 用。${PURPOSE}\n`
        + `返回每条的 id、标题、项目、引擎、运行位置（本机 / 哪台远程机器）、是否正忙、是否已归档；最多 ${LIST_MAX} 条，不含消息内容。`,
      inputSchema: {
        type: 'object',
        properties: { query: { type: 'string', description: '标题 / 项目名的一部分，或者会话 id（整串或至少 4 位前缀）。不给 = 全部' } },
      },
    },
    {
      name: 'sessions_search',
      description: '在用户**本机所有 KiroLex 会话的内容**里搜（正文、工具调用的命令 / 参数、工具输出的开头 8 KB；含已归档的，不含当前这条会话，'
        + '除非 sessionId 就是它）。中文按子串匹配；多个词用空格分开 = 都要有。按时间倒序。'
        + '**要找其他会话里说过 / 做过的事，先用它找到是哪条会话的哪条消息，再用 session_read 的 around 看那条消息前后的上下文。**\n'
        + `返回 JSON 数组 [{sessionId, title, messageId, role, ts, snippet}]，ts 是 ISO 时间；默认 ${SEARCH_DEFAULT} 条，最多 ${SEARCH_MAX} 条。`,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要找的文字（子串；空格分开的几个词都要出现）' },
          limit: { type: 'number', description: `最多返回几条，默认 ${SEARCH_DEFAULT}，最多 ${SEARCH_MAX}` },
          sessionId: { type: 'string', description: '只在这条会话里找（会话 id）' },
          since: { type: 'string', description: '只要这个时间之后的消息：ISO 日期 / 时间（如 2026-12-01），或毫秒时间戳' },
        },
        required: ['query'],
      },
    },
    {
      name: 'session_read',
      description: `读另一条会话最近的几条消息（默认 ${CONTROL_TAIL_DEFAULT} 条，最多 ${CONTROL_TAIL_MAX} 条）；给 around（消息 id，sessions_search 返回的 messageId）就读那条消息前后的几条。`
        + `每条正文最多 ${CONTROL_TEXT_MAX} 字，超出的截断并注明；工具调用只给一行标题，不给工具输出原文。${PURPOSE}`,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '对方会话的 id（用 sessions_list / sessions_search 找）' },
          n: { type: 'number', description: `读几条，默认 ${CONTROL_TAIL_DEFAULT}，最多 ${CONTROL_TAIL_MAX}` },
          around: { type: 'string', description: '消息 id：读这条消息前后的 n 条（它在中间），而不是最近的 n 条' },
        },
        required: ['id'],
      },
    },
    {
      name: 'session_send',
      description: `给另一条会话发一条消息，和用户在它的输入框里按 Enter 一样：对方空闲就直接发；正在回答就按它的引擎能力追加进这一轮或排队；`
        + '`mode: "next"` = 等它这一轮结束再作为下一条发（进排队卡片）。对方看到的是「📨 来自会话「<这条会话的标题>」」，能点回来。\n'
        + `\`waitReply: true\`：**不会在这一轮里等** —— 立即返回；对方那一轮结束后，它的回复会作为一条新消息发回这条会话（同 bg_run），`
        + `超时（\`timeoutSec\`，默认 ${REPLY_DEFAULT_TIMEOUT_SEC / 60} 分钟、上限 ${REPLY_MAX_TIMEOUT_SEC / 3600} 小时）也会发一条说明。所以发完就结束这一轮，不要轮询。\n`
        + `单条最多 ${CONTROL_SEND_MAX} 字，写清楚背景 —— 对方看不到你这边的对话。${PURPOSE}\n${LIMITS}`,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '对方会话的 id（用 sessions_list 找）' },
          text: { type: 'string', description: '要发的话（对方看不到你这边的上下文，写完整）' },
          mode: { type: 'string', enum: ['auto', 'next'], description: 'auto（默认）= 同 Enter；next = 等对方这一轮结束再发' },
          waitReply: { type: 'boolean', description: 'true = 对方这一轮结束后把它的回复作为新消息发回这条会话' },
          timeoutSec: { type: 'number', description: `waitReply 最长等多少秒，默认 ${REPLY_DEFAULT_TIMEOUT_SEC}，上限 ${REPLY_MAX_TIMEOUT_SEC}（最少 60）` },
        },
        required: ['id', 'text'],
      },
    },
  ];
}

const NAMES = new Set(['sessions_list', 'sessions_search', 'session_read', 'session_send']);
export function isSessionTool(name: string): boolean {
  return NAMES.has(name);
}

const DISABLED = '会话之间互相调用被用户关掉了（设置 → 开关 →「允许会话之间互相调用」）。要转交的话，告诉用户你想发给哪条会话、发什么，请用户自己转。';

function where(s: SessionInfo): string {
  return s.location ? `远程 ${s.location}` : '本机';
}

const ROUTED_TEXT: Record<SendRouted, string> = {
  sent: '对方空闲，已直接发出',
  steer: '对方正在回答，已追加进它这一轮',
  queued: '已排进对方的队列，它这一轮结束后发',
};

export async function callSessionTool(
  name: string,
  args: any,
  sessionId: string,
  host: SessionCallsHost,
  limiter: PairRateLimiter,
): Promise<{ text: string; isError?: boolean }> {
  const err = (text: string) => ({ text, isError: true });
  if (!NAMES.has(name)) return err(`没有这个工具：${name}`);
  if (!host.enabled()) return err(DISABLED);
  switch (name) {
    case 'sessions_list': {
      const query = typeof args?.query === 'string' ? args.query : '';
      const all = host.list().filter((s) => s.id !== sessionId);
      const hits = searchSessions(all, query).hits;
      if (!hits.length) return { text: query.trim() ? `没有标题 / 项目 / id 能对上「${query.trim()}」的会话。` : '没有别的会话。' };
      const shown = hits.slice(0, LIST_MAX);
      return {
        text: shown.map((s) => `${s.id} · 「${oneLine(s.title, 120)}」 · 项目 ${s.projectId || '（未分组）'} · ${s.engine} · ${where(s)}`
          + `${s.busy ? ' · 正忙' : ' · 空闲'}${s.archived ? ' · 已归档（发不了）' : ''}`).join('\n')
          + (hits.length > shown.length ? `\n…还有 ${hits.length - shown.length} 条没列，给 query 缩小范围。` : ''),
      };
    }
    case 'sessions_search': {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) return err('sessions_search 需要 query（要找的文字）');
      if (!host.search) return err('这台机器上的内容搜索现在不可用。');
      const limit = searchLimit(args?.limit);
      const since = parseSince(args?.since);
      if (since === 'bad') return err('since 看不懂：给 ISO 日期 / 时间（如 2026-12-01 或 2026-12-01T08:00），或毫秒时间戳。');
      const only = typeof args?.sessionId === 'string' ? args.sessionId.trim() : '';
      const visible = host.list();
      const byId = new Map(visible.map((s) => [s.id, s]));
      if (only && !byId.has(only)) return err(`没有这条会话：${only}（不存在或已删除）。用 sessions_list 找。`);
      const sessions = only ? [only] : visible.map((s) => s.id).filter((id) => id !== sessionId);
      const hits = await host.search({ query, limit, sessions, ...(since !== undefined ? { since } : {}) });
      return {
        text: JSON.stringify(hits.slice(0, limit).map((h) => ({
          sessionId: h.sessionId,
          title: byId.get(h.sessionId)?.title || 'New Chat',
          messageId: h.messageId,
          role: h.role,
          ts: new Date(h.ts).toISOString(),
          snippet: h.snippet,
        }))),
      };
    }
    case 'session_read': {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!id) return err('session_read 需要 id（对方会话的 id，用 sessions_list 找）');
      const target = host.get(id);
      if (!target) return err(`没有这条会话：${id}（不存在或已删除）。用 sessions_list 找。`);
      const n = readCount(args?.n);
      const around = typeof args?.around === 'string' ? args.around.trim() : '';
      const all = around && host.transcriptAll ? host.transcriptAll(id) : host.transcript(id);
      let picked = all;
      if (around) {
        const win = contextWindow(all as Array<TranscriptLike & { steerParts?: unknown }>, around, around, n);
        if (!win) return err(`会话「${oneLine(target.title)}」里没有 id 为 ${around} 的消息（可能被回滚了）。不给 around 就读最近的。`);
        picked = win.items;
      }
      const rows = tailEntries(picked, around ? picked.length : n);
      if (!rows.length) return { text: `会话「${oneLine(target.title)}」还没有消息。` };
      return {
        text: `会话「${oneLine(target.title)}」（${target.busy ? '正忙' : '空闲'}）${around ? `消息 ${around} 前后的 ${rows.length} 条` : `最近 ${rows.length} 条`}：\n`
          + rows.map((r) => {
            const cut = r.text.length > CONTROL_TEXT_MAX && r.text.endsWith('…');
            const body = cut ? `${r.text.slice(0, CONTROL_TEXT_MAX)}\n[已截断：这条太长，只给了前 ${CONTROL_TEXT_MAX} 字]` : r.text;
            return `── ${r.role === 'user' ? '用户' : '助手'} · ${new Date(r.ts).toLocaleString()} · ${r.id}\n${body || '（空）'}`;
          }).join('\n'),
      };
    }
    case 'session_send': {
      const checked = checkSendArgs(args);
      if (!checked.ok) return err(checked.error);
      const a = checked.value;
      if (a.id === sessionId) return err('不能给自己发（这就是当前这条会话）。');
      const target = host.get(a.id);
      if (!target) return err(`没有这条会话：${a.id}（不存在或已删除），没发。用 sessions_list 找。`);
      if (target.archived) return err(`会话「${oneLine(target.title)}」已归档，没发。请用户先把它移出归档。`);
      const depth = chainDepth(host.transcript(sessionId)) + 1;
      if (depth > CHAIN_MAX_DEPTH) {
        return err(`没发：这一轮本身就是别的会话转过来的，再转出去就是第 ${depth} 层（会话之间来回转最多 ${CHAIN_MAX_DEPTH} 层，防止互相无限调用）。请直接在这条会话里回答，或者告诉用户。`);
      }
      const rate = limiter.hit(sessionId, a.id, host.now());
      if (!rate.ok) return err(`没发：${PAIR_RATE.windowMs / 1000} 秒内已经给会话「${oneLine(target.title)}」发了 ${PAIR_RATE.max} 次（上限），${rate.retryInSec} 秒后再试。是不是在循环？`);
      const self = host.get(sessionId);
      /* 每次一个编号：同样的话发两次，两次等待各认各的（见 TOKEN_RE） */
      const payload = `${fromHeader(self?.title || sessionId, sessionId, depth, a.waitReply, newCallId(host.now()))}\n${a.text}`;
      /* 等回复的起点取在发出去**之前**：发送确认可能晚于消息落盘好几秒，起点取晚了就认不出那条（见 findReply 的时间窗） */
      const sentAt = host.now();
      const r = await host.send({ from: sessionId, to: a.id, text: payload, mode: a.mode });
      if (!r.ok) return err(`没发出去：${r.error}`);
      const excerpt = oneLine(a.text, 200);
      if (r.steerFailed) {
        /* 没追加进对方那一轮：对方模型没收到，消息在对方会话里标红等用户选「作为下一条发送 / 放回输入框」。不算发成功、不等回复 */
        host.note(sessionId, tr('⚠️ Could not add the message to the running turn of session "{title}" ({reason}); it is marked red there and waits for the user: {text}', {
          title: oneLine(target.title), reason: r.steerFailed, text: excerpt,
        }));
        return err(`没送到：会话「${oneLine(target.title)}」正在回答，但没能追加进它这一轮（${r.steerFailed}）。对方模型没有收到这条；`
          + '它在对方会话里标红，等用户选「作为下一条发送」或「放回输入框」。'
          + (a.waitReply ? '没有登记等回复。' : '')
          + '可以告诉用户去那条会话处理，或者稍后用 mode: "next" 重发（等它这一轮结束再发）。');
      }
      host.note(sessionId, tr('📤 Sent to session "{title}" ({route}): {text}', {
        title: oneLine(target.title), route: routedNote(r.routed), text: excerpt,
      }));
      if (a.waitReply) {
        const now = host.now();
        host.watchReply({
          id: `reply_${now}_${Math.random().toString(36).slice(2, 8)}`,
          from: sessionId, to: a.id, toTitle: target.title, payload,
          since: sentAt, deadline: sentAt + a.timeoutSec * 1000, timeoutSec: a.timeoutSec, depth,
        });
      }
      return {
        text: `已发给会话「${oneLine(target.title)}」（${a.id}）：${ROUTED_TEXT[r.routed]}。`
          + (a.waitReply
            ? `它这一轮结束后，回复会作为一条新消息发回这条会话（最长等 ${formatDuration(a.timeoutSec)}）。现在结束这一轮，不要等、不要轮询。`
            : '没有要求回复；要看它的进展用 session_read。'),
      };
    }
    default:
      return err(`没有这个工具：${name}`);
  }
}

function searchLimit(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n)) return SEARCH_DEFAULT;
  return Math.min(SEARCH_MAX, Math.max(1, n));
}

/** `since`：ISO 日期 / 时间或毫秒时间戳；不给 = undefined，看不懂 = 'bad' */
export function parseSince(raw: unknown): number | undefined | 'bad' {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 'bad';
  const s = String(raw).trim();
  if (/^\d{10,}$/.test(s)) return Number(s);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 'bad';
}

/**
 * 每轮拼在 prompt 前面的那一句（index.ts `sendPromptOnce`，本机 / 远程会话都拼）：要找别的会话里的内容，先搜再读。
 * 设置里关掉了会话互相调用就不说（工具调了也只会报错）。
 */
export function sessionSearchNote(enabled: boolean): string {
  return enabled
    ? '[跨会话] 要找用户其他会话里说过 / 做过的内容，先用 kirolex-local 的 sessions_search 搜，再用 session_read（带 around: 命中的 messageId）看上下文。'
    : '';
}

/** 发起方记录行里的「怎么发的」（中文在 uiTextZh/sessionCalls.ts） */
function routedNote(r: SendRouted): string {
  if (r === 'steer') return tr('added to its running turn');
  if (r === 'queued') return tr('queued until its turn ends');
  return tr('sent right away');
}
