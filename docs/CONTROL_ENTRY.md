# 控制入口（本机 HTTP，带 token）

KiroLex 启动时在 `127.0.0.1` 的一个随机端口上开一个很小的 HTTP 入口（`src/main/controlServer.ts`），
给**本机**的工具用：agent-board 的「拉取并重启」、你本机的 Claude Code、脚本。

- 只听 `127.0.0.1`，不对外。
- 端口和 token 写在 `~/.kirolex/control.json`（`{port, token, pid}`，权限 0600），每次启动换新的，退出时删掉。
- 除了 `/ping`，每个请求都要带 `Authorization: Bearer <token>`，不对就 `401`。
- **不开 CDP 调试端口。** 标准版只有 `--dev` 才开 9222；CDP 端口等于任意代码执行，控制入口就是为了不用它。
- token 不进日志、不进任何响应。

## 路由

| 路由 | 要 token | 说明 |
|---|---|---|
| `GET /ping` | 否 | `{ok, pid, busy}`（等待退出 / 刷新时多 `pendingQuit` / `pendingReload`） |
| `POST /quit[?force=1]` | 是 | 走托盘「Quit」那条路退出；有会话在跑就等它们跑完 |
| `POST /reload[?force=1]` | 是 | 只重新加载窗口；规则同上 |
| `POST /quit/cancel` | 是 | 取消等待 |
| `GET /sessions[?q=…]` | 是 + 开关 | 会话列表 |
| `GET /sessions/:id/tail?n=10` | 是 + 开关 | 最近 n 条消息 |
| `GET /sessions/:id/status` | 是 + 开关 | 这条会话忙不忙 |
| `POST /sessions/:id/send` | 是 + 开关 | 往这条会话发一条消息 |
| `POST /sessions/:id/new-backend` | 是 + 开关 | 给这条会话换新的后端会话（会话卡住时用） |
| `POST /sessions/:id/answer` | 是 + 开关 | 回答模型的提问（提问卡片） |

### 读会话 / 发消息：先在设置里打开

`/sessions…` 这几条默认**关着**：设置 → 🧪 开关 → 安全 →「允许本机工具通过控制入口读取和发送消息」。
关着时一律 `403 {"error":"disabled"}`；`/ping` `/quit` `/reload` 不受影响。开关存在 `~/.kirolex/config.json`
的 `features.controlSessionAccess`，改完立即生效。

只有「读」「发消息」和「换新的后端会话」——没有执行命令、改设置、切模型、删会话的路由，也不开放任意斜杠命令。KiroLex Advanced 的会话（flow / skill）
不出现在列表里，按 id 访问也是 `404`。

**`GET /sessions`** → `[{id, title, projectId, busy, remote, archived, updatedAt}]`

- `remote`：远程会话是那台机器的显示名，本机会话是 `null`；
- `busy`：这条会话正在跑一轮（或定时任务 / 侧栏改写）；
- `?q=` 按标题子串过滤（不分大小写）；不含任何消息内容。

**`GET /sessions/:id/tail?n=10`** → `[{id, role, ts, text}]`

- `n` 默认 10，最多 50；
- `role` 是 `user`（你发的）、`assistant`，或 `kirolex`（KiroLex 自己插进对话的提示，例如换了模型 —— 不是你发的）；
- `text` 截到 8000 字；
- 工具调用只给一行标题（`[tool] 标题`），**不给工具输出原文**（读到的文件、命令输出都不出去）；
- 附件引用这类给模型看的隐藏块（`<hidden>…</hidden>`）不给；
- 模型向你的提问（界面上的提问卡片）是 `role: "question"`：`text` 第一行是 `[question <状态>] 问题`，
  后面每题一行 `- 标题 [字段key] (single|multi|text|boolean|number|integer[, required]): 选项值 (标题) / …`，
  这一题带「其他 / 自由填写」框的再跟一行 `  + free text [字段key]`；答过的再加 `→ 标题 = 答案`。
  状态 `pending` = 还在等你回答（这种的排在最后，它还没落盘），其余：`answered` / `declined`（跳过）/ `cancelled`（这一轮被停止）/
  `timeout`（30 分钟没人回答，按取消）/ `withdrawn`（模型自己撤回）。

