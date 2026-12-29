import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../hooks/useLang';
import { ConfirmDialog, type ConfirmRequest } from './ConfirmDialog';
import { IconTerminal } from './Icons';
import { createTerminalHeight } from '../terminalPanel.ts';
import {
  attachTerminal, detachTerminal, fitTerminal, focusTerminal, collapseTerminal, closeTerminalSession, reconnectTerminal,
  terminalPanels, terminalText, termApi,
} from '../terminalRegistry.ts';

/**
 * 远程 Linux 会话聊天区最下方（输入框下面）的终端面板，整格宽。
 *
 * 顶部一条细标题栏：「终端 — <机器名>」+ 连接状态；右边 ⋯（终端工具）、「重新连接」（断线时）、▾ 收起、✕ 关闭。
 * 顶边可拖动调高度（按会话记住，存本机）。xterm 本身在 `terminalRegistry.ts`，面板卸载（切会话 / 收起）时它不销毁。
 */

interface TerminalTool { id: string; name: string; checkCommand: string; installCommand: string; hint: string }
type ToolStatus = 'installed' | 'missing' | 'unknown';
const EMPTY_DRAFT: TerminalTool = { id: '', name: '', checkCommand: '', installCommand: '', hint: '' };

/* 检查结果按会话记着：每条终端打开时检查一次，切回来不重跑（「重新检查」才重跑） */
const checkedFor = new Map<string, Record<string, ToolStatus>>();

