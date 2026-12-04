/**
 * **静默卡住之后自动重发：卡住期间插进去的 steer 一起发** —— PURE（`useAcp` 的 onTurnWedged 用）。
 *
 * 实测（会话 s_1796268512263_7yy5ng）：用户在卡住的那一轮里插了两句 steer，模型一直没读到它们（没被吃掉）；
 * 自动重发只发了原问题，两句话就丢了。这里在重发之前把它们**并进这一轮**：气泡标成已并入（`consumed`），
 * 于是 `consumedSteersText` 把它们接在原问题后面一起重发；它们也不再是「没被吃的 steer」，轮末对账不会再把它们
 * 放回队头另起一轮（那样同一句话会发两遍）。IPC 结果还没回来的（`inFlight`）不动 —— 它的结果到了再按原规则处理。
 */
export interface StallSteer {
  msgId: string;
  content: string;
  inFlight?: boolean;
}

export function adoptStallSteers<M extends { id: string; steer?: 'pending' | 'consumed' | 'failed' }, S extends StallSteer>(
  messages: readonly M[],
  pending: readonly S[],
): { messages: M[]; adopted: S[]; keep: S[] } {
  const adopted: S[] = [];
  const keep: S[] = [];
  for (const s of pending || []) {
    if (!s || s.inFlight || !String(s.content || '').trim()) keep.push(s);
    else adopted.push(s);
  }
  if (!adopted.length) return { messages: [...messages], adopted, keep };
  const ids = new Set(adopted.map((s) => s.msgId));
  return {
    messages: messages.map((m) => (ids.has(m.id) && m.steer === 'pending' ? { ...m, steer: 'consumed' as const } : m)),
    adopted,
    keep,
  };
}
