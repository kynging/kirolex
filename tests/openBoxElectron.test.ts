import assert from 'node:assert/strict';
import { describe, test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * 第 21 轮（审查意见）：页级 💬 / ＋、讲稿框是正常排版里的内容 —— 文档重载后页数 / 页高 / 讲稿变了，它们会在屏幕上挪。
 * 要求：用户在这些框里**输入法组字**时，框在屏幕上一动不动（实际坐标），组字结束再按新文档调整。
 *
 * 真的 ReviewPane + **真的 PdfView**（pdf.js 照常解析 printToPDF 出来的 PDF）跑在 Electron 里，输入法组字用 CDP 的
 * `Input.imeSetComposition`（真的 compositionstart / compositionend），量 textarea 的 getBoundingClientRect：
 *   A. Word：第二页底下的页级 💬 正在组字，会话把文档从两页改成一页；
 *   B. PPT：第二页的讲稿 💬 正在组字，会话把第一页换成另一种页面大小（页高变了）、第一页讲稿加长了很多。
 */
const require = createRequire(import.meta.url);
const ROOT = process.cwd();
const abs = (p: string) => path.join(ROOT, p).replace(/\\/g, '/');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-box-e2e-'));
/* KX_KEEP_E2E=1：留着临时目录（排查时手动再跑一遍 main.cjs） */
after(() => { if (process.env.KX_KEEP_E2E) { console.log('kept', dir); return; } try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

const PANE = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ReviewPane } from '${abs('src/renderer/components/ReviewPane.tsx')}';
import { LangProvider } from '${abs('src/renderer/hooks/useLang.tsx')}';
import '${abs('src/renderer/styles/global.css')}';
try { localStorage.clear(); sessionStorage.clear(); } catch {}
const req = (window as any).require;
const fs = req('fs');
const nodePath = req('path');
const DIR = ${JSON.stringify(dir)};
const q = JSON.parse(fs.readFileSync(nodePath.join(DIR, 'params.json'), 'utf8'));
const PATH = q.path;
const NOTES = JSON.parse(fs.readFileSync(nodePath.join(DIR, 'notes.json'), 'utf8'));
let ver = q.start;
let setChangedAt: ((n: number) => void) | null = null;
const recs: Record<string, any> = {};
const b64of = (buf: Uint8Array) => { let s = ''; for (const c of buf) s += String.fromCharCode(c); return btoa(s); };
const api: any = {
  previewDeck: async () => ({ ok: true, pdf: ver + '.pdf', pages: 1, notes: NOTES[ver] ?? null, editable: false, pdfHash: ver }),
  previewPdfBytes: async () => ({ ok: true, base64: b64of(fs.readFileSync(nodePath.join(DIR, ver + '.pdf'))) }),
  getBusyMap: async () => ({}),
  onSessionBusy: () => () => {},
  onAssistantFinal: () => () => {},
  onWorkspaceFileChanged: () => () => {},
  /* 修订记录存在内存里；「__holdWriter」：「这次写入是谁写的」先压着不回（syncRevision 里那一步异步读），测试调 __releaseWriter() 放行 */
  revisionGet: async (_s: string, p: string) => recs[p] ?? null,
  revisionInit: async (s: string, p: string, init: any) => (recs[p] = { createdAt: Date.now(), updatedAt: Date.now(), path: p, sessionId: s, snapshot: { id: 'h1', hash: 'x', pinned: true }, ...init }),
  revisionPut: async (_s: string, p: string, rec: any) => (recs[p] = { ...rec, updatedAt: Date.now() }),
  revisionWriter: async () => {
    const w = window as any;
    if (w.__holdWriter) { w.__writerPending = true; await new Promise((r) => { w.__releaseWriter = r; }); }
    return { origin: 'kirolex', session: 's1' };
  },
  revisionPending: async () => ({}),
};
(window as any).kiroApi = new Proxy(api, { get: (o, k) => (k in o ? o[k] : async () => ({ ok: true })) });
(window as any).__setVersion = (v: string) => { ver = v; setChangedAt?.(Date.now()); };
const Host = () => {
  const [changedAt, setAt] = React.useState(0);
  setChangedAt = setAt;
  /* 和真的预览栏一样包在 .workspace-file-panel 里（预览「正在写就不自动跳到新改动」按它认是不是在这个栏里打字）；宽度撑满 */
  return <div className="workspace-file-panel" style={{ width: '100%', height: '100vh', display: 'flex', flexDirection: 'column' }}>
    <ReviewPane path={PATH} sessionId="s1" changedAt={changedAt} onSubmit={() => {}} revisions={!!q.revisions} />
  </div>;
};
createRoot(document.getElementById('root')!).render(<LangProvider lang="zh"><Host /></LangProvider>);
`;

const MAIN = String.raw`
const { app, BrowserWindow } = require('electron');
const fs = require('fs'); const path = require('path');
const DIR = process.argv[process.argv.length - 1];
/* 自己的一份用户目录：上一次跑留下的草稿（localStorage / ui-state）不带进来 */
app.setPath('userData', path.join(DIR, 'userdata'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const para = (s) => '<p style="margin:0 0 8pt;text-indent:2em">' + s + '</p>';
const html = (body, size) => '<!doctype html><html><head><meta charset="utf-8"><style>@page{size:' + size + ';margin:18mm}body{font-family:"Microsoft YaHei",sans-serif;font-size:12pt;line-height:1.8}.pb{page-break-before:always}</style></head><body>' + body + '</body></html>';
const P1 = para('第一条 为提高客户满意度，规范客户服务流程，明确各部门职责。') + para('第二条 本规定适用于所有直接面对客户的岗位。');
const P2 = '<div class="pb">' + para('附录 服务用语示例：您好，这里是客户服务中心。') + '</div>';
const VERSIONS = {
  w2: [P1 + P2, 'A4'], w1: [P1, 'A4'],
  s2: [P1 + P2, 'A4'], s1: [para('第一页换成了横版的一张图表说明。') + P2, 'A5 landscape'],
  /* C：修订模式下第一页换了一段字（有删掉的原文 → 页右边出批注列，页变窄变矮） */
  r1: [P1, 'A4'], r2: [P1.replace('规范客户服务流程', '统一服务标准'), 'A4'],
};
const NOTES = { r1: null, r2: null, w2: null, w1: null, s2: ['第一页讲稿。', '第二页讲稿。'], s1: ['第一页讲稿加长了很多：' + '这一段讲稿是新加的说明文字，'.repeat(12), '第二页讲稿。'] };
const RESULT = {};
app.whenReady().then(async () => {
  const gen = new BrowserWindow({ show: false });
  for (const [name, [body, size]] of Object.entries(VERSIONS)) {
    await gen.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html(body, size)));
    fs.writeFileSync(path.join(DIR, name + '.pdf'), await gen.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true }));
  }
  /* 不 destroy：这里销毁生成 PDF 的窗口之后，紧接着的 loadFile(file://) 会被中断（ERR_FAILED -2）；退出时一起关 */
  fs.writeFileSync(path.join(DIR, 'notes.json'), JSON.stringify(NOTES));
  const w = new BrowserWindow({ width: 1000, height: 760, show: true, webPreferences: { webSecurity: false, nodeIntegration: true, contextIsolation: false } });
  const js = (code) => w.webContents.executeJavaScript(code);
  /* 排查用：渲染进程崩了 / 报错 / 加载失败都写到 stderr（测试失败时一起报出来） */
  w.webContents.on('render-process-gone', (_e, d) => process.stderr.write('GONE ' + JSON.stringify(d) + '\n'));
  w.webContents.on('console-message', (_e, lvl, msg) => { if (lvl >= 3) process.stderr.write('CONSOLE ' + msg + '\n'); });
  w.webContents.on('did-fail-load', (_e, code, desc, url) => process.stderr.write('FAIL ' + code + ' ' + desc + ' ' + url + '\n'));
  const dbg = w.webContents.debugger;
  const taRect = 'JSON.stringify((() => { const ta = document.activeElement; if (!ta || ta.tagName !== "TEXTAREA") return null; const r = ta.getBoundingClientRect(); const c = document.querySelector("canvas.rv-pdf-page"); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), tag: ta.__kxTag || null, value: ta.value, rows: document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)").length, canvases: document.querySelectorAll("canvas.rv-pdf-page").length, pageW: c ? Math.round(c.getBoundingClientRect().width) : 0, comments: document.querySelectorAll(".pv-rev-balloon, .pv-rev-col-box, .pv-rev-label").length }; })())';
  const run = async (name, params, open, nextVer) => {
    fs.writeFileSync(path.join(DIR, 'params.json'), JSON.stringify(params));
    await w.loadFile(path.join(DIR, 'pane.html'));
    if (!dbg.isAttached()) dbg.attach('1.3');
    await sleep(4000);
    await js(open);
    await sleep(500);
    await js('(() => { const ta = document.activeElement; ta.__kxTag = "mine"; })(); 0');
    w.webContents.insertText('写了一半，');
    await sleep(300);
    const before = JSON.parse(await js(taRect));
    await dbg.sendCommand('Input.imeSetComposition', { text: 'zhengzai', selectionStart: 8, selectionEnd: 8 });
    await sleep(200);
    await js('window.__setVersion(' + JSON.stringify(nextVer) + '); 0');
    await sleep(4000);
    const during = JSON.parse(await js(taRect));
    await dbg.sendCommand('Input.insertText', { text: '正在' });
    await sleep(4000);
    const afterEnd = JSON.parse(await js(taRect));
    RESULT[name] = { before, during, after: afterEnd };
  };
  try {
    /* A. Word：第二页底下的页级 💬 */
    await run('word', { path: 'C:/demo/a.docx', start: 'w2' },
      '(() => { const row = document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)")[1]; row.scrollIntoView({ block: "end" }); row.querySelector(".rv-pdf-below .rt-note-btn").click(); setTimeout(() => document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)")[1].querySelector(".rv-pdf-below textarea").focus(), 100); })(); 0', 'w1');
    /* B. PPT：第二页的讲稿 💬 */
    await run('deck', { path: 'C:/demo/a.pptx', start: 's2' },
      '(() => { const row = document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)")[1]; row.scrollIntoView({ block: "end" }); row.querySelector(".rv-note-tools .rt-note-btn").click(); setTimeout(() => document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)")[1].querySelector(".rv-pdf-side textarea").focus(), 100); })(); 0', 's1');
    /*
      C. 修订模式：新一版换上之后，修订重算在 syncRevision 里等「这次写入是谁写的」（压着）；这时用户在页级 💬 里开始组字，
      再放行 —— 修订结果（批注列让页变窄）要等组字结束才换上
    */
    fs.writeFileSync(path.join(DIR, 'params.json'), JSON.stringify({ path: 'C:/demo/r.docx', start: 'r1', revisions: true }));
    await w.loadFile(path.join(DIR, 'pane.html'));
    await sleep(6000);
    await js('(() => { const row = document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)")[0]; row.querySelector(".rv-pdf-below .rt-note-btn").click(); setTimeout(() => { const ta = document.querySelectorAll(".rv-pdf-row:not(.rv-pdf-probe)")[0].querySelector(".rv-pdf-below textarea"); ta.scrollIntoView({ block: "center" }); ta.focus(); }, 100); })(); 0');
    await sleep(500);
    await js('(() => { const ta = document.activeElement; ta.__kxTag = "mine"; })(); 0');
    w.webContents.insertText('写了一半，');
    await sleep(300);
    await js('window.__holdWriter = true; window.__setVersion("r2"); 0');
    let pending = false;
    for (let i = 0; i < 60 && !pending; i += 1) { await sleep(250); pending = await js('!!window.__writerPending'); }
    await sleep(300);
    const before = JSON.parse(await js(taRect));
    await dbg.sendCommand('Input.imeSetComposition', { text: 'zhengzai', selectionStart: 8, selectionEnd: 8 });
    await sleep(200);
    await js('window.__holdWriter = false; window.__releaseWriter(); 0');
    await sleep(2500);
    const during = JSON.parse(await js(taRect));
    await dbg.sendCommand('Input.insertText', { text: '正在' });
    await sleep(2500);
    const afterEnd = JSON.parse(await js(taRect));
    RESULT.revision = { pending, before, during, after: afterEnd };
  } catch (err) { RESULT.error = String(err && err.stack || err); }
  process.stdout.write('RESULT ' + JSON.stringify(RESULT) + '\n');
  app.exit(0);
});
`;

describe('真 PdfView（Electron）：在页级 / 讲稿框里组字时文档重载 —— 框在屏幕上一动不动，组字结束再调整', async () => {
  const esbuild = await import('esbuild');
  fs.writeFileSync(path.join(dir, 'pane.tsx'), PANE);
  fs.copyFileSync(path.join(ROOT, 'node_modules/pdfjs-dist/build/pdf.worker.min.mjs'), path.join(dir, 'pdf.worker.min.mjs'));
  fs.writeFileSync(path.join(dir, 'workerStub.js'), "export default './pdf.worker.min.mjs';");
  await esbuild.build({
    entryPoints: [path.join(dir, 'pane.tsx')], bundle: true, outfile: path.join(dir, 'pane.js'), jsx: 'automatic', format: 'esm',
    nodePaths: [path.join(ROOT, 'node_modules')],
    loader: { '.png': 'dataurl', '.svg': 'dataurl', '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{ name: 'url', setup(b) { b.onResolve({ filter: /\?url$/ }, () => ({ path: path.join(dir, 'workerStub.js') })); } }],
    logLevel: 'error',
  });
  await esbuild.stop();
  fs.writeFileSync(path.join(dir, 'pane.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="pane.css"><style>html,body,#root{margin:0;height:100%}</style></head><body><div id="root"></div><script type="module" src="pane.js"></script></body></html>');
  fs.writeFileSync(path.join(dir, 'main.cjs'), MAIN);
  const electron = require('electron') as unknown as string;
  const out = await new Promise<string>((resolve, reject) => {
    const child = spawn(electron, [path.join(dir, 'main.cjs'), dir], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ELECTRON_ENABLE_LOGGING: '' } });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d; });
    const timer = setTimeout(() => { child.kill(); reject(new Error('Electron 跑超时了')); }, 120_000);
    child.on('exit', () => { clearTimeout(timer); resolve(buf); });
    child.on('error', reject);
  });
  const line = out.split(/\r?\n/).find((l) => l.startsWith('RESULT '));
  const R = line ? JSON.parse(line.slice(7)) : { error: 'no result: ' + out.slice(-500) };
  /* 量到的坐标打出来（通过 / 失败都看得到实际数字） */
  console.log('[openBoxElectron]', JSON.stringify(R));

  test('跑起来了', () => { assert.equal(R.error, undefined, R.error); });
  const same = (a: any, b: any) => a && b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  test('A. Word 两页 → 一页，第二页底下的页级 💬 正在组字：框在屏幕上一像素不动、还是那一个、字在；组字结束后新一版才换上（只剩一页，第二页那一行留着占位）', () => {
    const { before, during, after: end } = R.word;
    assert.ok(before && before.tag === 'mine', JSON.stringify(before));
    assert.equal(before.canvases, 2);
    assert.ok(same(before, during), `组字中框在屏幕上挪了：${JSON.stringify(before)} → ${JSON.stringify(during)}`);
    assert.equal(during.tag, 'mine');
    assert.match(during.value, /写了一半，zhengzai/);
    assert.equal(during.canvases, 2, '组字中新一版就换上了');
    assert.equal(end.tag, 'mine');
    assert.match(end.value, /写了一半，正在/);
    assert.equal(end.canvases, 1, '组字结束后新一版没换上');
    assert.equal(end.rows, 2, '第二页那一行没留着');
    /* 占位那一行保持了原来那一页的高度：组字结束、新一版换上之后框也没往上跳 */
    assert.ok(Math.abs(end.y - before.y) <= 2, `换上新一版之后框跳了：${before.y} → ${end.y}`);
  });
  test('C. 修订模式：修订重算等「谁写的」（异步读）时用户开始组字，再放行 —— 组字结束前页宽和框的屏幕坐标都不变；组字结束后批注列才出来、页才变窄', () => {
    const { pending, before, during, after: end } = R.revision;
    assert.ok(pending, '没有走到修订重算里那一步异步读');
    assert.ok(before && before.tag === 'mine', JSON.stringify(before));
    assert.ok(same(before, during), `组字中框在屏幕上挪了：${JSON.stringify(before)} → ${JSON.stringify(during)}`);
    assert.equal(during.pageW, before.pageW, '组字中页就变窄了（修订结果在组字中换上了）');
    assert.match(during.value, /写了一半，zhengzai/);
    assert.equal(end.tag, 'mine');
    assert.match(end.value, /写了一半，正在/);
    /* 这个场景确实会动版面：组字结束、修订结果换上之后页变窄了（不然上面那条测不出东西） */
    assert.ok(end.pageW < before.pageW, `修订结果换上之后页没变窄：${before.pageW} → ${end.pageW}`);
  });
  test('B. PPT 第一页页高变了、第一页讲稿加长，第二页的讲稿 💬 正在组字：框在屏幕上一像素不动；组字结束后才换上新一版', () => {
    const { before, during, after: end } = R.deck;
    assert.ok(before && before.tag === 'mine', JSON.stringify(before));
    assert.ok(same(before, during), `组字中框在屏幕上挪了：${JSON.stringify(before)} → ${JSON.stringify(during)}`);
    assert.equal(during.tag, 'mine');
    assert.match(during.value, /写了一半，zhengzai/);
    assert.equal(end.tag, 'mine');
    assert.match(end.value, /写了一半，正在/);
    /* 新一版换上之后（第一页变矮 / 讲稿变长）框可以挪 —— 只要求它还在、字不丢 */
  });
});
