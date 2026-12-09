import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import { BgJobManager, BG_TAIL_BYTES, WATCH_DETAIL_LINES } from '../src/main/bgJobs.ts';
import { bgDetailMeta, bgJobTitle } from '../src/renderer/bgJobsView.ts';
import { bgToolJobId } from '../src/renderer/toolRows.ts';

/**
 * 本机在跑的后台命令 / 监视能点开看（2026-12-09：只显示 label「等 RDS/Aurora 变成可用」，命令只在悬停提示里，等于看不到）。
 * 守的是：展开后有命令全文、cwd、jobId / 开始 / 超时、输出末尾；读取接口只给这条会话自己的 job；
 * 「⚡ 执行的命令」里的 bg_run / watch 标出 jobId。
 */

const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf-8');
const MAIN = read('../src/main/index.ts');
const CHAT = read('../src/renderer/components/ChatArea.tsx');
const PRELOAD = read('../src/main/preload.ts');

const fnBody = (src: string, start: string, end: string) => {
  const at = src.indexOf(start);
  assert.ok(at >= 0, `missing ${start}`);
  const stop = src.indexOf(end, at + start.length);
  assert.ok(stop > at, `missing end ${end}`);
  return src.slice(at, stop);
};

async function waitFor(cond: () => boolean, what: string, timeoutMs = 120_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) assert.fail(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('BgJobManager.detail：只给这条会话自己的 job', () => {
  const managers: BgJobManager[] = [];
  afterEach(async () => { for (const m of managers.splice(0)) await m.stopAll(); });

  test('完整命令（不是前 80 字）、cwd、超时、输出末尾；别的会话 / 不存在的 jobId 拿到 null', async () => {
    const m = new BgJobManager({ wake: () => {}, note: () => {}, changed: () => {}, log: () => {} });
    managers.push(m);
    const command = `"${process.execPath}" -e "console.log('detail-out'); console.error('detail-err')" ${'x'.repeat(150)}`;
    const r = m.start({ sessionId: 's1', kind: 'run', command, label: '', cwd: os.tmpdir(), timeoutMs: 300_000 });
    assert.ok(r.ok);
    const jobId = r.ok ? r.job.jobId : '';
    await waitFor(() => /detail-err/.test(m.detail('s1', jobId)?.output || '') && /detail-out/.test(m.detail('s1', jobId)?.output || ''), '输出');
    const d = m.detail('s1', jobId)!;
    assert.equal(d.command, command);
    assert.ok(m.list()[0].command.length <= 80, '本机列表的命令长度变了');
    assert.equal(d.cwd, os.tmpdir());
    assert.equal(d.timeoutMs, 300_000);
    assert.equal(d.jobId, jobId);
    assert.equal(m.detail('s2', jobId), null, '别的会话拿到了这条 job');
    assert.equal(m.detail('s1', 'bg_nope'), null);
  });

  test('监视只给最近几行事件', async () => {
    const m = new BgJobManager({ wake: () => {}, note: () => {}, changed: () => {}, log: () => {}, rateLimit: { events: 1000, windowMs: 1000 } });
    managers.push(m);
    const command = `"${process.execPath}" -e "for (let i = 0; i < 60; i++) console.log('line' + i)"`;
    const r = m.start({ sessionId: 's1', kind: 'watch', command, label: 'w', cwd: os.tmpdir(), timeoutMs: 300_000 });
    assert.ok(r.ok);
    const jobId = r.ok ? r.job.jobId : '';
    await waitFor(() => /line59/.test(m.detail('s1', jobId)?.output || ''), '最后一行');
    const lines = m.detail('s1', jobId)!.output.split('\n');
    assert.equal(lines.length, WATCH_DETAIL_LINES);
    assert.equal(lines.at(-1), 'line59');
    assert.ok(BG_TAIL_BYTES > 0);
  });
});

describe('接线', () => {
  test('bg:detail 把会话 id 交给 bgJobs.detail（只读，按会话过滤）；preload 暴露', () => {
    assert.ok(MAIN.includes("ipcMain.handle('bg:detail', (_event, sessionId: string, jobId: string) => bgJobs.detail(String(sessionId || ''), String(jobId || '')));"));
    assert.ok(PRELOAD.includes("bgDetail: (sessionId: string, jobId: string) => ipcRenderer.invoke('bg:detail', sessionId, jobId),"));
  });

  test('本机的那一行用 LocalBgJob：展开后是 details，里面有完整命令（pre + 复制）、cwd、jobId/开始/超时、输出末尾', () => {
    assert.ok(CHAT.includes('<LocalBgJob key={job.jobId} job={job} now={bgNow} lang={findLang} onStopBgJob={onStopBgJob} />'));
    const comp = fnBody(CHAT, 'const LocalBgJob: React.FC<', '\ninterface ChatAreaProps {');
    const details = fnBody(comp, '{open && (', '\n      )}');
    assert.ok(details.includes('className="bg-job-details bg-job-local-details"'));
    assert.ok(details.includes('<pre className="bg-job-command">{command}</pre>'), '没有命令全文');
    assert.ok(comp.includes('const command = detail?.command ?? job.command;'), '命令不是 bg:detail 给的全文');
    assert.ok(details.includes("{t('Working directory:')} {detail?.cwd ?? '…'}"), '没有 cwd');
    assert.ok(details.includes('bgDetailMeta({ jobId: job.jobId'), '没有 jobId / 开始 / 超时');
    assert.ok(details.includes('className="bg-job-copy" onClick={copy}'), '没有复制按钮');
    assert.ok(details.includes('<pre className="bg-job-tail">'));
    /* 默认收起；只在展开时轮询（约 2 秒），收起就停 */
    assert.ok(comp.includes('const [open, setOpen] = useState(false);'));
    const effect = fnBody(comp, 'useEffect(() => {', '}, [open, job.sessionId, job.jobId]);');
    assert.ok(effect.indexOf('if (!open) return;') < effect.indexOf('setInterval(load, BG_DETAIL_POLL_MS)'));
    assert.ok(effect.includes('clearInterval(timer)'));
    assert.ok(CHAT.includes('const BG_DETAIL_POLL_MS = 2000;'));
    assert.ok(comp.includes('window.kiroApi.bgDetail?.(job.sessionId, job.jobId)'));
    /* 点停止不顺带展开；停止照旧 */
    assert.ok(comp.includes("if (!(ev.target as HTMLElement).closest('button')) setOpen((v) => !v);"));
    assert.match(comp, /className="bg-job-stop"[\s\S]{0,80}onStopBgJob\?\.\(job\.jobId\)/);
  });
});

describe('纯展示', () => {
  test('标题：label，没有 label 就用命令第一行', () => {
    assert.equal(bgJobTitle({ label: '等 RDS/Aurora 变成可用', command: 'aws rds wait' }), '等 RDS/Aurora 变成可用');
    assert.equal(bgJobTitle({ label: '  ', command: '\n  aws rds wait db-instance-available \\\n  --db-instance-identifier x' }), 'aws rds wait db-instance-available \\');
  });

  test('jobId · 开始时间 · 超时', () => {
    const text = bgDetailMeta({ jobId: 'bg_abc1', startedAt: 0, timeoutMs: 3600_000 }, 'en');
    assert.ok(text.startsWith('bg_abc1 · '));
    assert.ok(text.includes('60 min'));
  });

  test('「⚡ 执行的命令」里 bg_run / watch 从工具结果认出 jobId；别的工具 / 没结果 = null', () => {
    assert.equal(bgToolJobId({ toolCallId: '1', title: 'bg_run', toolName: 'bg_run', content: '已在后台运行 bg_mvnsetf33（「构建」，最长 1 小时 0 分）。' }), 'bg_mvnsetf33');
    assert.equal(bgToolJobId({ toolCallId: '2', title: 'mcp__kirolex-local__watch', content: '已开始监视 watch_ab12（「日志」）' }), 'watch_ab12');
    assert.equal(bgToolJobId({ toolCallId: '3', title: 'bg_run', toolName: 'bg_run' }), null);
    assert.equal(bgToolJobId({ toolCallId: '4', title: 'local_bash', toolName: 'local_bash', content: 'bg_x1' }), null);
    assert.ok(CHAT.includes('{bgToolJobId(c) && <span className="commands-item-jobid"'));
  });
});
