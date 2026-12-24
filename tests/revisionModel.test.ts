/**
 * 预览栏修订模式 —— `src/renderer/revisionModel.ts`（纯）。
 *
 * 守的是：以基准为起点累计标出全部改动（连续几次写入之后前面改过的还在、最近一次单独标出「本次」）；
 * 替换按一处「修改」（带原文 / 现文），相邻删 + 增并成一处，整段重写一处、原文是原段；
 * 接受一处 = 并进基准（之后不再出现），拒绝 = 当前改回原文；定稿后列表为空；
 * 被改回原样的那一处不再高亮；审阅窗格和页上标记同一份数据，「接受所有显示的」只动筛选出来的；
 * 同一行几个原文标签不重叠、放不下收起；超长原文截断。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  diffRevisions, attributeChanges, acceptChanges, rejectChanges, finalizeBase, revisionSummary, filterChanges, acceptShown,
  reviewRows, truncateLabel, layoutLineLabels, stackBalloons, seqHunks, displayPlan, normalizeDisplay, balloonPlace,
  rejectInstruction, rejectStillThere, labelWidthPx, sourceKey, LABEL_MAX, attributePages, revisionBarShown, displayAfterSettle, type RevBase, type StoredChange,
} from '../src/renderer/revisionModel.ts';
import { markShown, gonePageCount, isPageLevelId, nextTargetId, relocateIndex, stabilizeIds, rebaseStored } from '../src/renderer/revisionModel.ts';
import { removedBasePages } from '../src/renderer/previewChanges.ts';
import { pinPlan } from '../src/main/revisionStore.ts';

const doc = (...lines: string[]): RevBase => ({ lines });
const model = { origin: 'kirolex' as const, sessionId: 's1' };

/** 模拟一次写入：比基准、接上之前的来源 */
function write(base: RevBase, prev: StoredChange[], cur: RevBase, seq: number) {
  return attributeChanges(prev, diffRevisions(base, cur), { seq, at: seq * 1000, source: model });
}

describe('累计高亮', () => {
  const base = doc('第一段：今天天气很好。', '第二段：我们去公园。', '第三段：晚上回家。');
  const v1 = doc('第一段：今天天气晴朗。', '第二段：我们去公园。', '第三段：晚上回家。');
  const v2 = doc('第一段：今天天气晴朗。', '第二段：我们去动物园。', '第三段：晚上回家。');
  const v3 = doc('第一段：今天天气晴朗。', '第二段：我们去动物园。', '第三段：晚上早点回家。');

  test('连续三次写入：第一、二次改的位置仍在累计里，第三次标为「本次」', () => {
    const r1 = write(base, [], v1, 1);
    const r2 = write(base, r1.stored, v2, 2);
    const r3 = write(base, r2.stored, v3, 3);
    assert.equal(r3.items.length, 3);
    const byLine = Object.fromEntries(r3.items.map((x) => [x.from, x]));
    assert.equal(byLine[1].new, '晴朗');
    assert.equal(byLine[1].recent, false);
    assert.equal(byLine[1].seq, 1);
    assert.equal(byLine[2].new, '动物');
    assert.equal(byLine[2].recent, false);
    assert.equal(byLine[3].new, '早点');
    assert.equal(byLine[3].recent, true);
    assert.deepEqual(revisionSummary(r3.items), { total: 3, recent: 1, pages: [1] });
  });

  test('基准之后被改回原样的那一处不再高亮（落盘记录里也去掉）', () => {
    const r1 = write(base, [], v2, 1);
    assert.equal(r1.items.length, 2);
    const back = doc('第一段：今天天气很好。', '第二段：我们去动物园。', '第三段：晚上回家。');
    const r2 = write(base, r1.stored, back, 2);
    assert.equal(r2.items.length, 1);
    assert.equal(r2.items[0].new, '动物');
    assert.equal(r2.stored.length, 1);
    /* 这次写入只是改回去：本次 0 处 */
    assert.equal(revisionSummary(r2.items).recent, 0);
  });

  test('别处加了几行，老改动的签名不变（不会被当成本次）', () => {
    const r1 = write(base, [], v1, 1);
    const shifted = doc('新加的开头。', ...v1.lines);
    const r2 = write(base, r1.stored, shifted, 2);
    const old = r2.items.find((x) => x.new === '晴朗')!;
    assert.equal(old.recent, false);
    assert.equal(old.from, 2);
    assert.equal(r2.items.find((x) => x.kind === 'add')!.recent, true);
  });

  test('没有新写入时（重新挂载 / 重启后从盘上恢复）本次 = 上次记下的那一次', () => {
    const r1 = write(base, [], v1, 1);
    const r2 = write(base, r1.stored, v2, 2);
    const again = attributeChanges(r2.stored, diffRevisions(base, v2), null, 2);
    assert.deepEqual(again.items.map((x) => [x.id, x.seq, x.recent]), r2.items.map((x) => [x.id, x.seq, x.recent]));
  });
});

