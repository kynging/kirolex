/**
 * 读本机用量（`~/.kirolex/index.db` 的 `usage` 表，searchIndex.ts 在 worker 里维护）。
 *
 * index.db 落盘加密之后（encryptedDb.ts）主进程不再自己打开这个文件（整库解密 111 MB 会卡界面）：worker 打开时推一份全量、
 * 之后每次写过推增量，主进程在 searchIndexClient 里留一份内存副本（`SearchIndexClient.usageRows`）。退出前上传读的也是那份副本。
 * 这里只剩「给一个已经打开的库，按范围查」。不 import electron。
 */
import type { DatabaseSync } from 'node:sqlite';
import type { UsageRow } from './usageRows.ts';

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

/** 表里的一行 → UsageRow */
export function usageRowOf(r: any): UsageRow {
  return {
    device: String(r.device || ''), session: String(r.session), msgId: String(r.msg_id), ts: Number(r.ts),
    engine: String(r.engine || 'kiro'), model: String(r.model || ''),
    credits: num(r.credits), usd: num(r.usd), ctxPct: num(r.ctx_pct), ctxDelta: num(r.ctx_delta), rev: Number(r.rev) || Number(r.ts),
  };
}

/** `[from, to)` 里的行（不给 = 全部），按时间排。还是旧版本（没有 usage 表）/ 读出错 → 空 */
export function readUsageRows(db: DatabaseSync, o: { from?: number; to?: number } = {}): UsageRow[] {
  try {
    const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage'").get();
    if (!has) return [];
    const where: string[] = [];
    const args: number[] = [];
    if (Number.isFinite(o.from)) { where.push('ts >= ?'); args.push(Math.floor(o.from!)); }
    if (Number.isFinite(o.to)) { where.push('ts < ?'); args.push(Math.floor(o.to!)); }
    const sql = `SELECT device, session, msg_id, ts, engine, model, credits, usd, ctx_pct, ctx_delta, rev FROM usage${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ts`;
    return (db.prepare(sql).all(...args) as any[]).map(usageRowOf);
  } catch {
    return [];
  }
}

/** 一份用量行按 [from, to) 过滤、按时间排（主进程那份内存副本用） */
export function filterUsageRows(rows: Iterable<UsageRow>, o: { from?: number; to?: number } = {}): UsageRow[] {
  const out: UsageRow[] = [];
  for (const r of rows) {
    if (Number.isFinite(o.from) && r.ts < Math.floor(o.from!)) continue;
    if (Number.isFinite(o.to) && r.ts >= Math.floor(o.to!)) continue;
    out.push(r);
  }
  return out.sort((a, b) => a.ts - b.ts);
}
