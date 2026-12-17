/**
 * **内容搜索索引的调度**（searchIndex.ts 之上一层）：哪些会话要查一遍、一次做多少、进度、坏了 / 被删了怎么重来。
 *
 *   · `setSessions(ids)`：现在能看见的会话（调用方按可见性规则给：没删、不是 advanced 专属；归档的也在）。
 *     全部排进队列查一遍（没变的只花一次 stat），索引里有、名单里没有的删掉。
 *   · `step(budgetMs)`：在时间预算内处理队列，大会话按 `SLICE_BYTES` 一片一片读（读到一半记着，下一步接着读）。
 *   · `search(opts, refreshIds)`：查之前先把这几条会话**跟上**（不在首次全量期间、有预算上限）——刚说的话马上搜得到。
 *   · 进度：首次全量（库是新建 / 重建的）在设置里显示「正在建立 x / y」。
 *   · 库文件被删了 / 读写时报「坏了」→ 关掉、删掉、重开，整份重建。
 *
 * 跑在 worker 线程里（searchIndexWorker.ts）；worker 起不来时主进程直接用它、按小片让出（searchIndexClient.ts）。
 * 纯逻辑，不 import electron。
 */

import path from 'path';
import { SearchIndex, removeDbFiles, type SearchOptions, type SearchResult } from './searchIndex.ts';

/** 一次最多读这么多字节的新内容（一行更长就读完这一行） */
export const SLICE_BYTES = 64 * 1024;
/** 查询前「跟上」最多花多久 */
export const REFRESH_BUDGET_MS = 120;

export interface IndexProgress {
  state: 'idle' | 'building' | 'unavailable';
  /** 这一轮是首次全量（库是新建 / 重建的） */
  firstBuild: boolean;
  /** 这一轮查过几条 / 一共几条 */
  done: number;
  total: number;
  sessions: number;
  rows: number;
  bytes: number;
  /** 上一次首次全量用了多久（毫秒） */
  lastBuildMs?: number;
  error?: string;
}

export interface EngineOptions {
  dbFile: string;
  /** `~/.kirolex/sessions` —— 每条会话的 transcript 在 `<dir>/<id>/transcript.jsonl` */
  sessionsDir: string;
  log?: (msg: string) => void;
  now?: () => number;
}

const CORRUPT_RE = /corrupt|malformed|not a database|disk image|no such table/i;

