/**
 * ATLAS opt-in writer-only facade for independent host adapters.
 *
 * Avoids the inherited eager global snapshot in RawStore's constructor:
 * another live session can be mid-append at process startup, and the writer
 * must not interpret its half-line as durable corruption.
 *
 * Every append still uses LockedIsolatedRawStore's per-session cooperative
 * lock, disk re-read, strict V2 validation and provenance conflict check.
 * This is not a full-index reader, production adapter or NFS transaction.
 * Legacy sources remain read-only and may be expensive to scan per append.
 */
import { LockedIsolatedRawStore } from './locked-isolated-raw-store.js'

export class LockedRawWriterOnly extends LockedIsolatedRawStore {
  // RawStore constructor dynamically dispatches _load(); an unscoped call
  // happens before any append. Skip that global scan, deliberately.
  _load(targetSessionId = null) {
    if (targetSessionId === null) return
    super._load(targetSessionId)
    this._loadedSessions ??= new Set()
    this._loadedSessions.add(targetSessionId)
  }

  // A writer-only instance intentionally cannot report global live inventory.
  // Exposing incomplete diagnostics as "all remembered sessions" is unsafe.
  get size() {
    throw new Error('raw_writer_only_global_inventory_unavailable')
  }

  sessionIds() {
    throw new Error('raw_writer_only_global_inventory_unavailable')
  }

  get legacyDuplicateSessionCount() {
    throw new Error('raw_writer_only_global_inventory_unavailable')
  }

  hasLegacyDuplicateSession(sessionId) {
    if (!this._loadedSessions?.has(sessionId))
      throw new Error('raw_writer_only_session_not_loaded')
    return super.hasLegacyDuplicateSession(sessionId)
  }

  recordsFor(sessionId) {
    if (!this._loadedSessions?.has(sessionId))
      throw new Error('raw_writer_only_session_not_loaded')
    return super.recordsFor(sessionId)
  }
}
