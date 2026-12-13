/**
 * SILVERLINE opt-in cooperative lock/rotation prototype.
 *
 * Preserves the existing continuity-last.jsonl row format and read API.
 * All writers MUST participate in this one local-filesystem lock for lossless
 * append/rotate serialization. Noncooperating legacy writers are NOT protected.
 * Not wired into Host and not intended for remote/NFS/object storage.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { LAST_HUMAN_FILE, ROTATE_BYTES, ROTATE_KEEP, migrateLegacyState } from './turnstate.js'

const MAX_LINE_CHARS = 2048
export const CONTINUITY_LOCK_FILE = LAST_HUMAN_FILE + '.writer.lock'

function ensureAuthorizedRoot(dataRoot) {
  if (typeof dataRoot !== 'string' || !dataRoot) throw new TypeError('dataRoot is required')
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 })
  const st = fs.lstatSync(dataRoot)
  if (st.isSymbolicLink() || !st.isDirectory())
    throw new Error('continuity_unsafe_data_root')
}

function checkRegularFile(file) {
  let st
  try { st = fs.lstatSync(file) } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1)
    throw new Error('continuity_unsafe_journal')
  return st
}

function makeLine(rec) {
  if (!rec || !rec.sessionId) return null
  let at
  try { at = new Date(rec.at ?? Date.now()).toISOString() } catch { return null }
  const row = {
    schema: 2, at, sessionId: String(rec.sessionId),
    messageId: rec.messageId ? String(rec.messageId) : null,
    entry: rec.entry ?? 'unknown', channel: rec.channel ?? 'unknown',
    turn: Number.isSafeInteger(rec.turn) ? rec.turn : null, pid: process.pid
  }
  let line
  try { line = JSON.stringify(row) } catch { return null }
  return line.length <= MAX_LINE_CHARS ? line : null
}

function verifyTail(file, st) {
  if (!st || st.size === 0) return
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  try {
    const last = Buffer.alloc(1)
    if (fs.readSync(fd, last, 0, 1, st.size - 1) !== 1 || last[0] !== 10)
      throw new Error('continuity_incomplete_tail: operator recovery required')
  } finally { fs.closeSync(fd) }
}

function rotateBeforeAppend(file, currentStat) {
  if (!currentStat || currentStat.size <= ROTATE_BYTES) return
  const source = fs.readFileSync(file, 'utf8')
  const rows = []
  for (const line of source.split('\n')) {
    if (!line) continue
    let row
    try { row = JSON.parse(line) } catch {
      throw new Error('continuity_corrupt_journal: operator recovery required')
    }
    if (!row || typeof row !== 'object' || typeof row.sessionId !== 'string' || !row.sessionId)
      throw new Error('continuity_corrupt_journal: invalid record')
    rows.push(row)
  }
  const body = rows.slice(-ROTATE_KEEP).map(row => JSON.stringify(row)).join('\n')
  const tmp = path.join(path.dirname(file), '.' + LAST_HUMAN_FILE + '.' + randomUUID() + '.rotate')
  let created = false
  try {
    const fd = fs.openSync(tmp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0), 0o600)
    created = true
    try {
      const bytes = Buffer.from(body ? body + '\n' : '', 'utf8')
      if (fs.writeSync(fd, bytes) !== bytes.length)
        throw new Error('continuity_short_rotate_write')
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    // Atomic replace only under the *same cooperative lock*.
    fs.renameSync(tmp, file)
    created = false
    // POSIX directory sync: persist the rename before acknowledging a new append.
    const dfd = fs.openSync(path.dirname(file), 'r')
    try { fs.fsyncSync(dfd) } finally { fs.closeSync(dfd) }
  } finally {
    if (created) fs.rmSync(tmp, { force: true })
  }
}

/**
 * Append a last-human state with a cooperative per-directory exclusive lock.
 * Returns false for an invalid oversized input; throws on lock contention,
 * corruption, filesystem I/O or an abandoned lock. No lock auto-stealing.
 * A crash between data write and fsync can leave an invalid tail; the next
 * writer explicitly refuses it rather than silently discarding bytes.
 */
