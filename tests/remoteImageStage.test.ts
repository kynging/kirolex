import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fileImageRefs, parseUploadOutput, remoteAttachmentDir, stageImageRefs, stagedName,
  restoreLocalRefs, uploadScript, uploadStdin, type StageUpload,
} from '../src/main/remoteImageStage.ts';
import { remoteContextBlock } from '../src/main/remoteContext.ts';
import { steerDisplay } from '../src/main/busyEnterCaps.ts';

/*
 * 「远程会话里发的图片模型根本看不到」—— 2026-12-01 实测：远端 aws-tokyo 上的 kiro 会话收到截图，
 * prompt 里给的是 `file:C:\Users\kyn06\.kirolex\attachments\…png`（本机路径），远端读不到，两次都说「截图没能读出来」。
 * 这里守的是：远程会话发消息前把图片传到远端会话缓存目录、把引用改成远端路径；传过的按内容 hash 复用；传不上就明说。
 */

const WIN_IMG = 'C:\\Users\\kyn06\\.kirolex\\attachments\\4214ead169219f760968c2e947ff039e_1500px_1796106124221.png';
const REMOTE_CWD = '/home/ec2-user/.cache/kirolex/s_mc_1_1784087437-1a2b3c4d';
const DIR = remoteAttachmentDir(REMOTE_CWD);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function fakeDeps(files: Record<string, Buffer>, opts: { fail?: string; throws?: string } = {}) {
  const uploads: StageUpload[][] = [];
  const cache = new Set<string>();
  return {
    uploads,
    cache,
    deps: {
      remoteDir: DIR,
      cache,
      read: (p: string) => files[p] || null,
      upload: async (batch: StageUpload[]) => {
        uploads.push(batch);
        if (opts.throws) throw new Error(opts.throws);
        return opts.fail ? Object.fromEntries(batch.map((f) => [f.remotePath, opts.fail!])) : {};
      },
    },
  };
}

