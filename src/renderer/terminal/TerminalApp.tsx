import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { LangProvider, useT } from '../hooks/useLang';
import { normalizeLang, type Lang } from '../i18n';
import { ConfirmDialog, type ConfirmRequest } from '../components/ConfirmDialog';
import { terminalKeyAction } from '../terminalKeys';

/**
 * 远程 Linux 会话的独立终端窗口（输入框旁 `>_` 打开的那个）。
 *
 * 本机只是一条 `ssh -tt`（主进程 `remoteTerminal.ts`），这里是 xterm.js：按键经 `kiroTerminal.input` 原样发过去，
 * 输出原样写进 xterm。断开时不关窗口，显示「连接已断开」+「重新连接」。右上角 ⋯ 里是「终端工具」（`terminalTools.ts`）。
 */

type ConnState = { state: 'connecting' | 'connected' | 'closed'; code?: number | null; error?: string };
interface TermInfo { sessionId: string; machine: string; title: string; lang: string; platform: string; state: ConnState }
interface TerminalTool { id: string; name: string; checkCommand: string; installCommand: string; hint: string }
type ToolStatus = 'installed' | 'missing' | 'unknown';

interface KiroTerminalApi {
  init(): Promise<TermInfo | null>;
  start(size: { cols: number; rows: number }): Promise<{ ok: boolean }>;
  input(data: string, binary?: boolean): void;
  resize(size: { cols: number; rows: number }): void;
  onData(cb: (data: Uint8Array) => void): () => void;
  onState(cb: (s: ConnState) => void): () => void;
  clipboardRead(): Promise<string>;
  clipboardWrite(text: string): Promise<void>;
  toolsList(): Promise<TerminalTool[]>;
  toolsSave(tools: TerminalTool[]): Promise<{ ok: boolean; tools?: TerminalTool[]; error?: string }>;
  toolsCheck(): Promise<{ ok: boolean; statuses: Record<string, ToolStatus>; error?: string }>;
  installRequest(toolId: string): Promise<{ token: string; command: string; name: string } | null>;
  installConfirm(token: string): Promise<{ ok: boolean }>;
  installCancel(token: string): Promise<void>;
}

declare global {
  interface Window { kiroTerminal?: KiroTerminalApi }
}

const api = (): KiroTerminalApi => window.kiroTerminal!;

const EMPTY_DRAFT: TerminalTool = { id: '', name: '', checkCommand: '', installCommand: '', hint: '' };

export const TerminalApp: React.FC = () => {
  const [info, setInfo] = useState<TermInfo | null>(null);
  useEffect(() => { void api().init().then(setInfo); }, []);
  const lang: Lang = normalizeLang(info?.lang);
  return (
    <LangProvider lang={lang}>
      {info ? <TerminalView info={info} /> : <div className="kx-term-loading" />}
    </LangProvider>
  );
};

