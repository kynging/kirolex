/**
 * 复制会话里的表格 —— 「选中表格复制后粘到别处变成纯文本，每个单元格占一行」。
 *
 * 复现结论：表格的 DOM / CSS 没问题（Chromium 默认 copy 的 text/plain 本来就是制表符分列），
 * 坏在 text/html：Chromium 把一堆计算样式内联进去（深色背景、固定宽度、字体，还有 react-markdown
 * 漏下来的 `node="[object Object]"`），目标程序优先读 html，读到这一坨就不认成表格了。
 * 所以这里守的是：我们自己写的 html 是**干净**的 `<table>`、TSV 对得上列、Markdown 是合法的 GFM 表格，
 * 以及只选中部分单元格时只输出那几行、几列。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  tableFromDom, tableHtml, tableTsv, tableMarkdown, pickCells, selectionRect, serializeSelection,
  type DomLike,
} from '../src/renderer/tableCopy.ts';

// ---- 一个够用的假 DOM：nodeType / nodeName / childNodes / getAttribute ----
function el(name: string, attrs: Record<string, string> | null, ...kids: Array<DomLike | string>): DomLike {
  return {
    nodeType: 1,
    nodeName: name.toUpperCase(),
    childNodes: kids.map((k) => (typeof k === 'string' ? txt(k) : k)),
    getAttribute: (n: string) => (attrs && n in attrs ? attrs[n] : null),
  };
}
function txt(v: string): DomLike { return { nodeType: 3, nodeName: '#text', nodeValue: v, childNodes: [] }; }
const tr = (...cells: DomLike[]) => el('tr', null, ...cells);
const th = (...k: Array<DomLike | string>) => el('th', null, ...k);
const td = (...k: Array<DomLike | string>) => el('td', null, ...k);

/** react-markdown 渲染出来的形状：th / td 带 `align`（来自对齐行） */
function sample(): DomLike {
  return el('table', { class: 'x', 'data-md-table': '' },
    el('thead', null, tr(
      el('th', { align: 'left' }, '名称'),
      el('th', { align: 'center' }, '值'),
      el('th', { align: 'right' }, '备注'),
    )),
    el('tbody', null,
      tr(td('a', el('code', null, 'x|y')), td(el('strong', { class: 'k' }, '粗')), td(el('a', { href: 'https://e.com/?a=1&b=2', class: 'md-link' }, '链接'))),
      tr(td('第一行\n第二行'), td('有\t制表符'), td('a | b')),
      // 「合并后少列」：这一行只有两格
      tr(td(''), td(el('a', { href: '#', class: 'md-link' }, '/tmp/x.md'))),
    ),
  );
}

describe('tableFromDom：从渲染好的表格读出结构', () => {
  test('表头、对齐、正文行；少列的行补齐成同样宽', () => {
    const m = tableFromDom(sample());
    assert.equal(m.headRows, 1);
    assert.deepEqual(m.align, ['left', 'center', 'right']);
    assert.equal(m.rows.length, 4);
    assert.ok(m.rows.every((r) => r.length === 3), '每行都应补齐到 3 列');
  });
});

describe('tableHtml：干净的 <table>', () => {
  const html = tableHtml(tableFromDom(sample()));
  test('只有 table / thead / tbody / tr / th / td 和基本行内标签，不带 class、style、node', () => {
    assert.doesNotMatch(html, /class=|style=|node=/);
    const tags = new Set([...html.matchAll(/<\/?([a-z]+)/g)].map((x) => x[1]));
    for (const t of tags) assert.ok(['table', 'thead', 'tbody', 'tr', 'th', 'td', 'strong', 'em', 'del', 'code', 'a', 'br'].includes(t), `多出了标签 ${t}`);
  });
  test('结构和内容', () => {
    assert.equal(html,
      '<table><thead><tr><th>名称</th><th>值</th><th>备注</th></tr></thead><tbody>'
      + '<tr><td>a<code>x|y</code></td><td><strong>粗</strong></td><td><a href="https://e.com/?a=1&amp;b=2">链接</a></td></tr>'
      + '<tr><td>第一行<br>第二行</td><td>有 制表符</td><td>a | b</td></tr>'
      + '<tr><td></td><td>/tmp/x.md</td><td></td></tr>'
      + '</tbody></table>');
  });
  test('单元格里的 < > & 被转义', () => {
    const h = tableHtml(tableFromDom(el('table', null, el('tbody', null, tr(td('<b>&'))))));
    assert.match(h, /<td>&lt;b&gt;&amp;<\/td>/);
  });
});

