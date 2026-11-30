/**
 * ATLAS opt-in *read-only* legacy dual-source review projection.
 *
 * Inputs must already be authorized and filtered by the host. This is an
 * ephemeral in-process view, never a persistent dedup table. No file/network
 * I/O, original IDs, source text, raw hashes, paths or fingerprints are
 * returned. Exact [session_id, seq] equality only; no prefix normalization.
 *
 * Sync and async entry points share one bounded accumulator. Text comparison
 * retains at most one representative string per exact key plus flags; it
 * never creates a second array of source message text. Invalid rows are
 * individually quarantined by input ordinal/reason, never grouped.
 */
const MAX_ROWS = 250_000
const PRODUCERS = ['plugin', 'qq-harvest', 'other']
const validSource = source => PRODUCERS.includes(source)

function createState(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options))
    throw new TypeError('invalid legacy source view input or budget')
  const maxRows = options.maxRows === undefined ? 50_000 : options.maxRows
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > MAX_ROWS)
    throw new TypeError('invalid legacy source view input or budget')
  return { maxRows, byKey: new Map(), invalidRows: [], inputRows: 0 }
}

function addEntry(state, item) {
  const inputIndex = state.inputRows++
  if (state.inputRows > state.maxRows)
    throw new Error('legacy_source_view_budget_exceeded')

  const producer = validSource(item?.producer) ? item.producer : null
  const row = item?.record
  let reason = null
  if (!producer) reason = 'invalid_producer'
  else if (!row || typeof row !== 'object' || Array.isArray(row))
    reason = 'invalid_record'
  else if (typeof row.session_id !== 'string' || row.session_id.length === 0)
    reason = 'invalid_session_id'
  else if (!Number.isSafeInteger(row.seq) || row.seq < 0)
    reason = 'invalid_seq'

  if (reason) {
    state.invalidRows.push(Object.freeze({ inputIndex, producer, reason }))
    return
  }

  const key = JSON.stringify([row.session_id, row.seq])
  const group = state.byKey.get(key) ?? {
    members: [], sources: new Set(), sourceCounts: new Map(),
    firstText: null, hasText: false, missingText: false, differentText: false,
    firstRole: null, hasRole: false, missingRole: false, differentRole: false
  }
  const role = row.role === 'user' || row.role === 'assistant' ? row.role : 'other'
  // A shared (session_id,seq) with both user and assistant roles must be
  // surfaced for review, never silently coalesced as a harmless duplicate.
  if (role === 'other') group.missingRole = true
  else if (!group.hasRole) { group.firstRole = role; group.hasRole = true }
  else if (role !== group.firstRole) group.differentRole = true
  group.members.push(Object.freeze({
    inputIndex, producer, role,
    textPresent: Object.hasOwn(row, 'text') && row.text !== null && row.text !== undefined,
    rawHashPresent: Object.hasOwn(row, 'raw_sha256') && row.raw_sha256 !== null && row.raw_sha256 !== undefined,
    turnPresent: Object.hasOwn(row, 'turn') && row.turn !== null && row.turn !== undefined,
    stepPresent: Object.hasOwn(row, 'step') && row.step !== null && row.step !== undefined,
    channelPresent: Object.hasOwn(row, 'channel') && row.channel !== null && row.channel !== undefined
  }))
  if (typeof row.text !== 'string') group.missingText = true
  else if (!group.hasText) {
    group.firstText = row.text
    group.hasText = true
  } else if (row.text !== group.firstText) group.differentText = true
  group.sources.add(producer)
  group.sourceCounts.set(producer, (group.sourceCounts.get(producer) ?? 0) + 1)
  state.byKey.set(key, group)
}

function finishState(state) {
  let crossSourceGroups = 0
  let divergentTextGroups = 0
  let divergentRoleGroups = 0
  let qqOnlyInInputGroups = 0
  let duplicateWithinSourceGroups = 0
  const groups = []
  for (const group of state.byKey.values()) {
    const producers = Object.freeze(PRODUCERS.filter(s => group.sources.has(s)))
    const crossSource = producers.length > 1
    const textRelation = group.members.length === 1 || group.missingText ? 'unknown'
      : group.differentText ? 'different'
      : 'equal'
    const roleRelation = group.differentRole ? 'different'
      : group.members.length === 1 || group.missingRole ? 'unknown'
      : 'equal'
    const duplicateWithinSourceProducers = Object.freeze(
      PRODUCERS.filter(source => (group.sourceCounts.get(source) ?? 0) > 1)
    )
    const duplicateWithinSource = duplicateWithinSourceProducers.length > 0
    const qqOnlyInSuppliedInput = producers.length === 1 && producers[0] === 'qq-harvest'
    if (crossSource) crossSourceGroups++
    if (textRelation === 'different') divergentTextGroups++
    if (roleRelation === 'different') divergentRoleGroups++
    if (qqOnlyInSuppliedInput) qqOnlyInInputGroups++
    if (duplicateWithinSource) duplicateWithinSourceGroups++

    groups.push(Object.freeze({
      groupOrdinal: groups.length,
      producers,
      members: Object.freeze(group.members),
      sourceRelation: crossSource ? 'cross_source' : 'one_source_in_input',
      duplicateWithinSource,
      duplicateWithinSourceProducers,
      textRelation,
      roleRelation,
      qqOnlyInSuppliedInput,
      disposition: 'preserve_all_sources_review_before_projection'
    }))
  }
  const invalidRows = Object.freeze(state.invalidRows)
  return Object.freeze({
    inputRows: state.inputRows,
    validRows: state.inputRows - invalidRows.length,
    invalidRowCount: invalidRows.length,
    invalidRows,
    distinctGroups: groups.length,
    crossSourceGroups,
    divergentTextGroups,
    divergentRoleGroups,
    qqOnlyInInputGroups,
    duplicateWithinSourceGroups,
    groups: Object.freeze(groups),
    scope: 'caller_supplied_authorized_rows_only',
    persistence: 'none',
    automaticMerge: false
  })
}

export function projectLegacySourceView(entries, options = {}) {
  if (!entries || typeof entries[Symbol.iterator] !== 'function')
    throw new TypeError('legacy_source_view_requires_sync_iterable')
  const state = createState(options)
  for (const item of entries) addEntry(state, item)
  return finishState(state)
}

/**
 * Async counterpart for host adapters reading authorized source streams.
 * The iterator and its upstream file/network access remain outside this core.
 * A thrown iterator/budget error rejects the whole call; no partial view is
 * returned or persisted. Invalid individual rows are listed by ordinal/reason.
 */
export async function projectLegacySourceViewAsync(entries, options = {}) {
  if (!entries || typeof entries[Symbol.asyncIterator] !== 'function')
    throw new TypeError('legacy_source_view_requires_async_iterable')
  const state = createState(options)
  for await (const item of entries) addEntry(state, item)
  return finishState(state)
}
