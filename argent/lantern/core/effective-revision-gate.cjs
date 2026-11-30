"use strict";

/**
 * Portable, no-API revision validity gate for DSH M2 candidate records.
 * REFERENCE IMPLEMENTATION ONLY: not wired into a production host.
 *
 * Caller must first synchronize the canonical event set and verify source
 * integrity. A stale/incomplete record set cannot be fixed by this filter.
 * Inputs and outputs contain IDs/metadata only; no private content is logged.
 *
 * A record is current only if status=active AND no active revision supersedes it.
 * Historical entries are included only when the *host* explicitly requests
 * includeHistory=true. Never infer history mode from a low-confidence query.
 */
function revisionStatuses(records) {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  const byId = new Map();
  for (const record of records) {
    if (!record || typeof record.record_id !== "string" ||
        !record.record_id.trim() ||
        !["active", "superseded", "archived"].includes(record.status) ||
        (record.supersedes !== undefined &&
         (!Array.isArray(record.supersedes) ||
          record.supersedes.some(id => typeof id !== "string" || !id.trim())))) {
      throw new TypeError("invalid canonical revision record");
    }
    if (byId.has(record.record_id)) throw new Error("duplicate record_id");
    byId.set(record.record_id, record);
  }
  const incoming = new Map();
  const edges = new Map();
  for (const [id, record] of byId) {
    const targets = record.status === "active" ? (record.supersedes || []) : [];
    edges.set(id, targets);
    for (const target of targets) {
      if (!byId.has(target)) throw new Error("unresolved supersedes target");
      if (target === id) throw new Error("self supersedes");
      const owners = incoming.get(target) || new Set();
      owners.add(id);
      incoming.set(target, owners);
    }
  }
  if ([...incoming.values()].some(owners => owners.size > 1)) {
    throw new Error("ambiguous supersession fork");
  }
  // Detect cycles, including indirect cycles, without recursion depth issues.
  const marks = new Map();
  for (const root of edges.keys()) {
    if (marks.get(root) === 2) continue;
    const stack = [[root, false]];
    while (stack.length) {
      const [id, finishing] = stack.pop();
      if (finishing) { marks.set(id, 2); continue; }
      if (marks.get(id) === 1) throw new Error("supersession cycle");
      if (marks.get(id) === 2) continue;
      marks.set(id, 1);
      stack.push([id, true]);
      for (const next of edges.get(id)) {
        if (marks.get(next) === 1) throw new Error("supersession cycle");
        if (marks.get(next) !== 2) stack.push([next, false]);
      }
    }
  }
  const statuses = new Map();
  for (const [id, record] of byId) {
    const state = record.status === "active" && incoming.has(id)
      ? "superseded" : record.status;
    statuses.set(id, state);
  }
  return statuses;
}

/**
 * Filter ranked candidate IDs with strict current-version semantics.
 *
 * candidate shape: {record_id: string, score?: number, ...metadata}.
 * record_id must point to a verified canonical event.
 * Does not attempt query relevance gating or source authentication.
 */
function gateCandidates(candidates, canonicalRecords, {includeHistory = false} = {}) {
  if (!Array.isArray(candidates)) throw new TypeError("candidates must be an array");
  if (typeof includeHistory !== "boolean") throw new TypeError("invalid history flag");
  const statuses = revisionStatuses(canonicalRecords);
  const accepted = [];
  const seen = new Set();
  for (const item of candidates) {
    if (!item || typeof item.record_id !== "string" ||
        !statuses.has(item.record_id) || seen.has(item.record_id)) continue;
    const effectiveStatus = statuses.get(item.record_id);
    if (effectiveStatus !== "active" && !includeHistory) continue;
    seen.add(item.record_id);
    accepted.push({
      ...item,
      effective_status: effectiveStatus,
      historical: effectiveStatus !== "active"
    });
  }
  return accepted;
}

module.exports = {revisionStatuses, gateCandidates};
