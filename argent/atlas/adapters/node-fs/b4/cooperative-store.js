/**
 * ATLAS B4 host-compatible raw store facade.
 *
 * Keeps the old RawStore ABI (append/recordsFor/humanMessagesForTurn/
 * sessionIds/size) while using the cooperative V2 writer. A capture refusal is
 * persisted as capture_degraded and returned as false; it must not throw into
 * the conversation loop, and it must not look like a successful append.
 */
import fs from 'node:fs'
import path from 'node:path'
import { normalizeRawRecord, CooperativeRawWriter } from './cooperative-writer.js'
import { enqueueQuarantine } from './quarantine.js'
import { hashSessionId } from './session-path.js'
import { scanRawDirectory } from './dual-read.js'

function snapshot(row) {
  const copy = { ...row }
  if (row.model_evidence && typeof row.model_evidence === 'object')
    copy.model_evidence = Object.freeze({ ...row.model_evidence })
  return Object.freeze(copy)
}

export class CapturePersistenceError extends Error {
  constructor(reason) {
    super('capture_persistence_unavailable: no durable source or fallback')
    this.name = 'CapturePersistenceError'
    this.code = 'capture_persistence_unavailable'
    this.reason = reason
  }
}

export class CooperativeRawStore {
  constructor(rawDir, log = () => {}, {
    writerId = 'b4-host',
    leaseMs = 120_000,
    lockStaleMs = 60_000,
    heartbeatMs = null,
    now = Date.now,
    pid = process.pid,
    maxQuarantineBytes,
  } = {}) {
    if (!rawDir) throw new TypeError('rawDir is required')
    this.rawDir = path.resolve(rawDir)
    this.log = log
    this.writer = new CooperativeRawWriter({
      rawDir: this.rawDir, writerId, leaseMs, lockStaleMs,
      heartbeatMs, now, pid, maxQuarantineBytes,
    })
    this.tails = new Map()
    this.seen = new Set()
    this.lastStatus = new Map()
    this.degraded = new Set()
    this.loadError = null
    this._load()
  }

  _load() {
    try {
      const scan = scanRawDirectory(this.rawDir, { includeRecords: true })
      for (const [sessionId, session] of scan.sessions) {
        this.tails.set(sessionId, session.records.map(snapshot))
        for (const row of session.records) this.seen.add(`${sessionId}#${row.seq}`)
        if (session.contested) this.degraded.add(sessionId)
      }
      this.log(`raw store loaded: ${this.seen.size} records across ${this.tails.size} sessions`)
    } catch (err) {
      // Startup must not take down the conversation. The failure is visible
      // and every subsequent append is still protected by the writer's read.
      this.loadError = err?.message ?? 'load_failed'
      this.log(`raw store load degraded: ${this.loadError}`)
    }
  }

  append(rec) {
    let row
    try {
      row = rec?.session_id ? rec : normalizeRawRecord(rec, { now: this.writer.now() })
    } catch (err) {
      const sid = rec?.sessionId ?? rec?.session_id ?? null
      this._persistFailure(sid, rec, 'invalid_record', { error: err?.message ?? 'invalid' })
      return false
    }
    const sid = row.session_id
    try {
      const result = this.writer.append(row)
      this.lastStatus.set(sid, result)
      if (result.written) {
        this.seen.add(`${sid}#${row.seq}`)
        const tail = this.tails.get(sid) ?? []
        tail.push(snapshot(row))
        this.tails.set(sid, tail.length > 4000 ? tail.slice(-4000) : tail)
        if (result.capture_degraded) this.degraded.add(sid)
        return true
      }
      if (result.duplicate) return false
      if (result.capture_degraded) this.degraded.add(sid)
      // An fsynced journal row is already durable, though its owner ACK may be
      // uncertain. Never create a second capture as the fallback for that row.
      if ((result.committed_uncertain || result.reason === 'committed_uncertain') &&
          (result.committed === true || result.quarantine?.queued))
        return false
      if (!result.quarantine?.queued)
        this._persistFailure(sid, row, result.reason ?? 'capture_refused', result)
      return false
    } catch (err) {
      if (err instanceof CapturePersistenceError) throw err
      this.lastStatus.set(sid, { written: false, reason: 'capture_exception' })
      this._persistFailure(sid, row, 'capture_exception', {
        error: err?.code ?? err?.message ?? 'unknown',
      })
      return false
    }
  }

  _persistFailure(sessionId, record, reason, detail = {}) {
    const safeSession = typeof sessionId === 'string' && sessionId ? sessionId : 'unknown'
    try {
      const result = enqueueQuarantine(this.rawDir, {
        reason,
        record: record && typeof record === 'object' ? record : { session_id: safeSession },
        context: {
          writer_id: this.writer.writerId,
          session_hash: sessionId ? hashSessionId(safeSession) : null,
          detail,
        },
        now: this.writer.now(),
      })
      this.degraded.add(safeSession)
      this.log(`raw capture degraded: ${reason} ${result.id.slice(0, 12)}`)
    } catch (err) {
      // A console/log line is not a durable raw capture. The host must
      // explicitly stop or defer the turn if both storage paths are unusable.
      this.lastStatus.set(safeSession, {
        written: false, reason: 'capture_persistence_unavailable',
        capture_degraded: true, durable: false,
      })
      this.degraded.add(safeSession)
      this.log('raw capture persistence unavailable; host intervention required')
      throw new CapturePersistenceError(reason)
    }
  }

  recordsFor(sessionId) {
    return (this.tails.get(String(sessionId)) ?? []).map(snapshot)
  }

  contestedFor(sessionId, options = {}) {
    return this.writer.read(String(sessionId), options)
  }

  lastCaptureStatus(sessionId) {
    return this.lastStatus.get(String(sessionId)) ?? null
  }

  captureDegraded(sessionId) {
    return this.degraded.has(String(sessionId))
  }

  humanMessagesForTurn(sessionId, turn) {
    return this.recordsFor(sessionId).filter(
      (row) => row.turn === turn && row.role === 'user' && row.origin === 'human',
    )
  }

  sessionIds() {
    return [...this.tails.keys()]
  }

  get size() {
    return this.seen.size
  }

  close() {
    this.writer.close()
  }
}
