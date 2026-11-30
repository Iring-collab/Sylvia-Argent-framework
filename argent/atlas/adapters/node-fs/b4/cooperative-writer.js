/**
 * ATLAS B4 cooperative V2 writer.
 *
 * Lock order is fixed: parse/validate session id -> acquire the per-session
 * file lock -> claim/renew ownership under that lock -> full dual-read ->
 * append + fsync -> release lock. There is only one canonical write target:
 * raw/sessions-sha256-v2/<full sha256>.jsonl.
 *
 * A historical contested session is not silently merged or made unwritable
 * forever. The default is to preserve the row in the quarantine queue and
 * report `capture_degraded`; an explicit `allowContestedAppend` with a proven
 * next sequence may append to the V2 stream while the old conflict remains
 * read-only.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fsyncDir } from './fs-safety.js'
import { canonicalSessionPath, validateSessionId } from './session-path.js'
import { readSessionRecords, scanRawDirectory } from './dual-read.js'
import { enqueueQuarantine } from './quarantine.js'
import { claimOwnership, heartbeatOwnership, releaseOwnership, verifyOwnership, newInstanceNonce, validateInstanceNonce, autoRecoverOwnership } from './ownership.js'
import { acquireSessionLock, acquireSessionLockWithAutoRecovery } from './session-lock.js'
import { verifyCanonicalTail } from './auto-recovery.js'

const CHANNELS = new Set(['web', 'tg', 'qq', 'codex', 'chatgpt'])
const MODEL_BUCKETS = new Set(['gpt6', 'dsv4f', 'dsv4fa'])
const SAFE_ROUTE = (v) => typeof v === 'string' && /^[A-Za-z0-9_.+-]{1,120}$/.test(v) ? v : null

function sameCaptured(a, b) {
  return a?.role === b?.role && a?.origin === b?.origin &&
    a?.time === b?.time && a?.text === b?.text &&
    a?.raw_sha256 === b?.raw_sha256
}

function rowHash(row) {
  const identity = {
    role: row.role, origin: row.origin, time: row.time, text: row.text,
    raw_sha256: row.raw_sha256,
  }
  return createHash('sha256').update(JSON.stringify(identity), 'utf8').digest('hex')
}

/**
 * Convert the legacy camelCase caller contract to the frozen raw row shape.
 * This mirrors RawStore.append; it does not add a second evidence format.
 */
export function normalizeRawRecord(rec, { now = Date.now() } = {}) {
  if (!rec || typeof rec.sessionId !== 'string' || !rec.sessionId)
    throw new TypeError('raw_writer_invalid_record: sessionId must be a nonempty string')
  validateSessionId(rec.sessionId)
  if (!Number.isSafeInteger(rec.seq) || rec.seq < 0)
    throw new TypeError('raw_writer_invalid_record: seq must be a nonnegative safe integer')
  if (!Number.isFinite(rec.time) || typeof rec.role !== 'string' ||
      typeof rec.origin !== 'string' || typeof rec.text !== 'string' ||
      typeof rec.rawSha256 !== 'string' || !rec.rawSha256)
    throw new TypeError('raw_writer_invalid_record: required identity/evidence fields')

  const record = {
    v: 1,
    session_id: String(rec.sessionId),
    seq: rec.seq,
    time: rec.time,
    turn: rec.turn ?? null,
    step: rec.step ?? null,
    role: rec.role,
    origin: rec.origin,
    text: rec.text,
    raw_sha256: rec.rawSha256,
    cwd: rec.cwd ?? null,
    captured_at: Number.isFinite(rec.capturedAt) ? rec.capturedAt : now,
  }
  if (typeof rec.channel === 'string') {
    record.channel = CHANNELS.has(rec.channel) ? rec.channel : 'unknown'
    record.model = 'unknown'
    const authorizedAssistant = rec.role === 'assistant' &&
      (rec.origin === 'assistant' || rec.origin === 'model')
    const provider = SAFE_ROUTE(rec.provider)
    const modelId = SAFE_ROUTE(rec.modelId)
    const evidence = rec.modelEvidence
    const expectedRef = Number.isSafeInteger(rec.turn) &&
      Number.isSafeInteger(rec.step) && rec.turn >= 0 && rec.step >= 0
      ? `turn:${rec.turn}/step:${rec.step}` : null
    const sourceRef = evidence?.basis === 'request_header' &&
      expectedRef && evidence.source_ref === expectedRef ? expectedRef : null
    if (authorizedAssistant && provider && modelId && sourceRef) {
      record.provider = provider
      record.model_id = modelId
      record.model = MODEL_BUCKETS.has(rec.model) ? rec.model : 'unknown'
      record.model_evidence = { basis: 'request_header', source_ref: sourceRef }
    }
  }
  return record
}

