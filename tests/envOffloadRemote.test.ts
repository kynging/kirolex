import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { verifyCloudCopy, offloadSession, offloadTrashDirFor, restoreOffloadedSession, type OffloadBucket } from '../src/main/sessionOffload.ts';
import { keyFor } from '../src/main/s3Sync.ts';
import { moveEnvEntries } from '../src/main/envFiles.ts';
import {
  listEnvEntries, remoteEnvTrashScript, parseRemoteEnvTrash, readRemoteEnvTrashPending, queueRemoteEnvTrash, flushRemoteEnvTrash,
} from '../src/main/envFiles.ts';

/*
  审查意见（第 2 轮）：
  1. 移到云端的完整性核对（verifyCloudCopy / offloadSession）也要排除编程环境 —— 它们不上传，之前会报「云端缺文件」。
     排除之后它们不能跟着本机目录进回收站（30 天后被清 = 删了用户文件），所以移之前先挪进 ~/.kirolex/envs/<id>/。
  2. 远程会话删除时，远端 ~/.cache/kirolex/envs/<id> 也进（远端的）回收站；连不上就记成待处理、下次再试，绝不直接删。
*/
const NOW = Date.parse('2026-12-17T00:00:00Z');
const OLD = NOW - 45 * 86400_000;
const md5 = (b: Buffer) => crypto.createHash('md5').update(b).digest('hex');
const mkHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'envoff-'));

function memBucket(): OffloadBucket & { data: Map<string, Buffer> } {
  const data = new Map<string, Buffer>();
  return {
    data,
    async list(prefix: string) {
      return [...data.keys()].filter((k) => k.startsWith(prefix)).sort().map((key) => ({ key, size: data.get(key)!.length, etag: md5(data.get(key)!) }));
    },
    async get(key: string) { return data.has(key) ? Buffer.from(data.get(key)!) : null; },
  } as any;
}

