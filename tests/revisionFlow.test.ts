/**
 * 修订视图：把修订插进文字流 —— `src/renderer/revisionFlow.ts`，在 happy-dom 里跑真 DOM。
 *
 * 守的是：删除 / 被替换的原文是插在原位置的 `<del>`（占正常宽度、把后面的字往后推），新增 / 改后的文字包成 `<ins>`，
 * 修改 = 先 del 后 ins；段内、跨文本节点、表格单元格、列表项、段首 / 段尾、整段删除、删到文末都落对位置；
 * 修订按当前版本的文字层（行的切法和 DOM 不一样也行）对齐过去；对不上的那处不乱放，只在最近那一段末尾标 ⚠。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';
import { applyFlow, alignChars, collectSegments, flowSelection, locateText, markFlowText } from '../src/renderer/revisionFlow.ts';
import { diffRevisions, type RevBase } from '../src/renderer/revisionModel.ts';

function dom(html: string) {
  const w = new Window();
  const root = w.document.createElement('div');
  root.innerHTML = html;
  w.document.body.appendChild(root);
  return root as unknown as Element;
}
const lines = (...xs: string[]): RevBase => ({ lines: xs });
/** 把正文里的修订写成可读的样子：~~删~~ / [[增]] */
function readable(root: Element): string {
  const clone = root.cloneNode(true) as Element;
  for (const d of Array.from(clone.querySelectorAll('del'))) d.textContent = `~~${d.textContent}~~`;
  for (const i of Array.from(clone.querySelectorAll('ins'))) i.textContent = `[[${i.textContent}]]`;
  for (const w of Array.from(clone.querySelectorAll('.rev-warn'))) w.textContent = '⚠';
  return Array.from(clone.querySelectorAll('p, li, td, th, h1, h2, div.rev-del-block')).map((b) => b.textContent).join(' | ');
}

describe('段内：被替换的原文插在原位置（不盖字），新文字包成 ins', () => {
  test('截图那一句：「game day」→ 删掉、「巡检」→ 新增', () => {
    const base = lines('香港区域用 Resilience Hub 和 FIS 评估与演练；game day 宁夏区域用 ARC 切换演练；每季度一次');
    const cur = lines('香港区域用 Resilience Hub 和 FIS 评估与演练；宁夏区域用 ARC 切换演练；每季度一次巡检');
    const root = dom('<p>香港区域用 Resilience Hub 和 FIS 评估与演练；宁夏区域用 ARC 切换演练；每季度一次巡检</p>');
    const r = applyFlow(root, diffRevisions(base, cur), cur);
    assert.deepEqual(r.failed, []);
    assert.equal(readable(root), '香港区域用 Resilience Hub 和 FIS 评估与演练；~~game day ~~宁夏区域用 ARC 切换演练；每季度一次[[巡检]]');
    /* del 是正文里的真元素，不是叠上去的浮层 */
    const d = root.querySelector('del')!;
    assert.equal(d.parentElement!.tagName, 'P');
    assert.equal(d.className, 'rev-del');
  });

  test('删的是一段末尾的字：del 接在这一段末尾，不落到下一段开头', () => {
    const base = lines('段落一。这句删掉了。', '段落二。');
    const cur = lines('段落一。', '段落二。');
    const root = dom('<p>段落一。</p><p>段落二。</p>');
    const r = applyFlow(root, diffRevisions(base, cur), cur);
    assert.deepEqual(r.failed, []);
    assert.equal(readable(root), '段落一。~~这句删掉了。~~ | 段落二。');
  });

  test('修改 = 紧挨着的 del + ins（先删后增）', () => {
    const base = lines('价格是一百元整。');
    const cur = lines('价格是两百元整。');
    const root = dom('<p>价格是两百元整。</p>');
    applyFlow(root, diffRevisions(base, cur), cur);
    const del = root.querySelector('del')!;
    assert.equal(del.textContent, '一');
    assert.equal(del.nextElementSibling!.tagName, 'INS');
    assert.equal(del.nextElementSibling!.textContent, '两');
    assert.equal(del.dataset.revId, (del.nextElementSibling as HTMLElement).dataset.revId);
  });

  test('当前文字层的断行和 DOM 不一样（PDF 一行折成两行）也对得上', () => {
    const base = lines('第一句很长很长的话，', '后半句是旧的说法。');
    const cur = lines('第一句很长很长的话，', '后半句是新的说法。');
    const root = dom('<p>第一句很长很长的话，后半句是新的说法。</p>');
    const r = applyFlow(root, diffRevisions(base, cur), cur);
    assert.deepEqual(r.failed, []);
    assert.equal(readable(root), '第一句很长很长的话，后半句是~~旧~~[[新]]的说法。');
  });
});

