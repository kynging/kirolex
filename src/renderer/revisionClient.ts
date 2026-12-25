/**
 * **预览栏修订模式：渲染端的状态**（算法在 `revisionModel.ts`，落盘在主进程 `revisionStore.ts`）。
 *
 * 改动状态**不放组件 state**：每份（会话, 文件）的记录从盘上读（`revisionGet`），这里只留一份模块级的缓存；
 * PdfView / 文本预览重新挂载、切会话再切回、重启 KiroLex 都按盘上那份重新算出同一份改动列表。
 * 这里还管：每处新改动的来源（KiroLex 写的 → 打开这份文件的会话 + 当时正在跑的那条批注；外部修改 → 外部）、
 * 显示模式 / 批注框 / 图例这些偏好（ui-state）、「🕘 历史 → 与当前比较」的临时基准、标签旁小圆点的计数。
 */
import { useSyncExternalStore } from 'react';
import { uiGet, uiSet } from './uiStore';
import { liveReviewItems } from './reviewQueue';
import {
  attributeChanges, attributePages, isPageLevelId, rebaseStored, acceptChanges, diffRevisions, finalizeBase, hashStr, normalizeDisplay,
  type RevBase, type RevDisplay, type RevBalloon, type RevItem, type RevSource, type StoredChange,
} from './revisionModel';

/** 和主进程 `revisionStore.ts` 的 `RevisionRecord` 同形 */
export interface RevisionRecord {
  v: 1;
  path: string;
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  base: RevBase | null;
  baseWhy?: string;
  pristine?: RevBase | null;
  prints?: string[];
  opaque?: number[];
  stored: StoredChange[];
  seq: number;
  curSig?: string;
  snapshot?: { id: string; hash: string; pinned: boolean; missing?: string };
}

const keyOf = (sid: string | null | undefined, path: string) => `${sid || ''}\n${path}`;
const cache = new Map<string, RevisionRecord | null>();
const listeners = new Set<() => void>();
let version = 0;
const emit = () => { version += 1; for (const l of [...listeners]) l(); };
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/* ── 来源：这份文件最近一次变化是谁 ─────────────────────────── */

const lastWrite = new Map<string, { origin: 'kirolex' | 'external'; at: number; commentId?: string; commentLabel?: string; commentSession?: string }>();
let listening = false;
const normPath = (p: string) => String(p || '').replace(/\\/g, '/').toLowerCase();
function listenWrites(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  window.kiroApi?.onWorkspaceFileChanged?.((ev) => {
    if (ev.exists === false) return;
    /* 这一刻正在跑的那条批注（Word 实时改 / 侧栏改写）—— 它就是这次写入的起因 */
    const running = liveReviewItems(ev.path).find((x) => x.state === 'running');
    lastWrite.set(normPath(ev.path), {
      origin: ev.origin === 'external' ? 'external' : 'kirolex', at: Date.now(),
      ...(running ? { commentId: running.persist?.ticket || running.id, commentLabel: running.label, commentSession: running.sessionId } : {}),
    });
  });
}

/**
 * 这次新出现的改动算谁的：问主进程这份文件最近一次**实际是哪条会话写的**（`revision:writer`，按写入登记 / 来源判定记的，
 * 不拿打开预览的那条会话顶替）；批注只认那条会话自己正在跑的那一条。主进程说不出会话的 KiroLex 写入记「KiroLex，会话不明」；
 * 外部修改 → 外部；什么都不知道 → 不知道。
 */
export async function sourceFor(sid: string | null | undefined, path: string, now = Date.now()): Promise<RevSource> {
  listenWrites();
  let w: { origin: 'kirolex' | 'external'; session?: string } | null = null;
  try { w = (await window.kiroApi.revisionWriter?.(sid, path)) ?? null; } catch { w = null; }
  const local = lastWrite.get(normPath(path));
  const fresh = local && now - local.at <= 120_000 ? local : undefined;
  const origin = w?.origin ?? fresh?.origin;
  if (!origin) return { origin: 'unknown' };
  if (origin === 'external') return { origin: 'external' };
  const session = w?.session;
  const comment = fresh?.commentId && session && fresh.commentSession === session ? { commentId: fresh.commentId, commentLabel: fresh.commentLabel } : {};
  return { origin: 'kirolex', ...(session ? { sessionId: session } : {}), ...comment };
}