describe('远程会话：图片引用改写成远端缓存路径', () => {
  test('远端放图片的目录就是会话缓存目录下的 attachments/（~/.cache/kirolex/<会话>/attachments）', () => {
    assert.equal(DIR, `${REMOTE_CWD}/attachments`);
  });

  test('新发送：prompt 里的 Windows 图片路径被改写成远端缓存路径，内容原样传上去', async () => {
    const { deps, uploads } = fakeDeps({ [WIN_IMG]: PNG });
    const text = `<hidden>file:${WIN_IMG}\n请读取这些文件内容</hidden>`;
    const r = await stageImageRefs([text], deps);
    const remote = `${DIR}/${stagedName(PNG, WIN_IMG)}`;
    assert.equal(r.texts[0], `<hidden>file:${remote}\n请读取这些文件内容</hidden>`);
    assert.ok(!r.texts[0].includes('C:\\Users'), '本机路径不该再出现');
    assert.equal(uploads.length, 1);
    assert.deepEqual(uploads[0].map((u) => u.remotePath), [remote]);
    assert.ok(uploads[0][0].data.equals(PNG));
    assert.match(remote, /^\/home\/ec2-user\/\.cache\/kirolex\/.+\/attachments\/[0-9a-f]{32}\.png$/);
  });

  test('排队消息（多条合并成一轮）和历史回放快照里的附件行都被改写；同一张图在一批里只传一次', async () => {
    const other = 'C:\\Users\\kyn06\\.kirolex\\pasted\\paste 2.jpg';
    const { deps, uploads } = fakeDeps({ [WIN_IMG]: PNG, [other]: Buffer.from('jpegbytes') });
    const queued = `第一条\n<hidden>file:${WIN_IMG}\nfile:${other}\n请读取这些文件内容</hidden>`;
    const snapshot = `User: 看这张图\n[本条消息附带的文件/图片，需要时可直接读取]\nfile:${WIN_IMG}`;
    const r = await stageImageRefs([queued, snapshot], deps);
    const a = `${DIR}/${stagedName(PNG, WIN_IMG)}`;
    const b = `${DIR}/${stagedName(Buffer.from('jpegbytes'), other)}`;
    assert.equal(r.texts[0], `第一条\n<hidden>file:${a}\nfile:${b}\n请读取这些文件内容</hidden>`);
    assert.equal(r.texts[1], `User: 看这张图\n[本条消息附带的文件/图片，需要时可直接读取]\nfile:${a}`);
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0].length, 2, '同一张图不该在一批里传两次');
    assert.ok(b.endsWith('.jpg'));
  });

  test('同一张图第二次不重传（按内容 hash 复用）', async () => {
    const { deps, uploads } = fakeDeps({ [WIN_IMG]: PNG });
    const text = `file:${WIN_IMG}`;
    const first = await stageImageRefs([text], deps);
    const second = await stageImageRefs([`回放：file:${WIN_IMG}`], deps);
    assert.equal(uploads.length, 1, '第二次不该再上传');
    assert.equal(second.uploaded.length, 0);
    assert.deepEqual(second.reused, [`${DIR}/${stagedName(PNG, WIN_IMG)}`]);
    assert.equal(second.texts[0], `回放：${first.texts[0]}`);
  });

  test('内容一样、路径不同（原图和它被重新粘贴的一份）也复用同一个远端文件', async () => {
    const copy = 'C:\\Users\\kyn06\\.kirolex\\pasted\\again.png';
    const { deps, uploads } = fakeDeps({ [WIN_IMG]: PNG, [copy]: PNG });
    await stageImageRefs([`file:${WIN_IMG}`], deps);
    const r = await stageImageRefs([`file:${copy}`], deps);
    assert.equal(uploads.length, 1);
    assert.equal(r.texts[0], `file:${DIR}/${stagedName(PNG, WIN_IMG)}`);
  });

  test('已经是远端缓存路径的引用（steer 先换过的、别的会话缓存里的）原样不动，也不上传、不算失败', async () => {
    const { deps, uploads } = fakeDeps({});
    const text = `file:${DIR}/abc.png\nfile:/home/u/.cache/kirolex/other-1234/attachments/d.png\n正文里的 C:\\Users\\a\\b.png 不是 file: 引用`;
    const r = await stageImageRefs([text], deps);
    assert.equal(r.texts[0], text);
    assert.equal(uploads.length, 0);
    assert.equal(r.failed.length, 0);
  });

  test('本机图片不在了：不再静默发出无效的本机路径 —— 标未送达、报原因（调用方据此在会话里提示）', async () => {
    const { deps, uploads } = fakeDeps({});
    const r = await stageImageRefs([`<hidden>file:C:\\gone\\x.png\n请读取这些文件内容</hidden>`], deps);
    assert.equal(uploads.length, 0);
    assert.deepEqual(r.failed, [{ localPath: 'C:\\gone\\x.png', reason: '本机找不到这个文件' }]);
    assert.match(r.texts[0], /图片未送达：C:\\gone\\x\.png .*本机找不到这个文件/);
    assert.ok(!r.texts[0].includes('file:C:\\gone'), '无效的本机 file: 引用不该再发出去');
  });

  test('本机图片读取抛错：同样标未送达，原因带上错误信息；同一批里别的图照样传', async () => {
    const deps = {
      remoteDir: DIR, cache: new Set<string>(),
      read: (p: string) => { if (p === 'C:\\locked.png') throw new Error('EBUSY: resource busy or locked'); return p === WIN_IMG ? PNG : null; },
      upload: async () => ({}),
    };
    const r = await stageImageRefs([`file:C:\\locked.png\nfile:${WIN_IMG}`], deps);
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0].reason, /本机读不了这个文件：EBUSY/);
    assert.match(r.texts[0], /^\[图片未送达：C:\\locked\.png/);
    assert.ok(r.texts[0].endsWith(`file:${DIR}/${stagedName(PNG, WIN_IMG)}`));
  });

  test('只认 file: 图片引用：非图片附件、正文里随口提到的图片路径不动', () => {
    assert.deepEqual(fileImageRefs(`file:C:\\a\\doc.pdf\n看看 /Users/me/x.png\nfile:/Users/me/y.webp`), ['/Users/me/y.webp']);
    assert.deepEqual(fileImageRefs(`file:C:\\Users\\a b\\截图 1.png)`), ['C:\\Users\\a b\\截图 1.png']);
  });

  test('上传失败：prompt 里那张图换成「未送达」说明（不再给本机 file: 引用），并报出原因', async () => {
    const { deps, cache } = fakeDeps({ [WIN_IMG]: PNG }, { throws: 'ssh: connect to host aws-tokyo port 22: Connection timed out' });
    const r = await stageImageRefs([`<hidden>file:${WIN_IMG}\n请读取这些文件内容</hidden>`], deps);
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].localPath, WIN_IMG);
    assert.match(r.failed[0].reason, /Connection timed out/);
    assert.match(r.texts[0], /图片未送达/);
    assert.match(r.texts[0], /别猜图里的内容/);
    assert.ok(!r.texts[0].includes(`file:${WIN_IMG}`), '没送到的不该再以 file: 引用出现');
    assert.equal(cache.size, 0, '失败的不能记成已传');
  });

  test('远端逐张报错：只有失败的那张标未送达，成功的照样改写', async () => {
    const other = 'C:\\x\\b.png';
    const B = Buffer.from('other');
    const failPath = `${DIR}/${stagedName(B, other)}`;
    const deps = {
      remoteDir: DIR, cache: new Set<string>(),
      read: (p: string) => (p === WIN_IMG ? PNG : p === other ? B : null),
      upload: async () => ({ [failPath]: 'write failed' }),
    };
    const r = await stageImageRefs([`file:${WIN_IMG}\nfile:${other}`], deps);
    assert.ok(r.texts[0].startsWith(`file:${DIR}/${stagedName(PNG, WIN_IMG)}\n`));
    assert.match(r.texts[0], /图片未送达：C:\\x\\b\.png/);
    assert.deepEqual(r.failed.map((f) => f.localPath), [other]);
  });
});

