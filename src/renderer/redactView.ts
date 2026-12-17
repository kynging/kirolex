/**
 * 设置 →「清理记录里的凭证」的纯展示逻辑（主进程 redactSweep.ts 回的汇总 → 界面上的几行字）。
 * 纯模块，测试直接 import。
 */

export interface RedactSampleView { rule: string; before: string; after: string }
export interface RedactFileView { rel: string; hits: number; samples: RedactSampleView[] }
export interface RedactSweepView {
  ok: boolean;
  dryRun: boolean;
  scanned: number;
  files: RedactFileView[];
  totalFiles: number;
  totalHits: number;
  backupDir?: string;
  sessions: string[];
  errors: Array<{ rel: string; error: string }>;
}

/** 规则 id → 界面上的名字（英文原文作 i18n key，中文在 i18nZh/settingsPanels.ts） */
export const REDACT_RULE_LABEL: Record<string, string> = {
  'private-key': 'Private key',
  'presigned-url': 'Presigned URL signature',
  'aws-secret': 'AWS secret access key',
  'aws-session-token': 'AWS session token',
  password: 'Password',
  bearer: 'Bearer token',
  jwt: 'JWT',
  'aws-access-key-id': 'AWS access key ID',
  'anthropic-key': 'Anthropic API key',
  'github-token': 'GitHub token',
};

/** 预览里一处的写法：`AKIAIO… → AKIA…W…`（前 6 个字符，后面一律带省略号，看得出是截出来的） */
export function sampleText(s: RedactSampleView): { before: string; after: string } {
  const show = (x: string) => `${x.replace(/\s+/g, ' ')}…`;
  return { before: show(s.before), after: show(s.after) };
}

/** 预览列表按处数多的在前，同样多的按路径 */
export function sortedFiles(files: readonly RedactFileView[]): RedactFileView[] {
  return [...files].sort((a, b) => b.hits - a.hits || a.rel.localeCompare(b.rel));
}

/** 文件所属的那一类（列表上分组用的小标签） */
export function fileKind(rel: string): string {
  if (/^sessions\/[^/]+\/transcript\.jsonl$/.test(rel)) return 'Chat transcript';
  if (/^sessions\/[^/]+\/history\.md$/.test(rel)) return 'history.md';
  if (/^sessions\/[^/]+\/events\.jsonl/.test(rel)) return 'Run events';
  if (/^sessions\/[^/]+\/last-injection\.md$/.test(rel)) return 'Context snapshot';
  if (rel.startsWith('logs/')) return 'Log';
  if (rel.startsWith('failures/')) return 'Diagnostic bundle';
  if (rel.startsWith('pastes/') || rel === 'draft-pastes.json') return 'Paste';
  return 'Other';
}
