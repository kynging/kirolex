import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 第 14 轮（2026-12-27）：「右侧 review 还是不行，首先没有直接修改文字的选项，其次输入框应该正好在选中的内容下方
 * （如果下方空间不够就正好上方）」—— 接线检查（替换本身在 docxReplace.test.ts，摆法在 quoteFloat.test.ts）。
 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const RV = read('src/renderer/components/ReviewPane.tsx');
const PV = read('src/renderer/components/PdfView.tsx');
const FLOW = read('src/renderer/components/RevisionFlow.tsx');
const MAIN = read('src/main/index.ts');
const PRE = read('src/main/preload.ts');
const CSS = read('src/renderer/styles/global.css');

describe('工具条上的 ✎ 直接改', () => {
  const bar = RV.slice(RV.indexOf('const quoteBar = '), RV.indexOf('const pageToolRow = '));
  test('有「✎ 直接改」；只有 Word 的 .docx / .doc 能用，PDF 置灰并在 title 里写原因', () => {
    assert.ok(bar.includes("onClick={() => startDirectEdit()}>{t('✎ Edit directly')}</button>"));
    assert.ok(bar.includes('disabled={!directEditable}'));
    assert.ok(RV.includes('const directEditable = quotable && /\\.(docx|doc)$/i.test(path);'));
    assert.ok(bar.includes("t('The original text of a PDF cannot be edited here; comment on it instead')"));
  });
  test('工具条也照同一套规则贴在选区下方 / 上方，按预览栏可见区判断（不用 window.innerHeight）', () => {
    assert.ok(bar.includes('const at = placeQuoteFloat({'));
    assert.ok(bar.includes("rootRef.current?.querySelector('.rv-pdf-pages')"));
    assert.doesNotMatch(bar, /window\.innerHeight|window\.innerWidth/);
  });
  test('选着字滚动时重新报选区（工具条跟着选区走）', () => {
    assert.ok(PV.includes("root?.addEventListener('scroll', onScroll, { capture: true, passive: true });"));
  });
});

describe('✎ 的框：预填原文，Enter / 保存当场写进文件（不经模型），Esc 取消', () => {
  const box = RV.slice(RV.indexOf('const directEditBox = '), RV.indexOf('const startQuote = '));
  const save = RV.slice(RV.indexOf('const saveDirectEdit = '), RV.indexOf('const handDirectEdit = '));
  test('预填原文；Enter 保存、Shift+Enter 换行、Esc 取消', () => {
    assert.ok(RV.includes("setDirectEdit({ key: `dx:${newQuoteId()}`, anchor, text: quoteOneLine(anchor.quote) });"));
    assert.match(box, /e\.key === 'Escape'\) \{ e\.preventDefault\(\); cancel\(\); \}/);
    assert.match(box, /e\.key === 'Enter' && !e\.shiftKey && !e\.nativeEvent\.isComposing\) \{ e\.preventDefault\(\); void saveDirectEdit\(\); \}/);
  });
  test('保存走主进程 docx:replace-text（按原文 + 前后文），不经会话', () => {
    assert.ok(save.includes('window.kiroApi.docxReplaceText?.(sessionId, path, { quote: d.anchor.quote, before: d.anchor.before, after: d.anchor.after }, next)'));
    assert.ok(!save.includes('onSubmit') && !save.includes('queueWordLive') && !save.includes('sendQuote'));
    assert.ok(PRE.includes("ipcRenderer.invoke('docx:replace-text', sessionId, filePath, anchor, text)"));
  });
  test('做不到：框里写明原因，给「交给会话改」—— 走 💬 队列，指令写死、改完核对新文字确实在', () => {
    assert.ok(save.includes("why: t(\"Couldn't change it here: {why}\", { why: res?.error || t('unknown reason') }),"));
    const hand = RV.slice(RV.indexOf('const handDirectEdit = '), RV.indexOf('const directEditBox = '));
    assert.ok(hand.includes('const instruction = handInstruction(d.anchor.quote, want);'));
    /* 指令存成这条标记的草稿：重试（sendQuote(k)）/ 恢复后再发还是这句 */
    assert.ok(hand.includes('setDraftLive((cur) => ({ ...cur, [key]: instruction }));'));
    assert.ok(hand.includes('sendQuote(key, mark, { text: instruction });'));
    assert.ok(RV.includes('const bad = res.ok && verify ? await verify() : null;'));
    assert.ok(box.includes("onClick={handDirectEdit}>{t('Hand it to the session')}</button>"));
  });
  test('核对规则在 sendQuote 里从草稿认出来（首次、重试、恢复都走这里）：按原文上下文看目标位置；取不到最新文字 = 核对失败', () => {
    const send = RV.slice(RV.indexOf('const sendQuote = '), RV.indexOf('const sendPage = '));
    assert.ok(send.includes("const handWant = m.kind === 'revise' ? parseHandInstruction(m.anchor.quote, text) : null;"));
    assert.ok(send.includes('const r = checkHandResult(await freshTexts(() => false), m.anchor, handWant);'));
    assert.ok(send.includes("r === 'unreadable' ? t('Could not check the result: the latest text of the document could not be read')"));
    assert.ok(send.includes('`${QUOTE_GLYPH[m.kind]}「${shortQuote(m.anchor.quote)}」`, verify);'));
    /* 回调不再从外面传进来（重试时会丢）；外面只能给字 */
    assert.ok(send.includes('const sendQuote = (key: string, fresh?: QuoteMark, opts?: { text?: string }) => {'));
  });
  test('保存时文件被别的改动改过（changed）：框里的字留着、提示再保存，不给「交给会话改」', () => {
    assert.ok(save.includes("res?.code !== 'changed'"));
    assert.ok(box.includes("onClick={handDirectEdit}>{t('Hand it to the session')}</button>"));
  });
  test('✎ 的框和 💬 / ＋ 一样贴在选中的字旁边（第 21 轮：同一个 pv-open-layer 上的框）；找不到位置时留在原处，不再退到页底下', () => {
    assert.ok(RV.includes('key: directEdit.key, kind: \'revise\' as const, start: directHit.start, end: directHit.end, active: true,'));
    assert.ok(RV.includes('{openSel.dx ? directEditBox(openPage) : quoteBox(openSel.key, openPage)}'));
    assert.ok(!RV.includes('{directEdit && !directHit && directEdit.anchor.page === page && directEditBox(page)}'));
  });
});

