/**
 * 主进程读本机用量（`~/.kirolex/index.db` 的 `usage` 表，searchIndex.ts 在 worker 里维护）。
 * 每次只读打开、读完就关：worker 那边整库重建 / 文件被删了也不会拿着一个过期的句柄；WAL 下和 worker 的写互不挡。
 * 退出前上传也用它 —— 那时 worker 已经在关了。不 import electron。
 */
import fs from 'fs';
import type { UsageRow } from './usageRows.ts';

function sqliteModule(): typeof import('node:sqlite') {
  const get = (process as any).getBuiltinModule as ((id: string) => any) | undefined;
  const m = get?.('node:sqlite');
  if (!m?.DatabaseSync) throw new Error('node:sqlite is not available in this runtime');
  return m;
}

/** `[from, to)` 里的行（不给 = 全部）。库还没有 / 还是旧版本（没有 usage 表）→ 空 */
export function readUsageRows(dbFile: string, o: { from?: number; to?: number } = {}): UsageRow[] {
  if (!fs.existsSync(dbFile)) return [];
  const { DatabaseSync: Db } = sqliteModule();
  let db: InstanceType<typeof Db> | null = null;
  try {
    db = new Db(dbFile, { readOnly: true });
    const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage'").get();
    if (!has) return [];
    const where: string[] = [];
    const args: number[] = [];
    if (Number.isFinite(o.from)) { where.push('ts >= ?'); args.push(Math.floor(o.from!)); }
    if (Number.isFinite(o.to)) { where.push('ts < ?'); args.push(Math.floor(o.to!)); }
    const sql = `SELECT device, session, msg_id, ts, engine, model, credits, usd, ctx_pct, ctx_delta, rev FROM usage${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ts`;
    const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    return (db.prepare(sql).all(...args) as any[]).map((r) => ({
      device: String(r.device || ''), session: String(r.session), msgId: String(r.msg_id), ts: Number(r.ts),
      engine: String(r.engine || 'kiro'), model: String(r.model || ''),
      credits: n(r.credits), usd: n(r.usd), ctxPct: n(r.ctx_pct), ctxDelta: n(r.ctx_delta), rev: Number(r.rev) || Number(r.ts),
    }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* 已关 */ }
  }
}