export function validateRawRecord(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row))
    throw new TypeError('raw_writer_invalid_record: expected an object')
  if (row.v !== 1) throw new TypeError('raw_writer_invalid_record: v must be 1')
  if (typeof row.session_id !== 'string' || !row.session_id)
    throw new TypeError('raw_writer_invalid_record: session_id must be a nonempty string')
  validateSessionId(row.session_id)
  if (!Number.isSafeInteger(row.seq) || row.seq < 0)
    throw new TypeError('raw_writer_invalid_record: seq must be a nonnegative safe integer')
  if (!Number.isFinite(row.time) || typeof row.role !== 'string' ||
      typeof row.origin !== 'string' || typeof row.text !== 'string' ||
      typeof row.raw_sha256 !== 'string' || !row.raw_sha256)
    throw new TypeError('raw_writer_invalid_record: required identity/evidence fields')
  return row
}

export class CooperativeRawWriter {
  constructor({
    rawDir,
    writerId = 'b4-writer',
    instanceNonce = newInstanceNonce(),
    leaseMs = 120_000,
    lockStaleMs = 60_000,
    heartbeatMs = null,
    now = Date.now,
    pid = process.pid,
    processIdentity = null,
    maxQuarantineBytes,
  } = {}) {
    if (!rawDir) throw new TypeError('rawDir is required')
    this.rawDir = path.resolve(rawDir)
    this.writerId = writerId
    this.instanceNonce = validateInstanceNonce(instanceNonce)
    this.leaseMs = leaseMs
    this.lockStaleMs = lockStaleMs
    this.heartbeatMs = heartbeatMs ?? Math.max(50, Math.floor(leaseMs / 3))
    this.now = now
    this.pid = pid
    this.processIdentity = processIdentity
    this.maxQuarantineBytes = maxQuarantineBytes
    this.timers = new Map()
    this.owned = new Map()
    this.ownerLost = new Set()
    this.recoveries = new Map()
    this.captureDegradedSessions = new Set()
  }

  read(sessionId, options = {}) {
    return readSessionRecords(this.rawDir, sessionId, options)
  }

  scan(options = {}) {
    return scanRawDirectory(this.rawDir, options)
  }

