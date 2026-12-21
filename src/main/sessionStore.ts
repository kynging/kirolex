import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AgentProfile } from './config';
import { tr } from './uiText.ts';
import { isAdvancedOnly, isAdvancedOnlyProject } from './advancedOnly.ts';
import { projectDirName } from './projectStore.ts';
import { logger } from './logger.ts';
import { lagPhases, yieldToLoop } from './mainLag.ts';
import { parseTranscriptText, parseTranscriptTextChunked, userLineAlreadyInTranscript } from './transcriptParse.ts';
import { carryReplyMarks, completedReplyInText, messageIdStatusInText, type MessageIdStatus } from './promptDedupe.ts';
import { carryBackendAnchors, remapAnchorsToFork } from './editFork.ts';
import { planTranscriptRewrite } from './transcriptRewrite.ts';
import { redactDeep, redactRecordLine, redactString } from './redact.ts';
import { localizeRecordLocalDir } from './sessionLocalDir.ts';
import { backfillLastActivity, lastActivityOfTranscriptText, nextLastActivity } from './sessionActivity.ts';
import type { QuestionCard } from './elicitation.ts';
import type { SessionCost } from './sessionCost.ts';
import type { TurnUsage } from './turnUsage.ts';
import type { TurnSubagent } from './subagents.ts';
import { capStoredToolCalls } from './hugePayload.ts';

/**
 * Durable session store (design §4, §7). Foundation contract — DO NOT break:
 *  1. transcript.jsonl is append-only during normal chat, one JSON object per
 *     complete message. Explicit edit-and-rerun is the sole operation that
 *     atomically truncates it before an earlier user message.
 *     Readers ignore unknown fields, so new per-message fields are additive.
 *  2. record.json is VERSIONED metadata (schemaVersion) — the only thing that
 *     migrates. Small, rewritable.
 *  3. Memory lives in a SEPARATE store (~/.kirolex/memory/), never here.
 *
 * Asymmetric durability: user messages persist the instant they are sent;
 * assistant messages persist ONLY when fully complete; in-flight assistant
 * output is discarded, never written.
 */

export const SESSION_SCHEMA_VERSION = 1;

export type MessageRole = 'user' | 'assistant';

export interface StoredFileDiff {
  path: string;
  oldText?: string;
  newText: string;
}

export interface StoredToolCall {
  toolCallId: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  content?: string;
  kind?: string;
  locations?: string[];
  diffs?: StoredFileDiff[];
  /* 下面几个只有 Claude Code / Codex 会话的调用才带（`toolTrace.ts`；kiro 的记录形状不变） */
  /** 工具真名（`Read` / `Grep` / `Agent` …） */
  toolName?: string;
  /** 入参摘要（一行） */
  input?: string;
  /** 子代理里的调用：派它出去的那条 Task 的 toolCallId */
  parentToolCallId?: string;
  startedAt?: number;
  endedAt?: number;
  /** 命令类 MCP 工具（local_bash / bg_run / watch）的完整命令和 label —— 三个引擎都带（kiro 也是），显示用 */
  command?: string;
  label?: string;
  /** kiro 原生子代理的调用：那个子代理自己的 ACP session id（和消息上 `subagents` 的 sessionId 对得上）—— 主线的调用没有 */
  childSessionId?: string;
}

export interface StoredMessage {
  id: string;
  role: MessageRole;
  content: string;
  ts: number;
  /** Append-only event: materialize this text into an earlier user message. */
  mergeIntoMessageId?: string;
  /** Append-only event：把 `turnUsage` 补记到前面那条助手消息上（压缩的花费，见 `compactWait.compactUsagePatch`）。读时并进去，本身不显示。 */
  usageForMessageId?: string;
  /** 这条用户消息发出去的是哪几条「交给了适配器却没轮到、放回 KiroLex 队列」的消息（原来的 id，合并发送时可以有几条）——
   *  重启恢复（pendingHandoffs）据此认出它们已经发过了，不再放回第二遍。 */
  fromHandoff?: string[];
  /** Read-side only: the merge events `readTranscript` folded into this user message, in order,
   *  so the view can show each steer as its own bubble again. `content` already includes them. */
  steerParts?: { id: string; content: string; ts: number }[];
  /** File-changing tool calls produced during this assistant turn. */
  toolCalls?: StoredToolCall[];
  /** 助手消息：这一轮最后一次**真实**工具调用开始时正文的长度。判「把工具调用写成了文字」只看这之后（`textToolCall.ts`），
   *  一轮结束时的判定、界面折叠、历史折叠用同一个口径。没调过工具就没有。 */
  toolTailFrom?: number;
  /** 助手消息（Claude Code / Codex）：这一轮主线最后一个 ACP messageId 和当时的后端会话 id —— 编辑重发时从这里分叉（`editFork.ts`） */
  acpMessageId?: string;
  acpSessionId?: string;
  /** 助手消息：`'autonomous'` = 后端自己起的那一轮（Claude Code 的 cron 到点 / 后台任务跟进，`autonomousTurn.ts`），不是在回哪条用户消息。 */
  origin?: 'autonomous';
  /** Files/images the user attached to THIS message. Persisted so the chips
   *  survive a restart AND so history priming can re-point a fresh backend at
   *  them (otherwise an image sent earlier is forgotten entirely). */
  attachments?: { id?: string; name: string; path: string; isImage?: boolean }[];
  /** Pasted text blobs shown as `[ 粘贴 #N · M 行 ]` placeholders in `content`.
   *  The bytes live in ~/.kirolex/pastes; this is the ONLY record of where. */
  pastes?: { seq: number; lines: number; chars: number; path: string }[];
  /**
   * **这条是 KiroLex 自己说的话，不是对话** ——「这他妈什么玩意，为什么按照会话发出去了」。
   *
   * 「⚠️ 这条会话现在跑在 gpt-5.6-sol 上」「♻️ 已经换成新的后端会话」「⏳ 已排队」这些都是
   * KiroLex 对**你**说的，原来却以 `role: 'user'` 落进 transcript —— 于是：
   *   · 看起来像你自己说的话；
   *   · 而且**真的会发给模型**：ride-along 快照和 history.md 都是从 transcript 建的，
   *     模型下一轮就读到"我现在跑在 gpt-5.6-sol 上"当成你的指令。
   *
   * 标上这个之后，界面照旧显示（那是你要的可见性），但每一条**发给模型**的路径都跳过它
   * （`historyLine` 那侧的过滤，见 `readTranscript` 的调用点）。
   */
  kirolex?: true;
  /** KiroLex 自己写的那句话的中英两版（`uiText.textVariants`）—— 显示时按当前界面语言挑；你和 agent 的消息没有这一项。 */
  variants?: { zh: string; en: string };
  /**
   * KiroLex 提示的「类型:对象[→结果]」（例如 `local-tools-reconnect`、`model-fallback:a→b`）——
   * 界面把相邻、同 group 的几条并成一条「×N」，内容取最新的（`renderer/noticeMerge.ts`）。只有 KiroLex 提示有。
   */
  noteGroup?: string;
  /** 这条是本机工具经控制入口发的（controlServer `POST /sessions/:id/send`），界面上标「经控制入口发送」。
   *  id 里也带着标记（`controlSessions.isControlMessageId`），界面认的是 id。
   *  `'session'`：另一条会话经 `session_send` 发来的（sessionCalls.ts），界面显示「📨 来自会话」。 */
  via?: 'control' | 'session';
  /** 助手消息：它回的是哪一条用户消息（id）。 */
  replyTo?: string;
  /** 助手消息：这是那一轮**正常收尾**的完整回复（出错 / 取消时 flush 的半截没有这一项）。
   *  发送去重按 `replyTo` + 它认"这一条答过了"（`promptDedupe.ts`），而不是看后面有没有随便哪条助手消息。 */
  replyComplete?: true;
  /** 模型向用户的一次提问（`elicitation.ts` 的卡片，含状态和答案）。这种消息正文是空的，卡片关掉（答了 / 跳过 /
   *  取消 / 超时 / 撤回）时由主进程追加 —— 那时它才是完整的（§7 的 durability）。 */
  question?: QuestionCard;
  /** 助手消息：这一轮的真实消耗（kiro credits / Claude 本轮花费 / 上下文 used 与增量，`turnUsage.ts`）—— 一轮结束时主进程记上 */
  turnUsage?: TurnUsage;
  /** 助手消息（带 turnUsage 的）：跑这一轮的电脑的设备 ID —— 用量统计按它算在哪台名下（`usageRows.ts`） */
  ranOn?: string;
  /** 助手消息：这一轮派出去的 kiro 原生子代理（名字 / 任务 / 状态 / 它自己的正文和思考，`subagents.ts` 的 TurnSubagent）——
   *  它们的调用在 toolCalls 里按 childSessionId 对上。重启、重开会话后照样看得到每个子代理做了什么 */
  subagents?: TurnSubagent[];
  // additive: future fields (model, etc.) may be appended safely
}