describe('修改 = 红色删除线原文 + 绿色新文字（一处）', () => {
  test('一处替换 → 一个 modify 项（含 old / new）', () => {
    const cs = diffRevisions(doc('价格是一百元。'), doc('价格是两百元。'));
    assert.equal(cs.length, 1);
    assert.equal(cs[0].kind, 'mod');
    assert.equal(cs[0].old, '一');
    assert.equal(cs[0].new, '两');
    assert.deepEqual(cs[0].col, [3, 4]);
    assert.equal(cs[0].whole, false);
  });

  test('相邻删除 + 新增合并为一处修改（中间只隔一个字也并）', () => {
    const cs = diffRevisions(doc('the quick brown fox'), doc('the slow brown fox'));
    assert.equal(cs.length, 1);
    assert.equal(cs[0].kind, 'mod');
    assert.equal(cs[0].old, 'quick');
    assert.equal(cs[0].new, 'slow');
  });

  test('整段重写 → 一处修改且 old 为原段', () => {
    const before = ['开头。', '旧的第一行，讲的是 A。', '旧的第二行，讲的是 B。', '结尾。'];
    const after = ['开头。', 'Completely different paragraph text here.', '结尾。'];
    const cs = diffRevisions(doc(...before), doc(...after));
    assert.equal(cs.length, 1);
    assert.equal(cs[0].kind, 'mod');
    assert.equal(cs[0].whole, true);
    assert.equal(cs[0].old, '旧的第一行，讲的是 A。\n旧的第二行，讲的是 B。');
    assert.equal(cs[0].new, 'Completely different paragraph text here.');
  });

  test('一行字差太多也按整行重写', () => {
    const cs = diffRevisions(doc('abcdefgh'), doc('zyxwvuts'));
    assert.equal(cs.length, 1);
    assert.equal(cs[0].whole, true);
  });

  test('纯新增 / 纯删除（行内、整行）', () => {
    const add = diffRevisions(doc('今天好。'), doc('今天很好。'));
    assert.deepEqual(add.map((c) => [c.kind, c.old, c.new]), [['add', '', '很']]);
    const del = diffRevisions(doc('a', 'b', 'c'), doc('a', 'c'));
    assert.deepEqual(del.map((c) => [c.kind, c.from, c.to, c.old, c.whole]), [['del', 2, 1, 'b', true]]);
  });

  test('页号：带 pageOf 时按当前版本的页（删除落在下一行那一页）', () => {
    const base: RevBase = { lines: ['p1a', 'p1b', 'p2a', 'p2b'], pageOf: [1, 1, 2, 2] };
    const cur: RevBase = { lines: ['p1a', 'p1b', 'p2b'], pageOf: [1, 1, 2] };
    const cs = diffRevisions(base, cur);
    assert.equal(cs.length, 1);
    assert.equal(cs[0].page, 2);
  });

  test('长文档改动少：差分很快、不退化成整段（Myers）', () => {
    const a = Array.from({ length: 6000 }, (_, i) => `line ${i}`);
    const b = [...a];
    b[10] = 'line 10 changed';
    b[5990] = 'line 5990 changed';
    const hs = seqHunks(a, b);
    assert.equal(hs.length, 2);
  });
});

