/**
 * KiroLex 跑脚本改文件（改讲稿 / 版面）时的来源证明 —— `src/main/scriptedWrite.ts`。
 *
 * 守的是：脚本改的是工作副本，写进目标之前就登记了结果的哈希；脚本跑着的时候外部编辑器存了同一份文件，
 * 那份外部内容**不会**被登记成 KiroLex 写的（照样出外部修改提示）。
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeViaCopy } from '../src/main/scriptedWrite.ts';
import { WriteLedger, contentHash } from '../src/main/writeOrigin.ts';

let dir = '';
afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); dir = ''; });
const setup = () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-scripted-'));
  const target = path.join(dir, 'deck.pptx');
  fs.writeFileSync(target, 'v0');
  return target;
};

test('脚本改副本 → 登记结果哈希 → 换到目标上；目标就是登记过的那一版', async () => {
  const target = setup();
  const ledger = new WriteLedger();
  let ranOn = '';
  await writeViaCopy(target, async (work) => { ranOn = work; fs.writeFileSync(work, 'v1 by script'); }, (f, h) => ledger.expect(f, h));
  assert.notEqual(ranOn, target, '脚本不在目标上原地改');
  assert.equal(fs.readFileSync(target, 'utf8'), 'v1 by script');
  assert.equal(ledger.classify(target, contentHash(fs.readFileSync(target))), 'kirolex');
  assert.deepEqual(fs.readdirSync(dir), ['deck.pptx'], '工作副本收掉了');
});

test('脚本跑着的时候外部编辑器存了同一份文件：那份外部内容不算 KiroLex 写的', async () => {
  const target = setup();
  const ledger = new WriteLedger();
  let externalHash = '';
  await writeViaCopy(target, async (work) => {
    fs.writeFileSync(target, 'saved in another editor');          // 外部保存（watcher 这时会看到它）
    externalHash = contentHash('saved in another editor');
    fs.writeFileSync(work, 'v1 by script');
  }, (f, h) => ledger.expect(f, h));
  assert.equal(ledger.classify(target, externalHash), 'external', '外部那一版不能被登记');
  assert.equal(ledger.classify(target, contentHash('v1 by script')), 'kirolex');
});

test('脚本没改出东西（比如报错）：不动目标、不登记 —— 不盖掉别人这期间存的内容', async () => {
  const target = setup();
  const ledger = new WriteLedger();
  let noted = 0;
  await assert.rejects(writeViaCopy(target, async () => {
    fs.writeFileSync(target, 'saved in another editor');
    throw new Error('python failed');
  }, () => { noted += 1; }));
  assert.equal(fs.readFileSync(target, 'utf8'), 'saved in another editor');
  assert.equal(noted, 0);
  assert.equal(ledger.classify(target, contentHash('saved in another editor')), 'external');
  assert.deepEqual(fs.readdirSync(dir), ['deck.pptx']);
});

test('目标是硬链接：脚本的结果原地写回，另一个名字看到的也是新内容（不把链接拆成两份）', async () => {
  const target = setup();
  const other = path.join(dir, 'other-name.pptx');
  fs.linkSync(target, other);
  const ledger = new WriteLedger();
  await writeViaCopy(target, async (work) => { fs.writeFileSync(work, 'v1 by script'); }, (f, h) => ledger.expect(f, h));
  assert.equal(fs.readFileSync(other, 'utf8'), 'v1 by script', '硬链接共享这次更新');
  assert.equal(fs.statSync(target).ino, fs.statSync(other).ino, '还是同一个文件');
  assert.equal(ledger.classify(target, contentHash(fs.readFileSync(target))), 'kirolex');
});

test('目标是符号链接：写进链接指向的文件，链接本身还是链接', async (t) => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-scripted-'));
  const real = path.join(dir, 'real.pptx');
  const link = path.join(dir, 'link.pptx');
  fs.writeFileSync(real, 'v0');
  try { fs.symlinkSync(real, link, 'file'); } catch (err: any) {
    /* Windows 上没开开发者模式 / 没有管理员权限时不让建符号链接 —— 这台机器上没法验证这一条 */
    t.skip(`这台机器不能建符号链接：${err?.code || err}`);
    return;
  }
  const ledger = new WriteLedger();
  await writeViaCopy(link, async (work) => { fs.writeFileSync(work, 'v1 by script'); }, (f, h) => ledger.expect(f, h));
  assert.ok(fs.lstatSync(link).isSymbolicLink(), '链接没被换成普通文件');
  assert.equal(fs.readFileSync(real, 'utf8'), 'v1 by script', '链接指向的原文件更新了');
  assert.equal(ledger.classify(link, contentHash(fs.readFileSync(link))), 'kirolex');
});
