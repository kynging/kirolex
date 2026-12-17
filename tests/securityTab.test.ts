import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { detectDiskEncryption, parseFdesetup, parseManageBde, parseWinPs } from '../src/main/diskEncryption.ts';
import { needsCloudCheck, s3EncSummary } from '../src/renderer/securityStatus.ts';
import { t } from '../src/renderer/i18n.ts';

/*
 * 设置 → 🔒 安全（2026-12-17）：「本机的加密和安全还需要作为一个单独的 tab 显示在设置中。
 * 此外设置中开关应该改为其他功能并永远放在最右边的标签中。」
 */

const read = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', ...p), 'utf8');
const D = read('src', 'renderer', 'components', 'SettingsDialog.tsx');
const tabOrder = () => Array.from(D.slice(D.indexOf('const TABS'), D.indexOf('];', D.indexOf('const TABS'))).matchAll(/id: '([a-z]+)'/g)).map((m) => m[1]);
/** `{tab === '<id>' && …}` 那几段的源码（同一个 id 可能有好几段） */
const tabBlocks = (id: string): string => {
  const parts: string[] = [];
  const marker = `{tab === '${id}' && `;
  let at = D.indexOf(marker);
  while (at >= 0) {
    const next = D.indexOf('{tab === ', at + marker.length);
    parts.push(D.slice(at, next < 0 ? undefined : next));
    at = D.indexOf(marker, at + marker.length);
  }
  return parts.join('\n');
};

describe('页签顺序 + 改名', () => {
  test('外观 → 会话 → 用量 → 机器 → 安全 → 其他功能', () => {
    assert.deepEqual(tabOrder(), ['appearance', 'session', 'usage', 'machines', 'security', 'switches']);
  });
  test('「其他功能」永远是最右边一个（以后新增的页签插在它前面）', () => {
    assert.equal(tabOrder().at(-1), 'switches');
    assert.match(D, /\{ id: 'switches', label: '⚙️ Other' \}/);
    assert.equal(t('zh', '⚙️ Other'), '⚙️ 其他功能');
    assert.equal(t('zh', '🔒 Security'), '🔒 安全');
    assert.ok(!D.includes("'🧪 Switches'"), '旧名字不再出现在标签栏');
  });
  test('凭证脱敏从会话页搬到安全页', () => {
    assert.ok(!tabBlocks('session').includes('<RedactSettings'), '会话页不再渲染 RedactSettings');
    assert.ok(tabBlocks('security').includes('<RedactSettings'), '安全页渲染 RedactSettings');
    assert.ok(tabBlocks('security').includes('<SecuritySettings'), '安全页渲染状态区');
    assert.equal(D.match(/<RedactSettings/g)?.length, 1);
  });
  test('外部指定的 initialTab 仍然有效（机器页 / 旧 id switches）', () => {
    assert.match(D, /useState<SettingsTab>\(initialTab \|\| 'appearance'\)/);
    const A = read('src', 'renderer', 'App.tsx');
    assert.match(A, /setSettingsTab\('machines'\)/);
  });
});

describe('安全页：打开备份设置', () => {
  test('按钮关掉设置、打开 ☁️ 备份对话框并停在设置页签', () => {
    const S = read('src', 'renderer', 'components', 'SecuritySettings.tsx');
    assert.match(S, /onOpenBackupConfig/);
    const A = read('src', 'renderer', 'App.tsx');
    assert.match(A, /onOpenBackupConfig=\{\(\) => \{ setThemePreview\(null\); setShowSettings\(false\); setBackupTab\('settings'\); setShowBackup\(true\); \}\}/);
    assert.match(A, /<BackupDialog initialTab=\{backupTab\}/);
    const B = read('src', 'renderer', 'components', 'BackupDialog.tsx');
    assert.match(B, /useState<'sync' \| 'restore' \| 'trash' \| 'settings'>\(initialTab \|\| 'sync'\)/);
    assert.match(B, /const tabTouched = useRef\(!!initialTab\)/);
  });
  test('配置凭证状态复用 s3:get-config 的 plainSecrets', () => {
    const S = read('src', 'renderer', 'components', 'SecuritySettings.tsx');
    assert.match(S, /getS3Config/);
    assert.match(S, /plainSecrets/);
    assert.match(S, /s3EncStatus\?\.\(false\)/, '先读本机缓存');
    /* 缓存里云端状态未知时才做一次只读云端检查（新电脑还没同步过）；查不到不会被当成「未开启」 */
    assert.match(S, /needsCloudCheck\(st\)\) \{\s*try \{ st = \(await api\(\)\?\.s3EncStatus\?\.\(true\)\) \|\| st; \}/);
  });
});

describe('S3 加密一句话状态', () => {
  const base = { hasKey: false, cloud: 'unknown' as const, gate: 'off' as const, keyError: '' };
  test('没配备份 / 加载中', () => {
    assert.equal(s3EncSummary(false, base), 'not-configured');
    assert.equal(s3EncSummary(true, null), 'loading');
  });
  test('未开启 / 已开启 / 本机缺密钥 / 有问题', () => {
    assert.equal(s3EncSummary(true, { ...base, cloud: 'none' }), 'off');
    assert.equal(s3EncSummary(true, { ...base, hasKey: true, gate: 'on' }), 'on');
    assert.equal(s3EncSummary(true, { ...base, gate: 'need-key' }), 'need-key');
    assert.equal(s3EncSummary(true, { ...base, cloud: 'match' }), 'need-key');
    assert.equal(s3EncSummary(true, { ...base, hasKey: true, gate: 'mismatch' }), 'problem');
    assert.equal(s3EncSummary(true, { ...base, hasKey: true, gate: 'needs-migration' }), 'problem');
    assert.equal(s3EncSummary(true, { ...base, hasKey: true, gate: 'on', keyError: 'x' }), 'problem');
  });
});

