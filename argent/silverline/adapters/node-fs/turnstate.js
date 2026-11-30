/** 最近用户消息和回合状态的追加式持久化。无锁轮转存在并发丢行风险；多进程写入使用 locked-turnstate.js。 */
import fs from 'node:fs'
import path from 'node:path'
import { appendLineSafely } from './append-line.js'
import { alreadySeen, createTurnPhases, inferPhaseFromLines } from '../../core/turn-phases.js'
export { alreadySeen, createTurnPhases, inferPhaseFromLines }

export const LAST_HUMAN_FILE = 'continuity-last.jsonl'
/** 轮转阈值与保留条数。 */
export const ROTATE_BYTES = 512 * 1024
export const ROTATE_KEEP = 500
/** 单行上限：超过就放弃写入，宁可少一条状态也不写半行。 */
const MAX_LINE_CHARS = 2048

/**
 * 追加一条「真实用户消息发生过」的记录。
 * @param {string} dataRoot
 * @param {{sessionId: string, messageId?: string|null, at?: number, entry?: string, channel?: string, turn?: number|null}} rec
 * @returns {boolean}
 */
export function appendLastHuman(dataRoot, rec) {
  if (!dataRoot || !rec || !rec.sessionId) return false
  const row = {
    schema: 2,
    at: new Date(rec.at ?? Date.now()).toISOString(),
    sessionId: String(rec.sessionId),
    messageId: rec.messageId ? String(rec.messageId) : null,
    entry: rec.entry ?? 'unknown',
    channel: rec.channel ?? 'unknown',
    turn: Number.isSafeInteger(rec.turn) ? rec.turn : null,
    pid: process.pid,
  }
  let line
  try {
    line = JSON.stringify(row)
  } catch {
    return false
  }
  if (line.length > MAX_LINE_CHARS) return false
  const file = path.join(dataRoot, LAST_HUMAN_FILE)
  try {
    fs.mkdirSync(dataRoot, { recursive: true })
    if (!appendLineSafely(file, line)) return false
  } catch {
    return false
  }
  rotateIfNeeded(file)
  return true
}

/** 解析整份文件，跳过坏行与崩溃留下的半行。 */
function readRows(file) {
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const rows = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.sessionId) continue
    rows.push(parsed)
  }
  return rows
}

/**
 * 最近 N 条有效记录，最新的在最前。
 * @param {string} dataRoot
 * @param {number} [max]
 */
export function readLastHumanChain(dataRoot, max = 200) {
  const rows = readRows(path.join(dataRoot, LAST_HUMAN_FILE))
  rows.reverse()
  return max > 0 ? rows.slice(0, max) : rows
}

/** 最后一条有效记录，没有则 null。 */
export function latestLastHuman(dataRoot) {
  return readLastHumanChain(dataRoot, 1)[0] ?? null
}

/** 超过阈值就重写最后 ROTATE_KEEP 行（原子替换）。 */
function rotateIfNeeded(file) {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return
  }
  if (size <= ROTATE_BYTES) return
  try {
    const rows = readRows(file)
    const keep = rows.slice(-ROTATE_KEEP)
    const body = keep.map((row) => JSON.stringify(row)).join('\n')
    const tmp = `${file}.${process.pid}.rotate`
    fs.writeFileSync(tmp, body ? `${body}\n` : '', { mode: 0o600 })
    fs.renameSync(tmp, file)
  } catch {
    // 轮转失败不影响追加语义：文件继续变长而已。
  }
}

/**
 * 旧 continuity-state.json 的一次性迁移读取。
 * 只在 jsonl 还不存在时使用，把「他最后在哪」接上，不丢历史。
 * @param {string} dataRoot
 * @param {string} stateFile 文件名（相对 dataRoot）
 */
export function migrateLegacyState(dataRoot, stateFile = 'continuity-state.json') {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataRoot, stateFile), 'utf8'))
    if (!parsed || typeof parsed !== 'object') return null
    if (!parsed.thread) return null
    return {
      sessionId: String(parsed.thread),
      messageId: null,
      at: parsed.lastHumanAt ?? parsed.updatedAt ?? null,
      entry: parsed.entry ?? parsed.channel ?? 'unknown',
      channel: parsed.channel ?? 'unknown',
      migrated: true,
    }
  } catch {
    return null
  }
}