describe('tableTsv：制表符分列、换行分行', () => {
  test('单元格里的换行 / 制表符换成空格；空格、少列补空', () => {
    assert.equal(tableTsv(tableFromDom(sample())),
      '名称\t值\t备注\n'
      + 'ax|y\t粗\t链接\n'
      + '第一行 第二行\t有 制表符\ta | b\n'
      + '\t/tmp/x.md\t');
  });
  test('\\r\\n 也只变一个空格', () => {
    assert.equal(tableTsv(tableFromDom(el('table', null, el('tbody', null, tr(td('a\r\nb')))))), 'a b');
  });
});

describe('tableMarkdown：GFM 表格原文', () => {
  test('带对齐行；| 被转义（行内代码里也要）；粗体、代码、链接还原', () => {
    assert.equal(tableMarkdown(tableFromDom(sample())),
      '| 名称 | 值 | 备注 |\n'
      + '| :-- | :-: | --: |\n'
      + '| a`x\\|y` | **粗** | [链接](https://e.com/?a=1&b=2) |\n'
      + '| 第一行 第二行 | 有 制表符 | a \\| b |\n'
      + '|  | /tmp/x.md |  |');
  });
  test('没有对齐的列写 ---；代码里有反引号时用更长的反引号包', () => {
    const md = tableMarkdown(tableFromDom(el('table', null,
      el('thead', null, tr(th('k'))),
      el('tbody', null, tr(td(el('code', null, 'a`b')))))));
    assert.equal(md, '| k |\n| --- |\n| ``a`b`` |');
  });
  test('没有表头的表（只选了正文行）也给一行空表头，保证还是合法表格', () => {
    const md = tableMarkdown(tableFromDom(el('table', null, el('tbody', null, tr(td('1'), td('2'))))));
    assert.equal(md, '|  |  |\n| --- | --- |\n| 1 | 2 |');
  });
});

describe('只选中部分单元格：只输出选中的行和列', () => {
  const m = tableFromDom(sample());
  test('从第 1 行第 1 列拖到第 2 行第 2 列 → 两行两列，没有表头', () => {
    const rect = selectionRect({ row: 1, col: 1 }, { row: 2, col: 2 }, m.rows.length, 3);
    assert.deepEqual(rect, { rows: [1, 2], cols: [1, 2] });
    const sub = pickCells(m, rect);
    assert.equal(sub.headRows, 0);
    assert.equal(tableTsv(sub), '粗\t链接\n有 制表符\ta | b');
    assert.equal(tableHtml(sub), '<table><tbody><tr><td><strong>粗</strong></td><td><a href="https://e.com/?a=1&amp;b=2">链接</a></td></tr><tr><td>有 制表符</td><td>a | b</td></tr></tbody></table>');
  });
  test('包含表头那一行时表头仍是表头', () => {
    const sub = pickCells(m, selectionRect({ row: 0, col: 2 }, { row: 1, col: 0 }, m.rows.length, 3));
    assert.equal(sub.headRows, 1);
    assert.equal(tableTsv(sub), '名称\t值\t备注\nax|y\t粗\t链接');
    assert.match(tableHtml(sub), /^<table><thead><tr><th>名称<\/th>/);
  });
  test('从表格前面开始选 → 从第一行起、整行', () => {
    assert.deepEqual(selectionRect(null, { row: 2, col: 0 }, 4, 3), { rows: [0, 2], cols: [0, 2] });
  });
  test('一直选到表格后面 → 到最后一行、整行', () => {
    assert.deepEqual(selectionRect({ row: 1, col: 2 }, null, 4, 3), { rows: [1, 3], cols: [0, 2] });
  });
  test('两头都在表外 → 整张表', () => {
    assert.deepEqual(selectionRect(null, null, 4, 3), { rows: [0, 3], cols: [0, 2] });
  });
});

