import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import JSZip from 'jszip';
import { replaceInDocx, docxParagraphs } from '../src/main/docxReplace.ts';

/**
 * ✎ 直接改（第 14 轮：「首先没有直接修改文字的选项」）—— 不经模型，主进程按「原文 + 前后文」在 docx 的 document.xml 里精确替换。
 * 选区在同一段里：新文字沿用这一段**第一个被选中的 run** 的格式；跨 run 时后面那几个 run 里被选中的字删掉、格式不动。
 * 做不到（跨段落、跨表格单元格、出现多处分不出、找不到）不猜，给原因。
 */
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
async function makeDocx(bodyXml: string, extra: Record<string, string> = {}): Promise<Buffer> {
  const zip = new JSZip();
  for (const [name, xml] of Object.entries(extra)) zip.file(name, xml);
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${bodyXml}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const run = (text: string, rpr = '') => `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
const para = (...runs: string[]) => `<w:p><w:pPr><w:pStyle w:val="Body"/></w:pPr>${runs.join('')}</w:p>`;
async function xmlOf(buf: Buffer): Promise<string> {
  return (await JSZip.loadAsync(buf)).file('word/document.xml')!.async('string');
}

describe('同一个 run 里：原地换字，格式不动', () => {
  test('替换掉选中的那几个字，前后照旧；这一段别的 run 不动', async () => {
    const doc = await makeDocx(para(run('第一条 为提高客户满意度，规范客户服务流程。', '<w:b/>'), run('（试行）', '<w:i/>')));
    const res = await replaceInDocx(doc, { quote: '规范客户服务流程', before: '提高客户满意度，', after: '。（试行）' }, '统一服务标准');
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    const ps = await docxParagraphs(res.buf);
    assert.equal(ps[0].text, '第一条 为提高客户满意度，统一服务标准。（试行）');
    const xml = await xmlOf(res.buf);
    assert.match(xml, /<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">第一条 为提高客户满意度，统一服务标准。<\/w:t>/);
    assert.match(xml, /<w:rPr><w:i\/><\/w:rPr><w:t xml:space="preserve">（试行）<\/w:t>/);
  });
  test('XML 里要转义的字（< & "）照样对得上、写进去也转义', async () => {
    const doc = await makeDocx(para(run('A &amp; B &lt;旧&gt; C')));
    const res = await replaceInDocx(doc, { quote: '<旧>', before: 'A & B ', after: ' C' }, '<新 & 好>');
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    assert.equal((await docxParagraphs(res.buf))[0].text, 'A & B <新 & 好> C');
    assert.match(await xmlOf(res.buf), /A &amp; B &lt;新 &amp; 好&gt; C/);
  });
});

describe('跨 run：沿用第一个被选中的 run 的格式，后面的 run 里被选中的字删掉', () => {
  test('选中「客户服务」跨了加粗和普通两个 run → 新字写进加粗那个 run，普通 run 剩下没选中的部分', async () => {
    const doc = await makeDocx(para(run('规范客户', '<w:b/>'), run('服务流程', ''), run('，明确职责。', '<w:u w:val="single"/>')));
    const res = await replaceInDocx(doc, { quote: '客户服务', before: '规范', after: '流程，明确职责。' }, '售后');
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    const ps = await docxParagraphs(res.buf);
    assert.equal(ps[0].text, '规范售后流程，明确职责。');
    const xml = await xmlOf(res.buf);
    assert.match(xml, /<w:rPr><w:b\/><\/w:rPr><w:t xml:space="preserve">规范售后<\/w:t>/);
    assert.match(xml, /<w:r><w:t xml:space="preserve">流程<\/w:t><\/w:r>/);
    assert.match(xml, /<w:u w:val="single"\/><\/w:rPr><w:t xml:space="preserve">，明确职责。<\/w:t>/);
  });
  test('跨三个 run（中间那个整段被选中）：中间的 run 清空', async () => {
    const doc = await makeDocx(para(run('甲乙', '<w:b/>'), run('丙丁', '<w:i/>'), run('戊己')));
    const res = await replaceInDocx(doc, { quote: '乙丙丁戊', before: '甲', after: '己' }, 'X');
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    assert.equal((await docxParagraphs(res.buf))[0].text, '甲X己');
  });
});

describe('原文出现多处：靠上下文认出是哪一处', () => {
  test('两段都有「付款期限」，上下文认出是乙方那一处', async () => {
    const doc = await makeDocx(para(run('甲方条款：付款期限十天。')) + para(run('乙方条款：付款期限三十天。')));
    const res = await replaceInDocx(doc, { quote: '付款期限', before: '十天。乙方条款：', after: '三十天。' }, '结算周期');
    assert.equal(res.ok, true, JSON.stringify(res));
    if (!res.ok) return;
    const ps = await docxParagraphs(res.buf);
    assert.equal(ps[0].text, '甲方条款：付款期限十天。');
    assert.equal(ps[1].text, '乙方条款：结算周期三十天。');
  });
  test('上下文也一模一样 → 分不出，不猜（ambiguous）', async () => {
    const doc = await makeDocx(para(run('注：以上为示例。')) + para(run('注：以上为示例。')));
    const res = await replaceInDocx(doc, { quote: '示例', before: '注：以上为', after: '。' }, '样例');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'ambiguous');
  });
  test('页眉单独认：前文开头夹着 PDF 的页眉 / 页码整行（页眉那行在 docx 真正的页眉 header1.xml 里）—— 去掉后两边都对得上，认', async () => {
    const doc = await makeDocx(para(run('第六条 现场服务。')) + para(run('第七条 服务流程的改进由运营部负责组织，每半年评审一次。')), {
      'word/header1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W}>${para(run('客户服务管理规定（2026 版）'))}</w:hdr>`,
    });
    const res = await replaceInDocx(doc, { quote: '运营部', before: '客户服务管理规定（2026 版）\n第 3 页\n第七条 服务流程的改进由', after: '负责组织，每半年评审一次。' }, '质量部');
    assert.equal(res.ok, true, JSON.stringify(res));
  });
  test('回归（审查意见）：目标段落整段被删掉、只剩另一处同文 —— 前文那行（旧正文，页眉里也没有）不能当页眉丢掉，拒绝', async () => {
    const doc = await makeDocx(para(run('Party A terms: payment deadline shall be thirty business days.')));
    const res = await replaceInDocx(doc, { quote: 'payment deadline', before: 'Party B terms:\n', after: ' shall be thirty business days.' }, 'invoice due date');
    assert.equal(res.ok, false, JSON.stringify(res));
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('有页眉、但那行不是页眉里的字：照样当上下文，对不上就拒绝', async () => {
    const doc = await makeDocx(para(run('Party A terms: payment deadline shall be thirty business days.')), {
      'word/header1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W}>${para(run('Master Agreement'))}</w:hdr>`,
    });
    const res = await replaceInDocx(doc, { quote: 'payment deadline', before: 'Master Agreement\nParty B terms: ', after: ' shall be thirty business days.' }, 'x');
    assert.equal(res.ok, false, JSON.stringify(res));
  });
  test('那行只是页眉里一段字的一部分（「Agreement」对页眉「Master Agreement」）：不算页眉，照样当上下文，对不上就拒绝', async () => {
    const doc = await makeDocx(para(run('Party A terms: payment deadline shall be thirty business days.')), {
      'word/header1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W}>${para(run('Master Agreement'))}</w:hdr>`,
    });
    /* 旧选区前文只有被删掉的那一行旧正文「Agreement」；当成页眉丢掉就会靠后文放行到 Party A 那一处 */
    const res = await replaceInDocx(doc, { quote: 'payment deadline', before: 'Agreement\n', after: ' shall be thirty business days.' }, 'x');
    assert.equal(res.ok, false, JSON.stringify(res));
  });
  test('页眉左 / 右两块用制表符隔开、PDF 里拆成两行：每一块都认得出', async () => {
    const doc = await makeDocx(para(run('第七条 服务流程的改进由运营部负责组织，每半年评审一次。')), {
      'word/header1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W}><w:p><w:r><w:t>客户服务管理规定</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>内部资料</w:t></w:r></w:p></w:hdr>`,
    });
    const res = await replaceInDocx(doc, { quote: '运营部', before: '客户服务管理规定\n内部资料\n第七条 服务流程的改进由', after: '负责组织，每半年评审一次。' }, '质量部');
    assert.equal(res.ok, true, JSON.stringify(res));
  });
  test('页脚单独认：后文结尾夹着页码行，页脚里真有页码域（「- PAGE -」，简单域）—— 去掉后对得上，认', async () => {
    const doc = await makeDocx(para(run('第八条 各部门应于每月五日前提交数据。')) + para(run('第九条 本规定自发布之日起施行。')), {
      'word/footer1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W}><w:p>${run('- ')}<w:fldSimple w:instr=" PAGE ">${run('1')}</w:fldSimple>${run(' -')}</w:p></w:ftr>`,
    });
    const res = await replaceInDocx(doc, { quote: '每月五日', before: '第八条 各部门应于', after: '前提交数据。\n- 3 -' }, '每月三日');
    assert.equal(res.ok, true, JSON.stringify(res));
  });
  test('页码域的复杂写法（fldChar begin / instrText PAGE / separate / end）、「第 X 页 共 Y 页」—— 也认', async () => {
    const fld = (instr: string, shown: string) => `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>${run(shown)}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    const doc = await makeDocx(para(run('第七条 服务流程的改进由运营部负责组织，每半年评审一次。')), {
      'word/footer2.xml': `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W}><w:p>${run('第 ')}${fld('PAGE', '1')}${run(' 页 共 ')}${fld('NUMPAGES', '9')}${run(' 页')}</w:p></w:ftr>`,
    });
    const res = await replaceInDocx(doc, { quote: '运营部', before: '第七条 服务流程的改进由', after: '负责组织，每半年评审一次。\n第 3 页 共 12 页' }, '质量部');
    assert.equal(res.ok, true, JSON.stringify(res));
  });
  test('回归（审查意见）：前文是一行数字「2」，正文里那一处前面是「1」、文档没有页码域 —— 不当页码丢掉，拒绝', async () => {
    const doc = await makeDocx(para(run('1')) + para(run('payment deadline shall be thirty business days.')));
    const res = await replaceInDocx(doc, { quote: 'payment deadline', before: '2\n', after: ' shall be thirty business days.' }, 'invoice due date');
    assert.equal(res.ok, false, JSON.stringify(res));
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('像页码的行（「- 3 -」「第 3 页」）但页眉页脚里没有页码域：照样当上下文，对不上就拒绝', async () => {
    const doc = await makeDocx(para(run('第八条 各部门应于每月五日前提交数据。')), {
      'word/footer1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W}>${para(run('内部资料'))}</w:ftr>`,
    });
    for (const tail of ['\n- 3 -', '\n第 3 页', '\n3']) {
      const res = await replaceInDocx(doc, { quote: '每月五日', before: '第八条 各部门应于', after: `前提交数据。${tail}` }, '每月三日');
      assert.equal(res.ok, false, tail + ' ' + JSON.stringify(res));
    }
  });
  test('页脚里的页码是写死的字（不是域）：只认那个字本身', async () => {
    const doc = await makeDocx(para(run('第八条 各部门应于每月五日前提交数据。')), {
      'word/footer1.xml': `<?xml version="1.0" encoding="UTF-8"?><w:ftr ${W}>${para(run('第 1 页'))}</w:ftr>`,
    });
    assert.equal((await replaceInDocx(doc, { quote: '每月五日', before: '第八条 各部门应于', after: '前提交数据。\n第 1 页' }, 'x')).ok, true);
    assert.equal((await replaceInDocx(doc, { quote: '每月五日', before: '第八条 各部门应于', after: '前提交数据。\n第 2 页' }, 'x')).ok, false);
  });
  test('回归（审查意见）：后文一样、前文明确不同（Party B 对 Party A）—— 拒绝，不改甲方那一处', async () => {
    /* 选的是 Party B 那条的 payment deadline；之后 Party B 那条被改成 settlement period，只剩 Party A 那条还有 payment deadline */
    const doc = await makeDocx(para(run('Party A: the payment deadline shall be thirty business days.')) + para(run('Party B: the settlement period shall be thirty business days.')));
    const res = await replaceInDocx(doc, { quote: 'payment deadline', before: 'thirty business days.\nParty B: the ', after: ' shall be thirty business days.' }, 'invoice due date');
    assert.equal(res.ok, false, JSON.stringify(res));
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('回归（中文）：后文一样、前文「乙方」对「甲方」—— 拒绝', async () => {
    const doc = await makeDocx(para(run('甲方条款：付款期限为三十个工作日。')) + para(run('乙方条款：结算周期为三十个工作日。')));
    const res = await replaceInDocx(doc, { quote: '付款期限', before: '三十个工作日。\n乙方条款：', after: '为三十个工作日。' }, '账期');
    assert.equal(res.ok, false, JSON.stringify(res));
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('正文里有的那行不能当页眉去掉：前文开头那行对不上就是对不上', async () => {
    const doc = await makeDocx(para(run('第一章 总则')) + para(run('甲方条款：付款期限为三十个工作日。')));
    /* 前文开头那行「第一章 总则」正文里有 —— 不是页眉，不能去掉；于是按原样比，「乙方」对「甲方」对不上 */
    const res = await replaceInDocx(doc, { quote: '付款期限', before: '第一章 总则\n乙方条款：', after: '为三十个工作日。' }, '账期');
    assert.equal(res.ok, false, JSON.stringify(res));
  });
  test('回归（审查意见）：目标那一处已被改掉、别处还剩一处相同原文 —— 不改别处，拒绝（not-found），原文件不动', async () => {
    /* 选的是乙方条款里的「付款期限」；之后乙方那一处被外部改成「结算周期」，只剩甲方条款里还有一处「付款期限」 */
    const doc = await makeDocx(para(run('甲方条款：付款期限十天。')) + para(run('乙方条款：结算周期三十天。')));
    const res = await replaceInDocx(doc, { quote: '付款期限', before: '甲方条款：付款期限十天。乙方条款：', after: '三十天。' }, '最长账期');
    assert.equal(res.ok, false, JSON.stringify(res));
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('原文只出现一处、两边上下文都对不上：不认（not-found）', async () => {
    const doc = await makeDocx(para(run('附则：付款期限另行约定。')));
    const res = await replaceInDocx(doc, { quote: '付款期限', before: '第三条 乙方应在', after: '内付清全部款项' }, '账期');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('选区在文档开头 / 结尾（那一边本来就没有上下文）：另一边对得上就认', async () => {
    const doc = await makeDocx(para(run('客户服务管理规定')) + para(run('第一条 总则。')));
    const res = await replaceInDocx(doc, { quote: '客户服务', before: '', after: '管理规定第一条 总则。' }, '顾客服务');
    assert.equal(res.ok, true, JSON.stringify(res));
  });
});

describe('做不到的不猜，给原因', () => {
  test('跨段落 → cross-paragraph', async () => {
    const doc = await makeDocx(para(run('第一段结尾')) + para(run('第二段开头')));
    const res = await replaceInDocx(doc, { quote: '结尾第二段', before: '第一段', after: '开头' }, 'X');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'cross-paragraph');
  });
  test('跨表格单元格 → cross-cell', async () => {
    const cell = (t: string) => `<w:tc><w:tcPr/>${para(run(t))}</w:tc>`;
    const doc = await makeDocx(`<w:tbl><w:tr>${cell('一般')}${cell('24 小时')}</w:tr></w:tbl>`);
    const res = await replaceInDocx(doc, { quote: '一般24', before: '', after: ' 小时' }, 'X');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'cross-cell');
  });
  test('找不到（文档已经改过）→ not-found', async () => {
    const doc = await makeDocx(para(run('完全不一样的内容')));
    const res = await replaceInDocx(doc, { quote: '付款期限', before: '', after: '' }, 'X');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'not-found');
  });
  test('选中的字里有制表符 / 换行（不是普通文字）→ special；新文字带换行也不当场改', async () => {
    const doc = await makeDocx(`<w:p><w:r><w:t>甲</w:t><w:tab/><w:t>乙</w:t></w:r></w:p>`);
    const res = await replaceInDocx(doc, { quote: '甲 乙', before: '', after: '' }, 'X');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'special');
    const doc2 = await makeDocx(para(run('甲乙丙')));
    const res2 = await replaceInDocx(doc2, { quote: '乙', before: '甲', after: '丙' }, '一\n二');
    assert.equal(res2.ok, false);
    if (res2.ok) return;
    assert.equal(res2.code, 'special');
  });
  test('不是 docx（读不出 document.xml）→ unreadable', async () => {
    const res = await replaceInDocx(Buffer.from('not a zip'), { quote: 'a', before: '', after: '' }, 'b');
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.code, 'unreadable');
  });
});

describe('写之后重抽核对', () => {
  test('返回的那份里：那一段正好是「原文换成新文字」之后的样子（expect）', async () => {
    const doc = await makeDocx(para(run('甲乙丙')));
    const res = await replaceInDocx(doc, { quote: '乙', before: '甲', after: '丙' }, '新');
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.expect, { paragraph: 0, text: '甲新丙' });
    assert.equal((await docxParagraphs(res.buf))[res.expect.paragraph].text, res.expect.text);
  });
});