describe('跨文本节点 / 段首 / 段尾', () => {
  test('新文字跨了三个文本节点（加粗前、加粗里、加粗后）：包成三段、同一个 id', () => {
    const base = lines('开头的字，结尾的字');
    const cur = lines('开头的字，新增加的内容，结尾的字');
    const root = dom('<p>开头的字，新增<b>加的内容</b>，结尾的字</p>');
    applyFlow(root, diffRevisions(base, cur), cur);
    const ins = Array.from(root.querySelectorAll('ins'));
    assert.equal(ins.length, 3);
    assert.equal(ins.map((x) => x.textContent).join(''), '新增加的内容，');
    assert.equal(new Set(ins.map((x) => (x as HTMLElement).dataset.revId)).size, 1);
    assert.equal(ins[1].parentElement!.tagName, 'B', '加粗里那一段留在 b 里');
  });

  test('段首新增、段尾删除', () => {
    const base = lines('中间的正文保持不变。尾巴被删');
    const cur = lines('新开头：中间的正文保持不变。');
    const root = dom('<p>新开头：中间的正文保持不变。</p>');
    applyFlow(root, diffRevisions(base, cur), cur);
    assert.equal(readable(root), '[[新开头：]]中间的正文保持不变。~~尾巴被删~~');
  });
});

describe('表格单元格、列表项', () => {
  test('表格单元格里的修改落在那一格', () => {
    const base = lines('名称', '旧的单元格内容', '备注');
    const cur = lines('名称', '新的单元格内容', '备注');
    const root = dom('<table><tr><td>名称</td><td>新的单元格内容</td><td>备注</td></tr></table>');
    applyFlow(root, diffRevisions(base, cur), cur);
    const del = root.querySelector('del')!;
    assert.equal(del.closest('td')!.textContent, '旧新的单元格内容');
    assert.equal(root.querySelector('ins')!.closest('td'), del.closest('td'));
  });

  test('列表项里新增几个字；整个列表项删掉 → 插成一个 li', () => {
    const base = lines('第一项内容', '第二项内容', '第三项内容');
    const cur = lines('第一项内容（补充）', '第三项内容');
    const root = dom('<ul><li>第一项内容（补充）</li><li>第三项内容</li></ul>');
    const r = applyFlow(root, diffRevisions(base, cur), cur);
    assert.deepEqual(r.failed, []);
    assert.equal(root.querySelector('ins')!.textContent, '（补充）');
    const block = root.querySelector('.rev-del-block')!;
    assert.equal(block.tagName, 'LI');
    assert.equal(block.textContent, '第二项内容');
    assert.equal(block.nextElementSibling!.textContent, '第三项内容', '插在被删的那一项原来的位置');
  });
});

describe('整段删除', () => {
  test('中间一段被删：在下一段前面插一个块', () => {
    const base = lines('第一段正文。', '被删掉的第二段。', '第三段正文。');
    const cur = lines('第一段正文。', '第三段正文。');
    const root = dom('<p>第一段正文。</p><p>第三段正文。</p>');
    const r = applyFlow(root, diffRevisions(base, cur), cur);
    assert.equal(r.placed[0].block!.className, 'rev-del-block');
    assert.equal(readable(root), '第一段正文。 | ~~被删掉的第二段。~~ | 第三段正文。');
  });

  test('删到文末：接在最后一段后面', () => {
    const base = lines('第一段正文。', '最后一段被删。');
    const cur = lines('第一段正文。');
    const root = dom('<p>第一段正文。</p>');
    applyFlow(root, diffRevisions(base, cur), cur);
    assert.equal(readable(root), '第一段正文。 | ~~最后一段被删。~~');
  });

  test('第一段被删（落点在下一段开头）：插在下一段前面', () => {
    const base = lines('旧的标题', '正文');
    const cur = lines('正文');
    const root = dom('<p>正文</p>');
    applyFlow(root, diffRevisions(base, cur), cur);
    assert.equal(root.querySelector('.rev-del-block')!.textContent, '旧的标题');
    assert.equal(root.firstElementChild!.className, 'rev-del-block');
  });
});

describe('对不上的那处：不乱放，段末标 ⚠', () => {
  test('新文字在渲染结果里找不到（例如 PDF 里有、HTML 里没有的页眉）：标 ⚠、列为失败', () => {
    const base = lines('正文第一句。', '正文第二句。');
    const cur = lines('页眉：机密文件', '正文第一句。', '正文第二句。');
    const root = dom('<p>正文第一句。</p><p>正文第二句。</p>');
    const r = applyFlow(root, diffRevisions(base, cur), cur);
    assert.equal(r.failed.length, 1);
    assert.equal(root.querySelectorAll('ins').length, 0, '不乱放');
    assert.equal(root.querySelectorAll('.rev-warn').length, 1);
    assert.equal(root.querySelector('.rev-warn')!.closest('p')!.textContent!.startsWith('正文第一句'), true, '标在离它最近的那一段末尾');
  });
});

