/**
 * **一条会话都没有时主区域显示什么** ——「没有会话时不应显示会话输入框，也不应默认认定引擎为 kiro-cli」。
 *
 * 原来这里照样画一格完整的会话（输入框能敲，一发就建出一条 kiro 会话），看着像能直接对话。
 * 现在：说明怎么新建会话 + 本机三个引擎的检测状态（和新建会话框同一份 `EngineStatusPanel`，可直接装 / 登录）；
 * 一个都没检测到时引导去 设置 → 机器 → 本机。没有输入框。什么时候显示见 `engineAvailability.ts` 的 `showNoSessionState`。
 */
import React from 'react';
import { useT } from '../hooks/useLang';
import { EngineStatusPanel, useEngineStatuses } from './EngineStatusPanel';
import { pickNewChatEngine } from '../engineAvailability';

export function NoSessionState({ onNewChat, onOpenMachines }: {
  onNewChat: () => void;
  onOpenMachines: () => void;
}): React.ReactElement {
  const t = useT();
  const st = useEngineStatuses('local');
  /* 检测完了、三个都没装（`pickNewChatEngine` 给 null）才说"一个都没有"；检测中不下结论 */
  const none = !!st?.statuses && pickNewChatEngine('kiro', st.statuses) === null;
  return (
    <div className="chat-main no-session-state" data-testid="no-session-state">
      <div className="no-session-card">
        <div className="no-session-icon">⚡</div>
        <h2 className="no-session-title">{t('No chats yet')}</h2>
        <p className="no-session-text">
          {t('Click “New Session” in the sidebar (or the button below) to start one. Each chat runs on an AI tool you pick: Kiro, Claude Code or Codex.')}
        </p>
        <button type="button" className="btn allow no-session-new" onClick={onNewChat}>＋ {t('New Session')}</button>
        <EngineStatusPanel machine="local" title={t('AI tools on this computer')} />
        {none && (
          <p className="no-session-text no-session-warn">
            {t('No AI tool was detected on this computer, so a chat cannot start yet. Install one above, or go to Settings → Machines → This machine to auto-detect it or enter its launch command.')}
          </p>
        )}
        <button type="button" className="engine-status-link no-session-settings" onClick={onOpenMachines}>
          {t('Open Settings → Machines → This machine')}
        </button>
      </div>
    </div>
  );
}
