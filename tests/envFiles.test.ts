import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isEnvDirName, isInstallerName, isEnvPath, isProjectDir, scanEnvFiles, moveEnvEntries, envsDirFor, remoteEnvsDir, envTrashDirFor, envRuleText,
} from '../src/main/envFiles.ts';
import { walkSessionFiles, planUpload } from '../src/main/s3Sync.ts';
import { remoteContextBlock } from '../src/main/remoteContext.ts';

/*
  「.venv 和任何编程环境相关的东西都不要放在会话的 files 目录里」（2026-12-17）：本机 sessions/ 3.2 GB 里
  files/ 占 3.29 GB，大头是 .venv / node_modules / site-packages / 安装包。这些不备份、不算完整性、
  在会话里提示用户移到环境目录 ~/.kirolex/envs/<会话id>/。自动处理只限不备份 / 提示，不删用户文件。
*/
function tree(spec: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envf-'));
  for (const [rel, body] of Object.entries(spec)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  return root;
}
const posix = (rels: string[]) => rels.map((r) => r.split(path.sep).join('/')).sort();

test('名字表：环境目录按名字认，大小写不敏感', () => {
  for (const n of ['.venv', 'venv', 'env', 'node_modules', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'site-packages', 'cdk.out', '.next', '.turbo', '.gradle',
    'Node_Modules', '.VENV', 'Site-Packages', 'CDK.OUT']) {
    assert.equal(isEnvDirName(n, false), true, n);
  }
  for (const n of ['src', 'docs', 'out', 'environment', 'venvs-notes', 'my_env', 'node']) assert.equal(isEnvDirName(n, false), false, n);
});

test('target / build / dist 只在工程目录（有 package.json / pyproject）里才算', () => {
  for (const n of ['target', 'build', 'dist', 'Dist', 'BUILD']) {
    assert.equal(isEnvDirName(n, false), false, `${n} 不在工程里`);
    assert.equal(isEnvDirName(n, true), true, `${n} 在工程里`);
  }
  const root = tree({ 'web/package.json': '{}', 'py/pyproject.toml': '', 'plain/readme.md': '' });
  assert.equal(isProjectDir(path.join(root, 'web')), true);
  assert.equal(isProjectDir(path.join(root, 'py')), true);
  assert.equal(isProjectDir(path.join(root, 'plain')), false);
  assert.equal(isProjectDir(path.join(root, 'nope')), false);
});

test('安装包：*.pkg *.dmg *.msi *.exe，大小写不敏感；别的文件不算', () => {
  for (const n of ['AWSCLIV2.pkg', 'a.DMG', 'Setup.Msi', 'python-3.12.exe']) assert.equal(isInstallerName(n), true, n);
  for (const n of ['report.pdf', 'deck.pptx', 'exe.md', 'pkg', 'notes.pkg.txt']) assert.equal(isInstallerName(n), false, n);
});

test('路径判断：POSIX 和 Windows 分隔符都认，任一段命中就算', () => {
  assert.equal(isEnvPath('proj/node_modules/a/index.js'), true);
  assert.equal(isEnvPath('proj\\Node_Modules\\a\\index.js'), true);
  assert.equal(isEnvPath('C:\\Users\\me\\.kirolex\\sessions\\s1\\files\\.venv\\Scripts\\python.exe'), true);
  assert.equal(isEnvPath('downloads\\AWSCLIV2.PKG'), true);
  assert.equal(isEnvPath('out\\build\\result.csv'), false, 'build 不在工程里');
  assert.equal(isEnvPath('out\\build\\result.csv', (dir) => dir === 'out'), true, 'out 是工程 → build 算');
  assert.equal(isEnvPath('docs/report.md'), false);
});

test('同步：环境目录 / 安装包跳过，其余文件照常上传；dist 只在工程里跳过', () => {
  const home = tree({
    'sessions/s1/record.json': '{}',
    'sessions/s1/files/report.md': '#',
    'sessions/s1/files/.venv/pyvenv.cfg': 'x',
    'sessions/s1/files/.venv/lib/x.py': 'x',
    'sessions/s1/files/env/lib/y.py': 'x',
    'sessions/s1/files/Node_Modules/a.js': 'x',
    'sessions/s1/files/tool/.pytest_cache/v': 'x',
    'sessions/s1/files/tool/.next/x': 'x',
    'sessions/s1/files/tool/.turbo/x': 'x',
    'sessions/s1/files/web/package.json': '{}',
    'sessions/s1/files/web/src/app.ts': 'x',
    'sessions/s1/files/web/dist/bundle.js': 'x',
    'sessions/s1/files/web/build/out.js': 'x',
    'sessions/s1/files/rs/Cargo.toml': '',
    'sessions/s1/files/rs/target/debug/a': 'x',
    'sessions/s1/files/talk/dist/slides.pdf': 'x',     // 不是工程里的 dist —— 是产出，照传
    'sessions/s1/files/AWSCLIV2.pkg': 'x',
    'sessions/s1/files/setup.EXE': 'x',
  });
  const files = walkSessionFiles(home, path.join('sessions', 's1', 'files'));
  assert.deepEqual(posix(files), [
    'sessions/s1/files/report.md',
    'sessions/s1/files/rs/Cargo.toml',
    'sessions/s1/files/talk/dist/slides.pdf',
    'sessions/s1/files/web/package.json',
    'sessions/s1/files/web/src/app.ts',
  ]);
  const plan = planUpload(home, ['s1'], {});
  assert.deepEqual(posix(plan.upload), ['sessions/s1/files/report.md', 'sessions/s1/files/rs/Cargo.toml', 'sessions/s1/files/talk/dist/slides.pdf',
    'sessions/s1/files/web/package.json', 'sessions/s1/files/web/src/app.ts', 'sessions/s1/record.json']);
});

test('同步：跳过的环境条目可以数出来（catalog 用）', () => {
  const home = tree({
    'files/a.md': 'x',
    'files/.venv/pyvenv.cfg': 'x',
    'files/p/node_modules/x.js': 'x',
    'files/p/__pycache__/m.pyc': 'x',
    'files/AWSCLIV2.pkg': 'x',
  });
  const skipped: string[] = [];
  const got = walkSessionFiles(home, 'files', (rel) => skipped.push(rel));
  assert.deepEqual(posix(got), ['files/a.md']);
  assert.deepEqual(posix(skipped), ['files/.venv', 'files/AWSCLIV2.pkg', 'files/p/__pycache__', 'files/p/node_modules']);
});

test('提示里的大小统计：每个环境条目的字节数和文件数，合计', async () => {
  const files = tree({
    'a.md': 'hello',
    '.venv/pyvenv.cfg': '1234567890',
    '.venv/lib/site.py': '12345',
    'p/package.json': '{}',
    'p/node_modules/x/index.js': '1234',
    'p/dist/b.js': '12',
    'AWSCLIV2.pkg': '123',
  });
  const r = await scanEnvFiles(files);
  const byRel = Object.fromEntries(r.entries.map((e) => [e.rel.split(path.sep).join('/'), e]));
  assert.deepEqual(Object.keys(byRel).sort(), ['.venv', 'AWSCLIV2.pkg', 'p/dist', 'p/node_modules']);
  assert.equal(byRel['.venv'].bytes, 15);
  assert.equal(byRel['.venv'].files, 2);
  assert.equal(byRel['.venv'].kind, 'dir');
  assert.equal(byRel['AWSCLIV2.pkg'].bytes, 3);
  assert.equal(byRel['AWSCLIV2.pkg'].kind, 'file');
  assert.equal(byRel['p/node_modules'].bytes, 4);
  assert.equal(byRel['p/dist'].bytes, 2);
  assert.equal(r.bytes, 15 + 3 + 4 + 2);
  assert.equal(r.files, 5);
  /* files/ 不存在 → 空，不抛 */
  assert.deepEqual(await scanEnvFiles(path.join(files, 'nope')), { entries: [], bytes: 0, files: 0 });
});

test('移到环境目录：原位置不留东西，相对路径保持；不是环境条目的不动', async () => {
  const root = tree({
    'files/a.md': 'x',
    'files/.venv/pyvenv.cfg': 'cfg',
    'files/p/node_modules/x/index.js': 'js',
    'files/AWSCLIV2.pkg': 'pkg',
  });
  const filesDir = path.join(root, 'files');
  const envDir = path.join(root, 'envs', 's1');
  const r = moveEnvEntries(filesDir, envDir, ['.venv', path.join('p', 'node_modules'), 'AWSCLIV2.pkg', 'a.md', '../escape', path.join(root, 'files', 'a.md')]);
  assert.deepEqual(r.moved.map((m) => m.from.split(path.sep).join('/')).sort(), ['.venv', 'AWSCLIV2.pkg', 'p/node_modules']);
  assert.equal(r.failed.length, 3, '普通文件、跳出 files 的、绝对路径都拒绝');
  assert.equal(fs.existsSync(path.join(filesDir, '.venv')), false);
  assert.equal(fs.existsSync(path.join(filesDir, 'p', 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(filesDir, 'AWSCLIV2.pkg')), false);
  assert.equal(fs.existsSync(path.join(filesDir, 'a.md')), true, '普通文件不动');
  assert.equal(fs.readFileSync(path.join(envDir, '.venv', 'pyvenv.cfg'), 'utf-8'), 'cfg');
  assert.equal(fs.readFileSync(path.join(envDir, 'p', 'node_modules', 'x', 'index.js'), 'utf-8'), 'js');
  assert.equal(fs.readFileSync(path.join(envDir, 'AWSCLIV2.pkg'), 'utf-8'), 'pkg');
  /* 移完再扫一遍：files 里不再有环境条目 */
  assert.deepEqual((await scanEnvFiles(filesDir)).entries, []);
});

test('移到环境目录：目标已有同名的不覆盖，换个名字放', () => {
  const root = tree({ 'files/.venv/new': 'new', 'envs/s1/.venv/old': 'old' });
  const envDir = path.join(root, 'envs', 's1');
  const r = moveEnvEntries(path.join(root, 'files'), envDir, ['.venv']);
  assert.equal(r.moved.length, 1);
  assert.equal(fs.readFileSync(path.join(envDir, '.venv', 'old'), 'utf-8'), 'old', '原有的不被覆盖');
  assert.notEqual(r.moved[0].to, path.join(envDir, '.venv'));
  assert.equal(fs.readFileSync(path.join(r.moved[0].to, 'new'), 'utf-8'), 'new');
  assert.equal(fs.existsSync(path.join(root, 'files', '.venv')), false);
});

test('环境目录位置：本机 ~/.kirolex/envs/<id>，远端在缓存目录下；回收站位置不会被认成删除记录', () => {
  assert.equal(envsDirFor('/h', 's_1'), path.join('/h', '.kirolex', 'envs', 's_1'));
  assert.equal(remoteEnvsDir('/home/ec2-user', 's_1'), '/home/ec2-user/.cache/kirolex/envs/s_1');
  const t = envTrashDirFor('/h', 's_1', Date.parse('2026-12-17T01:02:03Z'));
  assert.equal(t, path.join('/h', '.kirolex', 'trash', 'envs-20261217-010203', 's_1'));
  assert.doesNotMatch(path.basename(path.dirname(t)), /__/);
});

test('注入规则：给出环境目录的实际路径和用法示例', () => {
  const s = envRuleText('/h/.kirolex/envs/s_1', '/h/.kirolex/sessions/s_1/files', path.posix.join);
  assert.match(s, /\/h\/\.kirolex\/envs\/s_1/);
  assert.match(s, /python -m venv/);
  assert.match(s, /--prefix/);
  assert.match(s, /NPM_CONFIG_CACHE/);
  assert.match(s, /PIP_CACHE_DIR/);
  assert.match(s, /node_modules/);
  assert.match(s, /安装包/);
});

test('远程会话说明：含远端环境目录规则、实际路径和本机那份', () => {
  const s = remoteContextBlock({
    hostLabel: 'ec2', remoteDir: '/home/u/.cache/kirolex/files-1', localDir: '/Users/me/.kirolex/sessions/s_1/files',
    filesDir: '/Users/me/.kirolex/sessions/s_1/files', envDir: '/home/u/.cache/kirolex/envs/s_1', localEnvDir: '/Users/me/.kirolex/envs/s_1',
    localPlatform: 'darwin',
  });
  assert.ok(s.includes('[编程环境] 硬规则'));
  assert.ok(s.includes('python -m venv /home/u/.cache/kirolex/envs/s_1/.venv'));
  assert.ok(s.includes('NPM_CONFIG_CACHE=/home/u/.cache/kirolex/envs/s_1/npm-cache'));
  assert.ok(s.includes('PIP_CACHE_DIR'));
  assert.ok(s.includes('npm install --prefix /home/u/.cache/kirolex/envs/s_1/'));
  assert.ok(s.includes('`/Users/me/.kirolex/envs/s_1`'), '本机那份环境目录也给出');
  /* 没给环境目录（老调用方）就不说这句 */
  assert.doesNotMatch(remoteContextBlock({ hostLabel: 'ec2', remoteDir: '/r', localDir: '/l' }), /编程环境/);
});
