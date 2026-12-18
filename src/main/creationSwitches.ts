/**
 * **新会话还在建立时选的权限 / 模型 / agent** —— 「新开会话马上切到自动，照样一直要批准，看着像卡死」
 * （main-20261118-200818.log，s_1795007056613_36vy96：远程会话建立 ~40s，第 8～10 秒切到 auto-approve）。
 *
 * 那时 `sessionClients` 里还没有这条会话，切换走的是「休眠只写记录」那条路；`acp:new-session` 最后用它
 * 开始时那份 profile（ask）整份写回记录，建出来的客户端也是 ask —— 用户选的那次就丢了。
 *
 * 所以正在新建时，切换入口把选择记在这里（同时写记录），新建流程：
 *   - 起执行器之前 `applyBeforeStart`：权限 / agent / 模型直接并进 profile（起出来就是对的，不用再重连）；
 *   - 建好、登记执行器之前 `settleOnCreated`：权限当场设到客户端上；起执行器之后才选的模型 / agent
 *     要换执行器，返回给调用方登记成 pending，建好后接着切。
 *
 * 纯模块，不 import electron。
 */
import type { PermissionMode } from './config.ts';

export interface CreationSwitch {
  permissionMode?: PermissionMode;
  model?: string;
  /** '' = 默认 agent（和 `switchKiroAgentImpl` 的 `agentName` 一样） */
  kiroAgent?: string;
  /** Claude Code / Codex 会话的模型（engineModels[引擎]） */
  engineModel?: string;
}

export class CreationSwitchBook {
  private readonly map = new Map<string, CreationSwitch>();

  /** 记一次；按字段合并，同一字段以最后一次为准 */
  set(sessionId: string, patch: CreationSwitch): void {
    this.map.set(sessionId, { ...this.map.get(sessionId), ...patch });
  }

  peek(sessionId: string): CreationSwitch | undefined {
    return this.map.get(sessionId);
  }

  take(sessionId: string): CreationSwitch | undefined {
    const out = this.map.get(sessionId);
    this.map.delete(sessionId);
    return out;
  }

  delete(sessionId: string): void {
    this.map.delete(sessionId);
  }
}

interface ProfileFields {
  permissionMode?: PermissionMode; model?: string; preferredModel?: string; kiroAgent?: string;
  engine?: string; engineModels?: Partial<Record<string, string>>;
}

/**
 * 起执行器之前：已经选了的权限 / agent / 模型并进 profile —— 起出来就是选的那个，不用先按旧的起、再切一次
 * （「新会话还是恢复会话又不能立刻修改 agent，必须等会话建立了才行」）。
 * 模型写成「你选的」（preferredModel，启动候选排第一）；远端清单里没有的照旧由 connectWithModelFallback 退到能用的。
 * Claude Code / Codex 的模型记进 engineModels（执行器接上时 applyEngineModel 按它设，同样只设一次）。
 * `agent: false`：远端会话在备本地工具时已经按 agent 写好了那台机器上的配置，之后再改 agent 只能建好后切。
 */
export function applyBeforeStart(profile: ProfileFields, sw: CreationSwitch | undefined, opts: { agent?: boolean } = {}): void {
  if (!sw) return;
  if (sw.permissionMode) profile.permissionMode = sw.permissionMode;
  if (sw.kiroAgent !== undefined && opts.agent !== false) profile.kiroAgent = sw.kiroAgent || undefined;
  if (sw.model !== undefined) { profile.model = sw.model; profile.preferredModel = sw.model; }
  if (sw.engineModel !== undefined && profile.engine && profile.engine !== 'kiro') {
    profile.engineModels = { ...profile.engineModels, [profile.engine]: sw.engineModel };
  }
}

/**
 * 建好了、登记执行器之前：权限当场设到客户端和 profile 上；Claude Code / Codex 的模型并进 profile（接上时按它设）；
 * kiro 的模型 / agent 和起出来的不一样的（起执行器之后才选的），返回给调用方（登记成 pending，建好后换执行器）。
 */
export function settleOnCreated(
  profile: ProfileFields,
  client: { setPermissionMode(mode: PermissionMode): unknown },
  sw: CreationSwitch | undefined,
): { model?: string; kiroAgent?: string } {
  const later: { model?: string; kiroAgent?: string } = {};
  if (!sw) return later;
  if (sw.permissionMode) {
    client.setPermissionMode(sw.permissionMode);
    profile.permissionMode = sw.permissionMode;
  }
  if (sw.engineModel !== undefined && profile.engine && profile.engine !== 'kiro') {
    profile.engineModels = { ...profile.engineModels, [profile.engine]: sw.engineModel };
  }
  if (sw.model !== undefined && sw.model !== profile.model) later.model = sw.model;
  if (sw.kiroAgent !== undefined && (sw.kiroAgent || undefined) !== profile.kiroAgent) later.kiroAgent = sw.kiroAgent;
  return later;
}
