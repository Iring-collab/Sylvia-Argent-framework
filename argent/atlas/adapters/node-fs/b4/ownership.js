/**
 * ATLAS B4 single-writer ownership with instance identity and a monotonic
 * fencing token.
 *
 * `writer_id` is a role label, not a process identity: two QQ/headless workers
 * may legitimately reuse it. Every writer instance therefore has a random
 * `instance_nonce`. A live lease may only be renewed by the same owner AND the
 * same instance; an expired lease is never renewed automatically, even by the
 * same label. Recovery is explicit, requires operator confirmation, increments
 * the fencing token and records the displaced owner/instance. Release requires
 * both the token and the instance nonce, so an old process cannot release a
 * successor's ownership.
 *
 * A2 addition: `autoRecoverOwnership` may take over an expired lease without a
 * human, but only when the recorded owner process is provably stopped on this
 * host (see `process-identity.js`), the canonical journal tail is complete and
 * the caller already holds the per-session lock. Every auto takeover appends a
 * durable entry to `.atlas/ownership-v1/recovery-audit.jsonl`. Anything
 * uncertain fails closed with a `auto_recovery_refused_*` reason.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { ensureRealDir, fsyncDir, readJsonIfPresent, writeJsonAtomic } from './fs-safety.js'
import { validateSessionId } from './session-path.js'
import { acquireSessionLock } from './session-lock.js'
import { captureProcessIdentity, verifyProcessStopped } from './process-identity.js'

export const OWNERSHIP_SCHEMA = 3
export const OWNERSHIP_DIR = path.join('.atlas', 'ownership-v1')
export const AUTO_RECOVERY_MODE = 'auto_a2'
const WRITER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
const INSTANCE_NONCE = /^[a-f0-9]{16,64}$/

export function validateWriterId(writerId) {
  if (typeof writerId !== 'string' || !WRITER_ID.test(writerId))
    throw new Error('invalid_writer_id: expected [a-z0-9][a-z0-9._-]{0,63}')
  return writerId
}

export function validateInstanceNonce(instanceNonce) {
  if (typeof instanceNonce !== 'string' || !INSTANCE_NONCE.test(instanceNonce))
    throw new Error('invalid_instance_nonce: expected 16-64 lowercase hex chars')
  return instanceNonce
}

export function newInstanceNonce() {
  return randomBytes(16).toString('hex')
}

export function ownershipDirectory(rawDir) {
  ensureRealDir(rawDir)
  const base = ensureRealDir(path.join(rawDir, '.atlas'))
  return ensureRealDir(path.join(base, 'ownership-v1'))
}

export function ownershipPath(rawDir, sessionId) {
  validateSessionId(sessionId)
  return path.join(
    rawDir,
    '.atlas',
    'ownership-v1',
    createHash('sha256').update(sessionId, 'utf8').digest('hex') + '.json',
  )
}

export function ownershipFile(rawDir, sessionId) {
  return ownershipPath(rawDir, sessionId)
}

export function readOwnership(rawDir, sessionId) {
  const file = ownershipFile(rawDir, sessionId)
  const read = readJsonIfPresent(file)
  return { ...read, file }
}

function validValue(value, sessionId) {
  return value && value.schema === OWNERSHIP_SCHEMA &&
    value.session_id === sessionId &&
    typeof value.owner === 'string' &&
    typeof value.instance_nonce === 'string' && INSTANCE_NONCE.test(value.instance_nonce) &&
    Number.isSafeInteger(value.fencing_token) && value.fencing_token >= 1 &&
    Number.isFinite(value.heartbeat_at) &&
    Number.isFinite(value.lease_ms) && value.lease_ms > 0
}

function sameInstance(value, writerId, instanceNonce) {
  return value.owner === writerId && value.instance_nonce === instanceNonce
}

function live(value, now) {
  return value.heartbeat_at + value.lease_ms > now
}

/**
 * Claim or renew ownership. `instanceNonce` is mandatory: a caller cannot
 * inherit a lease just by reusing a writer id.
 */
