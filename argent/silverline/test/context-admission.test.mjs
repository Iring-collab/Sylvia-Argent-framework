import test from 'node:test'
import assert from 'node:assert/strict'
import { ADMISSION_VERSION, classifyRecallDocument, decideContextAdmission as decide } from '../core/context-admission.mjs'

test('context admission uses the current 1.65 version', () => {
  assert.equal(ADMISSION_VERSION, '1.65')
})
test('automatic previous-room tail never enters another room', () => {
  assert.deepEqual(decide({ kind: 'continuity', currentSessionId: 'A', sourceSessionId: 'B', authorized: true }),
    { allow: false, reason: 'automatic_cross_room_transcript_denied' })
  assert.equal(decide({ kind: 'continuity', currentSessionId: 'A', sourceSessionId: 'B',
    explicitCrossRoom: true, matched: true, authorized: true }).allow, false)
})
test('same-room continuity is permitted', () => {
  assert.equal(decide({ kind: 'continuity', currentSessionId: 'A', sourceSessionId: 'A', authorized: true }).allow, true)
})
test('unauthorized context cannot bypass classification', () => {
  assert.equal(decide({ kind: 'recall', scope: 'shared_memory', matched: true }).reason, 'authorization_missing')
  assert.equal(decide({ kind: 'focus', relationVerified: true }).allow, false)
})
test('shared memories stay available when actually retrieved', () => {
  assert.equal(decide({ kind: 'recall', scope: 'shared_memory', matched: true, authorized: true }).allow, true)
})
test('latest short-term entry is not itself a retrieval match', () => {
  assert.equal(decide({ kind: 'recall', scope: 'recent_memory', matched: false, authorized: true }).allow, false)
  assert.equal(decide({ kind: 'recall', scope: 'recent_memory', matched: true, authorized: true }).allow, true)
})
test('room work requires relation or explicit relevant retrieval', () => {
  assert.equal(decide({ kind: 'recall', scope: 'room_work', matched: true, authorized: true }).allow, false)
  assert.equal(decide({ kind: 'recall', scope: 'room_work', relationVerified: true, authorized: true }).allow, true)
  assert.equal(decide({ kind: 'recall', scope: 'room_work', explicitCrossRoom: true, matched: true, authorized: true }).allow, true)
  assert.equal(decide({ kind: 'recall', scope: 'room_work', explicitCrossRoom: true, authorized: true }).allow, false)
})
test('focus projection requires verified provenance', () => {
  assert.equal(decide({ kind: 'focus', relationVerified: true, authorized: true }).allow, true)
  assert.equal(decide({ kind: 'focus', authorized: true }).allow, false)
})
test('unclassified content is rejected', () => {
  assert.equal(decide({ kind: 'recall', scope: 'unknown', matched: true, authorized: true }).allow, false)
})
test('memory classifications are separate from work focus', () => {
  assert.equal(classifyRecallDocument({ kind: 'long_term', ref: 'memory/long_term_memory.md' }), 'shared_memory')
  assert.equal(classifyRecallDocument({ kind: 'event', ref: 'memory/events/e.json' }), 'shared_memory')
  assert.equal(classifyRecallDocument({ kind: 'short_term', ref: 'memory/short_term_memory.md' }), 'recent_memory')
  assert.equal(classifyRecallDocument({ ref: 'memory/working_state.md' }), 'room_work')
  assert.equal(classifyRecallDocument({ kind: 'unknown' }), 'unknown')
})
