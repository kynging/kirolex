import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUTO_TITLE_NOTICE_KEY,
  autoTitleNoticeFor,
  dismissAutoTitleNotice,
  parseAutoTitleNotices,
  recordAutoTitleNotice,
  serializeAutoTitleNotices,
} from '../src/renderer/autoTitleNotice.ts';

const src = (...p: string[]) => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', ...p), 'utf8');

describe('autoTitleNotice：自动起名后聊天区顶部那条通知', () => {
  const session = (over: Partial<{ id: string; title: string; titleManual: boolean; purpose: string }> = {}) =>
    ({ id: 's1', title: '整理周报', ...over });

  test('自动起名后显示，内容是新标题', () => {
    const n = recordAutoTitleNotice({}, 's1', '整理周报', 1000);
    assert.deepEqual(autoTitleNoticeFor(n, session()), { title: '整理周报' });
  });

  test('✕ 关掉后不再显示', () => {
    const n = dismissAutoTitleNotice(recordAutoTitleNotice({}, 's1', '整理周报', 1000), 's1');
    assert.equal(autoTitleNoticeFor(n, session()), null);
  });

  test('手动改名后不显示（titleManual，或者标题已经不是自动起的那个）', () => {
    const n = recordAutoTitleNotice({}, 's1', '整理周报', 1000);
    assert.equal(autoTitleNoticeFor(n, session({ title: '我的周报', titleManual: true })), null);
    assert.equal(autoTitleNoticeFor(n, session({ title: '整理周报', titleManual: true })), null);
    assert.equal(autoTitleNoticeFor(n, session({ title: '别处改的名字' })), null);
  });

  test('只在被改名的那条会话里显示', () => {
    const n = recordAutoTitleNotice({}, 's1', '整理周报', 1000);
    assert.equal(autoTitleNoticeFor(n, session({ id: 's2', title: '整理周报' })), null);
    assert.equal(autoTitleNoticeFor(n, undefined), null);
  });

  test('flow 会话（skill / flow-main / flow-worker）不显示', () => {
    for (const purpose of ['skill', 'flow-main', 'flow-worker']) {
      const n = recordAutoTitleNotice({}, 's1', '整理周报', 1000);
      assert.equal(autoTitleNoticeFor(n, session({ purpose })), null, purpose);
    }
  });

  test('落盘后重新加载（刷新 / 重启）仍显示；关掉的落盘后也不回来', () => {
    const n = recordAutoTitleNotice({}, 's1', '整理周报', 1000);
    const reloaded = parseAutoTitleNotices(serializeAutoTitleNotices(n));
    assert.deepEqual(autoTitleNoticeFor(reloaded, session()), { title: '整理周报' });
    const closed = parseAutoTitleNotices(serializeAutoTitleNotices(dismissAutoTitleNotice(reloaded, 's1')));
    assert.equal(autoTitleNoticeFor(closed, session()), null);
  });

  test('坏数据当作没有通知；不动入参', () => {
    assert.deepEqual(parseAutoTitleNotices(null), {});
    assert.deepEqual(parseAutoTitleNotices('{oops'), {});
    assert.deepEqual(parseAutoTitleNotices('[1]'), {});
    assert.deepEqual(parseAutoTitleNotices('{"s1":{"title":5},"s2":{"title":"ok","at":1}}'), { s2: { title: 'ok', at: 1 } });
    const before = {};
    recordAutoTitleNotice(before, 's1', 'x', 1);
    assert.deepEqual(before, {});
  });

  test('关一条不存在的：原样返回同一个对象（不白写盘）', () => {
    const n = recordAutoTitleNotice({}, 's1', 'x', 1);
    assert.equal(dismissAutoTitleNotice(n, 'nope'), n);
  });
});

