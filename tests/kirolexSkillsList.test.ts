/**
 * 机器人面板 Skills 页签上方的「KiroLex 里的 skill」只读列表。
 *
 * 数据来自 `skillSync.ts`（`listKirolexSkills` 的清单解析 / 同步状态 / 冲突副本 / 超限原因），
 * 界面这边只把它变成一行行要显示的东西（`kirolexSkillRows.ts`）。删除要先确认，确认之后才走
 * 同步模块的 `deleteLocalSkill`（写删除记录，下一轮同步云端那份进回收站）。
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listKirolexSkills, readSkillDeletions, SKILL_DELETIONS_FILE, SKILL_STATE_FILE, SKILL_CONFLICTS_DIR, SKILL_FILE_MAX } from '../src/main/skillSync.ts';
import { skillRows, deleteSkillConfirm, type KirolexSkillItem } from '../src/renderer/kirolexSkillRows.ts';
import { t as translate } from '../src/renderer/i18n.ts';
import { contentHash } from '../src/main/agentProfileSync.ts';

const zh = (k: string, v?: Record<string, string | number>) => translate('zh', k, v);
const en = (k: string, v?: Record<string, string | number>) => translate('en', k, v);

function home(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'kl-skills-ui-'));
  fs.mkdirSync(path.join(h, 'skills'), { recursive: true });
  return h;
}
function skill(h: string, name: string, files: Record<string, string | Buffer>): void {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(h, 'skills', name, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
}
/** 主进程 `kirolex-skills:list` 给渲染层的形状：同步模块的条目 + 来源仓库的浏览器地址 */
const asIpc = (items: ReturnType<typeof listKirolexSkills>, url: (s?: string) => string | null = (s) => (s && /^https?:/.test(s) ? s : null)): KirolexSkillItem[] =>
  items.map((i) => ({ ...i, sourceUrl: i.manifest.state === 'ok' ? url(i.manifest.manifest.source) : null }));

describe('列表数据（直接用同步模块的结果）', () => {
  test('清单正常：名字、来源仓库（可点）+ commit、入口文件、待上传', () => {
    const h = home();
    skill(h, 'aws-waf-rules-reviewer', {
      '.kirolex-skill.json': JSON.stringify({ schemaVersion: 1, name: 'aws-waf-rules-reviewer', source: 'https://github.com/chenghit/aws-waf-rules-reviewer', commit: '48625c3', entry: 'AGENTS.md' }),
      'AGENTS.md': '# waf\n',
    });
    const [r] = skillRows(asIpc(listKirolexSkills(h)), zh);
    assert.equal(r.name, 'aws-waf-rules-reviewer');
    assert.equal(r.sourceText, 'https://github.com/chenghit/aws-waf-rules-reviewer');
    assert.equal(r.sourceUrl, 'https://github.com/chenghit/aws-waf-rules-reviewer');
    assert.equal(r.commit, '48625c3');
    assert.equal(r.entry, 'AGENTS.md');
    assert.equal(r.manifestNote, null);
    assert.equal(r.status, 'pending');
    assert.equal(r.statusLabel, '待上传');
    assert.equal(r.lastSync, null);
    assert.equal(r.deletable, true);
  });

  test('已同步：显示最后同步时间', () => {
    const h = home();
    skill(h, 'a', { 'SKILL.md': 'x' });
    /* 用同步模块同一个摘要直接造一份「同步过、两边一样」的状态 */
    const hash = contentHash(Buffer.from('x'));
    const at = Date.UTC(2026, 11, 1, 8, 30);
    fs.writeFileSync(path.join(h, SKILL_STATE_FILE), JSON.stringify({ marks: { a: { 'SKILL.md': { localHash: hash, remoteHash: hash } } }, skills: { a: { lastSyncAt: at } } }));
    const [r] = skillRows(asIpc(listKirolexSkills(h)), zh);
    assert.equal(r.status, 'synced');
    assert.equal(r.statusLabel, '已同步');
    assert.equal(r.lastSync, new Date(at).toLocaleString());
    assert.equal(r.entry, 'SKILL.md', '没有清单：入口按默认 SKILL.md');
    assert.equal(r.manifestNote, '没有清单');
  });

  test('清单无效：写出哪里不对，来源 / commit 空着，照样能删', () => {
    const h = home();
    skill(h, 'bad', { '.kirolex-skill.json': '{ not json', 'SKILL.md': 'x' });
    const [r] = skillRows(asIpc(listKirolexSkills(h)), zh);
    assert.match(r.manifestNote!, /^清单无效：JSON 读不懂/);
    assert.equal(r.sourceText, null);
    assert.equal(r.sourceUrl, null);
    assert.equal(r.commit, null);
    assert.equal(r.entry, null);
    assert.equal(r.deletable, true);
  });

  test('冲突：状态是冲突，列出冲突副本位置', () => {
    const h = home();
    skill(h, 'c', { 'SKILL.md': 'mine' });
    const copy = path.join(h, 'skills', SKILL_CONFLICTS_DIR, '2026-12-01T00-00-00-000Z', 'c');
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(copy, 'SKILL.md'), 'theirs');
    const [r] = skillRows(asIpc(listKirolexSkills(h)), zh);
    assert.equal(r.status, 'conflict');
    assert.equal(r.statusLabel, '冲突');
    assert.deepEqual(r.conflictCopies, [copy]);
  });

  test('超限：状态写超限，带上同步模块给的原因', () => {
    const h = home();
    skill(h, 'big', { 'SKILL.md': 'x', 'blob.bin': Buffer.alloc(SKILL_FILE_MAX + 1) });
    const [r] = skillRows(asIpc(listKirolexSkills(h)), zh);
    assert.equal(r.status, 'too-big');
    assert.equal(r.statusLabel, '超限，不同步');
    assert.match(r.reason!, /blob\.bin .*超过单文件上限/);
  });

  test('名字不合规：不同步、不给删除按钮（同步模块的删除只收合规名字）', () => {
    const h = home();
    skill(h, 'bad name', { 'SKILL.md': 'x' });
    const [r] = skillRows(asIpc(listKirolexSkills(h)), zh);
    assert.equal(r.status, 'invalid-name');
    assert.equal(r.statusLabel, '名字不合规，不同步');
    assert.ok(r.reason);
    assert.equal(r.deletable, false);
  });

  test('英文界面没有中文残留（同步模块自己的原因 / 清单错误除外）', () => {
    const h = home();
    skill(h, 'a', { 'SKILL.md': 'x' });
    skill(h, 'b', { '.kirolex-skill.json': '[]' });
    for (const r of skillRows(asIpc(listKirolexSkills(h)), en)) {
      assert.doesNotMatch(r.statusLabel, /[一-鿿]/);
      if (r.name === 'a') assert.doesNotMatch(r.manifestNote!, /[一-鿿]/);
      if (r.name === 'b') assert.match(r.manifestNote!, /^Invalid manifest: /);
    }
  });
});

