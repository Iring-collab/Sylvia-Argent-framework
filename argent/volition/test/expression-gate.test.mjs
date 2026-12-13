import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateExpressionGate, hasForbiddenScoreField } from '../expression-gate/gate-core.mjs';
import { stashDraft, listDrafts, findReawakenCandidates } from '../expression-gate/draft-box.mjs';
import { runDoctor } from '../expression-gate/adapters.mjs';

test('VOLITION expression-gate: enforces AEGIS cross-audience lock, rejects affinity scores, and stashes unsent drafts', () => {
  assert.equal(hasForbiddenScoreField({ favorability: 80 }), true);

  // Private memory attempted toward public group -> hard AEGIS block
  const blocked = evaluateExpressionGate(
    {
      channel: 'qq_group',
      draftText: 'Private note that must never leak to group',
      visibility: 'private_owner',
      sourceClass: 'class_b_shared',
      relevance: 0.99,
      novelty: 0.99,
      resonance: 0.99,
      contextProximity: 0.99,
    },
    { proactiveEnabled: true, consecutiveBotTurns: 0, recentGroupMessagesByAgent1h: 0 },
    { nowMs: Date.parse('2026-12-13T07:00:00.000Z') },
  );
  assert.equal(blocked.allowSend, false);
  assert.equal(blocked.aegis.ok, false);

  // Stash & reawaken in isolated temp directory
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'exp-gate-test-'));
  const stashed = stashDraft(tmp, {
    channel: 'tg_private',
    draftText: 'A quiet thought about distributed consensus clocks',
    visibility: 'private_owner',
    topicTags: ['consensus', 'clocks'],
    cueKeywords: ['lamport', 'consensus'],
    reasonCode: 'below_threshold',
  });
  assert.ok(stashed.id);
  // Public audience must see 0 private drafts
  assert.equal(listDrafts(tmp, { audience: 'public_group' }).length, 0);
  // Private audience sees the draft and reawakens on matching cue
  assert.equal(listDrafts(tmp, { audience: 'private' }).length, 1);
  const woken = findReawakenCandidates(tmp, {
    contextText: 'Let us revisit lamport consensus today',
    channel: 'tg_private',
    audience: 'private',
  });
  assert.ok(woken.length >= 1);

  const doc = runDoctor({ dataDir: tmp, now: Date.parse('2026-12-13T07:00:00.000Z') });
  assert.equal(doc.ok, true);
  fs.rmSync(tmp, { recursive: true, force: true });
});