export type ExecutorState =
  | 'detached'
  | 'attaching'
  | 'attached'
  | 'disconnected' // remote link lost, process may still be alive (later PRs)
  | 'error';

export interface SessionRecord {
  schemaVersion: number;
  id: string;
  /**
   * 最近几条**模型已经开始做了**（出过字 / 跑过工具）的用户消息 id —— 发送去重据此拒绝同一条再被自动发一遍
   * （见 `promptDedupe.decidePromptDedupe` 的 `started`）。只留最近的一些；跟着记录落盘，主进程重启后也还认得。
   */
  startedMessageIds?: string[];
  createdAt: number;
  updatedAt: number;
  /**
   * 最近活跃 = 最后一条对话消息的 ts（`sessionActivity.ts` 的口径）—— 侧栏按它倒序排。只在写消息时（`appendMessage`）
   * 和同步合并进新消息时动；改名 / 置顶 / 移项目 / 连接这些写记录的动作不碰它（不像 `updatedAt`）。老记录没有 → 加载时补。
   */
  lastActivityAt?: number;
  title: string;
  /**
   * 用户**手动**改名的时刻（`acp:rename-session`；自动起的标题不写）—— 跨电脑合并时标题按它谁新用谁，不跟整份 updatedAt（transcriptMerge.ts）。
   */
  titleChangedAt?: number;
  profile: AgentProfile;
  /** The kiro-cli-assigned session id for this KiroLex session's executor.
   *  KiroLex owns `id` (dir key); this maps to the backend session for resume.
   *  Absent on legacy records where id WAS the kiro-cli id (treat id as fallback). */
  cliSessionId?: string;
  /** `cliSessionId` 是哪个引擎、哪台机器发的（`cliSessionOwner.ts`）；`id` 不等于 `cliSessionId` 时这笔不算数。 */
  cliSessionOwner?: { id: string; engine: 'kiro' | 'claude' | 'codex'; machine: string };
  /** 这条会话收到过模型起的后台命令 / 监视的输出（可能带凭证）：之后的故障诊断包不再抄会话内容（见 failureBundle.ts）。 */
  bgOutputSeen?: boolean;
  /**
   * **这条会话的本地工作目录**。
   *
   * 记录里原来**没有**这个字段，而渲染层 attach 时三处都硬写 `'~'`
   * （`loadSession(id, '~', model)`）—— 于是每次重新连接，主进程看到的目录都是家目录。
   * 本地会话无所谓（它的 cwd 本来就是每会话的临时目录），但远程会话是致命的：
   * 镜像目录按这个算，结果每次 re-attach 都把**整个家目录**当项目推上远端
   * （实测两次，5.1 GB / 6.1 GB，凭据在内），而"家目录不能做镜像"那道闸又会把它降级成本地会话。
   *
   * 所以目录必须**存在记录里**、以记录为准 —— 渲染层传什么都不该决定一条已存在会话的工作目录。
   */
  localDir?: string;
  /**
   * 这条会话的 files/ **用过的所有绝对路径** ——「如果 chat 被恢复到了另一个机器路径变了怎么办」。
   * 路径本身每次按这台机器现算（不会错），但对话历史和 memory 里写死的是**当时那台机器**的路径；
   * 记下来，路径一变就在每一轮的说明里告诉模型"历史里那个旧路径就是现在这个文件夹"。
   */
  filesDirs?: string[];
  /** Memory injection bookkeeping (design §6.4). */
  /** `mode`：这一轮带的是完整记忆还是只带规则；`turn` / `lastFullTurn`：这个后端会话上的第几轮 / 上次完整注入是第几轮（见 injectionCadence.ts）。 */
  lastMemoryInjection?: { charCount: number; at: number; mode?: 'full' | 'rules'; turn?: number; lastFullTurn?: number };
  /** Runtime lifecycle; on load, live states are treated as detached. */
  executorState: ExecutorState;
  lastExecutorError?: string;
  /** User-archived: hidden from the main list, never eager-attached. Not deleted. */
  archived?: boolean;
  /**
   * 「在其他电脑上同步」（s3Pull.ts）：开着的会话，才自动合并其他电脑（同一个桶）上同一条会话的新消息；手动从备份恢复会自动开。缺省关 = 只备份。
   * `crossDeviceChangedAt` 是用户最后一次改这个开关的时刻（两台都有时谁后改听谁）。
   */
  crossDevice?: boolean;
  crossDeviceChangedAt?: number;
  /**
   * 项目（`profile.projectId`）或归档状态最后一次被**用户**改动的时刻 ——
   * 「同步时让会话的项目和归档状态在多台机器间自动跟随」。多台机器之间位置按它谁新用谁
   * （`placementToFollow` / `mergeRecords`），不跟着每条消息都会动的 `updatedAt` 走。老记录没有 → 当 0。
   */
  placementChangedAt?: number;
  /** User-pinned: sorts to the top of its group. Renderer mirror of session.pinned;
   *  persisted here so it survives restart AND renderer-origin (localStorage) changes. */
  pinned?: boolean;
  /** 这条会话是从哪条（几条）旧会话 id 合并过来的。渲染层的跨会话上下文关联据此跟到新 id。 */
  migratedFrom?: string | string[];
  /**
   * WHAT THIS CHAT IS FOR — `flow-main` is a flow's own thread, `skill` a transient canvas session.
   *
   * PERSISTED, unlike its predecessor. `Session.purpose` lived only in renderer memory, so after a restart the
   * old project main session was no longer marked: the code that 「never touches the main session」 could not
   * find it, and a second one was created next time. A protection that evaporates on restart is not one.
   */
  purpose?: string;
  /**
   * 上一次压缩会话记忆时，这个会话有多少条消息 —— 门槛就靠它算（`sessionMemory.shouldConsolidate`）。
   * 存条数而不是时间戳：贵的是消息量，一个开着三天没说话的会话不该被时间推着去压缩。
   */
  memoryConsolidatedAt?: number;
  /** Which flow a `flow-main` chat belongs to. A title is display; this is identity. */
  flow?: string;
  /** Which kiro-cli backend id KiroLex has actually fed this chat's history into.
   *  A successful `session/load` does NOT imply the resumed backend holds any
   *  conversation -- it can resume an id that was itself created empty in an
   *  earlier run -- so this is the only reliable "context is present" signal.
   *  Absent = unknown (chats predating this field); those are never auto-replayed
   *  because some transcripts here are 3MB / 5000+ messages. */
  contextEstablishedFor?: string;
  /** OS pid of the kiro-cli process that holds that context. Verified: kiro-cli
   *  does NOT persist ACP sessions -- none of this chat's five backend ids exist
   *  in ~/Library/Application Support/kiro-cli/data.sqlite3, while its own
   *  `--no-interactive` conversations do. An ACP session lives only in that
   *  child process's memory, and `session/load` accepts a known id by simply
   *  starting an EMPTY session for it. So the id alone is not proof of context:
   *  after a restart the same id resolves to a blank backend. Pairing it with
   *  the pid makes the marker expire exactly when the process does. */
  contextEstablishedPid?: number;
  /**
   * `/clear` 的水位线（epoch ms）—— 这个时刻**之前**的消息不再算这条会话的历史。
   *
   * 必须落盘：渲染端 `switchSession` 判"要不要从磁盘重读"的条件是 `!cached || cached.length === 0`，
   * "故意清空"和"还没装载过"是同一个 `[]`，切走再切回来就把整份 transcript 读了回来；快照
   * （`renderHistoryFile`、ride-along）也读 transcript，下一次重建上下文又把历史喂回模型。
   *
   * 过滤放在 `readTranscript` 这一处，视图和快照都走它。**transcript 本身不删** —— `/clear`
   * 是给后端的指令，不是删除。
   */
  clearedAt?: number;
  /** How this chat's context is restored onto a fresh backend.
   *  'snapshot' (default): ONE prompt carrying the artifact manifest, the most
   *  recent turns verbatim, and the path of the fully rendered history file, which
   *  the model reads on demand. Nothing is discarded -- the complete text is on
   *  disk and the prompt says so and where -- and a 78-chunk chat becomes one turn.
   *  'full': replay every chunk verbatim. Exact, but costs one model turn per
   *  chunk on every restart, because kiro-cli cannot restore an ACP session. */
  primeMode?: 'snapshot' | 'full';
  /** Claude Code / Codex 会话的累计花费（`sessionCost.ts`）—— 换后端 / 重开会话不清零。kiro 会话没有。 */
  sessionCost?: SessionCost;
  /** 上一轮结束时的上下文 used（token）—— 每条回复后面「上下文 +N tokens」的增量从它算（`turnUsage.ts`） */
  lastTurnContextUsed?: number;
}