export function claimOwnership(rawDir, sessionId, writerId, {
  instanceNonce,
  leaseMs = 120_000,
  now = Date.now(),
  pid = process.pid,
  takeoverExpired = false,
  confirmOwnerStopped = false,
  operator = null,
  processIdentity = null,
} = {}) {
  validateSessionId(sessionId)
  validateWriterId(writerId)
  validateInstanceNonce(instanceNonce)
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 7 * 86_400_000)
    throw new Error('invalid_lease_ms')
  if (!Number.isFinite(now)) throw new Error('invalid_now')

  const identity = processIdentity ?? captureProcessIdentity({ pid })
  ownershipDirectory(rawDir)
  const file = ownershipFile(rawDir, sessionId)
  const read = readJsonIfPresent(file)
  if (read.corrupt) return { ok: false, reason: 'ownership_registry_corrupt' }

  if (!read.present) {
    const value = buildValue({
      sessionId, writerId, instanceNonce, leaseMs, now, pid, fencingToken: 1, identity,
    })
    writeJsonAtomic(file, value)
    return {
      ok: true, state: 'claimed', owner: writerId, instance_nonce: instanceNonce,
      fencing_token: 1, heartbeatAt: now, leaseMs,
    }
  }

  const current = read.value
  if (!validValue(current, sessionId))
    return { ok: false, reason: 'ownership_registry_corrupt' }

  if (sameInstance(current, writerId, instanceNonce)) {
    if (!live(current, now))
      return {
        ok: false, reason: 'owner_lease_expired', owner: current.owner,
        instance_nonce: current.instance_nonce,
        fencing_token: current.fencing_token,
        heartbeatAt: current.heartbeat_at, leaseMs: current.lease_ms,
      }
    const value = {
      ...current,
      pid,
      heartbeat_at: now,
      lease_ms: leaseMs,
    }
    writeJsonAtomic(file, value)
    return {
      ok: true, state: 'renewed', owner: writerId, instance_nonce: instanceNonce,
      fencing_token: current.fencing_token, heartbeatAt: now, leaseMs,
    }
  }

  // A different instance under the same role label is as foreign as a
  // different owner. Do not let a restarted process inherit the old token.
  const isLive = live(current, now)
  if (isLive) {
    return {
      ok: false,
      reason: current.owner === writerId ? 'owned_by_other_instance' : 'owned_by_other',
      owner: current.owner,
      instance_nonce: current.instance_nonce,
      fencing_token: current.fencing_token,
      heartbeatAt: current.heartbeat_at, leaseMs: current.lease_ms,
    }
  }
  if (!takeoverExpired) {
    return {
      ok: false, reason: 'owner_lease_expired', owner: current.owner,
      instance_nonce: current.instance_nonce,
      fencing_token: current.fencing_token,
      heartbeatAt: current.heartbeat_at, leaseMs: current.lease_ms,
    }
  }
  if (!confirmOwnerStopped) return { ok: false, reason: 'owner_stop_unconfirmed' }
  if (typeof operator !== 'string' || !operator)
    return { ok: false, reason: 'operator_required' }

  const nextToken = current.fencing_token + 1
  const value = buildValue({
    sessionId, writerId, instanceNonce, leaseMs, now, pid, fencingToken: nextToken, identity,
    previousOwner: current.owner,
    previousInstanceNonce: current.instance_nonce,
    previousHeartbeat: current.heartbeat_at,
    takenOverAt: now,
    recoveredBy: operator,
  })
  writeJsonAtomic(file, value)
  return {
    ok: true, state: 'taken_over', owner: writerId, instance_nonce: instanceNonce,
    fencing_token: nextToken, previousOwner: current.owner,
    previousInstanceNonce: current.instance_nonce,
    heartbeatAt: now, leaseMs,
  }
}

/** Explicit, audited recovery. Never call this merely because a TTL passed. */
export function recoverOwnership(rawDir, sessionId, writerId, {
  instanceNonce,
  operator,
  confirmOwnerStopped,
  leaseMs = 120_000,
  now = Date.now(),
  pid = process.pid,
  processIdentity = null,
} = {}) {
  if (!operator) return { ok: false, reason: 'operator_required' }
  return claimOwnership(rawDir, sessionId, writerId, {
    instanceNonce, leaseMs, now, pid, processIdentity,
    takeoverExpired: true, confirmOwnerStopped, operator,
  })
}

