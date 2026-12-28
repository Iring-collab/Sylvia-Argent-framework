import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyStepMemoryDecay, hashSectionSnapshot, evaluateIdleCompactionGate,
  classifyCacheDropCause, normalizePrefixTelemetry,
} from '../core/kv-cache-3fs.mjs';

const bg = Object.freeze({
  id: 'argent-short-term', title: 'Sample memo number 24', text: 'A'.repeat(480),
  isMemory: true, memoryPriority: 3, privateOnly: true,
});
const opts = {
  enabled: true, isEngineeringLoop: true, step: 4,
  step1DeliveredFingerprints: new Map([[bg.id, hashSectionSnapshot(bg)]]),
};

test('only an unchanged, previously delivered background becomes a private index', () => {
  const result = applyStepMemoryDecay([bg], opts);
  assert.equal(result.applied, true);
  assert.deepEqual(result.collapsedIds, [bg.id]);
  assert.equal(result.sections[0].privateOnly, true);
  assert.ok(!result.sections[0].text.includes(bg.title));
  assert.ok(result.savedChars > 0);
  assert.equal(bg.text.length, 480);
});

test('steering, changed facts, media, ambiguous IDs and high priority preserve context', () => {
  for (const arg of [{step: 3}, {hasSteer: true}, {hasTopicShift: true},
    {hasFactualDispute: true}, {enabled: 1}, {isEngineeringLoop: false},
    {step1DeliveredFingerprints: null}]) {
    assert.equal(applyStepMemoryDecay([bg], {...opts, ...arg}).applied, false);
  }
  for (const arg of [{title: 'Edited'}, {text: 'B'.repeat(480)}, {images: ['demo']}, {memoryPriority: 1}]) {
    assert.equal(applyStepMemoryDecay([{...bg, ...arg}], opts).applied, false);
  }
  assert.equal(applyStepMemoryDecay([bg, bg], opts).applied, false);
});

test('a recalled event stays intact even if a producer marks it collapsible', () => {
  const event = {...bg, id: 'argent-memory-recall', collapsibleBackground: true};
  const result = applyStepMemoryDecay([event], {
    ...opts, step1DeliveredFingerprints: {[event.id]: hashSectionSnapshot(event)},
  });
  assert.deepEqual(result.sections, [event]);
  assert.equal(result.applied, false);
});

test('idle compaction requires a quiet, unchanged, sufficiently full session', () => {
  const ready = {activeTokens: 7000, budgetTokens: 10000, idleMs: 40_000_000, framesSinceCheckpoint: 50};
  assert.equal(evaluateIdleCompactionGate(ready).allow, true);
  for (const change of [{hasActiveTurn: true}, {hasUnclosedTools: true}, {versionMatches: false},
    {activeTokens: 200}, {idleMs: 1}, {framesSinceCheckpoint: 1}]) {
    assert.equal(evaluateIdleCompactionGate({...ready, ...change}).allow, false);
  }
});

test('telemetry omits prompt text and does not attribute an unexplained cache miss', () => {
  assert.deepEqual(normalizePrefixTelemetry({text: 'demo', prefixHash: 'invalid', prefixStable: false}),
    {prefixStable: false});
  assert.equal(classifyCacheDropCause({cacheDrop: true, prefixStable: false}), 'unknown');
  assert.equal(classifyCacheDropCause({cacheDrop: true, compacted: true}), 'internal_compaction');
});
