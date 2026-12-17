/**
 * 右侧预览的 Markdown 块记着源文件行号（`src/renderer/mdSourceLines.ts`）—— 改动按行算，要能落到渲染后的那一段上。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { rehypeSourceLines } from '../src/renderer/mdSourceLines.ts';

const pos = (a: number, b: number) => ({ start: { line: a }, end: { line: b } });

test('块级元素写上 data-sl / data-el，行内元素不写', () => {
  const tree: any = {
    type: 'root',
    children: [
      { type: 'element', tagName: 'h1', position: pos(1, 1), properties: {}, children: [] },
      { type: 'element', tagName: 'p', position: pos(3, 4), properties: { className: ['x'] }, children: [
        { type: 'element', tagName: 'strong', position: pos(3, 3), properties: {}, children: [] },
      ] },
      { type: 'element', tagName: 'ul', position: pos(6, 7), children: [
        { type: 'element', tagName: 'li', position: pos(7, 7), children: [] },
      ] },
      { type: 'element', tagName: 'p', children: [] },
    ],
  };
  rehypeSourceLines()(tree);
  assert.deepEqual(tree.children[0].properties, { dataSl: 1, dataEl: 1 });
  assert.deepEqual(tree.children[1].properties, { className: ['x'], dataSl: 3, dataEl: 4 });
  assert.deepEqual(tree.children[1].children[0].properties, {});
  assert.equal(tree.children[2].children[0].properties.dataSl, 7);
  assert.equal(tree.children[3].properties, undefined, '没有位置的不写');
});

test('只有右侧预览开它：聊天里的 Markdown 不挂这个插件', () => {
  const chat = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'components', 'ChatArea.tsx'), 'utf8');
  assert.match(chat, /rehypePlugins=\{sourceLines \? MD_REHYPE_LINES : \[rehypeHighlight\]\}/);
  const app = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'App.tsx'), 'utf8');
  assert.match(app, /<MarkdownView content=\{fileViewer\.content\} sourceLines \/>/);
  assert.ok(!/ThrottledMarkdown[\s\S]{0,400}sourceLines/.test(chat));
});
