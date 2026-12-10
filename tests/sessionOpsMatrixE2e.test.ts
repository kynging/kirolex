import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchApp, waitFor, sleep, type LaunchedApp, type Cdp } from './helpers/electronCdp.ts';

/**
 * **新会话还在启动时对它做的操作：操作 × 阶段矩阵（真起应用）** ——
 * 用户 2026-12-10（Mac 标准版 1280aec）：「新会话还在启动（新建 / 连接中）时改不了名字，怀疑别的操作也做不了」。
 *
 * 跑的是构建好的整个应用（dist/：App / useAcp / Sidebar / ChatArea / preload / IPC / 主进程 / AcpClient），kiro 执行器换成
 * node + 假 ACP（tests/fixtures/sessionOpsFakeAcp.mjs：ctl.json 控制 session/new / session/load 拖多久；记下每个进程的
 * --model / --agent、每条会话挂在哪个进程上、权限请求有没有被自动批准）。模型 / agent 清单由沙盒里的 `chat` / `agent`
 * 两个小脚本给（主进程跑的是 `<kiro bin> chat --list-models` / `<kiro bin> agent list`，bin 是 node、cwd 是沙盒）。
 * 渲染层经 Chrome DevTools 协议点真的右键菜单、改名弹窗、输入框下的权限按钮 / 模型 / agent 下拉、消息上的 ⏰ 定时任务入口、
 * 新建对话框、消息上的「分叉」；主进程经 inspector 真的同步卡住。
 *
 * 阶段：
 *   pending     —— 分叉出来、还没发第一条消息（`pending_dup_*`，主进程那边还没有记录）；做完再发第一条，建出真 id；
 *   pendingRetry —— 分叉出来做完操作，第一次发消息时建失败（假 kiro 起不来），再发一次才建成；
 *   pendingSent —— 分叉会话的第一条消息已经发出、真 id 正在建（session/new 拖 12 s），侧栏那一行还是 pending id；
 *   creating    —— 新建对话框建的会话，acp:new-session 在路上（session/new 拖 12 s）；
 *   attaching   —— 点开一条休眠会话，attach 在路上（session/load 拖 10 s）；
 *   blocked     —— 主进程同步卡住 2.5 s，操作发生在卡住期间（IPC 排着）。
 * 操作：改名、置顶、移到项目、移出到未分组、归档、开「在其他电脑上同步」、改权限、改模型、改 agent、建定时任务、删除。
 * 每一格断言：界面马上反映出来；建成 / 连上后盘上 record.json 一致（模型 / agent / 权限还核对执行器：进程参数、权限请求是否被自动批准）；
 * 重启（重新水化）后仍然一致。
 * 做不了的格断言明确的说法：pending / pendingSent 上的归档、跨电脑同步 —— 菜单项在、置灰、title 说明「建好后再做」；
 * pending 上的定时任务 —— 会话里说「会话尚未创建」，不建任务。
 * creating × 定时任务没有这一格：定时任务的入口在一条消息上，刚建的空会话还没有消息。
 * 改模型 / 改 agent 在执行器换好之前，界面马上给的是「正在切换」（⏳，下拉锁住），下拉显示的是实际生效的那个 ——
 * 这是有意的（useAcp changeSessionModel：「Only the BACKEND decides what is in effect」，防下拉和执行器对不上）。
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

type Op = 'rename' | 'pin' | 'move' | 'unassign' | 'archive' | 'cross' | 'permission' | 'model' | 'agent' | 'schedule' | 'delete';
type Phase = 'pending' | 'pendingRetry' | 'pendingSent' | 'creating' | 'attaching' | 'blocked';
const PROJECT = 'Alpha';
const MODEL = 'claude-haiku-4.5';
const AGENT = 'reviewer';
/* 手动起的名字故意以 New Chat 开头：它也不能被当成「还没起名」、被建成时 / 自动起标题 / 重启后盖掉 */
const titleFor = (phase: Phase) => `New Chat for work-${phase}`;
const argFor = (op: Op, phase: Phase): string => (op === 'rename' ? titleFor(phase) : op === 'model' ? MODEL : op === 'agent' ? AGENT : PROJECT);
/** 每个阶段做哪些格（做不了的那几格另有断言，见上） */
const ALL: Op[] = ['rename', 'pin', 'move', 'unassign', 'archive', 'cross', 'permission', 'model', 'agent', 'schedule', 'delete'];
const OPS_FOR: Record<Phase, Op[]> = {
  pending: ALL.filter((o) => o !== 'archive' && o !== 'cross'),
  /* 分叉、改名 / 置顶，第一次建失败、再发一次才建成：改的那几样不能在失败的那一次里被「用掉」 */
  pendingRetry: ['rename', 'pin'],
  pendingSent: ALL.filter((o) => o !== 'archive' && o !== 'cross'),
  creating: ALL.filter((o) => o !== 'schedule'),
  attaching: ALL,
  blocked: ALL,
};

