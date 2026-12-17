import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, mock, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { usageFromLine, mergeUsageRows, resolveDevice, rangeFor, customRange, dayKey, monthKey, daysIn, type UsageRow } from '../src/main/usageRows.ts';
import { buildReport, filterRows, sessionTurns, usageCsv } from '../src/main/usageReport.ts';
import { checkBudget, normalizeBudget, budgetSet } from '../src/main/usageBudget.ts';
import { buildMonthFile, parseMonthFile, uploadOwnUsage, fetchOthersUsage, pendingMonths, remoteRows, usageKey, parseUsageKey } from '../src/main/usageSync.ts';
import { readUsageRows } from '../src/main/usageStore.ts';
import { SearchIndex } from '../src/main/searchIndex.ts';
import { putObjectIf, setEncryptionRequired, type S3Creds } from '../src/main/s3Client.ts';
import { deriveKeys, newMasterKey, decryptObject, decryptPath } from '../src/main/s3Crypto.ts';
import { FakeS3 } from './helpers/fakeS3.ts';

/*
 * 用量统计（设置 → 用量）：口径、去重、本地时区的天 / 周 / 月、上传对象的内容、加密、预算。
 */

const line = (o: object) => JSON.stringify(o);
const row = (p: Partial<UsageRow>): UsageRow => ({
  device: 'devA', session: 's1', msgId: 'a1', ts: Date.UTC(2026, 11, 10, 4), engine: 'kiro', model: 'm',
  credits: null, usd: null, ctxPct: null, ctxDelta: null, ...p,
});