describe('显示 / 落盘用本机路径：只有给执行器的 prompt 用远端路径', () => {
  test('远程插话转成新一轮（startedNewTurn / handed-off）：解析出来的附件仍是本机原件路径，给执行器的仍是远端路径', async () => {
    const { deps } = fakeDeps({ [WIN_IMG]: PNG });
    /* 渲染端 steerPayload 拼的 steer 文字 → 主进程 acp:cap-steer-text 换成远端路径（渲染端再拿这份调 acp:steer） */
    const steerText = `<hidden>file:${WIN_IMG}\n请读取这些文件内容</hidden>\n\n看这张`;
    const r = await stageImageRefs([steerText], deps);
    const remote = `${DIR}/${stagedName(PNG, WIN_IMG)}`;
    assert.deepEqual(r.staged, [{ localPath: WIN_IMG, remotePath: remote }]);
    const localOf = new Map(r.staged.map((p) => [p.remotePath, p.localPath]));
    /* index.ts 的 handed-off 分支：steerDisplay(localImageRefs(entry, message)) */
    const shown = steerDisplay(restoreLocalRefs(r.texts[0], (p) => localOf.get(p)));
    assert.deepEqual(shown.files.map((f) => f.path), [WIN_IMG], JSON.stringify(shown));
    assert.equal(shown.text, '看这张');
    /* 换回来之前（旧写法）解析出来的是远端路径 —— 这正是要防的 */
    assert.deepEqual(steerDisplay(r.texts[0]).files.map((f) => f.path), [remote]);
  });

  test('复用的（第二次发同一张图）也记得本机路径；查不到的远端路径原样不动', async () => {
    const { deps } = fakeDeps({ [WIN_IMG]: PNG });
    await stageImageRefs([`file:${WIN_IMG}`], deps);
    const again = await stageImageRefs([`file:${WIN_IMG}`], deps);
    assert.equal(again.uploaded.length, 0);
    assert.deepEqual(again.staged.map((p) => p.localPath), [WIN_IMG]);
    assert.equal(restoreLocalRefs(`file:${DIR}/unknown.png`, () => undefined), `file:${DIR}/unknown.png`);
  });

  test('没送到 / 本机读不到的不进 staged（没有可换回的远端路径）', async () => {
    const { deps } = fakeDeps({ [WIN_IMG]: PNG }, { fail: 'write failed' });
    const r = await stageImageRefs([`file:${WIN_IMG}\nfile:C:\\gone.png`], deps);
    assert.deepEqual(r.staged, []);
  });

  test('接线：handed-off 分支和 persistUserMessage 的兜底正文都换回本机路径；映射在 stageRemoteImages 里记下', () => {
    const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    const at = M.indexOf("ipcMain.handle('acp:steer',");
    const h = M.slice(at, M.indexOf('\n  });', at));
    assert.match(h, /const shown = steerDisplay\(localImageRefs\(entry, message\)\);/);
    /* 给执行器的仍是远端路径那份 */
    assert.match(h, /sendPromptOnce\(sessionId, steeringPromptBlocks\(capped\)/);
    assert.match(M, /content: display\?\.displayText \?\? localImageRefs\(entry, promptText\),/);
    const fnAt = M.indexOf('async function stageRemoteImages(');
    assert.match(M.slice(fnAt, fnAt + 2600), /for \(const p of res\.staged\) stagedLocalOf\.set\(`\$\{host\}\|\$\{p\.remotePath\}`, p\.localPath\);/);
  });
});

describe('上传脚本：经 ssh 管道给远端 bash', () => {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  test('stdin 每行一张 base64；写到目录里、已有的不覆盖；输出能解析', () => {
    const bash = spawnSync('bash', ['-c', 'command -v base64'], { encoding: 'utf8' });
    if (bash.status !== 0) return;   // 没有 bash / base64 的机器上跳过（远端是 Linux，那里一定有）
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-stage-'));
    try {
      const dir = `${root.replace(/\\/g, '/')}/attachments`;
      const files = [
        { remotePath: `${dir}/a.png`, data: PNG },
        { remotePath: `${dir}/b.jpg`, data: Buffer.from([0xff, 0xd8, 0xff, 0, 1, 2, 3]) },
      ];
      const run = () => spawnSync('bash', ['-c', uploadScript(files, dir, q)], { input: uploadStdin(files), encoding: 'utf8' });
      const out = run();
      assert.deepEqual(parseUploadOutput(out.stdout, files), {}, out.stdout + out.stderr);
      assert.ok(fs.readFileSync(path.join(root, 'attachments', 'a.png')).equals(PNG));
      assert.ok(fs.readFileSync(path.join(root, 'attachments', 'b.jpg')).equals(files[1].data));
      const again = run();
      assert.deepEqual(parseUploadOutput(again.stdout, files), {});
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('没回话 / 报错的那张算失败', () => {
    const files = [{ remotePath: '/r/a.png' }, { remotePath: '/r/b.png' }, { remotePath: '/r/c.png' }];
    assert.deepEqual(parseUploadOutput('KX_OK 0\nKX_ERR 1 write failed\n', files), {
      '/r/b.png': 'write failed', '/r/c.png': 'no reply from remote',
    });
  });

  test('~ 开头的目录留给远端 shell 展开（单引号里的 ~ 不展开）', () => {
    const s = uploadScript([{ remotePath: '~/.cache/kirolex/s/attachments/a.png' }], '~/.cache/kirolex/s/attachments', q);
    assert.match(s, /mkdir -p "\$HOME"\/'\.cache\/kirolex\/s\/attachments'/);
  });
});

describe('远程说明：图片附件已经在远端', () => {
  test('说清图片放在远端哪个目录、直接读；其他附件用 local_read', () => {
    const t = remoteContextBlock({ hostLabel: 'aws-tokyo', remoteDir: REMOTE_CWD, localDir: 'C:\\Users\\kyn06\\proj', hasLocalProject: true });
    assert.ok(t.includes(`${REMOTE_CWD}/attachments/`), t);
    assert.match(t, /图片附件\*\*已经放在这台机器上/);
    assert.match(t, /其他附件在用户机器上，用 `local_read` 去读/);
  });
});

describe('接线（index.ts）', () => {
  const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
  const fnAt = M.indexOf('async function stageRemoteImages(');
  const fn = M.slice(fnAt, fnAt + 2600);

  test('只有远程会话才传：本机会话原样返回', () => {
    assert.ok(fnAt > 0);
    assert.match(fn, /if \(!remote\?\.sshHost \|\| !entry\.cwd \|\| [^\n]*\) return texts;/);
  });

  test('经这条会话已有的 ssh（runRemoteCapture）传到远端 cwd 下的 attachments/，打 staged to remote 日志', () => {
    assert.match(fn, /remoteAttachmentDir\(entry\.cwd\)/);
    assert.match(fn, /runRemoteCapture\(remote, uploadScript\(files, dir, shellQuote\)/);
    assert.match(fn, /`staged to remote sessionId=\$\{sessionId\} host=\$\{host\} bytes=\$\{f\.data\.length\} path=\$\{f\.remotePath\}/);
  });

  test('传不上：会话里留一条 KiroLex 提示「图片没能传到 <机器>：<原因>」', () => {
    assert.match(fn, /tr\('The image could not be sent to \{host\}: \{why\}'/);
    assert.match(fn, /noteInSession\(sessionId, msg\)/);
  });

  test('sendPromptOnce：在忙闸之前把这一条和历史快照一起传（新发送 / 排队 / 重发 / 重跑都经这里）', () => {
    const at = M.indexOf('async function sendPromptOnce(');
    const body = M.slice(at, M.indexOf('if (!attempt) await onSendGate(', at) + 40);
    assert.match(body, /stagePromptImages\(sessionId, entry!, prompt, rideAlongBlock\)/);
    assert.match(body, /\(\{ prompt, rideAlong: rideAlongBlock \} = st\.value\);/);
    const h = M.slice(M.indexOf('async function stagePromptImages('), M.indexOf('async function stagePromptImages(') + 900);
    assert.match(h, /stageRemoteImages\(sessionId, entry, \[\.\.\.blocks\.map/);
  });

  test('逐段重建历史（full 模式）的每一段也补传', () => {
    assert.match(M, /const \[chunkText\] = await stageRemoteImages\(sessionId, entry, \[chunks\[i\]\]\);/);
  });

  test('steer：acp:cap-steer-text 和 acp:steer 用同一个 steerTextFor（对账用的就是写出去的那份）', () => {
    assert.match(M, /ipcMain\.handle\('acp:cap-steer-text', async \(_event, message: string, sessionId\?: string\) => steerTextFor\(/);
    const at = M.indexOf("ipcMain.handle('acp:steer',");
    const h = M.slice(at, M.indexOf('\n  });', at));
    /* 过了那串闸之后才换（闸前那几行别的测试按位置锚定）；后面两条写出去的路径都用换过的 message */
    const sw = h.indexOf("message = await steerTextFor(sessionId, String(message || ''));");
    assert.ok(sw > h.indexOf('steerRefusal(') && sw < h.indexOf("if (entry.client.busyEnter === 'steering')"), String(sw));
    assert.match(h, /entry\.client\.steer\(entry\.cliSessionId, capImageRefsInText\(message\)\)/);
    const r = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'hooks', 'useAcp.ts'), 'utf8');
    assert.match(r, /capSteerText\?\.\(sent, sid\)/);
  });
});
