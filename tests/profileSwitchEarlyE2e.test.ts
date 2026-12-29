import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchApp, waitFor, sleep, type Cdp } from './helpers/electronCdp.ts';

/**
 * **新建中 / 连接中 / 恢复后重连中就能换 agent 和模型（真起应用）** ——
 * 第 7 轮，用户 2026-12-18（标准版）：「新会话还是恢复会话又不能立刻修改 agent，必须等会话建立了才行」。
 * 原因：输入框下的 agent / 模型下拉都带着 `status !== 'connected'`；就算放开，换 agent 也是先按旧的连上、再切一次。
 *
 * 跑的是构建好的整个应用，kiro 执行器换成 node + 假 ACP（tests/fixtures/sessionOpsFakeAcp.mjs：记下每个进程的命令行参数、
 * 每条会话挂在哪个进程上；ctl.json 控制 session/load 拖多久）。模型 / agent 清单由沙盒里的 `chat` / `agent` 两个小脚本给；
 * `chat --list-models` 在沙盒里有 `slow-list` 这个文件时拖 8 s —— 本机新建会话起执行器之前就在等它（远程会话等的是远端预检），
 * 正好是「执行器还没起」那一段。
 *
 *   A 新建中、执行器还没起：选 agent + 模型 → 执行器只起一次，起出来就是选的那个；记录里是新值。
 *   B 点开一条休眠会话、attach 在路上（session/load 拖 8 s）：选 agent + 模型 → 下拉马上就是新值、记录马上写上，
 *     正在挂的那次当场放弃（第 8 轮「立刻改道」：关掉它起的执行器、不挂上），按新记录重挂 —— 连上的就是新 agent + 新模型，
 *     连上之后不再换执行器；没被那次 attach 按旧 profile 盖回。
 *   C 恢复会话（备份页恢复：记录落盘 + `kirolex:sessions-restored` → 水化 + 预热，attach 在路上）：同 B。
 * 每次切换主进程记一行 `[profile-switch] field=agent|model phase=… applied=…`。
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

const MODEL = 'claude-haiku-4.5';
const AGENT = 'reviewer';

const PAGE_KIT = `(() => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const row = (id) => document.querySelector('.session-item[data-session-id="' + id + '"]');
  const paneRoot = (id) => document.querySelector('.chat-pane[data-session-id="' + id + '"]') || (document.querySelector('.chat-pane') ? null : document);
  const pane = (sel, id) => paneRoot(id)?.querySelector(sel) || null;
  const open = async (id, sel) => {
    row(id).click();
    for (let i = 0; i < 60; i++) { await wait(100); if (pane(sel, id) && row(id)?.classList.contains('active')) return true; }
    throw new Error('pane of ' + id + ' did not show ' + sel);
  };
  const setSelect = (el, v) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, v);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  /* 选一个下拉：它必须是可选的（不再等「已连接」） */
  const choose = async (id, sel, value) => {
    await open(id, sel);
    let el = pane(sel, id);
    for (let i = 0; i < 80 && !Array.from(el.options).some((o) => o.value === value); i++) { await wait(100); el = pane(sel, id); }
    if (el.disabled) throw new Error(sel + ' is disabled: ' + (el.title || ''));
    if (!Array.from(el.options).some((o) => o.value === value)) throw new Error(value + ' not in ' + sel);
    setSelect(el, value);
    await wait(300);
  };
  const view = (id) => ({
    agent: pane('.composer-agent-select', id)?.value,
    model: pane('.composer-model-select', id)?.value,
    badges: Array.from(paneRoot(id)?.querySelectorAll('.composer-pending-switch') || []).map((b) => b.textContent || ''),
    turnCard: !!paneRoot(id)?.querySelector('.pending-switch-card'),
    dot: row(id)?.querySelector('.session-dot')?.className || '',
  });
  window.__kx = { wait, row, pane, open, choose, view };
  return true;
})()`;

test('真起应用：新建中 / 连接中 / 恢复后重连中就能换 agent 和模型 —— 建立时就用它、或连上后只切一次，不被旧 profile 盖回',
  { skip: !fs.existsSync(electronExe) && `没有 Electron：${electronExe}`, timeout: 10 * 60_000 }, async () => {
  ensureBuilt();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-early-switch-'));
  const sandbox = path.join(root, 'cwd');
  const home = path.join(root, 'home');
  const kx = path.join(home, '.kirolex');
  const sessionsDir = path.join(kx, 'sessions');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.copyFileSync(path.join(repo, 'tests', 'fixtures', 'sessionOpsFakeAcp.mjs'), path.join(sandbox, 'acp'));
  fs.writeFileSync(path.join(sandbox, 'chat'), `const fs = require('fs');