/** 页级退回的那几页在落盘记录里的键（取不到文字的页：基准以来变过就算一处，和文字改动一起记来源、计数、钉住快照） */
export const isPageId = (id: string) => isPageLevelId(id);

/* ── 记录：读 / 初始化 / 存 ─────────────────────────── */

export async function loadRevision(sid: string | null | undefined, path: string): Promise<RevisionRecord | null> {
  listenWrites();
  const k = keyOf(sid, path);
  if (cache.has(k)) return cache.get(k) ?? null;
  let rec: RevisionRecord | null = null;
  try { rec = (await window.kiroApi.revisionGet?.(sid, path)) ?? null; } catch { rec = null; }
  cache.set(k, rec);
  setPending(sid, path, rec?.stored.length || 0);
  return rec;
}

function remember(sid: string | null | undefined, path: string, rec: RevisionRecord | null): void {
  cache.set(keyOf(sid, path), rec);
  setPending(sid, path, rec?.stored.length || 0);
  emit();
}

async function put(sid: string | null | undefined, path: string, rec: RevisionRecord): Promise<RevisionRecord> {
  remember(sid, path, rec);
  try {
    const saved = await window.kiroApi.revisionPut?.(sid, path, rec);
    if (saved) { remember(sid, path, saved); return saved; }
  } catch { /* 存不上：这一次界面照样显示，下次再存 */ }
  return rec;
}

/**
 * 当前这一版的签名（同一版再算一遍不算一次新写入）：文字层 + 页指纹（Word / PPT / PDF 有）—— 扫描件这种没有文字的，
 * 两版文字层都是空的，只有页指纹认得出它变了。
 */
export function docSig(doc: RevBase, prints?: string[]): string {
  const text = `${doc.lines.length}:${hashStr(doc.lines.join('\n'))}`;
  return prints ? `${text}|${hashStr(prints.join('\n'))}` : text;
}

export interface RevisionView {
  record: RevisionRecord | null;
  items: RevItem[];
  /** 文字层基准没有（太大 / 取不到）—— 只能页级 */
  pageLevel: boolean;
  /** 页级退回的、基准以来变过的页（也落盘：计数、钉住快照、重启后恢复都算它们） */
  fallback: number[];
}

/**
 * **一版当前内容进来了**（挂载时 / 文件变了之后）：没有记录 → 这一版就是基准（第一次在预览栏打开）；
 * 有记录 → 基准 → 当前全部比一遍，按签名接上来源；内容和上次算的不一样 = 一次新写入（新出现的改动算这一次、标「本次」）。
 */
export async function syncRevision(o: {
  sid: string | null | undefined; path: string; cur: RevBase; prints?: string[]; opaque?: number[]; baseWhy?: string;
  /** 页级退回：按这份记录（基准页指纹 / 有没有文字层基准）算出基准以来变过的页（Word / PPT / PDF 给） */
  pagesOf?: (rec: RevisionRecord) => number[];
  /** 页级退回：基准里整页删掉的页（基准页号） */
  gonePagesOf?: (rec: RevisionRecord) => number[];
}): Promise<RevisionView> {
  const sig = docSig(o.cur, o.prints);
  let rec = await loadRevision(o.sid, o.path);
  if (!rec) {
    const init: Partial<RevisionRecord> = {
      v: 1, base: o.baseWhy ? null : o.cur, ...(o.baseWhy ? { baseWhy: o.baseWhy } : {}),
      ...(o.prints ? { prints: o.prints } : {}), ...(o.opaque ? { opaque: o.opaque } : {}),
      stored: [], seq: 0, curSig: sig,
    };
    let saved: RevisionRecord | null = null;
    try { saved = (await window.kiroApi.revisionInit?.(o.sid, o.path, init)) ?? null; } catch { saved = null; }
    /* 存不上（主进程旧 / 路径不认）：这一次就用打开时的版本当基准，不落盘 */
    rec = saved || ({ createdAt: Date.now(), updatedAt: Date.now(), path: o.path, sessionId: String(o.sid || ''), ...init } as RevisionRecord);
    remember(o.sid, o.path, rec);
    if (saved && saved.curSig === sig) return { record: rec, items: [], pageLevel: !rec.base, fallback: [] };
  }
  const fresh = rec.curSig !== sig;
  const write = fresh ? { seq: rec.seq + 1, at: Date.now(), source: await sourceFor(o.sid, o.path) } : null;
  /* 文字改动：基准 → 当前整份比（没有文字层基准就没有） */
  const { items, stored: textStored } = rec.base
    ? attributeChanges(rec.stored.filter((x) => !isPageId(x.id)), diffRevisions(rec.base, o.cur), write, rec.seq)
    : { items: [] as RevItem[], stored: [] as StoredChange[] };
  /* 页级退回的页：同样按键接上之前记下的来源，新的算这一次写入 */
  const fallback = o.pagesOf ? o.pagesOf(rec) : [];
  const pageStored = attributePages(rec.stored, fallback, write, o.gonePagesOf ? o.gonePagesOf(rec) : []);
  const stored = [...textStored, ...pageStored];
  const ids = (xs: StoredChange[]) => xs.map((x) => x.id).join('\n');
  if (fresh || ids(stored) !== ids(rec.stored)) {
    rec = await put(o.sid, o.path, { ...rec, stored, seq: write ? write.seq : rec.seq, curSig: sig, ...(o.prints ? { prints: rec.prints ?? o.prints } : {}) });
  }
  return { record: rec, items, pageLevel: !rec.base, fallback };
}