const baseDir = path.join(os.homedir(), '.kirolex', 'sessions');

/**
 * 会话 id 只能是这个形状 —— `s_<毫秒>_<随机>`，外加历史上几种前缀。
 *
 * 原来 `dirFor` 是裸的 `path.join(baseDir, id)`：id 里带 `/` 就会把目录建到布局之外，带 `../` 就能
 * 写出 sessions 目录。实测撞出来一个 —— 一次调用把 cwd 传成了 id（参数顺序错了一位），于是磁盘上多了
 * `sessions/Users/keyinan/work/record.json` 这么一棵树：一条 app 永远看不见、清扫也永远碰不到的会话。
 *
 * 参数顺序错一位这种事一定会再发生，而它的代价不该是"往任意路径写文件"。所以判据放在**落盘的唯一入口**。
 */
const ID_SHAPE = /^[A-Za-z0-9_-]{1,120}$/;

function safeId(id: string): string {
  const s = String(id ?? '');
  if (!ID_SHAPE.test(s)) {
    throw new Error(tr('Invalid session id: {id}. Only letters, digits, underscores and hyphens are allowed', { id: JSON.stringify(s.slice(0, 80)) }));
  }
  return s;
}

/** 和落盘同一个判据，不抛 —— 自己拼路径 / 桶前缀的地方（如 `s3:restore`）先过这一道，`.` / `..` 进不来 */
export function isValidSessionId(id: unknown): boolean {
  return typeof id === 'string' && ID_SHAPE.test(id);
}

function dirFor(id: string): string {
  return path.join(baseDir, safeId(id));
}
/** 这条会话的目录（`~/.kirolex/sessions/<id>`）—— 「会话信息」里给人看 / 点开用。id 不合规照样抛。 */
export function sessionDirPath(id: string): string {
  return dirFor(id);
}
function recordPath(id: string): string {
  return path.join(dirFor(id), 'record.json');
}
function transcriptPath(id: string): string {
  return path.join(dirFor(id), 'transcript.jsonl');
}
/** Exposed so the attach path can size its session/load budget by how much
 *  history kiro-cli actually has to read back. */
export function transcriptFileSize(id: string): number {
  try { return fs.statSync(transcriptPath(id)).size; } catch { return 0; }
}

/** The chat's whole history rendered as one readable document. It exists so a
 *  rebuilt backend can be handed a PATH instead of 78 replayed turns: the model
 *  reads whichever part it needs. Regenerated from the transcript at rebuild
 *  time, so it can never drift from the source of truth. */
export function historyFilePath(id: string): string {
  return path.join(dirFor(id), 'history.md');
}

/** Does the rendered history exist? Used to refresh it only for chats whose
 *  backend was actually handed that path, instead of creating it for every chat. */
export function hasHistoryFile(id: string): boolean {
  try { return fs.existsSync(historyFilePath(id)); } catch { return false; }
}
export function writeHistoryFile(id: string, text: string): string {
  refuseAdvancedOnlyWrite(id);
  const target = historyFilePath(id);
  ensureDir(id);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, redactString(text), 'utf-8');   // 凭证落盘前遮掉（redact.ts）
  fs.renameSync(tmp, target);
  return target;
}
/** 同 `writeHistoryFile`，异步（MB 级的 history.md 不卡主进程）。临时文件名各自独立，不和同步那条撞同一个 `.tmp`。 */
export async function writeHistoryFileAsync(id: string, text: string): Promise<string> {
  refuseAdvancedOnlyWrite(id);
  const target = historyFilePath(id);
  ensureDir(id);
  const tmp = `${target}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fs.promises.writeFile(tmp, redactString(text), 'utf-8');   // 凭证落盘前遮掉（redact.ts）
    await fs.promises.rename(tmp, target);
  } catch (err) {
    try { await fs.promises.rm(tmp, { force: true }); } catch { /* 下次启动的 .tmp 清扫会收 */ }
    throw err;
  }
  return target;
}

/** The CONTEXT SNAPSHOT the last send actually carried.
 *
 *  Diagnostics, not protocol. The snapshot is derived from the transcript AT SEND TIME,
 *  so once the conversation moves on it cannot be reconstructed — it has to be captured
 *  as it goes out. Overwritten on every send (one file per chat), so it stays bounded
 *  however long the chat runs.
 *
 *  Memory layers are excluded on purpose: they are editable in their own tabs, and
 *  duplicating them here only buried the part that cannot be seen anywhere else. */
export function lastInjectionPath(id: string): string {
  return path.join(dirFor(id), 'last-injection.md');
}

export function writeLastInjection(id: string, snapshot: string): void {
  refuseAdvancedOnlyWrite(id);
  /*
    **收到过后台命令 / 监视输出的会话不另存快照**：快照是从会话记录拼的，里面会带着那段输出（可能有凭证），
    而那段输出只该留在会话记录里、不额外落盘。旧的那份一起删掉 —— 不然快照视图里挂着的是过时的东西。
  */
  if (readRecord(id)?.bgOutputSeen) {
    try { fs.rmSync(lastInjectionPath(id), { force: true }); } catch { /* 没有就算了 */ }
    return;
  }
  ensureDir(id);
  const target = lastInjectionPath(id);
  const header = '# 上一次发送实际带给模型的上下文快照\n'
    + `# 会话 ${id}\n`
    + `# 发送时间 ${new Date().toISOString()}\n`
    + `# ${snapshot.length} 字符（不含 global / project 记忆，那些在各自的标签页里看）\n`
    + `${'='.repeat(70)}\n\n`;
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, header + redactString(snapshot), 'utf-8');   // 快照是诊断用的存档：凭证遮掉（发出去的那份不受影响）
  fs.renameSync(tmp, target);
}

