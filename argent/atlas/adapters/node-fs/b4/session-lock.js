/**
 * ATLAS B4 per-session cooperative lock. Reuses the ATLAS #151 lock location
 * (`raw/sessions-sha256-v2/writer-locks-v1/<sha256>.lock`) and lock semantics:
 * exclusive create, O_NOFOLLOW, fail closed on contention, no TTL auto-steal.
 *
 * A stale lock is evidence, not permission. Explicit recovery requires an
 * operator string and confirmation that the previous process stopped; the old
 * lock is renamed aside, never deleted.
 *
 * `acquireSessionLockWithAutoRecovery` is the A2 variant: it steals a stale
 * lock only when the recorded holder is provably stopped (host + boot id + pid
 * + kernel start time). A live holder, a foreign host or missing identity all
 * refuse; the manual path above is unchanged.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { ensureRealDir, fsyncDir, readJsonIfPresent } from './fs-safety.js'
import { hashSessionId, validateSessionId } from './session-path.js'
import { captureProcessIdentity, verifyProcessStopped } from './process-identity.js'

export const LOCK_DIR = path.join('sessions-sha256-v2', 'writer-locks-v1')
export const LOCK_SCHEMA = 1
const WRITER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/

function validateWriterId(writerId) {
  if (typeof writerId !== 'string' || !WRITER_ID.test(writerId))
    throw new Error('invalid_writer_id: expected [a-z0-9][a-z0-9._-]{0,63}')
  return writerId
}

export function lockDirectory(rawDir) {
  ensureRealDir(rawDir)
  const namespace = ensureRealDir(path.join(rawDir, 'sessions-sha256-v2'))
  return ensureRealDir(path.join(namespace, 'writer-locks-v1'))
}

export function sessionLockPath(rawDir, sessionId) {
  validateSessionId(sessionId)
  return path.join(lockDirectory(rawDir), hashSessionId(sessionId) + '.lock')
}

function statOrNull(file) {
  try { return fs.lstatSync(file) } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

/**
 * Acquire a lock. Returns a handle; expected contention returns `ok:false`
 * instead of pretending the lock was acquired.
 */
export function acquireSessionLock(rawDir, sessionId, {
  writerId,
  pid = process.pid,
  now = Date.now(),
  staleMs = 60_000,
  stealStale = false,
  confirmStopped = false,
  operator = null,
  nonce = randomBytes(12).toString('hex'),
  processIdentity = null,
} = {}) {
  validateSessionId(sessionId)
  validateWriterId(writerId)
  if (!Number.isSafeInteger(staleMs) || staleMs < 1)
    throw new Error('invalid_stale_ms')
  if (typeof nonce !== 'string' || !/^[a-f0-9]{16,64}$/.test(nonce))
    throw new Error('invalid_lock_nonce')

  const identity = processIdentity ?? captureProcessIdentity({ pid })
  const file = sessionLockPath(rawDir, sessionId)
  const meta = {
    schema: LOCK_SCHEMA,
    session_hash: hashSessionId(sessionId),
    writer_id: writerId,
    pid,
    acquired_at: now,
    nonce,
    host_id: identity?.host_id ?? null,
    boot_id: identity?.boot_id ?? null,
    pid_start_time: identity?.pid_start_time ?? null,
  }

  const open = () => {
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(file, flags, 0o600)
    } catch (err) {
      if (err?.code === 'EEXIST') return null
      throw err
    }
    try {
      const stat = fs.fstatSync(fd)
      fs.writeSync(fd, JSON.stringify(meta) + '\n')
      fs.fsyncSync(fd)
      return { dev: stat.dev, ino: stat.ino }
    } finally {
      fs.closeSync(fd)
    }
  }

  const created = open()
  if (created) {
    fsyncDir(path.dirname(file))
    return makeHandle(file, meta, created)
  }

  const stat = statOrNull(file)
  if (!stat) return { ok: false, reason: 'raw_writer_lock_race' }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    return { ok: false, reason: 'raw_writer_lock_unsafe' }
  const read = readJsonIfPresent(file)
  if (read.corrupt || !read.value || read.value.schema !== LOCK_SCHEMA ||
      typeof read.value.nonce !== 'string' || !Number.isFinite(read.value.acquired_at))
    return { ok: false, reason: 'raw_writer_lock_corrupt' }
  const age = now - read.value.acquired_at
  if (age <= staleMs) {
    return {
      ok: false, reason: 'raw_writer_lock_held',
      holder: read.value.writer_id ?? null,
      acquiredAt: read.value.acquired_at,
    }
  }
  if (!stealStale) return { ok: false, reason: 'raw_writer_lock_stale' }
  if (!confirmStopped) return { ok: false, reason: 'raw_writer_lock_stale_unconfirmed' }
  if (typeof operator !== 'string' || !operator) return { ok: false, reason: 'operator_required' }

  const observed = {
    dev: stat.dev,
    ino: stat.ino,
    nonce: read.value.nonce,
    acquired_at: read.value.acquired_at,
  }
  const recovery = recoverStaleLock(file, observed, { now, operator })
  if (!recovery.ok) return recovery
  const replacement = open()
  if (!replacement) return { ok: false, reason: 'raw_writer_lock_race', archived: recovery.archive }
  const handle = makeHandle(file, meta, replacement)
  handle.archived = recovery.archive
  handle.previous = recovery.previous
  return handle
}

