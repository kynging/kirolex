import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { dbRowState, fmtBytes, needsCloudCheck, s3EncSummary } from '../src/renderer/securityStatus.ts';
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
describe('安全页：逐项列出 KiroLex 自己的文件和数据库加没加密（不再查磁盘加密）', () => {
  const S = read('src', 'renderer', 'components', 'SecuritySettings.tsx');
  test('两个库一行一项：已加密 / 未加密（含原因）、大小、最后落盘', () => {
    assert.match(S, /localDataSecurity/);
    assert.match(S, /dbRow\('index\.db', local\.index/);
    assert.match(S, /local\.sync\.map/);
    assert.match(S, /fmtBytes\(info\.bytes\)/);
    assert.match(S, /lastFlushAt/);
    assert.match(S, /safe-storage-unavailable/);
    const P = read('src', 'main', 'preload.ts');
    assert.match(P, /localDataSecurity: \(\) => ipcRenderer\.invoke\('security:local-data'\)/);
    const M = read('src', 'main', 'index.ts');
    assert.match(M, /ipcMain\.handle\('security:local-data'/);
  });
  test('会话记录 / history.md / 记忆 / 日志 / config.json：明文，注明写入前脱敏，链到同页的脱敏设置', () => {
    for (const k of ['transcript.jsonl', 'history.md', "'memory'", "'logs'", "'config.json'"]) assert.ok(S.includes(k), k);
    assert.match(S, /t\('Plain text'\)/);
    assert.match(S, /t\('credentials are masked before writing'\)/);
    assert.match(S, /querySelector<HTMLElement>\('\[data-testid="redact-settings"\]'\)/);
    assert.equal(t('zh', 'credentials are masked before writing'), '写入前做凭证脱敏');
    assert.equal(t('zh', 'Encrypted'), '已加密');
    assert.equal(t('zh', 'Not encrypted'), '未加密');
  });
  test('配置凭证、S3 备份加密那两栏还在', () => {
    assert.match(S, /security-config-secrets/);
    assert.match(S, /security-s3/);
  });
  test('行状态', () => {
    assert.equal(dbRowState({ kind: 'encrypted', bytes: 10, lastFlushAt: 1 }, true), 'encrypted');
    assert.equal(dbRowState({ kind: 'plain', bytes: 10, lastFlushAt: 1 }, false), 'plain-no-key');
    assert.equal(dbRowState({ kind: 'plain', bytes: 10, lastFlushAt: 1 }, true), 'plain-pending');
    assert.equal(dbRowState({ kind: 'missing', bytes: 0, lastFlushAt: 0 }, true), 'missing');
    assert.equal(dbRowState(null, true), 'missing');
    assert.equal(dbRowState({ kind: 'unknown', bytes: 3, lastFlushAt: 1 }, true), 'unreadable');
    assert.equal(fmtBytes(111 * 1024 * 1024), '111.0 MB');
  });
});

describe('磁盘加密检测已经整个去掉', () => {
  test('仓库里（src / tests / 文档）不再有磁盘加密检测的代码和文案', () => {
    /* 词拼起来写，免得这条测试自己就命中 */
    const words = ['disk' + 'Encryption', 'File' + 'Vault', 'Bit' + 'Locker', 'fde' + 'setup', 'manage' + '-bde', 'security:' + 'disk-encryption'];
    const root = path.join(import.meta.dirname, '..');
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'dist', 'release', 'out', '.git', '.agent-board'].includes(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx|md|json|css|mjs|js)$/.test(e.name) && e.name !== 'package-lock.json') {
          const txt = fs.readFileSync(p, 'utf8');
          for (const w of words) if (txt.includes(w)) hits.push(`${path.relative(root, p)}: ${w}`);
        }
      }
    };
    for (const d of ['src', 'tests']) walk(path.join(root, d));
    for (const f of fs.readdirSync(root)) if (f.endsWith('.md')) { const txt = fs.readFileSync(path.join(root, f), 'utf8'); for (const w of words) if (txt.includes(w)) hits.push(`${f}: ${w}`); }
    assert.deepEqual(hits, []);
    assert.equal(fs.existsSync(path.join(root, 'src', 'main', 'disk' + 'Encryption.ts')), false);
  });
});