export function readLastInjection(id: string): { text: string; at: number } | null {
  try {
    const p = lastInjectionPath(id);
    const { mtimeMs } = fs.statSync(p);
    /*
      `/clear` 之前发出去的那份装着清空前的历史 —— 快照页不再读回它（文件留着）。否则它出现在可编辑的
      快照页里，一保存就成了清空之后的 override，把旧历史又发给模型。
    */
    const cleared = Number(readRecord(id)?.clearedAt);
    if (Number.isFinite(cleared) && cleared > 0 && mtimeMs <= cleared) return null;
    return { text: fs.readFileSync(p, 'utf-8'), at: mtimeMs };
  } catch {
    return null;   // nothing has been injected for this chat yet
  }
}

/** A HAND-EDITED context block that replaces the generated one for this chat.
 *
 *  Separate file from `last-injection.md` on purpose: that one is an ARCHIVE of what
 *  already went out (rewritten by every send, and editing it would change nothing —
 *  those bytes are in the backend's conversation already). This one is an INPUT, so
 *  it must survive the next send instead of being overwritten by it.
 *
 *  It is sticky until removed, which is the risk: a curated block does not grow with
 *  the conversation, so it goes stale exactly the way a frozen `history.md` did. The
 *  dialog therefore states which of the two is in effect and offers one click back to
 *  the generated one. */
export function contextOverridePath(id: string): string {
  return path.join(dirFor(id), 'context-override.md');
}

export function readContextOverride(id: string): { text: string; at: number } | null {
  try {
    const p = contextOverridePath(id);
    const text = fs.readFileSync(p, 'utf-8');
    if (!text.trim()) return null;      // an empty file is not an override
    const { mtimeMs } = fs.statSync(p);
    /*
      `/clear` 之前手改保存的快照装着清空前的历史 —— 它不再生效（文件留着，不删），
      否则 ride-along 会绕过 `readTranscript` 的水位线把旧历史再喂给模型。清空之后新保存的照旧生效。
    */
    const cleared = Number(readRecord(id)?.clearedAt);
    if (Number.isFinite(cleared) && cleared > 0 && mtimeMs <= cleared) return null;
    return { text, at: mtimeMs };
  } catch {
    return null;
  }
}

export function writeContextOverride(id: string, text: string): void {
  refuseAdvancedOnlyWrite(id);
  ensureDir(id);
  const target = contextOverridePath(id);
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, text, 'utf-8');
  fs.renameSync(tmp, target);
}

/** Back to the generated snapshot. Returns false when there was nothing to remove. */
export function clearContextOverride(id: string): boolean {
  if (isAdvancedOnlySession(id)) return false;   // advanced 的上下文不动
  try {
    fs.unlinkSync(contextOverridePath(id));
    return true;
  } catch {
    return false;
  }
}

/**
 * 磁盘上这条是不是 kirolex-advanced 的会话（判据见 `advancedOnly.ts`）—— 是的话标准版**不改它的任何文件**。
 * 下面每个会改 record / transcript / 目录的函数都先问它：入口那层（index.ts）挡住的是正常路径，
 * 这里挡住的是以后新加、忘了挡的那条。
 */
export function isAdvancedOnlySession(id: string): boolean {
  try { return isAdvancedOnly(readRecord(id)); } catch { return false; }
}

function refuseAdvancedOnlyWrite(id: string): void {
  if (isAdvancedOnlySession(id)) {
    throw new Error(tr('This session belongs to KiroLex Advanced; the standard edition does not modify it.'));
  }
}

/**
 * **删掉的会话不许再建出记录** ——「周报」在标准版冒出来：advanced 删了三条 flow 执行会话，适配器迟到的
 * session/new 返回又把 sessions/<id>/record.json 建了出来（「New Chat」、没有 purpose、attached），
 * 于是 advanced 专属的项目里有了「普通会话」。
 *
 * 判据由 index.ts 注入（`deletedSessionIds` + 墓碑）：删掉了就不许再写 record.json / 追加 transcript ——
 * 不管目录还在不在（删除进行中、被占用没挪走的也一样：它对 app 来说已经不存在了）。
 * 唯一的例外是用户手动「从云端恢复」这条会话（`beginRestore`）：恢复就是要它回来，恢复成功后调用方清掉墓碑。
 */
let deletedSessionCheck: (id: string) => boolean = () => false;
export function setDeletedSessionCheck(check: (id: string) => boolean): void {
  deletedSessionCheck = check;
}
/** 一次手动恢复。`cancelled`：恢复途中这条会话又被删了（`cancelRestore`）—— 这次恢复作废 */
interface RestoreRun { cancelled: boolean }
/**
 * 同一条会话可能同时有好几次恢复在途（侧栏「下载回本机」+ 备份页「恢复」同时点 —— 下载回本机那层还会合并成同一个下载，
 * 用的是**第一次**登记的取消判据）。所以按 id 记下**全部**在途的，删除时一起作废，谁也不漏。
 */
const restoring = new Map<string, Set<RestoreRun>>();
export class RestoreCancelled extends Error {}
/**
 * 手动恢复期间放行这条会话的写入（恢复开始**之前**的删除不挡：恢复就是要它回来）。
 * `check()` 在每次等网络之后、写文件之前、清墓碑之前调：恢复途中又删了就抛 `RestoreCancelled`。
 * `end()` 恢复成功失败都要调。
 */
export function beginRestore(id: string): { check(): void; cancelled(): boolean; end(): void } {
  const run: RestoreRun = { cancelled: false };
  let runs = restoring.get(id);
  if (!runs) { runs = new Set(); restoring.set(id, runs); }
  runs.add(run);
  return {
    check() { if (run.cancelled) throw new RestoreCancelled(tr('This session has been deleted')); },
    cancelled() { return run.cancelled; },
    end() {
      const cur = restoring.get(id);
      if (!cur) return;
      cur.delete(run);
      if (!cur.size) restoring.delete(id);
    },
  };
}
/** 删除流程调：这条会话所有在途的恢复一起作废、不再放行写入。返回作废了几次恢复 */
export function cancelRestore(id: string): number {
  const runs = restoring.get(id);
  if (!runs) return 0;
  for (const run of runs) run.cancelled = true;
  restoring.delete(id);
  return runs.size;
}
/** 删掉了（删除集合 / 墓碑），而且不是正在手动恢复 —— 不许再写它的记录 */
export function isDeletedForWrite(id: string): boolean {
  try { return !restoring.has(id) && deletedSessionCheck(id); } catch { return false; }
}
/**
 * 目录不在、而且删掉了 → 建目录就是把它复活。
 * 导出给 index.ts 里自己建目录的那几处（`getSessionDir` / `sessionFilesDir` / S3 合并拉文件）在 mkdir 之前问。
 */
export function wouldResurrect(id: string): boolean {
  try { return !fs.existsSync(dirFor(id)) && isDeletedForWrite(id); } catch { return false; }
}
function refuseResurrect(id: string, via: string): boolean {
  if (!isDeletedForWrite(id)) return false;
  logger.warn('delete-session', `${via} refused: ${id} was deleted; not writing sessions/${id}`);
  return true;
}