describe('一行 transcript → 用量（三种引擎分开）', () => {
  test('kiro credits / Claude 美元 / Codex 上下文各进各的列，不换算', () => {
    const k = usageFromLine(line({ id: 'a1', role: 'assistant', content: 'x', ts: 1000, turnUsage: { engine: 'kiro', credits: 3.68, contextPercent: 30.8, model: 'claude-opus-5.5' } }))!;
    assert.deepEqual([k.engine, k.credits, k.usd, k.ctxPct, k.ctxDelta, k.model], ['kiro', 3.68, null, 30.8, null, 'claude-opus-5.5']);
    const c = usageFromLine(line({ id: 'a2', role: 'assistant', content: 'x', ts: 1000, turnUsage: { engine: 'claude', cost: 0.0521, currency: 'USD', sessionCost: 1.2, contextUsed: 9000 } }))!;
    assert.deepEqual([c.engine, c.credits, c.usd], ['claude', null, 0.0521]);
    const x = usageFromLine(line({ id: 'a3', role: 'assistant', content: 'x', ts: 1000, turnUsage: { engine: 'codex', contextUsed: 12000, contextSize: 100000, contextPercent: 12, contextDelta: 4000 } }))!;
    assert.deepEqual([x.engine, x.credits, x.usd, x.ctxPct, x.ctxDelta], ['codex', null, null, 12, 4000]);
  });

  test('缺 turnUsage 的老消息 / 用户消息 / 坏行：没有这一行（不估算）', () => {
    assert.equal(usageFromLine(line({ id: 'a1', role: 'assistant', content: '很长的回复'.repeat(100), ts: 1 })), null);
    assert.equal(usageFromLine(line({ id: 'u1', role: 'user', content: 'hi', turnUsage: { engine: 'kiro', credits: 1 } })), null);
    assert.equal(usageFromLine('{"id":"a1","turnUsage":'), null);
    assert.equal(usageFromLine(line({ id: 'a1', role: 'assistant', turnUsage: { engine: 'kiro' } })), null);
  });

  test('压缩花费的补记行算到被补记的那条上；跑那一轮的电脑取 ranOn', () => {
    const p = usageFromLine(line({ id: 'usage_a9_5', role: 'assistant', content: '', ts: 5, usageForMessageId: 'a9', turnUsage: { engine: 'kiro', credits: 0.5 }, ranOn: 'devB' }))!;
    assert.equal(p.msgId, 'a9');
    assert.equal(p.device, 'devB');
    assert.equal(usageFromLine(line({ id: 'a1', role: 'assistant', content: '', ts: 5, turnUsage: { engine: 'kiro', credits: 1 } }))!.device, '');
  });

  test('汇总：三种量分开加，按引擎 / 模型 / 项目 / 会话 / 电脑分组', () => {
    const from = Date.UTC(2026, 11, 1); const to = Date.UTC(2026, 11, 31);
    const rows = [
      row({ msgId: 'k1', credits: 2, model: 'opus' }),
      row({ msgId: 'k2', credits: 1.5, model: 'sonnet', session: 's2', device: 'devB' }),
      row({ msgId: 'c1', engine: 'claude', usd: 0.25, session: 's3' }),
      row({ msgId: 'c2', engine: 'claude', usd: 0.5, session: 's3' }),
      row({ msgId: 'x1', engine: 'codex', ctxDelta: 4000, session: 's4' }),
      row({ msgId: 'x2', engine: 'codex', ctxDelta: -9000, session: 's4' }),   // 压缩：不算负的
    ];
    const r = buildReport(rows, { from, to, meta: { s1: { project: 'P1' }, s3: { project: 'P1' }, s4: { project: '' } } });
    assert.equal(r.totals.credits, 3.5);
    assert.equal(r.totals.usd, 0.75);
    assert.equal(r.totals.ctx, 4000);
    assert.equal(r.totals.turns, 6);
    const eng = Object.fromEntries(r.groups.engine.map((g) => [g.key, [g.credits, g.usd, g.ctx]]));
    assert.deepEqual(eng, { kiro: [3.5, 0, 0], claude: [0, 0.75, 0], codex: [0, 0, 4000] });
    assert.deepEqual(Object.fromEntries(r.groups.device.map((g) => [g.key, g.turns])), { devA: 5, devB: 1 });
    assert.equal(r.groups.project.find((g) => g.key === 'P1')!.usd, 0.75);
    assert.deepEqual(r.groups.model.map((g) => g.key).sort(), ['m', 'opus', 'sonnet']);
    assert.deepEqual(r.top.usd.map((g) => g.key), ['s3']);
    assert.deepEqual(r.top.credits.map((g) => g.key), ['s1', 's2']);
    assert.deepEqual(sessionTurns(rows, 's3').map((t) => t.msgId), ['c1', 'c2']);
  });

  test('Claude 回复同时带 cost 和 contextDelta：只算美元，上下文增长不混进「Codex 上下文」', () => {
    const c = usageFromLine(line({ id: 'c9', role: 'assistant', content: 'x', ts: Date.UTC(2026, 11, 5), turnUsage: { engine: 'claude', cost: 0.3, currency: 'USD', contextUsed: 50000, contextSize: 200000, contextPercent: 25, contextDelta: 12000 } }))!;
    assert.equal(c.ctxDelta, 12000);   // 采集照旧，行里留着
    const rows = [{ session: 's1', ...c }, row({ msgId: 'x1', engine: 'codex', ctxDelta: 3000, ts: Date.UTC(2026, 11, 5) })];
    const r = buildReport(rows, { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 31) });
    assert.equal(r.totals.ctx, 3000);
    assert.equal(r.totals.ctxTurns, 1);
    assert.equal(r.totals.usd, 0.3);
    assert.equal(r.groups.engine.find((g) => g.key === 'claude')!.ctx, 0);
    assert.equal(r.daily.find((d) => d.day === dayKey(Date.UTC(2026, 11, 5)))!.ctx, 3000);
    assert.deepEqual(r.top.ctx.map((g) => g.key), ['s1']);   // 只有 codex 那一轮（会话 s1 的 x1）
    const onlyClaude = buildReport([{ session: 's2', ...c }], { from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 31) });
    assert.equal(onlyClaude.totals.ctx, 0);
    assert.deepEqual(onlyClaude.top.ctx, []);
  });

  test('Top 10 最多 10 条，按花费倒序', () => {
    const rows = Array.from({ length: 15 }, (_, i) => row({ session: `s${i}`, msgId: `m${i}`, credits: i + 1 }));
    const r = buildReport(rows, { from: 0, to: Date.UTC(2030, 0, 1) });
    assert.equal(r.top.credits.length, 10);
    assert.equal(r.top.credits[0].key, 's14');
  });
});