/** 页面里装一套小工具：按 data-session-id 找行 / 那一格、点右键菜单、改名、选下拉、读界面的样子 */
const PAGE_KIT = `(() => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const row = (id) => document.querySelector('.session-item[data-session-id="' + id + '"]');
  /* 分屏时每格一个输入框：取这条会话那一格（data-session-id）；没分屏时整页只有一个 */
  const paneRoot = (id) => (id ? document.querySelector('.chat-pane[data-session-id="' + id + '"]') : null) || (document.querySelector('.chat-pane') ? null : document);
  const pane = (sel, id) => paneRoot(id)?.querySelector(sel) || null;
  /* 点开一条会话，等它那一格出来 */
  const open = async (id, sel) => {
    row(id).click();
    for (let i = 0; i < 60; i++) { await wait(100); if (pane(sel || '.composer-input', id) && row(id)?.classList.contains('active')) return true; }
    throw new Error('opened ' + id + ' but its pane (' + (sel || '.composer-input') + ') did not show up');
  };
  const items = () => Array.from(document.querySelectorAll('.context-menu-item'));
  const ctx = async (id) => {
    const el = row(id);
    if (!el) throw new Error('no row ' + id);
    const r = el.getBoundingClientRect();
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.x + 12, clientY: r.y + 6 }));
    await wait(120);
  };
  const pick = async (pred, within) => {
    const scope = within ? Array.from(document.querySelectorAll(within + ' .context-menu-item')) : items();
    const el = scope.find((e) => pred(e.textContent || ''));
    if (!el) throw new Error('no menu item; have: ' + items().map((e) => e.textContent).join(' | '));
    el.click();
    await wait(120);
    return el;
  };
  const setInput = (el, v) => {
    const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const choose = async (id, sel, value) => {
    await open(id, sel);
    let el = pane(sel, id);
    for (let i = 0; i < 80 && (el.disabled || !Array.from(el.options).some((o) => o.value === value)); i++) { await wait(100); el = pane(sel, id); }
    if (el.disabled) throw new Error(sel + ' disabled: ' + el.title);
    if (!Array.from(el.options).some((o) => o.value === value)) throw new Error(value + ' not in ' + sel + ': ' + Array.from(el.options).map((o) => o.value).join(','));
    setInput(el, value);
    await wait(200);
  };
  const ops = {
    async rename(id, title) {
      await ctx(id); await pick((t) => t.includes('✏️'));
      const input = document.querySelector('.rename-popup-input');
      if (!input) throw new Error('no rename popup');
      input.value = title;
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await wait(120);
    },
    async pin(id) { await ctx(id); await pick((t) => t.includes('📌')); },
    async cross(id) { await ctx(id); await pick((t) => t.includes('🔗')); },
    async archive(id) { await ctx(id); await pick((t) => t.includes('🗄️')); },
    async move(id, project) {
      await ctx(id); await pick((t) => t.includes('🏷️') && t.includes('›'));
      await pick((t) => t.trim() === '🏷️ ' + project, '.context-submenu-panel');
    },
    async unassign(id) {
      await ctx(id); await pick((t) => t.includes('🏷️') && t.includes('›'));
      await pick((t) => t.includes('📥'), '.context-submenu-panel');
    },
    async delete(id) {
      await ctx(id); await pick((t) => t.includes('🗑️'));
      const ok = Array.from(document.querySelectorAll('.permission-dialog .btn.allow')).pop();
      if (ok) { ok.click(); await wait(120); }
    },
    async permission(id) {
      await open(id, '.composer-mode');
      const b = pane('.composer-mode', id);
      if (b.disabled) throw new Error('permission button disabled: ' + b.title);
      if (b.getAttribute('aria-pressed') !== 'true') b.click();
      await wait(200);
    },
    async model(id, value) { await choose(id, '.composer-model-select', value); },
    async agent(id, value) { await choose(id, '.composer-agent-select', value); },
    /* 消息上的 ⏰：真的打开「定时任务」对话框，按默认（每天）点「创建」 */
    async schedule(id) {
      await open(id, '.schedule-message-action');
      const btn = Array.from(paneRoot(id).querySelectorAll('.schedule-message-action')).filter((b) => !b.disabled).pop();
      if (!btn) throw new Error('no enabled ⏰ on a message');
      btn.click();
      for (let i = 0; i < 30 && !document.querySelector('.loop-dialog-start'); i++) await wait(100);
      const start = document.querySelector('.loop-dialog-start');
      if (!start) throw new Error('schedule dialog did not open');
      if (start.disabled) throw new Error('schedule dialog: ' + start.title);
      start.click();
      await wait(200);
    },
  };
  const view = (id) => {
    const el = row(id);
    if (!el) {
      const archivedGroup = Array.from(document.querySelectorAll('.project-group')).some((g) => /归档|Archived/.test(g.querySelector('.folder-name')?.textContent || ''));
      return { exists: false, archivedGroup };
    }
    const group = el.closest('.project-group')?.querySelector('.folder-name')?.textContent || '';
    const spans = Array.from(el.querySelectorAll(':scope > span'));
    const title = (spans.find((s) => s.getAttribute('style')?.includes('flex: 1')))?.textContent || '';
    const active = el.classList.contains('active');
    const modeBtn = active ? pane('.composer-mode', id) : null;
    return {
      exists: true, title, group, active,
      pinned: !!el.querySelector('.session-pin:not(.session-cross-device)'),
      cross: !!el.querySelector('.session-cross-device'),
      schedule: !!el.querySelector('.session-schedule'),
      dot: el.querySelector('.session-dot')?.className || '',
      permission: modeBtn ? (modeBtn.getAttribute('aria-pressed') === 'true' ? 'auto-approve' : 'ask') : undefined,
      model: active ? pane('.composer-model-select', id)?.value : undefined,
      agent: active ? pane('.composer-agent-select', id)?.value : undefined,
      switching: active ? !!pane('.composer-agent-spinner', id) : undefined,
      notice: active ? (pane('.chat-error-banner-text', id)?.textContent || '') : undefined,
      dialogOpen: !!document.querySelector('.loop-dialog'),
    };
  };
  const menuState = async (id, pred) => {
    await ctx(id);
    const el = items().find((e) => pred(e.textContent || ''));
    const out = el ? { present: true, disabled: el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true', title: el.getAttribute('title') || '' } : { present: false };
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    document.body.click();
    await wait(120);
    return out;
  };
  /* 收起的分组（项目 / 已归档）展开：收起时组里的行不渲染 */
  const expandAll = async () => {
    for (const h of Array.from(document.querySelectorAll('.project-header'))) {
      if ((h.querySelector('.folder-arrow')?.textContent || '').includes('▶')) { h.click(); await wait(80); }
    }
    return true;
  };
  window.__kx = { wait, row, pane, paneRoot, open, expandAll, ctx, pick, setInput, ops, view, menuState, snaps: {} };
  return true;
})()`;