/** 「接受」这几处：并进基准（之后比对时它们就是基准的一部分）—— 文件不动。返回接受之后的改动列表 */
export async function acceptRevisions(sid: string | null | undefined, path: string, cur: RevBase, chosen: RevItem[]): Promise<RevisionView> {
  const rec = await loadRevision(sid, path);
  const pages = (rec?.stored || []).filter((x) => isPageId(x.id));
  const fallback = pages.filter((x) => x.id.startsWith('page:')).map((x) => Number(x.id.slice(5))).filter(Number.isFinite);
  if (!rec?.base) return { record: rec, items: [], pageLevel: true, fallback };
  const base = acceptChanges(rec.base, chosen);
  /* 接受掉的那几处去掉、其余的基准位置按这次接受挪过去，再去对（重复的改动才不会认错人） */
  const prev = rebaseStored(rec.stored.filter((x) => !isPageId(x.id)), chosen);
  const { items, stored } = attributeChanges(prev, diffRevisions(base, cur), null, rec.seq);
  /* 第一次接受时留着快照原样的文字层（「拒绝所有修订」写回快照后基准回到它）；页级的那几页照留 */
  const saved = await put(sid, path, { ...rec, base, pristine: rec.pristine !== undefined ? rec.pristine : rec.base, stored: [...stored, ...pages] });
  return { record: saved, items, pageLevel: false, fallback };
}

/** 「定稿（接受所有修订）」：基准 = 当前，列表清空，释放钉住的基准快照（主进程） */
export async function finalizeRevision(sid: string | null | undefined, path: string, cur: RevBase, extra?: { prints?: string[]; opaque?: number[] }): Promise<void> {
  const rec = await loadRevision(sid, path);
  const { base, stored } = finalizeBase(cur);
  const next: RevisionRecord = {
    ...(rec || { v: 1, path, sessionId: String(sid || ''), createdAt: Date.now(), updatedAt: Date.now(), seq: 0 } as RevisionRecord),
    base, stored, pristine: undefined, curSig: docSig(cur, extra?.prints), ...(extra?.prints ? { prints: extra.prints } : {}), ...(extra?.opaque ? { opaque: extra.opaque } : {}),
  };
  remember(sid, path, next);
  try { const saved = await window.kiroApi.revisionFinalize?.(sid, path, next); if (saved) remember(sid, path, saved); } catch { /* 下次再存 */ }
}

/** 「拒绝所有修订」：主进程用钉住的基准快照覆盖回去（字节一致）。返回失败原因（null = 成了） */
export async function rejectAllRevisions(sid: string | null | undefined, path: string): Promise<string | null> {
  try {
    const r = await window.kiroApi.revisionRejectAll?.(sid, path);
    if (!r?.ok) return r?.error || 'failed';
    if (r.record) remember(sid, path, r.record);
    return null;
  } catch (err: any) {
    return String(err?.message || err);
  }
}

/** 盘上记录变了（别的地方定稿 / 接受了）—— 订阅它的组件重新算 */
export function useRevisionVersion(): number {
  return useSyncExternalStore(subscribe, () => version, () => version);
}

