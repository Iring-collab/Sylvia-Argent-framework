import test from 'node:test'
import assert from 'node:assert/strict'
import { calibrateRoutePolicy, createExecutionBudget, MAX_ATTEMPTS } from '../core/execution-budget.mjs'

test('calibrateRoutePolicy differentiates reasoning, fast, and default routes without substring false positives', () => {
  assert.equal(calibrateRoutePolicy('deepseek-reasoner').profile, 'reasoning')
  assert.equal(calibrateRoutePolicy('deepseek-reasoner').silentReasoningChars, 32000)
  assert.equal(calibrateRoutePolicy('wb-deepseek-v4-1-flash').profile, 'fast')
  assert.equal(calibrateRoutePolicy('wb-deepseek-v4-1-flash').silentReasoningChars, 16000)
  // Regression: "gemini" contains "mini", "elite" contains "lite" — must stay default (32k)
  assert.equal(calibrateRoutePolicy('gemini-4-argon').profile, 'default')
  assert.equal(calibrateRoutePolicy('gemini-4-argon').silentReasoningChars, 32000)
  assert.equal(calibrateRoutePolicy('elite-model').profile, 'default')
  assert.equal(calibrateRoutePolicy('unknown-model').profile, 'default')
})

test('AS4: waiting on external job is never treated as stall', () => {
  const b = createExecutionBudget({ modelId: 'deepseek-reasoner' })
  const r = b.decideRecovery({ reason: 'silent-reasoning', waitingExternal: true })
  assert.equal(r.action, 'wait')
  assert.equal(r.reason, 'external_wait_not_stall')
  assert.equal(b.snapshot().totalContinuations, 0)
})

test('AG5: per-category budget exhausts and emits structured hand-back', () => {
  const b = createExecutionBudget({ modelId: 'wb-deepseek-v4-1-flash' })
  const r1 = b.decideRecovery({ reason: 'reasoning-loop', stage: 'stream' })
  assert.equal(r1.action, 'continue')
  assert.equal(r1.remainingCategory, 0)

  const r2 = b.decideRecovery({ reason: 'reasoning-loop', stage: 'stream' })
  assert.equal(r2.action, 'handback')
  assert.equal(r2.reason, 'retry_budget_exhausted')
  assert.equal(r2.handback.status, 'handback')
  assert.match(r2.handback.summary, /BEACON 执行预算已耗尽/)
  assert.equal(r2.handback.repeatedFailures[0].reason, 'reasoning-loop')
})

test('AG1: user interruption cancels continuation and resetForNewTurn cleanly starts next turn', () => {
  const b = createExecutionBudget({ modelId: 'deepseek-reasoner' })
  assert.equal(b.decideRecovery({ reason: 'silent-reasoning' }).action, 'continue')
  b.recordUserInterrupt()
  assert.equal(b.decideRecovery({ reason: 'silent-reasoning' }).action, 'abort')
  // Explicit resetForNewTurn clears interruptedByUser and allows route update
  const reset = b.resetForNewTurn({ modelId: 'wb-deepseek-v4-1-flash' })
  assert.equal(reset.reset, true)
  assert.equal(reset.profile, 'fast')
  assert.equal(b.decideRecovery({ reason: 'silent-reasoning' }).action, 'continue')
})

test('attempts history is strictly bounded by MAX_ATTEMPTS', () => {
  const b = createExecutionBudget({ modelId: 'deepseek-reasoner' })
  for (let i = 0; i < MAX_ATTEMPTS + 25; i++) {
    b.recordProgress({ evidenceRef: `ev:${i}` })
  }
  assert.equal(b.snapshot().attemptsCount, MAX_ATTEMPTS)
})

test('verified progress resets category streak but unverified progress is rejected', () => {
  const b = createExecutionBudget({ modelId: 'wb-deepseek-v4-1-flash' })
  assert.equal(b.recordProgress({ evidenceRef: '' }).accepted, false)
  assert.equal(b.decideRecovery({ reason: 'silent-reasoning' }).action, 'continue')
  assert.equal(b.recordProgress({ evidenceRef: 'commit:abc123' }).accepted, true)
  assert.equal(b.decideRecovery({ reason: 'silent-reasoning' }).action, 'continue')
  const r3 = b.decideRecovery({ reason: 'silent-reasoning' })
  assert.equal(r3.action, 'handback')
  assert.equal(r3.handback.completedProgressCount, 1)
})

test('text bleed cuts immediately without continuation', () => {
  const b = createExecutionBudget({ modelId: 'deepseek-reasoner' })
  const r = b.decideRecovery({ reason: 'repeating-cycle', stage: 'stream' })
  assert.equal(r.action, 'cut')
  assert.equal(r.handback.status, 'handback')
  assert.equal(b.snapshot().totalContinuations, 0)
})
