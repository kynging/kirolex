/**
 * 「复制表格」的接线：消息正文（ThrottledMarkdown / AssistantBody）和 MarkdownView（远程会话、分屏、
 * flow 门、文件查看器、ReviewPane）用的是同一份 `MD_COMPONENTS`，所以表格渲染器挂上按钮和 copy 接管，
 * 这些地方就全都生效。ChatArea.tsx 不能被 import，按源码文本断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');
const chat = read('renderer', 'components', 'ChatArea.tsx');
const dom = read('renderer', 'tableCopyDom.ts');

function slice(src: string, anchor: string, len: number): string {
  const i = src.indexOf(anchor);
  assert.ok(i >= 0, `找不到 ${anchor}`);
  return src.slice(i, i + len);
}

test('MD_COMPONENTS 的表格渲染器走 MdTable，且不把 react-markdown 的 node 摊到 <table> 上', () => {
  const comps = slice(chat, 'const MD_COMPONENTS = {', 4000);
  assert.match(comps, /table:\s*\(\{\s*children,\s*node:\s*_node,\s*\.\.\.props\s*\}: any\)\s*=>\s*<MdTable tableProps=\{props\}>/);
});

test('MdTable：悬停的「复制表格」按钮、Markdown 下拉项、选区 copy 接管、data-md-table 标记', () => {
  const comp = slice(chat, 'const MdTable: React.FC', 3000);
  assert.match(comp, /useEffect\(\(\) => installTableCopy\(\), \[\]\)/, '没有挂选区 copy 接管');
  assert.match(comp, /className="md-table-copy" onClick=\{\(\) => copy\('table'\)\}/);
  assert.match(comp, /onClick=\{\(\) => copy\('markdown'\)\}>\{t\('Copy as Markdown'\)\}/);
  assert.match(comp, /copyTable\(tableRef\.current, as\)/);
  assert.match(comp, /<table \{\.\.\.tableProps\} ref=\{tableRef\} data-md-table="">/);
  assert.match(comp, /className="md-table-scroll"/, '宽表横向滚动的外壳不能丢');
});

test('消息正文和 MarkdownView 都用同一份 MD_COMPONENTS', () => {
  const throttled = slice(chat, 'const ThrottledMarkdown: React.FC', 2500);
  assert.match(throttled, /components=\{MD_COMPONENTS as any\}/);
  const view = slice(chat, 'export const MarkdownView: React.FC', 600);
  assert.match(view, /components=\{MD_COMPONENTS as any\}/);
});

test('选区 copy：挂在 window 上、先让 ReviewPane 等别的处理器优先，只认聊天表格，同时写 html 和纯文本', () => {
  assert.match(dom, /window\.addEventListener\('copy', onCopy\)/);
  assert.match(dom, /MD_TABLE_SELECTOR = 'table\[data-md-table\]'/);
  const handler = slice(dom, 'function onCopy(e: ClipboardEvent)', 2500);
  assert.match(handler, /if \(e\.defaultPrevented \|\| !e\.clipboardData\) return;/);
  assert.match(handler, /if \(!picked\.size\) return;/, '选区里没有表格时必须走默认行为');
  assert.match(handler, /setData\('text\/html', out\.html\)/);
  assert.match(handler, /setData\('text\/plain', out\.text\)/);
  assert.match(handler, /e\.preventDefault\(\)/);
});

test('「复制为 Markdown」复制原文：MD_REMARK 挂着 remarkTableSource，copyTable 先读 data-md-source', () => {
  assert.match(chat, /const MD_REMARK = \[remarkGfm, remarkLinkifyPaths, remarkTableSource\];/);
  const fn = slice(dom, 'export function copyTable(', 800);
  assert.match(fn, /table\.getAttribute\('data-md-source'\) \?\? tableMarkdown\(/);
});

test('消息右上角的「复制整条」仍然复制 Markdown 原文', () => {
  assert.match(chat, /const copyMessage = useCallback\(async \(\) => \{\s*await navigator\.clipboard\.writeText\(combinedText\);/);
});
