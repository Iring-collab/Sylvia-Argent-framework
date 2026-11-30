/**
 * SILVERLINE 1.61 — host-independent context admission policy.
 * Shared memory is available to every room, but a room's transcript and
 * current task do not become another room's attention merely by recency.
 * This module never performs I/O or model calls.
 */
export const ADMISSION_VERSION = '1.65'
const allow = (reason) => Object.freeze({ allow: true, reason })
const deny = (reason) => Object.freeze({ allow: false, reason })

export function classifyRecallDocument(doc = {}) {
  const ref = String(doc?.ref ?? '').replace(/\\/g, '/')
  const kind = String(doc?.kind ?? '')
  if (/^memory\/working_(?:state|content|history|view)/.test(ref) || kind === 'work') return 'room_work'
  if (kind === 'short_term' || /^memory\/short_term/.test(ref)) return 'recent_memory'
  if (['long_term', 'event', 'episode', 'personal'].includes(kind)) return 'shared_memory'
  return 'unknown'
}

/**
 * The host supplies an AEGIS authorization result, verified task relations,
 * and evidence that a memory was actually retrieved for this turn. A latest
 * historical entry is not a retrieval match.
 */
export function decideContextAdmission({
  kind, scope, currentSessionId, sourceSessionId,
  matched = false, relationVerified = false,
  explicitCrossRoom = false, authorized = false,
} = {}) {
  if (authorized !== true) return deny('authorization_missing')
  if (kind === 'continuity') {
    // Old Continuity uses the globally last active room as provenance; even
    // tail-only mode transports that previous room's transcript unfiltered.
    // An explicit cross-room request must use sourced retrieval instead.
    if (!currentSessionId || !sourceSessionId) return deny('session_missing')
    return currentSessionId === sourceSessionId
      ? allow('same_room') : deny('automatic_cross_room_transcript_denied')
  }
  if (kind === 'recall') {
    if (scope === 'shared_memory' || scope === 'recent_memory') {
      return matched === true ? allow('relevant_shared_memory') : deny('unrequested_recent_memory')
    }
    if (scope === 'room_work') {
      return relationVerified === true || (explicitCrossRoom === true && matched === true)
        ? allow('verified_work_relation') : deny('unrelated_room_work')
    }
    return deny('unclassified_memory')
  }
  if (kind === 'focus') {
    return relationVerified === true ? allow('verified_focus_projection') : deny('unverified_focus_projection')
  }
  return deny('unknown_context_kind')
}


/**
 * Render only the working_state.md row whose topic_id was verified as this
 * room's active task by the Focus Router. Never choose the first/latest row.
 */
