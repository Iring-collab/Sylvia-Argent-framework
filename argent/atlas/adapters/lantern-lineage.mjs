// ATLAS folds independently attested per-file source lineage against the
// exact LANTERN input inventory. This module never reads a room or guesses
// lineage from a file name, Markdown snippet, date, or absence of a match.
const ROOM = /^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const HASH = /^[a-f0-9]{64}$/
const MSG = /^[A-Za-z0-9._:-]{1,180}$/
const digest = value => typeof value === 'string' && HASH.test(value)
const MAX_AGE_MS = 60_000

export function compileLanternRoomLineage({ active, inputs, attestation, now = Date.now() } = {}) {
  if (!active || !digest(active.corpusSha256) || typeof active.indexRevision !== 'string' ||
      !Number.isSafeInteger(active.activatedAtMs) || !Number.isSafeInteger(now) ||
      attestation?.schema !== 'atlas-lantern-room-lineage/v1' || attestation.complete !== true ||
      attestation.indexRevision !== active.indexRevision || attestation.corpusSha256 !== active.corpusSha256 ||
      typeof attestation.sourceSessionId !== 'string' || !ROOM.test(attestation.sourceSessionId) ||
      !Number.isSafeInteger(attestation.verifiedAtMs) || attestation.verifiedAtMs < active.activatedAtMs ||
      attestation.verifiedAtMs > now || now - attestation.verifiedAtMs >= MAX_AGE_MS ||
      !Number.isSafeInteger(attestation.fromMs) || !Number.isSafeInteger(attestation.throughMs) ||
      attestation.fromMs < 0 || attestation.fromMs > attestation.throughMs || attestation.throughMs > attestation.verifiedAtMs ||
      !Array.isArray(inputs) || !Array.isArray(attestation.files) || inputs.length !== attestation.files.length) return null

  const expected = new Map()
  for (const item of inputs) {
    if (typeof item?.ref !== 'string' || !item.ref || !digest(item.sha256) || expected.has(item.ref)) return null
    expected.set(item.ref, item.sha256)
  }
  const indexed = new Set()
  for (const file of attestation.files) {
    // An explicit empty array is a positive attestation of no source edges
    // within this room/window. Unknown or unreadable origins are never empty.
    if (!file || !expected.has(file.ref) || expected.get(file.ref) !== file.sha256 || file.complete !== true ||
        !Array.isArray(file.messageIds)) return null
    expected.delete(file.ref)
    for (const id of file.messageIds) {
      if (typeof id !== 'string' || !MSG.test(id)) return null
      indexed.add(id)
    }
  }
  return Object.freeze({ complete: true, sourceSessionId: attestation.sourceSessionId,
    indexRevision: active.indexRevision, corpusSha256: active.corpusSha256,
    verifiedAtMs: attestation.verifiedAtMs, fromMs: attestation.fromMs, throughMs: attestation.throughMs,
    indexedMessageIds: Object.freeze([...indexed].sort()) })
}

// Host installs this port with its independently authenticated ATLAS source.
// readCurrent is synchronous and must read the current authoritative snapshot,
// not a TTL cache. Stable proof identity is scoped to an unchanged snapshot.
export function createLanternRoomLineageService({ readCurrent, now = Date.now, limit = 32 } = {}) {
  if (typeof readCurrent !== 'function' || !Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
    throw new TypeError('invalid ATLAS lineage source or limit')
  }
  const cache = new Map()
  return Object.freeze({
    lookup({ sourceSessionId, active, inputs } = {}) {
      if (typeof sourceSessionId !== 'string' || !ROOM.test(sourceSessionId) || !active || !Array.isArray(inputs)) return null
      try {
        const current = readCurrent(sourceSessionId)
        if (current?.sourceSessionId === sourceSessionId) {
          const candidate = compileLanternRoomLineage({ active, inputs, attestation: current, now: now() })
          if (candidate) {
            const serialized = JSON.stringify(current)
            const previous = cache.get(sourceSessionId)
            if (previous?.active === active && previous.serialized === serialized) return previous.proof
            cache.delete(sourceSessionId)
            cache.set(sourceSessionId, { active, serialized, proof: candidate })
            if (cache.size > limit) cache.delete(cache.keys().next().value)
            return candidate
          }
        }
      } catch { /* unavailable authority is unknown */ }
      cache.delete(sourceSessionId)
      return null
    },
  })
}
