/**
 * 内容搜索索引的 worker 线程入口（searchIndexClient.ts 起它）：建索引、查询都在这条线程里，
 * 主进程（界面的 IPC、执行器的 stdio）一点都不卡。消息格式见 searchIndexClient.ts 的 `ToWorker` / `FromWorker`。
 *
 * index.db 落盘加密（encryptedDb.ts，`workerData.dbKey`）时整库在这条线程的内存里：解密、serialize + 加密、写盘全在这里，
 * 主进程不碰这个文件。有改动 → 最多每 `FLUSH_EVERY_MS` 落一次盘；收到 close → 等正在写的写完、再落最后一次、关库退出。
 * 用量行（usage 表）打开时推一份全量、之后推增量（`{ t: 'usage' }`），主进程留一份副本（usageStore.ts）。
 */
import { parentPort, workerData } from 'worker_threads';
import { IndexEngine } from './searchIndexEngine.ts';

/** 有改动时多久落一次盘（≤ 30 秒） */
export const FLUSH_EVERY_MS = 30_000;

const port = parentPort;
if (port) {
  const key = workerData.dbKey ? Buffer.from(workerData.dbKey) : null;
  const engine = new IndexEngine({
    dbFile: workerData.dbFile,
    sessionsDir: workerData.sessionsDir,
    key,
    log: (msg) => port.postMessage({ t: 'log', msg }),
  });
  /* 一步做 40 ms、歇 5 ms：中间收得到查询消息 */
  const STEP_MS = 40;
  const PAUSE_MS = 5;
  let pumping = false;
  let closing = false;
  let lastProgressAt = 0;
  const sendProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 500) return;
    lastProgressAt = now;
    port.postMessage({ t: 'progress', p: engine.progress() });
  };
  const sendUsage = () => {
    const u = engine.usageUpdates();
    if (u) port.postMessage({ t: 'usage', full: u.full, rows: u.rows });
  };
  const pump = async () => {
    if (pumping || closing) return;
    pumping = true;
    try {
      while (engine.pending && !closing) {
        engine.step(STEP_MS);
        sendUsage();
        sendProgress();
        await new Promise((r) => setTimeout(r, PAUSE_MS));
      }
    } finally {
      pumping = false;
      if (!closing) { sendUsage(); sendProgress(true); }
    }
  };
  let flushing = false;
  const flushTimer = setInterval(() => {
    if (closing || flushing || !engine.dirty) return;
    flushing = true;
    void engine.flush().finally(() => { flushing = false; sendProgress(true); });
  }, FLUSH_EVERY_MS);
  port.on('message', (m: any) => {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'sessions') { engine.setSessions(Array.isArray(m.ids) ? m.ids : []); sendUsage(); sendProgress(true); void pump(); return; }
    if (m.t === 'search') {
      try {
        const result = engine.search(m.opts || { query: '' }, Array.isArray(m.refresh) ? m.refresh : undefined);
        port.postMessage({ t: 'result', id: m.id, result });
      } catch (err: any) {
        port.postMessage({ t: 'result', id: m.id, error: String(err?.message || err) });
      }
      sendUsage();
      return;
    }
    if (m.t === 'close') {
      closing = true;
      clearInterval(flushTimer);
      void engine.closeAsync().finally(() => { port.postMessage({ t: 'closed' }); port.close(); });
    }
  });
  port.postMessage({ t: 'ready' });
  sendUsage();
  sendProgress(true);
}