describe('接受 / 拒绝 / 定稿', () => {
  const base = doc('甲：一', '乙：二', '丙：三');
  const cur = doc('甲：壹', '乙：贰', '丙：三', '丁：四');

  test('保留（接受）一处后该处不再出现在 diff 中，其余不变', () => {
    const cs = diffRevisions(base, cur);
    assert.equal(cs.length, 3);
    const keep = cs.find((c) => c.new === '壹')!;
    const nb = acceptChanges(base, [keep]);
    const after = diffRevisions(nb, cur);
    assert.equal(after.length, 2);
    assert.ok(!after.some((c) => c.new === '壹'));
    assert.deepEqual(after.map((c) => c.id).sort(), cs.filter((c) => c !== keep).map((c) => c.id).sort());
  });

  test('接受全部（一次多处，含整行新增）= 基准和当前一样', () => {
    const nb = acceptChanges(base, diffRevisions(base, cur));
    assert.deepEqual(nb.lines, cur.lines);
  });

  test('拒绝一处：当前那一处换回原文，别的不动', () => {
    const cs = diffRevisions(base, cur);
    const back = rejectChanges(cur, [cs.find((c) => c.new === '贰')!]);
    assert.deepEqual(back.lines, ['甲：壹', '乙：二', '丙：三', '丁：四']);
    const all = rejectChanges(cur, cs);
    assert.deepEqual(all.lines, base.lines);
  });

  test('定稿后基准 = 当前、列表为空', () => {
    const f = finalizeBase(cur);
    assert.deepEqual(f.base.lines, cur.lines);
    assert.deepEqual(f.stored, []);
    assert.deepEqual(diffRevisions(f.base, cur), []);
  });

  test('接受时 pageOf 跟着走（新加的行算在插入处那一页）', () => {
    const b: RevBase = { lines: ['a', 'b'], pageOf: [1, 2] };
    const c: RevBase = { lines: ['a', 'x', 'b'], pageOf: [1, 2, 2] };
    const nb = acceptChanges(b, diffRevisions(b, c));
    assert.deepEqual(nb.lines, ['a', 'x', 'b']);
    assert.equal(nb.pageOf!.length, 3);
  });
});

describe('审阅窗格：和页上标记同一份数据；筛选后「接受所有显示的」只动筛选结果', () => {
  const base = doc('一', '二', '三');
  const cur = doc('壹', '二', '叁', '四');
  const cs = diffRevisions(base, cur);
  const prev: StoredChange[] = [
    { id: cs[0].id, seq: 1, at: 1, source: { origin: 'external' } },
  ];
  const { items } = attributeChanges(prev, cs, { seq: 2, at: 2, source: model });

  test('来源：落盘记录里带来源（会话 / 外部）', () => {
    const { stored } = attributeChanges(prev, cs, { seq: 2, at: 2, source: model });
    assert.equal(stored[0].source.origin, 'external');
    assert.equal(stored[1].source.sessionId, 's1');
    assert.equal(sourceKey(stored[1].source), 'session:s1');
  });

  test('列表行 = 每一处改动（同 id、同顺序）', () => {
    const rows = reviewRows(items);
    assert.deepEqual(rows.map((r) => r.id), items.map((x) => x.id));
  });

  test('只接受「外部修改」那些：其余还在', () => {
    const f = { sources: ['external'] };
    assert.equal(filterChanges(items, f).length, 1);
    const nb = acceptShown(base, items, f);
    const left = diffRevisions(nb, cur);
    assert.equal(left.length, items.length - 1);
    assert.ok(!left.some((c) => c.id === cs[0].id));
  });

  test('按种类筛', () => {
    assert.ok(filterChanges(items, { kinds: ['add'] }).every((x) => x.kind === 'add'));
  });
});