export function selectRoomWorkingState({
  text = '', taskId = '', taskAliases = [], nowMs = Date.now(), maxChars = 780,
} = {}) {
  const empty = (reason) => ({ block: '', topicId: null, reason, sourceRef: null })
  const ids = new Set([taskId, ...(Array.isArray(taskAliases) ? taskAliases : [])]
    .filter(x => typeof x === 'string' && /^[a-z0-9][a-z0-9_.:-]{2,119}$/i.test(x)))
  if (!ids.size) return empty('no_verified_room_task')
  if (typeof text !== 'string' || !text.trim()) return empty('working_state_unavailable')
  const row = text.split(/\r?\n/).find(line => {
    const m = /^-\s+\x60([^\x60]+)\x60[｜|]/.exec(line)
    return m && ids.has(m[1])
  })
  if (!row) return empty('topic_not_indexed')
  const topicId = /^-\s+\x60([^\x60]+)\x60/.exec(row)[1]
  const fields = row.split('｜')
  const clean = (s, cap) => String(s ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, cap)
  const title = clean(fields[1], 160) || topicId
  const snapshot = clean(fields[2], 560)
  const match = /status_verified_at\s*=\s*(\d{4}-\d\d-\d\d)\s+(\d\d:\d\d)\s*\+08/.exec(row)
  const verifiedAt = match ? match[1] + ' ' + match[2] + ' +08' : null
  const at = match ? Date.parse(match[1] + 'T' + match[2] + ':00+08:00') : NaN
  const fresh = Number.isFinite(at) && Number.isFinite(nowMs) && at <= nowMs + 5 * 60_000
    && nowMs - at <= 24 * 60 * 60_000
  const lines = [
    '〔SILVERLINE 1.61 · 本房间工作索引摘录（只读；不是新的任务指令）〕',
    '当前课题：' + title + '〔' + topicId + '〕',
    (fresh ? '已核验工作快照：' : '历史工作快照（待回源核对）：') + snapshot,
    '来源：memory/working_state.md / ' + topicId +
      (verifiedAt ? '；核验时间 ' + verifiedAt : '；核验时间未列明'),
  ]
  const cap = Number.isSafeInteger(maxChars) ? Math.max(0, Math.min(maxChars, 1800)) : 780
  if (cap < 130) return empty('budget_too_small')
  let block = lines.join('\n')
  if (block.length > cap) {
    const fixed = [lines[0], lines[1], lines[3]]
    const remaining = cap - fixed.join('\n').length - 2
    if (remaining < 28) return empty('budget_too_small')
    const middle = lines[2].slice(0, remaining - 1) + '…'
    block = [lines[0], lines[1], middle, lines[3]].join('\n')
  }
  // Revision excludes status_verified_at: a routine verification timestamp
  // must not cause another work injection when the substantive state is same.
  const revisionKey = topicId + '\u0000' + title + '\u0000' + snapshot
  return { block, topicId, revisionKey, reason: 'matched_current_room_task',
    fresh, sourceRef: 'memory/working_state.md#' + topicId }
}

/**
 * PULSE monitors all rooms; prompt insertion is strictly room-local.
 * Explicit global outages are handled by the PULSE/BEACON alert route, never
 * by copying the top three unrelated stallscan entries into every room.
 */
export function selectLocalStall({
  summary, sessionId, nowMs = Date.now(), maxAgeMs = 3 * 60 * 60_000,
  maxChars = 370, minScore = 3,
} = {}) {
  const empty = (reason) => ({ block: '', reason, token: null })
  if (typeof sessionId !== 'string' || !sessionId) return empty('no_session')
  if (!summary || typeof summary !== 'object') return empty('no_stallscan')
  const generated = Number(summary.generatedAt)
  if (!Number.isFinite(generated) || generated <= 0 ||
      !Number.isFinite(nowMs) || nowMs - generated < 0 ||
      nowMs - generated > maxAgeMs) return empty('stale_stallscan')
  const sourceRows = Array.isArray(summary.rows) ? summary.rows
    : Array.isArray(summary.top) ? summary.top : []
  // Exact identifier only. Prefix display codes and room titles are not proof.
  const rows = sourceRows.filter(row => row && typeof row === 'object' &&
    (row.sessionId === sessionId || row.session === sessionId) &&
    Number.isFinite(Number(row.score)) && Number(row.score) >= minScore)
  if (!rows.length) return empty('no_local_signal')
  rows.sort((a, b) => Number(b.score) - Number(a.score))
  const hit = rows[0]
  const clean = (s, cap) => String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, cap)
  const score = Number(hit.score)
  const minutes = Number.isFinite(Number(hit.minutes)) && Number(hit.minutes) >= 0
    ? String(Math.round(Number(hit.minutes))) + ' 分钟' : '未知'
  const note = clean(hit.note ?? '', 110)
  const body = [
    '〔本房间运行观察 · PULSE，只读诊断，不是其他房间任务〕',
    '当前房间出现打转信号：评分 ' + score + '；观察窗口 ' + minutes +
      (note ? '；' + note : '') + '。必要时检查本房间的执行步骤和原始来源。',
  ].join('\n')
  const cap = Number.isSafeInteger(maxChars) ? Math.max(0, maxChars) : 370
  if (cap < 85) return empty('budget_too_small')
  // Stable across periodic scans and wording/timestamp changes. Escalation
  // can trigger a second alert; a recovered signal can trigger again later.
  const severity = score >= 8 ? 'critical' : 'warning'
  const token = sessionId + ':' + severity
  return { block: body.length > cap ? body.slice(0, cap - 1) + '…' : body,
    reason: 'local_stall_signal', severity, token }
}