  /**
   * @returns {{written:boolean, duplicate?:boolean, reason?:string,
   *   capture_degraded?:boolean, target?:string, seq?:number,
   *   fencing_token?:number, quarantine?:object, session_hash?:string}}
   */
  append(record, options = {}) {
    const row = record?.session_id ? validateRawRecord(record)
      : normalizeRawRecord(record, { now: this.now() })
    const sessionId = row.session_id
    const lockOptions = {
      writerId: this.writerId,
      pid: this.pid,
      now: this.now(),
      staleMs: this.lockStaleMs,
      stealStale: options.stealStaleLock === true,
      confirmStopped: options.confirmOwnerStopped === true,
      operator: options.operator ?? null,
      processIdentity: this.processIdentity,
    }
    // A2 is opt-in. Without it the lock/ownership paths stay exactly as before.
    const lock = options.autoRecoverExpiredLease === true
      ? acquireSessionLockWithAutoRecovery(this.rawDir, sessionId, {
        ...lockOptions, processProbe: options.processProbe ?? {},
      })
      : acquireSessionLock(this.rawDir, sessionId, lockOptions)
    if (!lock.ok) return { written: false, reason: lock.reason, lock: lock.handle ?? null }

    try {
      let claim = claimOwnership(this.rawDir, sessionId, this.writerId, {
        instanceNonce: this.instanceNonce,
        leaseMs: this.leaseMs,
        now: this.now(),
        pid: this.pid,
        takeoverExpired: options.takeoverExpired === true,
        confirmOwnerStopped: options.confirmOwnerStopped === true,
        operator: options.operator ?? null,
        processIdentity: this.processIdentity,
      })
      let autoRecovery = lock.auto_recovery ?? null
      if (!claim.ok && options.autoRecoverExpiredLease === true &&
          claim.reason === 'owner_lease_expired') {
        const tail = verifyCanonicalTail(this.rawDir, sessionId)
        if (!tail.ok) {
          return {
            written: false, reason: tail.reason, stage: 'storage_tail',
            detail: tail.detail ?? null,
            auto_recovery: { mode: 'auto_a2', stage: 'storage_tail', detail: tail.detail ?? null },
          }
        }
        const recovered = autoRecoverOwnership(this.rawDir, sessionId, this.writerId, {
          instanceNonce: this.instanceNonce,
          leaseMs: this.leaseMs,
          now: this.now(),
          pid: this.pid,
          processIdentity: this.processIdentity,
          processProbe: options.processProbe ?? {},
          storageTail: { verified: true, size: tail.size, last_seq: tail.last_seq ?? null },
        })
        if (!recovered.ok) {
          return {
            written: false, reason: recovered.reason, stage: 'ownership',
            auto_recovery: recovered,
          }
        }
        claim = recovered
        autoRecovery = { ...recovered, lock_recovery: lock.auto_recovery ?? null }
        this.recoveries.set(sessionId, autoRecovery)
      }
      if (!claim.ok) {
        return {
          written: false, reason: claim.reason, owner: claim.owner ?? null,
          auto_recovery: autoRecovery,
        }
      }
      const ownership = {
        fencingToken: claim.fencing_token,
        instanceNonce: this.instanceNonce,
      }
      this.owned.set(sessionId, ownership)
      this.ownerLost.delete(sessionId)
      // The lease outlives one append: an idle session still holds ownership.
      this._ensureHeartbeat(sessionId, ownership)

      let read
      try {
        read = readSessionRecords(this.rawDir, sessionId, { strictConflicts: false })
      } catch (err) {
        const queued = this._queue(sessionId, row, err?.message ?? 'read_failed', {
          max_seq: null, conflicts: [], expected_next_seq: options.expectedNextSeq ?? null,
        })
        this.captureDegradedSessions.add(sessionId)
        return {
          written: false, reason: 'capture_degraded',
          capture_degraded: true, quarantine: queued,
          session_hash: readSessionRecordsSafeHash(sessionId),
        }
      }

      if (this.ownerLost.has(sessionId)) {
        const queued = this._queue(sessionId, row, 'owner_heartbeat_lost', {
          max_seq: read.maxSeq, conflicts: read.conflicts,
        })
        return { written: false, reason: 'owner_heartbeat_lost', capture_degraded: true, quarantine: queued }
      }

      const existing = read.records.find((candidate) => candidate.seq === row.seq)
      if (existing) {
        if (sameCaptured(existing, row)) {
          return { written: false, duplicate: true, reason: 'duplicate', seq: row.seq, session_hash: read.sessionHash }
        }
        const queued = this._queue(sessionId, row, 'conflicting_duplicate', {
          max_seq: read.maxSeq,
          conflicts: read.conflicts,
          existing_row_hash: rowHash(existing),
          existing_sources: read.conflicts.find((c) => c.seq === row.seq)?.sources ?? [],
        })
        this.captureDegradedSessions.add(sessionId)
        return { written: false, reason: 'conflicting_duplicate', capture_degraded: true, quarantine: queued }
      }

      // A disputed session is quarantine-only. The caller's expectedNextSeq
      // is not independent proof of upstream continuity; allowing it here
      // would let a single caller self-certify a write into a contested stream.
      if (read.contested) {
        this.captureDegradedSessions.add(sessionId)
        const queued = this._queue(sessionId, row, 'contested_session_requires_review', {
          max_seq: read.maxSeq,
          conflicts: read.conflicts,
          expected_next_seq: options.expectedNextSeq ?? null,
          caller_claim_rejected: true,
        })
        return {
          written: false, reason: 'quarantined_contested', capture_degraded: true,
          quarantine: queued, session_hash: read.sessionHash,
        }
      }

      if (row.seq <= read.maxSeq) {
        const queued = this._queue(sessionId, row, 'unproven_sequence_gap', {
          max_seq: read.maxSeq, conflicts: read.conflicts,
        })
        return { written: false, reason: 'unproven_sequence_gap', capture_degraded: true, quarantine: queued }
      }

      // Re-check immediately before the durable append. A long dual-read must
      // not let an expired/replaced owner or a replaced lock reach write(2).
      const pre = this._verifyCommitState(lock, sessionId, ownership)
      if (!pre.ok) {
        this.ownerLost.add(sessionId)
        const queued = this._queue(sessionId, row, 'ownership_lost_before_commit', {
          max_seq: read.maxSeq,
          conflicts: read.conflicts,
          failed_check: pre.reason,
        })
        return {
          written: false, reason: 'capture_degraded', capture_degraded: true,
          failed_check: pre.reason, quarantine: queued,
          session_hash: read.sessionHash,
        }
      }

      const target = canonicalSessionPath(this.rawDir, sessionId)
      const hash = rowHash(row)
      try {
        writeJournalRow(target, row)
      } catch (err) {
        const queued = this._queue(sessionId, row, 'write_uncertain', {
          max_seq: read.maxSeq,
          conflicts: read.conflicts,
          target,
          row_hash: hash,
          write_error: err?.code ?? err?.message ?? 'write_failed',
        })
        this.captureDegradedSessions.add(sessionId)
        return {
          written: false, committed: false, committed_uncertain: true,
          reason: 'write_uncertain', capture_degraded: true,
          write_error: err?.code ?? err?.message ?? 'write_failed',
          quarantine: queued, session_hash: read.sessionHash,
        }
      }

      // fsync has completed. If the lock or ownership cannot be re-verified,
      // the row may already be durable: report committed_uncertain and never
      // claim a successful capture or blindly append again.
      const post = this._verifyCommitState(lock, sessionId, ownership, { renew: true })
      if (!post.ok) {
        this.ownerLost.add(sessionId)
        const queued = this._queue(sessionId, row, 'committed_uncertain', {
          max_seq: read.maxSeq,
          conflicts: read.conflicts,
          target,
          row_hash: hash,
          failed_check: post.reason,
          committed_uncertain: true,
        })
        this.captureDegradedSessions.add(sessionId)
        return {
          written: false, committed: true, committed_uncertain: true,
          reason: 'committed_uncertain',
          capture_degraded: true, failed_check: post.reason,
          seq: row.seq, row_hash: hash, target,
          quarantine: queued, session_hash: read.sessionHash,
        }
      }

      return {
        written: true,
        committed: true,
        target,
        seq: row.seq,
        row_hash: hash,
        session_hash: read.sessionHash,
        fencing_token: ownership.fencingToken,
        capture_degraded: false,
        ...(autoRecovery ? { auto_recovery: autoRecovery } : {}),
      }
    } finally {
      // The heartbeat is session-scoped: it must survive this append, or an
      // idle session loses its lease. releaseSession()/close() stop it.
      lock.release()
    }
  }

