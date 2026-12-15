/**
 * 「思考点开了就没有收回的按钮了」（2026-12-15）：所有可展开的块，展开后都要能就近收起。
 *
 * 守：
 *   1. 每种块的根节点带 `data-fold-block`（开着是 "open"），末尾挂一个 `<FoldTail>`：
 *      展开内容超过约一屏时给「▴ 收起」，用户亲手收起后把视口拉回标题行；
 *   2. CSS：开着的块，标题行 `position: sticky` 贴在聊天滚动区顶部；块的外壳不能是 `overflow: hidden`（会让 sticky 失效）；
 *   3. 💭 / 🔧 段和会被重新挂载的面板，用户点的开合记在组件外面（`recallFold` / `rememberFold`），不随重新挂载丢掉。
 * 组件要 DOM，这里的 runner 没有，所以钉接线；纯函数在 segmentFold.test.ts 里测。
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const CA = fs.readFileSync(path.join(import.meta.dirname, '../src/renderer/components/ChatArea.tsx'), 'utf8');
const CSS = fs.readFileSync(path.join(import.meta.dirname, '../src/renderer/styles/global.css'), 'utf8');

/** 从某个声明开始、到下一个顶层声明为止的那段源码 */
function block(start: string): string {
  const i = CA.indexOf(start);
  assert.ok(i >= 0, `找不到 ${start}`);
  const rest = CA.slice(i + start.length);
  const end = rest.search(/\n(?:const [A-Z]\w* = |function [A-Za-z]\w*\(|\/\*\*\n)/);
  return start + (end < 0 ? rest : rest.slice(0, end));
}
/** CSS 里某条规则的内容 */
function cssRule(selectorStart: string): string {
  const i = CSS.indexOf(selectorStart);
  assert.ok(i >= 0, `找不到样式 ${selectorStart}`);
  return CSS.slice(i, CSS.indexOf('}', i) + 1);
}

describe('每种可展开块：根节点 data-fold-block + 末尾 FoldTail', () => {
  const cases: Array<[string, string, RegExp[]]> = [
    ['💭 / 🔧 段', 'const MessageItem = memo<', [
      /className=\{`turn-segment\$\{p\.variant \? ` variant-\$\{p\.variant\}` : ''\}`\}\s*\n\s*data-fold-block=\{isCollapsible \? \(open \? 'open' : 'closed'\) : undefined\}/,
      /\{isCollapsible && <FoldTail open=\{open\} onCollapse=\{\(\) => toggleTool\(p\.id, foldState\)\} \/>\}/,
    ]],
    ['⚡ 执行的命令面板', 'const CommandsPanel = memo<', [
      /<div className="turn-panel commands-panel" data-fold-block=\{collapsed \? 'closed' : 'open'\}>/,
      /<FoldTail open=\{!collapsed\} onCollapse=\{toggle\} \/>\n\s*<\/div>\n\s*\);\n\}\);/,
    ]],
    ['单条命令的全文', 'const CommandsPanel = memo<', [
      /<li key=\{c\.toolCallId\} className="files-item" data-fold-block=\{more > 0 \? \(open \? 'open' : 'closed'\) : undefined\}>/,
      /\{more > 0 && <FoldTail open=\{open\} onCollapse=\{toggleRow\} \/>\}/,
      /* 吸顶的那一行只有第一行 + 控件；全文在行外面（否则行自己比一屏还高，吸顶留不住「收起」） */
      /<span className="commands-item-title" title=\{shown\.text\}>\{head\}<\/span>/,
      /<\/div>\n\s*\{open && <pre className="commands-item-full">\{commandLabel\(shown\.text\)\}<\/pre>\}/,
    ]],
    ['🔧 用过的工具面板', 'const ToolsPanel = memo<', [
      /<div className="turn-panel tools-panel" data-fold-block=\{collapsed \? 'closed' : 'open'\}>/,
      /<FoldTail open=\{!collapsed\} onCollapse=\{togglePanel\} \/>\n\s*<\/div>\n\s*\);\n\}\);/,
    ]],
    ['单条工具调用的输出', 'const ToolsPanel = memo<', [
      /className="files-item tool-row" data-state=\{toolState\(call\.status\)\} data-fold-block=\{open \? 'open' : 'closed'\}>/,
      /<FoldTail open=\{open\} onCollapse=\{\(\) => toggle\(call\.toolCallId\)\} \/>/,
    ]],
    ['🤖 子代理面板', 'const SubagentsPanel = memo<', [
      /<div className="turn-panel subagents-panel" ref=\{rootRef\} data-fold-block=\{collapsed \? 'closed' : 'open'\}>/,
      /<FoldTail open=\{!collapsed\} onCollapse=\{onTogglePanel\} \/>\n\s*<\/div>\n\s*\);\n\}\);/,
    ]],
    ['单个子代理的明细', 'const SubagentsPanel = memo<', [
      /data-subagent-sid=\{g\.sessionId\} data-fold-block=\{open \? 'open' : 'closed'\}>/,
      /<FoldTail open=\{open\} onCollapse=\{\(\) => toggleRow\(sids, g\.sessionId\)\} \/>/,
    ]],
    ['📝 文件改动面板', 'const FileChangesPanel = memo<', [
      /<div className="turn-panel files-panel" data-fold-block=\{collapsed \? 'closed' : 'open'\}>/,
      /<FoldTail open=\{!collapsed\} onCollapse=\{\(\) => setCollapsed\(true\)\} \/>\n\s*<\/div>\n\s*\);\n\}\);/,
    ]],
    ['单个文件的 diff', 'const FileChangesPanel = memo<', [
      /<li key=\{f\.path\} className="files-item" data-fold-block=\{f\.diff \? \(expanded \? 'open' : 'closed'\) : undefined\}>/,
      /\{f\.diff && <FoldTail open=\{expanded\} onCollapse=\{\(\) => setOpenPath\(null\)\} \/>\}/,
    ]],
    ['🌐 浏览器操作面板', 'const BrowserPanel = memo<', [
      /<div className="turn-panel browser-panel" data-fold-block=\{collapsed \? 'closed' : 'open'\}>/,
      /<FoldTail open=\{!collapsed\} onCollapse=\{\(\) => setCollapsed\(true\)\} \/>/,
    ]],
    ['📋 任务清单面板', 'const PlanPanel = memo<', [
      /<div className="turn-panel plan-panel" data-fold-block=\{collapsed \? 'closed' : 'open'\}>/,
      /<FoldTail open=\{!collapsed\} onCollapse=\{\(\) => setCollapsed\(true\)\} \/>/,
    ]],
    ['用户消息里的长代码块', 'const CollapsibleUserBlock = memo<', [
      /<div className=\{`user-code-block \$\{open \? 'open' : ''\}`\} data-fold-block=\{open \? 'open' : 'closed'\}>/,
      /<FoldTail open=\{open\} onCollapse=\{\(\) => setOpen\(false\)\} \/>/,
    ]],
    ['用户消息里的粘贴内容', 'const PastedBlockView = memo<', [
      /<div className=\{`user-code-block \$\{open \? 'open' : ''\}`\} data-fold-block=\{open \? 'open' : 'closed'\}>/,
      /<FoldTail open=\{open\} onCollapse=\{\(\) => setOpen\(false\)\} \/>/,
    ]],
  ];
  for (const [name, start, res] of cases) {
    test(name, () => {
      const src = block(start);
      for (const re of res) assert.match(src, re, `${name}：${re}`);
    });
  }
  test('ChatArea 里的每一个 <details>（各种通知卡的「详情」/ 输出、写成文字的工具调用、子代理的思考、后台任务）都在结尾挂 FoldTail', () => {
    const closes = CA.split('\n').map((l, i, all) => ({ l, prev: all[i - 1] || '', n: i + 1 })).filter((x) => /^\s*<\/details>/.test(x.l));
    assert.ok(closes.length >= 11, `只找到 ${closes.length} 个 </details>`);
    const missing = closes.filter((x) => !/<FoldTail \/>/.test(x.prev)).map((x) => x.n);
    assert.deepEqual(missing, [], '这些行的 </details> 前面没有 FoldTail');
    const opens = (CA.match(/<details className=/g) || []).length;   // 注释里提到的 <details> 不算
    assert.equal(opens, closes.length, '每个 <details> 都有单独一行的 </details>');
  });
  test('通知卡：定时唤醒详情、后台任务输出 / 详情、定时结束详情、提醒详情、权限错误详情', () => {
    for (const [start, re] of [
      ['const ScheduleWakeCard = memo<', /<details className="notice-detail schedule-card-detail">[\s\S]*?<FoldTail \/>\n\s*<\/details>/],
      ['const BgWakeCard = memo<', /<details className="notice-detail bg-wake-output">[\s\S]*?<FoldTail \/>\n\s*<\/details>/],
      ['const BgWakeCard = memo<', /<details className="notice-detail schedule-card-detail">[\s\S]*?<FoldTail \/>\n\s*<\/details>/],
      ['const ScheduleEndCard = memo<', /<details className="notice-detail schedule-card-detail">[\s\S]*?<FoldTail \/>\n\s*<\/details>/],
      ['const BedrockDeniedCard = memo<', /<details className="notice-detail schedule-card-detail">[\s\S]*?<FoldTail \/>\n\s*<\/details>/],
    ] as Array<[string, RegExp]>) assert.match(block(start), re, start);
  });
  test('<details> 那几种（通知的「详情」、写成文字的工具调用、子代理的思考）：里面挂 FoldTail（不传 open，读 details 自己的）', () => {
    for (const start of ['function NoticeBody(', 'function AssistantBody(']) {
      assert.match(block(start), /<details className="notice-detail">[\s\S]*?<FoldTail \/>\n\s*<\/details>/, start);
    }
    assert.match(block('function AssistantBody('), /<details className="text-tool-call">[\s\S]*?<FoldTail \/>\n\s*<\/details>/);
    assert.match(block('const SubagentsPanel = memo<'), /<details className="subagent-output"[^>]*>[\s\S]*?<FoldTail \/>\n\s*<\/details>/);
  });
});

