/**
 * transcript.jsonl 的解析（从 sessionStore.ts 抽出来：那个模块在 `node --test` 下不能直接加载，这里能单测）。
 *
 * 两种读法结果完全一样：
 *   - `parseTranscriptText`：同步一口气解析（老路径，很多同步调用点还在用）；
 *   - `parseTranscriptTextChunked`：分片解析，每片（默认约 8ms）之后让出事件循环 ——「远程会话连接的前半段输入框没法输入」：
 *     transcript 实测 2–4.5 MB，attach / hydrate 时同步整读 + 逐行 JSON.parse 叠起来，主进程停住、Windows 上窗口不响应键盘。
 */
import { isKirolexNote } from './kirolexNote.ts';
import type { StoredMessage } from './sessionStore.ts';

/** transcript 的一行 → 追加进 `out`（或并进前面那条用户消息）。 */
export function parseTranscriptLine(line: string, out: StoredMessage[]): void {
  const t = line.trim();
  if (!t) return;
  try {
    const message = JSON.parse(t) as StoredMessage;
    /* 补记的本轮消耗（压缩那一条的花费在压缩真正完成时才到，见 `compactWait.compactUsagePatch`）：并进目标那条，不单独成一条 */
    if (message.usageForMessageId) {
      const target = out.find((candidate) => candidate.id === message.usageForMessageId);
      if (target && message.turnUsage) target.turnUsage = message.turnUsage;
      return;
    }
    if (message.mergeIntoMessageId) {
      const target = out.find((candidate) => candidate.id === message.mergeIntoMessageId);
      /* 目标是 KiroLex 的提示（也是 role:'user'）就不并：追加指令单独留一条，文字不丢 */
      if (target?.role === 'user' && !isKirolexNote(target)) {
        if (message.content) target.content = `${target.content}
${message.content}`;
        // 带附件的 steer：附件并到这一轮那条用户消息上（气泡里本来就是这么显示的）
        if (message.attachments?.length) target.attachments = [...(target.attachments || []), ...message.attachments];
        /* 记下这一段从哪开始 —— 界面按它把追加指令拆回独立的几条显示（content 照旧是合并后的）。
           只有附件、没有文字的那段没有接进 content，也就不记边界（否则拆分对不上） */
        if (message.content) (target.steerParts ||= []).push({ id: message.id, content: message.content, ts: message.ts });
        return;
      }
    }
    /* 同一个用户消息 id 又来一行（中断后重发复用了原 id，老版本照样追加）：当成同一条的重发，不另成一条（`foldResentUser`） */
    if (message.role === 'user' && !message.mergeIntoMessageId && typeof message.id === 'string' && message.id) {
      const seen = userIndex(out);
      const prev = seen.get(message.id);
      if (prev && out.includes(prev)) { foldResentUser(prev, message); return; }
      seen.set(message.id, message);
    }
    out.push(message);
  } catch { /* skip a torn final line */ }
}

/** 每份解析结果里用户消息的 id → 那一条（查同 id 重发用，不必每行线性扫一遍） */
const userIds = new WeakMap<StoredMessage[], Map<string, StoredMessage>>();
function userIndex(out: StoredMessage[]): Map<string, StoredMessage> {
  let m = userIds.get(out);
  if (!m) {
    m = new Map();
    for (const x of out) if (x?.role === 'user' && typeof x.id === 'string' && !m.has(x.id)) m.set(x.id, x);
    userIds.set(out, m);
  }
  return m;
}

