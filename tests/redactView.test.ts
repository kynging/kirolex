import assert from 'node:assert/strict';
import { test } from 'node:test';
import { REDACT_RULE_LABEL, fileKind, sampleText, sortedFiles } from '../src/renderer/redactView.ts';
import { REDACT_RULE_IDS } from '../src/main/redact.ts';

/* 设置 →「清理记录里的凭证」预览的展示逻辑 */

test('每条规则都有界面名字', () => {
  for (const id of REDACT_RULE_IDS) assert.ok(REDACT_RULE_LABEL[id], id);
});

test('预览一处：前 6 个字符后面带省略号，换行压成空格', () => {
  assert.deepEqual(sampleText({ rule: 'aws-access-key-id', before: 'IOSFOD', after: '…MPLE[' }), { before: 'IOSFOD…', after: '…MPLE[…' });
  assert.equal(sampleText({ rule: 'private-key', before: '\nMIIEv', after: '[已遮]--' }).before, ' MIIEv…');
});

test('文件按处数多的在前；分类标签', () => {
  const s = sortedFiles([{ rel: 'logs/b.log', hits: 1, samples: [] }, { rel: 'logs/a.log', hits: 1, samples: [] }, { rel: 'sessions/s_1/transcript.jsonl', hits: 5, samples: [] }]);
  assert.deepEqual(s.map((f) => f.rel), ['sessions/s_1/transcript.jsonl', 'logs/a.log', 'logs/b.log']);
  assert.equal(fileKind('sessions/s_1/transcript.jsonl'), 'Chat transcript');
  assert.equal(fileKind('sessions/s_1/events.jsonl.1'), 'Run events');
  assert.equal(fileKind('failures/s_1/x/prompt.txt'), 'Diagnostic bundle');
  assert.equal(fileKind('draft-pastes.json'), 'Paste');
});
