import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isForeignLocalDir, localizeRecordLocalDir, sessionLocalCwd, type LocalCwdDeps } from '../src/main/sessionLocalDir.ts';
import { callWakeTool, type WakeHost } from '../src/main/wakeTools.ts';
import { BgJobManager } from '../src/main/bgJobs.ts';

/**
 * 「从 Mac 迁过来的会话，checkCommand 在 Windows 上报 工作目录不存在：/Users/keyinan/.kirolex/sessions/<id>/files」（2026-12-07）。
 *
 * 守的是：bg_run / watch / checkCommand / 在本机重跑的 cwd 一律是本机这条会话的 files/，不读 record.localDir
 * （会话没 attach 时以前就是取了记录里那条 Mac 路径）；目录不存在就建出来 + warn；同步 / 恢复时别的电脑的 localDir 改成本机的。
 */

const SID = 's_1792550941538_1eubnn';
const MAC_DIR = `/Users/keyinan/.kirolex/sessions/${SID}/files`;

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

/** 一个临时「家目录」：files/ 还不存在（重启后没 attach 过、files/ 从没建过）；记录里是 Mac 路径 */
function machine() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-localdir-'));
  roots.push(home);
  const records = new Map<string, { localDir?: string }>([[SID, { localDir: MAC_DIR }]]);
  const warns: string[] = [];
  const filesDir = (id: string) => path.join(home, '.kirolex', 'sessions', id, 'files');
  const deps: LocalCwdDeps = {
    filesDir,
    exists: (d) => fs.existsSync(d),
    ensure: (_id, d) => { fs.mkdirSync(d, { recursive: true }); },
    warn: (m) => { warns.push(m); },
  };
  return { home, records, warns, filesDir, deps };
}

describe('本机 cwd 不看 record.localDir', () => {
  test('记录里是 /Users/… 且会话没 attach：cwd = 本机 files/，不存在就建出来并 warn 一行', () => {
    const m = machine();
    const cwd = sessionLocalCwd(SID, m.deps);
    assert.equal(cwd, m.filesDir(SID));
    assert.notEqual(cwd, m.records.get(SID)!.localDir);
    assert.ok(fs.existsSync(cwd), 'files/ 被建出来了');
    assert.equal(m.warns.length, 1);
    assert.match(m.warns[0], new RegExp(SID));
    /* 第二次目录已在：不再 warn */
    sessionLocalCwd(SID, m.deps);
    assert.equal(m.warns.length, 1);
  });

  test('bg_run：交给后台任务的 cwd 是本机 files/（不是记录里的 Mac 路径，也不是传进来的 workdir）', async () => {
    const m = machine();
    const started: any[] = [];
    const host = {
      bg: { start: (input: any) => { started.push(input); return { ok: true, job: { jobId: 'bg_1', label: input.label } }; } },
      cwdFor: (sid: string, _fallback: string) => sessionLocalCwd(sid, m.deps),
    } as unknown as WakeHost;
    const r = await callWakeTool('bg_run', { command: 'echo hi', label: 'x' }, SID, MAC_DIR, host);
    assert.ok(!r.isError, r.text);
    assert.equal(started[0].cwd, m.filesDir(SID));
    assert.ok(fs.existsSync(started[0].cwd));
  });

  test('checkCommand：真起进程跑，cwd 就是本机 files/（以前是「工作目录不存在：/Users/…」）', async () => {
    const m = machine();
    const bg = new BgJobManager({ wake: () => {}, note: () => {}, changed: () => {}, log: () => {} });
    try {
      const r = await bg.runCheck({
        sessionId: SID,
        command: `"${process.execPath}" -e "console.log(process.cwd())"`,
        cwd: sessionLocalCwd(SID, m.deps),
        timeoutMs: 300_000,
      });
      assert.equal(r.status, 'exited', JSON.stringify(r));
      assert.equal(r.status === 'exited' && r.code, 0);
      assert.equal(fs.realpathSync(r.output.trim()).toLowerCase(), fs.realpathSync(m.filesDir(SID)).toLowerCase());
    } finally {
      await bg.stopAll();
    }
  });
});

