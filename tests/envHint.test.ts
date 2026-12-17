import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { envHintView, formatMb, ignoredFor, withIgnored, scanMode } from '../src/renderer/envHint.ts';
import { pickMoveRels } from '../src/main/envFiles.ts';

/* 会话里「files 里有 N MB 编程环境，已不备份；[移到环境目录] [忽略]」那条提示 */
const MB = 1024 * 1024;
const scan = {
  entries: [
    { rel: '.venv', kind: 'dir' as const, bytes: 120 * MB, files: 3000 },
    { rel: 'AWSCLIV2.pkg', kind: 'file' as const, bytes: 60 * MB, files: 1 },
  ],
  bytes: 180 * MB,
  files: 3001,
};

test('大小统计：合计没被忽略的条目，按 MB 显示', () => {
  const v = envHintView(scan, []);
  assert.equal(v.show, true);
  assert.equal(v.count, 2);
  assert.equal(v.mb, '180');
  assert.equal(formatMb(1.25 * MB), '1.3');
  assert.equal(formatMb(100), '0.1', '有东西就不显示 0');
  assert.equal(formatMb(0), '0');
});

test('忽略：按会话记当时的路径；之后冒出新的才再提示', () => {
  let raw: string | null = null;
  raw = withIgnored(raw, 's1', ['.venv', 'AWSCLIV2.pkg']);
  assert.deepEqual(ignoredFor(raw, 's1'), ['.venv', 'AWSCLIV2.pkg']);
  assert.deepEqual(ignoredFor(raw, 's2'), []);
  assert.equal(envHintView(scan, ignoredFor(raw, 's1')).show, false);
  const grown = { ...scan, entries: [...scan.entries, { rel: 'web/node_modules', kind: 'dir' as const, bytes: 5 * MB, files: 10 }] };
  const v = envHintView(grown, ignoredFor(raw, 's1'));
  assert.equal(v.show, true);
  assert.equal(v.count, 1);
  assert.equal(v.mb, '5.0');
  assert.deepEqual(ignoredFor('not json', 's1'), []);
  assert.equal(envHintView(null, []).show, false);
});

