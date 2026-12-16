/**
 * **合并后的对话顺序：按问题的时间排组，回答跟着它回答的问题** —— PURE。
 *
 * 用户 2026-12-16：「合并进来的消息按合并时间排，不按消息时间」。实测 kyn-desktop s_1792550941538_1eubnn：本机 17:49:04 问、
 * 17:51:18 答，Mac 17:49:54 问、17:50:53 答 —— 按上传时刻（hlc）排出来是「问、问、答、答」，两个回答还和实际时间反着。
 *
 * 规则（只挪行、不改行内容 —— replyComplete / turnUsage 等标记原样跟着走）：
 *   · **一轮** = 一条真问题（role user，不是 KiroLex 提示、不是 steer 合并事件 / 补记事件）+ 属于它的行；
 *   · 有 `replyTo` 指着这里有的问题的回答 → 那个问题那一轮（时间上和另一台的问答交错也一样）；
 *     `mergeIntoMessageId` / `usageForMessageId` 事件 → 它指向的那条所在的那一轮；
 *     其余（KiroLex 提示、没有 replyTo 的老回答 / 后端自己起的那轮、坏行）→ 跟着它前面那一行所在的那一轮；
 *     第一个问题之前的行留在最前面；
 *   · 各轮按问题的 `ts` 排（相同按 id），没有 ts 的问题跟着它前面那一轮；一轮里先问题、其余按原来的先后。
 * 输入是同一份（合并后两台重放出来的云上视图一样）结果就一样；排过一次再排不变（幂等），所以两台不会互相改来改去。
 * 已经是这个顺序 → 原数组原样返回。
 */
interface Meta { id: string | null; question: boolean; ts: number | null; replyTo?: string; target?: string }

function metaOf(line: string): Meta {
  try {
    const o = JSON.parse(line);
    if (!o || typeof o !== 'object') return { id: null, question: false, ts: null };
    const id = typeof o.id === 'string' && o.id ? o.id : null;
    const target = typeof o.mergeIntoMessageId === 'string' ? o.mergeIntoMessageId : typeof o.usageForMessageId === 'string' ? o.usageForMessageId : undefined;
    const question = !!id && o.role === 'user' && !o.kirolex && !target;
    const ts = typeof o.ts === 'number' && Number.isFinite(o.ts) ? o.ts : null;
    return { id, question, ts, ...(typeof o.replyTo === 'string' ? { replyTo: o.replyTo } : null), ...(target ? { target } : null) };
  } catch { return { id: null, question: false, ts: null }; }
}

export function orderTurns<T extends { line: string }>(rows: T[]): T[] {
  const metas = rows.map((r) => metaOf(r.line));
  /* 每一轮：问题所在的下标；-1 = 第一个问题之前的那些 */
  const groupOfQuestion = new Map<string, number>();
  metas.forEach((m, i) => { if (m.question && m.id && !groupOfQuestion.has(m.id)) groupOfQuestion.set(m.id, i); });
  const group = new Array<number>(rows.length).fill(-1);
  const byId = new Map<string, number>();
  /* 先定问题和 replyTo 的（不看位置），再按先后定其余的（事件跟它指向的那条，别的跟前一行） */
  metas.forEach((m, i) => {
    if (m.question && m.id && groupOfQuestion.get(m.id) === i) group[i] = i;
    else if (m.replyTo && !m.target && groupOfQuestion.has(m.replyTo)) group[i] = groupOfQuestion.get(m.replyTo)!;
    else group[i] = NaN;
    if (m.id && !byId.has(m.id)) byId.set(m.id, i);
  });
  for (let i = 0; i < rows.length; i++) {
    if (!Number.isNaN(group[i])) continue;
    const t = metas[i].target;
    const ti = t !== undefined ? byId.get(t) : undefined;
    if (ti !== undefined && ti < i && !Number.isNaN(group[ti])) group[i] = group[ti];
    else group[i] = i > 0 ? group[i - 1] : -1;
  }
  /* 各轮的排序键：问题的 ts + id；没有 ts 的问题用前一轮的键（稳定排序下留在它后面） */
  const heads = [...new Set(group.filter((g) => g >= 0))].sort((a, b) => a - b);
  const key = new Map<number, { ts: number; id: string }>();
  let prev = { ts: -Infinity, id: '' };
  for (const g of heads) {
    const m = metas[g];
    const k = m.ts === null ? prev : { ts: m.ts, id: m.id! };
    key.set(g, k);
    prev = k;
  }
  const order = [-1, ...heads].map((g, n) => ({ g, n })).sort((a, b) => {
    if (a.g === -1 || b.g === -1) return a.g === -1 ? (b.g === -1 ? 0 : -1) : 1;
    const ka = key.get(a.g)!; const kb = key.get(b.g)!;
    if (ka.ts !== kb.ts) return ka.ts - kb.ts;
    if (ka.id !== kb.id) return ka.id < kb.id ? -1 : 1;
    return a.n - b.n;
  });
  const members = new Map<number, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const g = group[i];
    if (g === i) continue;
    if (!members.has(g)) members.set(g, []);
    members.get(g)!.push(i);
  }
  const outIdx: number[] = [];
  for (const { g } of order) {
    if (g >= 0) outIdx.push(g);
    outIdx.push(...(members.get(g) || []));
  }
  if (outIdx.every((v, i) => v === i)) return rows;
  return outIdx.map((i) => rows[i]);
}
