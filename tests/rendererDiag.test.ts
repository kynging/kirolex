import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { formatCtxMenuLine, formatRendererLagLine, idList, menuItemLabel, sanitizeRendererDiag } from '../src/main/rendererDiag.ts';
import { RENDERER_LAG_THRESHOLD_MS, currentRendererPhase, noteSetSessions, setRendererPhaseSource, startRendererLagMonitor } from '../src/renderer/rendererLag.ts';

/**
 * 渲染层诊断（「新会话还在启动时右键菜单点不动」，Mac，2026-12-10）：`[rendererlag]` / `[ctxmenu]` 的格式、主进程那边的过滤、
 * longtask 监控只记 ≥ 200ms 的、带阶段；以及接线（IPC 三处、菜单 no-drag、[mainlag] 不分平台）。
 */
const repo = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(repo, p), 'utf8');

test('sanitizeRendererDiag：scope 只认白名单，一行、限长', () => {
  assert.deepEqual(sanitizeRendererDiag({ scope: 'ctxmenu', line: 'open id=s_1' }), { scope: 'ctxmenu', line: 'open id=s_1' });
  assert.deepEqual(sanitizeRendererDiag({ scope: 'rendererlag', line: 'blocked=300\n[mainlag] fake' }), { scope: 'rendererlag', line: 'blocked=300 [mainlag] fake' });
  assert.equal(sanitizeRendererDiag({ scope: 'mainlag', line: 'x' }), null);
  assert.equal(sanitizeRendererDiag({ scope: 'ctxmenu', line: 42 }), null);
  assert.equal(sanitizeRendererDiag({ scope: 'ctxmenu', line: '   ' }), null);
  assert.equal(sanitizeRendererDiag(null), null);
  assert.equal(sanitizeRendererDiag({ scope: 'ctxmenu', line: 'x'.repeat(5000) })!.line.length, 400);
});