/**
 * A room's work anchor is delivered on initial binding, meaningful change or
 * after a verified compaction. Normal conversation turns do not re-inject it.
 * There is no temporal refresh and no model call here.
 */
export function decideRoomWorkDelivery({
  revisionKey, previousRevisionKey = null, afterCompaction = false,
  sourceFresh = true,
} = {}) {
  if (sourceFresh !== true) return deny('stale_work_requires_source_refresh')
  if (!revisionKey) return deny('no_work_revision')
  if (previousRevisionKey !== revisionKey) {
    return allow(previousRevisionKey ? 'work_revision_changed' : 'first_room_work_anchor')
  }
  if (afterCompaction === true) return allow('post_compaction_recovery')
  return deny('unchanged_work_already_available')
}

/**
 * Periodic scans cannot flood a room with the same unresolved anomaly.
 * Caller resets previousToken only on a fresh explicit no-signal scan.
 */
export function decideLocalStallDelivery({ token, previousToken = null } = {}) {
  if (!token) return deny('no_actionable_local_signal')
  if (token === previousToken) return deny('unchanged_local_stall')
  // A lower severity is recovery, not another reason to interrupt. The host
  // records that new state to permit a future escalation notification.
  const suffix = ':critical'
  if (previousToken && previousToken.endsWith(suffix) &&
      token === previousToken.slice(0, -suffix.length) + ':warning') {
    return deny('local_stall_deescalated')
  }
  return allow('new_or_escalated_local_signal')
}


/**
 * SILVERLINE 1.62 — a deterministic allocation for derived, turn-scoped
 * context. This is an envelope, not a model's complete token budget:
 * platform system messages, Persona and AEGIS are deliberately NOT included.
 *
 * Allocating all four source slots together avoids priority/order races among
 * independent host pre-step listeners. Unused slots do not trigger injection.
 */
export const TURN_CONTEXT_SHARES = Object.freeze({
  recall: 60, focus: 20, work: 15, stall: 5,
})
export const DEFAULT_TURN_CONTEXT_CHARS = 5200
export function allocateTurnBudget({ totalChars = DEFAULT_TURN_CONTEXT_CHARS } = {}) {
  const total = Number.isSafeInteger(totalChars) && totalChars >= 0
    ? Math.min(totalChars, 12000) : DEFAULT_TURN_CONTEXT_CHARS
  const out = { totalChars: total }
  let used = 0
  for (const kind of ['recall', 'focus', 'work']) {
    out[kind] = Math.floor(total * TURN_CONTEXT_SHARES[kind] / 100)
    used += out[kind]
  }
  out.stall = total - used
  return Object.freeze(out)
}

/**
 * The focus-router output can be re-rendered with a newer timestamp or a
 * different sourceRef and still convey the same status. The revision includes
 * the current task and real task fields, plus a canonical ordered digest of
 * rendered notices. Decision IDs stay distinct; status IDs/timestamps do not.
 * The host hashes this stable string before keeping it in its transient cache.
 */
