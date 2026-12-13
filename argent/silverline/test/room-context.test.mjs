import test from 'node:test'
import assert from 'node:assert/strict'
import { selectRoomWorkingState as work, selectLocalStall as stall, decideRoomWorkDelivery as workDecision, decideLocalStallDelivery as stallDecision } from '../core/context-admission.mjs'

const rows = [
  '- \x60ws-argent\x60｜ARGENT 解耦｜\x60in_progress\x60（还在做银线）｜status_verified_at=2026-11-24 09:58 +08（已回读）',
  '- \x60ws-art\x60｜小龙绘图｜\x60in_progress\x60（正在调整翅膀）｜status_verified_at=2026-11-24 09:59 +08（已核）',
].join('\n')
const now = Date.parse('2026-11-24T10:00:00+08:00')
test('verified room focus selects only matching topic and does not leak another topic', () => {
  const r = work({ text: rows, taskId: 'ws-art', nowMs: now })
  assert.equal(r.topicId, 'ws-art')
  assert.match(r.block, /小龙绘图/)
  assert.doesNotMatch(r.block, /ARGENT|银线/)
  assert.equal(r.fresh, true)
})
test('no task does not use latest global working state', () => {
  assert.equal(work({ text: rows, nowMs: now }).block, '')
})
test('exact task aliases match, partial identifiers do not', () => {
  assert.equal(work({ text: rows, taskId: 't-alias', taskAliases: ['ws-argent'], nowMs: now }).topicId, 'ws-argent')
  assert.equal(work({ text: rows, taskId: 'ws-ar', nowMs: now }).block, '')
})
test('stale state remains labelled as historical, not a confirmed current progress', () => {
  const r = work({ text: rows, taskId: 'ws-art', nowMs: now + 26 * 60 * 60_000 })
  assert.equal(r.fresh, false)
  assert.match(r.block, /历史工作快照/)
})
test('very long source is clipped with source pointer preserved', () => {
  const long = '- \x60ws-art\x60｜小龙绘图｜' + '画'.repeat(3000) +
    '｜status_verified_at=2026-11-24 09:59 +08'
  const r = work({ text: long, taskId: 'ws-art', nowMs: now, maxChars: 260 })
  assert.ok(r.block.length <= 260)
  assert.match(r.block, /memory\/working_state\.md/)
})
const sid = 'session-aaaaaaaa-0000-0000-0000-000000000001'
const other = 'session-bbbbbbbb-0000-0000-0000-000000000002'
const generatedAt = Date.parse('2026-11-24T09:58:00+08:00')
test('stallscan selects only exact current session, not the global top list', () => {
  const r = stall({ summary: { generatedAt, top: [
    { session: other, score: 99, note: '无关房间任务' },
    { session: sid, score: 4, minutes: 5, note: '本房间重试' },
  ] }, sessionId: sid, nowMs: now })
  assert.match(r.block, /本房间重试/)
  assert.doesNotMatch(r.block, /无关房间任务/)
  assert.equal(r.reason, 'local_stall_signal')
})
test('session short code cannot authorize a Stallscan injection', () => {
  const r = stall({ summary: { generatedAt, top: [
    { session: sid.slice(0, 14), score: 5, note: '碰巧同前缀' },
  ] }, sessionId: sid, nowMs: now })
  assert.equal(r.block, '')
})
test('another room has signal but current room does not', () => {
  const r = stall({ summary: { generatedAt, flagged: 1, top: [
    { session: other, score: 80, note: '只在 B 房间打转' },
  ] }, sessionId: sid, nowMs: now })
  assert.equal(r.reason, 'no_local_signal')
})
test('global fault marker alone does not broadcast into rooms', () => {
  const r = stall({ summary: { generatedAt, global: true, flagged: 6 },
    sessionId: sid, nowMs: now })
  assert.equal(r.block, '')
})
test('stale and invalid Stallscan are not injected', () => {
  const summary = { generatedAt, top: [{ session: sid, score: 5 }] }
  assert.equal(stall({ summary, sessionId: sid, nowMs: now + 4 * 60 * 60_000 }).block, '')
  assert.equal(stall({ summary: { ...summary, generatedAt: 'oops' }, sessionId: sid, nowMs: now }).block, '')
})
test('summary rows with full session ID can alert even when top display omits it', () => {
  const r = stall({ summary: { generatedAt, rows: [
    { sessionId: sid, score: 3, minutes: 2, note: '本房间' },
  ], top: [{ session: other, score: 99 }] }, sessionId: sid, nowMs: now })
  assert.match(r.block, /本房间/)
})


