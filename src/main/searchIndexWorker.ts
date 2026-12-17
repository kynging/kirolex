/**
 * 内容搜索索引的 worker 线程入口（searchIndexClient.ts 起它）：建索引、查询都在这条线程里，
 * 主进程（界面的 IPC、执行器的 stdio）一点都不卡。消息格式见 searchIndexClient.ts 的 `ToWorker` / `FromWorker`。
 */
import { parentPort, workerData } from 'worker_threads';
import { IndexEngine } from './searchIndexEngine.ts';

const port = parentPort;
if (port) {
  const engine = new IndexEngine({
    dbFile: workerData.dbFile,
    sessionsDir: workerData.sessionsDir,
    log: (msg) => port.postMessage({ t: 'log', msg }),
  });
  /* 一步做 40 ms、歇 5 ms：中间收得到查询消息 */
  const STEP_MS = 40;
  const PAUSE_MS = 5;
  let pumping = false;
  let lastProgressAt = 0;
  const sendProgress = (force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 500) return;
    lastProgressAt = now;
    port.postMessage({ t: 'progress', p: engine.progress() });
  };
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (engine.pending) {
        engine.step(STEP_MS);
        sendProgress();
        await new Promise((r) => setTimeout(r, PAUSE_MS));
      }
    } finally {
      pumping = false;
      sendProgress(true);
    }
  };
  port.on('message', (m: any) => {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'sessions') { engine.setSessions(Array.isArray(m.ids) ? m.ids : []); sendProgress(true); void pump(); return; }
    if (m.t === 'search') {
      try {
        const result = engine.search(m.opts || { query: '' }, Array.isArray(m.refresh) ? m.refresh : undefined);
        port.postMessage({ t: 'result', id: m.id, result });
      } catch (err: any) {
        port.postMessage({ t: 'result', id: m.id, error: String(err?.message || err) });
      }
      return;
    }
    if (m.t === 'close') { engine.close(); port.close(); }
  });
  port.postMessage({ t: 'ready' });
  sendProgress(true);
}