describe('删除 / 修改的原文标签', () => {
  test('超长原文截断（最多约 40 字，带省略号）', () => {
    const long = '很'.repeat(100);
    const r = truncateLabel(long);
    assert.equal(r.cut, true);
    assert.equal(Array.from(r.text).length, LABEL_MAX + 1);
    assert.equal(truncateLabel('短的').cut, false);
  });

  test('同一行多处删除：依次排开不重叠', () => {
    const r = layoutLineLabels([{ id: 'a', x: 10, w: 50 }, { id: 'b', x: 30, w: 40 }, { id: 'c', x: 35, w: 20 }], 400);
    assert.equal(r.collapsed, false);
    if (r.collapsed) return;
    const sorted = [...r.placed].sort((x, y) => x.x - y.x);
    for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].x >= sorted[i - 1].x + sorted[i - 1].w, '不重叠');
  });

  test('放不下就收成「−N 处」', () => {
    const r = layoutLineLabels([{ id: 'a', x: 10, w: 80 }, { id: 'b', x: 20, w: 80 }], 150);
    assert.equal(r.collapsed, true);
    if (r.collapsed) assert.deepEqual(r.ids, ['a', 'b']);
  });

  test('页边批注框：不重叠、不出页底', () => {
    const ys = stackBalloons([{ y: 10, h: 30 }, { y: 15, h: 30 }, { y: 90, h: 30 }], 100);
    assert.ok(ys[1] >= ys[0] + 30);
    assert.ok(ys[2] + 30 <= 100);
    assert.ok(ys[2] >= ys[1] + 30);
  });

  test('中文字按一个字号宽估算', () => {
    assert.ok(labelWidthPx('删除') > labelWidthPx('ab'));
  });
});

describe('显示模式 / 批注框', () => {
  test('四种模式各画什么', () => {
    assert.deepEqual(displayPlan('all'), { marks: true, bars: false, showBase: false });
    assert.deepEqual(displayPlan('simple'), { marks: false, bars: true, showBase: false });
    assert.deepEqual(displayPlan('none'), { marks: false, bars: false, showBase: false });
    assert.deepEqual(displayPlan('original'), { marks: false, bars: false, showBase: true });
    assert.equal(normalizeDisplay('bogus'), 'all');
  });

  test('页边不够宽退回行内', () => {
    assert.equal(balloonPlace('margin', 200), 'margin');
    assert.equal(balloonPlace('margin', 40), 'inline');
    assert.equal(balloonPlace('inline', 400), 'inline');
  });
});

describe('Word / PPT 单处拒绝交给模型', () => {
  test('指令写明页号、原文、现文、上下文', () => {
    const [c] = diffRevisions(doc('价格是一百元。'), doc('价格是两百元。'));
    const line = rejectInstruction(c);
    assert.match(line, /第 1 页/);
    assert.match(line, /「两」 改回原文 「一」/);
    assert.match(line, /价格是【这里】百元/);
  });

  test('轮到时重核：那一处已经又被改过了就不发', () => {
    const [c] = diffRevisions(doc('价格是一百元。'), doc('价格是两百元。'));
    assert.equal(rejectStillThere(['价格是两百元。'], c), true);
    assert.equal(rejectStillThere(['价格是三百元。'], c), false);
  });
});

describe('页级退回也落盘（取不到文字 / 文字层超限）', () => {
  test('变过的页各记一条 page:<页号>，来源按这次写入；之后再算沿用之前的来源', () => {
    const w1 = { seq: 1, at: 10, source: { origin: 'external' as const } };
    const s1 = attributePages([], [2, 5], w1);
    assert.deepEqual(s1.map((x) => [x.id, x.seq]), [['page:2', 1], ['page:5', 1]]);
    const s2 = attributePages(s1, [2, 5, 7], { seq: 2, at: 20, source: model });
    assert.deepEqual(s2.map((x) => [x.id, x.seq, x.source.origin]), [['page:2', 1, 'external'], ['page:5', 1, 'external'], ['page:7', 2, 'kirolex']]);
    /* 改回原样的页不再记 */
    assert.deepEqual(attributePages(s2, [7], null).map((x) => x.id), ['page:7']);
  });
});