/** Read-only check used immediately before a durable append. */
export function verifyOwnership(rawDir, sessionId, writerId, {
  fencingToken, instanceNonce, now = Date.now(),
} = {}) {
  if (!Number.isSafeInteger(fencingToken) || fencingToken < 1)
    return { ok: false, reason: 'fencing_token_required' }
  if (typeof instanceNonce !== 'string' || !INSTANCE_NONCE.test(instanceNonce))
    return { ok: false, reason: 'instance_nonce_required' }
  const read = readOwnership(rawDir, sessionId)
  if (!read.present) return { ok: false, reason: 'not_owned' }
  if (read.corrupt) return { ok: false, reason: 'ownership_registry_corrupt' }
  const value = read.value
  if (!validValue(value, String(sessionId))) return { ok: false, reason: 'ownership_registry_corrupt' }
  if (value.owner !== writerId) return { ok: false, reason: 'owned_by_other', owner: value.owner }
  if (value.instance_nonce !== instanceNonce) return { ok: false, reason: 'instance_nonce_mismatch' }
  if (value.fencing_token !== fencingToken) return { ok: false, reason: 'fencing_token_mismatch' }
  if (!live(value, now)) return { ok: false, reason: 'owner_lease_expired' }
  return {
    ok: true, owner: value.owner, instance_nonce: value.instance_nonce,
    fencing_token: value.fencing_token, heartbeatAt: value.heartbeat_at,
  }
}

export function heartbeatOwnership(rawDir, sessionId, writerId, {
  fencingToken,
  instanceNonce,
  now = Date.now(),
  pid = process.pid,
  leaseMs,
} = {}) {
  if (!Number.isSafeInteger(fencingToken) || fencingToken < 1)
    return { ok: false, reason: 'fencing_token_required' }
  const read = readOwnership(rawDir, sessionId)
  if (!read.present) return { ok: false, reason: 'not_owned' }
  if (read.corrupt) return { ok: false, reason: 'ownership_registry_corrupt' }
  const value = read.value
  if (!validValue(value, String(sessionId)))
    return { ok: false, reason: 'ownership_registry_corrupt' }
  if (value.owner !== writerId) return { ok: false, reason: 'owned_by_other', owner: value.owner }
  if (value.instance_nonce !== instanceNonce) return { ok: false, reason: 'instance_nonce_mismatch' }
  if (fencingToken !== value.fencing_token) return { ok: false, reason: 'fencing_token_mismatch' }
  if (!live(value, now)) return { ok: false, reason: 'owner_lease_expired' }
  const next = {
    ...value,
    pid,
    heartbeat_at: now,
    lease_ms: Number.isSafeInteger(leaseMs) && leaseMs > 0 ? leaseMs : value.lease_ms,
  }
  writeJsonAtomic(read.file, next)
  return {
    ok: true, owner: writerId, instance_nonce: instanceNonce,
    fencing_token: next.fencing_token, heartbeatAt: now,
  }
}

export function releaseOwnership(rawDir, sessionId, writerId, {
  fencingToken, instanceNonce, now = Date.now(), pid = process.pid,
} = {}) {
  if (!Number.isSafeInteger(fencingToken) || fencingToken < 1)
    return { released: false, reason: 'fencing_token_required' }
  if (typeof instanceNonce !== 'string' || !INSTANCE_NONCE.test(instanceNonce))
    return { released: false, reason: 'instance_nonce_required' }
  // Do not unlink on a stale read: acquire the same cooperative per-session
  // lock as the writer before checking owner / instance / fencing token.
  const lock = acquireSessionLock(rawDir, sessionId, { writerId, pid, now })
  if (!lock.ok) return { released: false, reason: lock.reason }
  try {
    const read = readOwnership(rawDir, sessionId)
    if (!read.present) return { released: false, reason: 'not_owned' }
    if (read.corrupt) return { released: false, reason: 'ownership_registry_corrupt' }
    const value = read.value
    if (!validValue(value, String(sessionId)))
      return { released: false, reason: 'ownership_registry_corrupt' }
    if (value.owner !== writerId) return { released: false, reason: 'owned_by_other' }
    if (value.instance_nonce !== instanceNonce)
      return { released: false, reason: 'instance_nonce_mismatch' }
    if (fencingToken !== value.fencing_token)
      return { released: false, reason: 'fencing_token_mismatch' }
    if (!lock.verify()) return { released: false, reason: 'raw_writer_lock_lost' }
    fs.unlinkSync(read.file)
    fsyncDir(path.dirname(read.file))
    return { released: true, releasedAt: now, fencing_token: value.fencing_token }
  } finally {
    lock.release()
  }
}

