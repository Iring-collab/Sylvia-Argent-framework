/**
 * Host capture decision policy for the B4 adapter.
 *
 * The host must not collapse every `false` into duplicate, and must not let a
 * persistence failure fall through the existing session/event catch as if the
 * turn were captured. This module is deliberately side-effect free so the
 * host can halt extraction/publication before consuming an unpersisted turn.
 */
export const HOST_CAPTURE_ACTIONS = Object.freeze({
  CONTINUE: 'continue',
  HALT: 'halt',
})

export class CaptureHaltError extends Error {
  constructor(outcome, { retryable = true } = {}) {
    super(`host_capture_halt: ${outcome}`)
    this.name = 'CaptureHaltError'
    this.code = 'host_capture_halt'
    this.outcome = outcome
    this.retryable = retryable
  }
}

export function classifyCaptureOutcome({ written, status } = {}) {
  if (written === true) return { action: 'continue', outcome: 'written', retryable: false }
  // A non-durable refusal outranks duplicate/degraded labels: the caller must
  // not publish a turn just because a stale status also said duplicate.
  if (status?.durable === false || status?.reason === 'capture_persistence_unavailable')
    return { action: 'halt', outcome: 'persistence_unavailable', retryable: true }
  if (status?.duplicate) return { action: 'continue', outcome: 'duplicate', retryable: false }
  if (status?.committed_uncertain || status?.reason === 'committed_uncertain')
    return { action: 'halt', outcome: 'committed_uncertain', retryable: false }
  if (status?.capture_degraded)
    return { action: 'halt', outcome: 'capture_degraded', retryable: true }
  return { action: 'halt', outcome: status?.reason ?? 'capture_refused', retryable: true }
}

/**
 * Call the store once and return an explicit decision. Persistence failure is
 * converted to HALT, never to a successful turn; the caller may retry/replay.
 */
export function appendHostCapture(store, record) {
  try {
    const written = store.append(record)
    const sid = record?.session_id ?? record?.sessionId ?? null
    const hasStatusApi = typeof store.lastCaptureStatus === 'function'
    const backend = typeof store.captureBackend === 'function' ? store.captureBackend(sid) : null
    const status = sid && hasStatusApi ? store.lastCaptureStatus(sid) : null
    // Legacy RawStore returns false only for an already-durable record and has
    // no status API. Do not mislabel that duplicate as a persistence refusal.
    const legacyDuplicate = backend === 'legacy' || (backend == null && (!hasStatusApi || status == null))
    if (written === false && legacyDuplicate)
      return { action: 'continue', outcome: 'duplicate', retryable: false }
    return classifyCaptureOutcome({ written, status })
  } catch (err) {
    if (err?.code === 'capture_persistence_unavailable') {
      const decision = { action: 'halt', outcome: 'persistence_unavailable', retryable: true }
      throw Object.assign(new CaptureHaltError(decision.outcome), { decision })
    }
    throw err
  }
}