describe('autoTitleNotice 接线（源码扫描）', () => {
  const acp = src('renderer', 'hooks', 'useAcp.ts');
  const chat = src('renderer', 'components', 'ChatArea.tsx');

  test('applyTitle 记录通知（三条起名来源都走 applyTitle）', () => {
    const at = acp.indexOf('const applyTitle = (title: string) => {');
    assert.ok(at > 0);
    const body = acp.slice(at, acp.indexOf('};', at));
    assert.match(body, /noteAutoTitle\(sid, title\)/);
  });

  test('手动改名收起通知', () => {
    const at = acp.indexOf('const renameSession = useCallback(');
    assert.ok(at > 0);
    assert.match(acp.slice(at, at + 400), /dismissAutoTitleNotice\(sessionId\)/);
  });

  test('通知落盘在本机 ui-state', () => {
    assert.equal(AUTO_TITLE_NOTICE_KEY, 'kirolex-auto-title-notices');
    assert.match(acp, /uiSet\(AUTO_TITLE_NOTICE_KEY, serializeAutoTitleNotices\(/);
    assert.match(acp, /parseAutoTitleNotices\(uiGet\(AUTO_TITLE_NOTICE_KEY\)\)/);
  });

  test('ChatArea 渲染通知条，排在后台命令横幅下面，且没有定时器自动关掉它', () => {
    const bg = chat.indexOf('<div className="bg-jobs-banner">');
    const at = chat.indexOf('className="auto-title-notice"');
    assert.ok(bg > 0 && at > bg, '通知条在后台命令横幅之后');
    const block = chat.slice(at - 300, chat.indexOf('</div>', at) + 6);
    assert.match(block, /onDismissAutoTitleNotice/);
    assert.match(block, /setRenameOpen\(true\)/);
    assert.doesNotMatch(block, /setTimeout|setInterval/);
    assert.doesNotMatch(chat, /setTimeout\([^)]*onDismissAutoTitleNotice/);
    assert.doesNotMatch(acp, /setTimeout\([^)]*dismissAutoTitleNotice/);
  });

  test('样式：按内容宽度的短胶囊、居中、--info 蓝、入场动画只播一次且尊重「减少动态效果」', () => {
    const css = src('renderer', 'styles', 'global.css');
    const m = css.match(/\n\.auto-title-notice \{([^}]*)\}/);
    assert.ok(m, '.auto-title-notice 规则');
    const body = m![1];
    assert.match(body, /width:\s*fit-content/);
    // 最宽 420px，且不超过对话列宽（窄窗口 / 右侧预览栏打开时跟着对话列收窄）
    assert.match(body, /max-width:\s*min\(420px,\s*var\(--chat-col-width\)\)/);
    assert.match(body, /margin:\s*\S+\s+auto\b/, '水平居中：左右 margin auto');
    assert.match(body, /border:\s*1px solid var\(--info\)/);
    assert.match(body, /background:[^;]*var\(--info\)/);
    assert.match(body, /color:\s*var\(--text-primary\)/);
    assert.match(body, /font-size:\s*13px/);
    assert.doesNotMatch(body, /--accent|--error|--warning/);
    assert.doesNotMatch(body, /infinite/, '动画只播一次');
    assert.match(body, /animation:[^;]*auto-title-notice-in/);
    assert.match(css, /@keyframes auto-title-notice-in/);
    assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.auto-title-notice \{ animation: none; \}/);
    assert.match(css, /\.auto-title-notice-title \{[^}]*font-weight:\s*600[^}]*text-overflow:\s*ellipsis/);
  });

  test('文案：「已命名：<标题>」/ "Named: <title>"，标题加粗', () => {
    const i18n = src('renderer', 'i18n.ts');
    assert.match(i18n, /'Named:': '已命名：'/);
    assert.doesNotMatch(i18n, /Auto-named/);
    const at = chat.indexOf('className="auto-title-notice"');
    const block = chat.slice(at, chat.indexOf('</div>', at));
    assert.match(block, /t\('Named:'\)/);
    assert.match(block, /className="auto-title-notice-title"[^>]*>\{autoTitleNotice\}/);
  });
});
