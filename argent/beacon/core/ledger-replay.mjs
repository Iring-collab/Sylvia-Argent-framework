/**
 * BEACON: host-neutral decision for a previously persisted Relay delivery.
 *
 * This is a pure classifier. The adapter still owns durable writes, receipt
 * verification, leases, network calls and permission checks. A crash during
 * a model turn must never silently cause the same turn to run again.
 *
 * @param {{state?: string} | null | undefined} item
 * @returns {'start'|'ack_existing'|'reconcile_interrupted'|'require_manual'|'approved_retry'|'resume_delivery'}
 */
export function classifyLedgerReplay(item) {
  if (!item) return 'start'
  switch (item.state) {
    case 'handled': return 'ack_existing'
    case 'running': return 'reconcile_interrupted'
    case 'needs_reconciliation': return 'require_manual'
    case 'retry_approved': return 'approved_retry'
    default: return 'resume_delivery'
  }
}