describe('对齐本身', () => {
  test('空白不参与对齐；列表符号、Markdown 标记这种只有一边有的字不影响其余对上', () => {
    const map = alignChars(Array.from('# 标题\n- 第一项'), Array.from('标题第一项'));
    assert.equal(map[2], 0);
    assert.equal(map[0], -1);
    assert.equal(map[Array.from('# 标题\n- 第一项').indexOf('第')], 2);
  });

  test('收集文本节点：跳过空白节点、记下所在的块', () => {
    const root = dom('<p>甲<b>乙</b></p>\n<table><tr><td>丙</td></tr></table>');
    const segs = collectSegments(root);
    assert.deepEqual(segs.map((s) => [s.node.data, s.block!.tagName]), [['甲', 'P'], ['乙', 'P'], ['\n', 'DIV'], ['丙', 'TD']]);
  });
});

test('被删的一段后面是标题：插进去的块是普通段落，不跟着变成标题', () => {
  const base = lines('第一段。', '被删的正文段落。', '第二章 标题');
  const cur = lines('第一段。', '第二章 标题');
  const root = dom('<p>第一段。</p><h2>第二章 标题</h2>');
  applyFlow(root, diffRevisions(base, cur), cur);
  const block = root.querySelector('.rev-del-block')!;
  assert.equal(block.tagName, 'P');
  assert.equal(block.nextElementSibling!.tagName, 'H2');
});

test('Markdown 列表项整行新增：源文件里的「- 」渲染出来没有，照样包成 ins（不标 ⚠）', () => {
  const base = lines('- 第一项', '- 第二项');
  const cur = lines('- 第一项', '- 第二项', '- 新加的第三项');
  const root = dom('<ul><li>第一项</li><li>第二项</li><li>新加的第三项</li></ul>');
  const r = applyFlow(root, diffRevisions(base, cur), cur);
  assert.deepEqual(r.failed, []);
  assert.equal(root.querySelector('ins')!.textContent, '新加的第三项');
  assert.equal(root.querySelectorAll('.rev-warn').length, 0);
});

test('表格前面那一段被删：插在表格前面（不塞进第一个格子）；格子中间的整行删除才插进格子', () => {
  const base = lines('前文。', '被删的说明段落。', '区域', '工具');
  const cur = lines('前文。', '区域', '工具');
  const root = dom('<p>前文。</p><table><tr><td>区域</td><td>工具</td></tr></table>');
  applyFlow(root, diffRevisions(base, cur), cur);
  const block = root.querySelector('.rev-del-block')!;
  assert.equal(block.tagName, 'P');
  assert.equal(block.nextElementSibling!.tagName, 'TABLE');
  assert.equal(root.querySelector('td')!.querySelector('.rev-del-block'), null);
});

test('docx-preview 的表格（格子里套着 p）：表格前面那一段被删，同样插在表格前面', () => {
  const base = lines('前文。', '被删的说明段落。', '区域', '工具');
  const cur = lines('前文。', '区域', '工具');
  const root = dom('<p>前文。</p><table><tr><td><p>区域</p></td><td><p>工具</p></td></tr></table>');
  applyFlow(root, diffRevisions(base, cur), cur);
  assert.equal(root.querySelector('.rev-del-block')!.nextElementSibling!.tagName, 'TABLE');
});

test('当前文字层里有、渲染结果里没有的字（例如没渲染的页眉「Report」）：不把正文里同样的字标成新增，退回 ⚠', () => {
  const base = lines('Report body.');
  const cur = lines('Report', 'Report body.');
  const root = dom('<p>Report body.</p>');
  const r = applyFlow(root, diffRevisions(base, cur), cur);
  assert.equal(r.failed.length, 1, '这一处落点不可靠：列为失败');
  assert.equal(root.querySelectorAll('ins').length, 0, '没有把正文的 Report 包成 ins');
  assert.equal(root.querySelector('p')!.textContent!.startsWith('Report body.'), true);
  assert.equal(root.querySelectorAll('.rev-warn').length, 1);
});

test('同样的情形换成删除：被删的那几个字原来挨着的上下文在渲染结果里对不上 → ⚠，不乱插', () => {
  const base = lines('页眉 机密', '正文第一段。');
  const cur = lines('页眉', '正文第一段。');
  const root = dom('<p>正文第一段。</p>');
  const r = applyFlow(root, diffRevisions(base, cur), cur);
  assert.equal(r.failed.length, 1);
  assert.equal(root.querySelectorAll('del').length, 0);
});

