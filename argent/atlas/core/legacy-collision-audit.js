/**
 * ATLAS: read-only pre-migration identity and evidence collision summary.
 *
 * Caller supplies authorized legacy raw rows as { producer, record }. No
 * filesystem traversal, network calls, writes, text or identifiers returned.
 * All source rows are preserved by the caller; this tool never deduplicates
 * or selects a "winning" raw record. Production use requires a separate
 * authorized source scan and host provenance verification.
 */
import { createHash } from 'node:crypto'

const MAX_ROWS = 250_000
const safeProducer = x =>
  x === 'plugin' || x === 'qq-harvest' ? x : 'other'

export function summarizeLegacyCollisions(entries, { maxRows = MAX_ROWS } = {}) {
  if (!entries || typeof entries[Symbol.iterator] !== 'function' ||
      !Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS)
    throw new TypeError('invalid legacy collision audit input or budget')

  const byIdentity = new Map()
  let totalRows = 0
  let invalidIdentityRows = 0
  let missingTextRows = 0
  let missingRawHashRows = 0
  for (const entry of entries) {
    totalRows += 1
    if (totalRows > maxRows)
      throw new Error('legacy_collision_audit_budget_exceeded')

    const row = entry?.record
    if (!row || typeof row !== 'object' ||
        typeof row.session_id !== 'string' || !row.session_id ||
        !Number.isSafeInteger(row.seq) || row.seq < 0) {
      invalidIdentityRows += 1
      continue
    }

    // JSON array encoding avoids the ambiguity of "sessionId#seq" when
    // session IDs themselves can include the separator.
    const identity = JSON.stringify([row.session_id, row.seq])
    const producer = safeProducer(entry.producer)
    const fingerprint = typeof row.text === 'string'
      ? createHash('sha256').update(row.text, 'utf8').digest('hex')
      : null
    const withRawHash = typeof row.raw_sha256 === 'string' && row.raw_sha256.length > 0
    if (fingerprint === null) missingTextRows += 1
    if (!withRawHash) missingRawHashRows += 1

    const seen = byIdentity.get(identity) ?? {
      count: 0, texts: new Set(), sources: new Set(), evidence: new Set(), roles: new Set()
    }
    seen.count += 1
    seen.texts.add(fingerprint)
    seen.sources.add(producer)
    seen.evidence.add(withRawHash)
    seen.roles.add(row.role === 'user' || row.role === 'assistant' ? row.role : 'other')
    byIdentity.set(identity, seen)
  }

  let repeatedKeys = 0
  let repeatedExtraRows = 0
  let differentTextKeys = 0
  let mixedProducerKeys = 0
  let mixedRawHashPresenceKeys = 0
  const exclusiveKeysByProducer = {plugin:0,'qq-harvest':0,other:0}
  const qqHarvestOnlyRoleKeys = {user:0,assistant:0,other:0}
  for (const group of byIdentity.values()) {
    // "Only" means exclusive among the caller-provided rows, NOT global
    // absence from other archives. Count identity keys once, not rows.
    if (group.sources.size === 1) {
      const source = group.sources.values().next().value
      exclusiveKeysByProducer[source] += 1
      if (source === 'qq-harvest') {
        const role = group.roles.size === 1 ? group.roles.values().next().value : 'other'
        qqHarvestOnlyRoleKeys[role] += 1
      }
    }
    if (group.count <= 1) continue
    repeatedKeys += 1
    repeatedExtraRows += group.count - 1
    if (group.texts.size > 1) differentTextKeys += 1
    if (group.sources.size > 1) mixedProducerKeys += 1
    if (group.evidence.size > 1) mixedRawHashPresenceKeys += 1
  }

  // The output contains only aggregate counters. A same-key difference
  // proves a migration conflict candidate, not which source is authoritative.
  return Object.freeze({
    totalRows, validRows: totalRows - invalidIdentityRows,
    invalidIdentityRows, missingTextRows, missingRawHashRows,
    distinctKeys: byIdentity.size, repeatedKeys, repeatedExtraRows,
    differentTextKeys, mixedProducerKeys, mixedRawHashPresenceKeys,
    exclusiveKeysByProducer: Object.freeze(exclusiveKeysByProducer),
    qqHarvestOnlyRoleKeys: Object.freeze(qqHarvestOnlyRoleKeys),
    collisionHandling: 'review_required_no_automatic_merge'
  })
}
