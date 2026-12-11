/**
 * **没有会话 / 本机还没配好引擎时怎么办** ——「Mac 上第一次打开 KiroLex：本机还没配好任何引擎，也还没建过会话」。
 *
 * 原来：界面照样显示会话框和输入框（一敲就建出一条 kiro 会话）；新建会话的引擎没记过就是 kiro；
 * 模型 / agent 清单在启动、每次窗口聚焦时都去问本机 kiro-cli，日志里反复
 * 「还没有设置本机的 kiro 启动命令」。现在：
 *   · 一条会话都没有 → 空状态（`showNoSessionState`），不显示输入框；
 *   · 新建会话只在本机**检测到的**引擎里挑（`pickNewChatEngine`），一个都没有 → null，界面引导去设置；
 *   · 本机没设 kiro 启动命令 → 不问本机 kiro 的清单（`kiroListsAllowed`）。远端那台照旧。
 * 纯 .ts（测试 `tests/engineAvailability.test.ts`）。
 */
import { ENGINE_ORDER, type EngineId, type EngineStatusLite } from './engineStatusView.ts';

/**
 * 新建会话默认用哪个引擎。`statuses` = 本机 `engines:status` 的结果；还没拿到成功的检测结果（检测中 / 检测失败，undefined）
 * 时给 null —— 不能拿记住的（全新配置下就是 kiro）去起，那正是「默认认定 kiro-cli」。界面上「创建」不可点，
 * 说明在检测 / 检测失败可重试。
 * 顺序：记住的那个检测到了（能用 / 没登录 / 看不出来都算，你选它可能就是要去登录）→ 第一个能直接用的 → 第一个装了的 → null。
 * 记住的那个**没装**才换 —— 这正是「只配了 claude，却默认 kiro」那种情况。
 */
export function pickNewChatEngine(remembered: EngineId, statuses: EngineStatusLite[] | undefined): EngineId | null {
  if (!statuses) return null;
  const state = (e: EngineId) => statuses.find((s) => s.engine === e)?.state;
  const order = [remembered, ...ENGINE_ORDER.filter((e) => e !== remembered)];
  const have = (e: EngineId) => { const x = state(e); return x === 'ok' || x === 'not-logged-in' || x === 'unknown'; };
  if (have(remembered)) return remembered;
  const ready = order.find((e) => state(e) === 'ok');
  if (ready) return ready;
  /* 装了但没登录 / 看不出来：仍然给它（界面上有「登录」），总比说"一个都没有"更接近事实 */
  const present = order.find((e) => state(e) === 'not-logged-in' || state(e) === 'unknown');
  return present || null;
}

/**
 * 能不能去问这台机器上 kiro-cli 的模型 / agent 清单。本机：只有设了 kiro 启动命令（`config.json` 的
 * `localBins.kiro`，和主进程 `kiroBinProblem` 同一个判据）才问；配置还没读到也先不问（读到了会补一次）。
 * 本机引擎状态里 kiro 已经是 ✅（例如刚在「安装」里装好、存了启动命令，配置还没重读）也算设了 ——
 * 主进程判 kiro 状态时先过 `kiroBinProblem`，没设命令不会是 ok。
 * 远端：不归这里管，照旧。
 */
export function kiroListsAllowed(machine: string, local: { loaded: boolean; localBins?: { kiro?: string } }, localKiroState?: string): boolean {
  if (machine && machine !== 'local') return true;
  if (localKiroState === 'ok') return true;
  return local.loaded && !!local.localBins?.kiro;
}

/** 主区域显示「还没有会话」的空状态：会话记录读完了、一条都没有（读完之前不闪）。 */
export function showNoSessionState(s: { hydrated: boolean; sessionCount: number }): boolean {
  return s.hydrated && s.sessionCount === 0;
}
