import test from 'node:test'
import assert from 'node:assert/strict'
import {
  allocateTurnBudget, composeDerivedContext, decideRoomWorkDelivery,
} from '../core/context-admission.mjs'

const task = 'DEMO-62'
const base = () => [
  { kind: 'recall', authorized: true, text: 'shared memory source' },
  { kind: 'focus', authorized: true, text: 'focus state', taskId: task,
    revisionKey: 'f-a', noticeCount: 1 },
  { kind: 'work', authorized: true, text: 'room work snapshot', taskId: task,
    revisionKey: 'w-a' },
  { kind: 'stall', authorized: true, text: 'local stall warning' },
]
test('four streams are selected once under a single bounded envelope', () => {
  const r = composeDerivedContext({ candidates: base() })
  assert.deepEqual(r.selected.map(x => x.kind), ['recall', 'focus', 'work', 'stall'])
  assert.deepEqual(Object.keys(r.chars), ['recall', 'focus', 'work', 'stall'])
  assert.equal(r.usedChars, r.selected.reduce((n, x) => n + x.text.length, 0))
  assert.ok(r.usedChars <= r.budget.totalChars)
})
test('same verified task anchor-only Focus is covered by new room Work', () => {
  const arr = base().map(x => x.kind === 'focus' ? { ...x, noticeCount: 0 } : x)
  const r = composeDerivedContext({ candidates: arr })
  assert.deepEqual(r.selected.map(x => x.kind), ['recall', 'work', 'stall'])
  assert.equal(r.coveredFocusRevision, 'f-a')
  assert.equal(r.reasons.same_task_anchor_covered_by_work, 1)
})
test('cross-room notices remain even when same-room Working State is present', () => {
  const r = composeDerivedContext({ candidates: base() })
  assert.ok(r.selected.some(x => x.kind === 'focus'))
  assert.equal(r.coveredFocusRevision, null)
})
test('different task identifiers never trigger semantic suppression', () => {
  const arr = base().map(x => x.kind === 'focus'
    ? { ...x, taskId: 'DEMO-78', noticeCount: 0 } : x)
  assert.ok(composeDerivedContext({ candidates: arr }).selected.some(x => x.kind === 'focus'))
})
test('unverified source and malicious extra form do not enter the package', () => {
  const r = composeDerivedContext({ candidates: [
    { kind: 'recall', text: 'private unapproved', authorized: false },
    { kind: 'continuity', text: 'previous room raw transcript', authorized: true },
    { kind: 'work', text: 'verified present-room work', authorized: true },
  ] })
  assert.deepEqual(r.selected.map(x => x.kind), ['work'])
  assert.equal(r.reasons.not_authorized, 1)
  assert.equal(r.reasons.unknown_source, 1)
})
test('one source cannot stuff the entire budget even if others are idle', () => {
  const cap = allocateTurnBudget({ totalChars: 1000 })
  const r = composeDerivedContext({ candidates: [
    { kind: 'recall', authorized: true, text: 'r'.repeat(cap.recall + 1) },
    { kind: 'stall', authorized: true, text: 's'.repeat(cap.stall) },
  ], totalChars: 1000 })
  assert.deepEqual(r.selected.map(x => x.kind), ['stall'])
  assert.equal(r.reasons.over_source_budget, 1)
  assert.equal(r.usedChars, cap.stall)
})
test('duplicate source and duplicate bytes from separate sources are suppressed', () => {
  const r = composeDerivedContext({ candidates: [
    { kind: 'recall', authorized: true, text: 'same facts' },
    { kind: 'recall', authorized: true, text: 'another recall' },
    { kind: 'focus', authorized: true, text: 'same facts', taskId: 'DEMO-62', noticeCount: 1 },
  ] })
  assert.deepEqual(r.selected.map(x => x.kind), ['recall'])
  assert.equal(r.reasons.duplicate_source, 1)
  assert.equal(r.reasons.duplicate_content, 1)
})
test('zero budget is valid and adds no synthetic filler', () => {
  const r = composeDerivedContext({ candidates: base(), totalChars: 0 })
  assert.equal(r.usedChars, 0)
  assert.equal(r.selected.length, 0)
})
test('arbitrary source order cannot reallocate or change fixed priority', () => {
  const r1 = composeDerivedContext({ candidates: base() })
  const r2 = composeDerivedContext({ candidates: base().reverse() })
  assert.deepEqual(r1.selected.map(x => x.kind), r2.selected.map(x => x.kind))
  assert.deepEqual(r1.chars, r2.chars)
})


test('verified task aliases suppress only the redundant focus anchor', () => {
  const r = composeDerivedContext({ candidates: [
    { kind: 'focus', authorized: true, text: 'task anchor',
      taskId: 'DEMO-62', taskAliases: ['ws-focus'], noticeCount: 0, revisionKey: 'f-key' },
    { kind: 'work', authorized: true, text: 'current work snapshot',
      taskId: 'ws-focus', revisionKey: 'w-key' },
  ] })
  assert.deepEqual(r.selected.map(x => x.kind), ['work'])
  assert.equal(r.coveredFocusRevision, 'f-key')
})
test('stale Working State is not a current status update in 1.62', () => {
  assert.deepEqual(decideRoomWorkDelivery({
    revisionKey: 'old-status', sourceFresh: false,
  }), { allow: false, reason: 'stale_work_requires_source_refresh' })
  assert.equal(decideRoomWorkDelivery({
    revisionKey: 'fresh-status', sourceFresh: true,
  }).allow, true)
})