describe('显示模式入口不随改动清空消失', () => {
  test('没有改动但显示模式不是「所有标记」：顶部条（含下拉）照样在', () => {
    assert.equal(revisionBarShown({ total: 0, display: 'all' }), false);
    for (const d of ['simple', 'none', 'original'] as const) assert.equal(revisionBarShown({ total: 0, display: d }), true, d);
    assert.equal(revisionBarShown({ total: 3, display: 'all' }), true);
    assert.equal(revisionBarShown({ total: 0, removed: 1, display: 'all' }), true);
  });

  test('定稿 / 全部撤销之后：原始版本切回当前版本，别的模式不动', () => {
    assert.equal(displayAfterSettle('original'), 'all');
    assert.equal(displayAfterSettle('simple'), 'simple');
    assert.equal(displayAfterSettle('none'), 'none');
  });
});

describe('删到正文末尾的整段：照样能画、能跳', () => {
  test('两行删成一行：删除项 from = 行数 + 1，显示的是整份正文时能画', () => {
    const [d] = diffRevisions({ lines: ['第一段', '最后一段'] }, { lines: ['第一段'] });
    assert.equal(d.kind, 'del');
    assert.equal(d.from, 2);
    assert.equal(markShown(d, 1, 1), true);
  });

  test('Markdown 末尾删掉一整节（几行）也一样', () => {
    const base = { lines: ['# 标题', '', '正文', '', '## 附录', '', '附录内容'] };
    const cur = { lines: ['# 标题', '', '正文'] };
    const items = diffRevisions(base, cur);
    const last = items[items.length - 1];
    assert.equal(last.kind, 'del');
    assert.equal(last.whole, true);
    assert.equal(markShown(last, cur.lines.length, cur.lines.length), true);
  });

  test('截断的预览：末尾之后还有没显示的部分，不在正文上画（只在列表 / 计数里）', () => {
    const [d] = diffRevisions({ lines: ['a', 'b', 'c', 'd'] }, { lines: ['a', 'b', 'c'] });
    assert.equal(markShown(d, 2, 3), false);
    assert.equal(markShown({ kind: 'mod', whole: false, from: 3 }, 2, 3), false);
    assert.equal(markShown({ kind: 'mod', whole: false, from: 2 }, 2, 3), true);
  });
});

describe('扫描件整页删掉：算一处改动、落盘、能定稿 / 全部撤销', () => {
  test('两页扫描件删掉最后一页：基准第 2 页记成 gone:2，累计 1 处，钉住快照', () => {
    const gone = removedBasePages(['p1', 'p2'], ['p1']);
    assert.deepEqual(gone, [2]);
    const stored = attributePages([], [], { seq: 1, at: 1, source: { origin: 'external' } }, gone);
    assert.deepEqual(stored.map((x) => x.id), ['gone:2']);
    assert.ok(isPageLevelId('gone:2'));
    assert.equal(gonePageCount(stored), 1);
    assert.equal(pinPlan({ stored, snapshot: { id: 'a', hash: 'h', pinned: false } }), 'pin');
  });

  test('删中间一页 / 换了一页：只有真删掉的那页算 gone', () => {
    assert.deepEqual(removedBasePages(['p1', 'p2', 'p3'], ['p1', 'p3']), [2]);
    assert.deepEqual(removedBasePages(['p1', 'p2'], ['p1', 'x']), []);
    assert.deepEqual(removedBasePages(null, ['p1']), []);
  });

  test('再算一遍沿用之前的来源；页回来了就不再记', () => {
    const s1 = attributePages([], [], { seq: 1, at: 1, source: { origin: 'external' } }, [2]);
    assert.equal(attributePages(s1, [], { seq: 2, at: 2, source: model }, [2])[0].seq, 1);
    assert.deepEqual(attributePages(s1, [], null, []), []);
  });
});

