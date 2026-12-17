/**
 * 主进程这一侧的内容搜索索引：优先起 worker 线程（searchIndexWorker.ts），建索引、查询都不占主进程；
 * worker 起不来（打包后 asar 里加载失败之类）或中途退出了，就在主进程里直接跑同一个 `IndexEngine`，
 * 按 8 ms 一小片、片间歇 25 ms（低优先级，不卡界面）。
 *
 * 不 import electron；index.ts 给它 `~/.kirolex/index.db`、sessions 目录、worker 文件的路径。
 */
import { Worker } from 'worker_threads';
import { IndexEngine, type IndexProgress } from './searchIndexEngine.ts';
import type { SearchOptions, SearchResult } from './searchIndex.ts';
import type { UsageRow } from './usageRows.ts';
import { filterUsageRows } from './usageStore.ts';

export interface ClientOptions {
  dbFile: string;
  sessionsDir: string;
  /** worker 入口（编译后的 searchIndexWorker.js）；不给 = 只在主进程里跑 */
  workerFile?: string;
  log?: (msg: string) => void;
  /** index.db 落盘加密的密钥（encryptedDb.ts）；不给 = 明文 */
  key?: Buffer | null;
  /** 用量副本整份换过（库刚打开 / 重建）—— 界面据此刷新用量页 */
  onUsageReset?: () => void;
}

const SEARCH_TIMEOUT_MS = 15_000;
const INLINE_STEP_MS = 8;
const INLINE_PAUSE_MS = 25;
/** worker 关库要落最后一次盘（加密时整库 serialize + 加密 + 写，100 MB 级要一两秒）：等这么久才强制结束 */
const CLOSE_WAIT_MS = 20_000;


const EMPTY: IndexProgress = { state: 'idle', firstBuild: false, done: 0, total: 0, sessions: 0, rows: 0, bytes: 0 };

export class SearchIndexClient {
  private opts: ClientOptions;
  private worker: Worker | null = null;
  private engine: IndexEngine | null = null;
  private last: IndexProgress = EMPTY;
  private sessions: string[] | null = null;
  private seq = 0;
  private waiting = new Map<number, { resolve: (r: SearchResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;
  /** 停用的原因（mode = 'disabled'） */
  private disabledReason = '';
  /** 本机用量行的副本（worker 推来的；key = 会话 
 msg_id）—— 主进程不自己打开 index.db */
  private usage = new Map<string, UsageRow>();
  /**
   * 'disabled'：index.db 落盘加密（有 key）时 worker 起不来 / 中途退出 —— 加密模式下整库解密、serialize + 加密都是
   * 100 MB 级的同步活，不能搬到主进程里做（会卡界面），所以停用内容搜索、在设置里说明原因；下次启动再试。
   * 明文模式（没有 key）照旧退回主进程按小片跑：sqlite 直接读写文件，没有整库操作。
   */
  mode: 'worker' | 'inline' | 'off' | 'disabled' = 'off';

  constructor(opts: ClientOptions) {
    this.opts = opts;
  }

  private log(msg: string): void { try { this.opts.log?.(msg); } catch { /* ignore */ } }

  /** 落盘加密的密钥（start 之前给；macOS 上 safeStorage 要等 app ready 才能用，所以不在构造时给） */
  setKey(key: Buffer | null): void { if (this.mode === 'off') this.opts = { ...this.opts, key }; }

  start(): void {
    if (this.mode !== 'off' || this.closed) return;
    if (this.opts.workerFile) {
      try {
        const w = new Worker(this.opts.workerFile, { workerData: { dbFile: this.opts.dbFile, sessionsDir: this.opts.sessionsDir, dbKey: this.opts.key ?? null } });
        this.worker = w;
        this.mode = 'worker';
        w.on('message', (m) => this.onWorkerMessage(m));
        w.on('error', (err) => { this.fallBack(`worker 出错：${err?.message || err}`); });
        w.on('exit', (code) => { if (!this.closed && this.worker === w) this.fallBack(`worker 退出了（${code}）`); });
        w.unref();
        if (this.sessions) w.postMessage({ t: 'sessions', ids: this.sessions });
        return;
      } catch (err: any) {
        this.startInline(`worker 起不来：${err?.message || err}`);
        return;
      }
    }
    this.startInline('');
  }

  private fallBack(reason: string): void {
    const w = this.worker;
    this.worker = null;
    if (w) { w.removeAllListeners(); void w.terminate().catch(() => {}); }
    for (const [, p] of this.waiting) { clearTimeout(p.timer); p.reject(new Error('index worker gone')); }
    this.waiting.clear();
    if (!this.closed) { this.mode = 'off'; this.startInline(reason); }
  }

  /** worker 用不了（`reason`；空 = 没给 worker 文件）：明文模式退回主进程按小片跑；加密模式停用（见 `mode`） */
  private startInline(reason: string): void {
    if (this.opts.key) {
      this.mode = 'disabled';
      this.disabledReason = reason || 'no index worker';
      this.log(`${this.disabledReason}；index.db 是加密的，整库解密 / 加密不能放在主进程里做 —— 内容搜索这次停用，下次启动再试`);
      return;
    }
    if (reason) this.log(`${reason}，改在主进程里跑`);
    this.mode = 'inline';
    this.engine = new IndexEngine({ dbFile: this.opts.dbFile, sessionsDir: this.opts.sessionsDir, key: this.opts.key ?? null, log: (m) => this.log(m) });
    if (this.sessions) { this.engine.setSessions(this.sessions); this.schedulePump(); }
    this.last = this.engine.progress();
    this.takeInlineUsage();
  }

  private takeInlineUsage(): void {
    const u = this.engine?.usageUpdates();
    if (u) this.applyUsage(u.full, u.rows);
  }

  private applyUsage(full: boolean, rows: UsageRow[]): void {
    if (full) this.usage.clear();
    for (const r of rows) this.usage.set(`${r.session}
${r.msgId}`, r);
    if (full) { try { this.opts.onUsageReset?.(); } catch { /* ignore */ } }
  }

  /** 本机用量行 `[from, to)`（按时间排）—— worker 推来的副本，不读盘 */
  usageRows(o: { from?: number; to?: number } = {}): UsageRow[] {
    return filterUsageRows(this.usage.values(), o);
  }

  private schedulePump(): void {
    if (this.pumpTimer || !this.engine || this.closed) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      if (!this.engine) return;
      this.engine.step(INLINE_STEP_MS);
      this.takeInlineUsage();
      this.last = this.engine.progress();
      if (this.engine.pending) this.schedulePump();
    }, INLINE_PAUSE_MS);
    (this.pumpTimer as any).unref?.();
  }

