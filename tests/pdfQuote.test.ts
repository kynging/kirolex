import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  QUOTE_CONTEXT, anchorFromRange, locateQuote, pageTextOfItems, quoteKey, parseQuoteKey, quotePromptLine,
  quoteHandOffRules, liveQuotes, shortQuote, quotesToSave, restoreQuotes, quoteListPage, type QuoteMark,
} from '../src/renderer/pdfQuote.ts';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Word 预览里「对一句话提意见」（2026-12-24）的纯逻辑：选区 → 锚点（页号 + 原文 + 前后各约 40 字），
 * 按原文 + 上下文在（可能已被改过的）文档里找回它，找不到就是「原文已变」，提交时拼进给会话的那条消息。
 */
const page1 = '第一章 总则\n本公司的目标是提高客户满意度。为此，我们需要持续改进服务流程。\n'
  + '第二条 客户满意度每季度评估一次，评估结果报管理层。\n';
const page2 = '第三条 服务流程的改进由运营部负责。\n第四条 客户满意度低于 80 分时，运营部须在两周内提交改进方案。\n';

describe('页面文字（和 pdf.js 文字层同一个口径）', () => {
  test('文字项按顺序拼，hasEOL 的地方是换行；空串项不占位', () => {
    const text = pageTextOfItems([
      { str: '第一章', hasEOL: false }, { str: ' ', hasEOL: false }, { str: '总则', hasEOL: true },
      { str: '', hasEOL: true }, { str: '正文', hasEOL: false }, { type: 'beginMarkedContent' } as any,
    ]);
    assert.equal(text, '第一章 总则\n\n正文');
  });
});

describe('选区 → 锚点', () => {
  test('记页号、选中的原文、前后各约 40 字的上下文', () => {
    const start = page1.indexOf('提高客户满意度');
    const a = anchorFromRange(page1, start, start + '提高客户满意度'.length, 1)!;
    assert.equal(a.page, 1);
    assert.equal(a.quote, '提高客户满意度');
    assert.equal(a.before, page1.slice(Math.max(0, start - QUOTE_CONTEXT), start));
    assert.ok(a.before.endsWith('本公司的目标是'));
    assert.ok(a.after.startsWith('。为此'));
    assert.equal(a.after.length, QUOTE_CONTEXT);
    assert.equal(QUOTE_CONTEXT, 40);
  });
  test('选区两头的空白去掉，上下文跟着挪；只选了空白给 null', () => {
    const start = page1.indexOf('第二条') - 1;            // 带上前面那个换行
    const a = anchorFromRange(page1, start, start + 1 + '第二条'.length + 1, 1)!;
    assert.equal(a.quote, '第二条');
    assert.ok(a.before.endsWith('流程。\n'));
    assert.equal(anchorFromRange(page1, 3, 4, 1), null);   // 只有一个空格
    assert.equal(anchorFromRange(page1, 6, 7, 1), null);   // 只有一个换行
    assert.equal(anchorFromRange(page1, 3, 3, 1), null);
  });
  test('选区跨行：原文里的换行留着（提示里按原样给）', () => {
    const start = page1.indexOf('服务流程。');
    const end = page1.indexOf('第二条') + 3;
    const a = anchorFromRange(page1, start, end, 1)!;
    assert.equal(a.quote, '服务流程。\n第二条');
  });
});

