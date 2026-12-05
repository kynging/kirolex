import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMemoryWatcher, fileBytes } from '../src/main/memoryBytesWatch.ts';

/**
 * 2026-12-05 实测：一轮里模型用 PowerShell 把 51972 字节的 memory.md 重写成 9184 字节，
 * 横幅却要等**下一轮开始**才更新。这里钉住两件事：一轮结束时取到的是新大小；
 * KiroLex 外改写确切的 memory.md 会推送，同目录的 .bak 备份变化不会。
 */

function tmpLayout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kxmemwatch-'));
  const sessionDir = path.join(root, 'sessions', 's1');
  fs.mkdirSync(sessionDir, { recursive: true });
  const globalPath = path.join(root, 'global.md');
  const sessionPath = path.join(sessionDir, 'memory.md');
  fs.writeFileSync(globalPath, '# Global memory\n\n');
  fs.writeFileSync(sessionPath, 'x'.repeat(51972));
  return { root, globalPath, sessionPath, sessionDir };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('记忆体积：一轮结束 / 外部改写时刷新横幅', () => {
  test('一轮里文件变小：结束时量到的是新大小', () => {
    const { sessionPath } = tmpLayout();
    assert.equal(fileBytes(sessionPath), 51972);      // 这一轮开始时推送的数
    fs.writeFileSync(sessionPath, 'y'.repeat(9184)); // 模型在这一轮里用 shell 重写
    assert.equal(fileBytes(sessionPath), 9184);       // 这一轮结束时推送的数
    assert.equal(fileBytes(path.join(sessionPath, '..', 'nope.md')), 0);
  });

  test('外部改写确切的 memory.md → 去抖后推送一次，推送时已是新大小', async () => {
    const { sessionPath, globalPath } = tmpLayout();
    const seen: number[] = [];
    const w = createMemoryWatcher(() => { seen.push(fileBytes(sessionPath)); }, 150);
    try {
      assert.equal(w.retarget([globalPath, sessionPath]), true);
      await sleep(100);
      fs.writeFileSync(sessionPath, 'y'.repeat(9184));
      fs.appendFileSync(sessionPath, 'z');
      await sleep(800);
      assert.equal(seen.length, 1, `去抖应合并成一次推送，实际 ${seen.length} 次`);
      assert.equal(seen[0], 9185);
    } finally { w.close(); }
  });

  test('同目录 .bak-* / .bak 备份变化不触发推送', async () => {
    const { sessionPath, sessionDir, globalPath, root } = tmpLayout();
    let calls = 0;
    const w = createMemoryWatcher(() => { calls++; }, 100);
    try {
      w.retarget([globalPath, sessionPath]);
      await sleep(100);
      fs.writeFileSync(path.join(sessionDir, 'memory.md.bak-20261205'), 'b'.repeat(500));
      fs.writeFileSync(path.join(sessionDir, 'memory.20261205.bak'), 'b'.repeat(500));
      fs.writeFileSync(path.join(root, 'global.20261205.bak'), 'b');
      fs.writeFileSync(path.join(root, 'other.md'), 'b');
      await sleep(600);
      assert.equal(calls, 0);
    } finally { w.close(); }
  });

  test('换监视对象后，旧会话的文件不再触发；监视失败不抛、返回 false', async () => {
    const a = tmpLayout();
    const b = tmpLayout();
    let calls = 0;
    const w = createMemoryWatcher(() => { calls++; }, 100);
    try {
      w.retarget([a.sessionPath]);
      w.retarget([b.sessionPath]);
      await sleep(100);
      fs.writeFileSync(a.sessionPath, 'changed');
      await sleep(500);
      assert.equal(calls, 0);
      fs.writeFileSync(b.sessionPath, 'changed');
      await sleep(500);
      assert.equal(calls, 1);
      assert.equal(w.retarget([path.join(a.root, 'missing-dir', 'memory.md')]), false);
    } finally { w.close(); }
  });
});

describe('接线：一轮结束推送 + 切会话换监视', () => {
  const index = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const app = fs.readFileSync(new URL('../src/renderer/App.tsx', import.meta.url), 'utf8');

  test('一轮的最外层 finally（不论 stopReason / 出错）在 emitSessionBusy 之后推送体积', () => {
    const at = index.indexOf('if (keepsBusy(e)) ownsHandOver = true;');
    assert.ok(at > 0);
    const tail = index.slice(at, at + 600);
    assert.match(tail, /emitSessionBusy\(sessionId\);[\s\S]*pushMemoryBytes\(sessionId, effectiveProjectId\);/);
  });

  test('一轮开始注入后仍推送；外部改写走同一个推送', () => {
    assert.ok(index.includes('    pushMemoryBytes(sessionId, effectiveProjectId);\n    // DEFERRED PREPEND.'));
    assert.match(index, /createMemoryWatcher\(\(\) => \{\s*if \(memoryWatchTarget\) pushMemoryBytes\(/);
    assert.match(index, /ipcMain\.handle\('acp:watch-memory'[\s\S]{0,400}memoryWatcher\.retarget\(memoryLayerPaths\(/);
  });

  test('渲染层切会话 / 换项目时换监视对象', () => {
    assert.match(app, /watchMemory\?\.\(currentProjectId \|\| undefined, currentSessionId \|\| undefined\)[\s\S]{0,80}\[currentProjectId, currentSessionId\]\)/);
  });
});
