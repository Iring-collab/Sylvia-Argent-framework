/** Portable LANTERN revision/coverage guards extracted from
 * 通用来源修订与召回覆盖率门控。
 * Retains exact domain behavior; caller supplies verified source bytes and
 * authorized context. This module performs no IO beyond node:crypto hashing.
 * Candidate/reference implementation only; not enabled in production.
 */
import { createHash } from 'node:crypto';

const allowedStatuses = new Set(['active', 'superseded', 'archived']);

export function resolveEventRevision({ recordId, sourceBytes, mergedIndex }) {
  if (typeof recordId !== 'string' || !recordId || recordId.length > 256) {
    throw new TypeError('recordId must be a nonempty bounded string');
  }
  if (!(sourceBytes instanceof Uint8Array)) {
    throw new TypeError('sourceBytes must be original bytes, not reparsed JSON');
  }
  const statusMap = mergedIndex?.effective_record_status;
  const sourceMap = mergedIndex?.source_records;
  const own = (obj, key) => obj && Object.prototype.hasOwnProperty.call(obj, key);
  const status = own(statusMap, recordId) ? statusMap[recordId] : null;
  const source = own(sourceMap, recordId) ? sourceMap[recordId] : null;
  const digest = createHash('sha256').update(sourceBytes).digest('hex');
  if (!allowedStatuses.has(status) || !source || source.sha256 !== digest) {
    return { status: 'unverified', revisionFlags: [], sourceVerified: false,
             complete: false };
  }
  const rawFlags = mergedIndex?.revision_flags_by_id;
  const flags = own(rawFlags, recordId) ? rawFlags[recordId] : [];
  return { status, revisionFlags: Array.isArray(flags) ? flags.slice() : [],
           sourceVerified: true, complete: !mergedIndex.recovery_status };
}

/** A deliberately conservative, tunable *candidate* gate.
 * Run positive and negative A/B evaluations before changing production values.
 * Scores alone are not enough: one generic overlapping bigram can score highly.
 */
export function passesCoverageGate(hit, queryUniqueTerms, { minCoverage = 0.25 } = {}) {
  if (!hit || !Number.isFinite(hit.score) || hit.score <= 0
      || !Number.isInteger(queryUniqueTerms) || queryUniqueTerms <= 0
      || !Number.isInteger(hit.matched) || hit.matched < 0
      || !Number.isFinite(minCoverage) || minCoverage <= 0 || minCoverage > 1) {
    return false;
  }
  const minMatches = queryUniqueTerms >= 4 ? 2 : 1;
  return hit.matched >= minMatches && hit.matched / queryUniqueTerms >= minCoverage;
}

export function shortlistRelevantHits(hits, queryUniqueTerms, options = {}) {
  if (!Array.isArray(hits)) throw new TypeError('hits must be an array');
  return hits.filter(hit => passesCoverageGate(hit, queryUniqueTerms, options));
}
