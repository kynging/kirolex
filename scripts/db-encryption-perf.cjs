/*
 * 本机库落盘加密的实测（encryptedDb.ts；结果记在 docs/db-encryption-perf.md）。用的是编译后的真代码（dist/main），隔离的测试目录，
 * 不碰 ~/.kirolex：
 *
 *   npm run build
 *   ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe --expose-gc scripts/db-encryption-perf.cjs [父目录] [结果.json]
 *
 * 在「父目录」（不给 = 系统临时目录）下用 mkdtemp 建一个这次运行专属的子目录 `kirolex-db-perf-XXXXXX`，造数、清理都只在这个子目录里；
 * 父目录本身和里面原有的东西一概不动（跑完 / 出错都只删自己建的那个子目录）。
 *
 * 量什么：
 *   1) 造 ~110 MB 的明文 index.db（以前的样子：100 条随机文本会话，FTS5 trigram）
 *   2) 迁移（明文 → 加密）耗时
 *   3) 启动解密（读 + 解密 + deserialize）耗时、内存增量
 *   4) 单次落盘：serialize + 加密（调用线程同步）、写盘 + fsync + rename（异步）；整次同步落盘
 *   5) 真实的跑法：主线程起 SearchIndexClient（worker 线程）—— 迁移、打开、追加一条、30 秒防抖落盘、关闭落盘全过程里，
 *      用 mainLag.ts 的 createLagMonitor（就是产生 [mainlag] 日志的那个监视器）以 5 ms 一跳、20 ms 门槛记主线程的每一次卡顿，
 *      并记进程 RSS 的峰值
 *   6) sync 库（主线程同步）：~3.7 MB 时每次提交落盘的耗时
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const DIST = path.resolve(__dirname, '..', 'dist', 'main');
const IS_MEM_CHILD = process.argv[2] === '--mem';
/* 这次运行专属的子目录（内存子进程用父进程传过来的那个，自己不建也不删） */
let WORK = '';
if (!IS_MEM_CHILD) {
  const parent = path.resolve(process.argv[2] || require('os').tmpdir());
  fs.mkdirSync(parent, { recursive: true });
  WORK = fs.mkdtempSync(path.join(parent, 'kirolex-db-perf-'));
}
const OUT = !IS_MEM_CHILD && process.argv[3] ? path.resolve(process.argv[3]) : '';
/** 只删自己 mkdtemp 出来的那个子目录 */
const cleanup = () => { if (WORK && path.basename(WORK).startsWith('kirolex-db-perf-')) fs.rmSync(WORK, { recursive: true, force: true }); };
const { IndexEngine } = require(path.join(DIST, 'searchIndexEngine.js'));
const { SearchIndexClient } = require(path.join(DIST, 'searchIndexClient.js'));
const { PersistedDb, dbFileKind } = require(path.join(DIST, 'encryptedDb.js'));
const { SyncDb } = require(path.join(DIST, 'syncDb.js'));
const { createLagMonitor } = require(path.join(DIST, 'mainLag.js'));

const sessionsDir = path.join(WORK, 'sessions');
const dbFile = path.join(WORK, 'index.db');
const key = crypto.randomBytes(32);
const MB = (n) => Number((n / 1e6).toFixed(1));
const rss = () => process.memoryUsage().rss;
const gc = () => { if (global.gc) global.gc(); };
const ms = (t) => Math.round(performance.now() - t);

function buildPlain(targetBytes) {
  fs.mkdirSync(sessionsDir, { recursive: true });
  const word = () => crypto.randomBytes(5).toString('base64').replace(/[+/=]/g, 'x');
  const ids = [];
  for (let s = 0; ; s++) {
    const id = `s_perf${s}`;
    ids.push(id);
    const lines = [];
    for (let i = 0; i < 400; i++) {
      let body = '';
      for (let j = 0; j < 60; j++) body += word() + ' ';
      lines.push(JSON.stringify({ id: `${id}_${i}`, role: i % 2 ? 'assistant' : 'user', content: body, ts: 1700000000000 + s * 1000 + i, ...(i % 2 ? { turnUsage: { engine: 'kiro', credits: 0.1 } } : {}) }));
    }
    fs.mkdirSync(path.join(sessionsDir, id), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, id, 'transcript.jsonl'), lines.join('\n') + '\n');
    if ((s + 1) % 20 === 0) {
      const e = new IndexEngine({ dbFile, sessionsDir });
      e.setSessions(ids);
      while (e.pending) e.step(1000);
      e.close();
      const size = fs.statSync(dbFile).size + (fs.existsSync(`${dbFile}-wal`) ? fs.statSync(`${dbFile}-wal`).size : 0);
      if (size >= targetBytes) return ids;
    }
  }
}

