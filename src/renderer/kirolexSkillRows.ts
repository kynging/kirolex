/**
 * 「KiroLex 里的 skill」只读列表（机器人面板 Skills 页签上方）要显示的每一行。
 *
 * 数据是主进程 `kirolex-skills:list` 给的 —— 就是 `skillSync.ts` 的 `listKirolexSkills`（清单解析、同步状态、
 * 冲突副本、超限原因）加上来源仓库的浏览器地址（`sourceBrowseUrl`）。这里不扫目录、不判状态，只排版文案。
 */
import type { ConfirmRequest } from './components/ConfirmDialog';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** 和 `skillSync.ts` 的 `SkillListItem` 同形（渲染层不 import main），外加 `sourceUrl`。 */
export interface KirolexSkillItem {
  name: string;
  dir: string;
  manifest:
    | { state: 'ok'; manifest: { name: string; source?: string; commit?: string; entry: string; description?: string } }
    | { state: 'missing' }
    | { state: 'invalid'; error: string };
  files: number;
  bytes: number;
  status: 'synced' | 'pending' | 'conflict' | 'too-big' | 'invalid-name';
  reason?: string;
  lastSyncAt?: number;
  conflictCopies: string[];
  /** 来源仓库能在浏览器里打开的地址（只给 http(s)），打不开 = null。 */
  sourceUrl?: string | null;
}

export interface KirolexSkillRow {
  name: string;
  description: string | null;
  sourceText: string | null;
  sourceUrl: string | null;
  commit: string | null;
  entry: string | null;
  /** 没有清单 / 清单无效时的说明；清单正常 = null。 */
  manifestNote: string | null;
  status: KirolexSkillItem['status'];
  statusLabel: string;
  reason: string | null;
  lastSync: string | null;
  conflictCopies: string[];
  /** 名字不合规的目录不同步，同步模块的删除也不收（只列出来让人自己改名）。 */
  deletable: boolean;
  dir: string;
}

const STATUS_LABEL: Record<KirolexSkillItem['status'], string> = {
  synced: 'Synced',
  pending: 'Waiting to upload',
  conflict: 'Conflict',
  'too-big': 'Too big, not synced',
  'invalid-name': 'Invalid name, not synced',
};

export function skillRows(items: KirolexSkillItem[], t: T): KirolexSkillRow[] {
  return items.map((i) => {
    const m = i.manifest.state === 'ok' ? i.manifest.manifest : null;
    return {
      name: i.name,
      description: m?.description || null,
      sourceText: m?.source || null,
      sourceUrl: m ? (i.sourceUrl || null) : null,
      commit: m?.commit || null,
      /* 没有清单：同步模块按默认入口 SKILL.md 算；清单无效：不知道入口是哪个 */
      entry: m ? m.entry : i.manifest.state === 'missing' ? 'SKILL.md' : null,
      manifestNote: i.manifest.state === 'missing' ? t('No manifest')
        : i.manifest.state === 'invalid' ? t('Invalid manifest: {error}', { error: i.manifest.error })
          : null,
      status: i.status,
      statusLabel: t(STATUS_LABEL[i.status]),
      reason: i.reason || null,
      lastSync: i.lastSyncAt ? new Date(i.lastSyncAt).toLocaleString() : null,
      conflictCopies: i.conflictCopies || [],
      deletable: i.status !== 'invalid-name',
      dir: i.dir,
    };
  });
}

/**
 * 删除前的确认框：本机那份进本机回收站、记一条删除；开了 S3 备份的话下一轮同步云端那份进云端回收站、
 * 其他电脑也跟着删。`run` 只在点了确认之后才跑。
 */
export function deleteSkillConfirm(name: string, s3Enabled: boolean, t: T, run: () => void): ConfirmRequest {
  return {
    title: t('🗑 Delete skill'),
    message: s3Enabled
      ? t('Delete skill "{name}"?\n\nThe copy on this machine goes to the local trash (~/.kirolex/trash). On the next S3 sync the cloud copy moves to the cloud trash (kept for the days set in backup settings), and your other computers will delete it too (into their local trash).', { name })
      : t('Delete skill "{name}"?\n\nThe copy on this machine goes to the local trash (~/.kirolex/trash). S3 backup is not on, so nothing changes in the cloud now; once backup is turned on, the cloud copy will move to the cloud trash and your other computers will delete it too.', { name }),
    confirmLabel: t('Delete'),
    destructive: true,
    onConfirm: () => run(),
  };
}