export function inspectOwnership(rawDir, sessionId, { now = Date.now() } = {}) {
  const read = readOwnership(rawDir, sessionId)
  if (!read.present) return { present: false, live: false, owner: null, fencing_token: null }
  if (read.corrupt) return { present: true, corrupt: true, live: false, owner: null, fencing_token: null }
  const value = read.value ?? {}
  const heartbeatAt = Number.isFinite(value.heartbeat_at) ? value.heartbeat_at : 0
  const leaseMs = Number.isFinite(value.lease_ms) ? value.lease_ms : 0
  return {
    present: true,
    corrupt: false,
    owner: typeof value.owner === 'string' ? value.owner : null,
    instance_nonce: typeof value.instance_nonce === 'string' ? value.instance_nonce : null,
    fencing_token: Number.isSafeInteger(value.fencing_token) ? value.fencing_token : null,
    heartbeatAt,
    leaseMs,
    live: heartbeatAt + leaseMs > now,
    expired: heartbeatAt + leaseMs <= now,
    previous_owner: value.previous_owner ?? null,
  }
}

function buildValue({
  sessionId, writerId, instanceNonce, leaseMs, now, pid, fencingToken, identity,
  previousOwner, previousInstanceNonce, previousHeartbeat, takenOverAt, recoveredBy,
}) {
  const value = {
    schema: OWNERSHIP_SCHEMA,
    session_id: sessionId,
    owner: writerId,
    instance_nonce: instanceNonce,
    pid,
    host: process.env.HOSTNAME ?? null,
    host_id: identity?.host_id ?? null,
    boot_id: identity?.boot_id ?? null,
    pid_start_time: identity?.pid_start_time ?? null,
    fencing_token: fencingToken,
    acquired_at: now,
    heartbeat_at: now,
    lease_ms: leaseMs,
  }
  if (previousOwner) value.previous_owner = previousOwner
  if (previousInstanceNonce) value.previous_instance_nonce = previousInstanceNonce
  if (Number.isFinite(previousHeartbeat)) value.previous_heartbeat_at = previousHeartbeat
  if (takenOverAt) value.taken_over_at = takenOverAt
  if (recoveredBy) value.recovered_by = recoveredBy
  return value
}

export function recoveryAuditPath(rawDir) {
  return path.join(rawDir, '.atlas', 'ownership-v1', 'recovery-audit.jsonl')
}

/** Append-only, fsynced recovery audit. Never rewrites or truncates. */
export function appendRecoveryAudit(rawDir, entry) {
  const file = recoveryAuditPath(rawDir)
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
    fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0)
  let fd
  try {
    fd = fs.openSync(file, flags, 0o600)
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe_recovery_audit')
    fs.writeSync(fd, JSON.stringify(entry) + '\n')
    fs.fsyncSync(fd)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  fsyncDir(path.dirname(file))
  return file
}

export function readRecoveryAudit(rawDir) {
  const file = recoveryAuditPath(rawDir)
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (err) {
    if (err?.code === 'ENOENT') return { present: false, file, entries: [] }
    throw err
  }
  const entries = text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
  return { present: true, file, entries }
}

/**
 * A2: conditional automatic takeover of an expired lease.
 *
 * Preconditions (all required, all fail closed):
 *  - the caller already holds the per-session lock;
 *  - an ownership record exists, is valid and its lease really expired;
 *  - the recorded owner is not this instance;
 *  - the recorded owner process is provably stopped on this host
 *    (host id + boot id + pid + kernel start time, PID reuse detected);
 *  - the recovery audit entry is durable.
 * The fencing token is incremented and the displaced owner/instance kept.
 */
