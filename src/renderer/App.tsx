import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useSyncExternalStore } from 'react';
import { baseName } from './pathBits.ts';
import { type SubagentRow, type TurnSubagent } from '../main/subagents.ts';
import { uiGet, uiSet, uiRemove } from './uiStore';
import { restoreGet, restoreSet, restoreGetJson } from './uiRestore';
import { displayTitle, normalizeLang, noteVariants, t as translate, type Lang } from './i18n';
import { normalizeUiZoom, stepUiZoom, UI_ZOOM_DEFAULT } from './uiZoom';
import { LangProvider } from './hooks/useLang';
import { useRemoteTargets } from './hooks/useRemoteTargets';
import { activeSplitSizes, computePaneFlex, putSplitSizes, resetSplitSizes, SplitSizeStore } from './splitLayout';
import { autoFoldPanels, filePanelMax } from './panelFit';
// A scheduled chat must SAY it is scheduled, in the transcript header and on its sidebar row.
// Both lines come from this one pure module so they cannot word the same job differently.
import { SCHEDULE_DISMISSED_KEY, endedElsewhereSummary, schedulesBySession, sessionScheduleSummary, type ScheduleSummary } from './scheduleView';
import { autoTitleNoticeFor } from './autoTitleNotice';
import { BG_DISMISSED_KEY, bannerBgJobs, parseBgDismissed, type BgJobDetailView, type BgJobRow } from './bgJobsView';
import { sidebarBgBySession } from './sidebarRunState';
import { startupBlocksSend } from './createStages';
import { queueUntilConnected, queueUntilAttached, queueableMessage, waitsForConnection, QueuedSendRefused, newComposerMessageId, type ConnectingFacts } from './connectingSend.ts';
import { traceSend, takeSteerSubmit, noteSteerSubmit, noteSendNowId, takeSendNowId } from './sendTrace.ts';
import { queuedRerunTarget } from './rerunWait.ts';
import { OUTBOX_KEY, readOutbox, withOutboxEntry, withoutOutboxEntry, holdOutboxEntry, directOutboxEntry, queueOutboxEntry, recoverOutbox, requeueAtHead, withoutQueuedEntries, composerQueueEntry, releaseHeld, sendableHead, rekeyOutboxEntry, awaitQueueCard, pendingSteerIds, type Outbox, type QueueHold } from './sendOutbox.ts';
// 给主会话的交底 —— 它原本对流程一无所知，连执行会话都不知道
import { consumeHandoff } from './handoffDraft';
// 哪几步共用一条会话 —— 和画布同源（草稿声明的泳道），驱动器不再各算一套
// 复用来的会话该不该清掉累积的往返
import { extractJson } from './jsonFromReply';

import { Sidebar } from './components/Sidebar';
import { ChatArea, MarkdownView, expandPastes } from './components/ChatArea';
import type { PastedBlock } from './components/ChatArea';
import hljs from 'highlight.js';
import { SettingsDialog } from './components/SettingsDialog';
import { BackupDialog } from './components/BackupDialog.tsx';
import { MemoryDialog } from './components/MemoryDialog';
import { compactMemoryPrompt, memoryWarnings, type MemoryScope } from '../main/memoryPolicy';
import { MODEL_LIST_WARMUP_DELAY_MS, AGENTS_CACHE_KEY, shouldReplaceModelCache } from './modelList';
import { SkillDialog } from './components/SkillDialog';
import { WorkspacePanel } from './components/WorkspacePanel';
import { ReviewPane, isDeckPath, moveReviewMarks } from './components/ReviewPane';
import { PreviewChangeLayer } from './components/PreviewChangeLayer';
import { PreviewZoomControl } from './components/PreviewZoomControl';
import { PreviewZoomContext } from './previewZoomContext';
import { PREVIEW_JUMP, PREVIEW_READY, READ_ANCHOR_STORE, applyReadAnchor, captureReadAnchor, captureZoomAnchor, readAnchorStore, writeAnchorStore, zoomAnchorRect, type ReadAnchor, type ZoomAnchor } from './zoomAnchor';
import { PREVIEW_ZOOM_STORE, anchorScroll, compensateScroll, previewZoomKey, readZoomStore, stepZoom, wheelZoom, writeZoomStore, zoomFactor, type ZoomValue } from './previewZoom';
import { previewTooLarge } from './previewChanges';
import { FileEventCoalescer, fileChangeAction, loadedVersionAction, pendingMarksIn, REVIEW_MARKS_KEY, type FileChangeOrigin } from './externalChange';
import { PreviewFind } from './components/PreviewFind';
import { findOwner, isInPreview, previewSearchable } from './previewFind';
import { ReadPositionKeeper, scrollHostOf, restoreScroll, restoreToAnchor, typingIn } from './tabScroll';
import { tabKeyOf, tabsForSession, findSessionTab, activeTabOf, withActive, addSessionTab, closeSessionTab, dropSessionsTabs, goneSessionIds, splitGoneSessions, moveSessionTabs, opensInView, serializeSessionTabs, parseSavedSessionTabs, restoreSessionTabs } from './sessionFileTabs';
import { IconClose, IconLogs, EngineIcon } from './components/Icons';
import { Toasts, showToast } from './components/Toasts';
import { useAcp, isBackendOccupied, APP_ERROR_KEY, PENDING_STEERS_KEY } from './hooks/useAcp';
import { idleNoticeBody, stepIdle, type IdleTrack } from './idleNotify';
import { TOOL_OUTPUT_DEFAULT_KB, normalizeToolOutputKb } from '../main/toolOutputLimits.ts';
import { MEMORY_FULL_INTERVAL_DEFAULT, normalizeMemoryFullInterval } from '../main/injectionCadence.ts';
import { autoCompactNoteKind, COMPACT_WAIT_MAX_MS, type CompactFinishedBy } from '../main/compactWait.ts';
import { AUTO_COMPACT_DEFAULT_PCT, compactCommandFor, normalizeAutoCompactPct, stepAutoCompact, type AutoCompactTrack } from '../main/contextReminder.ts';
import { recoverPendingHandoffs, requeueFailedHandoff } from './handoffRequeue';
import { busyEnterKind, busyEnterLogMode, busyEnterRoute, cacheableBusyEnter, composerRunning, enterRoute, isRebuildingHistory, resolveBusyEnter, steerFailureReasonKey, steerFailureRoute, steerPayload, withAfterRebuild } from './steerRoute';
import { QueueSteerHold, queueSteerFailureKey, queueSteerOutcome, restoreQueuedAfterSteer, takeQueuedForSteer } from './queueSteer.ts';
import { type ProfileSyncEntry } from '../main/profileSync.ts';
import { carryControlMark, controlMessageId, isControlMessageId, type MarkOrigin } from '../main/controlSessions';
import { isKirolexNote } from '../main/kirolexNote.ts';
import { newChatModel } from '../main/engineModelPick.ts';
import { queuedBatch as baseQueuedBatch, joinQueuedBatch } from './queueBatch';
import { pickQueuedBatch, sealRetryBatch, editQueuedItem, QueueBackoff, isDuplicateMessageError, type RetryBatch } from './queueRetry';
import { isSafeguardReport } from '../main/safeguardError';
import { isUnsentReport } from '../main/netOffline';
import { noteSessionLocally } from './hooks/useSessionNotice';
import { useFeatureFlags } from './hooks/useFeatureFlags';
import type { BrowserDomainAsk, LocalBrowserStatusView } from './localBrowserView';
import { BrowserDomainPrompt } from './components/BrowserDomainPrompt';
import { engineLabel, engineCliName } from './engineLabel';
import { accentEngine, engineAccentCss } from './engineTheme.ts';
import { emptyOverrides, normalizeAccent, normalizeContrast, normalizeThemeChoice, normalizeThemeId, sanitizeOverrides, sanitizeThemeDefs, type CustomThemeDef, type ThemeOverrides } from '../main/themeConfig.ts';
import { applySyncedSettings } from '../main/appearanceSync.ts';
import { applyTheme } from './themeApply.ts';
import type { QuestionCard } from '../main/elicitation.ts';
import type { TurnUsage } from '../main/turnUsage.ts';
import { replyWaitBadges, type ReplyWatch } from '../main/sessionCalls.ts';
import { foreignDraftText, rejoinQueueEdit } from './foreignMessages.ts';
import { EngineStatusPanel, engineStatusStore } from './components/EngineStatusPanel';
import { NoSessionState } from './components/NoSessionState';
import { pickNewChatEngine, kiroListsAllowed, showNoSessionState } from './engineAvailability';
import { placeholderRows, offloadSummary, offloadFailureText, type OffloadPlaceholderRow, type OffloadedMark } from './offloadView.ts';
import { noteEngineSwitchResult } from './engineSwitch';
import { getSwitching, onSwitchingChange, switchingVersion } from './switchingView';
import { cleanIpcError } from './sessionRequestStatus.ts';
import type { ContentSearchRequest, ContentSearchReply, IndexProgressView, SearchContextReply } from './contentSearch.ts';
import { requestReveal } from './contentSearch';
import { budgetAlertText } from './usageView';
import { OutputsPopover } from './components/OutputsPopover';
import { FileHistoryDialog } from './components/FileHistoryDialog';
import { refreshPending, usePendingRevisions, pendingKey, startCompare, type RevisionRecord } from './revisionClient';
import { EMPTY_OUTPUTS, outputsCount, showOutputsButton, type OutputsList } from './outputsView';
import { isTerminalKeyEvent } from './terminalKeys.ts';

/** 已经推过收尾卡的运行（`project\u0000runId`）。落盘去重 —— ref 只管到下次刷新。 */
const RUN_DONE_CARD_KEY = 'kirolex-run-done-card';

/** 主进程 `McpUnavailableView`：没带上的 MCP（名字 + 简短原因 + 详情那句）、合并提示的全文、对话记录里说过没有。 */
export interface McpUnavailableView {
  /** `confirm`：没确认过、可以就地确认的那条（摘要 + 本机套用 perMachine 之后的配置） */
  items: Array<{ name: string; label: string; detail: string; confirm?: { key: string; config: Record<string, unknown> } }>;
  text: string;
  noted: boolean;
  /** `mcp-unavailable:<MCP 配置>`（「不再提醒」按它记） */
  group?: string;
}

declare global {
  interface Window {
    kiroApi: {
      connect: (options: { model?: string }) => Promise<any>;
      disconnect: () => Promise<void>;
      newSession: (
        kiroLexId: string,
        cwd: string,
        model: string,
        projectId?: string,
        kiroAgent?: string,
        permissionMode?: 'auto-approve' | 'ask',
        /** 这条会话跑在哪台机器上（不传 = 本地）。见 docs/DESIGN_remote_sessions.md。 */
        remoteId?: string,
        /** 哪个引擎：kiro（默认）/ claude / codex。 */
        engine?: string,
      ) => Promise<{ sessionId: string }>;
      /** 可选的远端列表；`enabled: false` 时界面完全不显示目标选择。 */
      remoteTargets?: () => Promise<{ enabled: boolean; targets: { id: string; label: string; sshHost: string; remoteWorkdir?: string }[] }>;
      /** 把一条已有会话切到另一台机器（`remoteId` 传 null = 本地）。 */
      setRemoteTarget?: (sessionId: string, remoteId: string | null, localDir?: string) =>
        Promise<{ ok: boolean; remoteHost?: string | null; unchanged?: boolean; cold?: boolean; error?: string }>;
      /** 某条会话的运行位置/工作目录变了 —— 徽标、菜单那句话、会话里那个 📂 都靠它更新。 */
      onTargetsChanged?: (cb: (d: { sessionId: string; remoteHost: string | null; remoteId?: string | null; localDir?: string }) => void) => () => void;
      loadSession: (sessionId: string, cwd: string, model: string) => Promise<any>;
      installAdapter?: (sessionId: string, engine: string, remoteId?: string) => Promise<{ ok: boolean; error?: string; noted?: boolean }>;
      onAdapterInstallOutput?: (cb: (d: { sessionId: string; chunk: string }) => void) => () => void;
      enginesStatus?: (machine: string, opts?: { force?: boolean }) => Promise<{ ok: boolean; statuses?: import('./engineStatusView').EngineStatusLite[]; error?: string }>;
      enginesInstall?: (machine: string, engine: string) => Promise<{ ok: boolean; error?: string }>;
      onEnginesInstallOutput?: (cb: (d: { machine: string; engine: string; chunk: string }) => void) => () => void;
      enginesLogin?: (machine: string, engine: string) => Promise<{ ok: boolean; opened?: boolean; how?: string; error?: string }>;
      kiroLoginInfo?: (target: { machine?: string; sessionId?: string }) => Promise<{ ok: boolean; machine?: string; remote?: boolean; host?: string; choice?: import('./kiroLoginView').KiroLoginChoice; source?: 'remembered' | 'local' | 'none'; error?: string }>;
      kiroLogin?: (target: { machine?: string; sessionId?: string }, choice: import('./kiroLoginView').KiroLoginChoice) => Promise<{ ok: boolean; opened?: boolean; machine?: string; error?: string }>;
      primeHistory: (sessionId: string, force?: boolean) => Promise<any>;
      persistNote?: (sessionId: string, text: string, variants?: { zh: string; en: string }) => Promise<{ ok: boolean; error?: string }>;
      readEvents?: (sessionId: string, limit?: number) => Promise<{ events: any[]; path: string; truncated: boolean }>;
      loopRegisterVerifier?: (sessionId: string, command: string, timeoutSec: number) => Promise<{ ok: boolean; registered?: boolean; error?: string }>;
      loopVerify?: (sessionId: string, command: string, timeoutSec: number) => Promise<{
        ran: boolean; exitCode: number | null; output: string;
        host: 'local' | 'remote'; durationMs: number; timedOut: boolean; error?: string;
      }>;
      /** DURABLE LOOP COUNTER, owned by main. The count used to live in this window, so
       *  a reload reset it and a declared round cap became a fresh budget every time. */
      loopPersist?: (sessionId: string, run: any) => Promise<{ ok: boolean; error?: string }>;
      loopBeginRound?: (sessionId: string) => Promise<{ run: any | null; terminal: string | null; error?: string }>;
      loopRead?: (sessionId: string) => Promise<any | null>;
      loopListLive?: () => Promise<any[]>;
      loopClear?: (sessionId: string) => Promise<{ ok: boolean }>;
      /** THE LOOP DRIVER is in main too (loopDriver.ts): this window only starts, stops and mirrors. */
      loopStart?: (sessionId: string, spec: any) => Promise<{ ok: boolean; error?: string }>;
      loopStop?: (sessionId: string) => Promise<{ ok: boolean }>;
      onLoopChanged?: (cb: (payload: { sessionId: string; run: any | null }) => void) => () => void;
      /** SCHEDULED TASKS. The ticker is in main, so a job fires with no window open. */
      scheduleCreate?: (sessionId: string, spec: any) => Promise<{ ok: boolean; id?: string; error?: string; nextRunAt?: number | null; describe?: string }>;
      scheduleList?: () => Promise<Array<{ id: string; sessionId: string; prompt: string; describe: string; runs: number; maxRuns: number | null; paused: boolean; terminal?: string | null; lastRunAt: number | null; lastError: string | null; nextRunAt: number | null; createdBy?: string | null; expiresAt?: number | null; until?: string | null; checkCommand?: string | null; endedAt?: number | null; endRecorded?: boolean; runsHere?: boolean; canRun?: boolean; runningOn?: string | null; lastRunBy?: { name: string; here: boolean } | null; endedText?: string | null; lastCheck?: { at: number; result: 'achieved' | 'unchanged' | 'changed' | 'error'; code: number | null; output: string } | null; runnerName?: string | null; needsConfirm?: boolean; runnerSeenAt?: number | null; staleAfterMs?: number; defHash?: string }>>;
      schedulePause?: (id: string, paused: boolean) => Promise<{ ok: boolean; error?: string }>;
      scheduleRemove?: (id: string) => Promise<{ ok: boolean }>;
      scheduleApprove?: (id: string, defHash: string) => Promise<{ ok: boolean; error?: string }>;
      scheduleRunNow?: (id: string) => Promise<{ ok: boolean; error?: string }>;
      scheduleSetExpiry?: (id: string, change: { mode: 'extend'; ms: number } | { mode: 'until'; at: number } | { mode: 'never' }) => Promise<{ ok: boolean; error?: string; expiresAt?: number | null }>;
      onScheduleChanged?: (cb: (payload: any) => void) => () => void;
      /** 模型起的后台命令 / 监视（进程在 main 里）。 */
      bgList?: () => Promise<BgJobRow[]>;
      bgDetail?: (sessionId: string, jobId: string) => Promise<BgJobDetailView | null>;
      bgStop?: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
      bgRequestStop?: (jobId: string) => Promise<{ ok: boolean; error?: string }>;
      bgRerunHere?: (jobId: string, hash: string) => Promise<{ ok: boolean; error?: string; jobId?: string }>;
      onBgChanged?: (cb: () => void) => () => void;
      /** 主进程自己发起的一轮（定时到点 / 后台命令退出 / 监视事件）。 */
      onMainTurn?: (cb: (data: { sessionId: string; messageId: string; content: string; ts: number; kirolex?: true; handoff?: true; attachments?: any[] }) => void) => () => void;
      getPendingQuit?: () => Promise<boolean>;
      onPendingQuit?: (cb: (pending: boolean) => void) => () => void;
      /** 控制入口（controlServer `POST /sessions/:id/send`）：主进程转来一条，界面按 Enter 的同一套路由处理后回话 */
      onControlSend?: (cb: (req: { reqId: string; sessionId: string; text: string; mode: 'auto' | 'next'; origin?: MarkOrigin }) => void) => () => void;
      controlSendResult?: (reqId: string, reply: ControlSendReply) => Promise<void>;
      /** 界面就绪、能接控制入口的 send 了 */
      controlReady?: () => Promise<void>;
      /** The skills kiro actually has, parsed from ~/.kiro/skills. Read-only. */
      skillList?: () => Promise<{ dir: string; skills: Array<{ folder: string; path: string; ok: boolean; doc?: any; summary?: string; error?: string }> }>;
      skillRead?: (filePath: string) => Promise<{ ok: boolean; path?: string; raw?: string; doc?: any; error?: string }>;
      skillWrite?: (filePath: string, text: string) => Promise<{ ok: boolean; path?: string; doc?: any; error?: string }>;
      /* ── RUNS：project 拥有的那些「正在跑的 skill」 ── */
      /** `name` 是你给这次运行起的名字（可省）—— 见 `StoredRun.name`。 */
      runCreate?: (project: string, skillName: string, name?: string) => Promise<{ ok: boolean; run?: any; error?: string }>;
      /** 给一次运行改名。空字符串 = 清掉名字，回到显示 `#N`。 */
      runRename?: (project: string, id: string, name: string) => Promise<{ ok: boolean; name?: string; error?: string }>;
      runList?: (project: string) => Promise<any[]>;
      runGet?: (project: string, id: string) => Promise<any | null>;
      /** `prompt`/`output` 是这一步的留档（实际发出去的原文、产出的正文）—— 「从每个节点重跑，
       *  不依赖会话和会话历史」靠的就是它们，见 `rerunReadiness.ts`。主进程 `patchRunNode` 是合并写入。 */
      runSetNode?: (project: string, id: string, nodeId: string, patch: {
        status?: string; sessionId?: string; error?: string; prompt?: string; output?: string;
        /* 这一步的账 —— 见 `flowRun.RunNode` 上 `credits` / `carryChars` / `attempts` 那几段 */
        contextPct?: number; credits?: number; carryChars?: number; attempts?: number;
      }) => Promise<{ ok: boolean; run?: any; error?: string }>;
      runRemove?: (project: string, id: string) => Promise<{ ok: boolean }>;
      /** 移出一个 flow（配置动作，历史不动）/ 名单 / 删某个 flow 的全部历史（进回收站） */
      runSetFlowDetached?: (project: string, flow: string, detached: boolean) => Promise<{ ok: boolean; detached: string[] }>;
      runDetachedFlows?: (project: string) => Promise<string[]>;
      /** 这些项目名里哪些是 KiroLex Advanced 专属的 flow 项目（标准版不显示，见 useAcp 的 visibleProjects）。 */
      advancedOnlyProjects?: (names: string[]) => Promise<string[]>;
      /** project 的工作目录 —— 它的会话都在这儿干活（空 = 家目录） */
      projectGetWorkspace?: (project: string) => Promise<{ workspace: string }>;
      projectSetWorkspace?: (project: string, workspace: string) => Promise<{ ok: boolean; error?: string }>;
      /** 新会话默认组合（Claude Code / Codex）：不传 project = 全局；传了 = 那个项目的覆盖（'' = 跟随全局） */
      defaultCombo?: (project?: string) => Promise<import('./comboPick').DefaultComboInfo>;
      setDefaultCombo?: (comboId: string, project?: string) => Promise<{ ok: boolean; error?: string }>;
      /** `sessions` 是级联删掉的会话数，`cascaded` 是它们的 id（渲染层要按 id 从侧栏摘掉）。
       *  声明按主进程 `run:remove-flow-runs` 的实际返回值写 —— 它早就返回这四个字段了，只有这里没跟上。 */
      runRemoveFlowRuns?: (project: string, flow: string) => Promise<{ ok: boolean; removed: number; sessions?: number; cascaded?: string[] }>;
      runAttachSession?: (project: string, id: string, nodeId: string, sessionId: string) => Promise<{ ok: boolean; run?: any; error?: string }>;
      runRenameProject?: (from: string, to: string) => Promise<{ ok: boolean; moved?: number }>;
      /** 第 4 个参数是「这次退回由哪道门引起」—— 次数记在那道门上（main 在重置之后加） */
      runReset?: (project: string, id: string, nodeIds: string[], rewindGate?: string, opts?: { cascade?: boolean }) => Promise<{ ok: boolean; reset?: string[]; closeSessions?: string[]; error?: string }>;
      runReconcile?: (project: string, id: string) => Promise<{ ok: boolean; changed?: number; error?: string }>;
      clearContext?: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
      markCleared?: (sessionId: string) => Promise<{ ok: boolean; clearedAt?: number; error?: string }>;
      /**
       * 一个 `file:` 产出的正文 —— 门上要能逐段 comment 它（`file:` 的产出不进 run values）。
       * 路径的算法和 `fileOutputs` 那条检查同一套：占位符按起跑输入替换、相对路径相对 run 冻结的工作目录。
       */
      runReadFile?: (project: string, id: string, ref: string) => Promise<{
        ok: boolean; path?: string; text?: string; truncated?: boolean; bytes?: number; error?: string;
      }>;
      runSetValue?: (project: string, id: string, ref: string, value: string) => Promise<{ ok: boolean }>;
      runSpillCarry?: (project: string, id: string, ref: string, value: string)
        => Promise<{ ok: boolean; path?: string; error?: string }>;
      runSetInput?: (project: string, id: string, key: string, value: string) => Promise<{ ok: boolean }>;
      runAddNode?: (project: string, id: string, node: unknown) => Promise<{ ok: boolean; error?: string; nodeId?: string }>;
      markSessionPurpose?: (sessionId: string, purpose: string, flow?: string) => Promise<{ ok: boolean; error?: string }>;
      /** 会话标题落盘 —— 不落盘的话一刷新就退回 `New Chat`（flow 起的会话全靠现取的名字） */
      renameSessionOnDisk?: (sessionId: string, title: string) => Promise<{ ok: boolean; deferred?: boolean; error?: string }>;
      markSessionTitleChanged?: (sessionId: string) => Promise<{ ok: boolean; deferred?: boolean }>;
      onSessionTitleChanged?: (cb: (d: { sessionId: string; title: string }) => void) => () => void;
      onSessionActivity?: (cb: (d: { sessionId: string; lastActivityAt: number }) => void) => () => void;
      openRunWindow?: (project: string, id: string) => Promise<{ ok: boolean; focused?: boolean }>;
      onRunChanged?: (handler: (payload: { project: string; id: string }) => void) => (() => void);
      focusSession?: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
      notifySessionIdle?: (payload: { sessionId: string; title: string; body: string }) => Promise<{ shown: boolean; reason?: string }>;
      onFocusSessionRequest?: (handler: (payload: { sessionId: string }) => void) => (() => void);
      /** SKILL FLOWS. The run lives in main and on disk: an approval gate has to
       *  survive this window closing, which a renderer-owned run cannot do. */
      legacyFlowLoad?: (filePath: string) => Promise<{ ok: boolean; flow?: any; path?: string; errors?: Array<{ path: string; message: string }> }>;
      legacyFlowStart?: (sessionId: string, filePath: string, inputs: Record<string, unknown>) =>
        Promise<{ ok: boolean; runId?: string; status?: string; question?: string; reason?: string; error?: string; errors?: Array<{ path: string; message: string }> }>;
      legacyFlowApprove?: (runId: string, approved: boolean, note?: string) =>
        Promise<{ ok: boolean; runId?: string; status?: string; question?: string; reason?: string; error?: string }>;
      legacyFlowList?: () => Promise<Array<{
        runId: string; sessionId: string; flowName: string; flowVersion: number;
        startedAt: number; updatedAt: number; terminal?: string; summary: string;
        awaitingApproval: boolean; question?: string;
      }>>;
      legacyFlowGet?: (runId: string) => Promise<{ state: any; sessionId: string; flowPath?: string; updatedAt: number } | null>;
      legacyFlowDiscard?: (runId: string) => Promise<{ ok: boolean }>;
      onFlowUpdate?: (cb: (payload: any) => void) => () => void;
      onFlowNote?: (cb: (payload: any) => void) => () => void;
      ensureContext?: (sessionId: string) => Promise<{ ok: boolean; skipped?: boolean; rebuilding?: boolean; error?: string }>;
      setPrimeMode?: (sessionId: string, primeMode: 'snapshot' | 'full') => Promise<{ ok: boolean; primeMode?: 'snapshot' | 'full'; error?: string }>;
      readTranscript: (sessionId: string) => Promise<{ id: string; role: 'user' | 'assistant'; content: string; ts: number; toolCalls?: ToolCall[] }[]>;
      envFilesScan: (sessionId: string, opts?: { fresh?: boolean }) => Promise<{ entries: Array<{ rel: string; kind: 'dir' | 'file'; bytes: number; files: number }>; bytes: number; files: number }>;
      envFilesMove: (sessionId: string, rels: string[]) => Promise<{ moved: Array<{ from: string; to: string }>; failed: Array<{ rel: string; error: string }>; envDir: string }>;
      outputsList?: (sessionId: string) => Promise<OutputsList>;
      historyList?: (sessionId: string | null | undefined, filePath: string) => Promise<Array<{ id: string; at: number; size: number; reason: string; blob: string }>>;
      historyRead?: (sessionId: string | null | undefined, filePath: string, id: string) => Promise<{ ok: boolean; at?: number; blob?: string; text?: string }>;
      historyRestore?: (sessionId: string | null | undefined, filePath: string, id: string) => Promise<{ ok: boolean; savedCurrent?: boolean; error?: string }>;
      revisionGet?: (sessionId: string | null | undefined, filePath: string) => Promise<RevisionRecord | null>;
      revisionInit?: (sessionId: string | null | undefined, filePath: string, rec: Partial<RevisionRecord>) => Promise<RevisionRecord | null>;
      revisionPut?: (sessionId: string | null | undefined, filePath: string, rec: Partial<RevisionRecord>) => Promise<RevisionRecord | null>;
      revisionFinalize?: (sessionId: string | null | undefined, filePath: string, rec: Partial<RevisionRecord>) => Promise<RevisionRecord | null>;
      revisionRejectAll?: (sessionId: string | null | undefined, filePath: string) => Promise<{ ok: boolean; error?: string; record?: RevisionRecord }>;
      revisionReadBase?: (sessionId: string | null | undefined, filePath: string) => Promise<{ ok: boolean; at?: number; blob?: string; text?: string }>;
      revisionPending?: (sessionId: string | null | undefined, paths: string[]) => Promise<Record<string, number>>;
      revisionWriteText?: (sessionId: string | null | undefined, filePath: string, text: string, expectBase: string) => Promise<{ ok: boolean; error?: string; mismatch?: boolean }>;
      revisionWriter?: (sessionId: string | null | undefined, filePath: string) => Promise<{ origin: 'kirolex' | 'external'; session?: string; by?: string; at: number } | null>;
      outputsMark?: (sessionId: string, key: string, mark: boolean | null) => Promise<boolean>;
      outputsClearDeleted?: (sessionId: string) => Promise<number>;
      onOutputsChanged?: (cb: (d: { sessionId: string }) => void) => () => void;
      truncateTranscriptBefore: (sessionId: string, messageId: string) => Promise<{ id: string; role: 'user' | 'assistant'; content: string; ts: number; toolCalls?: ToolCall[] }[]>;
      forkBackendForEdit?: (sessionId: string, keepIds: string[]) => Promise<{ mode: 'none' | 'fork' | 'fresh' | 'snapshot' | 'fallback'; reason?: string; newId?: string }>;
      newBackendSession?: (sessionId: string) => Promise<{ ok: boolean; newId?: string; error?: string }>;
      rollbackToMessage?: (sessionId: string, messageId: string) => Promise<{ ok: boolean; removed?: number; backupDir?: string; swapped?: boolean; error?: string; messages?: { id: string; role: 'user' | 'assistant'; content: string; ts: number; toolCalls?: ToolCall[] }[] }>;
      rewriteTranscript: (sessionId: string, messages: Array<{ id: string; role: 'user' | 'assistant'; content: string; ts: number; toolCalls?: ToolCall[] }>, opts?: { cutAt?: string }) => Promise<{ ok: boolean }>;
      listDurableSessions: () => Promise<{ id: string; title: string; projectId?: string; model?: string; createdAt: number; updatedAt: number; archived: boolean; pinned?: boolean; crossDevice?: boolean; remoteHost?: string; remoteId?: string; remoteMissing?: boolean }[]>;
      listSessions: () => Promise<any>;
      listKiroAgents: (machine?: string) => Promise<{ agents: Array<{ name: string; isDefault: boolean; source: 'built-in' | 'global' | 'local' }>; error?: string }>;
      openKiroAgentConfig: (sessionId: string, agentName: string, source?: 'built-in' | 'global' | 'local') => Promise<{ opened: boolean; path?: string; content?: string; error?: string }>;
      saveKiroAgentConfig: (sessionId: string, agentName: string, source: 'built-in' | 'global' | 'local' | undefined, content: string) => Promise<{ saved: boolean; path?: string; error?: string }>;
      /* `pending: true` = 这一轮还在跑，主进程记下来了，跑完再切（见 main/pendingSwitch.ts） */
      switchKiroAgent: (sessionId: string, agentName: string) => Promise<{ ok: boolean; kiroAgent: string; dormant?: boolean; pending?: boolean }>;
      switchModel: (sessionId: string, model: string) => Promise<{ ok: boolean; model: string; dormant?: boolean; pending?: boolean }>;
      switchPermissionMode: (sessionId: string, permissionMode: 'auto-approve' | 'ask') => Promise<{ ok: boolean; permissionMode: 'auto-approve' | 'ask'; dormant?: boolean; pending?: boolean }>;
      getPendingSwitches?: (sessionId?: string) => Promise<Record<string, Record<string, string>>>;
      getPendingSwitchSince?: () => Promise<Record<string, number>>;
      cancelPendingSwitch?: (sessionId: string, kind?: string) => Promise<{ ok: boolean; cancelled: boolean; pending: Record<string, string> }>;
      onPendingSwitches?: (cb: (d: { sessionId: string; pending: Record<string, string>; since?: number | null }) => void) => () => void;
      onPendingSwitchResult?: (cb: (d: { sessionId: string; applied: string[]; failed: Array<{ kind: string; label: string; error: string }>; profile: any; pending: Record<string, string>; since?: number | null }) => void) => () => void;
      deleteSession: (sessionId: string) => Promise<{ ok: boolean; tombstoned?: boolean; error?: string }>;
      assignProject: (sessionId: string, projectId: string) => Promise<{ sessionId: string; projectId: string }>;
      setProject: (sessionId: string, projectId: string | null) => Promise<{ sessionId: string; projectId: string | null }>;
      moveSession: (sessionId: string, projectId: string | null) => Promise<{ sessionId: string; projectId: string | null }>;
      archiveSession: (sessionId: string, archived: boolean) => Promise<{ sessionId: string; archived: boolean }>;
      sessionInfo: (sessionId: string) => Promise<{ ok: boolean; error?: string; info?: import('./sessionInfo').SessionInfo }>;
      getExecutorCap: () => Promise<number>;
      listAttached?: () => Promise<string[]>;
      onAttached?: (callback: (data: { sessionId: string }) => void) => () => void;
      getExecutorCapInfo: () => Promise<{ cap: number; auto: number; overridden: boolean }>;
      prepareImageAttachment?: (filePath: string) => Promise<{ path: string; downscaled?: boolean; from?: string; to?: string }>;
      getFeatures?: () => Promise<{ flags: Record<string, boolean>; defaults: Record<string, boolean> }>;
      getExtMcpConnector?: () => Promise<{ command: string; args: string[]; env: Record<string, string>; configFile: string }>;
      setFeature?: (key: string, enabled: boolean) => Promise<{ ok: boolean; flags?: Record<string, boolean>; error?: string }>;
      setExecutorCap: (n: number) => Promise<{ ok: boolean; cap: number }>;
      getWedgeTimeout: () => Promise<{ seconds: number; default: number; min: number; max: number }>;
      setWedgeTimeout: (n: number) => Promise<{ ok: boolean; seconds: number }>;
      getForwardMcp?: () => Promise<Array<{ name: string; timeoutSec: number }>>;
      browserStatus?: () => Promise<LocalBrowserStatusView>;
      browserSetConfig?: (patch: { enabled?: boolean; browser?: string; firefoxPort?: number }) => Promise<unknown>;
      browserConnect?: (kind: string) => Promise<{ ok: boolean; error?: string }>;
      browserRestartFirefox?: () => Promise<{ ok: boolean; error?: string }>;
      browserDomainReply?: (id: string, decision: 'once' | 'session' | 'deny') => Promise<{ ok: boolean }>;
      browserPendingAsks?: () => Promise<BrowserDomainAsk[]>;
      onBrowserDomainAsk?: (callback: (ask: BrowserDomainAsk) => void) => () => void;
      onBrowserStatusChanged?: (callback: () => void) => () => void;
      onBrowserDomainAskCancelled?: (callback: (ids: string[]) => void) => () => void;
      setForwardMcp?: (list: Array<{ name: string; timeoutSec?: number }>) => Promise<{ ok: boolean; list: Array<{ name: string; timeoutSec: number }> }>;
      getToolStallTimeout: () => Promise<{ seconds: number; default: number; min: number; max: number }>;
      setToolStallTimeout: (n: number) => Promise<{ ok: boolean; seconds: number }>;
      getWorkspaceDir: () => Promise<string | null>;
      setWorkspaceDir: (dir: string) => Promise<{ ok: boolean; error?: string }>;
      getHelperModels: () => Promise<{ model: string; fallback: string; defaults: { model: string; fallback: string } }>;
      setHelperModels: (model: string, fallback: string) => Promise<{ model: string; fallback: string }>;
      reveal: () => Promise<{ revealed: boolean }>;
      splashStatus: (text: string) => Promise<{ ok: boolean }>;
      deleteProjectMemory: (projectId: string) => Promise<{ projectId: string }>;
      readMemory: (projectId?: string, sessionId?: string) => Promise<{ global: string; project: string; session: string; projectId: string | null; sessionId: string | null; globalPath: string; projectPath: string | null; sessionPath: string | null; injection?: { charCount: number; at: number; mode?: 'full' | 'rules'; turn?: number; lastFullTurn?: number } | null }>;
      readLastInjection: (sessionId?: string) => Promise<{
        text: string; at: number | null; path: string | null;
        /** A hand-edited block is pinned: `text` is that block, not the archive. */
        override?: boolean; overrideAt?: number | null; overridePath?: string | null;
        /** The archive, regardless of the override, so the UI can show what reverting goes back to. */
        sentText?: string;
      }>;
      writeContextOverride?: (sessionId: string, text: string) => Promise<{ ok: boolean; override?: boolean; path?: string; error?: string }>;
      clearContextOverride?: (sessionId: string) => Promise<{ ok: boolean; existed?: boolean; error?: string }>;
      writeMemory: (scope: 'global' | 'project' | 'session', projectId: string | undefined, sessionId: string | undefined, content: string) => Promise<{ ok: boolean }>;
      onSessionsPurged?: (callback: (data: { sessionIds: string[] }) => void) => () => void;
      /** 主进程记完账之后推一把 —— run 可能有新的一波能跑了（见 `run:advance`） */
      onRunAdvance?: (callback: (data: { project: string; id: string }) => void) => () => void;
      memoryBytes: (projectId?: string, sessionId?: string) => Promise<{ global: number; project: number; session: number }>;
      watchMemory?: (projectId?: string, sessionId?: string) => Promise<boolean>;
      backupMemory: (scope: 'global' | 'project' | 'session', projectId?: string, sessionId?: string) => Promise<{ ok: boolean; at: string | null }>;
      compactMemoryNow?: (scope: 'project' | 'session', projectId?: string, sessionId?: string) => Promise<{ ok: boolean; status?: string; beforeBytes?: number; afterBytes?: number; backupPath?: string; error?: string }>;
      memoryCompactDiff?: (backupPath: string) => Promise<{ ok: boolean; before?: string; after?: string; error?: string }>;
      memoryCompactUndo?: (backupPath: string) => Promise<{ ok: boolean; error?: string }>;
      onMemoryBytes: (callback: (data: { sessionId: string; projectId: string | null; global: number; project: number; session: number }) => void) => () => void;
      prompt: (sessionId: string, prompt: any[], model: string, projectId?: string, display?: { messageId?: string; displayText?: string; mergeIntoMessageId?: string; attachments?: any[]; pastes?: any[]; fromHandoff?: string[] }) => Promise<any>;
      cancel: (sessionId: string, model: string, suppressInterruptionNotice?: boolean, reason?: 'user') => Promise<{ idle?: boolean; stoppedCompact?: boolean; abandonedPrime?: boolean } | undefined>;
      steer: (sessionId: string, message: string, msgId?: string) => Promise<{ steered: boolean; reason?: string; messageId?: string }>;
      /** 忙时 Enter 交给适配器排队（promptQueueing，主进程 acp:handoff-prompt） */
      handoffPrompt?: (sessionId: string, prompt: any[], model?: string, projectId?: string, display?: { messageId?: string; displayText?: string; attachments?: any[]; pastes?: any[] }) => Promise<{ accepted: boolean; reason?: string; error?: string }>;
      takePendingHandoffs?: () => Promise<{ recover: Record<string, Array<{ id: string; content: string; attachments?: any[]; pastes?: any[]; ts: number }>>; live: Record<string, Array<{ id: string; content: string; attachments?: any[]; pastes?: any[]; ts: number }>> }>;
      ackHandoffFailed?: (sessionId: string, messageId: string) => Promise<{ ok: boolean }>;
      onHandoffFailed?: (cb: (d: { sessionId: string; messageId?: string; notStarted: boolean; error: string; content?: string; attachments?: any[]; pastes?: any[] }) => void) => () => void;
      capSteerText?: (message: string, sessionId?: string) => Promise<string>;
      /** Claude Code / Codex 的下拉清单 + 忙时 Enter 交给谁（`busyEnter`，main/busyEnterCaps.ts）；kiro 会话回 null */
      engineModels?: (sessionId: string) => Promise<{ sessionId: string; busyEnter?: string } | null>;
      onEngineModels?: (cb: (d: { sessionId: string; busyEnter?: string }) => void) => () => void;
      /** 这条会话实际用哪个引擎（主进程：连着 = 在跑的那个，没连着 = 记录）+ 连着时的 busyEnter；kiro 也回（`acp:session-engine`） */
      sessionEngine?: (sessionId: string) => Promise<{ sessionId: string; engine: 'kiro' | 'claude' | 'codex'; busyEnter?: string } | null>;
      /** 记录里由主进程决定的会话字段（`session:profile-sync`，main/profileSync.ts） */
      onProfileSync?: (cb: (d: { sessions: ProfileSyncEntry[]; why?: string }) => void) => () => void;
      /** 忙时 Enter 走了哪条路，进主进程日志（`acp:busy-enter-log`） */
      logBusyEnter?: (d: { sessionId: string; engine?: string; mode?: string; route: string; reason?: string }) => void;
      /** 上下文占用提醒 / 压缩进主进程日志（`acp:context-log`） */
      logContext?: (d: { kind: 'remind' | 'compact' | 'queued'; sessionId: string; pct?: number; via?: string }) => void;
      /** 挂好 session:engine-models 监听后握手：主进程把连着的会话的能力各推一次（`acp:engine-models-ready`） */
      engineModelsReady?: () => void;
      /** Persist a CONSUMED steer into the durable transcript (its only writer:
       *  steers never go through `prompt`). Merges into the turn's base user
       *  message, which is also how it is rendered. */
      persistSteer?: (sessionId: string, text: string, messageId?: string, attachments?: { id?: string; name: string; path: string; isImage?: boolean }[]) => Promise<{ ok: boolean; merged?: boolean; error?: string }>;
      respondPermission: (requestId: number | string, optionId: string, sessionId: string) => Promise<void>;
      answerQuestion?: (sessionId: string, cardId: string, action: 'accept' | 'decline', values?: Record<string, unknown>) =>
        Promise<{ ok: true; card: QuestionCard } | { ok: false; error: string; missing?: string[]; invalid?: string[] }>;
      pendingQuestions?: () => Promise<QuestionCard[]>;
      cancelQuestions?: (sessionId: string) => Promise<number>;
      listModels: (machine?: string) => Promise<any>;
      listHelperModels?: (opts?: { cachedOnly?: boolean }) => Promise<{ lists: import('../main/helperModels').MachineModelList[]; cachedIds: string[]; fallbackOrder: string[] }>;
      getUsage: () => Promise<{ text: string }>;
      generateTitle: (firstUser: string, firstAssistant?: string, sessionId?: string) => Promise<{ title?: string; error?: string; skipped?: boolean | 'engine' }>;
      generateSuggestions: (recentConvo: string, meta?: { sessionId?: string | null; messages?: number; paneFocused?: boolean; lastReply?: string; contextPercent?: number }) => Promise<{ suggestions: string[]; error?: string; source?: 'native-claude' | 'codex-exec' | 'kiro'; skipped?: string }>;
      onPromptSuggestions?: (cb: (d: { sessionId: string; suggestions: string[] }) => void) => () => void;
      setSessionPinned: (id: string, pinned: boolean) => Promise<{ sessionId: string; pinned: boolean }>;
      getHomeDir: () => Promise<string>;
      getLogs: (maxLines?: number) => Promise<{ text: string; path: string }>;
      openLogs: () => Promise<{ ok: boolean; error?: string }>;
      getThemeConfig?: () => Promise<import('../main/themeConfig').ThemeFileState | null>;
      openThemeConfig?: () => Promise<{ ok: boolean; path: string; created?: boolean; error?: string }>;
      resetThemeConfig?: () => Promise<{ ok: boolean; backup: string | null; error?: string }>;
      onThemeConfig?: (cb: (state: import('../main/themeConfig').ThemeFileState) => void) => () => void;
      appearanceSyncStatus?: () => Promise<{ s3Enabled: boolean; lastAt?: number; lastError?: string }>;
      onAppearanceSynced?: (cb: (settings: import('../main/appearanceSync').SyncedSettings) => void) => () => void;
      diagSessionView?: (event: string, detail: Record<string, unknown>) => void;
      openExternal: (target: string, sessionId?: string) => Promise<{ ok: boolean; error?: string }>;
      savePasteText: (text: string) => Promise<{ path: string; lines: number; chars: number; preview: string } | null>;
      readPaste: (filePath: string) => Promise<string | null>;
      redactRecords?: (opts?: { dryRun?: boolean }) => Promise<import('./redactView').RedactSweepView>;
      getAutoResent: () => Promise<Record<string, string>>;
      setAutoResent: (sessionId: string, key: string) => Promise<{ ok: boolean }>;
      getDraftPastes: () => Promise<Record<string, any[]>>;
      setDraftPastes: (sessionId: string, blocks: any[]) => Promise<{ ok: boolean }>;
      pickFiles: () => Promise<Array<{ path: string; name: string; isImage: boolean }>>;
      saveClipboardImage: () => Promise<{ path: string; name: string; thumbnail: string } | null>;
      getPathForFile?: (file: File) => string;
      /** Registered flows (KiroLex's own registry, ~/.kirolex/flows). A project may only pick a
       *  CONFIRMED one — a draft nobody checked must not be drawn as if it were the skill. */
      flowRegList?: () => Promise<any[]>;
      flowRegGet?: (name: string) => Promise<any | null>;
      flowRegSetAgent?: (name: string, agent: string) => Promise<{ ok: boolean; error?: string }>;
      flowRegSetModel?: (name: string, model: string) => Promise<{ ok: boolean; error?: string }>;
      onFlowRegChanged?: (callback: (data: { name: string }) => void) => () => void;
      flowRegSave?: (entry: any) => Promise<{ ok: boolean; error?: string }>;
      flowRegConfirm?: (name: string, fingerprint: string) => Promise<{ ok: boolean; error?: string }>;
      flowRegRename?: (from: string, to: string) => Promise<{ ok: boolean; error?: string; runs?: number; sessions?: number }>;
      flowRegRemove?: (name: string) => Promise<{ ok: boolean }>;
      /** sessionId is optional everywhere below: it only picks the default
       *  directory / relative base. These are local disk reads and must never
       *  require a connected chat. */
      workspaceList: (sessionId?: string | null, directory?: string) => Promise<{
        path: string;
        parent: string;
        entries: Array<{ name: string; isDir: boolean }>;
      }>;
      workspaceRead: (sessionId: string | null | undefined, filePath: string) => Promise<{
        path: string;
        content: string;
        truncated?: boolean;
        binary?: boolean;
        /** Images come back as a base64 data URL for inline display. */
        image?: boolean;
        dataUrl?: string;
        /** 远程会话那台机器上的文件（本机没有，经 ssh 读的） */
        remote?: boolean;
        remoteHost?: string;
        /** 原文件的大小和修改时间（预览可能只读了前 512KB）—— 判断要不要逐处标改动（`previewTooLarge`） */
        size?: number;
        mtimeMs?: number;
        /** 读进来的正是哪一版（整份文件的内容哈希）—— 和「KiroLex 写的那一版」核对（`loadedVersionAction`） */
        versionHash?: string | null;
        /** 截断了的预览（512KB～2MB）的整份正文，给 diff 用 */
        fullText?: string | null;
      }>;
      /** 远程会话落在远端的文件 → 复制进这条会话的本机文件夹，回本机路径 */
      copyRemoteToLocal?: (sessionId: string, remotePath: string) => Promise<{ ok: boolean; path?: string; bytes?: number; error?: string }>;
      /**
       * 侧栏 review 的「✓ 确认」—— 在**打开这份文件的那条会话**里改一块（正忙就在主进程里排队）。
       *   `block`（默认）只回改完的这一块；`patch` 跨段 —— block 那次回了 `cannot`、或者整篇的意见时才问，
       *   模型只交回要换的那几处（带行号），主进程拼回去。
       * `full` 是 patch 的基准正文（盘上此刻那一份，行号按它编）；`fromLine..toLine` 是意见指的那几行。
       */
      reviseInSession?: (input: {
        sessionId: string; where: string; note: string; about?: string;
        scope?: 'block' | 'patch' | 'insert'; label?: string; full?: string; fromLine?: number; toLine?: number; ticket?: string;
        /** 回复由主进程拼回去、写盘（窗口 reload 了也不丢）—— 见 main/reviewApply.ts */
        apply?: { path: string; mode: 'splice' | 'insert' | 'patch'; from?: number; to?: number; base: string };
      }) => Promise<{
        ok: boolean; text?: string; cannot?: string; error?: string; cancelled?: boolean;
        /** `patch` 档：文件在等回复期间被别的改动动过了，这次没写（界面保留意见，刷新后重试）。 */
        conflict?: boolean;
        scope?: 'block' | 'patch' | 'insert'; written?: boolean; fullText?: string;
        /**
         * `patch` 档实际改了的每一处（见 main/reviewApply.ts 的 `PatchChange`）：
         * `from..to` 新文件里的行范围（删掉的那处 `to = from - 1`）、`oldText` 原来的文本、
         * `oldFrom..oldTo` 原文件里的行范围、`newText` 新文件里那几行。给高亮和逐段撤销用。
         */
        changes?: Array<{ from: number; to: number; oldFrom: number; oldTo: number; oldText: string; newText: string }>;
      }>;
      /**
       * 把改完的正文写回那个文件 —— 路径按 `sessionId` 解析（和 workspaceRead 同一个 resolveUserPath），
       * 只许写**这条会话的标签页读过**的，写前备份到 `~/.kirolex/backups/review-files/`。
       */
      reviewWriteFile?: (sessionId: string | null | undefined, filePath: string, text: string, expectBase?: string)
        => Promise<{ ok: boolean; path?: string; bytes?: number; was?: number; unchanged?: boolean; mismatch?: boolean; error?: string }>;
      /** 提交前拷一份 —— 提交那条路是会话自己写文件，走不到上面那道写前备份。 */
      reviewBackupFile?: (sessionId: string | null | undefined, filePath: string)
        => Promise<{ ok: boolean; at?: string; bytes?: number; error?: string }>;
      /**
       * `.pptx`/`.docx`… → 一个 PDF（`.pdf` 直通，不需要 LibreOffice）+ 每页讲稿。路径按 `sessionId` 解析。
       * 没有 LibreOffice 时 `ok: false` + `why`（找过哪里、怎么装）+ `install`（那条命令，界面配复制按钮）。
       */
      previewDeck?: (sessionId: string | null | undefined, filePath: string, force?: boolean) => Promise<{
        ok: boolean; pdf?: string; pages?: number | null; notes?: string[] | null; pdfHash?: string | null;
        editable?: boolean; notesWhy?: string; why?: string; install?: string; noConverter?: boolean;
      }>;
      /** PDF 的字节（base64）—— 渲染层取不到 `file://`。 */
      previewPdfBytes?: (sessionId: string | null | undefined, pdfPath: string)
        => Promise<{ ok: boolean; base64?: string; bytes?: number; why?: string }>;
      /** 修订视图要的 docx 字节（Word 类文件）。 */
      previewDocxBytes?: (sessionId: string | null | undefined, filePath: string)
        => Promise<{ ok: boolean; base64?: string; bytes?: number; why?: string }>;
      /** 改**一页**的演讲者备注（只动那一页的 XML part）—— 写前备份，返回重抽的全部备注。 */
      /** `expect`：这条意见是对着哪一份讲稿提的 —— 盘上这一页已经不是它就不写（`conflict`） */
      docxReplaceText?: (sessionId: string | null | undefined, filePath: string, anchor: { quote: string; before: string; after: string }, text: string) => Promise<{ ok: boolean; code?: string; error?: string; path?: string }>;
      deckWriteNote?: (sessionId: string | null | undefined, filePath: string, page: number, text: string, expect?: string)
        => Promise<{ ok: boolean; notes?: string[]; error?: string; conflict?: boolean }>;
      /** 问打开这份 deck 的会话这一页的字/版面该怎么改，KiroLex 按 run 地址写（正忙就排队）。 */
      /** 取消侧栏 comment 提交的那一次改写（按 ticket）。 */
      reviewCancel?: (ticket: string) => Promise<{ ok: boolean }>;
      reviewTicketsDone?: (tickets: string[]) => Promise<string[]>;
      /** 这几张 ticket 后来怎样了（live / retry / unknown / done / final，见 reviewResume.TicketStatus）—— 窗口重载后决定再提交时沿用还是新起 */
      reviewTicketsStatus?: (tickets: string[]) => Promise<Record<string, string>>;
      deckReviseSlideText?: (input: { sessionId: string; filePath: string; page: number; note: string; ticket?: string })
        => Promise<{ ok: boolean; changed?: number; partial?: string; cannot?: string; error?: string }>;
      deckReadSlideText?: (sessionId: string | null | undefined, filePath: string, page: number)
        => Promise<{ ok: boolean; runs?: Array<{ at: string; text: string }>; error?: string }>;
      deckWriteSlideText?: (sessionId: string | null | undefined, filePath: string, page: number, edits: Array<{ at: string; text: string }>)
        => Promise<{ ok: boolean; changed?: number; error?: string }>;
      /** 在某条会话里留一行 KiroLex 自己说的话（显示，但不发给模型）—— 改写落盘之后报一句。 */
      sessionNote?: (sessionId: string, text: string, variants?: { zh: string; en: string }) => Promise<{ ok: boolean; error?: string }>;
      searchContent?: (req: ContentSearchRequest) => Promise<ContentSearchReply>;
      searchIndexStatus?: () => Promise<IndexProgressView>;
      searchContext?: (sessionId: string, messageId: string, anchorId?: string) => Promise<SearchContextReply>;
      /** 「停止并立即切换」接着做这一轮期间：等这条会话回复的别当成已经结束（main `turnRecoveryHolds`） */
      holdTurnRecovery?: (sessionId: string, on: boolean) => Promise<{ ok: boolean }>;
      /** 「停止并立即切换」的结局告诉等这条会话回复的发起方：continued = 切换成了、接着做（main `replyWatcher.turnStopped`） */
      replyTurnSwitched?: (sessionId: string, continued: boolean) => Promise<{ ok: boolean; told?: number }>;
      /** 排队卡片里删掉了别的会话发来的那条：告诉发起方「取消了、没有处理」，结束等待 */
      replyWithdrawn?: (sessionId: string, text: string) => Promise<{ ok: boolean; told?: number }>;
      /** 正在等别的会话回复的登记（main `replyWatcher.list()`） */
      replyWatches?: () => Promise<ReplyWatch[]>;
      /** 「不等了」：结束等待，不再唤醒 */
      replyWatchCancel?: (id: string) => Promise<{ ok: boolean }>;
      onReplyWatchesChanged?: (cb: () => void) => () => void;
      /** 循环的一轮被「停止并立即切换」：交给 driver 在切换后接着做（loopDriver.holdForSwitch） */
      loopHoldForSwitch?: (sessionId: string) => Promise<{ ok: boolean }>;
      /** Watch exactly these files for on-disk edits, replacing the previous set. */
      workspaceWatchFiles?: (sessionId: string | null | undefined, paths: string[]) => Promise<{ ok: boolean; watching: number; dirs: number }>;
      onWorkspaceFileChanged?: (callback: (data: { path: string; exists: boolean; mtimeMs: number; origin?: 'kirolex' | 'external'; hash?: string }) => void) => () => void;
      pathExists: (filePath: string, sessionId?: string) => Promise<boolean>;
      pathInfo?: (filePath: string, sessionId?: string) => Promise<{ exists: boolean; isDir?: boolean; remoteHost?: string }>;
      /** Session-independent image read for attachment thumbnails; null when the
       *  path is missing, unreadable, oversized, or not an image. */
      readImageDataUrl?: (filePath: string) => Promise<{ path: string; dataUrl: string } | null>;
      showItemInFolder?: (filePath: string, sessionId?: string) => Promise<{ ok: boolean; error?: string }>;
      workspaceDownload: (sessionId: string | null | undefined, filePath: string) => Promise<{
        ok: boolean;
        path?: string;
        canceled?: boolean;
        error?: string;
      }>;
      onUpdate: (callback: (data: any) => void) => () => void;
      onError: (callback: (error: any) => void) => () => void;
      onNotice?: (callback: (n: { sessionId: string; level: string; kind: string; label: string; text: string }) => void) => () => void;
      onAssistantFinal: (callback: (data: { sessionId: string; messageId: string; text: string; toolTailFrom?: number; replyTo?: string; replyComplete?: true; segmentBreaks?: number[] }) => void) => () => void;
      onTurnUsage?: (callback: (data: { sessionId: string; messageId: string; turnUsage: TurnUsage; turnStart?: string }) => void) => () => void;
      /** 压缩中开始 / 结束（主进程 compactWait.ts）：从发出 /compact 起就算 */
      onCompacting?: (callback: (data: { sessionId: string; compacting: boolean }) => void) => () => void;
      /** 压缩中结束了（主进程 compactWait.ts）—— 自动压缩据此决定会话里那句怎么说 */
      onCompactFinished?: (callback: (data: { sessionId: string; by: CompactFinishedBy; pctBefore: number | null; pctAfter: number | null }) => void) => () => void;
      onSessionBusy: (callback: (data: { sessionId: string; reason: string | null; detail?: string; detailVariants?: { zh: string; en: string } }) => void) => () => void;
      /** kiro 原生子代理名单（整份替换）—— 左栏那面 tag 靠它，直到全部 terminated */
      onSubagents?: (callback: (data: { sessionId: string; subagents: SubagentRow[] }) => void) => () => void;
      onUserMessage?: (callback: (data: { sessionId: string; messageId: string; content: string; ts: number; kirolex?: true; variants?: { zh: string; en: string }; noteGroup?: string }) => void) => () => void;
      onSessionModel: (callback: (data: { sessionId: string; model: string }) => void) => () => void;
      /** 这条会话最近一次准备时没带上的 MCP（输入框上方「⚠ N 个 MCP 不可用」徽标，主进程 `announceMcpUnavailable`） */
      mcpUnavailable?: (sessionId: string) => Promise<McpUnavailableView | null>;
      onMcpUnavailable?: (callback: (data: McpUnavailableView & { sessionId: string }) => void) => () => void;
      /** 就地确认没确认过的 MCP（主进程 `acp:mcp-confirm-untrusted`） */
      confirmUntrustedMcp?: (keys: string[], via: 'notice' | 'settings') => Promise<{ ok: boolean; confirmed?: string[]; error?: string; untrusted?: Array<{ comboId: string; server: string; key: string }> }>;
      onTurnRestart: (callback: (data: { sessionId: string }) => void) => () => void;
      onNetStatus?: (callback: (data: { sessionId: string; offline: boolean; text?: string; clear?: boolean }) => void) => () => void;
      onTurnQuiet: (callback: (data: { sessionId: string; quietSeconds: number; openTools?: number; toolIdleSeconds?: number; interruptInSeconds?: number | null; boundBy?: 'tool' | 'quiet'; boundSeconds?: number }) => void) => () => void;
      onTurnWedged: (callback: (data: { sessionId: string; produced: boolean; silentStall?: 'resend' | 'repeated' }) => void) => () => void;
      getBusyMap: () => Promise<Record<string, string>>;
      getCreateStages?: () => Promise<import('./createStages').CreateStageInfo[]>;
      getCreateArgs?: (sessionId: string) => Promise<import('./createStages').CreateArgs | null>;
      onCreateStage?: (callback: (data: import('./createStages').CreateStageInfo) => void) => () => void;
      /** Is a turn running for this chat right now, and what has it produced? Lets a reloaded
       *  window adopt a turn that never stopped instead of resending the question. */
      peekTurn?: (sessionId: string) => Promise<{ live: boolean; messageId: string | null; text: string; startedAt: number | null }>;
      /** 同一轮只许一条重发路径（main `resendLedger.ts`）：发起前先问主进程 */
      resendGate?: (sessionId: string, messageId: string, origin: 'renderer-recover' | 'user-rerun', opts?: { claim?: boolean }) => Promise<{ verdict: 'granted' | 'main-owned' | 'held' | 'answered' | 'started'; sameId: boolean; status: string }>;
      /** `liveTurn`：主进程这会儿正在跑原来那条的一轮（例如它自己的自动重发已经交出去了） */
      resendNote?: (sessionId: string, messageId: string, origin: 'renderer-recover' | 'user-rerun', newId?: string) => Promise<{ ok: boolean; liveTurn?: boolean }>;
      resendRelease?: (sessionId: string, messageId: string, origin: 'renderer-recover' | 'user-rerun') => Promise<{ ok: boolean }>;
      /** 这条会话的斜杠命令表（后端推过的原样那份），窗口重载后靠它补回来。 */
      sessionCommands?: (sessionId: string) => Promise<{ commands: any[] }>;
      onDisconnected: (callback: (data?: any) => void) => () => void;
      onSessionReady: (callback: (data: { sessionId: string; projectId?: string }) => void) => () => void;
    };
  }
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  attachments?: AttachedFile[];
  toolCalls?: ToolCall[];
  /** Present on a user message injected mid-turn via _session/steer:
   *  'pending' = written, awaiting the agent's next tool boundary;
   *  'consumed' = the agent folded it into the running turn;
   *  'failed' = `acp:steer` refused it — shown in red with "send next / back to input"
   *  (`steerError` is the reason), never silently queued. */
  steer?: 'pending' | 'consumed' | 'failed';
  steerError?: string;
  timestamp: number;
  /** Pasted blobs referenced by `[ 粘贴 #N · M 行 ]` placeholders in content. */
  pastes?: { seq: number; lines: number; chars: number; path: string }[];
  /** KiroLex 自己对你说的话（主进程 noteInSession 落盘时带的标记），不是你的提问 —— 见 `main/kirolexNote`。 */
  kirolex?: true;
  /** 这句 KiroLex 提示的中英两版 —— 显示时按界面语言挑（`pickVariant`）；没有就显示 `content`。 */
  variants?: { zh: string; en: string };
  /** 这句 KiroLex 提示的「类型:对象[→结果]」—— 相邻同类的几条并成一条「×N」（`noticeMerge`）。 */
  noteGroup?: string;
  /** 从盘上读回来时，折叠进这条用户消息的追加指令各段（`content` 已含它们）—— 只用来拆开显示，见 `steerSplit`。 */
  steerParts?: { id: string; content: string; ts: number }[];
  /** 助手消息：这一轮最后一次真实工具调用开始时正文的长度（主进程落盘时记的）—— 判「把工具调用写成了文字」只看这之后（`main/textToolCall.ts`）。 */
  toolTailFrom?: number;
  /** 助手消息：回的是哪一条用户消息 / 是不是正常收尾的完整回复（主进程落盘时记的，发送去重按它认"答过了"，见 `main/promptDedupe.ts`）。
   *  只是原样带着 —— 读回来、整份重写时都不能丢。 */
  replyTo?: string;
  replyComplete?: true;
  /** 模型向用户的一次提问（提问卡片，`main/elicitation.ts`）。这种消息正文是空的，在这一轮的回复气泡里画成卡片。 */
  question?: QuestionCard;
  /** 助手消息：这一轮的真实消耗（主进程一轮结束时记的，`main/turnUsage.ts`）—— 没有就回退到估算 */
  turnUsage?: TurnUsage;
  /** 助手消息：这一轮派出去的 kiro 原生子代理（名字 / 任务 / 状态 / 它自己的正文和思考）—— 调用按 `childSessionId` 对上（`subagentGroups.ts`） */
  subagents?: TurnSubagent[];
  /** 只活在界面里：排队那条发出去时这一次插进来的气泡的记号 —— 发送失败只撤它，不撤原来就在的同 id 历史（`queueRetry.removeOptimistic`）。 */
  sendToken?: string;
}

export interface ToolCall {
  toolCallId: string;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed';
  content?: string;
  /** ACP tool kind (read/edit/execute/search/...) — drives the icon. */
  kind?: string;
  /** Absolute file paths this tool touched (ACP tool_call.locations[].path). */
  locations?: string[];
  /** File diffs carried by the tool call (ACP content blocks of type 'diff'). */
  diffs?: FileDiff[];
  /* 只有 Claude Code / Codex 的调用带（`main/toolTrace.ts`，和落盘的 StoredToolCall 同名） */
  toolName?: string;
  input?: string;
  parentToolCallId?: string;
  startedAt?: number;
  endedAt?: number;
  /** 命令类 MCP 工具的完整命令 / label（`main/toolTrace.ts` 的 commandTraceFields，kiro 也带） */
  command?: string;
  label?: string;
  /** kiro 原生子代理的调用：那个子代理自己的 ACP session id（主进程 `acp:update` 带的 childSessionId） */
  childSessionId?: string;
}

export interface FileDiff {
  path: string;
  oldText?: string;
  newText: string;
}

/** A single entry of the agent's execution plan (ACP `plan` update). */
export interface PlanEntry {
  content: string;
  priority?: 'high' | 'medium' | 'low';
  status?: 'pending' | 'in_progress' | 'completed';
  /** Current task in the persisted checklist; normally the in_progress entry. */
  current?: boolean;
}

export interface AttachedFile {
  id: string;
  name: string;
  path: string;
  isImage?: boolean;
  preview?: string; // thumbnail data URL for image attachments
}

/** 控制入口发来的一条：`report` 在决定走哪条路的那一刻告诉主进程（`sent` / `steer` / `queued` + 消息 id）。 */
interface ControlSendCtx {
  report: (r: { routed: 'sent' | 'steer' | 'queued'; messageId: string; steerFailed?: string }) => void;
  /** 消息 id 带哪种来源标记：`ctl` = 经控制入口（标「经控制入口发送」），`xs` = 别的会话经 session_send（显示「📨 来自会话」） */
  origin: MarkOrigin;
}
export type ControlSendReply =
  | { ok: true; routed: 'sent' | 'steer' | 'queued'; messageId: string; steerFailed?: string }
  | { ok: false; status: number; error: string };

export interface QueuedMessage {
  id: string;
  /** DISPLAY text: keeps `[ 粘贴 #N · M 行 ]` placeholders so the queue card stays
   *  readable. `pastes` carries the real content for delivery. */
  content: string;
  attachments: AttachedFile[];
  pastes?: PastedBlock[];
  createdAt: number;
  /**
   * 这一条是**从磁盘恢复**的（上一次窗口关掉/刷新时它还在排队）。
   *
   * 标记的用处是不让它抢跑:重启之后所有会话都是空闲的,而排空规则「空闲就发」原本假设你正坐在这儿 ——
   * 那会变成一次无人看着的发送。带标记的条目只在两种情况下发:那个会话的回合还在跑(队列本来就在等它),
   * 或者你把那个会话打开了(你在看着)。发出去或者被你编辑过之后,这个标记就没有意义了。
   */
  restored?: boolean;
  /**
   * 会话正在**后台重建历史**时按的普通 Enter（不能 steer 进那个隐藏的 priming 轮）。
   * 它不显示成普通排队卡片，而是标「重建历史中，结束后发送」；排在普通排队之前（`steerRoute.withAfterRebuild`），
   * 重建一结束就作为下一条单独发出。放进队列结构里是为了复用落盘和排空，不是"排队"。
   */
  afterRebuild?: boolean;
  /** 这一批发失败、放回了队头：重试时原样（同一批、同一个 messageId）再发，见 `queueRetry.pickQueuedBatch`。 */
  retryBatch?: RetryBatch;
  /** 交给适配器却没轮到、放回来的那条原来的消息 id（主进程 pendingHandoffs）—— 重启恢复时据此不再放回第二遍 */
  fromHandoff?: string;
  /**
   * **编辑重跑等超时进队列的那张**：它要覆盖的原来那条用户消息的 id（`rerunWait.queuedRerunTarget`）。
   * 发这张时才分叉后端（Claude / Codex）、截记录；跟着卡片落盘、重启恢复，取消卡片就没了，别的卡片不会消费它。
   */
  rerunOf?: string;
  /**
   * **等你决定、不自动发**（sendOutbox.QueueHold，第 7 轮）：没发出去且窗口刷新了 / 会话归档了 / 正在循环。
   * 卡片照常显示（原文、附件、粘贴块都在）并标出原因，点卡片上的「发送」才发；排空遇到队头是它就不动这条会话。
   */
  held?: QueueHold;
}

/** 远程会话的同步状态（`docs/DESIGN_remote_sessions.md`）。 */
export interface Session {
  id: string;
  title: string;
  model: string;
  /** Named kiro-cli agent for this session. Undefined = kiro_default. */
  kiroAgent?: string;
  /** 哪个引擎跑这条会话。Undefined = kiro（所有老会话）。 */
  engine?: 'kiro' | 'claude' | 'codex';
  /** Tool approvals for this session. Undefined legacy sessions default to Bypass. */
  permissionMode?: 'auto-approve' | 'ask';
  /** Write-once memory-scoping label (design §4/§6.4). Undefined = unassigned. */
  projectId?: string;
  /** Pinned sessions sort to the top of their group. */
  pinned?: boolean;
  /** 记录里的 `migratedFrom`：这条会话是从哪条（几条）旧会话 id 合并过来的（跨会话上下文的关联据此跟到新 id） */
  migratedFrom?: string | string[];
  /** 「在其他电脑上同步」开着（主进程 s3Pull.ts）：自动合并其他电脑上同一条会话的新消息。缺省关 = 只备份 */
  crossDevice?: boolean;
  /** 手动改过名（记录里有 titleChangedAt）：自动起标题不再动它，哪怕名字以 New Chat 开头 */
  titleManual?: boolean;
  /**
   * WHAT THIS CHAT IS FOR, when it is not a conversation the user started.
   *
   * `'skill'` marks the transient sessions a skill canvas brings with it (注册 / 改结构): they exist to argue
   * about one structure and are closed when it is registered or the canvas is shut. The marker is what makes
   * that closing safe — without it the rule would reap whichever chat happened to be underneath.
   * Persisted with the rest of the index in `ui-state.json`, so no new file.
   */
  /**
   * 这个会话是干什么的 —— **持久化在记录里**(`SessionRecord.purpose`),不再只活在内存。
   *
   * `skill`      注册/修改 flow 时那个临时画布会话
   * `flow-main`  某个 flow 的主会话:删不掉、不回收、不干业务
   * `main`       旧的 project 级主会话,只为识别并降级它而保留
   */
  purpose?: 'skill' | 'main' | 'flow-main' | 'flow-worker';
  /** `flow-main` 属于哪个 flow。标题是给人看的,这个才是身份 */
  flow?: string;
  /**
   * **这条会话跑在哪台机器上**（`undefined` = 本地）。给人看的短名字，不是整串 `user@host`。
   *
   * 侧栏常驻一个徽标：任何时候都不该去猜"这一轮是在哪台机器上跑的"
   * （`docs/DESIGN_remote_sessions.md`）。
   */
  remoteHost?: string;
  /**
   * 同一台机器在设置里的 **id**（`listDurableSessions` 带出来的；本地 = undefined）—— 审计 10b：
   * 分叉 / 复制一条远程会话要在同一台机器上建，显示名不能拿来建会话。
   */
  remoteId?: string;
  /** 记录里的那台机器在设置里已经找不到了（删掉了）—— 分叉时据此明说，不换机器。 */
  remoteMissing?: boolean;
  /**
   * 还没发过消息的分叉会话（`pending_*`）首条消息要用的机器：`''` = 明确是本机，没有这个字段 = 没记过。
   * 记在行上是因为行整份落盘 —— 分叉后没发消息就重启，靠它找回机器，而不是退回新会话默认机器（审计 10b）。
   */
  forkRemoteId?: string;
  /**
   * **这条会话在哪棵树上干活**（记录为准；没归项目的会话是它自己的会话目录）。
   *
   * 会话界面上常驻显示它 ——「工作目录这个东西放到右侧会话」。远程会话尤其需要：远端只看得见
   * 被镜像的那一个目录，所以"它读哪棵树"不该是要靠猜的事。
   */
  localDir?: string;
  /** 侧栏的 ☁ 占位才有（已移到云端，本机没有记录；见 offloadView.ts）。真会话永远没有这一项。 */
  offloaded?: OffloadedMark;
  /** User-archived: hidden from the main list into a collapsible Archived group. */
  archived?: boolean;
  folderId?: string | null; // legacy — retained for back-compat, no longer surfaced
  lastMessage?: string;
  timestamp: number;
  /** 最近活跃（最后一条对话消息的 ts）—— 主进程拥有（记录的 `lastActivityAt`，经水化和 `session:activity` 推送来），侧栏按它排序（sessionOrder.ts） */
  lastActivityAt?: number;
}

export interface SessionFolder {
  id: string;
  name: string;
  collapsed: boolean;
}

export interface Settings {
  /** 聊天字号（px）：只管聊天内容区的字。整窗放大缩小是 `uiZoom`。 */
  fontSize: number;
  /** 界面缩放，整数百分比（80～200，一档 10，默认 100），整窗按比例缩放，见 `uiZoom.ts`。 */
  uiZoom: number;
  /** Font stack for all UI/chat text. Empty = system default. */
  fontFamily: string;
  /** Font stack for code blocks and file paths. Empty = built-in mono stack. */
  monoFontFamily: string;
  /** 主题：深色 / 浅色 / 跟随系统（prefers-color-scheme）。缺省 = 深色（和以前一样）。见 `main/themeConfig.ts`。 */
  theme?: 'dark' | 'light' | 'system';
  /** 深色时 / 浅色时用哪个主题（内置预设或 theme.json 里的自定义主题 id，见 `main/themeConfig.ts` 的 THEME_PRESETS）。缺省 = KiroLex 深色 / 浅色。 */
  themeDark?: string;
  themeLight?: string;
  /** 文字对比度：标准 / 高（次要那三档文字提亮或加深）。 */
  contrast?: 'standard' | 'high';
  /** 强调色（#rrggbb），空 = 主题默认。只换 --accent / --accent-hover / --accent-soft，不动引擎色和权限风险色。 */
  accentColor?: string;
  /** 「在其他电脑上同步外观」（主题 / 对比度 / 强调色 / 字体 / 字号 + theme.json；uiZoom 不同步）。缺省开。 */
  syncAppearance?: boolean;
  mergeQueuedMessages: boolean;
  /**
   * 「上下文到 X% 时自动压缩」（设置 → 会话）。默认关；开着时只在一轮结束、会话空闲时发引擎的压缩命令
   * （`main/contextReminder.ts` 的 `stepAutoCompact`），做完在会话里留一条 KiroLex 提示。
   */
  autoCompactContext?: boolean;
  /** 自动压缩阈值（%），50–90，默认 75（`AUTO_COMPACT_DEFAULT_PCT`）。 */
  autoCompactPct?: number;
  /**
   * 「本机工具输出上限」（KB，设置 → 会话）：local_bash 等交给模型的输出超过它就截成头 + 尾，完整的落盘。
   * 16–128，默认 24（`main/toolOutputLimits.ts`）。主进程从 ui-state 里直接读（`localMcp.ts` 的 `outputCapBytes`）。
   */
  toolOutputKb?: number;
  /**
   * 记忆设置「每轮都完整注入（旧行为）」：默认关 = 只在首轮 / 压缩后 / 记忆变了 / 每隔 N 轮完整注入，其余轮次只带规则部分。
   * 主进程从 ui-state 里直接读（sendPromptOnce 的 planInjection，见 main/injectionCadence.ts）。
   */
  memoryFullEveryTurn?: boolean;
  /** 每隔几轮完整注入一次记忆，4–20，默认 8（`MEMORY_FULL_INTERVAL_DEFAULT`）。 */
  memoryFullInterval?: number;
  /** After a restart, automatically RESEND an unanswered prompt when its chat is opened. */
  recoverInterruptedTurns: boolean;
  /** 被非人为原因打断（执行器死了、重启、看门狗）的那一轮最多自动重发几次。0 = 不重发。默认 10。 */
  autoRetryMax?: number;
  /**
   * 启动时自动连接哪些会话（projectActivity.ts `startupWarmPrefs`）：默认 'recent' = 最近 N 天用过的、没归档的全连，
   * 不限 project；'lastProject' = 旧行为，只上一个活跃的 project + 未分组。
   */
  startupWarmMode?: 'recent' | 'lastProject';
  /** recent 模式的 N 天，1–30，默认 7（`IDLE_DAYS`）。 */
  startupWarmDays?: number;
  /** recent 模式下同一台远程机器启动时最多连几条，1–64，默认 8（`REMOTE_WARM_PER_HOST_DEFAULT`）。 */
  startupWarmPerHost?: number;
  /**
   * 重启后恢复界面状态 —— 左侧会话栏收没收起、各组折叠、comment 模式和每份文件里的 comment 标记。
   * 关了只活过窗口 reload（见 `uiRestore`）。默认开。
   */
  restoreUiState?: boolean;
  /** 按引擎区分强调色（Kiro 紫 / Claude Code 橙 / Codex 青绿，只用在几个小元素上，见 `engineTheme.ts`）。默认开；关 = 统一强调色。 */
  engineAccents?: boolean;
  /** 聊天区的「📦 N」胶囊和它弹出的产出浮层（OutputsPopover.tsx）。默认开；关 = 胶囊不出现。 */
  showOutputs?: boolean;
  /** Auto-fold 💭 thinking segments once thinking finishes (default on). */
  autoFoldThinking: boolean;
  /** Auto-fold 🔧 tool segments once the tool call finishes (default on). */
  autoFoldTools: boolean;
  /** Split-view grid, "<rows>x<cols>". Caps how many chats can be shown at once. */
  splitGrid: SplitGrid;
  /**
   * 界面语言。放在 `Settings` 里而不是单独一个 ui-state 键：持久化和「改了立刻生效」都是
   * 现成的（settings 是 React state，一变整棵树重渲染），而语言正是渲染输入。
   */
  language: Lang;
}

export type SplitGrid = '1x1' | '1x2' | '2x1' | '2x2';

export const SPLIT_GRIDS: Record<SplitGrid, { rows: number; cols: number; capacity: number }> = {
  '1x1': { rows: 1, cols: 1, capacity: 1 },
  '1x2': { rows: 1, cols: 2, capacity: 2 },
  // Two stacked full-width chats: better than 1x2 for long transcripts and wide
  // diffs, where horizontal room matters more than vertical.
  '2x1': { rows: 2, cols: 1, capacity: 2 },
  '2x2': { rows: 2, cols: 2, capacity: 4 },
  // 1x3 / 2x3 removed: three columns leave each pane too narrow to be usable at
  // this window size, so 2x2 is the real maximum. Saved values of the retired
  // grids fall back to 2x2 (see loadSettings).
};

const DEFAULT_SETTINGS: Settings = { fontSize: 12, uiZoom: UI_ZOOM_DEFAULT, fontFamily: '', monoFontFamily: '', theme: 'dark', contrast: 'standard', accentColor: '', themeDark: 'kirolex-dark', themeLight: 'kirolex-light', syncAppearance: true, mergeQueuedMessages: false, autoCompactContext: false, autoCompactPct: AUTO_COMPACT_DEFAULT_PCT, toolOutputKb: TOOL_OUTPUT_DEFAULT_KB, memoryFullEveryTurn: false, memoryFullInterval: MEMORY_FULL_INTERVAL_DEFAULT, autoFoldThinking: false, autoFoldTools: true, recoverInterruptedTurns: true, autoRetryMax: 10, restoreUiState: true, engineAccents: true, splitGrid: '1x2', language: 'zh' };

/** One open file in the viewer. Content and view state live PER TAB so switching
 *  back restores exactly what you were looking at. */
export interface FileTab {
  id: string;
  path: string;
  /** 当初点开时给的路径（可能是相对的）—— `path` 读完会换成解析后的绝对路径，判重要两个都比 */
  requestedPath?: string;
  content: string;
  truncated?: boolean;
  binary?: boolean;
  image?: boolean;
  dataUrl?: string;
  /** Show raw source instead of rendered markdown / highlighted code. */
  raw?: boolean;
  /** The file changed on disk while this tab was in the BACKGROUND. Re-read when it
   *  is next activated, rather than re-reading every open tab on every save: a build
   *  can rewrite a dozen files a second, and only the visible one is being looked at. */
  stale?: boolean;
  /** The file is no longer on disk (deleted or renamed away). Kept as a tab so the
   *  content stays readable, but labelled -- silently showing a stale copy of a file
   *  that no longer exists is worse than saying so. */
  gone?: boolean;
  /**
   * **哪条会话该负责改这份文件** —— 打开这个标签页时那条会话，钉在标签页上。
   *
   * 「确认一下侧栏的每个 tab 知道应该由哪个会话改写，而不是随意飘移到其他没有上下文的会话」。
   * 审阅的「✓ 确认」是在会话里改的，而 `currentSessionId` 是**此刻选中的**那条 —— 你在 A 里做出这份文件、
   * 打开它、去 B 看了一眼，回来提一条意见，那条意见就发给了 B。B 没见过这份文件。
   * 所以钉住：从哪条会话打开，就由那条会话改、以它的名义写回（相对路径也按它解析）。
   * 空的（没有会话时打开的）就不给「✓ 确认」和「提交」。
   */
  ownerSessionId?: string;
  /** 这份是远程会话那台机器上的文件（本机没有）—— 预览顶上给「⇩ 复制到本机」 */
  remote?: boolean;
  remoteHost?: string;
  /** 「⇩ 复制到本机」失败的原因（显示在那颗按钮旁边） */
  copyError?: string;
  /**
   * 这份文件在盘上最后一次变化（或者被手动刷新）的时间 —— **deck 的预览靠它重取**。文本那侧一直会自动更新
   * （正文就是 `content`）；deck 的 PDF 和讲稿是 `ReviewPane` 自己取的，不推这一下屏幕上还是旧那十四页。
   */
  changedAt?: number;
  /** 重启后开回来、还没读过盘的标签（内容空着）—— 切到它时才读（见 `restoreSessionTabs`） */
  unread?: boolean;
  /**
   * 文件在 **KiroLex 外**被改了、还没重新加载（什么时候发现的）—— 标签顶上出提示条「重新加载 / 忽略」，正文先留着旧的。
   * KiroLex 自己的写入不走这里（直接更新 + 标改动，见 `externalChange.ts` / `main/writeOrigin.ts`）。重新读一次就清掉。
   */
  external?: number;
  /** 原文件多大 / 最后修改时间（`workspace:read` 给的；预览只读了前 512KB 时靠它们判断大文件变没变） */
  size?: number;
  mtimeMs?: number;
  /** 预览被截断（>512KB）但原文件不超过 2MB 时的整份正文 —— 只给「改了哪里」做 diff 用，显示的仍是 `content` */
  fullText?: string | null;
}
/** Cap: an image tab holds a base64 data URL (up to 25 MB each), so unbounded tabs
 *  would balloon renderer memory. Oldest non-active tab is evicted first. **每条会话各算各的**（见 `addSessionTab`）。 */
const MAX_FILE_TABS = 12;
const OPEN_TABS_KEY = 'kirolex-open-file-tabs';
/** 右侧文件 / comment 栏最窄多宽。 */
const FILE_PANEL_MIN = 320;
/** 拖宽右侧栏时**会话区至少留多宽** —— 再窄输入框和消息就没法用了（见 `fileViewerMax`）。
 *  取 240：Mac 笔记本 1440～1512 宽的屏上 review 栏要能拉得更宽（原来 420 时只能拉到 780～850 左右）。 */
const CHAT_MIN_WIDTH = 240;
const SPLIT_SESSION_KEY = 'kirolex-split-session';
/** 每个会话排着的后续消息 —— 落盘，因为它们是你已经按过回车的东西（见 `queuesBySession`） */
const QUEUES_KEY = 'kirolex-queues';
/** 排空合并时只合到第一张「等你决定」的卡片之前（sendOutbox.sendableHead）—— 那张不跟着别的一起发出去 */
function queuedBatch<T extends { held?: QueueHold }>(queue: T[], merge: boolean): T[] { return baseQueuedBatch(sendableHead(queue), merge); }
/** Dragged split-pane proportions. Shape-keyed inside the value, see `splitShape`. */
const SPLIT_SIZES_KEY = 'kirolex-split-sizes';
/** Stable empty collections: a pane with none of these keeps referential
 *  identity across renders, so React can skip re-rendering it. */
const EMPTY_FILES: AttachedFile[] = [];
const EMPTY_QUEUE: QueuedMessage[] = [];
/** Shared, so a pane with nothing to show does not get a NEW array every render --
 *  which would look like new content to every memo below it. */
const EMPTY_MESSAGES: Message[] = [];
const EMPTY_PLAN: any[] = [];
const EMPTY_COMMANDS: any[] = [];
const EMPTY_LINKS: any[] = [];
/** Stable no-op for the monitor pane's inert handlers (a fresh arrow function
 *  per render would defeat any memoisation of the pane). */
const NOOP: any = () => {};

/** File types the in-app viewer can never render usefully — hand these straight
 *  to the OS default application instead of opening a dead "cannot preview" tab.
 *  Images are deliberately absent: the viewer shows them inline. */
const SYSTEM_APP_EXTS = new Set([
  // documents
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'xlsm', 'ppt', 'pptx',
  'odt', 'ods', 'odp', 'rtf', 'pages', 'numbers', 'epub', 'mobi',
  // archives / disk images
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'dmg', 'pkg', 'iso',
  // audio / video
  'mp3', 'wav', 'flac', 'aac', 'm4a', 'ogg', 'opus',
  'mp4', 'mov', 'm4v', 'avi', 'mkv', 'webm', 'wmv', 'flv',
  // design / binary assets
  'psd', 'ai', 'sketch', 'fig', 'xd', 'blend', 'heic', 'tiff', 'tif', 'raw',
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  // executables / stores
  'app', 'exe', 'msi', 'deb', 'rpm', 'so', 'dylib', 'dll', 'class', 'jar',
  'sqlite', 'sqlite3', 'db', 'parquet', 'xlsb', 'pyc', 'wasm',
]);

function needsSystemApp(p: string): boolean {
  const name = baseName(p);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  return SYSTEM_APP_EXTS.has(name.slice(dot + 1).toLowerCase());
}

/**
 * 能在侧栏逐行写意见的文件 —— Markdown 和纯文本。
 * 代码文件不在内：它们按行渲染会丢掉语法高亮，而且"让会话改一行代码"该走正常对话，不是批注。
 */
/**
 * 路径本身就说明了主人的那种 —— 会话自己的目录 `~/.kirolex/sessions/<id>/…`。
 * 给没存主人的旧标签兜底（存主人是后来才加的，见 `OPEN_TABS_KEY` 那段）。
 */
export function ownerFromPath(p: string): string | undefined {
  const m = /[\\/]\.kirolex[\\/]sessions[\\/](s_[\w-]+)[\\/]/.exec(String(p || ''));
  return m ? m[1] : undefined;
}

function isReviewableText(p: string): boolean {
  return /.(md|markdown|mdown|mkd|mdx|txt|text)$/i.test(String(p || '').trim());
}

/** Files whose preview should be RENDERED markdown rather than raw source. */
function isMarkdownPath(p: string): boolean {
  return /\.(md|markdown|mdown|mkd|mdx)$/i.test(String(p || '').trim());
}

// Syntax highlighting for the file/report viewer. Extension -> highlight.js
// language. Anything not listed falls back to plain text (never a wrong grammar,
// which mangles the output worse than no highlighting).
const VIEWER_LANGS: Record<string, string> = {
  json: 'json', jsonc: 'json', json5: 'json', map: 'json',
  yaml: 'yaml', yml: 'yaml',
  toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', env: 'ini',
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
  c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php', swift: 'swift',
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
  sql: 'sql', graphql: 'graphql', gql: 'graphql',
  xml: 'xml', html: 'xml', htm: 'xml', svg: 'xml', plist: 'xml',
  css: 'css', scss: 'scss', less: 'less',
  diff: 'diff', patch: 'diff',
  dockerfile: 'dockerfile', tf: 'hcl', hcl: 'hcl',
  csv: 'plaintext', tsv: 'plaintext', log: 'plaintext', txt: 'plaintext',
};

function viewerLangFor(p: string): string | null {
  /* 用 `baseName`：Windows 路径上 `split('/')` 回的是整条路径，
     于是 `^dockerfile$` / `^makefile$` 永远匹配不上（那两种文件丢高亮） */
  const name = baseName(String(p || '').trim());
  if (/^dockerfile$/i.test(name)) return 'dockerfile';
  if (/^(makefile)$/i.test(name)) return 'makefile';
  const ext = (name.includes('.') ? name.split('.').pop() || '' : '').toLowerCase();
  const lang = VIEWER_LANGS[ext];
  return lang && lang !== 'plaintext' ? lang : null;
}

/** Pretty-print JSON so a minified config/report is actually readable. Returns
 *  null when the text isn't valid JSON (partial preview, JSONL, trailing commas),
 *  in which case the original text is shown untouched. */
function prettyJson(text: string): string | null {
  const t = (text || '').trim();
  if (!t || !/^[[{]/.test(t)) return null;
  try {
    const formatted = JSON.stringify(JSON.parse(t), null, 2);
    return formatted && formatted !== t ? formatted : null;
  } catch {
    return null;
  }
}

/** Highlighted HTML for a file preview, or null to fall back to plain text. */
function highlightForViewer(path: string, text: string): { html: string; lang: string; prettified: boolean } | null {
  const lang = viewerLangFor(path);
  if (!lang) return null;
  // 512 KB previews would make highlight.js chew for seconds; keep the UI snappy.
  if (text.length > 200_000) return null;
  const pretty = lang === 'json' ? prettyJson(text) : null;
  const source = pretty ?? text;
  try {
    const { value } = hljs.highlight(source, { language: lang, ignoreIllegals: true });
    return { html: value, lang, prettified: !!pretty };
  } catch {
    return null;
  }
}

function loadSettings(): Settings {
  try {
    const saved = uiGet('kirolex-settings');
    if (saved) {
      const merged = { ...DEFAULT_SETTINGS, ...JSON.parse(saved) } as Settings;
      // A previously-saved grid that no longer exists (e.g. 3x3) must not leave
      // the app with an undefined capacity.
      // A saved 1x3 / 2x3 (both retired) lands here and becomes 2x2, the new maximum.
      if (!SPLIT_GRIDS[merged.splitGrid]) merged.splitGrid = '2x2';
      // 存量 settings 里没有 language；坏值也一律退回中文（见 normalizeLang）
      merged.language = normalizeLang(merged.language);
      // 存量 settings 里没有 uiZoom → 100%；坏值 / 越界的也规整回范围（见 normalizeUiZoom）
      merged.uiZoom = normalizeUiZoom(merged.uiZoom);
      // 外观三项：坏值退回默认（见 themeConfig.ts）
      merged.theme = normalizeThemeChoice(merged.theme);
      merged.themeDark = normalizeThemeId(merged.themeDark, 'dark');
      merged.themeLight = normalizeThemeId(merged.themeLight, 'light');
      merged.contrast = normalizeContrast(merged.contrast);
      merged.accentColor = normalizeAccent(merged.accentColor);
      merged.autoCompactContext = merged.autoCompactContext === true;
      merged.autoCompactPct = normalizeAutoCompactPct(merged.autoCompactPct);
      merged.toolOutputKb = normalizeToolOutputKb(merged.toolOutputKb);
      merged.memoryFullEveryTurn = merged.memoryFullEveryTurn === true;
      merged.memoryFullInterval = normalizeMemoryFullInterval(merged.memoryFullInterval);
      /* 旧版设置里的「外部修改时：提示 / 自动重新加载」这一项已经去掉（外部修改总是实时更新）—— 读到就丢掉，不报错 */
      delete (merged as Settings & { externalFileChange?: unknown }).externalFileChange;
      return merged;
    }
  } catch {}
  return DEFAULT_SETTINGS;
}

function saveSettings(settings: Settings) {
  try {
    uiSet('kirolex-settings', JSON.stringify(settings));
  } catch {}
}

const isMac =
  typeof navigator !== 'undefined' &&
  navigator.platform.toUpperCase().includes('MAC');
/** Windows / Linux：系统白标题栏去掉了（见主进程 createWindow），这里自己画一条深色的、可拖动的。 */
const isWinFrame = typeof navigator !== 'undefined' && !isMac;


const App: React.FC = () => {
  /*
    **标题条：最大化时自动隐藏** ——「能让上面这个程序框自动隐藏吗」。窗口是无边框的（主进程 frame: false），
    最大化 / 全屏时标题条收起、不占高度；鼠标碰到屏幕顶边（那条 4px 的感应带）它滑下来，离开 600ms 后收回。
    还原成普通窗口时一直显示（要靠它拖动窗口）。
  */
  const [winMaxed, setWinMaxed] = useState(false);
  const [titlebarShown, setTitlebarShown] = useState(false);
  const titlebarHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!isWinFrame) return;
    const off = (window as any).kiroApi?.onWindowMaximized?.((d: { maximized: boolean; height: number }) => {
      if (d?.height) document.documentElement.style.setProperty('--win-titlebar-height', `${d.height}px`);
      setWinMaxed(!!d?.maximized);
      setTitlebarShown(false);
    });
    return () => { try { off?.(); } catch { /* 卸载 */ } };
  }, []);
  /* 兜底：主进程可能漏掉 unmaximize（远程桌面重连、贴靠……），winMaxed 卡在 true 时普通窗口就没了标题条 ——
     窗口重新拿到焦点 / 页面重新可见时问一次真实状态，对不上就纠正 */
  const winMaxedRef = useRef(winMaxed);
  winMaxedRef.current = winMaxed;
  useEffect(() => {
    if (!isWinFrame) return;
    const syncWinState = (): void => {
      void (window as any).kiroApi?.windowState?.()?.then((r: { maximized: boolean; height: number } | undefined) => {
        if (!r || typeof r.maximized !== 'boolean') return;
        if (r.maximized === winMaxedRef.current) return;
        if (r.height) document.documentElement.style.setProperty('--win-titlebar-height', `${r.height}px`);
        setWinMaxed(r.maximized);
        setTitlebarShown(false);
      }, () => { /* 查不到就保持原样 */ });
    };
    const onVisible = (): void => { if (document.visibilityState === 'visible') syncWinState(); };
    window.addEventListener('focus', syncWinState);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', syncWinState);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);
  const revealTitlebar = useCallback(() => {
    if (titlebarHideTimer.current) { clearTimeout(titlebarHideTimer.current); titlebarHideTimer.current = null; }
    setTitlebarShown(true);
  }, []);
  const scheduleHideTitlebar = useCallback(() => {
    if (titlebarHideTimer.current) clearTimeout(titlebarHideTimer.current);
    titlebarHideTimer.current = setTimeout(() => setTitlebarShown(false), 600);
  }, []);
  const windowControl = (action: 'minimize' | 'toggle-maximize' | 'close') => {
    void (window as any).kiroApi?.windowControl?.(action).then((r: any) => { if (r && typeof r.maximized === 'boolean') setWinMaxed(r.maximized); });
  };
  const {
    status,
    hydrated,
    noteSessionError,
    errorBySession,
    clearSessionError,
    realIdForPending,
    sessions,
    currentSessionId,
    messages,
    isStreaming,
    streamingIds,
    attachedSessionIds,
    busyBySession,
    createStages,
    createStagesLoaded,
    retryCreateSession,
    usageBySession,
    usageOf,
    rebuildContext,
    cancelAutoResend,
    takeOrphanSteers,
    recoveringIds,
    turnOutcomeOf,
    interruptedSessionIds,
    rerunOffers,
    unsentSessionIds,
    rerunInterruptedTurn,
    stopAndSwitchNow,
    stopCompactAndResend,
    connectingSessionIds,
    failedSessionIds,
    historyLoadingIds,
    paneViews,
    paneFallback,
    setPaneSessions,
    activeToolCall,
    subagents,
    activityStatus,
    turnStall,
    usage,
    plan,
    commands,
    permissionRequest,
    permissionRequests,
    connect,
    disconnect,
    forceStop,
    newSession,
    duplicateSession,
    retargetPendingSession,
    rerunFromMessage,
    setRerunQueueSink,
    rollbackToMessage,
    switchSession,
    taskListFor,
    taskListTick,
    warmSession,
    unfocusSession,
    deleteSession,
    forgetSessions,
    renameSession,
    autoTitleNotices,
    dismissAutoTitleNotice,
    markSessionPurpose,
    changeSessionModel,
    changeSessionAgent,
    changeSessionPermissionMode,
    pendingSwitches,
    pendingSwitchSince,
    cancelPendingSwitch,
    assignProject,
    moveSession,
    reorderSessions,
    archiveSession,
    projects,
    createProject,
    reorderProjects,
    renameProject,
    deleteProject,
    togglePin,
    setCrossDevice,
    clearConversation,
    resetSessionCredits,
    sendMessage,
    sendQueuedMessage,
    steerMessage,
    handOffMessage,
    addFailedSteer,
    takeFailedSteer,
    takeUnconsumedSteers,
    discardUnconsumedSteers,
    cancelStream,
    respondPermission,
    contextLinks,
    toggleContextSource,
    loopingIds,
    createSchedule,
    schedules,
    scheduleNow,
    pauseSchedule,
    cancelSchedule,
    setScheduleExpiry,
    approveSchedule,
    runScheduleNow,
    bgJobs,
    stopBgJob,
    requestStopBgJob,
    rerunBgJobHere,
    stopLoop,
    restoredInputDraft,
    consumeRestoredInputDraft,
  } = useAcp();

  // Attachments are PER SESSION: with several composers on screen at once, one
  // shared list would let a file dropped on pane A be sent from pane B.
  const [attachedBySession, setAttachedBySession] = useState<Record<string, AttachedFile[]>>({});
  const attachedFor = useCallback(
    (sid: string | null) => (sid ? attachedBySession[sid] || EMPTY_FILES : EMPTY_FILES),
    [attachedBySession],
  );
  const addAttachments = useCallback((sid: string | null, files: AttachedFile[]) => {
    if (!sid) return;
    setAttachedBySession((prev) => ({ ...prev, [sid]: [...(prev[sid] || []), ...files] }));
  }, []);
  const clearAttachments = useCallback((sid: string | null) => {
    if (!sid) return;
    setAttachedBySession((prev) => (prev[sid]?.length ? { ...prev, [sid]: [] } : prev));
  }, []);
  const attachedFiles = attachedFor(currentSessionId);
  // The user's last explicitly-chosen model, persisted so it survives restart
  // and is the fallback for new chats and 'auto'/legacy sessions -- instead of
  // always snapping back to the hardcoded default.
  // The literal must equal main's DEFAULT_MODEL (pinned by
  // tests/modelFallback.test.ts); it used to say 'claude-opus-4.6' while main
  // created sessions on 'claude-opus-5'.
  const [selectedModel, setSelectedModel] = useState(() => {
    try { return uiGet('kirolex-last-model') || 'claude-opus-5'; }
    catch { return 'claude-opus-5'; }
  });
  const [models, setModels] = useState<any[]>([]);
  /**
   * 每台机器一份模型清单（`kirolex-models:<机器>`）—— 详见下面 `refreshModels` 上面那段。
   * 声明放在这里是因为 `modelForNewChat`（新会话选模型）在那之前就要读它。
   */
  const [modelsByMachine, setModelsByMachine] = useState<Record<string, any[]>>({});
  const askedModels = useRef(new Set<string>());
  /** 型号清单（字符串）—— 注册对话框、Flow 面板、画布的节点详情共用同一份，都是下拉 */
  const modelNames = useMemo(
    () => models.map((model: any) => String(model.model_id || model.id || model)).filter(Boolean),
    [models],
  );
  const [kiroAgents, setKiroAgents] = useState<Array<{ name: string; isDefault: boolean; source: 'built-in' | 'global' | 'local' }>>(() => {
    try {
      const cached = JSON.parse(uiGet(AGENTS_CACHE_KEY) || '[]');
      return Array.isArray(cached) ? cached : [];
    } catch { return []; }
  });
  /**
   * **agent 列表按机器分** ——「对远程会话，那个机器人按钮显示的还是本地的 agent 列表，不是远程的」。
   *
   * kiro-cli 只认**它自己机器上** `~/.kiro/agents/` 里的 agent。拿本机那份给远程会话选，
   * 选中的名字在远端不存在 —— 而那条路有兜底（会退回默认 agent 并在会话里说一句），
   * 于是表现是"下拉里明明有，选了却静默换成了别的"。和模型清单同一个形状（`modelsByMachine`）。
   */
  const [agentsByMachine, setAgentsByMachine] = useState<Record<string, Array<{ name: string; isDefault: boolean; source: 'built-in' | 'global' | 'local' }>>>({});
  const askedAgents = useRef(new Set<string>());
  /**
   * 本机设了 kiro 启动命令没有（`kiroListsAllowed`，值在 `remoteTargets` 读到之后填）。没设就不去问本机 kiro 的
   * 模型 / agent 清单 ——「没有可用引擎时，不要在后台反复调 acp:list-models 去刷报错」。ref：两个 refresh 先于它声明。
   */
  const localKiroListsRef = useRef(false);

  const refreshAgents = useCallback(async (machine = 'local') => {
    const key = `${AGENTS_CACHE_KEY}${machine === 'local' ? '' : `:${machine}`}`;
    if (machine === 'local' && !localKiroListsRef.current) return;
    try {
      const data = await window.kiroApi.listKiroAgents(machine === 'local' ? undefined : machine);
      if (!data?.agents?.length) return;
      setAgentsByMachine((prev) => ({ ...prev, [machine]: data.agents }));
      if (machine === 'local') setKiroAgents(data.agents);
      try { uiSet(key, JSON.stringify(data.agents)); } catch {}
    } catch { /* 保留现有那份（内存里的或缓存里的） */ }
  }, []);



  /**
   * **空了就自己再去拉** —— 那次超时之后原来没有任何东西会重试。
   *
   * 只在**列表是空的**时候拉：那正是坏掉的那个状态（缓存也没有 = 第一次启动就撞上超时）。
   * 不无条件跟着 focus 拉是因为每次都要 spawn 一个 kiro-cli，而模型列表已经占了那一次 ——
   * 两个都跟着 focus 走，等于把启动风暴搬到每次切窗口。
   */
  useEffect(() => {
    if (kiroAgents.length) return;
    const again = () => { void refreshAgents(); };
    window.addEventListener('focus', again);
    window.addEventListener('online', again);
    return () => {
      window.removeEventListener('focus', again);
      window.removeEventListener('online', again);
    };
  }, [kiroAgents.length, refreshAgents]);
  // Per-session, NOT global: switching the model/Agent on one chat must never
  // grey out the selectors of another chat you switch to.
  const [switchingAgentIds, setSwitchingAgentIds] = useState<string[]>([]);
  const [switchingModelIds, setSwitchingModelIds] = useState<string[]>([]);
  const switchingAgent = !!currentSessionId && switchingAgentIds.includes(currentSessionId);
  const switchingModel = !!currentSessionId && switchingModelIds.includes(currentSessionId);
  const [showSettings, setShowSettings] = useState(false);
  /* ☁️ 备份自己一个弹窗（侧栏那颗 ☁️ 直接开它）—— 它是有状态、要回来看的东西，不是设置 */
  const [showBackup, setShowBackup] = useState(false);
  /* ☁️ 备份对话框打开时停在哪一页（设置 → 🔒 安全「打开备份设置」= 'settings'；侧栏 ☁️ = 默认） */
  const [backupTab, setBackupTab] = useState<'settings' | undefined>(undefined);
  /** 打开设置时停在哪一页（侧栏那个 ☁️ 直接落到备份页）。 */
  const [settingsTab, setSettingsTab] = useState<'machines' | undefined>(undefined);
  /** 打开设置时机器页直接进入「添加一台机器」（侧栏右键「运行位置 → ＋ 添加机器…」）。 */
  const [settingsNewMachine, setSettingsNewMachine] = useState(false);
  /* 机器页打开时选中「本机」：只有「打开 设置 → 机器 → 本机」那个入口会置上，关掉设置就清掉 —— 别的入口还是原来的默认选择 */
  const [settingsLocalMachine, setSettingsLocalMachine] = useState(false);
  useEffect(() => { if (!showSettings) setSettingsLocalMachine(false); }, [showSettings]);
  /**
   * 上一次备份的结果 —— 侧栏那个 ☁️ 用它上色和写 title。
   *
   * 主进程每跑完一轮就推一次（`s3:sync-done`），启动时再问一次 —— 否则刚打开的那段时间
   * 按钮是灰的，看起来像"没配过"，而实际上只是这一次运行还没同步过。
   */
  const [backupState, setBackupState] = useState<{ at: number; uploaded: number; error?: string } | null>(null);
  useEffect(() => {
    const api = (window as any).kiroApi;
    let alive = true;
    void api?.getS3Config?.().then((c: any) => { if (alive && c?.last) setBackupState(c.last); }).catch(() => {});
    const off = api?.onS3SyncDone?.((d: any) => setBackupState(d || null));
    return () => { alive = false; try { off?.(); } catch {} };
  }, []);
  const [executorCap, setExecutorCap] = useState<number>(0);
  useEffect(() => {
    window.kiroApi.getExecutorCap?.().then((n) => { if (n) setExecutorCap(n); }).catch(() => {});
  }, []);
  // Settings changes the cap live; reflect the new value in the sidebar N/cap
  // display without an app reload.
  useEffect(() => {
    const h = (e: Event) => {
      const c = (e as CustomEvent).detail?.cap;
      if (typeof c === 'number' && c > 0) setExecutorCap(c);
    };
    window.addEventListener('kirolex:executor-cap-changed', h as EventListener);
    return () => window.removeEventListener('kirolex:executor-cap-changed', h as EventListener);
  }, []);
  // Keep the Settings "confirm before delete" toggle in lockstep with the value
  // delete actually uses (persisted flag). handleDeleteSession reads the flag live
  // from localStorage, so re-hydrate the state whenever Settings opens to avoid the
  // toggle showing a stale value that disagrees with the real delete behavior.
  useEffect(() => {
    if (!showSettings) return;
    try { setSkipDeleteConfirm(uiGet('kirolex-skip-delete-confirm') === 'true'); } catch {}
  }, [showSettings]);
  const [showWorkspace, setShowWorkspace] = useState(false);

  const [showMemory, setShowMemory] = useState(false);
  /** 记忆编辑器开给哪条会话、落在哪一层 —— 横幅的「编辑」从某个窗格打开（分屏时不一定是当前会话） */
  const [memoryTarget, setMemoryTarget] = useState<{ sessionId?: string; projectId?: string; scope?: 'global' | 'project' | 'session' } | null>(null);
  /**
   * 会话内搜索（Cmd+F）**已经搬到每一格自己身上** —— 「哪个分屏的搜索应该显示在那个分屏中」。
   * 状态、命中计数、高亮都在 `ChatArea` 里（见那里的 `findOpen` 那一段），App 不再持有全局搜索状态：
   * 一个属于整个窗口的搜索条在分屏时说不清它在搜哪一格，而 `findInPage` 也确实在搜全部。
   */
  /**
   * 三层记忆的体积（字节），横幅的唯一依据。
   *
   * 全局层只有一份，所以按 `''` 这个空 key 存；项目层按 projectId（同项目下每条会话付的是同一笔
   * 钱，压一次全都受益）；会话层按 sessionId。三个写入时机 —— 每轮注入后主进程推送、切会话时按需
   * 取一次、MemoryDialog 关闭后重取 —— 合起来保证「你自己清理完横幅就消失」，不用等下一轮对话。
   */
  const [memoryBytes, setMemoryBytes] = useState<{
    global: number;
    project: Record<string, number>;
    session: Record<string, number>;
  }>({ global: 0, project: {}, session: {} });
  /** 正在压缩的层（`scope:id`），避免连点发出两条一样的提示词。 */
  const [compactingMemory, setCompactingMemory] = useState<string | null>(null);
  /**
   * A FIX ROUND IN FLIGHT: which session to watch for the corrected structure.
   *
   * Only watched after asking, never continuously — a canvas opened from the browser must not silently
   * adopt whatever JSON happens to be further up that conversation. `seen` is the reply text already
   * consumed, so one answer is applied once.
   */
  const fixWatch = useRef<{ sessionId: string; seen: string } | null>(null);
  const [fixNote, setFixNote] = useState<string | null>(null);

  /**
   * THE RUN WINDOW ASKS FOR A CHAT — 「执行状态要在普通对话 UI 里看得见」.
   *
   * A run has no conversation of its own; each step runs in one. Clicking a step over there brings this
   * window forward on that chat, which is where what it actually said can be read.
   */
  useEffect(() => {
    const off = window.kiroApi.onFocusSessionRequest?.((payload: { sessionId: string }) => {
      if (!payload?.sessionId) return;
      void switchSession(payload.sessionId);
    });
    return () => { if (typeof off === 'function') off(); };
  }, [switchSession]);

  /**
   * 两件事一次算完：每个 project 有多少次运行（拖拽规则用），以及**哪个会话在为哪个 flow 的哪一步干活**。
   *
   * 后者是 tag 的新位置 —— project 不拥有 flow，worker 会话才真的属于某个 flow（「flow的tag就应该落在会话上」）。
   */
  /* 各 project 的工作目录：菜单要显示当前值，起会话要用它当 cwd（`cwdFor` 另有缓存） */
  useEffect(() => {
    void (async () => {
      const names = Array.from(new Set(sessions.map((s) => (s.projectId || '').trim()).filter(Boolean)));
      const out: Record<string, string> = {};
      for (const name of names) {
        const res = await window.kiroApi.projectGetWorkspace?.(name);
        const dir = String(res?.workspace || '').trim();
        if (dir) out[name] = dir;
      }
      setProjectWorkspaces(out);
    })();
  }, [sessions]);
  /**
   * 每条 flow 会话自己那块画布 —— 「两个 flow 会话当然是两个不同的画布」/「这俩不应该是分开的画布吗」。
   *
   * 状态本身仍然只有一份（`studioDraft`/`studioStandalone`），这张表补的是「各自记着自己那份」：切到哪条会话
   * 就同步把它那份放回状态里，切走时它留在表里不受影响。写入点 = 所有装载入口 + 画布上的手改 + 会话吐出新
   * 结构；读取点 = 「聚焦即装载」那条 effect。
   */

  /**
   * 焦点指着一个已经不存在的会话时,回到新会话那一页 —— 而不是渲染一个空壳。
   *
   * 「没有任何页面被选中的情况下到了一个不知道是啥会话」的另一半:画布那条会话在关闭时会自己被回收
   * (`closeSkillSession`),而焦点还指着它 —— 于是聊天区拿一个已经没有记录的 id 去渲染,标题、模型、历史
   * 全是空的,看着就像「一个不知道是啥的会话」。pending_ 不算不存在:那是刚建、记录还没落地的一瞬间。
   */
  useEffect(() => {
    const id = currentSessionId;
    if (!id || String(id).startsWith('pending_')) return;
    if (sessions.some((s) => s.id === id)) return;
    setLastActiveSessionId(null);
    unfocusSession();
  }, [currentSessionId, sessions, unfocusSession]);
  /**
   * AUTO-PARSE the rewrite into the studio.
   *
   * There used to be a 360px rail beside the transcript whose only job was a 「解析最新回复」 button.
   * The canvas is the review surface, so the parse happens on its own the moment the turn produces
   * something parseable, and the studio opens — one fewer panel, and no step whose only purpose is to
   * ask permission to look at what just arrived.
   */
  const parsedRegRef = useRef<string>('');
  /**
   * Via a ref, like `focusSessionRef` and `queueMessageRef` above it: `handleSendMessage` is declared
   * several hundred lines below, and naming it here evaluates a const in TDZ during render — which has
   * blanked this renderer once already.
   */
  const sendMessageRef = useRef<((text: string, pastes?: PastedBlock[], sid?: string) => Promise<void>) | null>(null);
  /** The verdict of the 「导入的东西是否包含了原版全部信息」 turn, keyed by the fingerprint it judged. */
  /**
   * THE AUDIT VERDICT SURVIVES A RELOAD, and that is not a nicety.
   *
   * Both the verdict and the 「已经问过了」 guard lived in memory only, so every reload re-sent the comparison:
   * observed in one registration session — the same 30,093-character prompt four times, four model turns spent
   * re-deriving an answer already given. Keyed by fingerprint, so editing the structure still re-asks.
   */
  /*
    画布上那套「对比原文」已整体撤掉 —— 「为什么画布上面还有对比原文的字样，都说了放到提示词」。
    它原来是第二条对照实现（`flowAudit`）：结构校验一通过就**自动再往那条注册会话发一条核对提示词**，
    把回复里的 verdict 解析出来显示成「对过原文 / 对原文丢了 N 处」。现在这件事由改写那一轮的提示词
    自己负责（`buildRewritePrompt` 里的 CHECKING AGAINST THE PROSE IS YOUR JOB 段），所以这里不再
    发那一轮、不再解析、也不在画布上显示。`flowAudit.ts` 模块与它的测试保留，画布不再使用。
  */
  /** 上一次把校验报错发给会话时,结构是哪一版 —— 同一版只说一次(`shouldSendFix`) */
  const fixSentRef = useRef<string>('');
  /**
   * Why nothing appeared. A reply whose JSON is cut off (the real from-scratch reply came back at 38k
   * characters with a string left unterminated) used to be swallowed by a bare `catch` — the studio simply
   * never opened and there was nothing to read. Silence is the one unacceptable outcome.
   */
  const [regNote, setRegNote] = useState<string | null>(null);
  /** Phase 2 of from-scratch: extract the structure from the prose just written. Sent once per prose. */
  const extractSentRef = useRef<string>('');

  /** 这次运行里刚发出、可能还没落盘的那一条 —— 只防并发重发（判据在历史里，见 `shouldBrief`） */
  const briefingRef = useRef(new Map<string, string>());
  /**
   * 交底 —— 一个「改 flow」的会话在收到任何别的东西之前，先知道自己在改哪个 flow、当前结构长什么样、
   * 以及不要干别的。
   *
   * 三个入口共用一个:注册对话框现起的那个、从 Flow 面板打开已注册的、以及重启后恢复画布时复用/新起的。
   * 「这个应该和 flow 是不是创建了没关系」—— 所以这里不看注册状态,只看「这条对话是不是在服务某个 flow」。
   *
   * **只发一次,靠历史带回来** —— 「你直接嵌入到它的会话历史在第一个消息的时候发送不行吗」。这条消息就是这个
   * 会话的第一条,所以判据是它自己的 transcript(`shouldBrief`),不是内存记账:重启之后历史里已经有了,就不再发。
   * 为了让那份历史真的回到上下文里,这类会话显式走 `primeMode: 'full'` —— 默认的 snapshot 恢复只逐字带回
   * 最近 18000 字(`main/index.ts` 的 `SNAPSHOT_RECENT_CHARS`),第一条消息在长对话里会掉出去,那样「只发一次」
   * 就变成了「静默失效」。flow 编辑会话本来短,全量重放的代价可以接受。
   *
   * 走 `sendMessageRef`(即 `handleSendMessage`)而不是裸 IPC:新起的会话此刻可能还没 attach,那条路会排队并在
   * 接上时排空 —— 注册那一处的注释里已经因为这个踩过一次。
   *
   * **`mode: 'text'` 是给注册路径的**,它必须把交底和改写提示词**合成一条**发出去 —— 「我新注册的一个 flow
   * 附加了一个 pdf,但 flow 会话里却找不到这个 pdf」。分两条发的实测后果(会话 `s_1786944564517_j0xa91`):
   *   05:29:31.804 `prompt received busy=undefined`  ← 交底
   *   05:29:31.813 `prompt received busy=true`       ← 改写提示词,9ms 后到,会话已占用
   *   05:29:35.194 `prompt done`（**只有一次**）
   * 第二条被当成 steer 吞掉,模型只看到交底,回的是「等你把原文发给我后再提取」—— 而附件路径就写在那条改写
   * 提示词里。所以注册路径拿文本自己拼,一条消息只产生一次 prompt。
   */

  /**
   * 启动清扫收掉的无主 worker 会话 —— 从侧栏摘掉。
   *
   * 不接这个事件的话，磁盘上已经进回收站的会话还会留在列表里，点进去是空的，要到下次启动才消失。
   * 复用 `forgetSessions`（删 flow run 的级联也是用它）。
   */
  useEffect(() => {
    const off = window.kiroApi.onSessionsPurged?.(({ sessionIds }) => {
      if (Array.isArray(sessionIds) && sessionIds.length) forgetSessions(sessionIds);
    });
    return () => { off?.(); };
  }, [forgetSessions]);

  /** 主进程每轮注入后播报的体积。压缩那一轮结束，下一轮就带回新数字，横幅随之消失。 */
  useEffect(() => {
    const off = window.kiroApi.onMemoryBytes?.((b) => {
      setMemoryBytes((prev) => ({
        global: b.global,
        project: b.projectId && prev.project[b.projectId] !== b.project
          ? { ...prev.project, [b.projectId]: b.project }
          : prev.project,
        session: b.sessionId && prev.session[b.sessionId] !== b.session
          ? { ...prev.session, [b.sessionId]: b.session }
          : prev.session,
      }));
    });
    return () => { off?.(); };
  }, []);

  /**
   * 打开就能看到 —— 只靠上面那条推送的话，横幅要等你先发一轮对话才出现，而那一轮已经付过钱了。
   *
   * 依赖的是**当前会话所属的 project**：切到别的项目就取那个项目的数。MemoryDialog 关闭时也重取
   * 一次，这样你在里面手动删完内容，回来横幅立刻就没了，不用等下一轮。
   */
  const currentProjectId = sessions.find((s) => s.id === currentSessionId)?.projectId;
  useEffect(() => {
    let alive = true;
    void window.kiroApi.memoryBytes?.(currentProjectId || undefined, currentSessionId || undefined)
      .then((b) => {
        if (!alive || !b) return;
        setMemoryBytes((prev) => ({
          global: b.global,
          project: currentProjectId ? { ...prev.project, [currentProjectId]: b.project } : prev.project,
          session: currentSessionId ? { ...prev.session, [currentSessionId]: b.session } : prev.session,
        }));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [currentProjectId, currentSessionId, showMemory]);
  /* 切会话 / 换项目时换监视对象：这几个文件在 KiroLex 外被改写，横幅也跟着刷新（失败就只靠每轮推送） */
  useEffect(() => {
    void window.kiroApi.watchMemory?.(currentProjectId || undefined, currentSessionId || undefined)?.catch(() => {});
  }, [currentProjectId, currentSessionId]);

  /**
   * 点【压缩】：先备份，再把那句固定提示词当成**可见的用户消息**发出去。
   *
   * 可见而不是隐藏注入 —— 压缩是破坏性操作，你得能看到它在做什么、能中途打断、transcript 里有痕迹。
   * 走 `sendMessageRef` 而不是裸 IPC，理由和上面那几处一样：会话此刻可能还没 attach，那条路会排队。
   */
  const compactMemory = useCallback(async (
    scope: MemoryScope, sid: string, projectId?: string,
  ) => {
    const key = `${scope}:${scope === 'project' ? projectId : scope === 'session' ? sid : ''}`;
    if (!sid || compactingMemory) return;
    setCompactingMemory(key);
    try {
      // 备份失败就不发提示词：宁可什么都不做，也不要在没有退路的情况下让模型重写这个文件。
      const backup = await window.kiroApi.backupMemory?.(scope, projectId, sid);
      if (!backup?.ok) { console.warn(`[kirolex] ${scope} 记忆备份失败，压缩已取消`); return; }
      const mem = await window.kiroApi.readMemory?.(projectId, sid);
      const filePath = scope === 'global' ? mem?.globalPath
        : scope === 'project' ? mem?.projectPath
        : mem?.sessionPath;
      if (!filePath) return;
      // 字节数从 `memoryBytes` 取，不用字符串 `.length` —— 那是**字符**数，中文会低估三倍，而提示词
      // 里报的体积和横幅上显示的必须是同一个数。
      const b = await window.kiroApi.memoryBytes?.(projectId, sid);
      await sendMessageRef.current?.(
        compactMemoryPrompt({ scope, filePath, bytes: b ? b[scope] : 0 }),
        undefined,
        sid,
      );
    } finally {
      setCompactingMemory(null);
    }
  }, [compactingMemory]);
  const [showSkill, setShowSkill] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [logsText, setLogsText] = useState('');
  // Log viewer opens at the newest tail; older lines load on scroll-up.
  const [logsLimit, setLogsLimit] = useState(500);
  const [logsLoadingOlder, setLogsLoadingOlder] = useState(false);
  const logsPreRef = useRef<HTMLPreElement>(null);
  const logsHasMoreRef = useRef(true);
  const LOGS_CHUNK = 500;
  // In-app file viewer (internal "browser"): file links/paths open here, not the OS.
  // File viewer TABS. Was a single object, so every click replaced the open file —
  // losing scroll position, the rendered/raw choice, and any way back without
  // re-finding the link in chat. Each tab now owns its own content and view state.
  /*
    **按会话分开**（sessionFileTabs.ts）—— 所有会话的标签都在 `allFileTabs` 这一张表里（按 id 改内容、盘上变化都照旧），
    每个只归打开它的那条会话（`ownerSessionId`）；预览栏只显示**当前会话**（分屏时 = 获得焦点那一格）名下的那几个，
    各会话各记自己的当前标签。所以标签的主人就是你正看着的会话 —— 原来切到 B 还挂着 A 开的文件，
    在 B 里提交批注，改写却在 A 里跑，B 里什么都没发生。
  */
  const [allFileTabs, setFileTabs] = useState<FileTab[]>([]);
  const [activeTabBySession, setActiveTabBySession] = useState<Record<string, string>>({});
  const fileTabs = useMemo(() => tabsForSession(allFileTabs, currentSessionId), [allFileTabs, currentSessionId]);
  const activeFileTabId = activeTabOf(allFileTabs, activeTabBySession, currentSessionId);
  const setActiveTabFor = useCallback((key: string, id: string | null) => {
    setActiveTabBySession((prev) => withActive(prev, key, id));
  }, []);
  /** 切当前会话的标签（点标签、⌘1..9） */
  const setActiveFileTabId = useCallback((id: string | null) => setActiveTabFor(tabKeyOf(currentSessionId), id), [currentSessionId, setActiveTabFor]);
  /** 预览栏此刻跟着哪条会话 —— `openFileInApp` 判断要不要把藏着的栏放出来（后台会话开文件不弹） */
  const fileViewSessionRef = useRef<string | null>(currentSessionId);
  fileViewSessionRef.current = currentSessionId;
  const activeTabBySessionRef = useRef<Record<string, string>>({});
  activeTabBySessionRef.current = activeTabBySession;
  /*
    **阅读位置按内容锚点记**（「为什么每次切回会话它会复原回第一页」）：（会话, 文件）→ 视口顶边落在第几页 + 页内比例 / 第几块 + 块内比例
    （`zoomAnchor.ts` 的 `ReadAnchor`），不记像素 —— 缩放比、预览栏宽度、「修订 | 最终效果」、修订视图 ↔ 页面视图一换，像素就不是那一处了。
    **单独落盘**（ui-state 的 `READ_ANCHOR_STORE`，不跟着「开着哪些标签」走）：关掉标签 / 关掉预览栏只是不再开着，
    重启之后再打开那份文件照样回到原处；开着的标签存档里也带一份（旧版本读得懂）。切会话、关开预览栏、重启都按它回去。
  */
  const [readAnchorsAtStart] = useState(() => readAnchorStore(uiGet(READ_ANCHOR_STORE)));
  const readAnchorRef = useRef<Record<string, ReadAnchor>>(readAnchorsAtStart);
  /** 旧存档里的像素位置（标签 id → scrollTop）：那份文件还没有锚点时兼容回退（`restoreScroll`），不再写新的 */
  const legacyScrollRef = useRef<Record<string, number>>({});
  /**
   * **什么时候记阅读位置、什么时候按它换算回去**（`ReadPositionKeeper`）：用户在滚 / 预览自己跳之后的滚动记成新位置；
   * 用户点了界面上的东西（切显示模式 / 视图、拖栏宽）之后的滚动不记、等就绪事件按锚点换算回去；就绪事件来时用户正在滚 / 刚跳就暂缓，
   * 停下来补做（不丢）。`reapplyReadRef` = 补做 / 换算的那一下（下面的 effect 里接上）。
   */
  const reapplyReadRef = useRef<() => void>(() => {});
  const [readKeeper] = useState(() => new ReadPositionKeeper(() => reapplyReadRef.current()));
  /** 正在把某个标签滚回原处（见 `restoreToAnchor` / `restoreScroll`）—— 那期间程序自己滚出来的位置不算数，不记。 */
  const scrollRestoreStopRef = useRef<(() => void) | null>(null);
  /** 标签 id → 主进程判成 KiroLex 写的那一版的内容哈希；下一次读这个标签时核对（`refreshFileTab`），读完就清掉 */
  const verifyHashRef = useRef<Record<string, string>>({});
  /** 开回上次的标签之后推一下：当前标签可能没变（id 一样），但它的位置刚从存档里填进来，得再滚一次。 */
  const [scrollRestoreTick, setScrollRestoreTick] = useState(0);
  /** 滚动停下几百毫秒才写盘（见 `persistOpenTabs`）—— 每滚一下都写 ui-state 是白花的磁盘。 */
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Mirrors of the tab state, so the disk-change listener does not have to be torn
   *  down and re-registered on every tab edit (which would drop events mid-save). */
  /** 所有会话的标签（不只是当前会话的） */
  const fileTabsRef = useRef<FileTab[]>([]);
  fileTabsRef.current = allFileTabs;
  const activeFileTabIdRef = useRef<string | null>(null);
  activeFileTabIdRef.current = activeFileTabId;
  const fileBodyRef = useRef<HTMLDivElement | null>(null);
  /**
   * 滚动容器**此刻挂着的那个节点** —— 进 state 是为了让"滚回原处"在它重新挂上时再跑一次。
   * 预览栏藏着时它根本不在（见 `fileViewerHidden`）：藏着重启、开回标签那一下没地方滚，展开时标签 / 内容都没变，
   * 只靠 ref 的话就再也不会滚回去了。
   */
  const [fileBodyNode, setFileBodyNode] = useState<HTMLDivElement | null>(null);
  const setFileBody = useCallback((node: HTMLDivElement | null) => {
    fileBodyRef.current = node;
    setFileBodyNode(node);
  }, []);
  const fileViewer = fileTabs.find((t) => t.id === activeFileTabId) || null;
  /* 正在读的文件按会话数（后台会话读文件不让你这边的预览栏显示「读取中」）；开回来还没读的当前标签也算 */
  const [loadingBySession, setLoadingBySession] = useState<Record<string, number>>({});
  const bumpFileLoading = useCallback((key: string, by: number) => {
    setLoadingBySession((prev) => {
      const n = Math.max(0, (prev[key] || 0) + by);
      const next = { ...prev };
      if (n) next[key] = n; else delete next[key];
      return next;
    });
  }, []);
  const fileViewerLoading = !!loadingBySession[tabKeyOf(currentSessionId)] || !!fileViewer?.unread;
  /**
   * 文本文件在不在 comment 模式 —— 默认**关**。关着的时候一个按钮都不渲染，纯粹读文档；开着才出现每行
   * 右边那个 💬 / ✕ 和最下面那块。默认关是因为大多数时候你只是想看一眼。
   */
  /*
    **按文件记，不是全局一个开关** ——「comment 模式会改变所有现在打开的文件，这个按钮应该只影响当前文件」。
    原来是一个布尔：在 A 打开 comment，切到 B、C 也全是 comment 模式。现在是"哪些路径开着"，按钮只拨当前这份；
    跟着「重启后恢复界面状态」一起记（见 `uiRestore`）。
  */
  const [commentingPaths, setCommentingPaths] = useState<string[]>(() => {
    const saved = restoreGetJson<unknown>('kirolex-commenting-paths');
    return Array.isArray(saved) ? saved.map(String) : [];
  });
  useEffect(() => {
    restoreSet('kirolex-commenting-paths', commentingPaths.length ? JSON.stringify(commentingPaths) : null);
  }, [commentingPaths]);
  const commenting = !!fileViewer && commentingPaths.includes(fileViewer.path);
  const toggleCommenting = () => {
    const at = fileViewer?.path;
    if (!at) return;
    setCommentingPaths((cur) => (cur.includes(at) ? cur.filter((p) => p !== at) : [...cur, at]));
  };
  // Markdown files render formatted by default; the toggle shows the raw source.
  const fileViewerRaw = !!fileViewer?.raw;
  /**
   * 焦点在不在右侧预览栏里（点过它，或者焦点落在它里面的元素上）—— 在的话 Ctrl/Cmd+F 归预览栏自己的搜索条，
   * 聊天格让出（`findSuspended`）。点回聊天区、侧栏等任何别处就还给聊天格。判据见 `previewFind.ts`。
   */
  const [focusInPreview, setFocusInPreview] = useState(false);
  useEffect(() => {
    const onFocusTarget = (event: Event) => setFocusInPreview(isInPreview(event.target));
    window.addEventListener('pointerdown', onFocusTarget, true);
    window.addEventListener('focusin', onFocusTarget, true);
    return () => {
      window.removeEventListener('pointerdown', onFocusTarget, true);
      window.removeEventListener('focusin', onFocusTarget, true);
    };
  }, []);
  /**
   * **预览栏原地缩放**（2026-12-25「review 现在无法缩放」，`previewZoom.ts`）—— 按（会话, 文件）记住（ui-state，重启还在），
   * 新打开的文件没有记录 = 适合宽度。Word / PPT / PDF 页面视图、修订流式视图、文本 / Markdown 共用这一个比例：
   * PDF 按 比例 × 适合宽度 重画 canvas（`PdfView` 从 `PreviewZoomContext` 拿），别的正文用 CSS zoom（`--pv-zoom`）。
   * 不弹放大层（第 7 轮去掉的那个不回来），点页面照旧是选字 / 批注。
   */
  const [previewZoomMap, setPreviewZoomMap] = useState<Record<string, number>>(() => readZoomStore(uiGet(PREVIEW_ZOOM_STORE)));
  const previewZoomAt = (key: string): ZoomValue => previewZoomMap[key] ?? 'fit';
  const previewZoomVal: ZoomValue = previewZoomAt(previewZoomKey(fileViewer?.ownerSessionId, fileViewer?.path || ''));
  const previewZoomFactor = zoomFactor(previewZoomVal);
  /** 停下来之后的比例 —— 连续滚轮缩放时 PDF 不每一帧都重画高清 canvas，停 200ms 再画（排版先跟手） */
  const [previewZoomDraw, setPreviewZoomDraw] = useState(previewZoomFactor);
  useEffect(() => {
    const timer = window.setTimeout(() => setPreviewZoomDraw(previewZoomFactor), 200);
    return () => window.clearTimeout(timer);
  }, [previewZoomFactor]);
  const previewZoomCtx = useMemo(() => ({ z: previewZoomFactor, draw: previewZoomDraw }), [previewZoomFactor, previewZoomDraw]);
  /** 事件监听里读的是此刻这份文件和它的比例（监听只挂一次） */
  const previewZoomStateRef = useRef<{ key: string; val: ZoomValue }>({ key: '', val: 'fit' });
  previewZoomStateRef.current = { key: fileViewer ? previewZoomKey(fileViewer.ownerSessionId, fileViewer.path) : '', val: previewZoomVal };
  const zoomSaveTimer = useRef<number | null>(null);
  /**
   * 缩放之后要把锚点滚回原处（下一次布局之后做，见下面的 layout effect）：`anchor` = 指针 / 视口中心底下的那一页 / 那个字
   * （`zoomAnchor.ts`），按它排好版之后的实际位置补偿；量不到才退回按倍数算（`px/py/ratio`）。
   */
  const zoomAnchorRef = useRef<{ host: HTMLElement; left: number; top: number; px: number; py: number; ratio: number; at: { x: number; y: number }; anchor: ZoomAnchor | null } | null>(null);
  /** 这一次连续缩放（滚轮 / 捏合）开头记的锚点 */
  const zoomGestureRef = useRef<{ host: HTMLElement; at: { x: number; y: number }; anchor: ZoomAnchor | null; time: number } | null>(null);
  /**
   * 改这份文件的缩放比。`at` = 指针位置（滚轮 / 捏合）：以它为锚，锚点下面那一点缩放前后不动；不给就以可见区域中心为锚。
   * 落盘晚 0.4 秒（连续滚轮缩放时不每一下都写 ui-state）。
   */
  const setPreviewZoom = useCallback((v: ZoomValue, at?: { x: number; y: number }) => {
    const { key, val } = previewZoomStateRef.current;
    if (!key) return;
    /* 缩放自己按指针 / 视口中心的锚点补偿（下面的 layout effect）：补偿出来的那一下滚动就是新的阅读位置，不按旧锚点拉回 */
    readKeeper.scrollInput();
    const ratio = zoomFactor(v) / zoomFactor(val);
    const body = fileBodyRef.current;
    if (body && ratio !== 1) {
      const host = scrollHostOf(body);
      const r = host.getBoundingClientRect();
      const px = at ? Math.min(Math.max(at.x - r.left, 0), host.clientWidth) : host.clientWidth / 2;
      const py = at ? Math.min(Math.max(at.y - r.top, 0), host.clientHeight) : host.clientHeight / 2;
      const point = { x: r.left + px, y: r.top + py };
      /*
        同一次连续滚轮 / 捏合（0.5 秒内、指针没挪）**沿用开头那一下记的锚点** —— 每一下都重新取的话，上一下换行之后
        指针底下已经是旁边的字了，几下累积下来就漂到别的行去。
      */
      const g = zoomGestureRef.current;
      const now = Date.now();
      const anchor = g && g.host === host && now - g.time < 500 && Math.abs(g.at.x - point.x) < 4 && Math.abs(g.at.y - point.y) < 4 && g.anchor
        ? g.anchor : captureZoomAnchor(host, point);
      zoomGestureRef.current = { host, at: point, anchor, time: now };
      zoomAnchorRef.current = { host, left: host.scrollLeft, top: host.scrollTop, px, py, ratio, at: point, anchor };
    }
    setPreviewZoomMap((cur) => {
      const next = writeZoomStore(cur, key, v);
      if (zoomSaveTimer.current) window.clearTimeout(zoomSaveTimer.current);
      zoomSaveTimer.current = window.setTimeout(() => { zoomSaveTimer.current = null; uiSet(PREVIEW_ZOOM_STORE, JSON.stringify(next)); }, 400);
      return next;
    });
  }, []);
  /*
    缩放后保持阅读位置：页宽 / 字号已经按新比例排好 —— 量锚点（那一页 / 那个字）此刻实际在哪，把它挪回原来在屏幕上的位置
    （页间距、页底工具不跟着缩放、正文重新换行都不影响）；锚点量不到才按倍数估。
  */
  useLayoutEffect(() => {
    const a = zoomAnchorRef.current;
    zoomAnchorRef.current = null;
    if (!a || !a.host.isConnected) return;
    const rect = a.anchor ? zoomAnchorRect(a.anchor) : null;
    const to = a.anchor && rect
      ? compensateScroll({ left: a.host.scrollLeft, top: a.host.scrollTop, at: a.at, fx: a.anchor.fx, fy: a.anchor.fy, rect })
      : anchorScroll(a);
    a.host.scrollLeft = to.left;
    a.host.scrollTop = to.top;
  }, [previewZoomFactor]);
  /*
    **Ctrl/⌘ + 滚轮、触控板捏合**（Electron 里是带 ctrlKey 的 wheel）：鼠标在预览栏里时缩放预览，以指针为中心 ——
    拦下来（preventDefault），不变成整个窗口的界面缩放，也不让页面跟着滚。一帧里来的几下攒在一起算一次。
  */
  useEffect(() => {
    const body = fileBodyNode;
    if (!body) return;
    let acc = 0;
    let frame = 0;
    let at = { x: 0, y: 0 };
    const onPreviewWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      acc += e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
      at = { x: e.clientX, y: e.clientY };
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const d = acc;
        acc = 0;
        setPreviewZoom(wheelZoom(previewZoomStateRef.current.val, d), at);
      });
    };
    body.addEventListener('wheel', onPreviewWheel, { passive: false, capture: true });
    return () => { body.removeEventListener('wheel', onPreviewWheel, true); if (frame) window.cancelAnimationFrame(frame); };
  }, [fileBodyNode, setPreviewZoom]);
  /**
   * Ctrl/⌘ + = / − / 0（主进程拦下转过来，见 `onUiZoomKey`）：**焦点在预览栏里**时给预览缩放（0 = 回到适合宽度），
   * 不在时返回 false —— 照旧是界面缩放。图片 / 二进制没有缩放。
   */
  /** 能缩放的预览：页面视图（PDF / Office 文件 —— 它们的 `binary` 也是真的，但走页面视图）、文本 / Markdown；图片、别的二进制没有 */
  const previewZoomable = (tab: { path: string; image?: boolean; binary?: boolean }) => !tab.image && (isDeckPath(tab.path) || !tab.binary);
  const previewZoomKeyRef = useRef<((action: 'in' | 'out' | 'reset') => boolean) | null>(null);
  previewZoomKeyRef.current = (action) => {
    if (!focusInPreview || !fileViewer || !previewZoomable(fileViewer)) return false;
    setPreviewZoom(action === 'reset' ? 'fit' : stepZoom(previewZoomVal, action === 'in' ? 1 : -1));
    return true;
  };
  const [settings, setSettings] = useState<Settings>(loadSettings);
  // App 自己在 <LangProvider> 外面（它就是那个 Provider 的父组件），useT() 在这里只会拿到默认的中文 ——
  // 所以 App 里的文案直接按 settings.language 取。身份随语言变，进了 useMemo/useCallback 依赖也会跟着重算。
  const t = useMemo(
    () => (key: string, vars?: Record<string, string | number>) => translate(settings.language, key, vars),
    [settings.language],
  );
  /** 给不该因换语言而重跑的 effect 用（例如排队消息的发送）：读到的永远是当前语言的 t。 */
  const tRef = useRef(t);
  tRef.current = t;
  /* 用量月预算到 80% / 100%（主进程 checkUsageBudget，各只推一次）：应用内提示条，不弹系统通知 */
  useEffect(() => (window as any).kiroApi?.onUsageBudgetAlert?.((a: any) => showToast(budgetAlertText(a, tRef.current))), []);

  /**
   * **已移到云端的会话**（☁ 占位，主进程 sessionOffload.ts）—— 只在侧栏并排画，不进 `sessions`。
   * 点开 / 右键「下载回本机」→ `offload:restore`（走 s3:restore 同一份实现）→ 侧栏对一遍磁盘 → 打开它。
   * 失败就说原因（网络 / 凭证 / 云端已没有），占位保留。同步移走了一批时提示一句（点一下就关）。
   */
  const settingsLangRef = useRef(settings.language);
  settingsLangRef.current = settings.language;
  const [offloadInfo, setOffloadInfo] = useState<{ placeholders: OffloadPlaceholderRow[]; keepLocal: string[]; enabled: boolean }>({ placeholders: [], keepLocal: [], enabled: false });
  const [offloadRestoring, setOffloadRestoring] = useState<Set<string>>(() => new Set());
  const offloadInfoRef = useRef(offloadInfo);
  offloadInfoRef.current = offloadInfo;
  const loadOffloaded = useCallback(async () => {
    try {
      const r = await (window as any).kiroApi?.offloadList?.();
      if (r) setOffloadInfo({ placeholders: Array.isArray(r.placeholders) ? r.placeholders : [], keepLocal: Array.isArray(r.keepLocal) ? r.keepLocal : [], enabled: !!r.enabled });
    } catch { /* 拿不到就不画占位 */ }
  }, []);
  useEffect(() => {
    void loadOffloaded();
    const api = (window as any).kiroApi;
    const off = api?.onOffloadChanged?.((d: any) => {
      void loadOffloaded();
      if (d?.moved > 0) {
        /* 侧栏对一遍磁盘：移走的那几条本机已经没有记录，从 sessions 里去掉，换成 ☁ 占位（同一个水化入口，不预热任何会话） */
        window.dispatchEvent(new CustomEvent('kirolex:sessions-restored', { detail: { ids: [], unarchived: [] } }));
        showToast(offloadSummary(d.moved, d.bytes, d.days, settingsLangRef.current));
      }
    });
    /* 设置里改了开关 / 天数：右键菜单那一项跟着变 */
    const offSync = api?.onS3SyncDone?.(() => { void loadOffloaded(); });
    return () => { try { off?.(); offSync?.(); } catch { /* 已解绑 */ } };
  }, [loadOffloaded]);

  /**
   * ONE summary per chat, computed HERE and handed to both surfaces.
   *
   * The banner above a transcript and the next-run time on a sidebar row are the same fact seen
   * from two places, so they must not each format it: two formatters is how a row and a banner
   * end up naming different times for one job. `sessionScheduleSummary` also decides what counts
   * as live (finished and cancelled jobs are not pending), so neither component filters jobs.
   *
   * Memoised on the job list plus the coarse clock (and the UI language) -- the countdown text
   * only changes when one of those does. Declared after `settings` because it reads the language.
   */
  const scheduleSummaryFor = useMemo(() => {
    const byId = schedulesBySession(schedules);
    const cache = new Map<string, ScheduleSummary | null>();
    return (sid: string | null): ScheduleSummary | null => {
      if (!sid) return null;
      if (!cache.has(sid)) cache.set(sid, sessionScheduleSummary(byId.get(sid) || [], scheduleNow, settings.language));
      return cache.get(sid) ?? null;
    };
  }, [schedules, scheduleNow, settings.language]);

  /**
   * 聊天顶部那张卡：还在跑的照旧；**一个都不跑了**、而其中有在别的电脑上跑完的（跨电脑同步），留一张「已结束」卡 ——
   * 不然执行者那台一结束，这边的卡就没了，看不到最后结果和结束原因。侧栏徽标不变（只管还在跑的）。
   */
  /** 「已结束」卡点过「✕ 收起」的（本机 ui-state，不同步；只隐藏卡片，不删任务）。 */
  const [scheduleDismissed, setScheduleDismissed] = useState<Record<string, number>>(() => parseBgDismissed(uiGet(SCHEDULE_DISMISSED_KEY), Date.now()));
  const dismissEndedSchedules = useCallback((ids: string[]) => {
    setScheduleDismissed((prev) => {
      const at = Date.now();
      const next = { ...parseBgDismissed(JSON.stringify(prev), at) };
      for (const id of ids) next[id] = at;
      uiSet(SCHEDULE_DISMISSED_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const scheduleBannerFor = useMemo(() => {
    const byId = schedulesBySession(schedules);
    const dismissed = new Set(Object.keys(scheduleDismissed));
    return (sid: string | null): ScheduleSummary | null => {
      if (!sid) return null;
      /* 「已结束」卡只在结束后 30 分钟内（按 20 秒一跳的 scheduleNow 重算，到点自己消失） */
      return scheduleSummaryFor(sid) ?? endedElsewhereSummary(byId.get(sid) || [], settings.language, { now: scheduleNow, dismissed });
    };
  }, [schedules, scheduleSummaryFor, settings.language, scheduleNow, scheduleDismissed]);

  /** 别的电脑上结束了的卡片点过「✕ 收起」的（本机 ui-state，不同步）。 */
  const [bgDismissed, setBgDismissed] = useState<Record<string, number>>(() => parseBgDismissed(uiGet(BG_DISMISSED_KEY), Date.now()));
  const dismissBgJob = useCallback((jobId: string) => {
    setBgDismissed((prev) => {
      const next = { ...parseBgDismissed(JSON.stringify(prev), Date.now()), [jobId]: Date.now() };
      uiSet(BG_DISMISSED_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  /** 别的电脑上结束了的卡片最多留 30 分钟：有这种卡片时每分钟重算一次顶部，到点自己消失。 */
  const [bgBannerNow, setBgBannerNow] = useState(() => Date.now());
  const hasEndedElsewhere = bgJobs.some((j) => j.elsewhere && j.state !== 'running');
  useEffect(() => {
    if (!hasEndedElsewhere) return;
    setBgBannerNow(Date.now());
    const timer = setInterval(() => setBgBannerNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [hasEndedElsewhere]);
  /** 每条会话还在跑的后台命令 / 监视 + 别的电脑上的（跨电脑同步来的，只读）（按会话缓存：没变就是同一个数组，ChatArea 的 memo 不白算）。 */
  const bgJobsFor = useMemo(() => {
    const cache = new Map<string, BgJobRow[]>();
    const dismissed = new Set(Object.keys(bgDismissed));
    return (sid: string | null): BgJobRow[] => {
      const key = sid || '';
      if (!cache.has(key)) cache.set(key, bannerBgJobs(bgJobs, sid, { now: bgBannerNow, dismissed }));
      return cache.get(key)!;
    };
  }, [bgJobs, bgBannerNow, bgDismissed]);
  /** 侧栏每行的 🔄：和顶部横幅同一套（本机在跑的 + 别的电脑上的，结束的 30 分钟规则 / 收起同上）。bg:changed 推送一来就重算 */
  const sidebarBg = useMemo(() => sidebarBgBySession(bgJobs, bgBannerNow, new Set(Object.keys(bgDismissed))), [bgJobs, bgBannerNow, bgDismissed]);
  /** 侧栏点 🔄：打开那条会话，并让它的顶部后台任务横幅展开（每点一次信号 +1） */
  const [bgExpand, setBgExpand] = useState<{ sid: string; n: number } | null>(null);
  /* 切到别的会话就作废：回来时横幅照常收起，不再自动展开 */
  const bgExpandFocusRef = useRef(currentSessionId);
  useEffect(() => {
    if (bgExpandFocusRef.current === currentSessionId) return;   // 只在焦点真的换了时判（点 🔄 那一下焦点可能还没切过去）
    bgExpandFocusRef.current = currentSessionId;
    setBgExpand((p) => (p && p.sid !== currentSessionId ? null : p));
  }, [currentSessionId]);

  /*
    **发起方顶部的「⏳ 等「X」回复（已等 N 分钟）」**：数据就是主进程的等待登记（session-calls.json，重启后照旧）；
    登记一变主进程就推一声，这里再取一遍。等待结束（回复 / 超时 / 取消 / 不等了）它就从列表里没了，标记跟着消失。
  */
  const [replyWatches, setReplyWatches] = useState<ReplyWatch[]>([]);
  const [replyNow, setReplyNow] = useState(() => Date.now());
  useEffect(() => {
    const load = () => {
      void window.kiroApi.replyWatches?.()
        .then((list) => { setReplyWatches(Array.isArray(list) ? list : []); setReplyNow(Date.now()); })
        .catch(() => { /* 取不到就不显示 */ });
    };
    load();
    const off = window.kiroApi.onReplyWatchesChanged?.(load);
    return () => { off?.(); };
  }, []);
  useEffect(() => {
    if (!replyWatches.length) return;
    const timer = setInterval(() => setReplyNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [replyWatches.length]);
  const replyWaitsFor = useMemo(() => {
    const titles = new Map(sessions.map((s) => [s.id, s.title]));
    return (sid: string | null) => (sid ? replyWaitBadges(replyWatches, sid, replyNow).map((b) => ({ ...b, toTitle: titles.get(b.to) || b.toTitle })) : []);
  }, [replyWatches, replyNow, sessions]);

  // --- Split view (1x1 … 3x3) -----------------------------------------------
  // The user CHECKS sessions in the sidebar; every checked session gets its own
  // fully interactive pane (own composer, queue, attachments, model). The
  // focused session is always shown, so unchecking everything returns to the
  // exact single-chat layout. Each pane stays live because useAcp mirrors those
  // sessions' streams into pane state.
  // focusSession is defined much further down; a dep on it here would be
  // evaluated during render and hit TDZ. Route through a ref instead.
  const focusSessionRef = useRef<(sid: string | null) => Promise<void>>(async () => {});
  /** Forward reference to handleQueueMessage, which is declared further down. Used
   *  so handleSendMessage can divert into the queue while a history rebuild owns
   *  the backend, without putting a later-declared const in a dependency array. */
  const queueMessageRef = useRef<((text: string, pastes?: PastedBlock[], paneSid?: string) => void) | null>(null);
  /**
   * 输入框交过来那条的消息 id，交给紧接着的那次 `queueMessageRef.current(...)`（同步调用，设完立刻用掉）：进了队列，卡片就用这个 id，
   * 和账本（sendOutbox）上那条对得上 —— 卡片落盘后按 id 划账，刷新时同 id 不重复放回。也让诊断日志里同一条消息从按键到发出都是一个 id。
   */
  const nextQueueIdRef = useRef<string | undefined>(undefined);
  /** 输入框交过来、最后进了队列的那几条（submitFromComposer 据此不划账：等卡片落盘之后由队列的落盘那段划） */
  const composerQueuedRef = useRef<Set<string>>(new Set());
  /** 主进程说「没发出去」的那几条（submitFromComposer 据此在账上标「等你决定」） */
  const composerHeldRef = useRef<Set<string>>(new Set());
  /** Same forward-reference pattern as queueMessageRef: handleSteerMessage is
   *  declared further down, and naming it in a dependency array up here would be
   *  evaluated during render and hit TDZ. */
  const handleSteerMessageRef = useRef<((text: string, pastes?: PastedBlock[], paneSid?: string, ctl?: ControlSendCtx, ledgered?: string) => Promise<void> | void) | null>(null);
  // The layout (which chat sits in which slot) IS remembered across restarts, so
  // reopening the app puts you back where you were. What must NOT happen is
  // re-filling slots when you merely switch the grid size on -- that is why the
  // grid-change effect below seeds only the current chat and leaves the rest
  // empty, while a restart restores the saved list verbatim.
  const [splitSessionIds, setSplitSessionIds] = useState<string[]>(() => {
    try {
      // Shared store, not origin-scoped localStorage: which chats sit in which pane
      // is layout state and was being lost on every dev/prod origin switch. The key
      // already existed in ui-state.json as a migration leftover that nothing read.
      const saved = JSON.parse(uiGet(SPLIT_SESSION_KEY) || '[]');
      return Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [];
    } catch { return []; }
  });
  /** 每个 project 挂着哪些 flow（从它的 run 推出来的）—— project 菜单里那一节 */
  const [projectFlowsMap, setProjectFlowsMap] = useState<Record<string, Array<{ flow: string; status: string; runId?: string }>>>({});
  /** 每个 project 已经移出的 flow —— 「不再使用」写在这里，它决定主会话能不能删 */
  const [detachedFlowsMap, setDetachedFlowsMap] = useState<Record<string, string[]>>({});
  /** 会话 → 它在为哪个 flow 的哪一步干活。左栏那面 flow tag 就是它 */
  /*
    聚焦一个 flow 的**主会话**就把这个 flow 的运行页摆出来 —— 「这个 run 的功能和修改或创建 flow 是不一样的，
    我需要有一些 run 的按钮」。主会话的职责是「这个 flow 在这个 project 的运行现场」，所以它下面该是运行页
    那套动作（开始运行 / 加 flow / 按新定义重开一次 / 打回 / 删这个 flow 的运行），而不是定义画布那套
    （指纹 / 校验通过 / 保存）。上面那条装载 effect 已经不再给它装画布，这条负责把该显示的东西摆上。

    **每次聚焦只摆一次，之后不再管这一页看的是哪个 run** —— 「切换不同的 flow 有问题哦，切换不过去」。
    第一版把 `runView` 放进依赖、又要求「这一页必须在看这个 flow 的运行」，于是它变成一条持续纠正的规则：
    你在带状上点另一个 flow（`onSwitchRun` → `setRunView`），焦点还在这条主会话上，它立刻判定「看错了」
    并拽回来 —— 表现就是切不过去。运行页看哪个 run 是**人的选择**，这条 effect 只负责「刚点进主会话时
    别让它空着」。

    不新建任何东西：这个 flow 在这个 project 一次运行都没有时什么都不做，那条会话走 `flowChatAlone`，
    把对话本身显示出来。
  */
  const mainRunOpenedRef = useRef<string>('');

  /**
   * 这条会话有没有**它自己那块**画布。判据是归属（`draftOwner`），不是「状态里有没有结构」——
   * 状态里那份可能是别的会话的。
   */
  const { rows: splitRows, cols: splitCols, capacity: splitCapacity } = SPLIT_GRIDS[settings.splitGrid] || SPLIT_GRIDS['1x2'];
  // The highlighted set IS the grid, in selection order. Empty set = classic
  // single-chat layout. Deriving panes from the focused chat instead was wrong:
  // focusing a highlighted chat then collapsed the grid back to one pane.
  const panes = useMemo(() => {
    const known = new Set(sessions.map((s) => s.id));
    const list = splitSessionIds.filter((id) => known.has(id)).slice(0, Math.max(1, splitCapacity));
    if (list.length) return list;
    return currentSessionId ? [currentSessionId] : [];
  }, [splitSessionIds, sessions, splitCapacity, currentSessionId]);
  /** The chat that was on screen when the split was emptied.
   *
   *  Closing the last pane drops the FOCUS (see toggleSplitSession: keeping it would
   *  refill the grid and render that chat full screen again), but the sidebar should
   *  still show where you were -- so the highlight is driven by this instead. It is
   *  only ever set by that one action and cleared the moment any chat is focused. */
  const [lastActiveSessionId, setLastActiveSessionId] = useState<string | null>(null);
  /** What the sidebar highlights: the focused chat, or the one we just left. Passed
   *  in place of `currentSessionId` so no new prop has to be threaded through the
   *  three sidebar components -- the row is genuinely "where you are", it just is not
   *  rendered in a pane right now. */
  const highlightSessionId = currentSessionId || lastActiveSessionId;
  useEffect(() => {
    if (currentSessionId && lastActiveSessionId) setLastActiveSessionId(null);
  }, [currentSessionId, lastActiveSessionId]);

  /** Split layout is driven by the setting, so a single chosen chat still renders
   *  as a grid (with the "add" strip) rather than silently collapsing to one chat.
   *
   *  With NOTHING assigned there is no grid to draw: closing the last pane lands on
   *  the ordinary opening screen (see the `panes[0] || currentSessionId` fallback in
   *  the render, which resolves to null once the focus is dropped too). The grid
   *  SETTING survives, so putting any chat back re-splits immediately -- that is the
   *  part that used to be destroyed, by rewriting splitGrid to '1x1'. */
  const splitActive = splitCapacity > 1 && splitSessionIds.length > 0;
  // Assigned chats share the space; unused capacity is just the slim strip.
  const paneCols = Math.max(1, Math.min(splitCols, panes.length));
  const paneRows = Math.max(1, Math.ceil(panes.length / paneCols));
  // Where the free slots actually are decides the strip's orientation: a partly
  // filled row means "to the right", a full row with rows to spare means "below".
  const hasRoom = panes.length < splitCapacity;
  const rowComplete = panes.length % splitCols === 0;
  const stripBelow = hasRoom && rowComplete && paneRows < splitRows;
  const stripRight = hasRoom && !stripBelow;
  /** Panes grouped into rows. The layout is nested flex (rows of panes), not one
   *  CSS grid: a grid forces every row to share the same column tracks, so the
   *  "add" strip had to become a full-height column down the whole right edge
   *  even when the only free cell was the bottom-right one. Rows own their own
   *  splits, which also makes each divider independently draggable. */
  const paneRowsOfPanes = useMemo(() => {
    const out: (string | null)[][] = [];
    for (let i = 0; i < panes.length; i += paneCols) out.push(panes.slice(i, i + paneCols));
    return out.length ? out : [[null]];
  }, [panes, paneCols]);
  /** Dragged sizes are stored per layout shape (one bucket each, see splitLayout.ts):
   *  a drag in one layout must not replace what you dragged in another. */
  const splitShape = `${paneRowsOfPanes.length}x${paneCols}:${panes.length}:${stripBelow ? 'b' : stripRight ? 'r' : '-'}`;
  const [splitSizes, setSplitSizes] = useState<SplitSizeStore | null>(() => {
    try {
      // Shared store, NOT localStorage. localStorage is origin-scoped and this app
      // has two renderer origins (file:// for a normal start, http://localhost:5173
      // in dev), so dragged pane proportions silently reset every time you switched
      // between `npm start` and `npm run dev:hot` -- the same class of loss that
      // already cost project groups, pins and archive flags.
      const saved = uiGet(SPLIT_SIZES_KEY);
      return saved ? JSON.parse(saved) : null;
    } catch { return null; }
  });
  // Live feature switches (main owns them; a Settings toggle re-renders here).
  const featureFlags = useFeatureFlags();
  const dragSplits = featureFlags.splitDragResize !== false;
  // This shape's own bucket, else carried from the latest drag: adding a pane must
  // not move the dividers that still describe the same structure. See activeSplitSizes.
  const activeSizes = useMemo(
    () => activeSplitSizes(splitSizes, splitShape, paneRowsOfPanes),
    [splitSizes, splitShape, paneRowsOfPanes],
  );
  const rowFlex = (r: number) => activeSizes?.rows?.[r] ?? 1;
  /** Flex per pane, per row. Panes divide their row between them: free capacity to the
   *  RIGHT of a row is a slim strip, while a fully free ROW reserves a real row's
   *  height. Both rules and their consequences live in splitLayout.ts, which is pure
   *  and covered by tests. */
  const paneFlexByRow = useMemo(() => computePaneFlex(paneRowsOfPanes, activeSizes), [paneRowsOfPanes, activeSizes]);
  const colFlex = (r: number, c: number) => paneFlexByRow[r]?.[c] ?? 1;
  /** Drag a divider: the two neighbours trade space, everything else holds still.
   *  Sizes are read from the DOM rather than from state so a fresh (all-equal)
   *  layout and an already-dragged one behave identically. */
  const handlePaneResizeStart = useCallback((
    e: React.MouseEvent,
    axis: 'col' | 'row',
    rowIndex: number,
    dividerIndex: number,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const handle = e.currentTarget as HTMLElement;
    const prev = handle.previousElementSibling as HTMLElement | null;
    const next = handle.nextElementSibling as HTMLElement | null;
    if (!prev || !next) return;
    const horizontal = axis === 'col';
    const startPos = horizontal ? e.clientX : e.clientY;
    const prevBox = prev.getBoundingClientRect();
    const nextBox = next.getBoundingClientRect();
    const prevSize = horizontal ? prevBox.width : prevBox.height;
    const nextSize = horizontal ? nextBox.width : nextBox.height;
    const total = prevSize + nextSize;
    // A pane narrower than this cannot show its composer controls.
    const MIN = horizontal ? 320 : 180;
    if (total < MIN * 2) return;
    let dragging = true;
    const onMouseMove = (ev: MouseEvent) => {
      if (!dragging) return;
      const delta = (horizontal ? ev.clientX : ev.clientY) - startPos;
      const newPrev = Math.max(MIN, Math.min(total - MIN, prevSize + delta));
      setSplitSizes((cur) => {
        // Build on the CARRIED sizes, not on an exact shape match: otherwise the
        // first drag after adding a pane would discard the proportions that were
        // just carried over and snap everything back to equal.
        const carried = activeSplitSizes(cur, splitShape, paneRowsOfPanes);
        const base = carried
          ? { shape: splitShape, rows: [...carried.rows], cols: carried.cols.map((row) => [...row]) }
          : {
            shape: splitShape,
            rows: paneRowsOfPanes.map(() => 1),
            cols: paneRowsOfPanes.map((row) => row.map(() => 1)),
          };
        while (base.rows.length < paneRowsOfPanes.length) base.rows.push(1);
        paneRowsOfPanes.forEach((row, r) => {
          if (!base.cols[r]) base.cols[r] = row.map(() => 1);
          while (base.cols[r].length < row.length) base.cols[r].push(1);
        });
        // Preserve the pair's combined share so untouched neighbours never move.
        const target = horizontal ? base.cols[rowIndex] : base.rows;
        const pairSum = (target[dividerIndex] ?? 1) + (target[dividerIndex + 1] ?? 1);
        const share = pairSum * (newPrev / total);
        target[dividerIndex] = share;
        target[dividerIndex + 1] = pairSum - share;
        return putSplitSizes(cur, base);
      });
    };
    const onMouseUp = () => {
      dragging = false;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, [splitShape, paneRowsOfPanes]);
  useEffect(() => {
    try {
      // An empty store must also clear storage, otherwise a reload restores
      // proportions that are no longer there.
      if (splitSizes && Object.keys(splitSizes).length) uiSet(SPLIT_SIZES_KEY, JSON.stringify(splitSizes));
      else uiRemove(SPLIT_SIZES_KEY);
    } catch {}
  }, [splitSizes]);


  /**
   * 哪些会话**不该占分屏格子** —— 判据只有一处，因为下面那条清理 effect 是按它摘人的。
   *
   * 入口有四个（手动切换、网格播种、领养、启动重建），每加一条路径就得记着再拦一遍；而「格子里不该有它」
   * 是个随时能检查的状态。所以这里不问它是怎么进来的：包括从 ui-state 恢复出来的存量，一律剔除。
   */
  const notForSplit = useCallback((id: string) => {
    if (!id) return true;
    const session = sessions.find((s) => s.id === id);
    /*
      归档的会话不进分屏 —— 「本来它应该在 archive 的时候被关掉，不知道为什么它又回到分屏了」。
      归档只是把 `archived: true` 写进记录，会话仍然留在 `sessions` 里，而 `panes` 只过滤「这条会话
      还存在吗」（known），所以归档过的那一格照旧渲染。加在这里而不是改 `panes`：下面那个清理 effect
      已经在按 `notForSplit` 摘人了，归档属于同一类「不该占格子」的会话，判据放在一处才不会再漏。
    */
    if (session?.archived) return true;
    /*
      **列表里没有这条会话 → 它不该占格子** —— 「为什么现在分屏选不了第二个会话了」。

      实测那次：`splitSessionIds` 里有一条 `s_…s1xgc0`，磁盘上有 record、`projectId` 是「周报」，
      但 transcript 是 **0 字节**（在 project 里点了 New Chat 没发过消息），所以它不进侧栏列表。
      于是那一格渲染不出任何东西、却照样占着容量：看起来只有一格，再点别的会话就把可见那一格顶掉。

      判据放在这里而不是 `panes`：`panes` 只管"渲染谁"，而容量是 `splitSessionIds` 算的 ——
      只改渲染的话那一格永远是空的。下面那条清理 effect 会按这个判据把存量剔掉。

      判据前面那个 `sessions.length` 是必须的：hydrate 完成之前 `sessions` 是空的，那时候"不在列表里"
      对**每一条**都成立，会把从 ui-state 恢复出来的分屏整个清空。
    */
    if (sessions.length > 0 && !session) return true;
    return false;
  }, [sessions]);

  /** 不该占格子的一律剔掉 —— 包括从 ui-state 恢复出来的存量（判据见 `notForSplit`）。 */
  useEffect(() => {
    if (!splitSessionIds.length) return;
    const keep = splitSessionIds.filter((id) => !notForSplit(id));
    if (keep.length !== splitSessionIds.length) setSplitSessionIds(keep);
  }, [splitSessionIds, notForSplit]);

  /* 「正在切去 ___」变了：会话头部的引擎 / 运行位置徽标跟着重画（switchingView.ts） */
  useSyncExternalStore(onSwitchingChange, switchingVersion);
  const toggleSplitSession = useCallback((id: string) => {
    if (notForSplit(id)) return;
    // Everything here runs in an event handler and reads state directly. Do NOT
    // move the setSettings call into a setSplitSessionIds updater: React can
    // replay updaters, and scheduling another update from inside one froze the
    // renderer and lost the selection.
    if (splitSessionIds.includes(id)) {
      const next = splitSessionIds.filter((x) => x !== id);
      if (next.length === 0) {
        // Closing the LAST pane empties the grid; it does not turn split off.
        // It used to set splitGrid '1x1', i.e. one action ("remove this pane")
        // silently changed the layout setting as well -- and getting back meant
        // re-picking the grid AND re-picking chats.
        //
        // The focus has to go with it: a chat that stays focused while no longer
        // assigned is immediately adopted back into a slot by the layout effects
        // below, AND the single-pane fallback would render it full screen -- which is
        // the collapse this was reported as. Remembering it separately keeps its
        // sidebar row highlighted (see `highlightSessionId`) without either effect.
        setSplitSessionIds([]);
        setLastActiveSessionId(currentSessionId);
        unfocusSession();
        return;
      }
      setSplitSessionIds(next);
      // Removing the chat you were in: move focus to the first survivor.
      if (id === currentSessionId) void focusSessionRef.current(next[0]);
      return;
    }
    // First selection seeds the grid with the chat you are already in, so one
    // ⌘-click gives a side-by-side instead of a single unrelated pane.
    const seeded = splitSessionIds.length === 0 && currentSessionId && currentSessionId !== id
      ? [currentSessionId, id]
      : [...splitSessionIds, id];
    let cap = Math.max(1, splitCapacity);
    // A 1x1 grid means "no split". Explicitly picking a second chat is a clear
    // intent to split, so raise the grid rather than ignore the click.
    if (cap < 2 && seeded.length > 1) {
      setSettings((cur) => (SPLIT_GRIDS[cur.splitGrid].capacity < 2 ? { ...cur, splitGrid: '1x2' } : cur));
      cap = 2;
    }
    setSplitSessionIds(seeded.length > cap ? seeded.slice(seeded.length - cap) : seeded);
  }, [splitSessionIds, currentSessionId, splitCapacity, unfocusSession]);

  // The grid setting IS the on/off switch.
  //   * 1x1            -> leave split mode (assignments dropped)
  //   * turned ON empty -> seed with ONLY the chat you are in; other slots stay
  //                        empty (never pre-filled with recent chats)
  //   * made SMALLER   -> discard the assignments that no longer fit
  //   * made BIGGER    -> keep everything, new slots are empty
  const appliedGridRef = useRef<SplitGrid | null>(null);
  useEffect(() => {
    const cap = SPLIT_GRIDS[settings.splitGrid]?.capacity ?? 1;
    const gridChanged = appliedGridRef.current !== null && appliedGridRef.current !== settings.splitGrid;
    appliedGridRef.current = settings.splitGrid;
    if (cap <= 1) {
      if (splitSessionIds.length) setSplitSessionIds([]);
      return;
    }
    if (splitSessionIds.length > cap) {
      // Shrunk: keep the first `cap` slots, drop the rest.
      setSplitSessionIds(splitSessionIds.slice(0, cap));
      return;
    }
    // flow 的会话不播种（见 `notForSplit`）—— 否则一进画布，分屏第一格就被它占了
    if (splitSessionIds.length === 0 && currentSessionId && !currentSessionId.startsWith('pending_')
      ) {
      setSplitSessionIds([currentSessionId]);
    }
    void gridChanged;
  }, [settings.splitGrid, currentSessionId, splitSessionIds]);

  /**
   * 点开一个不在格子里的对话:它进**你刚在看的那一格**,别的格不动 —— 「第二个分屏经常被顶掉，看看是谁干的」。
   *
   * 就是这个效果干的。它原来是「追加到末尾,再 slice 掉最旧的一格」:格子满了的时候,你每点一个侧栏里的
   * 对话,都会顶掉一格 —— 而顶掉哪一格取决于它们的**加入顺序**,和你正在看哪一格无关。于是「我特意摆在
   * 第二格的那个」时不时就没了,而你什么都没动过它。
   *
   * 现在替换的是你最后停留过的那一格(`lastPaneRef`):意思变成「在我这一格里打开它」—— 另一格是你摆在那儿
   * 对着看的东西,不该因为你点了别的而消失。格子没满时照旧是补一格,不动任何人。
   */
  const lastPaneRef = useRef<string | null>(null);
  useEffect(() => {
    if (currentSessionId && splitSessionIds.includes(currentSessionId)) lastPaneRef.current = currentSessionId;
  }, [currentSessionId, splitSessionIds]);
  useEffect(() => {
    if (!currentSessionId || splitSessionIds.length === 0) return;
    if (splitSessionIds.includes(currentSessionId)) return;
    /**
     * 晚一拍再领养,而且再判一次 —— 「我创建注册会话的时候还是会扰乱分屏」。
     *
     * `newSession` 在**返回 id 之前**就把焦点切过去了,所以「这是一条 flow 会话」这件事(登记进
     * `flowSessionIds`、markSkillSession、setRegistration)全都发生在焦点变化**之后**的那几行。
     * 立即领养就正好挤在那个窗口期里:格子被新会话抢走,随后身份才姗姗来迟 —— 而领养是不可逆的,
     * 你摆好的布局已经变了。
     *
     * 60ms 之后再看:那时身份已经落地,`notForSplit` 会拦住它。对真正需要领养的普通对话,这点延迟看不出来
     * (它本来就是「你点了一个不在格子里的对话」之后的一次布局调整)。
     */
    const timer = setTimeout(() => {
      if (splitSessionIds.includes(currentSessionId)) return;
      setSplitSessionIds((prev) => {
      if (prev.includes(currentSessionId)) return prev;
      const cap = Math.max(1, splitCapacity);
      if (prev.length < cap) return [...prev, currentSessionId];
      // 满了：换掉「我刚在看的那一格」，位置不变；不知道是哪一格时才退回换最后一格
      const at = lastPaneRef.current ? prev.indexOf(lastPaneRef.current) : -1;
      const slot = at >= 0 ? at : prev.length - 1;
      const next = [...prev];
      next[slot] = currentSessionId;
      return next;
      });
    }, 60);
    return () => clearTimeout(timer);
  }, [currentSessionId, splitSessionIds, splitCapacity]);

  // Every pane except the focused one needs its stream mirrored into state.
  useEffect(() => {
    void setPaneSessions(panes.filter((id) => id !== currentSessionId));
  }, [panes, currentSessionId, setPaneSessions]);

  useEffect(() => {
    /* 分屏布局照常持久化 —— 全页视图不再改它，所以这里不需要再为它设防（见 `fullPageVisible` 那段注释） */
    try {
      if (splitSessionIds.length) uiSet(SPLIT_SESSION_KEY, JSON.stringify(splitSessionIds));
      else uiRemove(SPLIT_SESSION_KEY);
    } catch {}
  }, [splitSessionIds]);

  /** 启动时的布局恢复只做一次 —— 之后「领养当前会话」那条规则才不会把刚恢复的布局改写掉。 */
  const layoutRestoredRef = useRef(false);

  // Startup reconciliation, once the session list exists: drop chats that no
  // longer exist, and focus a restored pane instead of letting the "adopt the
  // focused chat" rule below rewrite the layout we just restored.
  useEffect(() => {
    if (layoutRestoredRef.current || sessions.length === 0) return;
    layoutRestoredRef.current = true;
    if (splitSessionIds.length === 0) return;
    const known = new Set(sessions.map((x) => x.id));
    // 存量里可能就有一条 flow 会话（上一版把它写进了 ui-state）：恢复的时候一起剔掉
    const alive = splitSessionIds.filter((id) => known.has(id));
    if (alive.length !== splitSessionIds.length) setSplitSessionIds(alive);
    if (alive.length && currentSessionId && !alive.includes(currentSessionId)) {
      void focusSessionRef.current(alive[0]);
    }
  }, [sessions, splitSessionIds, currentSessionId]);
  const [homeDir, setHomeDir] = useState('~');

  /**
   * 这个 project 的会话该在哪儿起 —— 「加到 project 里面不就好了」。
   *
   * 所有会话原来一律 `newSession(homeDir, …)`:不只是 flow 的 worker,你在 project「kirolex」里开的普通对话
   * cwd 也是家目录,于是每次都得跟它说一遍源码在哪。目录是 project 的属性,所以这里按 project 取一次。
   * 取不到就回家目录 —— 没配过的 project 行为完全不变。
   */
  const projectCwdCache = useRef<Map<string, string>>(new Map());
  /** 各 project 的工作目录（显示用；权威值在磁盘上的 project.json） */
  const [projectWorkspaces, setProjectWorkspaces] = useState<Record<string, string>>({});
  const cwdFor = useCallback(async (project?: string | null): Promise<string> => {
    const name = (project || '').trim();
    if (!name) return homeDir || '~';
    const cached = projectCwdCache.current.get(name);
    if (cached) return cached;
    const res = await window.kiroApi.projectGetWorkspace?.(name);
    const dir = String(res?.workspace || '').trim() || homeDir || '~';
    projectCwdCache.current.set(name, dir);
    return dir;
  }, [homeDir]);


  /**
   * ADVANCE A RUN BY ONE WAVE — the loop, and it is deliberately one wave per press.
   *
   * `planNext` says what may start; each step goes into a chat of its OWN (created in this project, under the
   * skill's agent — its tools live in that agent's MCP servers). Statuses are written through main, so the graph
   * and any other window follow by broadcast. Gates are NOT passed here: they are the point at which a person
   * looks, so the loop stops and the left column says 「等你过门」.
   *
   * Every tool call still goes through the gate in main: outside a step's declared tools, or a write from a step
   * that declared none, is refused before it reaches you.
   */
  /**
   * 一次运行结束就把它起的执行会话归档 —— 「生出来的新会话不会被回收」。
   *
   * 每一步都是一条新会话（会话之间什么都不共享，run 才是携带者），所以跑一遍二十几步的 flow 就往侧栏里
   * 塞二十几条，而它们在运行结束之后已经没有人会再对它们说话。原来唯一会关掉 worker 会话的地方是
   * 「打回 / 重跑」（`run:reset` 回的 `closeSessions`），也就是只有出错那条路会收拾。
   *
   * **归档而不是删**：那条会话的 transcript 就是这一步真正做了什么的记录，run 里只有状态和产出值。
   * 归档把它从侧栏拿走、随时能翻回来，属于可逆动作。正在被你看着的那条不动（否则界面当场被抽走），
   * 下次到达这里再收。
   */

  /**
   * @param only 只允许这些节点起跑。不给 = 所有就绪的都跑（一直以来的行为）。
   *
   *   给了，是因为节点上那两个按钮问的是**这一个**分支：「只跑这个分支和它之前的所有依赖节点」。
   *   没有它，点任何一个节点都会把当时所有 ready 的节点一起带跑 —— 包括你没点的那条平行支线。
   *   名单要一路传进递归：分支里的后续节点是在上游跑完之后才 ready 的，下一波仍然只能在名单里挑。
   */
  /**
   * 驱动锁多久算卡住。一波的**派发**（起会话 + attach + 发送）实测十几秒够了，60 秒只可能是卡死。
   */
  const DRIVE_LOCK_STALE_MS = 60_000;

  /** 正在被驱动的 run（`project\0runId`）→ 拿到锁的时刻。见 `advanceRun` 里那把会过期的锁。 */
  const drivingRef = useRef<Map<string, number>>(new Map());
  const doneCardSent = useCallback((mark: string): boolean => {
    try { return (JSON.parse(uiGet(RUN_DONE_CARD_KEY) || '[]') as string[]).includes(mark); }
    catch { return false; }
  }, []);
  const markDoneCardSent = useCallback((mark: string) => {
    try {
      const seen = JSON.parse(uiGet(RUN_DONE_CARD_KEY) || '[]') as string[];
      /** 只留最近 200 条 —— 这是个去重集合，不是历史记录；无界增长会把 ui-state 撑大。 */
      uiSet(RUN_DONE_CARD_KEY, JSON.stringify([...seen.filter((x) => x !== mark), mark].slice(-200)));
    } catch { /* 记不上就可能重发一张，比不发好 */ }
  }, []);

  /**
   * 用量读数走 `usageOf`（一个稳定的 getter），**不读 `usageBySession` 这个 state**。
   *
   * 两条理由，都是实测逼出来的：
   *
   *   ① **不能慢一轮。** 原来这里镜像了一个 ref（`usageBySessionRef.current = usageBySession`，渲染期赋值），
   *      而驱动器在 `sendMessage().then(...)` 里读它 —— 那一刻 React 往往还没为这一轮的 metadata 重渲染。
   *      于是 credits 的前后两次读到同一个数、算出来的花费是 **0**；`contextPct` 也一直慢一轮
   *      （实测钉下 8.179，而权威表里当时已经是 8.3）。`usageOf` 读的是收到 metadata 时就同步写好的那份 Map。
   *   ② **不能进 `advanceRun` 的依赖。** `usageBySession` 每一轮都会变（那正是它的用途），进了依赖就会
   *      每跑完一步重建一次驱动器和它下面那条递归链，而链上还挂着在飞的 `.then(...)`。
   *      `usageOf` 是 `useCallback(…, [])`，身份永不变，所以读它不付这个代价 ——
   *      和 `sendMessageRef` / `driveRunRef` 同一条理由，只是这次不需要 ref 了。
   */

  /**
   * 主进程记完一步的账之后推一把 —— **接住它，把 run 继续往下跑**。
   *
   * 「既然没有门为什么中间总是停下来」：驱动器活在渲染层，靠 `sendMessage(...).then(...)` 一波接一波
   * 递归。渲染层每重载一次（`Cmd+R`、dev-hot、崩一次），那条链连同整个 JS 堆消失 —— 对账会把在跑的
   * 那步补记成 `done`，但**没有任何东西再调 `advanceRun`**，run 就停在"该跑的都就绪、没人跑"。
   * 实测那个日志窗口里渲染层重载了 15 次。
   *
   * 只在**当前打开的那个 run** 上接：别的 run 不该被一条后台事件悄悄推着跑起来（它可能是你故意停下的）。
   * `advanceRun` 自己带锁，所以这一推和渲染层还活着的那条链不会打架。
   */
  const [deleteConfirm, setDeleteConfirm] = useState<{ sessionId: string; title: string } | null>(null);
  /** 被拒绝的删除请求的理由。必须说出来 —— 一个点了没反应的按钮会让人以为程序坏了，然后再点五次。 */
  const [deleteRefusal, setDeleteRefusal] = useState<string | null>(null);
  const [rerunConfirm, setRerunConfirm] = useState<{
    messageId: string;
    editedText: string;
    deleteCount: number;
    /** The chat the rerun belongs to — a split pane is not necessarily focused. */
    sessionId?: string;
  } | null>(null);
  const [deleteProjectConfirm, setDeleteProjectConfirm] = useState<{ name: string; memberCount: number } | null>(null);
  const [usageActionConfirm, setUsageActionConfirm] = useState<
    'contextMenu' | 'compact' | 'clear' | 'resetCredits' | null
  >(null);
  const [unreadSessionIds, setUnreadSessionIds] = useState<string[]>([]);
  // "Don't ask again" for delete confirmation (persisted).
  const [skipDeleteConfirm, setSkipDeleteConfirm] = useState<boolean>(() => {
    try { return uiGet('kirolex-skip-delete-confirm') === 'true'; } catch { return false; }
  });
  const [dontAskDelete, setDontAskDelete] = useState(false);
  // New Chat dialog: choose project at creation.
  const [showNewChat, setShowNewChat] = useState(false);
  /**
   * **新建会话时选哪台机器**（空 = 本地）。远程会话见 `docs/DESIGN_remote_sessions.md`：
   * 粒度在会话这一层，所以这个选择只在新建时做一次；`remoteTargets.enabled` 为假时整块不显示。
   */
  /**
   * **新会话默认跑在哪台机器上** ——「新建的会话应该刚开始就有远程 tag」
   * 「为什么新会话又变成本地了」。
   *
   * 这个值原来每次启动都是 `''`（= 本地），而两个创建入口（New Chat 对话框、项目里的 ＋）都读它 ——
   * 于是**每次重启之后建的第一批会话都是本地的**，哪怕你上一次明确选了东京。你看到的
   * "又变成本地了"就是这个：不是它被改回去了，是它从来没被记住。
   *
   * 记在 ui-state 里（`kirolex-new-chat-remote`）：跟着**你上一次明确的选择**走。
   * 那台机器连不上时新会话会明确失败 —— 那是对的，远程会话不许悄悄变本地（见 `intendedRemoteRef`）。
   */
  const [newChatRemoteId, setNewChatRemoteId] = useState(() => {
    try { return uiGet('kirolex-new-chat-remote') || ''; } catch { return ''; }
  });
  useEffect(() => {
    try { uiSet('kirolex-new-chat-remote', newChatRemoteId); } catch {}
  }, [newChatRemoteId]);
  /**
   * **用哪个 AI 跑新会话** ——「加 claude code 和 codex 支持，模式参考现有的 kirolex 会话模式」。
   * 和机器一样记住上一次的选择。Claude Code / Codex 先只在本机跑（远程那条路是按 kiro 写的）。
   */
  const [newChatEngine, setNewChatEngine] = useState<'kiro' | 'claude' | 'codex'>(() => {
    try {
      const v = uiGet('kirolex-new-chat-engine');
      return v === 'claude' || v === 'codex' ? v : 'kiro';
    } catch { return 'kiro'; }
  });
  useEffect(() => {
    try { uiSet('kirolex-new-chat-engine', newChatEngine); } catch {}
  }, [newChatEngine]);
  const remoteTargets = useRemoteTargets();
  /*
    **本机检测到了哪些引擎**（和新建会话框、设置 → 机器 → 本机同一份 `engines:status`）。这里只订阅、不主动问：
    新建会话框 / 空状态里的面板挂上时会问，项目里的「＋」没问过时现问（`handleNewSessionInProject`）。
  */
  const engineStore = engineStatusStore();
  const localEngines = useSyncExternalStore(engineStore.subscribe, () => engineStore.get('local'));
  const localKiroLists = kiroListsAllowed('local', remoteTargets, localEngines?.statuses?.find((x) => x.engine === 'kiro')?.state);
  localKiroListsRef.current = localKiroLists;
  /**
   * **新建会话实际用哪个引擎** ——「不要默认认定 kiro-cli」。本机：在检测到的里挑（记住的那个能用就用它），
   * 一个都没有 = null（新建会话框里引导去设置、「创建」不可点）。远端：照旧用记住的（不改远程会话的逻辑）。
   */
  const newChatEngineFor = useCallback((remoteId: string, statuses = localEngines?.statuses) => (
    remoteId ? newChatEngine : pickNewChatEngine(newChatEngine, statuses)
  ), [newChatEngine, localEngines]);
  /* 新建会话框里显示 / 会用的那个；本机一个都没检测到时为 null */
  const newChatTargetId = remoteTargets.targets.find((r) => r.id === newChatRemoteId)?.id || '';
  const newChatEngineShown = newChatEngineFor(newChatTargetId);
  const noLocalEngine = !newChatTargetId && newChatEngineShown === null;
  /* 本机还没有一次成功的检测结果：检测中 / 检测失败（这两种也不建会话，见 pickNewChatEngine） */
  const localDetect: 'done' | 'checking' | 'failed' = localEngines?.statuses ? 'done' : (localEngines?.error !== undefined && !localEngines.loading) ? 'failed' : 'checking';
  /** 引导去 设置 → 机器 → 本机（有远端也选中「本机」：检测 / 安装 / 填启动命令）。 */
  const openLocalMachineSettings = useCallback(() => {
    setShowNewChat(false);
    setSettingsTab('machines');
    setSettingsNewMachine(false);
    setSettingsLocalMachine(true);
    setShowSettings(true);
  }, []);
  const [newChatProject, setNewChatProject] = useState<string>(''); // '' = none, '__new__' = create
  const [newChatNewProjectName, setNewChatNewProjectName] = useState('');

  // Mark sessions as unread when they finish streaming and the user isn't viewing them
  const prevStreamingIdsRef = useRef<string[]>([]);
  useEffect(() => {
    const prev = prevStreamingIdsRef.current;
    // Sessions that were streaming before but aren't now = just finished
    const finished = prev.filter((id) => !streamingIds.includes(id));
    for (const fid of finished) {
      if (fid !== currentSessionId && !loopingIds.includes(fid)) {
        setUnreadSessionIds((u) => (u.includes(fid) ? u : [...u, fid]));
      }
    }
    prevStreamingIdsRef.current = streamingIds;
  }, [streamingIds, currentSessionId, loopingIds]);

  // Clear unread when user switches to a session
  const sessionsLatestRef = useRef(sessions);
  sessionsLatestRef.current = sessions;
  /** ☁ 占位 → 从云端下载回本机，成功了（`open`）就打开它。同一条同时只下一次。 */
  const restoreOffloaded = useCallback(async (sessionId: string, keepLocal: boolean, open: boolean) => {
    const row = offloadInfoRef.current.placeholders.find((p) => p.id === sessionId);
    if (!row) return;
    let already = false;
    setOffloadRestoring((prev) => { already = prev.has(sessionId); return already ? prev : new Set(prev).add(sessionId); });
    if (already) return;
    showToast(tRef.current('Downloading "{title}" from the cloud…', { title: row.title }));
    let r: any;
    try { r = await (window as any).kiroApi?.offloadRestore?.(sessionId, keepLocal); }
    catch (e: any) { r = { ok: false, error: String(e?.message || e) }; }
    if (r?.ok) {
      /* 侧栏对一遍磁盘 + 连上（和备份页恢复完同一条路），等它出现在列表里再打开 */
      window.dispatchEvent(new CustomEvent('kirolex:sessions-restored', { detail: { ids: [sessionId], unarchived: [] } }));
      await loadOffloaded();
      if (open) {
        for (let i = 0; i < 50 && !sessionsLatestRef.current.some((x) => x.id === sessionId); i++) await new Promise((res) => setTimeout(res, 100));
        if (sessionsLatestRef.current.some((x) => x.id === sessionId)) switchSession(sessionId);
      }
      showToast(tRef.current('"{title}" is back on this computer.', { title: row.title }));
    } else {
      showToast(offloadFailureText(row.title, r, settingsLangRef.current));
    }
    setOffloadRestoring((prev) => { const n = new Set(prev); n.delete(sessionId); return n; });
  }, [loadOffloaded, switchSession]);
  const handleSwitchSession = useCallback((sessionId: string) => {
    /* ☁ 占位：先从云端下载回来，再打开 */
    /* 有占位就先下载（本机就算有个目录，也可能是证明不了完整的旧副本 —— 下载那边会把它挪开） */
    if (offloadInfoRef.current.placeholders.some((p) => p.id === sessionId)) {
      void restoreOffloaded(sessionId, false, true);
      return;
    }
    setUnreadSessionIds((prev) => prev.filter((id) => id !== sessionId));
    switchSession(sessionId);
  }, [switchSession, restoreOffloaded]);
  const offloadedSessions = useMemo(
    () => placeholderRows(offloadInfo.placeholders, sessions, offloadRestoring) as Session[],
    [offloadInfo.placeholders, sessions, offloadRestoring],
  );

  /**
   * EXPLICITLY OPEN A PROJECT RUN — the user's navigation wins over the chat that happened to be focused.
   *
   * `runViewVisible` correctly hides P's graph after the user switches to a chat in Q. But the project menu can
   * be opened while Q is focused too. Merely setting `runView` there creates the run and then immediately hides
   * it behind Q, which makes 「启用 / 加 flow」 look like a no-op. Enter one chat of P so the normal visibility
   * rule admits the page; if P has no chat yet, clear the unrelated focus and show the project page by itself.
   */
  /**
   * 这个 project 里这个 flow 的主会话，没有就建一个 —— 返回它的 id。
   *
   * 「我都添加了两个flow为什么一个主会话也没建出来？」：`flowMainSessionFor` 原来**只有一个调用点**
   * （`onOpenProjectWorkspace` 里那段循环），而那个 handler 在界面上没有任何触发点 —— 实测 `flow-main`
   * 会话在整个历史里一次都没被创建过。而「加 flow」这两条真正会被点的路径只调 `runCreate`。
   *
   * 主会话是这个 flow 在这个 project 里的**状态锚**：`flowMainDeletion` 用它决定历史能不能删，侧栏用它显示
   * 「🧩 X · 主」。所以它必须跟着「开始用这个 flow」诞生，而不是等谁恰好点到某个入口。
   */
  /**
   * 把一条结果卡写进这个 flow 的主会话。
   *
   * **只查，不建**：只为写一条进度而创建一条会话是不对的（主会话该由"开始用这个 flow"创建）。
   * 查不到就静默跳过 —— 回报是锦上添花，不能因为它失败而影响这次运行。
   *
   * 用 `mainSessionFlow` 而不是再调一次 `flowMainSessionFor`：后者全仓库只该有一个调用点
   * （就在 `ensureFlowMainSession` 里），那条不变量的用意是"只有一处决定谁是主会话"，有测试钉着。
   * 这里要的只是"查出来"，`mainSessionFlow` 正是现成的那个判据（它也在上面那个自动开 run 的
   * effect 里用着）。
   *
   * 走 `persistNote` 落盘（渲染层产生的 assistant 消息，已有的通道），不是只塞进内存：主会话下一轮
   * 要把它当上下文发出去，只在内存里的话刷新一次就没了。
   */

  /** 已经应用过的计划文本，按主会话记 —— 同一段回复不许被应用两次（流式过程中它会反复到达）。 */
  const planSeenRef = useRef<{ sessionId: string; seen: string }>({ sessionId: '', seen: '' });

  /**
   * 主会话（规划者）→ run：把它回复里的计划块落成 run draft 上的步骤。
   *
   * **和画布是同一份东西**：`run:add-node` 写进这个 run 的 draft 副本，而画布渲染的就是 run draft，
   * 所以加完立刻显示出来（主进程那边 `broadcastRun` 会推 `run:changed`）。冻结的定义和它的指纹不动 ——
   * `run:add-node` 只接受 `origin: 'added'`。
   *
   * 手法和画布那条一样（`applyCanvasStructure` 从 assistant 回复里抽 JSON），只是目标不同。
   * 落盘之前先用 `planRejection` 整体判一次：`run:add-node` 是**逐个**返回错误的，一次加五步而第三步
   * 依赖写错的话，前两步已经落盘了。
   */

  /**
   * 盯主会话的最新回复，抽出计划块应用到 run（→ 画布）。
   *
   * 吃的是**实时消息流**（`messages` / `paneViews`），和画布那条 effect 同一个来源、同一个理由：
   * 等落盘再读会晚一拍，而且依赖数组不再变化就不会重试。JSON 没闭合时 `extractFlowPlan` 返回 null，
   * 所以流式过程中它自然什么都不做，闭合的那一刻才应用。
   */

  /**
   * 泳道 → 它现在挂在哪条会话上。`run` 为空时只讲结构（还没起跑）。
   *
   * 泳道成员取自 `sessionLanes`（和画布同源），会话取自 run 里那些节点实际 attach 到的 id ——
   * 一条泳道理论上只有一条会话，取第一个非空的就够；不一致的话说明有一步被单独重跑过，那也是事实。
   */
  /** 上一次推给主会话的那份交底，按 `project\0flow` 记 —— 一样就不再推（见 `openProjectRun`）。 */
  const briefSentRef = useRef<Map<string, string>>(new Map());



  /**
   * 建一次运行并进入它 —— 三条创建路径（侧栏「开始用它」/ 运行页「加 flow」/「重开一次」）共用。
   *
   * 收敛成一个函数是因为它有三步且顺序有讲究：建 run → 补主会话 → 进运行页。原来这三步在两处各写一遍，
   * 而「只 setRunView 会被当前其它 project 的会话挡住」这个坑只在其中一处有注释。
   */

  /**
   * 重开上次开着的那块画布 —— 「重启之后这个画布怎么就没了」。
   *
   * 结构本来就在注册表里，会话本来就是现起的（「不必持久化」是对的）；真正丢掉的只是「你正在看哪一个」。
   * 所以恢复的也只有这一件事：读回名字，从注册表拿结构和原文，会话按需新建。跑一次就够，之后由你操作决定。
   */
  const studioRestored = useRef(false);


  const handleOpenLogs = useCallback(async () => {
    const result = await window.kiroApi.getLogs(LOGS_CHUNK).catch(() => ({
      text: '(failed to read logs)',
      path: '',
    }));
    logsHasMoreRef.current = result.text.split('\n').length >= LOGS_CHUNK;
    setLogsLimit(LOGS_CHUNK);
    setLogsText(result.text);
    setShowLogs(true);
  }, []);

  // Older logs load when the user scrolls to the top; scroll position is
  // preserved so the view doesn't jump.
  const loadOlderLogs = useCallback(async () => {
    if (!logsHasMoreRef.current || logsLoadingOlder) return;
    const el = logsPreRef.current;
    const prevHeight = el?.scrollHeight ?? 0;
    setLogsLoadingOlder(true);
    const nextLimit = logsLimit + LOGS_CHUNK;
    const result = await window.kiroApi.getLogs(nextLimit).catch(() => ({ text: logsText, path: '' }));
    const newCount = result.text.split('\n').length;
    if (newCount <= logsText.split('\n').length) {
      logsHasMoreRef.current = false; // reached the top of the file
    } else {
      setLogsText(result.text);
      setLogsLimit(nextLimit);
      requestAnimationFrame(() => {
        if (logsPreRef.current) logsPreRef.current.scrollTop += logsPreRef.current.scrollHeight - prevHeight;
      });
    }
    setLogsLoadingOlder(false);
  }, [logsLimit, logsLoadingOlder, logsText]);

  // On open, jump to the newest entries (bottom).
  useEffect(() => {
    if (showLogs && logsPreRef.current) {
      logsPreRef.current.scrollTop = logsPreRef.current.scrollHeight;
    }
  }, [showLogs]);

  /** Close one tab; activate a sensible neighbour so the panel never goes blank
   *  while other files are still open.
   *  NOTE: declared BEFORE openFileInApp on purpose — it appears in that
   *  callback's dependency array, which is evaluated during render (a const
   *  declared later would hit TDZ and crash the whole tree). */
  const closeFileTab = useCallback((tabId: string) => {
    setFileTabs((prev) => {
      /* 邻居只在这个标签所属的那条会话里找（sessionFileTabs.closeSessionTab） */
      const r = closeSessionTab(prev, tabId);
      if (!r) return prev;
      setActiveTabBySession((cur) => (cur[r.key] !== tabId ? cur : withActive(cur, r.key, r.neighbour)));
      return r.tabs;
    });
    delete legacyScrollRef.current[tabId];
  }, []);
  /** 去掉这些会话名下的全部标签（「✕ 关闭面板」只关当前会话的；会话删除 / 归档时清掉它那份） */
  const dropTabsOf = useCallback((sessionIds: (string | null | undefined)[]) => {
    const r = dropSessionsTabs(fileTabsRef.current, activeTabBySessionRef.current, sessionIds);
    for (const id of r.dropped) delete legacyScrollRef.current[id];
    setFileTabs((prev) => dropSessionsTabs(prev, {}, sessionIds).tabs);
    setActiveTabBySession((prev) => dropSessionsTabs([], prev, sessionIds).active);
    setLoadingBySession((prev) => {
      const keys = sessionIds.map(tabKeyOf).filter((k) => k in prev);
      if (!keys.length) return prev;
      const next = { ...prev };
      for (const k of keys) delete next[k];
      return next;
    });
  }, []);

  // Open a file inside KiroLex's own viewer (internal "browser") rather than the
  // OS default app. Reads via the connected session's workspace:read.
  // Exception: file types the viewer cannot render (PDF/Office/media/archives…)
  // are handed to the OS default application instead of opening a dead tab.
  const openFileInApp = useCallback(async (rawPath: string, forSessionId?: string) => {
    const sessionForPath = forSessionId || currentSessionId;
    const p = rawPath.replace(/^file:\/\//, '');
    /*
      你点开了一个文件 = 要看它：藏着的预览栏放出来。**只在你正看着的会话里开时**才放 —— flow 在后台开的会话
      （worker、门审阅、重跑）开文件只记在它自己名下，不弹出来（opensInView）。
    */
    if (opensInView(sessionForPath, fileViewSessionRef.current, panesRef.current)) setFileViewerHidden(false);
    // Already open -> just focus that tab. Re-reading would throw away the scroll
    // position and the rendered/raw choice the user had set.
    /*
      **同一个文件只开一个标签** —— 实测点同一个 `files/blog-draft-v1.md` 两次开出两个标签：读完之后
      标签的 `path` 被结果里解析好的绝对路径覆盖（`{ ...t, ...result }`），再点那个相对路径就对不上了。
      所以也按"当初点的是什么"（requestedPath）比，并且读 ref 里最新的标签表（两次点击之间可能还没重渲染）。
      **只在这条会话名下找** —— A 也开着同一个文件，B 里照样另开一个、归 B（改写由 B 来做）。
    */
    const existing = findSessionTab(fileTabsRef.current, sessionForPath, p);
    if (existing) { setActiveTabFor(tabKeyOf(sessionForPath), existing.id); return; }

    // Known non-previewable type: go straight to the system app, no tab flash.
    /*
      **PDF / deck 例外** —— 它们由 KiroLex 自己生成预览（`isDeckPath` 是唯一判据）：`.pdf` 直接画，
      `.pptx` / `.docx`… 由主进程用 LibreOffice 转成 PDF。转不出来（没装 LibreOffice）也不甩出去：标签页里
      说清楚缺什么、怎么装，顶栏「↗ 打开文件」照样能交给系统应用。
    */
    if (needsSystemApp(p) && !isDeckPath(p)) {
      const res = await window.kiroApi.openExternal?.(p, sessionForPath || undefined);
      if (res?.ok !== false) return;
      // Fall through to the in-app tab so the failure is visible (and the tab
      // still offers 📂 打开位置).
    }

    const id = `ft_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setFileTabs((prev) => {
      /* `ownerSessionId`：这份文件从哪条会话打开 —— 审阅的「✓ 确认」就由它改（见 `FileTab.ownerSessionId`） */
      const next = [...prev, { id, path: p, requestedPath: p, content: '', ownerSessionId: sessionForPath || undefined }];
      // Evict the oldest tab that is not the one we just opened -- 只挤同一会话里的（addSessionTab）。
      return addSessionTab(prev, next[next.length - 1], MAX_FILE_TABS);
    });
    /* 记成**那条会话**的当前标签 —— 后台会话开文件不动你正看着的这条 */
    setActiveTabFor(tabKeyOf(sessionForPath), id);
    bumpFileLoading(tabKeyOf(sessionForPath), 1);
    try {
      // No connected chat required: the file viewer reads local disk, and gating it
      // on a session made the viewer (and the Workspace panel that feeds it) fail
      // with "打开一个已连接的会话后才能..." for any dormant chat. currentSessionId is
      // passed only so a RELATIVE path resolves against that chat's cwd.
      const result = await window.kiroApi.workspaceRead(sessionForPath, p);
      // Detected binary (NUL bytes / oversized image) with no useful preview:
      // hand it to the system app and drop the tab we just opened.
      /* **deck 例外**（第二道门）：`.pptx` 本质是个 zip，必然被判成 binary —— 它不需要 content，`ReviewPane` 自己取 */
      if (result.binary && !result.image && !isDeckPath(p)) {
        const res = await window.kiroApi.openExternal?.(p, sessionForPath || undefined);
        if (res?.ok !== false) { closeFileTab(id); return; }
      }
      setFileTabs((prev) => prev.map((t) => (t.id === id ? { ...t, ...result } : t)));
    } catch (err: any) {
      const message = `⚠️ ${err?.message || t('Could not read the file.')}`;
      setFileTabs((prev) => prev.map((t) => (t.id === id ? { ...t, content: message } : t)));
    } finally {
      bumpFileLoading(tabKeyOf(sessionForPath), -1);
    }
  }, [currentSessionId, closeFileTab, setActiveTabFor, bumpFileLoading]);

  const setActiveTabRaw = useCallback((raw: boolean) => {
    setFileTabs((prev) => prev.map((t) => (t.id === activeFileTabId ? { ...t, raw } : t)));
  }, [activeFileTabId]);

  /** Re-read one open tab from disk, keeping everything the user chose about it.
   *
   *  The viewer used to be a one-shot snapshot: `openFileInApp` read the file once and
   *  re-opening an already-open path only focused its tab, so a file edited afterwards
   *  (by the agent, or in an editor) kept showing the old text with nothing to say it
   *  was out of date. `raw` and the scroll position are preserved deliberately -- a
   *  refresh must not throw away the rendered/source choice or jump to the top. */
  const refreshFileTab = useCallback(async (tabId: string, filePath: string) => {
    /* 这次读是「KiroLex 写了这一版」触发的：读回来的不是那一版（中间被外面改了）就按外部修改处理：有草稿时留着旧预览、出提示条（见 loadedVersionAction） */
    const expectVersion = verifyHashRef.current[tabId];
    delete verifyHashRef.current[tabId];
    try {
      /* 以这个标签页的主人会话去读 —— 和打开时同一个身份（review 写回的白名单按它记，见 `ownerSessionId`） */
      const owner = fileTabsRef.current.find((t) => t.id === tabId)?.ownerSessionId;
      const result = await window.kiroApi.workspaceRead(owner || currentSessionId, filePath);
      if (loadedVersionAction({
        expected: expectVersion, loaded: result?.versionHash,
        pendingMarks: pendingMarksIn(restoreGetJson<Record<string, unknown>>(REVIEW_MARKS_KEY), owner, filePath),
      }) === 'prompt') {
        setFileTabs((prev) => prev.map((x) => (x.id === tabId ? { ...x, external: Date.now(), stale: false } : x)));
        return;
      }
      setFileTabs((prev) => prev.map((t) => (t.id === tabId
        ? { ...t, ...result, raw: t.raw, stale: false, gone: false, unread: false }
        : t)));
      /* 再推一下 `changedAt`：deck 的预览靠它重取 PDF 和讲稿（文本那侧用的是 content，这一项对它无害） */
      setFileTabs((prev) => prev.map((t) => (t.id === tabId ? { ...t, changedAt: Date.now() } : t)));
      /* 「在 KiroLex 外被修改了」的提示条也一并收起：读进来的就是盘上此刻的那一份 */
      setFileTabs((prev) => prev.map((t) => (t.id === tabId && t.external ? { ...t, external: undefined } : t)));
    } catch (err: any) {
      // Do NOT wipe the content: an unreadable file (mid-write, permissions) is a
      // reason to flag the tab, not to lose what the user was reading.
      /* 开回来还没读过的那种没有"上次读到的内容"可留，说一句为什么是空的 */
      setFileTabs((prev) => prev.map((x) => (x.id === tabId
        ? { ...x, stale: false, gone: true, unread: false, ...(x.unread ? { content: `⚠️ ${err?.message || t('Could not read the file.')}` } : {}) }
        : x)));
    }
  }, [currentSessionId]);

  // Tell main which files to watch. Runs whenever the open set changes, and clears the
  // watchers when the panel is closed (an empty list stops everything).
  /* 所有会话的标签都盯（当前会话的排前面，主进程只盯前 32 个）：别的会话里的文件变了也标上，切回去时再读 */
  const watchedPaths = [...new Set([...fileTabs, ...allFileTabs].map((t) => t.path))].join('\n');
  useEffect(() => {
    const paths = watchedPaths ? watchedPaths.split('\n') : [];
    void window.kiroApi.workspaceWatchFiles?.(currentSessionId, paths).catch(() => {});
  }, [watchedPaths, currentSessionId]);

  // Apply a disk change: refresh the visible tab immediately, mark the others stale.
  useEffect(() => {
    const apply = ({ path: changed, exists, origin, hash }: { path: string; exists: boolean; origin?: FileChangeOrigin; hash?: string }) => {
      /* 同一个文件可能在好几条会话里各开着一个标签：都要标 */
      const hits = fileTabsRef.current.filter((t) => t.path === changed);
      if (!hits.length) return;
      const ids = new Set(hits.map((t) => t.id));
      if (!exists) {
        setFileTabs((prev) => prev.map((t) => (ids.has(t.id) ? { ...t, gone: true } : t)));
        return;
      }
      /*
        外部改的也直接实时读（主进程按内容哈希判的来源，见 main/writeOrigin.ts）—— 唯一的例外：这份文件上有没提交的
        批注 / 草稿时先问（标签顶上出提示条，正文先留着旧的，`fileChangeAction`），静默重载会让按行号挂着的草稿对到别的行上。
      */
      const marks = restoreGetJson<Record<string, unknown>>(REVIEW_MARKS_KEY);
      const held = new Set(hits.filter((hit) => fileChangeAction({
        origin, pendingMarks: pendingMarksIn(marks, hit.ownerSessionId, hit.path),
      }) === 'prompt').map((hit) => hit.id));
      if (held.size) {
        const at = Date.now();
        setFileTabs((prev) => prev.map((t) => (held.has(t.id) ? { ...t, external: at, stale: false } : t)));
      }
      for (const hit of hits) {
        /* 判成 KiroLex 写的：记下那一版的哈希，真读盘时核对（这中间被外面又改了就不换上，见 refreshFileTab） */
        if (!held.has(hit.id) && origin === 'kirolex' && hash) verifyHashRef.current[hit.id] = hash;
        else delete verifyHashRef.current[hit.id];
        if (held.has(hit.id)) continue;
        if (hit.id === activeFileTabIdRef.current) void refreshFileTab(hit.id, hit.path);
        else setFileTabs((prev) => prev.map((t) => (t.id === hit.id ? { ...t, stale: true } : t)));
      }
    };
    /* 模型连着写几次（流式）：~500ms 内的变化合成一次，最后一次说了算 —— 每次都重读、重标改动会一直闪 */
    const coalesce = new FileEventCoalescer<{ path: string; exists: boolean; origin?: FileChangeOrigin; hash?: string }>((_key, ev) => apply(ev));
    const off = window.kiroApi.onWorkspaceFileChanged?.((ev) => coalesce.push(ev.path, ev));
    return () => { off?.(); coalesce.dispose(); };
  }, [refreshFileTab]);

  // A tab that changed while hidden is re-read the moment it becomes visible.
  /* 重启后开回来、还没读过的（`unread`）也是这时才读 —— 切会话时当前标签变了也走这里 */
  useEffect(() => {
    if (!activeFileTabId) return;
    const tab = fileTabsRef.current.find((t) => t.id === activeFileTabId);
    if (tab?.stale || tab?.unread) void refreshFileTab(tab.id, tab.path);
  }, [activeFileTabId, refreshFileTab]);

  // Restore this tab's scroll position after it becomes active (and after its
  // content lands, which is why `fileViewer?.content` is a dependency).
  /*
    不是第一帧设一次就完：Markdown 渲染、代码高亮、PDF 逐页画都是慢慢出来的，高度不够时设了也白设。
    `restoreScroll` 隔一会儿再试，到位 / 超时 / 用户自己动手滚了就停。
  */
  useEffect(() => {
    if (!activeFileTabId) return;
    const node = fileBodyRef.current;
    if (!node) return;
    /*
      有锚点：等预览发就绪事件（PdfView 的页有了真实高度、修订视图排好分页和缩放、文本的修订插好）再按锚点定位；
      没有锚点（旧存档）才按像素兼容回退。用户自己一动就停，15 秒兜底。
    */
    const tab = fileTabsRef.current.find((t) => t.id === activeFileTabId);
    const anchor = tab ? readAnchorRef.current[previewZoomKey(tab.ownerSessionId, tab.path)] : undefined;
    const onStop = () => { scrollRestoreStopRef.current = null; };
    const stop = anchor
      ? restoreToAnchor(node, (host) => applyReadAnchor(host, anchor), onStop, 15000, PREVIEW_READY)
      : restoreScroll(node, legacyScrollRef.current[activeFileTabId] ?? 0, onStop, 15000);
    scrollRestoreStopRef.current = stop;
    return () => {
      stop();
      if (scrollRestoreStopRef.current === stop) scrollRestoreStopRef.current = null;
    };
  }, [activeFileTabId, fileViewer?.content, scrollRestoreTick, fileBodyNode]);

  // Persist WHICH files are open (paths only, plus the raw/rendered choice) so the
  // set survives a restart; content is re-read lazily on first activation.
  /**
   * 把此刻开着的标签（连同各自的阅读位置）写进 `OPEN_TABS_KEY`。读的是 ref，所以滚动的防抖和关窗前都能直接调。
   * **按会话分开存**（`serializeSessionTabs`）：每条会话各自的标签、当前标签、原文/渲染、阅读位置（内容锚点，按（会话, 路径）—— 开回来标签 id 就变了）。
   */
  const persistOpenTabs = useCallback(() => {
    if (!tabsRestoredRef.current) return;
    try {
      // Shared store, not origin-scoped localStorage -- same reason as the drafts and
      // split sizes: the set of open files was reset on every dev/prod origin switch.
      const raw = serializeSessionTabs(fileTabsRef.current, activeTabBySessionRef.current, (id) => legacyScrollRef.current[id] || 0,
        (tab) => readAnchorRef.current[previewZoomKey(tab.ownerSessionId, tab.path)]);
      if (raw === null) uiRemove(OPEN_TABS_KEY); else uiSet(OPEN_TABS_KEY, raw);
    } catch {}
  }, []);
  /** 记下当前标签此刻的阅读位置（视口顶边落在哪一页 / 哪一块），半秒后落盘 */
  const readCaptureFrameRef = useRef(0);
  const captureReadPosition = useCallback(() => {
    const body = fileBodyRef.current;
    const tab = fileTabsRef.current.find((t) => t.id === activeFileTabIdRef.current);
    if (!body || !tab) return;
    const a = captureReadAnchor(scrollHostOf(body));
    if (!a) return;
    readAnchorRef.current = writeAnchorStore(readAnchorRef.current, previewZoomKey(tab.ownerSessionId, tab.path), a);
    delete legacyScrollRef.current[tab.id];
    if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current);
    scrollSaveTimerRef.current = setTimeout(() => { scrollSaveTimerRef.current = null; persistReadAnchors(); persistOpenTabs(); }, 500);
  }, [persistOpenTabs]); // eslint-disable-line react-hooks/exhaustive-deps
  /** 阅读位置那张表落盘（关掉的标签那几份也在里面 —— 关标签不删阅读位置） */
  const persistReadAnchors = () => { try { uiSet(READ_ANCHOR_STORE, JSON.stringify(readAnchorRef.current)); } catch {} };
  /*
    **排版变了就按锚点换算回去**：预览发就绪事件（预览栏变宽 / 缩放之后页重排、「修订 | 最终效果」切换、修订视图 ↔ 页面视图、
    修订被接受 / 拒绝后正文变了）时，把当前标签的锚点重新定到那一页 / 那一块。用户此刻正在滚、预览刚自己跳就暂缓、停下来补做
    （`ReadPositionKeeper.ready`）；正在滚回原处时由 `restoreToAnchor` 自己处理。
    用户在滚：滚轮、翻页键（不带 Alt / Ctrl / ⌘）；预览自己跳（`PREVIEW_JUMP`）。
    按住拖（在正文里按下 / 拖滚动条、触摸）是一个手势：按下到松手期间多久都记，松手（pointerup / 取消 / 窗口失焦）时把最终停住的位置记下来。
    用户点了界面上的东西（按钮、下拉、正文外面 —— 拖栏宽、浮层里的接受 / 拒绝）、带 Alt / Ctrl / ⌘ 的快捷键：之后排版会变。
  */
  useEffect(() => {
    const body = fileBodyNode;
    if (!body) return;
    reapplyReadRef.current = () => {
      if (scrollRestoreStopRef.current) return;
      /* 用户正在预览里的框里打字（第 21 轮）：重载后的就绪事件不滚 —— 立刻滚、停下来补滚都不做，正在写的框不被挪走 */
      if (typingIn(body, document.activeElement)) return;
      const tab = fileTabsRef.current.find((t) => t.id === activeFileTabIdRef.current);
      const a = tab ? readAnchorRef.current[previewZoomKey(tab.ownerSessionId, tab.path)] : undefined;
      if (a && body.isConnected) applyReadAnchor(scrollHostOf(body), a);
    };
    const onScrollInput = () => readKeeper.scrollInput();
    const onJump = () => readKeeper.scrollInput(true);
    const onTouch = () => readKeeper.gestureStart();
    const onRelease = () => { if (readKeeper.gestureEnd()) captureReadPosition(); };
    const onKey = (e: KeyboardEvent) => { if (!e.altKey && !e.ctrlKey && !e.metaKey) readKeeper.scrollInput(); else readKeeper.layoutAction(); };
    const onDown = (e: Event) => {
      const el = e.target as Element | null;
      const inText = !!el && scrollHostOf(body).contains(el) && !el.closest?.('button, select, input, a, [role="menu"], .pv-rev-bar, .pv-change-bar');
      if (inText) readKeeper.gestureStart(); else readKeeper.layoutAction();
    };
    const onReady = () => { if (!scrollRestoreStopRef.current) readKeeper.ready(); };
    body.addEventListener('wheel', onScrollInput, { capture: true, passive: true });
    body.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    body.addEventListener('touchstart', onTouch, { capture: true, passive: true });
    for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const) document.addEventListener(ev, onRelease, true);
    window.addEventListener('blur', onRelease);
    body.addEventListener(PREVIEW_JUMP, onJump);
    body.addEventListener(PREVIEW_READY, onReady);
    return () => {
      for (const ev of ['pointerup', 'pointercancel', 'touchend', 'touchcancel'] as const) document.removeEventListener(ev, onRelease, true);
      window.removeEventListener('blur', onRelease);
      readKeeper.cancel();
      body.removeEventListener('wheel', onScrollInput, true);
      body.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
      body.removeEventListener('touchstart', onTouch, true);
      body.removeEventListener(PREVIEW_JUMP, onJump);
      body.removeEventListener(PREVIEW_READY, onReady);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileBodyNode]);
  /* 关窗口 / 刷新前补写一次 —— 滚动的防抖那一下可能还没到点 */
  useEffect(() => {
    const flush = () => {
      if (scrollSaveTimerRef.current) { clearTimeout(scrollSaveTimerRef.current); scrollSaveTimerRef.current = null; persistReadAnchors(); }
      persistOpenTabs();
    };
    window.addEventListener('beforeunload', flush);
    return () => window.removeEventListener('beforeunload', flush);
  }, [persistOpenTabs]);
  useEffect(() => {
    /*
      **开回来之前一律不存** ——「我明明跟你说刷新之后仍然要记录已经打开的 review 侧栏并重新打开，为什么这个功能没实现」。
      这个 effect 声明在"开回来"那个前面，同一次挂载里**先跑**：那一刻一个标签都还没开（`fileTabs` 是空的），
      于是走到下面 `uiRemove` —— 把存着的那份标签单子删了，紧接着"开回来"去读，读到的是空。每次刷新都是这样。
      所以等"开回来"那一遍跑过（`tabsRestoredRef`）再存。
    */
    persistOpenTabs();
  }, [allFileTabs, activeTabBySession, persistOpenTabs]);

  // Re-open last session's tabs on mount. This used to wait for `currentSessionId`
  // because workspaceRead demanded a connected chat; it no longer does, so the tabs
  // come back immediately instead of only after a backend happens to attach.
  /*
    **每条会话各自开回来**（`parseSavedSessionTabs` / `restoreSessionTabs`）。旧格式（只有一份）按各自的主人分到对应会话下，
    没有主人的归**启动时的当前会话**（`currentSessionId` 一开始就是上次那条，见 useAcp 的 `kirolex-last-session`）。
    开回来的标签先不读文件，切到它时才读（`unread`）—— 不再一个个 `openFileInApp`，也就不会把藏着的预览栏弹出来。
  */
  const tabsRestoredRef = useRef(false);
  useEffect(() => {
    if (tabsRestoredRef.current) return;
    tabsRestoredRef.current = true;
    const saved = parseSavedSessionTabs(uiGet(OPEN_TABS_KEY), currentSessionId);
    const restored = restoreSessionTabs(saved, () => `ft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, MAX_FILE_TABS);
    if (!restored.tabs.length) return;
    /*
      存下的阅读位置：内容锚点按（会话, 文件）挂回去；旧存档只有像素的挂回**新的**标签 id 上（兼容回退；都没有 = 顶部）。
      当前标签靠下面那一推滚，其余的切过去时滚。
    */
    for (const tab of restored.tabs) {
      const a = restored.anchors[tab.id];
      const k = previewZoomKey(tab.ownerSessionId, tab.path);
      if (a && !readAnchorRef.current[k]) readAnchorRef.current[k] = a;
    }
    for (const [id, top] of Object.entries(restored.scroll)) if (!legacyScrollRef.current[id]) legacyScrollRef.current[id] = top;
    setFileTabs((prev) => [...restored.tabs, ...prev]);
    setActiveTabBySession((prev) => ({ ...restored.active, ...prev }));
    setScrollRestoreTick((n) => n + 1);
  }, [currentSessionId]);

  /*
    **会话被删除或归档 → 清掉它那份标签**（连同存档里的，下面的存盘 effect 跟着写）。比的是会话列表前后两次：
    刚才还在、现在不见了或者刚被归档的那几条（`goneSessionIds`）。
  */
  /*
    **换了 id 的不算删除** —— 复制 / 分叉出来的 `pending_` 会话发第一条消息时建出真 id，列表里那一行的 id 被换掉
    （`realIdForPending`）：它的标签、当前标签（滚动位置按标签 id 记，跟着走）和没提交的批注草稿都挪到真 id 名下。
  */
  const realIdForPendingRef = useRef(realIdForPending);
  realIdForPendingRef.current = realIdForPending;
  const seenSessionsRef = useRef(sessions);
  useEffect(() => {
    const gone = goneSessionIds(seenSessionsRef.current, sessions);
    seenSessionsRef.current = sessions;
    if (!gone.length) return;
    const { renamed, removed } = splitGoneSessions(gone, (id) => realIdForPendingRef.current(id), sessions);
    for (const [from, to] of renamed) {
      moveReviewMarks(from, to);
      setFileTabs((prev) => moveSessionTabs(prev, {}, from, to).tabs);
      setActiveTabBySession((prev) => moveSessionTabs([], prev, from, to).active);
    }
    if (removed.length) dropTabsOf(removed);
  }, [sessions, dropTabsOf]);

  // ⌘/Ctrl+W closes the active file tab, ⌘/Ctrl+1..9 jumps to the Nth. Only while
  // the panel is open, so these never steal the shortcut from the rest of the app.
  useEffect(() => {
    if (fileTabs.length === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (isTerminalKeyEvent(event)) return;   // 终端有焦点：Ctrl+W 是删一个词，⌘1–9 也给终端
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() === 'w') {
        event.preventDefault();
        if (activeFileTabId) closeFileTab(activeFileTabId);
        return;
      }
      const n = Number(event.key);
      if (Number.isInteger(n) && n >= 1 && n <= 9 && fileTabs[n - 1]) {
        event.preventDefault();
        setActiveFileTabId(fileTabs[n - 1].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [fileTabs, activeFileTabId, closeFileTab]);

  // File links/paths rendered in chat dispatch this event; open them in-app.
  useEffect(() => {
    const handler = (e: Event) => {
      const path = (e as CustomEvent).detail?.path;
      /* 带着点击所在那条会话的 id：相对路径按它解析（分屏时不一定是"当前"会话） */
      const sid = (e as CustomEvent).detail?.sessionId;
      if (typeof path === 'string' && path) void openFileInApp(path, typeof sid === 'string' && sid ? sid : undefined);
    };
    window.addEventListener('kirolex:open-file', handler as EventListener);
    return () => window.removeEventListener('kirolex:open-file', handler as EventListener);
  }, [openFileInApp]);

  // 「📨 来自会话「…」」上的跳转（ChatArea 的 SessionFromChip）：打开那条会话
  useEffect(() => {
    const handler = (e: Event) => {
      const id = (e as CustomEvent).detail?.sessionId;
      if (typeof id !== 'string' || !id) return;
      if (!sessions.some((s) => s.id === id)) { showToast(tRef.current('That session no longer exists.')); return; }
      handleSwitchSession(id);
    };
    window.addEventListener('kirolex:open-session', handler as EventListener);
    return () => window.removeEventListener('kirolex:open-session', handler as EventListener);
  }, [sessions, handleSwitchSession]);

  const handleForkMessage = useCallback((messageId: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid) return;
    if (loopingIds.includes(sid)) return;   // loop owns the session
    const forkedSessionId = duplicateSession(sid, messageId);
    if (forkedSessionId) handleSwitchSession(forkedSessionId);
  }, [currentSessionId, duplicateSession, handleSwitchSession, loopingIds]);

  // Rerun must resolve the turn inside the SESSION THE MESSAGE BELONGS TO. It
  // used to scan the focused chat's `messages`, so a rerun issued from a split
  // pane looked up the id in the wrong conversation (and could truncate it).
  const handleRerunMessage = useCallback((messageId: string, editedText: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (sid && loopingIds.includes(sid)) return;   // loop owns the session
    const list = (sid && sid !== currentSessionId ? paneViews[sid]?.messages : messages) || [];
    const baseIndex = list.findIndex((message) => message.id === messageId);
    if (baseIndex < 0) return;
    let turnEnd = baseIndex;
    while (
      turnEnd + 1 < list.length
      && list[turnEnd + 1].role === 'user'
      && !!list[turnEnd + 1].steer
    ) {
      turnEnd++;
    }
    const laterRecords = list.slice(turnEnd + 1);
    const hasLaterUserTurn = laterRecords.some((message) => message.role === 'user' && !isKirolexNote(message));
    if (hasLaterUserTurn) {
      setRerunConfirm({ messageId, editedText, deleteCount: laterRecords.length, sessionId: sid || undefined });
      return;
    }
    void rerunFromMessage(messageId, editedText, undefined, sid || undefined);
  }, [messages, paneViews, currentSessionId, rerunFromMessage, loopingIds]);

  const confirmRerun = useCallback(() => {
    if (!rerunConfirm) return;
    const pending = rerunConfirm;
    setRerunConfirm(null);
    void rerunFromMessage(pending.messageId, pending.editedText, undefined, pending.sessionId);
  }, [rerunConfirm, rerunFromMessage]);

  /**
   * 这个 project 还在用这个 flow 吗 —— 提成一个具名回调，因为现在有两个消费者：侧栏那个属性，
   * 以及下面 `handleDeleteSession` 里的删除守卫。原来它只是 Sidebar 的一个内联箭头函数，
   * 删除守卫拿不到它，也就无从判断主会话是否已经「不再被使用」。
   */

  const handleDeleteSession = useCallback((sessionId: string) => {
    // Drop it from the split layout too, otherwise the saved list keeps growing
    // with ids of chats that no longer exist (rendering already filters them,
    // but the persisted layout should stay clean).
    setSplitSessionIds((prev) => (prev.includes(sessionId) ? prev.filter((id) => id !== sessionId) : prev));
    // Read the persisted flag live (single source of truth, written by both the
    // Settings toggle and the dialog's "Don't ask again") to avoid any stale
    // closure of skipDeleteConfirm.
    let skip = skipDeleteConfirm;
    try { skip = uiGet('kirolex-skip-delete-confirm') === 'true'; } catch {}
    if (skip) { deleteSession(sessionId); return; }
    const session = sessions.find((s) => s.id === sessionId);
    setDeleteConfirm({ sessionId, title: displayTitle(settings.language, session?.title) || t('this session') });
  }, [sessions, skipDeleteConfirm, deleteSession, settings.language, t]);

  /**
   * Create a new chat directly inside a project (created already assigned).
   *
   * **这条路也要带上远端目标** ——「为什么新的那个远程 session 没有 tag、似乎是本地 session」：
   * 创建入口有两个，而上一版只给「New Chat 对话框」接了目标，项目里的「＋ 在此项目中新建会话」
   * 一个字都没传 —— 于是从那儿建出来的永远是本地会话，界面上也就没有徽标。
   *
   * 沿用对话框里选的那台机器：那是"你上一次明确选的目标"，比默默退回本地更符合预期；
   * 没选过（`newChatRemoteId` 为空）时它就是本地，行为和以前一样。
   */
  /**
   * **新会话用哪个模型** ——「为什么新远程的默认模型是 gpt？第一顺位应该是 claude opus 5」。
   *
   * 原来直接把 `selectedModel` 传下去。而 `selectedModel` 跟着**你正在看的那条会话**走
   * （下面那个 effect 会把它设成当条会话的模型）—— 所以只要你刚才看的那条会话被降级成
   * gpt-5.6-sol（本机出口 IP 被地域过滤，本机清单里一个 Claude 都没有，历史上好几条会话
   * 就是这么降下来的），点「新建」出来的就是 gpt，哪怕这条新会话去的是一台**有** Claude 的远端。
   *
   * 所以新会话的模型按两件事定：
   *   ① 你**明确选过**的那个（`kirolex-last-model` 只在手动切换时写，见 handleModelChange）；
   *      没有就用 opus 5（= 主进程的 DEFAULT_MODEL）；
   *   ② 拿**目标机器**的清单去验 —— 不是本机的。远端那台的清单里有 Claude，本机的没有，
   *      用错一份的表现正是这个 bug。
   *
   * 清单问不到（还没探过那台机器）时就直接用候选第一个：那时候没有依据说它不可用，
   * 而主进程起会话时还会再验一遍（`pickRemoteModel`），不会静默跑错。
   */
  /* 只对 kiro 挑（`engineModelPick.ts` newChatModel）：Claude Code / Codex 不塞 kiro 的模型 id，由 engineModels + 适配器清单定 */
  const modelForNewChat = useCallback((targetId: string | undefined, engine: 'kiro' | 'claude' | 'codex'): string => {
    let wanted: string | undefined;
    try { wanted = uiGet('kirolex-last-model') || undefined; } catch {}
    const list = targetId ? (modelsByMachine[targetId] || []) : models;
    return newChatModel(engine, wanted, list.map((m: any) => m?.model_id).filter(Boolean));
  }, [models, modelsByMachine]);

  const handleNewSessionInProject = useCallback((project: string) => {
    const target = remoteTargets.targets.find((t) => t.id === newChatRemoteId);
    void (async () => {
      /* 本机还没问过有哪些引擎：先问（主进程缓存 5 分钟），别拿记住的 / kiro 硬起 */
      let statuses = localEngines?.statuses;
      if (!target && !statuses) {
        await engineStore.load('local');
        statuses = engineStore.get('local')?.statuses;
      }
      const engine = newChatEngineFor(target?.id || '', statuses);
      if (!engine) {
        /* 本机一个引擎都没检测到：打开新建会话框（里面有检测 / 安装 / 去设置的引导），不建一条起不来的会话 */
        setNewChatProject(project);
        setNewChatNewProjectName('');
        setShowNewChat(true);
        return;
      }
      const cwd = await cwdFor(project);
      newSession(cwd, modelForNewChat(target?.id, engine), project, undefined, {
        remoteId: target?.id, remoteLabel: target?.label, engine,
      });
    })();
  }, [newSession, homeDir, modelForNewChat, remoteTargets.targets, newChatRemoteId, newChatEngineFor, localEngines, engineStore]);

  // Create a chat from the New Chat dialog, assigning the chosen project (if any)
  // at creation.
  /* 等检测结果那几秒里再点一次「创建」/ 再按一次 Enter 不该建出两条 */
  const creatingChatRef = useRef(false);
  const handleCreateChat = useCallback(async () => {
    if (creatingChatRef.current) return;
    const proj = newChatProject === '__new__'
      ? (newChatNewProjectName.trim() || undefined)
      : (newChatProject || undefined);
    const target = remoteTargets.targets.find((t) => t.id === newChatRemoteId);
    /* 框里的检测还没回来就点了「创建」：等它回来再挑（同 handleNewSessionInProject），别拿记住的 / kiro 硬起 */
    let statuses = localEngines?.statuses;
    if (!target && !statuses) {
      creatingChatRef.current = true;
      try { await engineStore.load('local'); } finally { creatingChatRef.current = false; }
      statuses = engineStore.get('local')?.statuses;
    }
    const engine = newChatEngineFor(target?.id || '', statuses);
    /* 本机一个引擎都没检测到：不建，框留着（里面是检测 / 安装 / 去设置的引导） */
    if (!engine) return;
    void cwdFor(proj).then((cwd) => newSession(cwd, modelForNewChat(target?.id, engine), proj, undefined, {
      remoteId: target?.id, remoteLabel: target?.label, engine,
    }));
    setShowNewChat(false);
    setNewChatProject('');
    setNewChatNewProjectName('');
  }, [newChatProject, newChatNewProjectName, newSession, homeDir, modelForNewChat, remoteTargets.targets, newChatRemoteId, newChatEngineFor, localEngines, engineStore]);

  const confirmDelete = useCallback(() => {
    if (deleteConfirm) {
      if (dontAskDelete) {
        setSkipDeleteConfirm(true);
        try { uiSet('kirolex-skip-delete-confirm', 'true'); } catch {}
      }
      deleteSession(deleteConfirm.sessionId);
      setDeleteConfirm(null);
      setDontAskDelete(false);
    }
  }, [deleteConfirm, deleteSession, dontAskDelete]);

  // Project deletion is destructive (removes every member chat + the project's
  // memory) and ALWAYS confirms — deliberately independent of the chat-delete
  // "Don't ask again" / Settings toggle.
  const handleDeleteProject = useCallback((name: string) => {
    const memberCount = sessions.filter((s) => s.projectId === name).length;
    setDeleteProjectConfirm({ name, memberCount });
  }, [sessions]);

  const confirmDeleteProject = useCallback(() => {
    if (deleteProjectConfirm) {
      deleteProject(deleteProjectConfirm.name);
      setDeleteProjectConfirm(null);
    }
  }, [deleteProjectConfirm, deleteProject]);

  /**
   * 拉取模型列表。两条规则，都是那次「网恢复了还是显示模型都不可用」逼出来的：
   *
   *   ① 拿不到就用缓存显示，但**绝不**用更差的结果覆盖缓存（`shouldReplaceModelCache`）。
   *      原来是无条件 `uiSet`，一次退化结果（只剩 `auto`）就把唯一的回退来源写坏了。
   *   ② 失败不是终点。原来这段只在挂载时跑一次，所以「网恢复」应用根本不知道，只能等下次刷新。
   *      下面的 effect 会在 `online` 和窗口重新聚焦时再调一次。
   */
  /**
   * **模型列表按机器分** ——「确认下右侧界面远程会话显示的是远程的 agent 和模型」。
   *
   * 以前只有一份（本机那台的），所有会话的下拉共用它。而两台机器的 kiro-cli 版本不一样
   * （实测本机 2.23.1、东京 1.27.0），于是远程会话的下拉里会有那台机器**没有**的模型 ——
   * 启动那一刻 `pickRemoteModel` 会替换成可用的并在会话里说一句（不会静默跑错），
   * 但下拉本身在骗你。
   *
   * 缓存 key 带机器（`kirolex-models:<机器>`）：这是"哪台机器上有什么"，混在一起就是错的。
   */
  /* 声明挪到了 `models` 旁边 —— `modelForNewChat` 在这之前就要读它 */

  const refreshModels = useCallback(async (machine = 'local') => {
    const key = `kirolex-models${machine === 'local' ? '' : `:${machine}`}`;
    let cached: any[] = [];
    try { cached = JSON.parse(uiGet(key) || '[]'); } catch {}
    const apply = (list: any[]): void => {
      setModelsByMachine((prev) => ({ ...prev, [machine]: list }));
      if (machine === 'local') setModels(list);
    };
    /* 本机没设 kiro 启动命令：不去问（问了只会报「还没有设置本机的 kiro 启动命令」），有缓存就照旧显示缓存 */
    if (machine === 'local' && !localKiroListsRef.current) {
      if (cached.length) apply(cached);
      return;
    }
    try {
      const data = await window.kiroApi.listModels(machine === 'local' ? undefined : machine);
      const next = data?.models || [];
      if (shouldReplaceModelCache(next, cached)) {
        apply(next);
        try { uiSet(key, JSON.stringify(next)); } catch {}
      } else if (cached.length) {
        // 新结果不可信：继续显示缓存，并且把缓存留在盘上等下一次重试。
        apply(cached);
      }
    } catch {
      if (cached.length) apply(cached);
    }
  }, []);

  /**
   * 这条会话该显示哪台机器的模型。远端那台**问一次就够**（列表不会一分钟变一次）。
   *
   * **问到之前绝不拿本机那份顶上** ——「这个远程会话怎么中间又提示 claude unavailable 了，这个模型不可能不能用啊」。
   * 本机 kiro-cli 的清单里根本没有 Claude（只有 gpt-5.6-* / deepseek / glm…），远端那台有 21 个。原来远端清单
   * 还没回来（窗口一 reload、一重连就是这样）时退回本机那份 —— 于是远端会话正在用的 Claude 在下拉里被标成
   * 「· unavailable」，直到远端清单回来才消失。那个模型从来没有不能用过，是下拉在拿别的机器的清单比。
   * 现在：先用上次缓存的那份远端清单；连缓存都没有就给空 —— 空清单时下拉只显示当前模型本身，不下结论。
   */
  const modelsFor = useCallback((session: Session | null): any[] => {
    const host = session?.remoteHost;
    if (!host) return models;
    /* Claude Code / Codex 的模型清单来自它们自己的适配器（engine-models）：别为它们去远端问 kiro 的清单 */
    if (session?.engine === 'claude' || session?.engine === 'codex') return [];
    const machine = remoteTargets.targets.find((t) => t.label === host)?.id;
    /* 机器表还没加载出来：同样不能拿本机的比 */
    if (!machine) return [];
    if (!askedModels.current.has(machine)) {
      askedModels.current.add(machine);
      void refreshModels(machine);
    }
    if (modelsByMachine[machine]?.length) return modelsByMachine[machine];
    try {
      const cached = JSON.parse(uiGet(`kirolex-models:${machine}`) || '[]');
      if (Array.isArray(cached) && cached.length) return cached;
    } catch { /* 坏缓存当没有 */ }
    return [];
  }, [models, modelsByMachine, refreshModels, remoteTargets.targets]);

  /**
   * 这条会话该显示哪台机器的 agent。远端那台**问一次就够**；问不到时退回本机那份 ——
   * 空下拉比"可能多几个"更糟（那时你连当前 agent 都看不见）。
   */
  const agentsFor = useCallback((session: Session | null): Array<{ name: string; isDefault: boolean; source: 'built-in' | 'global' | 'local' }> => {
    const host = session?.remoteHost;
    if (!host) return kiroAgents;
    const machine = remoteTargets.targets.find((t) => t.label === host)?.id;
    if (!machine) return kiroAgents;
    if (!askedAgents.current.has(machine)) {
      askedAgents.current.add(machine);
      try {
        const cached = JSON.parse(uiGet(`${AGENTS_CACHE_KEY}:${machine}`) || '[]');
        if (Array.isArray(cached) && cached.length) setAgentsByMachine((prev) => ({ ...prev, [machine]: cached }));
      } catch {}
      void refreshAgents(machine);
    }
    return agentsByMachine[machine] || kiroAgents;
  }, [kiroAgents, agentsByMachine, refreshAgents, remoteTargets.targets]);

  /*
    Cmd+F、命中计数、高亮、以及「搜索时把渲染窗口整开」这一整套都搬进 `ChatArea` 了 ——
    一格一份。App 这里原来那几个 effect（发 `findInPage`、收 `found-in-page`、全局 Esc）
    全部删掉:留着它们就等于两套搜索同时在跑,而窗口级那一套在分屏时必然说谎。
  */

  /** 网络/窗口恢复后重新校验 —— 没有这个，一次超时会一直显示到下次刷新为止。 */
  useEffect(() => {
    const again = () => { void refreshModels(); };
    window.addEventListener('online', again);
    window.addEventListener('focus', again);
    return () => {
      window.removeEventListener('online', again);
      window.removeEventListener('focus', again);
    };
  }, [refreshModels]);

  /*
    **本机刚设好 kiro 启动命令就补问一次清单**（之前没设时 refreshModels / refreshAgents 直接跳过了）。
    第一次读到配置不算"刚设好"：启动时那一次交给推迟的 warmupDelay（给启动风暴让路）；
    它已经跑过（配置读得比它晚）才在这里补。
  */
  const modelWarmupDoneRef = useRef(false);
  const localKiroListsWasRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!remoteTargets.loaded && !localKiroLists) return;
    const was = localKiroListsWasRef.current;
    localKiroListsWasRef.current = localKiroLists;
    if (localKiroLists && (was === false || (was === null && modelWarmupDoneRef.current))) {
      void refreshModels();
      void refreshAgents();
    }
  }, [localKiroLists, remoteTargets.loaded, refreshModels, refreshAgents]);

  /**
   * **网络回来之后把看得见的那几条会话接回来** ——「我看到现在远程会话断了，为什么没有自动刷新」。
   *
   * ## 为什么原来不会自己回来
   *
   * `disconnected` 事件上**有**自动恢复（`useAcp` 里那段 `AUTO-RECOVERY`），但它只试**一次**
   * （600ms 后，8s 节流），失败就按注释说的 `stay dormant`，等用户下一次发消息。
   * 实测那次：笔记本的 VPN 掉线 → `ssh: connect to host … Network is unreachable`
   * → 那一次重试也连不上 → 然后 2.5 小时里**没有任何东西再试**，界面一直是断开的灰点。
   *
   * 上面那个 effect 已经在 `online`/`focus` 上重新拉模型列表了 —— 缺的正是同一个时机下
   * 把执行器也接回来。网络恢复是**事件**，不是需要轮询的状态，所以这里不加定时器。
   *
   * ## 为什么只接 `panes`（看得见的那几条），不接全部
   *
   * 现在有 31 条远程会话。全部拉起来 = 31 次 ssh 握手砸向 sshd 的 `MaxStartups`（10:30:100）,
   * 而那个队列被撑满正是"连不上"的成因之一（已经为此加过 `preflightInFlight` 和连接复用）。
   * 看不见的那些保持冷的没有代价：点开它们本来就会 `warmSession`。
   *
   * `warmSession` 自己就是幂等的（已 attach / 归档 / `pending_` 一律跳过），所以这里不需要
   * 再判一遍"该不该接"—— 判两遍就是两份会不一致的真相。
   */
  /* 监听器要读"触发那一刻看得见哪几条"，所以用 ref 而不是把 `panes` 放进依赖 */
  const panesRef = useRef<string[]>([]);
  panesRef.current = panes;
  const lastRewarmRef = useRef(0);
  useEffect(() => {
    const rewarm = () => {
      /*
        **节流 5 秒** —— `focus` 在切窗口时很密（点一下 Dock、切回来、再点一下），
        每次都去 attach 等于把启动风暴搬到每次切窗口上。`online` 也会连着来好几次。
      */
      if (Date.now() - lastRewarmRef.current < 5_000) return;
      lastRewarmRef.current = Date.now();
      for (const id of panesRef.current) void warmSession(id);
    };
    window.addEventListener('online', rewarm);
    window.addEventListener('focus', rewarm);
    return () => {
      window.removeEventListener('online', rewarm);
      window.removeEventListener('focus', rewarm);
    };
    /*
      依赖里**不放 `panes`** —— 它每次分屏变化都是新数组，放进来会让监听器反复摘挂。
      用一个 ref 读当前值：监听器要的是"触发那一刻看得见哪几条"，不是挂载时的那一份。
    */
  }, [warmSession]);

  useEffect(() => {
    if (window.kiroApi) {
      window.kiroApi.getHomeDir().then(setHomeDir).catch(() => {});

      /**
       * 模型和 agent 列表**推迟到启动风暴之后**再拉。
       *
       * 这两条命令各要 spawn 一个新的 kiro-cli，而 kiro-cli 冷启动要加载全部 MCP server —— 实测空闲时
       * 一次 `--list-models` 稳定 3.4 秒。启动瞬间 eager-attach 正在同时拉起多条会话的执行器，这时候
       * 再插两个冷启动就双双超时：日志里 13 次 `timed out after 10000ms`，把超时提到 30s 之后照样超
       * （06:34:48 两条）。所以这不是超时不够，是**时机不对**。
       *
       * 界面在这段时间里不是空的：`refreshModels` 拿不到就显示 `kirolex-models` 缓存（而缓存现在
       * 受 `shouldReplaceModelCache` 保护，不会再被退化结果写坏）；agent 列表同理保留上一次的。
       * 最坏情况从「显示模型都不可用」变成「晚几秒刷新」。
       *
       * 4 秒是给 eager-attach 让路，不是魔法数字：日志里 `reveal: window shown` 通常落在 +2～4s。
       */
      const warmupDelay = setTimeout(() => {
        modelWarmupDoneRef.current = true;
        void refreshModels();
        /* agent 列表走同一条路（`refreshAgents`：空列表不收 + 落盘）—— 不再各写一遍 */
        void refreshAgents();
      }, MODEL_LIST_WARMUP_DELAY_MS);

      // Auto-connect
      const autoConnect = setTimeout(() => {
        connect(selectedModel);
      }, 300);
      return () => { clearTimeout(warmupDelay); clearTimeout(autoConnect); };
    }
  }, []);

  // Apply font size to document
  useEffect(() => {
    document.documentElement.style.setProperty('--chat-font-size', `${settings.fontSize}px`);
  }, [settings.fontSize]);

  // 界面缩放：整窗按比例缩放（webFrame.setZoomFactor，和浏览器整页缩放一样，
  // 拖分栏 / 菜单定位用的 clientX、getBoundingClientRect 都在同一套 CSS px 里，不会错位）
  useEffect(() => {
    (window as any).kiroApi?.setUiZoom?.(normalizeUiZoom(settings.uiZoom) / 100);
  }, [settings.uiZoom]);

  // Ctrl(⌘) + 加号 / 减号 / 0：主进程拦下后转过来，改的就是设置里这个值（设置对话框的数字跟着变）
  useEffect(() => {
    const off = (window as any).kiroApi?.onUiZoomKey?.((action: 'in' | 'out' | 'reset') => {
      /* 焦点在预览栏里：缩放的是预览，不是整个界面 */
      if (previewZoomKeyRef.current?.(action)) return;
      setSettings((cur) => {
        const next = stepUiZoom(cur.uiZoom, action);
        return next === cur.uiZoom ? cur : { ...cur, uiZoom: next };
      });
    });
    return () => { try { off?.(); } catch { /* 卸载 */ } };
  }, []);

  // Font families are applied as CSS variables so every surface (chat, sidebar,
  // dialogs, code blocks) follows the setting without per-component overrides.
  useEffect(() => {
    const root = document.documentElement.style;
    if (settings.fontFamily.trim()) root.setProperty('--app-font', settings.fontFamily);
    else root.removeProperty('--app-font');
    if (settings.monoFontFamily.trim()) root.setProperty('--mono-font', settings.monoFontFamily);
    else root.removeProperty('--mono-font');
  }, [settings.fontFamily, settings.monoFontFamily]);

  /*
    外观：主题（含跟随系统，系统切换时实时跟随）+ 文字对比度 + 强调色 + ~/.kirolex/theme.json 覆盖（主进程 watch，改了推过来）。
    优先级：global.css 默认 < 设置 < theme.json（computeThemeVars）。别的电脑同步来的外观设置经 app:appearance-synced 并进来。
  */
  const [systemPrefersDark, setSystemPrefersDark] = useState(() => {
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; } catch { return true; }
  });
  useEffect(() => {
    let mq: MediaQueryList | null = null;
    try { mq = window.matchMedia('(prefers-color-scheme: dark)'); } catch { return; }
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mq.addEventListener('change', onChange);
    return () => mq?.removeEventListener('change', onChange);
  }, []);
  const [themeOverrides, setThemeOverrides] = useState<ThemeOverrides>(() => emptyOverrides());
  /** theme.json 里的自定义主题（"themes"） */
  const [customThemes, setCustomThemes] = useState<CustomThemeDef[]>([]);
  /** 设置页主题下拉里悬停 / 选中时临时预览的主题 id；关掉下拉 / 对话框时回到 null（恢复） */
  const [themePreview, setThemePreview] = useState<string | null>(null);
  useEffect(() => {
    const api = (window as any).kiroApi;
    let alive = true;
    void api?.getThemeConfig?.().then((st: any) => { if (alive && st) { setThemeOverrides(sanitizeOverrides(st.overrides)); setCustomThemes(sanitizeThemeDefs(st.themes)); } }).catch(() => {});
    const off = api?.onThemeConfig?.((st: any) => { setThemeOverrides(sanitizeOverrides(st?.overrides)); setCustomThemes(sanitizeThemeDefs(st?.themes)); });
    const offSync = api?.onAppearanceSynced?.((synced: any) => setSettings((cur) => applySyncedSettings(cur as any, synced) as Settings));
    return () => { alive = false; try { off?.(); offSync?.(); } catch { /* 卸载 */ } };
  }, []);
  const themeVarKeysRef = useRef<string[]>([]);
  useEffect(() => {
    themeVarKeysRef.current = applyTheme(document.documentElement, settings, { overrides: themeOverrides, themes: customThemes }, systemPrefersDark, themeVarKeysRef.current, themePreview);
  }, [settings.theme, settings.themeDark, settings.themeLight, settings.contrast, settings.accentColor, themeOverrides, customThemes, systemPrefersDark, themePreview]);

  // Persist from EVERY path, not just the dialog. Split view raises/clears
  // splitGrid internally (entering and leaving split mode), and those changes
  // were silently lost because only the dialog handler called saveSettings.
  useEffect(() => { saveSettings(settings); }, [settings]);

  const handleSettingsChange = useCallback((newSettings: Settings) => {
    setSettings(newSettings);
  }, []);

  const handleModelChange = useCallback(async (model: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    /* 这一轮还在跑（包括循环里的一轮）也能选 —— 主进程记成 pending，这一轮跑完、下一轮开始前切（见 main/pendingSwitch.ts） */
    if (
      !sid ||
      switchingModelIds.includes(sid)
    ) return;
    const pendingModel = pendingSwitches[sid]?.model;
    if (pendingModel !== undefined) {
      if (model === pendingModel) return;
      /* 选回现在实际在用的那个 = 不切了：取消 pending */
      const actual = sessions.find((x) => x.id === sid)?.model;
      if (model === actual) { await cancelPendingSwitch(sid, 'model'); return; }
    }

    setSwitchingModelIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
    try {
      const confirmed = await changeSessionModel(sid, model);
      // Reflect what the BACKEND confirmed. Setting the requested model here
      // unconditionally is what let the selector drift away from the executor.
      // 记成 pending 时没有"确认的值"（undefined）：下拉显示 pending 那个，实际值不动。
      if (confirmed) {
        setSelectedModel(confirmed);
        try { uiSet('kirolex-last-model', confirmed); } catch {}
      }
    } finally {
      setSwitchingModelIds((prev) => prev.filter((id) => id !== sid));
    }
  }, [currentSessionId, sessions, switchingModelIds, changeSessionModel, pendingSwitches, cancelPendingSwitch]);

  // Keep the model dropdown in sync with the current session's model.
  // A session with its own explicit model shows it; 'auto'/legacy sessions fall
  // back to the user's last-chosen model (persisted) rather than a hardcoded one.
  useEffect(() => {
    if (!currentSessionId) return;
    const s = sessions.find((x) => x.id === currentSessionId);
    let lastModel = 'claude-opus-5';   // must equal main's DEFAULT_MODEL
    try { lastModel = uiGet('kirolex-last-model') || lastModel; } catch {}
    const effective = (s?.model && s.model !== 'auto') ? s.model : lastModel;
    setSelectedModel(effective);
  }, [currentSessionId, sessions]);

  const currentSession = sessions.find((session) => session.id === currentSessionId) || null;
  /** 「管理上下文」确认框里说谁去压缩 / 清空：kiro 会话仍说 Kiro CLI，Claude Code / Codex 说自己 */
  const usageEngineName = currentSession?.engine && currentSession.engine !== 'kiro' ? engineLabel(currentSession.engine) : 'Kiro CLI';
  /** 每条会话的「连上且挂好」（和下面 sessionConnected 同一个判据）—— 后台恢复的会话也要清掉它的切换失败 ✗ */
  const readySessionIds = useMemo(
    () => attachedSessionIds.filter((id) => !connectingSessionIds.includes(id)),
    [attachedSessionIds, connectingSessionIds],
  );
  const selectedKiroAgent = currentSession?.kiroAgent
    || kiroAgents.find((agent) => agent.isDefault)?.name
    || 'kiro_default';

  const handleKiroAgentChange = useCallback(async (agentName: string, paneSid?: string) => {
    // `paneSid` was accepted and then ignored, so changing the Agent in a split
    // pane reconfigured the FOCUSED pane's session instead — a wrong-target write,
    // not just a display glitch. Every guard below is likewise per-session; the
    // focused-pane values (isStreaming / switchingAgent / selectedKiroAgent) let a
    // switch through while the target pane was busy and compared against the wrong
    // Agent. Mirrors handleModelChange.
    const sid = paneSid || currentSessionId;
    const currentAgent = sessions.find((session) => session.id === sid)?.kiroAgent
      || kiroAgents.find((agent) => agent.isDefault)?.name
      || 'kiro_default';
    /* 这一轮还在跑（包括循环里的一轮）也能选 —— 主进程记成 pending，这一轮跑完、下一轮开始前切（见 main/pendingSwitch.ts） */
    if (
      !sid ||
      switchingAgentIds.includes(sid)
    ) return;
    const pendingAgent = pendingSwitches[sid]?.agent;
    if (pendingAgent !== undefined) {
      if (agentName === pendingAgent) return;
      /* 选回现在实际在用的那个 = 不切了：取消 pending */
      if (agentName === currentAgent) { await cancelPendingSwitch(sid, 'agent'); return; }
    } else if (agentName === currentAgent) return;

    setSwitchingAgentIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
    try {
      await changeSessionAgent(sid, agentName);
    } finally {
      setSwitchingAgentIds((prev) => prev.filter((id) => id !== sid));
    }
  }, [currentSessionId, sessions, kiroAgents, switchingAgentIds, changeSessionAgent, pendingSwitches, cancelPendingSwitch]);


  const permissionMode = currentSession?.permissionMode || 'ask';
  const handlePermissionModeChange = useCallback(async (
    mode: 'auto-approve' | 'ask',
    paneSid?: string,
  ) => {
    const sid = paneSid || currentSessionId;
    const sessionForMode = sid ? sessions.find((s) => s.id === sid) : null;
    /* 这一轮还在跑（包括循环里的一轮）也能点 —— 主进程记成 pending，跑完再换（见 main/pendingSwitch.ts） */
    if (!sid) return;
    const pendingMode = pendingSwitches[sid]?.permission;
    const actualMode = sessionForMode?.permissionMode || 'ask';
    if (pendingMode !== undefined) {
      if (mode === pendingMode) return;
      if (mode === actualMode) { await cancelPendingSwitch(sid, 'permission'); return; }
    } else if (mode === actualMode) return;
    await changeSessionPermissionMode(sid, mode);
  }, [
    currentSessionId,
    sessions,
    changeSessionPermissionMode,
    pendingSwitches,
    cancelPendingSwitch,
  ]);

  const handleDropFiles = useCallback((files: AttachedFile[], sid?: string) => {
    addAttachments(sid || currentSessionId, files);
  }, [addAttachments, currentSessionId]);

  const handleRemoveFile = useCallback((id: string, sid?: string) => {
    const target = sid || currentSessionId;
    if (!target) return;
    setAttachedBySession((prev) => ({ ...prev, [target]: (prev[target] || []).filter((f) => f.id !== id) }));
  }, [currentSessionId]);

  /** Make `sid` the focused session before acting on it. switchSession sets the
   *  hook's currentSessionRef SYNCHRONOUSLY, so a send issued right after this
   *  lands in `sid` even before React re-renders. This is what lets every split
   *  pane have a working composer without duplicating the send pipeline. */
  const focusSession = useCallback(async (sid: string | null) => {
    if (!sid || sid === currentSessionId) return;
    await handleSwitchSession(sid);
  }, [currentSessionId, handleSwitchSession]);

  focusSessionRef.current = focusSession;

  /**
   * 「已经交给主进程、还没确认」的消息账本（sendOutbox.ts，落盘在 ui-state）：直接发的那条、排空时那一批，交出去之前记上、结果回来再划掉。
   * 窗口刷新 / 重启时还在账上的 —— transcript 里没有就放回这条会话的队列（同一个消息 id）。第 7 轮「断线重连后发的消息被吞」。
   */
  const outboxRef = useRef<Outbox>(readOutbox(uiGet(OUTBOX_KEY)));
  const updateOutbox = (fn: (box: Outbox) => Outbox) => {
    outboxRef.current = fn(outboxRef.current);
    try { uiSet(OUTBOX_KEY, JSON.stringify(outboxRef.current)); } catch { /* 写不进也不挡发送 */ }
  };
  /**
   * **忙时 Enter 那条的账**（第 9 轮审查）：handleSteerMessage 在任何持久化之前要等 focusSession / busyEnterFor（分屏切换、能力未知时现问主进程），
   * steer 还要先等 acp:cap-steer-text —— 主进程卡住时这条消息原来只活在那个等着的闭包里，窗口一刷新就没了。
   * 按下的那一刻（第一个 await 之前）整条记账（原文、附件、粘贴块），之后交给谁，账就跟着记在谁的 id 下：
   *   排队卡片（卡片落盘后划掉）/ steer（落盘的 pending steer 用的 id —— 窗口起来时它由 orphan steer 那段放回队列）/
   *   适配器（主进程记着的 handoff id）；整条路走完（发出去了 / 标红的失败 steer 落了盘 / 交出去了）划掉。
   * 判定（插话 / 排队 / 交给适配器 / 重建后发送）一点不改。
   */
  const steerLedgerRef = useRef(new Map<string, { sid: string; key: string; queued?: boolean }>());
  const steerLedgerMove = (composerId: string, to?: string, card?: { queueCard: true; afterRebuild?: boolean }) => {
    const l = steerLedgerRef.current.get(composerId);
    if (!l) return;
    /* 交给排队卡片时 id 不变（sendNowOrNext 排队用的就是这个 id）也要交接：标 awaitCard，卡片落盘后才划得掉 */
    if (to && (to !== l.key || card)) { const from = l.key; updateOutbox((box) => rekeyOutboxEntry(box, l.sid, from, to, card ? { itemId: to, afterRebuild: card.afterRebuild } : undefined)); l.key = to; }
    if (card) l.queued = true;
  };
  const steerWithLedger = async (composerId: string, sid: string, text: string, pastes: PastedBlock[] | undefined, run: () => Promise<void> | void) => {
    steerLedgerRef.current.set(composerId, { sid, key: composerId });
    updateOutbox((box) => withOutboxEntry(box, sid, directOutboxEntry(composerId, {
      content: text.trim(), attachments: [...attachedFor(sid)], ...(pastes?.length ? { pastes } : {}), createdAt: Date.now(),
    })));
    try {
      await run();
    } finally {
      const l = steerLedgerRef.current.get(composerId);
      steerLedgerRef.current.delete(composerId);
      if (l && !l.queued) updateOutbox((box) => withoutOutboxEntry(box, l.sid, l.key));
    }
  };
  /** 窗口起来时对账用：上一次运行落了盘、还没被吃的 steer（由 orphan steer 那段放回队列）、主进程还记着的 handoff 的 id —— 账上记在这些 id 下的不再放第二遍 */
  const orphanSteerIdsRef = useRef<Set<string> | null>(null);
  if (orphanSteerIdsRef.current === null) orphanSteerIdsRef.current = pendingSteerIds(uiGet(PENDING_STEERS_KEY));
  const handoffIdsRef = useRef<{ promise: Promise<Set<string>>; resolve: (ids: Set<string>) => void } | null>(null);
  if (handoffIdsRef.current === null) {
    let resolve: (ids: Set<string>) => void = () => {};
    const promise = new Promise<Set<string>>((r) => { resolve = r; });
    handoffIdsRef.current = { promise, resolve };
  }
  /** 每条会话的队列上一次没发出去的原因（排队卡片上写出来：「上次没发出去：… 会自动重试」），发成了清掉 */
  const [queueFailure, setQueueFailure] = useState<Record<string, string>>({});
  /** 这条会话此刻「还在连」的那几样事实（connectingSend.ts）：Enter 先排队、排空先等，用的是同一组 */
  const connectingFactsFor = (sid: string): ConnectingFacts => ({
    appStatus: status,
    sessionConnecting: connectingSessionIds.includes(sid),
    startupPending: startupBlocksSend(createStages[sid]),
  });

  const handleSendMessage = useCallback(async (text: string, pastes?: PastedBlock[], paneSid?: string, composerId?: string) => {
    const sid = paneSid || currentSessionId;
    // A loop OWNS its session: it is already resending on a timer, so anything else
    // sent into it interleaves with those turns. Stop is the only way out, and it
    // clears the loop (see cancelStream). Disabling the buttons was not enough —
    // Enter and Ctrl+Enter reach these handlers directly.
    /* 不发，但也不静默吞掉：进可见的排队卡片、标「循环中，等你决定」（handleQueueMessage 那道），停了循环点卡片上的「发送」 */
    if (sid && loopingIds.includes(sid)) { nextQueueIdRef.current = composerId; queueMessageRef.current?.(text, pastes, sid); return; }
    await focusSession(sid);
    // Clear unread status when user interacts
    if (sid) {
      setUnreadSessionIds((prev) => prev.filter((id) => id !== sid));
    }

    // History rebuild in progress / owed: the backend cannot answer this yet, so
    // QUEUE it rather than firing it into a context-less session. The queue drains
    // automatically once the rebuild finishes, preserving order. Slash commands are
    // handled locally below and are exempt.
    //
    //
    // This used to list only the two rebuild states, so 'reconfiguring' (a model /
    // Agent switch) and 'attaching' fell through -- and because sending attaches on
    // demand, the message hit `acp:load-session` mid-switch and came back as a raw
    // `Error invoking remote method 'acp:load-session'` on the user's own message.
    // A switch takes seconds and ends with the chat ready, so the message simply
    // waits: the drain effect below already waits on `isBackendOccupied`, so it
    // leaves on its own the moment the switch completes.
    /* 新建的会话引擎还没就绪（或启动失败、还没重试）：同样进排队，界面上显示「排队中，引擎就绪后自动发出」 */
    if (sid && !text.trim().startsWith('/') && ((isBackendOccupied(busyBySession[sid])
        && busyBySession[sid] !== 'turn') || compactingRef.current.has(sid) || startupBlocksSend(createStages[sid]))) {
      // Via ref: handleQueueMessage is declared BELOW this callback, and a
      // later-declared const in a dependency array is evaluated during render and
      // would hit TDZ, crashing the whole tree.
      nextQueueIdRef.current = composerId;
      queueMessageRef.current?.(text, pastes, sid);
      traceSend('route', { sessionId: sid, messageId: composerId, reason: `queue: ${compactingRef.current.has(sid) ? 'compacting' : startupBlocksSend(createStages[sid]) ? 'startup' : `occupied:${busyBySession[sid]}`}`, chars: text.length });
      /* 压缩还在后台跑（主进程 compactWait.ts）：进了排队，压完自动发 —— 记一行 `[context] queued prompt while compacting` */
      if (busyBySession[sid] === 'compacting' || compactingRef.current.has(sid)) window.kiroApi.logContext?.({ kind: 'queued', sessionId: sid });
      return;
    }
    /*
      **连接中按 Enter = 先进这条会话的队列，连上后自动发出** ——「远程会话连接的前半段输入框没法输入」。
      应用还在连后端 / 这条会话还在挂执行器：不把消息直接扔进还没连上的会话，排着；下面排空队列那一段等连上再发
      （输入框上方显示「已排队，连上后发送」，卡片上可取消）。斜杠命令和「这一轮在跑」不在这里截（connectingSend.ts）。
    */
    if (sid && queueUntilConnected({ ...connectingFactsFor(sid), text, busy: busyBySession[sid] })) {
      traceSend('route', { sessionId: sid, messageId: composerId, reason: `queue: connecting${status === 'connecting' ? ' (app)' : ''}`, chars: text.length });
      nextQueueIdRef.current = composerId;
      queueMessageRef.current?.(text, pastes, sid);
      return;
    }
    /*
      **没挂着执行器（断开 / 还没 attach）= 先进这条会话的队列**（connectingSend.queueUntilAttached，第 7 轮）——
      不再直接发、让 sendMessage 在内存里攥着乐观气泡自己重连：卡片看得见、落盘（刷新 / 重启后还在），排空去挂执行器、连上就发。
    */
    if (sid && queueUntilAttached({ text, busy: busyBySession[sid], attached: attachedSessionIds.includes(sid), sessionId: sid })) {
      traceSend('route', { sessionId: sid, messageId: composerId, reason: `queue: ${failedSessionIds.includes(sid) ? 'disconnected' : 'not-attached'}`, chars: text.length });
      nextQueueIdRef.current = composerId;
      queueMessageRef.current?.(text, pastes, sid);
      return;
    }

    // A TURN is still running on this chat. Reaching here means the composer thought
    // otherwise -- e.g. this window reloaded mid-turn and lost `streamingIds`, so
    // Enter sent instead of steering. Main would reject it ("wait for the active
    // turn") AFTER the bubble is already on screen, i.e. the message silently never
    // arrives. Steer it into the running turn instead, which is what Enter during a
    // turn means anyway.
    if (composerId && sid && !text.trim().startsWith('/') && busyBySession[sid] === 'turn') noteSteerSubmit(sid, composerId);
    if (sid && !text.trim().startsWith('/') && busyBySession[sid] === 'turn') {
      void handleSteerMessageRef.current?.(text, pastes, sid);
      traceSend('route', { sessionId: sid, messageId: composerId, reason: 'steer: turn running', chars: text.length });
      return;
    }

    // Handle /stop locally - force interrupt and reconnect
    if (text.trim() === '/stop') {
      // Hard stop is an explicit user cancel: clear every session's un-consumed
      // pending steers so the turn-end reconcile can't re-queue a phantom
      // follow-up after the reconnect. Ordinary queues are preserved (KiroLex
      // "Stop keeps the queue" rule) — we only drop un-consumed steers.
      discardUnconsumedSteers();
      /* 这是**你**停的：它会断开所有执行器，正在跑的那几条都不许被"中断自动重发"拉回去 */
      for (const id of new Set([...streamingIds, ...(currentSessionId ? [currentSessionId] : [])])) cancelAutoResend(id);
      await forceStop(selectedModel);
      // 回显给敲命令的那一格：await forceStop 期间焦点可能已经换了（同下面 /clear 那段）
      sendMessage([{ type: 'text', text: '/stop' }], '🔄 Force interrupted and reconnected.', undefined, undefined, undefined, sid || undefined);
      return;
    }

    // Handle /clear: wipe the visible history + cache, then forward /clear so
    // the backend also resets its context. KiroLex's own stored transcript is
    // deliberately left alone -- see the note on clearConversation.
    if (text.trim() === '/clear') {
      /*
        水位线**先落盘再清屏**：`switchSession` 见到空缓存会从磁盘重读，没有水位线的话切走再切回来
        整份历史就回来了，快照也会把它重新喂给模型。transcript 本身不删。见 `SessionRecord.clearedAt`。
      */
      if (sid) await window.kiroApi.markCleared?.(sid);
      clearConversation(sid);
      // 显式发给 sid：上面 await 期间可能已经切到别的会话，落回"当前焦点"就会清错那一条
      await sendMessage([{ type: 'text', text: '/clear' }], undefined, undefined, undefined, undefined, sid || undefined);
      return;
    }

    // Handle /usage locally
    if (text.trim() === '/usage') {
      try {
        const result = await window.kiroApi.getUsage();
        // Add as a fake assistant message — 发给 sid：await 期间焦点可能已经换了
        sendMessage([{ type: 'text', text: '/usage' }], result.text, undefined, undefined, undefined, sid || undefined);
      } catch (err) {
        sendMessage([{ type: 'text', text: '/usage' }], tRef.current('Failed to fetch usage info'), undefined, undefined, undefined, sid || undefined);
      }
      return;
    }

    const prompt: any[] = [];
    const currentAttachments = [...attachedFor(sid)];

    if (currentAttachments.length > 0) {
      const fileRefs = currentAttachments
        .map((f) => `file:${f.path}`)
        .join('\n');
      prompt.push({
        type: 'text',
        text: `<hidden>${fileRefs}\n请读取这些文件内容</hidden>`,
      });
    }

    // With attachments and no typed text, the hidden file-ref block already
    // carries the instruction -- don't append an empty text part.
    // The MODEL must see the real pasted content; the bubble and the transcript
    // keep the short `[ 粘贴 #N · M 行 ]` placeholders. KiroLex already separates
    // prompt from displayText, so this needs no extra storage.
    const expanded = pastes?.length ? expandPastes(text, pastes) : text;
    if (text.trim() || currentAttachments.length === 0) prompt.push({ type: 'text', text: expanded });
    clearAttachments(sid);
    /*
      **消息 id 是输入框按下 Enter 时定的那个**（submitFromComposer 在第一个 await 之前就按它记了账，sendOutbox）：
      刷新 / 重启时它还没落盘就放回队列（同一个 id，主进程按 id 去重）。主进程手上没有它（没连着 / 重连没成）时 sendMessage 交还回来
      （onNotDelivered）→ 放进可见的队列，连上再发；主进程说「没发出去」→ 账上标「等你决定」（onUnsent）。
    */
    const messageId = composerId || newComposerMessageId();
    const outboxItem = { content: text, attachments: currentAttachments, ...(pastes?.length ? { pastes } : {}), createdAt: Date.now() };
    traceSend('route', { sessionId: sid, messageId, reason: 'direct', chars: text.length });
    {
      await sendMessage(
        prompt,
        undefined,
        currentAttachments.length > 0 ? currentAttachments : undefined,
        // selectedModel 是焦点会话的（还是 await focusSession 之前的闭包值）：别的格子发的让 sendMessage 按 sid 自己的模型来
        sid && sid !== currentSessionId ? undefined : selectedModel,
        {
          ...(pastes?.length ? { text, pastes: pastes.map(({ seq, lines, chars, path }) => ({ seq, lines, chars, path })) } : {}),
          messageId,
          onNotDelivered: (reason: string) => {
            if (!sid) return;
            const [item] = directOutboxEntry(messageId, outboxItem).items;
            traceSend('requeue', { sessionId: sid, messageId, queueId: item.id, reason });
            composerQueuedRef.current.add(messageId);   // 账上那条等卡片落盘后再划
            updateOutbox((box) => awaitQueueCard(box, sid, messageId));
            setQueuesBySession((prev) => ({ ...prev, [sid]: [...(prev[sid] || []), item as QueuedMessage] }));
          },
          onUnsent: () => { composerHeldRef.current.add(messageId); },
        },
        // TARGET-ADDRESSED. This was the one caller that computed `sid` (from paneSid)
        // and then dropped it, leaving sendMessage to fall back to whatever chat was
        // focused -- see its own comment on why that is wrong in split view.
        sid || undefined,
      );
    }
  }, [attachedFor, clearAttachments, focusSession, sendMessage, currentSessionId, forceStop, selectedModel, discardUnconsumedSteers, clearConversation, busyBySession, createStages, loopingIds, streamingIds, cancelAutoResend, status, connectingSessionIds, attachedSessionIds, failedSessionIds]);

  /**
   * **输入框按 Enter / 发送按钮的入口**（第 7 轮）。消息 id 由输入框在按下的那一刻生成，**在第一个 await 之前**就连同原文、附件、粘贴块记进账本 ——
   * handleSendMessage 开头要等 `focusSession`（一次 IPC），主进程被卡住几分钟时这条消息原来只活在那个等着的闭包里，窗口一刷新就没了。
   * 结果回来后：进了队列的等卡片落盘再划（队列落盘那段）；主进程说「没发出去」的标「等你决定」；其余（发出去了 / 本地命令 / 插进了这一轮）划掉。
   * 斜杠命令不记账：它们在本地处理，刷新后不该被当成一条消息再发出去。
   */
  const submitFromComposer = useCallback(async (text: string, pastes?: PastedBlock[], paneSid?: string, composerId?: string) => {
    const sid = paneSid || currentSessionId;
    const messageId = composerId || newComposerMessageId();
    const durable = !!sid && !text.trim().startsWith('/');
    if (durable) {
      updateOutbox((box) => withOutboxEntry(box, sid!, directOutboxEntry(messageId, {
        content: text, attachments: [...attachedFor(sid)], ...(pastes?.length ? { pastes } : {}), createdAt: Date.now(),
      })));
    }
    try {
      await handleSendMessage(text, pastes, paneSid, messageId);
    } finally {
      /* 交给了忙时 Enter 那条路（这一轮在跑 → steer）：账归 steerWithLedger 管 */
      if (durable && !steerLedgerRef.current.has(messageId) && !composerQueuedRef.current.delete(messageId)) {
        const held = composerHeldRef.current.delete(messageId);
        updateOutbox((box) => (held ? holdOutboxEntry(box, sid!, messageId) : withoutOutboxEntry(box, sid!, messageId)));
      }
    }
  }, [handleSendMessage, currentSessionId, attachedFor]);

  // Explicit user Stop (composer stop button). Discard this session's un-consumed
  // steers FIRST so the turn-end reconcile finds nothing to re-queue (no phantom
  // follow-up turn), THEN cancel the running prompt. Already-consumed steers are
  // not pending, so they remain in the message group; only the current turn ends.
  const handleStopStream = useCallback(async (paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    // Stop must ALWAYS do something. Previously it returned early during a history
    // rebuild, which left no way to call off even a pending auto-resend.
    if (sid) {
      cancelAutoResend(sid);          // stop a queued/pending auto-resend first
      discardUnconsumedSteers(sid);
    }
    await cancelStream(sid);          // main turns this into "abandon rebuild" when priming
  }, [currentSessionId, discardUnconsumedSteers, cancelStream, cancelAutoResend]);

  /*
    **静默提示卡（ChatArea 的 SilentStallCard）的出口** —— 全是既有路由：
      · 停止并换引擎：换引擎（这一轮在跑 → 主进程记成「跑完再切」，同侧栏「🤖 引擎」）+「停止这一轮并立即切换」（stopAndSwitchNow：停掉、应用、原样重发）；
      · 停止并换新后端会话：输入框的停止 + 恢复卡同一个 `acp:new-backend-session`；
      · 停止并压缩后重发：useAcp.stopCompactAndResend（只有 kiro）。
  */
  const handleStallSwitchEngine = useCallback(async (sid: string, engine: 'kiro' | 'claude' | 'codex', label: string): Promise<{ ok: boolean; error?: string }> => {
    const r = await (window.kiroApi as any).switchEngine?.(sid, engine).catch((e: any) => ({ ok: false, error: e?.message || String(e) }));
    noteEngineSwitchResult(sid, r);
    /* 卡片写的是「切换并重发」：已经跑过工具 / 出过字也原样重发原问题（resendAsIs），不是只发一句续写 */
    if (r?.pending) { await stopAndSwitchNow(sid, label, { resendAsIs: true }); return { ok: true }; }
    return r?.ok ? { ok: true } : { ok: false, error: cleanIpcError(r?.error || '') };
  }, [stopAndSwitchNow]);
  const handleStallNewBackend = useCallback(async (sid: string): Promise<{ ok: boolean; error?: string }> => {
    await handleStopStream(sid);
    const r = await window.kiroApi.newBackendSession?.(sid);
    return r?.ok ? { ok: true } : { ok: false, error: cleanIpcError(r?.error || '') };
  }, [handleStopStream]);

  const handleConfirmUsageAction = useCallback(async () => {
    const action = usageActionConfirm;
    setUsageActionConfirm(null);
    if (
      !action
      || action === 'contextMenu'
      || !currentSessionId
      || isStreaming
    ) return;
    if (action === 'compact') {
      await handleSendMessage('/compact');
    } else if (action === 'clear') {
      await handleSendMessage('/clear');
    } else {
      resetSessionCredits(currentSessionId);
    }
  }, [usageActionConfirm, currentSessionId, isStreaming, handleSendMessage, resetSessionCredits]);

  /**
   * MeshClaw-style per-session follow-up queues. A message submitted while its session is busy is queued;
   * idle submissions bypass the queue and run now. Each queue is FIFO, drains independently in the
   * background, and supports edit/cancel/reorder before execution.
   *
   * **落盘** —— 「会话被重新渲染了 queue 就会丢失」。
   *
   * 它原来是「故意只活在运行时」的。可这里的运行时是**渲染进程**,而排队的东西是你已经打完字、按过回车的
   * 内容:一次刷新、一次热替换、开发时改一行代码,它们就没了,而你以为它们在等着发。执行器活在主进程里,
   * 那一轮根本没停 —— 只有队列跟着窗口一起消失,这是最容易让人白等的一种不一致。
   *
   * 恢复之后照旧由那条排空逻辑接管:它本来就只在会话空闲时才发,和刷新前是同一条规则,所以不会因为
   * 「重启了」而抢跑。
   */
  const [queuesBySession, setQueuesBySession] = useState<Record<string, QueuedMessage[]>>(() => {
    try {
      const raw = JSON.parse(uiGet(QUEUES_KEY) || '{}');
      if (!raw || typeof raw !== 'object') return {};
      const out: Record<string, QueuedMessage[]> = {};
      for (const [sid, items] of Object.entries(raw as Record<string, unknown>)) {
        if (!Array.isArray(items)) continue;
        const kept = items.filter((item: any) => item && typeof item.id === 'string' && typeof item.content === 'string')
          .map((item: any) => ({
            id: item.id,
            content: item.content,
            attachments: Array.isArray(item.attachments) ? item.attachments : [],
            ...(Array.isArray(item.pastes) ? { pastes: item.pastes } : null),
            createdAt: Number(item.createdAt) || Date.now(),
            restored: true,
            // 「重建历史中，结束后发送」的标记必须跟着回来：否则刷新 / 重启后它变成普通排队卡片，
            // 合并排队开着时还会和后面的排队一起发出去
            ...(item.afterRebuild === true ? { afterRebuild: true } : null),
            // 没发成的那一批的 id 和边界也跟着回来：重启后重试照样是同一次提交（`queueRetry.pickQueuedBatch`）
            ...(item.retryBatch && typeof item.retryBatch.id === 'string' && Number(item.retryBatch.size) > 0
              ? { retryBatch: { id: item.retryBatch.id, size: Number(item.retryBatch.size) } } : null),
            ...(typeof item.fromHandoff === 'string' ? { fromHandoff: item.fromHandoff } : null),
            ...(typeof item.rerunOf === 'string' && item.rerunOf ? { rerunOf: item.rerunOf } : null),
          })) as QueuedMessage[];
        if (kept.length) out[sid] = kept;
      }
      return out;
    } catch { return {}; }
  });
  // Mirror so a pane's queue action can read ITS queue without depending on the
  // focused session's snapshot.
  const queuesBySessionRef = useRef<Record<string, QueuedMessage[]>>({});
  /*
    **压缩中的会话**（主进程 `acp:compacting`，从发出 /compact 起到压完 / 超时）—— /compact 自己那一轮还在跑时主进程报的仍是 turn，
    所以单独推一份：这期间 Enter / 插话 / 控制入口发来的都进 KiroLex 队列，不交给正在压缩的引擎。ref 给发送路径同步读。
  */
  const [compactingIds, setCompactingIds] = useState<string[]>([]);
  /* 从什么时候开始压的（聊天区底部「正在压缩上下文… N 秒」）：主进程发出 /compact 时同步发 acp:compacting，收到的那一刻就是开始 */
  const [compactingSince, setCompactingSince] = useState<Record<string, number>>({});
  const compactingRef = useRef<Set<string>>(new Set());
  useEffect(() => window.kiroApi.onCompacting?.(({ sessionId, compacting }) => {
    if (!sessionId) return;
    if (compacting) compactingRef.current.add(sessionId); else compactingRef.current.delete(sessionId);
    setCompactingIds(Array.from(compactingRef.current));
    setCompactingSince((prev) => {
      const next = { ...prev };
      if (compacting) next[sessionId] = Date.now(); else delete next[sessionId];
      return next;
    });
  }), []);
  queuesBySessionRef.current = queuesBySession;
  /* 队列一变就落盘。空队列删掉键，免得 ui-state 里留一堆 `sid: []` */
  useEffect(() => {
    try {
      const alive = Object.fromEntries(Object.entries(queuesBySession).filter(([, items]) => items.length));
      if (Object.keys(alive).length) uiSet(QUEUES_KEY, JSON.stringify(alive));
      else uiRemove(QUEUES_KEY);
      /* 卡片落盘了：账上同 id 的那几条（输入框交过来、进了队列的）这时才划掉（sendOutbox.withoutQueuedEntries） */
      updateOutbox((box) => withoutQueuedEntries(box, alive));
    } catch {}
  }, [queuesBySession]);
  /*
    **编辑重跑等不到旧一轮结束 / 发的时候被「正忙」拒收**（useAcp rerunFromMessage、rerunWait.ts）：修改后的消息进这条会话的**队头**
    —— 和普通排队消息同一份、同样落盘，旧一轮结束后由下面的排空照常发出（它替代的就是刚被停掉的那一轮，排在别的排队前面）。
  */
  useEffect(() => {
    setRerunQueueSink((sessionId, item) => {
      traceSend('enqueue', { sessionId, messageId: item.id, queueId: item.id, reason: 'rerun' });
      setQueuesBySession((prev) => ({ ...prev, [sessionId]: [item as QueuedMessage, ...(prev[sessionId] || []).filter((q) => q.id !== item.id)] }));
    }, (sessionId, messageId) => (queuesBySessionRef.current[sessionId] || []).some((q) => q.rerunOf === messageId));
    return () => setRerunQueueSink(null);
  }, [setRerunQueueSink]);
  const queueSendingRef = useRef<Set<string>>(new Set());
  /* 排队那条发失败之后按会话退避（`queueRetry.ts`）—— 退避到点时靠 `queueRetryTick` 叫醒排空 effect */
  const queueBackoffRef = useRef(new QueueBackoff());
  const [queueRetryTick, setQueueRetryTick] = useState(0);
  const [restoredQueueDraft, setRestoredQueueDraft] = useState<{ id: number; text: string; sessionId?: string } | null>(null);

  /*
    `currentQueue` 已删 —— 它按**焦点会话**算队列，而唯一的消费者 `handleSteerMessage` 操作的是
    **格子的会话**（`paneSid || currentSessionId`）。分屏时两者常常不同，那次不一致会让消息静默消失
    （详见 handleSteerMessage 里 (4) 那段）。现在那里读 `queuesBySessionRef.current[sessionId]`，
    这个变量就没有正确的用处了：任何按焦点会话算的队列都会重新引入同一个 bug。
  */

  // Reconcile un-consumed mid-turn steers into the queue head (order preserved)
  // once a turn finishes, so a steer written too late to be consumed is never
  // lost — it becomes a normal queued item that drains next on the idle session.
  // Kept separate from the unread effect so it can reference the queue state
  // declared just above (no forward reference), and uses its own transition ref.
  /* 上一次运行没被吃掉的 steer：作为排队消息放回各自会话的队列头（标成 restored，和恢复的队列一样） */
  const orphanSteersTakenRef = useRef(false);
  useEffect(() => {
    if (orphanSteersTakenRef.current) return;
    orphanSteersTakenRef.current = true;
    const orphans = takeOrphanSteers();
    const sids = Object.keys(orphans).filter((sid) => orphans[sid]?.length);
    if (!sids.length) return;
    setQueuesBySession((current) => {
      const next = { ...current };
      for (const sid of sids) {
        next[sid] = [
          ...orphans[sid].map((s) => ({
            // 经控制入口追加的那条照样带标记（`carryControlMark`）
            id: carryControlMark(s.msgId, 'queue') ?? `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            content: s.content,
            attachments: s.attachments || [],
            createdAt: Date.now(),
            restored: true,
          })),
          ...(current[sid] || []),
        ];
      }
      return next;
    });
  }, [takeOrphanSteers]);

  const prevSteerStreamingRef = useRef<string[]>([]);
  useEffect(() => {
    const prev = prevSteerStreamingRef.current;
    const finished = prev.filter((id) => !streamingIds.includes(id));
    for (const fid of finished) {
      const leftover = takeUnconsumedSteers(fid);
      if (leftover.length === 0) continue;
      setQueuesBySession((current) => ({
        ...current,
        [fid]: [
          ...leftover.map((s) => ({
            // 经控制入口追加的那条放回队头时照样带标记（发出去时气泡上标「经控制入口发送」）
            id: carryControlMark(s.msgId, 'queue') ?? `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
            content: s.content,
            attachments: s.attachments,
            createdAt: Date.now(),
          })),
          ...(current[fid] || []),
        ],
      }));
    }
    prevSteerStreamingRef.current = streamingIds;
  }, [streamingIds, takeUnconsumedSteers]);

  /**
   * 普通 Enter，会话忙时：**永远 steer 当前这一轮**（路由判据在 `steerRoute.ts`，有测试）。
   *
   * 以前有四条路会把它悄悄变成排队（队列非空 → 并进队尾 / 带附件 → 排队 / 重建历史中 → 排队 /
   * steer 失败 → 放队头）。实测一次：会话在跑 120 秒的 `local_bash`，前面三次 steer 都成功了，第四次 Enter
   * 却进了队列，而且卡片里还是粘贴占位符 —— 输入框交给 `onSteerMessage` 的时候把粘贴块丢了。现在：
   *   · 队列非空也照样 steer（想排队用 ⌘/Ctrl+Enter，`handleQueueMessage`，不变）；
   *   · 带附件：附件按本机路径写进 steer 文字（和普通消息一样的引用块），气泡上照常显示附件；
   *   · 粘贴：先展开再 steer（所有入口都把 `pastes` 带过来）；
   *   · 重建历史中：不能 steer 进隐藏的 priming 轮 → 标「重建历史中，结束后发送」，重建一结束就作为下一条发出；
   *   · steer 失败：消息标红，用户自己选「作为下一条发送」/「放回输入框」。只有「这一轮已经结束」直接作为新消息发出，
   *     并在状态行说一声。
   *
   * 操作的永远是**这一格的会话**（`paneSid || currentSessionId`），不是焦点会话（见 tests/queuePaneScope.test.ts）。
   */
  /* 读最新的忙碌状态：回调里先 await 了 focusSession，闭包里的那份那时可能已经过期 */
  const busyBySessionRef = useRef(busyBySession);
  busyBySessionRef.current = busyBySession;
  /**
   * 「现在就作为新消息发」—— 已经有一条排队的正在发出去，就排在它后面（队头）。
   * steer 时这一轮已经结束，和控制入口在会话空闲时发，走的都是这一条（按 sessionId 发，不依赖焦点）。
   */
  const sendNowOrNext = useCallback(async (
    sessionId: string, content: string, attachments: AttachedFile[],
    display?: { displayText?: string; pastes?: PastedBlock[] }, ctl?: ControlSendCtx,
  ) => {
    /* 忙时 Enter 改成直接发的那条：用输入框那条的消息 id（handleSteerMessage 的 noteSendNow） */
    const composerMid = ctl ? undefined : takeSendNowId(sessionId);
    if (queueSendingRef.current.has(sessionId)) {
      const id = ctl ? controlMessageId('queue', undefined, ctl.origin) : composerMid || `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      /* 输入框那条：账等这张卡片落盘再划 */
      if (composerMid) steerLedgerMove(composerMid, id, { queueCard: true });
      ctl?.report({ routed: 'queued', messageId: id });
      setQueuesBySession((prev) => ({
        ...prev,
        [sessionId]: [
          { id, content, attachments, createdAt: Date.now() },
          ...(prev[sessionId] || []),
        ],
      }));
      return;
    }
    const messageId = ctl ? controlMessageId('user', undefined, ctl.origin) : undefined;
    if (ctl) ctl.report({ routed: 'sent', messageId: messageId! });
    queueSendingRef.current.add(sessionId);
    try {
      const sendId = messageId || composerMid;
      await sendQueuedMessage(sessionId, content, attachments, display || sendId ? { ...display, ...(sendId ? { messageId: sendId } : {}) } : undefined);
    } catch (error: any) {
      // 经控制入口发的那条没发出去：标红那条照样带标记，之后「作为下一条发送」也认得出来
      addFailedSteer(sessionId, content, attachments, String(error?.message || error || ''), carryControlMark(messageId, 'steer'));
    } finally {
      queueSendingRef.current.delete(sessionId);
    }
  }, [sendQueuedMessage, addFailedSteer]);

  /*
    **忙时 Enter 交给谁** —— 主进程按执行器 initialize 的能力声明算好（`main/busyEnterCaps.ts`），随 `session:engine-models`
    推过来（`busyEnter`）。kiro 不用问；Claude Code / Codex 还没收到时现问一次（`acp:engine-models`），问不到就按引擎名兜底。
    **能力未知 ≠ 不支持**：`unknown`（执行器的 initialize 结果还没存好）不缓存（`cacheableBusyEnter`），推过来的 unknown 还要把旧值清掉 ——
    下一次忙时 Enter 现问。主进程每次挂上执行器都会推一份明确的（`wireSession`）。
  */
  const busyEnterRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const off = window.kiroApi.onEngineModels?.((d) => {
      if (!d?.sessionId) return;
      const v = cacheableBusyEnter(d.busyEnter);
      if (v) busyEnterRef.current[d.sessionId] = v;
      else if (d.busyEnter === 'unknown') delete busyEnterRef.current[d.sessionId];
    });
    /* 监听挂好了再握手（窗口刷新后这里的缓存是空的）：主进程把连着的会话的能力各推一次（`acp:engine-models-ready`） */
    window.kiroApi.engineModelsReady?.();
    return off;
  }, []);
  /*
    **主进程说的引擎**（`session:engine-changed` / `session:profile-sync` / 现问到的）：忙时 Enter 按它路由，不按列表里的
    `session.engine` —— 列表可能是 ui-state 的旧快照（实测列表 claude、实际 kiro，忙时 Enter 进了 KiroLex 队列）。
    引擎变了，缓存的能力就不作数了（那是旧引擎的），下一次忙时 Enter 现问。
  */
  const mainEngineRef = useRef<Record<string, string>>({});
  useEffect(() => {
    const note = (sid: string, engine: string) => {
      /* 之前不知道（undefined）时不清：那份缓存就是主进程按现在的执行器推的 */
      const prev = mainEngineRef.current[sid];
      if (prev && prev !== engine) delete busyEnterRef.current[sid];
      mainEngineRef.current[sid] = engine;
    };
    const offEngine = (window.kiroApi as any).onEngineChanged?.((d: { sessionId: string; engine: string }) => { if (d?.sessionId && d.engine) note(d.sessionId, d.engine); });
    const offSync = window.kiroApi.onProfileSync?.((d) => {
      for (const e of Array.isArray(d?.sessions) ? d.sessions : []) if (e?.id && e.engine) note(e.id, e.engine);
    });
    return () => { try { offEngine?.(); offSync?.(); } catch { /* 卸载时 preload 可能已经没了 */ } };
  }, []);
  /* 返回的是按**主进程的引擎**算好的能力（`resolveBusyEnter`）：列表里的 engine 过期了，busyEnterKind 照样按它走对 */
  const busyEnterFor = useCallback(async (sid: string, engine?: string): Promise<string | undefined> => {
    const r = await resolveBusyEnter({
      listEngine: engine, mainEngine: mainEngineRef.current[sid], cached: busyEnterRef.current[sid],
      ask: async () => {
        const d = await window.kiroApi.sessionEngine?.(sid);
        if (d?.engine) mainEngineRef.current[sid] = d.engine;
        const v = cacheableBusyEnter(d?.busyEnter);
        if (v) busyEnterRef.current[sid] = v;
        return d ?? null;
      },
    });
    return r.busyEnter;
  }, []);

  /*
    **已经交给适配器、排在这一轮后面的那几条**（`acp:handoff-prompt`，适配器声明了 promptQueueing）。显示成排队卡片
    「已交给 … ，这一轮结束后执行」，不能编辑 / 撤回（字节已经在 CLI 那边了）。轮到它的时候主进程发 `acp:main-turn`，
    这条消息进对话、卡片撤掉；没轮到它就失败了（`acp:handoff-failed` 带 notStarted）→ 放回 KiroLex 队列队头，不丢。
  */
  const [handoffsBySession, setHandoffsBySession] = useState<Record<string, QueuedMessage[]>>({});
  const handoffsRef = useRef(handoffsBySession);
  handoffsRef.current = handoffsBySession;
  const dropHandoff = useCallback((sid: string, id?: string) => {
    if (!sid || !id) return;
    setHandoffsBySession((prev) => {
      const list = prev[sid];
      if (!list?.some((i) => i.id === id)) return prev;
      const rest = list.filter((i) => i.id !== id);
      const next = { ...prev };
      if (rest.length) next[sid] = rest; else delete next[sid];
      return next;
    });
  }, []);
  useEffect(() => window.kiroApi.onMainTurn?.((d) => {
    if (d?.handoff) dropHandoff(d.sessionId, d.messageId);
  }), [dropHandoff]);
  useEffect(() => window.kiroApi.onHandoffFailed?.((d) => {
    if (!d?.sessionId || !d.messageId) return;
    const sid = d.sessionId;
    const handoffId = d.messageId;
    const card = handoffsRef.current[sid]?.find((i) => i.id === handoffId);
    dropHandoff(sid, handoffId);
    if (!d.notStarted) return;
    /*
      **没轮到它就失败了：放回 KiroLex 队列队头，不丢。** 整条消息主进程随事件带来了（窗口刷新过的话这里已经没有那张卡片）；
      先把队列直接写进 ui-state，再告诉主进程（它把 ui-state 写盘之后才摘掉盘上的记录）。同一条已经放回过就不再放。
    */
    const current = queuesBySessionRef.current;
    const newId = () => carryControlMark(handoffId, 'queue') ?? `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const list = requeueFailedHandoff(current[sid] || [], { ...d, messageId: handoffId }, card, newId);
    if (list !== (current[sid] || [])) {
      const next = { ...current, [sid]: list };
      queuesBySessionRef.current = next;
      try { uiSet(QUEUES_KEY, JSON.stringify(Object.fromEntries(Object.entries(next).filter(([, items]) => items.length)))); } catch { /* 下面的 effect 还会再写 */ }
      const item = list[0];
      setQueuesBySession((prev) => ((prev[sid] || []).some((i) => i.fromHandoff === handoffId) ? prev : { ...prev, [sid]: [item, ...(prev[sid] || [])] }));
    }
    void window.kiroApi.ackHandoffFailed?.(sid, handoffId);
  }), [dropHandoff]);

  /* 上一次运行交给了适配器、却没轮到就退出 / 崩溃了的那几条（主进程 pendingHandoffs.ts）：放回各自会话的 KiroLex 队列头 */
  const pendingHandoffsTakenRef = useRef(false);
  useEffect(() => {
    if (pendingHandoffsTakenRef.current) return;
    pendingHandoffsTakenRef.current = true;
    if (!window.kiroApi.takePendingHandoffs) handoffIdsRef.current!.resolve(new Set());
    void window.kiroApi.takePendingHandoffs?.().then((res) => {
      const recover = res?.recover || {};
      const live = res?.live || {};
      handoffIdsRef.current!.resolve(new Set([...Object.values(live), ...Object.values(recover)].flatMap((l) => (Array.isArray(l) ? l.map((h) => h.id) : []))));
      /* 主进程还排着的（只是窗口刷新了）：把「已交给 …」卡片画回来 —— 轮到它时照常撤掉，没轮到就失败时照常放回队列 */
      const liveSids = Object.keys(live).filter((sid) => live[sid]?.length);
      if (liveSids.length) {
        setHandoffsBySession((prev) => {
          const next = { ...prev };
          for (const sid of liveSids) {
            const have = new Set((next[sid] || []).map((i) => i.id));
            next[sid] = [...(next[sid] || []), ...live[sid].filter((h) => !have.has(h.id)).map((h) => ({
              id: h.id,
              content: h.content,
              attachments: Array.isArray(h.attachments) ? h.attachments : [],
              ...(Array.isArray(h.pastes) && h.pastes.length ? { pastes: h.pastes } : {}),
              createdAt: Number(h.ts) || Date.now(),
            }))];
          }
          return next;
        });
      }
      const sids = Object.keys(recover).filter((sid) => recover[sid]?.length);
      if (!sids.length) return;
      /*
        放回队列 → 队列直接写进 ui-state → 逐条确认（主进程把 ui-state 写盘之后才摘盘上的记录）。
        确认之前窗口刷新 / 崩溃 / 应用退出：记录还在，下次启动照样放回；已经写进队列的按 fromHandoff 认出来，不放第二遍。
      */
      const current = queuesBySessionRef.current;
      const next = { ...current };
      for (const sid of sids) {
        next[sid] = recoverPendingHandoffs(current[sid] || [], recover[sid],
          (fromId) => carryControlMark(fromId, 'queue') ?? `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`);
      }
      queuesBySessionRef.current = next;
      try { uiSet(QUEUES_KEY, JSON.stringify(Object.fromEntries(Object.entries(next).filter(([, items]) => items.length)))); } catch { /* 下面的 effect 还会再写 */ }
      setQueuesBySession((prev) => {
        const merged = { ...prev };
        for (const sid of sids) {
          const ids = new Set(recover[sid].map((h) => h.id));
          const add = next[sid].filter((i) => i.fromHandoff && ids.has(i.fromHandoff)
            && !(prev[sid] || []).some((p) => p.fromHandoff === i.fromHandoff));
          if (add.length) merged[sid] = [...add, ...(prev[sid] || [])];
        }
        return merged;
      });
      for (const sid of sids) for (const h of recover[sid]) void window.kiroApi.ackHandoffFailed?.(sid, h.id);
    }).catch(() => { handoffIdsRef.current!.resolve(new Set()); });
  }, []);

  const handleSteerMessage = useCallback(async (text: string, pastes?: PastedBlock[], paneSid?: string, ctl?: ControlSendCtx, ledgered?: string) => {
    const steerSid = paneSid || currentSessionId;
    const composerId = ledgered ?? (ctl ? undefined : takeSteerSubmit(steerSid));   // 按键那一行的消息 id（sendTrace.noteSteerSubmit）
    /* 输入框忙时 Enter 那条：第一个 await 之前整条记账（steerWithLedger），再走下面原来的判定 */
    if (composerId && !ledgered && steerSid) return steerWithLedger(composerId, steerSid, text, pastes, () => handleSteerMessageRef.current?.(text, pastes, paneSid, ctl, composerId));
    /* loop 会话仍然不接受 steer；输入框那条也不静默丢掉 —— 和直接发同样进「等你决定」的卡片（handleQueueMessage 的 looping），不会自己发 */
    if (composerId && steerSid && loopingIds.includes(steerSid)) { nextQueueIdRef.current = composerId; queueMessageRef.current?.(text, pastes, steerSid); steerLedgerMove(composerId, undefined, { queueCard: true }); }
    if (steerSid && loopingIds.includes(steerSid)) return;   // loop owns the session
    // 控制入口发来的：不抢你的焦点（下面全是按 sessionId 发的），也不带走你输入框里的附件
    if (!ctl) await focusSession(steerSid);
    // 带占位符的原文：「重建后发送」那条和「这一轮已结束」直接发出的那条按普通消息的方式显示（占位符 + 粘贴块）。
    const shown = text.trim();
    // Steering carries text only, so a paste must be expanded before it goes out —
    // the placeholder would otherwise reach the model as literal noise.
    if (pastes?.length) text = expandPastes(text, pastes);
    const content = text.trim();
    const sessionId = paneSid || currentSessionId;
    const attachments = ctl ? [] : [...attachedFor(sessionId)];
    if ((!content && attachments.length === 0) || !sessionId) return;
    if (!ctl) clearAttachments(sessionId);

    /* 每次忙时 Enter 记一行：`[prompt] busy-enter sessionId=… engine=… mode=… route=… reason=…`（主进程 `busyEnterCaps.busyEnterLogLine`）。
       `busyReason` 跟着下面的判断改：能力声明（caps-<mode>）/ 重建历史 / steer 或交给适配器没成的原因。 */
    let busyReason = 'caps';
    const logBusyEnter = (route: 'steered' | 'handoff' | 'kirolex-queue' | 'after-rebuild' | 'sent-as-new' | 'failed') => {
      /* 记路由实际用的引擎（主进程给的，见 `busyEnterFor`）；还没问到才是列表里的 */
      const engine = mainEngineRef.current[sessionId] || sessions.find((s) => s.id === sessionId)?.engine;
      window.kiroApi.logBusyEnter?.({ sessionId, engine: engine || 'kiro', mode: busyEnterLogMode(engine, busyEnterRef.current[sessionId]), route, reason: busyReason });
      traceSend('route', { sessionId, messageId: composerId, reason: `busy-enter: ${route}${busyReason ? ` (${busyReason})` : ''}` });
    };

    // A history rebuild is a LOCKED task: it is a hidden turn whose whole purpose
    // is to restore the context, so steering into it would be answered without
    // that context and would never be visible. Park it as "send after rebuild".
    /* 「这一轮已结束、作为新消息发」：输入框那条用它自己的消息 id 发，账也换回这个 id —— 刷新后对账按它认出已经落盘的，不再发第二遍 */
    const noteSendNow = () => { if (composerId) { steerLedgerMove(composerId, composerId); noteSendNowId(sessionId, composerId); } };
    const parkUntilRebuilt = () => {
      logBusyEnter('after-rebuild');
      const parkedId = ctl ? controlMessageId('queue', undefined, ctl.origin) : `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      ctl?.report({ routed: 'queued', messageId: parkedId });
      traceSend('enqueue', { sessionId, messageId: composerId, queueId: parkedId, reason: 'busy-enter: after rebuild' });
      if (composerId) steerLedgerMove(composerId, parkedId, { queueCard: true, afterRebuild: true });
      setQueuesBySession((prev) => ({
        ...prev,
        [sessionId]: withAfterRebuild(prev[sessionId] || [], {
          id: parkedId,
          content: pastes?.length ? shown : content,
          attachments,
          ...(pastes?.length ? { pastes } : {}),
          createdAt: Date.now(),
          afterRebuild: true,
        }),
      }));
    };
    // 执行器没法把消息插进正在跑的一轮（能力声明里没有 steering，见 main/busyEnterCaps.ts）：忙时 Enter 就是排队 ——
    // 和 ⌘/Ctrl+Enter 同一种卡片，排在队尾，这一轮结束后自动作为下一条发出。不先试 steer、不标红。
    const queueAsNext = () => {
      logBusyEnter('kirolex-queue');
      const queuedId = ctl ? controlMessageId('queue', undefined, ctl.origin) : `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      ctl?.report({ routed: 'queued', messageId: queuedId });
      traceSend('enqueue', { sessionId, messageId: composerId, queueId: queuedId, reason: 'busy-enter: KiroLex queue' });
      if (composerId) steerLedgerMove(composerId, queuedId, { queueCard: true });
      setQueuesBySession((prev) => ({
        ...prev,
        [sessionId]: [...(prev[sessionId] || []), {
          id: queuedId,
          content: pastes?.length ? shown : content,
          attachments,
          ...(pastes?.length ? { pastes } : {}),
          createdAt: Date.now(),
        }],
      }));
    };
    /*
      交给适配器排在这一轮后面（`busyEnterKind` = handoff：只声明了 promptQueueing，或 steering 出错降级）：
      先放一张「已交给 …」的卡片，再发；没交出去就按原因改走普通发送（这一轮已经结束）或 KiroLex 队列。
    */
    const handOff = async () => {
      const handoffId = ctl ? controlMessageId('user', undefined, ctl.origin) : `user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      if (composerId) steerLedgerMove(composerId, handoffId);
      setHandoffsBySession((prev) => ({
        ...prev,
        [sessionId]: [...(prev[sessionId] || []), {
          id: handoffId,
          content: pastes?.length ? shown : content,
          attachments,
          ...(pastes?.length ? { pastes } : {}),
          createdAt: Date.now(),
        }],
      }));
      const r = await handOffMessage(sessionId, content, { attachments, msgId: handoffId, ...(pastes?.length ? { displayText: shown, pastes } : {}) });
      if (r.accepted) { logBusyEnter('handoff'); ctl?.report({ routed: 'queued', messageId: handoffId }); return; }
      dropHandoff(sessionId, handoffId);
      busyReason = `handoff-${r.reason || 'failed'}`;
      if (r.reason === 'idle') {
        logBusyEnter('sent-as-new');
        noteSessionLocally(sessionId, tRef.current('This turn had already ended, so your message was sent as a new one.'));
        noteSendNow();
        await sendNowOrNext(sessionId, content, attachments, pastes?.length ? { displayText: shown, pastes } : undefined, ctl);
        return;
      }
      queueAsNext();
    };
    /* 压缩中（从发出 /compact 起，主进程 compactWait.ts）：不插进那一轮、不交给适配器 —— 进 KiroLex 队列，压完自动发 */
    if (compactingRef.current.has(sessionId) || busyBySessionRef.current[sessionId] === 'compacting') {
      busyReason = 'compacting';
      window.kiroApi.logContext?.({ kind: 'queued', sessionId });
      queueAsNext();
      return;
    }
    const steerEngine = sessions.find((s) => s.id === sessionId)?.engine;
    const enterKind = busyEnterKind(steerEngine, await busyEnterFor(sessionId, steerEngine));
    const canSteer = enterKind !== 'queue';
    const busyRoute = busyEnterRoute({ busy: busyBySessionRef.current[sessionId], canSteer });
    busyReason = busyRoute === 'after-rebuild' ? 'rebuilding' : `caps-${busyEnterLogMode(mainEngineRef.current[sessionId] || steerEngine, busyEnterRef.current[sessionId])}`;
    if (busyRoute === 'after-rebuild') { parkUntilRebuilt(); return; }
    if (busyRoute === 'queue') { queueAsNext(); return; }
    if (enterKind === 'handoff') { await handOff(); return; }

    /* 输入框那条的 steer id 由它的消息 id 推出来（user_… → steer_…）：账跟着记在它下面，落盘的 pending steer 也是这个 id */
    const steerId = ctl ? controlMessageId('steer', undefined, ctl.origin) : composerId?.replace(/^user_/, 'steer_');
    if (composerId && steerId) steerLedgerMove(composerId, steerId);
    const res = await steerMessage(content, sessionId, { attachments, sendText: steerPayload(content, attachments), msgId: steerId });
    if (res.steered) { logBusyEnter('steered'); if (ctl) ctl.report({ routed: 'steer', messageId: steerId! }); return; }
    const route = steerFailureRoute(res.reason);
    busyReason = `steer-${res.reason || 'failed'}`;
    if (route === 'after-rebuild') { parkUntilRebuilt(); return; }
    if (route === 'queue') { queueAsNext(); return; }
    if (route === 'handoff') { await handOff(); return; }
    // 这一轮刚好结束、适配器自己起了一轮（Codex）：主进程把那一轮认成这条消息的（acp:main-turn 会把它插进对话）
    if (route === 'handed-off') logBusyEnter('handoff');
    if (route === 'handed-off') { if (ctl && res.messageId) ctl.report({ routed: 'sent', messageId: res.messageId }); return; }
    if (route === 'send-now') {
      logBusyEnter('sent-as-new');
      // The turn already ended: there is no "current turn" to add to, so this IS
      // the next message. Sent straight away unless a queued item is already on
      // its way out — then it goes right behind that one (head of the queue).
      noteSessionLocally(sessionId, tRef.current('This turn had already ended, so your message was sent as a new one.'));
      noteSendNow();
      await sendNowOrNext(sessionId, content, attachments, pastes?.length ? { displayText: shown, pastes } : undefined, ctl);
      return;
    }
    // Anything else: never silently queue. Mark it red on the turn and let the user choose.
    logBusyEnter('failed');
    const failedId = addFailedSteer(sessionId, content, attachments, res.reason, ctl ? controlMessageId('steer', undefined, ctl.origin) : undefined);
    ctl?.report({ routed: 'steer', messageId: failedId, steerFailed: res.reason || 'unknown' });
  }, [currentSessionId, sessions, busyEnterFor, attachedFor, clearAttachments, focusSession, steerMessage, handOffMessage, dropHandoff, loopingIds, sendNowOrNext, addFailedSteer]);

  /** handleQueueMessage 用：输入框交过来的 id（直接传的 Ctrl+Enter / 经 handleSendMessage 转过来的那次，nextQueueIdRef），用掉就清 */
  const takeQueueId = (id?: string) => { const v = id || nextQueueIdRef.current; nextQueueIdRef.current = undefined; return v; };
  const handleQueueMessage = useCallback((text: string, pastes?: PastedBlock[], paneSid?: string, ctl?: ControlSendCtx, composerId?: string) => {
    const content = text.trim();
    const sessionId = paneSid || currentSessionId;
    const explicitId = takeQueueId(composerId);
    if (!sessionId) { traceSend('dropped', { reason: 'queue: no session' }); return; }
    /* 只有附件、没有文字也是一条消息（和输入框 / 直接发送同一条规则）：连接中按 Enter 排进来的就常是这种 —— 不能丢。
       控制入口发来的不带走输入框里的附件，所以它没文字就是空的 */
    if (!queueableMessage(content, ctl ? 0 : attachedFor(sessionId).length)) return;
    if (loopingIds.includes(sessionId) && ctl) return;   // loop owns the session
    const held: QueueHold | undefined = loopingIds.includes(sessionId) ? 'looping' : undefined;
    const item: QueuedMessage = {
      id: explicitId || (ctl ? controlMessageId('queue', undefined, ctl.origin) : `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`),
      ...(held ? { held } : {}),
      content,
      // 控制入口发来的不带走你输入框里的附件
      attachments: ctl ? [] : [...attachedFor(sessionId)],
      ...(pastes?.length ? { pastes } : {}),
      createdAt: Date.now(),
    };
    ctl?.report({ routed: 'queued', messageId: item.id });
    traceSend('enqueue', { sessionId, messageId: item.id, queueId: item.id, via: ctl ? ctl.origin : 'composer', reason: held ? `held: ${held}` : undefined, chars: content.length });
    /* 输入框交过来的：卡片落盘之前先按它的 id 记账（队列落盘那段再划） */
    if (explicitId) { composerQueuedRef.current.add(explicitId); updateOutbox((box) => withOutboxEntry(box, sessionId, composerQueueEntry(item))); }
    if (held) noteSessionError(sessionId, tRef.current('A loop is running in this chat, so the message was not sent. It is waiting in the queue; stop the loop, then press Send on its card.'));
    if (!ctl) clearAttachments(sessionId);
    setQueuesBySession((prev) => ({
      ...prev,
      [sessionId]: [...(prev[sessionId] || []), item],
    }));
  }, [currentSessionId, attachedFor, clearAttachments, loopingIds, noteSessionError]);
  /** 卡片上点了「发送」：这一条（同一批的一起）不再等你决定，排空照常发 */
  const handleResumeQueuedMessage = useCallback((queueId: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid) return;
    traceSend('requeue', { sessionId: sid, messageId: queueId, reason: 'released by user (Send on the card)' });
    setQueuesBySession((prev) => ({ ...prev, [sid]: releaseHeld(prev[sid] || [], queueId) }));
  }, [currentSessionId]);
  // Publish it for handleSendMessage's rebuild diversion (declared above).
  queueMessageRef.current = handleQueueMessage;
  sendMessageRef.current = handleSendMessage;
  handleSteerMessageRef.current = handleSteerMessage;

  /**
   * **控制入口发来的一条**（主进程 `control:send`，见 controlServer.ts 的 `POST /sessions/:id/send`）。
   *
   * 和你在输入框按 Enter **走同一套路由**（`steerRoute.enterRoute`）：空闲就发；这一轮在跑就追加指令
   * （失败照样标红等你选；引擎不支持追加的 Claude Code / Codex 就排队）；重建历史中就「重建后发送」；`mode:'next'` 等于 ⌘/Ctrl+Enter（排队卡片）。
   * 不同的只有：不切你的焦点、不带走你输入框里的附件、消息 id 带标记（气泡上显示「经控制入口发送」）。
   * 一决定走哪条路就回话（`report`），不等这一轮跑完。
   */
  const handleControlSend = useCallback((req: { sessionId: string; text: string; mode: 'auto' | 'next'; origin?: MarkOrigin }): Promise<ControlSendReply> => {
    const sid = req.sessionId;
    const session = sessions.find((s) => s.id === sid);
    // 界面里还没有这条（还在 hydrate）—— 不在主进程里绕过界面直接发
    if (!session) return Promise.resolve({ ok: false, status: 503, error: 'ui-not-ready' });
    if (session.archived) return Promise.resolve({ ok: false, status: 409, error: 'archived' });
    return busyEnterFor(sid, session.engine).then((busyEnter) => {
      const busy = busyBySessionRef.current[sid];
      const route = enterRoute({
        streaming: streamingIds.includes(sid), busy, occupied: isBackendOccupied(busy),
        /* 「能不能不进 KiroLex 队列」：插进当前轮（steer）和交给适配器排（handoff）都走 handleSteerMessage，和输入框一样 */
        looping: loopingIds.includes(sid), next: req.mode === 'next', canSteer: busyEnterKind(session.engine, busyEnter) !== 'queue',
      });
      if (route === 'blocked') return { ok: false, status: 409, error: 'loop-running' } as ControlSendReply;
      return new Promise<ControlSendReply>((resolve) => {
        let done = false;
        // 别的会话发来的（session_send）和经控制入口的走同一套，只是 id 标记不同
        const ctl: ControlSendCtx = { origin: req.origin === 'xs' ? 'xs' : 'ctl', report: (r) => { if (!done) { done = true; resolve({ ok: true, ...r }); } } };
        const run = route === 'steer' ? handleSteerMessage(req.text, undefined, sid, ctl)
          : route === 'queue' ? handleQueueMessage(req.text, undefined, sid, ctl)
          : sendNowOrNext(sid, req.text, [], undefined, ctl);
        Promise.resolve(run).catch(() => {}).finally(() => {
          if (!done) { done = true; resolve({ ok: false, status: 500, error: 'not-routed' }); }
        });
      });
    });
  }, [sessions, busyEnterFor, streamingIds, loopingIds, handleSteerMessage, handleQueueMessage, sendNowOrNext]);
  const controlSendRef = useRef(handleControlSend);
  controlSendRef.current = handleControlSend;
  useEffect(() => {
    const off = window.kiroApi.onControlSend?.((req) => {
      void Promise.resolve()
        .then(() => controlSendRef.current(req))
        .catch((): ControlSendReply => ({ ok: false, status: 500, error: 'renderer-error' }))
        .then((reply) => window.kiroApi.controlSendResult?.(req.reqId, reply));
    });
    void window.kiroApi.controlReady?.();
    return off;
  }, []);

  // Queue actions carry their own session: in split view the pane you clicked in
  // is NOT necessarily the focused chat, and using currentSessionId moved queue
  // items (and their text) into a different conversation.
  const handleCancelQueuedMessage = useCallback((queueId: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid) return;
    const item = (queuesBySessionRef.current[sid] || []).find((candidate) => candidate.id === queueId);
    /*
      **别的会话发来的（📨）不放回输入框**：那不是你的草稿（放回去一按 Enter 就以你的名义带着来源标记重发）。
      撤回 = 不处理它：告诉发起方「对方的用户取消了这条消息，没有处理」，结束它的等待（main `replyWatcher.withdrawn`）。
    */
    if (item && foreignDraftText(item.content)) {
      void window.kiroApi.replyWithdrawn?.(sid, item.content);
    } else if (item) {
      addAttachments(sid, item.attachments);
      setRestoredQueueDraft({ id: Date.now(), text: item.content, sessionId: sid });
    }
    setQueuesBySession((prev) => ({
      ...prev,
      [sid]: (prev[sid] || []).filter((candidate) => candidate.id !== queueId),
    }));
  }, [currentSessionId, addAttachments]);

  /**
   * 一条没能追加到这一轮的 steer（标红那条），用户点了两个按钮之一：
   *   'send-next' → 作为**下一条**发送：放到排队最前面（「重建后发送」那几条之后），这一轮一结束就发；
   *   'restore'   → 放回输入框：文字回到这一格的输入框，附件回到附件栏。
   */
  const handleFailedSteer = useCallback((msgId: string, action: 'send-next' | 'restore', paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid) return;
    const hit = takeFailedSteer(sid, msgId);
    if (!hit) return;
    /* 别的会话发来的不放回输入框（界面上也不给这个按钮）：只能作为下一条发送 */
    if (action === 'restore' && !foreignDraftText(hit.content)) {
      addAttachments(sid, hit.attachments);
      setRestoredQueueDraft({ id: Date.now(), text: hit.content, sessionId: sid });
      return;
    }
    setQueuesBySession((prev) => {
      const queue = prev[sid] || [];
      let at = 0;
      while (at < queue.length && queue[at].afterRebuild) at++;
      const item: QueuedMessage = {
        // 经控制入口发、没能追加进去的那条：作为下一条发送时照样带标记
        id: carryControlMark(msgId, 'queue') ?? `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        content: hit.content,
        attachments: hit.attachments,
        createdAt: Date.now(),
      };
      return { ...prev, [sid]: [...queue.slice(0, at), item, ...queue.slice(at)] };
    });
  }, [currentSessionId, takeFailedSteer, addAttachments]);

  const handleEditQueuedMessage = useCallback((queueId: string, content: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid || !content.trim()) return;
    /* 别的会话发来的那张（📨）：卡片上编辑的只是正文，来源那一行（带 call 编号）原样接回去 —— 发起方照样按编号认回复 */
    const editing = (queuesBySessionRef.current[sid] || []).find((q) => q.id === queueId);
    if (editing) content = rejoinQueueEdit(editing.content, content);
    setQueuesBySession((prev) => ({
      ...prev,
      /* 改的是一张已经试着发过的卡片：那是另一次提交 —— 换新 id（保留控制入口标记）、整批去掉 retryBatch（`editQueuedItem`） */
      [sid]: editQueuedItem(prev[sid] || [], queueId, content.trim(), (oldId) => (
        carryControlMark(oldId, 'queue') ?? `queue_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
      )),
    }));
  }, [currentSessionId]);

  /**
   * **排队卡片第一条的 ↑：插进当前这一轮**（`queueSteer.ts`）。判据和忙时 Enter 同一套（压缩中 / `busyEnterKind` / `busyEnterRoute`），
   * 发的也是同一个 `steerMessage`（附件按 `steerPayload` 写进文字，粘贴块先展开）。插进去了就从队列里拿掉、按 steer 消息显示；
   * 别的会话 / 控制入口发来的（📨）正文带着来源那一行原样发，steer 的 id 照样带标记（`carryControlMark`），发起方照样认回复。
   * 点了先从队列拿掉（等结果期间自动发送不会再发它一遍）；没插进去就放回原位，会话上说一句原因 —— 不改走别的路、不标红、不丢。
   */
  /*
    排队卡片的 steer 在等结果：这条会话的队列先不自动发送（`QueueSteerHold`），处理完叫醒排空（queueRetryTick）；
    同一条会话同一时刻只有一条在插（`queueSteeringIds` 让第一条的 ↑ 置灰说明原因）—— 两条一起等、先后失败放回时会颠倒顺序。
  */
  const queueSteerHoldRef = useRef(new QueueSteerHold());
  const [queueSteeringIds, setQueueSteeringIds] = useState<string[]>([]);
  const handleSteerQueuedMessage = useCallback(async (queueId: string, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid) return;
    /* 和忙时 Enter 同一行日志（`[prompt] busy-enter … route=… reason=queue-card…`） */
    const logBusyEnterLine = (sessionId: string, route: 'steered' | 'handoff' | 'failed', reason: string) => {
      const engine = mainEngineRef.current[sessionId] || sessions.find((s) => s.id === sessionId)?.engine;
      window.kiroApi.logBusyEnter?.({ sessionId, engine: engine || 'kiro', mode: busyEnterLogMode(engine, busyEnterRef.current[sessionId]), route, reason });
    };
    const fail = (reason: string) => {
      logBusyEnterLine(sid, 'failed', `queue-card-${reason}`);
      const key = queueSteerFailureKey(reason);
      const why = key === queueSteerFailureKey() ? ` (${tRef.current(steerFailureReasonKey(reason))})` : '';
      noteSessionLocally(sid, tRef.current(key) + why);
    };
    if (queueSteerHoldRef.current.held(sid)) { fail('steering'); return; }
    queueSteerHoldRef.current.hold(sid);
    try {
      setQueueSteeringIds((prev) => (prev.includes(sid) ? prev : [...prev, sid]));
      if (loopingIds.includes(sid)) { fail('looping'); return; }
      if (compactingRef.current.has(sid) || busyBySessionRef.current[sid] === 'compacting') { fail('unsupported'); return; }
      if (!composerRunning(streamingIds.includes(sid), busyBySessionRef.current[sid])) { fail('idle'); return; }
      const steerEngine = sessions.find((s) => s.id === sid)?.engine;
      const enterKind = busyEnterKind(steerEngine, await busyEnterFor(sid, steerEngine));
      const busyRoute = busyEnterRoute({ busy: busyBySessionRef.current[sid], canSteer: enterKind === 'steer' });
      if (busyRoute === 'after-rebuild') { fail('priming'); return; }
      if (busyRoute === 'queue') { fail('unsupported'); return; }

      const taken = takeQueuedForSteer(queuesBySessionRef.current[sid] || [], queueId);
      if (!taken || taken.item.afterRebuild) return;   // 已经被自动发走 / 撤回了
      const item = taken.item;
      queuesBySessionRef.current = { ...queuesBySessionRef.current, [sid]: taken.queue };
      setQueuesBySession((prev) => ({ ...prev, [sid]: (prev[sid] || []).filter((i) => i.id !== queueId) }));
      const content = (item.pastes?.length ? expandPastes(item.content, item.pastes) : item.content).trim();
      let res: { steered: boolean; reason?: string };
      try {
        res = await steerMessage(content, sid, { attachments: item.attachments, sendText: steerPayload(content, item.attachments), msgId: carryControlMark(item.id, 'steer') });
      } catch {
        res = { steered: false, reason: 'ipc-error' };
      }
      const outcome = queueSteerOutcome(res);
      if (outcome === 'steered') { logBusyEnterLine(sid, 'steered', 'queue-card'); return; }
      /* 这一轮刚好结束、适配器自己起了一轮：消息已经在它手里（主进程把那一轮认成这条的），不放回去 */
      if (outcome === 'handed-off') { logBusyEnterLine(sid, 'handoff', 'queue-card'); return; }
      /* 先写进 ref 再放开：排空 effect 下一次跑时看到的就是放回原位的队列 */
      const restored = restoreQueuedAfterSteer(queuesBySessionRef.current[sid] || [], taken);
      queuesBySessionRef.current = { ...queuesBySessionRef.current, [sid]: restored };
      setQueuesBySession((prev) => ({ ...prev, [sid]: restoreQueuedAfterSteer(prev[sid] || [], taken) }));
      fail(res.reason || 'failed');
    } finally {
      queueSteerHoldRef.current.release(sid);
      setQueueRetryTick((n) => n + 1);
      if (!queueSteerHoldRef.current.held(sid)) setQueueSteeringIds((prev) => prev.filter((x) => x !== sid));
    }
  }, [currentSessionId, sessions, loopingIds, streamingIds, busyEnterFor, steerMessage]);

  const handleMoveQueuedMessage = useCallback((queueId: string, direction: -1 | 1, paneSid?: string) => {
    const sid = paneSid || currentSessionId;
    if (!sid) return;
    setQueuesBySession((prev) => {
      const queue = [...(prev[sid] || [])];
      const from = queue.findIndex((item) => item.id === queueId);
      const to = from + direction;
      if (from < 0 || to < 0 || to >= queue.length) return prev;
      // 「重建后发送」那几条不在排队卡片里，普通卡片不能和它们换位置
      if (queue[from].afterRebuild || queue[to].afterRebuild) return prev;
      const [item] = queue.splice(from, 1);
      queue.splice(to, 0, item);
      return { ...prev, [sid]: queue };
    });
  }, [currentSessionId]);

  /*
    **等待退出期间不排空队列** —— agent-board「拉取并重启」请 KiroLex 退出时，正在跑的那几轮跑完就退；
    排着的消息不再开新一轮（它们落盘在 ui-state 里，重启后原样恢复）。取消等待就照常排空。
  */
  const [quitPending, setQuitPending] = useState(false);
  useEffect(() => {
    void window.kiroApi.getPendingQuit?.().then((p) => setQuitPending(!!p)).catch(() => {});
    return window.kiroApi.onPendingQuit?.(setQuitPending);
  }, []);

  /*
    排空那一批的诊断和账本（sendOutbox / sendTrace，第 7 轮「断线重连后发的消息被吞」）—— 抽成这几个，排空 effect 本身照旧好读：
    取出来之前记账；归档了退回输入框；放回队列时把原因写进日志和卡片；结果回来后划账（主进程说「没发出去」的留着，刷新后退回输入框）。
  */
  const queueDequeued = (sessionId: string, messageId: string, consumed: QueuedMessage[]) => {
    updateOutbox((box) => withOutboxEntry(box, sessionId, queueOutboxEntry(messageId, consumed)));
    traceSend('dequeue', { sessionId, messageId, queueId: consumed.map((item) => item.id).join(','), chars: consumed.reduce((n, item) => n + item.content.length, 0) });
  };
  const returnArchivedQueue = (error: unknown, sessionId: string, messageId: string, consumed: QueuedMessage[]): boolean => {
    if (!(error instanceof QueuedSendRefused) || error.reason !== 'archived') return false;
    /* 归档的会话不接消息：原样放回队头、标「等你决定」（原文、附件、粘贴块都在），说清为什么 —— 不自动重试，也不丢 */
    traceSend('requeue', { sessionId, messageId, reason: 'held: archived' });
    const back = sealRetryBatch(consumed, messageId).map((item) => ({ ...item, held: 'archived' as const }));
    updateOutbox((box) => awaitQueueCard(box, sessionId, messageId));   // 卡片（整批）落盘后再划账
    setQueuesBySession((prev) => ({ ...prev, [sessionId]: requeueAtHead(prev[sessionId] || [], back) }));
    noteSessionError(sessionId, tRef.current('This chat is archived, so the queued message was not sent. It is kept in the queue; unarchive the chat, then press Send on its card.'));
    return true;
  };
  const noteQueueRetry = (sessionId: string, messageId: string, error: any) => {
    const failure = error instanceof QueuedSendRefused ? tRef.current('this chat is still loading') : cleanIpcError(error) || String(error?.message || error || '');
    traceSend('requeue', { sessionId, messageId, reason: failure });
    /* 接着就把这一批放回队头（排空的 catch）：账等卡片（整批）落盘再划，不在 finally 里立刻划 */
    updateOutbox((box) => awaitQueueCard(box, sessionId, messageId));
    /* 卡片上写出来（不再只有控制台里一句）：连不上的原因 + 会自动重试 */
    setQueueFailure((prev) => ({ ...prev, [sessionId]: failure }));
  };
  const queueSettled = (sessionId: string, messageId: string, failed: boolean, heldUnsent: boolean) => {
    if (!failed) {
      traceSend('prompt-done', { sessionId, messageId, reason: 'queued' });
      setQueueFailure((prev) => { if (!(sessionId in prev)) return prev; const next = { ...prev }; delete next[sessionId]; return next; });
    } else if (heldUnsent) {
      traceSend('prompt-failed', { sessionId, messageId, reason: 'unsent (marked for Resend, not re-queued)' });
    }
    /* 结果回来了：成功 → 划掉；标了没发出去的留着；**放回了队列的（已标 awaitCard）等那张卡片（整批）落盘再划**（setQueues 只是排了一次更新） */
    updateOutbox((box) => (heldUnsent ? holdOutboxEntry(box, sessionId, messageId)
      : box[sessionId]?.some((e) => e.messageId === messageId && e.awaitCard) ? box : withoutOutboxEntry(box, sessionId, messageId)));
  };

  // Drain every session independently when it becomes idle. This continues in
  // the background after the user switches chats, matching MeshClaw slots.
  useEffect(() => {
    if (quitPending) return;
    /* 刷新后先等新建阶段的快照：不然恢复出来的排队消息会抢在「这条会话启动失败了」之前发出去 */
    if (!createStagesLoaded) return;
    for (const [sessionId, queue] of Object.entries(queuesBySession)) {
      if (
        queue.length === 0 ||
        !!queue[0].held ||
        streamingIds.includes(sessionId) ||
        // Backend occupied (turn / attaching / model swap / HISTORY REBUILD).
        // Draining into a rebuild would be rejected by main as "active turn";
        // the queue simply waits until the backend is free.
        isBackendOccupied(busyBySession[sessionId]) ||
        /* 新建的会话还没就绪（或启动失败）：就绪后自动发；失败了等你点「重试 / 改成本机运行」 */
        startupBlocksSend(createStages[sessionId]) ||
        /* 还在连：连上再发（connectingSend.ts） */
        waitsForConnection(connectingFactsFor(sessionId)) ||
        // A loop owns its session, and it is idle BETWEEN iterations — exactly when
        // this drain would fire and slip a queued message between two loop turns.
        loopingIds.includes(sessionId) ||
        queueSendingRef.current.has(sessionId) ||
        /* 排队卡片的 steer 还在等结果：等它放回原位 / 拿掉再发，不然后面那条会越过它 */
        queueSteerHoldRef.current.held(sessionId) ||
        /* 上一次没发出去，还在退避期内（远端连不上时不再每次渲染都去捅 attach → preflight） */
        queueBackoffRef.current.blocked(sessionId, Date.now()) ||
        /* 正在自动重发被打断的那一轮：等它发出去，排队的跟在后面（否则会把没答的问题顶掉） */
        recoveringIds.includes(sessionId) ||
        (sessionId === currentSessionId && (
          switchingModel || switchingAgent
        )) ||
        /*
          从磁盘恢复的条目不抢跑（见 `QueuedMessage.restored`）：只有「那一轮还在跑」或者「你正打开着它」
          的时候才发。否则一个几天前排下的队列会在你刚打开应用的那一刻自己发出去。
        */
        (queue[0]?.restored
          && sessionId !== currentSessionId
          && !streamingIds.includes(sessionId)
          && !isBackendOccupied(busyBySession[sessionId]))
      ) continue;

      // 「合并排队消息」只在这里（发送时）生效：关着一张一张发，开着把队首最多 10 张合并成一条（`queueBatch.ts`）。
      // 「重建历史中，结束后发送」的那条单独作为下一条发出，不和后面的排队合并。
      /* 队首是一批没发成的：原样重发（同一批、同一个 id，不看合并开关、不并进后来排的）—— 见 `pickQueuedBatch` */
      const picked = pickQueuedBatch(queue, settings.mergeQueuedMessages && !queue[0].afterRebuild, queuedBatch);
      const consumed = picked.items;
      const consumedIds = new Set(consumed.map((item) => item.id));
      const content = joinQueuedBatch(consumed, (n) => tRef.current('[{n} queued messages merged]', { n }));
      // Placeholders stay in `content` (display/transcript); the delivered prompt
      // gets the expanded text.
      const queuedPastes = consumed.flatMap((item) => item.pastes || []);
      const deliveredContent = queuedPastes.length ? expandPastes(content, queuedPastes) : content;
      // Same file queued twice must not be referenced twice in the file-ref block.
      const attachments = consumed
        .flatMap((item) => item.attachments)
        .filter((file, i, arr) => arr.findIndex((other) => other?.path === file?.path) === i);

      queueSendingRef.current.add(sessionId);
      queueDequeued(sessionId, picked.messageId, consumed);
      setQueuesBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] || []).filter((item) => !consumedIds.has(item.id)),
      }));
      /*
        **messageId 跟着排队条目走**（`pickQueuedBatch`）：发到一半失败、放回队头再发时还是同一个 id，
        主进程认得出这是同一次提交 —— 已经落过盘的不再追加一条（原来每次现生成，同一条消息在会话里一遍遍出现）。
        经控制入口排进来的那张 id 带标记，发出去时气泡上照样标「经控制入口发送」。
      */
      /* 这一批里有从「交给适配器却没轮到」放回来的：它们原来的 id 跟着发出去、落进 transcript（重启恢复据此不再放回第二遍） */
      const fromHandoff = consumed.map((item) => item.fromHandoff).filter((x): x is string => !!x);
      const rerunOf = queuedRerunTarget(consumed);
      const sendOpts = {
        ...(queuedPastes.length ? { displayText: content, pastes: queuedPastes } : null),
        messageId: picked.messageId,
        ...(fromHandoff.length ? { fromHandoff } : null),
        ...(rerunOf ? { rerunOf } : null),
      };
      let failed = false, heldUnsent = false;
      Promise.resolve(sendQueuedMessage(sessionId, deliveredContent, attachments, sendOpts))
        .then(() => { queueBackoffRef.current.ok(sessionId); })
        .catch((error) => {
          failed = true;
          if (returnArchivedQueue(error, sessionId, picked.messageId, consumed)) return;
          /* 主进程说这一条已经发过、也答过了：再放回去发多少次都是这个结论 —— 不放回 */
          if (isDuplicateMessageError(String(error?.message || error))) {
            console.warn('Queued message already answered; not re-queued:', error);
            queueBackoffRef.current.ok(sessionId);
            return;
          }
          /*
            **模型的安全过滤把整条会话标记了**：这一条已经落盘、卡片挂在它后面；放回队列退避重发只会被同样拦下、
            卡片一张张叠 —— 不放回，换了模型点「重跑」（safeguardError.ts）
          */
          if (isSafeguardReport(String(error?.message || error))) {
            console.warn('Queued message blocked by the model safety filter; not re-queued:', error);
            queueBackoffRef.current.ok(sessionId);
            return;
          }
          /*
            **没发出去**（断网时你按了停止 / 恢复后又断了 / 重建历史没完成，netOffline.isUnsentReport）：消息已经标成「没发出去」+「重发」
            （useAcp.sendQueuedMessage），不放回队列自动重发 —— 按了停止还自己再发，等于停止没用。
          */
          if (isUnsentReport(String(error?.message || error))) {
            heldUnsent = true;
            console.warn('Queued message not sent (network / stopped); marked for Resend, not re-queued:', error);
            queueBackoffRef.current.ok(sessionId);
            return;
          }
          /* 等一等再试：退避到点叫醒这个 effect（不到点它会跳过这条会话） */
          noteQueueRetry(sessionId, picked.messageId, error);
          const now = Date.now();
          const retryAt = queueBackoffRef.current.fail(sessionId, now);
          window.setTimeout(() => setQueueRetryTick((n) => n + 1), Math.max(0, retryAt - now) + 50);
          // The backend remains authoritative. If the original turn (including
          // compaction) was still busy or delivery otherwise failed, restore the
          // exact items at the head and preserve FIFO order.
          console.error('Queued message delivery deferred:', error);
          setQueuesBySession((prev) => {
            const existing = prev[sessionId] || [];
            const existingIds = new Set(existing.map((item) => item.id));
            /* 盖上这一批的 id 和边界（`sealRetryBatch`，跟着队列落盘）：重试完成前不重新分批 */
            const restored = sealRetryBatch(consumed.filter((item) => !existingIds.has(item.id)), picked.messageId);
            return { ...prev, [sessionId]: [...restored, ...existing] };
          });
        })
        .finally(() => {
          queueSendingRef.current.delete(sessionId);
          queueSettled(sessionId, picked.messageId, failed, heldUnsent);
        });
    }
  }, [
    queuesBySession,
    streamingIds,
    busyBySession,
    createStages,
    createStagesLoaded,
    status,
    connectingSessionIds,
    settings.mergeQueuedMessages,
    sendQueuedMessage,
    currentSessionId,
    switchingModel,
    switchingAgent,
    quitPending,
    queueRetryTick,
    recoveringIds,
  ]);

  /*
    **窗口刷新 / 重启之后对一遍「已交给主进程、还没确认」的账**（sendOutbox.ts，第 7 轮「断线重连后发的消息被吞」）。
    会话列表读回来之后跑一次：transcript 里已经有的（主进程落盘了，这一轮的恢复归 turnRecovery）划掉；没有的放回这条会话的队头
    （可见的排队卡片、`restored`，同一个消息 id —— 主进程按 id 去重）；标了「没发出去、等你决定」的退回输入框并说一声。
    会话已经不在了（删掉了）也划掉；transcript 读不到的先留着，下次再对。
  */
  const outboxCheckedRef = useRef(false);
  useEffect(() => {
    if (!hydrated || !createStagesLoaded || outboxCheckedRef.current) return;
    outboxCheckedRef.current = true;
    const snapshot = outboxRef.current;
    const sids = Object.keys(snapshot);
    if (!sids.length) return;
    void (async () => {
      const onDisk: Record<string, Set<string> | null> = {};
      for (const sid of sids) {
        if (!sessions.some((x) => x.id === sid)) {
          for (const e of snapshot[sid]) traceSend('dropped', { sessionId: sid, messageId: e.messageId, reason: 'outbox: session no longer exists' });
          updateOutbox((box) => { const next = { ...box }; delete next[sid]; return next; });
          continue;
        }
        try {
          const t = await window.kiroApi.readTranscript(sid);
          onDisk[sid] = new Set((Array.isArray(t) ? t : []).map((m: any) => String(m?.id || '')));
        } catch { onDisk[sid] = null; }
      }
      /* 忙时 Enter 那条交给了 steer / 适配器（账记在那个 id 下）：pending steer 落了盘、主进程记着 handoff → 由它们那段放回，不放第二遍 */
      const handedOver = new Set([...(orphanSteerIdsRef.current || []), ...await Promise.race([handoffIdsRef.current!.promise, new Promise<Set<string>>((r) => setTimeout(() => r(new Set()), 5000))])]);
      for (const ids of Object.values(onDisk)) if (ids) for (const id of handedOver) ids.add(id);
      const r = recoverOutbox(Object.fromEntries(Object.entries(snapshot).filter(([sid]) => sid in onDisk)), (sid) => onDisk[sid] ?? null);
      for (const { sessionId, messageId } of r.onDisk) {
        traceSend('outbox-on-disk', { sessionId, messageId });
        updateOutbox((box) => withoutOutboxEntry(box, sessionId, messageId));
      }
      for (const [sessionId, items] of Object.entries(r.requeue)) {
        for (const it of items) traceSend('outbox-recovered', { sessionId, messageId: it.retryBatch?.id || it.id, queueId: it.id, chars: it.content.length });
        setQueuesBySession((prev) => ({ ...prev, [sessionId]: requeueAtHead(prev[sessionId] || [], items as QueuedMessage[]) }));
        /* 卡片落盘之后再划（队列落盘那段 withoutQueuedEntries，整批都在才划）：在那之前刷新，账上的还在、下次照样放回 */
        for (const id of r.requeued[sessionId] || []) updateOutbox((box) => awaitQueueCard(box, sessionId, id));
      }
      for (const { sessionId, messageId } of r.held) {
        /* 已经随上面那批放回了卡片（带 held）：说一声，等你在卡片上点「发送」 */
        traceSend('outbox-recovered', { sessionId, messageId, reason: 'held: unsent before reload' });
        noteSessionError(sessionId, tRef.current('A message that was not sent before the window reloaded is waiting in the queue. Press Send on its card to send it.'));
      }
    })();
  }, [hydrated, createStagesLoaded, sessions, noteSessionError]);

  /*
    **钉住的会话真正闲下来 → 系统通知**（判定见 `idleNotify.ts`）。

    "闲"要把排队算进去：队列非空、或者排队那条正在发（`queueSendingRef`，那条还没开始流式时
    其他状态看起来全是闲的）都算忙。`stepIdle` 要求闲置持续 `IDLE_SETTLE_MS` 才算数，所以这里
    除了状态变化时查一次，还要在它说"再等 N ms"的时候定时再查 —— 那时 ref 里的发送标记可能已经
    清掉了，而清掉它不会触发重渲染。窗口在不在前台由主进程判断。
  */
  const idleTracksRef = useRef<Map<string, IdleTrack>>(new Map());
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const evaluateIdleRef = useRef<() => void>(() => {});
  evaluateIdleRef.current = () => {
    const now = Date.now();
    let recheck: number | null = null;
    const seen = new Set<string>();
    for (const session of sessions) {
      if (!session.id || session.id.startsWith('pending_')) continue;
      seen.add(session.id);
      const sid = session.id;
      const decision = stepIdle(idleTracksRef.current.get(sid), {
        pinned: !!session.pinned && !session.archived,
        busy: streamingIds.includes(sid)
          || (queuesBySessionRef.current[sid]?.length ?? 0) > 0
          || queueSendingRef.current.has(sid)
          || isBackendOccupied(busyBySession[sid])
          || recoveringIds.includes(sid)
          || loopingIds.includes(sid),
        awaitingPermission: !!permissionRequests[sid],
        outcome: turnOutcomeOf(sid),
      }, now);
      idleTracksRef.current.set(sid, decision.track);
      if (decision.recheckInMs !== null) recheck = Math.min(recheck ?? Infinity, decision.recheckInMs);
      if (decision.notify) {
        void window.kiroApi.notifySessionIdle?.({
          sessionId: sid,
          title: displayTitle(settings.language, (session.title || '').trim()) || 'KiroLex',
          body: idleNoticeBody(settings.language, decision.notify),
        }).catch(() => {});
      }
    }
    for (const sid of Array.from(idleTracksRef.current.keys())) {
      if (!seen.has(sid)) idleTracksRef.current.delete(sid);
    }
    if (idleTimerRef.current) { clearTimeout(idleTimerRef.current); idleTimerRef.current = null; }
    if (recheck !== null) {
      idleTimerRef.current = setTimeout(() => { idleTimerRef.current = null; evaluateIdleRef.current(); }, recheck + 50);
    }
  };
  useEffect(() => {
    evaluateIdleRef.current();
  }, [sessions, streamingIds, queuesBySession, busyBySession, recoveringIds, loopingIds, permissionRequests]);
  useEffect(() => () => { if (idleTimerRef.current) clearTimeout(idleTimerRef.current); }, []);

  /*
    **上下文占用：提醒条上的两颗按钮 + 自动压缩**（判据都在 `main/contextReminder.ts`）。
    压缩 = 引擎现有的压缩命令（kiro / Claude Code 的 `/compact`，和「管理上下文 → 压缩」同一条）；Codex 没有，只给换后端会话。
    换后端会话 = `acp:new-backend-session`（同 SafeguardCard 那颗，上下文跟着下一条带过去）。都按这一格自己的会话。
  */
  const autoCompactTracksRef = useRef<Map<string, AutoCompactTrack>>(new Map());
  /*
    **等主进程说压完了**（`acp:compact-finished`）：kiro 的 /compact 回 end_turn 时压缩还在后台跑，那一刻说「已压缩」是假的。
    发 /compact **之前**先登记（同步引擎在这一轮结束前就报完了），兜底等到 3 分钟超时之后再多 30 秒。
  */
  const compactFinishWaitersRef = useRef<Map<string, Array<(by: CompactFinishedBy | null) => void>>>(new Map());
  useEffect(() => window.kiroApi.onCompactFinished?.(({ sessionId, by }) => {
    const list = compactFinishWaitersRef.current.get(sessionId);
    compactFinishWaitersRef.current.delete(sessionId);
    for (const go of list || []) go(by);
  }), []);
  const waitCompactFinished = useCallback((sid: string): Promise<CompactFinishedBy | null> => new Promise((resolve) => {
    let done = false;
    const go = (by: CompactFinishedBy | null) => { if (!done) { done = true; clearTimeout(timer); resolve(by); } };
    const timer = setTimeout(() => {
      const list = compactFinishWaitersRef.current.get(sid)?.filter((f) => f !== go);
      if (list?.length) compactFinishWaitersRef.current.set(sid, list); else compactFinishWaitersRef.current.delete(sid);
      go(null);
    }, COMPACT_WAIT_MAX_MS + 30_000);
    compactFinishWaitersRef.current.set(sid, [...(compactFinishWaitersRef.current.get(sid) || []), go]);
  }), []);
  /** 手动压了一次：读数降到阈值以下之前，自动压缩不跟着再压一次（压缩那一轮结束也算「一轮结束」）。 */
  const disarmAutoCompact = useCallback((sid: string) => {
    const cur = autoCompactTracksRef.current.get(sid);
    autoCompactTracksRef.current.set(sid, { wasRunning: cur?.wasRunning ?? false, turnEnded: cur?.turnEnded ?? false, armed: false });
  }, []);
  const handleContextCompact = useCallback(async (sid: string | null, pct: number): Promise<{ ok: boolean; error?: string }> => {
    const session = sid ? sessions.find((s) => s.id === sid) : undefined;
    const command = compactCommandFor(session?.engine);
    if (!sid || !command) return { ok: false };
    if (composerRunning(streamingIds.includes(sid), busyBySession[sid])
      || isBackendOccupied(busyBySession[sid]) || loopingIds.includes(sid) || queueSendingRef.current.has(sid)) {
      return { ok: false, error: tRef.current('Compact after this turn ends') };
    }
    /* 在等你重发被停下的那一轮：/compact 会被当成那次重发、截掉停下的消息和半截回复 —— 不发（按钮也是灰的） */
    if (interruptedSessionIds.includes(sid)) return { ok: false, error: tRef.current('Resend the stopped turn from the composer first; compacting now would replace it') };
    window.kiroApi.logContext?.({ kind: 'compact', sessionId: sid, pct, via: 'remind' });
    disarmAutoCompact(sid);
    /*
      **不走输入框那条发送**（handleSendMessage）：那条会把输入框里还没发的附件一起带上、发完清空，
      附件就跟着 /compact 走了。这里和自动压缩同一条：按目标会话发、不带附件、不动草稿、不抢焦点；
      maintenance 再兜一道 —— 会话在等你重发被停下的那一轮时不发（不吃覆盖标记、不截记录）。
    */
    queueSendingRef.current.add(sid);
    try {
      if (await sendQueuedMessage(sid, command, [], { maintenance: true }) === 'skipped') {
        window.kiroApi.logContext?.({ kind: 'compact', sessionId: sid, pct, via: 'remind-skipped' });
        return { ok: false, error: tRef.current('Resend the stopped turn from the composer first; compacting now would replace it') };
      }
      return turnOutcomeOf(sid).kind === 'ok' ? { ok: true } : { ok: false };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || err || '') };
    } finally {
      queueSendingRef.current.delete(sid);
    }
  }, [sessions, streamingIds, busyBySession, loopingIds, interruptedSessionIds, sendQueuedMessage, disarmAutoCompact, turnOutcomeOf]);
  const handleContextNewBackend = useCallback(async (sid: string | null, pct: number) => {
    if (!sid) return { ok: false };
    window.kiroApi.logContext?.({ kind: 'compact', sessionId: sid, pct, via: 'new-backend' });
    const r = await window.kiroApi.newBackendSession?.(sid);
    return r ? { ok: !!r.ok, error: r.error } : { ok: false };
  }, []);
  /*
    自动压缩：每次会话状态 / 读数变化走一步 `stepAutoCompact`。只在一轮结束、会话空闲（不在跑、后端没被占、没有排队、
    没在发、没在循环 / 自动重发 / 换模型、没在等权限、没在等待退出）且读数到了阈值时发；发了之后读数没降到阈值以下就不再发。
    发的时候占住 `queueSendingRef`，排空队列那边这期间不往同一条会话里发。
  */
  useEffect(() => {
    const enabled = settings.autoCompactContext === true;
    const thresholdPct = normalizeAutoCompactPct(settings.autoCompactPct);
    for (const session of sessions) {
      const sid = session.id;
      if (!sid || sid.startsWith('pending_') || session.archived) continue;
      const running = composerRunning(streamingIds.includes(sid), busyBySession[sid]);
      const idle = !running
        && !quitPending
        && attachedSessionIds.includes(sid)
        && !connectingSessionIds.includes(sid)
        && !isBackendOccupied(busyBySession[sid])
        && (queuesBySessionRef.current[sid]?.length ?? 0) === 0
        && !queueSendingRef.current.has(sid)
        && !recoveringIds.includes(sid)
        && !loopingIds.includes(sid)
        && !permissionRequests[sid]
        && !(sid === currentSessionId && (switchingModel || switchingAgent));
      const pct = usageOf(sid)?.contextPercent ?? NaN;
      /* 停止 / 打断 / 出错结束的那一轮不算（在等你重发，下一条会覆盖它）—— outcome 是 ref，停止时同步就记上了，比 interruptedSessionIds 早 */
      const interrupted = interruptedSessionIds.includes(sid) || turnOutcomeOf(sid).kind !== 'ok';
      const step = stepAutoCompact(autoCompactTracksRef.current.get(sid), { running, idle, pct, enabled, thresholdPct, engine: session.engine, interrupted });
      autoCompactTracksRef.current.set(sid, step.track);
      if (!step.command) continue;
      const command = step.command;
      window.kiroApi.logContext?.({ kind: 'compact', sessionId: sid, pct, via: 'auto' });
      queueSendingRef.current.add(sid);
      void (async () => {
        let ok = false;
        /* 先登记再发：同步引擎在这一轮结束前就报完了 */
        const finished = waitCompactFinished(sid);
        try {
          /* maintenance：会话在等你重发被打断的那一轮时不发（不吃覆盖标记、不截记录） */
          if (await sendQueuedMessage(sid, command, [], { maintenance: true }) === 'skipped') {
            window.kiroApi.logContext?.({ kind: 'compact', sessionId: sid, pct, via: 'auto-skipped' });
            return;
          }
          ok = turnOutcomeOf(sid).kind === 'ok';
        } catch { ok = false; }
        finally { queueSendingRef.current.delete(sid); }
        /* 那一轮成了也还要等主进程确认压完（kiro 的压缩在 end_turn 之后才真正做完）；出错的不等 */
        const kind = autoCompactNoteKind(ok ? await finished : null, ok);
        if (kind === 'stopped') return;
        const text = kind === 'done'
          ? tRef.current('🗜️ Context was at {pct}%, so KiroLex compacted it automatically (Settings → Chats → auto-compact).', { pct: Math.round(pct) })
          : kind === 'unconfirmed'
          ? tRef.current('⚠️ Context was at {pct}%; KiroLex sent /compact automatically but saw no sign it finished within 3 minutes, so queued messages went out anyway.', { pct: Math.round(pct) })
          : tRef.current('⚠️ Context was at {pct}%; KiroLex tried to compact it automatically, but that did not succeed.', { pct: Math.round(pct) });
        try { await window.kiroApi.sessionNote?.(sid, text, noteVariants(text)); } catch { /* 提示写不进去不挡别的 */ }
      })();
    }
  }, [sessions, streamingIds, busyBySession, usageBySession, queuesBySession, attachedSessionIds, connectingSessionIds, recoveringIds, loopingIds, permissionRequests, currentSessionId, switchingModel, switchingAgent, quitPending, interruptedSessionIds, settings.autoCompactContext, settings.autoCompactPct, sendQueuedMessage, usageOf, turnOutcomeOf, waitCompactFinished]);

  // Drop queues whose sessions were deleted or archived.
  useEffect(() => {
    const liveIds = new Set(sessions.filter((session) => !session.archived).map((session) => session.id));
    setQueuesBySession((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([sessionId]) => liveIds.has(sessionId)));
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [sessions]);

  const [sidebarWidth, setSidebarWidth] = useState(() => {
    try {
      const saved = uiGet('kirolex-sidebar-width');
      if (saved) return parseInt(saved, 10);
    } catch {}
    return 240;
  });
  /* 左侧会话栏收没收起 —— 「重启后恢复界面状态」开着时活过重启（见 `uiRestore`） */
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => restoreGet('kirolex-sidebar-hidden') === '1');
  useEffect(() => { restoreSet('kirolex-sidebar-hidden', sidebarCollapsed ? '1' : null); }, [sidebarCollapsed]);
  const isResizingRef = useRef(false);
  // Resizable width for the right-side file panel (drag its left edge).
  const [fileViewerWidth, setFileViewerWidth] = useState(() => {
    try {
      const saved = uiGet('kirolex-fileviewer-width');
      if (saved) return parseInt(saved, 10);
    } catch {}
    return 520;
  });
  /*
    **右侧文件 / comment 栏最宽能到多少** ——「windows 版本的 comment 栏似乎可以无限往左拉压缩左侧会话和侧栏的空间」。
    原来只有一个固定上限 1100px：窗口一宽（Windows 上常见的 1920 逻辑像素），1100 就挤得动左边 ——
    会话区被压到几十像素、侧栏也跟着被压窄。上限改成**跟着窗口走**：窗口宽 − 侧栏（开着时）− 会话区至少留的那么宽，
    不再另外封顶 1100（大窗口里它先卡住，会话区留着 500 多 px 也拉不动，见 panelFit.ts 的 filePanelMax）。
    拖的时候按它夹，窗口变窄 / 侧栏打开时显示也按它夹（存的宽度不动，窗口再变宽就回到你拖的那个宽度）。
  */
  /*
    **右侧预览栏可以藏起来** ——「预览侧栏现在没有隐藏按钮，这个就很不方便」。原来只有一个 ✕，而它关掉的是
    **所有标签**（连同每份文件的 comment 状态入口）。藏起来只是不占地方：标签都留着，右边缘那条点一下就回来；
    从会话里再点开一个文件也会把它放出来。跟着「重启后恢复界面状态」一起记。
  */
  const [fileViewerHidden, setFileViewerHidden] = useState(() => restoreGet('kirolex-fileviewer-hidden') === '1');
  useEffect(() => { restoreSet('kirolex-fileviewer-hidden', fileViewerHidden ? '1' : null); }, [fileViewerHidden]);
  /*
    **「📦 产出」**（OutputsPopover.tsx / OutputsPanel.tsx / outputsView.ts，列表由主进程 sessionOutputs.ts 算）：聊天区「📦 N」胶囊
    （分屏在标题栏、单格浮在聊天区右上角），点了在胶囊下方弹出这条会话的关键产出浮层。预览栏里不占标签（2026-12-18：「只有 1 个产出也要多占一个标签，没必要」）。
    屏上的会话（当前 + 分屏里的）各取一份，outputs.json 一变就重取。设置「其他功能」里关掉「显示 📦 产出」= 胶囊不出现。
  */
  const outputsEnabled = settings.showOutputs !== false;
  const [outputsBySession, setOutputsBySession] = useState<Record<string, OutputsList>>({});
  /** 弹着浮层的那条会话和它的胶囊位置（同一时刻最多一个） */
  const [outputsPop, setOutputsPop] = useState<{ sid: string; anchor: { left: number; right: number; top: number; bottom: number } } | null>(null);
  const closeOutputsPop = useCallback(() => setOutputsPop(null), []);
  /** 「🕘 历史」弹窗开着的是哪个标签的哪份文件 */
  const [historyFor, setHistoryFor] = useState<{ tabId: string; path: string; sessionId: string | null | undefined } | null>(null);
  /**
   * **修订模式的小圆点**：有未定稿改动的标签，标题旁一个小圆点（revisionClient.ts，从盘上的改动记录读 —— 切会话、重启后照样在）。
   * 标签一变就按各自的主人会话问一次；预览里接受 / 定稿之后缓存当场更新。
   */
  const revPending = usePendingRevisions();
  const revTabsSig = allFileTabs.map((x) => `${x.ownerSessionId || ''}|${x.path}`).join('\n');
  useEffect(() => {
    const bySid = new Map<string, string[]>();
    for (const x of allFileTabs) {
      if (x.image || x.binary && !isDeckPath(x.path)) continue;
      bySid.set(x.ownerSessionId || '', [...(bySid.get(x.ownerSessionId || '') || []), x.path]);
    }
    for (const [sid, paths] of bySid) void refreshPending(sid || undefined, paths);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revTabsSig]);
  /** 当前预览的这份文件有几个历史版本（不算和当前内容一样的那一版）—— 0 = 不显示「🕘 历史」 */
  const [historyCount, setHistoryCount] = useState<{ path: string; n: number } | null>(null);
  const [historyTick, setHistoryTick] = useState(0);
  const outputsSessions = useMemo(
    () => [...new Set([currentSessionId, ...panes].filter((x): x is string => !!x && !x.startsWith('pending_')))],
    [currentSessionId, panes],
  );
  const outputsSessionsRef = useRef<string[]>([]);
  outputsSessionsRef.current = outputsSessions;
  const loadOutputs = useCallback((sid: string) => {
    void window.kiroApi.outputsList?.(sid)
      .then((list) => { if (list) setOutputsBySession((prev) => ({ ...prev, [sid]: list })); })
      .catch(() => { /* 读不到就不显示 */ });
  }, []);
  useEffect(() => {
    if (!outputsEnabled) return;
    for (const sid of outputsSessions) loadOutputs(sid);
  }, [outputsEnabled, outputsSessions.join(','), loadOutputs]);
  useEffect(() => {
    if (!outputsEnabled) return;
    return window.kiroApi.onOutputsChanged?.(({ sessionId }) => {
      if (outputsSessionsRef.current.includes(sessionId)) loadOutputs(sessionId);
    });
  }, [outputsEnabled, loadOutputs]);
  const [winWidth, setWinWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setWinWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  /*
    **窗口放不下时两边的栏临时让位** —— 界面缩放调大以后（1024 宽的窗口开 200% 只剩 512 CSS px），
    侧栏 + 预览栏的最低宽度会把聊天区挤没。这里只算「这一刻要不要临时收起」，不改、不存用户自己的开关；
    用户在当前宽度下亲手点开的那一栏（panelPins，记的是点开时的窗口宽度）不收。规则见 panelFit.ts。
  */
  const [panelPins, setPanelPins] = useState<{ sidebarAt: number | null; previewAt: number | null }>({ sidebarAt: null, previewAt: null });
  const autoFold = autoFoldPanels({
    winWidth,
    sidebarWidth,
    sidebarCollapsed,
    previewOpen: !!(fileViewerLoading || fileViewer) && !fileViewerHidden,
    previewWidth: FILE_PANEL_MIN,
    pinnedSidebar: panelPins.sidebarAt === winWidth,
    pinnedPreview: panelPins.previewAt === winWidth,
  });
  const sidebarHidden = sidebarCollapsed || autoFold.sidebar;
  const previewHidden = fileViewerHidden || autoFold.preview;
  /** 「在 KiroLex 外被修改了」提示条：重新加载 / 忽略；这份文件上有没提交的批注 / 草稿时写明重新加载会怎样（不静默动草稿） */
  const historyPath = fileViewer && !fileViewer.gone ? fileViewer.path : '';
  const historyOwner = fileViewer?.ownerSessionId || currentSessionId;
  useEffect(() => {
    if (!historyPath) { setHistoryCount(null); return; }
    let live = true;
    void window.kiroApi.historyList?.(historyOwner, historyPath)
      .then((list) => { if (live) setHistoryCount({ path: historyPath, n: Array.isArray(list) ? list.length : 0 }); })
      .catch(() => { if (live) setHistoryCount({ path: historyPath, n: 0 }); });
    return () => { live = false; };
  }, [historyPath, historyOwner, fileViewer?.changedAt, fileViewer?.mtimeMs, historyTick]);
  const hasHistory = !!historyPath && historyCount?.path === historyPath && historyCount.n > 0;
  const externalBanner = fileViewer?.external ? (() => {
    const tab = fileViewer;
    const drafts = pendingMarksIn(restoreGetJson<Record<string, unknown>>(REVIEW_MARKS_KEY), tab.ownerSessionId, tab.path);
    return (
      <div className="pv-ext-banner" role="alert">
        <span className="pv-ext-text">{t('This file was changed outside KiroLex')}</span>
        <button type="button" className="pv-ext-btn primary" onClick={() => void refreshFileTab(tab.id, tab.path)}>{t('Reload')}</button>
        <button type="button" className="pv-ext-btn" onClick={() => setFileTabs((prev) => prev.map((x) => (x.id === tab.id ? { ...x, external: undefined } : x)))}>{t('Ignore')}</button>
        {drafts > 0 && (
          <div className="pv-ext-drafts">
            {t('This file still has {n} unsubmitted comments / drafts. Reloading does not delete them, but they are attached by line number: if the outside change edited or moved those lines, a draft can end up on a different line, or be dropped the next time comments are opened because its line no longer matches. Ignore keeps the old text and the drafts as they are.', { n: drafts })}
          </div>
        )}
      </div>
    );
  })() : null;
  /** 「本次改了 N 处」顶部条挂在 💬 / 原文 那一行里（那一行不在时 PreviewChangeLayer 自己钉在正文上方） */
  const [changeSlot, setChangeSlot] = useState<HTMLDivElement | null>(null);
  /** 改动落地自动跳过去之前，停掉还在进行的「滚回上次位置」（见 `restoreScroll`），免得两边抢 */
  const stopScrollRestore = useCallback(() => { scrollRestoreStopRef.current?.(); readKeeper.scrollInput(true); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const previewOwnsFind = findOwner({ previewShown: !!fileViewer && !previewHidden, focusInPreview }) === 'preview';
  const fileViewerMax = filePanelMax({ winWidth, sidebarShownWidth: sidebarHidden ? 0 : sidebarWidth, chatMin: CHAT_MIN_WIDTH, panelMin: FILE_PANEL_MIN });
  const fileViewerShown = Math.min(fileViewerWidth, fileViewerMax);
  const handleFileResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizingRef.current = true;
    const startX = e.clientX;
    const startWidth = Math.min(fileViewerWidth, fileViewerMax);
    const onMouseMove = (ev: MouseEvent) => {
      if (!isResizingRef.current) return;
      // Panel sits on the RIGHT: dragging the left edge leftwards widens it.
      const newWidth = Math.max(FILE_PANEL_MIN, Math.min(fileViewerMax, startWidth + startX - ev.clientX));
      setFileViewerWidth(newWidth);
    };
    const onMouseUp = () => {
      isResizingRef.current = false;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, [fileViewerWidth, fileViewerMax]);
  useEffect(() => {
    try { uiSet('kirolex-fileviewer-width', String(fileViewerWidth)); } catch {}
  }, [fileViewerWidth]);

  const handleResizeStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isResizingRef.current = true;
    const startX = e.clientX;
    const startWidth = sidebarWidth;

    const onMouseMove = (ev: MouseEvent) => {
      if (!isResizingRef.current) return;
      const newWidth = Math.max(160, Math.min(500, startWidth + ev.clientX - startX));
      setSidebarWidth(newWidth);
    };

    const onMouseUp = () => {
      isResizingRef.current = false;
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      try {
        uiSet('kirolex-sidebar-width', String(sidebarWidth));
      } catch {}
    };

    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, [sidebarWidth]);

  // Save sidebar width when it changes
  useEffect(() => {
    try {
      uiSet('kirolex-sidebar-width', String(sidebarWidth));
    } catch {}
  }, [sidebarWidth]);

  /** One split pane = one fully interactive chat. Every prop is scoped to `sid`
   *  (messages, model, queue, attachments, permission request), and the write
   *  handlers focus that session first so the send pipeline stays single-path. */
  /** Per-pane fork/rerun callbacks with a STABLE identity.
   *
   *  These two are the only App callbacks handed to the MEMOISED message items, and as
   *  inline arrows (`onForkMessage={(id) => handleForkMessage(id, sid)}`) they were new
   *  on every App render -- so `memo` bailed out and all rendered groups re-rendered,
   *  markdown and syntax highlighting included. That happened on every focus switch and
   *  on every chunk arriving in ANY pane, which is the re-render Yinan kept seeing.
   *
   *  Created once per session id and never replaced; the current implementations are
   *  read through a ref, so a stable wrapper can never call a stale closure. */
  const paneCallbacksRef = useRef(new Map<string, { onFork: (messageId: string) => void; onRerun: (messageId: string, editedText: string) => void }>());
  const latestMessageApiRef = useRef({ handleForkMessage, handleRerunMessage });
  // No dep array: refresh after EVERY render, which is still before any user event can
  // fire one of the wrappers.

  /**
   * 校验一有问题就告诉那个会话 —— 「你需要让会话也知道报错」。
   *
   * 报错原来只画给人看:模型不知道「S7 产出的 ext:采集覆盖报告没人读」,你在那条对话里说「修一下」它只能猜,
   * 除非你手动按画布上那个「让它修」—— 最需要说话的时候会话恰好全聋。这里补上:有问题就发,一版结构只发一次。
   *
   * 等 1.2 秒再发:你在面板里改一个字就是一版新指纹,不缓一下就变成边打字边发提示词。
   */


  useEffect(() => { latestMessageApiRef.current = { handleForkMessage, handleRerunMessage }; });
  const paneMessageCallbacks = useCallback((sid: string | null) => {
    const key = sid ?? '__none__';
    const cache = paneCallbacksRef.current;
    let entry = cache.get(key);
    if (!entry) {
      entry = {
        onFork: (messageId: string) => latestMessageApiRef.current.handleForkMessage(messageId, sid || undefined),
        onRerun: (messageId: string, editedText: string) => latestMessageApiRef.current.handleRerunMessage(messageId, editedText, sid || undefined),
      };
      cache.set(key, entry);
    }
    return entry;
  }, []);


  /** 聊天区的「📦 N」胶囊：N = 这条会话显示的产出数；N = 0 或设置里关了就不渲染。点它开 / 关产出浮层 */
  const renderOutputsButton = (sid: string | null, corner: boolean) => {
    const list = sid ? outputsBySession[sid] : undefined;
    if (!sid || !showOutputsButton(list, outputsEnabled)) return null;
    const n = outputsCount(list, outputsEnabled);
    return (
      <button
        type="button"
        className={`chat-pane-btn outputs-btn${corner ? ' corner' : ''}`}
        title={t('Key outputs of this chat ({n})', { n })}
        aria-expanded={outputsPop?.sid === sid}
        /* 同 ✕：pointerdown 就动手（不被分屏切焦点那次重渲染吞掉）。再点一次收起 */
        onPointerDown={(e) => {
          e.stopPropagation(); e.preventDefault();
          if (outputsPop?.sid === sid) { setOutputsPop(null); return; }
          const r = e.currentTarget.getBoundingClientRect();
          setOutputsPop({ sid, anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom } });
          loadOutputs(sid);
        }}
        onClick={(e) => { e.stopPropagation(); }}
      >📦 {n}</button>
    );
  };
  const renderPane = (sid: string | null, wantFocused: boolean, withHeader: boolean, paneStyle?: React.CSSProperties) => {
    /**
     * 「聚焦」这件事只能由 `currentSessionId` 说了算 —— 「这个会话里为什么会出现 flow 会话的内容」。
     *
     * `focused=true` 的含义是「这一格渲染的是 hook 里那份**当前焦点会话**的 messages」(它是活的流)。
     * 而几个调用点是硬写 `true` 的:`renderPane(panes[0] || currentSessionId, true, …)`。一旦这两者不是同一条
     * 会话 —— 比如画布/注册刚把焦点切到 flow 会话,而这一格画的还是 `panes[0]` —— 那一格就会顶着**你这条会话
     * 的标题**,肚子里装着**flow 会话的消息**。这就是内容串台。
     *
     * 所以这里把它校正:声称聚焦但 id 不对,就按后台格渲染(读它自己的 paneViews/缓存)。调用点写错不再能
     * 造成串台,最多是这一格少一点实时性。
     */
    const focused = wantFocused && !!sid && sid === currentSessionId;
    const session = sid ? sessions.find((s) => s.id === sid) || null : null;
    // Stable identities, so the memoised message items can actually skip a re-render.
    const messageCallbacks = paneMessageCallbacks(sid);
    // `paneFallback` is not a nicety: on the render where focus LEAVES this chat its
    // PaneView does not exist yet (setPaneSessions runs in an effect), and the old
    // `paneViews[sid]` alone made the pane render as an EMPTY conversation for one
    // commit -- tearing down and re-creating every transcript row. See paneFallback.
    const view = sid && !focused ? (paneViews[sid] || paneFallback(sid)) : undefined;
    // `?? EMPTY_MESSAGES`, never `|| []`: a fresh [] each render is a new identity, and
    // identity is exactly what keeps the transcript from re-rendering. See paneFallback.
    const paneMessages = focused ? messages : (view?.messages ?? EMPTY_MESSAGES);
    const paneModel = focused
      ? selectedModel
      : ((session?.model && session.model !== 'auto') ? session.model : selectedModel);
    const inner = (
      <ChatArea
        paneFocused={focused}
        findSuspended={previewOwnsFind}
        messages={paneMessages}
        // A history rebuild is a real, cancellable operation even though its turn is
        // hidden: without counting it here the composer showed no Stop button at
        // all, so the rebuild (and any pending auto-resend) could not be called off.
        //
        // `busyBySession[sid] === 'turn'` is the AUTHORITATIVE half. `streamingIds`
        // is renderer state, so it is wiped by any reload of this window -- an HMR
        // update during a live turn was enough. The composer then believed the turn
        // had ended: Enter stopped steering and sent a NEW message instead, which
        // main rejected ("wait for the active turn") after the bubble was already on
        // screen. Main always knows whether a turn is running; ask it too.
        // 判据在 steerRoute.composerRunning —— 控制入口的 send 用同一个（`enterRoute`）
        isStreaming={!!sid && composerRunning(streamingIds.includes(sid), busyBySession[sid])}
        status={status}
        sessionConnected={!!sid && attachedSessionIds.includes(sid) && !connectingSessionIds.includes(sid)}
        waitingForConnection={!!sid && waitsForConnection(connectingFactsFor(sid))}
        queueFailure={sid ? queueFailure[sid] : undefined}
        compacting={!!sid && (busyBySession[sid] === 'compacting' || compactingIds.includes(sid))}
        compactingSince={sid ? compactingSince[sid] : undefined}
        readySessionIds={readySessionIds}
        // Per CHAT, not per focus. Previously this was one app-wide string shown only
        // in the focused pane, so a failure in chat A appeared over chat B once focus
        // moved, and every focus switch mounted the banner in one pane and unmounted it
        // in another -- both transcripts changed height in the same frame, which is the
        // flash seen when clicking between panes. A pane with no chat yet shows the
        // app-level bucket (a backend connect can fail before any session exists).
        connectionError={(sid ? errorBySession[sid] : errorBySession[APP_ERROR_KEY]) || null}
        onDismissError={() => clearSessionError(sid)}
        turnInterrupted={!!sid && interruptedSessionIds.includes(sid)}
        interruptedRerun={sid && rerunOffers[sid] ? { messageId: rerunOffers[sid], unsent: unsentSessionIds.includes(sid), onRerun: () => { void rerunInterruptedTurn(sid, rerunOffers[sid]); } } : null}
        onStopAndSwitch={(target) => { if (sid) void stopAndSwitchNow(sid, target); }}
        onStallSwitchEngine={async (engine, label) => (sid ? handleStallSwitchEngine(sid, engine, label) : undefined)}
        onStallNewBackend={async () => (sid ? handleStallNewBackend(sid) : undefined)}
        onStallCompact={async () => (sid ? stopCompactAndResend(sid) : undefined)}
        attachedFiles={attachedFor(sid)}
        models={modelsFor(session)}
        selectedModel={paneModel}
        activeToolCall={focused ? activeToolCall : (view?.activeTool || null)}
        activityStatus={focused ? activityStatus : (view?.activity || null)}
        stall={focused ? turnStall : (view?.stall || null)}
        permissionRequest={sid ? permissionRequests[sid] || null : null}
        onRespondPermission={respondPermission}
        usage={focused ? usage : (view?.usage || null)}
        // Mirrored per pane like `usage`/`stall`: a plan belongs to a chat, not to
        // whichever pane has focus. Reading it from the focused chat only meant the
        // panel appeared in one pane and vanished from another on every focus switch.
        plan={focused ? plan : (view?.plan || EMPTY_PLAN)}
        autoFoldThinking={settings.autoFoldThinking}
        autoFoldTools={settings.autoFoldTools}
        onManageContext={() => setUsageActionConfirm('contextMenu')}
        onCompactContext={(pct) => handleContextCompact(sid, pct)}
        onNewBackendContext={(pct) => handleContextNewBackend(sid, pct)}
        onResetCredits={() => setUsageActionConfirm('resetCredits')}
        commands={focused ? commands : EMPTY_COMMANDS}
        onModelChange={(model) => { void handleModelChange(model, sid || undefined); }}
        /* 跑在哪台机器上 —— 命令/文件面板上那个 🌐 用的就是它（和侧栏徽标同一份事实：
           跟着会话状态走。跟着同步状态走的那一版，切回本地之后 🌐 还挂着）。 */
        remoteHost={session?.remoteHost}
        remoteId={session?.remoteId}
        /* 这条会话在哪棵树上干活 —— 常驻显示在输入框下面那一排，点它换目录 */
        kiroAgent={session?.kiroAgent || selectedKiroAgent}
        engine={session?.engine}
        kiroAgents={agentsFor(session)}
        switchingAgent={focused && switchingAgent}
        switchingModel={focused && switchingModel}
        permissionMode={session?.permissionMode || 'ask'}
        onPermissionModeChange={(mode) => { void handlePermissionModeChange(mode, sid || undefined); }}
        /* 忙时选的、这一轮跑完再切的那些（agent / 模型 / 权限 / 引擎 / 组合 / 运行位置） */
        pendingSwitch={sid ? pendingSwitches[sid] : undefined}
        pendingSwitchSince={sid ? pendingSwitchSince[sid] : undefined}
        onCancelPendingSwitch={(kind) => { if (sid) void cancelPendingSwitch(sid, kind); }}
        /* 这条会话当前还在跑的子代理 —— 侧栏那个 `🤖 N` 用的是同一份数据，只是它只有 tooltip。
           会话里原来只能看到子代理**说过的话**，看不到"现在有几个在跑、各自卡在哪"。 */
        subagents={sid ? (subagents[sid] || []) : []}
        memoryWarnings={memoryWarnings({
          projectId: session?.projectId,
          sessionId: sid || undefined,
          bytes: {
            global: memoryBytes.global,
            project: session?.projectId ? (memoryBytes.project[session.projectId] ?? 0) : 0,
            session: sid ? (memoryBytes.session[sid] ?? 0) : 0,
          },
          lang: settings.language,
        })}
        compactingMemoryScope={compactingMemory}
        onCompactMemory={(scope) => {
          if (sid) void compactMemory(scope, sid, session?.projectId);
        }}
        onOpenMemory={(scope) => {
          setMemoryTarget(scope ? { sessionId: sid || undefined, projectId: session?.projectId, scope } : null);
          setShowMemory(true);
        }}
        onKiroAgentChange={(agentName) => { void handleKiroAgentChange(agentName, sid || undefined); }}
        onForkMessage={messageCallbacks.onFork}
        onRerunMessage={messageCallbacks.onRerun}
        onRollbackToMessage={rollbackToMessage}
        onSend={(text, pastes, messageId) => { void submitFromComposer(text, pastes, sid || undefined, messageId); }}
        onSteerMessage={(text, pastes) => { void handleSteerMessage(text, pastes, sid || undefined); }}
        onCancel={() => { void handleStopStream(sid || undefined); }}
        onDropFiles={(files) => handleDropFiles(files, sid || undefined)}
        onRemoveFile={(id) => handleRemoveFile(id, sid || undefined)}
        currentSessionId={sid}
        isArchived={!!session?.archived}
        onUnarchive={() => { if (sid) archiveSession(sid, false); }}
        queuedMessages={sid ? queuesBySession[sid] || EMPTY_QUEUE : EMPTY_QUEUE}
        handedOffMessages={sid ? handoffsBySession[sid] || EMPTY_QUEUE : EMPTY_QUEUE}
        mergeQueuedMessages={settings.mergeQueuedMessages}
        /**
         * 「还没读出来」和「真的没有内容」要分开 —— 「这个会话为什么在分屏显示是空的」。
         *
         * 后台格的内容来自 `paneViews[sid]`,而它由 `setPaneSessions` 在**效果里**去读磁盘:比这一次渲染晚
         * 一个提交。于是这一格会先空一帧,而 `historyLoading` 那时还是 false —— 看着就是「空的」。
         * (在我把「借用焦点会话的 messages」堵掉之前,这一帧是用**别人的**内容填的,所以看不见。)
         *
         * 判据是「这一格这一轮还没有 view」:读完之后 view 就存在了(哪怕是空对话),提示自然消失,
         * 所以一条真的没有消息的会话不会一直转圈。
         */
        historyLoading={!!sid && (historyLoadingIds.includes(sid) || (!focused && !paneViews[sid]))}
        restoredQueueDraft={restoredQueueDraft}
            /* 交接是一次性的：接走就清（按 id 认）—— 不清就会每次输入框挂载重放一遍 */
            onConsumeRestoredDraft={(id) => setRestoredQueueDraft((cur) => consumeHandoff(cur, id))}
            onConsumeRestoredInputDraft={consumeRestoredInputDraft}
        restoredInputDraft={restoredInputDraft}
        onQueueMessage={(text, pastes, messageId) => handleQueueMessage(text, pastes, sid || undefined, undefined, messageId)}
        onResumeQueuedMessage={(queueId) => handleResumeQueuedMessage(queueId, sid || undefined)}
        onCancelQueuedMessage={(queueId) => handleCancelQueuedMessage(queueId, sid || undefined)}
        onFailedSteer={(msgId, action) => handleFailedSteer(msgId, action, sid || undefined)}
        onEditQueuedMessage={(queueId, content) => handleEditQueuedMessage(queueId, content, sid || undefined)}
        onMoveQueuedMessage={(queueId, direction) => handleMoveQueuedMessage(queueId, direction, sid || undefined)}
        onSteerQueuedMessage={(queueId) => { void handleSteerQueuedMessage(queueId, sid || undefined); }}
        rebuildingHistory={!!sid && isRebuildingHistory(busyBySession[sid])}
        queueSteering={!!sid && queueSteeringIds.includes(sid)}
        importableSessions={sessions
          .filter((s) => s.id !== sid && !s.id.startsWith('pending_') && !s.archived)
          .map((s) => ({ id: s.id, title: s.title }))}
        contextLinks={focused ? contextLinks : (view?.contextLinks || EMPTY_LINKS)}
        onToggleContextSource={(sourceId) => toggleContextSource(sourceId, sid || undefined)}
        isLooping={!!sid && loopingIds.includes(sid)}
        onStartSchedule={(spec) => { if (sid) void createSchedule(sid, spec); }}
        scheduleSummary={scheduleBannerFor(sid)}
        onPauseSchedule={(id, paused) => void pauseSchedule(id, paused)}
        onCancelSchedule={(id) => void cancelSchedule(id)}
        onSetScheduleExpiry={(id, change) => setScheduleExpiry(id, change)}
        onApproveSchedule={(id, defHash) => approveSchedule(id, defHash)}
        onRunScheduleNow={(id) => runScheduleNow(id)}
        onDismissEndedSchedules={dismissEndedSchedules}
        bgJobs={bgJobsFor(sid)}
        bgExpandSignal={sid && bgExpand?.sid === sid ? bgExpand.n : 0}
        autoTitleNotice={autoTitleNoticeFor(autoTitleNotices, session)?.title ?? null}
        onDismissAutoTitleNotice={() => { if (sid) dismissAutoTitleNotice(sid); }}
        onRenameSession={(title) => { if (sid) renameSession(sid, title); }}
        replyWaits={replyWaitsFor(sid)}
        onStopReplyWait={(id) => { void window.kiroApi.replyWatchCancel?.(id); }}
        startup={sid ? createStages[sid] || null : null}
        onRetryStartup={(local) => { if (sid) void retryCreateSession(sid, { local }); }}
        onStopBgJob={(jobId) => void stopBgJob(jobId)}
        onRequestStopBgJob={(jobId) => requestStopBgJob(jobId)}
        onRerunBgJob={(jobId, hash) => rerunBgJobHere(jobId, hash)}
        onDismissBgJob={dismissBgJob}
        onStopLoop={() => { if (sid) void stopLoop(sid); }}
      />
    );
    /* 没有标题栏（单格）：「📦 N」浮在聊天区右上角 */
    if (!withHeader) {
      const corner = renderOutputsButton(sid, true);
      return corner ? <div className="chat-pane-solo">{inner}{corner}</div> : inner;
    }
  return (
      <div
        key={sid || 'empty'}
        className={`chat-pane${focused ? ' focused' : ''}`}
        data-session-id={sid || undefined}
        data-accent-engine={accentEngine(session?.engine)}
        style={paneStyle}
        // Clicking anywhere in a pane (including its composer) focuses that
        // session, so Enter always sends to the pane you are looking at.
        onMouseDownCapture={(e) => {
          // Header buttons (✕) must not trigger a session switch: switching
          // re-renders this subtree and the follow-up click was getting lost,
          // which is why a pane sometimes could not be closed.
          if ((e.target as HTMLElement).closest('.chat-pane-header')) return;
          void focusSession(sid);
        }}
      >
        <div className="chat-pane-header">
          {/* 引擎徽标：颜色之外同时有图标和引擎名（色弱也分得清） */}
          {session && !getSwitching(sid).engine && (
            <span className="engine-badge" title={engineLabel(session.engine)}>
              <EngineIcon engine={session.engine} size={14} />
              <span className="engine-badge-name">{engineLabel(session.engine)}</span>
            </span>
          )}
          {/* 点了「运行引擎 / 运行位置」就显示新选的那个（⏳ 切换中），不等后端起来（switchingView.ts） */}
          {session && (() => {
            const sw = getSwitching(sid);
            const shownEngine = sw.engine === 'kiro' ? undefined : sw.engine;
            return (
              <>
                {sw.engine && (
                  <span className="engine-badge engine-badge-switching" title={t('Switching engine…')}>
                    ⏳ <EngineIcon engine={shownEngine} size={14} />
                    <span className="engine-badge-name">{engineLabel(shownEngine)}</span>
                  </span>
                )}
                {'remote' in sw && (
                  <span className="engine-badge engine-badge-switching" title={t('Switching where this runs…')}>
                    ⏳ {sw.remote ? `🌐 ${sw.remote}` : `💻 ${t('Local')}`}
                  </span>
                )}
              </>
            );
          })()}
          <span className="chat-pane-title" title={displayTitle(settings.language, session?.title)}>{displayTitle(settings.language, session?.title) || t('Untitled')}</span>
          {renderOutputsButton(sid, false)}
          <button
            className="chat-pane-btn"
            title={t('Remove from split view')}
            // pointerdown, not click: acting before any re-render means the
            // close can never be swallowed by a concurrent focus switch.
            onPointerDown={(e) => { e.stopPropagation(); e.preventDefault(); if (sid) toggleSplitSession(sid); }}
            onClick={(e) => { e.stopPropagation(); }}
          >✕</button>
        </div>
        {inner}
      </div>
    );
  };

  /** The empty-cell strip that advertises free split capacity.
   *
   *  It used to read just "＋ 加入分屏", which says what the cell IS but not what to
   *  DO -- the action (click a chat in the sidebar) happens somewhere else entirely,
   *  so the strip has to name it. Also states how many slots are left, since that
   *  is the one fact the strip is uniquely placed to report. */
  const renderAddStrip = (horizontal: boolean, style?: React.CSSProperties) => {
    const remaining = Math.max(0, splitCapacity - panes.length);
    const tip = [
      t('This pane is empty.'),
      t('Put a chat here: click any chat in the list on the left, or right-click it and pick “⇆ Add to split”.'),
      // Deliberately does NOT restate the layout: it reported the CONFIGURED grid
      // (e.g. 2x2) while the panes on screen were arranged 1x2, so it contradicted
      // what the user could see. The remaining-slots count below is the honest part.
      t('Room for {n} more chats.', { n: remaining }),
      t('Remove a pane: click the ✕ at its top-right, or right-click the chat and pick “⇆ Remove from split”.'),
      t('Resize: drag the divider between panes; double-click a divider to even them out.'),
      t('Change the layout: Settings → Split layout.'),
      t('Every pane is a full chat, each with its own composer, queue and attachments.'),
    ].join('\n');
    return (
      <div
        className={`chat-pane-add${horizontal ? ' horizontal' : ''}${style ? ' cell' : ''}`}
        title={tip}
        style={style}
      >
        <span className="chat-pane-add-plus">＋</span>
        <span className="chat-pane-add-label">
          {horizontal ? t('Click any chat in the list on the left to put it in this pane') : t('Click a chat on the left to fill this pane')}
        </span>
        <span className="chat-pane-add-hint">{t('{n} more can go here', { n: remaining })}</span>
      </div>
    );
  };

  return (
    <LangProvider lang={settings.language}>
      {/* 按引擎区分的强调色（设置「按引擎区分颜色」，见 engineTheme.ts）：给挂了 data-accent-engine 的元素定义 --engine-accent* */}
      <style>{engineAccentCss(settings.engineAccents !== false)}</style>
      {/* One line, because 「什么都没出现」 is the one thing a registration must never do silently. */}
      <div className={`app-layout no-toolbar${isMac ? ' mac' : ''}${isWinFrame ? ' win' : ''}${isWinFrame && winMaxed ? ' maxed' : ''}`}>
        {isMac && <div className="mac-titlebar" />}
        {/* 拖它移动窗口、双击最大化 / 还原（系统行为）；右边留给系统画的最小化 / 最大化 / 关闭 */}
        {isWinFrame && winMaxed && !titlebarShown && <div className="win-titlebar-hotzone" onMouseEnter={revealTitlebar} />}
        {isWinFrame && (
          <div
            className={`win-titlebar${winMaxed ? ' auto-hide' : ''}${winMaxed && titlebarShown ? ' shown' : ''}`}
            onMouseEnter={winMaxed ? revealTitlebar : undefined}
            onMouseLeave={winMaxed ? scheduleHideTitlebar : undefined}
          >
            <span className="win-titlebar-title">KiroLex</span>
            <div className="win-titlebar-controls">
              <button className="win-ctl" onClick={() => windowControl('minimize')} title={t('Minimize')} aria-label={t('Minimize')}>
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0 5h10" stroke="currentColor" strokeWidth="1" /></svg>
              </button>
              <button className="win-ctl" onClick={() => windowControl('toggle-maximize')} title={winMaxed ? t('Restore') : t('Maximize')} aria-label={winMaxed ? t('Restore') : t('Maximize')}>
                {winMaxed
                  ? <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M2.5 0.5h7v7M0.5 2.5h7v7h-7z" fill="none" stroke="currentColor" strokeWidth="1" /></svg>
                  : <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="1" /></svg>}
              </button>
              <button className="win-ctl win-ctl-close" onClick={() => windowControl('close')} title={t('Close')} aria-label={t('Close')}>
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M0.5 0.5l9 9M9.5 0.5l-9 9" stroke="currentColor" strokeWidth="1" /></svg>
              </button>
            </div>
          </div>
        )}
        <Toasts />
        {/* local_browser：新域名第一次打开前问用户（允许一次 / 本会话内允许 / 拒绝） */}
        <BrowserDomainPrompt sessionTitle={(sid) => displayTitle(settings.language, sessions.find((s) => s.id === sid)?.title)} />
        {!sidebarHidden && (
          <div style={{ width: sidebarWidth, flexShrink: 0 }}>
            <Sidebar
              sessions={sessions}
              projects={projects}
              // `highlightSessionId`, not `currentSessionId`: after the last pane is
              // closed nothing is focused (on purpose), and the row you were on must
              // stay highlighted so you can click straight back into it.
              currentSessionId={highlightSessionId}
              status={status}
              streamingSessionIds={streamingIds}
              attachedSessionIds={attachedSessionIds}
              busyBySession={busyBySession}
              connectingSessionIds={connectingSessionIds}
              failedSessionIds={failedSessionIds}
              unreadSessionIds={unreadSessionIds}
              subagentsBySession={subagents}
              /* 先问名字再建 —— 建完才问就得再改一次，而"这次跑的是什么"通常在你点它之前就知道了 */
              executorCap={executorCap}
              onNewSession={() => { setNewChatProject(''); setNewChatNewProjectName(''); setShowNewChat(true); }}
              onCreateProject={createProject}
              onReorderProjects={reorderProjects}
              onNewSessionInProject={handleNewSessionInProject}
              onRenameProject={renameProject}
              onDeleteProject={handleDeleteProject}
              onSwitchSession={handleSwitchSession}
              onDeleteSession={handleDeleteSession}
              onRebuildContext={(id, mode) => { void rebuildContext(id, mode); }}
              onRenameSession={renameSession}
              onTogglePin={togglePin}
              onToggleCrossDevice={(id, on) => {
                void (async () => {
                  const r = await setCrossDevice(id, on);
                  if (!r?.ok) showToast(String(r?.error || 'failed').split('\n')[0]);
                  else showToast(on ? tRef.current('From the next sync on, new messages for this chat from your other computers are merged in here.') : tRef.current('This chat is now only backed up; new messages from your other computers are no longer merged in.'));
                })();
              }}
              // Only the EXPLICIT selection highlights rows. In single-chat mode
              // `panes` falls back to the focused chat, which must not look selected.
              /**
               * 只有**真的在分屏**时才有序号 —— 「为什么不分屏也有序号？」
               *
               * `panes` 在没分屏时会回落成 `[当前会话]`(单格模式下要渲染的就是它),所以直接拿 panes 编号,
               * 会给那个唯一的会话编上 ①:一个只有一格的「分屏」序号,毫无意义。判据是 splitSessionIds ——
               * 那才是「你挑了哪几个摆在一起」。全页视图不再清空它,所以进 flow 期间序号照样显示。
               */
              splitOrder={(id) => {
                if (splitSessionIds.length === 0) return 0;
                const i = panes.indexOf(id);
                return i < 0 ? 0 : i + 1;
              }}
              onToggleSplit={(id) => toggleSplitSession(id)}
              scheduleFor={scheduleSummaryFor}
              bgBySession={sidebarBg}
              replyWaitsFor={replyWaitsFor}
              onOpenBgJobs={(id) => { handleSwitchSession(id); setBgExpand((p) => ({ sid: id, n: (p?.n ?? 0) + 1 })); }}
              onAssignProject={assignProject}
              onMoveSession={moveSession}
              onReorderSessions={reorderSessions}
              onArchiveSession={archiveSession}
              onSettings={() => { setSettingsTab(undefined); setSettingsNewMachine(false); setShowSettings(true); }}
              onAddMachine={() => { setSettingsTab('machines'); setSettingsNewMachine(true); setShowSettings(true); }}
              onRetargetPending={retargetPendingSession}
              /*
                ☁️ 只管**恢复** ——「这个云按钮只保留恢复，这个界面应该展示所有已经备份的会话，
                然后留一个多选/恢复按钮即可」。配置也在这个对话框里（「设置」页签）。
              */
              onOpenBackup={() => setShowBackup(true)}
              offloadedSessions={offloadedSessions}
              onOffloadRestore={(id, keepLocal) => { void restoreOffloaded(id, keepLocal, false); }}
              backupState={backupState}
              workspaceOpen={showWorkspace}
              onOpenWorkspace={() => setShowWorkspace((visible) => !visible)}
              onOpenLogs={() => void handleOpenLogs()}
              onOpenMemory={() => setShowMemory(true)}
              // Flow 面板只列注册的 flow，所以这里不再去读 ~/.kiro/skills（那一块已从面板上撤掉）
              /**
               * OPENING AN IDLE PROJECT IS WHAT CONNECTS IT.
               *
               * Startup no longer warms projects untouched for a week (`projectActivity`), so this is
               * where their executors come from: 「等用户点开project再创建连接」. Best-effort and bounded by
               * the backend cap — a failure leaves the chat dormant, which is what clicking it fixes.
               */
              /**
               * 这个 project 现在有哪些 flow,以及哪些的定义已经被删了 —— 「为啥 flow 都删了 project 里面还是这些配置？」
               * 带状和这里都是从 run 推出来的,而删 flow 删的是注册表:不比一下,删掉的 flow 会一直以配置的身份挂着。
               */
              /* 这个 project 在哪儿干活 —— 菜单里显示当前值 */
              projectWorkspace={(project: string) => projectWorkspaces[project] || ''}
              /**
               * 改工作目录 —— 主进程校验（不存在 / 不是目录 / 不是绝对路径都当场说）。
               *
               * 用 prompt 而不是一个新对话框:这是一行绝对路径,而且改它的频率是「一个 project 一次」。
               * 改完清掉 cwd 缓存,否则下一条会话还起在旧目录里。
               */
              onSetProjectWorkspace={(project: string) => {
                void (async () => {
                  const now = projectWorkspaces[project] || '';
                  const next = window.prompt(
                    t('Which folder should chats in "{project}" work in?\n\nLeave empty = your home folder. An absolute path = every chat in this project (including each flow step) runs there.', { project }),
                    now,
                  );
                  if (next === null) return;
                  const res = await window.kiroApi.projectSetWorkspace?.(project, next.trim());
                  if (!res?.ok) { showToast(t('Could not set it: {reason}', { reason: res?.error || t('unknown reason') })); return; }
                  projectCwdCache.current.delete(project);
                  setProjectWorkspaces((cur) => ({ ...cur, [project]: next.trim() }));
                })();
              }}
              /**
               * 移出一个 flow —— 两种情况,两种后果,都当场说清。
               *
               * 定义还在:只是**移出**(写名单)。历史一条不动,而它的主会话从此可删 —— 删主会话才是
               * 「一并删历史」那个决定(`flowMainDeletion`)。
               * 定义已经没了:这个 project 里没有主会话可作锚(SFDC 那三条就是),所以这里直接删历史,
               * 进回收站、报条数。
               */
              /**
               * 主会话删不删得动,由「这个 project 还在用这个 flow 吗」决定 —— 不再使用 = 移出了,或者定义已经没了。
               * 删得动的时候,删它就一并把这个 flow 在这个 project 里的运行历史带走(主进程那边级联,进回收站)。
               */
              /**
               * 展开一个 project = 预热它的会话 —— 「为什么我点开一个之前的项目没有自动预热」。
               *
               * 这里原来只 `loadSession` 了一下:后端可能连上了,但没有登记 attach、也没有 ensureContext,
               * 所以界面上那个点一直不变、历史也没被核对 —— 看着就是没预热。`warmSession` 走的是
               * `switchSession` 里那一整套(连接中 → load → attach → 核对历史)。
               */
              onWarmProject={(project) => {
                for (const s of sessions) {
                  if ((s.projectId || '') !== project || s.archived) continue;
                  void warmSession(s.id);
                }
              }}
              /**
               * ▸ 打开这个 project：有正在跑的就直接进运行视图，没有才落回工作台。
               * 「只把在运行中的skill归属到project」—— project 里最该先看见的就是它在跑什么。
               */
              // Agent config is global: one trigger in the sidebar, handled by the
              // focused pane so a split view never opens several editors.
            />
          </div>
        )}
        <div className="sidebar-resize-area">
          {!sidebarHidden && (
            <div className="sidebar-resize-handle" onMouseDown={handleResizeStart} />
          )}
          <button
            className="side-collapse-btn sidebar-collapse-btn"
            onClick={() => {
              // 点开时记下当前宽度：窗口放不下时这一栏也不被自动收回去（panelPins）
              if (sidebarHidden) { setSidebarCollapsed(false); setPanelPins((p) => ({ ...p, sidebarAt: winWidth })); }
              else setSidebarCollapsed(true);
            }}
            title={sidebarHidden ? t('Show sidebar') : t('Hide sidebar')}
          >
            {sidebarHidden ? '▶' : '◀'}
          </button>
        </div>
        {/*
          THE CANVAS IS THE SKILL SESSION'S VIEW, so it is shown only while that session is in front.
          Rendered from 「有草稿」 alone it kept the whole main area after switching chats — 「切到别的会话
          之后为什么这个界面还会显示」.
        */}
        {!splitActive ? (
          /*
            一条会话都没有（全新安装）：空状态引导，不画会话框和输入框 ——「没有会话时不应显示会话输入框」。
            有会话时照旧（关掉最后一格落回的那个开屏也不变）。
          */
          showNoSessionState({ hydrated, sessionCount: sessions.length }) && !(panes[0] || currentSessionId) ? (
            <NoSessionState
              onNewChat={() => { setNewChatProject(''); setNewChatNewProjectName(''); setShowNewChat(true); }}
              onOpenMachines={openLocalMachineSettings}
            />
          ) : (
          // With nothing assigned AND nothing focused this resolves to null, i.e. the
          // ordinary opening screen -- which is where closing the last pane lands.
          renderPane(panes[0] || currentSessionId, true, false)
          )
        ) : (
          // Nested flex: a column of rows, each row its own set of panes. Dividers
          // are real elements between them, so every split is draggable and the
          // "add" strip can sit in just the free corner instead of claiming the
          // whole right edge (a CSS grid forced every row to share columns).
          <div className="chat-grid">
            {paneRowsOfPanes.map((rowPanes, r) => (
              <React.Fragment key={`split-row-${r}`}>
                {r > 0 && (
                  // Always rendered: it also draws the hairline between rows. The
                  // switch only decides whether it is DRAGGABLE.
                  <div
                    className={`pane-resize-handle horizontal${dragSplits ? '' : ' locked'}`}
                    title={dragSplits ? t('Drag to resize (double-click to even out)') : t('Pane dragging is turned off in Settings')}
                    onMouseDown={dragSplits ? (e) => handlePaneResizeStart(e, 'row', 0, r - 1) : undefined}
                    onDoubleClick={dragSplits ? () => setSplitSizes((cur) => resetSplitSizes(cur, splitShape)) : undefined}
                  />
                )}
                <div className="chat-row" style={{ flexGrow: rowFlex(r), flexBasis: 0 }}>
                  {rowPanes.map((sid, c) => (
                    <React.Fragment key={sid || `split-pane-${r}-${c}`}>
                      {c > 0 && (
                        <div
                          className={`pane-resize-handle vertical${dragSplits ? '' : ' locked'}`}
                          title={dragSplits ? t('Drag to resize width (double-click to even out)') : t('Pane dragging is turned off in Settings')}
                          onMouseDown={dragSplits ? (e) => handlePaneResizeStart(e, 'col', r, c - 1) : undefined}
                          onDoubleClick={dragSplits ? () => setSplitSizes((cur) => resetSplitSizes(cur, splitShape)) : undefined}
                        />
                      )}
                      {renderPane(sid, sid === currentSessionId, true, {
                        flexGrow: colFlex(r, c),
                        flexBasis: 0,
                      })}
                    </React.Fragment>
                  ))}
                  {/* Free capacity to the RIGHT of a row is a slim strip, so the chat
                      in this row uses the full width. The cost is accepted knowingly:
                      filling this cell later halves that pane, and its right edge does
                      not line up with the divider above until then. A fully empty ROW
                      is the opposite case -- see the placeholder row below. */}
                  {stripRight && r === paneRowsOfPanes.length - 1 && renderAddStrip(false)}
                </div>
              </React.Fragment>
            ))}
            {/* Free capacity is ALWAYS a slim strip, below just as much as to the right:
                the panes on screen keep their full size and nothing moves when one is
                added. An earlier version had a fully empty row reserve a real row's
                height so a third chat would land exactly on it -- correct in theory,
                but with two chats it turned the bottom half of the window into an empty
                box, which is not worth the alignment it bought. */}
            {stripBelow && renderAddStrip(true)}
          </div>
        )}
        {showWorkspace && (
          <WorkspacePanel
            sessionId={currentSessionId}
            onClose={() => setShowWorkspace(false)}
            onOpenFile={(p) => void openFileInApp(p)}
          />
        )}
        {/*
          **右侧也是一个和左侧一样的折叠按钮** ——「你这个右侧都变成侧栏了，我要的是和左侧一样的可隐藏按钮，弄大一些就好了」。
          一个零宽的条，按钮贴着预览栏的左边缘（藏起来时贴着窗口右边缘），开着时 ▶ 收起、收着时 ◀ 放出来。
        */}
        {(fileViewerLoading || fileViewer) && (
          <div className="file-collapse-area">
            <button
              type="button"
              className="side-collapse-btn file-collapse-btn"
              onClick={() => {
                if (previewHidden) { setFileViewerHidden(false); setPanelPins((p) => ({ ...p, previewAt: winWidth })); }
                else setFileViewerHidden(true);
              }}
              title={previewHidden ? t('Show preview panel ({n} tabs)', { n: fileTabs.length }) : t('Hide preview panel (tabs are kept)')}
            >{previewHidden ? '◀' : '▶'}</button>
          </div>
        )}
        {(fileViewerLoading || fileViewer) && !previewHidden && (
          <div className="workspace-file-panel" role="complementary" aria-label={t('File preview')} style={{ width: fileViewerShown }}>
            <div className="file-resize-handle" onMouseDown={handleFileResizeStart} title={t('Drag to resize width')} />
            {/*
              顶上一行：左边标签页（多了横向滚动），右边固定三个按钮 ⟳ 刷新 / 📂 打开位置 / ✕。
              没有文件名标题了 —— 只开一个文件也显示标签，靠它看出当前是哪份；已删除的标签带 ⚠。
            */}
            <div className="file-panel-top">
              <div className="file-tabs" role="tablist" aria-label={t('Open files')}>
                {fileTabs.length === 0 && fileViewerLoading && (
                  <div className="file-tab active"><span className="file-tab-name">{t('Loading…')}</span></div>
                )}
                {fileTabs.map((tab) => (
                  <div
                    key={tab.id}
                    role="tab"
                    aria-selected={tab.id === activeFileTabId}
                    className={`file-tab ${tab.id === activeFileTabId ? 'active' : ''}${tab.gone ? ' gone' : ''}`}
                    title={tab.gone
                      ? `${tab.path}\n${t('This file is no longer on disk (deleted or renamed). What is shown below is the last content read.')}`
                      : tab.path}
                    onClick={() => setActiveFileTabId(tab.id)}
                    onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeFileTab(tab.id); } }}
                  >
                    <span className="file-tab-name">
                      {tab.gone ? '⚠ ' : tab.stale ? '• ' : ''}{baseName(tab.path) || tab.path}
                    </span>
                    {revPending[pendingKey(tab.ownerSessionId, tab.path)] ? (
                      <span className="file-tab-rev-dot" title={t('{n} tracked changes not finalized yet', { n: revPending[pendingKey(tab.ownerSessionId, tab.path)] })} />
                    ) : null}
                    <button
                      type="button"
                      className="file-tab-close"
                      title={t('Close tab')}
                      onClick={(e) => { e.stopPropagation(); closeFileTab(tab.id); }}
                    >
                      ✕
                    </button>
                  </div>
                ))}
              </div>
              <div className="workspace-file-actions">
                {/* 预览栏原地缩放：− / 比例 ▾ / ＋（图片、二进制没有） */}
                {fileViewer && previewZoomable(fileViewer) && (
                  <PreviewZoomControl value={previewZoomVal} onChange={(v) => setPreviewZoom(v)} />
                )}
                {/*
                  没有「⟳ 刷新」了（2026-12-22：「不要重新加载按钮，文件变了就实时更新」）—— 文件一变就自动读：
                  fs.watch 盯着目录，不触发的文件系统（网络盘、某些容器）有主进程每 2 秒一次的 stat 轮询兜底（`VIEWER_POLL_MS`）。
                */}
                {fileViewer && (
                  <button
                    className="text-btn"
                    disabled={!!fileViewer.gone}
                    title={fileViewer.gone
                      ? t('This file is no longer on disk (deleted or renamed). What is shown below is the last content read.')
                      : isMac ? t('Show in Finder') : t('Show in Explorer')}
                    onClick={() => void window.kiroApi.showItemInFolder?.(fileViewer.path, fileViewer.ownerSessionId)}
                  >
                    📂 {t('Open location')}
                  </button>
                )}
                {/* 文件的历史版本（覆盖前自动存的，main/fileHistory.ts）：只读看每一版、恢复这一版；一版都没有就不显示 */}
                {fileViewer && hasHistory && (
                  <button
                    className="text-btn"
                    title={t('Earlier versions of this file (kept automatically before each overwrite): view them read-only or restore one')}
                    onClick={() => setHistoryFor({ tabId: fileViewer.id, path: fileViewer.path, sessionId: fileViewer.ownerSessionId || currentSessionId })}
                  >
                    {t('🕘 History')}
                  </button>
                )}
                {/* 只关**当前会话**的标签 —— 别的会话开着的各自留着 */}
                <button className="settings-close" onClick={() => dropTabsOf([currentSessionId])} title={t('Close panel')}>
                  <IconClose size={16} />
                </button>
              </div>
            </div>
            {/* 预览栏自己的搜索条（Ctrl/Cmd+F，焦点在预览栏里时）：挂在一个零高的定位层上，浮在正文右上角 */}
            <div className="preview-find-anchor">
              <PreviewFind
                body={fileBodyNode}
                owns={previewOwnsFind}
                searchable={!!fileViewer && !fileViewerLoading && previewSearchable({
                  deck: isDeckPath(fileViewer.path), image: !!fileViewer.image, binary: !!fileViewer.binary,
                })}
                tabId={activeFileTabId}
                raw={fileViewerRaw}
                commenting={commenting}
                content={fileViewer?.content || ''}
              />
            </div>
            <div
              className="workspace-file-modal-body"
              ref={setFileBody}
              /* 流式视图 / 文本用 CSS zoom 的比例（PDF 页面按 Context 里的比例重画，见 PdfView） */
              style={{ ['--pv-zoom' as any]: previewZoomFactor }}
              /* capture：deck 是在里面那一列页（`.rv-pdf-pages`）里滚的，scroll 事件不冒泡 */
              onScrollCapture={(e) => {
                // Remember where this tab was scrolled to (as a content anchor); restored on switch back.
                const body = fileBodyRef.current;
                /* 正在滚回原处时那些位置是程序滚出来的（内容还没长够），不记 */
                if (!activeFileTabId || !body || scrollRestoreStopRef.current) return;
                if (e.target !== scrollHostOf(body)) return;   // 代码块横向滚、输入框里滚都不算
                /* 排版变了浏览器自己挪的那一下不记（那时按锚点换算回去）—— 只记用户自己 / 预览自己跳出来的 */
                if (!readKeeper.shouldCapture()) return;
                if (readCaptureFrameRef.current) return;
                readCaptureFrameRef.current = requestAnimationFrame(() => {
                  readCaptureFrameRef.current = 0;
                  captureReadPosition();
                });
              }}
            >
              <PreviewZoomContext.Provider value={previewZoomCtx}>
              {fileViewerLoading && <div className="workspace-hint">{t('Loading file…')}</div>}
              {!fileViewerLoading && fileViewer && (
                <>
                  {!isDeckPath(fileViewer.path) && !fileViewer.image && !fileViewer.binary && (() => {
                    /* 💬 comment 和 ◎ 原文 同一行（钉在预览栏顶上，见 `.rv-toggle-bar`）—— 它占的那一行不让正文从旁边透出来。
                       代码 / JSON 能切原文但不能批注：这行只剩原文按钮；两个都不适用就不出这一行。
                       切到原文时批注按钮收起，原文按钮还在，好切回去。 */
                    const canComment = isReviewableText(fileViewer.path) && !fileViewerRaw && !fileViewer.truncated;
                    const canRaw = isMarkdownPath(fileViewer.path) || !!viewerLangFor(fileViewer.path);
                    /* 这一行没有按钮时，外部修改的提示条自己占一行 */
                    if (!canComment && !canRaw && externalBanner) return <div className="rv-toggle-bar pv-ext-only">{externalBanner}</div>;
                    if (!canComment && !canRaw) return null;
                    return (
                      <div className="rv-toggle-bar">
                        {canComment && (
                          <button
                            type="button"
                            className={`rv-review-toggle${commenting ? ' on' : ''}`}
                            title={commenting
                              ? t('Stop commenting and just read')
                              : fileViewer.ownerSessionId
                                ? t('Comment block by block: 💬 “✓ Confirm” has the chat that opened this file revise that block and write it back right away; + adds new content after the block; ✕ deletes it')
                                : t('Comment line by line. This tab has no owning chat, so comments can be viewed but not sent (open the file from a link in a chat to get one)')}
                            onClick={toggleCommenting}
                          >{commenting ? t('✓ comment') : t('💬 comment')}</button>
                        )}
                        {canRaw && (
                          <button
                            type="button"
                            className={`rv-review-toggle${fileViewerRaw ? ' on' : ''}`}
                            title={fileViewerRaw ? t('Show the rendered view (Markdown / syntax highlighting / formatted JSON)') : t('Show the raw file')}
                            onClick={() => setActiveTabRaw(!fileViewerRaw)}
                          >{fileViewerRaw ? t('◉ Rendered') : t('◎ Raw')}</button>
                        )}
                        <div className="pv-change-slot" ref={setChangeSlot} />
                        {externalBanner}
                      </div>
                    );
                  })()}
                  {(isDeckPath(fileViewer.path) || fileViewer.image || fileViewer.binary) && externalBanner && (
                    <div className="rv-toggle-bar pv-ext-only">{externalBanner}</div>
                  )}
                  <div className="workspace-viewer-path" title={fileViewer.path}>{fileViewer.path}</div>
                  {/*
                    **远端的文件不是交付位置** ——「远程会话里，用户需要的文件一律落在本机」。
                    这份是经 ssh 从那台机器上读的；点一下复制进这条会话的本机文件夹并打开本机那一份，
                    之后 comment 写回的就是本机文件，不用自己去 ssh。
                  */}
                  {fileViewer.remote && fileViewer.ownerSessionId && (
                    <div className="workspace-hint remote-file-hint">
                      <span>{t('🌐 This file is on {host}, not on your machine.', { host: fileViewer.remoteHost || t('the remote machine') })}</span>
                      <button
                        type="button"
                        className="rv-review-toggle"
                        onClick={async () => {
                          const tab = fileViewer;
                          const res = await window.kiroApi.copyRemoteToLocal?.(tab.ownerSessionId!, tab.path)
                            .catch((err: any) => ({ ok: false, path: undefined as string | undefined, error: String(err?.message || err) }));
                          if (res?.ok && res.path) {
                            closeFileTab(tab.id);
                            void openFileInApp(res.path, tab.ownerSessionId);
                          } else {
                            setFileTabs((prev) => prev.map((x) => (x.id === tab.id ? { ...x, copyError: res?.error || t('Copy failed') } : x)));
                          }
                        }}
                      >{t('⇩ Copy to this machine')}</button>
                      {fileViewer.copyError && <span className="remote-file-hint-error">⚠️ {fileViewer.copyError}</span>}
                    </div>
                  )}
                  {/*
                    **PDF / deck 走逐页预览** —— 排在 binary 那一支**前面**：.pptx 会被 workspaceRead 判成
                    binary（它就是个 zip），落到下面就是一句「无法预览」。转换、缓存、讲稿都在主进程
                    （preview:deck）；没有 LibreOffice 时 ReviewPane 自己把缺什么、怎么装摆出来。

                    「✓ 确认」和提交都走 ownerSessionId —— **打开这份文件的那条会话**（预览栏按会话分开，它就是此刻选中的那条）。
                    key 用标签 id（= 这条会话 + 这份文件）：换标签页、换会话时意见和草稿都是那个标签自己的，不串。
                  */}
                  {isDeckPath(fileViewer.path) ? (
                    <ReviewPane
                      key={fileViewer.id}
                      path={fileViewer.path}
                      sessionId={fileViewer.ownerSessionId}
                      /* 修订模式：累计标出基准以来的全部改动，逐处接受 / 拒绝、定稿（PdfView 的 revision） */
                      revisions
                      /* 文件在盘上变了（会话改完 pptx、或者你点了 ⟳ 刷新）就重取预览 */
                      changedAt={fileViewer.changedAt}
                      onSubmit={fileViewer.ownerSessionId
                        ? (prompt: string) => { void handleSendMessage(prompt, undefined, fileViewer.ownerSessionId); }
                        : undefined}
                    />
                  ) : fileViewer.image && fileViewer.dataUrl ? (
                    <div className="workspace-image-wrap">
                      <img className="workspace-image" src={fileViewer.dataUrl} alt={baseName(fileViewer.path) || t('image')} />
                    </div>
                  ) : fileViewer.binary ? (
                    <div className="workspace-binary-hint">
                      <span>{fileViewer.content || t('This file type cannot be previewed. Use “📂 Open location” to open it locally.')}</span>
                    </div>
                  ) : (
                    <>
                      {fileViewer.truncated && (
                        <div className="workspace-hint">{t('⚠️ Preview truncated at 512 KB. Use “📂 Open location” to open the complete file.')}</div>
                      )}
                      {/*
                        **逐行批注** —— 一个开关按钮，开着才有 💬 / ✕（默认纯读）。
                        截断的预览不给：拼回整份写盘会把后面那截删掉（主进程那侧也挡着）。
                      */}
                      {isReviewableText(fileViewer.path) && !fileViewerRaw && !fileViewer.truncated && commenting ? (
                        <ReviewPane
                          /* key 用标签 id（= 这条会话 + 这份文件）：换标签页、换会话时意见、草稿都是那个标签自己的，不串 */
                          key={fileViewer.id}
                          path={fileViewer.path}
                          text={fileViewer.content}
                          markdown={isMarkdownPath(fileViewer.path)}
                          commenting={commenting}
                          /* **由打开这份文件的那条会话改**，不是此刻选中的那条（见 `FileTab.ownerSessionId`） */
                          sessionId={fileViewer.ownerSessionId}
                          onRewritten={(next: string) => {
                            const at = fileViewer.path;
                            setFileTabs((prev) => prev.map((t) => (t.path === at ? { ...t, content: next } : t)));
                          }}
                          /*
                            **改不了单块的那几条直接发给这个 tab 的主人**（「就从这个会话提交更改」）。
                            不再退出 comment 模式：没有"一批"了 —— 每条都是当场处理的，发完你接着评下一处。
                          */
                          onSubmit={fileViewer.ownerSessionId ? (prompt: string) => {
                            void handleSendMessage(prompt, undefined, fileViewer.ownerSessionId);
                          } : undefined}
                          /* 批注模式也标出这次改了哪里（按每块的行号定位）；写批注时不自动跳，只在顶部提示 */
                          changeLayer={(list) => (
                            <PreviewChangeLayer tabId={fileViewer.id} text={fileViewer.content} mode="md" variant="review"
                              changedAt={fileViewer.changedAt} large={previewTooLarge(fileViewer)} stamp={`${fileViewer.size ?? ''}|${fileViewer.mtimeMs ?? ''}`} diffText={fileViewer.fullText ?? undefined} ownerSessionId={fileViewer.ownerSessionId} path={fileViewer.path} fileText={fileViewer.content} ready={!fileViewer.unread} barSlot={changeSlot} beforeJump={stopScrollRestore}>
                              {list}
                            </PreviewChangeLayer>
                          )}
                        />
                      ) : isMarkdownPath(fileViewer.path) && !fileViewerRaw ? (
                        <div className="workspace-viewer-md">
                          {/* 模型改了这份文件：标出改了哪里（按块上的源文件行号定位，见 PreviewChangeLayer） */}
                          <PreviewChangeLayer tabId={fileViewer.id} text={fileViewer.content} mode="md" variant="md"
                            changedAt={fileViewer.changedAt} large={previewTooLarge(fileViewer)} stamp={`${fileViewer.size ?? ''}|${fileViewer.mtimeMs ?? ''}`} diffText={fileViewer.fullText ?? undefined} ownerSessionId={fileViewer.ownerSessionId} path={fileViewer.path} fileText={fileViewer.content} ready={!fileViewer.unread} barSlot={changeSlot} beforeJump={stopScrollRestore}>
                            <MarkdownView content={fileViewer.content} sourceLines />
                          </PreviewChangeLayer>
                        </div>
                      ) : (() => {
                        const hl = fileViewerRaw ? null : highlightForViewer(fileViewer.path, fileViewer.content);
                        /* 代码 / 纯文本同样标改动；按显示出来的那份正文比（美化过的 JSON 比美化后的） */
                        const layered = (variant: string, text: string, node: React.ReactNode) => (
                          <PreviewChangeLayer tabId={fileViewer.id} text={text} mode="text" variant={variant}
                            changedAt={fileViewer.changedAt} large={previewTooLarge(fileViewer)} stamp={`${fileViewer.size ?? ''}|${fileViewer.mtimeMs ?? ''}`} diffText={fileViewer.fullText ?? undefined} ownerSessionId={fileViewer.ownerSessionId} path={fileViewer.path} fileText={fileViewer.content} ready={!fileViewer.unread} barSlot={changeSlot} beforeJump={stopScrollRestore}>
                            {node}
                          </PreviewChangeLayer>
                        );
                        if (!hl) return layered('plain', fileViewer.content, <pre className="workspace-viewer-content">{fileViewer.content}</pre>);
                        return (
                          <>
                            {hl.prettified && (
                              <div className="workspace-hint">{t('Formatted for display (the file itself is minified JSON). Click “Raw” to see it unformatted.')}</div>
                            )}
                            {layered(hl.prettified ? 'pretty' : 'code', hl.prettified ? (prettyJson(fileViewer.content) ?? fileViewer.content) : fileViewer.content, (
                              <pre className="workspace-viewer-content hljs">
                                <code
                                  className={`language-${hl.lang}`}
                                  dangerouslySetInnerHTML={{ __html: hl.html }}
                                />
                              </pre>
                            ))}
                          </>
                        );
                      })()}
                    </>
                  )}
                </>
              )}
              </PreviewZoomContext.Provider>
            </div>
          </div>
        )}
        {/* 「🕘 历史」弹窗：恢复之后重新读这个标签（主进程按 KiroLex 写入登记过，预览照样标出改动） */}
        {historyFor && (
          <FileHistoryDialog
            sessionId={historyFor.sessionId}
            path={historyFor.path}
            onClose={() => { setHistoryFor(null); setHistoryTick((n) => n + 1); }}
            onRestored={() => { const h = historyFor; setHistoryTick((n) => n + 1); if (fileTabsRef.current.some((x) => x.id === h.tabId)) void refreshFileTab(h.tabId, h.path); }}
            /* 「与当前比较」：把那一版临时当基准显示所有修订（不改钉住的基准，关掉比较回到原状） */
            onCompare={(id, at) => {
              const h = historyFor;
              const tab = fileTabsRef.current.find((x) => x.id === h.tabId);
              startCompare(tab ? tab.ownerSessionId : h.sessionId || undefined, tab ? tab.path : h.path, { id, at });
              setHistoryFor(null);
            }}
          />
        )}
        {/* 「📦 N」胶囊弹出的产出浮层：点一行 = 在预览栏打开这个文件（占一个普通文件标签，归这条会话） */}
        {outputsPop && outputsEnabled && (
          <OutputsPopover
            anchor={outputsPop.anchor}
            list={outputsBySession[outputsPop.sid] || EMPTY_OUTPUTS}
            isMac={isMac}
            onClose={closeOutputsPop}
            onOpen={(row) => {
              const sid = outputsPop.sid;
              setOutputsPop(null);
              /* 预览栏跟着当前会话走：分屏里别的格子的胶囊，先切到那条会话再开 */
              if (sid !== currentSessionId) void focusSession(sid);
              void openFileInApp(row.path, sid);
            }}
            onReveal={(row) => void window.kiroApi.showItemInFolder?.(row.path, outputsPop.sid)}
            onCopy={(row) => { void navigator.clipboard.writeText(row.path).catch(() => { /* 复制不了就算了 */ }); }}
            onMark={(row, mark) => {
              const sid = outputsPop.sid;
              void window.kiroApi.outputsMark?.(sid, row.key, mark).then(() => loadOutputs(sid));
            }}
            /* 清完马上重取：浮层里的列表、「另有 N 个」和标题栏「📦 N」一起更新，不用重开 */
            onClearDeleted={() => {
              const sid = outputsPop.sid;
              void window.kiroApi.outputsClearDeleted?.(sid).then(() => loadOutputs(sid));
            }}
          />
        )}
      </div>
      {showBackup && <BackupDialog initialTab={backupTab} onClose={() => { setShowBackup(false); setBackupTab(undefined); }} />}
      {showSettings && (
        <SettingsDialog
          initialTab={settingsTab}
          startNewMachine={settingsNewMachine}
          startLocalMachine={settingsLocalMachine}
          settings={settings}
          onChange={handleSettingsChange}
          onClose={() => { setThemePreview(null); setShowSettings(false); }}
          onPreviewTheme={setThemePreview}
          onOpenUsageMessage={(sessionId, messageId) => {
            setThemePreview(null);
            setShowSettings(false);
            requestReveal(sessionId, messageId, messageId);
            handleSwitchSession(sessionId);
          }}
          onOpenBackupConfig={() => { setThemePreview(null); setShowSettings(false); setBackupTab('settings'); setShowBackup(true); }}
          confirmDeletes={!skipDeleteConfirm}
          onConfirmDeletesChange={(value) => {
            const skip = !value;
            setSkipDeleteConfirm(skip);
            try { uiSet('kirolex-skip-delete-confirm', String(skip)); } catch {}
          }}
        />
      )}
      {showNewChat && (
        <>
          <div className="overlay" onClick={() => setShowNewChat(false)} />
          <div className="permission-dialog">
            <h3>{t('💬 New Chat')}</h3>
            <p style={{ marginBottom: 10 }}>{t('Assign this chat to a project (optional). A project gives the chat its own memory.')}</p>
            <label style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>{t('Project')}</label>
            <select
              className="rename-popup-input"
              value={newChatProject}
              onChange={(e) => setNewChatProject(e.target.value)}
              style={{ marginBottom: 12 }}
            >
              <option value="">{t('No project (unassigned)')}</option>
              {projects.map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
              <option value="__new__">{t('+ New project…')}</option>
            </select>
            {newChatProject === '__new__' && (
              <input
                autoFocus
                className="rename-popup-input"
                placeholder={t('New project name…')}
                value={newChatNewProjectName}
                onChange={(e) => setNewChatNewProjectName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleCreateChat(); }}
                style={{ marginBottom: 12 }}
              />
            )}
            {/*
              **在哪台机器上跑**（远程会话，`docs/DESIGN_remote_sessions.md`）。
              只有配了远端且 feature flag 开着才出现 —— 显示一个选了会报错的选项比不显示糟。
              默认本地：远程是个明确的选择，不该因为配置里有一台机器就悄悄改变默认行为。
            */}
            <label style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>
              {t('Which AI')}
            </label>
            {/*
              显示的是**实际会用的**那个（`newChatEngineFor`）：本机只在检测到的引擎里挑，不默认 kiro。
              本机一个都没检测到（`noLocalEngine`）→ 下面一行引导去检测 / 安装，「创建」不可点。
            */}
            <select
              className="rename-popup-input"
              value={newChatEngineShown || ''}
              onChange={(e) => setNewChatEngine(e.target.value as 'kiro' | 'claude' | 'codex')}
              style={{ marginBottom: 12 }}
            >
              {!newChatEngineShown && <option value="" disabled>{
                noLocalEngine && localDetect === 'checking' ? t('Checking the AI tools on this computer…')
                  : noLocalEngine && localDetect === 'failed' ? t('Could not check the AI tools on this computer')
                    : t('No AI tool detected on this computer')
              }</option>}
              <option value="kiro">Kiro</option>
              <option value="claude">Claude Code</option>
              <option value="codex">Codex</option>
            </select>
            {noLocalEngine && localDetect === 'checking' && (
              <p className="new-chat-no-engine" style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: -6, marginBottom: 12, lineHeight: 1.5 }}>
                {t('Checking which AI tools are installed on this computer. You can create the chat once the check is done.')}
              </p>
            )}
            {noLocalEngine && localDetect === 'failed' && (
              <p className="new-chat-no-engine" style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: -6, marginBottom: 12, lineHeight: 1.5 }}>
                {t('Could not check which AI tools are installed on this computer, so no AI tool is picked for this chat.')}
                {' '}
                <button type="button" className="engine-status-link" onClick={() => { void engineStore.load('local', true); }}>{t('Check again')}</button>
                <button type="button" className="engine-status-link" onClick={openLocalMachineSettings}>{t('Open Settings → Machines → This machine')}</button>
              </p>
            )}
            {noLocalEngine && localDetect === 'done' && (
              <p className="new-chat-no-engine" style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: -6, marginBottom: 12, lineHeight: 1.5 }}>
                {t('None of Kiro / Claude Code / Codex was detected on this computer. Install one below, or go to Settings → Machines → This machine to auto-detect or set the launch commands.')}
                {' '}
                <button type="button" className="engine-status-link" onClick={openLocalMachineSettings}>{t('Open Settings → Machines → This machine')}</button>
              </p>
            )}
            {newChatEngineShown && newChatEngineShown !== 'kiro' && (
              <p style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: -6, marginBottom: 12, lineHeight: 1.5 }}>
                {t('Uses {engine}’s own login and default model. To run it on a remote machine, that machine needs its ACP adapter installed (Settings → Machines → “Install AI tools”) and signed in.', { engine: newChatEngineShown === 'claude' ? 'Claude Code' : 'Codex' })}
              </p>
            )}
            {remoteTargets.enabled && remoteTargets.targets.length > 0 && (
              <>
                <label style={{ display: 'block', fontSize: 12, color: 'var(--text-muted)', marginBottom: 4 }}>
                  {t('Which machine to run on')}
                </label>
                <select
                  className="rename-popup-input"
                  value={newChatRemoteId}
                  onChange={(e) => setNewChatRemoteId(e.target.value)}
                  style={{ marginBottom: 6 }}
                >
                  <option value="">{t('Local')}</option>
                  {remoteTargets.targets.map((t) => (
                    <option key={t.id} value={t.id}>{`🌐 ${t.label}`}</option>
                  ))}
                </select>
                {newChatRemoteId && (
                  <p style={{ fontSize: 11, color: 'var(--text-muted)', marginBottom: 12, lineHeight: 1.5 }}>
                    {t('Files stay local. The remote {engine} reads and writes the files on this machine through a tunnel (nothing is copied).', { engine: engineCliName(newChatEngineShown || newChatEngine) })}
                  </p>
                )}
              </>
            )}
            {/*
              **提前标出能不能用** —— 原来都是建了会话、发了消息失败了才知道。按「将要运行的那台机器」（本机 / 选中的远端）问，
              主进程缓存 5 分钟；❌ 点了直接装、⚠️ 点了登录（见 EngineStatusPanel）。
            */}
            {(() => {
              const target = newChatRemoteId ? remoteTargets.targets.find((r) => r.id === newChatRemoteId) : undefined;
              return (
                <EngineStatusPanel
                  compact
                  machine={target ? target.id : 'local'}
                  selected={newChatEngineShown || undefined}
                  onSelect={setNewChatEngine}
                  title={target ? t('Status on {machine}', { machine: target.label }) : t('Status on this computer')}
                />
              );
            })()}
            <div className="actions">
              <button className="btn deny" onClick={() => setShowNewChat(false)}>{t('Cancel')}</button>
              <button className="btn allow" onClick={handleCreateChat} disabled={!newChatEngineShown}>{t('Create')}</button>
            </div>
          </div>
        </>
      )}
      {/*
        窗口级那条搜索条删了 —— 它长在这里（`position: fixed`，右上角）就注定说不清在搜哪一格,
        而且实测被 `.chat-grid`（z-index 1001）整个盖住、点不到。现在每一格自己有一条,
        见 `ChatArea` 里 `.pane-find` 那一段。
      */}
      {showSkill && <SkillDialog onClose={() => setShowSkill(false)} />}

      {showMemory && (
        <MemoryDialog
          projectId={memoryTarget ? memoryTarget.projectId : sessions.find((s) => s.id === currentSessionId)?.projectId}
          sessionId={memoryTarget ? memoryTarget.sessionId : (currentSessionId && !currentSessionId.startsWith('pending_') ? currentSessionId : undefined)}
          initialTab={memoryTarget?.scope}
          settings={settings}
          onSettingsChange={handleSettingsChange}
          onClose={() => { setShowMemory(false); setMemoryTarget(null); }}
        />
      )}
      {showLogs && (
        <>
          <div className="overlay" onClick={() => setShowLogs(false)} />
          <div className="settings-dialog" style={{ width: 720, maxWidth: '90vw', maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}>
            <div className="settings-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <IconLogs size={17} /> {t('Logs')}
              </h3>
              <button className="settings-close" onClick={() => setShowLogs(false)} title={t('Close logs')}>
                <IconClose size={16} />
              </button>
            </div>
            <div className="settings-body" style={{ display: 'flex', flexDirection: 'column', gap: 8, overflow: 'hidden' }}>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                <button
                  className="btn deny"
                  style={{ padding: '6px 12px', border: 'none', borderRadius: 6, cursor: 'pointer', background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
                  onClick={async () => {
                    const result = await window.kiroApi.getLogs(logsLimit).catch(() => ({
                      text: '(failed to read logs)',
                      path: '',
                    }));
                    logsHasMoreRef.current = result.text.split('\n').length >= logsLimit;
                    setLogsText(result.text);
                    requestAnimationFrame(() => {
                      if (logsPreRef.current) logsPreRef.current.scrollTop = logsPreRef.current.scrollHeight;
                    });
                  }}
                >
                  {t('Refresh')}
                </button>
                <button
                  className="btn deny"
                  style={{ padding: '6px 12px', border: 'none', borderRadius: 6, cursor: 'pointer', background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}
                  onClick={() => void window.kiroApi.openLogs()}
                >
                  {t('Open log file')}
                </button>
              </div>
              <pre style={{
                flex: 1,
                overflow: 'auto',
                margin: 0,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: 11,
                lineHeight: 1.5,
                background: 'var(--bg-tertiary)',
                padding: 12,
                borderRadius: 6,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                maxHeight: '60vh',
              }}
                ref={logsPreRef}
                onScroll={(e) => {
                  if (e.currentTarget.scrollTop <= 40) void loadOlderLogs();
                }}
              >
                {logsHasMoreRef.current && (logsLoadingOlder ? t('⋯ Loading older logs…') + '\n' : t('↑ Scroll up to load older logs') + '\n')}
                {logsText || t('(no logs yet)')}
              </pre>
            </div>
          </div>
        </>
      )}
      {usageActionConfirm && (
        <>
          <div className="overlay" onClick={() => setUsageActionConfirm(null)} />
          <div className="permission-dialog">
            {usageActionConfirm === 'contextMenu' ? (
              <>
                <h3>{t('Manage context')}</h3>
                <p>
                  {t('Choose whether to summarize older context or clear the active conversation context completely.')}
                </p>
                <div className="actions">
                  <button className="btn deny" onClick={() => setUsageActionConfirm(null)}>
                    {t('Cancel')}
                  </button>
                  <button
                    className="btn deny"
                    onClick={() => setUsageActionConfirm('clear')}
                    style={{ color: 'var(--error)' }}
                  >
                    {t('Clear')}
                  </button>
                  <button
                    className="btn allow"
                    onClick={() => setUsageActionConfirm('compact')}
                  >
                    {t('Compact')}
                  </button>
                </div>
              </>
            ) : (
              <>
                <h3>
                  {usageActionConfirm === 'compact'
                    ? t('Compact context?')
                    : usageActionConfirm === 'clear'
                    ? t('Clear context?')
                    : t('Reset Credits counter?')}
                </h3>
                <p>
                  {usageActionConfirm === 'compact'
                    ? t('{engine} will summarize older conversation context to free context-window capacity. The original full context cannot be restored inside this active {engine} session.', { engine: usageEngineName })
                    : usageActionConfirm === 'clear'
                    ? t('{engine} will discard the active conversation context, and KiroLex will clear the currently displayed history. This cannot be undone inside this active chat.', { engine: usageEngineName })
                    : t('This resets the Credits counter for the current KiroLex session to 0. It does not change actual account usage, billing, or Kiro credit records.')}
                </p>
                <div className="actions">
                  <button className="btn deny" onClick={() => setUsageActionConfirm(null)}>
                    {t('Cancel')}
                  </button>
                  <button
                    className="btn allow"
                    onClick={() => void handleConfirmUsageAction()}
                    style={usageActionConfirm === 'clear' ? { background: 'var(--error)' } : undefined}
                  >
                    {usageActionConfirm === 'compact'
                      ? t('Compact')
                      : usageActionConfirm === 'clear'
                      ? t('Clear')
                      : t('Reset')}
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}
      {rerunConfirm && (
        <>
          <div className="overlay" onClick={() => setRerunConfirm(null)} />
          <div className="permission-dialog">
            <h3>{t('Edit and rerun')}</h3>
            <p>
              {(() => {
                const [before, after] = t('This deletes the {n} messages after this one and reruns from the edited message.', { n: '\u0000' }).split('\u0000');
                return <>{before}<strong>{rerunConfirm.deleteCount}</strong>{after}</>;
              })()}
            </p>
            <div className="actions">
              <button className="btn deny" onClick={() => setRerunConfirm(null)}>{t('Cancel')}</button>
              <button className="btn allow" onClick={confirmRerun}>{t('Confirm and rerun')}</button>
            </div>
          </div>
        </>
      )}
      {/*
        给运行起名字 / 改名。一个对话框管两件事：`runId` 为空是新建，有值是改名。
        空名字是**合法**的：新建时表示"懒得起名，用 #N"；改名时表示"清掉名字，回到 #N"。
      */}
      {/* 删除被拒绝：只说明理由，没有「仍然删除」这个选项 —— 这条约束不是建议。 */}
      {deleteRefusal && (
        <>
          <div className="overlay" onClick={() => setDeleteRefusal(null)} />
          <div className="permission-dialog">
            <h3>{t('🔒 This chat cannot be deleted from here')}</h3>
            <p>{deleteRefusal}</p>
            <div className="permission-actions">
              <button className="btn allow" onClick={() => setDeleteRefusal(null)}>{t('Got it')}</button>
            </div>
          </div>
        </>
      )}
      {deleteConfirm && (
        <>
          <div className="overlay" onClick={() => setDeleteConfirm(null)} />
          <div className="permission-dialog">
            <h3>{t('🗑️ Delete Session')}</h3>
            <p>
              {t('Are you sure you want to delete "{title}"? This will permanently remove the session and its history.', { title: '\u0000' })
                .split(/(\u0000)/)
                .map((part, i) => (part === '\u0000' ? <strong key={i}>{deleteConfirm.title}</strong> : part))}
            </p>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary)', margin: '4px 0 14px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={dontAskDelete}
                onChange={(e) => setDontAskDelete(e.target.checked)}
              />
              {t("Don't ask again")}
            </label>
            <div className="actions">
              <button className="btn deny" onClick={() => { setDeleteConfirm(null); setDontAskDelete(false); }}>
                {t('Cancel')}
              </button>
              <button className="btn allow" onClick={confirmDelete} style={{ background: '#ef5350' }}>
                {t('Delete')}
              </button>
            </div>
          </div>
        </>
      )}
      {deleteProjectConfirm && (
        <>
          <div className="overlay" onClick={() => setDeleteProjectConfirm(null)} />
          <div className="permission-dialog">
            <h3>{t('🗑️ Delete Project')}</h3>
            <p>
              {(deleteProjectConfirm.memberCount > 0
                ? t('Are you sure you want to delete the project "{name}"? This permanently removes its memory and {chats} inside it (with their history). This cannot be undone.', { name: '\u0000', chats: '\u0001' })
                : t('Are you sure you want to delete the project "{name}"? This permanently removes its memory. This cannot be undone.', { name: '\u0000' }))
                .split(/(\u0000|\u0001)/)
                .map((part, i) => (part === '\u0000'
                  ? <strong key={i}>{deleteProjectConfirm.name}</strong>
                  : part === '\u0001'
                    ? <strong key={i}>{deleteProjectConfirm.memberCount === 1 ? t('1 chat') : t('{n} chats', { n: deleteProjectConfirm.memberCount })}</strong>
                    : part))}
            </p>
            <div className="actions">
              <button className="btn deny" onClick={() => setDeleteProjectConfirm(null)}>
                {t('Cancel')}
              </button>
              <button className="btn allow" onClick={confirmDeleteProject} style={{ background: '#ef5350' }}>
                {t('Delete project')}
              </button>
            </div>
          </div>
        </>
      )}
    </LangProvider>
  );
};

export default App;