/**
 * Directory-level stale recovery mutex plus identity compare. The old lock
 * identity must still be the one observed before renaming; otherwise a new
 * holder may have acquired the path and must not be moved aside.
 */
export function recoverStaleLock(file, observed, { now = Date.now(), operator } = {}) {
  if (typeof operator !== 'string' || !operator) return { ok: false, reason: 'operator_required' }
  if (!observed || !Number.isFinite(observed.dev) || !Number.isFinite(observed.ino) ||
      typeof observed.nonce !== 'string') return { ok: false, reason: 'raw_writer_lock_stale_identity_missing' }
  const dir = path.dirname(file)
  const mutex = path.join(dir, '.recovery.lock')
  let fd
  try {
    fd = fs.openSync(mutex, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600)
    fs.writeSync(fd, JSON.stringify({ operator, pid: process.pid, at: now }) + '\n')
    fs.fsyncSync(fd)
  } catch (err) {
    if (err?.code === 'EEXIST') return { ok: false, reason: 'raw_writer_lock_recovery_busy' }
    throw err
  }
  try {
    let stat
    try { stat = fs.lstatSync(file) } catch (err) {
      if (err?.code === 'ENOENT') return { ok: false, reason: 'raw_writer_lock_race' }
      throw err
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      return { ok: false, reason: 'raw_writer_lock_unsafe' }
    if (stat.dev !== observed.dev || stat.ino !== observed.ino)
      return { ok: false, reason: 'raw_writer_lock_changed' }
    const read = readJsonIfPresent(file)
    if (read.corrupt || !read.value || read.value.nonce !== observed.nonce ||
        read.value.acquired_at !== observed.acquired_at)
      return { ok: false, reason: 'raw_writer_lock_changed' }
    const archive = `${file}.stale-${now}-${randomBytes(4).toString('hex')}`
    fs.renameSync(file, archive)
    fsyncDir(dir)
    return { ok: true, archive, previous: read.value }
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.unlinkSync(mutex) } catch {}
    fsyncDir(dir)
  }
}

function makeHandle(file, meta, identity) {
  return {
    ok: true,
    file,
    meta,
    archived: null,
    previous: null,
    verify() {
      let stat
      try { stat = fs.lstatSync(file) } catch { return false }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return false
      if (stat.dev !== identity.dev || stat.ino !== identity.ino) return false
      const read = readJsonIfPresent(file)
      return !read.corrupt && read.value?.nonce === meta.nonce
    },
    release() {
      if (!this.verify()) return false
      fs.unlinkSync(file)
      fsyncDir(path.dirname(file))
      return true
    },
  }
}