function ensureDir(id: string): string {
  const d = dirFor(id);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

/**
 * 记录还不存在时先记下来，等它出现再写进去 —— 「flow 会话又被加进分屏」的最后一环。
 *
 * 时序事实（实测日志）：`newSession` 一返回，renderer 就标记 purpose，但**记录是第一次 prompt 时才创建的**：
 *   03:53:52 会话创建 → 03:53:54 `purpose LOST … 等了 2s 记录还没出现` → 03:53:59 `prompt received`（此时才有记录）
 * 所以「读记录 → 改 → 写」这条路在会话最年轻的那几秒必然失败，而那几秒恰恰是身份最需要被记下的时候
 * （分屏的自动播种/领养就在这中间跑）。上一版让 handler 等 2 秒，方向就错了：等多久都是赌落盘时刻。
 *
 * 改成异步补写：记录在就直接改，不在就挂起，`createSession` 一建记录立刻应用。挂起项只活在内存里 ——
 * 它代表「这一次运行里刚发生的一个意图」，落盘反而会在下次启动时把陈旧意图写到别的会话上。
 */
const pendingPatches = new Map<string, Partial<SessionRecord>>();

/** 合并一份挂起补丁 —— PURE，便于测试：只覆盖补丁里出现过的键。 */
export function mergePending(rec: SessionRecord, patch: Partial<SessionRecord> | undefined): SessionRecord {
  if (!patch) return rec;
  return { ...rec, ...patch };
}

/**
 * 写一个字段，不管记录现在有没有。返回它是立刻写进去了，还是挂起等记录。
 */
export function patchRecord(id: string, patch: Partial<SessionRecord>): 'written' | 'pending' | 'refused' {
  const rec = readRecord(id);
  if (isAdvancedOnly(rec)) return 'refused';   // advanced 的记录不改
  if (isDeletedForWrite(id)) return 'refused';   // 删掉的会话：不写、不挂起、不等它「出现」
  if (rec) {
    writeRecord(mergePending(rec, patch));
    pendingPatches.delete(id);
    return 'written';
  }
  pendingPatches.set(id, { ...(pendingPatches.get(id) || {}), ...patch });
  return 'pending';
}

/** 有没有挂起的补丁 —— 只给日志和测试用。 */
export function pendingPatchFor(id: string): Partial<SessionRecord> | undefined {
  return pendingPatches.get(id);
}

/** Create + persist a new session record. */
export function createSession(id: string, profile: AgentProfile, title = 'New Chat'): SessionRecord {
  if (refuseResurrect(id, 'createSession')) throw new Error(tr('This session has been deleted'));
  ensureDir(id);
  const now = Date.now();
  const base: SessionRecord = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    id,
    createdAt: now,
    updatedAt: now,
    lastActivityAt: now,   // 没有消息的会话 = 建出来的时刻
    title,
    profile,
    executorState: 'detached',
  };
  // 会话创建之前就到达的那些标记（purpose / flow / primeMode）在这里落地
  const rec = mergePending(base, pendingPatches.get(id));
  pendingPatches.delete(id);
  writeRecord(rec);
  // touch transcript so the file exists
  if (!fs.existsSync(transcriptPath(id))) fs.writeFileSync(transcriptPath(id), '');
  return rec;
}

/**
 * **写盘这一道关：会话不进 KiroLex Advanced 专属的项目** —— 发消息、新建、移动、S3 恢复、跟随云端归属、
 * 冲突合并……各入口都有前置拒绝（给用户的提示更早），这里是兜底：以后新加、忘了挡的那条路也到不了盘上。
 *
 * 写入后的 `profile.projectId` 和磁盘上的不同、并且是 advanced 专属项目 → 换回磁盘上原来的项目
 * （原来未分组就还是未分组），记一条日志，其余字段照常写。不抛错：上层流程不被打断。
 * 换的是 `rec.profile`（新对象，不动调用方可能共享的那份 profile），调用方手里的记录和盘上一致。
 */
function keepOutOfAdvancedProject(rec: SessionRecord, via: string): void {
  const next = String(rec.profile?.projectId ?? '').trim();
  if (!next) return;
  const prev = readRecord(rec.id)?.profile;
  const prevId = String(prev?.projectId ?? '').trim();
  if (next === prevId || !isAdvancedOnlyProjectName(next)) return;
  const profile: AgentProfile = { ...rec.profile };
  if (prevId) profile.projectId = prev!.projectId; else delete profile.projectId;
  if (prev?.unassigned) profile.unassigned = true; else delete profile.unassigned;
  rec.profile = profile;
  logger.warn('session', `${via}: refused to put ${rec.id} into KiroLex Advanced project ${JSON.stringify(next)}; kept ${prevId ? JSON.stringify(prevId) : 'ungrouped'}`);
}

/** Overwrite record.json (metadata is small + rewritable). false = 没写（advanced 的 / 删掉的会话）。 */
export function writeRecord(rec: SessionRecord): boolean {
  if (isAdvancedOnlySession(rec.id)) return false;   // advanced 的记录：跳过，不改
  if (refuseResurrect(rec.id, 'writeRecord')) return false;
  keepOutOfAdvancedProject(rec, 'writeRecord');
  ensureDir(rec.id);
  rec.updatedAt = Date.now();
  const tmp = recordPath(rec.id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, recordPath(rec.id)); // atomic replace
  return true;
}

/**
 * **`localDir` 是别的电脑的路径就改成本机的 files/**（`sessionLocalDir.ts`）—— 同步合并 / 从桶里恢复 / 跟随云端归属都经
 * `writeRecordKeepUpdatedAt` 落盘；本机还没有这条记录时合并结果直接是云上那份，它的 `localDir` 是那台的
 * （Mac 的 /Users/…/files 到了 Windows 上不存在）。本机自己的路径、项目目录不动。
 */
function localizeLocalDir(rec: SessionRecord): void {
  const r = localizeRecordLocalDir(rec, rec.id, {
    platform: process.platform,
    localFilesDir: path.join(dirFor(rec.id), 'files'),
    exists: (p) => fs.existsSync(p),
  });
  if (!r.from) return;
  rec.localDir = r.rec.localDir;
  logger.warn('session', `${rec.id}: localDir 是别的电脑的路径，改成本机的：${r.from} -> ${rec.localDir}`);
}

/** Overwrite record.json WITHOUT bumping updatedAt (sync-side bookkeeping that is
 *  not a user edit, e.g. following another machine's project/archive move). */
export function writeRecordKeepUpdatedAt(rec: SessionRecord): boolean {
  if (isAdvancedOnlySession(rec.id)) return false;
  if (refuseResurrect(rec.id, 'writeRecordKeepUpdatedAt')) return false;
  keepOutOfAdvancedProject(rec, 'writeRecordKeepUpdatedAt');
  localizeLocalDir(rec);
  ensureDir(rec.id);
  const tmp = recordPath(rec.id) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2));
  fs.renameSync(tmp, recordPath(rec.id)); // atomic replace
  return true;
}

export function readRecord(id: string): SessionRecord | null {
  try {
    const raw = fs.readFileSync(recordPath(id), 'utf-8');
    // Return the RAW persisted record. executorState is write-only metadata that
    // main keeps accurate via attach/detach writes; it is NOT normalized here,
    // because callers do read-modify-write (memory injection, projectId) and a
    // read-time mutation would silently persist 'detached' onto a live executor.
    // Stale 'attached' left by a crash is reset once at startup (see
    // markAllExecutorsDetached) — nothing branches on it at runtime.
    return JSON.parse(raw) as SessionRecord;
  } catch {
    return null;
  }
}

/** One-time startup sweep: after a restart no executor is alive, so any record
 *  left in a live state (attached/attaching) is stale — reset it to detached.
 *  Writes the file directly to PRESERVE updatedAt (so session ordering, which
 *  sorts by updatedAt, is not scrambled). */
export function markAllExecutorsDetached(): void {
  if (!fs.existsSync(baseDir)) return;
  for (const id of fs.readdirSync(baseDir)) {
    const rec = readRecord(id);
    if (isAdvancedOnly(rec)) continue;   // advanced 自己管它的执行器状态
    if (rec && (rec.executorState === 'attached' || rec.executorState === 'attaching')) {
      rec.executorState = 'detached';
      try {
        writeRecordKeepUpdatedAt({ ...rec, id }); // no updatedAt bump; 按目录名写，不跟记录里的 id 走
      } catch { /* best-effort */ }
    }
  }
}

