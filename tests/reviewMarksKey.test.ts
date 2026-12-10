import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { marksKeyOf, takeSavedMarks, putSavedMarks, moveSavedMarks, ownReviewJobs, SlotMap, otherPanesOfPath, remapOtherPane, isSlotOfPath } from '../src/renderer/reviewMarksKey.ts';
import { rewritePatch } from '../src/renderer/rewritePatch.ts';
import { lineBlocks } from '../src/renderer/reviewBlocks.ts';
import { rememberRetryTicket, resumableTicket, forgetRetryTicket, remapResumable, type Resumable } from '../src/renderer/reviewResume.ts';

/* 预览栏按会话分开后，A、B 可以各开一个同一文件的标签 —— 没提交的批注草稿要各是各的 */

describe('批注草稿按（会话, 文件）存', () => {
  test('A、B 开同一个文件：A 的草稿不出现在 B，B 存的也不盖掉 A 的', () => {
    let all: Record<string, { drafts: Record<string, string> }> = {};
    all = putSavedMarks(all, 'A', '/p/x.md', { drafts: { 3: 'A 的意见' } });
    assert.equal(takeSavedMarks(all, 'B', '/p/x.md').saved, undefined, 'B 打开同一文件看不到 A 的草稿');
    all = putSavedMarks(all, 'B', '/p/x.md', { drafts: { 5: 'B 的意见' } });
    assert.deepEqual(takeSavedMarks(all, 'A', '/p/x.md').saved, { drafts: { 3: 'A 的意见' } });
    assert.deepEqual(takeSavedMarks(all, 'B', '/p/x.md').saved, { drafts: { 5: 'B 的意见' } });
    /* B 清空自己的，A 的还在 */
    all = putSavedMarks(all, 'B', '/p/x.md', null);
    assert.deepEqual(Object.keys(all), [marksKeyOf('A', '/p/x.md')]);
  });

  test('旧存档（只按路径）：第一条打开它的会话认领，之后别的会话不会也拿到一份', () => {
    const legacy = { '/p/x.md': { drafts: { 1: '旧意见' } } };
    const a = takeSavedMarks(legacy, 'A', '/p/x.md');
    assert.deepEqual(a.saved, { drafts: { 1: '旧意见' } });
    assert.deepEqual(a.next, { [marksKeyOf('A', '/p/x.md')]: { drafts: { 1: '旧意见' } } });
    assert.equal(takeSavedMarks(a.next, 'B', '/p/x.md').saved, undefined);
    /* 自己那格已经有了就用自己的、不动旧的 */
    const both = { ...legacy, [marksKeyOf('A', '/p/x.md')]: { drafts: { 2: '新' } } };
    assert.deepEqual(takeSavedMarks(both, 'A', '/p/x.md'), { saved: { drafts: { 2: '新' } }, next: null });
    /* 没有会话的（只能看）还用路径那格 */
    assert.equal(marksKeyOf(undefined, '/p/x.md'), '/p/x.md');
  });

  test('复制 / 分叉的会话建出真 id：它的草稿跟过去，别的会话的不动', () => {
    const all = {
      [marksKeyOf('pending_dup_1', '/p/x.md')]: { drafts: { 4: '没提交' } },
      [marksKeyOf('A', '/p/x.md')]: { drafts: { 1: 'A' } },
    };
    const next = moveSavedMarks(all, 'pending_dup_1', 's_real')!;
    assert.deepEqual(next, {
      [marksKeyOf('A', '/p/x.md')]: { drafts: { 1: 'A' } },
      [marksKeyOf('s_real', '/p/x.md')]: { drafts: { 4: '没提交' } },
    });
    assert.equal(moveSavedMarks(all, 'nobody', 's_real'), null);
  });

  test('"没做完"只算这条会话自己提交的', () => {
    const jobs = [{ id: '1', sessionId: 'A' }, { id: '2', sessionId: 'B' }, { id: '3', sessionId: '' }];
    assert.deepEqual(ownReviewJobs(jobs, 'A').map((j) => j.id), ['1']);
    assert.deepEqual(ownReviewJobs(jobs, undefined).map((j) => j.id), ['3']);
  });
});

