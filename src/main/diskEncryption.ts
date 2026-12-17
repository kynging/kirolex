/**
 * **本机磁盘加密是否开启**（设置 → 🔒 安全，2026-12-17）。只读、不提权：
 *
 * - macOS：`fdesetup status`（普通用户就能跑）→「FileVault is On / Off」；
 * - Windows：一次 PowerShell 先试 `Get-BitLockerVolume`（要管理员，普通用户会被拒），再试 Shell 的
 *   `System.Volume.BitLockerProtection` 属性（普通用户可读）；都没结论再试 `manage-bde -status C:`；
 * - 其他平台 / 命令被拒 / 超时：`unknown`（界面显示「无法检测」），不报错。
 *
 * 解析是纯函数；跑命令由调用方注入（测试用假的）。
 */

export type DiskEncState = 'on' | 'off' | 'unknown';

export interface DiskEncStatus {
  state: DiskEncState;
  /** 用什么查到的：FileVault / BitLocker；查不到时为空 */
  via: string;
  /** 补充说明（加密中、查不到的原因等），可为空 */
  detail: string;
}

export type RunCommand = (file: string, args: string[]) => Promise<string>;

const unknown = (detail: string): DiskEncStatus => ({ state: 'unknown', via: '', detail });

export function parseFdesetup(out: string): DiskEncStatus {
  const s = String(out || '');
  if (/FileVault is On/i.test(s)) return { state: 'on', via: 'FileVault', detail: '' };
  if (/Encryption in progress/i.test(s)) return { state: 'on', via: 'FileVault', detail: 'encrypting' };
  if (/FileVault is Off/i.test(s)) return { state: 'off', via: 'FileVault', detail: '' };
  return unknown(s.trim().split('\n')[0] || '');
}

/** 下面 PowerShell 片段的输出：`BLV:On|Off|Unknown|ERR` 一行 + `SHELL:<数字>|ERR` 一行。 */
export const WIN_PS_SCRIPT = [
  "try { $v = Get-BitLockerVolume -MountPoint 'C:' -ErrorAction Stop; 'BLV:' + $v.ProtectionStatus } catch { 'BLV:ERR' }",
  "try { 'SHELL:' + (New-Object -ComObject Shell.Application).NameSpace('C:').Self.ExtendedProperty('System.Volume.BitLockerProtection') } catch { 'SHELL:ERR' }",
].join('; ');

export function parseWinPs(out: string): DiskEncStatus | null {
  const s = String(out || '');
  const blv = /BLV:(\w*)/.exec(s)?.[1] || '';
  if (/^On$/i.test(blv)) return { state: 'on', via: 'BitLocker', detail: '' };
  if (/^Off$/i.test(blv)) return { state: 'off', via: 'BitLocker', detail: '' };
  /* System.Volume.BitLockerProtection：1 开 / 3 加密中 / 6 开（已锁）；2 关 / 4 解密中 / 5 已暂停；0 或空 = 不支持 / 读不到 */
  const shell = /SHELL:(\d*)/.exec(s)?.[1] || '';
  if (shell === '1' || shell === '6') return { state: 'on', via: 'BitLocker', detail: '' };
  if (shell === '3') return { state: 'on', via: 'BitLocker', detail: 'encrypting' };
  if (shell === '2' || shell === '4' || shell === '5') return { state: 'off', via: 'BitLocker', detail: shell === '5' ? 'suspended' : '' };
  return null;
}

/** `manage-bde -status C:` 的输出（英文 / 中文系统）。权限不够时它只打一行错误 → null。 */
export function parseManageBde(out: string): DiskEncStatus | null {
  const s = String(out || '');
  if (/Protection On|保护已打开|保护启用/i.test(s)) return { state: 'on', via: 'BitLocker', detail: '' };
  if (/Protection Off|保护已关闭|保护关闭/i.test(s)) return { state: 'off', via: 'BitLocker', detail: '' };
  return null;
}

export async function detectDiskEncryption(platform: string, run: RunCommand): Promise<DiskEncStatus> {
  if (platform === 'darwin') {
    try { return parseFdesetup(await run('fdesetup', ['status'])); } catch (err: any) { return unknown(firstLine(err)); }
  }
  if (platform === 'win32') {
    let why = '';
    try {
      const r = parseWinPs(await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_PS_SCRIPT]));
      if (r) return r;
    } catch (err: any) { why = firstLine(err); }
    try {
      const r = parseManageBde(await run('manage-bde', ['-status', 'C:']));
      if (r) return r;
    } catch (err: any) { why = why || firstLine(err); }
    return unknown(why);
  }
  return unknown('unsupported');
}

const firstLine = (err: any): string => String(err?.message || err || '').split('\n')[0];