/*
 * 内存单独在一个**新进程**里量（同一进程里前面几步留下的堆 / 页不会马上还给系统，基线不准）：
 * 已经加密好的 index.db → 主线程起 worker 打开 → 常驻增量；改一条 → 等一次防抖落盘 → 落盘时的峰值。
 */
async function memChild(work, keyHex) {
  const k = Buffer.from(keyHex, 'hex');
  const db = path.join(work, 'index.db');
  const sd = path.join(work, 'sessions');
  gc();
  await new Promise((r) => setTimeout(r, 500));
  const base = rss();
  let peak = base;
  const sampler = setInterval(() => { peak = Math.max(peak, rss()); }, 10);
  const ids = fs.readdirSync(sd);
  const c = new SearchIndexClient({ dbFile: db, sessionsDir: sd, workerFile: path.join(DIST, 'searchIndexWorker.js'), key: k, log: () => {} });
  c.setSessions(ids);
  c.start();
  while (!(c.progress().state === 'idle' && c.progress().sessions === ids.length)) await new Promise((r) => setTimeout(r, 20));
  const openPeak = peak;
  await new Promise((r) => setTimeout(r, 2000));
  const steady = rss();
  peak = steady;
  const tf = path.join(sd, ids[0], 'transcript.jsonl');
  fs.appendFileSync(tf, JSON.stringify({ id: 'mem1', role: 'user', content: 'memory probe', ts: 1900000000000 }) + '\n');
  const st = fs.statSync(tf);
  fs.utimesSync(tf, new Date(st.mtimeMs + 9000), new Date(st.mtimeMs + 9000));
  await c.search({ query: 'memory probe' }, [ids[0]]);
  const m0 = fs.statSync(db).mtimeMs;
  const t0 = performance.now();
  while (fs.statSync(db).mtimeMs === m0 && performance.now() - t0 < 45000) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  const flushPeak = peak;
  await c.close();
  clearInterval(sampler);
  console.log(JSON.stringify({ baselineRssMB: MB(base), openPeakDeltaMB: MB(openPeak - base), steadyDeltaMB: MB(steady - base), flushPeakOverSteadyMB: MB(flushPeak - steady) }));
  process.exit(0);
}

