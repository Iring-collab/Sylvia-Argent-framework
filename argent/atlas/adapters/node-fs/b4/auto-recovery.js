/**
 * ATLAS B4 A2 expired-lease recovery: compose the per-session lock, the
 * canonical journal tail check and the ownership takeover.
 *
 * A2 is a conditional automatic recovery for hard crashes. It is opt-in: the
 * default writer path still refuses an expired lease until an operator
 * confirms the old owner stopped. With `autoRecoverExpiredLease` the writer
 * may take over only when every condition below holds; any doubt refuses.
 *
 *  1. the per-session lock is free, or its recorded holder is provably stopped;
 *  2. an ownership record exists and its lease really expired;
 *  3. the recorded owner process is provably stopped on this host
 *     (host id + boot id + pid + kernel start time; PID reuse detected);
 *  4. the canonical V2 journal ends with one complete, valid row;
 *  5. the recovery audit entry is durable before ownership moves;
 *  6. the fencing token is incremented and the displaced owner is recorded.
 *
 * The raw journal is only read, never rewritten.
 */
import fs from 'node:fs'
import { canonicalSessionPath, validateSessionId } from './session-path.js'
import {
  AUTO_RECOVERY_OPERATOR, acquireSessionLockWithAutoRecovery,
} from './session-lock.js'
import {
  autoRecoverOwnership, inspectOwnership,
} from './ownership.js'

const DEFAULT_TAIL_WINDOW = 64 * 1024
const MAX_TAIL_WINDOW = 8 * 1024 * 1024

function readWindow(fd, size, windowSize) {
  const start = size - windowSize
  const buf = Buffer.alloc(windowSize)
  let read = 0
  while (read < windowSize) {
    const n = fs.readSync(fd, buf, read, windowSize - read, start + read)
    if (n === 0) break
    read += n
  }
  return buf.subarray(0, read).toString('utf8')
}

/**
 * Verify that the canonical V2 journal does not end in a partial row. A crash
 * during append can leave a truncated final line; taking over then would make
 * the next append land behind unparsable bytes.
 */
export function verifyCanonicalTail(rawDir, sessionId, { maxTailBytes = MAX_TAIL_WINDOW } = {}) {
  validateSessionId(sessionId)
  const file = canonicalSessionPath(rawDir, sessionId)
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: true, present: false, empty: true, file, size: 0 }
    return { ok: false, reason: 'storage_tail_unreadable', detail: err?.code ?? 'lstat_failed', file }
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    return { ok: false, reason: 'storage_tail_unsafe', file }
  if (stat.size === 0) return { ok: true, present: true, empty: true, file, size: 0 }

  let fd
  let text = ''
  try {
    fd = fs.openSync(file, 'r')
    let windowSize = Math.min(stat.size, DEFAULT_TAIL_WINDOW)
    for (;;) {
      text = readWindow(fd, stat.size, windowSize)
      if (text.includes('\n') || windowSize >= stat.size || windowSize >= maxTailBytes) break
      windowSize = Math.min(stat.size, windowSize * 2, maxTailBytes)
    }
  } catch (err) {
    return { ok: false, reason: 'storage_tail_unreadable', detail: err?.code ?? 'read_failed', file }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }

  if (!text.endsWith('\n'))
    return { ok: false, reason: 'storage_tail_incomplete', detail: 'missing_final_newline', file, size: stat.size }
  const lines = text.split('\n').filter((line) => line.trim())
  if (!lines.length)
    return { ok: false, reason: 'storage_tail_incomplete', detail: 'no_complete_row', file, size: stat.size }
  let last
  try {
    last = JSON.parse(lines[lines.length - 1])
  } catch {
    return { ok: false, reason: 'storage_tail_incomplete', detail: 'unparsable_tail_row', file, size: stat.size }
  }
  if (!last || typeof last !== 'object' || Array.isArray(last) ||
      last.v !== 1 || last.session_id !== sessionId ||
      !Number.isSafeInteger(last.seq) || last.seq < 0 ||
      typeof last.raw_sha256 !== 'string' || !last.raw_sha256)
    return { ok: false, reason: 'storage_tail_incomplete', detail: 'invalid_tail_row', file, size: stat.size }
  return { ok: true, present: true, file, size: stat.size, last_seq: last.seq }
}

/**
 * Full A2 recovery for one session: lock -> tail -> ownership.
 * Returns `ok:false` with a stage and reason on any uncertainty.
 */
export function autoRecoverExpiredLease(rawDir, sessionId, writerId, {
  instanceNonce,
  leaseMs = 120_000,
  now = Date.now(),
  pid = process.pid,
  lockStaleMs = 60_000,
  processIdentity = null,
  processProbe = {},
  operator = AUTO_RECOVERY_OPERATOR,
} = {}) {
  validateSessionId(sessionId)
  const lock = acquireSessionLockWithAutoRecovery(rawDir, sessionId, {
    writerId, pid, now, staleMs: lockStaleMs, processIdentity, processProbe, operator,
  })
  if (!lock.ok) {
    return {
      ok: false, stage: 'session_lock', reason: lock.reason,
      stale_verdict: lock.stale_verdict ?? null,
    }
  }
  const lockRecovery = lock.auto_recovery ?? null
  try {
    const ownership = inspectOwnership(rawDir, sessionId, { now })
    if (!ownership.present)
      return { ok: false, stage: 'ownership', reason: 'not_owned', lock_recovery: lockRecovery }
    if (ownership.corrupt)
      return { ok: false, stage: 'ownership', reason: 'ownership_registry_corrupt', lock_recovery: lockRecovery }
    if (!ownership.expired) {
      return {
        ok: false, stage: 'ownership', reason: 'owner_lease_live',
        owner: ownership.owner, lock_recovery: lockRecovery,
      }
    }

    const tail = verifyCanonicalTail(rawDir, sessionId)
    if (!tail.ok) {
      return {
        ok: false, stage: 'storage_tail', reason: tail.reason,
        detail: tail.detail ?? null, lock_recovery: lockRecovery,
      }
    }

    const recovered = autoRecoverOwnership(rawDir, sessionId, writerId, {
      instanceNonce, leaseMs, now, pid, processIdentity, processProbe,
      storageTail: {
        verified: true, size: tail.size, last_seq: tail.last_seq ?? null,
      },
    })
    if (!recovered.ok)
      return { ...recovered, stage: 'ownership', lock_recovery: lockRecovery }
    return { ...recovered, stage: 'complete', lock_recovery: lockRecovery, storage_tail: tail }
  } finally {
    lock.release()
  }
}