function withJournalLock(dataRoot, fn) {
  ensureAuthorizedRoot(dataRoot)
  const file = path.join(dataRoot, LAST_HUMAN_FILE)
  const lockPath = path.join(dataRoot, CONTINUITY_LOCK_FILE)
  let lockFd
  try {
    lockFd = fs.openSync(lockPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0), 0o600)
  } catch (err) {
    if (err?.code === 'EEXIST')
      throw new Error('continuity_writer_lock_held: caller retry or operator recovery required')
    throw err
  }
  let owner
  try {
    owner = fs.fstatSync(lockFd)
    fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n')
    fs.fsyncSync(lockFd)
    fs.closeSync(lockFd)
    lockFd = undefined
    return fn(file)
  } finally {
    if (lockFd !== undefined) fs.closeSync(lockFd)
    const current = fs.lstatSync(lockPath, { throwIfNoEntry: false })
    if (owner && current && owner.dev === current.dev && owner.ino === current.ino)
      fs.unlinkSync(lockPath)
  }
}

function readVerifiedJournal(file) {
  const stat = checkRegularFile(file)
  verifyTail(file, stat)
  if (!stat || stat.size === 0) return []
  const rows = []
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  for (const [index, line] of lines.entries()) {
    if (!line) {
      // Only the final empty element created by a terminating newline is
      // allowed. A blank interior row must not silently disappear on replay.
      if (index === lines.length - 1) continue
      throw new Error('continuity_corrupt_journal: empty JSONL row')
    }
    let row
    try { row = JSON.parse(line) } catch {
      throw new Error('continuity_corrupt_journal: invalid JSONL row')
    }
    if (!row || typeof row !== 'object' || typeof row.sessionId !== 'string' || !row.sessionId)
      throw new Error('continuity_corrupt_journal: invalid record')
    rows.push(row)
  }
  return rows
}

function appendInsideLock(file, line, journalAlreadyVerified = false) {
  // A complete final newline only proves a terminated byte stream, not a
  // valid journal. Refuse a small, well-terminated corrupted JSONL source as
  // strictly as one that already crossed the rotation threshold.
  // This is an opt-in cooperative writer: never append "successfully" onto
  // bytes that atomic admission will subsequently reject on replay.
  if (!journalAlreadyVerified) readVerifiedJournal(file)
  let stat = checkRegularFile(file)
  rotateBeforeAppend(file, stat)
  // Rotation is done before append. Caller cannot mistake a successful write
  // for a failed write because of a subsequent rotation error.
  stat = checkRegularFile(file)
  verifyTail(file, stat)
  const fd = fs.openSync(file,
    fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT |
      (fs.constants.O_NOFOLLOW ?? 0), 0o600)
  try {
    const bytes = Buffer.from(line + '\n', 'utf8')
    if (fs.writeSync(fd, bytes) !== bytes.length)
      throw new Error('continuity_short_append_write: commit uncertain')
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

export function appendLastHumanLocked(dataRoot, rec) {
  const line = makeLine(rec)
  if (!line) return false
  return withJournalLock(dataRoot, file => {
    appendInsideLock(file, line)
    return true
  })
}

/**
 * SILVERLINE atomic state transition for future host adapters.
 *
 * Returns the previous last-human state *from before this write*, an exact
 * duplicate decision over the last 200 records, and the commit result. All
 * happen under one cooperative lock. The host must classify trustworthy
 * human messages / enforce AEGIS permission before invoking this method.
 * It must use this result, NOT an earlier out-of-lock read, for continuation.
 */
export function recordLastHumanAtomic(dataRoot, rec, { legacyStateFile = 'continuity-state.json' } = {}) {
  const line = makeLine(rec)
  if (!line) return { status: 'invalid', durable: false, previous: null }
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*\.json$/.test(legacyStateFile))
    throw new TypeError('legacyStateFile must be an in-root JSON basename')
  return withJournalLock(dataRoot, file => {
    const rows = readVerifiedJournal(file)
    // Legacy fallback is an optional read of a file owned by the same root.
    // Do not follow a linked path into unrelated/privileged data. The
    // compatibility source is left unchanged; this opt-in API is stricter.
    let previous = rows.at(-1)
    if (!previous) {
      const legacyPath = path.join(dataRoot, legacyStateFile)
      checkRegularFile(legacyPath) // absent is tolerated; links are not
      previous = migrateLegacyState(dataRoot, legacyStateFile)
    }
    const candidate = JSON.parse(line)
    if (candidate.messageId && rows.slice(-200).some(row =>
        String(row.sessionId) === candidate.sessionId &&
        String(row.messageId ?? '') === candidate.messageId))
      return { status: 'duplicate', durable: false, previous }
    // The same lock already covered readVerifiedJournal above; do not
    // rescan all rows a second time in the atomic admission path.
    appendInsideLock(file, line, true)
    return { status: 'recorded', durable: true, previous, current: candidate }
  })
}