export class IndexEngine {
  private idx: SearchIndex | null = null;
  private readonly opts: EngineOptions;
  private known: string[] = [];
  private knownSet = new Set<string>();
  private queue: string[] = [];
  private queued = new Set<string>();
  private passTotal = 0;
  private passDone = 0;
  private firstBuild = false;
  private buildStartedAt = 0;
  private lastBuildMs: number | undefined;
  private error: string | undefined;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.openDb();
  }

  private now(): number { return (this.opts.now ?? Date.now)(); }
  private log(msg: string): void { try { this.opts.log?.(msg); } catch { /* 日志失败不影响 */ } }

  private openDb(): void {
    try {
      this.idx = SearchIndex.open(this.opts.dbFile, (reason) => this.log(`index.db 打不开，删掉重建：${reason}`));
      this.firstBuild = this.idx.stats().sessions === 0;
      this.error = undefined;
    } catch (err: any) {
      this.idx = null;
      this.error = String(err?.message || err);
      this.log(`index.db 不可用：${this.error}`);
    }
  }

  /** 库坏了 / 被删了：关掉、删掉、重开，名单里的全部重新排队 */
  private resetDb(reason: string): void {
    this.log(`index.db 重建：${reason}`);
    this.idx?.close();
    removeDbFiles(this.opts.dbFile);
    this.openDb();
    this.requeueAll();
  }

  private guard<T>(fn: (idx: SearchIndex) => T, fallback: T): T {
    if (!this.idx) return fallback;
    if (this.idx.fileMissing()) this.resetDb('库文件不见了');
    if (!this.idx) return fallback;
    try {
      return fn(this.idx);
    } catch (err: any) {
      const msg = String(err?.message || err);
      if (CORRUPT_RE.test(msg)) this.resetDb(msg);
      else this.log(`index.db 出错：${msg}`);
      return fallback;
    }
  }

  private requeueAll(): void {
    this.queue = [...this.known];
    this.queued = new Set(this.queue);
    this.passTotal = this.queue.length;
    this.passDone = 0;
    if (this.firstBuild && this.queue.length) this.buildStartedAt = this.now();
  }

  private transcriptOf(id: string): string {
    return path.join(this.opts.sessionsDir, id, 'transcript.jsonl');
  }

  /** 现在能看见的会话 —— 全部排队查一遍；索引里有、名单里没有的删掉 */
  setSessions(ids: string[]): void {
    this.known = [...new Set(ids.filter((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id)))];
    this.knownSet = new Set(this.known);
    this.guard((idx) => {
      for (const s of idx.sessions()) if (!this.knownSet.has(s)) idx.remove(s);
    }, undefined);
    /* 正在跑的那一轮接着跑：只把新出现的补到队尾 */
    if (this.queue.length) {
      for (const id of this.known) if (!this.queued.has(id)) { this.queue.push(id); this.queued.add(id); this.passTotal++; }
      return;
    }
    this.requeueAll();
  }

  get pending(): boolean { return this.queue.length > 0 && !!this.idx; }

  /** 在 `budgetMs` 内处理队列；返回这一步处理了几片 */
  step(budgetMs: number): number {
    const until = this.now() + Math.max(1, budgetMs);
    let slices = 0;
    while (this.queue.length && this.idx) {
      const id = this.queue[0];
      if (!this.knownSet.has(id)) { this.finishHead(); continue; }
      const r = this.guard((idx) => idx.syncSession(id, this.transcriptOf(id), { maxBytes: SLICE_BYTES, now: this.now() }), null);
      slices++;
      if (!r || !r.more) this.finishHead();
      if (this.now() >= until) break;
    }
    if (!this.queue.length && this.firstBuild && this.idx) {
      this.firstBuild = false;
      if (this.buildStartedAt) {
        this.lastBuildMs = this.now() - this.buildStartedAt;
        const s = this.idx.stats();
        this.log(`首次建索引完成：${s.sessions} 条会话 / ${s.rows} 条消息 / ${(s.bytes / 1e6).toFixed(1)} MB，${this.lastBuildMs} ms`);
      }
    }
    return slices;
  }

  private finishHead(): void {
    const id = this.queue.shift();
    if (id !== undefined) this.queued.delete(id);
    this.passDone++;
  }

  /**
   * 查。`refreshIds`：查之前先跟上这几条（首次全量期间不做 —— 那时整轮还没跑完，跟上几条也不完整，而且会拖慢查询）。
   */
  search(opts: SearchOptions, refreshIds?: string[]): SearchResult {
    if (!this.firstBuild && refreshIds?.length) {
      const until = this.now() + REFRESH_BUDGET_MS;
      for (const id of refreshIds) {
        if (!this.knownSet.has(id)) continue;
        let r;
        do {
          r = this.guard((idx) => idx.syncSession(id, this.transcriptOf(id), { maxBytes: SLICE_BYTES, now: this.now() }), null);
        } while (r?.more && this.now() < until);
        if (this.now() >= until) break;
      }
    }
    return this.guard((idx) => idx.search(opts), { hits: [], more: false, tookMs: 0 });
  }

  progress(): IndexProgress {
    const s = this.guard((idx) => idx.stats(), { sessions: 0, rows: 0, bytes: 0 });
    return {
      state: !this.idx ? 'unavailable' : this.queue.length ? 'building' : 'idle',
      firstBuild: this.firstBuild,
      done: Math.min(this.passDone, this.passTotal),
      total: this.passTotal,
      ...s,
      ...(this.lastBuildMs !== undefined ? { lastBuildMs: this.lastBuildMs } : {}),
      ...(this.error ? { error: this.error } : {}),
    };
  }

  close(): void { this.idx?.close(); this.idx = null; }
}
