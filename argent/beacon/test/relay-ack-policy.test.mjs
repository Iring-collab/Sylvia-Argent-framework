import test from 'node:test'
import assert from 'node:assert/strict'
import { ACK_ALLOWED_LEVELS, validateAckPolicy } from '../adapters/node-host/relay-ack-policy.mjs'

test('rejects removed seen level and unknown levels', () => {
  const seen = validateAckPolicy({ level: 'seen', kind: 'receipt' })
  assert.equal(seen.ok, false)
  assert.equal(seen.error, 'bad_level')
  assert.deepEqual(seen.allowed, ACK_ALLOWED_LEVELS)

  const bogus = validateAckPolicy({ level: 'ack', kind: 'note' })
  assert.equal(bogus.ok, false)
  assert.equal(bogus.error, 'bad_level')
})

test('delivered is allowed without response_ref', () => {
  assert.deepEqual(validateAckPolicy({ level: 'delivered', kind: 'task' }), { ok: true, verifyRef: false })
})

test('handled on task strictly requires response_ref (fail-closed on unknown kind too)', () => {
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'task' }), {
    ok: false,
    error: 'handled_requires_response_ref',
  })
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'task', response_ref: '   ' }), {
    ok: false,
    error: 'handled_requires_response_ref',
  })
  assert.deepEqual(validateAckPolicy({ level: 'handled' }), {
    ok: false,
    error: 'handled_requires_response_ref',
  })
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'task', response_ref: 'relay:abc' }), {
    ok: true,
    verifyRef: true,
  })
})

test('handled on receipt and note allows empty response_ref, and still verifies ref when supplied', () => {
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'receipt' }), { ok: true, verifyRef: false })
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'note', response_ref: '' }), { ok: true, verifyRef: false })
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'receipt', response_ref: 'relay:abc' }), {
    ok: true,
    verifyRef: true,
  })
  assert.deepEqual(validateAckPolicy({ level: 'handled', kind: 'note', response_ref: 'git:1234567' }), {
    ok: true,
    verifyRef: true,
  })
})
