import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchApp, waitFor, sleep, type LaunchedApp, type Cdp } from './helpers/electronCdp.ts';

/**
 * **新会话还在启动时，侧栏右键菜单弹出来了、点菜单里的项没反应（Mac）** —— 用户 2026-12-10，Mac 标准版 1280aec。
 *
 * 真起构建好的应用（dist/），kiro 执行器换成 node + 假 ACP（tests/fixtures/sessionOpsFakeAcp.mjs），渲染层按 **macOS 的界面**
 * 画（`navigator.platform` 改成 MacIntel：App 的 `isMac` 由它决定 —— `.app-layout.mac`、左上角那块 `.mac-titlebar` 拖动区）。
 * 场景：新建一条**远程**会话（选 devbox；主进程的 acp:new-session 拖 12 s 才交给真的远程路径）+ 同时水化并 attach 几条休眠会话（session/load 拖 12 s）；窗口是笔记本上常见的矮窗口。
 * 这时在侧栏对正在新建的那一行右键，菜单弹出后点「✏️ 重命名」—— 改名弹窗必须出来。
 * 水化 + attach 是在菜单打开之后、点之前触发的（`kirolex:sessions-restored`：先从盘上对一遍侧栏，再逐条预热）：
 * 水化不能把正在新建的那一行拿掉（原来会：盘上列表是它写盘之前取的那份，那一行连同菜单一起没了）。
 *
 * 和 sessionOpsMatrixE2e 不同，这里**不用 el.click()**：右键、按下、松开都是 CDP 的真鼠标事件（Input.dispatchMouseEvent），
 * 走浏览器的命中测试、pointerdown → mousedown → mouseup → click 整条链 —— mousedown / mouseup 落在不同节点（侧栏 re-mount）、
 * dnd-kit 的 PointerSensor 抢事件，都会让 click 不触发。另外：
 *   - 菜单打开期间用 MutationObserver 盯着：菜单 / 菜单项的 DOM 节点不能被换掉（re-mount）；
 *   - **系统那一层的命中测试**（只在 Windows 上能做）：CDP 的鼠标事件直接送进渲染层，绕过了窗口的拖动区 ——
 *     而 macOS（以及 Windows 无边框窗口）上 `-webkit-app-region: drag` 那块里的鼠标按下由系统拿去拖窗口，
 *     **网页根本收不到**（z-index 再高也一样）。菜单靠下打开会往上翻、太长就被夹到离顶 6px，「重命名」正好落进 `.mac-titlebar`
 *     （左上 240×34）。这里给窗口发 WM_NCHITTEST，看「重命名」中心那一点系统认为是标题栏（HTCAPTION=2，点了只会拖窗口）
 *     还是网页内容（HTCLIENT=1）；
 *   - 诊断日志：`[ctxmenu] open / pointerdown / click / closed`、`[rendererlag] blocked=…`（渲染层同步卡 ≥ 200ms）都进了主日志。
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

/** Windows：问窗口「这一点（屏幕物理像素）是什么」—— WM_NCHITTEST 的返回值（1 = 网页内容，2 = 标题栏 / 拖动区） */
function hitTest(dir: string, hwnd: string, x: number, y: number): Promise<number> {
  const ps = path.join(dir, 'hittest.ps1');
  fs.writeFileSync(ps, [
    `Add-Type 'using System;using System.Runtime.InteropServices;public class KxHit{[DllImport("user32.dll")]public static extern IntPtr SendMessage(IntPtr h,uint m,IntPtr w,IntPtr l);}'`,
    `[KxHit]::SendMessage([IntPtr]${hwnd}, 0x84, [IntPtr]0, [IntPtr]((${y} -shl 16) -bor (${x} -band 0xFFFF))).ToInt64()`,
  ].join('\n'));
  /* 异步：SendMessage 要等 Electron 主线程处理，测试进程这边不能把自己卡住（它不是 Electron，卡住也不会死锁，但别占着） */
  return new Promise((resolve, reject) => execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps], { encoding: 'utf8', windowsHide: true },
    (err, out, se) => (err ? reject(new Error(`${err.message} ${se}`)) : resolve(Number(String(out).trim().split(/\s+/).pop())))));
}

