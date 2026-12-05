import fs from 'fs';
import path from 'path';

/**
 * 当前会话那三层记忆文件（global / 所属项目 / 这条会话）在 KiroLex 外被改写时，让横幅跟着刷新。
 *
 * 为什么需要：横幅显示的是渲染层缓存的字节数，原来只在「一轮开始注入记忆」时推送。2026-12-05 实测，
 * 模型一轮里用 PowerShell 把 51972 字节的 memory.md 重写成 9184 字节，横幅直到下一轮开始才变 ——
 * 用户以为精简没生效。一轮结束时的推送（index.ts）管模型自己改的情况；这里管完全在外面改的情况。
 *
 * - 监视的是**目录**（文件被「写临时文件再改名」替换时，监视文件本身会跟丢），只认确切的文件名：
 *   同目录的 `memory.md.bak-*` / `memory.<stamp>.bak` 变化不算。
 * - 只挂当前这一条会话：`retarget` 换对象时先把旧的全关掉。
 * - 监视失败（目录不存在、平台不支持）就静默放弃，`retarget` 返回 false —— 一轮结束时的推送还在。
 */
export function createMemoryWatcher(onChange: () => void, debounceMs = 500) {
  let watchers: fs.FSWatcher[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const close = (): void => {
    for (const w of watchers) { try { w.close(); } catch { /* already closed */ } }
    watchers = [];
    if (timer) { clearTimeout(timer); timer = null; }
  };

  const fire = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try { onChange(); } catch { /* best-effort */ }
    }, debounceMs);
    timer.unref?.();
  };

  /** 换成监视这几个文件；全部挂上返回 true，有任何一个挂不上返回 false（挂上的那些照常工作）。 */
  const retarget = (files: string[]): boolean => {
    close();
    const byDir = new Map<string, Set<string>>();
    for (const f of files) {
      if (!f) continue;
      const dir = path.dirname(f);
      if (!byDir.has(dir)) byDir.set(dir, new Set());
      byDir.get(dir)!.add(path.basename(f));
    }
    let ok = true;
    for (const [dir, names] of byDir) {
      try {
        const w = fs.watch(dir, { persistent: false }, (_event, filename) => {
          /* 没给文件名的平台没法区分是不是备份文件：宁可不推，一轮结束时还会推 */
          if (filename && names.has(String(filename))) fire();
        });
        w.on('error', () => { try { w.close(); } catch { /* ignore */ } });
        watchers.push(w);
      } catch {
        ok = false;
      }
    }
    return ok;
  };

  return { retarget, close };
}

/** 一个文件的字节数，不存在就是 0。 */
export function fileBytes(p: string): number {
  try { return fs.statSync(p).size; } catch { return 0; }
}
