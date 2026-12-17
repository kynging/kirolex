import React, { useEffect, useState } from 'react';
import { useT } from '../hooks/useLang';

type Connector = { command: string; args: string[]; env: Record<string, string>; configFile: string };

/**
 * 设置 → ⚙️ 其他功能 → **外部 MCP 客户端（kirolex-mcp）**：给 Amazon Quick 桌面版「本地连接器」粘贴的命令 + 参数 + 环境变量，
 * 以及可导入的配置文件路径（Quick 的 Import）。用 KiroLex 自带的 Electron 跑（`ELECTRON_RUN_AS_NODE=1`），不用另装 node。
 * 里面没有 token —— kirolex-mcp 自己读 ~/.kirolex/control.json。开关在上面的列表里（两个都默认关）。
 */
export function ExtMcpSettings(props: { readOn: boolean; sendOn: boolean }): React.ReactElement | null {
  const t = useT();
  const [info, setInfo] = useState<Connector | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    window.kiroApi.getExtMcpConnector?.().then(setInfo).catch(() => {});
  }, []);
  if (!info) return null;
  const quoteArg = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
  const envText = Object.entries(info.env).map(([k, v]) => `${k}=${v}`).join(' ');
  const rows: Array<{ key: string; label: string; value: string }> = [
    { key: 'command', label: t('Command'), value: info.command },
    { key: 'args', label: t('Arguments'), value: info.args.map(quoteArg).join(' ') },
    /* Windows 上为空：启动入口 kirolex-mcp.cmd 自己设 ELECTRON_RUN_AS_NODE，Quick 里这一栏不用填 */
    ...(envText ? [{ key: 'env', label: t('Environment variables'), value: envText }] : []),
    { key: 'config', label: t('Or import this config file'), value: info.configFile },
  ];
  const copy = (key: string, value: string) => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(key);
      window.setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
    }).catch(() => { /* 复制不了就算了 */ });
  };
  return (
    <div className="settings-item settings-item-wide ext-mcp-settings" data-testid="ext-mcp-settings" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 6 }}>
      <label className="settings-label">{t('External MCP clients (kirolex-mcp)')}</label>
      <span className="settings-hint">
        {t('Paste these into the fields of the same name in Quick → Customize → Connectors → Create → Local connector. It runs on the node built into KiroLex; no separate install needed, and no token goes in the config.')}
      </span>
      {rows.map((r) => (
        <div key={r.key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="settings-switch-label">{r.label}</span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <code style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere', userSelect: 'text', fontSize: 12, textAlign: 'left' }}>{r.value}</code>
            <button type="button" className="settings-btn" style={{ flexShrink: 0, whiteSpace: 'nowrap' }} onClick={() => copy(r.key, r.value)}>
              {copied === r.key ? t('Copied') : t('Copy')}
            </button>
          </div>
        </div>
      ))}
      <span className="settings-hint">
        {!props.readOn
          ? t('Both switches above are off: Quick can connect, but every tool answers that access is turned off.')
          : props.sendOn
            ? t('Quick can read, search and send messages; its messages are marked "📨 From Quick (external MCP)". Archived and KiroLex Advanced flow chats are read-only.')
            : t('Quick can read and search chats, but not send messages.')}
      </span>
    </div>
  );
}
