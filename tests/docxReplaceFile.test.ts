import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { docxParagraphs } from '../src/main/docxReplace.ts';
import { replaceInDocxFile, serializeByFile } from '../src/main/docxReplaceFile.ts';

/**
 * ✎ 直接改落盘（审查意见：直接保存会覆盖同时发生的改动）—— 同一份文件串行；写之前再读一次盘，
 * 和当初读到的不一样（会话 / 外部这中间写过）就不写、回 `changed`。
 */
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
async function makeDocx(paras: string[]): Promise<Buffer> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  const body = paras.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer' });
}
const tmpDoc = async (paras: string[]) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-docx-'));
  const file = path.join(dir, 'a.docx');
  fs.writeFileSync(file, await makeDocx(paras));
  return file;
};
const texts = async (file: string) => (await docxParagraphs(fs.readFileSync(file))).map((p) => p.text);
const okHooks = () => ({ backups: [] as Buffer[], notes: [] as Buffer[], backup(b: Buffer) { this.backups.push(b); return true; }, note(b: Buffer) { this.notes.push(b); } });

describe('直接保存落盘', () => {
  test('两次直接保存重叠：一个接一个，两处改动都在（后一次不拿旧的整份覆盖前一次）', async () => {
    const file = await tmpDoc(['第一条 甲方负责。', '第二条 乙方负责。']);
    const h = okHooks();
    const hooks = { backup: (b: Buffer) => h.backup(b), note: (b: Buffer) => h.note(b) };
    const [a, b] = await Promise.all([
      replaceInDocxFile(file, { quote: '甲方', before: '第一条 ', after: '负责。' }, '买方', hooks),
      replaceInDocxFile(file, { quote: '乙方', before: '第二条 ', after: '负责。' }, '卖方', hooks),
    ]);
    assert.deepEqual([a.ok, b.ok], [true, true], JSON.stringify([a, b]));
    assert.deepEqual(await texts(file), ['第一条 买方负责。', '第二条 卖方负责。']);
    assert.equal(h.backups.length, 2);
  });
  test('读完到写之前盘上变了（会话这中间写过）：不写、回 changed，盘上留着会话写的那一份', async () => {
    const file = await tmpDoc(['第一条 甲方负责。', '第二条 乙方负责。']);
    const theirs = await makeDocx(['第一条 甲方负责。', '第二条 会话改过的。']);
    const res = await replaceInDocxFile(file, { quote: '甲方', before: '第一条 ', after: '负责。' }, '买方', {
      /* 备份那一刻（读之后、写之前）会话写进来了 */
      backup: () => { fs.writeFileSync(file, theirs); return true; },
      note: () => { throw new Error('不该登记写入'); },
    });
    assert.deepEqual(res, { ok: false, code: 'changed' });
    assert.deepEqual(await texts(file), ['第一条 甲方负责。', '第二条 会话改过的。']);
  });
  test('回归（审查意见）：目标那条已被改掉、另一条还有相同原文且后文一样 —— 拒绝，盘上文件一个字节不动、不备份不登记', async () => {
    const file = await tmpDoc(['Party A: the payment deadline shall be thirty business days.', 'Party B: the settlement period shall be thirty business days.']);
    const before = fs.readFileSync(file);
    const h = okHooks();
    const res = await replaceInDocxFile(file, { quote: 'payment deadline', before: 'thirty business days.\nParty B: the ', after: ' shall be thirty business days.' }, 'invoice due date',
      { backup: (b: Buffer) => h.backup(b), note: (b: Buffer) => h.note(b) });
    assert.deepEqual(res, { ok: false, code: 'not-found' });
    assert.ok(fs.readFileSync(file).equals(before));
    assert.equal(h.backups.length + h.notes.length, 0);
  });
  test('备份失败：不写', async () => {
    const file = await tmpDoc(['第一条 甲方负责。']);
    const before = fs.readFileSync(file);
    const res = await replaceInDocxFile(file, { quote: '甲方', before: '第一条 ', after: '负责。' }, '买方', { backup: () => false, note: () => {} });
    assert.equal(res.ok, false);
    assert.ok(fs.readFileSync(file).equals(before));
  });
  test('串行：前一个失败（抛错）也不卡住后一个', async () => {
    const order: string[] = [];
    const a = serializeByFile('x.docx', async () => { await new Promise((r) => setTimeout(r, 20)); order.push('a'); throw new Error('boom'); });
    const b = serializeByFile('X.docx', async () => { order.push('b'); return 1; });
    await assert.rejects(a);
    assert.equal(await b, 1);
    assert.deepEqual(order, ['a', 'b']);
  });
});