/** 本机一条会话，备份过的文件原样放进假桶；`local` 里的只在本机（= 同步时跳过的环境文件）。 */
function seed(home: string, b: ReturnType<typeof memBucket>, id: string, local: Record<string, string>) {
  const dir = path.join(home, 'sessions', id);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ schemaVersion: 1, id, title: 't', createdAt: OLD, updatedAt: OLD, profile: {} }));
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), `${JSON.stringify({ id: 'm1', role: 'user', content: 'hi', ts: OLD })}\n`);
  fs.writeFileSync(path.join(dir, 'files', 'out.txt'), 'deliverable');
  for (const rel of ['record.json', 'transcript.jsonl', path.join('files', 'out.txt')]) {
    b.data.set(keyFor('kx', path.join('sessions', id, rel)), fs.readFileSync(path.join(dir, rel)));
  }
  for (const [rel, body] of Object.entries(local)) {
    const abs = path.join(dir, 'files', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  return dir;
}

const ENV_LOCAL = {
  'env/dependency.py': 'x',
  '.venv/pyvenv.cfg': 'x',
  'web/package.json': '{}',
  'web/dist/bundle.js': 'x',
  'web/node_modules/a/index.js': 'x',
  'AWSCLIV2.pkg': 'x',
};

describe('移到云端的完整性核对不算编程环境', () => {
  test('verifyCloudCopy：files 里只在本机的环境文件不挡；web/package.json 这种普通文件照样要在云上', async () => {
    const home = mkHome(); const b = memBucket();
    const local = { ...ENV_LOCAL };
    seed(home, b, 's_a', local);
    /* package.json 不是环境文件：云上没有就该挡 */
    let v = await verifyCloudCopy(b, 'kx', home, 's_a');
    assert.equal(v.ok, false);
    assert.match((v as any).why, /package\.json is not in the cloud copy/);
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'web', 'package.json')), Buffer.from('{}'));
    v = await verifyCloudCopy(b, 'kx', home, 's_a');
    assert.equal(v.ok, true, (v as any).why);
    assert.equal((v as any).files, 4, '环境文件不计数');
  });

  test('verifyCloudCopy：云上老版本传过的环境文件（files/env/、工程里的 dist/）不算「云上多出来的」', async () => {
    const home = mkHome(); const b = memBucket();
    seed(home, b, 's_a', { 'web/package.json': '{}' });
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'web', 'package.json')), Buffer.from('{}'));
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'env', 'old.py')), Buffer.from('x'));
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'web', 'dist', 'old.js')), Buffer.from('x'));
    const v = await verifyCloudCopy(b, 'kx', home, 's_a');
    assert.equal(v.ok, true, (v as any).why);
    /* 不是环境文件的多余对象照旧挡 */
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'talk', 'dist', 'slides.pdf')), Buffer.from('x'));
    assert.equal((await verifyCloudCopy(b, 'kx', home, 's_a')).ok, false);
  });

  test('verifyCloudCopy：环境之外的本机独有文件照旧挡（压缩包、普通文件）', async () => {
    for (const rel of ['build.zip', 'notes/local-only.md']) {
      const home = mkHome(); const b = memBucket();
      seed(home, b, 's_a', { [rel]: 'local only' });
      assert.equal((await verifyCloudCopy(b, 'kx', home, 's_a')).ok, false, rel);
    }
  });

  test('自动移到云端不碰环境文件：files 里还有环境 → 这条不移，文件原样留在 files/，不进环境目录也不进回收站', async () => {
    const home = mkHome(); const b = memBucket();
    seed(home, b, 's_a', ENV_LOCAL);
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'web', 'package.json')), Buffer.from('{}'));
    const stateFile = path.join(home, 'off.json');
    const r = await offloadSession(b, { prefix: 'kx', home, id: 's_a', stateFile, now: NOW, lastActiveAt: OLD, recheck: () => null });
    assert.equal(r.ok, false);
    assert.match((r as any).why, /environment item/);
    const files = path.join(home, 'sessions', 's_a', 'files');
    for (const rel of Object.keys(ENV_LOCAL)) assert.equal(fs.existsSync(path.join(files, rel)), true, `${rel} 被动了`);
    assert.equal(fs.existsSync(path.join(home, 'envs')), false, '自动任务不该往环境目录搬');
    assert.equal(fs.existsSync(path.join(home, 'trash')), false, '不该进回收站');
    assert.equal(fs.existsSync(stateFile), false, '不该写占位');
  });

  test('用户点了「移到环境目录」之后 → 下一轮照常移到云端，环境文件留在环境目录（不进回收站）', async () => {
    const home = mkHome(); const b = memBucket();
    seed(home, b, 's_a', ENV_LOCAL);
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'web', 'package.json')), Buffer.from('{}'));
    const files = path.join(home, 'sessions', 's_a', 'files');
    const envDir = path.join(home, 'envs', 's_a');
    /* 按钮那条 IPC（acp:env-files-move）做的就是这一步 */
    const moved = moveEnvEntries(files, envDir, listEnvEntries(files));
    assert.equal(moved.failed.length, 0);
    const r = await offloadSession(b, { prefix: 'kx', home, id: 's_a', stateFile: path.join(home, 'off.json'), now: NOW, lastActiveAt: OLD, recheck: () => null });
    assert.equal(r.ok, true, (r as any).why);
    assert.equal(fs.existsSync(path.join(envDir, '.venv', 'pyvenv.cfg')), true);
    const trashed = offloadTrashDirFor(home, 's_a', NOW);
    assert.equal(fs.existsSync(path.join(trashed, 'files', 'web', 'package.json')), true);
    assert.equal(fs.existsSync(path.join(trashed, 'files', 'env')), false);
  });

  test('接线：只有用户点的那条 IPC 会搬环境文件；移到云端（自动任务）那一路不调 moveEnvEntries', () => {
    const src = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', ...p), 'utf8');
    assert.doesNotMatch(src('sessionOffload.ts'), /moveEnvEntries/);
    const M = src('index.ts');
    const calls = [...M.matchAll(/moveEnvEntries\(/g)].map((m) => m.index!);
    assert.equal(calls.length, 1, 'index.ts 里只该有一处调用');
    const h = M.indexOf("ipcMain.handle('acp:env-files-move'");
    assert.ok(h > 0 && calls[0] > h && calls[0] < h + 800, '唯一的调用在 acp:env-files-move 里');
  });

  test('listEnvEntries：和 scan 同一套口径，只列环境条目', () => {
    const home = mkHome(); const b = memBucket();
    const dir = seed(home, b, 's_a', ENV_LOCAL);
    const got = listEnvEntries(path.join(dir, 'files')).map((r) => r.split(path.sep).join('/')).sort();
    assert.deepEqual(got, ['.venv', 'AWSCLIV2.pkg', 'env', 'web/dist', 'web/node_modules']);
  });
});