describe('「接受 / 拒绝并移到下一处」按 id 导航', () => {
  /** 模拟一次交互：在 cur 上点「…并移到下一处」→ 宿主先定位到目标 → 列表更新（cur 消失）→ 按 id 重新定位 */
  function step(ids: string[], cur: string, after: string[]) {
    const target = nextTargetId(ids, cur);
    const before = target ? ids.indexOf(target) : -1;
    const now = relocateIndex(after, { target, curId: target, idx: before });
    return { target, before, now, at: after[now] };
  }

  test('A、B、C 在 A 上拒绝并下一处：先定位 B；A 消失后仍是 B（不是序号 1 的 C）', () => {
    const r = step(['A', 'B', 'C'], 'A', ['B', 'C']);
    assert.equal(r.target, 'B');
    assert.equal(r.before, 1);
    assert.equal(r.now, 0);
    assert.equal(r.at, 'B');
  });

  test('在 B 上接受并下一处：B 消失后落在 C', () => {
    assert.equal(step(['A', 'B', 'C'], 'B', ['A', 'C']).at, 'C');
  });

  test('最后一处：退到前一处，不越界；只剩它一处 → 没有目标、指针清掉', () => {
    const r = step(['A', 'B', 'C'], 'C', ['A', 'B']);
    assert.equal(r.at, 'B');
    assert.equal(nextTargetId(['A'], 'A'), null);
    assert.equal(relocateIndex([], { target: null, curId: 'A', idx: 0 }), -1);
  });

  test('没有目标时跟着原来那一处走（前面的被接受掉了，它的序号变小）', () => {
    assert.equal(relocateIndex(['B', 'C'], { curId: 'C', idx: 2 }), 1);
  });

  test('原来那一处也没了：夹在范围里', () => {
    assert.equal(relocateIndex(['A', 'B'], { curId: 'Z', idx: 5 }), 1);
    assert.equal(relocateIndex(['A', 'B'], { idx: -1 }), -1);
  });

  test('拒绝交给模型、文件还没改：目标还在原来的位置，先定位过去', () => {
    const ids = ['A', 'B', 'C'];
    assert.equal(relocateIndex(ids, { target: 'B', curId: 'A', idx: 0 }), 1);
  });
});

describe('同样的改动出现好几处：跨比对保持各自的身份和来源', () => {
  const base = { lines: ['第一处：旧的说法', 'a', '第二处：旧的说法', 'b', '第三处：旧的说法', 'c'] };
  const cur = { lines: base.lines.map((l) => l.replace('旧', '新')) };
  /* 三处分别是三次写入带来的（来源各不相同） */
  const srcs = [{ origin: 'external' as const }, { origin: 'kirolex' as const, sessionId: 'sA' }, { origin: 'kirolex' as const, sessionId: 'sB' }];
  function seeded() {
    const first = attributeChanges([], diffRevisions(base, cur), { seq: 1, at: 1, source: srcs[0] });
    const stored = first.stored.map((x, i) => ({ ...x, seq: i + 1, at: i + 1, source: srcs[i] }));
    const items = attributeChanges(stored, diffRevisions(base, cur), null, 3).items;
    return { stored, items };
  }

  test('第 1、3、5 行都把「旧」换成「新」：三处 id 各不相同，按行排', () => {
    const { items } = seeded();
    assert.deepEqual(items.map((x) => x.from), [1, 3, 5]);
    assert.equal(new Set(items.map((x) => x.id)).size, 3);
  });

  test('在第 1 行「接受并下一处」：目标是第 3 行那一处；重新比对后它还是第 3 行（不会跳到第 5 行），来源各自不变', () => {
    const { stored, items } = seeded();
    const target = nextTargetId(items.map((x) => x.id), items[0].id)!;
    assert.equal(items.find((x) => x.id === target)!.from, 3);
    const nb = acceptChanges(base, [items[0]]);
    const after = attributeChanges(stored, diffRevisions(nb, cur), null, 3).items;
    assert.equal(after.length, 2);
    const i = relocateIndex(after.map((x) => x.id), { target, curId: target, idx: 1 });
    assert.equal(after[i].from, 3, '还是第 3 行');
    assert.deepEqual(after.map((x) => [x.from, x.source.sessionId]), [[3, 'sA'], [5, 'sB']], '第 1 处的来源没有套到剩下的身上');
  });

  test('在第 1 行「拒绝并下一处」：文件改回后重新比对，目标仍是第 3 行，来源各自不变', () => {
    const { stored, items } = seeded();
    const target = nextTargetId(items.map((x) => x.id), items[0].id)!;
    const back = rejectChanges(cur, [items[0]]);
    const after = attributeChanges(stored, diffRevisions(base, back), { seq: 4, at: 4, source: { origin: 'kirolex', sessionId: 'sX' } }).items;
    assert.equal(after.length, 2);
    assert.equal(after[relocateIndex(after.map((x) => x.id), { target, curId: target, idx: 1 })].from, 3);
    assert.deepEqual(after.map((x) => [x.source.sessionId, x.seq]), [['sA', 2], ['sB', 3]]);
    assert.equal(after.some((x) => x.recent), false, '只是改回去：没有新的「本次」');
  });

  test('接受中间那一处：第 1、5 行各自保留身份', () => {
    const { stored, items } = seeded();
    const nb = acceptChanges(base, [items[1]]);
    const after = attributeChanges(stored, diffRevisions(nb, cur), null, 3).items;
    assert.deepEqual(after.map((x) => x.id), [items[0].id, items[2].id]);
  });

  test('当前版本在两处之间插了几行（当前行号变了、基准没变）：三处身份不变', () => {
    const { stored, items } = seeded();
    const shifted = { lines: [cur.lines[0], 'a', '插进来的一行', '又一行', ...cur.lines.slice(2)] };
    const after = attributeChanges(stored, diffRevisions(base, shifted), { seq: 9, at: 9, source: model }).items;
    const same = after.filter((x) => x.kind === 'mod');
    assert.deepEqual(same.map((x) => x.id), items.map((x) => x.id));
    assert.ok(same.every((x) => !x.recent));
  });

  test('新冒出一处同样的改动：给一个没用过的新编号，不顶替已有的', () => {
    const { stored, items } = seeded();
    const base2 = { lines: [...base.lines, '第四处：旧的说法'] };
    const cur2 = { lines: [...cur.lines, '第四处：新的说法'] };
    /* 基准里多了一行（相当于接受 / 定稿以外的情形用不到，这里只测编号不撞） */
    const out = stabilizeIds(diffRevisions(base2, cur2), stored);
    assert.equal(new Set(out.map((x) => x.id)).size, 4);
    assert.deepEqual(out.slice(0, 3).map((x) => x.id), items.map((x) => x.id));
  });

  test('老记录（没有位置）照旧按 id 对上', () => {
    const cs = diffRevisions(base, cur);
    const old = [{ id: cs[0].id, seq: 7, at: 7, source: { origin: 'external' as const } }];
    const r = attributeChanges(old, cs, null, 7);
    assert.equal(r.items[0].seq, 7);
    assert.equal(new Set(r.items.map((x) => x.id)).size, 3);
  });
});