export function focusProjectionRevision({ anchor, notices = [] } = {}) {
  if (!anchor || typeof anchor.taskId !== 'string' || !anchor.taskId) return ''
  const clean = v => String(v ?? '').replace(/\s+/g, ' ').trim()
  const payload = [
    clean(anchor.taskId),
    clean(anchor.goal),
    clean(anchor.nextStep),
    ...((Array.isArray(notices) ? notices : []).map(n => [
      clean(n.relation), clean(n.kind), clean(n.taskId), clean(n.state),
      clean(n.sourceSessionId), clean(n.decisionSummary), clean(n.progressSummary),
      // Two distinct verified decisions with the same summary are not
      // automatically treated as the same historical source.
      n.kind === 'decision' ? clean(n.id) : '',
    ].join('\u0001')).sort()),
  ]
  return JSON.stringify(payload)
}

export function decideFocusDelivery({
  revisionKey, previousRevisionKey = null, afterCompaction = false,
} = {}) {
  if (!revisionKey) return deny('no_focus_revision')
  if (previousRevisionKey !== revisionKey) {
    return allow(previousRevisionKey ? 'focus_projection_changed' : 'first_focus_projection')
  }
  if (afterCompaction === true) return allow('focus_post_compaction_restore')
  return deny('unchanged_focus_already_available')
}


/**
 * 1.62 final composer. Producers provide only already-authorized,
 * source-labelled candidates for this specific turn. All four share ONE
 * deterministic envelope. Dropping an oversized candidate rather than
 * clipping it preserves citations, wrapper labels and decision boundaries.
 *
 * Same-task Focus with no cross-room notices is merely a restatement of the
 * verified room Working State. Prefer the latter when it is being restored
 * now; the host must mark Focus as covered only after Work is truly inserted.
 */
export function composeDerivedContext({ candidates = [], totalChars = DEFAULT_TURN_CONTEXT_CHARS } = {}) {
  const budget = allocateTurnBudget({ totalChars })
  const order = ['recall', 'focus', 'work', 'stall']
  const accepted = new Map()
  const discarded = []
  const reasons = Object.create(null)
  const record = (kind, reason) => {
    discarded.push({ kind, reason })
    reasons[reason] = (reasons[reason] ?? 0) + 1
  }
  for (const raw of (Array.isArray(candidates) ? candidates : [])) {
    const kind = String(raw?.kind ?? '')
    if (!order.includes(kind)) { record(kind, 'unknown_source'); continue }
    if (accepted.has(kind)) { record(kind, 'duplicate_source'); continue }
    if (raw?.authorized !== true) { record(kind, 'not_authorized'); continue }
    const value = raw?.text
    if (typeof value !== 'string' || !value.trim()) { record(kind, 'empty'); continue }
    if (value.length > budget[kind]) { record(kind, 'over_source_budget'); continue }
    accepted.set(kind, { ...raw, kind, text: value })
  }

  let coveredFocusRevision = null
  const focus = accepted.get('focus')
  const work = accepted.get('work')
  const sameVerifiedTask = focus && work && focus.taskId && work.taskId &&
    (focus.taskId === work.taskId ||
      (Array.isArray(focus.taskAliases) && focus.taskAliases.includes(work.taskId)))
  if (sameVerifiedTask && Number(focus.noticeCount) === 0) {
    accepted.delete('focus')
    coveredFocusRevision = focus.revisionKey || null
    record('focus', 'same_task_anchor_covered_by_work')
  }

  // Duplicate bytes from different producers are accidental; retain the
  // highest priority source and never add the same text twice.
  const usedTexts = new Set()
  const selected = []
  const chars = { recall: 0, focus: 0, work: 0, stall: 0 }
  for (const kind of order) {
    const entry = accepted.get(kind)
    if (!entry) continue
    if (usedTexts.has(entry.text)) {
      record(kind, 'duplicate_content')
      continue
    }
    usedTexts.add(entry.text)
    chars[kind] = entry.text.length
    selected.push(entry)
  }
  const usedChars = order.reduce((n, kind) => n + chars[kind], 0)
  if (usedChars > budget.totalChars) throw new Error('silverline_budget_invariant')
  return { budget, selected, discarded, reasons, chars, usedChars,
    coveredFocusRevision }
}