describe('按原文 + 上下文找回它', () => {
  test('原文多次出现：用上下文认出是哪一处（同页、跨页都行）', () => {
    const pages = [page1, page2];
    // 「客户满意度」在第 1 页出现两次、第 2 页一次：分别对着第 1 页第二处、第 2 页那一处选
    const second = page1.indexOf('客户满意度', page1.indexOf('客户满意度') + 1);
    const a1 = anchorFromRange(page1, second, second + 5, 1)!;
    assert.deepEqual(locateQuote(pages, a1), { page: 1, start: second, end: second + 5 });
    const p2 = page2.indexOf('客户满意度');
    const a2 = anchorFromRange(page2, p2, p2 + 5, 2)!;
    assert.deepEqual(locateQuote(pages, a2), { page: 2, start: p2, end: p2 + 5 });
    // 第 1 页第一处
    const first = page1.indexOf('客户满意度');
    const a0 = anchorFromRange(page1, first, first + 5, 1)!;
    assert.deepEqual(locateQuote(pages, a0), { page: 1, start: first, end: first + 5 });
  });
  test('文档被改过、这句挪到了下一页：照样找得到（按上下文，不死认页号）', () => {
    const start = page1.indexOf('评估结果报管理层');
    const a = anchorFromRange(page1, start, start + 8, 1)!;
    const moved = ['新加的一页。\n', page1];          // 前面插了一页
    const hit = locateQuote(moved, a)!;
    assert.equal(hit.page, 2);
    assert.equal(moved[1].slice(hit.start, hit.end), '评估结果报管理层');
  });
  test('换行 / 空格变了（重新排版）也认：比的时候不看空白', () => {
    const start = page1.indexOf('持续改进服务流程');
    const a = anchorFromRange(page1, start, start + 8, 1)!;
    const reflowed = [page1.replace('持续改进', '持续\n改进')];
    const hit = locateQuote(reflowed, a)!;
    assert.equal(reflowed[0].slice(hit.start, hit.end), '持续\n改进服务流程');
  });
  test('原来那一处没了、同样的字别处还有：上下文对不上就算失效，不跳到别处去', () => {
    const before = '甲方条款：付款期限十天。乙方条款：付款期限三十天。';
    const start = before.indexOf('付款期限');
    const a = anchorFromRange(before, start, start + 4, 1)!;
    assert.deepEqual(locateQuote([before], a), { page: 1, start, end: start + 4 });
    const after = before.replace('甲方条款：付款期限十天', '甲方条款：结算周期十天');
    assert.equal(locateQuote([after], a), null);
  });
  test('只有一边的上下文对得上（另一边被改了）也不认 —— 宁可标失效，不猜', () => {
    const text = '第一条 为提高客户满意度，规范客户服务流程，明确各部门职责。';
    const start = text.indexOf('规范客户服务流程');
    const a = anchorFromRange(text, start, start + 8, 1)!;
    assert.equal(locateQuote([text.replace('明确各部门职责', '另外再说')], a), null);
    assert.equal(locateQuote([text.replace('为提高客户满意度', '为了别的')], a), null);
  });
  test('重新排版后这句被挤到下一页开头：上下文跨页照样对得上', () => {
    const text = '本公司的目标是提高客户满意度。为此，我们需要持续改进服务流程。';
    const start = text.indexOf('持续改进服务流程');
    const a = anchorFromRange(text, start, start + 8, 1)!;
    const cut = text.indexOf('持续');
    const hit = locateQuote([text.slice(0, cut), text.slice(cut)], a)!;
    assert.equal(hit.page, 2);
    assert.equal(hit.start, 0);
  });
  test('原文找不到（已经被改掉了）→ null（界面标「原文已变」、不发出去）', () => {
    const start = page1.indexOf('提高客户满意度');
    const a = anchorFromRange(page1, start, start + 7, 1)!;
    assert.equal(locateQuote([page1.replace('提高客户满意度', '降低成本'), page2], a), null);
    assert.equal(locateQuote([], a), null);
  });
});

describe('标记的键', () => {
  test('三种：💬 改这里 / ✕ 删掉这段 / ＋ 在这后面加，键里带编号、能解析回来', () => {
    assert.equal(quoteKey('revise', 'a1'), 'qc:a1');
    assert.equal(quoteKey('drop', 'a1'), 'qd:a1');
    assert.equal(quoteKey('insert', 'a1'), 'qi:a1');
    assert.deepEqual(parseQuoteKey('qi:a1'), { kind: 'insert', id: 'a1' });
    assert.equal(parseQuoteKey('12'), null);
    assert.equal(parseQuoteKey('note:3'), null);
    assert.equal(parseQuoteKey('drop:3'), null);
  });
  test('liveQuotes：✕ 不用写字就算；💬 / ＋ 要写了字才算；找不到原文的单列出来、不发', () => {
    const anchor = { page: 1, quote: '甲', before: '', after: '' };
    const quotes: Record<string, QuoteMark> = {
      'qc:1': { kind: 'revise', anchor }, 'qd:2': { kind: 'drop', anchor }, 'qi:3': { kind: 'insert', anchor }, 'qc:4': { kind: 'revise', anchor },
    };
    const res = liveQuotes(quotes, { 'qc:1': '改短一点', 'qi:3': '  ', 'qc:4': '换个说法' }, (k) => (k === 'qc:4' ? 'gone' : 'found'));
    assert.deepEqual(res.send.map((x) => x.key), ['qc:1', 'qd:2']);
    assert.deepEqual(res.stale.map((x) => x.key), ['qc:4']);
    assert.deepEqual(res.pending, []);
  });
  test('还没在当前这一版文档里核对过的（文字还在取 / 刚重新转换）：不发、也不算「原文已变」，留着等核对', () => {
    const anchor = { page: 1, quote: '甲', before: '', after: '' };
    const quotes: Record<string, QuoteMark> = { 'qd:1': { kind: 'drop', anchor }, 'qc:2': { kind: 'revise', anchor } };
    const res = liveQuotes(quotes, { 'qc:2': '改' }, () => 'pending');
    assert.deepEqual(res.send, []);
    assert.deepEqual(res.stale, []);
    assert.deepEqual(res.pending.map((x) => x.key), ['qd:1', 'qc:2']);
  });
});