describe('接受改变了基准行数之后：其余重复的改动身份、来源、下一处都不串（rebaseStored）', () => {
  const block = ['重复段落第一行', '重复段落第二行', '重复段落第三行', '重复段落第四行', '重复段落第五行'];
  const srcs = [{ origin: 'external' as const }, { origin: 'kirolex' as const, sessionId: 'sA' }, { origin: 'kirolex' as const, sessionId: 'sB' }];
  /** 三处改动、三次写入、三个来源；返回落盘记录和此刻的列表 */
  function seed(base: RevBase, cur: RevBase) {
    const first = attributeChanges([], diffRevisions(base, cur), { seq: 1, at: 1, source: srcs[0] });
    const stored = first.stored.map((x, i) => ({ ...x, seq: i + 1, at: i + 1, source: srcs[i] }));
    return { stored, items: attributeChanges(stored, diffRevisions(base, cur), null, 3).items };
  }
  /** 照 acceptRevisions 的做法：改基准 → 挪其余记录 → 重新比对、对身份 */
  function accept(base: RevBase, cur: RevBase, stored: StoredChange[], chosen: ReturnType<typeof seed>['items']) {
    const nb = acceptChanges(base, chosen);
    return attributeChanges(rebaseStored(stored, chosen), diffRevisions(nb, cur), null, 3).items;
  }

  test('五行一段（第 1、7、13 行）各缩成一行：接受第一段后，剩下两处还是第二、第三段（id、来源都对）', () => {
    const base = { lines: [...block, '分隔甲', ...block, '分隔乙', ...block, '结尾'] };
    const cur = { lines: ['缩成一行的新段落', '分隔甲', '缩成一行的新段落', '分隔乙', '缩成一行的新段落', '结尾'] };
    const { stored, items } = seed(base, cur);
    assert.deepEqual(items.map((x) => x.baseFrom), [1, 7, 13]);
    assert.equal(new Set(items.map((x) => x.id)).size, 3);
    const target = nextTargetId(items.map((x) => x.id), items[0].id)!;
    assert.equal(target, items[1].id);
    const after = accept(base, cur, stored, [items[0]]);
    assert.deepEqual(after.map((x) => x.id), [items[1].id, items[2].id], '剩下的是第二、第三段');
    assert.deepEqual(after.map((x) => x.source.sessionId), ['sA', 'sB'], '来源没串');
    assert.equal(after[relocateIndex(after.map((x) => x.id), { target, curId: target, idx: 1 })].from, 3, '下一处 = 第二段（当前第 3 行）');
  });

  test('一行扩成五行（三处）：接受第一处后同样不串', () => {
    const base = { lines: ['短的一行', '分隔甲', '短的一行', '分隔乙', '短的一行', '结尾'] };
    const cur = { lines: [...block, '分隔甲', ...block, '分隔乙', ...block, '结尾'] };
    const { stored, items } = seed(base, cur);
    assert.equal(items.length, 3);
    const after = accept(base, cur, stored, [items[0]]);
    assert.deepEqual(after.map((x) => x.id), [items[1].id, items[2].id]);
    assert.deepEqual(after.map((x) => x.source.sessionId), ['sA', 'sB']);
  });

  test('接受中间那一段（缩短）：第一、第三段各自保留', () => {
    const base = { lines: [...block, '分隔甲', ...block, '分隔乙', ...block, '结尾'] };
    const cur = { lines: ['缩成一行的新段落', '分隔甲', '缩成一行的新段落', '分隔乙', '缩成一行的新段落', '结尾'] };
    const { stored, items } = seed(base, cur);
    const after = accept(base, cur, stored, [items[1]]);
    assert.deepEqual(after.map((x) => [x.id, x.source.origin, x.source.sessionId]), [[items[0].id, 'external', undefined], [items[2].id, 'kirolex', 'sB']]);
  });

  test('一次接受两处（接受所有显示的）：剩下那处身份不变', () => {
    const base = { lines: [...block, '分隔甲', ...block, '分隔乙', ...block, '结尾'] };
    const cur = { lines: ['缩成一行的新段落', '分隔甲', '缩成一行的新段落', '分隔乙', '缩成一行的新段落', '结尾'] };
    const { stored, items } = seed(base, cur);
    const after = accept(base, cur, stored, [items[0], items[1]]);
    assert.deepEqual(after.map((x) => [x.id, x.source.sessionId]), [[items[2].id, 'sB']]);
  });

  test('同一行里的行内接受：同一行后面那处的列跟着挪，身份不变', () => {
    const base = { lines: ['开头的一段文字，甲甲旧乙乙旧丙丙旧，结尾的一段文字'] };
    const cur = { lines: [base.lines[0].replace(/旧/g, '新新新')] };
    const { stored, items } = seed(base, cur);
    assert.equal(items.length, 3);
    const after = accept(base, cur, stored, [items[0]]);
    assert.deepEqual(after.map((x) => x.id), [items[1].id, items[2].id]);
    assert.deepEqual(after.map((x) => x.source.sessionId), ['sA', 'sB']);
  });

  test('rebaseStored：接受掉的去掉；后面的按行数差 / 列差挪；前面的不动', () => {
    const [c] = diffRevisions({ lines: ['a', 'b', 'c', 'd'] }, { lines: ['x', 'd'] });
    const st: StoredChange[] = [
      { id: c.id, seq: 1, at: 1, source: { origin: 'unknown' }, pos: 1_000_000 },
      { id: 'other-1', seq: 1, at: 1, source: { origin: 'unknown' }, pos: 4_000_000 },
      { id: 'old-1', seq: 1, at: 1, source: { origin: 'unknown' } },
    ];
    const out = rebaseStored(st, [c]);
    assert.deepEqual(out.map((x) => [x.id, x.pos]), [['other-1', 2_000_000], ['old-1', undefined]]);
  });
});
