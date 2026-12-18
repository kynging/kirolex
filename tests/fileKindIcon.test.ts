/**
 * 「📦 产出」浮层每行左侧的文件类型图标（src/renderer/fileKindIcon.ts + components/FileKindIcon.tsx）：
 * 分类（每一类、大小写、多段扩展名、.bak-xxx、没扩展名、目录）、每一类真的画出 SVG（折角纸 + 彩色字母标签 / 图片 / 压缩包 / 目录）、
 * 默认 16×16 能改大小，以及浮层的行用的是这个组件、不再渲染 emoji。
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileKind, lastExt, type FileKind } from '../src/renderer/fileKindIcon.ts';

const SRC = path.join(import.meta.dirname, '..', 'src', 'renderer');
const each = (kind: FileKind, names: string[]) => {
  for (const n of names) assert.equal(fileKind(n), kind, n);
};

describe('按扩展名分类', () => {
  test('文档：Word / Markdown / 纯文本分开', () => {
    each('word', ['a.doc', '周报.docx', 'a.rtf']);
    each('markdown', ['a.md', 'a.markdown']);
    each('text', ['a.txt']);
  });
  test('表格：Excel 和 CSV 分开', () => {
    each('excel', ['a.xlsx', 'a.xls', 'a.numbers']);
    each('csv', ['a.csv', 'a.tsv']);
  });
  test('演示 / PDF / 图片 / 网页', () => {
    each('slides', ['a.pptx', 'a.ppt', 'a.key']);
    each('pdf', ['a.pdf']);
    each('image', ['a.png', 'a.jpg', 'a.jpeg', 'a.gif', 'a.webp', 'a.svg', 'a.heic']);
    each('web', ['a.html', 'a.htm']);
  });
  test('代码与脚本 / 配置与数据 / 压缩包', () => {
    each('code', ['a.ts', 'a.tsx', 'a.js', 'a.mjs', 'a.py', 'a.sh', 'a.command', 'a.ps1', 'a.go', 'a.rs', 'a.java', 'a.sql']);
    each('config', ['a.json', 'a.yaml', 'a.yml', 'a.toml', 'a.ini', 'a.xml']);
    each('archive', ['a.zip', 'a.tar', 'a.gz', 'a.tgz', 'a.7z']);
  });
  test('其余 → other', () => each('other', ['a.exe', 'a.unknownext', 'a.log']));
});

describe('边界', () => {
  test('大小写不敏感', () => {
    each('markdown', ['README.MD']);
    each('word', ['Report.DocX']);
    each('image', ['Photo.JPG', 'shot.PNG']);
    each('pdf', ['PAPER.PDF']);
  });
  test('多段扩展名按最后一段', () => {
    assert.equal(fileKind('a.tar.gz'), 'archive');
    assert.equal(fileKind('data.backup.csv'), 'csv');
    assert.equal(fileKind('min.js.map'), 'other');
    assert.equal(lastExt('a.tar.gz'), 'gz');
  });
  test('.bak-xxx 这类后缀 → other', () => {
    assert.equal(fileKind('迁移方案.md.bak-1'), 'other');
    assert.equal(fileKind('x.json.bak-20261217'), 'other');
  });
  test('没有扩展名 / 点开头的隐藏文件 → other', () => {
    assert.equal(fileKind('Makefile'), 'other');
    assert.equal(fileKind('.bashrc'), 'other');
    assert.equal(fileKind(''), 'other');
    assert.equal(lastExt('noext'), '');
  });
  test('目录 → folder（不看名字）', () => {
    assert.equal(fileKind('report', { dir: true }), 'folder');
    assert.equal(fileKind('a.md', { dir: true }), 'folder');
  });
  test('给整条路径也行（两种分隔符），目录名里的点不算', () => {
    assert.equal(fileKind('C:\\Users\\a\\.kirolex\\files\\周报.xlsx'), 'excel');
    assert.equal(fileKind('/home/a/v1.2/README'), 'other');
  });
});

describe('FileKindIcon 组件画出来的 SVG（esbuild 打包真组件后渲染）', async () => {
  const esbuild = await import('esbuild');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-kind-icon-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'entry.tsx');
  const comp = path.join(SRC, 'components', 'FileKindIcon.tsx').replace(/\\/g, '/');
  fs.writeFileSync(entry, [
    "import React from 'react';",
    "import { renderToStaticMarkup } from 'react-dom/server';",
    `import { FileKindIcon, FILE_KIND_STYLE } from '${comp}';`,
    'export const render = (name, props = {}) => renderToStaticMarkup(React.createElement(FileKindIcon, { name, ...props }));',
    'export { FILE_KIND_STYLE };',
  ].join('\n'));
  const out = path.join(dir, 'out.cjs');
  await esbuild.build({
    entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out, jsx: 'automatic', logLevel: 'silent',
    nodePaths: [path.join(process.cwd(), 'node_modules')], define: { 'process.env.NODE_ENV': '"production"' },
  });
  const mod = createRequire(import.meta.url)(out) as {
    render: (name: string, props?: { dir?: boolean; size?: number }) => string;
    FILE_KIND_STYLE: Record<FileKind, { shape: string; color: string; label?: string }>;
  };
  /* 每一类挑一个文件名 */
  const SAMPLE: Record<FileKind, string> = {
    word: 'a.docx', markdown: 'a.md', text: 'a.txt', excel: 'a.xlsx', csv: 'a.csv', slides: 'a.pptx', pdf: 'a.pdf',
    image: 'a.png', web: 'a.html', code: 'a.py', config: 'a.json', archive: 'a.zip', folder: 'report', other: 'a.exe',
  };
  const render = (k: FileKind, size?: number) => mod.render(SAMPLE[k], { ...(k === 'folder' ? { dir: true } : {}), ...(size ? { size } : {}) });
  const PAPER = /<path d="M3\.5 1h6\.5L13\.5 4\.5/;
  const FOLD = /<path d="M10 1v3/;
  const KINDS = Object.keys(SAMPLE) as FileKind[];

  test('每一类都输出一个 16×16 的 svg（viewBox 0 0 16 16），data-kind 对得上，不含 emoji', () => {
    for (const k of KINDS) {
      const out = render(k);
      assert.match(out, /^<svg [^>]*width="16" height="16" viewBox="0 0 16 16"/, k);
      assert.match(out, new RegExp(`data-kind="${k}"`), k);
      assert.match(out, /aria-hidden="true"/, k);
      assert.doesNotMatch(out, /\p{Extended_Pictographic}/u, `${k} 里不该有 emoji`);
    }
    assert.deepEqual(Object.keys(mod.FILE_KIND_STYLE).sort(), [...KINDS].sort(), '每一类都有画法');
  });
  test('size 改大小，viewBox 不变（按比例缩放）', () => {
    assert.match(render('pdf', 24), /width="24" height="24" viewBox="0 0 16 16"/);
  });
  test('带字母标签的：折角纸 + 指定颜色的标签 + 白字', () => {
    const want: Array<[FileKind, string, string]> = [
      ['word', 'W', '#2B579A'], ['markdown', 'MD', '#555555'], ['excel', 'X', '#217346'], ['csv', 'CSV', '#217346'],
      ['slides', 'P', '#D24726'], ['pdf', 'PDF', '#E2574C'], ['web', 'HTML', '#E44D26'],
      ['code', '&lt;/&gt;', '#3B4A5A'], ['config', '{ }', '#C98A00'],
    ];
    for (const [k, text, color] of want) {
      const out = render(k);
      assert.match(out, PAPER, `${k}：纸`);
      assert.match(out, FOLD, `${k}：折角`);
      assert.match(out, new RegExp(`<rect [^>]*fill="${color}"`), `${k}：标签颜色 ${color}`);
      assert.match(out, new RegExp(`<text [^>]*fill="#FFFFFF"[^>]*>${text.replace(/[{}]/g, '\\$&')}</text>`), `${k}：白字 ${text}`);
    }
  });
  test('Excel 和 CSV 同一个绿（#217346），靠字母 X / CSV 区分；Word / Markdown 字母不同', () => {
    assert.equal(mod.FILE_KIND_STYLE.excel.color, '#217346');
    assert.equal(mod.FILE_KIND_STYLE.csv.color, '#217346');
    assert.notEqual(mod.FILE_KIND_STYLE.excel.label, mod.FILE_KIND_STYLE.csv.label);
    assert.notEqual(mod.FILE_KIND_STYLE.word.label, mod.FILE_KIND_STYLE.markdown.label);
  });
  test('纯文本：纸内三条灰线、没有标签', () => {
    const out = render('text');
    assert.match(out, PAPER);
    assert.equal((out.match(/<rect /g) || []).length, 3);
    assert.doesNotMatch(out, /<text/);
  });
  test('其他：无标签的纯纸（只有纸和折角）', () => {
    const out = render('other');
    assert.match(out, PAPER);
    assert.match(out, FOLD);
    assert.doesNotMatch(out, /<rect |<text|<circle/);
  });
  test('图片：折角纸里画太阳和山，颜色 #2E9E8F', () => {
    const out = render('image');
    assert.match(out, PAPER);
    assert.match(out, FOLD);
    assert.match(out, /<circle [^>]*fill="#2E9E8F"/, '太阳');
    assert.match(out, /<path d="M4 13l3-3\.6[^"]*" fill="#2E9E8F"/, '山');
    assert.doesNotMatch(out, /<text/);
  });
  test('压缩包：纸上一条 #8D6E4F 的拉链；目录：#E8B33A 的文件夹（不是纸）', () => {
    const zip = render('archive');
    assert.match(zip, PAPER);
    assert.equal((zip.match(/fill="#8D6E4F"/g) || []).length, 5, '四节拉链 + 拉头');
    assert.doesNotMatch(zip, /<text/);
    const dirSvg = render('folder');
    assert.match(dirSvg, /fill="#E8B33A"/);
    assert.doesNotMatch(dirSvg, PAPER, '目录不是纸');
    assert.doesNotMatch(dirSvg, /<text/);
  });
});

