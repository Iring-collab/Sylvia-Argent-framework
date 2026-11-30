/**
 * ATLAS B4 process identity for expired-lease recovery (A2).
 *
 * A lease is only evidence that a heartbeat stopped, not that the owner died.
 * Before an expired lease may be taken over automatically, the recorded owner
 * is re-identified on this host: host id + boot id + pid + kernel start time
 * (field 22 of /proc/<pid>/stat). The start time defeats PID reuse: a new
 * process that happens to get the same pid has a different start time.
 *
 * Everything here fails closed. Missing identity, a foreign host, an
 * unreadable /proc entry or a still-running owner all refuse recovery.
 */
import fs from 'node:fs'
import os from 'node:os'

export const PROCESS_IDENTITY_SCHEMA = 1
export const DEFAULT_PROC_ROOT = '/proc'
export const DEFAULT_BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id'

export function readBootId(file = DEFAULT_BOOT_ID_PATH) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim()
    return value || null
  } catch {
    return null
  }
}

/**
 * @returns {{status:'ok', startTime:string} |
 *   {status:'missing'} | {status:'unavailable', reason:string}}
 */
export function readProcessStartTime(pid, { procRoot = DEFAULT_PROC_ROOT } = {}) {
  if (!Number.isSafeInteger(pid) || pid < 1) return { status: 'unavailable', reason: 'invalid_pid' }
  let text
  try {
    text = fs.readFileSync(`${procRoot}/${pid}/stat`, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ESRCH') return { status: 'missing' }
    return { status: 'unavailable', reason: err?.code ?? 'stat_read_failed' }
  }
  // comm may contain spaces and parentheses; later fields start after the last ')'.
  const close = text.lastIndexOf(')')
  if (close < 0) return { status: 'unavailable', reason: 'stat_unparsable' }
  const fields = text.slice(close + 1).trim().split(/\s+/)
  const startTime = fields[19] // field 22 minus the 3 fields consumed before it
  if (!startTime || !/^\d+$/.test(startTime))
    return { status: 'unavailable', reason: 'stat_unparsable' }
  return { status: 'ok', startTime }
}

/** Snapshot written into the ownership record at claim time. */
export function captureProcessIdentity({
  pid = process.pid,
  hostId = os.hostname(),
  bootId = readBootId(),
  procRoot = DEFAULT_PROC_ROOT,
} = {}) {
  const start = readProcessStartTime(pid, { procRoot })
  return {
    schema: PROCESS_IDENTITY_SCHEMA,
    host_id: typeof hostId === 'string' && hostId ? hostId : null,
    boot_id: typeof bootId === 'string' && bootId ? bootId : null,
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    pid_start_time: start.status === 'ok' ? start.startTime : null,
  }
}

export function isCompleteProcessIdentity(identity) {
  return Boolean(identity) && typeof identity === 'object' &&
    typeof identity.host_id === 'string' && identity.host_id.length > 0 &&
    typeof identity.boot_id === 'string' && identity.boot_id.length > 0 &&
    Number.isSafeInteger(identity.pid) && identity.pid > 0 &&
    typeof identity.pid_start_time === 'string' && /^\d+$/.test(identity.pid_start_time)
}

/**
 * Decide whether the recorded owner process is provably stopped.
 * `probe` allows tests to inject host id, boot id and start-time reads.
 */
export function verifyProcessStopped(recorded, {
  hostId = os.hostname(),
  bootId = readBootId(),
  readStartTime = (pid) => readProcessStartTime(pid),
} = {}) {
  const identity = {
    host_id: recorded?.host_id ?? null,
    boot_id: recorded?.boot_id ?? null,
    pid: recorded?.pid ?? null,
    pid_start_time: recorded?.pid_start_time ?? null,
  }
  if (!recorded || typeof recorded !== 'object')
    return { confirmed: false, reason: 'owner_identity_missing' }
  if (!isCompleteProcessIdentity(identity))
    return { confirmed: false, reason: 'owner_identity_incomplete', identity }
  if (typeof hostId !== 'string' || !hostId)
    return { confirmed: false, reason: 'host_identity_unavailable', identity }
  if (identity.host_id !== hostId)
    return { confirmed: false, reason: 'owner_host_unverifiable', identity }
  if (typeof bootId !== 'string' || !bootId)
    return { confirmed: false, reason: 'boot_id_unavailable', identity }
  // Same host, different boot: the host restarted after the claim, so no
  // process from that boot can still be running.
  if (identity.boot_id !== bootId) {
    return {
      confirmed: true, reason: 'host_rebooted', identity,
      evidence: { recorded_boot_id: identity.boot_id, current_boot_id: bootId },
    }
  }
  let observed
  try {
    observed = readStartTime(identity.pid)
  } catch (err) {
    return { confirmed: false, reason: 'owner_process_unverifiable', identity, detail: err?.code ?? 'probe_failed' }
  }
  if (!observed || observed.status === 'unavailable')
    return { confirmed: false, reason: 'owner_process_unverifiable', identity, detail: observed?.reason ?? 'no_probe' }
  if (observed.status === 'missing')
    return { confirmed: true, reason: 'owner_process_absent', identity }
  if (String(observed.startTime) !== String(identity.pid_start_time)) {
    return {
      confirmed: true, reason: 'owner_pid_reused', identity,
      evidence: { recorded_start_time: identity.pid_start_time, observed_start_time: String(observed.startTime) },
    }
  }
  return { confirmed: false, reason: 'owner_process_alive', identity }
}
