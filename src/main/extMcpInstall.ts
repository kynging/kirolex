/**
 * **把 kirolex-mcp 装到 `~/.kirolex/bin/`**（index.ts 每次启动调一次 `installKirolexMcp`）。
 *
 * 写这几样（内容没变就不写；都是 tmp + rename）：
 *   · `kirolex-mcp.js` + `extMcpTools.js` —— 编译好的 stdio 服务器（dist/main/kirolexMcp.js、extMcpTools.js）；
 *   · `kirolex-mcp-tools.json` —— 工具列表（Windows 离线应答用）；
 *   · Windows：`kirolex-mcp.cmd` 启动入口（按**这一次**启动的可执行文件重写）+ `kirolex-mcp-offline.ps1`（带 BOM）；
 *   · `~/.kirolex/kirolex-mcp.json` —— 可导入的配置（Quick → Local connector → Import）。
 * 为什么 Windows 要绕一道 cmd：便携版每次启动解压到临时目录，可执行文件的路径不固定（见 extMcp.ts `extMcpConnector`）。
 *
 * 不 import electron；路径都作为参数传进来，测试用临时目录。
 */
import fs from 'node:fs';
import path from 'node:path';
import { EXT_MCP_FILES, OFFLINE_PS1, extMcpConnector, windowsLauncher, type ExtMcpConnector } from './extMcp.ts';
import { EXT_MCP_TOOLS } from './extMcpTools.ts';

export interface ExtMcpInstallInput {
  platform: string;
  execPath: string;
  binDir: string;
  configFile: string;
  comSpec?: string;
  /** 编译好的两份源码（index.ts 从 __dirname 读） */
  scriptSource: string;
  toolsSource: string;
}

function put(file: string, body: string | Buffer): void {
  try { if (Buffer.compare(fs.readFileSync(file), Buffer.from(body)) === 0) return; } catch { /* 还没有 */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, file);
}

export function extMcpConnectorFor(o: Pick<ExtMcpInstallInput, 'platform' | 'execPath' | 'binDir' | 'configFile' | 'comSpec'>): ExtMcpConnector {
  const join = o.platform === 'win32' ? path.win32.join : path.posix.join;
  return extMcpConnector({ ...o, join });
}

export function installKirolexMcpFiles(o: ExtMcpInstallInput): ExtMcpConnector {
  const connector = extMcpConnectorFor(o);
  put(path.join(o.binDir, EXT_MCP_FILES.script), o.scriptSource);
  put(path.join(o.binDir, EXT_MCP_FILES.tools), o.toolsSource);
  put(path.join(o.binDir, EXT_MCP_FILES.toolsJson), `${JSON.stringify(EXT_MCP_TOOLS, null, 1)}\n`);
  if (o.platform === 'win32') {
    put(path.join(o.binDir, EXT_MCP_FILES.launcher), windowsLauncher(o.execPath));
    put(path.join(o.binDir, EXT_MCP_FILES.offline), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(OFFLINE_PS1, 'utf8')]));
  }
  put(o.configFile, `${JSON.stringify(connector.config, null, 2)}\n`);
  return connector;
}