describe('同一 msg_id 跨设备不重复计', () => {
  test('两台都读到同一轮（会话跨电脑同步了）：只算一次，算在跑那一轮的电脑名下', () => {
    const onA = [row({ msgId: 'a1', credits: 3, device: 'devB' })];   // A 的本机库：这一轮是 B 跑的（ranOn）
    const fromB = [row({ msgId: 'a1', credits: 3, device: 'devB' }), row({ msgId: 'a2', credits: 1, device: 'devB' })];
    const merged = mergeUsageRows([onA, fromB]);
    assert.equal(merged.length, 2);
    assert.equal(buildReport(merged, { from: 0, to: Date.UTC(2030, 0, 1) }).totals.credits, 4);
    assert.deepEqual(merged.map((r) => r.device), ['devB', 'devB']);
  });

  test('老消息不知道是哪台跑的：两台各自算成本机，合并后仍只留一份（每台算出来的一样，和顺序无关）', () => {
    const a = resolveDevice([row({ msgId: 'old', credits: 2, device: '' })], 'devA');
    const b = resolveDevice([row({ msgId: 'old', credits: 2, device: '' })], 'devB');
    const m1 = mergeUsageRows([a, b]);
    const m2 = mergeUsageRows([b, a]);
    assert.equal(m1.length, 1);
    assert.deepEqual(m1, m2);
  });

  test('同一轮、同一台执行电脑的两份数不一样（那台后来补记了压缩花费）：新的为准，和来源顺序无关', () => {
    /* 本机存着 devB 同步来的旧数（压缩补记之前），devB 上传的已经是补记后的新数 */
    const localOld = row({ msgId: 'a1', device: 'devB', credits: 1, ts: 1000, rev: 1000 });
    const remoteNew = row({ msgId: 'a1', device: 'devB', credits: 3, ts: 1000, rev: 9000 });
    for (const sources of [[[localOld], [remoteNew]], [[remoteNew], [localOld]]]) {
      const m = mergeUsageRows(sources);
      assert.equal(m.length, 1);
      assert.equal(m[0].credits, 3);
      assert.equal(m[0].ts, 1000);
    }
    /* 预算用的本月合计也是新数 */
    const used = mergeUsageRows([[localOld], [remoteNew]]).reduce((s, r) => s + (r.credits ?? 0), 0);
    assert.deepEqual(checkBudget({ kiroCredits: 3.5 }, null, '2026-12', { kiroCredits: used, claudeUsd: 0 }).alerts.map((a) => a.level), [80]);
  });

  test('补记那一行的时间就是新版本：transcript 读出来带 rev，上传 / 下载后也还在', () => {
    const orig = usageFromLine(line({ id: 'a1', role: 'assistant', content: '', ts: 1000, turnUsage: { engine: 'kiro', credits: 1 }, ranOn: 'devB' }))!;
    const patch = usageFromLine(line({ id: 'usage_a1_9000', role: 'assistant', content: '', ts: 9000, usageForMessageId: 'a1', turnUsage: { engine: 'kiro', credits: 3 }, ranOn: 'devB' }))!;
    assert.equal(orig.rev, 1000);
    assert.equal(patch.rev, 9000);
    const ts = new Date(2026, 11, 3).getTime();
    const text = buildMonthFile({ device: 'devB', host: 'h', month: '2026-12', rows: [row({ device: 'devB', msgId: 'a1', ts, credits: 3, rev: ts + 5000 })], meta: {}, updatedAt: 1 });
    assert.equal(parseMonthFile(text)!.rows[0].rev, ts + 5000);
    /* 老格式（没有 rev 那一列）：按 ts 算 */
    const oldText = text.replace(`,${ts + 5000}]`, ']');
    assert.equal(parseMonthFile(oldText)!.rows[0].rev, ts);
  });

  test('不同会话里同名的 msg_id 不算重复', () => {
    assert.equal(mergeUsageRows([[row({ session: 's1' })], [row({ session: 's2' })]]).length, 2);
  });
});

