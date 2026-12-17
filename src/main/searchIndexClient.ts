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

export interface ClientOptions {
  dbFile: string;
  sessionsDir: string;
  /** worker 入口（编译后的 searchIndexWorker.js）；不给 = 只在主进程里跑 */
  workerFile?: string;
  log?: (msg: string) => void;
}

const SEARCH_TIMEOUT_MS = 15_000;
const INLINE_STEP_MS = 8;
const INLINE_PAUSE_MS = 25;

const EMPTY: IndexProgress = { state: 'idle', firstBuild: false, done: 0, total: 0, sessions: 0, rows: 0, bytes: 0 };

export class SearchIndexClient {
  private readonly opts: ClientOptions;
  private worker: Worker | null = null;
  private engine: IndexEngine | null = null;
  private last: IndexProgress = EMPTY;
  private sessions: string[] | null = null;
  private seq = 0;
  private waiting = new Map<number, { resolve: (r: SearchResult) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  mode: 'worker' | 'inline' | 'off' = 'off';

  constructor(opts: ClientOptions) {
    this.opts = opts;
  }

  private log(msg: string): void { try { this.opts.log?.(msg); } catch { /* ignore */ } }

  start(): void {
    if (this.mode !== 'off' || this.closed) return;
    if (this.opts.workerFile) {
      try {
        const w = new Worker(this.opts.workerFile, { workerData: { dbFile: this.opts.dbFile, sessionsDir: this.opts.sessionsDir } });
        this.worker = w;
        this.mode = 'worker';
        w.on('message', (m) => this.onWorkerMessage(m));
        w.on('error', (err) => { this.log(`worker 出错，改在主进程里跑：${err?.message || err}`); this.fallBack(); });
        w.on('exit', (code) => { if (!this.closed && this.worker === w) { this.log(`worker 退出了（${code}），改在主进程里跑`); this.fallBack(); } });
        w.unref();
        if (this.sessions) w.postMessage({ t: 'sessions', ids: this.sessions });
        return;
      } catch (err: any) {
        this.log(`worker 起不来，改在主进程里跑：${err?.message || err}`);
      }
    }
    this.startInline();
  }

  private fallBack(): void {
    const w = this.worker;
    this.worker = null;
    if (w) { w.removeAllListeners(); void w.terminate().catch(() => {}); }
    for (const [, p] of this.waiting) { clearTimeout(p.timer); p.reject(new Error('index worker gone')); }
    this.waiting.clear();
    if (!this.closed) { this.mode = 'off'; this.startInline(); }
  }

  private startInline(): void {
    this.mode = 'inline';
    this.engine = new IndexEngine({ dbFile: this.opts.dbFile, sessionsDir: this.opts.sessionsDir, log: (m) => this.log(m) });
    if (this.sessions) { this.engine.setSessions(this.sessions); this.schedulePump(); }
    this.last = this.engine.progress();
  }

  private schedulePump(): void {
    if (this.pumpTimer || !this.engine || this.closed) return;
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      if (!this.engine) return;
      this.engine.step(INLINE_STEP_MS);
      this.last = this.engine.progress();
      if (this.engine.pending) this.schedulePump();
    }, INLINE_PAUSE_MS);
    (this.pumpTimer as any).unref?.();
  }

  private onWorkerMessage(m: any): void {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'progress' && m.p) { this.last = m.p; return; }
    if (m.t === 'log') { this.log(String(m.msg)); return; }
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
      try { return Promise.resolve(this.engine.search(opts, refresh)); } catch (err) { return Promise.reject(err); }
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
    if (this.engine) this.last = this.engine.progress();
    return this.last;
  }

  /** 关掉（worker 关库后自己退出；2 秒没退就强制结束）。返回的 Promise 在 worker 真退出后才完成 */
  close(): Promise<void> {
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
      const kill = setTimeout(() => { void w.terminate().catch(() => {}); }, 2000);
      (kill as any).unref?.();
      w.once('exit', () => { clearTimeout(kill); resolve(); });
      try { w.postMessage({ t: 'close' }); } catch { void w.terminate().catch(() => {}); }
    });
  }
}
