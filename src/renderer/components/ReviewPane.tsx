import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { CommentBox, CommentOpener } from './CommentBox';
import { OpenBoxLayer } from './OpenBoxLayer';
import { placeQuoteFloat, floatMaxWidth } from '../quoteFloat';
import { checkHandResult, handInstruction, parseHandInstruction } from '../directEditHand';
import { PdfView, quoteSpot, type QuoteSelection, type QuoteBadgeSpec, type PdfRevisionApi } from './PdfView';
import { rejectInstruction, rejectStillThere, type RevItem } from '../revisionModel';
import { docTextSince } from '../revisionClient';
import {
  anchorFromRange, locateQuote, parseQuoteKey, quoteAlive, quoteHandOffRules, quoteKey, quotePromptLine, quotesToSave, restoreQuotes,
  liveQuotes, newQuoteId, shortQuote, quoteListPage, type QuoteHit, type QuoteKind, type QuoteMark, type QuoteStatus, quoteOneLine, type QuoteAnchor,
} from '../pdfQuote';
import { pageBlocks, lineBlocks, dropSpan, displayGroups, groupAnchorOf, mdLine, spanRange, shouldBumpMark, sliceLines, spliceLines, insertAfterLines, deleteLines, patchReplyOutcome, locateBlock, backupThenSend, clearSent, createSubmitGate, submitFromBox, type ReviewBlock, WORD_LIVE_RE, wordLivePrompt, newWordLiveTag, runWordLiveJob, quoteSendPlan, type WordLiveIo } from '../reviewBlocks';
import { rewritePatch, singleRange, exactKeep, type EditRange } from '../rewritePatch';
import { diffChanges, trustedChanges, remapChanges, planUndo, markLayout, UNDO_REFUSED, type AiMark, type AiMarkState } from '../aiChanges';
import { lostFields, lostFieldsByChange } from '../../main/reviseBlock.ts';
import { noteChanged } from '../../main/deckPreview.ts';
import { getAiMarks, updateAiMarks, subscribeAiMarks, aiRoundOf, beginAiRound, recordAiWrite } from '../aiMarkStore';
import { MarkdownView } from './ChatArea';
import { restoreGetJson, restoreSet } from '../uiRestore';
import { marksKeyOf, takeSavedMarks, putSavedMarks, moveSavedMarks, ownReviewJobs, SlotMap, otherPanesOfPath, remapOtherPane } from '../reviewMarksKey';
import { reviewSelectAll, lastInteraction, coversWhole } from '../selectAllScope';
import { putReviewItem, patchReviewItem, removeReviewItem, remapReviewLines, liveReviewItems, useReviewQueueForPath, reviewItemLine, reviewItemLost, liveMarkKey, type ReviewQueueItem } from '../reviewQueue';
import { forgetRetryTicket, rememberRetryTicket, remapResumable, resumableFrom, resumableTicket, reusableAfterReload, type Resumable } from '../reviewResume';
import { useLang, useT } from '../hooks/useLang';
import { noteVariants, t as translate, type Lang } from '../i18n';
import { isTerminalKeyEvent } from '../terminalKeys.ts';

/**
 * 走逐页预览的那些 —— `.pdf` 直接画，其余先由主进程用 LibreOffice 转成 PDF。
 * 必须和主进程 `deckPreview.CONVERTIBLE_EXTS` 那张表一致（测试钉着）：这边多一个，那个文件就会卡在
 * "转不了"；少一个，它就被甩给系统应用。
 */
export const DECK_EXTS = ['pdf', 'pptx', 'ppt', 'ppsx', 'pps', 'odp', 'docx', 'doc', 'odt', 'rtf'];
export function isDeckPath(p: string): boolean {
  const m = /\.([A-Za-z0-9]+)$/.exec(String(p || '').trim());
  return !!m && DECK_EXTS.includes(m[1].toLowerCase());
}

/**
 * **没提交的标记活过重启** ——「右侧 comment 中有哪些内容，这个 kirolex 一重启就重置了，应该记录下来自动恢复」。
 * 按（会话, 文件）存一份（`reviewMarksKey.ts`：A、B 各开一个同一文件的标签时草稿各是各的；`restoreSet`：设置里「重启后恢复界面状态」开着才落盘，关着只活过 reload）。
 *
 * 文本那侧的标记挂在行号上，而重启之间文件可能被改过 —— 所以连同那一行的**原文**一起存，读回来时按原文
 * 重新找它现在在第几行（几处一样就取离原来最近的）；找不到的那条丢掉，不把意见挂到别的段上。
 */
const MARKS_KEY = 'kirolex-review-marks';
/**
 * **能选字、对一句话提意见**的那几种（2026-12-24「Word 预览审阅缺少互动」）：Word 类转出来的 PDF 和 .pdf 本身。
 * PPT 不叠文字层 —— 它按页当场改（`deckReviseSlideText`），那条路的行为不动。
 */
export const QUOTABLE_RE = /\.(docx|doc|odt|rtf|pdf)$/i;
const QUOTE_GLYPH: Record<QuoteKind, string> = { revise: '💬', drop: '✕', insert: '＋' };
/** Word 实时改的一条**轮到它时**怎么定稿（`WordLiveIo.prepare`）：给提示和页号，或者不发的原因。 */
type WordLivePlan = (tag: string, cancelled: () => boolean) => ReturnType<WordLiveIo['prepare']>;

/*
  **按文件、不按 pane 的那几样** ——「为什么我点删除的时候 queue 里增加了两条消息？」
  队列是闭包，pane 卸掉（换标签、藏预览栏）它照样跑。所以它要的东西都不能放在 pane 自己身上：
    · `chains`   这份文件的「读→问→写」串行链 —— 新挂上的 pane 另起一条链的话，两条链会对同一份文件同时写；
    · `fileText` 这份文件**此刻**的正文 —— 卸掉的那个 pane 的 textRef 不再更新，拿它当底稿会把后来的改动盖掉；
    · `paneApis` 此刻挂着的那个 pane 的 setter —— 后台那条跑完要放回标记、挂原因、清草稿，得落到你看得见的那个 pane 上。
*/
const chains = new Map<string, Promise<unknown>>();
function serializeFor<T>(path: string, job: () => Promise<T>): Promise<T> {
  /* 前一个不管成没成都接着跑 —— 一次失败不该把后面排着的都堵死 */
  const next = (chains.get(path) || Promise.resolve()).then(job, job);
  chains.set(path, next.catch(() => {}));
  return next;
}
const fileText = new Map<string, string>();
/** 上一次从 props 收到的正文 —— 只有 props 真的变了才覆盖 `fileText`（落盘后、上层还没把新正文传下来的那一帧，props 还是旧的）。 */
const lastPropText = new Map<string, string>();
type PaneApi = {
  setDraftLive: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setApplyNote: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setDropped: React.Dispatch<React.SetStateAction<Record<number, true>>>;
  setWholeDraft: React.Dispatch<React.SetStateAction<string>>;
  setMarkOrder: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  setNotes: React.Dispatch<React.SetStateAction<string[] | null>>;
  setQuotes: React.Dispatch<React.SetStateAction<Record<string, QuoteMark>>>;
  setLiveDone: React.Dispatch<React.SetStateAction<Array<{ id: string; page: number; label: string; key?: string }>>>;
  /** 页文字 —— 只给 `since` 之后确认为当前这一版的那份，否则 null（Word 实时改发之前重新找原文用） */
  textsSince: (since: number) => string[] | null;
  typeDraft: (key: string, next: string) => void;
  clearDraft: (key: string) => void;
  setWriteWarn: React.Dispatch<React.SetStateAction<string>>;
};
const paneApis = new Map<string, PaneApi>();
/**
 * 每个（会话, 文件）**第一次提交前重新读一次** —— 主进程的写回白名单只在内存里：重启之后恢复出来的标签页、
 * 当时没读成的远端文件都不在上面，不读一次的话模型改好了也写不回去。读一次（`workspaceRead`）就按这条会话登记了。
 * 读成了记住，读不成下次提交再试；返回读不成的原因。
 */
const registered = new Set<string>();
const registerOnce = async (sessionId: string | undefined, path: string, lang: Lang = 'zh'): Promise<string | null> => {
  const key = `${sessionId || ''}\n${path}`;
  if (registered.has(key)) return null;
  try {
    await window.kiroApi.workspaceRead(sessionId, path);
    registered.add(key);
    return null;
  } catch (err: any) {
    /* 去掉 Electron 套的那层「Error invoking remote method 'workspace:read': Error: 」，只留真正的原因 */
    return String(err?.message || err || translate(lang, 'Couldn\'t read it')).replace(/^Error invoking remote method '[^']*': (Error: )?/, '');
  }
};
/** 「AI 刚改过」的编号 —— 撤销按它认那一处。标记本身按文件存在 `aiMarkStore`（pane 卸掉也还在）。 */
let aiMarkSeq = 0;
const NO_AI_MARKS: AiMarkState = { base: '', marks: [] };
/** 被取消的那些（按 ticket）—— 和队列本身一样跟着文件走，不跟着 pane。 */
const cancelledTickets = new Set<string>();
/**
 * **没做成、可以按同一次提交再来的那些** —— 路径 → 标记 → ticket + 当时的意见。主进程回了 `retrySame`
 * （那一问没拿到完整回复：网络断了、超时、被停掉 / 截断）时记下；意见一字没改再点 ✓ 就用回这张 ticket
 * （同一个 messageId，会话里不再多一条、答过的那一问也不再问一遍）。模块级：pane 卸掉还在；跟着标记落盘（`retryTickets`）。
 */
/* **按（会话, 文件）分格**（`SlotMap`）：主进程按 ticket 去重、不看会话 —— A 的 ticket 不能被 B 对同一处的同一句意见拿去用 */
const retryTicketsByPath = new SlotMap<Resumable>();
/** 这几张 ticket 的某一问没拿到完整回复（主进程回 `retrySame`）—— 失败放回标记时据此记进 `retryTicketsByPath`。 */
const retrySameTickets = new Set<string>();
/** 所有 `reviseInSession` 都走这里：记下主进程说"可以按同一次再来"的那些 ticket。 */
async function reviseVia(input: Parameters<NonNullable<typeof window.kiroApi.reviseInSession>>[0]): Promise<any> {
  return trackRetry(input.ticket, await window.kiroApi.reviseInSession?.(input));
}
/** deck 一页版面文字的改写也走同一套（`deck:revise-slide-text` 和 `review:revise-in-session` 去重规则一样）。 */
async function slideVia(input: Parameters<NonNullable<typeof window.kiroApi.deckReviseSlideText>>[0]): Promise<any> {
  return trackRetry(input.ticket, await window.kiroApi.deckReviseSlideText?.(input));
}
function trackRetry(ticket: string | undefined, res: any): any {
  if (res?.retrySame && ticket) retrySameTickets.add(ticket);
  /* 模型答了却没做成（不带 retrySame 的错误）：这张 ticket 不再沿用（`forgetRetryTicket`，在 enqueue 跑完时摘） */
  else if (ticket && res && !res.ok && !res.cancelled && res.error) finalTickets.add(ticket);
  return res;
}
/** 这几张 ticket 的结局是"模型答了却没做成"—— 跑完时从 `retryTicketsByPath` 里摘掉，再提交就是新的一次。 */
const finalTickets = new Set<string>();
/** 失败、意见放回标记 `key` 时调：这张 ticket 能按同一次再来就记下（`rememberRetryTicket`）。 */
function rememberRetry(sessionId: string | undefined, path: string, key: string, text: string, ticket: string): void {
  if (!retrySameTickets.delete(ticket)) return;
  retryTicketsByPath.set(sessionId, path, rememberRetryTicket(retryTicketsByPath.get(sessionId, path) || {}, key, text, ticket));
}
/** deck 那侧「整批交给会话」的那道门 —— 按文件、不按 pane：等备份期间换了 pane 再点提交，也不会把同一批再发一遍。 */
const handoffGates = new Map<string, ReturnType<typeof createSubmitGate>>();
function handoffGateFor(path: string) {
  let g = handoffGates.get(path);
  if (!g) { g = createSubmitGate(); handoffGates.set(path, g); }
  return g;
}

/** 路径比较用的样子（斜杠方向、大小写不算 —— Windows 上盘符大小写会变）。 */
const normPath = (p: string) => String(p || '').replace(/\\/g, '/').toLowerCase();
const samePath = (a: string, b: string) => normPath(a) === normPath(b);
/**
 * 每个文件最后一次在盘上变化的时间（Word 实时改）—— 轮到一条对着原文的意见时，页文字要是**这之后**重新取的才算「当前这一版」：
 * 前一条刚改完、预览还在重新转换时，拿旧那版去找原文，就会把已经改掉的那句话当成还在。
 */
const fileChangedAt = new Map<string, number>();
let fileWatchOff: (() => void) | null = null;
function watchFileChanges(): void {
  if (fileWatchOff) return;
  fileWatchOff = window.kiroApi.onWorkspaceFileChanged?.((ev) => { fileChangedAt.set(normPath(ev.path), Date.now()); }) ?? null;
}

/**
 * 一块的 Markdown —— **按内容记住**，内容没变就不重渲染。「为什么直接编辑文字这么卡」：每敲一个字这个 pane
 * 整个重渲染，而 `MarkdownView` 不是 memo 的 —— 一份几百块的文档，每个按键都把几百块重新解析、重新画一遍。
 */
const MdBlock = memo(({ md }: { md: string }) => <MarkdownView content={md} />);
type SavedMarks = {
  drafts: Record<string, string>;
  dropped: number[];
  whole: string;
  order: Record<string, number>;
  /** 行号 → 那一行的原文（只有文本那侧有）。 */
  anchors?: Record<string, string>;
  /**
   * **提交了、还没写进文件的那些**（标记的键）—— 它们也照标记的样子存在上面几样里。
   *
   * 「我之前提交给 ontap 这个会话的要求加一段怎么消失了」「我提交的删除也没生效」：队列跑在窗口里，
   * 一次 reload（实测是改代码触发的整页刷新）把排着的、在跑的全抹了 —— 而提交那一刻标记已经清掉了，
   * 什么都没剩。现在没写完的那些照样落盘，reload / 重启回来时**作为标记放回去**，挂一句"上次没做完"，
   * 你再提交一次就行。（在跑的那一轮回复到了也没人接，所以不能假装它会自己续上。）
   */
  interrupted?: string[];
  /** `interrupted` 里每一条是哪一张 ticket —— 回来时问主进程它是不是其实已经写完了（`review:tickets-done`）。 */
  interruptedTickets?: Record<string, string>;
  /** 没做成、可以按同一次提交再来的那些（标记 → ticket + 意见，见 `retryTicketsByPath`）—— reload 回来再点 ✓ 也还是同一次。 */
  retryTickets?: Resumable;
  /** 对着原文的那几条（键 → 种类 + 锚点，见 `pdfQuote.ts`）—— 意见的字在 `drafts` 里。 */
  quotes?: Record<string, QuoteMark>;
};
const EMPTY_MARKS = { drafts: {} as Record<string, string>, dropped: {} as Record<number, true>, whole: '', order: {} as Record<string, number>, interrupted: [] as string[], interruptedTickets: {} as Record<string, string>, retryTickets: {} as Resumable };

export function loadMarks(path: string, text: string | null, sessionId?: string): typeof EMPTY_MARKS {
  /* 这条会话自己那份；旧存档只按路径存的，第一次读时认领过来（只认领一次） */
  const { saved, next } = takeSavedMarks(restoreGetJson<Record<string, SavedMarks>>(MARKS_KEY), sessionId, path);
  if (next) restoreSet(MARKS_KEY, Object.keys(next).length ? JSON.stringify(next) : null);
  if (!saved || typeof saved !== 'object') return { ...EMPTY_MARKS };
  /* 旧行号 → 新行号。deck 那侧是页号，原样用 */
  const move = (line: number): number | null => {
    if (text === null) return line;
    const want = saved.anchors?.[String(line)];
    if (want === undefined) return null;
    let best: number | null = null;
    for (const b of lineBlocks(text)) {
      if (b.kind !== 'line' || b.text !== want) continue;
      if (best === null || Math.abs(b.index - line) < Math.abs(best - line)) best = b.index;
    }
    return best;
  };
  const rekey = (k: string): string | null => {
    const m = /^(\+|=|drop:)?(\d+)$/.exec(k);
    if (!m) return k;                       // `note:页`、整篇 —— 不随正文挪
    const to = move(Number(m[2]));
    return to === null ? null : `${m[1] || ''}${to}`;
  };
  const drafts: Record<string, string> = {};
  for (const [k, v] of Object.entries(saved.drafts || {})) {
    const nk = rekey(k);
    if (nk && String(v || '').trim()) drafts[nk] = String(v);
  }
  const dropped: Record<number, true> = {};
  for (const line of saved.dropped || []) { const to = move(Number(line)); if (to !== null) dropped[to] = true; }
  const order: Record<string, number> = {};
  for (const [k, v] of Object.entries(saved.order || {})) { const nk = rekey(k); if (nk) order[nk] = Number(v) || 0; }
  const interrupted: string[] = [];
  const interruptedTickets: Record<string, string> = {};
  for (const k of saved.interrupted || []) {
    const nk = rekey(String(k));
    if (!nk) continue;
    interrupted.push(nk);
    const tk = saved.interruptedTickets?.[String(k)];
    if (tk) interruptedTickets[nk] = tk;
  }
  const retryTickets: Resumable = {};
  for (const [k, v] of Object.entries(saved.retryTickets || {})) {
    const nk = rekey(k);
    if (nk && v && typeof v.ticket === 'string' && typeof v.text === 'string') retryTickets[nk] = { ticket: v.ticket, text: v.text };
  }
  return { drafts, dropped, whole: String(saved.whole || ''), order, interrupted, interruptedTickets, retryTickets };
}

/**
 * 对着原文的那几条（Word / PDF）—— 和 `loadMarks` 读同一格（`loadMarks` 先跑，旧存档那一格已经认领过来了）。
 * 锚点按原文存，读回来原样用；此刻在文档里找不找得到由界面按页文字判（找不到标「原文已变」）。
 */
export function loadQuotes(path: string, sessionId?: string): Record<string, QuoteMark> {
  const { saved } = takeSavedMarks(restoreGetJson<Record<string, SavedMarks>>(MARKS_KEY), sessionId, path);
  return restoreQuotes(saved?.quotes);
}

function saveMarks(path: string, marks: SavedMarks | null, sessionId?: string): void {
  const all = putSavedMarks(restoreGetJson<Record<string, SavedMarks>>(MARKS_KEY), sessionId, path, marks);
  restoreSet(MARKS_KEY, Object.keys(all).length ? JSON.stringify(all) : null);
}

/** 会话换了 id（复制 / 分叉的会话发第一条消息、建出真 id）：它名下没提交的草稿跟过去（App 里会话列表那段调） */
export function moveReviewMarks(from: string, to: string): void {
  retryTicketsByPath.moveSession(from, to);
  const next = moveSavedMarks(restoreGetJson<Record<string, SavedMarks>>(MARKS_KEY), from, to);
  if (next) restoreSet(MARKS_KEY, Object.keys(next).length ? JSON.stringify(next) : null);
}

/**
 * 看一个文本 / Markdown 文件，并**逐行（逐块）提意见** ——「像门一样增加一个评论然后提交修改」。
 *
 * 从 feature/flow 搬过来。两种文件共用一个 pane，因为它们本来是一件事：你看，然后你说哪里要改。
 *
 *   文本 / Markdown     每行一块（标题带整节、列表项带子项、围栏带整段），块和评论在一起
 *   `.pdf` / deck       `.pdf` 直接、`.pptx` 等先由主进程用 LibreOffice 转成 PDF，**pdf.js 自己画**
 *                       （每页一张 canvas，见 `PdfView` 为什么不用内置查看器）；有讲稿时讲稿和它的意见在右栏，
 *                       版面的评论入口在每页底下。`.pptx` 还能当场改一页的字/版面、改一页讲稿（要 python-pptx）
 *
 * ## 积累模式 —— 先标记，一次提交
 *
 * 「把 comment 功能做成积累模式，也就是填写的 comment 或删除先标记，不管在哪一处点确认按钮的时候一起提交修改」。
 *
 *   · **标记**：💬 框里写的字就是这一段的修改意见、＋ 框里写的是要加在这一段后面的内容、✕ 把这一段标成删除
 *     （再点一次 ↩ 取消）。写完不用按任何东西 —— 点别处框就收起，意见留在那一段下面（点它接着改，✕ 去掉）。
 *     草稿就是标记（`draftLive`），所以没有「记下」那一步。
 *   · **提交**：任何一个框里的「✓ 确认」、或者最下面的「提交」，提交的都是**全部标记**（`submitAll`）。
 *
 * 提交之后每一处排进这份文件的队列，一条一条做（读→问→写 串行，见 `serialize`）：文本那侧 ＋ → 💬 → ✕ → 整篇，
 * 都由**打开这份文件的那条会话**生成、KiroLex 写回（`reviewWriteFile`，写前备份）；位置按原文找，前面的改动
 * 挪了行号也找得到。deck 那侧当场改得了的（`.pptx` 一页的字、一页讲稿）照样当场改，改不了的（加页、删页、
 * `.pdf`、整份的意见）拼成**一条**消息发给那条会话。
 */
/** 一份 deck / pdf（只读的历史 blob）→ 转好的 PDF 字节（比较版本用；转不了给 null） */
async function deckPdfBytes(file: string): Promise<Uint8Array | null> {
  try {
    const r: any = await window.kiroApi.previewDeck?.(undefined, file);
    if (!r?.ok || !r.pdf) return null;
    const b: any = await window.kiroApi.previewPdfBytes?.(undefined, r.pdf);
    if (!b?.ok || !b.base64) return null;
    const bin = atob(String(b.base64));
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
    return buf;
  } catch { return null; }
}

/** 修订模式「原始版本」：钉住的基准快照，只读渲染（不给会话 = 没有批注 / 改写入口；blob 本身也是只读文件） */
const RevisionOriginal: React.FC<{ sessionId?: string; path: string }> = ({ sessionId, path }) => {
  const t = useT();
  const [blob, setBlob] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void window.kiroApi.revisionReadBase?.(sessionId, path).then((r) => { if (live) setBlob(r?.ok && r.blob ? r.blob : null); }).catch(() => { if (live) setBlob(null); });
    return () => { live = false; };
  }, [sessionId, path]);
  if (blob === undefined) return <p className="rv-pdf-progress">{t('Loading…')}</p>;
  if (!blob) return <p className="rv-review-why">{t('The baseline snapshot of this file is not available, so the original version cannot be shown.')}</p>;
  return <ReviewPane key={blob} path={blob} />;
};

