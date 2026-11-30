/**
 * ATLAS B4 QQ harvest planner.
 *
 * The old harvest writer used `qq-<raw id>.jsonl`; this planner never writes.
 * It produces a V2 target plan and yields to a live owner. A contested
 * session is skipped for review rather than merged by filename rank.
 */
import path from 'node:path'
import { canonicalSessionFileName, canonicalSessionPath, hashSessionId, validateSessionId } from './session-path.js'
import { readSessionRecords } from './dual-read.js'
import { inspectOwnership } from './ownership.js'
import { validateRawRecord } from './cooperative-writer.js'

export function harvestTarget(rawDir, sessionId) {
  validateSessionId(sessionId)
  return {
    file: canonicalSessionPath(rawDir, sessionId),
    relative: path.join('sessions-sha256-v2', canonicalSessionFileName(sessionId)),
    name: canonicalSessionFileName(sessionId),
    session_hash: hashSessionId(sessionId),
  }
}

export function harvestDecision(rawDir, sessionId, {
  writerId = 'qq-harvest',
  now = Date.now(),
} = {}) {
  validateSessionId(sessionId)
  const target = harvestTarget(rawDir, sessionId)
  const owner = inspectOwnership(rawDir, sessionId, { now })
  if (owner.corrupt) return { write: false, reason: 'ownership_registry_corrupt', target }
  if (owner.live) return { write: false, reason: 'owner_live', target, owner: owner.owner }
  const read = readSessionRecords(rawDir, sessionId)
  if (read.contested)
    return { write: false, reason: 'session_contested_requires_review', target, read }
  return { write: true, target, read }
}

/**
 * @param {{rawDir:string, sessions:Array<{sessionId:string, records:object[]}>,
 *          writerId?:string, now?:number}} input
 */
export function planHarvest({ rawDir, sessions, writerId = 'qq-harvest', now = Date.now() }) {
  if (!Array.isArray(sessions)) throw new TypeError('sessions must be an array')
  const decisions = []
  for (const session of sessions) {
    if (!session || typeof session.sessionId !== 'string') {
      decisions.push({ session_hash: null, write: false, reason: 'invalid_session_id' })
      continue
    }
    let decision
    try {
      decision = harvestDecision(rawDir, session.sessionId, { writerId, now })
    } catch (err) {
      decisions.push({
        session_hash: hashSessionIdSafe(session.sessionId),
        write: false,
        reason: err?.code ?? 'harvest_decision_failed',
      })
      continue
    }
    if (!decision.write) {
      decisions.push({
        session_hash: decision.target.session_hash,
        write: false,
        reason: decision.reason,
      })
      continue
    }
    const records = Array.isArray(session.records) ? session.records : []
    let valid = 0
    for (const record of records) {
      try { validateRawRecord(record); valid++ } catch { /* counted below */ }
    }
    decisions.push({
      session_hash: decision.target.session_hash,
      write: valid > 0 && valid === records.length,
      reason: valid === records.length ? 'ready' : 'invalid_record',
      target: decision.target.relative,
      records: records.length,
      valid_records: valid,
    })
  }
  return {
    generatedAt: new Date(now).toISOString(),
    writer_id: writerId,
    decisions,
    planned: decisions.filter((d) => d.write).length,
    skipped: decisions.filter((d) => !d.write).length,
  }
}

export function redactedHarvestSummary(plan) {
  return {
    generatedAt: plan.generatedAt,
    writer_id: plan.writer_id,
    planned: plan.planned,
    skipped: plan.skipped,
    decisions: plan.decisions.map((decision) => ({
      session_hash: decision.session_hash,
      write: decision.write,
      reason: decision.reason,
      target: decision.target ?? null,
      records: decision.records ?? 0,
      valid_records: decision.valid_records ?? 0,
    })),
  }
}

function hashSessionIdSafe(sessionId) {
  try { return hashSessionId(sessionId) } catch { return null }
}
