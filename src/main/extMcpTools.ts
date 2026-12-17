/**
 * kirolex-mcp 的四个工具（MCP `tools/list`）—— 单独一个文件、只放数据：
 * kirolex-mcp（kirolexMcp.ts）用它；主进程也用它写 `~/.kirolex/bin/kirolex-mcp-tools.json`，
 * 给 Windows 上 KiroLex 没在运行时顶上的离线应答（extMcp.ts `OFFLINE_PS1`）列出同样的工具。
 * 不 import 任何东西（会和 kirolex-mcp.js 一起被拷到 ~/.kirolex/bin/）。
 */
export const EXT_MCP_TOOLS = [
  {
    name: 'list_sessions',
    description: '列出用户的 KiroLex 会话（按标题 / 项目名 / id 前缀找）。返回每条的 id、标题、项目、引擎、运行位置（local 或远程机器名）、'
      + '是否正忙、是否已归档、最后活动时间；结果里的 app 是 standard（标准版）或 advanced。不含消息内容 —— 用 read_session 读。',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: '标题 / 项目名的一部分，或会话 id（整串或至少 4 位前缀）。不给 = 全部' } },
      additionalProperties: false,
    },
  },
  {
    name: 'read_session',
    description: '读一条 KiroLex 会话最近 n 条消息（默认 10，最多 50）；给 around（消息 id，search_sessions 返回的 messageId）就读那条前后的 n 条。'
      + '每条正文最多 8000 字；工具调用只给一行标题。role 为 user / assistant / kirolex（KiroLex 自己的提示）/ question（模型在问用户）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '会话 id（用 list_sessions 找）' },
        n: { type: 'integer', minimum: 1, maximum: 50, description: '读几条，默认 10，最多 50' },
        around: { type: 'string', description: '消息 id：读这条前后的 n 条，而不是最近的 n 条' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'search_sessions',
    description: '在本机所有 KiroLex 会话的内容里搜（正文、工具调用的命令 / 参数、工具输出开头；含已归档）。子串匹配，空格分开的几个词都要出现；按时间倒序。'
      + '返回 [{sessionId, title, messageId, role, ts, snippet}]；找到后用 read_session 的 around 看上下文。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找的文字' },
        sessionId: { type: 'string', description: '只在这条会话里找' },
        since: { type: 'string', description: '只要这个时间之后的：ISO 日期 / 时间（如 2026-12-01），或毫秒时间戳' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '最多几条，默认 20，最多 100' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'send_to_session',
    description: '给一条 KiroLex 会话发一条消息，和用户在它的输入框里按 Enter 一样（空闲直接发；正在回答就追加进这一轮或排队）；mode "next" = 等它这一轮结束再发。'
      + '会话里会标「📨 来自 Quick（外部 MCP）」。不能发斜杠命令，单条最多 20000 字；已归档的、KiroLex Advanced flow 的会话不能发。'
      + 'waitReply: true = 阻塞等这条会话这一轮结束并返回它的回复（timeoutSec 默认 600，上限 1800）；超时返回已有的部分并说明「仍在运行」。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '会话 id（用 list_sessions 找）' },
        text: { type: 'string', description: '要发的话（对方看不到你这边的上下文，写完整）' },
        mode: { type: 'string', enum: ['auto', 'next'], description: 'auto（默认）= 同 Enter；next = 等这一轮结束再发' },
        waitReply: { type: 'boolean', description: 'true = 等这一轮结束并返回回复' },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 1800, description: 'waitReply 最长等多少秒，默认 600，上限 1800' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
  },
];
