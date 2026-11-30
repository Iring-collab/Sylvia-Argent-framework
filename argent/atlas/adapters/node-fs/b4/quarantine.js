/**
 * ATLAS B4 persistent quarantine queue.
 *
 * The queue is the last protected evidence for a refused capture. It has one
 * cross-session lock, a byte budget that includes the new line, strict parsing
 * (a bad line or missing final newline is never a replayable prefix), and a
 * separate replay-ack ledger. Replay never deletes the original queue and never
 * treats a handler's `false` as success.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { ensureRealDir, fsyncDir } from './fs-safety.js'
import { hashSessionId } from './session-path.js'

export const QUARANTINE_SCHEMA = 1
export const QUARANTINE_DIR = path.join('.atlas', 'quarantine-v1')
export const QUARANTINE_FILE = 'queue.jsonl'
export const REPLAY_ACK_FILE = 'replay-acks.jsonl'
export const REPLAY_LOCK_FILE = '.replay.lock'
export const QUARANTINE_LOCK_FILE = '.queue.lock'
export const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024

function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

function entryId(payload) {
  return createHash('sha256').update(canonical(payload), 'utf8').digest('hex')
}

export function quarantineDirectory(rawDir) {
  ensureRealDir(rawDir)
  const atlas = ensureRealDir(path.join(rawDir, '.atlas'))
  return ensureRealDir(path.join(atlas, 'quarantine-v1'))
}

export function quarantineFilePath(rawDir) {
  return path.join(quarantineDirectory(rawDir), QUARANTINE_FILE)
}

function statOrNull(file) {
  try { return fs.lstatSync(file) } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Two non-overlapping locks:
 *   queue lock: protects queue bytes + the durable ACK ledger;
 *   replay lock: protects invoking non-idempotent callbacks twice concurrently.
 * The queue lock is NEVER held while invoking the replay handler.
 * A crash leaves the lock for explicit operator recovery; no TTL auto-steal.
 */
function withFileLock(rawDir, fileName, fn, { timeoutMs = 3000, now = Date.now() } = {}) {
  if (typeof fn !== 'function') throw new TypeError('fn must be a function')
  const file = path.join(quarantineDirectory(rawDir), fileName)
  const started = Date.now()
  let fd
  while (true) {
    try {
      fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT |
        fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      if (Date.now() - started >= timeoutMs)
        throw new Error(fileName === REPLAY_LOCK_FILE
          ? 'quarantine_replay_lock_busy: operator recovery required'
          : 'quarantine_lock_busy: operator recovery required')
      sleepSync(10)
    }
  }
  const nonce = randomBytes(16).toString('hex')
  let identity
  try {
    identity = fs.fstatSync(fd)
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: now, nonce }) + '\n')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fsyncDir(path.dirname(file))
  try {
    return fn()
  } finally {
    // An unrelated process may have replaced/renamed the lock path.
    // Never unlink a successor's lock based solely on our old fd.
    const current = fs.lstatSync(file)
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 ||
        current.dev !== identity.dev || current.ino !== identity.ino)
      throw new Error('quarantine_lock_lost: refusing unlock')
    let value
    try { value = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {
      throw new Error('quarantine_lock_corrupt: refusing unlock')
    }
    if (value.nonce !== nonce) throw new Error('quarantine_lock_replaced: refusing unlock')
    fs.unlinkSync(file)
    fsyncDir(path.dirname(file))
  }
}

export function withQueueLock(rawDir, fn, options = {}) {
  return withFileLock(rawDir, QUARANTINE_LOCK_FILE, fn, options)
}
export function withReplayLock(rawDir, fn, options = {}) {
  return withFileLock(rawDir, REPLAY_LOCK_FILE, fn, options)
}

/** Prevent appending after a torn crash-tail, without rereading the whole queue
 * on every write. Whole-file checksums are verified before replay.
 */