test('Working State projected once, not repeated every turn', () => {
  const first = work({ text: rows, taskId: 'ws-art', nowMs: now })
  assert.equal(workDecision({ revisionKey: first.revisionKey }).allow, true)
  assert.deepEqual(workDecision({
    revisionKey: first.revisionKey, previousRevisionKey: first.revisionKey,
  }), { allow: false, reason: 'unchanged_work_already_available' })
})
test('Working State refreshes on substantive change or actual compaction', () => {
  const first = work({ text: rows, taskId: 'ws-art', nowMs: now })
  const refreshedTimestampOnly = work({
    text: rows.replace('09:59 +08', '10:01 +08'), taskId: 'ws-art', nowMs: now,
  })
  assert.equal(first.revisionKey, refreshedTimestampOnly.revisionKey,
    'merely verifying the same record must not flood the room')
  const changed = work({ text: rows.replace('正在调整翅膀', '翅膀已调整完成'),
    taskId: 'ws-art', nowMs: now })
  assert.notEqual(first.revisionKey, changed.revisionKey)
  assert.equal(workDecision({ revisionKey: changed.revisionKey,
    previousRevisionKey: first.revisionKey }).reason, 'work_revision_changed')
  assert.equal(workDecision({ revisionKey: first.revisionKey,
    previousRevisionKey: first.revisionKey, afterCompaction: true }).reason,
    'post_compaction_recovery')
})
test('switching room task is a meaningful focus change', () => {
  const first = work({ text: rows, taskId: 'ws-art', nowMs: now })
  const next = work({ text: rows, taskId: 'ws-argent', nowMs: now })
  assert.equal(workDecision({ revisionKey: next.revisionKey,
    previousRevisionKey: first.revisionKey }).allow, true)
})
test('Stallscan periodic re-scan and note changes do not re-notify', () => {
  const base = { generatedAt, rows: [{ sessionId: sid, score: 4, note: '查询重复' }] }
  const first = stall({ summary: base, sessionId: sid, nowMs: now })
  const rescan = stall({ summary: { generatedAt: generatedAt + 30_000,
    rows: [{ sessionId: sid, score: 5, note: '查询重复，时间窗口新' }] },
    sessionId: sid, nowMs: now })
  assert.equal(first.token, rescan.token)
  assert.equal(stallDecision({ token: first.token }).allow, true)
  assert.deepEqual(stallDecision({ token: rescan.token, previousToken: first.token }),
    { allow: false, reason: 'unchanged_local_stall' })
})
test('Stallscan is re-notified only for escalation or a recovered new episode', () => {
  const warn = stall({ summary: { generatedAt,
    rows: [{ sessionId: sid, score: 4 }] }, sessionId: sid, nowMs: now })
  const critical = stall({ summary: { generatedAt,
    rows: [{ sessionId: sid, score: 9 }] }, sessionId: sid, nowMs: now })
  assert.notEqual(warn.token, critical.token)
  assert.equal(stallDecision({ token: critical.token, previousToken: warn.token }).allow, true)
  assert.equal(stallDecision({ token: warn.token, previousToken: warn.token }).allow, false)
  // After a fresh no-signal scan the host clears the previous token.
  assert.equal(stallDecision({ token: warn.token, previousToken: null }).allow, true)
})
test('isolated low-score or stale Stallscan noise stays out of prompt', () => {
  const low = stall({ summary: { generatedAt,
    rows: [{ sessionId: sid, score: 2 }] }, sessionId: sid, nowMs: now })
  assert.equal(low.block, '')
  assert.equal(stallDecision({ token: low.token }).allow, false)
})

test('Stallscan deescalation is recorded without a second interruption', () => {
  const critical = stall({ summary: { generatedAt,
    rows: [{ sessionId: sid, score: 9 }] }, sessionId: sid, nowMs: now })
  const improved = stall({ summary: { generatedAt,
    rows: [{ sessionId: sid, score: 3 }] }, sessionId: sid, nowMs: now })
  assert.equal(stallDecision({
    token: improved.token, previousToken: critical.token,
  }).reason, 'local_stall_deescalated')
  assert.equal(stallDecision({
    token: critical.token, previousToken: improved.token,
  }).allow, true, 'a later escalation should be visible')
})