describe('FoldTail：底部「▴ 收起」+ 收起后拉回标题行', () => {
  const tail = block('const FoldTail');
  test('超过约一屏才显示（isLongFoldBlock，量的是块自己和聊天滚动区）', () => {
    assert.match(tail, /isLongFoldBlock\(/);
    assert.match(tail, /closest\('\.chat-messages'\)/);
    assert.match(tail, /new ResizeObserver\(/);
    assert.match(tail, /t\('▴ Collapse'\)/);
  });
  test('只在用户亲手收起时拉回（自动折叠——比如一轮结束——不动视口），用 revealInContainer 只滚这条对话自己的滚动区', () => {
    assert.match(tail, /revealInContainer\(/);
    assert.match(tail, /addEventListener\('click', stamp, true\)/);
    assert.match(tail, /USER_FOLD_WINDOW_MS/);
    assert.doesNotMatch(tail, /scrollIntoView\(/);
  });
  test('<details>：不传 open 时收起就是关掉最近的 details，收起后同样拉回', () => {
    assert.match(tail, /addEventListener\('toggle', onToggle\)/);
    assert.match(tail, /\.open = false/);
  });
  test('中英文案', () => {
    const zh = fs.readFileSync(path.join(import.meta.dirname, '../src/renderer/i18nZh/chat.ts'), 'utf8');
    assert.match(zh, /'▴ Collapse': '▴ 收起',/);
  });
});

describe('CSS：开着的块标题行吸顶', () => {
  test('sticky 选择器覆盖每种标题行', () => {
    const r = cssRule('[data-fold-block="open"] > .tool-toggle-row,');
    for (const sel of [
      '[data-fold-block="open"] > .tool-toggle-row', '[data-fold-block="open"] > .turn-panel-head',
      '[data-fold-block="open"] > .user-code-head', '[data-fold-block="open"] > .files-item-row',
      'details.notice-detail[open] > summary', 'details.text-tool-call[open] > summary', 'details.subagent-output[open] > summary',
    ]) assert.ok(r.includes(sel), sel);
    assert.match(r, /position: sticky;/);
    assert.match(r, /top: var\(--fold-sticky-top, 0px\);/, '贴着滚动区的上边（不是上内边距下面）');
    /* = -（.chat-messages 的上内边距 24px）；那条规则的注释里带着 `}`，所以不用 cssRule 截 */
    assert.match(CSS, /\n\.chat-messages \{\n[\s\S]*?padding: 24px [^;]*;\n[\s\S]*?--fold-sticky-top: -24px;\n[\s\S]*?scrollbar-gutter: stable;/);
  });
  test('外壳不再 overflow: hidden（sticky 在它里面会失效）；圆角照旧裁掉，用 clip', () => {
    for (const sel of ['.turn-panel {', '.user-code-block {']) {
      const r = cssRule(sel);
      assert.doesNotMatch(r, /overflow: hidden/, sel);
      assert.match(r, /overflow: clip;/, sel);
    }
  });
  test('面板里的行吸在面板标题行下面，不叠在一起', () => {
    assert.match(CSS, /\.turn-panel \[data-fold-block="open"\] > \.files-item-row \{[^}]*top: calc\(var\(--fold-sticky-top, 0px\) \+ var\(--fold-panel-head-h\)\);/);
  });
});

describe('开合记在组件外面（消息组件每多一段就重新挂载）', () => {
  test('💭 / 🔧 段：按段 id 记，不再放在 MessageItem 的 useState 里', () => {
    const item = block('const MessageItem = memo<');
    assert.match(item, /rememberFold\(`seg:\$\{segId\}`, toggleSegmentFold\(cur\)\)/);
    assert.match(item, /segmentFoldState\(foldInput, recallFold<SegmentFoldOverride>\(`seg:\$\{p\.id\}`\)\)/);
    assert.doesNotMatch(item, /useState<Map<string, SegmentFoldOverride>>/);
  });
  test('命令面板 / 文件改动 / 浏览器 / 工具行：按这一轮第一条调用的 id 记', () => {
    assert.match(block('const CommandsPanel = memo<'), /useRemembered<SegmentFoldOverride \| null>\(cmdKey && `cmds:\$\{cmdKey\}`, null\)/);
    assert.match(block('const CommandsPanel = memo<'), /useRemembered<string\[\]>\(cmdKey && `cmds-rows:\$\{cmdKey\}`, \[\]\)/);
    assert.match(block('const FileChangesPanel = memo<'), /useRemembered\(memoKey && `files:\$\{memoKey\}`, false\)/);
    assert.match(block('const FileChangesPanel = memo<'), /useRemembered<string \| null>\(memoKey && `files-open:\$\{memoKey\}`, null\)/);
    assert.match(block('const BrowserPanel = memo<'), /useRemembered\(memoKey && `browser:\$\{memoKey\}`, false\)/);
    assert.match(block('const ToolsPanel = memo<'), /useRemembered<string\[\]>\(memoKey && `tools-rows:\$\{memoKey\}`, \[\]\)/);
  });
});