describe('修订视图里选字提意见：选区 → 第几页、那一页文字里的哪几个字', () => {
  test('locateText：空白不算；出现好几次时按前后上下文挑对的那一处；偏移是那一页文字里的', () => {
    const pages = ['第一页：香港区域用 ARC。', '第二页：宁夏区域用 ARC 切换演练；香港区域用 ARC 评估。'];
    const hit = locateText(pages, '区域用ARC', '香港', '评估');
    assert.deepEqual(hit, { page: 2, start: pages[1].indexOf('区域用 ARC 评估'), end: pages[1].indexOf('区域用 ARC 评估') + '区域用 ARC'.length });
    assert.equal(locateText(pages, '不存在的字'), null);
    assert.equal(locateText(pages, '   '), null);
  });

  test('flowSelection：只算当前版本的字 —— 选区里插进去的被删原文（del）不算', () => {
    const base = lines('演练安排：香港区域用 FIS 评估与演练；game day 宁夏区域用 ARC 切换演练。');
    const cur = lines('演练安排：香港区域用 FIS 评估与演练；宁夏区域用 ARC 切换演练。');
    const root = dom(`<p>${cur.lines[0]}</p>`);
    applyFlow(root, diffRevisions(base, cur), cur);
    const doc = root.ownerDocument;
    const p = root.querySelector('p')!;
    const del = p.querySelector('del')!;
    /* 从 del 前面的「演练；」选到 del 后面的「宁夏区域」 */
    const range = doc.createRange();
    const leftText = del.previousSibling as Text;
    const rightText = del.nextSibling as Text;
    range.setStart(leftText, leftText.data.indexOf('演练；'));
    range.setEnd(rightText, rightText.data.indexOf('区域') + 2);
    const picked = flowSelection(root, range as unknown as Range)!;
    assert.equal(picked.text, '演练；宁夏区域', '被删的 game day 不在选中的字里');
    /* 再按页文字找回位置：和页面视图同一个口径 */
    const pages = ['封面', '演练安排：香港区域用 FIS 评估与演练；宁夏区域用 ARC 切换演练。'];
    const loc = locateText(pages, picked.text, picked.before, picked.after)!;
    assert.equal(loc.page, 2);
    assert.equal(pages[1].slice(loc.start, loc.end), '演练；宁夏区域');
  });

  test('选区不在修订视图里：null', () => {
    const root = dom('<p>正文</p>');
    const other = root.ownerDocument.createElement('div');
    other.textContent = '别处';
    root.ownerDocument.body.appendChild(other);
    const r = root.ownerDocument.createRange();
    r.selectNodeContents(other);
    assert.equal(flowSelection(root, r as unknown as Range), null);
  });

  test('markFlowText：已有的批注按原文 + 上下文找回那一处标出来（跨文本节点包几段，返回最后一段好接状态标记）', () => {
    const root = dom('<p>香港区域用 <b>Resilience Hub</b> 和 FIS 评估；宁夏区域用 Resilience Hub 演练。</p>');
    const last = markFlowText(root, 'Resilience Hub 和 FIS', '香港区域用 ', ' 评估', () => {
      const m = root.ownerDocument.createElement('mark');
      m.className = 'rev-quote';
      return m as unknown as HTMLElement;
    })!;
    const marks = Array.from(root.querySelectorAll('mark'));
    assert.equal(marks.map((m) => m.textContent).join(''), 'Resilience Hub 和 FIS');
    assert.equal(marks.length, 2);
    assert.equal(last, marks[marks.length - 1]);
    assert.equal(markFlowText(root, '找不到', '', '', () => root.ownerDocument.createElement('mark') as unknown as HTMLElement), null);
  });
});

test('选区跨过已有批注的末尾（后面挂着状态标记按钮和隐藏的详情浮层）：那些界面文字不算进选中的字，照样找得回位置', () => {
  const root = dom('<p>前面的正文，<mark class="rev-quote">chosen text</mark><span class="rev-quote-slot"><span class="rev-quote-status pv-quote-status-queued">'
    + '<button type="button" class="pv-quote-badge">queued</button><span class="pv-quote-pop">comment details</span></span></span> after 后面的正文。</p>');
  const doc = root.ownerDocument;
  const mark = root.querySelector('mark')!;
  const tail = root.querySelector('.rev-quote-slot')!.nextSibling as Text;
  const range = doc.createRange();
  range.setStart(mark.firstChild!, 0);
  range.setEnd(tail, ' after'.length);
  const picked = flowSelection(root, range as unknown as Range)!;
  assert.equal(picked.text, 'chosen text after');
  assert.doesNotMatch(picked.text + picked.before + picked.after, /queued|comment details/);
  const page = '前面的正文，chosen text after 后面的正文。';
  const loc = locateText([page], picked.text, picked.before, picked.after)!;
  assert.equal(page.slice(loc.start, loc.end), 'chosen text after');
  /* 采正文（修订对齐用）同样跳过它们 */
  assert.doesNotMatch(collectSegments(root).map((s) => s.node.data).join(''), /queued|comment details/);
});
