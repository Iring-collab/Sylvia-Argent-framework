import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateNormativeCondition as check, classifyFrameContentHygiene as classify }
  from '../core/memory-primitives.mjs';

test('rules respect the channel and explicit exclusions before relevance scoring', () => {
  const rule = {applicable_when: ['private_chat'], not_applicable_when: ['offline_mode']};
  assert.equal(check(rule, {channel: '私聊'}).applicable, true);
  assert.equal(check(rule, {channel: '公开群'}).matchedDimension, 'audience_channel');
  assert.equal(check(rule, {channel: '私聊', mode: 'offline_mode'}).reason, 'blacklist_exclusion');
  // Applicability ranks memory. A missing channel never grants read permission.
  assert.equal(check(rule, 'find the date').matchedDimension, null);
});

test('a short endpoint alias cannot match the middle of another word', () => {
  assert.equal(check({notApplicableWhen: ['cli']}, 'client').applicable, true);
  assert.equal(check({notApplicableWhen: ['cli']}, 'Run the CLI').applicable, false);
  assert.equal(check({applicableWhen: ['editor']}, {environment: 'terminal'}).applicable, false);
});

test('a wrapper and an imported log are distinct from first-hand dialogue', () => {
  assert.equal(classify({sessionId: 'relay-sample', role: 'user', text: 'echo'}).contentClass, 'injection');
  assert.equal(classify({text: '<runtime_tail>demo'}).quarantineRecommended, true);
  const lines = Array.from({length: 6}, (_, i) => '[2026-01-01 11:0' + i + '] demo');
  assert.equal(classify({role: 'user', text: lines.join('\n')}).contentClass, 'secondhand_transcript');
  assert.equal(classify({role: 'user', text: '周会改到周一。'}).quarantineRecommended, false);
});
