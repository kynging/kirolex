import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchApp, waitFor, sleep } from './helpers/electronCdp.ts';

/**
 * **集成复现（真起应用）**：断线 → 自动重连多次失败 → 主进程长时间同步阻塞 → 整页 reload → 重连成功但 context NOT in this backend（owed snapshot），
 * 每个阶段在输入框里发一条，断言每一条最后都出现在看得见的地方（排队卡片 → 最后发给了后端），一条都不静默消失。
 * （第 7 轮，用户 2026-12-09：远程会话断线、自动重连后，在输入框发的消息被直接吞掉。）
 *
 * 跑的是**构建好的整个应用**（dist/：真的 App / useAcp / preload / IPC / 主进程 / AcpClient），不是模型：
 *   - 沙盒 HOME（~/.kirolex 在临时目录里）；kiro 执行器配成 node + 假 ACP（tests/fixtures/sendLossFakeAcp.mjs，ctl.json 控制：
 *     正常 / 断线（进程自己退出）/ 每次重连都失败（一起来就退出）/ 挂载卡很久）；每条 session/prompt 记进 prompts.jsonl；
 *   - 渲染层经 Chrome DevTools 协议驱动：真的往输入框里打字、按 Enter、整页 reload；读 DOM 里的排队卡片和侧栏圆点；
 *   - 主进程经 Node inspector 真的同步卡住（while 循环），卡住期间照样在输入框里发消息、按 reload。
 * 远端的 ssh / SSM 这一层换成了本机执行器：消息丢在渲染层（没连着时的直接发、排空在途、reload），和执行器跑在哪台机器上无关；
 * 「断线 / 重连失败 / 挂载卡住」用执行器进程退出 / 起不来 / initialize 迟迟不回来模拟，主进程看到的事件和远端断线一样（执行器没了 → disconnected）。
 *
 * dist/ 比 src/ 旧（或者没有）就先 `npm run build`：这个测试只对**当前的代码**有意义。
 */
const repo = path.resolve(import.meta.dirname, '..');
const electronExe = path.join(repo, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');

function newestMtime(dir: string): number {
  let newest = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else newest = Math.max(newest, fs.statSync(p).mtimeMs);
  }
  return newest;
}
function ensureBuilt(): void {
  const outs = [path.join(repo, 'dist', 'main', 'index.js'), path.join(repo, 'dist', 'renderer', 'index.html')];
  const built = outs.every((f) => fs.existsSync(f)) ? Math.min(...outs.map((f) => fs.statSync(f).mtimeMs)) : 0;
  if (built && built >= newestMtime(path.join(repo, 'src'))) return;
  const npm = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'npm';
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'];
  const r = spawnSync(npm, args, { cwd: repo, encoding: 'utf8', timeout: 10 * 60_000, windowsHide: true });
  assert.equal(r.status, 0, `npm run build 失败：\n${(r.stdout || '').slice(-2000)}\n${(r.stderr || '').slice(-2000)}`);
}

const SID = 's_1796268512263_7yy5ng';
const TITLE = '易宝安全事故';
const SNAPSHOT_MARK = '以下是本会话之前的对话记录';

