/**
 * **远程会话里发的图片，模型根本看不到** —— 2026-12-01 实测：远端 aws-tokyo 上的 kiro 会话收到一张截图，
 * 两次都回「截图没能读出来」。
 *
 * KiroLex 给引擎的图片只是一行 `file:<路径>` 文字引用，靠引擎自己去读文件。本机会话没问题；远程会话里
 * 引擎在远端，路径是用户机器上的（`C:\Users\…\.kirolex\attachments\…png`），远端读不到。
 * 缩图（`safeImageRef`）只解决「太大被拒」，不解决「送不到」。
 *
 * 所以远程会话发消息前，把 prompt 里 `file:<本机图片>` 指向的那份（已经缩过的）图片经这条会话的 ssh
 * 传到远端会话缓存目录 `<远端 cwd>/attachments/`（`~/.cache/kirolex/<会话>/attachments/`，
 * `remoteWriteGuard` 的「只放缓存」口径不变，原件仍在本机），再把引用改写成远端路径。
 * 文件名是**内容 hash**：同一张图（回放的历史快照每轮都带）在这个进程里传过一次就复用，不重传。
 *
 * 纯逻辑，不 import electron：读文件、上传都由调用方注入（`index.ts` 用 `runRemoteCapture`）。
 */
import crypto from 'node:crypto';
import path from 'node:path';

/** 远端会话缓存目录下放图片的子目录。 */
export const REMOTE_ATTACHMENTS_SUBDIR = 'attachments';

export function remoteAttachmentDir(remoteCwd: string): string {
  return path.posix.join(String(remoteCwd || '').replace(/\/+$/, '') || '~', REMOTE_ATTACHMENTS_SUBDIR);
}

/**
 * `file:<绝对路径>.<图片扩展名>`：POSIX（`/…`）、Windows 盘符（`C:\…` / `C:/…`）、UNC（`\\server\…`）。
 * 只认 `file:` 引用 —— 附件、steer、历史快照里的附件行都是这个形状；正文里随口提到的路径不动
 * （那可能是要模型用 `local_*` 去改的本机文件）。
 */