describe('落在已经不存在的页上的那几条', () => {
  test('文档缩短了：原来第 5 页的标记列到最后一页底下（看得见、能撤销）；页数还不知道时按原页号', () => {
    assert.equal(quoteListPage(5, 1), 1);
    assert.equal(quoteListPage(2, 3), 2);
    assert.equal(quoteListPage(4, 0), 4);
  });
});

describe('提交给会话的那一行', () => {
  const start = page1.indexOf('提高客户满意度');
  const a = anchorFromRange(page1, start, start + 7, 1)!;
  test('写清第几页、原文（引号）、上下文、要怎么改', () => {
    const line = quotePromptLine('revise', a, '改成「提升客户体验」', 1);
    assert.match(line, /第 1 页/);
    assert.ok(line.includes('「提高客户满意度」'));
    assert.ok(line.includes('本公司的目标是'));    // 上文
    assert.ok(line.includes('。为此'));            // 下文
    assert.ok(line.includes('改成「提升客户体验」'));
  });
  test('✕ 是删掉这段原文；＋ 是在这段原文后面加；页号按此刻找到的那一页说', () => {
    assert.match(quotePromptLine('drop', a, '', 1), /删掉/);
    const ins = quotePromptLine('insert', a, '（以年度为单位）', 3);
    assert.match(ins, /第 3 页/);
    assert.match(ins, /后面/);
    assert.ok(ins.includes('（以年度为单位）'));
  });
  test('中文之间的折行直接接上，不留空格把词拆开；英文的换行变空格', () => {
    const b = { page: 1, quote: '实际情\n况', before: 'ab\ncd', after: '' };
    const line = quotePromptLine('revise', b, '改', 1);
    assert.ok(line.includes('「实际情况」'));
    assert.ok(line.includes('ab cd'));
  });
  test('上下文里的换行压成空格（一条一行）', () => {
    const s = page1.indexOf('第二条');
    const b = anchorFromRange(page1, s, s + 3, 1)!;
    const line = quotePromptLine('revise', b, '改成第 2 条', 1);
    assert.ok(!line.includes('\n'));
  });
  test('附带的口径：只改这一处、原文件上改、不另存、文件名不加版本号', () => {
    const rules = quoteHandOffRules();
    assert.match(rules, /只改/);
    assert.match(rules, /原文件/);
    assert.match(rules, /另存/);
    assert.match(rules, /版本号/);
  });
  test('shortQuote：长原文截短显示', () => {
    assert.equal(shortQuote('短的'), '短的');
    const long = '甲'.repeat(60);
    assert.ok(shortQuote(long).length < 40);
    assert.ok(shortQuote(long).endsWith('…'));
  });
});

describe('草稿落盘后恢复', () => {
  const anchor = { page: 2, quote: '客户满意度', before: '第四条 ', after: '低于 80 分时' };
  test('存：只存还算数的那几条（✕ 一直算，💬 / ＋ 要写了字）；读回来锚点、种类都在', () => {
    const quotes: Record<string, QuoteMark> = {
      'qc:a1': { kind: 'revise', anchor }, 'qd:a2': { kind: 'drop', anchor }, 'qi:a3': { kind: 'insert', anchor },
    };
    const saved = quotesToSave(quotes, { 'qc:a1': '改成「客户评分」', 'qi:a3': '' });
    assert.deepEqual(Object.keys(saved).sort(), ['qc:a1', 'qd:a2']);
    // 经过一次 JSON（落盘就是这样）
    const back = restoreQuotes(JSON.parse(JSON.stringify(saved)));
    assert.deepEqual(back, { 'qc:a1': { kind: 'revise', anchor }, 'qd:a2': { kind: 'drop', anchor } });
  });
  test('读：坏的 / 不认识的条目丢掉，不把意见挂到别处', () => {
    const back = restoreQuotes({
      'qc:ok': { kind: 'revise', anchor },
      'qc:nopage': { kind: 'revise', anchor: { ...anchor, page: 0 } },
      'qc:noquote': { kind: 'revise', anchor: { ...anchor, quote: '  ' } },
      'qx:weird': { kind: 'revise', anchor },
      'qd:kindmismatch': { kind: 'revise', anchor },
      '12': { kind: 'revise', anchor },
    });
    assert.deepEqual(Object.keys(back), ['qc:ok']);
    assert.deepEqual(restoreQuotes(null), {});
    assert.deepEqual(restoreQuotes('x'), {});
  });
  test('接线：loadMarks 读 quotes、存草稿时带上 quotes（和别的草稿同一份、同一个开关）', () => {
    const RV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ReviewPane.tsx'), 'utf8');
    assert.ok(RV.includes('return restoreQuotes(saved?.quotes);'));
    assert.ok(RV.includes('useState<Record<string, QuoteMark>>(() => loadQuotes(path, sessionId))'));
    assert.ok(RV.includes('const quotesSaved = quotesToSave(quotesRef.current, draftLive);'));
    assert.ok(RV.includes('...(Object.keys(quotesSaved).length ? { quotes: quotesSaved } : {})'));
  });
});