export const TerminalPanel: React.FC<{ sessionId: string; host: string }> = ({ sessionId, host }) => {
  const t = useT();
  terminalText.closed = t('Connection closed');
  const states = useSyncExternalStore(terminalPanels.subscribe, terminalPanels.snapshot);
  const st = states.get(sessionId);
  const visible = !!st?.open && !!st?.visible;
  const conn = st?.conn || { state: 'connecting' as const };
  const machine = st?.machine || host;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const [height, setHeight] = useState<number | null>(null);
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

  /* 这个面板的高度：拖动中的值 / 记下的值 / 默认 35%，每次按现在的空间夹（terminalPanel.ts） */
  const heightModel = useMemo(() => createTerminalHeight(
    () => terminalPanels.height(sessionId),
    (px) => terminalPanels.setHeight(sessionId, px),
  ), [sessionId]);

  /* 消息区 + 终端一共占多高（输入框那一块不跟着变）：上下限都按它算 */
  const spaceNow = useCallback((): { space: number; pane: number } => {
    const pane = panelRef.current?.closest('.chat-main') as HTMLElement | null;
    const msgs = pane?.querySelector('.chat-messages') as HTMLElement | null;
    const own = panelRef.current?.offsetHeight || 0;
    return { space: (msgs?.offsetHeight || 0) + own, pane: pane?.clientHeight || 0 };
  }, []);

  /* 高度：记过的用记的，没记过 = 聊天窗格高度的 35%；窗格变大变小时按上下限重新夹（不改记下的值） */
  const relayout = useCallback(() => {
    const { space, pane } = spaceNow();
    if (!pane) return;
    /* 拖动中按拖到的高度夹（不是记下的旧值），不然消息区变大小触发的这次重算会把面板拉回去 */
    setHeight(heightModel.current(space, pane));
  }, [heightModel, spaceNow]);

  useLayoutEffect(() => {
    if (!visible) return;
    relayout();
    const pane = panelRef.current?.closest('.chat-main') as HTMLElement | null;
    if (!pane) return;
    const ro = new ResizeObserver(() => relayout());
    ro.observe(pane);
    /*
      光看整格不够：拉高输入框（或排队卡片、提示条变多）时整格大小不变，但留给消息区和终端的地方变少了 ——
      终端不跟着让，消息区（min-height: 0）就被挤到 160px 以下。所以消息区和输入区也看着，任何一个变了都重新夹一次。
      只是终端自己变高变矮时，「消息区 + 终端」的总高度不变，夹出来还是同一个值，不会来回触发。
    */
    for (const el of pane.querySelectorAll(':scope > .chat-messages, :scope > .chat-input-area')) ro.observe(el);
    return () => ro.disconnect();
  }, [visible, relayout]);

  /* xterm 挂上 / 摘下（切会话、收起都只是摘下，内容和连接都在）。等面板高度定下来再挂：
     第一次挂上就按最终的行列连 ssh，不先按一个临时大小连、紧接着再多发一次改大小 */
  const sized = height !== null;
  useLayoutEffect(() => {
    const el = screenRef.current;
    if (!visible || !el || !sized) return;
    attachTerminal(sessionId, el);
    const ro = new ResizeObserver(() => fitTerminal(sessionId));
    ro.observe(el);
    return () => { ro.disconnect(); detachTerminal(sessionId); };
  }, [sessionId, visible, sized]);

  /* 拖动顶边调高度 */
  const onDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startY = e.clientY;
    const startH = panelRef.current?.offsetHeight || height || 0;
    const { space } = spaceNow();
    const move = (ev: PointerEvent) => {
      setHeight(heightModel.drag(startH + (startY - ev.clientY), space));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('kx-term-dragging');
      heightModel.dragEnd();
    };
    document.body.classList.add('kx-term-dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const runChecks = useCallback(async (list: TerminalTool[]) => {
    if (!list.some((x) => x.checkCommand)) { setStatuses({}); return; }
    setChecking(true);
    setCheckError('');
    try {
      const r = await termApi()?.termToolsCheck(sessionId);
      const s = r?.statuses || {};
      checkedFor.set(sessionId, s);
      setStatuses(s);
      if (r && !r.ok) setCheckError(r.error || '');
    } finally { setChecking(false); }
  }, [sessionId]);

  /* 终端工具：这条终端第一次显示时读配置、在远端静默检查一遍 */
  useEffect(() => {
    if (!visible) return;
    void termApi()?.termToolsList().then((list) => {
      setTools(list || []);
      const known = checkedFor.get(sessionId);
      if (known) setStatuses(known); else void runChecks(list || []);
    });
  }, [sessionId, visible, runChecks]);

  /* ✕ 关闭之后再开 = 新的一条，检查重新跑 */
  useEffect(() => { if (!st?.open) checkedFor.delete(sessionId); }, [st?.open, sessionId]);

  const focusTerm = () => requestAnimationFrame(() => focusTerminal(sessionId));

  const saveTools = useCallback(async (next: TerminalTool[]) => {
    const r = await termApi()?.termToolsSave(next);
    if (!r?.ok) { setNotice(t('Could not save: {error}', { error: r?.error || '' })); return false; }
    const saved = r.tools || [];
    setTools(saved);
    void runChecks(saved);
    return true;
  }, [runChecks, t]);

  /* 安装：先拿安装命令全文弹确认框，确认了才让主进程写进这个终端 */
  const startInstall = useCallback(async (tool: TerminalTool) => {
    const ticket = await termApi()?.termInstallRequest(sessionId, tool.id);
    if (!ticket) { setNotice(t('This tool is no longer in the list.')); return; }
    pendingTicket.current = ticket.token;
    setConfirm({
      title: t('Install {name}?', { name: ticket.name }),
      message: t('This types the install command below into this terminal and runs it on {machine}. You will see its output in the terminal.', { machine }),
      detail: ticket.command,
      detailSections: [{ label: t('Install command'), text: ticket.command, code: true }],
      confirmLabel: t('Install'),
      onConfirm: () => {
        pendingTicket.current = null;
        void termApi()?.termInstallConfirm(sessionId, ticket.token).then((r) => {
          if (!r?.ok) setNotice(t('Not connected: reconnect first, then install again.'));
        });
        setToolsOpen(false);
        focusTerm();
      },
    });
  }, [machine, sessionId, t]);

  const closeConfirm = useCallback(() => {
    setConfirm(null);
    /* ConfirmDialog 确认时也是先 onClose 再 onConfirm（同一拍）：等这一拍过去，票还没被 onConfirm 取走才算取消 */
    const token = pendingTicket.current;
    if (token) setTimeout(() => {
      if (pendingTicket.current !== token) return;
      pendingTicket.current = null;
      void termApi()?.termInstallCancel(sessionId, token);
    }, 0);
  }, [sessionId]);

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

  if (!visible) return null;
  const connLabel = conn.state === 'connected' ? t('Connected') : conn.state === 'connecting' ? t('Connecting…') : t('Connection closed');
  const closeTools = () => { setToolsOpen(false); setDraft(null); focusTerm(); };

  return (
    <div className="kx-term-panel" ref={panelRef} style={height ? { height } : undefined}>
      <div
        className="kx-term-resize"
        onPointerDown={onDragStart}
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('Drag to resize the terminal')}
        title={t('Drag to resize the terminal')}
      />
      <div className="kx-term-bar">
        <span className={`kx-term-dot ${conn.state}`} />
        <IconTerminal size={14} />
        <span className="kx-term-title">{t('Terminal — {machine}', { machine })}</span>
        <span className="kx-term-conn" title={conn.error || undefined}>{conn.state === 'closed' && conn.error ? t('Connection closed: {error}', { error: conn.error }) : connLabel}</span>
        <span className="kx-term-spacer" />
        {conn.state === 'closed' && (
          <button className="kx-term-bar-btn kx-term-reconnect" onClick={() => { reconnectTerminal(sessionId); focusTerm(); }}>{t('Reconnect')}</button>
        )}
        <div className="kx-term-menu-wrap">
          <button className="kx-term-bar-btn" title={t('More')} aria-label={t('More')} onClick={() => setMenuOpen((v) => !v)}>⋯</button>
          {menuOpen && (
            <>
              <div className="kx-term-menu-backdrop" onClick={() => { setMenuOpen(false); focusTerm(); }} />
              <div className="kx-term-menu" role="menu">
                <button role="menuitem" onClick={() => { setMenuOpen(false); setToolsOpen(true); }}>{t('Terminal tools…')}</button>
              </div>
            </>
          )}
        </div>
        <button className="kx-term-bar-btn" title={t('Collapse (the connection stays)')} aria-label={t('Collapse (the connection stays)')} onClick={() => collapseTerminal(sessionId)}>▾</button>
        <button className="kx-term-bar-btn" title={t('Close the terminal (disconnects)')} aria-label={t('Close the terminal (disconnects)')} onClick={() => closeTerminalSession(sessionId)}>✕</button>
      </div>
      <div className="kx-term-host" ref={screenRef} onClick={() => focusTerminal(sessionId)} />
      {toolsOpen && (
        <>
          <div className="kx-term-menu-backdrop" onClick={closeTools} />
          <div className="kx-term-tools" role="dialog" aria-label={t('Terminal tools')}>
            <div className="kx-term-tools-head">
              <strong>{t('Terminal tools')}</strong>
              <span className="kx-term-spacer" />
              <button className="kx-term-link" disabled={checking || !tools.length} onClick={() => void runChecks(tools)}>{checking ? t('Checking…') : t('Check again')}</button>
              <button className="kx-term-link" onClick={() => setDraft({ ...EMPTY_DRAFT })}>{t('+ Add')}</button>
              <button className="kx-term-x" aria-label={t('Close')} onClick={closeTools}>✕</button>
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
