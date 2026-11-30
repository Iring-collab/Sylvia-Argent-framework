/**
 * Per-session store routing. The legacy store remains the default and the
 * canonical source for its sessions; only explicitly allowlisted sessions go
 * to B4. Reads use the same routing decision as writes, so a restart or a
 * disabled canary cannot hide an already-written session.
 */
import fs from 'node:fs'
import path from 'node:path'
import { canonicalSessionPath } from './session-path.js'

export function hasV2Session(rawDir, sessionId) {
  try { return fs.statSync(canonicalSessionPath(rawDir, String(sessionId))).size > 0 } catch { return false }
}

export function hasAnyV2Sessions(rawDir) {
  try {
    return fs.readdirSync(path.join(rawDir, 'sessions-sha256-v2'))
      .some((name) => name.endsWith('.jsonl') && fs.statSync(path.join(rawDir, 'sessions-sha256-v2', name)).size > 0)
  } catch { return false }
}

export class CanaryRawStore {
  constructor({ legacy, b4, isCanarySession, hasB4Session = null }) {
    if (!legacy || !b4 || typeof isCanarySession !== 'function')
      throw new TypeError('legacy, b4 and isCanarySession are required')
    this.legacy = legacy
    this.b4 = b4
    this.isCanarySession = isCanarySession
    this.hasB4Session = hasB4Session
  }

  _isB4(sessionId) {
    const sid = String(sessionId)
    // Sticky: once a session has bytes in B4, keep reading/writing there even
    // if the allowlist changes or the canary is later disabled.
    if (this.hasB4Session ? this.hasB4Session(sid) : false) return true
    return this.isCanarySession(sid)
  }

  _store(sessionId) {
    return this._isB4(sessionId) ? this.b4 : this.legacy
  }

  append(record) {
    const sid = record?.sessionId ?? record?.session_id
    return this._store(sid).append(record)
  }

  captureBackend(sessionId) {
    return this._isB4(sessionId) ? 'b4' : 'legacy'
  }

  lastCaptureStatus(sessionId) {
    return this._isB4(sessionId)
      ? this.b4.lastCaptureStatus(String(sessionId)) : null
  }

  recordsFor(sessionId) { return this._store(sessionId).recordsFor(String(sessionId)) }
  humanMessagesForTurn(sessionId, turn) {
    return this._store(sessionId).humanMessagesForTurn(String(sessionId), turn)
  }
  get size() {
    const a = this.legacy?.seen, b = this.b4?.seen ?? this.b4?.store?.seen
    if (a instanceof Set && b instanceof Set) return new Set([...a, ...b]).size
    return this.legacy.size + this.b4.size
  }
  sessionIds() { return [...new Set([...this.legacy.sessionIds(), ...this.b4.sessionIds()])] }

  /**
   * Release ownership held by the B4 writer before the host exits.
   *
   * Without this a restart leaves an orphan lease: the new process has a
   * different instance nonce, so it is refused as owned_by_other_instance and
   * halts capture. Closing is best-effort — a hard kill still expires by TTL.
   */
  close() {
    const errors = []
    for (const inner of [this.b4, this.legacy]) {
      if (typeof inner?.close !== 'function') continue
      try { inner.close() } catch (err) { errors.push(err) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'canary_store_close_failed')
  }
}