describe('接线（ReviewPane / PdfView）', () => {
  const RV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ReviewPane.tsx'), 'utf8');
  const PV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/PdfView.tsx'), 'utf8');
  test('只给 Word 类和 .pdf 叠文字层；PPT 不叠（行为不变）', async () => {
    const m = /export const QUOTABLE_RE = (\/.+\/i);/.exec(RV);
    assert.ok(m);
    const re = new Function(`return ${m![1]}`)() as RegExp;
    for (const p of ['a.docx', 'a.DOC', 'a.odt', 'a.rtf', 'a.pdf']) assert.ok(re.test(p), p);
    for (const p of ['a.pptx', 'a.ppt', 'a.odp', 'a.md']) assert.ok(!re.test(p), p);
    assert.ok(RV.includes('quoteLayer={quotable ? {'));
    assert.ok(RV.includes('const quotable = on && isDeck && QUOTABLE_RE.test(path);'));
  });
  test('提交：和别的 deck 标记拼进同一条交给会话的消息；原文找不到的不发；附上只改这一处的口径', () => {
    const sub = RV.slice(RV.indexOf('const submitAll'), RV.indexOf('/** 排着的改动锁住的行'));
    assert.ok(sub.includes('handOff.push(quotePromptLine(q.mark.kind, q.mark.anchor, q.text, quotePage(q.key) || q.mark.anchor.page));'));
    assert.ok(sub.includes('if (quoteSent.length) handOff.push(quoteHandOffRules());'));
    assert.ok(sub.includes('const quoteSent = [...marks.quoted.send].sort('));
    assert.ok(RV.includes('quoted: liveQuotes(quotes, draftLive, quoteStatus)'));
    // 发出去之前先备份（沿用 sendToSession）
    assert.ok(sub.includes('sendToSession('));
  });
  test('选中一段：PdfView 只在两头都在同一页文字层里时报；拖着选完松手不会点开大图', () => {
    assert.ok(PV.includes("closest('.textLayer[data-quote-page]')"));
    assert.ok(PV.includes('if (quoteOn && selectedWithin(e.currentTarget)) return;'));
    assert.ok(PV.includes('new (pdfjs as any).TextLayer({ textContentSource: tc, container: el, viewport: page.getViewport({ scale }) })'));
    // 放大视图里也有文字层
    assert.ok(PV.includes('{quoteMarks && zoomScale > 0 && <PdfTextLayer doc={doc} index={page} scale={zoomScale} marks={quoteMarks} />}'));
  });
  test('工具条按下不丢选区；三种各一个按钮', () => {
    assert.ok(RV.includes('<div className="rv-quote-bar" role="toolbar" style={style} onMouseDown={(e) => e.preventDefault()}>'));
    for (const k of ["startQuote('revise')", "startQuote('drop')", "startQuote('insert')"]) assert.ok(RV.includes(k), k);
  });
});

describe('定位绑在当前这一版文档上', () => {
  const RV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ReviewPane.tsx'), 'utf8');
  const PV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/PdfView.tsx'), 'utf8');
  test('换了一版 PDF（重新转换）就把页文字清掉 → 全部待核对；只认当前这一版取出来的文字', () => {
    assert.ok(RV.includes('bytesRef.current = buf;\n      setPageTexts(null);'));
    assert.ok(RV.includes('onTexts: (texts, src) => { if (src === bytesRef.current) setPageTexts(texts); },'));
    assert.ok(PV.includes('if (!cancelled && src) quoteRef.current?.onTexts(texts, src);'));
  });
  test('只有在当前这一版里确认找到的才发；还没核对完的标「核对中」', () => {
    assert.ok(RV.includes("const quoteStatus = (k: string): QuoteStatus => (!pageTexts ? 'pending' : located[k] ? 'found' : 'gone');"));
    assert.ok(RV.includes("t('Checking text…')"));
  });
  test('列表：落在已经不存在的页上的那几条列到最后一页，写上原来的页号', () => {
    assert.ok(RV.includes('quoteListPage(quotePage(k), pageCount || 0) === page'));
    assert.ok(RV.includes("t('(was page {n})', { n: quotePage(k) })"));
  });
});
