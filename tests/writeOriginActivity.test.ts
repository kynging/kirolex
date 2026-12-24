/**
 * 模型用命令改的文件 / 批注进行中的修改也算 KiroLex 写的（第 16 轮，2026-12-24）—— `src/main/writeOrigin.ts` 的
 * `OriginActivity` / `decideOrigin`（纯）。
 *
 * 实测：会话里模型用 local_bash 改 markdown 源再重新生成 docx，预览栏却出了「文件在 KiroLex 外被修改了」——
 * docx / pptx 只能用命令改，按哈希认不出。守的是：命令进行中（及结束后 10 秒）这条会话目录下 / 命令里提到的文件、
 * 批注处理期间那份文件的变化算 KiroLex 的；别的照旧按外部修改。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { OriginActivity, decideOrigin, originLogLine, commandTextOf, COMMAND_GRACE_MS, COMMAND_MAX_MS, REVIEW_MAX_MS } from '../src/main/writeOrigin.ts';

const win = process.platform === 'win32';
const FILES = win ? 'C:\\Users\\u\\.kirolex\\sessions\\s_1\\files' : '/home/u/.kirolex/sessions/s_1/files';
const DOCX = win ? `${FILES}\\Yeepay FY2027 TAP.docx` : `${FILES}/Yeepay FY2027 TAP.docx`;
const REPORT_DIR = win ? 'D:\\work\\report' : '/work/report';
const ELSEWHERE = win ? `${REPORT_DIR}\\Yeepay FY2027 TAP.docx` : `${REPORT_DIR}/Yeepay FY2027 TAP.docx`;
const OTHER = win ? 'D:\\other\\notes.md' : '/other/notes.md';

describe('命令进行中的修改', () => {
  test('命令进行中改了这条会话 files 目录里的 docx → kirolex（by=command，带会话 id）', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build_docx.py' });
    now += 3000;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'kirolex', by: 'command', session: 's_1' });
  });

  test('命令全文里有这个文件名（文件不在会话目录下）→ kirolex', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t2', { session: 's_1', roots: [FILES], command: 'pandoc tap.md -o "Yeepay FY2027 TAP.docx"' });
    now += 500;
    assert.deepEqual(decideOrigin('external', a, ELSEWHERE), { origin: 'kirolex', by: 'command', session: 's_1' });
  });

  test('命令全文里有所在目录（正斜杠写法也认）→ kirolex', () => {
    const a = new OriginActivity();
    a.commandStart('k', { session: 's_2', roots: [], command: `cd "${REPORT_DIR.replace(/\\/g, '/')}" && make` });
    assert.equal(decideOrigin('external', a, ELSEWHERE).origin, 'kirolex');
  });

  test('只是别的名字里的一截（命令里是 data.md，变的是 a.md）→ 不算', () => {
    const a = new OriginActivity();
    a.commandStart('k', { session: 's_2', roots: [], command: 'cat data.md' });
    assert.equal(decideOrigin('external', a, win ? 'D:\\x\\a.md' : '/x/a.md').origin, 'external');
  });

  test('命令结束 10 秒内的变化还算；结束 10 秒后才变 → external', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('k', { session: 's_1', roots: [FILES], command: 'sed -i s/a/b/ tap.md' });
    now += 2000;
    a.commandEnd('k');
    now += COMMAND_GRACE_MS - 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'kirolex');
    now += 2;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' });
  });

  test('命令的全文后面的更新才带全：合进去之后照样认得', () => {
    const a = new OriginActivity();
    a.commandStart('k', { session: 's_1', roots: [], command: '' });
    a.commandStart('k', { session: 's_1', roots: [], command: 'pandoc tap.md -o "Yeepay FY2027 TAP.docx"' });
    assert.equal(decideOrigin('external', a, ELSEWHERE).origin, 'kirolex');
  });

  test('命令在跑，但变的是别的文件、别的目录、命令里也没提到 → external（不冒认）', () => {
    const a = new OriginActivity();
    a.commandStart('k', { session: 's_1', roots: [FILES], command: 'npm test' });
    assert.deepEqual(decideOrigin('external', a, OTHER), { origin: 'external' });
  });

  test('没有命令也没有批注在跑 → external', () => {
    assert.deepEqual(decideOrigin('external', new OriginActivity(), DOCX), { origin: 'external' });
  });
});

describe('批注进行中的修改', () => {
  test('侧栏改写从发出到结束：这份文件的任何变化都算 kirolex（by=review）；别的文件不算；结束 10 秒后 → external', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.reviewStart('ticket-1', { session: 's_1', file: ELSEWHERE });
    now += 60_000;
    assert.deepEqual(decideOrigin('external', a, ELSEWHERE), { origin: 'kirolex', by: 'review', session: 's_1' });
    assert.equal(decideOrigin('external', a, OTHER).origin, 'external');
    a.reviewEnd('ticket-1');
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, ELSEWHERE).origin, 'external');
  });

  test('Word / PPT 的批注交给会话：由之后发出的那一轮处理，它做完 10 秒后 → external', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.handoffStart('h1', { session: 's_1', file: DOCX });
    now += 1000;
    const turn = a.beginPrompt('s_1'); a.promptSent(turn);
    now += 30_000;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review');
    a.promptFinished(turn);
    now += COMMAND_GRACE_MS - 1;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review');
    now += 2;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('会话正忙时交过来：正在跑的旧一轮结束不影响它；排到的那一轮（下一条 prompt）认领，做完才结束', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const old = a.beginPrompt('s_1'); a.promptSent(old);                 // 交批注之前就在跑的那一轮
    now += 1000;
    a.handoffStart('h1', { session: 's_1', file: DOCX });
    now += 5000;
    a.promptFinished(old);                       // 旧一轮结束
    now += COMMAND_GRACE_MS + 5000;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review', '还在排队，没被旧一轮带走');
    const mine = a.beginPrompt('s_1'); a.promptSent(mine);                // 排到了：带着批注的那一轮
    now += 20_000;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review');
    a.promptFinished(mine);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('插进正在跑的那一轮（steer 成功）：由那一轮认领，它做完就结束', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const running = a.beginPrompt('s_1'); a.promptSent(running);
    a.handoffStart('h1', { session: 's_1', file: DOCX });
    a.steered('s_1');
    now += 10_000;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review');
    a.promptFinished(running);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('一直没有哪一轮来认领（消息没发出去）：最多 15 分钟；执行器没了 → 当场结束', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.handoffStart('h1', { session: 's_1', file: DOCX });
    now += REVIEW_MAX_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
    const b = new OriginActivity({ now: () => now });
    b.handoffStart('h2', { session: 's_1', file: DOCX });
    b.sessionStopped('s_1');
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', b, DOCX).origin, 'external');
  });

  test('侧栏改写排队：提交（排队期间）就算；任务取消 / 失败（reviewEnd）10 秒后 → external；会话的轮次不影响它', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.reviewStart('job1', { session: 's_1', file: ELSEWHERE });
    const t = a.beginPrompt('s_1'); a.promptSent(t);
    a.promptFinished(t);                         // 别的轮次结束，不收它
    now += 5 * 60_000;                                  // 排了 5 分钟
    assert.equal(decideOrigin('external', a, ELSEWHERE).by, 'review');
    a.reviewEnd('job1');                                // 被取消了
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, ELSEWHERE).origin, 'external');
  });
});

describe('命令的收尾（取消 / 执行器没了 / 一直没有最终状态）', () => {
  test('这一轮结束（含被取消、出错）：开着的命令收尾，10 秒后 → external', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build.py' });
    now += 1000;
    a.sessionTurnEnded('s_1');                          // 取消后 Claude / Codex 不再发这条命令的最终状态
    now += COMMAND_GRACE_MS + 1;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' });
  });

  test('执行器没了（断开 / 崩了）：开着的命令收尾，10 秒后 → external', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build.py' });
    a.sessionStopped('s_1');
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('收尾之后晚到的更新不让这条命令复活', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'x' });
    a.commandEnd('s_1:t1');
    now += COMMAND_GRACE_MS + 1;
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'x' });
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('哪条路都没收尾的命令：最多算 60 分钟（再加 10 秒）', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'x' });
    now += COMMAND_MAX_MS - 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'kirolex');
    now += COMMAND_GRACE_MS + 2;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('只收这条会话的：别的会话的命令照旧在跑', () => {
    const a = new OriginActivity();
    a.commandStart('s_2:t1', { session: 's_2', roots: [FILES], command: 'x' });
    a.sessionTurnEnded('s_1');
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
  });
});

describe('判定 / 日志', () => {
  test('哈希对得上仍然先按哈希认（by=hash）', () => {
    assert.deepEqual(decideOrigin('kirolex', new OriginActivity(), DOCX), { origin: 'kirolex', by: 'hash' });
  });

  test('日志那一行的格式', () => {
    assert.equal(originLogLine('/a.docx', { origin: 'kirolex', by: 'command', session: 's_1' }), '/a.docx origin=kirolex by=command session=s_1');
    assert.equal(originLogLine('/a.docx', { origin: 'external' }), '/a.docx origin=external by=none session=-');
  });

  test('命令全文：字符串 / argv 数组 / 只有标题', () => {
    assert.equal(commandTextOf({ command: ['bash', '-lc', 'pandoc a.md'] }), 'bash -lc pandoc a.md');
    assert.equal(commandTextOf({ command: 'ls' }, 'Running: ls'), 'ls\nRunning: ls');
    assert.equal(commandTextOf({}, 'Bash'), 'Bash');
  });
});

describe('收尾之后：记录清掉了，晚到的更新也不让命令复活', () => {
  test('结束超过 10 秒 → 先判一次（触发清理）得 external → 再收到同一调用的晚到更新 → 仍然 external', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build.py' });
    a.commandEnd('s_1:t1');
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external', '这一次判定把结束的记录清掉了');
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build.py' });   // 晚到的同一调用的更新
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' });
  });

  test('一轮结束收的（取消后没有最终状态）、超过上限清掉的：清理之后晚到的更新同样不复活', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'x' });
    a.sessionTurnEnded('s_1');
    a.commandStart('s_1:t2', { session: 's_1', roots: [FILES], command: 'y' });
    now += COMMAND_MAX_MS + COMMAND_GRACE_MS + 1;          // t2 一直没收尾，过了上限
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'x' });
    a.commandStart('s_1:t2', { session: 's_1', roots: [FILES], command: 'y' });
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('新的调用（不同的 toolCallId）照常登记', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'x' });
    a.commandEnd('s_1:t1');
    now += COMMAND_GRACE_MS + 1;
    decideOrigin('external', a, DOCX);
    a.commandStart('s_1:t2', { session: 's_1', roots: [FILES], command: 'x' });
    assert.equal(decideOrigin('external', a, DOCX).by, 'command');
  });
});

describe('执行器意外断开', () => {
  test('批注已经备份、还没有哪一轮来认领时断开：当场结束，10 秒后外部修改照旧按外部处理', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    a.handoffStart('h1', { session: 's_1', file: DOCX });
    now += 2000;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review');
    a.sessionStopped('s_1');                              // disconnected 回调
    now += COMMAND_GRACE_MS + 1;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' });
    a.promptSent(a.beginPrompt('s_1'));                               // 重连之后的新一轮不再认领已经结束的那条
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'external' });
  });
});

describe('发之前就被拒掉的 prompt（会话正忙 / 压缩中）不影响正在跑的那一轮', () => {
  test('旧一轮的命令在跑，新消息因忙被拒：超过 10 秒后旧命令写的文件仍算 kirolex；旧命令后面的更新照常登记', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const old = a.beginPrompt('s_1'); a.promptSent(old);           // 正在跑的那一轮
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build_docx.py' });
    const rejected = a.beginPrompt('s_1');                          // 新消息：acp:prompt 收到了……
    a.promptFinished(rejected);                                     // ……发之前就 SESSION_BUSY 拒掉（只有 begin / finish，没有 sent）
    now += COMMAND_GRACE_MS + 5000;
    assert.deepEqual(decideOrigin('external', a, DOCX), { origin: 'kirolex', by: 'command', session: 's_1' });
    a.commandStart('s_1:t1', { session: 's_1', roots: [FILES], command: 'python build_docx.py --more' });
    assert.equal(decideOrigin('external', a, DOCX).by, 'command', '旧命令没被错误收尾，后续更新照常');
    a.promptFinished(old);                                          // 旧一轮真正结束
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });

  test('被拒的发送不认领交过来的批注，也不结束它；真正发出去的那一条才认领', () => {
    let now = 1000;
    const a = new OriginActivity({ now: () => now });
    const old = a.beginPrompt('s_1'); a.promptSent(old);
    a.handoffStart('h1', { session: 's_1', file: DOCX });
    const rejected = a.beginPrompt('s_1');
    a.promptFinished(rejected);
    a.promptFinished(old);
    now += COMMAND_GRACE_MS + 5000;
    assert.equal(decideOrigin('external', a, DOCX).by, 'review', '还等着真正带着它的那一轮');
    const mine = a.beginPrompt('s_1');
    a.promptSent(mine);
    a.promptSent(mine);                                             // 重发（attempt + 1）不会再认领一次
    a.promptFinished(mine);
    now += COMMAND_GRACE_MS + 1;
    assert.equal(decideOrigin('external', a, DOCX).origin, 'external');
  });
});