  _verifyCommitState(lock, sessionId, ownership, { renew = false } = {}) {
    if (!lock.verify()) return { ok: false, reason: 'raw_writer_lock_lost' }
    const owner = verifyOwnership(this.rawDir, sessionId, this.writerId, {
      ...ownership, now: this.now(),
    })
    if (!owner.ok) return owner
    if (!renew) return { ok: true }
    const heartbeat = heartbeatOwnership(this.rawDir, sessionId, this.writerId, {
      ...ownership, now: this.now(), pid: this.pid, leaseMs: this.leaseMs,
    })
    return heartbeat.ok ? { ok: true } : heartbeat
  }

  heartbeats(sessionId) {
    return this.ownerLost.has(sessionId) ? { ok: false, reason: 'owner_heartbeat_lost' }
      : { ok: true, owner: this.writerId }
  }

  /** A2 takeovers performed by this writer instance, per session. */
  lastRecovery(sessionId) {
    return this.recoveries.get(sessionId) ?? null
  }

  releaseSession(sessionId, { fencingToken, instanceNonce } = {}) {
    clearInterval(this.timers.get(sessionId))
    this.timers.delete(sessionId)
    const held = this.owned.get(sessionId)
    const token = fencingToken ?? held?.fencingToken
    const nonce = instanceNonce ?? held?.instanceNonce
    const result = releaseOwnership(this.rawDir, sessionId, this.writerId, {
      fencingToken: token, instanceNonce: nonce, now: this.now(), pid: this.pid,
    })
    if (result.released) {
      this.owned.delete(sessionId)
      this.ownerLost.delete(sessionId)
    }
    return result
  }

