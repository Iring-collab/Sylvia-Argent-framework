import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMISSION_VERSION, allocateTurnBudget, DEFAULT_TURN_CONTEXT_CHARS,
  focusProjectionRevision, decideFocusDelivery,
} from '../core/context-admission.mjs'

test('1.65 coordinated envelope cannot overflow through four independent source caps', () => {
  assert.equal(ADMISSION_VERSION, '1.65')
  const b = allocateTurnBudget()
  assert.equal(b.totalChars, DEFAULT_TURN_CONTEXT_CHARS)
  assert.equal(b.recall + b.focus + b.work + b.stall, b.totalChars)
  assert.ok(b.recall > b.focus && b.focus > b.work && b.work > b.stall)
  assert.ok(Object.isFrozen(b))
})
test('budgets remain bounded even with invalid, tiny or excessive host settings', () => {
  assert.equal(allocateTurnBudget({ totalChars: -1 }).totalChars, 5200)
  assert.equal(allocateTurnBudget({ totalChars: Number.NaN }).totalChars, 5200)
  assert.equal(allocateTurnBudget({ totalChars: 100000 }).totalChars, 12000)
  for (const totalChars of [0, 40, 130, 600, 5200, 12000]) {
    const b = allocateTurnBudget({ totalChars })
    assert.equal(b.recall + b.focus + b.work + b.stall, totalChars)
  }
})
const anchor = { taskId: 'ws-example', goal: '修复串线', nextStep: '接上按需召回' }
const n = { id: 'progress-001', kind: 'status', taskId: 'ws-example',
  sourceSessionId: 'session-b', relation: 'same-task', state: 'in_progress',
  progressSummary: '35项回归通过', sourceRef: 'view:2026-11-24T10:01+08',
  occurredAt: '2026-11-24T10:01:00+08:00' }
test('focus revision ignores routine sourceRef and timestamps for identical progress', () => {
  const a = focusProjectionRevision({ anchor, notices: [n] })
  const b = focusProjectionRevision({ anchor,
    notices: [{ ...n, id: 'progress-002', sourceRef: 'view:2026-11-24T10:36+08',
      occurredAt: '2026-11-24T10:36:00+08:00' }] })
  assert.equal(a, b)
  assert.deepEqual(decideFocusDelivery({ revisionKey: b,
    previousRevisionKey: a }),
    { allow: false, reason: 'unchanged_focus_already_available' })
})
test('meaningful task progress or task switch causes another focus delivery', () => {
  const original = focusProjectionRevision({ anchor, notices: [n] })
  const changedProgress = focusProjectionRevision({ anchor,
    notices: [{ ...n, progressSummary: '42项回归通过' }] })
  const switched = focusProjectionRevision({ anchor: { ...anchor, taskId: 'ws-example-two' },
    notices: [] })
  assert.notEqual(changedProgress, original)
  assert.notEqual(switched, original)
  assert.equal(decideFocusDelivery({ revisionKey: changedProgress,
    previousRevisionKey: original }).reason, 'focus_projection_changed')
})
test('verified historical decisions retain distinct source identities', () => {
  const decision = { ...n, kind: 'decision', decisionSummary: '取消默认注入',
    progressSummary: '', id: 'decision-1' }
  const a = focusProjectionRevision({ anchor, notices: [decision] })
  const b = focusProjectionRevision({ anchor,
    notices: [{ ...decision, id: 'decision-2' }] })
  assert.notEqual(a, b)
})
test('focus digest is order independent for otherwise equal notices', () => {
  const x = { ...n, progressSummary: '进行中' }
  const y = { ...n, sourceSessionId: 'session-c', progressSummary: '已审查' }
  assert.equal(focusProjectionRevision({ anchor, notices: [x, y] }),
    focusProjectionRevision({ anchor, notices: [y, x] }))
})
test('focus is sent once, then recovered after real compaction only', () => {
  const key = focusProjectionRevision({ anchor, notices: [n] })
  assert.equal(decideFocusDelivery({ revisionKey: key }).reason, 'first_focus_projection')
  assert.equal(decideFocusDelivery({ revisionKey: key, previousRevisionKey: key }).allow, false)
  assert.equal(decideFocusDelivery({ revisionKey: key,
    previousRevisionKey: key, afterCompaction: true }).reason, 'focus_post_compaction_restore')
  assert.equal(decideFocusDelivery({ revisionKey: '' }).allow, false)
})
test('lack of focus anchor never borrows another room task', () => {
  assert.equal(focusProjectionRevision({ anchor: null, notices: [n] }), '')
  assert.equal(decideFocusDelivery({ revisionKey: '' }).reason, 'no_focus_revision')
})
