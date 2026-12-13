import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyLedgerReplay } from '../core/ledger-replay.mjs'

test('new delivery starts once', () => {
  assert.equal(classifyLedgerReplay(null), 'start')
  assert.equal(classifyLedgerReplay(undefined), 'start')
})

test('handled re-delivery only ACKs the existing durable receipt', () => {
  assert.equal(classifyLedgerReplay({ state: 'handled', response_ref: 'relay:known' }), 'ack_existing')
})

test('interrupted or unresolved executions must never start twice', () => {
  assert.equal(classifyLedgerReplay({ state: 'running' }), 'reconcile_interrupted')
  assert.equal(classifyLedgerReplay({ state: 'needs_reconciliation' }), 'require_manual')
})

test('explicitly authorized retry is distinct from interruption', () => {
  assert.equal(classifyLedgerReplay({ state: 'retry_approved' }), 'approved_retry')
})

test('durable result and submitted receipt resume without executing again', () => {
  for (const state of ['result_ready', 'receipt_sent']) {
    assert.equal(classifyLedgerReplay({ state }), 'resume_delivery')
  }
})
