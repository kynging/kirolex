/**
 * **整份重写 transcript 时，盘上哪些东西不许被渲染层那份列表盖掉** —— PURE（`sessionStore.rewriteTranscript` 调它）。
 *
 * 实测（会话 s_1796268512263_7yy5ng，2026-12-04）：断线重连后两条重发并发，渲染层手里那份列表错了位 ——
 * 新问题那条不在、上一轮「这个包含command id吗」的回复（`msg_1796363470401`，早就 replyComplete）被换成了新问题的回答。
 * 随后一次 rewriteTranscript 拿它整份覆盖了盘上记录：新问题那条、主进程刚落盘的回复全没了，上一轮的回答被永久盖掉。
 *
 * 两条规则：
 *   1. **盘上 replyComplete 的助手消息内容不改**：传进来的同 id 条目内容不同 → 用盘上那一行（`protectedComplete`，调用方记 WARN）。
 *      完整收尾的回复只由主进程写一次（`flushAssistant`），渲染层没有理由改它的正文。
 *   2. **盘上比这份列表更新的消息不丢**：位于列表里最后一条已知（盘上也有）消息之后、列表里没有的那些 ——
 *      主进程刚 `appendMessage` 的用户消息 / 回复，渲染层还不知道 —— 原样接在后面（`keptNewer`）。
 *      **助手消息的 id 两边常常不一样**（kiro 流式时界面用自己生成的 id，落盘用主进程的，见 renderer/messageReconcile.ts），
 *      所以盘上那条回复所属的那一轮（`replyTo`，没有就是它前面最近的用户消息）在列表里已经有回复、或者列表里有同样正文的回复时，
 *      算列表已经有它了，不另接（否则同一个回答写两遍）。**但只在列表那一轮的正文完整包含盘上这份时才算**：
 *      界面漏收了尾巴（只有前半截）、或者那一轮在界面上没有回复，而盘上那份是完整收尾的 → 按轮对齐换回盘上那一行
 *      （`restoredReplies`，正文和完成标记都在），界面那几段被它包含的不再另写。列表中段的轮次同样这么对齐。
 *      例外只有一个：调用方给了截断点 `cutAt`（用户主动的「编辑重跑」/ 打断后覆盖 / 回滚，就是要丢掉那一条及之后），
 *      盘上 `cutAt` 那一条及之后的照旧丢；`cutAt` 不在盘上（没落盘的 steer 之类）时按调用方的意思丢。
 *   3. **列表中间漏掉的用户问题按盘上顺序补回**（`restoredUsers`）—— 列表里有它的回答不能当成可以删掉它的依据。
 *   4. **静默卡住写下的提示永远不丢**（`silentStall.isSilentStallNoteGroup`：「这一轮 N 分钟没有输出，已中断并自动重发一次」/ 连续两次卡住的恢复卡）——
 *      截断点之后的也留着、接在最后（`keptStall`）。实测那一次「这一轮因长时间没有输出被中断」的说明事后在记录里找不到，用户全程不知道发生了什么。
 *   其余没在列表里的（列表中段的助手消息）和原来一样不留；并进列表里某条的事件行（steer 合并 / 消耗补记）也不另接。
 */
import { isSilentStallNoteGroup } from './silentStall.ts';

export interface RewriteMsg {
  id?: string;
  role?: string;
  content?: string;
  replyComplete?: true | boolean;
  replyTo?: string;
  kirolex?: boolean;
  mergeIntoMessageId?: string;
  usageForMessageId?: string;
  noteGroup?: string;
}

export interface RewritePlan<T> {
  /** 要写的消息（顺序即写盘顺序）。 */
  kept: T[];
  /** 盘上有、这次没写的 id。 */
  dropped: string[];
  /** 盘上比列表新、按规则 2 保住的 id。 */
  keptNewer: string[];
  /** 内容不同、按规则 1 用了盘上那份的 id。 */
  protectedComplete: string[];
  /** 界面那一轮只有半截（或没有）、按轮对齐换回盘上完整回复的 id。 */
  restoredReplies: string[];
  /** 列表中间漏掉、按盘上顺序补回的用户问题的 id。 */
  restoredUsers: string[];
  /** 截断点之后、按规则 4 保住的静默卡住提示的 id。 */
  keptStall: string[];
}