**`GET /sessions/:id/status`** → `{busy, turnStartedAt, queued, lastMessageAt}`

- `turnStartedAt`：正在跑的这一轮从什么时候开始（毫秒时间戳；没在跑是 `null`）；
- `queued`：排队卡片有几张。

**`POST /sessions/:id/send`**，body `{"text": "…", "mode": "auto" | "next"}`（`mode` 可省，默认 `auto`）

走的是和你在输入框按 **Enter 完全相同**的路由（界面里的 `steerRoute.enterRoute`）：

- 会话空闲 → 直接发；
- 这一轮正在跑 → 「追加指令」进这一轮；追加失败按现有规则在这一轮下面标红，等你选「作为下一条发送 / 放回输入框」；
- 正在重建历史 → 「重建历史中，结束后发送」；
- `mode: "next"` → 等于 ⌘/Ctrl+Enter：进排队卡片，这一轮结束后作为下一条发。

回 `200 {"accepted": true, "messageId": "…", "routed": "sent" | "steer" | "queued"}`；追加失败、标红等你选时多一个
`"steerFailed": "<原因>"`。`routed: "queued"` 时 `messageId` 是排队卡片的 id。

| 情况 | 返回 |
|---|---|
| 会话不存在 / KiroLex Advanced 的会话 | `404 {"error":"not-found"}` |
| 文字为空 | `400 {"error":"empty-text"}` |
| 超过 20000 字 | `400 {"error":"too-long"}` |
| 以 `/` 开头（`/clear` `/stop` 这类界面命令） | `400 {"error":"slash-command"}` |
| `mode` 不是 `auto` / `next` | `400 {"error":"bad-mode"}` |
| 会话已归档 | `409 {"error":"archived"}` |
| 会话正被循环占着 | `409 {"error":"loop-running"}` |
| 窗口没开 / 正在刷新 / 界面还没就绪 | `503 {"error":"ui-not-ready"}` |
| 界面 15 秒没回话 | `504 {"error":"ui-timeout"}`（不确定是否已发，先 `tail` 看一眼再决定要不要重发） |

`send` 一定先交给界面处理，主进程不会绕过界面直接发。

**看得见**：这样发的消息，气泡上有一个「经控制入口发送」（Sent via control entry）的小标签；对话记录
（`~/.kirolex/sessions/<id>/transcript.jsonl`）里那条带 `"via": "control"`，消息 id 里带 `_ctl_`。
主进程日志（`~/.kirolex/logs/main-*.log`，`[control]`）每次记一行：路由、会话 id、字数、走了哪条路——不记正文、不记 token。

**`POST /sessions/:id/new-backend`**（不要 body）→ `200 {"ok": true, "backendSessionId": "…"}`

给这条会话换一个新的后端会话（kiro-cli 那边的会话），和 KiroLex 自己处理 EmptyResponse / 连续拒绝 / 反复把工具调用写成文字时
**同一套**：会话 id 和对话记录不变，上下文跟着下一条消息带过去（历史里写成文字的工具调用已折叠成一句）；正在跑的后台任务
（bg_run / watch / 定时任务）不受影响，结果照常回到这条会话。会话没连着会先连上。会话里会留一句「🔀 经控制入口换了后端会话」。
用在本机工具发现会话卡住的时候（例如它一直把工具调用写成文字）——不用叫你去点。

| 情况 | 返回 |
|---|---|
| 会话不存在 / KiroLex Advanced 的会话 | `404 {"error":"not-found"}` |
| 会话已归档 | `409 {"error":"archived"}` |
| 这一轮正在跑 / 正在重建历史 / 正在换模型 | `409 {"error":"busy"}`（等 `status` 不忙了再试） |
| 连不上执行器 | `502 {"error":"not-connected"}` |
| 换的时候出错 | `502 {"error":"swap-failed"}` |

**`POST /sessions/:id/answer`** `{"questionId"?: "q_…", "action"?: "accept"|"decline", "answers"?: {"字段": 值}}` → `200 {"ok": true, "questionId": "q_…", "status": "answered"}`

