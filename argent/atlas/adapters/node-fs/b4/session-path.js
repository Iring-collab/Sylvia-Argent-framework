/**
 * ATLAS B4 V2 session paths. One canonical contract only:
 * raw/sessions-sha256-v2/<full sha256(utf8 session_id)>.jsonl
 *
 * This is the ATLAS #151 namespace, not a second candidate namespace. Old
 * plugin and QQ harvest files remain readable but are never used for new
 * writes. A session id is hashed in full; there is no truncated prefix and no
 * readable path component, so `a/b` and `a?b` cannot be sanitized together.
 */
import path from 'node:path'
import {
  ISOLATED_SESSION_DIR,
  hashSessionId,
} from '../isolated-raw-store.js'

export { ISOLATED_SESSION_DIR, hashSessionId }

export class SessionPathError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`)
    this.name = 'SessionPathError'
    this.code = code
  }
}

export function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string')
    throw new SessionPathError('invalid_session_id', 'must be a string')
  if (sessionId.length === 0)
    throw new SessionPathError('invalid_session_id', 'must not be empty')
  if (sessionId.length > 1024)
    throw new SessionPathError('invalid_session_id', 'longer than 1024 code units')
  if (typeof sessionId.isWellFormed === 'function' && !sessionId.isWellFormed())
    throw new SessionPathError('invalid_session_id', 'contains a lone surrogate')
  if (sessionId === '.' || sessionId === '..')
    throw new SessionPathError('invalid_session_id', 'must not be a dot path')
  if (/[\u0000-\u001f\u007f]/.test(sessionId))
    throw new SessionPathError('invalid_session_id', 'contains control characters')
  return sessionId
}

export function canonicalSessionFileName(sessionId) {
  validateSessionId(sessionId)
  return hashSessionId(sessionId) + '.jsonl'
}

export function canonicalSessionPath(rawDir, sessionId) {
  return path.join(rawDir, ISOLATED_SESSION_DIR, canonicalSessionFileName(sessionId))
}

/** Frozen old plugin mapping. Read-only compatibility, never a write target. */
export function legacySessionFileName(sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || 'unknown'
  return `${safe}.jsonl`
}

/** Frozen old QQ harvest mapping. Read-only compatibility, never a write target. */
export function harvestLegacySessionFileName(sessionId) {
  const raw = String(sessionId)
  if (!raw || raw === '.' || raw === '..' || /[\/\\\u0000]/.test(raw)) return null
  return `qq-${raw}.jsonl`
}

export function classifyRawFileName(name) {
  if (typeof name !== 'string' || !name.endsWith('.jsonl')) return 'other'
  if (/^[a-f0-9]{64}\.jsonl$/.test(name)) return 'v2'
  if (name.startsWith('~')) return 'b4-prefix-legacy'
  if (name.startsWith('qq-')) return 'harvest-legacy'
  return 'plugin-legacy'
}

/**
 * All known on-disk locations for one session. The V2 entry is canonical;
 * the other two are read-only legacy sources.
 */
export function candidateSessionFiles(rawDir, sessionId) {
  validateSessionId(sessionId)
  const files = [{
    name: canonicalSessionFileName(sessionId),
    relative: path.join(ISOLATED_SESSION_DIR, canonicalSessionFileName(sessionId)),
    file: canonicalSessionPath(rawDir, sessionId),
    kind: 'v2',
    writable: true,
  }]
  const legacy = legacySessionFileName(sessionId)
  files.push({
    name: legacy,
    relative: legacy,
    file: path.join(rawDir, legacy),
    kind: 'plugin-legacy',
    writable: false,
  })
  const harvest = harvestLegacySessionFileName(sessionId)
  if (harvest) files.push({
    name: harvest,
    relative: harvest,
    file: path.join(rawDir, harvest),
    kind: 'harvest-legacy',
    writable: false,
  })
  return files
}

/** Resolve one path component or one V2 relative path without escaping. */
export function resolveInside(rawDir, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\u0000'))
    throw new SessionPathError('unsafe_filename', 'path must be a nonempty string')
  const base = path.resolve(rawDir)
  const target = path.resolve(base, relative)
  const rel = path.relative(base, target)
  if (rel.startsWith('..') || path.isAbsolute(rel))
    throw new SessionPathError('path_escape', 'resolved path is outside the raw directory')
  return target
}