export const ReviewPane: React.FC<{
  path: string;
  /** 文本文件的正文。按**行**切块在 `lineBlocks` 里做。PDF / deck 不传。 */
  text?: string;
  /**
   * 这份文件在盘上最后一次变化的时间 —— **deck 靠它重取预览**。文本那侧不需要（正文是 `text` 传进来的，
   * 一变就重渲染）；deck 的 PDF 和讲稿是这里自己取的，不放进依赖的话会话改完 pptx 屏幕上还是旧那十四页。
   */
  changedAt?: number;
  /** 文件名像不像 Markdown —— 是就逐行渲染成 Markdown，否则 `<pre>` 原文。 */
  markdown?: boolean;
  /**
   * 把 KiroLex 自己改不了的那些发给**打开这份文件那条会话**（它的 `sendMessage`，不是此刻选中的那条）。
   *
   * 「是不是应该给这个 tab 记录它是从哪个会话打开的，就从这个会话提交更改」：那条会话才见过这份文件。
   * 只有 deck 那侧用（加页/删页、`.pdf`、整份的意见、改不了这一页的那种）—— 普通消息，进 transcript。
   */
  onSubmit?: (prompt: string) => void;
  /** 在不在 comment 模式。默认关 —— 大多数时候你只是想看一眼。 */
  commenting?: boolean;
  /**
   * 这个标签页的**主人会话** —— 改写在它里面问，写回也以它的名义（路径按它解析、白名单按它查）。
   * 不传就只能看：没有地方能让这些意见生效，给入口只会让人以为改了。
   */
  sessionId?: string;
  /**
   * 改完写回文件之后通知上层，把新正文交回去 —— 否则你看的还是旧那份（监听也会刷，但那要等一拍）。
   *
   * 落盘由 KiroLex 做（`reviewWriteFile`），不让那条会话自己动文件：两个写者对同一个文件
   * 要么改两遍要么互相覆盖。
   */
  onRewritten?: (text: string) => void;
  /**
   * 文本那侧的逐块列表外面再包一层（右侧预览的「这次改了哪里」，见 `PreviewChangeLayer`）。只是显示：
   * 每块 `<li>` 带上它覆盖的源文件行号（`data-sl` / `data-el`）供它定位，标记和草稿的数据一点不动。
   */
  changeLayer?: (list: React.ReactNode) => React.ReactNode;
  /**
   * **修订模式**（Word / PPT / PDF，照 Word「审阅 → 修订」）：预览栏的标签页给 true —— 累计标出基准以来的全部改动、逐处接受 / 拒绝。
   * 「🕘 历史」/ 原始版本那种只读预览不给。
   */
  revisions?: boolean;
}> = ({ path, text = '', markdown, onSubmit, commenting, sessionId, onRewritten, changedAt, changeLayer, revisions }) => {
  const t = useT();
  const lang = useLang();
  const isDeck = isDeckPath(path);
  /**
   * PDF 字节 —— **不是 blob URL / file://**：渲染层取不到 `file://`（dev 下 origin 是 localhost:5173），
   * 而 Chromium 自带的 PDF 查看器在 Electron 里是个空框（`plugins` 默认关）。字节交给 `PdfView` 自己画。
   */
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  /** `bytes` 的镜像 —— "同一份 PDF 就别重画"那个判断要读它，而它不该进 effect 的依赖。 */
  const bytesRef = useRef<Uint8Array | null>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);
  /** 每页的演讲者备注 —— PDF 里看不到它们，而讲稿正是要审的东西 */
  const [notes, setNotes] = useState<string[] | null>(null);
  /** 讲稿为什么没有（多半是没装 python-pptx）—— 说出来，而不是让那一列悄悄不见 */
  const [notesWhy, setNotesWhy] = useState('');
  /** 这份 deck 能不能当场改（只有 `.pptx`）—— 主进程说了算 */
  const [editable, setEditable] = useState(false);
  /** 转不出来的原因 + 装什么（没有 LibreOffice 时那条命令单独给，配一个复制按钮） */
  /** 这一次加载 / 重载失败的原因（已经有一版在显示时只在最下面一行说，见 `why` 和 `rv-reload-why`） */
  const [loadWhy, setWhy] = useState<string | null>(null);
  const [install, setInstall] = useState('');
  const [copied, setCopied] = useState(false);
  /** 上一次拿到的那份 PDF 的路径 / 内容指纹 —— 判断"这次要不要重画十四页"（改讲稿不改 PDF） */
  const lastPdfRef = useRef<string | null>(null);
  const lastHashRef = useRef<string | null>(null);
  /** 哪一块的 💬 框开着（deck：哪一页的版面框）。 */
  const [openAt, setOpenAt] = useState<number | null>(null);
  /** 哪一块后面的 ＋ 框开着 —— 和 💬 互斥（同一时刻只开一个框，见 `openBox`）。 */
  const [insertAt, setInsertAt] = useState<number | null>(null);
  /**
   * 哪一块的 **✎ 直接改** 框开着 ——「应该加一个直接修改的按钮」（门上那个「✎ 改正文」）：你自己改这一块的
   * Markdown，不经过模型。同样先标记（键 `=行号`），提交时 KiroLex 直接把这一块换成你写的那份。
   */
  const [editAt, setEditAt] = useState<number | null>(null);
  /** 讲稿那条通道哪一页的框开着。 */
  const [noteOpenAt, setNoteOpenAt] = useState<number | null>(null);
  /**
   * 讲稿的 **✎ 直接改** 开在哪一页 + 框里的字 + 在写 / 没写成的原因。不是标记：「保存」就当场写回 .pptx。
   * 同一时刻只开一个（别的页的 ✎ 先藏起来），免得换一页就把没保存的字丢了。
   * `base`：打开时这一页的讲稿 —— 保存时拿它当 `expect`：编辑期间这一页被别的改动动过（会话改了 pptx、
   * PowerPoint 里存了一下）就不写，免得把那次改动整页盖掉。
   */
  const [noteEdit, setNoteEdit] = useState<{ page: number; text: string; base: string; busy?: boolean; why?: string } | null>(null);
  /**
   * **标记**（= 草稿）—— 键：💬 是锚点行号 / 页号，＋ 是 `+行号`，讲稿是 `note:页`。写了字就算标记了。
   *
   * 这一层拿着、不放在 `CommentBox` 里：框挂在**别的行**下面（整节的框挂在整节末尾），上层任何一次让它
   * 重挂载的重渲染都会把框里的 `useState` 重跑一遍 —— 正在写的字当场变回空
   * （「打断了之后之前写的东西没有保存」）。提上来之后重渲染、关掉再点开都还在。
   */
  /** 上次没提交的标记 —— 「重启后恢复界面状态」（见 `loadMarks`）。只在挂载时读一次。 */
  const [initialMarks] = useState(() => {
    const m = loadMarks(path, isDeck ? null : text, sessionId);
    /*
      "上次没做完"的那些里，**还在后台排 / 在跑的**不是没做完 —— 它们只是换了个 pane 在显示。不把它们当标记放回去，
      否则你下一次提交会把同一条再排一遍（实测：点了个删除，queue 里多出一条重复的改写）。
    */
    /* 按此刻的行号认（`liveMarkKey`）—— 存的时候也是按它存的，前面的改动挪过行号也对得上 */
    /* 只看**这条会话自己**提交的 —— 别的会话对同一文件的改写不是这里的草稿 */
    const live = new Set(ownReviewJobs(liveReviewItems(path), sessionId).filter((i) => i.persist?.key).map((i) => liveMarkKey(i)));
    if (!live.size) return m;
    for (const k of live) {
      if (k.startsWith('drop:')) delete m.dropped[Number(k.slice(5))];
      else if (k === 'whole') m.whole = '';
      else delete m.drafts[k];
    }
    m.interrupted = m.interrupted.filter((k) => !live.has(k));
    return m;
  });
  /*
    上次没做成、可以按同一次再来的那些：模块里还没有（这是 reload / 重启之后第一次打开）就从落盘的那份接上 ——
    **连同"上次没做完"的那些**（`interruptedTickets`）：reload 之后那一次可能还在跑、也可能已经因为网络失败结束了
    （那时没有窗口，收不到 `retrySame`）。先一律当成"还是那一次"记下（跟着标记落盘，再 reload 也不丢），
    下面问过主进程再把**已经写完**的、**模型答了却没做成**的摘掉（`reusableAfterReload`）。沿用是安全的：
    主进程按 messageId 去重 —— 盘上有的不再追加，答完的那一问用盘上的回复，不会再发一遍。
  */
  if (!retryTicketsByPath.has(sessionId, path)) {
    const carried = resumableFrom(initialMarks.interruptedTickets, new Set(Object.values(initialMarks.interruptedTickets)), (k) => (
      k.startsWith('drop:') ? '' : k === 'whole' ? initialMarks.whole : initialMarks.drafts[k]
    ));
    const all = { ...initialMarks.retryTickets, ...carried };
    if (Object.keys(all).length) retryTicketsByPath.set(sessionId, path, all);
  }
  const [draftLive, setDraftLive] = useState<Record<string, string>>(initialMarks.drafts);
  /**
   * **对着原文的标记**（Word / PDF：选中一段字 → 💬 改这里 / ✕ 删掉这段 / ＋ 在这后面加）—— 键 → 种类 + 锚点（`pdfQuote.ts`）。
   * 意见的字和别的标记一样在 `draftLive[键]` 里；✕ 不用写字。和别的草稿同一份落盘（`quotesToSave`），切走切回还在。
   */
  const [quotes, setQuotes] = useState<Record<string, QuoteMark>>(() => loadQuotes(path, sessionId));
  /* 落盘那段读它（那段的依赖不带 quotes：每次 quotes 有该存的变化都伴着草稿 / 先后顺序的变化 —— 写字、✕ 一条会排先后、去掉一条会清草稿） */
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  /** Word 实时改：刚改好的那几条（原位说一句「已改好」，一会儿自己收起）。 */
  const [liveDone, setLiveDone] = useState<Array<{ id: string; page: number; label: string; key?: string }>>([]);
  useEffect(() => {
    if (!liveDone.length) return;
    const timer = window.setTimeout(() => setLiveDone((cur) => cur.slice(1)), 15000);
    return () => window.clearTimeout(timer);
  }, [liveDone]);
  /**
   * **✎ 直接改**开着的那一处（第 14 轮）：选中的原文锚点 + 框里的字（预填原文）+ 在写 / 没写成的原因；`fallback` = 能「交给会话改」。
   * 不是标记：「保存」就当场写进 .docx。同一时间只开一个框（`closeBoxes` 也关它）。
   */
  const [directEdit, setDirectEdit] = useState<{ key: string; anchor: QuoteAnchor; text: string; busy?: boolean; why?: string; fallback?: boolean } | null>(null);
  /** 哪一条对着原文的框开着（💬 / ＋）。 */
  const [quoteOpen, setQuoteOpen] = useState<string | null>(null);
  /** PdfView 滚动容器里那个不随视图重画的层（正在写的选区框 portal 进去，第 21 轮） */
  const [openLayerEl, setOpenLayerEl] = useState<HTMLElement | null>(null);
  /** 原文已被改动之后点了「对新内容重新选择」的那个框（下一次选中的那段字就是它的新位置） */
  const [reattach, setReattach] = useState<string | null>(null);
  /** 要 PdfView 回到页面视图（每加一回一次） */
  const [pageViewSeq, setPageViewSeq] = useState(0);
  /** 此刻选中的那一段字（出浮动工具条）。 */
  const [quoteSel, setQuoteSel] = useState<QuoteSelection | null>(null);
  /** 工具条自己量出来的大小（贴在选区下方 / 上方、右边往回收都按它算；没量到之前按一个常见宽度） */
  const [quoteBarSize, setQuoteBarSize] = useState({ w: 330, h: 34 });
  useLayoutEffect(() => {
    const el = rootRef.current?.querySelector('.rv-quote-bar') as HTMLElement | null;
    if (el && (Math.abs(el.offsetWidth - quoteBarSize.w) > 1 || Math.abs(el.offsetHeight - quoteBarSize.h) > 1)) setQuoteBarSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  /** 整份文档每一页此刻的文字（PdfView 取完交上来）—— 按原文 + 上下文找回每一条在哪；null = 还没取到。 */
  const [pageTexts, setPageTexts] = useState<string[] | null>(null);
  /**
   * 页文字是哪一刻确认为「当前这一版」的：这一版取完文字时（下面的 effect），或者文件变了、重取一遍发现 PDF 一模一样时
   * （那时页文字照旧是对的）。Word 实时改发之前按它判页文字新不新（`textsSince`）。
   */
  const pageTextsRef = useRef<string[] | null>(null);
  pageTextsRef.current = pageTexts;
  const textsAtRef = useRef(0);
  useEffect(() => { if (pageTexts) textsAtRef.current = Date.now(); }, [pageTexts]);
  /*
    "上次没做完"的那些里，有的其实**做完了**：回复到的时候窗口不在，主进程自己拼、自己写了（`apply`）。
    问主进程一句，做完的那几条从标记里摘掉 —— 否则你再提交一次，同一处就改了两遍。
  */
  /**
   * 你再提交同一条（意见没改）时 `enqueue` 用回哪张 ticket —— 上次没做成的、reload 前没做完的都在 `retryTicketsByPath` 里
   * （还在主进程里跑的，主进程合并到原来那一次；已经结束的，按同一个 messageId 重试）。用一次就摘掉。
   */
  const takeResumable = (key: string, text: string): string | undefined => {
    /* 只看不摘：这次重试要是又没做成（远端还连不上之类），下次还得是这张 —— 做成了 / 答了却没做成才摘（见 enqueue） */
    return resumableTicket(retryTicketsByPath.get(sessionId, path) || {}, key, text);
  };
  useEffect(() => {
    const byTicket = initialMarks.interruptedTickets;
    const tickets = Object.values(byTicket);
    if (!tickets.length) return;
    /* 问主进程这几张后来怎样了：写完了 / 模型答了却没做成的不再沿用（`reusableAfterReload`）；还在跑、没拿到完整回复、不知道的留着 */
    void window.kiroApi.reviewTicketsStatus?.(tickets).then((status) => {
      const drop = Object.entries(byTicket).filter(([, t]) => !reusableAfterReload(status?.[t])).map(([k]) => k);
      if (!drop.length) return;
      const cur = { ...(retryTicketsByPath.get(sessionId, path) || {}) };
      for (const k of drop) if (cur[k]?.ticket === byTicket[k]) delete cur[k];
      retryTicketsByPath.set(sessionId, path, cur);
    }).catch(() => {});
    void window.kiroApi.reviewTicketsDone?.(tickets).then((done) => {
      const finished = new Set(done || []);
      const keys = Object.entries(byTicket).filter(([, t]) => finished.has(t)).map(([k]) => k);
      if (!keys.length) return;
      setDraftLive((cur) => { const n = { ...cur }; for (const k of keys) if (!k.startsWith('drop:') && k !== 'whole') delete n[k]; return n; });
      setDropped((cur) => { const n = { ...cur }; for (const k of keys) if (k.startsWith('drop:')) delete n[Number(k.slice(5))]; return n; });
      if (keys.includes('whole')) setWholeDraft('');
      setApplyNote((cur) => { const n = { ...cur }; for (const k of keys) delete n[k]; return n; });
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /**
   * 每条标记**最后一次被动的先后** —— 提交按钮摆在**最新改的那一段下面**
   * （「comment 和删除的提交按钮还是在最新修改那一段落的下方就行，不要在底部单独设置按钮」）。
   * 键和标记同一套（`38` / `+38` / `note:3` / `drop:38`），值是序号，越大越新。
   */
  const [markOrder, setMarkOrder] = useState<Record<string, number>>(initialMarks.order);
  const markSeq = useRef(Math.max(0, ...Object.values(initialMarks.order)));
  /*
    只在"最新的那条"换了时才动 —— 同一个框里每敲一个字都改一次 markOrder，就是每个字多一轮整页重渲染。
    比的是此刻的 markOrder，不只是 lastBumped：提交清空、落盘挪行号之后同一个键再标要重新记（见 `shouldBumpMark`）。
  */
  const lastBumped = useRef<string | null>(null);
  const bumpMark = (key: string) => {
    if (!shouldBumpMark(markOrder, key, lastBumped.current)) return;
    lastBumped.current = key;
    setMarkOrder((cur) => ({ ...cur, [key]: ++markSeq.current }));
  };
  const draftOf = (key: string) => draftLive[key] ?? '';
  const typeDraft = (key: string, next: string) => {
    setDraftLive((cur) => ({ ...cur, [key]: next }));
    if (next.trim()) bumpMark(key);
  };
  const clearDraft = (key: string) => setDraftLive((cur) => { const n = { ...cur }; delete n[key]; return n; });
  /** 此刻的草稿 —— 等备份回来之后（异步）判断哪些还和提交时一样，见 `submitAll` 的 `clearHanded` */
  const draftRef = useRef(draftLive);
  draftRef.current = draftLive;
  /** 标了删的那些 —— 键是你点 ✕ 的那个锚点（标题就带整节，见 `spans`）/ 页号。 */
  const [dropped, setDropped] = useState<Record<number, true>>(initialMarks.dropped);
  /**
   * **AI 刚改过的那几处** —— 底色 +「AI 刚改过」+ 撤销。留到下一次提交（`submitAll` 清掉），撤销了的那处随之摘掉。
   * 行号是此刻文件里的：之后每次落盘都按 `remapChanges` 跟着挪（见 `writeBack`）。
   * **按文件存**（`aiMarkStore`），不是这个 pane 的 state —— 切文件、退出批注、切原文视图都会卸掉 pane，标记不能跟着没了。
   */
  const subscribeAi = useCallback((cb: () => void) => subscribeAiMarks(path, cb), [path]);
  const aiState = useSyncExternalStore(subscribeAi, () => getAiMarks(path) ?? NO_AI_MARKS, () => getAiMarks(path) ?? NO_AI_MARKS);
  const aiMarks = aiState.marks;
  /* 文件在 KiroLex 外面被改了（或者 pane 挂回来时正文已经变了）：标记跟着挪，被改到的那几处**留着**（撤销时说清楚，见 `remapChanges.keepTouched`） */
  useEffect(() => {
    if (isDeck) return;
    updateAiMarks(path, (cur) => (!cur || cur.base === text ? cur : { base: text, marks: remapChanges(cur.marks, cur.base, text, true) }));
  }, [text, isDeck, path]);
  /** 最下面那个「整篇的意见」框 —— 不挂在任何一段上。 */
  const [wholeDraft, setWholeDraft] = useState(initialMarks.whole);
  const wholeRef = useRef(wholeDraft);
  wholeRef.current = wholeDraft;
  /**
   * 鼠标停在哪一块上 —— **给"标题带整段"做动手前的预览**：✕ 一个标题会带走十几行，
   * 范围必须在点之前就看得见。纯 CSS 做不到：一行亮不亮取决于"盖住它的那个锚点是不是正被 hover"。
   */
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  /** 刚发给会话过一条 —— 显示一句确认，而不是让界面**看起来毫无变化**（否则你会再点一次）。 */
  const [justSent, setJustSent] = useState(false);
  /** 发给会话前那次备份没成 —— 说出来，因为接下来是会话自己改文件，改坏了没有副本。 */
  const [backupWarn, setBackupWarn] = useState('');
  /** 一批正在等备份、准备交给会话 —— 说一句，免得你以为没反应又点一次（再点也不会重复发，见 `handoffGateFor`） */
  const [handingOff, setHandingOff] = useState(false);
  /** 提交前读不到这份文件（远端连不上……）—— 什么都没发，标记留着；原因摆出来，而不是让人反复点。 */
  const [writeWarn, setWriteWarn] = useState('');
  /**
   * **提交之后排着队的那些** —— 每一处一个条目，各自显示排队 / 进行中，结束各自摘掉。
   * `line` 是它**此刻**指的那一行 —— 前面的改动落盘后按 `patch.keep` 跟着挪（见 `writeBack`）。
   * deck 那侧 `line` 是页号，讲稿那条通道用 `note`（同一页的版面和讲稿各锁各的）。
   */
  type Job = ReviewQueueItem;
  /* 不是这个 pane 自己的 state —— 见 `reviewQueue.ts`：pane 换了，还在跑的那些照样看得见 */
  const jobs = useReviewQueueForPath(path);
  const jobSeq = useRef(0);
  /** 没做成的原因，按标记的键记（💬 / ＋ / 讲稿 / `drop:行` / `whole`）。 */
  const [applyNote, setApplyNote] = useState<Record<string, string>>(() => Object.fromEntries(
    /* 上次提交了、没写完就被 reload / 重启打断的那些 —— 标记已经放回去了，这里说一句为什么它们又出现了 */
    initialMarks.interrupted.map((k) => [k, t('The last submission didn\'t finish (interrupted by a window reload or restart). The marks are back; submit again.')]),
  ));

  /** 同一时刻只开一个框 —— 别的框收起，**它们写的字留着**（那就是标记）。 */
  const openBox = (kind: 'comment' | 'insert' | 'edit', at: number) => {
    setOpenAt(kind === 'comment' ? at : null);
    setInsertAt(kind === 'insert' ? at : null);
    setEditAt(kind === 'edit' ? at : null);
    setNoteOpenAt(null);
    setQuoteOpen(null);
    setDirectEdit(null);
  };
  const closeBoxes = () => { setOpenAt(null); setInsertAt(null); setEditAt(null); setNoteOpenAt(null); setQuoteOpen(null); setDirectEdit(null); };

  /* 换文件时把镜像清掉 —— 不清的话新文件会被"同一份"那个判断当成旧的，于是不重画 */
  useEffect(() => { lastPdfRef.current = null; lastHashRef.current = null; bytesRef.current = null; }, [path]);
  /* ✎ 直接改讲稿的框只属于开它的那份文件 —— 换了文件还开着，「保存」就会把那几行字写进另一份 deck 的同一页 */
  useEffect(() => { setNoteEdit(null); }, [path]);
  /* 页文字、选区、开着的框都属于上一份文件 */
  useEffect(() => { setPageTexts(null); setQuoteSel(null); setQuoteOpen(null); setDirectEdit(null); }, [path]);

  /**
   * **用户正在这个预览栏里输入法组字**（第 21 轮：选区框、页级 💬 / ＋、讲稿框，哪一种都算）。这期间取回来的新一版文档**先不换上** ——
   * 一换上，页数 / 页高 / 讲稿 / 修订标记都会变，排在后面的框（页级框、讲稿框是正常排版里的内容）就跟着在屏幕上挪了；
   * 组字结束（compositionend）再换上，之后该挪的再挪。
   */
  const composingRef = useRef(false);
  const composeWaitersRef = useRef<Array<() => void>>([]);
  useEffect(() => {
    const inside = (e: Event) => !!rootRef.current && rootRef.current.contains(e.target as Node);
    const start = (e: Event) => { if (inside(e)) composingRef.current = true; };
    const end = (e: Event) => {
      if (!inside(e) && !composingRef.current) return;
      composingRef.current = false;
      const ws = composeWaitersRef.current.splice(0);
      for (const w of ws) w();
    };
    document.addEventListener('compositionstart', start, true);
    document.addEventListener('compositionend', end, true);
    return () => { document.removeEventListener('compositionstart', start, true); document.removeEventListener('compositionend', end, true); };
  }, []);
  /** 组字中就等到组字结束（没在组字马上过） */
  const afterComposing = () => (composingRef.current ? new Promise<void>((resolve) => { composeWaitersRef.current.push(resolve); }) : Promise.resolve());

  useEffect(() => {
    if (!isDeck) return;
    let cancelled = false;
    /* **只在换了文件时清空** —— 无条件清空会让每次"文件变了"都闪一下白 */
    if (lastPdfRef.current === null) { setBytes(null); setPageCount(null); setNotes(null); }
    setWhy(null);
    setInstall('');
    void (async () => {
      /**
       * 拿 PDF：**读不到就重转一次**（带 `force`），而不是把"读不到这个 PDF"甩给人看 —— 那是
       * `~/.kirolex/previews` 里我们自己的中间产物，坏了是我们的问题，原文件一直在。
       * 没有转换器（`noConverter`）就不重试：再转一次结果一样。
       */
      const fetchDeck = async (force?: boolean): Promise<any> => {
        const r: any = await window.kiroApi.previewDeck?.(sessionId, path, force);
        if (!r?.ok || !r.pdf) return { why: r?.why || t('Failed to convert to PDF'), install: r?.install || '', final: true };
        const b: any = await window.kiroApi.previewPdfBytes?.(sessionId, r.pdf);
        if (!b?.ok || !b.base64) return { why: b?.why || t('Couldn\'t read the converted PDF'), deck: r };
        return { deck: r, base64: String(b.base64) };
      };
      let got: any = await fetchDeck();
      if (!cancelled && !got.base64 && !got.final) got = await fetchDeck(true);
      if (cancelled) return;
      /* 用户正在组字：新一版等组字结束再换上（换上会让页 / 讲稿 / 标记重新排版，正在写的框跟着挪） */
      await afterComposing();
      if (cancelled) return;
      if (!got.base64 || !got.deck) { setWhy(got.why || t('Failed to convert to PDF')); setInstall(got.install || ''); return; }
      const res = got.deck;
      if (res.pages) setPageCount(res.pages);
      setNotes(res.notes ?? null);
      setNotesWhy(String(res.notesWhy || ''));
      setEditable(!!res.editable);
      /* **比内容，不比路径** —— 同一份 PDF 躺在哪个缓存 key 下面都一样；指纹拿不到时退回比路径 */
      const stamp = res.pdfHash || undefined;
      const same = stamp ? lastHashRef.current === stamp : lastPdfRef.current === res.pdf;
      if (same && bytesRef.current) {
        /* 文件变了、PDF 却一模一样：页文字照旧是这一版的 */
        if (pageTextsRef.current) textsAtRef.current = Date.now();
        return;
      }
      lastPdfRef.current = res.pdf || null;
      lastHashRef.current = stamp || null;
      const bin = atob(got.base64);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
      bytesRef.current = buf;
      setPageTexts(null);
      setBytes(buf);
    })();
    return () => { cancelled = true; };
    /* `changedAt` 在依赖里：文件被改过就重取 PDF 和讲稿 */
  }, [path, isDeck, changedAt, sessionId]);

  const blocks: ReviewBlock[] = useMemo(
    () => (isDeck ? pageBlocks(pageCount) : lineBlocks(text)),
    [isDeck, pageCount, text],
  );
  /**
   * 显示用的分组 —— **围栏里的行合成一块**。见 `displayGroups`：不合的话每一行都单独渲染成 Markdown，
   * 一个代码块被撕成 N 个，而 ``` 那两行渲染出来是空的 `<pre>` —— 那就是「黑色空行」。
   */
  const groups = useMemo(() => (isDeck ? [] : displayGroups(blocks)), [isDeck, blocks]);
  /** 「AI 刚改过」挂在哪几块上、标记行摆在哪 —— 见 `markLayout`。 */
  const aiLayout = useMemo(() => markLayout(aiMarks, groups), [aiMarks, groups]);
  /**
   * **行号竖着居中在这一块排出来的第一行上** ——「行号现在在字号很大的时候看起来很奇怪，应该让他在排版的第一行的居中位置」。
   *
   * 纯 CSS 给不出这个位置：第一行可能是正文、可能是一个大号标题、可能是代码块里的等宽字，各自的行高和上边距
   * 都不一样，字号设置一改又全变。所以量：找这一块里第一个有字的文本节点，取它第一个字的那个框，
   * 把行号的中线对到那个框的中线上。版面一变（字号、栏宽、换文件）就重量一遍（`ResizeObserver`）。
   */
  const listRef = useRef<HTMLOListElement | null>(null);
  useLayoutEffect(() => {
    const ol = listRef.current;
    if (!ol) return;
    /*
      先全部量、再全部写：量一个写一个的话，每写一次 `style.top` 下一次读就得重新排版 —— 几百块就是几百次整页排版。
      而且一帧只量一次（ResizeObserver 在打字时框一长高就会触发）。
    */
    let frame = 0;
    const place = () => {
      const writes: Array<[HTMLElement, string]> = [];
      for (const li of Array.from(ol.children) as HTMLElement[]) {
        const no = li.querySelector(':scope > .rv-line-no') as HTMLElement | null;
        /* ✎ 正在改的那一块：行号对到框里第一行字的中线（框里没有文本节点可量，按它的内边距和行高算） */
        const ta = li.querySelector(':scope > .rv-edit-slot textarea') as HTMLTextAreaElement | null;
        if (no && ta) {
          const cs = getComputedStyle(ta);
          const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.75;
          const mid = ta.getBoundingClientRect().top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0) + lh / 2;
          writes.push([no, `${Math.round(mid - li.getBoundingClientRect().top - no.offsetHeight / 2)}px`]);
          continue;
        }
        const body = li.querySelector(':scope > .rv-review-md, :scope > .rv-review-text') as HTMLElement | null;
        if (!no || !body) continue;
        const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
          acceptNode: (n) => (/\S/.test(n.nodeValue || '') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
        });
        const node = walker.nextNode() as Text | null;
        if (!node) { writes.push([no, '']); continue; }
        const at = (node.nodeValue || '').search(/\S/);
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + 1);
        const r = range.getBoundingClientRect();
        if (!r.height) continue;
        const liTop = li.getBoundingClientRect().top;
        writes.push([no, `${Math.round(r.top + r.height / 2 - liTop - no.offsetHeight / 2)}px`]);
      }
      for (const [el, top] of writes) if (el.style.top !== top) el.style.top = top;
    };
    place();
    const ro = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; place(); });
    });
    ro.observe(ol);
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [groups, commenting, sessionId]);
  /**
   * **侧栏里的 Ctrl+A 只选这份文件的正文** —— 聊天区在 document 上挂着一个全局 Ctrl+A（选聊天记录）。
   * 最后一次点在 / 焦点落在侧栏里时这里先接住（window 捕获阶段，比 document 上那个早），`preventDefault`
   * 之后聊天区看到 `defaultPrevented` 就让开。焦点在输入框里时不管 —— 浏览器只全选那个框。
   * 行号、按钮、标记、意见框都是 `user-select: none`（global.css），高亮只落在正文上；复制时写**文件原文**，
   * 不靠浏览器从渲染出来的 Markdown 里拼。deck 是画出来的页，没有文字层：吞掉这一下，什么也不选。
   */
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTerminalKeyEvent(e)) return;   // 终端有焦点：Ctrl+A 给终端
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key !== 'a' || e.defaultPrevented) return;
      const root = rootRef.current;
      const act = reviewSelectAll({
        zone: root?.closest('.workspace-file-panel') ?? root,
        last: lastInteraction(),
        active: document.activeElement as HTMLElement | null,
        deck: isDeck,
      });
      if (act === 'ignore') return;
      e.preventDefault();
      const ol = listRef.current;
      const sel = window.getSelection();
      if (act !== 'select' || !ol || !sel) return;
      const range = document.createRange();
      range.selectNodeContents(ol);
      sel.removeAllRanges();
      sel.addRange(range);
    };
    const onCopy = (e: ClipboardEvent) => {
      const sel = window.getSelection();
      if (isDeck || !e.clipboardData || !sel || sel.rangeCount !== 1) return;
      if (!coversWhole(sel.getRangeAt(0), listRef.current)) return;
      e.clipboardData.setData('text/plain', textRef.current);
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('copy', onCopy);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('copy', onCopy);
    };
  }, [isDeck]);
  /**
   * 锚点 → 它实际覆盖的行号。**代码围栏**（那一整段代码）、**标题**（它下面整节）、**列表项**（它的子项）
   * 会超过一行 ——「comment 的是标题的话应该视为整段」，所以它们进这张表。
   */
  const spans = useMemo(() => {
    const out: Record<number, number[]> = {};
    for (const g of groups) {
      const span = g.span.length > 1 ? g.span : dropSpan(blocks, g.anchor);
      if (span.length > 1) out[g.anchor] = span;
    }
    return out;
  }, [groups, blocks]);
  /** 行号 → 它所在显示组的锚点 —— 见 `groupAnchorOf`。 */
  const anchorOfLine = useMemo(() => groupAnchorOf(groups), [groups]);
  /**
   * 挂在某个锚点**覆盖范围末行**下面的东西（框、提交行、状态行）实际摆在哪一组 ——
   * 末行落在代码围栏里时换成那个围栏的锚点，因为只有组锚点才有自己的 `<li>`。
   */
  const hostOf = (anchor: number): number => {
    const span = spans[anchor];
    const last = span && span.length > 1 ? span[span.length - 1] : anchor;
    return anchorOfLine.get(last) ?? last;
  };
  /** 行号 → 是**哪一行**把它盖住的（最内层那个）。 */
  const coveredBy = useMemo(() => {
    const out = new Map<number, number>();
    for (const [anchorKey, span] of Object.entries(spans)) {
      const anchor = Number(anchorKey);
      for (const line of span) if (line !== anchor) out.set(line, anchor);
    }
    return out;
  }, [spans]);
  /**
   * 这一行在不在**那个锚点自己的 span** 里 —— 多级标题必须按"包含"判（`##` 的节包含它下面所有 `###`），
   * 不能只看 `coveredBy` 记的最内层那一个。
   */
  const covers = useCallback(
    (anchor: number | null | undefined, line: number): boolean => {
      if (anchor === null || anchor === undefined) return false;
      if (anchor === line) return true;
      return (spans[anchor] || []).includes(line);
    },
    [spans],
  );
  /** 这一行有没有被某个标了删的锚点带走（自己被标，或者在一个被标删的整节里）。 */
  const droppedBy = (line: number): number | null => {
    for (const k of Object.keys(dropped)) if (covers(Number(k), line)) return Number(k);
    return null;
  };
  /**
   * **同一份文件的改动一条一条来**。每次都是"读这份文件 → 问模型（几十秒）→ 写回去"；两条重叠的话
   * 后写的那次基于**它自己开始时读到的那一版**，先落盘的那次就被静默盖掉。主进程那道队列只管"问模型"，
   * 管不到这里的拼接和写盘，所以这里按这一份文件把整段 读→问→写 串起来。
   */
  /* 按文件串（`serializeFor`），不按 pane —— 换了 pane 也还是同一条链 */
  const serialize = useCallback(<T,>(job: () => Promise<T>): Promise<T> => serializeFor(path, job), [path]);
  /**
   * **排队的那一条要读到前一条写完之后的正文**，而不是它被提交那一刻的 —— 所以正文走一个 ref，
   * 每次真正开跑时再取。拿闭包里那份的话，第二条会对着旧文拼接，把第一条的改动整个盖掉。
   */
  const textRef = useRef(text);
  textRef.current = text;
  if (!isDeck && lastPropText.get(path) !== text) { lastPropText.set(path, text); fileText.set(path, text); }
  /** 这份文件此刻的正文 —— 排着的那些开跑时读它（见 `fileText`）。 */
  const currentText = () => fileText.get(path) ?? textRef.current;
  /**
   * 这一刻要不要显示批注控件。**没有主人会话就不给** —— 没有会话就没有地方能让这些标记生效；
   * 给一个按下去什么都不发生的入口，比明说"只能看"更糟。deck 永远算开着（PDF 本身就是阅读视图）。
   */
  const on = (isDeck || !!commenting) && !!sessionId;
  /** 能不能对着原文提意见：Word 类和 .pdf（`QUOTABLE_RE`），有主人会话时。 */
  const quotable = on && isDeck && QUOTABLE_RE.test(path);
  /**
   * **Word 类文件实时改**（docx / doc / odt / rtf，2026-12-24「word 做成实时更改，不再弄什么提交按钮」）：
   * 每一条确认就单独交给会话（`queueWordLive`），没有「提交」、没有「已标记 N 处」。PPT / PDF / 文本照旧积累模式。
   */
  const wordLive = isDeck && on && !!onSubmit && WORD_LIVE_RE.test(path);
  /** ✎ 直接改：只有 Word 的 .docx / .doc（.doc 主进程会说改不了、给「交给会话改」）；PDF 的原文改不了 */
  const directEditable = quotable && /\.(docx|doc)$/i.test(path);
  /** ✎ 那一处此刻在文档里的位置（贴框用；还没取到页文字 / 找不到 = 没法贴在页上，框在那一页底下） */
  const directHit = useMemo(() => (directEdit && pageTexts ? locateQuote(pageTexts, directEdit.anchor) : null), [directEdit?.anchor, pageTexts]);
  /**
   * 每一条对着原文的标记**此刻**在哪（页号 + 那一页文字里的偏移）—— 按原文 + 上下文找（`locateQuote`）：文档改过、
   * 这句挪了页也找得到；原文出现几次时上下文认出是哪一处；找不到是 null（「原文已变」，不发）。文字还没取到时没有这一项。
   */
  const located = useMemo(() => {
    const out: Record<string, QuoteHit | null> = {};
    if (!pageTexts) return out;
    for (const [k, m] of Object.entries(quotes)) out[k] = locateQuote(pageTexts, m.anchor);
    return out;
  }, [quotes, pageTexts]);
  /** 这一条此刻在第几页（找到了按找到的那一页，否则按选的时候那一页）。 */
  const quotePage = (k: string) => located[k]?.page ?? quotes[k]?.anchor.page ?? 0;
  /**
   * 这一条在**当前这一版**文档里的状态。页文字跟着 PDF 字节走（换了一版就清掉、只收这一版取出来的，见 `onTexts`）：
   * 还没取到 = 待核对（不发、不清，标「核对中」）；取到了找得到 = 能发；找不到 = 原文已变。
   */
  const quoteStatus = (k: string): QuoteStatus => (!pageTexts ? 'pending' : located[k] ? 'found' : 'gone');
  /* 框打开又没写字就关掉的那条（💬 / ＋）不算标记 —— 摘掉，不留一条空的 */
  useEffect(() => {
    /* 交给会话、还在队列里的那条（Word 实时改）框里的字已经清了，它也还在 */
    const queued = new Set(jobs.map((j) => j.persist?.key).filter(Boolean));
    const dead = Object.keys(quotes).filter((k) => k !== quoteOpen && !queued.has(k) && !quoteAlive(quotes[k], draftLive[k]));
    if (dead.length) setQuotes((cur) => { const n = { ...cur }; for (const k of dead) delete n[k]; return n; });
  }, [quotes, draftLive, quoteOpen, jobs]);
  /** 这份 deck **到底有没有讲稿** —— 没有就不出右边那一栏（一列"没写备注"的空框白占地方还把页挤窄） */
  const hasNotes = !!notes?.some((t) => t.trim());
  /** 能不能当场改：有主人会话 + `.pptx`（主进程判的）。否则 deck 那侧的标记拼成一条消息发给会话。 */
  const live = !!sessionId && editable;
  /**
   * 右边那一栏（讲稿格子）出不出。有讲稿就出；**能当场改的 .pptx 讲稿全空也出** —— 不然一份还没写讲稿的 deck
   * 没有地方点 ✎，而把最后一页讲稿清空保存之后整栏一消失，那一页没提交的讲稿意见也跟着没了入口。
   * 还挂着讲稿意见（`note:页` 草稿）时同样留着。
   */
  const showNotes = hasNotes
    || (on && editable && Array.isArray(notes))
    || Object.entries(draftLive).some(([k, v]) => k.startsWith('note:') && !!String(v || '').trim());
  const fileName = path.split(/[\\/]/).pop() || path;

  /** 一个位置的说法（跟着界面语言）：整节写范围，单行写行号 —— 框上、标记、排队那一行、会话里显示的 label 都用它。 */
  const whereAt = (from: number, to: number) => (isDeck
    ? (from !== to ? t('pages {from}–{to}', { from, to }) : t('page {n}', { n: from }))
    : (from !== to ? t('lines {from}–{to}', { from, to }) : t('line {n}', { n: from })));
  const spanWhere = (anchor: number) => {
    const span = spans[anchor];
    return span && span.length > 1 ? t('{where} (this whole section)', { where: whereAt(span[0], span[span.length - 1]) }) : whereAt(anchor, anchor);
  };
  /** 一条排着的改动做的是什么（排队那一行、会话那边的队列都用它）。 */
  const kindLabel = (kind: Job['kind']) => (kind === 'insert' ? (isDeck ? t('Add a page') : t('Add a paragraph')) : kind === 'delete' ? t('Delete')
    : kind === 'whole' ? t('Whole-document rewrite') : kind === 'note' ? t('Edit speaker notes') : kind === 'edit' ? t('Direct edit') : t('Rewrite'));

  /**
   * **全部标记** —— 提交的就是这一份。草稿里写了字的、标了删的、整篇那一框。
   * 落在一个标了删的整节**里面**的意见不算：那一节都要走了，对它改一句没有意义。
   */
  const marks = useMemo(() => {
    const revise: Array<[number, string]> = [];
    const insert: Array<[number, string]> = [];
    const note: Array<[number, string]> = [];
    const edit: Array<[number, string]> = [];
    for (const [k, v] of Object.entries(draftLive)) {
      /* 对着原文的那几条单算（`quoted`）—— 它们的键不是页号 */
      if (parseQuoteKey(k)) continue;
      const t = String(v || '').trim();
      if (k.startsWith('=')) {
        /* 直接改：和这一块现在的原文一样就不算改（打开框不动它不该变成一处标记）；改成空 = 不要了，那是 ✕ 的事 */
        const line = Number(k.slice(1));
        if (t && t !== blockSource(line).trim()) edit.push([line, String(v)]);
        continue;
      }
      if (!t) continue;
      if (k.startsWith('note:')) note.push([Number(k.slice(5)), t]);
      else if (k.startsWith('+')) insert.push([Number(k.slice(1)), t]);
      else revise.push([Number(k), t]);
    }
    const inDropped = (line: number) => Object.keys(dropped).some((d) => covers(Number(d), line));
    const drops = Object.keys(dropped).map(Number).sort((a, b) => a - b);
    const byLine = (a: [number, string], b: [number, string]) => a[0] - b[0];
    const edited = new Set(edit.map(([l]) => l));
    return {
      edit: edit.filter(([l]) => !inDropped(l)).sort(byLine),
      /* 同一块你自己直接改了，就不再让模型按意见改它 —— 你写的那份说了算 */
      revise: revise.filter(([l]) => !inDropped(l) && !edited.has(l)).sort(byLine),
      insert: insert.filter(([l]) => !inDropped(l)).sort(byLine),
      note: note.sort(byLine),
      drops,
      whole: wholeDraft.trim(),
      /* 对着原文的：原文此刻还找得到的发（`send`），找不到的不发（`stale`，界面标「原文已变」） */
      quoted: liveQuotes(quotes, draftLive, quoteStatus),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftLive, dropped, wholeDraft, covers, text, quotes, located, pageTexts]);
  const markCount = marks.edit.length + marks.revise.length + marks.insert.length + marks.note.length + marks.drops.length + (marks.whole ? 1 : 0)
    + marks.quoted.send.length;
  const confirmLabel = markCount > 1 ? t('✓ Confirm ({n})', { n: markCount }) : t('✓ Confirm');
  const confirmTitle = t('Submit all marks: each one is queued, generated by the session that opened this file, and written back by KiroLex (⌘/Ctrl + Enter)');

  /**
   * 把 KiroLex 自己改不了的那些**一条消息**发给那条会话，由它自己改文件（deck 那侧）。
   * 先备份再发：这条路是会话自己写这个文件，走不到 `reviewWriteFile` 那道「写前拷一份」。
   * **等备份回来、成了才发**（`backupThenSend`）：没成就不发，原因摆出来，标记由调用方留着（返回 false）。
   */
  const sendToSession = async (message: string): Promise<boolean> => {
    if (!onSubmit) return false;
    const r = await backupThenSend(() => window.kiroApi.reviewBackupFile?.(sessionId, path), () => onSubmit(message));
    if (!r.ok) {
      setBackupWarn(r.why || t('Backup failed'));
      return false;
    }
    setBackupWarn('');
    setJustSent(true);
    window.setTimeout(() => setJustSent(false), 4000);
    return true;
  };

  /** 标记的键在改动之后要跟着它那一行走（`patch.keep`：旧行号 → 新行号）；对不上的就丢掉。 */
  const remapKeyed = <V,>(cur: Record<string, V>, keep: Record<number, number>, done: string): Record<string, V> => {
    const out: Record<string, V> = {};
    for (const [k, v] of Object.entries(cur)) {
      if (k === done) continue;
      const m = /^(\+|=|drop:)?(\d+)$/.exec(k);
      if (!m) { out[k] = v; continue; }   // 讲稿 `note:页`、`whole` 不随正文挪
      const toLine = keep[Number(m[2])];
      if (toLine) out[`${m[1] || ''}${toLine}`] = v;
    }
    return out;
  };

  /*
    此刻挂着的那个 pane 的 setter（见 `paneApis`）—— 后台那条跑完时，这个 pane 可能已经卸掉、换成了新的一个；
    放回标记、挂原因要落到你看得见的那一个上。一个都没挂着时落回自己（那时也没人看）。
  */
  const own: PaneApi = {
    setDraftLive, setApplyNote, setDropped, setWholeDraft, setMarkOrder, setNotes, setQuotes, setLiveDone, typeDraft, clearDraft, setWriteWarn,
    textsSince: (since) => (textsAtRef.current > since ? pageTextsRef.current : null),
  };
  /* 按（会话, 文件）登记：A 提交的那条跑完放回草稿，落到 A 的 pane 上，不落到 B 开着的同一文件上 */
  const markKey = marksKeyOf(sessionId, path);
  useLayoutEffect(() => {
    paneApis.set(markKey, own);
    return () => { if (paneApis.get(markKey) === own) paneApis.delete(markKey); };
  });
  const livePane = (): PaneApi => paneApis.get(markKey) ?? own;

  /** 写回 + 报一句 + 交回上层 —— 每一处收尾都一样。 */
  /**
   * `alreadyWritten`：主进程已经拼好、写好了（`apply` 那条路，窗口不在也不丢）—— 这里只跟着刷新界面，
   * 不再写一遍，会话里那句"落盘完成"也由主进程说过了。
   * `ai`：这次是 AI 改的 —— 改了的那几处挂上「AI 刚改过」（`changes` 是主进程回的那份，对不上就自己比）。
   * `ai.lost`：这次改写删掉的字段（见 `lostOf`）—— 每一处标记只说**它自己**删掉的那几个（`lostFieldsByChange`），
   *   点它旁边的撤销，回来的正好是它说的那几个。
   * `round` 是这条任务入队时的提交轮次：已经不是当前这一轮（之后又提交过）就照常写回、不挂标记（见 `recordAiWrite`）。
   * `undid`：这次是撤销那一处 —— 它的标记摘掉。
   * `expectBase`：盘上此刻必须正好是这一份才写（主进程读、比、写一气呵成）—— 撤销用它，不会盖掉预览还没刷出来的改动。
   */
  const writeBack = async (
    base: string, fullText: string, key: string, what: string, alreadyWritten = false,
    opts: { ai?: { changes?: unknown; round: number; lost?: string[] }; undid?: number; expectBase?: string; edited?: EditRange[] } = {},
  ): Promise<boolean> => {
    if (!alreadyWritten) {
      const wrote: any = await window.kiroApi.reviewWriteFile?.(sessionId, path, fullText, opts.expectBase);
      if (!wrote?.ok && wrote?.mismatch && opts.undid !== undefined) {
        noteAiMark(opts.undid, t('This passage was changed again afterward, so it wasn\'t undone'));
        return false;
      }
      if (!wrote?.ok) {
        livePane().setApplyNote((cur) => ({ ...cur, [key]: t('Couldn\'t write to this file: {err}', { err: wrote?.error || t('unknown reason') }) }));
        return false;
      }
    }
    /*
      旧行号 → 新行号。**知道这次实际改了哪一段时按那一段算**（`exactKeep`）：只按全文文字对齐的话，两处一样的 `- TODO`
      删掉第一处之后，留下的那一处会被认成"第一处还在"，排在后面对第一处的删除就删到了第二处。
      不知道改了哪一段（主进程回的 changes 对不上）才退回全文对齐。
    */
    const edited = opts.edited ?? (opts.ai ? trustedChanges(opts.ai.changes, base, fullText)?.map((c) => ({ oldFrom: c.origFrom, oldTo: c.origTo, newFrom: c.from, newTo: c.to })) : undefined);
    const patch = edited
      ? { keep: exactKeep(base, fullText, edited) }
      : rewritePatch(
        lineBlocks(base).flatMap((b) => (b.kind === 'line' ? [{ index: b.index, text: b.text }] : [])),
        fullText,
      );
    /* 提交之后又标的那些、没做成退回来的那些、排在后面的那些 —— 全都跟着它们那一行走 */
    livePane().setDraftLive((cur) => remapKeyed(cur, patch.keep, ''));
    livePane().setMarkOrder((cur) => remapKeyed(cur, patch.keep, ''));
    livePane().setApplyNote((cur) => remapKeyed(cur, patch.keep, key));
    livePane().setDropped((cur) => {
      const out: Record<number, true> = {};
      for (const k of Object.keys(cur)) { const to = patch.keep[Number(k)]; if (to) out[to] = true; }
      return out;
    });
    /*
      **别的会话**此刻挂着的同一文件的 pane 也跟着挪 —— 草稿按（会话, 文件）分开以后，提交方的 `livePane()` 只是它自己那一格；
      行号是这份文件的，A 在前面插了几行，B 正写着的草稿不挪的话，B 提交时就改到了别的段。没挂着的那些落盘时带着原文，
      下次打开按原文重新对位（`loadMarks`）。
    */
    for (const pane of otherPanesOfPath(paneApis, markKey, path)) remapOtherPane(pane, patch.keep);
    remapReviewLines(path, patch.keep);
    /* 可沿用的那些（没做成、放回去的意见对应的原 ticket）也跟着它那一行走 —— 不然挪了行再提交就换了编号（`remapResumable`） */
    /* 行号是这份文件的：哪条会话的那一格都跟着挪 */
    retryTicketsByPath.updatePath(path, (r) => remapResumable(r, patch.keep));
    const changes = opts.ai ? (trustedChanges(opts.ai.changes, base, fullText) ?? diffChanges(base, fullText)) : [];
    const perChange = lostFieldsByChange(changes, opts.ai?.lost ?? []);
    const fresh: AiMark[] = changes
      .map((c, i) => ({ ...c, id: ++aiMarkSeq, ...(perChange[i].length ? { warn: lostWarnText(perChange[i]) } : null) }));
    recordAiWrite(path, { base, fullText, fresh, round: opts.ai?.round, undid: opts.undid });
    /*
      在会话里报一句 ——「不然不知道修改成功了没有」。报的是**已经发生的事实**（写进了哪个文件、
      做了什么），而不是让模型说一句它看不见的"已修改"。这句标成 KiroLex 自己说的话，不发给模型。
    */
    if (!alreadyWritten) {
      const note = t('✅ {what} (now {n} chars)\nFile: {path}\nKiroLex saved it to disk (backed up first to ~/.kirolex/backups/review-files/).', { what, n: fullText.length, path });
      void window.kiroApi.sessionNote?.(sessionId!, note, noteVariants(note));
    }
    textRef.current = fullText;
    fileText.set(path, fullText);
    onRewritten?.(fullText);
    return true;
  };

  /*
    这一块在**此刻**的文件里占哪一段 —— **按原文找，不按行号**（`locateBlock`，reviewBlocks.ts，纯的、有测试）。
    找的时候给的是这一条**此刻**的行号（`reviewItemLine`：队列里跟着前面的落盘挪过的那个），不是提交那一刻的 ——
    一份里有两行一样的（`- TODO`）时，拿老行号去找会对上另一处。
  */
  /** 一块在**此刻屏幕上**的原文 —— 提交那一刻记下来，排队期间行号怎么挪都按它找。 */
  const anchorTextOf = (anchor: number): string | undefined => {
    const b = blocks.find((x) => x.index === anchor);
    return b && b.kind === 'line' ? b.text : undefined;
  };
  /** 这一块（标题连整节、围栏连整段）此刻的 Markdown 原文 —— ✎ 框里一开始放的就是它。 */
  function blockSource(anchor: number): string {
    const span = spans[anchor] && spans[anchor].length > 1 ? spans[anchor] : [anchor];
    const { from, to } = spanRange(span);
    return sliceLines(text, from, to).replace(/\n+$/, '');
  }

  /*
    标记一变就存（连同每个行号此刻的原文，见 `loadMarks`）；一条都没有就把这份文件的那一项删掉。
    **停下来 0.4 秒才写** —— 每个按键都把整张表 parse 一遍、stringify 一遍、再经主进程写一次盘，打字就卡。
    pane 卸掉（换标签、藏预览栏）时把还没写的那一份立刻写掉，不丢。
  */
  const pendingSave = useRef<(() => void) | null>(null);
  useEffect(() => () => { pendingSave.current?.(); pendingSave.current = null; }, []);
  useEffect(() => {
    const run = () => {
      pendingSave.current = null;
    const drafts: Record<string, string> = Object.fromEntries(Object.entries(draftLive).filter(([, v]) => String(v || '').trim()));
    const drops = Object.keys(dropped).map(Number);
    let whole = wholeDraft;
    /* 提交了还没写完的那些也照标记的样子存 —— 窗口在这期间 reload 了，它们回来时还是标记 */
    const interrupted: string[] = [];
    const interruptedTickets: Record<string, string> = {};
    for (const j of ownReviewJobs(jobs, sessionId)) {
      if (!j.persist?.key) continue;
      /* 按此刻的行号存 —— 前面的改动挪了行号，放回来的意见还挂在它那一行上 */
      const k = liveMarkKey(j);
      interrupted.push(k);
      if (j.persist?.ticket) interruptedTickets[k] = j.persist.ticket;
      if (k.startsWith('drop:')) { const n = Number(k.slice(5)); if (!drops.includes(n)) drops.push(n); }
      else if (k === 'whole') whole = whole.trim() ? whole : j.persist!.text;
      else if (!String(drafts[k] || '').trim()) drafts[k] = j.persist!.text;
    }
    const quotesSaved = quotesToSave(quotesRef.current, drafts);
    if (!Object.keys(drafts).length && !drops.length && !whole.trim() && !Object.keys(quotesSaved).length) { saveMarks(path, null, sessionId); return; }
    const anchors: Record<string, string> = {};
    if (!isDeck) {
      const lines = [...drops, ...Object.keys(drafts).map((k) => /^[+=]?(\d+)$/.exec(k)?.[1]).filter(Boolean).map(Number)];
      for (const line of lines) { const t = anchorTextOf(line); if (t !== undefined) anchors[String(line)] = t; }
    }
    saveMarks(path, {
      drafts, dropped: drops, whole, order: markOrder,
      ...(interrupted.length ? { interrupted, interruptedTickets } : {}),
      ...(Object.keys(retryTicketsByPath.get(sessionId, path) || {}).length ? { retryTickets: retryTicketsByPath.get(sessionId, path) } : {}),
      ...(isDeck ? {} : { anchors }),
      ...(Object.keys(quotesSaved).length ? { quotes: quotesSaved } : {}),
    }, sessionId);
    };
    pendingSave.current = run;
    const timer = window.setTimeout(run, 400);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftLive, dropped, wholeDraft, markOrder, path, jobs, sessionId]);

  /**
   * **撤销 AI 改的那一处** —— 只把这一段换回原文，别的行逐字照抄；写盘走 `writeBack`（写前备份、内容不变不写）。
   * 和排着的改动走同一条链（`serialize`），读到的是前面那些写完之后的正文。这一段之后又被改过就不写，说一句。
   */
  function noteAiMark(id: number, why: string) {
    updateAiMarks(path, (cur) => cur && { ...cur, marks: cur.marks.map((x) => (x.id === id ? { ...x, note: why } : x)) });
  }
  /*
    **以盘上此刻那一份为准**，不信预览缓存（`currentText`）：文件可能刚在外面被改过、预览还没刷。读盘 → 把标记挪到那一份上
    再核对（`planUndo`）→ 写的时候带上 `expectBase`，读完到写之间又变了主进程就不写。哪一步对不上都只说一句，什么都不动。
  */
  const undoAi = (id: number) => serialize(async () => {
    const state = getAiMarks(path);
    if (!state) return false;
    let disk: string;
    try {
      const r: any = await window.kiroApi.workspaceRead(sessionId, path);
      if (!r || r.binary || r.truncated || typeof r.content !== 'string') { noteAiMark(id, t('Couldn\'t read this file from disk, so nothing was undone')); return false; }
      disk = r.content;
    } catch (err: any) {
      noteAiMark(id, t('Couldn\'t read this file from disk ({err}), so nothing was undone', { err: String(err?.message || err) }));
      return false;
    }
    const plan = planUndo(state, id, disk, lang);
    if (!plan.ok) { noteAiMark(id, plan.why); return false; }
    const m = plan.mark;
    const where = m.to >= m.from ? whereAt(m.from, m.to) : (isDeck ? t('before page {n}', { n: m.from }) : t('before line {n}', { n: m.from }));
    return writeBack(disk, plan.text, `ai:${id}`, t('Undid the AI change to {file} {where} and restored the original', { file: fileName, where }), false, { undid: id, expectBase: disk, edited: [singleRange(disk, plan.text, m.from, m.to)] });
  });

  /** 排进这份文件的队列 —— 提交那一刻全部排上，轮到了才真的开跑。 */
  /**
   * 排进队列。每一条带一张 **ticket**（主进程按它认这一次改写 —— 取消只取消它，不碰你正在跑的那一轮对话），
   * 同时登记进 `reviewQueue`：会话那边的队列旁边也看得见、也能取消（「为什么不直接用会话的 queue 功能」）。
   *
   * 取消：还没轮到的直接跳过；已经在跑的让主进程停掉**这一次**改写（`reviewCancel`）。两种都把标记放回去
   * （`restore`）—— 取消是"这次先别做"，不是"这条意见不要了"，要不要再提交你自己定。
   */
  const enqueue = (kind: Job['kind'], line: number, run: (ticket: string) => Promise<boolean>, putBack: (ticket: string) => void, persist?: Job['persist']) => {
    const id = ++jobSeq.current;
    /*
      窗口 reload 前提交的这一条还在主进程里排着 / 跑着（`resumableRef`）、意见一字没改：**用回原来那张 ticket** ——
      主进程把这次合并到原来那一次、等它的结果（`review:revise-in-session` 按 ticket 合并），不再另起一次、再发一遍。
    */
    const resumed = persist ? takeResumable(persist.key, persist.text) : undefined;
    const ticket = resumed ?? `rv:${path}#${id}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
    /* 放回标记：放在这一条**此刻**指的那一行（`reviewItemLine(ticket)`）—— 排队期间前面的改动可能已经挪了它 */
    const restore = () => putBack(ticket);
    const what = kindLabel(kind);
    const where = kind === 'whole' ? '' : ` · ${whereAt(line, line)}`;
    let running = false;
    const cancel = () => {
      cancelledTickets.add(ticket);
      if (running) void window.kiroApi.reviewCancel?.(ticket).catch?.(() => {});
    };
    putReviewItem({
      id: ticket, sessionId: sessionId || '', path, file: fileName, kind, line,
      label: `${what}${where}`, state: 'queued', cancel, ...(persist ? { persist: { ...persist, ticket } } : {}),
    });
    void serialize(async () => {
      try {
        if (cancelledTickets.has(ticket)) { restore(); return false; }
        running = true;
        patchReviewItem(ticket, { state: 'running' });
        /* 第一次提交前重新登记（见 `registerOnce`）；读不到就不发 —— 发了模型改好了也写不回去 */
        const why = isDeck ? null : await registerOnce(sessionId, path, lang);
        if (why) {
          restore();
          livePane().setWriteWarn(why);
          return false;
        }
        livePane().setWriteWarn('');
        const ok = await run(ticket);
        /* 做成了、或者模型答了却没做成：这张 ticket 不再沿用；别的失败（没拿到完整回复、没问到模型）留着，下次还是同一次 */
        if (ok || finalTickets.delete(ticket)) {
          const cur = retryTicketsByPath.get(sessionId, path);
          if (cur) retryTicketsByPath.set(sessionId, path, forgetRetryTicket(cur, ticket));
        }
        /* 跑完才发现被取消了（主进程回了 cancelled，或者取消落在两次往返之间）—— 标记放回去 */
        if (!ok && cancelledTickets.has(ticket)) restore();
        return ok;
      } catch {
        return false;
      } finally {
        cancelledTickets.delete(ticket);
        removeReviewItem(ticket);
      }
    });
  };
  /*
    pane 卸掉（藏起预览栏、换标签）**不取消**排着的那些：队列是闭包，照样一条条跑完、写回、从清单里摘掉
    （`finally`）。藏一下侧栏就把你提交的改动全撤了，那才是意外。
  */

  /**
   * block 档整节改写：原节（`where`）里的 `- **字段**:` 回复（主进程补过标题的 `res.text`）里漏了的那几个。
   * 判据是 `reviseBlock.lostFields`（纯的、有测试）；归到哪一处标记上见 `writeBack`。
   */
  const lostOf = (where: string, res: any): string[] => (typeof res?.text === 'string' ? lostFields(where, res.text) : []);
  /** 挂在那一处标记下面的那句提示 —— 只列这一处删掉的。 */
  const lostWarnText = (fields: string[]) =>
    t('⚠ This rewrite deleted the field(s) {fields}. Click Undo to bring them back.', { fields: fields.join(lang === 'zh' ? '、' : ', ') });

  /**
   * **一处 💬 / ＋** —— 轮到了发给打开这份文件的那条会话，KiroLex 拼回整份、写回文件。
   *
   * 💬：先只要**这一块**（快），它回 `CANNOT-REVISE-LOCALLY` 才走 `patch`（加段/删段/合并/挪位置 —— 只交回要换的那几处）。
   * ＋：只要**新加的那部分**，插在这一块（标题就是整节）后面 —— 原文不经过模型，就不会被顺手润色。
   * 没做成的：标记放回去、原因挂在那一段下面，下次提交会再带上它。
   */
  const queueText = (anchor: number, instruction: string, mode: 'revise' | 'insert') => {
    const anchorText = anchorTextOf(anchor);
    if (anchorText === undefined) return;
    /* 入队这一刻是第几轮提交 —— 写完时已经不是这一轮了就不挂「AI 刚改过」 */
    const round = aiRoundOf(path);
    const key = mode === 'insert' ? `+${anchor}` : String(anchor);
    livePane().clearDraft(key);
    livePane().setApplyNote((cur) => { const n = { ...cur }; delete n[key]; return n; });
    /* 此刻指的那一行 —— 排队期间前面的改动挪过它（见 `enqueue` 的 `restore`） */
    const restoreAt = (ticket: string) => reviewItemLine(ticket) ?? anchor;
    const keyAt = (line: number) => (mode === 'insert' ? `+${line}` : String(line));
    enqueue(mode, anchor, async (ticket) => {
      const near = reviewItemLine(ticket) ?? anchor;
      let failKey = keyAt(near);
      const fail = (why: string) => {
        rememberRetry(sessionId, path, failKey, instruction, ticket);
        livePane().typeDraft(failKey, instruction);
        livePane().setApplyNote((cur) => ({ ...cur, [failKey]: why }));
        return false;
      };
      /*
        渲染层自己写的那一次（主进程没写：老主进程，或者盘上和 base 对不上）**写不进去时把意见放回去** ——
        原来只挂了一句原因，意见本身（提交时已经从标记里清掉了）就这么没了。
      */
      const landed = (ok: boolean) => { if (!ok) livePane().typeDraft(failKey, instruction); return ok; };
      const base = currentText();
      /* 要改的那一行已经被前面的改动改掉 / 删掉了：不再按原文去找（会找到另一处一样的），当成冲突 */
      const at = reviewItemLost(ticket) ? null : locateBlock(base, anchorText, near);
      if (!at) return fail(t('This passage was changed by an earlier edit. Look at the new text and comment on it again.'));
      const { from, to } = at;
      failKey = mode === 'insert' ? `+${at.anchor}` : String(at.anchor);
      /* 按闭区间取原文、按闭区间换回去 —— 段落之间的空行照带（见 `spanRange`） */
      const where = sliceLines(base, from, to);
      /* 位置写进显示文本 —— 回头翻会话要看得出说的是哪儿 */
      const label = `${fileName} ${whereAt(from, to)}`;
      if (mode === 'insert') {
        const res: any = await reviseVia({
          sessionId: sessionId!, where, note: instruction, about: path, label: t('{label} (add after)', { label }), scope: 'insert', ticket,
          apply: { path, mode: 'insert', to, base },
        });
        if (res?.cancelled) return false;
        if (!res?.ok || typeof res.text !== 'string') {
          return fail(res?.cannot ? t('Couldn\'t add it: {why}', { why: res.cannot }) : t('Generation failed: {err}', { err: res?.error || t('no response') }));
        }
        /*
          主进程得真的走了 insert 那一档 —— 旧的主进程不认它、按 block 改，回来的是**改过的原文**，
          插进去就是同一段出现两遍。没回报 scope 的一律不写。
        */
        if (res.scope !== 'insert') {
          return fail(t('The main process is still the old version and doesn\'t support "Add a paragraph". Restart KiroLex and try again (nothing was written this time).'));
        }
        if (res.written && typeof res.fullText === 'string') return writeBack(base, res.fullText, failKey, '', true, { ai: { changes: res.changes, round }, edited: [singleRange(base, res.fullText, to + 1, to)] });
        const fullText = insertAfterLines(base, to, String(res.text));
        /*
          **带 expectBase 写**：主进程没写、把结果交回来，多半是因为盘上已经不是 `base` 了（等回复期间被外面 / 模型的工具 /
          另一条会话改过）—— 不带的话这一次就拿旧底稿拼的整份把那次改动静默盖掉。对不上就不写、意见放回去。
        */
        return landed(await writeBack(base, fullText, failKey, t('Added a paragraph after {file} {where}', { file: fileName, where: whereAt(from, to) }), false, { ai: { round }, expectBase: base, edited: [singleRange(base, fullText, to + 1, to)] }));
      }
      let res: any = await reviseVia({
        sessionId: sessionId!, where, note: instruction, about: path, label, scope: 'block', ticket,
        apply: { path, mode: 'splice', from, to, base },
      });
      if (res?.cancelled) return false;
      if (res?.cannot) {
        /*
          跨段的意见（合并、拆分、挪位置）：**不整篇重写**（长文件会撞上 8 分钟超时），
          给它带行号的全文，它只交回要换的那几处，主进程拼回去（见 `parsePatchReply` / `applyPatch`）。
        */
        res = await reviseVia({
          sessionId: sessionId!, where, note: instruction, about: path, label: t('{label} (across sections)', { label }), scope: 'patch',
          /* 以**盘上此刻**这一份为基准、按它编行号 */
          full: base, fromLine: from, toLine: to, ticket,
          apply: { path, mode: 'patch', base },
        });
        /*
          patch 只认**主进程已经写了**的结果 —— 这里不再自己写：渲染层那次写不带 expectBase，
          文件在等回复期间被动过的话会被旧 base 拼的整份盖掉（见 `patchReplyOutcome`）。
        */
        const out = patchReplyOutcome(res, lang);
        if (out.kind === 'cancelled') return false;
        if (out.kind === 'fail') return fail(out.why);
        return writeBack(base, out.fullText, failKey, '', true, { ai: { changes: res.changes, round } });
      }
      if (!res?.ok || typeof res.text !== 'string') {
        return fail(res?.cannot ? t('Couldn\'t change it: {why}. Try wording it differently.', { why: res.cannot }) : t('Rewrite failed: {err}', { err: res?.error || t('no response') }));
      }
      const lost = lostOf(where, res);
      if (res.written && typeof res.fullText === 'string') return writeBack(base, res.fullText, failKey, '', true, { ai: { changes: res.changes, round, lost }, edited: [singleRange(base, res.fullText, from, to)] });
      /* 只回了这一块（快的那一档）时，先把它拼回整份 —— 写盘要的是完整正文 */
      const fullText = spliceLines(base, from, to, String(res.text));
      /* 带 expectBase 写（同上面 ＋ 那一处）：盘上已经不是 `base` 就不写、意见放回去 */
      return landed(await writeBack(base, fullText, failKey, t('Revised {file} {where} as commented', { file: fileName, where: whereAt(from, to) }), false, { ai: { round, lost }, expectBase: base, edited: [singleRange(base, fullText, from, to)] }));
    }, (ticket) => livePane().typeDraft(keyAt(restoreAt(ticket)), instruction), { key, text: instruction });
  };

  /**
   * **一处 ✎ 直接改** —— 不问模型：这一块（标题就是整节）原样换成你写的那份。排在 ＋ 后面、💬 前面：
   * ＋ 要按这一块的**原文**找位置，先换掉就找不到了。同样排队、按原文找、写前备份；没做成就把标记放回去。
   */
  const queueEdit = (anchor: number, replacement: string) => {
    const anchorText = anchorTextOf(anchor);
    if (anchorText === undefined) return;
    const key = `=${anchor}`;
    livePane().clearDraft(key);
    livePane().setApplyNote((cur) => { const n = { ...cur }; delete n[key]; return n; });
    const restoreAt = (ticket: string) => reviewItemLine(ticket) ?? anchor;
    enqueue('edit', anchor, async (ticket) => {
      const base = currentText();
      const near = reviewItemLine(ticket) ?? anchor;
      /* 要改的那一行已经被前面的改动改掉 / 删掉了：不再按原文去找（会找到另一处一样的），当成冲突 */
      const at = reviewItemLost(ticket) ? null : locateBlock(base, anchorText, near);
      if (!at) {
        livePane().typeDraft(`=${near}`, replacement);
        livePane().setApplyNote((cur) => ({ ...cur, [`=${near}`]: t('This passage was changed by an earlier edit, so it wasn\'t replaced. Look at the new text and edit again.') }));
        return false;
      }
      const fullText = spliceLines(base, at.from, at.to, replacement.replace(/\n+$/, ''));
      /* 带 expectBase 写：预览还没刷出外面那次改动时，不拿旧底稿把它盖掉；写不进去就把你写的那份放回去 */
      const ok = await writeBack(base, fullText, `=${at.anchor}`, t('Replaced {file} {where} with what you wrote', { file: fileName, where: whereAt(at.from, at.to) }), false, { expectBase: base, edited: [singleRange(base, fullText, at.from, at.to)] });
      if (!ok) livePane().typeDraft(`=${at.anchor}`, replacement);
      return ok;
    }, (ticket) => livePane().typeDraft(`=${restoreAt(ticket)}`, replacement), { key, text: replacement });
  };

  /** **一处 ✕** —— 不问模型：删是确定的操作。同样排队、按原文找、写前备份；没做成就把删除标记放回去。 */
  const queueDelete = (anchor: number) => {
    const anchorText = anchorTextOf(anchor);
    if (anchorText === undefined) return;
    const restoreAt = (ticket: string) => reviewItemLine(ticket) ?? anchor;
    enqueue('delete', anchor, async (ticket) => {
      const base = currentText();
      const near = reviewItemLine(ticket) ?? anchor;
      /* 要改的那一行已经被前面的改动改掉 / 删掉了：不再按原文去找（会找到另一处一样的），当成冲突 */
      const at = reviewItemLost(ticket) ? null : locateBlock(base, anchorText, near);
      if (!at) {
        livePane().setApplyNote((cur) => ({ ...cur, [`drop:${near}`]: t('This passage was changed by an earlier edit, so it wasn\'t deleted. Look at the new text and mark it again.') }));
        return false;
      }
      /* 带 expectBase 写（同 ✎）；写不进去就把删除标记放回去 */
      const ok = await writeBack(base, deleteLines(base, at.from, at.to), `drop:${at.anchor}`, t('Deleted {file} {where}', { file: fileName, where: whereAt(at.from, at.to) }), false, { expectBase: base, edited: [singleRange(base, deleteLines(base, at.from, at.to), at.from, at.to)] });
      if (!ok) livePane().setDropped((cur) => ({ ...cur, [at.anchor]: true }));
      return ok;
    }, (ticket) => livePane().setDropped((cur) => ({ ...cur, [restoreAt(ticket)]: true })), { key: `drop:${anchor}`, text: '' });
  };

  /**
   * **整篇的意见** —— 带盘上此刻的正文（带行号）当基准，它只交回要换的那几处（`patch`），不整篇重写。
   * 排在最后：先让逐段的那些落定。
   */
  const queueWhole = (note: string) => {
    const round = aiRoundOf(path);
    livePane().setApplyNote((cur) => { const n = { ...cur }; delete n.whole; return n; });
    enqueue('whole', 0, async (ticket) => {
      const base = currentText();
      const res: any = await reviseVia({
        sessionId: sessionId!, where: '（整篇 —— 这条意见不针对某一处）', note, about: path,
        label: t('{file} (whole document)', { file: fileName }), scope: 'patch', full: base, ticket,
        apply: { path, mode: 'patch', base },
      });
      /* 只认主进程已经写了的结果，渲染层不再自己写（见 `patchReplyOutcome`） */
      const out = patchReplyOutcome(res, lang);
      if (out.kind === 'cancelled') return false;
      if (out.kind === 'fail') {
        rememberRetry(sessionId, path, 'whole', note, ticket);
        livePane().setWholeDraft((cur) => cur || note);
        livePane().setApplyNote((cur) => ({ ...cur, whole: out.why }));
        return false;
      }
      return writeBack(base, out.fullText, 'whole', '', true, { ai: { changes: res.changes, round } });
    }, () => livePane().setWholeDraft((cur) => cur || note), { key: 'whole', text: note });
  };

  /**
   * **deck 一页的版面文字**（`.pptx`，当场改）—— 一次往返：这一页现有的文字（按 run 地址编号）连同意见发给
   * 那条会话，它只回 `地址<TAB>新文本` 和几条版面指令，KiroLex 按地址写进去（字号、加粗、字体不动）。
   * 改不了的（换图、动别的页）退回给会话自己改。改完 mtime 变了，`changedAt` 一变预览就重转重画。
   */
  const queueSlide = (page: number, instruction: string) => {
    livePane().clearDraft(String(page));
    enqueue('revise', page, async (ticket) => {
      const res: any = await slideVia({ sessionId: sessionId!, filePath: path, page, note: instruction, ticket });
      if (res?.cancelled) return false;
      if (!res?.ok) {
        if (res?.cannot) {
          const sent = await sendToSession(`请改「${path}」第 ${page} 页：${instruction}\n（KiroLex 当场改不了这一条：${res.cannot}）\n改完保存这个文件。`);
          /* 备份没成就没发 —— 意见放回去（原因在底下那行备份提示里） */
          if (!sent) livePane().typeDraft(String(page), instruction);
          return sent;
        }
        /* 没拿到完整回复（网络断了之类）：这张 ticket 留着，意见不改再点 ✓ 还是同一次提交（`rememberRetry`） */
        rememberRetry(sessionId, path, String(page), instruction, ticket);
        livePane().typeDraft(String(page), instruction);
        livePane().setApplyNote((cur) => ({ ...cur, [String(page)]: t('Rewrite failed: {err}', { err: res?.error || t('no response') }) }));
        return false;
      }
      {
        const note = t('✅ Updated slide {page} ({n} changes){partial}\nFile: {path}\nKiroLex wrote it to disk by run address (backed up first; font size and bold untouched).', { page, n: res.changed, partial: res.partial ? t('; {partial}', { partial: res.partial }) : '', path });
        void window.kiroApi.sessionNote?.(sessionId!, note, noteVariants(note));
      }
      return true;
    }, () => livePane().typeDraft(String(page), instruction), { key: String(page), text: instruction });
  };

  /**
   * **deck 一页的演讲者备注**（`.pptx`，当场改）—— 要回这一页的新讲稿，KiroLex 用 python-pptx 只改这一页的
   * 备注，版面和别的页不动。PDF 不用重转（讲稿不在 PDF 里）。
   */
  const queueNote = (page: number, instruction: string) => {
    const key = `note:${page}`;
    livePane().clearDraft(key);
    const before = notes?.[page - 1] || '';
    /* 讲稿读到过才拿它核对（`deck:write-note` 的 `expect`）—— 没读到时 `before` 只是个空串，拿它比会把每次都判成冲突 */
    const expectNote = Array.isArray(notes) ? before : undefined;
    enqueue('note', page, async (ticket) => {
      const fail = (why: string) => { rememberRetry(sessionId, path, key, instruction, ticket); livePane().typeDraft(key, instruction); livePane().setApplyNote((cur) => ({ ...cur, [key]: why })); return false; };
      const res: any = await reviseVia({
        sessionId: sessionId!,
        where: before || '（这一页原来没写备注）',
        note: instruction,
        /* 带上全路径：一条会话里可能同时开着几份 deck，只说"第 3 页"它分不出是哪一份 */
        about: `${path} 第 ${page} 页的演讲者备注（讲稿，不是幻灯片上的字）`,
        label: t('{file} page {page} notes', { file: fileName, page }),
        ticket,
      });
      if (res?.cancelled) return false;
      if (!res?.ok || typeof res.text !== 'string') return fail(res?.cannot ? t('Couldn\'t change it: {why}', { why: res.cannot }) : t('Rewrite failed: {err}', { err: res?.error || t('no response') }));
      const wrote: any = await window.kiroApi.deckWriteNote?.(sessionId, path, page, res.text, expectNote);
      if (!wrote?.ok) return fail(t('Couldn\'t write this page\'s notes: {err}', { err: wrote?.error || t('unknown reason') }));
      /* 用**重抽出来的**那一份，不是我们以为写进去的那份 */
      if (Array.isArray(wrote.notes)) livePane().setNotes(wrote.notes);
      {
        const note = t('✅ Wrote the speaker notes for page {page} ({n} chars)\nFile: {path}\nKiroLex saved it to disk (backed up first to ~/.kirolex/backups/review-files/).', { page, n: String(res.text).length, path });
        void window.kiroApi.sessionNote?.(sessionId!, note, noteVariants(note));
      }
      return true;
    }, () => livePane().typeDraft(key, instruction), { key, text: instruction });
  };

  /**
   * **提交全部标记** —— 任何一个框的「✓ 确认」和最下面的「提交」都是它。
   *
   * 文本那侧的顺序：＋ → 💬 → ✕ → 整篇。＋ 在 💬 前面：同一段既要改又要在后面加时，＋ 按这一段的**原文**找位置，
   * 先改了它就找不到了；✕ 和整篇放最后，让逐段的那些先落定。位置都按原文找（`locate`），谁先谁后不会错位。
   */
  /*
    返回值给框（`CommentBox.onApply`）用：真 = 已经交出去了，框把它那份草稿清掉。deck 那批要**等备份回来**才知道发没发出去
    （见 `sendToSession`），所以那时返回 Promise —— 备份没成就是 false，框里写的字留着。
  */
  const submitAll = (): boolean | Promise<boolean> => {
    if (!sessionId || markCount === 0) return false;
    closeBoxes();
    if (!isDeck) {
      /* 上一轮的「AI 刚改过」到此为止 —— 这一轮改完再标新的 */
      beginAiRound(path);
      for (const [line, t] of marks.insert) queueText(line, t, 'insert');
      for (const [line, t] of marks.edit) queueEdit(line, t);
      for (const [line, t] of marks.revise) queueText(line, t, 'revise');
      for (const line of marks.drops) queueDelete(line);
      if (marks.whole) queueWhole(marks.whole);
      /* 落在标了删的整节里的那些意见作废 —— 那一节都要走了 */
      livePane().setDraftLive((cur) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(cur)) {
          const m = /^[+=]?(\d+)$/.exec(k);
          if (m && Object.keys(dropped).some((d) => covers(Number(d), Number(m[1])))) continue;
          out[k] = v;
        }
        return out;
      });
      livePane().setDropped({});
      livePane().setWholeDraft('');
      livePane().setMarkOrder({});
      return true;
    }
    /*
      deck：当场改得了的（`.pptx` 一页的字、一页讲稿）一页一页排队改；其余的 —— 加页、删页、`.pdf` / 不能改的
      deck 上的意见、整份的意见 —— 拼成**一条**消息发给会话，由它一次改完（拆成几条发，它就得改几遍、存几遍）。
    */
    /* 上一批还在等备份 / 在发：这一次什么都不做、标记照留（框里的字也不清）—— 否则同一批意见会发两遍 */
    if (handoffGateFor(path).busy) return false;
    const handOff: string[] = [];
    /* 交给会话的那几条的草稿键 —— **发出去了才清**：备份没成就没发，标记得留着让你再提交（见 `sendToSession`） */
    const handedKeys: string[] = [];
    for (const [page, t] of marks.revise) {
      if (live) queueSlide(page, t);
      else { handOff.push(`· 第 ${page} 页（版面）：${t}`); handedKeys.push(String(page)); }
    }
    for (const [page, t] of marks.note) {
      if (live) queueNote(page, t);
      else { handOff.push(`· 第 ${page} 页（演讲者备注）：${t}`); handedKeys.push(`note:${page}`); }
    }
    for (const [page, t] of marks.insert) { handOff.push(`· 在第 ${page} 页后面新加一页：${t}`); handedKeys.push(`+${page}`); }
    for (const page of marks.drops) handOff.push(`· 删掉第 ${page} 页（版面和演讲者备注一起）`);
    /*
      **对着原文的那几条**（Word / PDF）：第几页、原文（引号）、上下文、要怎么改（`quotePromptLine`）。页号按此刻找到它的那一页说；
      原文已经找不到的（「原文已变」）不在 `send` 里、不发。
    */
    /* 按在文档里的先后排（页，再按页里的位置）—— 和从上往下读的顺序一样 */
    const quoteSent = [...marks.quoted.send].sort((x, y) => (quotePage(x.key) - quotePage(y.key)) || ((located[x.key]?.start ?? 0) - (located[y.key]?.start ?? 0)));
    for (const q of quoteSent) {
      handOff.push(quotePromptLine(q.mark.kind, q.mark.anchor, q.text, quotePage(q.key) || q.mark.anchor.page));
      handedKeys.push(q.key);
    }
    if (marks.whole) handOff.push(`· 整份：${marks.whole}`);
    /* 只改这一处、原文件上改、不另存、文件名不带版本号 */
    if (quoteSent.length) handOff.push(quoteHandOffRules());
    /*
      **提交这一刻的快照** —— 发出去之后只清这一批里此刻还和快照一样的那些（`clearSent`）：
      等备份的那几秒里你新写的、改过的不在发出去的那条消息里，不能跟着清掉。
    */
    const sentDrafts: Record<string, string> = Object.fromEntries(handedKeys.map((k) => [k, draftLive[k]]));
    const sentDrops: Record<string, true> = Object.fromEntries(marks.drops.map((p) => [String(p), true as const]));
    const sentWhole = wholeDraft;
    const clearHanded = () => {
      const nowDrafts = draftRef.current;
      const cleared = [
        ...handedKeys.filter((k) => nowDrafts[k] === sentDrafts[k]),
        ...marks.drops.map((p) => `drop:${p}`),
        ...(wholeRef.current === sentWhole ? ['whole'] : []),
      ];
      livePane().setDraftLive((cur) => clearSent(cur, sentDrafts));
      livePane().setDropped((cur) => clearSent(cur as Record<string, true>, sentDrops) as Record<number, true>);
      livePane().setWholeDraft((cur) => (cur === sentWhole ? '' : cur));
      livePane().setMarkOrder((cur) => { const n = { ...cur }; for (const k of cleared) delete n[k]; return n; });
      /* 发出去的那几条原文标记摘掉（✕ 那种没有字；💬 / ＋ 等备份期间又改过的留着） */
      livePane().setQuotes((cur) => {
        const n = { ...cur };
        for (const q of quoteSent) if (q.mark.kind === 'drop' || nowDrafts[q.key] === sentDrafts[q.key]) delete n[q.key];
        return n;
      });
    };
    if (handOff.length) {
      setHandingOff(true);
      /* 页号按**提交这一刻**的说 —— 删页、加页会让后面的页号变，所以叫它整批按这份清单一次改完 */
      const send = () => sendToSession(`请按下面这几条改「${path}」（页号都是改之前的），一次改完、保存这个文件：\n${handOff.join('\n')}`);
      const sent = handoffGateFor(path).run(send).then((ok) => !!ok);
      void sent.then((ok) => { if (ok) clearHanded(); }).finally(() => setHandingOff(false));
      return sent;
    }
    clearHanded();
    return true;
  };


  /** 排着的改动锁住的行 —— **整节一起锁**：标题那条意见改的是整节，节内任何一行都不能同时再标。 */
  const lockedLines = new Set<number>();
  /** 行 → 挂在它下面的那几条状态（排队中 / 进行中）—— 摆在那一节的**末行**，和框原来的位置同一处。 */
  const statusAt = new Map<number, Job[]>();
  if (!isDeck) {
    for (const j of jobs) {
      if (j.kind === 'whole') continue;
      const span = spans[j.line] && spans[j.line].length > 1 ? spans[j.line] : [j.line];
      for (const l of span) lockedLines.add(l);
      const host = hostOf(j.line);
      statusAt.set(host, [...(statusAt.get(host) || []), j]);
    }
  }
  /** 一条排着的改动那一行：前面还有几条、在做什么 —— 队在哪儿得看得见。 */
  const jobRow = (j: Job) => {
    const ahead = jobs.findIndex((x) => x.id === j.id);
    const what = kindLabel(j.kind);
    /* 对着原文的那条（Word / PDF）：位置说原文那一小段 */
    const qk = j.persist?.key && parseQuoteKey(j.persist.key) ? j.persist.key : null;
    const where = j.kind === 'whole' ? ''
      : qk && quotes[qk] ? `${QUOTE_GLYPH[quotes[qk].kind]}「${shortQuote(quotes[qk].anchor.quote)}」 · `
      : `${isDeck ? whereAt(j.line, j.line) : spanWhere(j.line)} · `;
    return (
      <div key={j.id} className={`rt-block-lock${j.state === 'queued' ? ' queued' : ''}`} aria-live="polite">
        {wordLive
          ? (j.state === 'running'
            ? t('{where}{what}: the session is changing it…', { where, what })
            : t('{where}{what}: queued ({n} ahead)', { where, what, n: ahead }))
          : j.state === 'running'
            ? t('{where}{what} in progress… (running in that session, written back when done)', { where, what })
            : t('{where}{what} queued ({n} ahead)', { where, what, n: ahead })}
        {/* 取消这一条 —— 没轮到的不发，在跑的只停它自己那一轮；标记放回去（会话那边的队列旁边也有同一个按钮） */}
        {j.cancel && (
          <button type="button" className="rt-hist-btn rv-job-cancel nopan nodrag" title={t('Cancel this one (its mark will be restored)')}
            onClick={() => j.cancel!()}>{t('Cancel')}</button>
        )}
      </div>
    );
  };

  /** 一条标记收起后的样子：点它接着改，✕ 去掉这条标记。没做成的原因跟在后面。 */
  const markChip = (key: string, markGlyph: string, reopen: () => void) => {
    const said = String(draftLive[key] || '').trim();
    const failed = applyNote[key];
    if (!said && !failed) return null;
    return (
      <div key={key} className="rt-brief-row">
        {said && (
          <span className="rt-hist-one">
            <button type="button" className="rt-note-brief nopan nodrag" title={t('Keep editing this mark')} onClick={reopen}>
              <span className="rt-note-brief-mark">{markGlyph}</span>
              <span className="rt-note-brief-text">{said.replace(/\s+/g, ' ')}</span>
            </button>
            {/* 「已经写完的 comment 缺少一个修改按钮」—— 点摘要本身也能改，但那不是一眼看得出来的入口 */}
            <button type="button" className="rt-hist-btn nopan nodrag" title={t('Edit this mark')} onClick={reopen}>✎</button>
            <button type="button" className="rt-hist-btn rt-hist-del nopan nodrag" title={t('Remove this mark')}
              onClick={() => { clearDraft(key); setApplyNote((cur) => { const n = { ...cur }; delete n[key]; return n; }); }}>✕</button>
          </span>
        )}
        {failed && <div className="rt-note-applied">{failed}</div>}
      </div>
    );
  };

  /** 一个标记框 —— 写的字就是标记；「✓ 确认」提交全部；「取消」丢掉**这一条**。顶上写明它管的是哪几行。 */
  const markBox = (key: string, header: string, placeholder: string, markGlyph: string, onClose: () => void) => (
    <div className={`rv-note-slot${key.startsWith('+') ? ' rv-insert-slot' : ''}`}>
      <div className="rv-box-target">{header}</div>
      <CommentBox
        value=""
        mark={markGlyph}
        draft={draftOf(key)}
        onDraft={(next) => typeDraft(key, next)}
        startOpen
        /* 对着一行写的意见通常是一句话 —— 不要一个突然出现的大方块 */
        rows={2}
        placeholder={placeholder}
        onApply={() => submitFromBox(submitAll)}
        applyWhenEmpty={markCount > 0}
        applyLabel={confirmLabel}
        applyTitle={confirmTitle}
        applyNote={applyNote[key] || ''}
        onChange={() => {}}
        /* 取消 = 丢掉这一条（CommentBox 把草稿退回空）；框关掉要通知这一层，不然这一块再也点不开 */
        onDismiss={onClose}
      />
    </div>
  );

  /** 文本那侧每一块的按钮，从左到右：✎ 直接改、✕ 标删（↩ 取消）、＋ 在后面加、💬 改这一块。框不在这里，见 `boxFor`。 */
  const tools = (block: ReviewBlock) => {
    const where = spanWhere(block.index);
    const gone = !!dropped[block.index];
    const boxOpen = openAt === block.index || insertAt === block.index || editAt === block.index;
    const editedHere = !!marks.edit.find(([l]) => l === block.index);
    return (
      <div className="rv-review-tools">
        {!boxOpen && !gone && (
          <button
            type="button"
            className={`rv-edit-btn${editedHere ? ' has-note' : ''} nopan nodrag`}
            title={t('Edit the original text of {where} directly (no model; marked now, submitted together)', { where })}
            onClick={(e) => {
              e.stopPropagation();
              /* 第一次打开时框里放这一块现在的原文 —— 你在它上面改，而不是对着空框重打一遍 */
              if (!draftLive[`=${block.index}`]) setDraftLive((cur) => ({ ...cur, [`=${block.index}`]: blockSource(block.index) }));
              openBox('edit', block.index);
            }}
          >✎</button>
        )}
        {!boxOpen && (
          <button
            type="button"
            className={`rt-block-drop${gone ? ' on' : ''} nopan nodrag`}
            title={gone ? t('Keep it') : t('Mark {where} for deletion (submitted together when you click "✓ Confirm")', { where })}
            onClick={(e) => {
              e.stopPropagation();
              setDropped((cur) => { const n = { ...cur }; if (gone) delete n[block.index]; else n[block.index] = true; return n; });
              if (!gone) bumpMark(`drop:${block.index}`);
            }}
          >{gone ? '↩' : '✕'}</button>
        )}
        {!boxOpen && !gone && (
          <button
            type="button"
            className={`rv-insert-btn${draftOf(`+${block.index}`).trim() ? ' has-note' : ''} nopan nodrag`}
            title={t('Add new content after {where} (marked now, submitted together)', { where })}
            onClick={(e) => { e.stopPropagation(); openBox('insert', block.index); }}
          >＋</button>
        )}
        {!boxOpen && !gone && (
          <CommentOpener onClick={() => openBox('comment', block.index)} active={!!draftOf(String(block.index)).trim()}
            title={t('Comment on {where} (marked now, submitted together when you click "✓ Confirm")', { where })} />
        )}
      </div>
    );
  };

  /**
   * 该在**这一行下面**渲染输入框吗 —— 渲染在打开的那个锚点**覆盖的最后一行**下面：
   * 普通行就是它自己，标题就是整节的末尾。＋ 的框也在那里 —— 新内容就是要加在那个位置。
   * 框顶上**写明它管的是哪几行** ——「现在这些 comment 功能没有选择行号」。
   */
  const boxFor = (line: number) => {
    const anchor = openAt ?? insertAt;
    if (anchor === null) return null;
    if (hostOf(anchor) !== line) return null;
    const where = spanWhere(anchor);
    const insert = insertAt === anchor;
    return markBox(
      insert ? `+${anchor}` : String(anchor),
      insert ? t('+ Add after {where}', { where }) : t('💬 Revise {where}', { where }),
      insert ? t('Write what to add, or describe what it should write') : t('How should this passage change?'),
      insert ? '＋' : '💬',
      () => { setOpenAt(null); setInsertAt(null); },
    );
  };

  /**
   * **✎ 直接在原文上改** ——「这个修改按钮的效果不对，应该是直接在原文上修改，上方为什么还显示原文」。
   * 框**顶替**这一块（标题就是整节）：原文不再另外摆一份在上面，你改的就是它本身。
   */
  const editBox = (anchor: number) => {
    const where = spanWhere(anchor);
    return (
        <div className="rv-note-slot rv-edit-slot">
          <div className="rv-box-target">{t('✎ Edit {where} directly (no model)', { where })}</div>
          <CommentBox
            value=""
            mark="✎"
            draft={draftOf(`=${anchor}`)}
            onDraft={(next) => typeDraft(`=${anchor}`, next)}
            startOpen
            rows={Math.min(14, Math.max(3, blockSource(anchor).split('\n').length + 1))}
            placeholder={t('The original text of this block. Edit it directly.')}
            onApply={() => submitFromBox(submitAll)}
            applyWhenEmpty={markCount > 0}
            applyLabel={confirmLabel}
            applyTitle={confirmTitle}
            applyNote={applyNote[`=${anchor}`] || ''}
            onChange={() => {}}
            onDismiss={() => setEditAt(null)}
          />
        </div>
      );
  };

  /**
   * **Word 实时改：一条意见交给会话** ——「word 做成实时更改，不再弄什么提交按钮」。排进这份文件的串行队列
   * （`enqueue` → `serialize`），前一条改完才发下一条，不会两条同时改同一个文件；轮到它时等会话不在跑一轮再发
   * （`runWordLive`），这一轮结束后看文件变没变判改没改成。
   * 改好了：这条标记摘掉，原位说一句「已改好」（文件那边照常实时重载、高亮改动处）；没改成：标记放回去、写上原因，旁边「重试」。
   * `key` 是这条标记的键（页号 / `+页` / `drop:页` / `qc:…` / `whole`）—— 在队列里时照标记落盘，reload 回来照现有规矩放回。
   */
  const queueWordLive = (key: string, kind: Job['kind'], page: number, text: string, plan: WordLivePlan, label: string, verify?: () => Promise<string | null>) => {
    if (!sessionId || !onSubmit) return;
    watchFileChanges();
    const send = onSubmit;
    const sid = sessionId;
    const tag = newWordLiveTag();
    const isQuote = !!parseQuoteKey(key);
    /* 交出去了：框里的字清掉、上一次的原因摘掉（它在队列里，reload 时照标记存、回来放回去） */
    if (key === 'whole') livePane().setWholeDraft(''); else livePane().clearDraft(key);
    livePane().setApplyNote((cur) => { if (!(key in cur)) return cur; const n = { ...cur }; delete n[key]; return n; });
    if (key.startsWith('drop:')) {
      const p = Number(key.slice(5));
      livePane().setDropped((cur) => { if (!cur[p]) return cur; const n = { ...cur }; delete n[p]; return n; });
    }
    const putBack = () => {
      if (key.startsWith('drop:')) livePane().setDropped((cur) => ({ ...cur, [Number(key.slice(5))]: true }));
      else if (key === 'whole') livePane().setWholeDraft((cur) => (cur.trim() ? cur : text));
      else if (text) livePane().typeDraft(key, text);
    };
    enqueue(kind, page, async (ticket) => {
      const cancelled = () => cancelledTickets.has(ticket);
      const io: WordLiveIo = {
        busyNow: async () => { try { return (await window.kiroApi.getBusyMap?.())?.[sid] ?? null; } catch { return null; } },
        onBusy: (cb) => window.kiroApi.onSessionBusy?.((d) => { if (d.sessionId === sid) cb(d.reason); }) ?? (() => {}),
        onFinal: (cb) => window.kiroApi.onAssistantFinal?.((d) => { if (d.sessionId === sid) cb(d.text); }) ?? (() => {}),
        onFileChanged: (cb) => window.kiroApi.onWorkspaceFileChanged?.((ev) => { if (samePath(ev.path, path) && ev.exists !== false) cb(); }) ?? (() => {}),
        /* 轮到它了才定稿：对着原文的那种按最新那一版文档重新找原文（前一条可能刚把它改掉了） */
        prepare: () => plan(tag, cancelled),
        /* 写前备份 —— 这条路是会话自己改原文件，KiroLex 那道「写前拷一份」走不到；备份没成就不发 */
        backup: () => window.kiroApi.reviewBackupFile?.(sid, path),
        send, cancelled,
        /* 已经交给会话了：撤不回来（那一轮照样会改），取消按钮收起来；页号按这次找到的那一页 */
        onSent: (p) => patchReviewItem(ticket, { cancel: undefined, line: p }),
      };
      const res = await runWordLiveJob(io, tag);
      if ('cancelled' in res) return false;
      /* 改完再核对一次（✎ 交给会话改的那种：新文字确实出现在文档里）—— 没对上就当没改成 */
      const bad = res.ok && verify ? await verify() : null;
      if (bad) { putBack(); livePane().setApplyNote((cur) => ({ ...cur, [key]: bad })); return false; }
      if (res.ok) {
        if (isQuote) livePane().setQuotes((cur) => { if (!(key in cur)) return cur; const n = { ...cur }; delete n[key]; return n; });
        livePane().setMarkOrder((cur) => { if (!(key in cur)) return cur; const n = { ...cur }; delete n[key]; return n; });
        livePane().setLiveDone((cur) => [...cur, { id: ticket, page, label, ...(isQuote ? { key } : {}) }]);
        return true;
      }
      putBack();
      const why = res.code === 'gone' ? t('Not sent: the original text is no longer in the latest version of the document (an earlier change may have rewritten it). Remove this mark, or select the text again.')
        : res.code === 'pending' ? t('Not sent: still checking this text against the latest version of the document. Try again in a moment.')
        : res.code === 'backup' ? t('Not sent: backing up the file first failed ({why}). Your comment is still here.', { why: res.reason || t('unknown reason') })
        : res.code === 'cannot' ? t('Not changed: {why}', { why: res.reason || t('the session said it could not do this') })
        : res.code === 'claimed' ? t('Not changed: the session said it was done, but this file did not change (it may have edited another file)')
        : res.code === 'timeout' ? t('Not changed: no result after 20 minutes')
        : t('Not changed: that turn ended and this file did not change');
      livePane().setApplyNote((cur) => ({ ...cur, [key]: why }));
      return false;
    }, () => putBack(), { key, text });
  };

  /**
   * 等到「文件最后一次变化之后」重新取过的页文字（最多 90 秒）—— 前一条刚改完、预览还在重新转换时，拿旧那版去找原文不算数。
   */
  const freshTexts = async (cancelled: () => boolean): Promise<string[] | null> => {
    const until = Date.now() + 90_000;
    while (!cancelled()) {
      const tx = livePane().textsSince(fileChangedAt.get(normPath(path)) || 0);
      if (tx) return tx;
      if (Date.now() > until) return null;
      await new Promise((resolve) => window.setTimeout(resolve, 300));
    }
    return null;
  };
  /** 按页的、整份的那几种：位置就是页号，不用重新找 */
  const pagePlan = (line: string, page: number): WordLivePlan => async (tag) => ({ ok: true, prompt: wordLivePrompt({ path, line, tag }), page });

  /**
   * **修订模式：Word / PPT / PDF 单处「拒绝」**—— 只能交给打开这份文件的会话精确改回（不自己拼 docx XML）：指令写明页号、原文、现文、
   * 上下文、只改这一处（`rejectInstruction`），走 Word 实时改的**同一个队列**（写前备份、轮到时重核）。重核：轮到它时按最新那一版
   * 文档再找一次「现文 + 上下文」，找不到（那一处已经又被改过了）就不发、说原因（能取页文字的 Word / PDF 才核，PPT 照发）。
   * 改回去之后这一处和基准一样了，标记自然消失；没改成的原因挂在顶部条上，可以再点一次「拒绝」重试。
   */
  /** 等到文件最后一次变化之后重新取过的文字层（最多 90 秒；取不到 = 不发，说原因，可以再点一次拒绝） */
  const freshDocText = async (cancelled: () => boolean): Promise<string[] | null> => {
    const until = Date.now() + 90_000;
    while (!cancelled()) {
      const tx = docTextSince(sessionId, path, fileChangedAt.get(normPath(path)) || 0);
      if (tx) return tx;
      if (Date.now() > until) return null;
      await new Promise((resolve) => window.setTimeout(resolve, 300));
    }
    return null;
  };
  const rejectViaSession = (chosen: RevItem[]) => {
    const first = chosen[0];
    if (!first) return;
    const label = t('↶ Undo “{text}”', { text: shortQuote(first.new || first.old) });
    queueWordLive(`rev:${first.id}`, 'revise', first.page, '', async (tag, cancelled) => {
      /* Word / PDF 用批注那套页文字；PPT 用修订模式自己取的文字层（PdfView 记下的）—— 都要是文件最后一次变化之后的那一版 */
      const texts = quotable ? await freshTexts(cancelled) : await freshDocText(cancelled);
      if (!texts) return { ok: false, code: 'pending' };
      const still = chosen.filter((c) => rejectStillThere(texts, c));
      if (!still.length) return { ok: false, code: 'gone' };
      return { ok: true, prompt: wordLivePrompt({ path, line: still.map(rejectInstruction).join('\n'), tag }), page: still[0].page };
    }, label);
  };
  /** 拒绝那几处：还在队里 / 在改 → 说一声；没改成 → 原因 */
  const revJobs = jobs.filter((j) => j.persist?.key?.startsWith('rev:'));
  const revFail = Object.entries(applyNote).filter(([k]) => k.startsWith('rev:')).map(([, v]) => v).pop();
  const revisionApi: PdfRevisionApi | undefined = revisions ? {
    sessionId, path, name: fileName,
    ...(wordLive || (on && !!onSubmit) ? { reject: rejectViaSession } : {}),
    rejectWhy: !sessionId ? t('Undoing one change needs the chat that opened this file') : t('This file cannot be changed by its chat right now'),
    note: revJobs.length ? t('Undoing {n} change(s) in the chat that opened this file…', { n: revJobs.length }) : revFail ? t('Could not undo: {why} (click Reject again to retry)', { why: revFail }) : null,
    renderOriginal: (version) => <RevisionOriginal key={version || 'none'} sessionId={sessionId} path={path} />,
    /* Word 类文件：修订视图用的 docx 字节（.doc / .odt / .rtf 主进程先转成 docx） */
    ...(WORD_LIVE_RE.test(path) ? { loadDocx: async () => {
      const r = await window.kiroApi.previewDocxBytes?.(sessionId, path).catch(() => null);
      if (!r?.ok || !r.base64) return null;
      const bin = atob(r.base64);
      const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) buf[i] = bin.charCodeAt(i);
      return buf;
    } } : {}),
    loadVersionPdf: async (id) => {
      const r = await window.kiroApi.historyRead?.(sessionId, path, id).catch(() => null);
      return r?.ok && r.blob ? deckPdfBytes(r.blob) : null;
    },
  } : undefined;

  /**
   * Word 实时改：一条对着原文的（💬 / ＋ 写完按 Enter 或「发送」；✕ 点了就发）。
   * 先在当前这一版文档里找它：**找不到（原文已变）不发**；还没核对完的，刚选出来的（`fresh`，选区本身就在这一版上）照发，
   * 放回来的那种等核对完再发。
   */
  const sendQuote = (key: string, fresh?: QuoteMark, opts?: { text?: string }) => {
    const m = fresh ?? quotes[key];
    if (!m) return;
    const hit = pageTexts ? locateQuote(pageTexts, m.anchor) : undefined;
    if (hit === null) {
      setApplyNote((cur) => ({ ...cur, [key]: t('This text is no longer in the document (it was changed), so this mark will not be sent. Remove it, or select the text again.') }));
      return;
    }
    if (hit === undefined && !fresh) {
      setApplyNote((cur) => ({ ...cur, [key]: t('Still checking this text against the current version; send it again in a moment') }));
      return;
    }
    const text = m.kind === 'drop' ? '' : String(opts?.text ?? draftLive[key] ?? '').trim();
    if (m.kind !== 'drop' && !text) return;
    setQuoteOpen((cur) => (cur === key ? null : cur));
    const page = hit?.page ?? m.anchor.page;
    /* 轮到它时再按最新那一版找一次（`quoteSendPlan`）：前面排着的那几条可能把这句话改掉了 */
    /*
      ✎「交给会话改」的那种（草稿就是写死的那句指令）：首次发送、重试、恢复后再发都从草稿认出来，改完用同一条规则核对 ——
      按原文的上下文看目标位置确实换成了新文字（`checkHandResult`）；取不到最新的文字也算没核对上
    */
    const handWant = m.kind === 'revise' ? parseHandInstruction(m.anchor.quote, text) : null;
    const verify = handWant === null ? undefined : async () => {
      const r = checkHandResult(await freshTexts(() => false), m.anchor, handWant);
      return r === 'ok' ? null
        : r === 'unreadable' ? t('Could not check the result: the latest text of the document could not be read')
        : t('Not changed: after that turn the selected text was not replaced with the new text');
    };
    queueWordLive(key, m.kind === 'drop' ? 'delete' : m.kind === 'insert' ? 'insert' : 'revise', page, text,
      async (tag, cancelled) => quoteSendPlan(await freshTexts(cancelled), m, text, path, tag), `${QUOTE_GLYPH[m.kind]}「${shortQuote(m.anchor.quote)}」`, verify);
  };
  /** Word 实时改：按页的 💬（改这一页）/ ＋（在这一页后面加）/ ✕（删掉这一页）/ 整份的意见，各自一条。 */
  const sendPage = (page: number) => {
    const text = draftOf(String(page)).trim();
    if (!text) return;
    setOpenAt(null);
    queueWordLive(String(page), 'revise', page, text, pagePlan(`· 第 ${page} 页：${text}`, page), `💬 ${whereAt(page, page)}`);
  };
  const sendPageInsert = (page: number) => {
    const text = draftOf(`+${page}`).trim();
    if (!text) return;
    setInsertAt(null);
    queueWordLive(`+${page}`, 'insert', page, text, pagePlan(`· 在第 ${page} 页的内容后面加上：${text}`, page), `＋ ${whereAt(page, page)}`);
  };
  const sendPageDrop = (page: number) => {
    queueWordLive(`drop:${page}`, 'delete', page, '', pagePlan(`· 删掉第 ${page} 页的全部内容`, page), `✕ ${whereAt(page, page)}`);
  };
  const sendWhole = () => {
    const text = wholeDraft.trim();
    if (!text) return;
    queueWordLive('whole', 'whole', 0, text, pagePlan(`· 整份文档：${text}`, 0), t('whole-document comment'));
  };

  /**
   * Word 实时改的输入框 —— 框里只有「发送」和「取消」。Enter 发送、Shift+Enter 换行（输入法还在拼字时的 Enter 不算），
   * Esc 取消（丢掉这次写的）。字在 `draftLive[key]` 里：发出去之前切走切回、reload 都还在。
   */
  const liveBox = (key: string, header: string, placeholder: string, onSend: () => void, onClose: () => void) => {
    const said = draftOf(key);
    const cancel = () => { clearDraft(key); onClose(); };
    return (
      <div className="rv-note-slot rv-live-slot">
        <div className="rv-box-target">{header}</div>
        <div className="rt-note-box" onClick={(e) => e.stopPropagation()}>
          <textarea
            className="rt-note rv-live-input nopan nodrag"
            rows={2}
            autoFocus
            value={said}
            placeholder={placeholder}
            onChange={(e) => typeDraft(key, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); cancel(); }
              else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); if (said.trim()) onSend(); }
            }}
          />
          {applyNote[key] && <div className="rt-note-applied">{applyNote[key]}</div>}
          <div className="rt-note-actions">
            <button type="button" className="rt-note-apply nopan nodrag" disabled={!said.trim()}
              title={t('Send to the session now (Enter; Shift+Enter for a new line)')} onClick={onSend}>{t('Send')}</button>
            <button type="button" className="rt-note-cancel nopan nodrag" title={t('Discard what you just wrote (Esc)')} onClick={cancel}>{t('Cancel')}</button>
          </div>
        </div>
      </div>
    );
  };
  /** 没改成 / 上次没做完的那一条旁边的「重试」（Word 实时改）。 */
  const retryBtn = (key: string, resend: () => void) => (wordLive && applyNote[key] ? (
    <button type="button" className="rt-hist-btn rv-live-retry nopan nodrag" title={t('Send this one to the session again')} onClick={resend}>{t('Retry')}</button>
  ) : null);
  /** 这一页刚改好的那几条（Word 实时改）—— 一会儿自己收起，也可以点掉。 */
  /* 对着原文、在页上有位置的那几条的「已改好」钉在页上（`pinsFor`），这里只列按页的、整份的 */
  const liveDoneRows = (page: number) => liveDone.filter((d) => d.page === page && !(d.key && quoteSpot(d.key))).map((d) => (
    <div key={d.id} className="rv-live-done" role="status">
      <span>{t('✓ Changed: {what}', { what: d.label })}</span>
      <button type="button" className="rt-hist-btn nopan nodrag" title={t('Dismiss')} onClick={() => setLiveDone((cur) => cur.filter((x) => x.id !== d.id))}>✕</button>
    </div>
  ));

  /**
   * 删掉这一页（标记）—— 一个和 💬 / ＋ 一样大的 ✕，摆在**每页底下那一行里、紧挨 ＋ 的右边**（`pageToolRow`）。
   * 原来是顶上一整排「✕ 删掉这一页」+ 讲稿栏页头里各一个 ——「为什么 ppt 的编辑界面上面还显示了所有页面的
   * 删除按钮？这个不需要了」。已标删除的页变成「↩ 保留」，开着框时也留着（那是唯一能撤回的入口）。
   */
  const dropPageBtn = (page: number) => {
    /* Word 实时改：✕ 点了就交给会话删，没有「标了删 / ↩ 保留」这一步 */
    const gone = !wordLive && !!dropped[page];
    const label = wordLive ? t('Delete page {page} (sent to the session right away)', { page }) : gone
      ? t("Keep page {page} (don't delete it)", { page })
      : t('Delete page {page} (slide and notes together, submitted together when you click "✓ Confirm")', { page });
    return (
      <button
        type="button"
        className={`rt-block-drop rv-drop-page${gone ? ' on' : ''} nopan nodrag`}
        title={label}
        aria-label={label}
        onClick={(e) => {
          e.stopPropagation();
          if (wordLive) { sendPageDrop(page); return; }
          setDropped((cur) => { const n = { ...cur }; if (gone) delete n[page]; else n[page] = true; return n; });
          if (!gone) bumpMark(`drop:${page}`);
        }}
      >{gone ? t('↩ Keep') : '✕'}</button>
    );
  };

  /** 版面那条通道：💬 + ＋ + 标记 + 正在写的那个框。页底下和大图里共用同一段。 */
  /** 去掉一条对着原文的标记（连同它的意见和没做成的原因）。 */
  const removeQuote = (k: string) => {
    setQuotes((cur) => { const n = { ...cur }; delete n[k]; return n; });
    /* 一定换一份草稿（✕ 那种本来没有草稿）—— 落盘那段看的是草稿 / 先后顺序 */
    setDraftLive((cur) => { const n = { ...cur }; delete n[k]; return n; });
    setMarkOrder((cur) => { if (!(k in cur)) return cur; const n = { ...cur }; delete n[k]; return n; });
    setApplyNote((cur) => { if (!(k in cur)) return cur; const n = { ...cur }; delete n[k]; return n; });
    if (quoteOpen === k) setQuoteOpen(null);
  };

  /**
   * 浮动工具条上点了一种 —— 把此刻选中的那段记成一条锚点（页号 + 原文 + 前后各约 40 字，`anchorFromRange`）。
   * ✕ 不用写字，当场就是一条标记；💬 / ＋ 在那一页底下开一个和页级 💬 / ＋ 一样的框。
   */
  /**
   * **✎ 直接改**（第 14 轮：「首先没有直接修改文字的选项」）—— 选中的那段字原地变成一个编辑框（预填原文），改完 Enter / 保存：
   * 不经模型，主进程按「原文 + 前后文」在 .docx 里精确替换（`docx:replace-text`，写前备份 + file-history；修订模式把它记成一处改动，
   * 删除线原文 + 新文字，可以逐处接受 / 撤销）。做不到（跨段落 / 单元格、出现多处分不出、找不到、不是 .docx）时框里写明原因，
   * 给「交给会话改」—— 走 💬 那条队列，指令写死为「把『原文』逐字替换成『新文字』，其他一律不动」，改完核对新文字确实在文档里。
   */
  const startDirectEdit = () => {
    const sel = quoteSel;
    if (!sel) return;
    const anchor = anchorFromRange(sel.text, sel.start, sel.end, sel.page);
    window.getSelection()?.removeAllRanges();
    setQuoteSel(null);
    if (!anchor) return;
    closeBoxes();
    setDirectEdit({ key: `dx:${newQuoteId()}`, anchor, text: quoteOneLine(anchor.quote) });
  };
  const saveDirectEdit = async () => {
    const d = directEdit;
    if (!d || d.busy || !sessionId) return;
    const next = d.text;
    /* 一个字没动：关掉就行 */
    if (next === quoteOneLine(d.anchor.quote)) { setDirectEdit(null); return; }
    setDirectEdit({ ...d, busy: true, why: undefined, fallback: false });
    let res: { ok: boolean; code?: string; error?: string } | undefined;
    try {
      res = await window.kiroApi.docxReplaceText?.(sessionId, path, { quote: d.anchor.quote, before: d.anchor.before, after: d.anchor.after }, next);
    } catch (err: any) { res = { ok: false, error: String(err?.message || err) }; }
    if (res?.ok) { setDirectEdit((cur) => (cur && cur.key === d.key ? null : cur)); return; }
    /* 备份没成、没权限写：交给会话也一样不该写 —— 不给那个按钮 */
    /* 保存时文件被别的改动改过（changed）：保留框里的字，再保存一次就行，不用交给会话 */
    const canHand = wordLive && res?.code !== 'backup' && res?.code !== 'refused' && res?.code !== 'changed';
    setDirectEdit((cur) => (cur && cur.key === d.key ? {
      ...cur, busy: false, fallback: canHand,
      why: t("Couldn't change it here: {why}", { why: res?.error || t('unknown reason') }),
    } : cur));
  };
  /** 交给会话改：变成一条 💬（同一套排队 / 实时改 / 状态标记），指令写死；改完核对新文字确实出现在文档里 */
  const handDirectEdit = () => {
    const d = directEdit;
    if (!d) return;
    const key = quoteKey('revise', newQuoteId());
    const mark: QuoteMark = { kind: 'revise', anchor: d.anchor };
    const want = d.text;
    const instruction = handInstruction(d.anchor.quote, want);
    setQuotes((cur) => ({ ...cur, [key]: mark }));
    /* 指令就是这条标记的草稿 —— 重试 / 恢复后再发还是这句、还是同一条核对（见 sendQuote） */
    setDraftLive((cur) => ({ ...cur, [key]: instruction }));
    setDirectEdit(null);
    sendQuote(key, mark, { text: instruction });
  };
  /** ✎ 的框：贴在选中的那段字正下方（放不下正上方），和 💬 / ＋ 的框同一套（`FloatBox`） */
  const directEditBox = (page: number) => {
    const d = directEdit;
    if (!d) return null;
    const cancel = () => setDirectEdit(null);
    return (
      <div className="rv-note-slot rv-live-slot rv-direct-edit">
        <div className="rv-box-target">{t('✎ Edit "{quote}" on page {page} directly (no model)', { quote: shortQuote(d.anchor.quote), page })}</div>
        <div className="rt-note-box" onClick={(e) => e.stopPropagation()}>
          <textarea
            className="rt-note rv-live-input nopan nodrag"
            rows={2}
            autoFocus
            value={d.text}
            disabled={!!d.busy}
            onChange={(e) => { const v = e.target.value; setDirectEdit((c) => (c && c.key === d.key ? { ...c, text: v, why: undefined, fallback: false } : c)); }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { e.preventDefault(); cancel(); }
              else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void saveDirectEdit(); }
            }}
          />
          {d.why && <div className="rt-note-applied">{d.why}</div>}
          <div className="rt-note-actions">
            {d.fallback && (
              <button type="button" className="rt-note-apply nopan nodrag"
                title={t('Have the session replace the original with your text word for word, changing nothing else')}
                onClick={handDirectEdit}>{t('Hand it to the session')}</button>
            )}
            <button type="button" className="rt-note-apply nopan nodrag" disabled={!!d.busy}
              title={t('Write it into the file now, no model (Enter)')}
              onClick={() => void saveDirectEdit()}>{d.busy ? t('Saving…') : t('Save')}</button>
            <button type="button" className="rt-note-cancel nopan nodrag" title={t('Discard what you just wrote (Esc)')} onClick={cancel}>{t('Cancel')}</button>
          </div>
        </div>
      </div>
    );
  };

  const startQuote = (kind: QuoteKind) => {
    const sel = quoteSel;
    if (!sel) return;
    const anchor = anchorFromRange(sel.text, sel.start, sel.end, sel.page);
    window.getSelection()?.removeAllRanges();
    setQuoteSel(null);
    if (!anchor) return;
    const key = quoteKey(kind, newQuoteId());
    setQuotes((cur) => ({ ...cur, [key]: { kind, anchor } }));
    /* Word 实时改：✕ 点了就发；💬 / ＋ 开框，写完按 Enter / 发送就发 */
    if (kind === 'drop') { if (wordLive) sendQuote(key, { kind, anchor }); else bumpMark(key); return; }
    closeBoxes();
    setQuoteOpen(key);
  };

  /** 这一条交出去了、在队列里，而且在页上找得到位置 —— 它的排队 / 正在改显示在高亮旁边的标记里，页底下不再列 */
  const pinnedJob = (j: Job) => { const k = j.persist?.key; return !!k && !!parseQuoteKey(k) && !!located[k]; };

  /**
   * 高亮末尾那个小状态标记（第 11 轮：「状态显示在页上那段批注高亮的旁边」）：排队 / 正在改 / 没改成 + 重试 / 还没发的意见。
   * 悬停或点一下展开小浮层：选中的原文、意见、这一条现在怎样、操作（重试 / 撤销 / 接着改）。
   */
  const quoteBadge = (k: string): QuoteBadgeSpec => {
    const m = quotes[k];
    const glyph = QUOTE_GLYPH[m.kind];
    const job = jobs.find((j) => j.persist?.key === k);
    const said = m.kind === 'drop' ? t('Delete this passage') : String((job ? job.persist?.text : draftLive[k]) || '').trim();
    const note = applyNote[k];
    const reopen = m.kind === 'drop' ? undefined : () => { closeBoxes(); setQuoteOpen(k); };
    let tone: QuoteBadgeSpec['tone'] = 'mark';
    let icon = glyph;
    let label = said;
    if (job) {
      tone = job.state === 'running' ? 'running' : 'queued';
      icon = job.state === 'running' ? '…' : '⏳';
      label = job.state === 'running' ? t('The session is changing this…') : t('Queued ({n} ahead)', { n: jobs.findIndex((x) => x.id === job.id) });
    } else if (note) {
      tone = 'fail';
      icon = '!';
      label = note;
    }
    const pop = (
      <div className="pv-quote-pop-body" onMouseDown={(e) => e.stopPropagation()}>
        <div className="pv-quote-pop-orig">{glyph}「{shortQuote(m.anchor.quote, 60)}」</div>
        {said && <div className="pv-quote-pop-said">{said}</div>}
        {(job || note) && <div className={`pv-quote-pop-state ${tone}`}>{label}</div>}
        <div className="pv-quote-pop-actions">
          {job ? (job.cancel && <button type="button" className="rt-hist-btn nopan nodrag" onClick={() => job.cancel!()}>{t('Cancel')}</button>) : (
            <>
              {wordLive && note && <button type="button" className="rt-hist-btn nopan nodrag" title={t('Send this one to the session again')} onClick={() => sendQuote(k)}>{t('Retry')}</button>}
              {reopen && <button type="button" className="rt-hist-btn nopan nodrag" title={t('Edit this mark')} onClick={reopen}>{t('Keep editing')}</button>}
              <button type="button" className="rt-hist-btn rt-hist-del nopan nodrag" title={t('Remove this mark')} onClick={() => removeQuote(k)}>{t('Undo this mark')}</button>
            </>
          )}
        </div>
      </div>
    );
    return { tone, icon, label, pop };
  };
  /** 开着的那条的框（💬 / ＋）—— Word 实时改是「发送 / 取消」的框，PDF 照旧是积累模式的那个。在页上时浮在选中的文字下面。 */
  const quoteBox = (k: string, page: number) => {
    const m = quotes[k];
    const short = shortQuote(m.anchor.quote);
    const header = m.kind === 'insert' ? t('+ Add after "{quote}" on page {page}', { quote: short, page }) : t('💬 Change "{quote}" on page {page}', { quote: short, page });
    const placeholder = m.kind === 'insert' ? t('What should be added after it?') : t('How should this text change?');
    return wordLive
      ? liveBox(k, header, placeholder, () => sendQuote(k), () => setQuoteOpen(null))
      : markBox(k, header, placeholder, QUOTE_GLYPH[m.kind], () => setQuoteOpen(null));
  };

  /**
   * 这一页上**找不到位置**的那几条对着原文的标记（原文已变、所在页已经没了、还没核对完）——它们没法挂在页上，
   * 只好在页底下（页没了的在最后一页底下）列出来：种类 +「原文」+ 意见，可以看、可以撤销。
   * 找得到位置的那几条都在页上：开着的框浮在选中的文字下面，别的是高亮末尾的状态标记（第 11 轮）。
   */
  const quoteRows = (page: number) => {
    if (!quotable) return null;
    /* 落在已经不存在的页上的（文档变短了）列到最后一页底下 —— 看得见、能撤销 */
    /* 已经交给会话、在队列里的那几条在这一页的队列行里显示（排队 / 正在改），这里不重复 */
    const queued = new Set(jobs.map((j) => j.persist?.key).filter(Boolean));
    const keys = Object.keys(quotes)
      .filter((k) => !queued.has(k) && !located[k] && quoteListPage(quotePage(k), pageCount || 0) === page)
      .sort((a, b) => (located[a]?.start ?? 0) - (located[b]?.start ?? 0));
    if (!keys.length) return null;
    return (
      <div className="rv-quote-list">
        {keys.map((k) => {
          const m = quotes[k];
          const glyph = QUOTE_GLYPH[m.kind];
          const short = shortQuote(m.anchor.quote);
          /* 开着的那条的框不在这里（在 pv-open-layer 上，第 21 轮）—— 页文字还在核对时也不挪过来 */
          if (quoteOpen === k) return null;
          if (!quoteAlive(m, draftLive[k])) return null;
          const status = quoteStatus(k);
          const stale = status === 'gone';
          const elsewhere = quotePage(k) !== page;
          const said = m.kind === 'drop' ? t('Delete this passage') : String(draftLive[k] || '').trim().replace(/\s+/g, ' ');
          const reopen = m.kind === 'drop' ? undefined : () => { closeBoxes(); setQuoteOpen(k); };
          return (
            <div key={k} className={`rt-brief-row rv-quote-row rv-quote-row-${m.kind}${stale ? ' stale' : ''}`}>
              <span className="rt-hist-one">
                <button
                  type="button"
                  className="rt-note-brief nopan nodrag"
                  title={reopen ? t('Keep editing this mark') : t('Original text: {quote}', { quote: m.anchor.quote })}
                  onClick={reopen}
                >
                  <span className="rt-note-brief-mark">{glyph}</span>
                  {elsewhere && <span className="rv-quote-was">{t('(was page {n})', { n: quotePage(k) })}</span>}
                  <span className="rv-quote-orig">「{short}」</span>
                  <span className="rt-note-brief-text">{said}</span>
                </button>
                {stale && (
                  <span className="rv-quote-stale" title={t('This text is no longer in the document (it was changed), so this mark will not be sent. Remove it, or select the text again.')}>
                    {t('Original text changed')}
                  </span>
                )}
                {status === 'pending' && (
                  <span className="rv-quote-pending" title={t('Checking this text against the current version of the document; it is sent only once found')}>
                    {t('Checking text…')}
                  </span>
                )}
                {!stale && retryBtn(k, () => sendQuote(k))}
                {reopen && <button type="button" className="rt-hist-btn nopan nodrag" title={t('Edit this mark')} onClick={reopen}>✎</button>}
                <button type="button" className="rt-hist-btn rt-hist-del nopan nodrag" title={t('Remove this mark')} onClick={() => removeQuote(k)}>✕</button>
              </span>
              {applyNote[k] && <div className="rt-note-applied">{applyNote[k]}</div>}
            </div>
          );
        })}
      </div>
    );
  };

  /**
   * 选中一段字时，选区旁边的**浮动小工具条**：💬 改这里、✕ 删掉这段、＋ 在这后面加。`position: fixed` 贴着选区
   * （下面放不下就放上面）；按下时 `preventDefault` —— 不然一按下选区就没了，点到的时候已经不知道选的是哪段。
   */
  /**
   * **正在写的那个选区框**（💬 / ＋ / ✎，第 21 轮：「修改过程中会打断正在写的 comment」）—— 不挂在页上，挂在 PdfView 滚动容器里那个
   * 不随页 / 修订视图重画的层上（`onOpenLayer` → portal → `OpenBoxLayer`）：前一条意见改完文档、预览重取 PDF、页文字先清空再取回、
   * 切到修订视图，这个框都是**同一个组件、同一个 DOM 节点** —— 焦点、光标、输入法组字、框内滚动、写好的字都在。
   * 位置：页文字取回后按原文 + 上下文重新找（`located` / `directHit`），找到了挪过去；还在核对时沿用上一次的位置；
   * 原文被改掉、找不到了：框留在原处照样能写，框顶一行「这段原文已被改动」+「对新内容重新选择」/「改成对这一页的意见」—— 不自动丢、不自动发。
   */
  const openSel = quoteOpen && quotes[quoteOpen]
    ? { id: `q:${quoteOpen}`, key: quoteOpen, anchor: quotes[quoteOpen].anchor, kind: quotes[quoteOpen].kind, hit: located[quoteOpen] ?? null, dx: false }
    : directEdit ? { id: directEdit.key, key: directEdit.key, anchor: directEdit.anchor, kind: 'revise' as QuoteKind, hit: directHit, dx: true } : null;
  /** 页文字取到了、按原文 + 上下文找不到 = 原文已被改动（还没取到 = 核对中，不算） */
  const openGone = !!openSel && !!pageTexts && !openSel.hit;
  /* 换了一个框 / 框关了：「重新选择」那一步跟着取消 */
  useEffect(() => { setReattach((cur) => (cur && cur !== openSel?.id ? null : cur)); }, [openSel?.id]);
  /* 「对新内容重新选择」之后选中的那一段：框里写好的字不动，挂到新选区上（框挪过去） */
  useEffect(() => {
    if (!reattach || !quoteSel) return;
    const anchor = anchorFromRange(quoteSel.text, quoteSel.start, quoteSel.end, quoteSel.page);
    window.getSelection()?.removeAllRanges();
    setQuoteSel(null);
    setReattach(null);
    if (!anchor) return;
    if (quoteOpen && reattach === `q:${quoteOpen}`) {
      const k = quoteOpen;
      setQuotes((cur) => (cur[k] ? { ...cur, [k]: { ...cur[k], anchor } } : cur));
      setApplyNote((cur) => { if (!(k in cur)) return cur; const n = { ...cur }; delete n[k]; return n; });
    } else if (directEdit && reattach === directEdit.key) {
      setDirectEdit((cur) => (cur ? { ...cur, anchor, why: undefined, fallback: false } : cur));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reattach, quoteSel]);
  /** 「改成对这一页的意见」：写好的字带上原来那段原文，并进这一页的 💬（页级）草稿，打开那个框；这条选区意见摘掉 */
  const openToPage = () => {
    const s = openSel;
    if (!s) return;
    const page = Math.max(1, Math.min(s.anchor.page, pageCount || s.anchor.page));
    const quote = shortQuote(s.anchor.quote, 60);
    const said = (s.dx ? directEdit?.text ?? '' : draftOf(s.key)).trim();
    const line = s.dx ? t('Change the original "{quote}" to "{text}"', { quote, text: said })
      : s.kind === 'insert' ? t('Add after the original "{quote}": {text}', { quote, text: said })
      : t('About the original "{quote}": {text}', { quote, text: said });
    const key = String(page);
    const prev = draftOf(key).trim();
    typeDraft(key, prev ? `${prev}\n${line}` : line);
    if (s.dx) setDirectEdit(null); else removeQuote(s.key);
    openBox('comment', page);
    /* 页级的框在页底下 —— 修订视图里没有，回到页面视图 */
    setPageViewSeq((n) => n + 1);
  };
  const openNotice = openSel && openGone ? (
    <div className="rv-box-gone" role="status">
      <span className="rv-box-gone-what">
        {reattach === openSel.id ? t('Select the passage in the document again; what you wrote moves there') : t('This original text has been changed')}
      </span>
      <span className="rv-box-gone-actions">
        {reattach === openSel.id ? (
          <button type="button" className="rt-hist-btn nopan nodrag" onClick={() => setReattach(null)}>{t('Cancel')}</button>
        ) : (
          <>
            <button type="button" className="rt-hist-btn nopan nodrag" title={t('Keep what you wrote and attach it to a passage you select in the new version')}
              onClick={() => setReattach(openSel.id)}>{t('Select again in the new text')}</button>
            <button type="button" className="rt-hist-btn nopan nodrag" title={t('Keep what you wrote and turn it into a comment on this page')}
              onClick={openToPage}>{t('Make it a comment on this page')}</button>
          </>
        )}
      </span>
    </div>
  ) : null;
  const openPage = openSel ? (openSel.hit?.page ?? openSel.anchor.page) : 0;
  const openBoxPortal = openLayerEl && openSel ? createPortal(
    <OpenBoxLayer
      key={openSel.id}
      target={openSel.hit && pageTexts ? { key: openSel.key, page: openSel.hit.page, start: openSel.hit.start, end: openSel.hit.end, quote: (pageTexts[openSel.hit.page - 1] || '').slice(openSel.hit.start, openSel.hit.end) } : null}
      page={openPage}
      notice={openNotice}
    >
      {openSel.dx ? directEditBox(openPage) : quoteBox(openSel.key, openPage)}
    </OpenBoxLayer>,
    openLayerEl,
  ) : null;
  /** 页底下 / 讲稿那一格里有框开着的那一页：文档变短、这一页没了也留着那一行（框不卸载） */
  const keepPage = openAt ?? insertAt ?? noteOpenAt ?? noteEdit?.page ?? 0;
  /** 有框开着（任何一种）：PdfView 不自动换视图（换视图会卸掉页底下 / 讲稿里的框） */
  const editingBox = openAt !== null || insertAt !== null || editAt !== null || noteOpenAt !== null || quoteOpen !== null || !!directEdit || !!noteEdit;

  /* 「对新内容重新选择」时选中的那段字是给开着的那个框的新位置 —— 不出工具条 */
  const quoteBar = quotable && quoteSel && !reattach ? (() => {
    const r = quoteSel.rect;
    /*
      和输入框同一套规则（`placeQuoteFloat`）：正好贴在选区下方，下方放不下就正好上方 —— 按**预览栏可见区**判断，不按窗口高度；
      左边对齐选区起点，超出预览栏右边就往左收。滚动时 PdfView 重新报一次选区，工具条跟着走。
    */
    const host = (rootRef.current?.querySelector('.rv-pdf-pages') || rootRef.current) as HTMLElement | null;
    const pr = host?.getBoundingClientRect();
    const view = pr ? { left: pr.left, right: pr.left + (host!.clientWidth || pr.width), top: pr.top, bottom: pr.top + (host!.clientHeight || pr.height) } : undefined;
    const barArea = { w: Math.max(view?.right ?? 0, r.right), h: Math.max(view?.bottom ?? 0, r.bottom) };
    /* 预览栏比一排按钮还窄：限宽、按钮折成几行（量出来的高度跟着变，再判上下） */
    const barMaxW = floatMaxWidth({ view, area: barArea, margin: 4 });
    const at = placeQuoteFloat({
      rects: [{ x: r.left, y: r.top, w: r.right - r.left, h: r.bottom - r.top }],
      box: { w: Math.min(quoteBarSize.w, barMaxW), h: quoteBarSize.h },
      area: barArea,
      view, gap: 6, margin: 4,
    });
    const style: React.CSSProperties = { top: at?.top ?? r.bottom + 6, left: at?.left ?? r.left, maxWidth: barMaxW, flexWrap: 'wrap' };
    return (
      <div className="rv-quote-bar" role="toolbar" style={style} onMouseDown={(e) => e.preventDefault()}>
        <button type="button" className="nopan nodrag"
          title={wordLive ? t('Comment on the selected text (sent to the session right away)') : t('Comment on the selected text (marked now, submitted together)')}
          onClick={() => startQuote('revise')}>{t('💬 Change this')}</button>
        <button type="button" className="nopan nodrag rv-quote-bar-drop"
          title={wordLive ? t('Delete the selected text (sent to the session right away)') : t('Mark the selected text for deletion (submitted together)')}
          onClick={() => startQuote('drop')}>{t('✕ Delete this')}</button>
        <button type="button" className="nopan nodrag rv-quote-bar-insert"
          title={wordLive ? t('Add something after the selected text (sent to the session right away)') : t('Add something after the selected text (marked now, submitted together)')}
          onClick={() => startQuote('insert')}>{t('+ Add after this')}</button>
        {/* ✎ 直接改：自己改字、当场写进文件（不经模型）；PDF / 别的格式的原文改不了 —— 置灰，说明为什么 */}
        <button type="button" className="nopan nodrag rv-quote-bar-edit" disabled={!directEditable}
          title={directEditable ? t('Edit the selected text yourself; it is written into the file right away (no model)')
            : /\.pdf$/i.test(path) ? t('The original text of a PDF cannot be edited here; comment on it instead')
            : t('Only Word .docx files can be edited directly; comment on it instead')}
          onClick={() => startDirectEdit()}>{t('✎ Edit directly')}</button>
      </div>
    );
  })() : null;


  const pageToolRow = (page: number) => {
    if (!on) return null;
    const busy = jobs.filter((j) => j.line === page && j.kind !== 'note' && j.kind !== 'whole' && !pinnedJob(j));
    /* 积累模式：这一页有活在跑时只显示它在跑；Word 实时改：照样能接着写下一条（排在后面，一条条改） */
    if (busy.length && !wordLive) return <>{busy.map(jobRow)}</>;
    const open = openAt === page;
    const adding = insertAt === page;
    /* 这一页有活在跑（含讲稿那条）时不给删 —— 和原来页头里那个同一个判定（Word 实时改也一样：正在改这一页时不删它） */
    const canDrop = !jobs.some((j) => j.line === page);
    return (
      <>
        {((!open && !adding) || (canDrop && dropped[page])) && (
          <div className="rv-page-tools">
            <div className="rv-review-tools">
              {!open && !adding && (
                <>
                  <CommentOpener onClick={() => openBox('comment', page)} active={!!draftOf(String(page)).trim()} title={t('Comment on the layout of page {page}', { page })} />
                  <button type="button" className={`rv-insert-btn${draftOf(`+${page}`).trim() ? ' has-note' : ''} nopan nodrag`}
                    title={t('Add a page after page {page}', { page })}
                    onClick={(e) => { e.stopPropagation(); openBox('insert', page); }}>＋</button>
                </>
              )}
              {canDrop && dropPageBtn(page)}
            </div>
          </div>
        )}
        {/* Word 实时改：这一页交出去的那几条（排队 / 正在改）、刚改好的 */}
        {wordLive && busy.map(jobRow)}
        {wordLive && liveDoneRows(page)}
        {!open && markChip(String(page), '💬', () => openBox('comment', page))}
        {retryBtn(String(page), () => sendPage(page))}
        {!adding && markChip(`+${page}`, '＋', () => openBox('insert', page))}
        {retryBtn(`+${page}`, () => sendPageInsert(page))}
        {/* Word 实时改：删这一页没成 / 上次没做完 —— 原因 + 重试 + 不删了 */}
        {wordLive && dropped[page] && (
          <div className="rt-brief-row rv-live-fail">
            <span className="rt-hist-one">
              <span className="rv-live-fail-what">{t('✕ Delete page {page}', { page })}</span>
              {retryBtn(`drop:${page}`, () => sendPageDrop(page))}
              <button type="button" className="rt-hist-btn rt-hist-del nopan nodrag" title={t('Remove this mark')}
                onClick={() => {
                  setDropped((cur) => { const n = { ...cur }; delete n[page]; return n; });
                  setApplyNote((cur) => { const n = { ...cur }; delete n[`drop:${page}`]; return n; });
                }}>✕</button>
            </span>
            {applyNote[`drop:${page}`] && <div className="rt-note-applied">{applyNote[`drop:${page}`]}</div>}
          </div>
        )}
        {quoteRows(page)}
        {submitHerePage(page, false) && submitRow}
        {open && (wordLive ? liveBox(String(page), t('💬 Change page {page}', { page }), t('How should this page change? (sent to the session to do)'), () => sendPage(page), () => setOpenAt(null))
          : markBox(String(page), t('💬 Revise the layout of page {page}', { page }), live ? t('How should the text / boxes on this page change?') : t('How should this page change? (sent to the session to do)'), '💬', () => setOpenAt(null)))}
        {adding && (wordLive ? liveBox(`+${page}`, t('+ Add after page {page}', { page }), t('What should be added?'), () => sendPageInsert(page), () => setInsertAt(null))
          : markBox(`+${page}`, t('+ Add a page after page {page}', { page }), t('What should this page cover?'), '＋', () => setInsertAt(null)))}
      </>
    );
  };

  /**
   * 讲稿 **✎ 直接改** 的保存 ——「点了以后讲稿原地变成一个可编辑的文本框……保存直接把这页讲稿写回 .pptx」。
   * 不经过会话 / 模型：走讲稿意见写回用的同一条 `deck:write-note`（主进程写前备份、按 `expect` 核对这一页
   * 没被别的改动动过）。写完拿**重抽出来的**讲稿核对写进去的就是框里那份；没写成 / 对不上就留着框和你写的字、写明原因。
   * 这一页还没提交的讲稿意见（`note:页` 草稿）不动 —— 直接改和 💬 是两件事。
   */
  const saveNoteEdit = async () => {
    const cur = noteEdit;
    if (!cur || cur.busy || !sessionId) return;
    const { page, text } = cur;
    const fail = (why: string) => setNoteEdit((e) => (e && e.page === page ? { ...e, busy: false, why } : e));
    setNoteEdit({ ...cur, busy: true, why: '' });
    /* 讲稿读到过才拿它核对 —— 没读到时只是个空串，拿它比会把每次都判成冲突（和 `queueNote` 同一个口径） */
    const expectNote = Array.isArray(notes) ? cur.base : undefined;
    let wrote: any;
    try {
      wrote = await window.kiroApi.deckWriteNote?.(sessionId, path, page, text, expectNote);
    } catch (err: any) {
      wrote = { ok: false, error: String(err?.message || err) };
    }
    if (!wrote?.ok) {
      fail(t('Couldn\'t write this page\'s notes: {err}', { err: wrote?.error || t('unknown reason') }));
      return;
    }
    if (Array.isArray(wrote.notes)) livePane().setNotes(wrote.notes);
    if (!Array.isArray(wrote.notes) || noteChanged(wrote.notes, page, text)) {
      fail(t('The notes read back from the file don\'t match what you typed. Your text is still here; check the file and save again.'));
      return;
    }
    setNoteEdit((e) => (e && e.page === page ? null : e));
  };

  /** ✎ 打开时讲稿原地换成这个框（限高可滚，见 CSS）；下面「保存」「取消」，Esc 取消，⌘/Ctrl+Enter 保存。 */
  const noteEditor = (page: number) => {
    if (!noteEdit || noteEdit.page !== page) return null;
    const cancel = () => setNoteEdit(null);
    return (
      <div className="rv-note-edit" onClick={(e) => e.stopPropagation()}>
        <textarea
          className="rt-note rv-note-edit-input nopan nodrag"
          autoFocus
          rows={Math.min(14, Math.max(4, noteEdit.text.split('\n').length + 1))}
          value={noteEdit.text}
          disabled={!!noteEdit.busy}
          placeholder={t('Speaker notes for page {page}', { page })}
          onChange={(e) => { const v = e.target.value; setNoteEdit((c) => (c && c.page === page ? { ...c, text: v, why: '' } : c)); }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Escape') { e.preventDefault(); cancel(); }
            else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void saveNoteEdit(); }
          }}
        />
        {noteEdit.why && <div className="rt-note-applied">{noteEdit.why}</div>}
        <div className="rt-note-actions">
          <button type="button" className="rt-note-cancel nopan nodrag" disabled={!!noteEdit.busy} onClick={cancel}>{t('Cancel')}</button>
          <button type="button" className="rt-note-apply nopan nodrag" disabled={!!noteEdit.busy}
            title={t('Write these notes into the file now (backed up first; no model)')}
            onClick={() => void saveNoteEdit()}>{noteEdit.busy ? t('Saving…') : t('Save')}</button>
        </div>
      </div>
    );
  };

  /** 讲稿那条通道在格子**顶上、按钮那行下面**的东西：在跑的那条、收起的 🗒 标记、提交那一行、开着的意见框。 */
  const noteBoxes = (page: number) => {
    if (!on) return null;
    const busy = jobs.filter((j) => j.line === page && j.kind === 'note');
    if (busy.length) return <>{busy.map(jobRow)}</>;
    const key = `note:${page}`;
    const open = noteOpenAt === page;
    return (
      <>
        {!open && markChip(key, '🗒', () => { closeBoxes(); setNoteOpenAt(page); })}
        {submitHerePage(page, true) && submitRow}
        {open && markBox(key, t('🗒 Revise the speaker notes of page {page}', { page }), t('This changes the notes, not the text on the slide'), '🗒', () => setNoteOpenAt(null))}
      </>
    );
  };

  /**
   * **讲稿**那条通道的入口：💬 + ✎，在讲稿格子顶上那一行、靠右 —— 和版面那套是两套，不共用：共用的话就得判断
   * "这条意见是说版面还是说讲稿"，而那个判断没有依据 —— 你写的时候知道，代码不知道。两个入口 = 你在点的时候就把这件事说清了。
   * ✎ 只在这份文件能当场改时给（主进程 `canEditDeck` → `editable`：本机 .pptx）；.pdf / 只能看的 deck 不给。
   */
  const noteToolRow = (page: number) => {
    if (!on) return null;
    /* 这一页的讲稿正在交给会话改：两个入口都先收起（排队那一行在下面 `noteBoxes` 里） */
    if (jobs.some((j) => j.line === page && j.kind === 'note')) return null;
    const key = `note:${page}`;
    const open = noteOpenAt === page;
    return (
      <div className="rv-review-tools rv-note-tools">
        {!open && (
          <CommentOpener onClick={() => { closeBoxes(); setNoteOpenAt(page); }} active={!!draftOf(key).trim()} title={t('Comment on this page\'s speaker notes')} />
        )}
        {editable && !noteEdit && (
          <button
            type="button"
            className="rv-edit-btn rv-note-edit-btn nopan nodrag"
            title={t('Edit the speaker notes of page {page} directly (no model; written to the file when you click Save)', { page })}
            onClick={(e) => { e.stopPropagation(); { const base = notes?.[page - 1] || ''; setNoteEdit({ page, text: base, base }); } }}
          >✎</button>
        )}
      </div>
    );
  };

  /**
   * 讲稿那一格（右边那一栏）。顶上一行：「第 N 页」+ 靠右的 💬 / ✎（`noteToolRow`）；
   * 下面先是意见框 / 标记（`noteBoxes`），再是讲稿正文（限高、在格子里自己滚）或者 ✎ 的编辑框。
   *
   * 「讲稿的 💬 移到讲稿格子右上角」（2026-12-09）—— 推翻了之前「不要让 comment 按钮在 note 框内」：
   * 那时入口压在格子最底下，讲稿一长，要滚很久才点得到。
   */
  const noteCell = (page: number) => {
    const note = notes?.[page - 1] || '';
    return (
      <div className={`rv-review-pagecell${dropped[page] ? ' dropped' : ''}`}>
        <div className="rv-page-head">
          <span className="rv-review-anchor">{t('Page {n}', { n: page })}</span>
          {noteToolRow(page)}
        </div>
        {noteBoxes(page)}
        {noteEdit?.page === page
          ? noteEditor(page)
          : note
            ? <div className="rv-review-note">{note}</div>
            : <div className="rv-review-note empty">{t('(No notes on this page)')}</div>}
      </div>
    );
  };

  /** 发给会话之后那一句确认 / 备份没成的警告。 */
  const statusLine = (justSent || backupWarn || writeWarn || handingOff) ? (
    <div className="rv-review-status">
      {handingOff && <p className="rv-review-sent">{t('Backing up this file before sending it to the session…')}</p>}
      {justSent && <p className="rv-review-sent">{t('Sent to this file\'s session. Check that session to see how it edits the file.')}</p>}
      {writeWarn && <p className="rv-review-warn">{t('Couldn\'t read this file, so nothing was submitted ({why}). Your marks are all still here; click "✓ Confirm" again once it\'s reachable.', { why: writeWarn })}</p>}
      {backupWarn && <p className="rv-review-warn">{t('Couldn\'t back up this file ({why}), so nothing was sent to the session. Your marks are still here; submit again once the backup works.', { why: backupWarn })}</p>}
    </div>
  ) : null;
  /**
   * 最下面：**对整篇的意见 + 提交** ——「最下面应该有一个额外的 comment 和提交按钮框是针对整篇文章提出修改建议的」。
   * 这里的「提交」和各个框里的「✓ 确认」是同一个动作：提交全部标记（整篇这一框也是一条标记）。
   */
  const wholeJobs = jobs.filter((j) => j.kind === 'whole');
  const summary = [
    marks.edit.length ? t('{n} direct edits', { n: marks.edit.length }) : '',
    marks.revise.length ? t('{n} revisions', { n: marks.revise.length }) : '',
    marks.note.length ? t('{n} notes edits', { n: marks.note.length }) : '',
    marks.insert.length ? t('{n} additions', { n: marks.insert.length }) : '',
    marks.drops.length ? t('{n} deletions', { n: marks.drops.length }) : '',
    marks.quoted.send.length ? t('{n} marks on the text', { n: marks.quoted.send.length }) : '',
    marks.whole ? t('whole-document comment') : '',
  ].filter(Boolean).join(t(', '));
  const wholeBox = (
    <div className="rv-review-whole">
      <div className="rv-box-target">{isDeck ? t('Comments on the whole deck') : t('Comments on the whole document')}</div>
      <textarea
        className="rt-note rv-review-whole-input"
        rows={2}
        value={wholeDraft}
        onChange={(e) => setWholeDraft(e.target.value)}
        onKeyDown={(e) => {
          /* Word 实时改：Enter 就发这一条（Shift+Enter 换行）；积累模式：⌘/Ctrl+Enter 提交全部 */
          if (wordLive) { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sendWhole(); } return; }
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitAll(); }
        }}
        placeholder={t('Things that don\'t belong to one passage: overall framing, structure, tone, what\'s missing')}
      />
      {applyNote.whole && <div className="rt-note-applied">{applyNote.whole}</div>}
      {wholeJobs.map(jobRow)}
      {wordLive && liveDoneRows(0)}
      <div className="rt-note-actions rv-review-whole-actions">
        {/* Word 实时改：没有「已标记 N 处」—— 每条都是当场发的 */}
        {!wordLive && <span className="rv-review-count">{markCount ? t('Marked: {summary}', { summary }) : t('No marks yet')}</span>}
        {wordLive ? (
          <button
            type="button"
            className="rt-note-apply nopan nodrag"
            disabled={!wholeDraft.trim()}
            title={t('Send to the session now (Enter; Shift+Enter for a new line)')}
            onClick={() => sendWhole()}
          >{t('Send')}</button>
        ) : (
          <button
            type="button"
            className="rt-note-apply nopan nodrag"
            disabled={markCount === 0}
            title={confirmTitle}
            onClick={() => submitAll()}
          >{markCount > 1 ? t('Submit ({n})', { n: markCount }) : t('Submit')}</button>
        )}
      </div>
    </div>
  );
  /**
   * **提交按钮在最新改的那一段下面** ——「comment 和删除的提交按钮还是在最新修改那一段落的下方就行，
   * 不要在底部单独设置按钮」。只标了删除的时候一个框都没开，所以不能只靠框里那个「✓ 确认」。
   *
   * "最新"按 `markOrder`：还在的那些标记里最后被动的那一条。它在哪一段（标题就是整节末尾）/ 哪一页，
   * 这一行就摆在哪儿；有框开着时不摆 —— 那个框里的「✓ 确认」就是它。
   */
  const latestMark = (() => {
    let best: { key: string; seq: number } | null = null;
    for (const [k, seq] of Object.entries(markOrder)) {
      const alive = parseQuoteKey(k) ? quoteAlive(quotes[k], draftLive[k])
        : k.startsWith('drop:') ? !!dropped[Number(k.slice(5))] : !!String(draftLive[k] || '').trim();
      if (alive && (!best || seq > best.seq)) best = { key: k, seq };
    }
    if (!best) return null;
    /* 对着原文的那条：提交那一行摆在它那一页底下 */
    if (parseQuoteKey(best.key)) return { line: quotePage(best.key), note: false };
    const m = /^(\+|=|drop:|note:)?(\d+)$/.exec(best.key);
    return m ? { line: Number(m[2]), note: m[1] === 'note:' } : null;
  })();
  const anyBoxOpen = openAt !== null || insertAt !== null || editAt !== null || noteOpenAt !== null || quoteOpen !== null;
  const submitRow = (
    <div className="rv-mark-submit">
      <span className="rv-review-count">{t('Marked: {summary}', { summary })}</span>
      <button type="button" className="rt-note-apply nopan nodrag" title={confirmTitle} onClick={() => submitAll()}>
        {confirmLabel}
      </button>
    </div>
  );
  /** 这一段（文本：它那一节的末行）下面要不要摆提交那一行。 */
  const submitHereText = (line: number) => {
    if (!latestMark || anyBoxOpen || markCount === 0) return false;
    return hostOf(latestMark.line) === line;
  };
  /** deck：这一页的版面那一行 / 讲稿那一行下面要不要摆。 */
  /* Word 实时改没有「提交」：每条都是当场发的 */
  const submitHerePage = (page: number, note: boolean) =>
    !wordLive && !!latestMark && !anyBoxOpen && markCount > 0 && latestMark.line === page && latestMark.note === note;
  /** 没有主人会话：明说只能看（入口都不给，见 `on`）。 */
  const ownerless = !sessionId && (isDeck || commenting)
    ? <p className="rv-review-hint">{t('This tab doesn\'t belong to a session (it wasn\'t opened from one), so it\'s read-only. Open the file link from a session to edit it passage by passage.')}</p>
    : null;

  /*
    ── deck 的早返回：**必须在所有 hook 之后**（转换失败那支不走后面的 hook 会让 React 报 hooks 数量不一致） ──
    整页的错误界面只在**还没有能显示的东西**时出（第一次打开就转不出来）。已经有一版在显示时重载失败（第 21 轮）：
    照旧显示上一版、开着的框都不动（整页换成错误界面会把正在写的框卸掉），失败原因在最下面一行说（`rv-reload-why`），下次重载成功就消失。
  */
  const why = bytes ? null : loadWhy;
  if (isDeck && why) {
    return (
      <div className="rv-review rv-review-blocked" ref={rootRef}>
        {/* 转不出来时也不给"用系统应用打开"按钮 —— 顶栏那个 `↗ 打开文件` 就在正上方 */}
        <p className="rv-review-why">{why}</p>
        {install && (
          <div className="rv-review-install">
            <code>{install}</code>
            <button
              type="button"
              className="text-btn"
              onClick={() => {
                void navigator.clipboard?.writeText(install).then(() => {
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                }).catch(() => {});
              }}
            >{copied ? t('Copied') : t('Copy command')}</button>
          </div>
        )}
      </div>
    );
  }
  if (isDeck && !bytes) {
    return (
      <div className="rv-review rv-review-loading" ref={rootRef}>
        {/\.pdf$/i.test(path) ? t('Reading PDF…') : t('Converting to PDF… (slower the first time, cached after that)')}
      </div>
    );
  }

  if (isDeck) {
    return (
      <div className="rv-review" ref={rootRef}>
        {ownerless}
        {/* 讲稿为什么没有 —— 多半是没装 python-pptx。预览和逐页意见不受影响 */}
        {notesWhy && <p className="rv-review-hint">{notesWhy}</p>}
        <div className="rv-review-pdf">
          <PdfView
            bytes={bytes!}
            onPages={setPageCount}
            revision={revisionApi}
            editing={editingBox}
            keepPage={keepPage}
            pageViewSeq={pageViewSeq}
            /* **版面那条通道的入口在页底下** ——「ppt comment 的在 ppt 下面，note comment 的在 note 下面」 */
            belowFor={(page) => pageToolRow(page)}
            sideFor={showNotes ? (page) => noteCell(page) : undefined}
            /* Word / PDF：能选字，选中一段出工具条；对着原文的标记画在页上（💬 黄、✕ 红删除线、＋ 绿插入符） */
            quoteLayer={quotable ? {
              marksFor: (page) => [...(directEdit && directHit && directHit.page === page ? [{
                /* ✎ 直接改：那段字照样高亮；框在 pv-open-layer 上（`openBoxPortal`），贴在它正下方（正上方） */
                key: directEdit.key, kind: 'revise' as const, start: directHit.start, end: directHit.end, active: true,
              }] : []), ...Object.keys(quotes).flatMap((k) => {
                const hit = located[k];
                if (!hit || hit.page !== page || !(quoteAlive(quotes[k], draftLive[k]) || quoteOpen === k || jobs.some((j) => j.persist?.key === k))) return [];
                return [{
                  key: k, kind: quotes[k].kind, start: hit.start, end: hit.end, active: quoteOpen === k,
                  /* 开着的那条：框在 pv-open-layer 上（`openBoxPortal`）；别的：高亮末尾的状态标记 */
                  badge: quoteOpen === k ? undefined : quoteBadge(k),
                }];
              })],
              /* 改好了的那几条（Word 实时改）：原文多半已经变了，「✓ 已改好」钉在它最后在页上的位置，一会儿自己收起 */
              pinsFor: (page) => liveDone.flatMap((d) => {
                const spot = d.key ? quoteSpot(d.key) : undefined;
                if (!spot || spot.page !== page) return [];
                const what = t('✓ Changed: {what}', { what: d.label });
                return [{
                  key: d.id, x: spot.x, y: spot.y,
                  badge: {
                    tone: 'done' as const, icon: '✓', label: what,
                    pop: (
                      <div className="pv-quote-pop-body">
                        <div className="pv-quote-pop-state done">{what}</div>
                        <div className="pv-quote-pop-actions">
                          <button type="button" className="rt-hist-btn nopan nodrag" onClick={() => setLiveDone((cur) => cur.filter((x) => x.id !== d.id))}>{t('Dismiss')}</button>
                        </div>
                      </div>
                    ),
                  },
                }];
              }),
              onSelect: setQuoteSel,
              onTexts: (texts, src) => { if (src === bytesRef.current) setPageTexts(texts); },
              onOpenLayer: setOpenLayerEl,
            } : undefined}
            /* **在图上**留个痕迹 —— 有标记的页在图上角挂一个标记，点它直接展开那条 */
            overlayFor={(page) => {
              const said = draftOf(String(page)).trim();
              const saidNote = draftOf(`note:${page}`).trim();
              const adding = draftOf(`+${page}`).trim();
              const gone = !!dropped[page];
              if (!said && !saidNote && !adding && !gone) return null;
              return (
                <div className="rv-pdf-mark" onClick={(e) => e.stopPropagation()}>
                  {gone && <span className="rv-pdf-mark-drop" title={t('Page {page} is marked for deletion', { page })}>{t('✕ Marked for deletion')}</span>}
                  {said && (
                    <button type="button" className="rv-pdf-mark-note nopan nodrag"
                      title={t('Layout comment on page {page}: {text}\n(click to edit)', { page, text: said })}
                      onClick={() => openBox('comment', page)}>{t('💬 Layout')}</button>
                  )}
                  {saidNote && (
                    <button type="button" className="rv-pdf-mark-note note nopan nodrag"
                      title={t('Speaker-notes comment on page {page}: {text}\n(click to edit)', { page, text: saidNote })}
                      onClick={() => { closeBoxes(); setNoteOpenAt(page); }}>{t('🗒 Notes')}</button>
                  )}
                  {adding && (
                    <button type="button" className="rv-pdf-mark-note nopan nodrag"
                      title={t('New page to add after page {page}: {text}\n(click to edit)', { page, text: adding })}
                      onClick={() => openBox('insert', page)}>{t('+ Add page')}</button>
                  )}
                </div>
              );
            }}
          />
        </div>
        {quoteBar}
        {openBoxPortal}
        {on && wholeBox}
        {/* 重载失败（已经有一版在显示）：放在最下面 —— 放在预览上方会把整页往下推，正在写的框跟着挪 */}
        {loadWhy && <p className="rv-review-warn rv-reload-why" role="status">{t('Couldn\'t load the latest version ({why}); still showing the previous one. It reloads again when the file changes.', { why: loadWhy })}</p>}
        {statusLine}
      </div>
    );
  }


  return (
    <div className="rv-review" ref={rootRef}>
      {ownerless}
      {(changeLayer || ((n: React.ReactNode) => n))(<ol className="rv-review-blocks" ref={listRef}>
        {groups.map((g) => {
          /*
            ✎ 那一块（标题连整节）：开着框时框顶替它，改过（还没提交）时显示**改过的那份** —— 盖住的那几行不再单独显示。
          */
          const editHost = (() => {
            if (!on) return null;
            if (editAt !== null && covers(editAt, g.anchor)) return editAt;
            for (const [l] of marks.edit) if (covers(l, g.anchor)) return l;
            return null;
          })();
          if (editHost !== null && editHost !== g.anchor) return null;
          const editingHere = editHost === g.anchor && editAt === g.anchor;
          const editedHere = editHost === g.anchor && !editingHere;
          const owner = coveredBy.get(g.anchor);
          /*
            预览：hover 那个"带整段"的锚点时整段亮 —— ✕ 删的、💬 改的、＋ 接在后面的都是那一整段。
            **框开着时一定亮，单独一行也亮** —— 鼠标一进框里 hover 就没了，而你得一直看得见自己评的是哪一段
            （实测：评的是上面那段，结果以为动了下面那段）。
          */
          const target = openAt ?? insertAt ?? editAt;
          const targeted = target !== null && covers(target, g.anchor);
          const previewing = target === null && covers(hoverAt, g.anchor)
            && (hoverAt === g.anchor || (spans[hoverAt!]?.length || 0) > 1);
          const ownsSection = (spans[g.anchor]?.length || 0) > 1;
          const goneBy = droppedBy(g.anchor);
          const locked = lockedLines.has(g.anchor);
          const aiHere = (aiLayout.rowAt.get(g.anchor) || []).map((i) => aiMarks[i]).filter(Boolean);
          return (
            <li
              key={g.anchor}
              /* 这一块覆盖源文件第几行到第几行 —— 右侧预览标「这次改了哪里」按它定位（只读，见 changeLayer） */
              data-sl={g.anchor}
              data-el={g.span.length ? Math.max(g.anchor, ...g.span) : g.anchor}
              onMouseEnter={() => setHoverAt(g.anchor)}
              onMouseLeave={() => setHoverAt((cur) => (cur === g.anchor ? null : cur))}
              className={'rv-review-block'
                + `${goneBy !== null ? ' dropped' : ''}${goneBy !== null && goneBy !== g.anchor ? ' section-dropped' : ''}`
                + `${on && targeted ? ' section-preview targeted' : ''}`
                + `${on && previewing && (ownsSection || owner !== undefined) ? ' section-preview' : ''}`
                + `${ownsSection ? ' section-head' : ''}`
                + `${locked ? ' locked' : ''}`
                + `${aiLayout.lit.has(g.anchor) ? ' ai-changed' : ''}`
                + `${aiHere.length ? ' ai-host' : ''}`}
              /* 右边那一栏：第一行 ✎ ✕ ＋ 💬，下面每处 AI 改动一行 —— 这一段至少撑到放得下它们，不压到下一段 */
              style={aiHere.length ? { minHeight: `calc(${aiHere.length + 1} * var(--rv-tool-row))` } : undefined}
            >
              {/*
                **comment 模式左边显示行号** ——「我希望 md 的 comment 模式左侧能显示行号」（早先「不要显示什么段落号」
                说的是纯读的时候；纯读不走这里）。号就是文件里的行号，和框顶上、排队那一行、会话里说的「第 N 行」
                是同一个数；代码围栏那一组写起止。
                Markdown 逐行渲染时**先摘掉缩进**（`mdLine`）：单独看一行，`    - 三级` 会被 CommonMark 当成
                代码块。缩进用 padding 还原。围栏组不摘：它本来就该是代码。
              */}
              {on && (
                <span className="rv-line-no" aria-hidden="true">
                  {/* 代码块写起始行就够了（起止在框顶上写着）—— 写成「10–13」在这一栏里放不下 */}
                  {g.anchor}
                </span>
              )}
              {editingHere ? editBox(g.anchor) : editedHere ? (
                <div className={markdown ? 'rv-review-md rv-edited' : 'rv-review-text rv-edited'}>
                  {markdown ? <MarkdownView content={draftOf(`=${g.anchor}`)} /> : <pre className="rv-review-text">{draftOf(`=${g.anchor}`)}</pre>}
                </div>
              ) : markdown
                ? (() => {
                  const { md, indent } = g.fenced ? { md: g.text, indent: 0 } : mdLine(g.text);
                  return (
                    <div className="rv-review-md" style={indent ? { paddingLeft: indent * 4 } : undefined}>
                      <MdBlock md={md} />
                    </div>
                  );
                })()
                : <pre className="rv-review-text">{g.text}</pre>}
              {/* 在一个标了删的整节里的那几行不给按钮 —— 它们跟着整节走，单独处置会和那条打架 */}
              {on && !locked && (goneBy === null || goneBy === g.anchor)
                && tools({ kind: 'line', index: g.anchor, text: g.text, ...(g.fenced ? { fenced: true as const } : null) })}
              {/* 收起的标记摆在那一段下面：点它接着改，✕ 去掉；没做成的原因也在这里 */}
              {on && !locked && openAt !== g.anchor && markChip(String(g.anchor), '💬', () => openBox('comment', g.anchor))}
              {on && !locked && insertAt !== g.anchor && markChip(`+${g.anchor}`, '＋', () => openBox('insert', g.anchor))}
              {/* 直接改过的那一块：只在真的改了（和原文不一样）时挂一行 */}
              {on && !locked && editedHere && (
                <div className="rt-brief-row rv-edited-row">
                  <span className="rt-hist-one">
                    <span className="rv-edited-tag">{t('✎ Edited directly (not submitted)')}</span>
                    <button type="button" className="rt-hist-btn nopan nodrag" title={t('Keep editing')} onClick={() => openBox('edit', g.anchor)}>✎</button>
                    <button type="button" className="rt-hist-btn rt-hist-del nopan nodrag" title={t('Undo this direct edit and restore the original')}
                      onClick={() => clearDraft(`=${g.anchor}`)}>✕</button>
                  </span>
                  {applyNote[`=${g.anchor}`] && <div className="rt-note-applied">{applyNote[`=${g.anchor}`]}</div>}
                </div>
              )}
              {on && applyNote[`drop:${g.anchor}`] && <div className="rt-note-applied">{applyNote[`drop:${g.anchor}`]}</div>}
              {/*
                AI 刚改过的那一处：「AI 刚改过」+ 撤销 摆在**右边那一栏、✎ ✕ ＋ 💬 正下面那一行**，靠右对齐 ——
                不另起一行占正文下面的位置。这一段的 min-height 把两行都包住（见上面 li 的 style），不会压到下一段。
                撤销没成的原因（一句话，放不进那一栏）还是跟在正文下面。
              */}
              {aiHere.length > 0 && (
                <div className="rv-ai-side">
                  {aiHere.map((m) => (
                    <span key={`ai:${m.id}`} className="rv-ai-one">
                      <span className="rv-ai-tag" title={m.original ? t('It used to be:\n{text}', { text: m.original }) : t('This passage wasn\'t here before')}>
                        {m.to < m.from ? t('AI deleted a passage') : t('AI just changed this')}
                      </span>
                      {sessionId && !locked && (
                        <button type="button" className="rt-hist-btn rv-ai-undo nopan nodrag"
                          title={t('Restore just this passage to its original text (backed up before writing)')}
                          onClick={() => { void undoAi(m.id); }}>{t('Undo')}</button>
                      )}
                    </span>
                  ))}
                </div>
              )}
              {/* 这次整节改写删掉了字段 —— 醒目地说出来，撤销就在右边那一栏 */}
              {aiHere.map((m) => (m.warn ? <div key={`ai-warn:${m.id}`} className="rt-note-applied rv-ai-warn">{m.warn}</div> : null))}
              {aiHere.map((m) => ((m.note || applyNote[`ai:${m.id}`])
                ? <div key={`ai-note:${m.id}`} className="rt-note-applied">{m.note || applyNote[`ai:${m.id}`]}</div>
                : null))}
              {/* 提交那一行在**最新标的那一段**下面（见 `latestMark`） */}
              {on && !locked && submitHereText(g.anchor) && submitRow}
              {/* 排着的改动挂在那一节末尾 —— 见 `statusAt` */}
              {(statusAt.get(g.anchor) || []).map(jobRow)}
              {on && !locked && boxFor(g.anchor)}
            </li>
          );
        })}
      </ol>)}
      {on && wholeBox}
      {statusLine}
    </div>
  );
};
