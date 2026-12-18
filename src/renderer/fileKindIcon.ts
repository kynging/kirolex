/**
 * 文件类型分类（纯函数，只回 kind，测试 `tests/fileKindIcon.test.ts`）——「各个不同类型的文件在左侧没有图标，看起来很不爽」（2026-12-18）。
 * 画图在 `components/FileKindIcon.tsx`（内联 SVG：折角纸 + 彩色字母标签 / 图形）；现在只用在「📦 产出」浮层的每一行，
 * 聊天区别处的 📄 / 📁 不走这里。
 *
 * 按**最后一段**扩展名认、大小写不敏感（`a.tar.gz` → 压缩包）；`.bak-1` 这类认不出的后缀、没扩展名的、点开头的隐藏文件 → other。
 */

export type FileKind =
  | 'word' | 'markdown' | 'text'
  | 'excel' | 'csv'
  | 'slides' | 'pdf' | 'image' | 'web' | 'code' | 'config' | 'archive'
  | 'folder' | 'other';

const EXTS: Array<[FileKind, string[]]> = [
  ['word', ['doc', 'docx', 'rtf', 'odt', 'pages']],
  ['markdown', ['md', 'markdown']],
  ['text', ['txt']],
  ['excel', ['xlsx', 'xls', 'numbers', 'ods']],
  ['csv', ['csv', 'tsv']],
  ['slides', ['pptx', 'ppt', 'key', 'odp']],
  ['pdf', ['pdf']],
  ['image', ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic', 'bmp', 'ico']],
  ['web', ['html', 'htm']],
  ['code', ['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'sh', 'bash', 'zsh', 'command', 'ps1', 'bat', 'cmd', 'go', 'rs', 'java', 'kt', 'swift',
    'c', 'h', 'cpp', 'hpp', 'cs', 'rb', 'php', 'lua', 'r', 'sql', 'css', 'scss', 'vue']],
  ['config', ['json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'xml', 'conf', 'cfg', 'env', 'plist']],
  ['archive', ['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz']],
];
const BY_EXT = new Map<string, FileKind>(EXTS.flatMap(([kind, exts]) => exts.map((e) => [e, kind] as [string, FileKind])));

/** 文件名 / 路径（`/` 和 `\` 都认）的最后一段扩展名，小写；没有 = ''（点开头的隐藏文件也算没有） */
export function lastExt(nameOrPath: string): string {
  const name = String(nameOrPath || '').split(/[\\/]/).pop() || '';
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/** 这份文件（或目录）是哪一类 */
export function fileKind(nameOrPath: string, opts: { dir?: boolean } = {}): FileKind {
  if (opts.dir) return 'folder';
  return BY_EXT.get(lastExt(nameOrPath)) || 'other';
}