/**
 * **transcript 里同一个用户消息 id 出现两次 = 同一条的重发** ——「切会话后别的会话的消息残留在聊天区」（2026-12-11）。
 *
 * 实测那条会话（s_1787652926969_0d8mpo）：原消息、三条并进它的追加指令，中断后按原 id 重发又追加了一行（2026-09，
 * 那时还没有 promptDedupe）。读出来两条同 id 的用户消息 → 界面上两组 key 一样 → React 换列表时漏删一组，留在聊天区里，
 * 切到别的会话还挂着。按 id 查的逻辑（回复配对、重跑 / 回滚定位、追加指令合并、滚动锚点）也只认得第一条。
 *
 * 所以读的时候并成一条（盘上不改）：**留在原来那条的位置**（追加指令、中断提示、被打断那一轮的半截都跟在它后面），
 * 正文 / 时间 / 其余字段取**最后那份**；追加指令仍归它：
 *   · 重发的正文和折叠后的一样（只差空白）→ 照旧按记下的边界拆开显示；
 *   · 重发的正文末尾就是那几段（`\n` 接的）→ 边界照用；
 *   · 换了拼法但都包含了 → 整条显示重发那份，不再另挂一遍；
 *   · 重发只带了原文 → 追加指令接在后面（和读盘折叠一样的形状），一个字不丢。
 * 附件两份都留（按路径去重）。
 */
function foldResentUser(target: StoredMessage, again: StoredMessage): void {
  const parts = target.steerParts;
  const folded = String(target.content ?? '');
  const attachments = [...(again.attachments || [])];
  for (const a of target.attachments || []) if (!attachments.some((b) => b.path === a.path)) attachments.push(a);
  const squash = (t: string) => t.replace(/\s+/g, '');
  let content = String(again.content ?? '');
  let steerParts = parts;
  if (parts?.length) {
    const suffix = parts.map((p) => `\n${p.content}`).join('');
    if (squash(content) === squash(folded)) content = folded;
    else if (content.endsWith(suffix)) { /* 边界照用 */ }
    else if (parts.every((p) => content.includes(p.content))) steerParts = undefined;
    else content = `${content}${suffix}`;
  }
  for (const k of Object.keys(target) as (keyof StoredMessage)[]) delete target[k];
  Object.assign(target, again, { content });
  if (steerParts?.length) target.steerParts = steerParts; else delete target.steerParts;
  if (attachments.length) target.attachments = attachments; else delete target.attachments;
}

/**
 * **追加前的兜底**（`sessionStore.appendMessage` 调）：这一行是用户消息（不是并进别的消息的事件行），而 transcript 里
 * 已经有同 id 的用户消息了 → 不该再追加（同一个 id 就是同一次提交，见 promptDedupe.ts；追加了就是上面那种重复）。
 * 先做一次子串查找，绝大多数追加是新 id，不用解析。写到一半的最后一行跳过。
 */
export function userLineAlreadyInTranscript(raw: string, msg: StoredMessage): boolean {
  if (msg?.role !== 'user' || msg.mergeIntoMessageId || msg.usageForMessageId || typeof msg.id !== 'string' || !msg.id) return false;
  const needle = JSON.stringify(msg.id);
  if (!raw || !raw.includes(needle)) return false;
  for (const line of raw.split('\n')) {
    if (!line.includes(needle)) continue;
    try {
      const m = JSON.parse(line.trim());
      if (m?.id === msg.id && m.role === 'user' && !m.mergeIntoMessageId && !m.usageForMessageId) return true;
    } catch { /* 写到一半的最后一行 */ }
  }
  return false;
}

export function parseTranscriptText(raw: string): StoredMessage[] {
  const out: StoredMessage[] = [];
  for (const line of raw.split('\n')) parseTranscriptLine(line, out);
  return out;
}

export const TRANSCRIPT_SLICE_MS = 8;

export async function parseTranscriptTextChunked(
  raw: string,
  opts: { sliceMs?: number; now?: () => number; yieldFn: () => Promise<void> },
): Promise<StoredMessage[]> {
  const sliceMs = opts.sliceMs ?? TRANSCRIPT_SLICE_MS;
  const now = opts.now ?? Date.now;
  const out: StoredMessage[] = [];
  const lines = raw.split('\n');
  let sliceAt = now();
  for (let i = 0; i < lines.length; i++) {
    parseTranscriptLine(lines[i], out);
    if (now() - sliceAt >= sliceMs) {
      await opts.yieldFn();
      sliceAt = now();
    }
  }
  return out;
}