export function withSessionLock(rawDir, sessionId, fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('fn must be a function')
  const handle = acquireSessionLock(rawDir, sessionId, options)
  if (!handle.ok) return { ok: false, reason: handle.reason, handle }
  try {
    return { ok: true, value: fn(handle) }
  } finally {
    handle.release()
  }
}

export function inspectSessionLock(rawDir, sessionId, { now = Date.now(), staleMs = 60_000 } = {}) {
  const file = sessionLockPath(rawDir, sessionId)
  const stat = statOrNull(file)
  if (!stat) return { present: false, file }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    return { present: true, corrupt: true, unsafe: true, file }
  const read = readJsonIfPresent(file)
  if (read.corrupt || !read.value) return { present: true, corrupt: true, file }
  const value = read.value
  return {
    present: true,
    corrupt: false,
    file,
    writer_id: value.writer_id ?? null,
    pid: value.pid ?? null,
    acquired_at: value.acquired_at ?? null,
    age_ms: Number.isFinite(value.acquired_at) ? now - value.acquired_at : null,
    stale: Number.isFinite(value.acquired_at) && now - value.acquired_at > staleMs,
  }
}

export const AUTO_RECOVERY_OPERATOR = 'atlas-auto-a2'

/** Raw lock metadata, safety-checked; used by the A2 stale-lock decision. */
export function readSessionLockMeta(rawDir, sessionId) {
  const file = sessionLockPath(rawDir, sessionId)
  const stat = statOrNull(file)
  if (!stat) return { present: false, file }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    return { present: true, corrupt: true, unsafe: true, file }
  const read = readJsonIfPresent(file)
  if (read.corrupt || !read.value) return { present: true, corrupt: true, file }
  return { present: true, corrupt: false, file, value: read.value }
}

/**
 * A2: acquire the per-session lock, stealing a stale one only when the
 * recorded holder is provably stopped on this host. A fresh lock is never
 * touched; a stale lock whose holder cannot be re-identified is refused.
 */
export function acquireSessionLockWithAutoRecovery(rawDir, sessionId, {
  writerId,
  pid = process.pid,
  now = Date.now(),
  staleMs = 60_000,
  nonce,
  processIdentity = null,
  processProbe = {},
  operator = AUTO_RECOVERY_OPERATOR,
} = {}) {
  const base = { writerId, pid, now, staleMs, nonce, processIdentity }
  const first = acquireSessionLock(rawDir, sessionId, base)
  if (first.ok) return first
  if (first.reason !== 'raw_writer_lock_stale') return first

  const meta = readSessionLockMeta(rawDir, sessionId)
  if (!meta.present) return { ok: false, reason: 'raw_writer_lock_race' }
  if (meta.corrupt || !meta.value) return { ok: false, reason: 'raw_writer_lock_corrupt' }
  const holder = meta.value
  const verdict = verifyProcessStopped({
    host_id: holder.host_id ?? null,
    boot_id: holder.boot_id ?? null,
    pid: holder.pid ?? null,
    pid_start_time: holder.pid_start_time ?? null,
  }, processProbe)
  if (!verdict.confirmed) {
    return {
      ok: false, reason: `raw_writer_lock_stale_${verdict.reason}`,
      holder: holder.writer_id ?? null, stale_verdict: verdict,
    }
  }

  const stolen = acquireSessionLock(rawDir, sessionId, {
    ...base, stealStale: true, confirmStopped: true, operator,
  })
  if (!stolen.ok) return stolen
  stolen.auto_recovery = {
    mode: 'auto_a2',
    stage: 'session_lock',
    operator,
    verdict,
    previous: stolen.previous,
    archived: stolen.archived,
  }
  return stolen
}
