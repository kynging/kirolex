import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSweep, sweepTargets } from '../src/main/redactSweep.ts';
import { transcriptEntries, diffEntries } from '../src/main/sessionLog.ts';
import { REDACTED, redactString, setRedactionConfig } from '../src/main/redact.ts';

/*
 * 存量清理（设置「清理记录里的凭证」/ `POST /redact`）：
 *   · dryRun 一个字节都不改；
 *   · 执行前原文件备份到 trash/redact-<时间>/，和原文逐字节一致；
 *   · 只碰 KiroLex 自己的记录 —— 会话 files/、attachments/、memory/ 不动；
 *   · transcript 只改有凭证的行、id 和顺序不变 → 同步按增量 put 替换，不整份重传。
 */

const AK = 'AKIAIOSFODNN7EXAMPLE';
const SID = 's_1789108828319_ors3tj';
let root = '';

function setup(): Record<string, string> {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kirolex-redact-'));
  const w = (rel: string, body: string) => {
    const abs = path.join(root, ...rel.split('/'));
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
    return abs;
  };
  const lines = [
    JSON.stringify({ id: 'user_1', role: 'user', content: 'list my keys', ts: 1 }),
    JSON.stringify({ id: 'msg_1', role: 'assistant', content: 'here', ts: 2, toolCalls: [{ id: 't1', output: `AccessKeyId: ${AK}` }] }),
    JSON.stringify({ id: 'msg_2', role: 'assistant', content: 'clean 3f786850e387550fdab836ed7e6dc881de23001b', ts: 3 }),
  ];
  return {
    transcript: w(`sessions/${SID}/transcript.jsonl`, `${lines.join('\n')}\n`),
    history: w(`sessions/${SID}/history.md`, `# history\n\nkey ${AK}\n`),
    events: w(`sessions/${SID}/events.jsonl`, `${JSON.stringify({ t: 1, kind: 'x', note: 'Bearer abcdefghijklmnopqrstuvwxyz0123456789' })}\n`),
    sessionFile: w(`sessions/${SID}/files/creds.txt`, `aws_access_key_id=${AK}\n`),
    record: w(`sessions/${SID}/record.json`, JSON.stringify({ id: SID, note: AK })),
    attachment: w('attachments/a.txt', `${AK}\n`),
    memory: w('memory/global.md', `my key ${AK}\n`),
    config: w('config.json', JSON.stringify({ s3Sync: { accessKeyId: AK } })),
    log: w('logs/main-20261217-000000.log', `2026 [INFO] [s3] key=${AK}\n2026 [INFO] [x] ok\n`),
    failure: w(`failures/${SID}/2026/prompt.txt`, `password=hunter2\n`),
    paste: w('pastes/paste_1_abc.txt', `-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----\n`),
    drafts: w('draft-pastes.json', JSON.stringify({ [SID]: [{ seq: 1, path: 'x' }] }, null, 2)),
    clean: w(`sessions/${SID}/last-injection.md`, 'nothing secret here\n'),
  };
}

const snap = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([k, f]) => [k, fs.readFileSync(f)]));

afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = ''; });