export function autoRecoverOwnership(rawDir, sessionId, writerId, {
  instanceNonce,
  leaseMs = 120_000,
  now = Date.now(),
  pid = process.pid,
  processProbe = {},
  processIdentity = null,
  storageTail = null,
} = {}) {
  validateSessionId(sessionId)
  validateWriterId(writerId)
  validateInstanceNonce(instanceNonce)
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 7 * 86_400_000)
    throw new Error('invalid_lease_ms')
  if (!Number.isFinite(now)) throw new Error('invalid_now')

  const identity = processIdentity ?? captureProcessIdentity({ pid })
  ownershipDirectory(rawDir)
  const file = ownershipFile(rawDir, sessionId)
  const read = readJsonIfPresent(file)
  if (read.corrupt) return { ok: false, reason: 'ownership_registry_corrupt' }
  if (!read.present) return { ok: false, reason: 'not_owned' }
  const current = read.value
  if (!validValue(current, sessionId)) return { ok: false, reason: 'ownership_registry_corrupt' }

  if (live(current, now)) {
    return {
      ok: false, reason: 'owner_lease_live', owner: current.owner,
      instance_nonce: current.instance_nonce, fencing_token: current.fencing_token,
      heartbeatAt: current.heartbeat_at, leaseMs: current.lease_ms,
    }
  }
  if (sameInstance(current, writerId, instanceNonce)) {
    // Our own instance cannot silently renew an expired lease either.
    return { ok: false, reason: 'owner_lease_expired', same_instance: true }
  }

  const verdict = verifyProcessStopped(current, processProbe)
  if (!verdict.confirmed)
    return { ok: false, reason: `auto_recovery_refused_${verdict.reason}`, verdict }

  const nextToken = current.fencing_token + 1
  const audit = {
    schema: 1,
    mode: AUTO_RECOVERY_MODE,
    decision: 'granted',
    at: now,
    session_hash: createHash('sha256').update(sessionId, 'utf8').digest('hex'),
    writer_id: writerId,
    instance_nonce: instanceNonce,
    previous: {
      owner: current.owner,
      instance_nonce: current.instance_nonce,
      pid: current.pid ?? null,
      host_id: current.host_id ?? null,
      boot_id: current.boot_id ?? null,
      pid_start_time: current.pid_start_time ?? null,
      fencing_token: current.fencing_token,
      heartbeat_at: current.heartbeat_at,
      lease_ms: current.lease_ms,
    },
    next: { fencing_token: nextToken, pid, host_id: identity?.host_id ?? null, boot_id: identity?.boot_id ?? null },
    evidence: verdict,
    storage_tail: storageTail,
  }
  try {
    appendRecoveryAudit(rawDir, audit)
  } catch (err) {
    return { ok: false, reason: 'recovery_audit_unwritable', detail: err?.code ?? 'audit_failed' }
  }

  // Re-read while still holding the lock: a changed record means someone else
  // moved and this recovery must not overwrite it.
  const recheck = readJsonIfPresent(file)
  if (recheck.corrupt || !recheck.present || !validValue(recheck.value, sessionId))
    return { ok: false, reason: 'ownership_changed' }
  const observed = recheck.value
  if (observed.instance_nonce !== current.instance_nonce ||
      observed.fencing_token !== current.fencing_token ||
      observed.heartbeat_at !== current.heartbeat_at)
    return { ok: false, reason: 'ownership_changed' }

  const value = buildValue({
    sessionId, writerId, instanceNonce, leaseMs, now, pid, fencingToken: nextToken, identity,
    previousOwner: current.owner,
    previousInstanceNonce: current.instance_nonce,
    previousHeartbeat: current.heartbeat_at,
    takenOverAt: now,
    recoveredBy: AUTO_RECOVERY_MODE,
  })
  value.previous_fencing_token = current.fencing_token
  value.recovery_mode = AUTO_RECOVERY_MODE
  value.recovery_evidence = {
    reason: verdict.reason,
    previous_pid: current.pid ?? null,
    previous_host_id: current.host_id ?? null,
    previous_boot_id: current.boot_id ?? null,
    previous_pid_start_time: current.pid_start_time ?? null,
    storage_tail: storageTail,
  }
  try {
    writeJsonAtomic(file, value)
  } catch (err) {
    try {
      appendRecoveryAudit(rawDir, {
        ...audit, decision: 'aborted', abort_reason: 'ownership_write_failed',
        detail: err?.code ?? 'write_failed',
      })
    } catch {}
    return { ok: false, reason: 'ownership_write_failed', detail: err?.code ?? 'write_failed' }
  }

  return {
    ok: true,
    state: 'auto_taken_over',
    mode: AUTO_RECOVERY_MODE,
    owner: writerId,
    instance_nonce: instanceNonce,
    fencing_token: nextToken,
    previousOwner: current.owner,
    previousInstanceNonce: current.instance_nonce,
    previousFencingToken: current.fencing_token,
    heartbeatAt: now,
    leaseMs,
    verdict,
    audit_file: recoveryAuditPath(rawDir),
  }
}
