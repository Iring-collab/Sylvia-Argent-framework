// ATLAS projection from an explicit, durable DSH source, not from a Todo audit.
// The host injects its private-room writer ACL and an authoritative own-event
// reader. No default authority, transcript discovery, or chat prose extraction.
import { createHash } from 'node:crypto'

const hash = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const session = /^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const task = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/
const states = new Set(['planned', 'in_progress', 'blocked', 'done', 'cancelled', 'superseded'])
const prefix = 'ATLAS FOCUS PROGRESS v1\n'

export async function projectFocusProgress({ sourceSessionId, seq, taskId } = {}, {
  authorizeWriter, readDurableOwnEvent, isCurrentTask, now = Date.now,
} = {}) {
  if (typeof sourceSessionId !== 'string' || !session.test(sourceSessionId) ||
      !Number.isSafeInteger(seq) || seq < 0 || typeof taskId !== 'string' || !task.test(taskId)) return null
  const scope = Object.freeze({ sourceSessionId, seq, taskId })
  const permitted = async () => (await authorizeWriter?.(scope)) === true &&
    (await isCurrentTask?.(scope)) === true
  if (!await permitted()) return null
  // This port must read a durable primary event (never an in-memory buffer,
  // fork-inherited row, tool output, derived transcript, or remote-supplied object).
  const fact = await readDurableOwnEvent?.({ sourceSessionId, seq })
  const event = fact?.event
  const blocks = event?.data?.content
  if (fact?.sourceSessionId !== sourceSessionId || fact?.own !== true || fact?.durable !== true ||
      event?.seq !== seq || event.type !== 'user/message' || event.data.source?.kind !== 'user' ||
      !Number.isSafeInteger(event.time) || event.time < 0 || event.time > Math.min(now(), 8.64e15) ||
      !Array.isArray(blocks) || blocks.length !== 1 || blocks[0]?.type !== 'text') return null
  const text = blocks[0].text
  if (typeof text !== 'string' || text.length > 1024 || !text.startsWith(prefix)) return null
  let declared
  try { declared = JSON.parse(text.slice(prefix.length)) } catch { return null }
  if (!declared || Object.keys(declared).length !== 3 || declared.taskId !== taskId ||
      !states.has(declared.state) || typeof declared.progressSummary !== 'string' ||
      !declared.progressSummary.trim() || declared.progressSummary.length > 160 ||
      /[\p{Cc}\p{Cf}]/u.test(declared.progressSummary)) return null
  const occurredAt = new Date(event.time).toISOString()
  const eventSha256 = hash(event)
  const sourceRef = `focus:${hash([sourceSessionId, seq, eventSha256])}`
  const { state, progressSummary } = declared
  const body = { schema: 'silverline-focus-change/v1', sourceSessionId, sourceRef, taskId,
    occurredAt, state, progressSummary, lineage: { seq, eventSha256 } }
  const row = { sourceSessionId, sourceRef, taskId, occurredAt,
    bodySha256: hash([sourceSessionId, sourceRef, taskId, occurredAt, state, progressSummary]) }
  if (!await permitted()) return null
  return { row, body, filename: `focus-${hash([sourceSessionId, taskId, sourceRef])}.json` }
}