test('接线：ChatArea 挂了提示，按钮走 envFilesMove，preload / 主进程有这两条 IPC', () => {
  const src = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
  assert.match(src('renderer', 'components', 'ChatArea.tsx'), /<EnvFilesHint\b/);
  const hint = src('renderer', 'components', 'EnvFilesHint.tsx');
  assert.match(hint, /envFilesMove\(/);
  assert.match(hint, /envFilesScan\(/);
  assert.match(src('main', 'preload.ts'), /'acp:env-files-scan'/);
  assert.match(src('main', 'preload.ts'), /'acp:env-files-move'/);
  const M = src('main', 'index.ts');
  assert.match(M, /ipcMain\.handle\('acp:env-files-scan'/);
  assert.match(M, /ipcMain\.handle\('acp:env-files-move'/);
});

test('源码断言：本机和远程两种会话说明里都含环境目录规则和实际路径', () => {
  const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  /* 本机：workdirNoteFor 拼进 envRuleText(这条会话的环境目录) */
  const local = M.slice(M.indexOf('function workdirNoteFor('), M.indexOf('function workdirNoteFor(') + 1500);
  assert.match(local, /envRuleText\(sessionEnvsDir\(sessionId\)/);
  assert.match(M, /function sessionEnvsDir\(sessionId: string\): string \{\s*const dir = envsDirFor\(os\.homedir\(\), sessionId\)/);
  /* 远程：remoteContextFor 传远端的环境目录（缓存目录下）和本机那份 */
  const remote = M.slice(M.indexOf('function remoteContextFor('), M.indexOf('function remoteContextFor(') + 2000);
  assert.match(remote, /envDir: remoteEnvsDir\(remoteHomeDir\(remote\.sshHost\), sessionId\)/);
  assert.match(remote, /localEnvDir: sessionEnvsDir\(sessionId\)/);
});

test('漏报场景：打开会话时扫到空（进了缓存），模型这一轮建了 .venv 并结束 → 轮末强制重扫，不吃缓存', () => {
  /* 打开会话：第一次，用缓存即可 */
  assert.equal(scanMode(null, 's1', false), 'cached');
  /* 开始跑一轮：不扫 */
  assert.equal(scanMode({ sessionId: 's1', busy: false }, 's1', true), 'skip');
  /* 这一轮结束（同一条会话 busy → idle）：必须绕过缓存 */
  assert.equal(scanMode({ sessionId: 's1', busy: true }, 's1', false), 'fresh');
  /* 换到另一条空闲会话：缓存即可；从一条忙的会话切到另一条也不算「轮末」 */
  assert.equal(scanMode({ sessionId: 's1', busy: false }, 's2', false), 'cached');
  assert.equal(scanMode({ sessionId: 's1', busy: true }, 's2', false), 'cached');
  assert.equal(scanMode(null, null, false), 'skip');
});

test('接线：轮末的 fresh 一路传到主进程，主进程收到 fresh 就不用缓存', () => {
  const src = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
  const hint = src('renderer', 'components', 'EnvFilesHint.tsx');
  assert.match(hint, /scanMode\(prevRef\.current, sessionId, busy\)/);
  assert.match(hint, /rescan\(sessionId, mode === 'fresh'\)/);
  assert.match(hint, /envFilesScan\(sid, fresh \? \{ fresh: true \} : undefined\)/);
  assert.match(src('main', 'preload.ts'), /envFilesScan: \(sessionId: string, opts\?: \{ fresh\?: boolean \}\) => ipcRenderer\.invoke\('acp:env-files-scan', sessionId, opts\)/);
  const M = src('main', 'index.ts');
  const h = M.slice(M.indexOf("ipcMain.handle('acp:env-files-scan'"), M.indexOf("ipcMain.handle('acp:env-files-scan'") + 600);
  assert.match(h, /const hit = opts\?\.fresh \? undefined : envScans\.get\(sessionId\)/);
});

test('忽略旧环境 → 发现新环境 → 点「移到环境目录」：只搬提示里显示的新环境，旧的原样留着', async () => {
  const os = await import('node:os');
  const { scanEnvFiles, listEnvEntries, moveEnvEntries, pickMoveRels } = await import('../src/main/envFiles.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envmove-'));
  const files = path.join(root, 'files');
  const envDir = path.join(root, 'envs', 's1');
  const put = (rel: string) => { const f = path.join(files, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'x'); };
  put('.venv/pyvenv.cfg');
  /* 用户忽略了当时的 .venv */
  let raw = withIgnored(null, 's1', envHintView(await scanEnvFiles(files), []).rels);
  /* 之后模型又建了 web/node_modules */
  put('web/package.json');
  put('web/node_modules/a/index.js');
  const view = envHintView(await scanEnvFiles(files), ignoredFor(raw, 's1'));
  assert.deepEqual(view.rels.map((r) => r.split(path.sep).join('/')), ['web/node_modules'], '提示里只显示新的');
  /* 按钮把 view.rels 交给主进程，主进程和实际扫到的取交集后只搬这些（acp:env-files-move） */
  const r = moveEnvEntries(files, envDir, pickMoveRels(view.rels, listEnvEntries(files)));
  assert.equal(r.moved.length, 1);
  assert.equal(fs.existsSync(path.join(files, '.venv', 'pyvenv.cfg')), true, '被忽略的旧环境不该被搬走');
  assert.equal(fs.existsSync(path.join(files, 'web', 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(envDir, 'web', 'node_modules', 'a', 'index.js')), true);
  assert.equal(fs.existsSync(path.join(envDir, '.venv')), false);
});

test('pickMoveRels：只认现在确实是环境条目的；渲染层传来的别的路径、坏值一概不要；两种分隔符都认', () => {
  const current = [path.join('web', 'node_modules'), '.venv'];
  assert.deepEqual(pickMoveRels(['web/node_modules'], current), [path.join('web', 'node_modules')]);
  assert.deepEqual(pickMoveRels(['web\\node_modules'], current), [path.join('web', 'node_modules')]);
  assert.deepEqual(pickMoveRels(['clean.py', '../x', 'web'], current), [], '不是环境条目的不搬');
  assert.deepEqual(pickMoveRels(undefined, current), [], '没传 = 一条都不搬（不是全搬）');
  assert.deepEqual(pickMoveRels('all', current), []);
});

test('接线：按钮传 view.rels，主进程只搬 pickMoveRels 挑出来的', () => {
  const src = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
  assert.match(src('renderer', 'components', 'EnvFilesHint.tsx'), /envFilesMove\(sessionId, view\.rels\)/);
  assert.match(src('main', 'preload.ts'), /envFilesMove: \(sessionId: string, rels: string\[\]\) => ipcRenderer\.invoke\('acp:env-files-move', sessionId, rels\)/);
  const M = src('main', 'index.ts');
  const h = M.slice(M.indexOf("ipcMain.handle('acp:env-files-move'"), M.indexOf("ipcMain.handle('acp:env-files-move'") + 800);
  assert.match(h, /async \(_event, sessionId: string, rels: string\[\]\)/);
  assert.match(h, /moveEnvEntries\(dir, envDir, pickMoveRels\(rels, listEnvEntries\(dir\)\)\)/);
});