describe('同步 / 恢复：别的电脑的 localDir 改成本机的', () => {
  const winFiles = `C:\\Users\\kyn\\.kirolex\\sessions\\${SID}\\files`;
  const macFiles = `/Users/kyn/.kirolex/sessions/${SID}/files`;
  const none = () => false;

  test('另一种系统的绝对路径算别的电脑的', () => {
    assert.equal(isForeignLocalDir(MAC_DIR, SID, { platform: 'win32', localFilesDir: winFiles, exists: none }), true);
    assert.equal(isForeignLocalDir('C:\\work\\repo', SID, { platform: 'darwin', localFilesDir: macFiles, exists: none }), true);
    assert.equal(isForeignLocalDir('\\\\nas\\share', SID, { platform: 'linux', localFilesDir: macFiles, exists: none }), true);
  });

  test('同一种系统：本机不存在、且是某台电脑 .kirolex/sessions/<这条>/files 才算', () => {
    const other = `/Users/someone-else/.kirolex/sessions/${SID}/files`;
    assert.equal(isForeignLocalDir(other, SID, { platform: 'darwin', localFilesDir: macFiles, exists: none }), true);
    assert.equal(isForeignLocalDir(other, SID, { platform: 'darwin', localFilesDir: macFiles, exists: () => true }), false);
    /* 别的会话的 files/、一个普通项目目录：不动 */
    assert.equal(isForeignLocalDir('/Users/kyn/.kirolex/sessions/s_other/files', SID, { platform: 'darwin', localFilesDir: macFiles, exists: none }), false);
    assert.equal(isForeignLocalDir('/Users/kyn/code/repo', SID, { platform: 'darwin', localFilesDir: macFiles, exists: none }), false);
  });

  test('本机自己的 files/、空、~ 不算', () => {
    assert.equal(isForeignLocalDir(winFiles, SID, { platform: 'win32', localFilesDir: winFiles, exists: none }), false);
    assert.equal(isForeignLocalDir(winFiles.replace(/\\/g, '/') + '/', SID, { platform: 'win32', localFilesDir: winFiles, exists: none }), false);
    assert.equal(isForeignLocalDir('', SID, { platform: 'win32', localFilesDir: winFiles, exists: none }), false);
    assert.equal(isForeignLocalDir('~', SID, { platform: 'win32', localFilesDir: winFiles, exists: none }), false);
    assert.equal(isForeignLocalDir(undefined, SID, { platform: 'win32', localFilesDir: winFiles, exists: none }), false);
  });

  test('localizeRecordLocalDir：改成本机 files/、返回原路径；不是别人的就原样返回', () => {
    const rec = { id: SID, title: 't', localDir: MAC_DIR };
    const r = localizeRecordLocalDir(rec, SID, { platform: 'win32', localFilesDir: winFiles, exists: none });
    assert.equal(r.rec.localDir, winFiles);
    assert.equal(r.rec.title, 't');
    assert.equal(r.from, MAC_DIR);
    assert.equal(rec.localDir, MAC_DIR, '不改调用方那份');
    const mine = { id: SID, localDir: winFiles };
    const same = localizeRecordLocalDir(mine, SID, { platform: 'win32', localFilesDir: winFiles, exists: none });
    assert.equal(same.rec, mine);
    assert.equal(same.from, '');
  });
});

describe('接线（index.ts / sessionStore.ts）', () => {
  const MAIN = fs.readFileSync(path.join(import.meta.dirname, '../src/main/index.ts'), 'utf-8');
  const STORE = fs.readFileSync(path.join(import.meta.dirname, '../src/main/sessionStore.ts'), 'utf-8');

  test('wakeHost.cwdFor 走 sessionLocalCwd（不读 record.localDir / sessionClients 的 localDir）', () => {
    const line = MAIN.split('\n').find((l) => /^\s*cwdFor: /.test(l)) || '';
    assert.match(line, /sessionLocalCwd\(sessionId, localCwdDeps\)/);
    assert.doesNotMatch(line, /readRecord|localDir/);
    assert.match(MAIN, /filesDir: \(id\) => localDirOrSessionDir\(id\)/);
  });

  test('checkCommand 和「在本机重新运行」都经 wakeHost.cwdFor', () => {
    assert.match(MAIN, /command: String\(s\.spec\.checkCommand\),\s*cwd: wakeHost\.cwdFor\(s\.sessionId, os\.homedir\(\)\)/);
    assert.match(MAIN, /function bgLocalCwd\(sid: string\): string \{\s*return wakeHost\.cwdFor\(sid, os\.homedir\(\)\);/);
  });

  test('同步 / 恢复写记录那道关把别的电脑的 localDir 改成本机的', () => {
    const fn = STORE.slice(STORE.indexOf('export function writeRecordKeepUpdatedAt('), STORE.indexOf('export function readRecord('));
    assert.match(fn, /localizeLocalDir\(rec\)/);
  });
});