describe('新电脑还没同步过，连上一个已加密的备份', () => {
  /* 刚启动：缓存里 cloud = unknown、gate 初始是 off、本机没有密钥 */
  const fresh = { hasKey: false, cloud: 'unknown' as const, gate: 'off' as const, keyError: '' };
  test('缓存里云端未知 → 要做只读云端检查，且未知不当成「未开启」', () => {
    assert.equal(needsCloudCheck(fresh), true);
    assert.notEqual(s3EncSummary(true, fresh), 'off');
    assert.equal(s3EncSummary(true, fresh), 'unknown');
  });
  test('查过云端：已加密（本机无钥 → mismatch）= 本机缺密钥；没加密（none）= 未开启', () => {
    assert.equal(s3EncSummary(true, { ...fresh, cloud: 'mismatch' }), 'need-key');
    assert.equal(s3EncSummary(true, { ...fresh, cloud: 'none' }), 'off');
  });
  test('已知状态不再查云端', () => {
    assert.equal(needsCloudCheck({ ...fresh, cloud: 'none' }), false);
    assert.equal(needsCloudCheck({ ...fresh, cloud: 'mismatch' }), false);
    assert.equal(needsCloudCheck({ ...fresh, gate: 'need-key' }), false);
    assert.equal(needsCloudCheck({ ...fresh, hasKey: true }), false);
    assert.equal(needsCloudCheck(null), false);
  });
  test('中英文文案', () => {
    assert.equal(t('zh', 'Cannot confirm (could not reach the cloud backup)'), '无法确认（连不上云端备份）');
  });
});

describe('磁盘加密检测（只读、不提权）', () => {
  test('macOS fdesetup', () => {
    assert.deepEqual(parseFdesetup('FileVault is On.\n'), { state: 'on', via: 'FileVault', detail: '' });
    assert.deepEqual(parseFdesetup('FileVault is Off.\n'), { state: 'off', via: 'FileVault', detail: '' });
    assert.equal(parseFdesetup('Encryption in progress: Percent completed = 12').state, 'on');
    assert.equal(parseFdesetup('').state, 'unknown');
  });
  test('Windows PowerShell：Get-BitLockerVolume 优先，被拒时看 Shell 属性', () => {
    assert.equal(parseWinPs('BLV:On\nSHELL:2')?.state, 'on');
    assert.equal(parseWinPs('BLV:Off\nSHELL:1')?.state, 'off');
    assert.equal(parseWinPs('BLV:ERR\nSHELL:1')?.state, 'on');
    assert.equal(parseWinPs('BLV:ERR\nSHELL:3')?.detail, 'encrypting');
    assert.equal(parseWinPs('BLV:ERR\nSHELL:2')?.state, 'off');
    assert.equal(parseWinPs('BLV:ERR\nSHELL:5')?.detail, 'suspended');
    assert.equal(parseWinPs('BLV:ERR\nSHELL:0'), null);
    assert.equal(parseWinPs('BLV:ERR\nSHELL:'), null);
  });
  test('manage-bde 英文 / 中文', () => {
    assert.equal(parseManageBde('    Protection Status:    Protection On')?.state, 'on');
    assert.equal(parseManageBde('    Protection Status:    Protection Off')?.state, 'off');
    assert.equal(parseManageBde('    保护状态:    保护已打开')?.state, 'on');
    assert.equal(parseManageBde('ERROR: An attempt to access a required resource was denied.'), null);
  });
  test('命令被拒 / 不存在 / 其他平台 → unknown，不抛', async () => {
    const deny = async () => { throw new Error('Access denied'); };
    assert.equal((await detectDiskEncryption('win32', deny)).state, 'unknown');
    assert.equal((await detectDiskEncryption('darwin', deny)).state, 'unknown');
    assert.equal((await detectDiskEncryption('linux', deny)).state, 'unknown');
    const calls: string[] = [];
    const r = await detectDiskEncryption('win32', async (f) => { calls.push(f); return f === 'manage-bde' ? 'Protection On' : 'BLV:ERR\nSHELL:0'; });
    assert.deepEqual(calls, ['powershell.exe', 'manage-bde']);
    assert.equal(r.state, 'on');
  });
  test('主进程接线：IPC 只读，跑命令走异步 execFile（不阻塞主进程）', () => {
    const M = read('src', 'main', 'index.ts');
    assert.match(M, /ipcMain\.handle\('security:disk-encryption', \(\) => detectDiskEncryption\(process\.platform, \(file, args\) => execFileText\(file, args, \{ timeout: 10000, windowsHide: true \}\)\)\)/);
    const P = read('src', 'main', 'preload.ts');
    assert.match(P, /diskEncryptionStatus: \(\) => ipcRenderer\.invoke\('security:disk-encryption'\)/);
  });
});