  close() {
    const sessions = new Set([...this.owned.keys(), ...this.timers.keys()])
    for (const sessionId of sessions) this.releaseSession(sessionId)
  }

  /**
   * Renew the ownership lease for as long as this writer holds the session.
   *
   * The lease lives for minutes while an append lasts for milliseconds, so the
   * timer must not be bound to one append: a released lock says nothing about
   * ownership. Only losing the lease itself stops it.
   */
  _ensureHeartbeat(sessionId, ownership) {
    if (!this.heartbeatMs || this.heartbeatMs < 1) return undefined
    const existing = this.timers.get(sessionId)
    if (existing) return existing
    let timer = null
    const stop = () => {
      if (timer) clearInterval(timer)
      this.timers.delete(sessionId)
    }
    timer = setInterval(() => this._heartbeatTick(sessionId, ownership, stop), this.heartbeatMs)
    timer.unref?.()
    this.timers.set(sessionId, timer)
    return timer
  }

  /**
   * One renewal tick.
   *
   * Ownership is a read-modify-write on a file shared with claim/release, so the
   * tick takes the same per-session lock they do. Without it a resumed or
   * duplicated process can write its stale copy back over a newer owner's
   * record and silently undo a fencing-token handover — the exact thing the
   * token exists to prevent.
   *
   * Failing to get the lock is not evidence of ownership loss: another live
   * process may be mid-claim. Skip the tick and retry; the lease carries three
   * heartbeat intervals of margin before it lapses.
   */
  _heartbeatTick(sessionId, ownership, stop) {
    const now = this.now()
    const lock = acquireSessionLock(this.rawDir, sessionId, {
      writerId: this.writerId,
      pid: this.pid,
      now,
      staleMs: this.lockStaleMs,
    })
    if (!lock.ok) return
    try {
      const held = this.owned.get(sessionId) ?? ownership
      const result = heartbeatOwnership(this.rawDir, sessionId, this.writerId, {
        ...held, now, pid: this.pid, leaseMs: this.leaseMs,
      })
      if (result.ok) return
      this.ownerLost.add(sessionId)
      stop()
    } finally {
      lock.release()
    }
  }

  /**
   * @deprecated Kept for callers that still pass the append lock. The lock is
   * ignored: heartbeat lifetime follows ownership, not one append.
   */
  _startHeartbeat(_lock, sessionId, ownership) {
    return this._ensureHeartbeat(sessionId, ownership)
  }

  _queue(sessionId, row, reason, context) {
    try {
      return enqueueQuarantine(this.rawDir, {
        reason, record: row,
        context: { ...context, writer_id: this.writerId },
        now: this.now(),
        ...(Number.isSafeInteger(this.maxQuarantineBytes)
          ? { maxBytes: this.maxQuarantineBytes } : {}),
      })
    } catch (err) {
      return { queued: false, reason: 'quarantine_failed', error: err?.message ?? 'unknown' }
    }
  }
}

function writeJournalRow(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
    fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0)
  let fd
  try {
    fd = fs.openSync(file, flags, 0o600)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1)
      throw new Error('raw_writer_unsafe_journal: target must be a single regular file')
    const line = `${JSON.stringify(row)}\n`
    fs.writeSync(fd, line)
    fs.fsyncSync(fd)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  fsyncDir(path.dirname(file))
}

function readSessionRecordsSafeHash(sessionId) {
  return createHash('sha256').update(sessionId, 'utf8').digest('hex')
}