  private onWorkerMessage(m: any): void {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'progress' && m.p) { this.last = m.p; return; }
    if (m.t === 'log') { this.log(String(m.msg)); return; }
    if (m.t === 'usage') { this.applyUsage(!!m.full, Array.isArray(m.rows) ? m.rows : []); return; }
    if (m.t === 'result') {
      const p = this.waiting.get(m.id);
      if (!p) return;
      this.waiting.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(String(m.error))); else p.resolve(m.result as SearchResult);
    }
  }

  /** 现在能看见的会话（每次都给全量；索引按它增删） */
  setSessions(ids: string[]): void {
    this.sessions = [...ids];
    if (this.worker) this.worker.postMessage({ t: 'sessions', ids: this.sessions });
    else if (this.engine) { this.engine.setSessions(this.sessions); this.last = this.engine.progress(); this.schedulePump(); }
  }

  /** `refresh`：查之前先跟上的会话（一般 = 这次要查的那些） */
  search(opts: SearchOptions, refresh?: string[]): Promise<SearchResult> {
    if (this.engine) {
      try { const r = this.engine.search(opts, refresh); this.takeInlineUsage(); return Promise.resolve(r); } catch (err) { return Promise.reject(err); }
    }
    const w = this.worker;
    if (!w) return Promise.resolve({ hits: [], more: false, tookMs: 0 });
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error('index search timed out')); }, SEARCH_TIMEOUT_MS);
      this.waiting.set(id, { resolve, reject, timer });
      w.postMessage({ t: 'search', id, opts, refresh });
    });
  }

  progress(): IndexProgress {
    if (this.mode === 'disabled') return { ...EMPTY, state: 'unavailable', error: this.disabledReason };
    if (this.engine) this.last = this.engine.progress();
    return this.last;
  }

  /** 正在关（落最后一次盘）还没关完 */
  get closingInFlight(): boolean { return !!this.closing && !this.closedDone; }
  private closedDone = false;

  /**
   * 关掉（worker 落完最后一次盘、关库后自己退出；`CLOSE_WAIT_MS` 没退就强制结束）。返回的 Promise 在 worker 真退出后才完成。
   * 多次调用返回同一个 Promise（退出前的守卫等的就是它）。
   */
  close(): Promise<void> {
    if (!this.closing) this.closing = this.closeOnce().finally(() => { this.closedDone = true; });
    return this.closing;
  }

  private closeOnce(): Promise<void> {
    this.closed = true;
    if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = null; }
    this.engine?.close();
    this.engine = null;
    for (const [, p] of this.waiting) { clearTimeout(p.timer); p.reject(new Error('closed')); }
    this.waiting.clear();
    const w = this.worker;
    this.worker = null;
    if (!w) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const kill = setTimeout(() => { this.log(`worker ${CLOSE_WAIT_MS} ms 没关完，强制结束`); void w.terminate().catch(() => {}); }, CLOSE_WAIT_MS);
      (kill as any).unref?.();
      w.once('exit', () => { clearTimeout(kill); resolve(); });
      try { w.postMessage({ t: 'close' }); } catch { void w.terminate().catch(() => {}); }
    });
  }
}