describe('失败重试的 ticket 按（会话, 文件）分开（主进程按 ticket 去重、不看会话）', () => {
  test('A 失败留下 ticket → B 对同一处提交同一句意见拿不到它 → B 做完后 A 重试仍用 A 自己那张', () => {
    const store = new SlotMap<Resumable>();
    const file = '/p/x.md', text = '这一段改短';
    /* A 提交 → 网络断了（retrySame）→ 记下 A 的 ticket */
    store.set('A', file, rememberRetryTicket(store.get('A', file) || {}, '3', text, 'rv:A-1'));
    /* B 对同一文件、同一处、同一句意见提交：不沿用 A 的 ticket → 用新的一张 */
    assert.equal(resumableTicket(store.get('B', file) || {}, '3', text), undefined);
    const bTicket = 'rv:B-1';
    /* B 做成了：只摘 B 自己那格里的（本来就没有） */
    const curB = store.get('B', file);
    if (curB) store.set('B', file, forgetRetryTicket(curB, bTicket));
    /* A 再点 ✓：还是 A 原来那张，不会撞上 B 那次而被当成"已经做完"跳过 */
    assert.equal(resumableTicket(store.get('A', file) || {}, '3', text), 'rv:A-1');
    assert.notEqual(resumableTicket(store.get('A', file) || {}, '3', text), bTicket);
    /* B 也失败、留下自己的那张：两格各是各的 */
    store.set('B', file, rememberRetryTicket(store.get('B', file) || {}, '3', text, bTicket));
    assert.equal(resumableTicket(store.get('B', file) || {}, '3', text), bTicket);
    assert.equal(resumableTicket(store.get('A', file) || {}, '3', text), 'rv:A-1');
  });

  test('文件行号挪了：每条会话那一格都跟着挪；别的文件不动', () => {
    const store = new SlotMap<Resumable>();
    store.set('A', '/p/x.md', rememberRetryTicket({}, '10', 'a', 'tA'));
    store.set('B', '/p/x.md', rememberRetryTicket({}, '10', 'b', 'tB'));
    store.set('A', '/p/y.md', rememberRetryTicket({}, '10', 'c', 'tC'));
    store.updatePath('/p/x.md', (r) => remapResumable(r, { 10: 12 }));
    assert.equal(resumableTicket(store.get('A', '/p/x.md')!, '12', 'a'), 'tA');
    assert.equal(resumableTicket(store.get('B', '/p/x.md')!, '12', 'b'), 'tB');
    assert.equal(resumableTicket(store.get('A', '/p/y.md')!, '10', 'c'), 'tC');
  });

  test('会话换了 id（pending_ → 真 id）：它那几格跟过去', () => {
    const store = new SlotMap<Resumable>();
    store.set('pending_1', '/p/x.md', rememberRetryTicket({}, '3', 't', 'tp'));
    store.moveSession('pending_1', 's_real');
    assert.equal(store.has('pending_1', '/p/x.md'), false);
    assert.equal(resumableTicket(store.get('s_real', '/p/x.md')!, '3', 't'), 'tp');
  });
});

