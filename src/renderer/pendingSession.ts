/**
 * **还没建后端的会话（`pending_*`）上做的操作** —— 用户 2026-12-10：「新会话还在启动时改不了名字，怀疑别的操作也做不了」。
 *
 * 分叉出来的会话在发第一条消息之前只活在渲染层：主进程那边还没有记录（`pending_` id 也不是它的真 id）。
 * 原来这段时间里：改名 / 置顶只改了内存，第一条消息建出真 id 时没带过去（盘上还叫 New Chat、没置顶）；
 * 改模型 / 权限 / agent / 移项目在 useAcp 里直接 `return`，界面不变、也不说一声。
 *
 * 现在：能记的记在这条会话的渲染层状态里，建后端时按它建（模型 / 权限 / agent / 项目随 newSession 传过去），
 * 建好后把只有记录才记得住的几样（标题、置顶）写到真 id 的记录上（`pendingCarryOver`）；
 * 记不住的（归档、跨电脑同步、定时任务）置灰并说明「建好后再做」。
 *
 * 纯模块（不 import React / window），便于测试。
 */

export const isPendingSessionId = (id: string | null | undefined): boolean => String(id || '').startsWith('pending_');

/** 只在会话建好后才能做的操作：菜单置灰的 title、点了之后的提示用同一句 */
export const PENDING_LATER_TEXT = 'Available once this chat is created (send a message first)';

export interface PendingCarry {
  /** 写到真 id 记录上的标题（还是默认的 New Chat 就不写） */
  title?: string;
  /** 是手动改的名字（跨电脑合并时按改名时刻，见 markSessionTitleChanged） */
  manualTitle?: boolean;
  pinned?: boolean;
}

/** pending 会话建出真 id 时，要补写到记录上的那几样（只有记录记得住、newSession 又不带的） */
export function pendingCarryOver(session: { title?: string; pinned?: boolean } | undefined, renamedByHand: boolean): PendingCarry {
  const out: PendingCarry = {};
  const title = String(session?.title || '').trim();
  /* 手动改的名字一律带上 —— 哪怕它碰巧以 New Chat 开头（「New Chat for work」）；没手动改过、还是默认的 New Chat 才不写 */
  if (title && (renamedByHand || !/^New Chat\b/.test(title))) {
    out.title = title;
    if (renamedByHand) out.manualTitle = true;
  }
  if (session?.pinned) out.pinned = true;
  return out;
}
