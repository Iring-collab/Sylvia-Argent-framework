/**
 * QQ capture adapter. It does not own a second queue: B4's writer and
 * quarantine journal remain authoritative. The adapter only maps the host
 * capture decision into QQ-facing outcomes and exposes an explicit replay call.
 */
import { appendHostCapture, CaptureHaltError } from './host-capture.js'

export class QqCaptureAdapter {
  constructor(store, { onHalt = null } = {}) {
    if (!store || typeof store.append !== 'function') throw new TypeError('store is required')
    this.store = store
    this.onHalt = onHalt
  }

  append(record) {
    try {
      const decision = appendHostCapture(this.store, record)
      if (decision.action === 'halt' && typeof this.onHalt === 'function')
        this.onHalt(decision, record)
      return decision
    } catch (err) {
      if (err instanceof CaptureHaltError && typeof this.onHalt === 'function')
        this.onHalt(err.decision ?? { action: 'halt', outcome: err.outcome, retryable: err.retryable }, record)
      throw err
    }
  }

  /** Caller-driven replay; duplicate is safe and halt stays retryable. */
  replay(records) {
    return Array.from(records, (record) => this.append(record))
  }
}
