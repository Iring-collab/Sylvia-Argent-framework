/**
 * P1-51 Script Registry / execution ledger.
 *
 * Scripts are deliberately an explicit allow-list, not "run this shell string".
 * A registry entry names a fixed executable, fixed argument vector, allowed
 * scopes, a small JSON-Schema subset and a timeout.  Parameters never become
 * shell syntax and raw parameter values are not written to the ledger.
 */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = process.env.ARGENT_RELAY_ROOT || null
const DATA = ROOT ? path.join(ROOT, 'scripts') : null
const DEFAULT_REGISTRY = DATA ? path.join(DATA, 'script-registry.json') : null


const MAX_TIMEOUT_MS = 30_000
const MAX_CAPTURE = 256 * 1024
const MAX_RETURN = 12_000

function fail(code, detail, extra = {}) {
  return { ok: false, code, detail, ...extra }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

export function loadRegistry(registryPath = process.env.RELAY_SCRIPT_REGISTRY || DEFAULT_REGISTRY) {
  let file = registryPath
  if (!file || !path.isAbsolute(file)) return fail('script_registry_missing','explicit absolute local registry required')
  if (!fs.existsSync(file)) return fail('script_registry_missing', `registry not found: ${registryPath}`)
  let raw
  try { raw = readJson(file) } catch (e) { return fail('script_registry_invalid', String(e.message ?? e)) }
  if (!raw || typeof raw !== 'object' || !raw.scripts || typeof raw.scripts !== 'object') {
    return fail('script_registry_invalid', 'registry must contain a scripts object')
  }
  return { ok: true, file, scripts: raw.scripts }
}

function typeOk(type, value) {
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'integer') return Number.isInteger(value)
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'string') return typeof value === 'string'
  if (type === 'boolean') return typeof value === 'boolean'
  return true
}