function verifyAppendTail(file) {
  const stat = statOrNull(file)
  if (!stat) return { bytes: 0 }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    throw new Error('quarantine_unsafe_file: queue must be a single regular file')
  if (stat.size > 0) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const tail = Buffer.alloc(1)
      if (fs.readSync(fd, tail, 0, 1, stat.size - 1) !== 1 || tail[0] !== 10)
        throw new Error('quarantine_corrupt: missing final newline')
    } finally { fs.closeSync(fd) }
  }
  return { bytes: stat.size }
}

function writeAll(fd, text) {
  const buf = Buffer.from(text, 'utf8')
  let offset = 0
  while (offset < buf.length) {
    const wrote = fs.writeSync(fd, buf, offset, buf.length - offset)
    if (!wrote) throw new Error('quarantine_short_write')
    offset += wrote
  }
}

/**
 * Persist one refused record. `context` must contain hashes/counts and no raw
 * text; the record itself is the protected evidence needed for replay.
 */
export function enqueueQuarantine(rawDir, {
  reason,
  record,
  context = {},
  now = Date.now(),
  maxBytes = DEFAULT_MAX_BYTES,
  lockTimeoutMs = 3000,
} = {}) {
  if (typeof reason !== 'string' || !reason)
    throw new TypeError('quarantine reason must be a nonempty string')
  if (!record || typeof record !== 'object' || Array.isArray(record))
    throw new TypeError('quarantine record must be an object')
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new TypeError('maxBytes must be a positive safe integer')

  return withQueueLock(rawDir, () => {
    const file = quarantineFilePath(rawDir)
    const original = verifyAppendTail(file)

    const base = {
      schema: QUARANTINE_SCHEMA,
      enqueued_at: new Date(now).toISOString(),
      reason,
      capture_degraded: true,
      record,
      context: {
        ...context,
        session_hash: typeof record.session_id === 'string'
          ? hashSessionId(record.session_id) : null,
      },
    }
    const entry = { ...base, id: entryId(base) }
    const line = JSON.stringify(entry) + '\n'
    const newBytes = Buffer.byteLength(line)
    if (newBytes > maxBytes - original.bytes)
      throw new Error('quarantine_capacity_exceeded: current bytes + new entry exceed maxBytes')
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
      fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(file, flags, 0o600)
      const opened = fs.fstatSync(fd)
      if (!opened.isFile() || opened.nlink !== 1)
        throw new Error('quarantine_unsafe_file: queue must be a single regular file')
      writeAll(fd, line)
      fs.fsyncSync(fd)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
    fsyncDir(path.dirname(file))
    return { queued: true, id: entry.id, file, bytes: newBytes }
  }, { timeoutMs: lockTimeoutMs, now })
}

const ENTRY_FIELDS = ['schema', 'enqueued_at', 'reason', 'capture_degraded', 'record', 'context']

/** Strict read: any corrupt/missing-final-newline line fails the whole read. */
export function readQuarantine(rawDir, { verify = true } = {}) {
  return withQueueLock(rawDir, () => {
    const file = quarantineFilePath(rawDir)
    const stat = statOrNull(file)
    if (!stat) return { file, entries: [], invalid: 0, bytes: 0 }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new Error('quarantine_unsafe_file: queue must be a single regular file')
    const text = fs.readFileSync(file, 'utf8')
    if (text.length && !text.endsWith('\n'))
      throw new Error('quarantine_corrupt: missing final newline')
    const entries = []
    for (const [index, line] of text.split('\n').entries()) {
      if (!line.trim()) continue
      let entry
      try { entry = JSON.parse(line) } catch {
        throw new Error(`quarantine_corrupt: invalid JSON at line ${index + 1}`)
      }
      if (!entry || entry.schema !== QUARANTINE_SCHEMA || typeof entry.reason !== 'string' ||
          entry.capture_degraded !== true || !entry.record || typeof entry.record !== 'object')
        throw new Error(`quarantine_corrupt: invalid entry at line ${index + 1}`)
      const base = {}
      for (const field of ENTRY_FIELDS) base[field] = entry[field]
      if (verify && entry.id !== entryId(base))
        throw new Error(`quarantine_corrupt: checksum mismatch at line ${index + 1}`)
      entries.push(entry)
    }
    return { file, entries, invalid: 0, bytes: stat.size }
  })
}