/** 缓存里此刻的那一份（不去盘上读） */
export function cachedRevision(sid: string | null | undefined, path: string): RevisionRecord | null | undefined {
  return cache.get(keyOf(sid, path));
}

/* ── 当前这一版的文字层（Word / PPT / PDF，PdfView 每次取完 / 确认没变时记下）—— 单处「拒绝」轮到时重核用 ── */

const docTexts = new Map<string, { lines: string[]; at: number }>();
export function noteDocText(sid: string | null | undefined, path: string, lines: string[]): void {
  docTexts.set(keyOf(sid, path), { lines, at: Date.now() });
}
/** `since` 之后记下的那一版文字层（文件最后一次变化之后才算数）；没有给 null */
export function docTextSince(sid: string | null | undefined, path: string, since: number): string[] | null {
  const d = docTexts.get(keyOf(sid, path));
  return d && d.at > since ? d.lines : null;
}

/* ── 标签旁的小圆点 ─────────────────────────── */

const pending = new Map<string, number>();
let pendingSnap: Record<string, number> = {};
function setPending(sid: string | null | undefined, path: string, n: number): void {
  const k = keyOf(sid, path);
  if ((pending.get(k) || 0) === n) return;
  if (n) pending.set(k, n); else pending.delete(k);
  pendingSnap = Object.fromEntries(pending);
  emit();
}
/** 这几个标签各有几处未定稿的改动（从盘上读；切会话 / 重启后小圆点照样在） */
export async function refreshPending(sid: string | null | undefined, paths: string[]): Promise<void> {
  if (!paths.length) return;
  let got: Record<string, number> = {};
  try { got = (await window.kiroApi.revisionPending?.(sid, paths)) || {}; } catch { return; }
  for (const p of paths) if (!cache.has(keyOf(sid, p))) setPending(sid, p, got[p] || 0);
}
export function usePendingRevisions(): Record<string, number> {
  return useSyncExternalStore(subscribe, () => pendingSnap, () => pendingSnap);
}
export function pendingKey(sid: string | null | undefined, path: string): string {
  return keyOf(sid, path);
}

/* ── 偏好：显示模式（按（会话, 文件）；没选过 = 所有标记，有未定稿修订的文件第一次打开就是「修订」）/ 批注框（全局）/ 图例收起（全局） ─────────────────────────── */

const DISPLAY_KEY = 'kirolex-rev-display';
const BALLOON_KEY = 'kirolex-rev-balloon';
const LEGEND_KEY = 'kirolex-rev-legend-collapsed';
const readJson = (k: string): Record<string, string> => { try { return JSON.parse(uiGet(k) || '{}') || {}; } catch { return {}; } };

export function getDisplay(sid: string | null | undefined, path: string): RevDisplay {
  return normalizeDisplay(readJson(DISPLAY_KEY)[keyOf(sid, path)]);
}
export function setDisplay(sid: string | null | undefined, path: string, mode: RevDisplay): void {
  const all = readJson(DISPLAY_KEY);
  const k = keyOf(sid, path);
  if (mode === 'all') delete all[k]; else all[k] = mode;
  uiSet(DISPLAY_KEY, JSON.stringify(all));
  emit();
}
export function getBalloon(): RevBalloon {
  return uiGet(BALLOON_KEY) === 'inline' ? 'inline' : 'margin';
}
export function setBalloon(v: RevBalloon): void {
  uiSet(BALLOON_KEY, v);
  emit();
}
export function getLegendCollapsed(): boolean {
  return uiGet(LEGEND_KEY) === '1';
}
export function setLegendCollapsed(v: boolean): void {
  uiSet(LEGEND_KEY, v ? '1' : '0');
  emit();
}

/* ── 「🕘 历史 → 与当前比较」：临时基准（不改钉住的基准，关掉回原状） ─────────────────────────── */

export interface CompareWith { id: string; at: number }
const compares = new Map<string, CompareWith>();
export function startCompare(sid: string | null | undefined, path: string, v: CompareWith): void {
  compares.set(keyOf(sid, path), v);
  emit();
}
export function stopCompare(sid: string | null | undefined, path: string): void {
  if (compares.delete(keyOf(sid, path))) emit();
}
export function compareFor(sid: string | null | undefined, path: string): CompareWith | undefined {
  return compares.get(keyOf(sid, path));
}