export const FILE_IMAGE_REF_RE =
  /file:((?:[A-Za-z]:[\\/]|\\\\|\/)[^\n\r\t"'<>|?*]*?\.(?:png|jpe?g|gif|webp|bmp))(?=$|[\s"'`)\],;:<])/giu;

/** 一段文字里所有 `file:` 图片引用的路径（去重，按出现顺序）。 */
export function fileImageRefs(text: string): string[] {
  const out: string[] = [];
  if (!text || !text.includes('file:')) return out;
  for (const m of text.matchAll(FILE_IMAGE_REF_RE)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/**
 * 已经是远端会话缓存里的路径（这次的 `remoteDir`，或者任何 `…/.cache/kirolex/…`）—— 传过了，不是本机文件。
 * 只认 POSIX 斜杠：本机 Windows 路径（`C:\…`）永远不会被当成远端路径。
 */
export function isRemoteCachePath(p: string, remoteDir: string): boolean {
  const dir = String(remoteDir || '').replace(/\/+$/, '');
  return (!!dir && p.startsWith(`${dir}/`)) || ((p.startsWith('/') || p.startsWith('~/')) && p.includes('/.cache/kirolex/'));
}

/** 远端文件名：内容 hash + 原扩展名。同一份内容永远是同一个名字（复用的依据）。 */
export function stagedName(data: Buffer, localPath: string): string {
  const ext = (path.extname(localPath.replace(/\\/g, '/')) || '.png').toLowerCase();
  return `${crypto.createHash('sha256').update(data).digest('hex').slice(0, 32)}${ext}`;
}

export interface StageUpload {
  remotePath: string;
  data: Buffer;
  localPath: string;
}

export interface StageDeps {
  /** 远端放图片的目录（`remoteAttachmentDir(远端 cwd)`）。 */
  remoteDir: string;
  /** 给模型看的那份本机文件（已经过 `safeImageRef`）；本机没有这个文件返回 null、读不了就抛 —— 都按「未送达」处理并报原因。 */
  read(localPath: string): Buffer | null;
  /** 这些远端路径这个进程里已经传成功过（按内容 hash 命名，所以「传过」= 远端有这份内容）。成功的会加进来。 */
  cache: Set<string>;
  /** 一次传一批；返回每个远端路径的失败原因（成功的不在里面）。整批抛错 = 全部失败。 */
  upload(files: StageUpload[]): Promise<Record<string, string>>;
  /** 每传成功一张调一次（打日志用）。 */
  onStaged?(file: StageUpload): void;
}

export interface StageFailure {
  localPath: string;
  reason: string;
}

export interface StageResult {
  texts: string[];
  /** 这次真的传上去的（复用的不算）。 */
  uploaded: StageUpload[];
  /** 复用的（远端已经有同一份内容）。 */
  reused: string[];
  failed: StageFailure[];
  /** 改写成功的每一对（本机路径 → 远端路径，含复用的）—— 调用方记下来，显示 / 落盘时换回本机路径（`restoreLocalRefs`）。 */
  staged: { localPath: string; remotePath: string }[];
}

/** 没送到的那张图在 prompt 里换成这句 —— 让模型如实说明，而不是猜图里有什么。 */
export function undeliveredImageNote(localPath: string, reason: string): string {
  return `[图片未送达：${localPath} 没能传到你这台机器（${reason}），你看不到这张图 —— 如实告诉用户这张图没收到，别猜图里的内容]`;
}

/**
 * 把几段文字里的 `file:<本机图片>` 传到远端并改写成远端路径（几段一起做：同一张图只读 / 传一次）。
 * 传不上的、本机读不到的换成 `undeliveredImageNote`（并进 `failed`，调用方据此在会话里提示）。
 * 已经是远端缓存路径的（`isRemoteCachePath`，比如渲染端先经 acp:cap-steer-text 换过的 steer）原样不动。
 */
export async function stageImageRefs(texts: string[], deps: StageDeps): Promise<StageResult> {
  const result: StageResult = { texts: [...texts], uploaded: [], reused: [], failed: [], staged: [] };
  const refs: string[] = [];
  for (const t of texts) for (const p of fileImageRefs(t)) if (!refs.includes(p)) refs.push(p);
  if (!refs.length) return result;
  const dir = deps.remoteDir.replace(/\/+$/, '');
  /* 本机路径 → 远端路径；本机读不到的记下原因（errors 按本机路径记） */
  const target = new Map<string, string>();
  const pending = new Map<string, StageUpload>();
  const readErrors = new Map<string, string>();
  for (const localPath of refs) {
    if (isRemoteCachePath(localPath, dir)) continue;
    let data: Buffer | null = null;
    try {
      data = deps.read(localPath);
      if (!data) readErrors.set(localPath, '本机找不到这个文件');
    } catch (err: any) {
      readErrors.set(localPath, `本机读不了这个文件：${String(err?.message || err).split('\n')[0]}`);
    }
    if (!data) continue;
    const remotePath = `${dir}/${stagedName(data, localPath)}`;
    target.set(localPath, remotePath);
    if (deps.cache.has(remotePath)) { if (!result.reused.includes(remotePath)) result.reused.push(remotePath); continue; }
    if (!pending.has(remotePath)) pending.set(remotePath, { remotePath, data, localPath });
  }
  const errors = new Map<string, string>();
  if (pending.size) {
    const batch = [...pending.values()];
    let res: Record<string, string> = {};
    try {
      res = (await deps.upload(batch)) || {};
    } catch (err: any) {
      const why = String(err?.message || err || 'upload failed').split('\n')[0];
      res = Object.fromEntries(batch.map((f) => [f.remotePath, why]));
    }
    for (const f of batch) {
      const why = res[f.remotePath];
      if (why) { errors.set(f.remotePath, why); continue; }
      deps.cache.add(f.remotePath);
      result.uploaded.push(f);
      deps.onStaged?.(f);
    }
  }
  for (const [localPath, remotePath] of target) if (!errors.has(remotePath)) result.staged.push({ localPath, remotePath });
  const failedPaths = new Set<string>();
  result.texts = texts.map((t) => (t && t.includes('file:') ? t.replace(FILE_IMAGE_REF_RE, (whole, localPath: string) => {
    const remotePath = target.get(localPath);
    const why = remotePath ? errors.get(remotePath) : readErrors.get(localPath);
    if (!remotePath && !why) return whole;   // 已经是远端缓存路径
    if (!why) return `file:${remotePath}`;   // 传上去了 / 远端已有
    if (!failedPaths.has(localPath)) { failedPaths.add(localPath); result.failed.push({ localPath, reason: why }); }
    return undeliveredImageNote(localPath, why);
  }) : t));
  return result;
}

/** 远端 shell 里的路径：`~/…` 要留给 shell 展开（单引号里的 `~` 不展开）。 */
function remoteShellPath(p: string, shellQuote: (s: string) => string): string {
  if (p === '~') return '"$HOME"';
  if (p.startsWith('~/')) return `"$HOME"/${shellQuote(p.slice(2))}`;
  return shellQuote(p);
}

/**
 * 上传一批图片的远端脚本：stdin 每行是一张图的 base64（顺序和 `files` 一样）。
 * 已经有（`-s`）就不写；写先落 `.tmp` 再 `mv`，半截文件不会被当成图。每张回一行 `KX_OK <i>` / `KX_ERR <i> <原因>`。
 */
export function uploadScript(files: { remotePath: string }[], dir: string, shellQuote: (s: string) => string): string {
  const d = remoteShellPath(dir, shellQuote);
  const lines = [`mkdir -p ${d} 2>/dev/null`];
  files.forEach((f, i) => {
    const q = remoteShellPath(f.remotePath, shellQuote);
    const tmp = remoteShellPath(`${f.remotePath}.tmp`, shellQuote);
    lines.push(`IFS= read -r KX_B64 || KX_B64=''`);
    lines.push(`if [ -s ${q} ]; then echo 'KX_OK ${i}'; `
      + `elif printf '%s' "$KX_B64" | base64 -d > ${tmp} 2>/dev/null && [ -s ${tmp} ] && mv -f ${tmp} ${q}; then echo 'KX_OK ${i}'; `
      + `else rm -f ${tmp} 2>/dev/null; if [ -d ${d} ]; then echo 'KX_ERR ${i} write failed'; else echo 'KX_ERR ${i} cannot create ${dir.replace(/'/g, '')}'; fi; fi`);
  });
  return lines.join('\n');
}

export function uploadStdin(files: { data: Buffer }[]): string {
  return files.map((f) => f.data.toString('base64')).join('\n') + '\n';
}

/** 解析 `uploadScript` 的输出：返回失败的（远端路径 → 原因）；没回话的那张也算失败。 */
export function parseUploadOutput(out: string, files: { remotePath: string }[]): Record<string, string> {
  const ok = new Set<number>();
  const err = new Map<number, string>();
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = /^KX_(OK|ERR) (\d+)(?: (.*))?$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'OK') ok.add(Number(m[2]));
    else err.set(Number(m[2]), (m[3] || 'write failed').trim());
  }
  const res: Record<string, string> = {};
  files.forEach((f, i) => {
    if (ok.has(i)) return;
    res[f.remotePath] = err.get(i) || 'no reply from remote';
  });
  return res;
}

/**
 * 反过来：把文字里的 `file:<远端缓存路径>` 换回当初的本机路径（`localOf` 查不到的原样不动）。
 * 给模型的 prompt 用远端路径；**显示和落盘**（transcript 的附件）必须是本机路径 —— 原件在本机，
 * 换了机器重放时还要从本机重新传；存成远端路径的话，新机器上它会被当成「已经在远端缓存里」跳过，图就再也送不到。
 */
export function restoreLocalRefs(text: string, localOf: (remotePath: string) => string | undefined): string {
  if (!text || !text.includes('file:')) return text;
  return text.replace(FILE_IMAGE_REF_RE, (whole, p: string) => {
    const local = localOf(p);
    return local ? `file:${local}` : whole;
  });
}
