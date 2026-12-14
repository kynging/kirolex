/**
 * 侧栏会话菜单「🔧 排查卡住 / 被拦…」（renderer/recoveryRequest.ts）：
 * 已归档的会话不给这一项；菜单调出的卡用中性说明，程序弹的照旧；名字里不再用「恢复」（留给取消归档 / 备份恢复）。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { requestRecovery, takeRecoveryRequest, showTroubleshootItem, recoveryIntro } from '../src/renderer/recoveryRequest.ts';
import { t, zhEntries } from '../src/renderer/i18n.ts';

const root = path.resolve(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf-8');

describe('showTroubleshootItem：右键菜单显不显示这一项', () => {
  test('未归档的会话：显示', () => {
    assert.equal(showTroubleshootItem({ id: 's_1', archived: false }), true);
    assert.equal(showTroubleshootItem({ id: 's_1' }), true);
  });
  test('已归档的会话：不显示（要排查先取消归档）', () => {
    assert.equal(showTroubleshootItem({ id: 's_1796611395703_ffayxr', archived: true }), false);
  });
  test('还没落盘的 pending_：不显示', () => {
    assert.equal(showTroubleshootItem({ id: 'pending_abc' }), false);
    assert.equal(showTroubleshootItem({ id: '' }), false);
  });
  test('Sidebar 用的就是这个判定，且带 origin=menu', () => {
    const side = read('src/renderer/components/Sidebar.tsx');
    assert.ok(side.includes('{showTroubleshootItem(ctxSession) && ('));
    assert.ok(side.includes("requestRecovery(ctxSession.id, 'menu');"));
    assert.ok(side.includes("t('Troubleshoot stuck chat…')"));
  });
});

describe('requestRecovery / takeRecoveryRequest：带来源', () => {
  test('菜单调出 → menu；默认也是 menu；认领一次就没了', () => {
    requestRecovery('s_a', 'menu');
    assert.equal(takeRecoveryRequest('s_a'), 'menu');
    assert.equal(takeRecoveryRequest('s_a'), null);
    requestRecovery('s_b');
    assert.equal(takeRecoveryRequest('s_b'), 'menu');
  });
  test('程序弹的 → auto', () => {
    requestRecovery('s_c', 'auto');
    assert.equal(takeRecoveryRequest('s_c'), 'auto');
  });
  test('没有请求 / 空 id → null', () => {
    assert.equal(takeRecoveryRequest('s_none'), null);
    assert.equal(takeRecoveryRequest(null), null);
  });
});

describe('recoveryIntro：卡片说明按来源取', () => {
  test('主动调出的那张：menu 和 auto 不一样', () => {
    assert.equal(recoveryIntro('manual', 'menu'), 'menu');
    assert.equal(recoveryIntro('manual', 'auto'), 'auto');
  });
  test('出错自动弹的：按出错类型，跟来源无关（原文案不变）', () => {
    for (const k of ['safeguard', 'compact', 'stuck', 'silent'] as const) {
      assert.equal(recoveryIntro(k, 'menu'), k);
      assert.equal(recoveryIntro(k, 'auto'), k);
    }
  });
  test('menu 的说明是中性的（不说「卡住了 / 被拦」这条会话），auto 保持原文案', () => {
    const chat = read('src/renderer/components/ChatArea.tsx');
    const card = chat.slice(chat.indexOf('const SafeguardCard = memo'), chat.indexOf('// Kiro CLI does not expose exact per-turn token counts'));
    assert.match(card, /introKind === 'menu'[\s\S]{0,120}\? t\('When a chat gets stuck or keeps getting blocked, these are the ways out\.'\)\s*: t\('If this chat is stuck or keeps getting blocked, pick a way out below\.'\)/);
    assert.ok(card.includes("t('🔧 Troubleshoot this chat')"));
    assert.ok(chat.includes('origin={manualRecovery.origin}'));
    const menu = t('zh', 'When a chat gets stuck or keeps getting blocked, these are the ways out.');
    const auto = t('zh', 'If this chat is stuck or keeps getting blocked, pick a way out below.');
    assert.equal(menu, '会话卡住或被拦时，可以用下面这些办法。');
    assert.equal(auto, '这条会话卡住了、或者一直被拦，从下面选一个出路。');
    assert.equal(t('zh', '🔧 Troubleshoot this chat'), '🔧 排查这条会话');
    assert.equal(t('zh', 'Troubleshoot stuck chat…'), '排查卡住 / 被拦…');
  });
});

describe('i18n：没有残留「恢复这条会话」', () => {
  test('中文表里没有', () => {
    const left = zhEntries().filter(([k, zh]) => zh.includes('恢复这条会话') || /Recover this chat/.test(k));
    assert.deepEqual(left, []);
  });
  test('源码里也没有', () => {
    for (const f of ['src/renderer/components/Sidebar.tsx', 'src/renderer/components/ChatArea.tsx', 'src/renderer/i18nZh/chat.ts', 'src/renderer/i18nZh/shell.ts', 'src/renderer/recoveryRequest.ts']) {
      const s = read(f);
      assert.ok(!s.includes('恢复这条会话') && !s.includes('Recover this chat'), f);
    }
  });
});