if (IS_MEM_CHILD) { void memChild(process.argv[3], process.argv[4]); } else (async () => {
  const out = { env: { platform: process.platform, arch: process.arch, electron: process.versions.electron, node: process.versions.node, cpu: require('os').cpus()[0]?.model, cpus: require('os').cpus().length, memGB: MB(require('os').totalmem()) / 1024 } };
  const ids = buildPlain(Number(process.env.TARGET_MB || 110) * 1e6);
  out.plainDbMB = MB(fs.statSync(dbFile).size);
  out.sessions = ids.length;
  const plainCopy = `${dbFile}.plain-copy`;
  fs.copyFileSync(dbFile, plainCopy);

  /* 2) 迁移 */
  let t = performance.now();
  let p = PersistedDb.open(dbFile, { key });
  out.migrateMs = ms(t);
  out.afterMigrate = { kind: dbFileKind(dbFile), encryptedMB: MB(fs.statSync(dbFile).size), walOrShmLeft: fs.existsSync(`${dbFile}-wal`) || fs.existsSync(`${dbFile}-shm`) };
  p.discard();

  /* 3) 启动解密 */
  gc();
  let r0 = rss();
  t = performance.now();
  p = PersistedDb.open(dbFile, { key });
  out.startupDecryptMs = ms(t);
  gc();
  out.rssAfterOpenDeltaMB = MB(rss() - r0);

  /* 4) 单次落盘 */
  p.db.prepare('UPDATE sess SET updated_at = updated_at + 1 WHERE rowid = 1').run();
  t = performance.now();
  const flushing = p.flush();
  out.flushSerializeEncryptMs = ms(t);      // 调用线程同步的那一段（worker 里）
  await flushing;
  out.flushTotalMs = ms(t);                 // 加上异步的写盘 + fsync + rename
  p.db.prepare('UPDATE sess SET updated_at = updated_at + 1 WHERE rowid = 1').run();
  t = performance.now();
  p.flushSync();
  out.flushSyncWholeMs = ms(t);
  p.discard();

  /* 5) 真实跑法：worker；主线程用 [mainlag] 的监视器量。先空跑 5 秒量「什么都不做」时的噪声底（Windows 定时器粒度约 15.6 ms，
        5 ms 一跳的定时器本身就会出现 20 ms 左右的间隔） */
  const watch = () => {
    const lines = [];
    let maxGap = 0;
    let last = performance.now();
    const gapTimer = setInterval(() => { const now = performance.now(); maxGap = Math.max(maxGap, now - last); last = now; }, 5);
    const mon = createLagMonitor({ intervalMs: 5, thresholdMs: 20, log: (line) => { lines.push(`[mainlag] ${line}`); } });
    mon.start();
    return () => { mon.stop(); clearInterval(gapTimer); return { maxBlockMs: Math.max(0, Math.round(maxGap - 5)), mainlagLinesAt20ms: lines.length, worstLines: [...lines].sort((a, b) => Number(b.match(/blocked=(\d+)/)[1]) - Number(a.match(/blocked=(\d+)/)[1])).slice(0, 5) }; };
  };
  const idle = watch();
  await new Promise((r) => setTimeout(r, 5000));
  out.mainThreadIdleBaseline = idle();
  fs.copyFileSync(plainCopy, dbFile);
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true });
  gc();
  const rBase = rss();
  let peak = rBase;
  const sampler = setInterval(() => { peak = Math.max(peak, rss()); }, 20);
  const busy = watch();
  const logs = [];
  const c = new SearchIndexClient({ dbFile, sessionsDir, workerFile: path.join(DIST, 'searchIndexWorker.js'), key, log: (m) => logs.push(m) });
  c.setSessions(ids);
  t = performance.now();
  c.start();
  while (!(c.progress().state === 'idle' && c.progress().sessions === ids.length)) await new Promise((r) => setTimeout(r, 20));
  out.worker = { mode: c.mode, migrateAndReadyMs: ms(t), usageRowsInMainCopy: c.usageRows().length };
  const migratePeak = peak;
  await new Promise((r) => setTimeout(r, 2000));
  gc();
  const steady = rss();
  peak = steady;
  const tf = path.join(sessionsDir, ids[0], 'transcript.jsonl');
  fs.appendFileSync(tf, JSON.stringify({ id: 'new1', role: 'assistant', content: 'appended after start zzqqxx', ts: 1800000000000 }) + '\n');
  const st = fs.statSync(tf);
  fs.utimesSync(tf, new Date(st.mtimeMs + 5000), new Date(st.mtimeMs + 5000));
  out.worker.searchHitsAfterAppend = (await c.search({ query: 'zzqqxx' }, [ids[0]])).hits.length;
  const m0 = fs.statSync(dbFile).mtimeMs;
  t = performance.now();
  while (fs.statSync(dbFile).mtimeMs === m0 && performance.now() - t < 45000) await new Promise((r) => setTimeout(r, 100));
  out.worker.debouncedFlushAfterMs = ms(t);
  const flushPeak = peak;
  t = performance.now();
  await c.close();
  out.worker.closeMs = ms(t);
  clearInterval(sampler);
  out.mainThreadWorkerRun = busy();
  /* 同一进程里的粗看（基线偏高，准的看 memoryFreshProcess）；迁移峰值只在这里量得到 */
  out.memorySameProcess = { migratePeakDeltaMB: MB(migratePeak - rBase), flushPeakOverSteadyMB: MB(flushPeak - steady) };
  out.workerLogs = logs;

  /* 6) sync 库：~3.7 MB，每次提交落盘（主线程同步） */
  const sf = path.join(WORK, 'sync-perf.db');
  const sdb = new SyncDb(sf, key);
  const op = (i) => ({ hlc: String(i).padStart(12, '0'), kind: 'put', key: `m${i}`, line: crypto.randomBytes(300).toString('base64') });
  let n = 0;
  while (fs.statSync(sf).size < 3.7e6) sdb.tx(() => { const ops = []; for (let j = 0; j < 100; j++) ops.push(op(n++)); sdb.addPending(`s${n % 50}`, ops); });
  const times = [];
  for (let i = 0; i < 30; i++) { const t2 = performance.now(); sdb.setMeta('clock', String(i)); times.push(performance.now() - t2); }
  times.sort((a, b) => a - b);
  out.syncDb = { MB: MB(fs.statSync(sf).size), commitFlushMs: { p50: Number(times[15].toFixed(1)), max: Number(times[29].toFixed(1)) } };
  sdb.close();

  /* 7) 内存（新进程） */
  const child = require('child_process').spawnSync(process.execPath, ['--expose-gc', __filename, '--mem', WORK, key.toString('hex')], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 120000 });
  try { out.memoryFreshProcess = JSON.parse(String(child.stdout).trim().split('\n').pop()); } catch { out.memoryFreshProcess = { error: String(child.stderr || child.stdout).slice(0, 400) }; }

  const text = JSON.stringify(out, null, 2);
  console.log(text);
  if (OUT) fs.writeFileSync(OUT, text + '\n');
  cleanup();
  process.exit(0);
})().catch((e) => { console.error(e); cleanup(); process.exit(1); });