describe('存量清理', () => {
  test('范围只限 KiroLex 自己的记录：files/、attachments/、memory/、record.json、config.json 不在里面', () => {
    const f = setup();
    const t = sweepTargets(root).map((a) => path.relative(root, a).split(path.sep).join('/'));
    for (const k of ['transcript', 'history', 'events', 'log', 'failure', 'paste', 'drafts', 'clean']) {
      assert.ok(t.includes(path.relative(root, f[k]).split(path.sep).join('/')), k);
    }
    for (const k of ['sessionFile', 'record', 'attachment', 'memory', 'config']) {
      assert.ok(!t.includes(path.relative(root, f[k]).split(path.sep).join('/')), k);
    }
  });

  test('dryRun：列出会改的文件和处数（遮前 / 遮后各 6 字符），一个字节都不改，不建备份', async () => {
    const f = setup();
    const before = snap(f);
    const s = await redactSweep(root, { dryRun: true });
    assert.equal(s.dryRun, true);
    assert.deepEqual(snap(f), before);
    assert.ok(!fs.existsSync(path.join(root, 'trash')));
    const rels = s.files.map((x) => x.rel).sort();
    assert.deepEqual(rels, [
      `failures/${SID}/2026/prompt.txt`, 'logs/main-20261217-000000.log', 'pastes/paste_1_abc.txt',
      `sessions/${SID}/events.jsonl`, `sessions/${SID}/history.md`, `sessions/${SID}/transcript.jsonl`,
    ]);
    assert.equal(s.totalFiles, 6);
    assert.equal(s.totalHits, 6);
    const tr = s.files.find((x) => x.rel.endsWith('transcript.jsonl'))!;
    assert.equal(tr.hits, 1);
    assert.equal(tr.samples[0].rule, 'aws-access-key-id');
    assert.ok(tr.samples[0].before.length <= 6 && tr.samples[0].after.length <= 6);
    assert.deepEqual(s.sessions, [SID]);
  });

  test('执行：备份和原文逐字节一致，记录已遮，范围外的文件不动', async () => {
    const f = setup();
    const before = snap(f);
    const s = await redactSweep(root, { dryRun: false, now: Date.UTC(2026, 11, 17, 8, 0, 0) });
    assert.equal(s.ok, true);
    assert.ok(s.backupDir && s.backupDir.startsWith(path.join(root, 'trash', 'redact-')));
    for (const file of s.files) {
      const bak = path.join(s.backupDir!, ...file.rel.split('/'));
      const orig = Object.entries(f).find(([, abs]) => path.relative(root, abs).split(path.sep).join('/') === file.rel)![0];
      assert.deepEqual(fs.readFileSync(bak), before[orig], `备份 ${file.rel}`);
      assert.ok(!fs.readFileSync(path.join(root, ...file.rel.split('/')), 'utf-8').includes(AK), `已遮 ${file.rel}`);
    }
    for (const k of ['sessionFile', 'record', 'attachment', 'memory', 'config', 'drafts', 'clean']) {
      assert.deepEqual(fs.readFileSync(f[k]), before[k], `${k} 不该被改`);
    }
    /* 日志里没凭证的那一行原样保留 */
    assert.ok(fs.readFileSync(f.log, 'utf-8').includes('2026 [INFO] [x] ok\n'));
    /* 再跑一遍：没有可遮的了 */
    const again = await redactSweep(root, { dryRun: true });
    assert.equal(again.totalHits, 0);
  });

  test('transcript 改完：行的 key 和顺序不变，同步只产生一条 put 替换（不整份重传）', async () => {
    const f = setup();
    const old = transcriptEntries(fs.readFileSync(f.transcript, 'utf-8')).entries;
    await redactSweep(root, { dryRun: false });
    const cur = transcriptEntries(fs.readFileSync(f.transcript, 'utf-8')).entries;
    assert.deepEqual(cur.map((e) => e.key), old.map((e) => e.key));
    assert.equal(cur[0].line, old[0].line);
    assert.equal(cur[2].line, old[2].line);
    const d = diffEntries(old.map((e) => ({ key: e.key, hash: e.hash, hlc: '', lineHlc: '' })) as any, cur);
    assert.equal(d.kind, 'ops');
    if (d.kind === 'ops') {
      assert.equal(d.ops.length, 1);
      assert.equal(d.ops[0].op, 'put');
      assert.equal((d.ops[0] as any).id, 'msg_1');
      assert.equal(d.replaced, 1);
    }
  });

  test('审查回归：清理沿用配置里关掉的规则（setRedactionConfig），和写入前脱敏一致；明确传入时才覆盖', async () => {
    const f = setup();
    const before = fs.readFileSync(f.failure);
    try {
      setRedactionConfig({ disabled: ['password'] });
      assert.equal(redactString('password=hunter2'), 'password=hunter2', '写入前脱敏：password 规则关着');
      const dry = await redactSweep(root, { dryRun: true });
      assert.ok(!dry.files.some((x) => x.rel.startsWith('failures/')), '预览不该列出只有 password 的文件');
      const run = await redactSweep(root, { dryRun: false });
      assert.ok(!run.files.some((x) => x.rel.startsWith('failures/')));
      assert.deepEqual(fs.readFileSync(f.failure), before, '执行也不该遮 password');
      assert.ok(!fs.readFileSync(f.log, 'utf-8').includes(AK), '其他规则照常');
      /* 明确传入 disabled 才覆盖配置 */
      const forced = await redactSweep(root, { dryRun: true, disabled: [] });
      assert.ok(forced.files.some((x) => x.rel.startsWith('failures/')));
    } finally {
      setRedactionConfig({ disabled: [] });
    }
  });

  test('审查回归：特殊字符的密码在存量清理里整段遮住（transcript、日志、粘贴）', async () => {
    setup();
    const pw = ['password="foo\\"bar"', 'password=abc(def', 'password=abc)def', 'password=密码123', 'password=foo.bar', 'password=*strongbar', 'password=$ecretbar', 'password=%pctbar'];
    const tAbs = path.join(root, 'sessions', SID, 'transcript.jsonl');
    fs.appendFileSync(tAbs, `${JSON.stringify({ id: 'msg_pw', role: 'assistant', content: pw.join('\n'), ts: 9 })}\n`);
    const lAbs = path.join(root, 'logs', 'main-20261217-000001.log');
    /* 日志里既有直接写的，也有 logger 把对象 JSON.stringify 之后的（审查第三轮） */
    fs.writeFileSync(lAbs, pw.map((p) => `2026 [INFO] [x] ${p}\n2026 [INFO] [tool] call :: ${JSON.stringify({ cmd: p })}`).join('\n') + '\n');
    const pAbs = path.join(root, 'pastes', 'paste_2_pw.txt');
    fs.writeFileSync(pAbs, pw.join('\n'));
    await redactSweep(root, { dryRun: false });
    const line = fs.readFileSync(tAbs, 'utf-8').split('\n').find((l) => l.includes('msg_pw'))!;
    const texts = [JSON.parse(line).content as string, fs.readFileSync(lAbs, 'utf-8'), fs.readFileSync(pAbs, 'utf-8')];
    texts.forEach((text, i) => {
      for (const frag of ['bar', 'def', '密码123', 'foo.bar']) assert.ok(!text.includes(frag), `还留着 ${frag}：${text}`);
      /* 日志里每条两行（直接写的 + JSON.stringify 过的） */
      assert.equal(text.match(/password=/g)?.length, i === 1 ? pw.length * 2 : pw.length);
      assert.equal(text.split(REDACTED).length - 1, i === 1 ? pw.length * 2 : pw.length);
    });
    /* JSON.stringify 过的那些行外层没被弄坏 */
    for (const l of texts[1].split('\n').filter((x) => x.includes(':: '))) JSON.parse(l.slice(l.indexOf(':: ') + 3));
  });

  test('跳过的会话（KiroLex Advanced 的）不碰', async () => {
    const f = setup();
    const before = fs.readFileSync(f.transcript);
    const s = await redactSweep(root, { dryRun: false, skipSession: (id) => id === SID });
    assert.deepEqual(fs.readFileSync(f.transcript), before);
    assert.ok(!s.files.some((x) => x.rel.startsWith('sessions/')));
  });
});