test('[rendererlag] 那一行：卡了多久 + 当前会话 / 正在新建 / 正在连接 / 最近一次 setSessions 的来源和多久以前', () => {
  assert.equal(
    formatRendererLagLine(412.6, { current: 's_a', creating: ['s_new'], attaching: ['s_b', 's_c'], setSessions: { src: 'hydrate', at: 1000 } }, 1850),
    'blocked=413 current=s_a creating=s_new attaching=s_b,s_c setSessions=hydrate@-850ms',
  );
  assert.equal(formatRendererLagLine(250, { current: null, creating: [], attaching: [], setSessions: null }, 0),
    'blocked=250 current=- creating=- attaching=- setSessions=-');
  assert.equal(idList(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']), 'a,b,c,d,e,f,+2');
});

test('[ctxmenu] 那几行：open / pointerdown / click / closed', () => {
  assert.equal(formatCtxMenuLine('open', { id: 's_1', extra: { at: '120,400', top: 6, h: 452.4 } }), 'open id=s_1 at=120,400 top=6 h=452');
  assert.equal(formatCtxMenuLine('pointerdown', { id: 's_1', item: '✏️  重命名\n', extra: { delay: 3.4, disabled: undefined } }), 'pointerdown item="✏️ 重命名" id=s_1 delay=3');
  assert.equal(formatCtxMenuLine('click', { id: 's_1', item: '🗄️ 归档', extra: { disabled: true } }), 'click item="🗄️ 归档" id=s_1 disabled=true');
  assert.equal(formatCtxMenuLine('closed', { id: 's_1', reason: 'session-gone' }), 'closed reason=session-gone id=s_1');
  assert.equal(menuItemLabel('x'.repeat(100)).length, 42);
});

test('longtask 监控：只记 ≥ 200ms 的，带上那一刻的阶段；不支持 longtask 的环境什么也不做', () => {
  let cb: ((list: any) => void) | null = null;
  let observed: any = null;
  let disconnected = false;
  class FakeObserver {
    static supportedEntryTypes = ['longtask'];
    constructor(fn: (list: any) => void) { cb = fn; }
    observe(o: any) { observed = o; }
    disconnect() { disconnected = true; }
  }
  const lines: string[] = [];
  setRendererPhaseSource(() => ({ current: 's_cur', creating: ['s_new'], attaching: ['s_x'] }));
  noteSetSessions('event:session-ready', 5000);
  const stop = startRendererLagMonitor({ Observer: FakeObserver, log: (l) => lines.push(l), now: () => 5300 });
  assert.deepEqual(observed, { type: 'longtask' });
  cb!({ getEntries: () => [{ duration: 120 }, { duration: RENDERER_LAG_THRESHOLD_MS }, { duration: 640 }] });
  assert.deepEqual(lines, [
    'blocked=200 current=s_cur creating=s_new attaching=s_x setSessions=event:session-ready@-300ms',
    'blocked=640 current=s_cur creating=s_new attaching=s_x setSessions=event:session-ready@-300ms',
  ]);
  stop();
  assert.ok(disconnected);
  /* 阶段取值函数抛错：照样记（按空的） */
  setRendererPhaseSource(() => { throw new Error('boom'); });
  assert.deepEqual(currentRendererPhase().creating, []);
  setRendererPhaseSource(null);

  class NoLongtask { static supportedEntryTypes = ['paint']; constructor() { throw new Error('不该被 new'); } }
  assert.doesNotThrow(() => startRendererLagMonitor({ Observer: NoLongtask, log: () => {} })());
  assert.doesNotThrow(() => startRendererLagMonitor({ Observer: undefined as any, log: () => {} })());
});

test('接线：IPC 三处、useAcp 起监控 + 登记阶段、setSessions 记来源、侧栏菜单记日志、菜单 no-drag、[mainlag] 不分平台', () => {
  const index = read('src/main/index.ts');
  assert.match(index, /ipcMain\.on\('app:renderer-diag'[\s\S]{0,200}sanitizeRendererDiag\(d\)/);
  /* [mainlag] 在所有平台上都开（macOS 也一样）：启动监控那一行不在任何 platform 判断里 */
  const lagStart = index.indexOf("createLagMonitor({ log: (line) => logger.warn('mainlag', line) }).start();");
  assert.ok(lagStart > 0);
  assert.doesNotMatch(index.slice(lagStart - 200, lagStart), /process\.platform/);
  assert.match(read('src/main/preload.ts'), /logRendererDiag: \(d[^)]*\) => ipcRenderer\.send\('app:renderer-diag', d\)/);

  const acp = read('src/renderer/hooks/useAcp.ts');
  assert.match(acp, /startRendererLagMonitor\(\)/);
  assert.match(acp, /setRendererPhaseSource\(\(\) => \(\{[\s\S]{0,200}creatingRef\.current[\s\S]{0,100}connectingRef\.current/);
  /* setSessions 包了一层（记来源），不是 useState 直接给的那个；水化 / 新建换真 id 这几处带上来源 */
  assert.match(acp, /const \[sessions, setSessionsState\] = useState/);
  assert.match(acp, /const setSessions = useCallback\(\(next: SetStateAction<Session\[\]>, src: string = 'other'\) => \{\s*noteSetSessions\(src\);\s*setSessionsState\(next\);/);
  assert.match(acp, /\}, 'hydrate'\);/);
  assert.match(acp, /, 'create:real-id'\);/);

  const sidebar = read('src/renderer/components/Sidebar.tsx');
  assert.match(sidebar, /<Menu x=\{contextMenu\.x\} y=\{contextMenu\.y\} logId=\{ctxSession\.id\}>/);
  assert.match(sidebar, /onPointerDownCapture=\{logId \? \(e\) => logItem\('pointerdown', e\)/);
  assert.match(sidebar, /onClickCapture=\{logId \? \(e\) => logItem\('click', e\)/);
  assert.match(sidebar, /reason: 'outside-click'/);
  assert.match(sidebar, /reason: 'session-gone'/);

  const css = read('src/renderer/styles/global.css');
  assert.match(css, /\n\.context-menu \{\n  -webkit-app-region: no-drag;/);
  assert.match(css, /\n\.context-submenu-panel \{\n  -webkit-app-region: no-drag;/);
});
