# 本机两个数据库落盘加密：实测（2026-12-17）

对象：`~/.kirolex/index.db`（内容搜索索引）和 `~/.kirolex/sync-<hash>.db`（备份同步状态），实现见 `src/main/encryptedDb.ts`。
index.db 整库在 worker 线程（`searchIndexWorker.ts`）里解密 / serialize + 加密 / 写盘；sync 库在主进程里每次提交同步落盘。

## 环境

| 项 | 值 |
|---|---|
| 系统 | Windows Server 2022 Datacenter（x64） |
| CPU | Intel Xeon Platinum 8488C，16 线程 |
| 内存 | 32 GB |
| 磁盘 | AWS EBS（NVMe Amazon Elastic Block Store） |
| 运行时 | Electron 44.7.0（Node 24.21.0），跑的是 `npm run build` 编译后的 `dist/main` |
| 数据 | 隔离的临时目录（不碰 `~/.kirolex`）：100 条会话 × 400 条随机文本消息，建出 **112.1 MB** 的明文 index.db（FTS5 trigram），20 000 行用量 |

复现：

```
npm run build
ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe --expose-gc scripts/db-encryption-perf.cjs [父目录] [结果.json]
```

脚本在「父目录」（不给 = 系统临时目录）下用 `mkdtemp` 建一个这次运行专属的子目录 `kirolex-db-perf-XXXXXX`，造数和清理都只在这个子目录里，
父目录和里面原有的文件不动。

## 结果（112.1 MB 的 index.db）

| 项 | 实测 | 在哪个线程 |
|---|---|---|
| **启动解密**（读文件 + AES-256-GCM 解密 + deserialize） | **224 ms** | worker |
| 首次迁移（明文 → 加密：读入、加密写临时文件、读回校验、换掉原文件、删 -wal / -shm） | 3 159 ms（只发生一次；真实应用里约 2.7 s） | worker |
| **单次落盘**：serialize + 加密 | **194 ms** | worker（同步） |
| 单次落盘：加上写盘 + fsync + rename | **390 ms** | worker（写盘异步） |
| 关闭时最后一次落盘（整段同步） | 1 168 ms（之前 30 秒内刚落过盘时只要 26 ms） | worker |
| 有改动后多久落一次盘 | 28.4 s（≤ 30 s 的防抖） | worker |
| **主线程最长阻塞**（worker 跑法，全过程：迁移 + 打开 + 追加 + 防抖落盘 + 关闭） | **29 ms** | 主线程 |
| 主线程什么都不做时的噪声底（同一个监视器空跑 5 秒） | 16 ms（最大一跳 21 ms） | 主线程 |
| sync 库（3.7 MB）每次提交落盘 | p50 18.7 ms，最大 29.1 ms | 主线程（同步） |

主线程阻塞用的是 `mainLag.ts` 的 `createLagMonitor`（产生 `[mainlag]` 日志的同一个监视器），5 ms 一跳、20 ms 门槛：
worker 跑法全过程最长的一行是 `[mainlag] blocked=34 phase=-`（= 两跳间隔，减去 5 ms 采样间隔 ≈ 29 ms 的阻塞），
其余都是 20–21 ms —— 和空跑时的噪声底一样（Windows 定时器粒度约 15.6 ms，5 ms 的定时器本身就会出现 20 ms 左右的间隔）。

### 内存增量（单独起一个新进程量，基线 52.8 MB）

| 项 | 实测 |
|---|---|
| 常驻：打开后整库在 worker 内存里 | **+142.9 MB** |
| 打开那一下的峰值（读文件 + 解密 + deserialize） | +359.6 MB |
| 一次落盘时比常驻多出来的峰值（serialize 一份 + 密文一份） | +320.1 MB |
| 首次迁移的峰值（同一进程里量，只发生一次） | +557.6 MB |

## 真实应用里的 `[mainlag]`（默认 300 ms 门槛）

沙盒 home（`USERPROFILE` 指到临时目录）里放同样的 112 MB **明文** index.db + 100 条会话，`npm run build` 后起真实应用跑 75 秒
（启动 10 秒后开索引 → worker 里迁移 → 30 秒防抖落盘 → 打开设置 → 🔒 安全）。日志里相关的行：

```
2026-12-17T15:40:40.058Z [WARN] [mainlag] blocked=540 phase=-
2026-12-17T15:40:40.072Z [INFO] [startup] +0.55s app ready
2026-12-17T15:40:50.063Z [INFO] [db-crypt] 本机库落盘加密：开
2026-12-17T15:40:50.069Z [INFO] [search-index] started mode=worker
2026-12-17T15:40:52.820Z [INFO] [search-index] index.db 已迁移成加密格式（112.3 MB）
```

索引启动（15:40:50）之后整段没有任何 `[mainlag]` 行；index.db 在 15:41:24 又落过一次盘（防抖）。唯一那条 `blocked=540`
在 `app ready` 之前（Electron 自己起进程、加载主进程代码），那时数据库代码还没跑（密钥 10 秒后才第一次取）。

## worker 不可用时

index.db 加密时整库操作不进主进程：worker 起不来 / 中途退出 → 这次停用内容搜索，设置里显示「不可用：原因」，下次启动再试
（`searchIndexClient.ts` 的 `mode = 'disabled'`；`tests/dbEncryption.test.ts` 覆盖）。没有密钥（明文）时照旧退回主进程按小片跑，
那种情况下 sqlite 直接读写文件，没有整库操作。
