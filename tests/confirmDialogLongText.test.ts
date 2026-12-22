import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { takeOverDetails, takeOverSections, type ScheduleView } from '../src/renderer/scheduleView.ts';

/*
  2026-12-22（kyn-desktop，远程桌面 1280×720）：定时任务横幅「确认」弹出的确认框「根本看不全内容」——
  整段提示词 / 检查命令 / 目标 / 周期全塞进 message（不限高、不能滚），长提示词把下半截和按钮挤出窗口。
*/
const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), 'utf-8');
const CHAT = read('../src/renderer/components/ChatArea.tsx');
const DIALOG = read('../src/renderer/components/ConfirmDialog.tsx');
const CSS = read('../src/renderer/styles/global.css');

const rule = (selector: string) => {
  const at = CSS.indexOf(`${selector} {`);
  assert.ok(at >= 0, `missing CSS rule ${selector}`);
  return CSS.slice(at, CSS.indexOf('}', at));
};

const longJob = (): ScheduleView => ({
  id: 'j1', sessionId: 's1', prompt: '巡检'.repeat(1500), describe: '每天 08:30', runs: 0, maxRuns: 100, paused: false,
  lastRunAt: null, lastError: null, nextRunAt: null, until: '指标全部正常',
  checkCommand: 'node scripts/check.mjs \\\n  --account main \\\n  --threshold 0.95',
  expiresAt: null, defHash: 'h',
});

describe('the schedule confirm: one sentence in message, the full task in detail', () => {
  test('takeOverDetails is passed as detail (not spliced into message); sections are passed too', () => {
    const at = CHAT.indexOf('className="schedule-banner-confirm"');
    const btn = CHAT.slice(CHAT.lastIndexOf('{scheduleSummary.live?.needsConfirm', at), CHAT.indexOf('</button>', at));
    const call = btn.slice(btn.indexOf('setConfirm({'), btn.indexOf('onConfirm:'));
    assert.match(call, /detail: takeOverDetails\(job, findLang\),/);
    assert.match(call, /detailSections: takeOverSections\(job, findLang\),/);
    const message = call.slice(call.indexOf('message:'), call.indexOf('detail:'));
    assert.doesNotMatch(message, /takeOverDetails|\$\{/, 'message is only the one sentence');
  });

  test('no other confirm call splices a long text into message', () => {
    assert.doesNotMatch(CHAT, /message: `[^`]*\$\{takeOverDetails/);
    assert.doesNotMatch(CHAT, /message: `[^`]*\$\{bgRerunDetails/);
    assert.match(CHAT, /detail: bgRerunDetails\(job, findLang\),/, 'the "run again here" confirm also uses detail');
  });

  test('sections: prompt / check command (code block) / goal / schedule / expiry, each with its own heading, nothing cut', () => {
    const job = longJob();
    const s = takeOverSections(job, 'en');
    assert.deepEqual(s.map((x) => x.label), ['Prompt (sent each time)', 'Check command (runs in a shell on this computer):', 'Goal', 'Schedule', 'Expires']);
    assert.equal(s[0].text, job.prompt, 'the 3000-character prompt is complete');
    assert.equal(s[0].text.length, 3000);
    assert.equal(s[1].code, true, 'check command shown as code');
    assert.equal(s[1].text, job.checkCommand, 'multi-line command complete');
    assert.equal(s[4].text, 'Never expires');
    assert.match(takeOverDetails(job, 'en'), /Expires: Never expires$/, 'the copied full text has the expiry too');
    assert.equal(takeOverSections({ ...job, checkCommand: null, until: null }, 'en').length, 3, 'no empty sections');
  });
});

describe('ConfirmDialog: bounded, title and buttons always visible, the middle scrolls', () => {
  test('markup: title, then a scrollable body (message, copy button, sections or detail), then the buttons', () => {
    const h3 = DIALOG.indexOf('<h3>{request.title}</h3>');
    const body = DIALOG.indexOf('<div className="confirm-dialog-body">');
    const actions = DIALOG.indexOf('<div className="actions">');
    assert.ok(h3 > 0 && body > h3 && actions > body, 'title → body → buttons');
    const inside = DIALOG.slice(body, actions);
    assert.match(inside, /\{request\.message\}/);
    assert.match(inside, /className="confirm-dialog-copy"/, 'copy-full-text button');
    assert.match(inside, /request\.detailSections \?/);
    assert.match(inside, /s\.code\s*\?\s*<pre className="confirm-dialog-detail confirm-dialog-code">\{s\.text\}<\/pre>/);
    assert.match(DIALOG, /navigator\.clipboard\?\.writeText\(text\)/);
    assert.match(DIALOG, /permission-dialog confirm-dialog/);
  });

  test('CSS: ~90% of the window, flex column, header / buttons fixed, body scrolls vertically, no horizontal scroll, wrapping monospace', () => {
    const box = rule('.permission-dialog.confirm-dialog');
    assert.match(box, /display: flex/);
    assert.match(box, /flex-direction: column/);
    assert.match(box, /max-height: 90vh/);
    assert.ok(CSS.includes('.permission-dialog.confirm-dialog > h3,\n.permission-dialog.confirm-dialog > .actions { flex-shrink: 0; }'));
    const body = rule('.confirm-dialog-body');
    assert.match(body, /overflow-y: auto/);
    assert.match(body, /overflow-x: hidden/);
    assert.match(body, /min-height: 0/, 'lets the body shrink so the buttons stay in view');
    const detail = rule('.confirm-dialog-detail');
    assert.match(detail, /white-space: pre-wrap/);
    assert.match(detail, /overflow-wrap: anywhere/);
    assert.match(rule('.confirm-dialog-code'), /font-family: var\(--font-mono/);
  });
});
