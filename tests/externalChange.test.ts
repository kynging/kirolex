/**
 * 右侧预览收到「文件在盘上变了」之后怎么办 —— `src/renderer/externalChange.ts`（纯）。
 *
 * 守的是：
 *   - KiroLex 写的 → 直接重新读（预览更新 + 改动动画）；
 *   - 外部改的 → 默认不重载、出提示条；设置成「自动重新加载」才重载 —— 但这份文件上有没提交的批注 / 草稿时**照样先问**，
 *     不能静默动草稿；
 *   - 流式连续写入（~500ms 内的几次变化）合成一次，最后一次说了算；一直在写也不会永远不更新（最长等 1.5 秒）。
 */
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileChangeAction, loadedVersionAction, normalizeExternalMode, countSavedMarks, pendingMarksIn, FileEventCoalescer } from '../src/renderer/externalChange.ts';

describe('来源判断 → 动作', () => {
  test('KiroLex 写入（哈希对得上）→ 直接更新', () => {
    assert.equal(fileChangeAction({ origin: 'kirolex', mode: 'prompt', pendingMarks: 0 }), 'reload');
    assert.equal(fileChangeAction({ origin: 'kirolex', mode: 'prompt', pendingMarks: 3 }), 'reload');
  });

  test('外部修改 → 出提示，不重载（默认设置）', () => {
    assert.equal(fileChangeAction({ origin: 'external', mode: 'prompt', pendingMarks: 0 }), 'prompt');
  });

  test('设置成自动重新加载 → 外部修改也直接重载', () => {
    assert.equal(fileChangeAction({ origin: 'external', mode: 'reload', pendingMarks: 0 }), 'reload');
  });

  test('有没提交的批注 / 草稿时，就算设置了自动重新加载也先问（不静默动草稿）', () => {
    assert.equal(fileChangeAction({ origin: 'external', mode: 'reload', pendingMarks: 2 }), 'prompt');
  });

  test('主进程没给来源（旧版本）→ 照旧直接更新', () => {
    assert.equal(fileChangeAction({ origin: undefined, mode: 'prompt', pendingMarks: 0 }), 'reload');
  });

  test('设置值：坏值 / 没设过都是「提示」', () => {
    assert.equal(normalizeExternalMode(undefined), 'prompt');
    assert.equal(normalizeExternalMode('nonsense'), 'prompt');
    assert.equal(normalizeExternalMode('reload'), 'reload');
  });
});

describe('数这份文件上没提交的批注 / 草稿（只读，不改存档）', () => {
  const saved = { drafts: { '3': '改成被动句', '+5': '加一段', '7': '   ' }, dropped: [9], whole: '整体再短一点', order: {} };

  test('空白的草稿不算；删除标记和整篇意见都算', () => {
    assert.equal(countSavedMarks(saved), 4);
    assert.equal(countSavedMarks(null), 0);
    assert.equal(countSavedMarks({ drafts: {}, dropped: [], whole: '' }), 0);
  });

  test('按（会话, 文件）那一格找；旧存档只按路径存的也认', () => {
    const all = { 's1\n/a.md': saved, '/b.md': { drafts: { '1': 'x' } } };
    assert.equal(pendingMarksIn(all, 's1', '/a.md'), 4);
    assert.equal(pendingMarksIn(all, 's2', '/a.md'), 0, '别的会话的草稿不算这一格的');
    assert.equal(pendingMarksIn(all, 's1', '/b.md'), 1);
    const before = JSON.stringify(all);
    pendingMarksIn(all, 's1', '/b.md');
    assert.equal(JSON.stringify(all), before, '只读：不认领、不搬动存档');
  });
});

describe('连续写入合并', () => {
  test('500ms 内的几次变化合成一次，最后一次说了算', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      const got: any[] = [];
      const c = new FileEventCoalescer<{ n: number }>((key, ev) => got.push([key, ev.n]), { delayMs: 500, maxWaitMs: 1500 });
      c.push('/a.md', { n: 1 });
      mock.timers.tick(200);
      c.push('/a.md', { n: 2 });
      mock.timers.tick(200);
      c.push('/a.md', { n: 3 });
      mock.timers.tick(499);
      assert.deepEqual(got, []);
      mock.timers.tick(1);
      assert.deepEqual(got, [['/a.md', 3]]);
    } finally { mock.timers.reset(); }
  });

  test('一直在写也不会永远等：最长 1.5 秒出一次', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      const got: number[] = [];
      const c = new FileEventCoalescer<{ n: number }>((_k, ev) => got.push(ev.n), { delayMs: 500, maxWaitMs: 1500 });
      for (let i = 1; i <= 10; i += 1) { c.push('/a.md', { n: i }); mock.timers.tick(300); }
      assert.ok(got.length >= 1 && got.length <= 3, `got ${got}`);
      mock.timers.tick(600);
      assert.equal(got[got.length - 1], 10);
    } finally { mock.timers.reset(); }
  });

  test('不同文件各合各的', () => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      const got: string[] = [];
      const c = new FileEventCoalescer<{ n: number }>((k) => got.push(k), { delayMs: 500, maxWaitMs: 1500 });
      c.push('/a.md', { n: 1 });
      c.push('/b.md', { n: 1 });
      mock.timers.tick(500);
      assert.deepEqual(got.sort(), ['/a.md', '/b.md']);
      c.dispose();
    } finally { mock.timers.reset(); }
  });
});

describe('判成 KiroLex 写的那一版 ↔ 真正读进来的那一版', () => {
  test('时序：模型写了 v1（事件带 v1 的哈希）→ 合并等待期间用户在外部存了 v2 → 读到 v2：不换上，出提示', async () => {
    const { WriteLedger, contentHash } = await import('../src/main/writeOrigin.ts');
    const ledger = new WriteLedger();
    let disk = 'v0';
    ledger.expect('/a.md', contentHash('v1'));
    disk = 'v1';                                              // 模型写盘
    const origin = ledger.classify('/a.md', contentHash(disk));
    assert.equal(origin, 'kirolex');
    const eventHash = contentHash(disk);                      // 事件带着这一版
    disk = 'v2 saved in VS Code';                             // 渲染端 500ms 合并等待期间，外部保存
    const loaded = contentHash(disk);                         // workspace:read 读到的那一版
    assert.equal(loadedVersionAction({ expected: eventHash, loaded, mode: 'prompt', pendingMarks: 0 }), 'prompt');
    assert.equal(loadedVersionAction({ expected: eventHash, loaded, mode: 'reload', pendingMarks: 2 }), 'prompt', '有草稿时自动重载也先问');
  });

  test('读到的就是那一版 → 换上；设置成自动重新加载且没草稿 → 读到别的也换上（本来就要自动重载外部修改）', () => {
    assert.equal(loadedVersionAction({ expected: 'h1', loaded: 'h1', mode: 'prompt', pendingMarks: 0 }), 'accept');
    assert.equal(loadedVersionAction({ expected: 'h1', loaded: 'h2', mode: 'reload', pendingMarks: 0 }), 'accept');
  });

  test('不是「KiroLex 写了」触发的读（手动刷新 / 点重新加载）照常换上；读到的版本说不清当对不上', () => {
    assert.equal(loadedVersionAction({ expected: undefined, loaded: 'h2', mode: 'prompt', pendingMarks: 0 }), 'accept');
    assert.equal(loadedVersionAction({ expected: 'h1', loaded: null, mode: 'prompt', pendingMarks: 0 }), 'prompt');
  });
});