const PAGE_KIT = `(() => {
  const row = (id) => document.querySelector('.session-item[data-session-id="' + id + '"]');
  const rect = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, cx: r.x + r.width / 2, cy: r.y + r.height / 2 }; };
  const menu = () => document.querySelector('.context-menu');
  const renameItem = () => Array.from(document.querySelectorAll('.context-menu .context-menu-item')).find((e) => (e.textContent || '').includes('✏️')) || null;
  const kx = { row, rect, menu, renameItem, swaps: 0, longtasks: [] };
  /* 菜单打开期间盯着：菜单 / 菜单项的节点被摘掉（re-mount）就记一笔 */
  kx.watch = () => {
    const m = menu(), it = renameItem();
    if (!m || !it) throw new Error('no menu / rename item');
    kx.watched = { m, it };
    kx.swaps = 0;
    kx.mo?.disconnect();
    kx.mo = new MutationObserver(() => { if (!m.isConnected || !it.isConnected || menu() !== m || renameItem() !== it) kx.swaps++; });
    kx.mo.observe(document.body, { childList: true, subtree: true });
    return true;
  };
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) kx.longtasks.push(Math.round(e.duration)); }).observe({ type: 'longtask', buffered: true });
  } catch {}
  window.__kxm = kx;
  return true;
})()`;

