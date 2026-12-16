/**
 * **同步改了本机 transcript 之后，哪些消息是新来的 / 没了 / 变了**（按消息 id）—— PURE。
 *
 * 会话正在跑一轮时同步照常合并别的设备的消息（2026-12-16「同步和会话应该是两回事」）；界面这时不能整页重读
 * （会清掉正在流式显示的回复），只把这几条并进去（`renderer/syncedMerge.ts`）。补记行（`usageForMessageId` /
 * `mergeIntoMessageId`）读出来会并进它指向的那条，所以算那一条「变了」。坏行 / 没有 id 的行不算。
 */
export interface SyncedDiff { added: string[]; removed: string[]; changed: string[] }

function linesById(text: string): Map<string, { line: string; target?: string }> {
  const out = new Map<string, { line: string; target?: string }>();
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (!o || typeof o !== 'object' || typeof o.id !== 'string' || !o.id || out.has(o.id)) continue;
      const target = typeof o.usageForMessageId === 'string' ? o.usageForMessageId : typeof o.mergeIntoMessageId === 'string' ? o.mergeIntoMessageId : undefined;
      out.set(o.id, { line, ...(target ? { target } : null) });
    } catch { /* 半截行 */ }
  }
  return out;
}

export function transcriptDiff(before: string, after: string): SyncedDiff {
  const a = linesById(before);
  const b = linesById(after);
  const added: string[] = [];
  const changed = new Set<string>();
  for (const [id, r] of b) {
    const old = a.get(id);
    if (r.target) { if (!old || old.line !== r.line) changed.add(r.target); continue; }
    if (!old) added.push(id);
    else if (old.line !== r.line) changed.add(id);
  }
  const removed = [...a.entries()].filter(([id, r]) => !b.has(id) && !r.target).map(([id]) => id);
  return { added, removed, changed: [...changed] };
}