function validateValue(schema, value, at, errors) {
  if (!schema || typeof schema !== 'object') return
  if (schema.type && !typeOk(schema.type, value)) {
    errors.push(`${at}: expected ${schema.type}`)
    return
  }
  if (schema.enum && !schema.enum.some((v) => v === value)) {
    errors.push(`${at}: not in enum`)
  }
  if (typeof value === 'string' && Number.isInteger(schema.maxLength) && value.length > schema.maxLength) {
    errors.push(`${at}: longer than ${schema.maxLength}`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) errors.push(`${at}: below minimum`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) errors.push(`${at}: above maximum`)
  }
  if (Array.isArray(value) && Number.isInteger(schema.maxItems) && value.length > schema.maxItems) {
    errors.push(`${at}: too many items`)
  }
  if (schema.type === 'object') {
    const props = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${at}.${key}: required`)
    }
    for (const [key, child] of Object.entries(value)) {
      if (!(key in props) && schema.additionalProperties === false) {
        errors.push(`${at}.${key}: additional property not allowed`)
        continue
      }
      if (props[key]) validateValue(props[key], child, `${at}.${key}`, errors)
    }
  }
}

export function validateParams(schema, params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) {
    return fail('invalid_script_params', 'parameters must be a JSON object')
  }
  const errors = []
  validateValue(schema ?? { type: 'object', additionalProperties: false }, params, 'params', errors)
  if (errors.length) return { ok: false, code: 'invalid_script_params', detail: errors.join('; '), errors }
  return { ok: true, params }
}

export function resolveScript(scripts, id, version) {
  const key = String(id ?? '')
  const entry = scripts && Object.hasOwn(scripts,key) ? scripts[key] : null
  if (!entry || typeof entry !== 'object') return fail('unknown_script', `no script ${id}`)
  if (String(entry.version ?? '') !== String(version ?? '')) {
    return fail('script_version_mismatch', `expected ${entry.version}, got ${version}`)
  }
  if (!Array.isArray(entry.args) || entry.args.some((a) => typeof a !== 'string')) {
    return fail('script_registry_invalid', `${id}: args must be a string array`)
  }
  if (!entry.command || typeof entry.command !== 'string') {
    return fail('script_registry_invalid', `${id}: command is required`)
  }
  return { ok: true, entry }
}

function appendLedger(file, record) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(record) + '\n')
    return true
  } catch {
    return false
  }
}

function sha(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Run one registered script.  The promise never rejects for a normal script
 * failure; it returns {ok, code, ...} so the consumer can fail/retry the relay
 * delivery with a stable error code.
 */
function stateFileName(messageId) {
  return String(messageId).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200) + '.json'
}

function readState(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

function writeState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    fs.renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function ledgerHasRun(file, runId) {
  if (!runId) return false
  try {
    const needle = `"run_id":${JSON.stringify(String(runId))}`
    return fs.readFileSync(file, 'utf8').split('\n').some((line) => line.includes(needle))
  } catch {
    return false
  }
}

function appendLedgerOnce(file, record) {
  if (record.run_id && ledgerHasRun(file, record.run_id)) return true
  return appendLedger(file, record)
}

/**
 * Run one registered script.  The promise never rejects for a normal script
 * failure; it returns {ok, code, ...} so the consumer can fail/retry the relay
 * delivery with a stable error code.
 *
 * If messageId is present, a durable state file is written before execution and
 * after completion.  A retry after reply/ACK failure therefore reuses the saved
 * result instead of running the script a second time.  A failed ledger write is
 * not treated as a reliable completion; the next attempt retries only the
 * ledger/state step.
 */
export async function runScript({
  id, version, params = {}, scope = 'headless', messageId = null,
  registryPath, ledgerPath,
  env = process.env, root = ROOT, stateDir,
} = {}) {
  if (!root || !path.isAbsolute(root)) return fail('script_root_required','explicit trusted root required')
  const registry = loadRegistry(registryPath)
  if (!registry.ok) return registry
  const found = resolveScript(registry.scripts, id, version)
  if (!found.ok) return found
  const { entry } = found

  const scopes = Array.isArray(entry.allowed_scopes) ? entry.allowed_scopes : ['headless']
  if (!scopes.includes(scope)) return fail('script_scope_denied', `${id} is not allowed in ${scope}`)

  const checked = validateParams(entry.params, params)
  if (!checked.ok) return checked

  const command = entry.command === '${NODE}' ? process.execPath : entry.command
  const args = entry.args.map((a) => (a === '${NODE}' ? process.execPath : a))
  if (entry.params_mode === 'json_arg') args.push(JSON.stringify(params))
  const cwd = path.resolve(root, entry.cwd ?? '.')
  if (!fs.existsSync(cwd)) return fail('script_cwd_missing', `cwd not found: ${cwd}`)
  const timeoutMs = Math.min(Number(entry.timeout_ms ?? 10_000) || 10_000, MAX_TIMEOUT_MS)
  const paramsHash = sha(JSON.stringify(params)).slice(0, 16)
  const resolvedLedger = ledgerPath ?? process.env.RELAY_SCRIPT_LEDGER ?? path.join(root, 'scripts', 'script-ledger.jsonl')
  const resolvedStateDir = stateDir ?? path.join(root, 'scripts', 'script-runs')
  const runId = messageId ? String(messageId) : null
  const stateFile = runId ? path.join(resolvedStateDir, stateFileName(runId)) : null

  // Atomic claim: create the state file with O_EXCL.  Two processes cannot both
  // observe "no state" and start the same script.  A stale `running` state is
  // kept for reconciliation; it is never silently re-executed.
  if (stateFile) {
    const running = {
      version: 1, run_id: runId, script: String(id), version: String(version), scope,
      params_sha256: paramsHash, status: 'running', started_at: new Date().toISOString(), timeout_ms: timeoutMs,
    }
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    } catch (e) {
      return fail('script_state_write_failed', `could not create state dir: ${e.code ?? e.message}`)
    }
    let claimed = false
    try {
      const fd = fs.openSync(stateFile, 'wx', 0o600)
      try { fs.writeFileSync(fd, JSON.stringify(running)) } finally { fs.closeSync(fd) }
      claimed = true
    } catch (e) {
      if (e.code !== 'EEXIST') return fail('script_state_write_failed', `could not claim state: ${e.code ?? e.message}`)
      const prior = readState(stateFile)
      if (!prior) {
        return fail('script_in_progress', 'state file exists but is not readable yet', { pending_reconciliation: true })
      }
      if (prior.script !== String(id) || prior.version !== String(version) || prior.params_sha256 !== paramsHash) {
        return fail('script_state_conflict', 'messageId was already used for a different script contract')
      }
      if (prior.status === 'running') {
        const age = Date.now() - Date.parse(prior.started_at ?? '')
        if (!Number.isFinite(age) || age > timeoutMs + 60_000) {
          return fail('script_run_stale', `script ${id} left a stale running state; reconcile before retrying`, {
            pending_reconciliation: true,
          })
        }
        return fail('script_in_progress', `script ${id} is already running for this message`, {
          pending_reconciliation: true,
        })
      }
      if (prior.status === 'done') {
        if (!prior.ledgered) {
          const ledgered = appendLedgerOnce(resolvedLedger, prior.ledger ?? {})
          if (!ledgered) return fail('script_ledger_failed', 'execution finished but its ledger record is not durable')
          prior.ledgered = true
          if (!writeState(stateFile, prior)) return fail('script_state_write_failed', 'ledger written but state update failed')
        }
        return {
          ok: true, code: 'ok', script: String(id), version: String(version),
          output: prior.output ?? '', stderr: prior.stderr ?? '',
          duration_ms: prior.duration_ms ?? 0, replayed: true, ledgered: true,
        }
      }
      if (prior.status === 'failed') {
        if (!prior.ledgered && prior.ledger) {
          const ledgered = appendLedgerOnce(resolvedLedger, prior.ledger)
          if (!ledgered) return fail('script_ledger_failed', 'cached failure has no durable ledger record')
          prior.ledgered = true
          writeState(stateFile, prior)
        }
        return {
          ok: false, code: prior.code ?? 'script_failed', detail: prior.detail ?? 'cached failure',
          output: prior.output ?? '', stderr: prior.stderr ?? '', replayed: true, ledgered: prior.ledgered === true,
        }
      }
      return fail('script_state_invalid', `unknown state status: ${prior.status}`, { pending_reconciliation: true })
    }
    if (!claimed) return fail('script_state_write_failed', 'state claim was not acquired')
  }

  const started = Date.now()
  const result = await new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const child = spawn(command, args, {
      cwd,
      shell: false,
      env: {
        ...env,
        ARGENT_SCRIPT_PARAMS: JSON.stringify(params),
        ARGENT_SCRIPT_ID: String(id),
        ARGENT_SCRIPT_VERSION: String(version),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const out = stdout.slice(0, MAX_CAPTURE)
      const err = stderr.slice(0, MAX_CAPTURE)
      const ok = !timedOut && code === 0
      const status = timedOut ? 'timeout' : (ok ? 'ok' : 'failed')
      const record = {
        at: new Date().toISOString(),
        run_id: runId,
        message_id: runId,
        script: String(id),
        version: String(version),
        scope,
        params_sha256: paramsHash,
        params_keys: Object.keys(params).sort(),
        status,
        exit_code: code,
        signal: signal ?? null,
        duration_ms: Date.now() - started,
        stdout_sha256: sha(out),
        stdout_bytes: Buffer.byteLength(stdout),
        stderr_sha256: sha(err),
        stderr_bytes: Buffer.byteLength(err),
      }
      const state = {
        version: 1, run_id: runId, script: String(id), version: String(version), scope,
        params_sha256: paramsHash, status: ok ? 'done' : 'failed',
        code: timedOut ? 'script_timeout' : ok ? 'ok' : 'script_failed',
        detail: timedOut ? `${id} exceeded ${timeoutMs}ms` : ok ? null : `${id} exited ${code ?? signal}`,
        started_at: new Date(started).toISOString(), finished_at: new Date().toISOString(),
        output: out.trim().slice(0, MAX_RETURN), stderr: err.trim().slice(0, MAX_RETURN),
        duration_ms: record.duration_ms, exit_code: code, signal: signal ?? null,
        ledger: record, ledgered: false,
      }
      if (stateFile && !writeState(stateFile, state)) {
        return resolve(fail('script_state_write_failed', 'execution finished but state could not be persisted', {
          output: state.output, stderr: state.stderr, ledger: record, ledgered: false,
        }))
      }
      const ledgered = appendLedgerOnce(resolvedLedger, record)
      if (!ledgered) {
        return resolve(fail('script_ledger_failed', 'execution record could not be written to the ledger', {
          output: state.output, stderr: state.stderr, ledger: record, ledgered: false,
        }))
      }
      if (stateFile) {
        state.ledgered = true
        if (!writeState(stateFile, state)) {
          return resolve(fail('script_state_write_failed', 'ledger written but completion state could not be updated', {
            output: state.output, stderr: state.stderr, ledger: record, ledgered: true,
          }))
        }
      }
      if (timedOut) return resolve(fail('script_timeout', `${id} exceeded ${timeoutMs}ms`, { ledger: record, ledgered: true }))
      if (!ok) return resolve(fail('script_failed', `${id} exited ${code ?? signal}`, {
        output: state.output, stderr: state.stderr, ledger: record, ledgered: true,
      }))
      resolve({
        ok: true, code: 'ok', script: String(id), version: String(version),
        output: state.output, stderr: state.stderr,
        duration_ms: record.duration_ms, ledger: record, ledgered: true,
      })
    }
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGKILL') } catch {}
    }, timeoutMs)
    child.stdout.on('data', (d) => { if (stdout.length < MAX_CAPTURE) stdout += d })
    child.stderr.on('data', (d) => { if (stderr.length < MAX_CAPTURE) stderr += d })
    child.on('close', finish)
    child.on('error', (e) => {
      stderr += String(e.message ?? e)
      finish(null, null)
    })
  })
  return result
}
