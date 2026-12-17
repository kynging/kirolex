/**
 * 会话里那条不打扰的提示：「files 里有 N MB 编程环境，已不备份；[移到环境目录] [忽略]」。
 *
 * 「.venv 和任何编程环境相关的东西都不要放在会话的 files 目录里」：files/ 里的 .venv / node_modules / 安装包…
 * 同步时已经跳过（主进程 `envFiles.ts` + `s3Sync.walkSessionFiles`），这里只是告诉用户一声，
 * 让他自己决定要不要移到 `~/.kirolex/envs/<会话id>/`。**只有点了按钮才动文件**，从不删。
 * 换会话 / 一轮结束时重新扫（主进程有 15 s 缓存）。判断逻辑在 `renderer/envHint.ts`。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../hooks/useLang';
import { uiGet, uiSet } from '../uiStore';
import { ENV_HINT_COLLAPSED_KEY, ENV_HINT_IGNORED_KEY, envHintView, ignoredFor, scanMode, withIgnored, type EnvScan } from '../envHint';

export const EnvFilesHint: React.FC<{ sessionId: string | null; busy: boolean }> = ({ sessionId, busy }) => {
  const t = useT();
  const [scan, setScan] = useState<EnvScan | null>(null);
  const [ignoredRaw, setIgnoredRaw] = useState<string | null>(() => uiGet(ENV_HINT_IGNORED_KEY));
  const [collapsed, setCollapsed] = useState<boolean>(() => uiGet(ENV_HINT_COLLAPSED_KEY) === '1');
  const [moving, setMoving] = useState(false);
  const [result, setResult] = useState<string>('');

  /* 扫描是异步的：结果回来时已经换了会话就丢掉（不把上一条会话的数字显示在这一条上） */
  const currentRef = useRef(sessionId);
  currentRef.current = sessionId;
  const rescan = useCallback(async (sid: string, fresh = false) => {
    try {
      const r = await window.kiroApi.envFilesScan(sid, fresh ? { fresh: true } : undefined);
      if (currentRef.current === sid) setScan(r);
    } catch { /* 扫不了就不提示 */ }
  }, []);

  useEffect(() => {
    setScan(null);
    setResult('');
  }, [sessionId]);

  /* 一轮刚结束 → 绕过主进程缓存重扫（scanMode）：不然打开会话时缓存下的空结果会让这一轮新建的 .venv 一直漏报 */
  const prevRef = useRef<{ sessionId: string | null; busy: boolean } | null>(null);
  useEffect(() => {
    const mode = scanMode(prevRef.current, sessionId, busy);
    prevRef.current = { sessionId, busy };
    if (mode === 'skip' || !sessionId) return;
    void rescan(sessionId, mode === 'fresh');
  }, [sessionId, busy, rescan]);

  const view = envHintView(scan, sessionId ? ignoredFor(ignoredRaw, sessionId) : []);
  if (!sessionId || (!view.show && !result)) return null;

  const onMove = async () => {
    setMoving(true);
    try {
      /* 只搬提示里显示的这几条：被「忽略」过的旧环境不在 view.rels 里，原样留着 */
      const r = await window.kiroApi.envFilesMove(sessionId, view.rels);
      setResult(r.failed.length
        ? t('Moved {n} to {dir}; could not move {m}: {list}', { n: r.moved.length, dir: r.envDir, m: r.failed.length, list: r.failed.map((f) => `${f.rel} (${f.error})`).join(', ') })
        : t('Moved to {dir}', { dir: r.envDir }));
    } catch (err: any) {
      setResult(t('Could not move: {error}', { error: String(err?.message || err) }));
    } finally {
      setMoving(false);
      void rescan(sessionId, true);
    }
  };
  const onIgnore = () => {
    const next = withIgnored(ignoredRaw, sessionId, view.rels);
    uiSet(ENV_HINT_IGNORED_KEY, next);
    setIgnoredRaw(next);
    setResult('');
  };
  const setCollapsedPersist = (v: boolean) => {
    setCollapsed(v);
    uiSet(ENV_HINT_COLLAPSED_KEY, v ? '1' : '0');
  };

  const title = t('Virtual environments, dependency folders, caches, build output and installers in this chat\'s files/ folder are not backed up. Moving them puts them in this chat\'s environment folder (~/.kirolex/envs/<chat id>/); nothing is deleted.');
  const list = view.rels.join('\n');

  if (collapsed && !result) {
    return (
      <div className="env-files-hint collapsed" role="status">
        <button type="button" className="env-files-hint-chip" onClick={() => setCollapsedPersist(false)} title={`${title}\n\n${list}`}>
          {t('📦 {mb} MB environment, not backed up', { mb: view.mb })}
        </button>
      </div>
    );
  }
  return (
    <div className="env-files-hint" role="status">
      {view.show && (
        <>
          <span className="env-files-hint-text" title={`${title}\n\n${list}`}>
            {t('📦 files has {mb} MB of programming environment ({n} item(s)), not backed up', { mb: view.mb, n: view.count })}
          </span>
          <span className="env-files-hint-actions">
            <button type="button" className="env-files-hint-btn" disabled={moving} onClick={onMove}>
              {moving ? t('Moving…') : t('Move to environment folder')}
            </button>
            <button type="button" className="env-files-hint-btn" disabled={moving} onClick={onIgnore}>{t('Ignore')}</button>
          </span>
        </>
      )}
      {result && <span className="env-files-hint-result">{result}</span>}
      <button type="button" className="env-files-hint-close" title={t('Collapse')}
        onClick={() => { if (result && !view.show) setResult(''); else { setResult(''); setCollapsedPersist(true); } }}>—</button>
    </div>
  );
};
