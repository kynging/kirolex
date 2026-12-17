/**
 * **Markdown 渲染出来的块记着自己是源文件的第几行到第几行**（rehype 插件，PURE，测试 `tests/mdSourceLines.test.ts`）。
 *
 * 右侧预览要把「改了第 12–14 行」落到渲染后的那一段上（高亮、滚过去），而渲染后的 DOM 和源文件的行没有直接对应。
 * remark → rehype 之后每个元素节点都带着 `position`（源文件里的起止行），这里把块级元素的起止行写成
 * `data-sl` / `data-el` 两个属性，`PreviewChangeLayer` 按它找元素。
 *
 * 只给 `MarkdownView sourceLines`（右侧预览）用：聊天里的 Markdown 不挂这个插件，DOM 一个字不变。
 */

/** 只标块级元素 —— 行内的（强调、链接、代码片段）跟着所在的块走。 */
const BLOCK_TAGS = new Set([
  'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'pre', 'blockquote', 'table', 'thead', 'tbody', 'tr',
  'hr', 'ul', 'ol', 'dl', 'dt', 'dd', 'div', 'details', 'summary', 'section',
]);

interface HastNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  position?: { start?: { line?: number }; end?: { line?: number } };
  children?: HastNode[];
}

function walk(node: HastNode): void {
  if (node.type === 'element' && node.tagName && BLOCK_TAGS.has(node.tagName)) {
    const sl = node.position?.start?.line;
    const el = node.position?.end?.line;
    if (typeof sl === 'number' && typeof el === 'number') {
      node.properties = { ...(node.properties || {}), dataSl: sl, dataEl: el };
    }
  }
  for (const c of node.children || []) walk(c);
}

export function rehypeSourceLines() {
  return (tree: HastNode) => { walk(tree); };
}
