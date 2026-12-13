import test from 'node:test';
import assert from 'node:assert/strict';
import { extractStructuredDigest } from '../core/tool-digest.mjs';
import { stripCompletedTurnReasoning } from '../core/context-trim.mjs';

test('SILVERLINE tool-digest & context-trim: KV-preserving digest and historical reasoning strip', () => {
  const big = 'line_content_1234567890\n'.repeat(2000);
  const dig = extractStructuredDigest('fs_read', big);
  assert.equal(typeof dig.sha256, 'string');
  assert.equal(dig.sha256.length, 64);
  assert.ok(dig.chars > 4096);
  assert.ok(dig.head.length > 0);

  const msgs = [
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'old_thought_should_strip' }, { type: 'text', text: 'ans 1' }] },
    { role: 'user', content: 'turn 2' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'active_turn_thought_keep' }, { type: 'text', text: 'ans 2' }] },
  ];
  const trimmed = stripCompletedTurnReasoning(msgs);
  const out = trimmed.messages;
  assert.equal(out[1].content.some((b) => b.type === 'thinking'), false);
  assert.equal(out[3].content.some((b) => b.type === 'thinking'), true);
  assert.equal(trimmed.strippedBlocks, 1);
  assert.equal(trimmed.lastRealUserIdx, 2);
});
