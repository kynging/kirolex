/**
 * **预览栏修订模式：一份文件最近一次是谁写的**（PURE，测试 `tests/writeSource.test.ts`）。
 *
 * 来源判定本身在 `writeOrigin.ts`（哈希 → KiroLex / 外部；对不上再看哪条会话正在跑命令 / 处理批注）；它只回答「是不是 KiroLex」，
 * 按哈希认出来的那种不带会话。这里旁听同一套判定，把**实际发起写入的会话**记下来给修订模式用（每处新改动的来源）：
 *   - 登记写入（`expect`）时记下这批哈希属于哪次调用 —— 模型写文件工具的 key 是 `<会话 id>:<工具调用 id>|…`，会话就是它；
 *   - 判定（`classify`）按哈希对上了 → 那次登记的会话；
 *   - `decideOrigin` 的结论里有会话（命令 / 批注认领）→ 用它；按哈希认出来、登记时又没有会话的（KiroLex 自己写盘）→ 问一下此刻哪条会话
 *     在跑命令 / 处理这份文件的批注；都没有就是「KiroLex，会话不明」（不拿预览所属的会话顶替）。
 * 不改判定结果，只记账。
 */
import { pathKey, type OriginVerdict } from './writeOrigin.ts';

export interface WriterInfo { origin: 'kirolex' | 'external'; session?: string; by?: string; at: number }

/** 一次登记的 key → 会话（`anon:` 开头的是 KiroLex 自己写盘，没有会话） */
export function sessionOfKey(key: string | undefined): string | undefined {
  if (!key || key.startsWith('anon:')) return undefined;
  const m = /^([A-Za-z0-9_-]{1,120}):/.exec(key);
  return m ? m[1] : undefined;
}

export class WriteSources {
  private readonly ttlMs: number;
  private expected = new Map<string, Array<{ hashes: Set<string>; session?: string; at: number }>>();
  private classified = new Map<string, { hash: string | null; session?: string }>();
  private last = new Map<string, WriterInfo>();

  constructor(opts: { ttlMs?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
  }

  noteExpect(file: string, hashes: string | string[], key: string | undefined, now: number): void {
    const k = pathKey(file);
    const list = (this.expected.get(k) || []).filter((e) => now - e.at <= this.ttlMs);
    list.push({ hashes: new Set(Array.isArray(hashes) ? hashes : [hashes]), session: sessionOfKey(key), at: now });
    this.expected.set(k, list.slice(-20));
  }

  /** 判定看到的哈希 + 结果：对上 KiroLex 的话，那次登记是哪条会话 */
  noteClassified(file: string, hash: string | null, origin: 'kirolex' | 'external'): void {
    const k = pathKey(file);
    const hit = origin === 'kirolex' && hash ? [...(this.expected.get(k) || [])].reverse().find((e) => e.hashes.has(hash)) : undefined;
    this.classified.set(k, { hash, ...(hit?.session ? { session: hit.session } : {}) });
  }

  /** 最终结论（`decideOrigin` 的结果）落地；`attribute` = 此刻哪条会话在跑命令 / 处理这份文件的批注（按哈希认出、又没有会话时问它） */
  noteVerdict(file: string, v: OriginVerdict, now: number, attribute?: () => { session: string; by: string } | null): WriterInfo {
    const k = pathKey(file);
    let info: WriterInfo;
    if (v.origin === 'external') info = { origin: 'external', at: now };
    else {
      const byHash = v.by === 'hash' ? this.classified.get(k)?.session : undefined;
      const session = v.session || byHash || attribute?.()?.session;
      info = { origin: 'kirolex', ...(session ? { session } : {}), ...(v.by ? { by: v.by } : {}), at: now };
    }
    this.last.set(k, info);
    return info;
  }

  /** 这份文件最近一次是谁写的（超过 `maxAgeMs` 不算） */
  lastFor(file: string, now: number, maxAgeMs = 120_000): WriterInfo | null {
    const w = this.last.get(pathKey(file));
    return w && now - w.at <= maxAgeMs ? w : null;
  }
}

/** 旁听一个 WriteLedger：登记 / 判定照常，顺手记账（返回同一个对象） */
export function listenLedger<L extends { expect: (file: string, hashes: string | string[], key?: string, since?: number) => void; classify: (file: string, hash: string | null) => 'kirolex' | 'external' }>(
  ledger: L, sources: WriteSources, now: () => number = Date.now,
): L {
  const expect = ledger.expect.bind(ledger);
  const classify = ledger.classify.bind(ledger);
  ledger.expect = (file, hashes, key, since) => { try { sources.noteExpect(file, hashes, key, now()); } catch { /* 记账失败不挡写盘 */ } expect(file, hashes, key, since); };
  ledger.classify = (file, hash) => { const r = classify(file, hash); try { sources.noteClassified(file, hash, r); } catch { /* 只是少一条来源 */ } return r; };
  return ledger;
}