回答 `tail` 里那条 `[question pending]`。`questionId` 就是那条的 `id`（这条会话只挂着一张时可以不给）；`action` 默认 `accept`，
`decline` = 界面上的「跳过」。`answers` 的键是字段 key（不是标题）：单选给选项的值、多选给数组、数字给数字。校验和界面提交是同一套。
字段 key 就是 `tail` 里方括号中的那个。

| 情况 | 返回 |
|---|---|
| 没有挂着的提问 / `questionId` 不对 | `404 {"error":"no-question"}` |
| 挂着好几张又没给 `questionId` | `409 {"error":"ambiguous"}` |
| 必填没填 / 值不合要求 | `400 {"error":"invalid", "missing": [...], "invalid": [...]}` |
| 请求体不对 | `400 {"error":"bad-json" | "bad-action" | "bad-answers" | "bad-question-id"}` |

## 例子

bash（macOS / Linux / Git Bash）：

```bash
CTL="require(require('os').homedir() + '/.kirolex/control.json')"
PORT=$(node -p "$CTL.port")
TOKEN=$(node -p "$CTL.token")
SID=s_1786935225555_abcdef   # 从 /sessions 里挑一条
BASE="http://127.0.0.1:$PORT"

# 列出标题里带 "CDE" 的会话
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/sessions?q=CDE"

# 看最近 5 条
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/sessions/$SID/tail?n=5"

# 忙不忙
curl -s -H "Authorization: Bearer $TOKEN" "$BASE/sessions/$SID/status"

# 发一句话（忙时自动追加进这一轮）
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"继续"}' "$BASE/sessions/$SID/send"

# 等这一轮结束后作为下一条发
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"text":"跑完之后把结果总结一下","mode":"next"}' "$BASE/sessions/$SID/send"

# 会话卡住了：换新的后端会话（再发一句「继续」它就在新的后端会话上接着干）
curl -s -X POST -H "Authorization: Bearer $TOKEN" "$BASE/sessions/$SID/new-backend"
```

PowerShell：

```powershell
$ctl = Get-Content "$HOME\.kirolex\control.json" | ConvertFrom-Json
$h = @{ Authorization = "Bearer $($ctl.token)" }
$base = "http://127.0.0.1:$($ctl.port)"
Invoke-RestMethod -Headers $h "$base/sessions?q=CDE"
Invoke-RestMethod -Method Post -Headers $h -ContentType 'application/json' `
  -Body (@{ text = '继续' } | ConvertTo-Json) "$base/sessions/$sid/send"
