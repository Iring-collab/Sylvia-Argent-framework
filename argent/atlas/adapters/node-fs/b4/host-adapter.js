/**
 * Config-gated host adapter candidate for ATLAS B4.
 *
 * Default is OFF: the caller keeps the legacy RawStore path. When explicitly
 * enabled, this preserves the host RawStore ABI while exposing separate
 * counters so callers never collapse duplicate, degraded, committed_uncertain
 * and persistence failure into a single `false`.
 */
import path from 'node:path'
import { CooperativeRawStore, CapturePersistenceError } from './cooperative-store.js'

// Legacy-equivalence ABI. `close` is an additional resource hook, not a
// requirement for replacing the old RawStore.
export const HOST_RAW_STORE_ABI = Object.freeze([
  'append', 'recordsFor', 'humanMessagesForTurn', 'sessionIds', 'size',
])

export class B4HostRawStore {
  constructor(rawDir, options = {}) {
    this.store = new CooperativeRawStore(rawDir, options.log ?? (() => {}), options)
    this.stats = {
      written: 0,
      duplicate: 0,
      capture_degraded: 0,
      committed_uncertain: 0,
      persistence_unavailable: 0,
      refused: 0,
    }
  }

  append(record) {
    try {
      const written = this.store.append(record)
      const sid = record?.session_id ?? record?.sessionId ?? null
      const status = sid ? this.store.lastCaptureStatus(sid) : null
      if (written) {
        this.stats.written += 1
      } else if (status?.duplicate) {
        this.stats.duplicate += 1
      } else if (status?.reason === 'committed_uncertain' || status?.committed_uncertain) {
        this.stats.committed_uncertain += 1
      } else if (status?.capture_degraded) {
        this.stats.capture_degraded += 1
      } else {
        this.stats.refused += 1
      }
      return written
    } catch (err) {
      if (err instanceof CapturePersistenceError ||
          err?.code === 'capture_persistence_unavailable') {
        this.stats.persistence_unavailable += 1
        throw err
      }
      this.stats.refused += 1
      throw err
    }
  }

  lastCaptureStatus(sessionId) { return this.store.lastCaptureStatus(sessionId) }
  captureDegraded(sessionId) { return this.store.captureDegraded(sessionId) }
  recordsFor(sessionId) { return this.store.recordsFor(sessionId) }
  humanMessagesForTurn(sessionId, turn) { return this.store.humanMessagesForTurn(sessionId, turn) }
  sessionIds() { return this.store.sessionIds() }
  get size() { return this.store.size }
  close() { return this.store.close() }
}

/**
 * Config-off preserves the caller's legacy path. Supplying `legacyFactory`
 * makes this a complete factory; without it the caller gets an explicit
 * marker rather than a silent null store. Config-off never creates raw/.
 */
export function createHostRawStore({ dataRoot, enabled = false, legacyFactory, ...options } = {}) {
  if (typeof dataRoot !== 'string' || !dataRoot) throw new TypeError('dataRoot is required')
  if (!enabled) {
    if (typeof legacyFactory === 'function') return { mode: 'legacy', store: legacyFactory(dataRoot) }
    return { mode: 'legacy', store: null, requires_legacy_factory: true }
  }
  return {
    mode: 'b4',
    store: new B4HostRawStore(path.join(dataRoot, 'raw'), options),
  }
}