describe('浮层接线（源码）', () => {
  const PANEL = fs.readFileSync(path.join(SRC, 'components', 'OutputsPanel.tsx'), 'utf-8');
  const COMP = fs.readFileSync(path.join(SRC, 'components', 'FileKindIcon.tsx'), 'utf-8');
  const CSS = fs.readFileSync(path.join(SRC, 'styles', 'global.css'), 'utf-8');
  test('分工：fileKindIcon.ts 只回 kind（不碰 React / SVG），FileKindIcon.tsx 默认 16、自己画内联 SVG', () => {
    const CLS = fs.readFileSync(path.join(SRC, 'fileKindIcon.ts'), 'utf-8');
    assert.doesNotMatch(CLS, /from 'react'|<svg|createElement/);
    assert.match(COMP, /size = 16/);
    assert.match(COMP, /const kind = fileKind\(name, \{ dir \}\);/);
    assert.match(COMP, /<svg\s/);
  });
  test('每一行（含「另有 N 个」展开后的行）在文件名左边渲染 FileKindIcon，不再渲染 emoji 图标', () => {
    assert.match(PANEL, /<span className="outputs-icon" aria-hidden="true"><FileKindIcon name=\{r\.name\} size=\{16\} \/><\/span>\s*\n\s*<span className="outputs-name">\{r\.name\}<\/span>/);
    assert.match(PANEL, /\{shown\.map\(row\)\}/);
    assert.match(PANEL, /\{showHidden && hidden\.map\(row\)\}/);
    assert.match(PANEL, /import \{ FileKindIcon \} from '\.\/FileKindIcon';/);
    assert.doesNotMatch(PANEL, /fileKindIcon\(|[📝📊📽📕🖼🌐💻🔧🗜📁📄]/u, '浮层里不再有 emoji 文件图标');
  });
  test('图标固定宽度、和文件名垂直居中，不撑高行', () => {
    assert.match(CSS, /\.outputs-icon \{[^}]*flex: 0 0 18px;[^}]*height: 16px;[^}]*align-items: center;/);
    assert.match(CSS, /\.outputs-row-main \{ display: flex; align-items: center;/);
  });
});