```

不要把 token 写进脚本或命令历史里——每次从 `control.json` 现读（它每次启动都会变）。

## 会话之间互相调用（不经这个 HTTP 入口）

一条会话要把事情转交给另一条会话、或问它要它掌握的事实，**不用**这里的 HTTP 路由（不要 token、不受 `controlSessionAccess` 开关影响）：
会话自己的 kirolex-local 工具里有 `sessions_list` / `session_read` / `session_send`（本地会话、远程会话都有，实现在 `src/main/sessionCalls.ts`）。

- `session_send {id, text, mode?, waitReply?, timeoutSec?}`：路由和在对方输入框按 Enter 一样；对方会话里显示「📨 来自会话「<标题>」」并能点回发起会话，
  发起方会话里留一行「📤 已发给会话…」。`waitReply: true` 不阻塞这一轮，对方这一轮结束后把回复作为新消息唤醒发起方；超时（默认 30 分钟、上限 2 小时）也唤醒并说明。
  - 对方这一轮被断线 / 执行器退出打断：不算回复完，先给发起方发一条「中断了，已产出的部分：…」，接着等到原期限；对方之后重跑或接着处理完了，再把回复发回去。对方断线期间不算「空着」。
  - 发起方此刻没连着（断网、ssh 断开、AWS 凭证拿不到……）：回复不丢，留在唤醒队列里等它连上（有连上的事件立刻发，另按 15s → 30s → … 最多 5 分钟一次重试），
    期间发起方会话里显示一行「📨 会话「X」的回复已到，等这条会话连上后发给模型」；24 小时还连不上才放弃并留一行提示。后台命令 / 监视 / 定时任务的唤醒同样等连上。
    会话间的这类待发唤醒落在 `~/.kirolex/wake-pending.json`，每条会话最近一轮是「做完了」还是「被打断」落在 `~/.kirolex/turn-outcomes.json`，重启后接着等；已知被打断的等待只在对方确实做完一轮后才算回复，光空着不算。
- 限制：不能发给自己；来回转发最多 3 层；同一对会话 1 分钟最多 10 次；已删除 / 已归档的不能发；斜杠命令照旧拒绝。
- 设置 → 开关 → 安全 →「允许会话之间互相调用」，默认开；关掉时三个工具都回一句清楚的错误。

## 外部 MCP 客户端（Amazon Quick 等）：kirolex-mcp

Amazon Quick 桌面版的「本地连接器」= 本机 stdio MCP 服务器。KiroLex 自带一个：`kirolex-mcp`（源码 `src/main/kirolexMcp.ts`，
每次启动拷到 `~/.kirolex/bin/kirolex-mcp.js`，并写一份可导入的配置 `~/.kirolex/kirolex-mcp.json`）。
用 KiroLex 自带的可执行文件当 node 跑（环境变量 `ELECTRON_RUN_AS_NODE=1`），不用另装 node。设置 → ⚙️ 其他功能 里有可复制的
命令 / 参数 / 环境变量：在 Quick → Customize → Connectors → Create → Local connector 里粘贴（或 Import 那份配置文件）。
**Windows**（发布的是便携版，每次启动解压到临时目录、退出后删掉）：Quick 里填的是系统的 `cmd.exe /d /c ~/.kirolex/bin/kirolex-mcp.cmd`，
这个启动入口由 KiroLex 每次启动按当时的可执行文件重写；可执行文件不在了（KiroLex 没在运行）就用系统自带的 PowerShell 跑
`kirolex-mcp-offline.ps1`，工具列表照常、每次调用回「KiroLex 未运行」。所以 Quick 里的配置填一次，重启 / 更新都不用改（extMcp.ts、extMcpInstall.ts）。

- 工具：`list_sessions {query?}`、`read_session {id, n?, around?}`、`search_sessions {query, sessionId?, since?, limit?}`、
  `send_to_session {id, text, mode?, waitReply?, timeoutSec?}`（waitReply 阻塞等这一轮结束，默认 600 s、上限 1800 s，超时返回已有部分（含还在流式生成、没落盘的那段）+「仍在运行」）。
- 开关（都默认关）：「允许外部 MCP 客户端读取会话」（`features.extMcpRead`）、「允许外部 MCP 客户端发消息」（`features.extMcpSend`，依赖前者）。
  和 `controlSessionAccess` 互不相干。关着时工具回错误、说怎么打开。
- token：kirolex-mcp 每次调用自己读 `control.json`（连到的是当前 pid 那个 KiroLex —— 标准版 / advanced 谁在跑就是谁，`list_sessions` 结果带 `app`），
  不出现在命令参数、Quick 配置、输出、日志里。KiroLex 没在运行 → 「KiroLex 未运行」。
- 走的是这里新加的 `/ext-mcp/…` 路由（要 token，见 `controlServer.ts` 的 `handleExtMcp`）：`GET /ext-mcp/sessions?q=`、
  `GET /ext-mcp/sessions/:id/read?n=&around=`、`GET /ext-mcp/search?query=&sessionId=&since=&limit=`、`POST /ext-mcp/sessions/:id/send`。
- 发出去的消息第一行是和会话之间调用同一种来源标记：`📨 来自 Quick（外部 MCP） ⟨session:ext-mcp · depth:0 · call:…⟩`，界面显示成 📨 标签（没有「打开那条会话」）。
  斜杠命令拒绝、单条 ≤ 20000 字；已归档、KiroLex Advanced flow 的会话只能读不能发。
- 日志每次调用一行 `[ext-mcp] tool=… session=… -> …`，不记正文。