/**
 * 会话记录上的 flow 引用跟着重命名走 —— 返回改了几条。
 *
 * `record.flow` 是身份（主会话删除保护、画布装载、复用判据全靠它），标题只是显示 —— 但 `titleFlow` 会用标题
 * 兜底认人，所以两样都得迁。`retitle` 由调用方注入，这个模块不该反向依赖调用方。
 */
export function renameFlowInRecords(from: string, to: string, retitle: (title: string) => string): number {
  if (!fs.existsSync(baseDir)) return 0;
  const want = (from || '').trim();
  const next = (to || '').trim();
  if (!want || !next || want === next) return 0;
  let changed = 0;
  for (const id of fs.readdirSync(baseDir)) {
    const rec = readRecord(id);
    if (!rec || (rec.flow || '').trim() !== want) continue;
    writeRecord({ ...rec, flow: next, title: retitle(rec.title) });
    changed += 1;
  }
  return changed;
}

export function listSessions(): SessionRecord[] {
  if (!fs.existsSync(baseDir)) return [];
  const out: SessionRecord[] = [];
  for (const id of fs.readdirSync(baseDir)) {
    const rec = readRecord(id);
    // advanced 的会话（flow / skill）不进标准版的任何枚举：侧栏、分屏、搜索、预热、S3、项目归位、级联都走这里
    if (rec && !isAdvancedOnly(rec)) out.push(rec);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

const kirolexDir = path.join(os.homedir(), '.kirolex');

/** 项目在磁盘上有没有 advanced 的 flow 痕迹（`runs/` 非空 / `detached-flows.json` / 同名 flow 定义）—— 只 stat，不读内容。 */
function advancedProjectMarks(project: string): { hasRuns: boolean; hasDetachedFlows: boolean; hasFlowDefinition: boolean } {
  const dir = path.join(kirolexDir, 'projects', projectDirName(project));
  let hasRuns = false;
  try { hasRuns = fs.readdirSync(path.join(dir, 'runs')).length > 0; } catch { /* 没有 runs/ */ }
  const hasDetachedFlows = fs.existsSync(path.join(dir, 'detached-flows.json'));
  /* flow 定义按项目名逐字落在 flows/ 下；带路径分隔符的名字不可能是一个文件名 */
  const name = (project || '').trim();
  const hasFlowDefinition = !!name && !/[\\/]|\.\./.test(name) && fs.existsSync(path.join(kirolexDir, 'flows', `${name}.json`));
  return { hasRuns, hasDetachedFlows, hasFlowDefinition };
}

/**
 * 这些项目名里哪些是 **KiroLex Advanced 专属的项目**（判据在 `advancedOnly.isAdvancedOnlyProject`）：
 * 有 flow 痕迹，并且项目下没有任何普通会话（purpose 为空）。标准版所有列出项目的地方都按它过滤，
 * 会改项目文件 / 往项目里放会话的入口按它拒绝。
 */
export function advancedOnlyProjectsAmong(names: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const candidates = [...new Set([...names].map((n) => String(n || '').trim()).filter(Boolean))]
    .map((name) => ({ name, marks: advancedProjectMarks(name) }))
    .filter((c) => c.marks.hasRuns || c.marks.hasDetachedFlows || c.marks.hasFlowDefinition);
  if (!candidates.length) return out;   // 绝大多数项目在这里就结束了：不用去读所有会话记录
  const standard = new Map<string, number>();
  for (const rec of listSessions()) {
    if ((rec.purpose || '').trim()) continue;
    const p = String((rec.profile as any)?.projectId || '').trim();
    if (p) standard.set(p, (standard.get(p) || 0) + 1);
  }
  for (const c of candidates) {
    if (isAdvancedOnlyProject({ ...c.marks, standardSessions: standard.get(c.name) || 0 })) out.add(c.name);
  }
  return out;
}

export function isAdvancedOnlyProjectName(project: string | null | undefined): boolean {
  const p = String(project || '').trim();
  return !!p && advancedOnlyProjectsAmong([p]).has(p);
}

/** `listSessions()` 藏起来的那些（advanced 的会话）的 id —— S3 页要靠它认出「本机有、只是不显示」。 */
export function listAdvancedOnlyIds(): Set<string> {
  const out = new Set<string>();
  if (!fs.existsSync(baseDir)) return out;
  for (const id of fs.readdirSync(baseDir)) {
    if (isAdvancedOnly(readRecord(id))) out.add(id);
  }
  return out;
}

/**
 * Append ONE complete message to the durable transcript. Append-only, atomic
 * line write. Callers MUST only call this for complete messages (a user message
 * the instant it is sent; an assistant message only once fully received).
 */
export function appendMessage(id: string, msg: StoredMessage): void {
  if (isAdvancedOnlySession(id)) return;   // advanced 的 transcript 不追加
  if (refuseResurrect(id, 'appendMessage')) return;   // 删掉的会话：不追加（目录不在的话追加会把它建回来）
  ensureDir(id);
  /* 同 id 的用户消息已经在盘上了（重发 / 重试复用了原 id）：不再追加第二行 —— 读出来两条同 id 会让界面 key 冲突、残留到别的会话（transcriptParse.ts） */
  if (userMessageOnDisk(id, msg)) {
    logger.warn('transcript', `append skipped sessionId=${id} messageId=${msg.id}: 同 id 的用户消息已经在 transcript 里，不再追加第二行`);
    return;
  }
  /* 落盘的这一行遮掉凭证（redact.ts）；`msg` 本身不改 —— 这一轮发给引擎 / 渲染层显示的仍是原值 */
  fs.appendFileSync(transcriptPath(id), redactRecordLine(msg) + '\n');
  const rec = readRecord(id);
  if (!rec) return;
  /* 最近活跃跟着消息走（KiroLex 自己的提示 / 补记花费不算，见 sessionActivity.ts） */
  const at = nextLastActivity(rec.lastActivityAt, msg);
  const moved = at !== undefined && at !== rec.lastActivityAt;
  if (moved) rec.lastActivityAt = at;
  writeRecord(rec); // bump updatedAt
  if (moved) notifyActivity(id, at!);
}

/** 这一行是用户消息、而同 id 的用户消息已经在 transcript 里（`userLineAlreadyInTranscript`）。读不到文件就当不在。 */
function userMessageOnDisk(id: string, msg: StoredMessage): boolean {
  if (msg?.role !== 'user' || msg.mergeIntoMessageId || msg.usageForMessageId) return false;
  let raw = '';
  try { raw = fs.readFileSync(transcriptPath(id), 'utf-8'); } catch { return false; }
  return userLineAlreadyInTranscript(raw, msg);
}

/** 最近活跃变了 —— index.ts 注入，推给渲染层（`session:activity`）；侧栏只跟着这个推送排，不自己算 */
let activityListener: ((id: string, at: number) => void) | null = null;
export function setActivityListener(fn: ((id: string, at: number) => void) | null): void {
  activityListener = fn;
}
function notifyActivity(id: string, at: number): void {
  try { activityListener?.(id, at); } catch { /* 推送失败不影响落盘 */ }
}

/** 补老会话的 lastActivityAt 时最多读 transcript 末尾这么多（找不到算活跃的消息再整份读） */
const ACTIVITY_TAIL_BYTES = 256 * 1024;
function transcriptTail(id: string): { text: string; whole: boolean } {
  const file = transcriptPath(id);
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, ACTIVITY_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return { text: buf.toString('utf-8'), whole: len === size };
  } catch {
    return { text: '', whole: true };
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * **老会话第一次加载时补上 lastActivityAt**（transcript 最后一条算活跃的消息的 ts；没有消息用 createdAt），写回记录
 * （不动 updatedAt —— 这不是一次改动）。已经有了就原样返回。`rec` 会被就地改上这个字段。
 */
export function ensureLastActivity(rec: SessionRecord): number {
  if (typeof rec.lastActivityAt === 'number' && Number.isFinite(rec.lastActivityAt) && rec.lastActivityAt > 0) return rec.lastActivityAt;
  const tail = transcriptTail(rec.id);
  let text = tail.text;
  if (!tail.whole && lastActivityOfTranscriptText(text) === null) {
    try { text = fs.readFileSync(transcriptPath(rec.id), 'utf-8'); } catch { /* 读不到就按 createdAt */ }
  }
  const at = backfillLastActivity(rec, text) ?? rec.lastActivityAt ?? 0;
  rec.lastActivityAt = at;
  try { writeRecordKeepUpdatedAt({ ...rec }); } catch (e: any) { logger.warn('session', `${rec.id}: lastActivityAt 补写失败：${e?.message || e}`); }
  return at;
}

/**
 * **同步合并进别处的消息之后**：按合并后的 transcript 把 lastActivityAt 往后推（按消息自己的 ts，不按合并的时刻），
 * 不动 updatedAt。只往后走。返回新值（没变 = null）。
 */
export function noteActivityFromTranscript(id: string): number | null {
  const rec = readRecord(id);
  if (!rec) return null;
  let text = '';
  try { text = fs.readFileSync(transcriptPath(id), 'utf-8'); } catch { return null; }
  const fromText = lastActivityOfTranscriptText(text);
  if (fromText === null) return null;
  const cur = Number(rec.lastActivityAt);
  if (Number.isFinite(cur) && cur >= fromText) return null;
  if (!writeRecordKeepUpdatedAt({ ...rec, id, lastActivityAt: fromText })) return null;
  notifyActivity(id, fromText);
  return fromText;
}

/**
 * 这个 messageId 在盘上的状态（不在 / 在但还没回复 / 答过了）—— 发送前按它去重，见 `promptDedupe.ts`。
 * 读的是全量（不看 `/clear` 水位线）：问的是"这一条有没有落过盘"，不是"历史里还算不算它"。
 */
export function messageIdStatusOnDisk(id: string, messageId: string): MessageIdStatus {
  let raw = '';
  try { raw = fs.readFileSync(transcriptPath(id), 'utf-8'); } catch { return 'absent'; }
  const started = readRecord(id)?.startedMessageIds;
  return messageIdStatusInText(raw, messageId, Array.isArray(started) ? new Set(started) : undefined);
}

/** 记下"模型已经开始做这一条了"（`startedMessageIds`，最多留 `STARTED_KEPT` 条）。 */
export const STARTED_KEPT = 50;
export function markMessageStarted(id: string, messageId: string): void {
  const prev = readRecord(id)?.startedMessageIds;
  const list = (Array.isArray(prev) ? prev : []).filter((m) => m !== messageId);
  list.push(messageId);
  patchRecord(id, { startedMessageIds: list.slice(-STARTED_KEPT) });
}

/** 盘上回 `messageId` 的那份完整回复的正文（见 `promptDedupe.completedReplyInText`）；没有就 null。 */
export function completedReplyOnDisk(id: string, messageId: string): string | null {
  let raw = '';
  try { raw = fs.readFileSync(transcriptPath(id), 'utf-8'); } catch { return null; }
  return completedReplyInText(raw, messageId);
}

/**
 * 这条会话的历史 —— **`/clear` 的水位线（`SessionRecord.clearedAt`）之前的不算**。
 *
 * 视图（`acp:read-transcript`）、历史文件、ride-along 快照都从这里拿历史，所以只在这一处过滤。
 * 没有 `ts` 的行留着（不确定就不隐藏你的记录）。`opts.raw` 给真要全量的调用方（例如粘贴文件的引用清扫）。
 */
export function readTranscript(id: string, opts?: { raw?: boolean }): StoredMessage[] {
  return afterClearedAt(id, readTranscriptRaw(id), opts);
}

function afterClearedAt(id: string, all: StoredMessage[], opts?: { raw?: boolean }): StoredMessage[] {
  if (opts?.raw) return all;
  const at = Number(readRecord(id)?.clearedAt);
  if (!Number.isFinite(at) || at <= 0) return all;
  return all.filter((m) => !Number.isFinite(Number((m as any).ts)) || Number((m as any).ts) > at);
}

/**
 * 同 `readTranscript`，但**不卡主进程** ——「远程会话连接的前半段输入框没法输入」：transcript.jsonl 实测 2–4.5 MB，
 * 同步整读 + 逐行 JSON.parse 在 attach / hydrate 时叠加（一次 attach 8 条），主进程停住、Windows 上窗口不响应键盘。
 * 这里 `fs.promises` 读、分片解析（`transcriptParse.ts`），每片之后让出事件循环。结果和 `readTranscript` 完全一样。
 */
export async function readTranscriptAsync(id: string, opts?: { raw?: boolean }): Promise<StoredMessage[]> {
  return lagPhases.run(`transcript read ${id}`, async () => {
    let raw: string;
    try { raw = await fs.promises.readFile(transcriptPath(id), 'utf-8'); } catch { return []; }
    return afterClearedAt(id, await parseTranscriptTextChunked(raw, { yieldFn: yieldToLoop }), opts);
  });
}

/** Read the full transcript (tolerant of unknown fields + partial last line). */
function readTranscriptRaw(id: string): StoredMessage[] {
  try {
    return parseTranscriptText(fs.readFileSync(transcriptPath(id), 'utf-8'));
  } catch {
    return [];
  }
}

/** Atomically keep only raw transcript events before `messageId`. */
export function truncateTranscriptBefore(id: string, messageId: string): StoredMessage[] {
  refuseAdvancedOnlyWrite(id);
  const file = transcriptPath(id);
  const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const lines = raw.split('\n').filter((line) => line.trim().length > 0);
  const targetIndex = lines.findIndex((line) => {
    try { return (JSON.parse(line) as StoredMessage).id === messageId; }
    catch { return false; }
  });
  if (targetIndex < 0) throw new Error(tr('Message {id} was not found in the saved transcript.', { id: messageId }));

  ensureDir(id);
  const tmp = `${file}.tmp`;
  const kept = lines.slice(0, targetIndex);
  fs.writeFileSync(tmp, kept.length > 0 ? `${kept.join('\n')}\n` : '');
  fs.renameSync(tmp, file);
  const rec = readRecord(id);
  if (rec) writeRecord(rec);
  return readTranscript(id);
}

/**
 * 启动时重试上一次没删完的会话（`deleted-sessions.json` 的墓碑，见 index.ts）。
 *
 * - `suppress`：这一次要压住、不许复活的 id（调用方放进 `deletedSessionIds`）；
 * - `keep`：还要留在墓碑里的 id（没删掉的、以及跳过的 advanced 会话）。
 *
 * **advanced 的会话（flow / skill）跳过** —— 不删目录、不压住，墓碑原样留着给 advanced 自己处理。
 * 两版共用这份文件，残留的 id 可能就是它的。
 */
export function retryPendingDeletions(pending: string[]): { suppress: string[]; keep: string[]; skippedAdvanced: string[] } {
  const suppress: string[] = [];
  const keep: string[] = [];
  const skippedAdvanced: string[] = [];
  for (const id of pending) {
    if (isAdvancedOnlySession(id)) { skippedAdvanced.push(id); keep.push(id); continue; }
    suppress.push(id);
    const dir = path.join(baseDir, id);
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 });
      if (fs.existsSync(dir)) keep.push(id);
    } catch { keep.push(id); }
  }
  return { suppress, keep, skippedAdvanced };
}

