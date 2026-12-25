/**
 * 右侧预览「模型改文件时标出改动 / 外部修改出提示」的接线（源码扫描）。
 *
 * 纯逻辑在 `writeOrigin.ts` / `previewChanges.ts` / `externalChange.ts` 里各有测试；这里守的是它们真的被接上了：
 *   - KiroLex 自己写盘的每个地方写之前都记下了哈希，模型的写文件工具按调用认领；
 *   - watcher 发出去的事件带着来源；
 *   - 渲染端：外部修改不重载、出提示条（有草稿时写明会怎样），KiroLex 的写入直接重读 + 合并连续写入；
 *   - 设置里有「外部修改时：提示（默认）/ 自动重新加载」。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const MAIN = read('src', 'main', 'index.ts');
const MCP = read('src', 'main', 'localMcp.ts');
const APP = read('src', 'renderer', 'App.tsx');
const RV = read('src', 'renderer', 'components', 'ReviewPane.tsx');
const SETTINGS = read('src', 'renderer', 'components', 'SettingsDialog.tsx');
const PDF = read('src', 'renderer', 'components', 'PdfView.tsx');
const CSS = read('src', 'renderer', 'styles', 'global.css');

describe('主进程：判来源', () => {
  test('watcher 发出的每次变化都带着来源（按此刻盘上内容的哈希判）', () => {
    const fn = MAIN.slice(MAIN.indexOf('function viewerChanged(full: string): void {'));
    const body = fn.slice(0, fn.indexOf('\n  }\n'));
    assert.match(body, /if \(stamp === 'gone'\) logger\.info\('write-origin', originLogLine\(full, \{ origin: 'external' \}\)\);[^\n]*\n\s*if \(stamp === 'gone'\) \{ report\('external'\); return; \}/);
    /* 多大的文件都算哈希（大的流式、异步）；算完文件又变了就不报这一次 */
    assert.match(body, /void originHashOf\(full\)\.then\(\(hash\) => \{\n\s*if \(viewerSeen\.get\(full\) !== stamp\) return;/);
    /* 哈希先认，对不上再看有没有会话正在跑命令 / 处理批注（第 16 轮）；每次判定记一行 [write-origin] */
    assert.match(body, /const verdict = decideOrigin\(writeLedger\.classify\(full, hash\), originActivity, full\);/);
    assert.match(body, /logger\.info\('write-origin', originLogLine\(full, verdict\)\);/);
    assert.match(body, /origin,\n/);
  });

  test('哈希对不上时等一会儿复核一次（工具可能先写盘、后发改动内容），复核前文件又变了就不报', () => {
    const fn = MAIN.slice(MAIN.indexOf('function viewerChanged(full: string): void {'));
    const body = fn.slice(0, fn.indexOf('\n  }\n'));
    assert.match(body, /if \(viewerSeen\.get\(full\) !== stamp\) return;\n\s*const late = decideOrigin\(writeLedger\.classify\(full, hash\), originActivity, full\);\n\s*logger\.info\('write-origin', originLogLine\(full, late\)\);\n\s*report\(late\.origin, hash\);/);
  });

  test('批注写回：写盘之前记下要写的内容', () => {
    const at = MAIN.indexOf('const writeReviewFile = async');
    const body = MAIN.slice(at, MAIN.indexOf('const readReviewFile', at));
    assert.match(body, /noteKirolexWrite\(want, text\);\n\s*fs\.writeFileSync\(want, text, 'utf-8'\);/);
  });

  test('改讲稿 / 版面的 python 脚本：改工作副本，写进目标之前登记结果哈希（scriptedWrite.ts）', () => {
    for (const script of ['WRITE_NOTE_SCRIPT', 'WRITE_SLIDE_TEXT_SCRIPT', 'SLIDE_OPS_SCRIPT']) {
      assert.match(MAIN, new RegExp(`kirolexWriting\\(want, \\(work\\) => runPy\\(${script}, \\[work, String\\(at\\)\\]`), script);
    }
    assert.match(MAIN, /return writeViaCopy\(file, run, \(target, hash\) => writeLedger\.expect\(target, hash\)\);/);
    assert.doesNotMatch(MAIN, /mtimeMs >= started/, '不再凭 mtime 认');
  });

  test('local_write：写之前告诉主进程；主进程把它记成 KiroLex 的写入', () => {
    assert.match(MCP, /deps\.willWrite\?\.\(f, String\(args\?\.content \?\? ''\)\);\n\s*fs\.writeFileSync\(f, String\(args\?\.content \?\? ''\)\);/);
    assert.match(MAIN, /willWrite: \(file, content\) => noteKirolexWrite\(file, content\),/);
  });

  test('模型的写文件工具：按调用里带的改动内容算出写完的样子记哈希（远程会话不按本机工作目录解析）', () => {
    assert.match(MAIN, /noteToolWriteOrigin\(`\$\{sessionId\}:\$\{toolCallId\}`, \{ diffs \}, u\?\.rawInput, remoteHost \? '' : String\(entry\.cwd \|\| ''\)\);/);
    const fn = MAIN.slice(MAIN.indexOf('function noteToolWriteOrigin('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /editCandidates\(pres, edit\)/);
    /* 一次调用、一份文件 = 一张一次性凭证（键带着工具调用 id，后面的更新合进同一张，消费过就不再登记） */
    assert.match(body, /slot\.hashes\.add\(contentHash\(text\)\)/);
    assert.match(body, /writeLedger\.expect\(slot\.path, \[\.\.\.slot\.hashes\], `\$\{callKey\}\|\$\{k\}`, since\)/);
    /* since = 这次调用第一条更新到的时候（每条更新都记，不只是带着内容的那条），用来认出晚到的通知说的是哪一次写 */
    assert.match(body, /if \(!toolCallFirstSeen\.has\(callKey\)\) \{\n\s*toolCallFirstSeen\.set\(callKey, Date\.now\(\)\);/);
    assert.ok(body.indexOf('toolCallFirstSeen.set(') < body.indexOf('toolEdits('), '在认改动内容之前就记');
  });

  test('没有「调用期间 / 整个工作目录」的认领：判来源只看哈希', () => {
    assert.doesNotMatch(MAIN, /writeLedger\.claim\(|toolWriteClaim/);
    assert.doesNotMatch(read('src', 'main', 'writeOrigin.ts'), /claim\(|under:/);
  });
});

describe('渲染端：怎么处理', () => {
  const at = APP.indexOf('// Apply a disk change: refresh the visible tab immediately, mark the others stale.');
  const handler = APP.slice(at, APP.indexOf('}, [refreshFileTab]);', at));

  test('外部修改只在这份文件有草稿时不重载、给标签挂上提示；没草稿就和 KiroLex 的写入一样直接读', () => {
    assert.match(handler, /fileChangeAction\(\{\s*origin, pendingMarks: pendingMarksIn\(marks, hit\.ownerSessionId, hit\.path\),/);
    assert.doesNotMatch(APP, /externalModeRef/);
    assert.match(handler, /held\.has\(t\.id\) \? \{ \.\.\.t, external: at, stale: false \} : t/);
    assert.match(handler, /if \(held\.has\(hit\.id\)\) continue;/);
  });

  test('连续写入先合并再处理', () => {
    assert.match(handler, /new FileEventCoalescer</);
    assert.match(handler, /onWorkspaceFileChanged\?\.\(\(ev\) => coalesce\.push\(ev\.path, ev\)\)/);
    assert.match(handler, /coalesce\.dispose\(\);/);
  });

  test('提示条：重新加载 / 忽略；有草稿时写明重新加载会怎样', () => {
    const at2 = APP.indexOf('const externalBanner = fileViewer?.external');
    const banner = APP.slice(at2, APP.indexOf('})() : null;', at2));
    assert.match(banner, /t\('This file was changed outside KiroLex'\)/);
    assert.match(banner, /onClick=\{\(\) => void refreshFileTab\(tab\.id, tab\.path\)\}>\{t\('Reload'\)\}/);
    assert.match(banner, /external: undefined/);
    assert.match(banner, /\{drafts > 0 && \(/);
    assert.match(banner, /unsubmitted comments \/ drafts/);
    /* 忽略只收起提示条，不碰草稿 */
    assert.doesNotMatch(banner, /restoreSet|saveMarks|uiSet/);
  });

  test('重新读一次就把提示条收起', () => {
    assert.match(APP, /t\.id === tabId && t\.external \? \{ \.\.\.t, external: undefined \} : t/);
  });

  test('草稿表的键和 ReviewPane 用的是同一个', () => {
    const key = /const MARKS_KEY = '([^']+)';/.exec(RV)?.[1];
    const mine = /export const REVIEW_MARKS_KEY = '([^']+)';/.exec(read('src', 'renderer', 'externalChange.ts'))?.[1];
    assert.ok(key && key === mine, `${key} vs ${mine}`);
  });

  test('Markdown / 代码 / 纯文本 / 批注模式四种预览都包了改动层', () => {
    const n = APP.split('<PreviewChangeLayer ').length - 1;
    assert.equal(n, 3, 'md 一处 + 代码 / 纯文本共用一处 + 批注模式一处');
    assert.match(APP, /if \(!hl\) return layered\('plain', fileViewer\.content, <pre className="workspace-viewer-content">/);
    assert.match(APP, /layered\(hl\.prettified \? 'pretty' : 'code'/);
    assert.match(APP, /changeLayer=\{\(list\) => \(\s*<PreviewChangeLayer tabId=\{fileViewer\.id\} text=\{fileViewer\.content\} mode="md" variant="review"/);
  });

  test('批注模式：只给每块加上行号属性、把列表交给改动层包一下 —— 不碰标记 / 草稿的数据', () => {
    assert.match(RV, /\{\(changeLayer \|\| \(\(n: React\.ReactNode\) => n\)\)\(<ol className="rv-review-blocks" ref=\{listRef\}>/);
    assert.match(RV, /data-sl=\{g\.anchor\}\n\s*data-el=\{g\.span\.length \? Math\.max\(g\.anchor, \.\.\.g\.span\) : g\.anchor\}/);
    const uses = RV.split('changeLayer').length - 1;
    assert.equal(uses, 4, '只出现在 props 类型（含注释）、解构和那一处包装里');
  });

  test('deck / PDF：页指纹先筛出变了的页；退回页级的页照旧角标；顶部条「累计 M 处 · 本次 N 处（第 x、y 页）↑ ↓」逐处跳（修订模式，2026-12-24）', () => {
    const UI = read('src', 'renderer', 'components', 'RevisionUi.tsx');
    assert.match(PDF, /const diff = baselineRef\.current\.finish\(job, prints\);/);
    assert.match(PDF, /className="pv-page-badge"/);
    assert.match(PDF, /<RevisionBar\n/);
    assert.match(UI, /t\('Tracked changes: \{m\} \(not finalized\)', \{ m: total \}\)/);
    assert.match(UI, /t\('This time: \{n\}', \{ n: sum\.recent \+ recentPages \}\)/);
    assert.match(UI, /t\('\(page \{pages\}\)', \{ pages: pages\.join\('、'\) \}\)/);
    assert.match(UI, /onClick=\{\(\) => go\(-1\)\}/);
    assert.match(UI, /onClick=\{\(\) => go\(1\)\}/);
  });

  test('减少动态效果：不做淡入 / 渐隐动画', () => {
    const rm = CSS.slice(CSS.indexOf('.pv-mark::after {'));
    assert.match(rm, /@media \(prefers-reduced-motion: reduce\) \{\s*\.pv-reveal \{ display: none; \}/);
    assert.match(read('src', 'renderer', 'components', 'PreviewChangeLayer.tsx'), /behavior: smooth && !reducedMotion\(\) \? 'smooth' : 'auto'/);
  });

  test('颜色用主题变量，不写死', () => {
    const block = CSS.slice(CSS.indexOf('── 右侧预览：模型改文件时标出改了哪里'));
    const rules = block.replace(/rgba\(0, 0, 0, \.25\)/, '');   // 阴影
    assert.doesNotMatch(rules, /#[0-9a-fA-F]{3,6}\b/);
  });
});

describe('设置（2026-12-22：去掉「外部修改时：提示 / 自动重新加载」）', () => {
  test('设置里没有外部修改模式这一项', () => {
    assert.doesNotMatch(SETTINGS, /externalFileChange|normalizeExternalMode|When a previewed file is changed outside KiroLex/);
    assert.doesNotMatch(SETTINGS, /\{t\('Ask \(default\)'\)\}|\{t\('Reload automatically'\)\}/);
    assert.doesNotMatch(read('src', 'renderer', 'externalChange.ts'), /ExternalChangeMode|normalizeExternalMode/);
  });

  test('默认设置里不再有这一项；旧设置里存着的 prompt 读到就丢掉，不报错', () => {
    assert.doesNotMatch(APP.slice(APP.indexOf('const DEFAULT_SETTINGS'), APP.indexOf('\n', APP.indexOf('const DEFAULT_SETTINGS'))), /externalFileChange/);
    assert.match(APP, /delete \(merged as Settings & \{ externalFileChange\?: unknown \}\)\.externalFileChange;/);
  });
});

describe('预览栏顶上没有「⟳ 刷新」按钮（文件变了就实时更新）', () => {
  test('预览栏顶部只剩 📂 打开位置 和 ✕', () => {
    const at = APP.indexOf('<div className="workspace-file-actions">');
    const actions = APP.slice(at, APP.indexOf('<div className="preview-find-anchor">', at));
    assert.doesNotMatch(actions, /⟳ \{t\('Refresh'\)\}|t\('Refresh'\)|void refreshFileTab/);
    assert.match(actions, /📂 \{t\('Open location'\)\}/);
    assert.match(actions, /onClick=\{\(\) => dropTabsOf\(\[currentSessionId\]\)\}/);
    assert.doesNotMatch(APP, /Re-read this file from disk/);
  });
});

test('deck 页指纹：不设页数上限，走分批的 printAllPages；顶部条列出全部变了的页（一页不省略）', () => {
  assert.doesNotMatch(PDF, /PRINT_MAX_PAGES|Math\.min\(Number\(doc\?\.numPages\)/);
  assert.match(PDF, /return printAllPages\(Number\(doc\?\.numPages\) \|\| 0,/);
  assert.doesNotMatch(PDF, /\.slice\(0, 40\)/);
});

describe('页内逐字标注（2026-12-24）', () => {
  test('页指纹一页都没变就不重算；整份文字层分批取（几页歇一下）、和基准比；正在显示的那份换上新的之后才销毁', () => {
    assert.match(PDF, /if \(diff && !diff\.changed\.length && !diff\.removed && curRef\.current\) \{ noteDocText\([^\n]*\); return; \}/);
    assert.match(PDF, /const text = await documentText\(d, \(\) => cancelled \|\| !mountedRef\.current\);/);
    assert.match(PDF, /if \(p % 4 === 0\) await new Promise\(\(resolve\) => setTimeout\(resolve, 0\)\);/);
    assert.match(PDF, /if \(loaded && loaded === shownDocRef\.current\) return;\n\s*try \{ task\.destroy\?\.\(\); \} catch \{\}/);
    /* 页级退回：取不到文字的页里基准以来页指纹变了的（整份没有文字层基准时就是所有变了的页） */
    assert.match(PDF, /pagePairs\(r\.prints, cur\.prints\)\.map\(\(p\) => p\.page\)\.filter\(\(p\) => !r\.base \|\| opaque\.has\(p\)\)/);
  });

  test('标记层叠在页 canvas 上，不动 canvas（放大视图去掉了，只有页列表这一处）', () => {
    /* 页面按批注列让出宽度（commentColumn），标记层照旧叠在 canvas 上 */
    assert.match(PDF, /<PdfPage doc=\{doc\} index=\{i \+ 1\} width=\{col\.pageW\} rev=\{pageRev\(i \+ 1\)\}/);
    assert.doesNotMatch(PDF, /zoomAt/);
    assert.equal(PDF.split('<PdfMarksLayer ').length - 1, 1);
  });

  test('自动跳到第一处：用户正在滚 / 选字 / 写批注时不跳（shouldAutoJump），只在顶部条上说', () => {
    assert.match(PDF, /if \(!shouldAutoJump\(\{ now: Date\.now\(\), lastUserInputAt: lastInputRef\.current, hasSelection, editing \}\)\) \{/);
    assert.match(PDF, /jumpToChange\(first, true\);/);
  });

  test('减少动态效果：只高亮不动画', () => {
    /* 修订不再有底色动画；跳过去时那一下闪底色在「减少动态效果」下也不做 */
    assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\n\s*\.rev-flash \{ animation: none; \}/);
  });
});

test('deck 指纹：用 PrintBaseline 保留最近一份完整指纹作基准，不在开始算新版时清空', () => {
  assert.match(PDF, /const job = baselineRef\.current\.start\(\);/);
  assert.match(PDF, /const diff = baselineRef\.current\.finish\(job, prints\);/);
  assert.doesNotMatch(PDF, /printsRef\.current = null/);
});

describe('大文件：经过截断读取的那条路', () => {
  test('workspace:read 给出原文件的大小和修改时间（预览正文只有前 512KB）', () => {
    const at = MAIN.indexOf("ipcMain.handle('workspace:read'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /truncated: stats\.size > WORKSPACE_PREVIEW_MAX_BYTES,\n[\s\S]*?size: stats\.size,\n\s*mtimeMs: stats\.mtimeMs,/);
  });

  test('读回来的结果整份并进标签（size / mtimeMs 跟着走）', () => {
    assert.match(APP, /\{ \.\.\.t, \.\.\.result, raw: t\.raw, stale: false, gone: false, unread: false \}/);
    assert.match(APP, /size\?: number;\n\s*mtimeMs\?: number;\n[\s\S]{0,160}versionHash\?: string \| null;\n[\s\S]{0,120}fullText\?: string \| null;\n\s*\}>;/);
  });

  test('三处改动层都按整份文件判大小，带上盘上文件的版本', () => {
    const n = APP.split('large={previewTooLarge(fileViewer)} stamp={`${fileViewer.size ?? \'\'}|${fileViewer.mtimeMs ?? \'\'}`}').length - 1;
    assert.equal(n, 3);
    const layer = read('src', 'renderer', 'components', 'PreviewChangeLayer.tsx');
    assert.match(layer, /previewChangeDecision\(prev, \{ variant, text: basis, stamp, large, fresh \}\)/);
    assert.match(layer, /decision === 'skipped' \? \{ skipped: true, hunks: \[\] \}/);
    assert.match(layer, /\}, \[tabId, text, variant, stamp, large, diffText\]\);/);
  });
});

describe('判成 KiroLex 写的那一版和真正读进来的那一版要对上', () => {
  test('主进程：KiroLex 的事件带着那一版的哈希；workspace:read 回读到的那一版（文本 / 二进制 / 图片都带）', () => {
    assert.match(MAIN, /\.\.\.\(origin === 'kirolex' && hash \? \{ hash \} : \{\}\),/);
    const at = MAIN.indexOf("ipcMain.handle('workspace:read'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /if \(stats\.size <= WORKSPACE_PREVIEW_MAX_BYTES\) versionHash = contentHash\(buffer\);/);
    assert.match(body, /versionHash: contentHash\(data\),/);
    assert.equal(body.split('versionHash,').length - 1, 2, '文本、二进制两处返回都带');
  });

  test('渲染端：KiroLex 的事件记下哈希，读盘后核对，对不上就留着旧预览、出提示条', () => {
    assert.match(APP, /if \(!held\.has\(hit\.id\) && origin === 'kirolex' && hash\) verifyHashRef\.current\[hit\.id\] = hash;/);
    const fn = APP.slice(APP.indexOf('const refreshFileTab = useCallback'));
    const body = fn.slice(0, fn.indexOf('}, [currentSessionId]);'));
    const check = body.indexOf('loadedVersionAction({');
    const apply = body.indexOf('{ ...t, ...result, raw: t.raw');
    assert.ok(check > 0 && check < apply, '先核对、再换上');
    assert.match(body, /=== 'prompt'\) \{\n\s*setFileTabs\(\(prev\) => prev\.map\(\(x\) => \(x\.id === tabId \? \{ \.\.\.x, external: Date\.now\(\), stale: false \} : x\)\)\);\n\s*return;/);
  });
});

test('改讲稿脚本的结果原地写回目标（不 rename，符号链接 / 硬链接照旧）', () => {
  const src = read('src', 'main', 'scriptedWrite.ts');
  assert.doesNotMatch(src, /renameSync/);
  assert.match(src, /onResult\(target, hash\);\n\s*fs\.writeFileSync\(target, buf\);/);
});

test('大文件也留写之前那一版：watcher 流式读时顺手留正文，工具通知到时按它算', () => {
  assert.match(MAIN, /const originTexts = new OriginTextCache\(\{ perFileMax: ORIGIN_TEXT_MAX_BYTES \}\);/);
  assert.match(MAIN, /return hashAndReadStreaming\(file, ORIGIN_TEXT_MAX_BYTES\)\.then\(\(r\) => \{/);
  assert.match(MAIN, /const ORIGIN_TEXT_MAX_BYTES = 64 \* 1024 \* 1024;/);
});

describe('512KB～2MB 的文件：真正读进来、真正拿去比的那一条路', () => {
  test('workspace:read：截断了但不超过 2MB 就整份读出来（fullText），版本哈希就是整份的、并核对前 512KB 一致；总带上这一项', () => {
    const at = MAIN.indexOf("ipcMain.handle('workspace:read'");
    const body = MAIN.slice(at, MAIN.indexOf('\n  });\n', at));
    assert.match(body, /else if \(stats\.size <= PREVIEW_DIFF_MAX_BYTES\) \{\n\s*const full = fs\.readFileSync\(filePath\);\n\s*versionHash = full\.length === stats\.size && full\.subarray\(0, previewSize\)\.equals\(buffer\) \? contentHash\(full\) : 'changed-while-reading';\n\s*if \(!full\.includes\(0\)\) fullText = full\.toString\('utf-8'\);/);
    assert.match(body, /fullText: fullText \?\? null,/);
    assert.match(MAIN, /const PREVIEW_DIFF_MAX_BYTES = 2 \* 1024 \* 1024;/);
  });

  test('渲染端：三处改动层都把整份正文交给 diff；改动层只标显示出来的部分，截断之后的数在顶部条上', () => {
    assert.equal(APP.split('diffText={fileViewer.fullText ?? undefined}').length - 1, 3);
    const layer = read('src', 'renderer', 'components', 'PreviewChangeLayer.tsx');
    assert.match(layer, /const basis = diffText \?\? fileText;/);
    assert.match(layer, /curRef\.current = linesOf\(basis\);/);
    assert.match(layer, /const v = await syncRevision\(\{ sid: sessionId, path, cur \}\);/);
    /* 只标显示出来的那部分；截断之后的那几处只在列表 / 计数里，顶部条上说有几处 */
    assert.match(layer, /const visible = items\.filter\(\(it\) => markShown\(it, shown, curRef\.current\.lines\.length\)\);/);
    assert.match(layer, /beyond > 0 \? t\('\{n\} of them are past the truncated preview \(open the file to see them\)', \{ n: beyond \}\)/);
  });
});

test('页内标记的定位盒和 canvas 一样大：不限宽（放大视图 ＋ 之后 canvas 比容器宽，盒子跟着变宽，标记才对得上字）', () => {
  const rule = /\.pv-pdf-box \{[^}]*\}/.exec(CSS)?.[0] || '';
  assert.match(rule, /position: relative;/);
  assert.match(rule, /width: fit-content;/);
  assert.doesNotMatch(rule, /max-width/, rule);
  assert.match(CSS, /\.pv-pdf-box > canvas \{ max-width: none; \}/);
});

describe('放大视图去掉了（2026-12-24「review 的时候不要那个放大功能了」）', () => {
  test('源码里没有放大层：没有 PdfZoom / setZoomAt / 上次放大的页的记忆 / 放大视图里的定位', () => {
    for (const k of ['PdfZoom', 'setZoomAt', 'zoomAt', 'lastZoom', 'zoomKey', 'zoomFocus', 'zoomJumpPlan', 'zoomToolsFor', 'zoomNav', 'rv-zoom']) {
      assert.ok(!PDF.includes(k), k);
    }
    assert.ok(!CSS.includes('.rv-zoom'));
    assert.ok(!CSS.includes('.pv-zoom-nav'));
  });
  test('页格不再是按钮：点页 / Enter / Space 都不打开任何东西', () => {
    const cell = PDF.slice(PDF.indexOf('className={`rv-pdf-cell'), PDF.indexOf('<PdfPage doc={doc} index={i + 1}'));
    assert.doesNotMatch(cell, /role="button"|tabIndex|onClick|onKeyDown|Open page \{n\} full size/);
  });
  test('逐处跳转只在页列表里滚', () => {
    const fn = PDF.slice(PDF.indexOf('const jumpToChange = (i: number, onlyIfHidden = false) => {'));
    const body = fn.slice(0, fn.indexOf('\n  };\n'));
    assert.match(body, /const host = hostRef\.current;/);
    assert.match(body, /host\.scrollTo\(\{ top: Math\.max\(0, top\), behavior: reduce \? 'auto' : 'smooth' \}\);/);
  });
});


describe('大页的性能保护走在实际取字路径上', () => {
  test('pageTextOf 把 getTextContent 的原始项交给 extractPageItems（先数、超限直接退回，再分批转换 / 量宽度）', () => {
    const fn = PDF.slice(PDF.indexOf('async function pageTextOf('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /const res = await extractPageItems\(tc\?\.items \|\| \[\], \{/);
    assert.match(body, /pause: \(\) => new Promise\(\(resolve\) => setTimeout\(resolve, 0\)\),/);
    assert.match(body, /if \(res\.tooMany\) return \{ tooMany: true \};/);
    /* 换算、量宽度都只在 extractPageItems 的回调里，没有绕过它先把全部项转换一遍 */
    assert.doesNotMatch(body, /\(tc\?\.items \|\| \[\]\)\.map\(/);
    assert.doesNotMatch(body, /toTextItems\(/);
  });

  test('这一页太多 / 取不到 / 没有文字：退回页级（不拆字、不进文字层比对）', () => {
    assert.match(PDF, /if \(!r \|\| 'tooMany' in r \|\| !r\.items\.length\) \{ opaque\.push\(p\); \}/);
  });

  test('页列表顶上那一条显示「你正在浏览，没有自动跳过去」（放大视图顶栏那一份随放大层去掉）', () => {
    assert.match(read('src', 'renderer', 'components', 'RevisionUi.tsx'), /\{held && <span className="pv-change-held">\{t\('You were reading, so the view did not jump'\)\}<\/span>\}/);
    assert.match(PDF, /name=\{revision!\.name\} held=\{held\}/);
    assert.doesNotMatch(PDF, /const zoomNav = /);
  });
});

describe('模型用命令改的文件 / 批注进行中的修改（第 16 轮）的接线', () => {
  test('每条工具调用更新都过一遍命令登记：会话的工作目录（远程会话不算）、files 目录、localDir、本地工具目录', () => {
    assert.match(MAIN, /noteCommandOrigin\(sessionId, toolCallId, next as any, u\?\.rawInput, status,\n\s*\[remoteHost \? '' : String\(entry\.cwd \|\| ''\), sessionFilesDir\(sessionId\), String\(entry\.localDir \|\| ''\), localToolsDirBySession\.get\(sessionId\) \|\| ''\]\);/);
    const fn = MAIN.slice(MAIN.indexOf('function noteCommandOrigin('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /if \(!isCommandCall\(call\)\) return;/);
    assert.match(body, /if \(status === 'completed' \|\| status === 'failed'\) originActivity\.commandEnd\(key\);/);
  });

  test('命令收尾：这一轮完了 / 出错 / 被取消（工具收成 failed）/ 执行器没了 都结束这条会话开着的命令', () => {
    assert.match(MAIN, /done sessionId=\$\{sessionId\} stopReason=[^\n]*\n\s*originActivity\.sessionTurnEnded\(sessionId\);/);
    assert.match(MAIN, /: \$\{err\?\.message \|\| err\}\$\{detail\}`\);\n\s*originActivity\.sessionTurnEnded\(sessionId\);/);
    assert.match(MAIN, /toolCallId: id, status: 'failed' \} \}\);\n\s*originActivity\.commandEnd\(`\$\{sessionId\}:\$\{id\}`\);/);
    assert.match(MAIN, /function detachExecutor\(sessionId: string, opts: \{ killTree\?: boolean \} = \{\}\): Promise<void> \{\n\s*const entry = sessionClients\.get\(sessionId\);\n\s*if \(!entry\) return Promise\.resolve\(\);\n\s*originActivity\.sessionStopped\(sessionId\);/);
    assert.doesNotMatch(MAIN, /originActivity\.turnStarted\(/, '不再按「这一轮出了第一条文字」认领（会被正在跑的旧一轮抢走）');
  });

  test('Word / PPT 交过来的批注：由之后那条 prompt（acp:prompt）或成功的 steer 认领，那一轮做完（finally）就结束', () => {
    /* acp:prompt 只开一张票；真正 sendPrompt 那一下才 promptSent —— 发之前被拒（SESSION_BUSY）的只有 begin / finish，不动正在跑的那一轮 */
    assert.match(MAIN, /const originTurn = originActivity\.beginPrompt\(sessionId\);\n\s*acpPromptOrigin\.set\(originKey, originTurn\);\n\s*try \{\n\s*return await promptsInFlight\.run\(sessionId, display\?\.messageId, \(\) => sendPromptOnce\(sessionId, prompt, projectId, display, model\)\);\n\s*\} finally \{\n\s*if \(acpPromptOrigin\.get\(originKey\) === originTurn\) acpPromptOrigin\.delete\(originKey\);\n\s*originActivity\.promptFinished\(originTurn\);\n\s*\}/);
    const send = MAIN.slice(MAIN.indexOf('async function sendPromptOnce('));
    const sent = send.indexOf("if (ot) originActivity.promptSent(ot); }");
    const busy = send.indexOf("throw Object.assign(new Error(tr('Wait for the active turn (including context compaction) to finish before sending the queued message.')), { code: SESSION_BUSY });");
    const real = send.indexOf('const result = pre ? await adoptPreResponse(pre) : await entry.client.sendPrompt(entry.cliSessionId, prompt);');
    assert.ok(busy > 0 && sent > busy && sent < real, '在忙闸之后、真正发出去那一行之前');
    assert.doesNotMatch(MAIN, /originActivity\.promptStarted\(/);
    assert.match(MAIN, /if \(res\.steered\) originActivity\.steered\(sessionId\);/);
    assert.match(MAIN, /if \(steered\) originActivity\.steered\(sessionId\);/);
    assert.match(MAIN, /noteReviewStarted\(sessionId, filePath, 'handoff'\);/);
  });

  test('侧栏改写 / 改一页版面文字：绑定那一个任务 —— 提交（含排队）到任务结束（成功 / 失败 / 取消）', () => {
    assert.ok(MAIN.includes("const noteReviewStarted = (sessionId: string | null | undefined, filePath: unknown, kind: 'job' | 'handoff'): string | null => {"));
    /* 登记紧挨着 enqueueRevise（校验都过了才登记），enqueueRevise 取走并在这个任务结束时收掉 */
    assert.match(MAIN, /noteReviewStarted\(sessionId, input\?\.apply\?\.path, 'job'\);\n\s*const job = enqueueRevise\(sessionId, async \(\) => \{/);
    assert.match(MAIN, /noteReviewStarted\(sid, input\?\.filePath, 'job'\);\n\s*return enqueueRevise\(sid, async \(\) => \{/);
    assert.match(MAIN, /pendingReviewOrigin\.set\(sessionId, key\);/);
    const fn = MAIN.slice(MAIN.indexOf('function enqueueRevise<T>('));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    assert.match(body, /const originKey = pendingReviewOrigin\.get\(sessionId\);\n\s*pendingReviewOrigin\.delete\(sessionId\);\n\s*if \(originKey\) next\.finally\(\(\) => originActivity\.reviewEnd\(originKey\)\)\.catch\(\(\) => \{\}\);\n\s*return next;/);
    assert.equal((MAIN.match(/^\s*noteReviewStarted\(/gm) || []).length, 3, '三处调用（备份 handoff、侧栏改写 job、改一页版面文字 job）');
  });
});

test('执行器意外断开（disconnected 回调，过了身份守卫之后）也结束这条会话的来源记录', () => {
  const at = MAIN.indexOf("client.on('disconnected'");
  const h = MAIN.slice(at, at + 1600);
  const guard = h.indexOf('if (sessionClients.get(sessionId) !== entry || retiringClients.has(client)) return;');
  const stop = h.indexOf('originActivity.sessionStopped(sessionId);');
  assert.ok(guard > 0 && stop > guard, '在身份守卫之后（换下来的旧执行器断开不算）');
  assert.ok(stop < h.indexOf('sessionClients.delete(sessionId);'));
});

describe('第 20 轮：KiroLex 自己执行的命令自己登记（不靠引擎的工具标题）', () => {
  test('localMcp 的 commandRunning：开始登记会话的本机目录、记一行 command-start（不打命令全文）；结束就收', () => {
    const at = MAIN.indexOf('commandRunning: (sid, phase, run) => {');
    const h = MAIN.slice(at, MAIN.indexOf('\n    },\n', at));
    assert.match(h, /if \(phase === 'end'\) \{ originActivity\.commandEnd\(run\.key\); return; \}/);
    assert.match(h, /originActivity\.commandStart\(run\.key, \{ session: sid, roots: originRootsFor\(sid, run\.cwd\), command: run\.command \}, \{ owned: true \}\);/, 'KiroLex 自己执行的：这一轮结束不收它');
    assert.match(h, /logger\.info\('write-origin', `command-start session=\$\{sid\} via=localmcp`\);/);
    assert.doesNotMatch(h, /run\.command\}`/, '日志里不出现命令全文');
    assert.match(MAIN, /function originRootsFor\(sessionId: string, cwd\?: string\): string\[\] \{\n\s*return \[cwd \|\| '', sessionFilesDir\(sessionId\), String\(sessionClients\.get\(sessionId\)\?\.localDir \|\| ''\), localToolsDirBySession\.get\(sessionId\) \|\| ''\]\.filter\(Boolean\);/);
  });

  test('后台任务：BgJobManager 每次变化都同步给 originActivity（以任务起止为准）', () => {
    /* 不用 running() 里那份 80 字的摘要（那只给界面 / 落盘）：经 backgroundRuns 从 detail 取完整命令和实际 cwd */
    assert.match(MAIN, /originActivity\.syncBackground\(backgroundRuns\(running, \(sid, jobId\) => bgJobs\.detail\(sid, jobId\)\), \(sid, cwd\) => originRootsFor\(sid, cwd\)\);/);
    assert.doesNotMatch(MAIN, /syncBackground\(running\.map\(/);
  });

  test('localMcp 的 local_bash：执行前 start，finally 里 end（超时 / 出错也收）', () => {
    const MCP = read('src', 'main', 'localMcp.ts');
    const at = MCP.indexOf("case 'local_bash': {");
    const body = MCP.slice(at, MCP.indexOf('    default:', at));
    const start = body.indexOf("deps.commandRunning?.(session.sessionId, 'start'");
    const runAt = body.indexOf("await run('bash'");
    assert.ok(start > 0 && start < runAt, '执行之前登记');
    assert.match(body, /\} finally \{\n\s*try \{ deps\.commandRunning\?\.\(session\.sessionId, 'end', \{ key: runKey, command, cwd \}\); \} catch/);
  });
});

test('后台任务按完整命令和实际 cwd 登记：BgJobManager 变化时经 backgroundRuns 从 detail 取（running() 的摘要只给界面 / 落盘）', () => {
  assert.match(MAIN, /originActivity\.syncBackground\(backgroundRuns\(running, \(sid, jobId\) => bgJobs\.detail\(sid, jobId\)\), \(sid, cwd\) => originRootsFor\(sid, cwd\)\);/);
});