export function planTranscriptRewrite<T extends RewriteMsg>(disk: readonly T[], given: readonly T[], opts?: { cutAt?: string }): RewritePlan<T> {
  const givenIds = new Set(given.map((m) => m.id).filter((x): x is string => typeof x === 'string' && !!x));
  const diskComplete = new Map<string, T>();
  for (const m of disk) {
    if (m?.role === 'assistant' && m.replyComplete && typeof m.id === 'string') diskComplete.set(m.id, m);
  }
  const squash = (t: unknown) => String(t ?? '').replace(/\s+/g, '');
  const isBaseUser = (m: T) => m?.role === 'user' && !m.kirolex && !m.mergeIntoMessageId;
  const protectedComplete: string[] = [];
  const kept: T[] = [];
  /* 换成盘上整份之后，界面上同一轮后面那几段（思考块切开的，正文都在盘上那份里）不再另写，否则同一段写两遍 */
  let restored = '';
  for (const m of given) {
    if (isBaseUser(m)) restored = '';
    const d = typeof m.id === 'string' ? diskComplete.get(m.id) : undefined;
    if (d && d.content !== m.content) {
      protectedComplete.push(m.id as string);
      kept.push(d);
      restored = squash(d.content);
      continue;
    }
    if (restored && m?.role === 'assistant' && !d && squash(m.content) && restored.includes(squash(m.content))) continue;
    kept.push(m);
  }

  let lastKnown = -1;
  for (let i = disk.length - 1; i >= 0; i--) {
    const id = disk[i]?.id;
    if (typeof id === 'string' && givenIds.has(id)) { lastKnown = i; break; }
  }
  const cutIdx = opts?.cutAt ? disk.findIndex((m) => m?.id === opts.cutAt) : -1;
  /* 给了截断点但它不在盘上：按调用方的意思，列表之后的都不留（原来的行为） */
  const newerEnd = opts?.cutAt ? (cutIdx >= 0 ? cutIdx : lastKnown + 1) : disk.length;
  /**
   * 盘上这条回复属于哪一轮：`replyTo`，没有就往前找基础那条用户消息。
   */
  const turnOf = (i: number): string => {
    const m = disk[i];
    let turn = typeof m.replyTo === 'string' ? m.replyTo : '';
    for (let j = i - 1; !turn && j >= 0; j--) if (isBaseUser(disk[j])) turn = String(disk[j].id || '');
    return turn;
  };
  const diskIds = new Set(disk.map((m) => m?.id));
  /**
   * **列表中间漏掉的用户问题补回去**（按盘上顺序，放在盘上它后面第一条留下来的消息前面）—— 列表里有它的回答、没有它，
   * 不能当成"可以删掉这条问题"的依据（否则回答的 replyTo 指着一条不存在的问题）。截断点 `cutAt` 及之后的不补；
   * 最后一条已知消息之后的由下面「比列表新的」那段接上。并进别的消息的事件行不算。
   */
  const knownIds = new Set(givenIds);
  const restoredUsers: string[] = [];
  for (let i = 0; i < Math.min(newerEnd, lastKnown + 1); i++) {
    const m = disk[i];
    if (m?.role !== 'user' || typeof m.id !== 'string' || !m.id || knownIds.has(m.id) || m.mergeIntoMessageId || m.usageForMessageId) continue;
    let at = kept.length;
    for (let j = i + 1; j < disk.length; j++) {
      const id = disk[j]?.id;
      if (typeof id !== 'string' || !knownIds.has(id)) continue;
      const k = kept.findIndex((x) => x.id === id);
      if (k >= 0) { at = k; break; }
    }
    kept.splice(at, 0, m);
    knownIds.add(m.id);
    restoredUsers.push(m.id);
  }
  /** `kept` 里第 turn 轮的回复段（按基础那条用户消息分轮；💭 思考段不算），以及这一轮最后一条的位置。 */
  const turnSegments = (turn: string): { segs: number[]; end: number } => {
    let base = '';
    const segs: number[] = [];
    let end = -1;
    for (let k = 0; k < kept.length; k++) {
      const m = kept[k];
      if (isBaseUser(m)) base = String(m.id || '');
      if (base !== turn) continue;
      end = k;
      if (m?.role === 'assistant' && !String(m.content ?? '').startsWith('💭 ')) segs.push(k);
    }
    return { segs, end };
  };
  /**
   * **按轮对齐，盘上的完整回复不许被界面那份半截顶掉**：盘上这一轮的回复（id 和界面不同 —— kiro 流式常见）正文不全在界面那一轮里
   * （界面漏收了尾巴、或者压根没有这一轮的回复），而盘上那份是完整收尾的（或者包含界面那份）→ 用盘上那一行，
   * 界面那一轮里被它包含的段（界面自己的 id，盘上没有）不再另写。界面那一轮已经完整包含它 → 算列表已经有它了。
   * 截断点 `cutAt` 及之后的不动。
   */
  const restoredReplies: string[] = [];
  const restoreInTurn = (i: number): 'represented' | 'restored' | 'other' => {
    const m = disk[i];
    const turn = turnOf(i);
    if (!turn || !knownIds.has(turn)) return 'other';
    const body = squash(m.content);
    const { segs, end } = turnSegments(turn);
    const shown = segs.map((k) => squash(kept[k].content)).join('');
    if (body && shown.includes(body)) {
      /*
        界面那一轮已经完整包含它：写界面那几段，但**回复归属和完成标记跟过去** —— 两边 id 不同时 carryReplyMarks 按 id 补不回来，
        标记一丢，这一问就不算「答过了」，之后的流式文字还会接到这条旧回答后面（liveReply 只认 replyComplete 不接）。
        每段补 replyTo，完成标记落在这一轮最后一段上（流式只看最后一条）；界面那段自己已经带着的不动。
      */
      if (typeof m.replyTo === 'string' || m.replyComplete) {
        const last = segs[segs.length - 1];
        for (const k of segs) {
          const seg = kept[k];
          /* 归属和完成标记分开补：已有 replyTo 的不改它，但最后一段照样补完成标记（只要它回的就是这一问） */
          const addTo = seg.replyTo === undefined && typeof m.replyTo === 'string';
          const owner = addTo ? m.replyTo : seg.replyTo;
          const addDone = !!m.replyComplete && k === last && !seg.replyComplete && (owner === m.replyTo || m.replyTo === undefined);
          if (!addTo && !addDone) continue;
          kept[k] = { ...seg, ...(addTo ? { replyTo: m.replyTo } : {}), ...(addDone ? { replyComplete: true as const } : {}) };
        }
      }
      return 'represented';
    }
    if (!body || !(m.replyComplete || body.includes(shown))) return segs.length ? 'represented' : 'other';
    /* 界面那一轮里被盘上这份包含的段去掉（盘上也有的段不动），盘上这份放在这一轮回复的位置上 */
    const drop = segs.filter((k) => !diskIds.has(kept[k].id) && !!squash(kept[k].content) && body.includes(squash(kept[k].content)));
    const at = drop.length ? drop[0] : end + 1;
    for (let d = drop.length - 1; d >= 0; d--) kept.splice(drop[d], 1);
    kept.splice(Math.min(at, kept.length), 0, m);
    restoredReplies.push(String(m.id));
    return 'restored';
  };
  for (let i = 0; i < Math.min(newerEnd, lastKnown + 1); i++) {
    const m = disk[i];
    if (m?.role !== 'assistant' || typeof m.id !== 'string' || !m.id || givenIds.has(m.id) || String(m.content ?? '').startsWith('💭 ')) continue;
    if (m.mergeIntoMessageId || m.usageForMessageId) continue;
    restoreInTurn(i);
  }
  /* 找不到所属一轮的回复：按正文比，列表里有同样正文的就算有了 */
  const givenReplies = given
    .filter((m) => m?.role === 'assistant' && !String(m.content ?? '').startsWith('💭 '))
    .map((m) => squash(m.content)).filter(Boolean);
  const keptNewer: string[] = [];
  /* 留下来的、所属那一轮列表不知道的回复的正文 —— 列表里错挂到别的轮上的同一份（界面自己的 id，盘上没有）不再另写 */
  const newerReplies: { body: string; turn: string }[] = [];
  for (let i = lastKnown + 1; i < newerEnd; i++) {
    const m = disk[i];
    if (typeof m?.id !== 'string' || !m.id || givenIds.has(m.id)) continue;
    /* 并进前面某条的事件行（steer 合并 / 消耗补记），目标在列表里：列表那份已经是并过的（或者有意不要），再接一遍会并两次 */
    const target = m.mergeIntoMessageId || m.usageForMessageId;
    if (target && givenIds.has(target)) continue;
    if (m.role === 'assistant') {
      const r = restoreInTurn(i);
      if (r !== 'other') { if (r === 'restored') keptNewer.push(m.id); continue; }
      const b = squash(m.content);
      if (!turnOf(i) && b && givenReplies.some((g) => g.includes(b))) continue;
      if (b) newerReplies.push({ body: b, turn: turnOf(i) });
    }
    kept.push(m);
    keptNewer.push(m.id);
  }
  /*
    **只去掉真正错挂的那条**：界面自己的 id（盘上没有）、没完整收尾、挂在某一轮 T 下面，而 T 在盘上已经有自己的回复
    （而且正文不是这条）、这条的正文又出现在**另一轮**刚补回来的回复里 —— 那是这一轮的回答被界面挂到了上一轮下面。
    别的轮次自己的回答（盘上那一轮的回复就是它、或者完整收尾了、或者 replyTo 指着自己那一轮）一律不动，
    正文一样也不动：不同的问题完全可以有同样的回答。
  */
  if (newerReplies.length) {
    const diskTurnText = new Map<string, string>();
    for (let i = 0; i < disk.length; i++) {
      const m = disk[i];
      if (m?.role !== 'assistant' || String(m.content ?? '').startsWith('💭 ') || m.mergeIntoMessageId || m.usageForMessageId) continue;
      const t = turnOf(i);
      if (t) diskTurnText.set(t, `${diskTurnText.get(t) || ''}${squash(m.content)}`);
    }
    const bases: string[] = [];
    let cur = '';
    for (const m of kept) { if (isBaseUser(m)) cur = String(m.id || ''); bases.push(cur); }
    for (let k = kept.length - 1; k >= 0; k--) {
      const m = kept[k];
      if (m?.role !== 'assistant' || diskIds.has(m.id) || m.replyComplete) continue;
      const b = squash(m.content);
      const turn = bases[k];
      if (!b || !turn) continue;
      const own = diskTurnText.get(turn) || '';
      if (!own || own.includes(b)) continue;
      const hit = newerReplies.find((r) => r.turn !== turn && r.body.includes(b));
      if (!hit || (m.replyTo !== undefined && m.replyTo !== hit.turn)) continue;
      kept.splice(k, 1);
    }
  }
  /* 规则 4：静默卡住的提示（截断点之后的也算）没在 kept 里就接在最后 */
  const keptStall: string[] = [];
  {
    const have = new Set(kept.map((m) => m.id));
    for (const m of disk) {
      if (!m?.kirolex || !isSilentStallNoteGroup(m.noteGroup) || typeof m.id !== 'string' || !m.id || have.has(m.id)) continue;
      kept.push(m);
      have.add(m.id);
      keptStall.push(m.id);
    }
  }
  const keptIds = new Set(kept.map((m) => m.id));
  const dropped = disk
    .map((m) => m?.id)
    .filter((id): id is string => typeof id === 'string' && !!id && !keptIds.has(id));
  return { kept, dropped: [...new Set(dropped)], keptNewer, protectedComplete, restoredReplies, restoredUsers, keptStall };
}