const TerminalView: React.FC<{ info: TermInfo }> = ({ info }) => {
  const t = useT();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const [conn, setConn] = useState<ConnState>(info.state?.state === 'connected' ? info.state : { state: 'connecting' });
  const [menuOpen, setMenuOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [tools, setTools] = useState<TerminalTool[]>([]);
  const [statuses, setStatuses] = useState<Record<string, ToolStatus>>({});
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [draft, setDraft] = useState<TerminalTool | null>(null);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(null);
  const [notice, setNotice] = useState('');
  const pendingTicket = useRef<string | null>(null);
  const tRef = useRef(t);
  tRef.current = t;

  const startConnection = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    setConn({ state: 'connecting' });
    void api().start({ cols: term.cols, rows: term.rows });
  }, []);

  /* xterm：建一次，按键原样交给主进程；输出原样写进来 */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      fontFamily: "'Cascadia Mono', Consolas, 'SF Mono', Menlo, 'DejaVu Sans Mono', 'Microsoft YaHei UI', monospace",
      scrollback: 5000,
      theme: { background: '#1a1a1a', foreground: '#e8e8e8', cursor: '#e8e8e8', selectionBackground: 'rgba(124, 111, 224, 0.45)' },
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try { fit.fit(); } catch { /* 还没布局好 */ }
    term.attachCustomKeyEventHandler((e) => {
      const action = terminalKeyAction(e, info.platform);
      if (action === 'pass') return true;
      if (action === 'native') return false;
      if (e.type === 'keydown') {
        e.preventDefault();
        if (action === 'copy') { const sel = term.getSelection(); if (sel) void api().clipboardWrite(sel); }
        else void api().clipboardRead().then((text) => { if (text) term.paste(text); });
      }
      return false;
    });
    const subs = [
      term.onData((d) => api().input(d)),
      term.onBinary((d) => api().input(d, true)),
      term.onResize(({ cols, rows }) => api().resize({ cols, rows })),
    ];
    const offData = api().onData((data) => term.write(data));
    const offState = api().onState((s) => {
      setConn(s);
      if (s.state === 'closed') term.write(`\r\n\x1b[33m${tRef.current('Connection closed')}\x1b[0m\r\n`);
    });
    const ro = new ResizeObserver(() => { try { fit.fit(); } catch { /* 窗口最小化时没有尺寸 */ } });
    ro.observe(host);
    term.focus();
    if (info.state?.state !== 'connected') void api().start({ cols: term.cols, rows: term.rows });
    return () => {
      ro.disconnect();
      offData();
      offState();
      subs.forEach((s) => s.dispose());
      term.dispose();
      termRef.current = null;
    };
  }, [info]);

  /* 终端工具：打开窗口时读一次配置，对每项在远端静默跑一次检查 */
  const runChecks = useCallback(async (list: TerminalTool[]) => {
    if (!list.some((x) => x.checkCommand)) { setStatuses({}); return; }
    setChecking(true);
    setCheckError('');
    try {
      const r = await api().toolsCheck();
      setStatuses(r.statuses || {});
      if (!r.ok) setCheckError(r.error || '');
    } finally { setChecking(false); }
  }, []);
  useEffect(() => {
    void api().toolsList().then((list) => { setTools(list); void runChecks(list); });
  }, [runChecks]);

  const focusTerm = () => requestAnimationFrame(() => termRef.current?.focus());

  const saveTools = useCallback(async (next: TerminalTool[]) => {
    const r = await api().toolsSave(next);
    if (!r.ok) { setNotice(t('Could not save: {error}', { error: r.error || '' })); return false; }
    const saved = r.tools || [];
    setTools(saved);
    void runChecks(saved);
    return true;
  }, [runChecks, t]);

  /* 安装：先拿安装命令全文弹确认框，确认了才让主进程写进这个终端 */
  const startInstall = useCallback(async (tool: TerminalTool) => {
    const ticket = await api().installRequest(tool.id);
    if (!ticket) { setNotice(t('This tool is no longer in the list.')); return; }
    pendingTicket.current = ticket.token;
    setConfirm({
      title: t('Install {name}?', { name: ticket.name }),
      message: t('This types the install command below into this terminal and runs it on {machine}. You will see its output in the terminal.', { machine: info.machine }),
      detail: ticket.command,
      detailSections: [{ label: t('Install command'), text: ticket.command, code: true }],
      confirmLabel: t('Install'),
      onConfirm: () => {
        pendingTicket.current = null;
        void api().installConfirm(ticket.token).then((r) => {
          if (!r.ok) setNotice(t('Not connected: reconnect first, then install again.'));
        });
        setToolsOpen(false);
        focusTerm();
      },
    });
  }, [info.machine, t]);

  const closeConfirm = useCallback(() => {
    setConfirm(null);
    /* ConfirmDialog 确认时也是先 onClose 再 onConfirm（同一拍）：等这一拍过去，票还没被 onConfirm 取走才算取消 */
    const token = pendingTicket.current;
    if (token) setTimeout(() => {
      if (pendingTicket.current !== token) return;
      pendingTicket.current = null;
      void api().installCancel(token);
    }, 0);
  }, []);

  const removeTool = (tool: TerminalTool) => setConfirm({
    title: t('Remove {name}?', { name: tool.name }),
    message: t('This only removes it from this list. Nothing is uninstalled on the machine.'),
    confirmLabel: t('Remove'),
    destructive: true,
    onConfirm: () => { void saveTools(tools.filter((x) => x.id !== tool.id)); },
  });

  const submitDraft = async () => {
    if (!draft) return;
    if (!draft.name.trim() || !draft.installCommand.trim()) { setNotice(t('Name and install command are required.')); return; }
    const next = draft.id ? tools.map((x) => (x.id === draft.id ? draft : x)) : [...tools, draft];
    if (await saveTools(next)) { setDraft(null); setNotice(''); }
  };

  const statusLabel = (tool: TerminalTool): string => {
    if (!tool.checkCommand) return t('Not checked');
    if (checking && !statuses[tool.id]) return t('Checking…');
    const s = statuses[tool.id];
    return s === 'installed' ? t('Installed') : s === 'missing' ? t('Not installed yet') : checking ? t('Checking…') : t('Unknown');
  };

  const connLabel = conn.state === 'connected' ? t('Connected') : conn.state === 'connecting' ? t('Connecting…') : t('Connection closed');

  return (
    <div className="kx-term">
      <div className="kx-term-bar">
        <span className={`kx-term-dot ${conn.state}`} />
        <span className="kx-term-machine" title={info.title}>{info.machine}</span>
        <span className="kx-term-conn">{connLabel}</span>
        <span className="kx-term-spacer" />
        <button
          className="kx-term-more"
          title={t('More')}
          aria-label={t('More')}
          onClick={() => { setMenuOpen((v) => !v); }}
        >⋯</button>
        {menuOpen && (
          <>
            <div className="kx-term-menu-backdrop" onClick={() => { setMenuOpen(false); focusTerm(); }} />
            <div className="kx-term-menu" role="menu">
              <button role="menuitem" onClick={() => { setMenuOpen(false); setToolsOpen(true); }}>{t('Terminal tools…')}</button>
              <button role="menuitem" disabled={conn.state !== 'closed'} onClick={() => { setMenuOpen(false); startConnection(); focusTerm(); }}>{t('Reconnect')}</button>
            </div>
          </>
        )}
      </div>
      <div className="kx-term-host" ref={hostRef} onClick={() => termRef.current?.focus()} />
      {conn.state === 'closed' && (
        <div className="kx-term-closed">
          <span>{conn.error ? t('Connection closed: {error}', { error: conn.error }) : t('Connection closed')}</span>
          <button className="kx-term-btn allow" onClick={() => { startConnection(); focusTerm(); }}>{t('Reconnect')}</button>
        </div>
      )}
      {toolsOpen && (
        <>
          <div className="kx-term-menu-backdrop" onClick={() => { setToolsOpen(false); setDraft(null); focusTerm(); }} />
          <div className="kx-term-tools" role="dialog" aria-label={t('Terminal tools')}>
            <div className="kx-term-tools-head">
              <strong>{t('Terminal tools')}</strong>
              <span className="kx-term-spacer" />
              <button className="kx-term-link" disabled={checking || !tools.length} onClick={() => void runChecks(tools)}>{checking ? t('Checking…') : t('Check again')}</button>
              <button className="kx-term-link" onClick={() => setDraft({ ...EMPTY_DRAFT })}>{t('+ Add')}</button>
              <button className="kx-term-x" aria-label={t('Close')} onClick={() => { setToolsOpen(false); setDraft(null); focusTerm(); }}>✕</button>
            </div>
            <div className="kx-term-tools-note">{t('Each tool: a check command (exit code 0 = installed), an install command and a hint. Stored only on this computer.')}</div>
            {checkError && <div className="kx-term-tools-error">{t('Could not run the checks: {error}', { error: checkError })}</div>}
            {notice && <div className="kx-term-tools-error">{notice}</div>}
            {!tools.length && !draft && <div className="kx-term-tools-empty">{t('No tools yet. Add one with + Add.')}</div>}
            <ul className="kx-term-tools-list">
              {tools.map((tool) => (
                <li key={tool.id} className="kx-term-tool">
                  <div className="kx-term-tool-main">
                    <span className="kx-term-tool-name">{tool.name}</span>
                    <span className={`kx-term-tool-status ${statuses[tool.id] || 'unknown'}`}>{statusLabel(tool)}</span>
                    {statuses[tool.id] !== 'installed' && <span className="kx-term-tool-sep">·</span>}
                    {statuses[tool.id] !== 'installed' && (
                      <button className="kx-term-link" onClick={() => void startInstall(tool)}>{t('Install')}</button>
                    )}
                    <span className="kx-term-spacer" />
                    <button className="kx-term-link muted" onClick={() => setDraft({ ...tool })}>{t('Edit')}</button>
                    <button className="kx-term-link muted" onClick={() => removeTool(tool)}>{t('Remove')}</button>
                  </div>
                  {tool.hint && <div className="kx-term-tool-hint">{tool.hint}</div>}
                </li>
              ))}
            </ul>
            {draft && (
              <div className="kx-term-tool-form">
                <label>{t('Name')}<input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} autoFocus /></label>
                <label>{t('Check command')}<input className="mono" value={draft.checkCommand} placeholder="command -v mytool" onChange={(e) => setDraft({ ...draft, checkCommand: e.target.value })} /></label>
                <label>{t('Install command')}<textarea className="mono" rows={3} value={draft.installCommand} onChange={(e) => setDraft({ ...draft, installCommand: e.target.value })} /></label>
                <label>{t('Hint')}<input value={draft.hint} onChange={(e) => setDraft({ ...draft, hint: e.target.value })} /></label>
                <div className="actions">
                  <button className="kx-term-btn deny" onClick={() => { setDraft(null); setNotice(''); }}>{t('Cancel')}</button>
                  <button className="kx-term-btn allow" onClick={() => void submitDraft()}>{t('Save')}</button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
      <ConfirmDialog request={confirm} onClose={closeConfirm} />
    </div>
  );
};
