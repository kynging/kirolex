import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { callTool, handleRpc, sniffImageMime } from '../src/main/localMcp.ts';

/*
 * 「local_read 把 PNG 当 UTF-8 文本读」—— 远程说明让模型「附件用 local_read 去读」，而 local_read 一律
 * `readFileSync(f).toString('utf8')`：PNG 变成最多 64KB 乱码，模型看不到图，还白吃一大块上下文。
 * 这里守的是：图片返回 MCP 图片内容块（先缩到长边上限以内），别的二进制只说一句，不吐原始字节。
 */

function tmp(): string { return fs.mkdtempSync(path.join(os.tmpdir(), 'lread-')); }

/** 一张真的 PNG（灰度、全黑），只为了 IHDR 里的宽高是对的。 */
function makePng(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w + 1) * h);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
/** 一张真的 24 位 BMP（BITMAPINFOHEADER，全黑）。 */
function makeBmp(w: number, h: number): Buffer {
  const row = Math.ceil((w * 3) / 4) * 4;
  const b = Buffer.alloc(54 + row * h);
  b.write('BM', 0, 'latin1');
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(w, 18); b.writeInt32LE(h, 22);
  b.writeUInt16LE(1, 26); b.writeUInt16LE(24, 28);
  b.writeUInt32LE(row * h, 34);
  return b;
}
function pngSize(b: Buffer): { w: number; h: number } { return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) }; }

