import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { checkHandResult, handInstruction, parseHandInstruction } from '../src/renderer/directEditHand.ts';

/**
 * ✎ 交给会话改：指令写死、改完按原文的上下文核对目标位置（审查意见：只查「整份文档里有没有新文字」会误判成功）。
 */
const anchor = { quote: '三声铃响内接听', before: '第四条 客服人员接到客户来电后，应在', after: '，并使用标准问候语。\n第五条' };

describe('指令：草稿就是这句，首次发送 / 重试 / 恢复都从草稿认出来', () => {
  test('拼出来再按这条标记的原文拆回新文字；新文字里带「」也拆得对', () => {
    const s = handInstruction(anchor.quote, '铃响「三」声之内接听');
    assert.equal(s, '把「三声铃响内接听」逐字替换成「铃响「三」声之内接听」，其他一律不动。');
    assert.equal(parseHandInstruction(anchor.quote, s), '铃响「三」声之内接听');
    assert.equal(parseHandInstruction(anchor.quote, handInstruction(anchor.quote, '')), '');
  });
  test('普通的 💬 意见、别的原文的指令：不是', () => {
    assert.equal(parseHandInstruction(anchor.quote, '改得更口语一点'), null);
    assert.equal(parseHandInstruction(anchor.quote, handInstruction('别的字', 'x')), null);
  });
});

describe('核对：按原文的上下文看目标位置', () => {
  const page = (mid: string) => [`第三条 ……\n第四条 客服人员接到客户来电后，应在${mid}，并使用标准问候语。\n第五条 客户投诉……`];
  test('目标位置换成了新文字（换行 / 空格不同也算）：成', () => {
    assert.equal(checkHandResult(page('铃响三声之\n内接听'), anchor, '铃响三声之内接听'), 'ok');
  });
  test('新文字本来就在文档别处、目标位置没动：不算', () => {
    const tx = [`附注：铃响三声之内接听\n${page('三声铃响内接听')[0]}`];
    assert.equal(checkHandResult(tx, anchor, '铃响三声之内接听'), 'still-there');
  });
  test('改到别处去了（目标位置还是原文以外的字）：不算', () => {
    assert.equal(checkHandResult([`铃响三声之内接听 ${page('三声铃响就接听')[0]}`], anchor, '铃响三声之内接听'), 'not-at-target');
  });
  test('新文字为空（删掉）：目标位置前后文接上了才算；原文还在不算', () => {
    assert.equal(checkHandResult(page(''), anchor, ''), 'ok');
    assert.equal(checkHandResult(page('三声铃响内接听'), anchor, ''), 'still-there');
  });
  test('取不到最新的文字：核对失败（不当成功）', () => {
    assert.equal(checkHandResult(null, anchor, '铃响三声之内接听'), 'unreadable');
  });
});
