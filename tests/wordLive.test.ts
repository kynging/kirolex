import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { WORD_LIVE_RE, wordLivePrompt, wordLiveOutcome, newWordLiveTag } from '../src/renderer/reviewBlocks.ts';

/**
 * Word 预览「实时改」（2026-12-24：「word 做成实时更改，不再弄什么提交按钮」）——
 * 每一条意见确认就单独交给打开这份文件的会话（排进这份文件的串行队列），不再攒着等「提交」。
 * PPT / PDF / 文本 / Markdown 的积累模式不动。
 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const RV = read('src/renderer/components/ReviewPane.tsx');

describe('哪些文件实时改', () => {
  test('只有 Word 类：docx / doc / odt / rtf；PPT、PDF、文本不算', () => {
    for (const p of ['a.docx', 'B.DOC', 'c.odt', 'd.rtf']) assert.ok(WORD_LIVE_RE.test(p), p);
    for (const p of ['a.pptx', 'a.ppt', 'a.pdf', 'a.md', 'a.txt', 'a.odp']) assert.ok(!WORD_LIVE_RE.test(p), p);
  });
});

describe('一条一条交给会话的那句话', () => {
  test('写清文件、这一处、只改这一处、原文件上改不另存，并要求回一个带编号的结果记号', () => {
    const tag = 'kx1abc';
    const p = wordLivePrompt({ path: 'C:/d/规章.docx', line: '· 第 2 页，原文「付款期限」：改成结算周期', tag });
    assert.ok(p.includes('「C:/d/规章.docx」'));
    assert.ok(p.includes('· 第 2 页，原文「付款期限」：改成结算周期'));
    assert.match(p, /只改这一处/);
    assert.match(p, /原文件上改/);
    assert.match(p, /不要另存/);
    assert.match(p, /版本号/);
    assert.ok(p.includes(`已改好 #${tag}`));
    assert.ok(p.includes(`没改成 #${tag}`));
  });
  test('编号每次不一样', () => {
    assert.notEqual(newWordLiveTag(), newWordLiveTag());
    assert.match(newWordLiveTag(), /^kx[0-9a-z]+$/);
  });
});

describe('这一条改成没有（这一轮结束后判）', () => {
  const tag = 'kx9';
  test('回复里写了「没改成 #编号：原因」→ 没改成，带原因（文件动没动都算没改成）', () => {
    assert.deepEqual(wordLiveOutcome({ changed: false, reply: '我看了一下。\n没改成 #kx9：文件被别的程序占用', tag }), { ok: false, code: 'cannot', reason: '文件被别的程序占用' });
    assert.deepEqual(wordLiveOutcome({ changed: true, reply: '没改成 #kx9: locked', tag }), { ok: false, code: 'cannot', reason: 'locked' });
  });
  test('这一轮里文件确实变了 → 已改好', () => {
    assert.deepEqual(wordLiveOutcome({ changed: true, reply: '已改好 #kx9', tag }), { ok: true });
    assert.deepEqual(wordLiveOutcome({ changed: true, reply: '改完了', tag }), { ok: true });
  });
  test('说改好了、文件却没变 → 没改成（可能改到了别的文件）；什么都没说、文件也没变 → 没改成', () => {
    assert.deepEqual(wordLiveOutcome({ changed: false, reply: '已改好 #kx9', tag }), { ok: false, code: 'claimed' });
    assert.deepEqual(wordLiveOutcome({ changed: false, reply: '好的', tag }), { ok: false, code: 'unchanged' });
  });
  test('别的编号的记号不算这一条的', () => {
    assert.deepEqual(wordLiveOutcome({ changed: true, reply: '没改成 #kx8：别的', tag }), { ok: true });
  });
});

describe('接线：Word 类确认一条就排一条，不攒着等 submitAll', () => {
  test('ReviewPane 认 Word 实时改；只在有主人会话、能交给会话时开', () => {
    assert.ok(RV.includes('const wordLive = isDeck && on && !!onSubmit && WORD_LIVE_RE.test(path);'));
  });
  test('选字后的 ✕ 当场就排；💬 / ＋ 在框里按 Enter / 发送就排（queueWordLive），不调 submitAll', () => {
    const start = RV.slice(RV.indexOf('const startQuote = (kind: QuoteKind) => {'), RV.indexOf('const quoteRows = '));
    assert.match(start, /if \(kind === 'drop'\) \{ if \(wordLive\) sendQuote\(key, \{ kind, anchor \}\); else bumpMark\(key\); return; \}/);
    const send = RV.slice(RV.indexOf('const sendQuote = '), RV.indexOf('const startQuote = '));
    assert.ok(send.includes('queueWordLive('));
    assert.ok(!send.includes('submitAll'));
    const box = RV.slice(RV.indexOf('const liveBox = '), RV.indexOf('\n  };\n', RV.indexOf('const liveBox = ')));
    assert.match(box, /e\.key === 'Enter' && !e\.shiftKey && !e\.nativeEvent\.isComposing/);
    assert.ok(box.includes("t('Send')"));
    assert.ok(box.includes("t('Cancel')"));
    assert.ok(!box.includes('submitAll'));
  });
  test('按页的 💬 / ＋ / ✕ 同样一条一条排', () => {
    const row = RV.slice(RV.indexOf('const pageToolRow = '), RV.indexOf('const noteToolRow'));
    assert.ok(row.includes('wordLive ? liveBox(String(page)'));
    assert.ok(row.includes('wordLive ? liveBox(`+${page}`'));
    const drop = RV.slice(RV.indexOf('const dropPageBtn = '), RV.indexOf('const pageToolRow = '));
    assert.ok(drop.includes('if (wordLive) { sendPageDrop(page); return; }'));
  });
  test('每一条走这份文件的串行队列（enqueue → serialize），等这一轮结束、看文件变没变再判', () => {
    const q = RV.slice(RV.indexOf('const queueWordLive = '), RV.indexOf('\n  };\n', RV.indexOf('const queueWordLive = ')));
    assert.ok(q.includes('enqueue('));
    assert.ok(q.includes('const res = await runWordLiveJob(io, tag);'));
    /* 会话正在跑一轮时先等它跑完再发（发进正在跑的那一轮会变成插话）—— 等、判都在 runWordLiveJob 里（下面那组用假会话跑） */
    assert.ok(q.includes("busyNow: async () => { try { return (await window.kiroApi.getBusyMap?.())?.[sid] ?? null; } catch { return null; } },"));
  });
  test('每一条实际发送前写前备份（同原来交给会话那条路的 reviewBackupFile）；备份没成就不发、意见留着、写原因', () => {
    const q = RV.slice(RV.indexOf('const queueWordLive = '), RV.indexOf('\n  };\n', RV.indexOf('const queueWordLive = ')));
    assert.ok(q.includes('backup: () => window.kiroApi.reviewBackupFile?.(sid, path),'));
    assert.ok(q.includes("res.code === 'backup' ? t('Not sent: backing up the file first failed ({why}). Your comment is still here.'"));
    assert.ok(q.includes('putBack();'));
  });
  test('对着原文的那条轮到它时才按最新那一版重新找原文（前一条可能刚把它改掉）；页文字要比文件最后一次变化新', () => {
    const send = RV.slice(RV.indexOf('const sendQuote = '), RV.indexOf('const startQuote = '));
    assert.ok(send.includes('async (tag, cancelled) => quoteSendPlan(await freshTexts(cancelled), m, text, path, tag)'));
    const fresh = RV.slice(RV.indexOf('const freshTexts = '), RV.indexOf('const pagePlan = '));
    assert.ok(fresh.includes('livePane().textsSince(fileChangedAt.get(normPath(path)) || 0)'));
    assert.ok(RV.includes('textsSince: (since) => (textsAtRef.current > since ? pageTextsRef.current : null),'));
    const q = RV.slice(RV.indexOf('const queueWordLive = '), RV.indexOf('\n  };\n', RV.indexOf('const queueWordLive = ')));
    assert.ok(q.includes("res.code === 'gone' ? t('Not sent: the original text is no longer in the latest version of the document"));
  });
  test('Word 实时改时没有「提交（全部标记）」、没有「已标记 N 处」；PPT 照旧有', () => {
    assert.ok(RV.includes('{!wordLive && <span className="rv-review-count">'));
    assert.match(RV, /const submitHerePage = \(page: number, note: boolean\) =>\n\s*!wordLive && /);
    const whole = RV.slice(RV.indexOf('const wholeBox = ('), RV.indexOf('const latestMark = '));
    assert.match(whole, /\{wordLive \? \(\n\s*<button[\s\S]*?onClick=\{\(\) => sendWhole\(\)\}\n\s*>\{t\('Send'\)\}<\/button>\n\s*\) : \(/);
  });
  test('PPT 仍是积累模式：deck 那批照旧在 submitAll 里拼成一条发', () => {
    const sub = RV.slice(RV.indexOf('const submitAll'), RV.indexOf('/** 排着的改动锁住的行'));
    assert.ok(sub.includes('if (live) queueSlide(page, t);'));
    assert.ok(sub.includes('handOff.push('));
  });
  test('结果在原位：排队 / 正在改 / 已改好 / 没改成（原因 + 重试）', () => {
    for (const k of ["t('{where}{what}: queued ({n} ahead)'", "t('{where}{what}: the session is changing it…'", "t('✓ Changed: {what}'", "t('Retry')"]) {
      assert.ok(RV.includes(k), k);
    }
  });
  test('原文已变的那条不能发', () => {
    const send = RV.slice(RV.indexOf('const sendQuote = '), RV.indexOf('const startQuote = '));
    assert.match(send, /const hit = pageTexts \? locateQuote\(pageTexts, m\.anchor\) : undefined;\n\s*if \(hit === null\) \{/);
  });
  test('在跑的那条照标记落盘（reload 回来放回去）：对着原文的那几条按合并后的草稿存', () => {
    assert.ok(RV.includes('const quotesSaved = quotesToSave(quotesRef.current, drafts);'));
  });
});

describe('一条一条跑（runWordLiveJob）：发之前备份、按最新文档重新找原文', async () => {
  const { runWordLiveJob, quoteSendPlan } = await import('../src/renderer/reviewBlocks.ts');
  const { anchorFromRange } = await import('../src/renderer/pdfQuote.ts');

  /** 假会话：收到一条就跑一轮（busy=turn → 按 `edit` 改页文字、报文件变了、回复「已改好」→ 空闲） */
  function fakeSession(pages: string[], edit: (pages: string[], prompt: string) => string[]) {
    const busy = new Set<(r: string | null) => void>();
    const finals = new Set<(t: string) => void>();
    const files = new Set<() => void>();
    let reason: string | null = null;
    const sent: string[] = [];
    const state = { pages };
    const io = (o: { prepare: () => any; backupOk?: boolean }) => ({
      busyNow: async () => reason,
      onBusy: (cb: (r: string | null) => void) => { busy.add(cb); return () => { busy.delete(cb); }; },
      onFinal: (cb: (t: string) => void) => { finals.add(cb); return () => { finals.delete(cb); }; },
      onFileChanged: (cb: () => void) => { files.add(cb); return () => { files.delete(cb); }; },
      prepare: o.prepare,
      backup: async () => (o.backupOk === false ? { ok: false, error: '磁盘满了' } : { ok: true }),
      send: (prompt: string) => {
        sent.push(prompt);
        const tag = /#(kx[0-9a-z]+)/.exec(prompt)![1];
        reason = 'turn';
        for (const cb of [...busy]) cb('turn');
        setTimeout(() => {
          state.pages = edit(state.pages, prompt);
          for (const cb of [...files]) cb();
          for (const cb of [...finals]) cb(`已改好 #${tag}`);
          reason = null;
          for (const cb of [...busy]) cb(null);
        }, 5);
      },
      cancelled: () => false,
      settleMs: 1, pollMs: 2, timeoutMs: 2000,
    });
    return { io, sent, state };
  }

  test('同一句先后两条：第一条把原文改掉了，第二条轮到它时按最新文档找不到 → 原文已变，不发', async () => {
    const page = '第一条 为提高客户满意度，规范客户服务流程，明确各部门职责。';
    const s0 = page.indexOf('规范客户服务流程');
    const anchor = anchorFromRange(page, s0, s0 + 8, 1)!;
    const fake = fakeSession([page], (pages) => pages.map((p) => p.replace('规范客户服务流程', '统一服务标准')));
    const mark1 = { kind: 'revise' as const, anchor };
    const mark2 = { kind: 'drop' as const, anchor };
    /* 和 ReviewPane 一样：这份文件的队列一条跑完才跑下一条；准备的时候看「此刻」的页文字 */
    const r1 = await runWordLiveJob(fake.io({ prepare: async () => quoteSendPlan(fake.state.pages, mark1, '改成统一服务标准', 'C:/d/a.docx', 'kx1') }), 'kx1');
    const r2 = await runWordLiveJob(fake.io({ prepare: async () => quoteSendPlan(fake.state.pages, mark2, '', 'C:/d/a.docx', 'kx2') }), 'kx2');
    assert.deepEqual(r1, { ok: true });
    assert.deepEqual(r2, { ok: false, code: 'gone' });
    assert.equal(fake.sent.length, 1, '第二条没发');
  });

  test('前一条改了别处、这句挪到下一页：照样发，按找到的那一页说', async () => {
    const page = '第一条 为提高客户满意度，规范客户服务流程，明确各部门职责。';
    const s0 = page.indexOf('明确各部门职责');
    const anchor = anchorFromRange(page, s0, s0 + 7, 1)!;
    const fake = fakeSession([page], (pages) => ['新加的一整页。', ...pages]);
    await runWordLiveJob(fake.io({ prepare: async () => ({ ok: true, prompt: '请在最前面加一页 #kx1', page: 1 }) }), 'kx1');
    let sentPage = 0;
    const io = fake.io({ prepare: async () => quoteSendPlan(fake.state.pages, { kind: 'revise', anchor }, '改', 'C:/d/a.docx', 'kx2') });
    const r = await runWordLiveJob({ ...io, onSent: (p) => { sentPage = p; } }, 'kx2');
    assert.deepEqual(r, { ok: true });
    assert.equal(sentPage, 2);
    assert.match(fake.sent[1], /第 2 页/);
  });

  test('写前备份没成：不发，带原因', async () => {
    const fake = fakeSession(['甲'], (p) => p);
    const r = await runWordLiveJob(fake.io({ prepare: async () => ({ ok: true, prompt: 'x #kx1', page: 1 }), backupOk: false }), 'kx1');
    assert.deepEqual(r, { ok: false, code: 'backup', reason: '磁盘满了' });
    assert.equal(fake.sent.length, 0);
  });

  test('页文字还没取到（刚重新转换）：不发（待核对）', async () => {
    const fake = fakeSession(['甲'], (p) => p);
    const anchor = { page: 1, quote: '甲', before: '', after: '' };
    const r = await runWordLiveJob(fake.io({ prepare: async () => quoteSendPlan(null, { kind: 'drop', anchor }, '', 'C:/d/a.docx', 'kx1') }), 'kx1');
    assert.deepEqual(r, { ok: false, code: 'pending' });
    assert.equal(fake.sent.length, 0);
  });
});

describe('等写前备份的时候取消了', async () => {
  const { runWordLiveJob } = await import('../src/renderer/reviewBlocks.ts');
  test('备份回来之后不发：结局是 cancelled（队列据此把意见放回去），监听都摘掉', async () => {
    let cancelled = false;
    const sent: string[] = [];
    const listeners = { busy: 0, final: 0, file: 0 };
    const sub = (k: keyof typeof listeners) => () => { listeners[k] += 1; return () => { listeners[k] -= 1; }; };
    let releaseBackup: (v: { ok: boolean }) => void = () => {};
    const backupStarted = new Promise<void>((started) => {
      void runWordLiveJob({
        busyNow: async () => null,
        onBusy: sub('busy') as any,
        onFinal: sub('final') as any,
        onFileChanged: sub('file') as any,
        prepare: async () => ({ ok: true, prompt: 'x #kx1', page: 1 }),
        backup: () => { started(); return new Promise((resolve) => { releaseBackup = resolve; }); },
        send: (p) => { sent.push(p); },
        cancelled: () => cancelled,
        settleMs: 1, pollMs: 2, timeoutMs: 2000,
      }, 'kx1').then((r) => { (globalThis as any).__wlResult = r; });
    });
    await backupStarted;
    cancelled = true;                 // 备份还没回来时点了取消
    releaseBackup({ ok: true });      // 备份成了
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual((globalThis as any).__wlResult, { cancelled: true });
    assert.equal(sent.length, 0, '没发');
    assert.deepEqual(listeners, { busy: 0, final: 0, file: 0 }, '监听都摘掉了');
  });
});

describe('等写前备份的时候会话跑了别的一轮', async () => {
  const { runWordLiveJob } = await import('../src/renderer/reviewBlocks.ts');
  test('那一轮的开始 / 结束不算这一条的：备份回来后才发、只认发出去之后的那一轮', async () => {
    let reason: string | null = null;
    const busy = new Set<(r: string | null) => void>();
    const finals = new Set<(t: string) => void>();
    const files = new Set<() => void>();
    const fire = (r: string | null) => { reason = r; for (const cb of [...busy]) cb(r); };
    const sent: string[] = [];
    let releaseBackup: (v: { ok: boolean }) => void = () => {};
    let backups = 0;
    let settledEarly = false;
    let result: any = null;
    const job = runWordLiveJob({
      busyNow: async () => reason,
      onBusy: (cb) => { busy.add(cb); return () => { busy.delete(cb); }; },
      onFinal: (cb) => { finals.add(cb); return () => { finals.delete(cb); }; },
      onFileChanged: (cb) => { files.add(cb); return () => { files.delete(cb); }; },
      prepare: async () => ({ ok: true, prompt: 'x #kx1', page: 1 }),
      backup: () => { backups += 1; return backups === 1 ? new Promise((resolve) => { releaseBackup = resolve; }) : Promise.resolve({ ok: true }); },
      send: (p) => {
        sent.push(p);
        /* 这一条自己的那一轮：改了文件、回「已改好」 */
        setTimeout(() => {
          fire('turn');
          setTimeout(() => { for (const cb of [...files]) cb(); for (const cb of [...finals]) cb('已改好 #kx1'); fire(null); }, 5);
        }, 5);
      },
      cancelled: () => false,
      settleMs: 1, pollMs: 2, timeoutMs: 3000,
    }, 'kx1').then((r) => { result = r; });
    await new Promise((r) => setTimeout(r, 10));
    /* 备份还没回来：别的对话跑了一轮（开始、结束） */
    fire('turn');
    await new Promise((r) => setTimeout(r, 10));
    fire(null);
    await new Promise((r) => setTimeout(r, 20));
    settledEarly = result !== null;
    assert.equal(settledEarly, false, '别人那一轮结束不算这一条的结果');
    assert.equal(sent.length, 0, '备份没回来就不发');
    releaseBackup({ ok: true });
    await job;
    assert.deepEqual(result, { ok: true });
    assert.equal(sent.length, 1, '只发一次');
  });

  test('备份回来时会话正在跑别的一轮：先不发，等它跑完再发（发进正在跑的那一轮会变成插话）', async () => {
    let reason: string | null = null;
    const busy = new Set<(r: string | null) => void>();
    const fire = (r: string | null) => { reason = r; for (const cb of [...busy]) cb(r); };
    const sentAt: Array<string | null> = [];
    let releaseBackup: (v: { ok: boolean }) => void = () => {};
    let backups = 0;
    const files = new Set<() => void>();
    const finals = new Set<(t: string) => void>();
    const job = runWordLiveJob({
      busyNow: async () => reason,
      onBusy: (cb) => { busy.add(cb); return () => { busy.delete(cb); }; },
      onFinal: (cb) => { finals.add(cb); return () => { finals.delete(cb); }; },
      onFileChanged: (cb) => { files.add(cb); return () => { files.delete(cb); }; },
      prepare: async () => ({ ok: true, prompt: 'x #kx2', page: 1 }),
      backup: () => { backups += 1; return backups === 1 ? new Promise((resolve) => { releaseBackup = resolve; }) : Promise.resolve({ ok: true }); },
      send: () => {
        sentAt.push(reason);
        setTimeout(() => { fire('turn'); setTimeout(() => { for (const cb of [...files]) cb(); fire(null); }, 5); }, 5);
      },
      cancelled: () => false,
      settleMs: 1, pollMs: 2, timeoutMs: 3000,
    }, 'kx2');
    await new Promise((r) => setTimeout(r, 10));
    fire('turn');                     // 别的对话开始了一轮
    releaseBackup({ ok: true });      // 这时备份回来了
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentAt.length, 0, '它还在跑，不发');
    fire(null);                       // 跑完了
    const r = await job;
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(sentAt, [null], '等它跑完才发，只发一次');
  });
});