describe('后台改写同一文件：别的会话挂着的草稿跟着行号挪', () => {
  /** 一个假 pane：state 直接放在对象上，setter 和 React 的 setState 一样收一个函数 */
  const fakePane = (init: { drafts?: Record<string, string>; order?: Record<string, number>; notes?: Record<string, string>; dropped?: Record<number, true> }) => {
    const p = {
      drafts: init.drafts || {}, order: init.order || {}, notes: init.notes || {}, dropped: init.dropped || {} as Record<number, true>,
      setDraftLive: (fn: (c: Record<string, string>) => Record<string, string>) => { p.drafts = fn(p.drafts); },
      setMarkOrder: (fn: (c: Record<string, number>) => Record<string, number>) => { p.order = fn(p.order); },
      setApplyNote: (fn: (c: Record<string, string>) => Record<string, string>) => { p.notes = fn(p.notes); },
      setDropped: (fn: (c: Record<number, true>) => Record<number, true>) => { p.dropped = fn(p.dropped); },
    };
    return p;
  };

  test('A 的改写在文件前面插了两行 → B 正写在后面那段上的草稿挪到新行号，提交时还是那一段', () => {
    const base = '# 标题\n\n第一段\n\n第二段\n\n第三段';
    const next = '# 标题\n\n新加一段\n\n第一段\n\n第二段\n\n第三段';
    const keep = rewritePatch(lineBlocks(base).flatMap((b) => (b.kind === 'line' ? [{ index: b.index, text: b.text }] : [])), next).keep;
    const lineOf = (text: string, at: number) => lineBlocks(text).find((b) => b.index === at)?.text;
    assert.equal(lineOf(base, 5), '第二段');
    const file = '/p/x.md';
    const registry = new Map<string, ReturnType<typeof fakePane>>();
    const paneA = fakePane({ drafts: { 3: 'A 提交的' } });
    const paneB = fakePane({ drafts: { 5: 'B：第二段改短', '+7': 'B：第三段后面加一句' }, order: { 5: 1 }, notes: { 7: '上次没做成' }, dropped: { 3: true } });
    const paneOther = fakePane({ drafts: { 5: '别的文件' } });
    registry.set(marksKeyOf('A', file), paneA);
    registry.set(marksKeyOf('B', file), paneB);
    registry.set(marksKeyOf('B', '/p/y.md'), paneOther);
    /* A 写盘之后（ReviewPane.writeBack）：别的会话挂着的同一文件的 pane 都挪 */
    const others = otherPanesOfPath(registry, marksKeyOf('A', file), file);
    assert.deepEqual(others, [paneB], '不含提交方自己、不含别的文件');
    for (const p of others) remapOtherPane(p, keep);
    assert.deepEqual(paneB.drafts, { 7: 'B：第二段改短', '+9': 'B：第三段后面加一句' });
    assert.equal(lineOf(next, 7), '第二段', 'B 的意见仍挂在「第二段」上');
    assert.deepEqual(paneB.order, { 7: 1 });
    assert.deepEqual(paneB.notes, { 9: '上次没做成' }, '别的会话的原因不被当成提交方那条摘掉');
    assert.deepEqual(paneB.dropped, { 5: true });
    assert.deepEqual(paneOther.drafts, { 5: '别的文件' });
    assert.deepEqual(paneA.drafts, { 3: 'A 提交的' }, '提交方自己的由 writeBack 原来那几行挪，这里不重复挪');
  });

  test('isSlotOfPath：按文件认，不管哪条会话', () => {
    assert.equal(isSlotOfPath(marksKeyOf('A', '/p/x.md'), '/p/x.md'), true);
    assert.equal(isSlotOfPath('/p/x.md', '/p/x.md'), true);
    assert.equal(isSlotOfPath(marksKeyOf('A', '/q/p/x.md'), '/p/x.md'), false);
  });
});

describe('接线', () => {
  const RV = fs.readFileSync(path.join(process.cwd(), 'src/renderer/components/ReviewPane.tsx'), 'utf8');
  const APP = fs.readFileSync(path.join(process.cwd(), 'src/renderer/App.tsx'), 'utf8');
  test('ReviewPane 读 / 存草稿都带会话；App 里组件身份是标签 id（= 会话 + 文件）', () => {
    assert.ok(RV.includes('const { saved, next } = takeSavedMarks(restoreGetJson<Record<string, SavedMarks>>(MARKS_KEY), sessionId, path);'));
    assert.ok(RV.includes('const all = putSavedMarks(restoreGetJson<Record<string, SavedMarks>>(MARKS_KEY), sessionId, path, marks);'));
    assert.ok(RV.includes('saveMarks(path, null, sessionId);'));
    /* writeBack：提交方自己那格之外，别的会话挂着的同一文件也挪；在 remapReviewLines 之前、写盘成功之后 */
    const wb = RV.slice(RV.indexOf('const writeBack = async ('));
    const at = wb.indexOf('for (const pane of otherPanesOfPath(paneApis, markKey, path)) remapOtherPane(pane, patch.keep);');
    assert.ok(at > wb.indexOf("livePane().setDraftLive((cur) => remapKeyed(cur, patch.keep, ''));") && at < wb.indexOf('remapReviewLines(path, patch.keep);'));
    /* 重试记录也按（会话, 文件）：读、存、恢复、清理都带 sessionId；行号挪动按文件挪全部会话 */
    assert.ok(RV.includes('const retryTicketsByPath = new SlotMap<Resumable>();'));
    assert.ok(RV.includes('return resumableTicket(retryTicketsByPath.get(sessionId, path) || {}, key, text);'));
    assert.ok(RV.includes('retryTicketsByPath.set(sessionId, path, rememberRetryTicket(retryTicketsByPath.get(sessionId, path) || {}, key, text, ticket));'));
    assert.ok(RV.includes('if (cur) retryTicketsByPath.set(sessionId, path, forgetRetryTicket(cur, ticket));'));
    assert.ok(RV.includes('retryTicketsByPath.updatePath(path, (r) => remapResumable(r, patch.keep));'));
    assert.ok(!/retryTicketsByPath\.(get|set|has)\(path\b/.test(RV), '没有只按路径取的了');
    assert.ok(RV.includes('    }, sessionId);\n    };'));
    assert.equal(APP.split('key={fileViewer.id}').length - 1, 2);
    assert.ok(!APP.includes('key={fileViewer.path}'));
  });
});