describe('serializeSelection：选区里有表格、也有别的文字', () => {
  test('段落 + 表格 + 段落：表格用干净 html / TSV，文字按块分行，按钮文字不带', () => {
    const table = sample();
    const root = el('div', { class: 'message-content' },
      el('p', { style: 'color:red' }, '前面 ', el('em', null, '强调'), '\n续行'),
      el('div', { class: 'md-table-wrap' }, el('button', null, '复制表格'), el('div', { class: 'md-table-scroll' }, table)),
      el('ul', null, el('li', null, '一'), el('li', null, '二')),
    );
    const out = serializeSelection(root, {
      inRange: () => true,
      text: (n) => n.nodeValue || '',
      table: (n) => (n === table ? pickCells(tableFromDom(n), { rows: [0, 1], cols: [0, 1] }) : null),
    });
    assert.equal(out.text, '前面 强调 续行\n\n名称\t值\nax|y\t粗\n\n一\n二');
    assert.equal(out.html,
      '<p>前面 <em>强调</em> 续行</p>'
      + '<table><thead><tr><th>名称</th><th>值</th></tr></thead><tbody><tr><td>a<code>x|y</code></td><td><strong>粗</strong></td></tr></tbody></table>'
      + '<ul><li>一</li><li>二</li></ul>');
  });
  test('选区外的节点不输出；边界上的文字按选区截断', () => {
    const a = txt('不要');
    const b = txt('要的部分');
    const root = el('div', null, el('p', null, a), el('p', null, b));
    const out = serializeSelection(root, {
      inRange: (n) => n !== a,
      text: (n) => (n === b ? '要的' : n.nodeValue || ''),
      table: () => null,
    });
    assert.equal(out.text, '要的');
    assert.equal(out.html, '<p>要的</p>');
  });
  test('末尾的空格子：TSV 末尾表示空单元格的制表符不能被当成尾部空白删掉', () => {
    // 一行三列：a 和两个空格子
    const table = el('table', null, el('tbody', null, tr(td('a'), td(''), td(''))));
    const hooks = {
      inRange: () => true,
      text: (n: DomLike) => n.nodeValue || '',
      table: (n: DomLike) => (n === table ? tableFromDom(n) : null),
    };
    // 单独选这张表
    assert.equal(serializeSelection(el('div', null, table), hooks).text, 'a\t\t');
    // 表格后面还有文字
    const after = serializeSelection(el('div', null, table, el('p', null, '后面')), hooks);
    assert.equal(after.text, 'a\t\t\n\n后面');
  });
});

// ---- 「复制为 Markdown」要的是这张表的**原文**，不是从显示结果倒推出来的 ----
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkTableSource, tableSourceText } from '../src/renderer/tableCopy.ts';

/** 和聊天里一样的管线（remark-gfm + 记原文的插件），取出每张表 data-md-source 上的原文 */
function sourcesOf(md: string): string[] {
  const html = renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkTableSource] }, md));
  return [...html.matchAll(/<table data-md-source="([^"]*)"/g)].map((m) => m[1]
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#x27;/g, "'").replace(/&amp;/g, '&'));
}

describe('remarkTableSource：表格挂上它的 Markdown 原文', () => {
  test('转义的星号、反斜杠、HTML 实体、对齐行都原样保留', () => {
    const table = [
      '| 原文 | 说明 |',
      '|:--|--:|',
      String.raw`| \*literal\* | a \\ b |`,
      '| &lt;b&gt; &amp; | `x\\|y` |',
    ].join('\n');
    assert.ok(table.includes(String.raw`\*literal\*`) && table.includes('&lt;b&gt;'), '测试数据自己先得带着转义');
    assert.deepEqual(sourcesOf(`前面一段\n\n${table}\n\n后面一段\n`), [table]);
    // 对照：显示出来的是字面量 *literal* 和 <b>，不是斜体 / 标签
    const shown = renderToStaticMarkup(React.createElement(ReactMarkdown, { remarkPlugins: [remarkGfm] }, table));
    assert.match(shown, /<td[^>]*>\*literal\*<\/td>/);
    assert.match(shown, /<td[^>]*>&lt;b&gt; &amp;<\/td>/);
  });
  test('两张表各拿各的', () => {
    const a = '| a |\n| - |\n| 1 |';
    const b = '| b | c |\n| --- | --- |\n| 2 | 3 |';
    assert.deepEqual(sourcesOf(`${a}\n\n中间\n\n${b}\n`), [a, b]);
  });
  test('引用块 / 列表里的表：去掉每行前面的容器前缀', () => {
    assert.deepEqual(sourcesOf('> | a | b |\n> | - | - |\n> | 1 | 2 |\n'), ['| a | b |\n| - | - |\n| 1 | 2 |']);
    assert.deepEqual(sourcesOf('- 项目\n\n  | a |\n  | - |\n  | 1 |\n'), ['| a |\n| - |\n| 1 |']);
  });
  test('tableSourceText：没有位置信息时返回 null（调用方退回重新生成）', () => {
    assert.equal(tableSourceText('abc', undefined), null);
  });
});

describe('tableMarkdown 兜底（没有原文时）：普通文字要转义，再渲染一遍还是同样的字', () => {
  test('显示为 *literal* 的字面量不会变成斜体；反斜杠、尖括号、& 也转义', () => {
    const m = tableFromDom(el('table', null,
      el('thead', null, tr(th('k'))),
      el('tbody', null, tr(td(String.raw`*literal* a\b <b> &amp; _x_ [y]`)))));
    assert.equal(tableMarkdown(m), '| k |\n| --- |\n' + String.raw`| \*literal\* a\\b \<b\> \&amp; \_x\_ \[y\] |`);
  });
});
