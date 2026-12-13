import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { findBodyDuplicate } from '../adapters/node-host/relay-dedupe.mjs'

function makeDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE message(
      id TEXT PRIMARY KEY, source_principal TEXT NOT NULL, source_msg_id TEXT NOT NULL,
      kind TEXT NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL,
      created_at_server TEXT NOT NULL, deleted_at TEXT, routing_hash TEXT
    );
    CREATE TABLE delivery(
      message_id TEXT NOT NULL, recipient TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      PRIMARY KEY(message_id, recipient)
    );
  `)
  return db
}

function insert(db, { id = 'm1', bodyHash = 'h1', kind = 'task', routingHash = 'r1', at = '2026-12-06T16:30:00.000Z', principal = 'antigravity', recipients = ['host'], state = 'pending' } = {}) {
  db.prepare('INSERT INTO message(id, source_principal, source_msg_id, kind, body, body_hash, created_at_server, routing_hash) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, principal, 'src-' + id, kind, 'body', bodyHash, at, routingHash)
  for (const recipient of recipients) {
    db.prepare('INSERT INTO delivery(message_id, recipient, state) VALUES (?,?,?)').run(id, recipient, state)
  }
}

const NOW = Date.parse('2026-12-06T16:35:00.000Z')

test('同一份正文在窗口内并回已有消息', () => {
  const db = makeDb()
  insert(db)
  const hit = findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 900000, now: NOW })
  assert.equal(hit?.id, 'm1')
  assert.equal(hit?.ageMs, 300000)
  assert.deepEqual(hit?.accepted, ['host'])
})

test('超出窗口不吸收', () => {
  const db = makeDb()
  insert(db)
  const hit = findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 60000, now: NOW })
  assert.equal(hit, null)
})

test('窗口设 0 表示关闭', () => {
  const db = makeDb()
  insert(db)
  assert.equal(findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 0, now: NOW }), null)
})

test('收件人集合不同不吸收', () => {
  const db = makeDb()
  insert(db, { recipients: ['host', 'gemini'] })
  assert.equal(findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 900000, now: NOW }), null)
})

test('旧投递已判死不吸收', () => {
  const db = makeDb()
  insert(db, { state: 'dead' })
  assert.equal(findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 900000, now: NOW }), null)
})

test('已处理、已送达、在跑的投递都吸收', () => {
  for (const state of ['handled', 'delivered', 'seen', 'retry']) {
    const db = makeDb()
    insert(db, { state })
    assert.equal(findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 900000, now: NOW })?.id, 'm1', state)
  }
})

test('不同发件主体、不同 kind、不同 routing 都不吸收', () => {
  const db = makeDb()
  insert(db)
  const base = { bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 900000, now: NOW }
  assert.equal(findBodyDuplicate(db, { ...base, principal: 'gemini' }), null)
  assert.equal(findBodyDuplicate(db, { ...base, principal: 'antigravity', kind: 'note' }), null)
  assert.equal(findBodyDuplicate(db, { ...base, principal: 'antigravity', routingHash: 'r2' }), null)
})

test('routing_hash 为空时只与同为空的旧消息比对', () => {
  const db = makeDb()
  insert(db, { routingHash: null })
  assert.equal(findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: null, targets: ['host'], windowMs: 900000, now: NOW })?.id, 'm1')
  assert.equal(findBodyDuplicate(db, { principal: 'antigravity', bodyHash: 'h1', kind: 'task', routingHash: 'r1', targets: ['host'], windowMs: 900000, now: NOW }), null)
})