test('真起应用：pending / 首条已发正在建 / 新建 / 连接 / 主进程卡住期间对会话做的每一种操作 —— 界面马上反映、建成后盘上和执行器一致、重启后仍然一致',
  { skip: !fs.existsSync(electronExe) && `没有 Electron：${electronExe}`, timeout: 25 * 60_000 }, async () => {
  ensureBuilt();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-ops-matrix-'));
  const sandbox = path.join(root, 'cwd');
  const home = path.join(root, 'home');
  const kx = path.join(home, '.kirolex');
  const sessionsDir = path.join(kx, 'sessions');
  const schedulesDir = path.join(kx, 'schedules');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.copyFileSync(path.join(repo, 'tests', 'fixtures', 'sessionOpsFakeAcp.mjs'), path.join(sandbox, 'acp'));
  /* 模型 / agent 清单：主进程跑 `node chat --list-models --format json` / `node agent list`（cwd = 沙盒） */
  fs.writeFileSync(path.join(sandbox, 'chat'), `if (!process.argv.includes('--list-models')) {
    /* 一次性调用（起标题 / 建议）：起标题就给一个名字 —— 手动改过名的会话不该被它盖掉 */
    process.stdout.write(process.argv.some((a) => a.includes('chat title')) ? 'Auto Named Topic\\n' : '\\n');
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ models: [
    { model_id: 'claude-opus-5', model_name: 'Claude Opus 5' },
    { model_id: 'claude-sonnet-4.5', model_name: 'Claude Sonnet 4.5' },
    { model_id: ${JSON.stringify(MODEL)}, model_name: 'Claude Haiku 4.5' },
  ] }));\n`);
  fs.writeFileSync(path.join(sandbox, 'agent'), `process.stdout.write('* kiro_default        (Built-in)    Default agent\\n  ${AGENT}            Global        Reviews code\\n');\n`);
  const ctl = (c: object) => fs.writeFileSync(path.join(sandbox, 'ctl.json'), JSON.stringify({ mode: 'ok', ...c }));
  ctl({});
  fs.writeFileSync(path.join(kx, 'config.json'), JSON.stringify({ localBins: { kiro: process.execPath }, executorCap: 64 }, null, 2));

  /* 种子：项目 Alpha 里一条、未分组一条（分叉用：移出 / 移入各从一条分），attaching / blocked 两组各一排休眠会话 */
  const old = Date.now() - 3 * 24 * 3600_000;
  const seed = (id: string, title: string, projectId?: string) => {
    fs.mkdirSync(path.join(sessionsDir, id), { recursive: true });
    fs.writeFileSync(path.join(sessionsDir, id, 'record.json'), JSON.stringify({
      schemaVersion: 1, id, createdAt: old, updatedAt: old, title,
      profile: { model: 'claude-sonnet-4.5', preferredModel: 'claude-sonnet-4.5', permissionMode: 'ask', ...(projectId ? { projectId } : {}) }, executorState: 'detached',
    }));
    fs.writeFileSync(path.join(sessionsDir, id, 'transcript.jsonl'), [
      { id: `${id}_m0`, ts: old, role: 'user', content: `${title} 的第一个问题` },
      { id: `${id}_m1`, ts: old + 1000, role: 'assistant', content: `${title} 的回答。` },
    ].map((m) => JSON.stringify(m)).join('\n') + '\n');
  };
  const SEED = 's_1796000000000_seed01';
  const SEED_FREE = 's_1796000000001_seed02';
  seed(SEED, '种子会话', PROJECT);
  seed(SEED_FREE, '未分组的种子');
  const seededId = (phase: 'attaching' | 'blocked', op: Op) => `s_17960000${phase === 'attaching' ? '1' : '2'}${String(ALL.indexOf(op)).padStart(4, '0')}_${phase.slice(0, 3)}${op.slice(0, 3)}`;
  for (const phase of ['attaching', 'blocked'] as const) {
    for (const op of ALL) seed(seededId(phase, op), `${phase}-${op}`, op === 'unassign' ? PROJECT : undefined);
  }

  const readRec = (id: string): any => { try { return JSON.parse(fs.readFileSync(path.join(sessionsDir, id, 'record.json'), 'utf8')); } catch { return null; } };
  const jsonl = (name: string): any[] => { try { return fs.readFileSync(path.join(sandbox, name), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  /** 这条会话现在挂在哪个进程上（最后一次 new / load 它的那个），那个进程的命令行参数 */
  const argvOf = (rec: any): string[] | null => {
    const cli = rec?.cliSessionId;
    if (!cli) return null;
    /* 只看还活着的进程：被换下来的那个可能还在把拖着的 session/load 应答写进来（晚于接替它的那个），它已经不是这条会话的执行器了 */
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const last = jsonl('sessions.jsonl').filter((e) => e.sessionId === cli && alive(e.pid)).pop();
    return last ? (jsonl('spawned.jsonl').find((s) => s.pid === last.pid)?.argv || null) : null;
  };
  const argValue = (argv: string[] | null, flag: string): string | undefined => { if (!argv) return undefined; const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const jobsFor = (id: string): number => {
    try { return fs.readdirSync(schedulesDir).filter((f) => fs.readFileSync(path.join(schedulesDir, f), 'utf8').includes(`"sessionId":"${id}"`) || fs.readFileSync(path.join(schedulesDir, f), 'utf8').includes(`"sessionId": "${id}"`)).length; } catch { return 0; }
  };
  const sessionDirs = (): Set<string> => new Set(fs.readdirSync(sessionsDir));

  /** 每一格要的结果：盘上记录（+ 执行器）+ 界面 */
  const diskOk = (op: Op, phase: Phase, id: string, rec: any): string | null => {
    if (op === 'delete') return rec ? '删掉了，盘上还在' : null;
    if (op === 'schedule' && phase === 'pending') return jobsFor(id) === 0 ? null : '还没建好的会话上建出了定时任务';
    if (!rec) return '盘上没有记录';
    switch (op) {
      case 'rename': return rec.title === titleFor(phase) ? null : `title=${rec.title}`;
      case 'pin': return rec.pinned === true ? null : `pinned=${rec.pinned}`;
      case 'move': return rec.profile?.projectId === PROJECT ? null : `projectId=${rec.profile?.projectId}`;
      case 'unassign': return !rec.profile?.projectId ? null : `projectId=${rec.profile?.projectId}`;
      case 'archive': return rec.archived === true ? null : `archived=${rec.archived}`;
      case 'cross': return rec.crossDevice === true ? null : `crossDevice=${rec.crossDevice}`;
      case 'permission': return rec.profile?.permissionMode === 'auto-approve' ? null : `permissionMode=${rec.profile?.permissionMode}`;
      case 'model': {
        if (rec.profile?.model !== MODEL || rec.profile?.preferredModel !== MODEL) return `model=${rec.profile?.model} preferred=${rec.profile?.preferredModel}`;
        const m = argValue(argvOf(rec), '--model');
        return m === MODEL ? null : `执行器的 --model=${m}（${id} cli=${rec.cliSessionId} argv=${JSON.stringify(argvOf(rec))}）`;
      }
      case 'agent': {
        if (rec.profile?.kiroAgent !== AGENT) return `kiroAgent=${rec.profile?.kiroAgent}`;
        const a = argValue(argvOf(rec), '--agent');
        return a === AGENT ? null : `执行器的 --agent=${a}`;
      }
      case 'schedule': return jobsFor(id) === 1 ? null : `定时任务 ${jobsFor(id)} 个`;
    }
    return null;
  };
  /** `immediate`：操作之后马上（还在新建 / 连接 / 卡住）；否则是建好 / 重启之后 */
  const uiOk = (op: Op, phase: Phase, v: any, immediate: boolean): string | null => {
    if (op === 'delete') return v.exists ? '删掉了，侧栏还在' : null;
    if (op === 'archive') return (!v.exists && v.archivedGroup) || /归档|Archived/.test(v.group || '') ? null : `archive: ${JSON.stringify(v)}`;
    if (!v.exists) return '侧栏里没有这一行';
    switch (op) {
      case 'rename': return v.title === titleFor(phase) ? null : `title=${v.title}`;
      case 'pin': return v.pinned ? null : 'no 📌';
      case 'move': return v.group === PROJECT ? null : `group=${v.group}`;
      case 'unassign': return v.group !== PROJECT ? null : `group=${v.group}`;
      case 'cross': return v.cross ? null : 'no 🔗';
      case 'permission': return v.permission === 'auto-approve' ? null : `permission=${v.permission}`;
      case 'model':
      case 'agent': {
        const now = op === 'model' ? v.model : v.agent;
        const want = op === 'model' ? MODEL : AGENT;
        if (now === want) return null;
        /* 执行器还没换好：马上给的是「正在切换」⏳（见文件头） */
        return immediate && v.switching ? null : `${op}=${now} switching=${v.switching}`;
      }
      case 'schedule':
        if (phase === 'pending') return immediate ? (/尚未创建|not been created/.test(v.notice || '') ? null : `没有说明：notice=${v.notice}`) : null;
        if (immediate) return v.dialogOpen ? '定时任务对话框没关' : null;
        return v.schedule ? null : 'no ⏰';
    }
    return null;
  };

  const failures: string[] = [];
  const cell = (phase: Phase, op: Op, when: string, problem: string | null) => { if (problem) failures.push(`[${phase} × ${op}] ${when}: ${problem}`); };
  /** 每一格最后落在哪条会话上（pending / pendingSent 的是建出来的真 id） */
  const cells: Array<{ phase: Phase; op: Op; id: string }> = [];

  let app: LaunchedApp = await launchApp({ repoDir: repo, sandbox, home });
  const dumpOnFail = () => { if (failures.length && process.env.KX_E2E_DUMP) fs.writeFileSync(process.env.KX_E2E_DUMP, failures.join('\n') + '\n----\n' + app.output()); };
  try {
    let page: Cdp = await app.page();
    const kit = async () => { await waitFor(() => page.eval<boolean>(`!!document.querySelector('.new-session-btn')`), '侧栏', 90_000); await page.eval(PAGE_KIT); };
    const expand = () => page.eval(`window.__kx.expandAll()`);
    await kit();
    const view = async (id: string) => { await expand(); return page.eval<any>(`window.__kx.view(${JSON.stringify(id)})`); };
    const ids = () => page.eval<string[]>(`Array.from(document.querySelectorAll('.session-item')).map((e) => e.dataset.sessionId)`);
    /* 做不了（菜单里没有这一项 / 按钮置灰 / 下拉里没有）也算这一格失败，不让整个测试在这里停下 */
    const run = async (op: Op, id: string, phase: Phase) => {
      try { await page.eval(`window.__kx.ops.${op}(${JSON.stringify(id)}, ${JSON.stringify(argFor(op, phase))})`); }
      catch (err) { cell(phase, op, '做这个操作', String((err as any)?.message || err)); }
    };
    const fork = async (from: string): Promise<string> => {
      await page.eval(`window.__kx.open(${JSON.stringify(from)}, '.message-action-btn')`);
      const forkBtns = `Array.from(window.__kx.paneRoot(${JSON.stringify(from)}).querySelectorAll('button.message-action-btn')).filter((b) => /分叉|Fork/.test(b.title || ''))`;
      await waitFor(() => page.eval<boolean>(`${forkBtns}.length > 0`), '分叉按钮', 30_000);
      const before = new Set(await ids());
      await page.eval(`(() => { ${forkBtns}.pop().click(); return true; })()`);
      const pid = await waitFor(async () => (await ids()).find((x) => !before.has(x) && x.startsWith('pending_')), '分叉出来的 pending 行', 15_000);
      await sleep(300);
      return pid;
    };
    const typeIn = async (id: string, text: string) => {
      await page.eval(`window.__kx.open(${JSON.stringify(id)})`);
      await page.eval(`(() => { window.__kx.pane('.composer-input', ${JSON.stringify(id)}).focus(); return true; })()`);
      await page.send('Input.insertText', { text });
      await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    };
    /* 发第一条消息：等主进程开始建真 id（它的目录出现），返回真 id */
    const sendFirst = async (pid: string, label: string): Promise<string> => {
      const before = sessionDirs();
      await typeIn(pid, `${label} 的第一条消息`);
      return waitFor(() => [...sessionDirs()].find((d) => !before.has(d) && d.startsWith('s_')), `${label}：开始建真 id`, 30_000);
    };
    await waitFor(async () => (await view(SEED)).exists, '种子会话出现在侧栏', 60_000);

    /* ───── pending：分叉出来、还没发第一条消息；做完再发第一条 ───── */
    const pendingCells: Array<{ op: Op; pid: string }> = [];
    for (const op of OPS_FOR.pending) {
      const pid = await fork(op === 'move' ? SEED_FREE : SEED);
      await run(op, pid, 'pending');
      cell('pending', op, '操作之后马上（还没发第一条）', uiOk(op, 'pending', await view(pid), true));
      pendingCells.push({ op, pid });
    }
    /* 分叉会话上做不了的：菜单里在、置灰、title 说明原因（pending / 首条已发都一样） */
    {
      const pid = await fork(SEED);
      for (const [op, icon] of [['archive', '🗄️'], ['cross', '🔗']] as const) {
        const st = await page.eval<any>(`window.__kx.menuState(${JSON.stringify(pid)}, (t) => t.includes(${JSON.stringify(icon)}))`);
        cell('pending', op, '菜单项（建好后再做）', st.present && st.disabled && /建好|created/.test(st.title) ? null : `menu=${JSON.stringify(st)}`);
      }
    }
    for (const p of pendingCells) {
      if (p.op === 'delete' || p.op === 'schedule') { cells.push({ phase: 'pending', op: p.op, id: p.pid }); continue; }
      cells.push({ phase: 'pending', op: p.op, id: await sendFirst(p.pid, `pending-${p.op}`) });
    }

    /* ───── pendingRetry：分叉、做完操作，第一次建失败，再发一次建成 ───── */
    for (const op of OPS_FOR.pendingRetry) {
      const pid = await fork(SEED);
      await run(op, pid, 'pendingRetry');
      cell('pendingRetry', op, '操作之后马上（还没发第一条）', uiOk(op, 'pendingRetry', await view(pid), true));
      ctl({ mode: 'fail' });
      const failedId = await sendFirst(pid, `pendingRetry-${op}-第一次`);
      /* 第一次建失败：会话里说了原因，侧栏那一行还是 pending */
      await waitFor(async () => { const v = await view(pid); return v.exists && !!v.notice; }, `pendingRetry-${op} 第一次建失败`, 120_000);
      cell('pendingRetry', op, '第一次建失败之后', (await view(pid)).exists ? null : 'pending 那一行没了');
      ctl({});
      const before = sessionDirs();
      await typeIn(pid, `pendingRetry-${op} 再发一次`);
      const realId = await waitFor(() => [...sessionDirs()].find((d) => !before.has(d) && d.startsWith('s_') && d !== failedId), `pendingRetry-${op}：再建一次`, 30_000);
      cells.push({ phase: 'pendingRetry', op, id: realId });
    }

    /* ───── pendingSent：分叉会话第一条已经发出、真 id 正在建（session/new 拖 12 s），这时对 pending 那一行做操作 ───── */
    ctl({ newDelayMs: 12_000 });
    for (const op of OPS_FOR.pendingSent) {
      const pid = await fork(op === 'move' ? SEED_FREE : SEED);
      const realId = await sendFirst(pid, `pendingSent-${op}`);
      await run(op, pid, 'pendingSent');
      cell('pendingSent', op, '操作之后马上（第一条已发、还在建）', uiOk(op, 'pendingSent', await view(pid), true));
      cells.push({ phase: 'pendingSent', op, id: realId });
    }
    {
      const pid = await fork(SEED);
      await sendFirst(pid, 'pendingSent-menu');
      for (const [op, icon] of [['archive', '🗄️'], ['cross', '🔗']] as const) {
        const st = await page.eval<any>(`window.__kx.menuState(${JSON.stringify(pid)}, (t) => t.includes(${JSON.stringify(icon)}))`);
        cell('pendingSent', op, '菜单项（建好后再做）', st.present && st.disabled && /建好|created/.test(st.title) ? null : `menu=${JSON.stringify(st)}`);
      }
    }

    /* ───── creating：session/new 拖 12 s，每建一条就马上对它做一个操作 ───── */
    for (const op of OPS_FOR.creating) {
      const before = new Set(await ids());
      await page.eval(`(() => { document.querySelector('.new-session-btn').click(); return true; })()`);
      await waitFor(() => page.eval<boolean>(`!!document.querySelector('.permission-dialog .btn.allow')`), '新建对话框', 10_000);
      if (op === 'unassign') {
        /* 要先在项目里：建在 Alpha 里 */
        await page.eval(`(() => { const s = document.querySelector('.permission-dialog select'); window.__kx.setInput(s, ${JSON.stringify(PROJECT)}); return true; })()`);
        await sleep(150);
      }
      await page.eval(`(() => { Array.from(document.querySelectorAll('.permission-dialog .btn.allow')).pop().click(); return true; })()`);
      const id = await waitFor(async () => (await ids()).find((x) => !before.has(x)), '新建出来的那一行', 15_000);
      await sleep(200);
      await run(op, id, 'creating');
      cell('creating', op, '操作之后马上（还在新建）', uiOk(op, 'creating', await view(id), true));
      cells.push({ phase: 'creating', op, id });
    }

    /* ───── attaching：session/load 拖 10 s，点开一条休眠会话（attach 在路上）马上做操作 ───── */
    ctl({ loadDelayMs: 10_000 });
    for (const op of OPS_FOR.attaching) {
      const id = seededId('attaching', op);
      await waitFor(async () => (await view(id)).exists, `种子 ${id}`, 30_000);
      await page.eval(`(() => { window.__kx.row(${JSON.stringify(id)}).click(); return true; })()`);
      await sleep(300);
      await run(op, id, 'attaching');
      cell('attaching', op, '操作之后马上（还在连接）', uiOk(op, 'attaching', await view(id), true));
      cells.push({ phase: 'attaching', op, id });
    }
    ctl({});

    /* ───── blocked：主进程同步卡住 2.5 s，操作在卡住期间发生（渲染层自己的计时器触发，IPC 排着） ───── */
    const main = await app.main();
    for (const op of OPS_FOR.blocked) {
      const id = seededId('blocked', op);
      await waitFor(async () => (await view(id)).exists, `种子 ${id}`, 30_000);
      /* 输入框下的那几样要先点开那条会话：卡住之前点开、连上 */
      if (op === 'permission' || op === 'model' || op === 'agent' || op === 'schedule') {
        await page.eval(`window.__kx.open(${JSON.stringify(id)}, '.composer-mode')`);
        await waitFor(async () => /\b(idle|warm)\b/.test((await view(id)).dot), `${id} 连上`, 60_000);
      }
      await page.eval(`(() => {
        setTimeout(async () => {
          try { await window.__kx.ops.${op}(${JSON.stringify(id)}, ${JSON.stringify(argFor(op, 'blocked'))}); } catch (e) { window.__kx.snaps[${JSON.stringify(id)}] = { error: String(e) }; return; }
          window.__kx.snaps[${JSON.stringify(id)}] = window.__kx.view(${JSON.stringify(id)});
        }, 300);
        return true;
      })()`);
      await main.eval(`(() => { const t = Date.now(); while (Date.now() - t < 2500) {} return true; })()`);
      const snap = await waitFor(() => page.eval<any>(`window.__kx.snaps[${JSON.stringify(id)}]`), `${op} 的快照`, 15_000);
      cell('blocked', op, '主进程卡住期间（界面上马上）', snap.error ? snap.error : uiOk(op, 'blocked', snap, true));
      cells.push({ phase: 'blocked', op, id });
    }

    /* ───── 建成 / 连上之后：界面、盘上、执行器 ───── */
    ctl({});
    await sleep(16_000);   // 拖着的 session/new / session/load 都回来了，建好后接着切的模型 / agent 也换好了
    const check = async (when: string) => {
      for (const c of cells) {
        if (c.phase === 'pending' && (c.op === 'schedule' || c.op === 'delete') && when === '重启之后') continue;   // 从来没建出来：重启后无从查起
        const needsPane = c.op === 'permission' || c.op === 'model' || c.op === 'agent';
        if (needsPane) {
          await page.eval(`window.__kx.open(${JSON.stringify(c.id)}, '.composer-mode')`).catch(() => {});
          /* 连上了（重启之后要等它重新挂上）、也换好了，再看执行器 —— 不然读到的是上一个进程 */
          await waitFor(async () => { const v = await view(c.id); return v.exists && !v.switching && !/connecting|alert|dormant|rebuilding/.test(v.dot); }, `${c.phase}-${c.op} 连上并换好`, 60_000).catch(() => {});
        }
        cell(c.phase, c.op, `${when}的界面`, uiOk(c.op, c.phase, await view(c.id), false));
        cell(c.phase, c.op, `${when}的 record.json`, diskOk(c.op, c.phase, c.id, readRec(c.id)));
      }
    };
    await check('建成 / 连上之后');
    /* 权限：客户端真的是「自动」—— 让执行器请求一次权限，看它有没有被自动批准（没有人点） */
    for (const c of cells.filter((x) => x.op === 'permission')) {
      const mark = `PERM-${c.phase}`;
      await typeIn(c.id, `请跑一下测试 ${mark}`);
      const got = await waitFor(() => jsonl('permissions.jsonl').find((e) => e.mark === mark), `${mark} 的权限请求`, 60_000).catch(() => null);
      cell(c.phase, 'permission', '执行器的权限（请求一次权限）', got?.outcome === 'auto-allowed' ? null : `outcome=${got?.outcome}`);
    }

    /* ───── 重启：重新水化之后 ───── */
    await app.stop();
    await sleep(1000);
    app = await launchApp({ repoDir: repo, sandbox, home });
    page = await app.page();
    await kit();
    await waitFor(async () => (await view(SEED)).exists, '重启后侧栏', 60_000);
    await sleep(2000);
    for (const c of cells.filter((x) => x.op === 'rename')) {
      const before = jsonl('prompts.jsonl').length;
      await typeIn(c.id, `重启之后再聊一句 ${c.phase}`);
      await waitFor(() => jsonl('prompts.jsonl').length > before, `${c.phase}-rename 重启后那一轮`, 60_000).catch(() => {});
    }
    await sleep(4000);   // 每轮结束时的自动起标题（Auto Named Topic）有机会跑完
    await check('重启之后');
    dumpOnFail();
    assert.deepEqual(failures, [], `失败的格：\n${failures.join('\n')}`);
  } finally {
    dumpOnFail();
    await app.stop();
    /* 失败时留着沙盒（主进程日志在 home/.kirolex/logs、假执行器的记录在 cwd/*.jsonl），路径写进报错 */
    if (failures.length) process.stderr.write(`沙盒留着：${root}\n`);
    else try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* Windows 上偶尔还占着 */ }
  }
});
