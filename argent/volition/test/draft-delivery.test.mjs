import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {collectLiveSignals} from '../expression-gate/adapters.mjs';
import {CHANNEL_PROFILES, computeDisturbanceCost} from '../expression-gate/gate-core.mjs';
import {
  stashDraft, transitionDraft, hasDraftSpokenOverlap, findReawakenCandidates,
  computeCalibrationStats, getDraft,
} from '../expression-gate/draft-box.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'argent-drafts-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}
const now = Date.parse('2026-01-08T19:30:00Z');
const blocks = (channel, signals) => computeDisturbanceCost(CHANNEL_PROFILES[channel],
  signals, {channel}, now).hardBlocks.map(x => x.reasonCode);

test('explicit channel quiet settings stay local and do not unpause delivery', t => {
  const root = temporary(t);
  const data = path.join(root, 'argent-data');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'im-channels-settings.json'), JSON.stringify({
    proactive: {qq_group: {quietEnabled: false, quietHoursCST: [1, 9]}},
  }));
  const group = collectLiveSignals(root, {channel: 'qq_group', now});
  const direct = collectLiveSignals(root, {channel: 'tg_private', now});
  assert.deepEqual(group.quietHoursCST, [0, 0]);
  assert.ok(!blocks('qq_group', group).includes('quiet_hours'));
  assert.ok(blocks('qq_group', {...group, channelPaused: true}).includes('channel_paused'));
  assert.ok(blocks('tg_private', direct).includes('quiet_hours'));
  assert.equal(direct.privateDirectTargetOk, false);
});

test('zero is still a hard stop outside an explicitly opted-in direct channel', () => {
  const limits = {maxPerDay: 0, zeroDailyMeansUnlimited: true, sentTodayOnChannel: 4};
  assert.ok(blocks('tg_private', {...limits, zeroDailyMeansUnlimited: false}).includes('daily_cap'));
  assert.ok(!blocks('tg_private', limits).includes('daily_cap'));
  assert.ok(blocks('qq_group', limits).includes('daily_cap'));
  assert.ok(blocks('qq_group', {
    qqPassiveWindowRequired: true, qqPassiveWindowOpen: false,
  }).includes('qq_passive_window_expired'));
});

test('a lexical match alone never marks a draft spoken or releases a blocked draft', t => {
  const dir = temporary(t);
  const body = {channel: 'tg_private', draftText: 'Check the garden moisture probe',
    topicTags: ['moisture', 'garden'], visibility: 'private_owner'};
  const draft = stashDraft(dir, body);
  const reply = 'We checked the garden moisture probe.';
  assert.ok(hasDraftSpokenOverlap(draft, reply).matched);
  assert.equal(getDraft(dir, draft.id, {audience: 'private'}).status, 'simmering');
  transitionDraft(dir, draft.id, 'spoken', {evidenceRef: 'fixture:message-3'});
  assert.equal(getDraft(dir, draft.id, {audience: 'private'}).status, 'spoken');
  assert.equal(computeCalibrationStats(dir).spokenCount, 1);
  assert.deepEqual(findReawakenCandidates(dir, {contextText: reply, audience: 'private'}), []);
  const withheld = stashDraft(dir, {...body, aegisBlocked: true, draftText: 'A different observation'});
  assert.throws(() => transitionDraft(dir, withheld.id, 'spoken', {force: true}), /aegis_blocked/);
});