if (!process.argv.includes('--list-models')) { process.stdout.write('\\n'); process.exit(0); }
const out = () => process.stdout.write(JSON.stringify({ models: [
  { model_id: 'claude-opus-5', model_name: 'Claude Opus 5' },
  { model_id: 'claude-sonnet-4.5', model_name: 'Claude Sonnet 4.5' },
  { model_id: ${JSON.stringify(MODEL)}, model_name: 'Claude Haiku 4.5' },
] }));
if (fs.existsSync('slow-list')) setTimeout(out, 8000); else out();
`);
  fs.writeFileSync(path.join(sandbox, 'agent'), `process.stdout.write('* kiro_default        (Built-in)    Default agent\\n  ${AGENT}            Global        Reviews code\\n');\n`);
  const ctl = (c: object) => fs.writeFileSync(path.join(sandbox, 'ctl.json'), JSON.stringify({ mode: 'ok', ...c }));
  ctl({});
  fs.writeFileSync(path.join(kx, 'config.json'), JSON.stringify({ localBins: { kiro: process.execPath } }, null, 2));
  const old = Date.now() - 3 * 24 * 3600_000;
  const seed = (id: string, title: string) => {
    fs.mkdirSync(path.join(sessionsDir, id), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, id, 'record.json'), JSON.stringify({
      schemaVersion: 1, id, createdAt: old, updatedAt: old, title,
      profile: { engine: 'kiro', model: 'claude-sonnet-4.5', preferredModel: 'claude-sonnet-4.5', permissionMode: 'ask' }, executorState: 'detached',
    }));
    fs.writeFileSync(path.join(sessionsDir, id, 'transcript.jsonl'), [
      { id: `${id}_m0`, ts: old, role: 'user', content: `${title} 的问题` },
      { id: `${id}_m1`, ts: old + 1000, role: 'assistant', content: `${title} 的回答。` },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n');
  };
  /* B / C 的会话等 A 做完再放进去：启动时就在的会话会被预热（连上），也会让主进程提前问到模型清单 —— A 要的「执行器还没起」那一段就没了 */
  const DORMANT = 's_1796100000000_dorman';

  const readRec = (id: string): any => { try { return JSON.parse(fs.readFileSync(path.join(sessionsDir, id, 'record.json'), 'utf8')); } catch { return null; } };
  const jsonl = (name: string): any[] => { try { return fs.readFileSync(path.join(sandbox, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  /** 这条会话现在挂在哪个进程上（还活着、最后一次 new / load 它的那个），那个进程的参数 */
  const argvOf = (rec: any): string[] | null => {
    const last = jsonl('sessions.jsonl').filter((e) => e.sessionId === rec?.cliSessionId && alive(e.pid)).pop();
    return last ? (jsonl('spawned.jsonl').find((s) => s.pid === last.pid)?.argv || null) : null;
  };
  const arg = (argv: string[] | null, flag: string) => { if (!argv) return undefined; const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const mainLog = (): string => {
    try { const d = path.join(kx, 'logs'); return fs.readdirSync(d).map((f) => fs.readFileSync(path.join(d, f), 'utf8')).join('\n'); } catch { return ''; }
  };
  const switchLines = (id: string) => mainLog().split('\n').filter((l) => l.includes('[profile-switch]') && l.includes(`sessionId=${id}`));

  const app = await launchApp({ repoDir: repo, sandbox, home });
  let page: Cdp;
  try {
    page = await app.page();
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.new-session-btn')`), '侧栏', 90_000);
    await page.eval(PAGE_KIT);
    const view = (id: string) => page.eval<any>(`window.__kx.view(${JSON.stringify(id)})`);
    const ids = () => page.eval<string[]>(`Array.from(document.querySelectorAll('.session-item')).map((e) => e.dataset.sessionId)`);
    const choose = (id: string, sel: string, value: string) => page.eval(`window.__kx.choose(${JSON.stringify(id)}, ${JSON.stringify(sel)}, ${JSON.stringify(value)})`);
    const connected = async (id: string) => { const v = await view(id); return /session-dot \S/.test(v.dot) && !/connecting|alert|dormant|rebuilding/.test(v.dot); };
    /* 渲染层的模型清单先到（它和主进程起执行器前问的那次是两回事） */
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.composer-model-select option[value="${MODEL}"]') || true`), '模型清单', 10_000);
    await sleep(2000);

    /* ───── A：新建中、执行器还没起（本机起执行器前在等模型清单，拖 8 s） ───── */
    const spawnedBeforeA = jsonl('spawned.jsonl').length;
    const before = new Set(await ids());
    await page.eval(`(() => { document.querySelector('.new-session-btn').click(); return true; })()`);
    await waitFor(() => page.eval<boolean>(`!!document.querySelector('.permission-dialog .btn.allow')`), '新建对话框', 10_000);
    /* 对话框打开时先检测本机引擎（也会问一次清单）：等它回来，再让「起执行器前问清单」那一步慢下来 */
    await sleep(4000);
    fs.writeFileSync(path.join(sandbox, 'slow-list'), '');
    await page.eval(`(() => { Array.from(document.querySelectorAll('.permission-dialog .btn.allow')).pop().click(); return true; })()`);
    const A = await waitFor(async () => (await ids()).find((x) => !before.has(x)), '新建出来的那一行', 15_000);
    await choose(A, '.composer-agent-select', AGENT);
    await choose(A, '.composer-model-select', MODEL);
    const aNow = await view(A);
    assert.equal(aNow.agent, AGENT, 'A：选了马上显示新 agent');
    assert.equal(aNow.model, MODEL, 'A：选了马上显示新模型');
    assert.equal(jsonl('spawned.jsonl').length, spawnedBeforeA, `A：这时执行器确实还没起（测的就是这一段）：${JSON.stringify(jsonl('spawned.jsonl'))} ${mainLog().split(String.fromCharCode(10)).filter((l) => /new-session|model|engine/.test(l)).slice(-15).join(' || ')}`);
    fs.rmSync(path.join(sandbox, 'slow-list'));
    await waitFor(() => connected(A), 'A 建好', 60_000);
    await sleep(2000);
    const recA = readRec(A);
    assert.equal(recA.profile.kiroAgent, AGENT);
    assert.equal(recA.profile.model, MODEL);
    assert.equal(recA.profile.preferredModel, MODEL);
    assert.equal(jsonl('spawned.jsonl').length - spawnedBeforeA, 1, 'A：执行器只起了一次（没有先按旧的起、再切一次）');
    assert.equal(arg(argvOf(recA), '--agent'), AGENT, 'A：起出来就是选的 agent');
    assert.equal(arg(argvOf(recA), '--model'), MODEL, 'A：起出来就是选的模型');
    assert.ok(switchLines(A).some((l) => /field=agent phase=creating applied=at-create/.test(l)), `A 的日志：${switchLines(A).join(' | ')}`);
    assert.ok(switchLines(A).some((l) => /field=model phase=creating applied=at-create/.test(l)));

    /* ───── B / C：attach 在路上（session/load 拖 8 s）时选 ───── */
    /* spawnedBefore：点开 / 预热之前的进程数 —— 之后起的进程里只有最后那一个活着（之前的是被顶掉的那次挂载起的） */
    const duringConnect = async (id: string, label: string, spawnedBefore: number) => {
      await choose(id, '.composer-agent-select', AGENT);
      await choose(id, '.composer-model-select', MODEL);
      const now = await view(id);
      assert.equal(now.agent, AGENT, `${label}：下拉马上是新 agent：${JSON.stringify(now)}`);
      assert.equal(now.model, MODEL, `${label}：下拉马上是新模型：${JSON.stringify(now)}`);
      assert.equal(now.turnCard, false, `${label}：不说「这一轮还在跑」（没有一轮在跑）`);
      assert.equal(readRec(id).profile.kiroAgent, AGENT, `${label}：马上写进记录（按它重挂）`);
      assert.ok(!(await connected(id)), `${label}：还在连（选的时候 attach 在路上）`);
      assert.ok(mainLog().includes(`[pending-switch] superseded sessionId=${id} `), `${label}：正在挂的那次被顶掉（日志）`);
      await waitFor(async () => (await connected(id)) && (await view(id)).badges.length === 0, `${label} 连上`, 90_000);
      await sleep(3000);
      const rec = readRec(id);
      assert.equal(rec.profile.kiroAgent, AGENT, `${label}：记录里是新 agent`);
      assert.equal(rec.profile.model, MODEL, `${label}：记录里是新模型`);
      assert.equal(arg(argvOf(rec), '--agent'), AGENT, `${label}：执行器用的是新 agent`);
      assert.equal(arg(argvOf(rec), '--model'), MODEL, `${label}：执行器用的是新模型`);
      const since = jsonl('spawned.jsonl').slice(spawnedBefore);
      assert.equal(since.filter((s) => alive(s.pid)).length, 1, `${label}：只剩连上的那一个进程（被顶掉的那次起的都关了）`);
      assert.equal(since[since.length - 1].argv[since[since.length - 1].argv.indexOf('--agent') + 1], AGENT, `${label}：最后起的那个就是连上的（连上之后没再换执行器）`);
      const v = await view(id);
      assert.equal(v.agent, AGENT);
      assert.equal(v.model, MODEL);
      assert.ok(switchLines(id).some((l) => /field=agent phase=connecting applied=at-create/.test(l)), `${label} 的日志：${switchLines(id).join(' | ')}`);
      assert.ok(switchLines(id).some((l) => /field=model phase=connecting applied=at-create/.test(l)));
      /* 过一会儿再看：没有被谁按旧 profile 写回去 */
      await sleep(3000);
      assert.equal(readRec(id).profile.kiroAgent, AGENT, `${label}：过一会儿还是新 agent`);
      assert.equal(readRec(id).profile.model, MODEL);
    };

    /* B：点开一条休眠会话（只水化、不预热 —— 和 App 里 ids 为空的那次 sessions-restored 一样） */
    ctl({ loadDelayMs: 8000 });
    seed(DORMANT, '休眠的会话');
    await page.eval(`(() => { window.dispatchEvent(new CustomEvent('kirolex:sessions-restored', { detail: { ids: [], unarchived: [] } })); return true; })()`);
    await waitFor(() => page.eval<boolean>(`!!window.__kx.row(${JSON.stringify(DORMANT)})`), '休眠会话在侧栏', 30_000);
    await sleep(1000);
    assert.ok(!(await connected(DORMANT)), 'B：点开之前它没连着');
    const beforeB = jsonl('spawned.jsonl').length;
    await page.eval(`(() => { window.__kx.row(${JSON.stringify(DORMANT)}).click(); return true; })()`);
    await sleep(500);
    await duringConnect(DORMANT, 'B（连接中）', beforeB);

    /* C：恢复一条会话（和备份页恢复完做的一样：记录落盘，发 kirolex:sessions-restored → 水化 + 预热） */
    const RESTORED = 's_1796100000001_restor';
    seed(RESTORED, '恢复的会话');
    const beforeC = jsonl('spawned.jsonl').length;
    await page.eval(`(() => { window.dispatchEvent(new CustomEvent('kirolex:sessions-restored', { detail: { ids: [${JSON.stringify(RESTORED)}], unarchived: [] } })); return true; })()`);
    await waitFor(() => page.eval<boolean>(`!!window.__kx.row(${JSON.stringify(RESTORED)})`), '恢复的会话出现在侧栏', 30_000);
    await page.eval(`(() => { window.__kx.row(${JSON.stringify(RESTORED)}).click(); return true; })()`);
    await sleep(500);
    await duringConnect(RESTORED, 'C（恢复后连接中）', beforeC);
  } finally {
    await app.stop();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 上偶尔还占着 */ }
  }
});