describe('删除前确认', () => {
  test('确认框说清楚：进云端回收站、其他电脑也会删；确认之前不删', () => {
    let ran = 0;
    const req = deleteSkillConfirm('aws-waf-rules-reviewer', true, zh, () => { ran += 1; });
    assert.equal(req.destructive, true);
    assert.match(req.message, /aws-waf-rules-reviewer/);
    assert.match(req.message, /回收站/);
    assert.match(req.message, /云端/);
    assert.match(req.message, /其他电脑/);
    assert.equal(ran, 0, '只是构造确认框，不能已经删了');
    req.onConfirm(false);
    assert.equal(ran, 1);
  });

  test('没开 S3 备份：说明只进本机回收站，开了备份之后才会传到云端', () => {
    const req = deleteSkillConfirm('a', false, zh, () => {});
    assert.match(req.message, /本机/);
    assert.match(req.message, /没开/);
  });

  test('确认之后走同步模块：本机那份进 trash，记下删除', async () => {
    const { deleteLocalSkill } = await import('../src/main/skillSync.ts');
    const h = home();
    skill(h, 'gone', { 'SKILL.md': 'x' });
    const req = deleteSkillConfirm('gone', true, zh, () => { deleteLocalSkill(h, 'gone', 1234); });
    req.onConfirm(false);
    assert.equal(fs.existsSync(path.join(h, 'skills', 'gone')), false);
    assert.deepEqual(readSkillDeletions(path.join(h, SKILL_DELETIONS_FILE)), { gone: 1234 });
    assert.deepEqual(listKirolexSkills(h), []);
  });
});

describe('接线（源码断言）', () => {
  const MAIN = fs.readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
  const PRELOAD = fs.readFileSync(new URL('../src/main/preload.ts', import.meta.url), 'utf8');
  const LIST = fs.readFileSync(new URL('../src/renderer/components/KirolexSkillsList.tsx', import.meta.url), 'utf8');
  const PANEL = fs.readFileSync(new URL('../src/renderer/components/KiroConfigPanel.tsx', import.meta.url), 'utf8');
  const handler = (ch: string) => {
    const at = MAIN.indexOf(`ipcMain.handle('${ch}'`);
    assert.ok(at >= 0, `${ch} 有 handler`);
    return MAIN.slice(at, MAIN.indexOf('\n  });', at));
  };

  test('列表数据来自同步模块，不另写扫描', () => {
    const h = handler('kirolex-skills:list');
    assert.match(h, /listKirolexSkills\(KIROLEX_HOME\)/);
    assert.match(h, /sourceBrowseUrl\(/);
    assert.doesNotMatch(h, /readdirSync|scanSkillDir|listSkillDirs/);
  });

  test('删除走同步模块的 deleteLocalSkill（写删除记录、下一轮云端进回收站）', () => {
    const h = handler('kirolex-skills:delete');
    assert.match(h, /deleteLocalSkill\(KIROLEX_HOME, /);
    assert.doesNotMatch(h, /rmSync|rimraf|unlink/);
  });

  test('打开 skill 文件夹', () => {
    assert.match(handler('kirolex-skills:open-dir'), /shell\.openPath\(/);
  });

  test('preload 暴露三条通道', () => {
    for (const ch of ['kirolex-skills:list', 'kirolex-skills:delete', 'kirolex-skills:open-dir']) assert.ok(PRELOAD.includes(`'${ch}'`), ch);
  });

  test('界面：删除按钮先弹确认，确认里才调删除', () => {
    assert.match(LIST, /setConfirm\(deleteSkillConfirm\(/);
    assert.match(LIST, /<ConfirmDialog /);
    /* 真正的删除只出现在交给确认框的回调里 */
    const calls = [...LIST.matchAll(/kirolexSkillsDelete\(/g)];
    assert.equal(calls.length, 1);
    assert.match(LIST, /deleteSkillConfirm\([^;]*\(\) => void remove\(/);
  });

  test('只加在 Skills 页签上，其余页签不变', () => {
    assert.match(PANEL, /\/skills\$\/\.test\(category\.id\)/);
    assert.match(PANEL, /<KirolexSkillsList \/>/);
  });
});