describe('按天 / 周 / 月的边界（本地时区）', () => {
  let tz: string | undefined;
  beforeEach(() => { tz = process.env.TZ; });
  afterEach(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });

  test('上海：UTC 16:00 已经是第二天；周从周一 0 点开始；月从 1 号 0 点开始', () => {
    process.env.TZ = 'Asia/Shanghai';
    const t = Date.UTC(2026, 11, 13, 16, 0);   // 本地 2026-12-14 周一 00:00
    assert.equal(dayKey(t), '2026-12-14');
    assert.equal(dayKey(t - 1), '2026-12-13');
    const wk = rangeFor('week', Date.UTC(2026, 11, 17, 4));   // 本地 12-17 周四
    assert.equal(wk.from, t);
    assert.equal(wk.to, t + 7 * 86_400_000);
    const sunday = rangeFor('week', t - 1);   // 本地 12-13 周日 23:59:59 还在上一周
    assert.equal(sunday.to, t);
    const mo = rangeFor('month', Date.UTC(2026, 11, 31, 15, 59));   // 本地 12-31 23:59
    assert.equal(mo.from, Date.UTC(2026, 10, 30, 16));
    assert.equal(mo.to, Date.UTC(2026, 11, 31, 16));
    assert.equal(monthKey(Date.UTC(2026, 11, 31, 16)), '2027-01');
    const today = rangeFor('today', Date.UTC(2026, 11, 17, 4));
    assert.equal(today.from, Date.UTC(2026, 11, 16, 16));
    assert.equal(today.to - today.from, 86_400_000);
  });

  test('洛杉矶：夏令时那天 23 小时也是一天；自定义范围含两头；趋势图每天一格', () => {
    process.env.TZ = 'America/Los_Angeles';
    const r = customRange('2026-03-08', '2026-03-08')!;   // 夏令时开始
    assert.equal(r.to - r.from, 23 * 3_600_000);
    assert.deepEqual(daysIn(r.from, r.to), ['2026-03-08']);
    const w = customRange('2026-03-01', '2026-03-10')!;
    assert.equal(daysIn(w.from, w.to).length, 10);
    assert.equal(customRange('2026-03-10', '2026-03-01'), null);
    assert.equal(customRange('bad', '2026-03-01'), null);
    /* 本地 3 月 31 日 23:30 的那一轮算在 3 月，不跑到 4 月 */
    const late = new Date(2026, 2, 31, 23, 30).getTime();
    const mar = rangeFor('month', late);
    assert.equal(filterRows([row({ ts: late })], mar).length, 1);
    assert.equal(monthKey(late), '2026-03');
    const rep = buildReport([row({ ts: late, credits: 1 })], w.from < late ? { from: mar.from, to: mar.to } : mar);
    assert.equal(rep.daily.find((d) => d.day === '2026-03-31')!.credits, 1);
    assert.equal(rep.daily.length, 31);
  });

  test('电脑筛选', () => {
    const rows = [row({ device: 'devA', msgId: '1' }), row({ device: 'devB', msgId: '2' }), row({ device: 'devC', msgId: '3' })];
    assert.equal(filterRows(rows, { from: 0, to: Date.UTC(2030, 0, 1), devices: ['devB', 'devC'] }).length, 2);
    assert.equal(filterRows(rows, { from: 0, to: Date.UTC(2030, 0, 1), devices: [] }).length, 3);
  });
});

describe('本机用量表（index.db 的 usage，和全文索引一起增量维护）', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-usage-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('追加读新增行；压缩补记覆盖成最新的数；回滚截掉的那几轮照样算（钱已经花了）', () => {
    const db = path.join(dir, 'index.db');
    const t = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(t, [
      line({ id: 'u1', role: 'user', content: '问题', ts: 1000 }),
      line({ id: 'a1', role: 'assistant', content: '回答', ts: 2000, turnUsage: { engine: 'kiro', credits: 1.25, model: 'opus' }, ranOn: 'devA' }),
      line({ id: 'a0', role: 'assistant', content: '没有 turnUsage 的老消息', ts: 1500 }),
    ].join('\n') + '\n');
    const idx = SearchIndex.open(db);
    try {
      idx.syncSession('s1', t);
      assert.deepEqual(readUsageRows(idx.db).map((r) => [r.msgId, r.credits, r.device]), [['a1', 1.25, 'devA']]);
      fs.appendFileSync(t, line({ id: 'usage_a1_9', role: 'assistant', content: '', ts: 9000, usageForMessageId: 'a1', turnUsage: { engine: 'kiro', credits: 2 } }) + '\n'
        + line({ id: 'a2', role: 'assistant', content: '第二轮', ts: 3000, turnUsage: { engine: 'kiro', credits: 0.5 } }) + '\n');
      assert.equal(idx.syncSession('s1', t).kind, 'appended');
      const rows = readUsageRows(idx.db);
      assert.deepEqual(rows.map((r) => [r.msgId, r.credits, r.ts, r.device]), [['a1', 2, 2000, 'devA'], ['a2', 0.5, 3000, '']]);
      assert.deepEqual(rows.map((r) => r.rev), [9000, 3000]);   // 补记那一行的时间 = 这份数的版本
      /* 回滚：a2 被截掉 → 整条重建，用量行留着 */
      fs.writeFileSync(t, line({ id: 'u1', role: 'user', content: '问题', ts: 1000 }) + '\n');
      assert.equal(idx.syncSession('s1', t).kind, 'rebuilt');
      assert.equal(readUsageRows(idx.db).length, 2);
      idx.remove('s1');
      assert.equal(readUsageRows(idx.db).length, 2);
      assert.equal(readUsageRows(idx.db, { from: 2500, to: 3001 }).length, 1);
    } finally { idx.close(); }
  });

  test('没有 usage 表（旧版本的库）：读出来是空的，不抛', () => {
    /* index.db 落盘加密之后主进程不再自己开这个文件（encryptedDb.ts）：readUsageRows 只查一个已经打开的库 */
    const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(':memory:');
    try { assert.deepEqual(readUsageRows(db), []); } finally { db.close(); }
  });
});