/**
 * ACKs store ONLY a record identifier, timestamp and checksum. No raw model
 * output or callback result may enter this ledger.
 */
function readReplayAcksUnlocked(rawDir) {
  const file = path.join(quarantineDirectory(rawDir), REPLAY_ACK_FILE)
  verifyAppendTail(file)
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const ids = new Set()
  for (const line of text.split('\n')) {
    if (!line) continue
    let record
    try { record = JSON.parse(line) } catch {
      throw new Error('quarantine_ack_corrupt: invalid JSON')
    }
    if (!record || record.schema !== 1 ||
        !/^[a-f0-9]{64}$/.test(record.item_id ?? '') ||
        !Number.isFinite(record.acked_at) ||
        record.checksum !== entryId({
          schema: 1, item_id: record.item_id, acked_at: record.acked_at,
        }))
      throw new Error('quarantine_ack_corrupt: checksum or schema mismatch')
    ids.add(record.item_id)
  }
  return ids
}

function appendReplayAck(rawDir, id) {
  return withQueueLock(rawDir, () => {
    const acked = readReplayAcksUnlocked(rawDir)
    if (acked.has(id)) return { acked: true, already_acknowledged: true }
    const file = path.join(quarantineDirectory(rawDir), REPLAY_ACK_FILE)
    const base = { schema: 1, item_id: id, acked_at: Date.now() }
    const line = JSON.stringify({ ...base, checksum: entryId(base) }) + '\n'
    const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
      fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(file, flags, 0o600)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1)
        throw new Error('quarantine_unsafe_replay_ack')
      writeAll(fd, line)
      fs.fsyncSync(fd)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
    fsyncDir(path.dirname(file))
    return { acked: true, item_id: id }
  })
}

/**
 * Read queue and ACKs under queue lock, but NEVER invoke the handler while
 * holding that lock. An independent replay lock serializes callbacks across
 * processes, so handlers may enqueue or use other storage without deadlock.
 * A process dying after callback commit but before the ACK requires callback
 * idempotency by item_id (canonical raw row sha/seq check).
 */
export function replayQuarantine(rawDir, handler, options = {}) {
  if (typeof handler !== 'function') throw new TypeError('handler must be a function')
  return withReplayLock(rawDir, () => {
    // Force full verification regardless of caller options.
    const { entries, invalid } = readQuarantine(rawDir, { verify: true })
    if (invalid) throw new Error('quarantine_corrupt: refusing partial replay')
    const acked = withQueueLock(rawDir, () => readReplayAcksUnlocked(rawDir))
    const results = []
    for (const entry of entries) {
      if (acked.has(entry.id)) {
        results.push({ id: entry.id, ok: true, already_acknowledged: true })
        continue
      }
      let result
      try {
        result = handler(entry)
        if (result && typeof result.then === 'function')
          throw new Error('async_replay_handler_not_supported')
        const accepted = result === true || result?.ok === true ||
          result?.written === true || result?.duplicate === true
        if (!accepted) {
          results.push({ id: entry.id, ok: false, error: 'handler_not_acknowledged' })
          continue
        }
        // Only explicit handler success receives a durable checkpoint.
        appendReplayAck(rawDir, entry.id)
        acked.add(entry.id)
        results.push({ id: entry.id, ok: true, acknowledged: true })
      } catch (err) {
        results.push({
          id: entry.id, ok: false,
          error: err?.code ?? err?.message ?? 'replay_failed',
        })
      }
    }
    return { entries: entries.length, invalid, results }
  })
}

export function quarantineStats(rawDir) {
  try {
    const read = readQuarantine(rawDir, { verify: false })
    return {
      file: read.file,
      entries: read.entries.length,
      invalid: read.invalid,
      bytes: read.bytes,
      capture_degraded: read.entries.length > 0,
      last_reason: read.entries.at(-1)?.reason ?? null,
    }
  } catch (err) {
    return {
      file: quarantineFilePath(rawDir),
      entries: 0,
      invalid: 1,
      bytes: null,
      capture_degraded: true,
      corrupt: true,
      error: err?.message ?? 'quarantine_corrupt',
    }
  }
}
