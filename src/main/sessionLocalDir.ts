/**
 * **会话在本机的工作目录** —— 「从 Mac 迁过来的会话，checkCommand 报 工作目录不存在：/Users/…/files」（2026-12-07）。
 *
 * 本机的 cwd 一律是这条会话自己的 `~/.kirolex/sessions/<id>/files`（见 index.ts `localDirOrSessionDir`），
 * 每次按这台机器现算；`record.localDir` 可能是另一台电脑写下的路径（同步 / 恢复带过来的），不能拿来当 cwd。
 * 这里只放纯逻辑，文件系统由调用方注入（测试用临时目录）。
 */

export interface LocalCwdDeps {
  /** 本机这条会话的 files/ 路径（index.ts `sessionFilesDir`） */
  filesDir(sessionId: string): string;
  exists(dir: string): boolean;
  /** 建出来；删掉的会话由调用方决定不建（不把目录重新建回来） */
  ensure(sessionId: string, dir: string): void;
  warn(message: string): void;
}

/**
 * bg_run / watch / checkCommand / 「在本机重新运行」用的 cwd：不看记录里的 localDir，也不看 attach 时传进来的目录。
 * 目录在本机不存在 → 建出来并记一行 warn，不让执行器直接报「工作目录不存在」。
 */
export function sessionLocalCwd(sessionId: string, deps: LocalCwdDeps): string {
  const dir = deps.filesDir(sessionId);
  if (!deps.exists(dir)) {
    deps.warn(`会话 ${sessionId} 的本机工作目录不存在，建出来再用：${dir}`);
    try { deps.ensure(sessionId, dir); } catch { /* 建不了就让执行器自己报 cwd 不存在 */ }
  }
  return dir;
}

const WIN_ABS = /^(?:[A-Za-z]:[\\/]|\\\\)/;
const sameDir = (a: string, b: string): boolean =>
  a.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase() === b.replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();

/**
 * `record.localDir` 是不是**另一台电脑**的路径：
 *   · 另一种系统的绝对路径（本机 Windows 而它是 `/Users/…`，或本机 Mac/Linux 而它是 `C:\…`）；
 *   · 或者本机不存在、并且是某台电脑上 `.kirolex/sessions/<这条会话>/files` 那个位置（换了用户名 / 家目录）。
 * 本机自己的 files/ 不算；空的、`~` 之类不是绝对路径的不管。
 */
export function isForeignLocalDir(
  dir: unknown,
  sessionId: string,
  opts: { platform: NodeJS.Platform | string; localFilesDir: string; exists: (p: string) => boolean },
): boolean {
  if (typeof dir !== 'string' || !dir) return false;
  if (sameDir(dir, opts.localFilesDir)) return false;
  const win = WIN_ABS.test(dir);
  const posix = dir.startsWith('/');
  if (!win && !posix) return false;
  if (opts.platform === 'win32' ? posix : win) return true;
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  const n = parts.length;
  const sessionFilesShape = n >= 4 && parts[n - 1] === 'files' && parts[n - 2] === sessionId
    && parts[n - 3] === 'sessions' && parts[n - 4] === '.kirolex';
  return sessionFilesShape && !opts.exists(dir);
}

/**
 * 同步 / 恢复写盘前：记录里的 `localDir` 是别的电脑的路径就改成本机的 files/（`localDir` 保留本机的 —— 本机没有就按本机规则现算）。
 * 返回改过的那份（新对象）和原来的路径；没改就原样返回、`from` 为空。
 */
export function localizeRecordLocalDir<T extends { localDir?: string }>(
  rec: T,
  sessionId: string,
  opts: { platform: NodeJS.Platform | string; localFilesDir: string; exists: (p: string) => boolean },
): { rec: T; from: string } {
  if (!rec || typeof rec !== 'object' || !isForeignLocalDir(rec.localDir, sessionId, opts)) return { rec, from: '' };
  return { rec: { ...rec, localDir: opts.localFilesDir }, from: String(rec.localDir) };
}