describe('上传到 S3', () => {
  const base: S3Creds = { accessKeyId: 'AKIA', secretAccessKey: 's', region: 'us-east-1', bucket: 'b' };
  let s3: FakeS3;
  beforeEach(async () => { s3 = await new FakeS3().start(); });
  afterEach(() => { s3.stop(); mock.restoreAll(); setEncryptionRequired(false); });

  const SECRET = '这是消息正文 sk-SECRET-should-never-upload';
  const mkRows = (): UsageRow[] => {
    const rows: UsageRow[] = [];
    for (const l of [
      line({ id: 'a1', role: 'assistant', content: SECRET, ts: new Date(2026, 11, 10, 9).getTime(), turnUsage: { engine: 'kiro', credits: 3.68, contextPercent: 30.8, model: 'claude-opus-5.5' } }),
      line({ id: 'a2', role: 'assistant', content: SECRET, ts: new Date(2026, 11, 11, 9).getTime(), turnUsage: { engine: 'claude', cost: 0.12, contextUsed: 5000 } }),
      line({ id: 'a3', role: 'assistant', content: SECRET, ts: new Date(2026, 10, 30, 9).getTime(), turnUsage: { engine: 'codex', contextDelta: 800, contextPercent: 9 } }),
    ]) rows.push({ session: 'sess1', ...usageFromLine(l)! });
    return resolveDevice(rows, 'devA');
  };
  const meta = { sess1: { title: '周报', project: 'P1' } };

  test('对象只含数字和 id（会话 id / 标题 / 项目），不含正文；按月一个；没变的月不再传', async () => {
    const rows = mkRows();
    const r = await uploadOwnUsage({ creds: base, prefix: 'p', device: 'devA', host: 'laptop', rows, meta, state: null, now: 1 });
    assert.deepEqual(r.uploaded.sort(), ['2026-11', '2026-12']);
    assert.deepEqual(s3.keys().sort(), ['p/v1/usage/devA/2026-11.jsonl.zst', 'p/v1/usage/devA/2026-12.jsonl.zst']);
    const text = zlib.zstdDecompressSync(s3.objs.get('p/v1/usage/devA/2026-12.jsonl.zst')!.body).toString('utf-8');
    assert.ok(!text.includes('SECRET') && !text.includes('消息正文'));
    /* 每个字段要么是数字 / null，要么是 id、标题、项目、引擎、模型、日期这些 */
    const allowedStrings = new Set(['kirolex-usage', 'devA', 'laptop', '2026-12', 'session', 'sess1', '周报', 'P1', 'day', '2026-12-10', '2026-12-11', 'a1', 'a2', 'kiro', 'claude', 'claude-opus-5.5', '']);
    const walk = (v: unknown): void => {
      if (typeof v === 'string') assert.ok(allowedStrings.has(v), `unexpected string in upload: ${v}`);
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
      else assert.ok(v === null || typeof v === 'number' || typeof v === 'boolean');
    };
    for (const l of text.trim().split('\n')) walk(JSON.parse(l));
    const back = parseMonthFile(text)!;
    assert.deepEqual(back.rows.map((x) => [x.msgId, x.credits, x.usd]), [['a1', 3.68, null], ['a2', null, 0.12]]);
    const again = await uploadOwnUsage({ creds: base, prefix: 'p', device: 'devA', host: 'laptop', rows, meta, state: r.state, now: 2 });
    assert.deepEqual(again.uploaded, []);
    assert.equal(s3.log.filter((l) => l.startsWith('PUT')).length, 2);
    /* 退出前要不要等上传：只比本机摘要 —— 传过之后没有待传的；新来一轮就有 */
    assert.deepEqual(pendingMonths(rows, 'devA', meta, null), ['2026-11', '2026-12']);
    assert.deepEqual(pendingMonths(rows, 'devA', meta, r.state), []);
    const more = [...rows, { ...rows[0], msgId: 'a9', credits: 1 }];
    assert.deepEqual(pendingMonths(more, 'devA', meta, r.state), ['2026-12']);
  });

  test('上传合并按版本：云端已是补记后的新数、本机重扫出来的是旧数 → 云端保持新数；本机更新的才覆盖', async () => {
    const ts = new Date(2026, 11, 3, 10).getTime();
    const key = usageKey('', 'devA', '2026-12');
    const cloudCredits = () => parseMonthFile(zlib.zstdDecompressSync(s3.objs.get(key)!.body).toString('utf-8'))!.rows.map((r) => [r.msgId, r.credits, r.rev]);
    await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows: [row({ msgId: 'a1', ts, credits: 3, rev: ts + 9000 })], meta: {}, state: null, now: 1 });
    assert.deepEqual(cloudCredits(), [['a1', 3, ts + 9000]]);
    /* 本机索引重建 / 记录较旧：同一轮读出来是补记之前的 1（state 也丢了，照样会去传） */
    const r = await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows: [row({ msgId: 'a1', ts, credits: 1, rev: ts }), row({ msgId: 'a2', ts, credits: 2, rev: ts })], meta: {}, state: null, now: 2 });
    assert.deepEqual(r.failed, []);
    assert.deepEqual(cloudCredits(), [['a1', 3, ts + 9000], ['a2', 2, ts]]);
    /* 本机这一轮后来又补记了（版本更新）：用本机的 */
    await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows: [row({ msgId: 'a1', ts, credits: 5, rev: ts + 20000 })], meta: {}, state: null, now: 3 });
    assert.deepEqual(cloudCredits(), [['a1', 5, ts + 20000], ['a2', 2, ts]]);
  });

  test('同步之后原电脑自己的统计和预算也用云端保留的新数，并补回本机已经读不到的轮', async () => {
    const ts = new Date(2026, 11, 3, 10).getTime();
    const now = new Date(2026, 11, 17, 12).getTime();
    /* 以前传上去的：a1 补记后是 3（rev 新），a2 是索引重建后本机已经读不到的那一轮 */
    await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows: [row({ msgId: 'a1', ts, credits: 3, rev: ts + 9000 }), row({ msgId: 'a2', ts, credits: 2, rev: ts })], meta: {}, state: null, now: 1 });
    /* 现在本机 index.db 里只有 a1 的旧数 1 */
    const local = [row({ msgId: 'a1', ts, credits: 1, rev: ts })];
    const up = await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows: local, meta: {}, state: null, now: 2 });
    assert.deepEqual(up.failed, []);
    /* 和 index.ts 的 usageSyncNow 一样：上传之后把云端（含本机自己那份）拉回来 */
    const got = await fetchOthersUsage({ creds: base, prefix: '', self: 'devA', cache: null, includeSelf: true });
    const range = rangeFor('month', now);
    const merged = filterRows(mergeUsageRows([local, remoteRows(got.cache).rows]), range);
    assert.deepEqual(merged.map((r) => [r.msgId, r.credits]), [['a1', 3], ['a2', 2]]);
    assert.equal(buildReport(merged, range).totals.credits, 5);
    /* 预算：按 5 算（只用本机的 1 会漏掉这次提醒） */
    const used = merged.reduce((s, r) => s + (r.credits ?? 0), 0);
    assert.deepEqual(checkBudget({ kiroCredits: 6 }, null, '2026-12', { kiroCredits: used, claudeUsd: 0 }).alerts.map((a) => a.level), [80]);
    /* 不要自己那份时照旧跳过 */
    assert.equal((await fetchOthersUsage({ creds: base, prefix: '', self: 'devA', cache: null })).downloaded, 0);
  });

  test('只传本机跑的那些轮；别的电脑跑的（ranOn）不传', async () => {
    const rows = [row({ device: 'devA', msgId: 'mine', ts: new Date(2026, 11, 5).getTime(), credits: 1 }), row({ device: 'devB', msgId: 'theirs', ts: new Date(2026, 11, 5).getTime(), credits: 9 })];
    await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows, meta: {}, state: null, now: 1 });
    const text = zlib.zstdDecompressSync(s3.objs.get('v1/usage/devA/2026-12.jsonl.zst')!.body).toString('utf-8');
    assert.deepEqual(parseMonthFile(text)!.rows.map((r) => r.msgId), ['mine']);
  });

  test('条件写入：被抢先写了就重新读、合并再写，不覆盖掉桶里那份已有的轮', async () => {
    const key = usageKey('', 'devA', '2026-12');
    const early = buildMonthFile({ device: 'devA', host: 'h', month: '2026-12', rows: [row({ msgId: 'old', ts: new Date(2026, 11, 2).getTime(), credits: 5 })], meta: {}, updatedAt: 1 });
    let raced = false;
    s3.beforeHandle = (method, k) => {
      if (method === 'PUT' && !raced && k === key) {
        raced = true;
        s3.objs.set(key, { body: zlib.zstdCompressSync(Buffer.from(early)), etag: '"raced"', meta: {}, type: 'application/zstd', at: Date.now() });
      }
    };
    const rows = [row({ msgId: 'new', ts: new Date(2026, 11, 3).getTime(), credits: 1 })];
    const r = await uploadOwnUsage({ creds: base, prefix: '', device: 'devA', host: 'h', rows, meta: {}, state: null, now: 2 });
    assert.deepEqual(r.uploaded, ['2026-12']);
    const text = zlib.zstdDecompressSync(s3.objs.get(key)!.body).toString('utf-8');
    assert.deepEqual(parseMonthFile(text)!.rows.map((x) => x.msgId).sort(), ['new', 'old']);
  });

  test('开了客户端加密：桶里是 v2/ 下的密文名 + KLXE 密文内容；另一台用同一把钥匙读回来合并', async () => {
    const K = deriveKeys(newMasterKey());
    const C: S3Creds = { ...base, crypt: { keys: K, logicalRoot: 'p/v1/', physicalRoot: 'p/v2/' } };
    await uploadOwnUsage({ creds: C, prefix: 'p', device: 'devA', host: 'laptop', rows: mkRows(), meta, state: null, now: 1 });
    const keys = s3.keys();
    assert.equal(keys.length, 2);
    for (const k of keys) {
      assert.ok(k.startsWith('p/v2/') && !k.includes('usage') && !k.includes('devA'));
      const o = s3.objs.get(k)!;
      assert.equal(o.body.subarray(0, 4).toString(), 'KLXE');
      assert.ok(!o.body.toString('latin1').includes('sess1') && !o.body.toString('utf-8').includes('周报'));
      const logical = decryptPath(K, k.slice('p/v2/'.length));
      assert.ok(/^usage\/devA\/2026-1[12]\.jsonl\.zst$/.test(logical));
      const plain = zlib.zstdDecompressSync(decryptObject(K, logical, o.body)).toString('utf-8');
      assert.ok(plain.startsWith('{"kind":"kirolex-usage"'));
    }
    /* 另一台（devB）：拉回来、和自己的合并 */
    const got = await fetchOthersUsage({ creds: C, prefix: 'p', self: 'devB', cache: null });
    assert.equal(got.downloaded, 2);
    const remote = remoteRows(got.cache);
    assert.equal(remote.hosts.devA, 'laptop');
    assert.equal(remote.meta.sess1.title, '周报');
    const merged = mergeUsageRows([[row({ device: 'devB', session: 'x', msgId: 'b1', credits: 1 })], remote.rows]);
    assert.equal(merged.length, 4);
    /* ETag 没变：不再下载 */
    const again = await fetchOthersUsage({ creds: C, prefix: 'p', self: 'devB', cache: got.cache });
    assert.equal(again.downloaded, 0);
    assert.equal(Object.keys(again.cache.entries).length, 2);
    /* 自己那台的不下载 */
    assert.equal((await fetchOthersUsage({ creds: C, prefix: 'p', self: 'devA', cache: null })).downloaded, 0);
  });

  test('别的东西放在 usage/ 下不当成用量；坏文件跳过', async () => {
    await putObjectIf(base, 'v1/usage/devC/2026-12.jsonl.zst', Buffer.from('not zstd'), 'application/zstd', { ifNoneMatch: '*' });
    await putObjectIf(base, 'v1/usage/readme.txt', Buffer.from('x'), 'text/plain', { ifNoneMatch: '*' });
    const got = await fetchOthersUsage({ creds: base, prefix: '', self: 'devA', cache: null });
    assert.equal(Object.keys(got.cache.entries).length, 0);
    assert.deepEqual(got.failed, ['v1/usage/devC/2026-12.jsonl.zst']);
    assert.equal(parseUsageKey('', 'v1/usage/readme.txt'), null);
    assert.throws(() => usageKey('', '../x', '2026-12'));
  });
});

