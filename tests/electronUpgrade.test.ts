import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readClipboardImageBytes, type ClipboardItemLike } from '../src/main/clipboardImage.ts';

/*
 * Electron 31.7.7 的官方 Mac 二进制被 Apple 吊销了公证，新版 macOS 的 Gatekeeper 会把
 * Electron.app 当恶意软件删掉，KiroLex 起不来，所以升到了 44.x。
 *
 * 升级的坑：Electron 32 起拖进来 / 粘贴进来的 File 对象上不再有 `.path`，
 * 要在 preload 里用 `webUtils.getPathForFile()` 取路径。没改的话附件会悄悄只剩文件名。
 */

const root = path.join(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

test('electron 依赖升到 44 及以上（31.7.7 的 Mac 二进制已被吊销）', () => {
  const pkg = JSON.parse(read('package.json'));
  const spec: string = pkg.devDependencies.electron;
  const major = Number(spec.replace(/^[^\d]*/, '').split('.')[0]);
  assert.ok(major >= 44, `electron 版本 ${spec} 太旧`);
  const lock = JSON.parse(read('package-lock.json'));
  const locked: string = lock.packages['node_modules/electron'].version;
  assert.ok(Number(locked.split('.')[0]) >= 44, `锁文件里 electron 还是 ${locked}`);
  assert.notEqual(locked, '31.7.7');
});

test('preload 用 webUtils.getPathForFile 把文件路径交给渲染进程', () => {
  const preload = read('src/main/preload.ts');
  assert.match(preload, /import \{[^}]*\bwebUtils\b[^}]*\} from 'electron'/);
  assert.match(preload, /getPathForFile:\s*\(file: File\)\s*=>[^\n]*webUtils\.getPathForFile\(file\)/);
});

test('渲染进程不再读 File.path（Electron 32 起已删除）', () => {
  const files = [
    'src/renderer/components/ChatArea.tsx',
    'src/renderer/components/ContextPanel.tsx',
  ];
  for (const f of files) {
    const src = read(f);
    assert.ok(!/\((?:f|file) as any\)\.path/.test(src), `${f} 还在读 File.path`);
    assert.ok(!/typeof f\.path === 'string'/.test(src), `${f} 还在读 File.path`);
  }
});

/* Electron 44 去掉了同步的 clipboard.readImage()，「粘贴截图」改走异步 read()。 */

const item = (parts: Record<string, Uint8Array>): ClipboardItemLike => ({
  types: Object.keys(parts),
  getType: async (t: string) => new Blob([parts[t]], { type: t }),
});

test('粘贴截图：剪贴板里有 PNG 就取出 PNG 字节', async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const got = await readClipboardImageBytes({ read: async () => [item({ 'text/plain': new Uint8Array([65]), 'image/png': png })] });
  assert.deepEqual(got && [...got], [...png]);
});

test('粘贴截图：没有 PNG 时退而取其它图片格式', async () => {
  const jpg = new Uint8Array([0xff, 0xd8, 0xff]);
  const got = await readClipboardImageBytes({ read: async () => [item({ 'image/jpeg': jpg })] });
  assert.deepEqual(got && [...got], [...jpg]);
});

test('粘贴截图：剪贴板里没有图片（只有文字 / 空）返回 null', async () => {
  assert.equal(await readClipboardImageBytes({ read: async () => [item({ 'text/plain': new Uint8Array([65]) })] }), null);
  assert.equal(await readClipboardImageBytes({ read: async () => [] }), null);
  assert.equal(await readClipboardImageBytes({ read: async () => [item({ 'image/png': new Uint8Array() })] }), null);
});

test('主进程「粘贴截图」不再调已删除的 clipboard.readImage()', () => {
  const main = read('src/main/index.ts');
  assert.ok(!/clipboard\.readImage\(/.test(main), 'index.ts 还在调 clipboard.readImage()');
  assert.ok(/readClipboardImageBytes\(clipboard\)/.test(main));
});