/** 回收站目录名 `<id>__<时间戳>` 里的时间戳（`sessionPurge.moveDirToTrash` 写的：ISO 里的 `:` `.` 换成了 `-`）→ 毫秒；认不出给 null */
function trashStampMs(stamp: string): number | null {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/.exec(stamp);
  if (!m) return null;
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * **删除以后又被建出来的空壳**（启动时查一次，只查不改）：迟到的适配器回调把删掉的会话重新写出了一份记录
 * （修好之前留下的）。全部满足才算：
 *  - 回收站里有同 id 的目录（`trash/<id>__<时间戳>`），而且那次删除早于现在这份的 `createdAt`；
 *  - 现在这份 transcript 为空、没有 purpose、标题还是「New Chat」。
 * 有一条不满足的都不算（有消息、有用途、改过名、回收站里没有、时间对不上 / 认不出）。
 */
export function findResurrectedShells(trashDir: string): { id: string; trashedAt: number }[] {
  let trashNames: string[];
  try { trashNames = fs.readdirSync(trashDir); } catch { return []; }
  let ids: string[];
  try { ids = fs.readdirSync(baseDir); } catch { return []; }
  const out: { id: string; trashedAt: number }[] = [];
  for (const id of ids) {
    if (!ID_SHAPE.test(id)) continue;
    const rec = readRecord(id);
    if (!rec || rec.purpose || rec.title !== 'New Chat') continue;
    const createdAt = Number(rec.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    let transcript = '';
    try { transcript = fs.readFileSync(transcriptPath(id), 'utf-8'); } catch (err: any) {
      /* 只有「文件不存在」算空；读不了（EACCES / EPERM / I/O 错误）证明不了没有消息 —— 跳过，不动它 */
      if (err?.code !== 'ENOENT') {
        logger.warn('delete-session', `resurrected-shell check: cannot read transcript of ${id} (${err?.code || err?.message || err}); left alone`);
        continue;
      }
    }
    if (transcript.trim()) continue;
    const prefix = `${id}__`;
    let trashedAt: number | null = null;
    for (const name of trashNames) {
      if (!name.startsWith(prefix)) continue;
      const at = trashStampMs(name.slice(prefix.length));
      if (at !== null && at <= createdAt && (trashedAt === null || at < trashedAt)) trashedAt = at;
    }
    if (trashedAt !== null) out.push({ id, trashedAt });
  }
  return out;
}

export function deleteSession(id: string): void {
  const d = dirFor(id);
  if (isAdvancedOnlySession(id)) return;
  if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
}

/**
 * 编辑重发分叉成功后：保留下来的回复的锚点改到新的后端会话（`editFork.remapAnchorsToFork`）。tmp + rename；返回改了几条。
 */
export function remapBackendAnchors(id: string, keepIds: Iterable<string>, oldId: string, newId: string): number {
  refuseAdvancedOnlyWrite(id);
  const file = transcriptPath(id);
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf-8'); } catch { return 0; }
  const r = remapAnchorsToFork(raw, keepIds, oldId, newId);
  if (!r.changed) return 0;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, r.text);
  fs.renameSync(tmp, file);
  return r.changed;
}

/**
 * 整份重写前对着盘上那份把关（判据在 `transcriptRewrite.planTranscriptRewrite`）：盘上 replyComplete 的回复内容不许被改写，
 * 盘上比这份列表更新的消息不许丢（截断点 `cutAt` 之后的除外）—— 两条重发并发时渲染层那份列表会错位，见那里的实测。
 * 记一行前后条数和丢掉的 id；改写完整回复的记 WARN。
 */
function guardedRewriteList(id: string, onDisk: string, beforeIds: ReadonlySet<string>, messages: StoredMessage[], opts?: { cutAt?: string }): StoredMessage[] {
  /* 逐行原样（不并 steer / 消耗补记事件）：保住的那几行要原样写回去 */
  const diskMsgs: StoredMessage[] = [];
  for (const line of onDisk.split('\n')) {
    if (!line.trim()) continue;
    try { const m = JSON.parse(line) as StoredMessage; if (m && typeof m === 'object' && !beforeIds.has(m.id)) diskMsgs.push(m); } catch { /* torn line */ }
  }
  const plan = planTranscriptRewrite(diskMsgs, messages, opts);
  if (plan.protectedComplete.length) {
    logger.warn('transcript', `rewrite sessionId=${id}: 盘上已完整收尾的回复内容和渲染层不同，保留盘上的 ids=${plan.protectedComplete.join(',')}`);
  }
  logger.info('transcript', `rewrite sessionId=${id} before=${diskMsgs.length} after=${plan.kept.length}`
    + ` dropped=[${plan.dropped.join(',')}]${plan.keptNewer.length ? ` keptNewer=[${plan.keptNewer.join(',')}]` : ''}${plan.restoredReplies.length ? ` restored=[${plan.restoredReplies.join(',')}]` : ''}${plan.restoredUsers.length ? ` restoredUsers=[${plan.restoredUsers.join(',')}]` : ''}${plan.keptStall.length ? ` keptStall=[${plan.keptStall.join(',')}]` : ''}${opts?.cutAt ? ` cutAt=${opts.cutAt}` : ''}`);
  return plan.kept;
}

/** Atomically overwrite the transcript with exactly the given messages. Robust
 *  alternative to truncateTranscriptBefore for edit-and-rerun: the renderer knows
 *  precisely which messages to retain, so no id lookup (which fails for un-persisted
 *  messages like mid-turn steers) is needed. */
export function rewriteTranscript(id: string, messages: StoredMessage[], opts?: { cutAt?: string }): void {
  refuseAdvancedOnlyWrite(id);
  ensureDir(id);
  const file = transcriptPath(id);
  const tmp = `${file}.tmp`;
  /*
    调用方给的是界面上能看到的那些（水位线之后的）—— 水位线之前的原样行保住，
    否则编辑后重跑会把 `/clear` 之前的记录真删掉。
  */
  const at = Number(readRecord(id)?.clearedAt);
  const before: string[] = [];
  const beforeIds = new Set<string>();
  if (Number.isFinite(at) && at > 0 && fs.existsSync(file)) {
    // 渲染端缓存若还装着水位线之前的消息（例如自动清理时界面没清屏），它们已经在 messages 里，别写两遍
    const given = new Set(messages.map((m) => m.id));
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const m = JSON.parse(line) as StoredMessage;
        const ts = Number(m.ts);
        if (Number.isFinite(ts) && ts <= at && !given.has(m.id)) { before.push(line); beforeIds.add(m.id); }
      } catch { /* torn line */ }
    }
  }
  /* 回复的去重标记（replyTo / replyComplete）以盘上为准补回去 —— 渲染层那一份可能没带（`carryReplyMarks`） */
  let onDisk = '';
  try { onDisk = fs.readFileSync(file, 'utf-8'); } catch { /* 还没有这份文件 */ }
  /* 渲染层那份的工具输出可能是整段（读 PDF 的 20MB base64，实测 transcript 涨到 42MB）：先截到上限再遮、再写（`hugePayload.capStoredToolCalls`） */
  messages = messages.map((m) => capStoredToolCalls(m));
  /* 渲染层那份可能还是这一轮的原值：先按落盘的样子遮掉凭证，再和盘上（已遮）那份比 —— 不然完整回复会被当成「内容不同」 */
  messages = messages.map((m) => redactDeep(m).value);
  /* 盘上完整收尾的回复不改、盘上比这份列表更新的不丢（截断点 `cutAt` 之后的除外，见 `guardedRewriteList`） */
  messages = guardedRewriteList(id, onDisk, beforeIds, messages, opts);
  /* 分叉锚点同样以盘上为准补回去（`editFork.carryBackendAnchors`） */
  const kept = carryBackendAnchors(onDisk, carryReplyMarks(onDisk, messages));
  const body = [...before, ...kept.map((m) => JSON.stringify(m))].join('\n');
  fs.writeFileSync(tmp, body ? `${body}\n` : '');
  fs.renameSync(tmp, file);
  const rec = readRecord(id);
  if (rec) writeRecord(rec);
}