describe('月预算', () => {
  test('默认不设：没有 usageBudget → 用多少都不提醒', () => {
    const b = normalizeBudget(undefined);
    assert.deepEqual(b, {});
    assert.equal(budgetSet(b), false);
    const r = checkBudget(b, null, '2026-12', { kiroCredits: 1e9, claudeUsd: 1e9 });
    assert.deepEqual(r.alerts, []);
    assert.deepEqual(normalizeBudget({ kiroCredits: 0, claudeUsd: -1 }), {});
    assert.deepEqual(normalizeBudget({ kiroCredits: '100', claudeUsd: 'abc' }), { kiroCredits: 100 });
  });

  test('80% 和 100% 各只提醒一次；kiro / Claude 分开', () => {
    const b = { kiroCredits: 100, claudeUsd: 20 };
    let st = checkBudget(b, null, '2026-12', { kiroCredits: 79, claudeUsd: 1 });
    assert.deepEqual(st.alerts, []);
    st = checkBudget(b, st.state, '2026-12', { kiroCredits: 80, claudeUsd: 1 });
    assert.deepEqual(st.alerts.map((a) => [a.kind, a.level]), [['kiro', 80]]);
    st = checkBudget(b, st.state, '2026-12', { kiroCredits: 95, claudeUsd: 1 });
    assert.deepEqual(st.alerts, []);
    st = checkBudget(b, st.state, '2026-12', { kiroCredits: 100, claudeUsd: 1 });
    assert.deepEqual(st.alerts.map((a) => [a.kind, a.level]), [['kiro', 100]]);
    st = checkBudget(b, st.state, '2026-12', { kiroCredits: 300, claudeUsd: 1 });
    assert.deepEqual(st.alerts, []);
    /* 一下跳过两档：只提醒 100%，之后 80% 也不再补 */
    st = checkBudget(b, st.state, '2026-12', { kiroCredits: 300, claudeUsd: 25 });
    assert.deepEqual(st.alerts.map((a) => [a.kind, a.level, a.used, a.limit]), [['claude', 100, 25, 20]]);
    st = checkBudget(b, st.state, '2026-12', { kiroCredits: 300, claudeUsd: 25 });
    assert.deepEqual(st.alerts, []);
  });

  test('换月重新算；改了额度这一项重新开始；关掉预算就不再提醒', () => {
    const b = { kiroCredits: 100 };
    let st = checkBudget(b, null, '2026-12', { kiroCredits: 85, claudeUsd: 0 });
    assert.equal(st.alerts.length, 1);
    st = checkBudget(b, st.state, '2027-01', { kiroCredits: 85, claudeUsd: 0 });
    assert.deepEqual(st.alerts.map((a) => a.level), [80]);
    st = checkBudget({ kiroCredits: 200 }, st.state, '2027-01', { kiroCredits: 85, claudeUsd: 0 });
    assert.deepEqual(st.alerts, []);
    st = checkBudget({ kiroCredits: 200 }, st.state, '2027-01', { kiroCredits: 170, claudeUsd: 0 });
    assert.deepEqual(st.alerts.map((a) => a.level), [80]);
    st = checkBudget({}, st.state, '2027-01', { kiroCredits: 1000, claudeUsd: 0 });
    assert.deepEqual(st.alerts, []);
  });
});

describe('CSV', () => {
  test('每轮一行，带标题 / 电脑名；公式开头的单元格加前缀', () => {
    const csv = usageCsv([row({ credits: 3.68, session: 's1' })], { s1: { title: '=HYPERLINK("x")', project: 'P,1' } }, (id) => `name-${id}`);
    assert.equal(csv.charCodeAt(0), 0xfeff);
    const lines = csv.slice(1).trim().split(/\r?\n/);
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith('time,day,device,engine'));
    assert.ok(lines[1].includes('name-devA'));
    assert.ok(lines[1].includes('"P,1"'));
    assert.ok(lines[1].includes(`"'=HYPERLINK(""x"")"`));
    assert.ok(lines[1].includes(',3.68,'));
  });
});