describe('主进程：精确替换、写前备份 + file-history、写后核对', () => {
  const h = MAIN.slice(MAIN.indexOf("ipcMain.handle('docx:replace-text'"), MAIN.indexOf("ipcMain.handle('review:write-file'"));
  test('同一道闸（reviewTarget）；只认本机 .docx', () => {
    assert.ok(h.includes('const t = reviewTarget(sessionId, filePath);'));
    assert.ok(h.includes("if (!/\\.docx$/i.test(want)) return { ok: false, code: 'format',"));
  });
  test('落盘走 replaceInDocxFile（同一份文件串行、写前重核盘上没变、写完核对；顺序见 docxReplaceFile.test.ts），备份 + noteKirolexWrite 由这里给', () => {
    assert.ok(h.includes('const res = await replaceInDocxFile(want, a, next, {'));
    assert.ok(h.includes('backup: (before) => !!saveReviewBackup(want, before),'));
    assert.ok(h.includes('note: (buf) => noteKirolexWrite(want, buf),'));
    assert.ok(h.includes("res.code === 'changed' ? tr('The file was changed by something else while saving, so nothing was written. Your text is kept; save again')"));
    /* 不再自己读一份、算完直接整份写回去 */
    assert.ok(!h.includes('fs.writeFileSync('));
    const F = read('src/main/docxReplaceFile.ts');
    const iBackup = F.indexOf('if (!hooks.backup(before))');
    const iRecheck = F.indexOf("if (!now.equals(before)) return { ok: false, code: 'changed' };");
    const iNote = F.indexOf('hooks.note(res.buf);');
    const iWrite = F.indexOf('fs.writeFileSync(file, res.buf);');
    const iVerify = F.indexOf('checked = await verifyDocxReplace(fs.readFileSync(file), res.expect);');
    assert.ok(iBackup > 0 && iRecheck > iBackup && iNote > iRecheck && iWrite > iNote && iVerify > iWrite);
  });
});

describe('输入框都贴在选区下方（页面视图、修订视图）；修订视图不再停靠在顶上', () => {
  test('修订视图：按流式正文里那段字（mark）的 getClientRects 贴框；源码里不再有 rev-flow-quote-dock', () => {
    const OB = read('src/renderer/components/OpenBoxLayer.tsx');
    assert.ok(OB.includes("const marks = Array.from(flow.querySelectorAll('mark[data-quote-key]')).filter((m) => (m as HTMLElement).dataset.quoteKey === t.key);"));
    assert.ok(OB.includes('const rects = marks.flatMap((m) => Array.from(m.getClientRects()));'));
    for (const src of [RV, PV, FLOW, CSS]) assert.ok(!src.includes('rev-flow-quote-dock'));
  });
  test('上下都放不下时限高、框内部滚动', () => {
    const FB = read('src/renderer/components/FloatBox.tsx');
    assert.ok(FB.includes("...(shown.at?.maxH ? { maxHeight: shown.at.maxH, overflowY: 'auto' as const } : {})"));
    /* 按预览栏可见区（滚动容器）判断上下 */
    assert.ok(FB.includes("const host = el?.closest('.rv-pdf-pages') as HTMLElement | null;"));
  });
  test('框里的东西等量出可见区之后才挂上（autoFocus 的输入框挂上时已在看得见的位置，不会把预览栏滚走、选区跑掉）', () => {
    const FB = read('src/renderer/components/FloatBox.tsx');
    assert.ok(FB.includes('>{ready ? children : null}</div>'));
    assert.ok(FB.includes('const [size, setSize] = useState({ w: 440, h: 130 });'));
  });
  test('工具条按自己量出来的大小摆（不按写死的宽度，免得放得下也被推到左边）', () => {
    assert.ok(RV.includes('      box: { w: Math.min(quoteBarSize.w, barMaxW), h: quoteBarSize.h },'));
    assert.ok(RV.includes("const el = rootRef.current?.querySelector('.rv-quote-bar') as HTMLElement | null;"));
  });
});
