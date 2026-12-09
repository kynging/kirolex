import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * PPT 预览的讲稿栏（2026-12-09）——「讲稿长的时候按钮离讲稿开头很远，要滚很久才点得到」：
 *  1. 讲稿的 💬 挪到格子顶上那行（`.rv-page-head`，和「第 N 页」同一行、靠右）；放大图里也在讲稿区顶上；
 *  2. 旁边加「✎ 直接改」：原地编辑、保存直接写回 .pptx（`deck:write-note`），不经过会话；只在 `.pptx` 能当场改时给；
 *  3. 讲稿限高、在格子里自己滚，顶上那行不动。
 */
const read = (p: string) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');
const PANE = read('src/renderer/components/ReviewPane.tsx');
const PDF = read('src/renderer/components/PdfView.tsx');
const CSS = read('src/renderer/styles/global.css');

const between = (src: string, from: string, to: string) => {
  const a = src.indexOf(from);
  assert.ok(a >= 0, `找不到 ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b > a, `找不到 ${to}`);
  return src.slice(a, b);
};
/** 一条 CSS 规则的声明块（按选择器原文找）。 */
const rule = (sel: string) => {
  const i = CSS.indexOf(`${sel} {`);
  assert.ok(i >= 0, `CSS 里找不到 ${sel}`);
  return CSS.slice(i, CSS.indexOf('}', i));
};

describe('讲稿的 💬 和 ✎ 在格子顶上那一行', () => {
  const tools = between(PANE, 'const noteToolRow', 'const noteCell');
  const cell = between(PANE, 'const noteCell', '\n  };\n');

  test('noteToolRow 只出顶上那行的按钮：💬（CommentOpener）+ ✎', () => {
    assert.ok(tools.includes('<CommentOpener'));
    assert.ok(tools.includes('rv-note-edit-btn'));
    // ✎ 紧挨在 💬 后面
    assert.ok(tools.indexOf('<CommentOpener') < tools.indexOf('rv-note-edit-btn'));
    // 草稿 / 框 / 排队那几行不在这里（它们在格子顶部、按钮那行下面）
    assert.ok(!tools.includes('markBox('));
    assert.ok(!tools.includes('markChip('));
  });

  test('noteCell：页码和 noteToolRow 在 .rv-page-head 里，意见框在讲稿正文前面', () => {
    const head = between(cell, '<div className="rv-page-head">', '</div>');
    assert.ok(head.includes('rv-review-anchor'));
    assert.ok(head.includes('noteToolRow(page)'));
    const box = cell.indexOf('noteBoxes(page)');
    const body = cell.indexOf('rv-review-note');
    assert.ok(box > 0 && body > box, '💬 的框 / 标记要在讲稿正文上面，不被长讲稿挤到最底下');
  });

  test('讲稿入口不再挂在格子外面（sideFor 只出 noteCell），放大图也用同一个格子', () => {
    const side = between(PANE, 'sideFor={showNotes ? (page) =>', ': undefined}');
    assert.ok(side.includes('noteCell(page'));
    assert.ok(!/\{noteToolRow\(page\)\}\s*<\/>/.test(side));
    assert.match(PANE, /zoomNoteFor=\{\(page\) => \(showNotes \? noteCell\(page, true\) : null\)\}/);
    assert.ok(!PDF.includes('zoomNoteToolsFor'));
    assert.ok(PDF.includes('zoomNoteFor?: (page: number) => React.ReactNode'));
  });
});

describe('讲稿全空时也有讲稿栏（能当场改的 .pptx）', () => {
  /** 按源码里 `showNotes` 那个式子算一遍 —— 和渲染时同一个判据。 */
  const expr = between(PANE, 'const showNotes = ', ';\n');
  const showNotes = new Function('hasNotes', 'on', 'editable', 'notes', 'draftLive', `return ${expr.slice('const showNotes = '.length)};`) as
    (hasNotes: boolean, on: boolean, editable: boolean, notes: string[] | null, draftLive: Record<string, string>) => boolean;
  const has = (notes: string[] | null) => !!notes?.some((x) => x.trim());

  test('整份 .pptx 一页讲稿都没有：讲稿栏照出，✎ 有地方点', () => {
    const notes = ['', '', ''];
    assert.equal(showNotes(has(notes), true, true, notes, {}), true);
  });
  test('把最后一页讲稿清空保存之后：讲稿栏还在，那一页没提交的讲稿意见还看得到', () => {
    const after = ['', ''];
    assert.equal(showNotes(has(after), true, true, after, { 'note:2': '这一页要加一句开场白' }), true);
    // 就算这份文件此刻判成不能当场改，挂着的讲稿意见也不会被藏起来
    assert.equal(showNotes(has(after), true, false, after, { 'note:2': '这一页要加一句开场白' }), true);
  });
  test('只能看的 deck / .pdf 没讲稿：还是不出那一栏（不白占地方）', () => {
    assert.equal(showNotes(false, true, false, null, {}), false);
    assert.equal(showNotes(false, false, true, ['', ''], {}), false);
    // 讲稿没读到（null）时不出 —— 没有可写的那一份
    assert.equal(showNotes(false, true, true, null, {}), false);
  });
  test('讲稿栏和放大图都按 showNotes 出', () => {
    assert.ok(PANE.includes('sideFor={showNotes ? (page) => noteCell(page) : undefined}'));
    assert.ok(!/sideFor=\{hasNotes/.test(PANE));
  });
});

describe('✎ 直接改讲稿', () => {
  const tools = between(PANE, 'const noteToolRow', 'const noteCell');
  const save = between(PANE, 'const saveNoteEdit', '\n  };\n');

  test('只在能当场改（主进程 canEditDeck → editable）时出现', () => {
    // 同一时刻只开一个编辑框（别的页的 ✎ 先藏起来，免得换页把没保存的字丢了）
    assert.match(tools, /\{editable && !noteEdit && \(/);
    assert.match(PANE, /setEditable\(!!res\.editable\)/);
  });

  test('保存走 deckWriteNote（写讲稿那条路径，主进程写前备份），不经过 sendToSession / 模型', () => {
    assert.ok(save.includes('window.kiroApi.deckWriteNote?.(sessionId, path, page, text, expectNote)'));
    assert.ok(!save.includes('sendToSession'));
    assert.ok(!save.includes('reviseVia'));
    assert.ok(!save.includes('enqueue('));
    // 写完拿重抽的讲稿核对；对不上就留着输入、写原因
    assert.ok(save.includes('livePane().setNotes(wrote.notes)'));
    assert.ok(save.includes('noteChanged(wrote.notes, page, text)'));
    // 不动这一页没提交的讲稿意见
    assert.ok(!save.includes('clearDraft'));
    assert.ok(!save.includes('typeDraft'));
  });

  test('拿打开时的讲稿当 expect（编辑期间被别人改过就不写）；换文件时编辑框关掉', () => {
    const save = between(PANE, 'const saveNoteEdit', '\n  };\n');
    assert.ok(save.includes('const expectNote = Array.isArray(notes) ? cur.base : undefined;'));
    assert.match(PANE, /useEffect\(\(\) => \{ setNoteEdit\(null\); \}, \[path\]\);/);
  });

  test('主进程那条写讲稿路径写前备份、按 expect 核对', () => {
    const MAIN = read('src/main/index.ts');
    const h = between(MAIN, "ipcMain.handle('deck:write-note'", "ipcMain.handle(");
    assert.ok(h.includes('backupDeck(want)'));
    assert.ok(h.includes('noteChanged(now, at, expect)'));
    assert.ok(h.includes('parseWriteNote('));
  });

  test('编辑框：Esc 取消、⌘/Ctrl+Enter 保存，下面有「保存」「取消」', () => {
    const ed = between(PANE, 'const noteEditor', '\n  };\n');
    assert.match(ed, /e\.key === 'Escape'/);
    assert.match(ed, /e\.key === 'Enter' && \(e\.metaKey \|\| e\.ctrlKey\)/);
    assert.ok(ed.includes("t('Save')"));
    assert.ok(ed.includes("t('Cancel')"));
  });
});

describe('讲稿限高、自己滚', () => {
  test('.rv-review-note 有 max-height + overflow-y:auto + overscroll-behavior:contain', () => {
    const r = rule('.rv-review-note');
    assert.match(r, /max-height:/);
    assert.match(r, /overflow-y: auto/);
    assert.match(r, /overscroll-behavior: contain/);
  });
  test('编辑框和放大图里的讲稿也限高可滚', () => {
    for (const sel of ['.rv-review .rv-note-edit-input', '.rv-zoom-note']) {
      const r = rule(sel);
      assert.match(r, /max-height:/, sel);
      assert.match(r, /overflow-y: auto/, sel);
    }
  });
});