describe('远程会话删除：远端环境目录进远端回收站', () => {
  test('脚本：只 mv 进 trash/envs-<时间>/，不 rm 环境目录；回收站 30 天后清', () => {
    const s = remoteEnvTrashScript([{ sessionId: 's_1', envDir: '/home/u/.cache/kirolex/envs/s_1' }], NOW);
    assert.match(s, /mv /);
    assert.match(s, /\/home\/u\/\.cache\/kirolex\/trash\/envs-20261217-000000/);
    assert.doesNotMatch(s, /rm -rf '\/home\/u\/\.cache\/kirolex\/envs/, '不能直接删环境目录');
    assert.match(s, /-mtime \+30/);
    assert.match(s, /KIROLEX_ENV_TRASH s_1/);
    assert.deepEqual(parseRemoteEnvTrash('noise\nKIROLEX_ENV_TRASH s_1\nKIROLEX_ENV_TRASH s_2\n'), ['s_1', 's_2']);
  });

  test('连不上 → 留在待处理里；连上了 → 处理完的划掉', async () => {
    const file = path.join(mkHome(), 'pending.json');
    queueRemoteEnvTrash(file, { sshHost: 'u@devbox', sessionId: 's_1', envDir: '/home/u/.cache/kirolex/envs/s_1', at: NOW });
    queueRemoteEnvTrash(file, { sshHost: 'u@other', sessionId: 's_2', envDir: '/home/u/.cache/kirolex/envs/s_2', at: NOW });
    queueRemoteEnvTrash(file, { sshHost: 'u@devbox', sessionId: 's_1', envDir: '/home/u/.cache/kirolex/envs/s_1', at: NOW }); // 重复不叠
    assert.equal(readRemoteEnvTrashPending(file).length, 2);

    const fail = await flushRemoteEnvTrash(file, 'u@devbox', async () => { throw new Error('ssh: connect timed out'); }, NOW);
    assert.equal(fail.done.length, 0);
    assert.match(fail.error || '', /timed out/);
    assert.equal(readRemoteEnvTrashPending(file).length, 2, '连不上时不能丢掉待处理');

    let ran = '';
    const ok = await flushRemoteEnvTrash(file, 'u@devbox', async (script) => { ran = script; return 'KIROLEX_ENV_TRASH s_1\n'; }, NOW);
    assert.deepEqual(ok.done, ['s_1']);
    assert.match(ran, /envs\/s_1/);
    assert.doesNotMatch(ran, /s_2/, '只处理这台机器的');
    assert.deepEqual(readRemoteEnvTrashPending(file).map((p) => p.sessionId), ['s_2']);
    /* 这台机器没有待处理的 → 不去连 */
    let called = false;
    await flushRemoteEnvTrash(file, 'u@devbox', async () => { called = true; return ''; }, NOW);
    assert.equal(called, false);
  });

  test('接线：purgeSession 对远程会话登记并尝试回收；远端清理时机（启动 / 定时 / 重连）重试', () => {
    const M = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    const purge = M.slice(M.indexOf('const purgeSession = async'), M.indexOf('const purgeSession = async') + 9000);
    assert.match(purge, /queueRemoteEnvTrash\(REMOTE_ENV_TRASH_PENDING_PATH/);
    assert.match(purge, /flushRemoteEnvTrashFor\(/);
    const sweep = M.slice(M.indexOf('async function sweepRemoteExecutors('), M.indexOf('async function sweepRemoteExecutors(') + 600);
    assert.match(sweep, /flushRemoteEnvTrashFor\(target/);
  });
});

describe('从云端恢复：老版本传过的环境文件不算完整性', () => {
  async function offloadedWithOldEnv() {
    const home = mkHome(); const b = memBucket();
    seed(home, b, 's_a', { 'web/package.json': '{}' });
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'web', 'package.json')), Buffer.from('{}'));
    const stateFile = path.join(home, 'off.json');
    const r = await offloadSession(b, { prefix: 'kx', home, id: 's_a', stateFile, now: NOW, lastActiveAt: OLD, recheck: () => null });
    assert.equal(r.ok, true, (r as any).why);
    /* 老版本传上去的环境对象（files/env、.venv、工程 web/ 里的 dist） */
    for (const rel of ['env/lib/x.py', '.venv/pyvenv.cfg', 'web/dist/bundle.js']) {
      b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', rel)), Buffer.from('old-env'));
    }
    return { home, b, stateFile };
  }

  test('环境对象下载失败 / 大小不符 → 普通会话照样恢复，凭据里不列它们', async () => {
    const { home, b, stateFile } = await offloadedWithOldEnv();
    const realGet = b.get.bind(b);
    (b as any).get = async (key: string) => {
      if (key.includes('/files/env/')) throw new Error('socket hang up');
      if (key.includes('/files/.venv/')) return null;
      if (key.includes('/files/web/dist/')) return Buffer.from('short');
      return realGet(key);
    };
    const r = await restoreOffloadedSession(b, { home, id: 's_a', stateFile, now: NOW + 1 });
    assert.equal(r.ok, true, (r as any).why);
    const dir = path.join(home, 'sessions', 's_a');
    assert.equal(fs.readFileSync(path.join(dir, 'files', 'out.txt'), 'utf-8'), 'deliverable');
    assert.equal(fs.existsSync(path.join(dir, 'files', 'web', 'dist', 'bundle.js')), false, '大小不符的不写');
  });

  test('环境对象下得到 → 尽量一起带回来（不丢老备份里的东西），但不进完成凭据', async () => {
    const { home, b, stateFile } = await offloadedWithOldEnv();
    /* 收尾前中断：凭据留在正式目录里 —— 模拟一下，确认凭据不列环境文件 */
    const r = await restoreOffloadedSession(b, { home, id: 's_a', stateFile, now: NOW + 1 });
    assert.equal(r.ok, true, (r as any).why);
    const dir = path.join(home, 'sessions', 's_a');
    assert.equal(fs.readFileSync(path.join(dir, 'files', 'env', 'lib', 'x.py'), 'utf-8'), 'old-env');
    assert.equal((r as any).files, 4, '只数普通文件');
  });

  test('非工程目录里的 dist 不是环境：下载失败照样挡', async () => {
    const { home, b, stateFile } = await offloadedWithOldEnv();
    b.data.set(keyFor('kx', path.join('sessions', 's_a', 'files', 'talk', 'dist', 'slides.pdf')), Buffer.from('pdf'));
    const realGet = b.get.bind(b);
    (b as any).get = async (key: string) => (key.includes('/files/talk/dist/') ? null : realGet(key));
    const r = await restoreOffloadedSession(b, { home, id: 's_a', stateFile, now: NOW + 1 });
    assert.equal(r.ok, false);
  });

  test('completeByMark：老凭据里列了环境文件、本机已经不在（或大小变了）→ 仍认作完整', async () => {
    const { home, b, stateFile } = await offloadedWithOldEnv();
    const dir = path.join(home, 'sessions', 's_a');
    /* 模拟「旧版本发布完、收尾前中断」：正式目录 + 老凭据（列了环境文件），环境文件已经不在了 */
    fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'record.json'), JSON.stringify({ schemaVersion: 1, id: 's_a', title: 't', createdAt: OLD, updatedAt: OLD, profile: {} }));
    fs.writeFileSync(path.join(dir, 'files', 'out.txt'), 'deliverable');
    fs.mkdirSync(path.join(dir, 'files', 'web'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'files', 'web', 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, '.offload-restore-complete.json'), JSON.stringify({ at: NOW, files: [
      { rel: 'record.json', size: fs.statSync(path.join(dir, 'record.json')).size },
      { rel: path.join('files', 'out.txt'), size: 11 },
      { rel: path.join('files', 'web', 'package.json'), size: 2 },
      { rel: path.join('files', 'env', 'lib', 'x.py'), size: 7 },
      { rel: path.join('files', 'web', 'dist', 'bundle.js'), size: 7 },
    ] }));
    let listed = false;
    const realList = b.list.bind(b);
    (b as any).list = async (p: string) => { listed = true; return realList(p); };
    const r = await restoreOffloadedSession(b, { home, id: 's_a', stateFile, now: NOW + 1 });
    assert.equal(r.ok, true, (r as any).why);
    assert.equal((r as any).alreadyLocal, true, '应认作上次已发布完，只补收尾');
    assert.equal(listed, false, '不该重新下载');
  });
});