test('真起应用（macOS 界面）：新建中 + 同时水化 / attach 多条时，右键菜单弹出后真鼠标点「重命名」—— 改名弹窗出来；菜单不在拖动区里；诊断日志都在',
  { skip: !fs.existsSync(electronExe) && `没有 Electron：${electronExe}`, timeout: 6 * 60_000 }, async () => {
  ensureBuilt();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-ctxmenu-'));
  const sandbox = path.join(root, 'cwd');
  const home = path.join(root, 'home');
  const kx = path.join(home, '.kirolex');
  const sessionsDir = path.join(kx, 'sessions');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.copyFileSync(path.join(repo, 'tests', 'fixtures', 'sessionOpsFakeAcp.mjs'), path.join(sandbox, 'acp'));
  fs.writeFileSync(path.join(sandbox, 'chat'), `process.stdout.write(process.argv.includes('--list-models') ? JSON.stringify({ models: [{ model_id: 'claude-sonnet-4.5', model_name: 'Claude Sonnet 4.5' }] }) : '\\n');\n`);
  fs.writeFileSync(path.join(sandbox, 'agent'), `process.stdout.write('* kiro_default        (Built-in)    Default agent\\n');\n`);
  const ctl = (c: object) => fs.writeFileSync(path.join(sandbox, 'ctl.json'), JSON.stringify({ mode: 'ok', ...c }));
  ctl({});
  fs.writeFileSync(path.join(kx, 'config.json'), JSON.stringify({
    localBins: { kiro: process.execPath }, executorCap: 64,
    /* 一台远程机器（TEST-NET 地址，永远连不到真机器）：新建对话框里选它 */
    remotes: [{ id: 'devbox', label: 'devbox', sshHost: 'kx@192.0.2.10' }],
  }, null, 2));
  /* Beta 那 5 条要 10 天前（超过「启动时自动连接」默认的 7 天）：启动时冷着、折叠，下面的恢复事件才会去 attach 它们 */
  const recent = Date.now() - 3 * 24 * 3600_000;
  const stale = Date.now() - 10 * 24 * 3600_000;
  const seeds: string[] = [];
  for (let i = 0; i < 8; i++) {
    const old = i >= 3 ? stale : recent;
    const id = `s_17960000${String(i).padStart(5, '0')}_ctx${i}`;
    seeds.push(id);
    fs.mkdirSync(path.join(sessionsDir, id), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, id, 'record.json'), JSON.stringify({
      schemaVersion: 1, id, createdAt: old - i * 1000, updatedAt: old - i * 1000, title: `休眠会话 ${i}`,
      profile: { model: 'claude-sonnet-4.5', preferredModel: 'claude-sonnet-4.5', permissionMode: 'ask', ...(i >= 3 ? { projectId: 'Beta' } : {}) }, executorState: 'detached',
    }));
    fs.writeFileSync(path.join(sessionsDir, id, 'transcript.jsonl'), [
      { id: `${id}_m0`, ts: old, role: 'user', content: `问题 ${i}` },
      { id: `${id}_m1`, ts: old + 1000, role: 'assistant', content: `回答 ${i}。`.repeat(200) },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n');
  }
  const jsonlCount = (name: string, pred: (e: any) => boolean = () => true): number => {
    try { return fs.readFileSync(path.join(sandbox, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter(pred).length; } catch { return 0; }
  };
  const mainLog = (): string => {
    try { return fs.readdirSync(path.join(kx, 'logs')).filter((f) => f.startsWith('main-')).map((f) => fs.readFileSync(path.join(kx, 'logs', f), 'utf8')).join('\n'); } catch { return ''; }
  };

  let app: LaunchedApp = await launchApp({ repoDir: repo, sandbox, home });
  let ok = false;
  try {
    const page: Cdp = await app.page();
    const main = await app.main();
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.new-session-btn')`), '侧栏', 90_000);
    /* macOS 的界面：App 的 isMac 看 navigator.platform（模块加载时取一次），所以先注入、再刷新 */
    if (process.platform !== 'darwin') {
      await page.send('Page.enable');
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' });` });
      await page.send('Page.reload', { ignoreCache: true });
      await sleep(1500);
    }
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.app-layout.mac .mac-titlebar') && !!document.querySelector('.new-session-btn')`), 'macOS 界面的侧栏', 90_000);
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.session-item[data-session-id="${seeds[0]}"]')`), '种子会话出现在侧栏', 60_000);
    await page.eval(PAGE_KIT);
    /* 笔记本上的矮窗口：长菜单放不下就往上翻 / 夹到顶 */
    await main.eval(`(() => { const { BrowserWindow } = require('electron'); const w = BrowserWindow.getAllWindows().find((x) => /index\\.html/.test(x.webContents.getURL()) && !/splash/i.test(x.webContents.getURL())); w.setContentSize(1000, 600); return true; })()`);
    await sleep(500);

    /* ── 阶段：远程新建在路上（acp:new-session 拖 12 s，之后走真的远程路径）+ 水化 + 同时 attach 多条（session/load 拖 12 s） ── */
    ctl({ newDelayMs: 15_000, loadDelayMs: 12_000 });   // 水化后预热的那几条（本机）：attach 拖着
    const ids = () => page.eval<string[]>(`Array.from(document.querySelectorAll('.session-item')).map((e) => e.dataset.sessionId)`);
    const before = new Set(await ids());
    await page.eval(`(() => { document.querySelector('.new-session-btn').click(); return true; })()`);
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.permission-dialog .btn.allow')`), '新建对话框', 10_000);
    /* **远程新建**：在「在哪台机器上跑」里选 devbox；主进程那边的 acp:new-session 先拖 12 s 再交给真的处理函数
       （远程那条路：预检 / 连 ssh …… 连 192.0.2.10 永远连不上，于是一直在路上）—— 渲染层看到的就是「远程会话新建中、session/new 迟迟不回」 */
    await waitFor(() => page.eval<boolean>(`Array.from(document.querySelectorAll('.permission-dialog select')).some((s) => Array.from(s.options).some((o) => o.value === 'devbox'))`), '新建对话框里的远程机器', 10_000);
    await page.eval(`(() => {
      const sel = Array.from(document.querySelectorAll('.permission-dialog select')).find((s) => Array.from(s.options).some((o) => o.value === 'devbox'));
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(sel, 'devbox');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    await sleep(200);
    await main.eval(`(() => {
      const { ipcMain } = require('electron');
      const orig = ipcMain._invokeHandlers.get('acp:new-session');
      ipcMain._invokeHandlers.set('acp:new-session', async (...a) => {
        globalThis.__kxNewSessionArgs = a.slice(1);
        await new Promise((r) => setTimeout(r, 12000));
        return orig(...a);
      });
      return true;
    })()`);
    await page.eval(`(() => { Array.from(document.querySelectorAll('.permission-dialog .btn.allow')).pop().click(); return true; })()`);
    const createdAt = Date.now();
    const newId = await waitFor(async () => (await ids()).find((x) => !before.has(x)), '新建出来的那一行', 15_000);
    /* 真的是远程新建：主进程收到的 remoteId 是 devbox，侧栏那一行挂着 🌐 devbox */
    const newArgs = await waitFor(() => main.eval<any[]>(`globalThis.__kxNewSessionArgs || null`), '主进程收到 acp:new-session', 5_000);
    assert.ok(newArgs.includes('devbox'), `acp:new-session 没带 remoteId=devbox：${JSON.stringify(newArgs)}`);
    await waitFor(() => page.eval<boolean>(`(window.__kxm.row(${JSON.stringify(newId)})?.textContent || '').includes('devbox')`), '新建那一行上的 🌐 devbox', 5_000);
    const rowAt = await page.eval<any>(`window.__kxm.rect(window.__kxm.row(${JSON.stringify(newId)}))`);
    const mouse = async (type: string, x: number, y: number, button: 'left' | 'right' | 'none', clickCount = 0) =>
      page.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount, buttons: type === 'mousePressed' ? (button === 'right' ? 2 : 1) : 0 });
    await mouse('mouseMoved', rowAt.cx, rowAt.cy, 'none');
    await mouse('mousePressed', rowAt.cx, rowAt.cy, 'right', 1);
    await mouse('mouseReleased', rowAt.cx, rowAt.cy, 'right', 1);
    await waitFor(() => page.eval<boolean>(`(() => { const m = window.__kxm.menu(); return !!m && m.style.visibility !== 'hidden' && !!window.__kxm.renameItem(); })()`), '右键菜单弹出来', 5_000);
    await page.eval(`window.__kxm.watch()`);
    /* 菜单开着的时候：备份页恢复完发的那个事件 —— 先水化（从盘上把侧栏对一遍），再逐条预热（attach 折叠着的 Beta 里那 5 条）。
       正是「新建期间 hydrate + 同时 attach 多条」，而且落在菜单打开之后、点之前 */
    const spawnedBefore = jsonlCount('spawned.jsonl');
    const answeredBefore = jsonlCount('sessions.jsonl');
    const restoredAt = Date.now();
    await page.eval(`(() => { window.dispatchEvent(new CustomEvent('kirolex:sessions-restored', { detail: { ids: ${JSON.stringify(seeds.slice(3))} } })); return true; })()`);
    /* 那几条的执行器起来了（attach 在路上：session/load / new 拖着还没回） */
    await waitFor(() => jsonlCount('spawned.jsonl') >= spawnedBefore + 2, '水化之后 attach 起了好几个执行器', 8_000).catch(() => {});
    await sleep(800);
    const attachInFlight = jsonlCount('spawned.jsonl') - spawnedBefore;
    const answered = jsonlCount('sessions.jsonl') - answeredBefore;
    const rowStill = await page.eval<boolean>(`!!window.__kxm.row(${JSON.stringify(newId)})`);
    const item = await page.eval<any>(`window.__kxm.rect(window.__kxm.renameItem())`);
    /* KX_E2E_SHOTS=<目录>：顺手截两张图（菜单开着 / 点了「重命名」之后），给人看界面 */
    const shot = async (name: string) => {
      if (!process.env.KX_E2E_SHOTS) return;
      const r = await page.send('Page.captureScreenshot', { format: 'png' });
      fs.mkdirSync(process.env.KX_E2E_SHOTS, { recursive: true });
      fs.writeFileSync(path.join(process.env.KX_E2E_SHOTS, name), Buffer.from(r.data, 'base64'));
    };
    await shot('ctxmenu-open-mac-short-window.png');
    assert.ok(rowStill && item, `水化之后正在新建的那一行 / 右键菜单没了（row=${rowStill}，菜单项=${JSON.stringify(item)}）—— 菜单里的项没法点`);
    const strip = await page.eval<any>(`window.__kxm.rect(document.querySelector('.mac-titlebar'))`);
    const inStrip = item.cx >= strip.x && item.cx <= strip.x + strip.w && item.cy >= strip.y && item.cy <= strip.y + strip.h;

    /* ── 系统那一层：「重命名」中心那一点，窗口认为是网页内容还是拖动区（只有 Windows 能问） ── */
    let hit: number | null = null;
    if (process.platform === 'win32') {
      const at = await main.eval<any>(`(() => {
        const { BrowserWindow, screen } = require('electron');
        const w = BrowserWindow.getAllWindows().find((x) => /index\\.html/.test(x.webContents.getURL()) && !/splash/i.test(x.webContents.getURL()));
        const b = w.getContentBounds(); const z = w.webContents.getZoomFactor();
        const p = screen.dipToScreenPoint({ x: b.x + ${item.cx} * z, y: b.y + ${item.cy} * z });
        return { hwnd: w.getNativeWindowHandle().readBigUInt64LE(0).toString(), x: Math.round(p.x), y: Math.round(p.y) };
      })()`);
      hit = await hitTest(root, at.hwnd, at.x, at.y);
    }

    /* ── 真鼠标点「重命名」：按下、停一下（这期间状态还在变）、松开 ── */
    const stillCreating = Date.now() - createdAt < 12_000;
    /* 到这里为止（菜单开着、水化 / attach / 新建的状态更新一直在落）菜单 / 菜单项的节点有没有被换过；点了以后菜单本来就会关，先停掉 */
    const swaps = await page.eval<number>(`(() => { window.__kxm.mo.disconnect(); return window.__kxm.swaps; })()`);
    const stillAttaching = Date.now() - restoredAt < 12_000 && attachInFlight >= 2 && answered === 0;
    await mouse('mouseMoved', item.cx, item.cy, 'none');
    await mouse('mousePressed', item.cx, item.cy, 'left', 1);
    await sleep(150);
    await mouse('mouseReleased', item.cx, item.cy, 'left', 1);
    const popup = await waitFor(() => page.eval<boolean>(`!!document.querySelector('.rename-popup-input')`), '改名弹窗', 3_000).catch(() => false);
    await sleep(200);
    await shot('ctxmenu-rename-popup.png');

    /* 渲染层同步卡 400ms：主日志里要有 [rendererlag]，带上当时的阶段 */
    await page.eval(`(() => { setTimeout(() => { const t = performance.now(); while (performance.now() - t < 400) {} }, 0); return true; })()`);
    const lagLine = await waitFor(() => mainLog().split('\n').find((l) => l.includes('[rendererlag]') && /blocked=\d+/.test(l)), '[rendererlag] 那一行', 10_000).catch(() => '');
    const log = mainLog();
    const longtasks = await page.eval<number[]>(`window.__kxm.longtasks`);

    const report = { newId, attachInFlight, answered, stillAttaching, inStrip, item, strip, hit, stillCreating, popup, swaps, longtasks: longtasks.slice(-20), lagLine };
    assert.ok(stillCreating, `点「重命名」时新建应当还在路上（不然测的不是新建期间）：${JSON.stringify(report)}`);
    assert.ok(stillAttaching, `点「重命名」时水化之后的 attach 应当还在路上：${JSON.stringify(report)}`);
    assert.ok(inStrip, `这个窗口高度下「重命名」应当落在左上角拖动区的范围里（测试前提）：${JSON.stringify(report)}`);
    assert.equal(swaps, 0, `菜单打开期间菜单 / 菜单项的节点被换掉了（re-mount）：${JSON.stringify(report)}`);
    assert.ok(popup, `真鼠标点「重命名」之后改名弹窗没出来：${JSON.stringify(report)}`);
    if (hit !== null) assert.equal(hit, 1, `系统把「重命名」那一点当成拖动区（${hit}；2 = HTCAPTION）—— macOS 上那里的点击网页收不到：${JSON.stringify(report)}`);
    assert.match(log, new RegExp(`\\[ctxmenu\\] open id=${newId}`), '主日志里没有 [ctxmenu] open');
    assert.match(log, new RegExp(`\\[ctxmenu\\] pointerdown item="✏️[^"]*" id=${newId}`), '主日志里没有点「重命名」的 pointerdown');
    assert.match(log, new RegExp(`\\[ctxmenu\\] click item="✏️[^"]*" id=${newId}`), '主日志里没有点「重命名」的 click');
    assert.ok(lagLine, `主日志里没有 [rendererlag]：${JSON.stringify(report)}`);
    assert.match(lagLine, /blocked=\d+ current=\S+ creating=\S+ attaching=\S+ setSessions=\S+/, `[rendererlag] 那一行缺阶段：${lagLine}`);
    ok = true;
  } finally {
    await app.stop();
    if (!ok) process.stderr.write(`沙盒留着：${root}\n`);
    else try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 上偶尔还占着 */ }
  }
});