test('真起应用：断线 / 重连失败 / 主进程卡住 / reload / owed snapshot / 运行中 Enter + IPC 卡住 + reload —— 每一条都看得见、最后都发出去、各一次', { skip: !fs.existsSync(electronExe) && `没有 Electron：${electronExe}`, timeout: 15 * 60_000 }, async () => {
  ensureBuilt();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-sendloss-e2e-'));
  const sandbox = path.join(root, 'cwd');
  const home = path.join(root, 'home');
  const kx = path.join(home, '.kirolex');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(path.join(kx, 'sessions', SID), { recursive: true });
  /* 主进程起执行器是 `<kiro bin> acp --model <m>`、不带 cwd：bin = node，cwd = 沙盒 → node 跑沙盒里那份 acp */
  fs.copyFileSync(path.join(repo, 'tests', 'fixtures', 'sendLossFakeAcp.mjs'), path.join(sandbox, 'acp'));
  const ctl = (c: object) => fs.writeFileSync(path.join(sandbox, 'ctl.json'), JSON.stringify(c));
  ctl({ mode: 'ok' });
  fs.writeFileSync(path.join(kx, 'config.json'), JSON.stringify({ localBins: { kiro: process.execPath } }, null, 2));
  const old = Date.now() - 3 * 24 * 3600_000;
  fs.writeFileSync(path.join(kx, 'sessions', SID, 'record.json'), JSON.stringify({ schemaVersion: 1, id: SID, createdAt: old, updatedAt: old, title: TITLE, profile: { model: 'claude-sonnet-4.5' }, executorState: 'detached' }));
  fs.writeFileSync(path.join(kx, 'sessions', SID, 'transcript.jsonl'), [
    { id: `${SID}_m0`, ts: old, role: 'user', content: '把易宝那次安全事故的时间线整理一下' },
    { id: `${SID}_m1`, ts: old + 1000, role: 'assistant', content: '好的，时间线已经整理好了。' },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n');

  const prompts = (): Array<{ pid: number; text: string }> => {
    try { return fs.readFileSync(path.join(sandbox, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  };
  const sendLines = (): string[] => {
    try {
      const d = path.join(kx, 'logs');
      return fs.readdirSync(d).sort().flatMap((f) => fs.readFileSync(path.join(d, f), 'utf8').split('\n')).filter((l) => l.includes('[send] step='));
    } catch { return []; }
  };
  const delivered = (msg: string) => prompts().filter((p) => p.text.endsWith(`\n${msg}`) || p.text === msg).length;

  const app = await launchApp({ repoDir: repo, sandbox, home });
  try {
    let page = await app.page();
    const findSession = `Array.from(document.querySelectorAll('.session-item')).find((e) => (e.textContent || '').includes(${JSON.stringify(TITLE)}))`;
    const openSession = async () => {
      await waitFor(() => page.eval<boolean>(`!!${findSession}`), '侧栏里出现这条会话', 90_000);
      await page.eval(`(() => { ${findSession}.click(); return true; })()`);
      await waitFor(() => page.eval<boolean>(`!!document.querySelector('.composer-input')`), '输入框', 30_000);
    };
    const dot = () => page.eval<string>(`(${findSession})?.querySelector('.session-dot')?.className || ''`);
    const cards = () => page.eval<string[]>(`Array.from(document.querySelectorAll('.queue-card-text')).map((e) => e.textContent || '')`);
    /* 真的打字、真的按 Enter（Input 域：和键盘事件一样走 React 的 onKeyDown） */
    const type = async (text: string) => {
      await page.eval(`(() => { document.querySelector('.composer-input').focus(); return true; })()`);
      await page.send('Input.insertText', { text });
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };
    const messages = ['m0 正常连着', 'm1 断开时发的', 'm2 重连失败期间发的', 'm3 主进程卡住时发的', 'm4 重连成功后发的'];
    /* 运行中 Enter 那条带一个路径：steer 之前要经 IPC（acp:cap-steer-text）换路径 —— 主进程卡住时就卡在这里 */
    const busyLong = 'm5 跑得久的一轮';
    const busyEnter = 'm6 运行中按的 Enter：顺便看 C:/logs/app.log';

    /* 0. 连着：直接发 */
    await openSession();
    await waitFor(async () => /\b(idle|warm)\b/.test(await dot()), '连上', 60_000);
    await type(messages[0]);
    await waitFor(() => delivered(messages[0]) === 1, 'm0 发给后端', 60_000);

    /* 1. 断线（执行器进程没了），之后每次重连都失败：断开时按 Enter → 可见的排队卡片 */
    ctl({ mode: 'fail', dropRunning: Date.now() });
    await waitFor(async () => !/\b(idle|warm|streaming)\b/.test(await dot()), '断线（侧栏圆点不再是连着）', 60_000);
    await type(messages[1]);
    await waitFor(async () => (await cards()).includes(messages[1]), 'm1 留在可见的排队卡片里', 30_000);

    /* 2. 重连多次失败：排着的不被清掉；期间再发一条 */
    await waitFor(() => sendLines().filter((l) => l.includes(`sid=${SID}`) && l.includes('step=requeue')).length >= 2, '重连失败、放回队列至少两次', 120_000);
    assert.ok((await cards()).includes(messages[1]), '重连失败之后 m1 还在卡片里');
    await type(messages[2]);
    await waitFor(async () => { const c = await cards(); return c.includes(messages[1]) && c.includes(messages[2]); }, 'm1、m2 都在卡片里', 30_000);
    assert.equal(delivered(messages[1]) + delivered(messages[2]), 0, '还没发出去（也没有静默地「当成发了」）');

    /* 3. 下一次重连会卡很久（initialize 迟迟不回）：排空把 m1 取出来去挂执行器 —— 在途 */
    ctl({ mode: 'slow', initDelayMs: 15_000 });
    const dq = sendLines().filter((l) => l.includes('step=dequeue')).length;
    await waitFor(() => sendLines().filter((l) => l.includes('step=dequeue')).length > dq, '排空再取出来一次（这次挂载会卡住）', 120_000);

    /* 4. 主进程真的同步卡住（while 循环），紧接着在输入框里发 m3、整页 reload（CDP 的输入和 reload 也经主进程转发，卡住一解开就到：
          这时 m1 还在途 —— 挂载卡住、已经离开队列 —— m3 刚按下） */
    const main = await app.main();
    const blocked = main.eval(`(() => { const t = Date.now(); while (Date.now() - t < 4000) {} return true; })()`);
    await sleep(400);
    await type(messages[3]);
    await sleep(300);
    void page.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await blocked;

    /* 5. reload 之后：在途的 m1（挂载卡住时已经离开队列）、刚按下的 m3 都在卡片里 —— 内存里的连接状态没了也不丢 */
    ctl({ mode: 'ok' });
    await sleep(1500);
    page = await app.page();
    await openSession();
    await waitFor(async () => {
      const c = await cards();
      return [messages[1], messages[2], messages[3]].every((m) => c.includes(m) || delivered(m) === 1);
    }, 'reload 之后 m1 / m2 / m3 都看得见（卡片里，或者已经发出去）', 60_000);

    /* 6. 重新连上（新的执行器进程：context NOT in this backend → 下一条带历史快照）；再发一条 */
    await waitFor(async () => /\b(idle|warm|streaming)\b/.test(await dot()) || delivered(messages[1]) === 1, '重新连上', 120_000);
    await type(messages[4]);
    await waitFor(() => messages.every((m) => delivered(m) >= 1), '全部发给后端', 180_000);
    await sleep(1500);
    for (const m of messages) assert.equal(delivered(m), 1, `「${m}」发了一次（不是零次，也不是两次）`);
    await waitFor(async () => (await cards()).length === 0, '排队卡片清空', 30_000);

    /* 7. 这一轮还在跑（假执行器 10 s 才回 end_turn）时按 Enter：忙时 Enter → handleSteerMessage → steer 之前要先经 IPC（acp:cap-steer-text）换路径。
          主进程里那次 IPC 拖 8 s 才回（经 inspector 把它的 handler 包一层延迟）；等着的时候主进程再真的卡一下、整页 reload。
          原来这条只活在等着的那个闭包里（还没有 outbox / 队列 / pending steer），刷新就没了；现在按下就记了账 → 卡片 → 这一轮完了发出去。
          （CDP 打字本身也要经主进程转发 —— 主进程卡住时打不进去，所以「卡住」放在按下之后，拖住的是那次 IPC。） */
    ctl({ mode: 'ok', promptMs: 10_000 });
    await type(busyLong);
    await waitFor(() => delivered(busyLong) === 1, 'm5 发给后端（这一轮开始跑）', 60_000);
    await sleep(1000);   // 这一轮还要跑 9 s 左右
    const delayed = await main.eval<boolean>(`(() => {
      const hs = require('electron').ipcMain._invokeHandlers;
      const h = hs && hs.get('acp:cap-steer-text');
      if (!h) return false;
      hs.set('acp:cap-steer-text', async (...a) => { await new Promise((r) => setTimeout(r, 8000)); hs.set('acp:cap-steer-text', h); return h(...a); });
      return true;
    })()`);
    assert.ok(delayed, '主进程里找得到 acp:cap-steer-text 的 handler（拖住它）');
    await type(busyEnter);
    await sleep(500);
    const blocked2 = main.eval(`(() => { const t = Date.now(); while (Date.now() - t < 2000) {} return true; })()`);
    await sleep(200);
    void page.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await blocked2;
    ctl({ mode: 'ok' });
    await sleep(1500);
    page = await app.page();
    await openSession();
    await waitFor(async () => (await cards()).includes(busyEnter) || delivered(busyEnter) === 1, 'reload 之后运行中按 Enter 的那条看得见（卡片里，或者已经发出去）', 60_000);
    /* 走的确实是忙时 Enter 那条路（输入框按下时这一轮在跑） */
    assert.ok(sendLines().some((l) => l.includes('step=submit') && l.includes('(turn running)') && l.includes(`chars=${busyEnter.length}`)), '运行中按的 Enter');
    await waitFor(() => delivered(busyEnter) === 1, '运行中按 Enter 的那条最后发给了后端', 120_000);
    await sleep(1500);
    assert.equal(delivered(busyEnter), 1, '运行中按 Enter 的那条发了一次');
    assert.equal(delivered(busyLong), 1);
    await waitFor(async () => (await cards()).length === 0, '排队卡片清空（运行中 Enter 之后）', 30_000);

    /* 主进程里把某个 IPC 的 handler 换成一次性的包装（用一次就换回原来的）：`body` 是 async (h, args) => …，h 是原来的 handler */
    const wrapIpcOnce = (channel: string, body: string) => main.eval<boolean>(`(() => {
      const hs = require('electron').ipcMain._invokeHandlers;
      const h = hs && hs.get(${JSON.stringify(channel)});
      if (!h) return false;
      const wrap = ${body};
      hs.set(${JSON.stringify(channel)}, async (...a) => { hs.set(${JSON.stringify(channel)}, h); return wrap(h, a); });
      return true;
    })()`);

    /* 8. 前端看着是闲的、直接发；主进程的忙碌守卫拒了（「要等当前这一轮跑完」—— 守卫在落盘之前）；随后整页 reload。
          原来这条只剩内存里的乐观气泡，账也划了，刷新就没了；现在交还成可见、落盘的排队卡片，忙完发出去，一次 */
    const busyRefused = 'm7 主进程说还忙着的时候发的';
    assert.ok(await wrapIpcOnce('acp:prompt', `async () => { throw new Error('Wait for the active turn (including context compaction) to finish before sending the queued message.'); }`), '主进程里找得到 acp:prompt 的 handler');
    await type(busyRefused);
    await waitFor(async () => (await cards()).includes(busyRefused) || delivered(busyRefused) === 1, '主进程拒为忙之后那条看得见（卡片里，或者已经发出去）', 30_000);
    void page.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await sleep(2500);
    page = await app.page();
    await openSession();
    await waitFor(() => delivered(busyRefused) === 1, '主进程拒为忙、刷新之后那条最后发给了后端', 120_000);
    assert.ok(sendLines().some((l) => l.includes('step=prompt-failed') && l.includes('reason=not delivered: busy')), '拒为忙记了「交还」那一步');

    /* 9. 运行中按 Enter → steer 回「这一轮已经结束」→ 作为新消息发：那条已经落盘、发送的调用还没返回时整页 reload。
          原来新消息用新生成的 id、账还记在 steer id 下，刷新后对不上 → 又发一遍；现在用输入框那条的 id 发、账也换回它 → 只发一次 */
    const turnLong = 'm8 又一轮跑得久的';
    const steerEnded = 'm9 刚好赶上这一轮结束';
    ctl({ mode: 'ok', promptMs: 5000 });
    await type(turnLong);
    await waitFor(() => delivered(turnLong) === 1, 'm8 发给后端（这一轮开始跑）', 60_000);
    ctl({ mode: 'ok' });
    await sleep(800);
    assert.ok(await wrapIpcOnce('acp:steer', `async () => { await new Promise((r) => setTimeout(r, 6500)); return { steered: false, reason: 'idle' }; }`));
    assert.ok(await wrapIpcOnce('acp:prompt', `async (h, a) => { const r = await h(...a); await new Promise((res) => setTimeout(res, 6000)); return r; }`));
    await type(steerEnded);
    await waitFor(() => delivered(steerEnded) === 1, 'm9 作为新消息发给了后端（回复还被拖着）', 60_000);
    await sleep(500);
    void page.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await sleep(2500);
    page = await app.page();
    await openSession();
    await sleep(12_000);   // 给对账 / 排空足够的时间：要是放回了队列，这段时间里就会再发一遍
    assert.equal(delivered(steerEnded), 1, '这一轮已结束、作为新消息发的那条：刷新后不再发第二遍');
    assert.equal(delivered(busyRefused), 1);
    assert.ok(sendLines().some((l) => l.includes('step=route') && l.includes('busy-enter: sent-as-new')), '走的是「这一轮已结束 → 作为新消息发」');
    await waitFor(async () => (await cards()).length === 0, '排队卡片清空（m7–m9 之后）', 30_000);

    /* 10. 恢复的那一刻刷新：直接发的 m10 在途（主进程那次 acp:prompt 拖住、不落盘）时整页 reload → 新的一页对账、安排把它放回队列；
           **队列写盘之前**这一页就没了：主进程收到第一份带 m10 的队列写入时，把这一页之后的写入全部丢掉、再整页 reload 一次
           （等于「安排了放回队列、队列 effect 还没写盘」时窗口没了）。原来对账那段先把账划了、队列又没写下去 → 两头都没有；
           现在账等卡片落盘才划 → 第三页照样放回，最后只发一次 */
    const recoverMsg = 'm10 发出去还没回来时窗口没了';
    assert.ok(await wrapIpcOnce('acp:prompt', `async () => { await new Promise((r) => setTimeout(r, 8000)); throw new Error('held by the test'); }`));
    await type(recoverMsg);
    await waitFor(() => sendLines().some((l) => l.includes('step=prompt-ipc') && l.includes(`chars=${recoverMsg.length}`)), 'm10 交给了主进程（在途）', 30_000);
    assert.ok(await main.eval<boolean>(`(() => {
      const { ipcMain } = require('electron');
      const [orig] = ipcMain.listeners('app:ui-state-set');
      if (!orig) return false;
      globalThis.__kxUiOrig = orig;
      /* 「没了」的那一页发出的 acp:prompt 也不算数（不然它的排空抢在刷新前把 m10 发了出去，测的就不是放回队列那条路） */
      const hs = ipcMain._invokeHandlers;
      const prompt = hs.get('acp:prompt');
      globalThis.__kxPromptOrig = prompt;
      hs.set('acp:prompt', (e, ...a) => (frozen && e.sender.id === frozen ? new Promise(() => {}) : prompt(e, ...a)));
      let frozen = 0, fired = false;
      ipcMain.removeAllListeners('app:ui-state-set');
      ipcMain.on('app:ui-state-set', (e, key, value) => {
        if (frozen && e.sender.id === frozen) return;
        if (!fired && key === 'kirolex-queues' && String(value || '').includes(${JSON.stringify(recoverMsg)})) {
          fired = true; frozen = e.sender.id; globalThis.__kxFroze = true;
          const wc = e.sender;
          wc.once('did-finish-load', () => { frozen = 0; });
          /* uiSet 同时镜像到这一页的 localStorage，新的一页在主进程没有这个键时会从那里认领（uiStore.uiGet）。
             「没写盘」得两份都没有：Electron 44 上旧页刚写的 localStorage 刷新后还在（31 上没留下来），
             所以先让这一页再也写不了 localStorage、删掉刚镜像的那份，再刷新 */
          wc.executeJavaScript("Storage.prototype.setItem = function () {}; try { localStorage.removeItem('kirolex-queues'); } catch {} true")
            .catch(() => {}).then(() => wc.reload());
          return;
        }
        orig(e, key, value);
      });
      return true;
    })()`), '主进程里找得到 ui-state 写入的监听');
    void page.send('Page.reload', { ignoreCache: true }).catch(() => {});
    await waitFor(() => main.eval<boolean>('!!globalThis.__kxFroze'), '新的一页安排把 m10 放回队列（第一份带 m10 的队列写入到了主进程，这一页随即没了）', 60_000);
    await sleep(3000);
    page = await app.page();
    await openSession();
    await waitFor(() => delivered(recoverMsg) === 1, '队列写盘之前刷新过的 m10 最后发给了后端', 120_000);
    await sleep(3000);
    assert.equal(delivered(recoverMsg), 1, 'm10 发了一次');
    await main.eval(`(() => { const { ipcMain } = require('electron'); ipcMain.removeAllListeners('app:ui-state-set'); ipcMain.on('app:ui-state-set', globalThis.__kxUiOrig); ipcMain._invokeHandlers.set('acp:prompt', globalThis.__kxPromptOrig); return true; })()`);
    /* 走的确实是「放回队列」那条路：放回了两次（被打断的那一页一次、第三页一次），不是在盘上认出来的 */
    const m10 = sendLines().filter((l) => l.includes(`chars=${recoverMsg.length}`) && l.includes('step=outbox-recovered'));
    assert.ok(m10.length >= 2, `m10 在两页上都放回了队列（${m10.length}）`);
    await waitFor(async () => (await cards()).length === 0, '排队卡片清空（m10 之后）', 30_000);

    /* 接回来后的第一条带上了历史快照（owed snapshot / ride-along） */
    const ps = prompts();
    const firstPid = ps[0].pid;
    const afterReconnect = ps.find((p) => p.pid !== firstPid);
    assert.ok(afterReconnect, '换了执行器进程');
    assert.ok(afterReconnect!.text.includes(SNAPSHOT_MARK), '接回来后的第一条带历史快照');

    /* 账本清空（ui-state.json 里没有待确认的）—— 主进程 400ms 合并写盘，等一下 */
    await waitFor(() => {
      try {
        const st = JSON.parse(fs.readFileSync(path.join(kx, 'ui-state.json'), 'utf8'));
        const box = st['kirolex-send-outbox'];
        return !box || Object.keys(JSON.parse(box)).length === 0;
      } catch { return false; }
    }, '账本清空', 15_000);

    /* 诊断日志：同一个消息 id 从按键贯穿到发给主进程（m1：断开时进队列的那条） */
    const lines = sendLines();
    const routeM1 = lines.find((l) => l.includes('step=route') && l.includes('reason=queue: ') && (l.includes('not-attached') || l.includes('disconnected')));
    assert.ok(routeM1, '断开时那条记了 route=queue');
    const mid = /mid=(\S+)/.exec(routeM1!)![1];
    assert.match(mid, /^user_\d+_/);
    for (const step of ['submit', 'route', 'enqueue', 'dequeue', 'requeue', 'outbox-recovered', 'prompt-ipc', 'ipc-received', 'prompt-done']) {
      assert.ok(lines.some((l) => l.includes(`step=${step} `) && l.includes(`mid=${mid}`)), `m1 的 ${step} 一步带着同一个 id（${mid}）`);
    }
    assert.equal(lines.some((l) => l.includes('step=dropped')), false, '没有任何一条被丢弃');
  } catch (err) {
    const tail = sendLines().slice(-40).join('\n');
    throw new Error(`${(err as Error).message}\n--- [send] 日志最后几行 ---\n${tail}\n--- 应用输出 ---\n${app.output().slice(-3000)}`);
  } finally {
    /* 排查用：KX_E2E_DUMP=<文件> 时把 [send] 日志和应用输出写出来（成功时也写） */
    if (process.env.KX_E2E_DUMP) try { fs.writeFileSync(process.env.KX_E2E_DUMP, `${sendLines().join('\n')}\n--- 应用输出 ---\n${app.output()}`); } catch { /* 排查用，写不了就算了 */ }
    await app.stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 上进程刚退时偶尔还占着 */ }
  }
});