describe('local_read 遇到图片返回图片', () => {
  test('读 PNG：返回 image 内容块，mimeType 对、数据就是缩过的那份（长边 ≤ 1500），并记日志', async () => {
    const dir = tmp();
    const orig = path.join(dir, 'shot.png');
    const small = path.join(dir, 'shot_1500px.png');
    fs.writeFileSync(orig, makePng(1891, 941));
    fs.writeFileSync(small, makePng(1500, 746));
    const capped: string[] = [];
    const logs: string[] = [];
    const deps = {
      log: () => {}, notice: () => {},
      image: { cap: (f: string) => { capped.push(f); return f === orig ? small : f; }, log: (m: string) => logs.push(m) },
    };
    const r = await callTool('local_read', { paths: [orig] }, { sessionId: 's1', workdir: dir }, deps);
    assert.deepEqual(capped, [orig], '交出去之前必须过缩图那一层');
    const img = r.content.find((c) => c.type === 'image') as { type: 'image'; data: string; mimeType: string };
    assert.ok(img, JSON.stringify(r.content.map((c) => c.type)));
    assert.equal(img.mimeType, 'image/png');
    const data = Buffer.from(img.data, 'base64');
    assert.ok(data.equals(fs.readFileSync(small)));
    const { w, h } = pngSize(data);
    assert.ok(Math.max(w, h) <= 1500, `${w}x${h}`);
    const txt = r.content.filter((c) => c.type === 'text').map((c: any) => c.text).join('\n');
    assert.ok(!txt.includes('�') && !txt.includes('IHDR'), '不该把图片字节当文字吐出来');
    assert.match(logs.join('\n'), /local_read returned image sessionId=s1 file=.*shot\.png capped=.*mime=image\/png/);
  });

  test('扩展名不像图片、文件头是 PNG：也按图片返回；jpg 扩展名的 mimeType 是 image/jpeg', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'noext'), makePng(10, 10));
    fs.writeFileSync(path.join(dir, 'p.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0]));
    const deps = { log: () => {}, notice: () => {} };
    const r = await callTool('local_read', { paths: ['noext', 'p.jpg', 'missing.txt'] }, { sessionId: 's', workdir: dir }, deps);
    const imgs = r.content.filter((c) => c.type === 'image') as any[];
    assert.deepEqual(imgs.map((i) => i.mimeType), ['image/png', 'image/jpeg']);
    /* 顺序：每张图紧跟在它那一段 === 路径 === 后面，读不到的那条照样在 */
    assert.deepEqual(r.content.map((c) => c.type), ['text', 'image', 'text', 'image', 'text']);
    assert.match((r.content[4] as any).text, /missing\.txt[\s\S]*读不到/);
  });

  test('带 NUL 的非图片二进制：返回提示文字（含字节数），不含原始字节', async () => {
    const dir = tmp();
    const bin = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0x53, 0x45, 0x43, 0x52, 0x45, 0x54, 0, 1, 2]);
    fs.writeFileSync(path.join(dir, 'a.out'), bin);
    const r = await callTool('local_read', { paths: ['a.out'] }, { sessionId: 's', workdir: dir }, { log: () => {}, notice: () => {} });
    assert.equal(r.content.length, 1);
    const t = (r.content[0] as any).text as string;
    assert.match(t, /这是二进制文件（15 字节），local_read 只读文本/);
    assert.ok(!t.includes('SECRET') && !t.includes('ELF') && !t.includes('\u0000'), t);
  });

  test('文本照旧按文本读', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.md'), '# 标题\n正文');
    const r = await callTool('local_read', { paths: ['a.md'] }, { sessionId: 's', workdir: dir }, { log: () => {}, notice: () => {} });
    assert.deepEqual(r.content.map((c) => c.type), ['text']);
    assert.match((r.content[0] as any).text, /# 标题\n正文/);
  });

  test('经 JSON-RPC（远端 kiro-cli 实际走的路）出去的也是 image 块', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'x.png'), makePng(4, 4));
    const res: any = await handleRpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'local_read', arguments: { paths: ['x.png'] } } },
      { sessionId: 's', workdir: dir }, { log: () => {}, notice: () => {} });
    assert.equal(res.id, 7);
    assert.ok(res.result.content.some((c: any) => c.type === 'image' && c.mimeType === 'image/png' && typeof c.data === 'string'));
  });

  test('认文件头：PNG / JPEG / GIF / WEBP；文本不误认', () => {
    assert.equal(sniffImageMime(makePng(1, 1)), 'image/png');
    assert.equal(sniffImageMime(Buffer.from('GIF89a......')), 'image/gif');
    assert.equal(sniffImageMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
    assert.equal(sniffImageMime(Buffer.from('BMW is a car')), null);
    /* 「BM」开头、够长的普通文本也不能误认（保留字段 / DIB 头长度对不上） */
    assert.equal(sniffImageMime(Buffer.from('BM: meeting notes for the quarterly review')), null);
    assert.equal(sniffImageMime(makeBmp(2, 2)), 'image/bmp');
  });

  test('没有图片扩展名的有效 BMP：按文件头认出来，返回 image/bmp 内容块（先过缩图那一层）', async () => {
    const dir = tmp();
    const f = path.join(dir, 'capture.bin');
    fs.writeFileSync(f, makeBmp(3, 2));
    const capped: string[] = [];
    const r = await callTool('local_read', { paths: [f] }, { sessionId: 's', workdir: dir },
      { log: () => {}, notice: () => {}, image: { cap: (p: string) => { capped.push(p); return p; }, log: () => {} } });
    assert.deepEqual(capped, [f]);
    const img = r.content.find((c) => c.type === 'image') as any;
    assert.ok(img, JSON.stringify(r.content));
    assert.equal(img.mimeType, 'image/bmp');
    assert.ok(Buffer.from(img.data, 'base64').equals(fs.readFileSync(f)));
  });
});

describe('接线：index.ts 把缩图那一层交给 local_read', () => {
  test('startLocalMcp 的 deps 里有 image.cap（走 safeImageRef）和 [image] 日志', () => {
    const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    assert.match(M, /image: \{ cap: capImageFileForModel, log: \(m\) => logger\.info\('image', m\) \}/);
    const at = M.indexOf('function capImageFileForModel(');
    assert.match(M.slice(at, at + 400), /if \(IMAGE_PATH_RE\.test\(filePath\)\) return safeImageRef\(filePath\);/);
  });
});
