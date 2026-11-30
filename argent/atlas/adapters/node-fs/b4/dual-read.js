/**
 * ATLAS B4 V2 read-side compatibility.
 *
 * Reads the canonical V2 namespace and both frozen legacy namespaces, grouping
 * rows by the record's session_id and seq — never by filename. It never writes,
 * renames or deletes a source. A disagreement preserves every row; the
 * `records` array is a display projection only and has no authority for
 * deduplication, retrieval, migration or memory provenance.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  ISOLATED_SESSION_DIR,
  candidateSessionFiles,
  classifyRawFileName,
  validateSessionId,
  hashSessionId,
} from './session-path.js'

const KIND_RANK = Object.freeze({
  v2: 0,
  'plugin-legacy': 1,
  'harvest-legacy': 2,
  'b4-prefix-legacy': 3,
  other: 4,
})

const IDENTITY_FIELDS = [
  'role', 'origin', 'time', 'text', 'raw_sha256',
  'channel', 'provider', 'model_id', 'model',
]

function stable(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`
}

function rowHash(row) {
  return createHash('sha256').update(stable(row), 'utf8').digest('hex')
}

function sameRow(a, b) {
  for (const field of IDENTITY_FIELDS)
    if (stable(a[field]) !== stable(b[field])) return false
  return stable(a.model_evidence) === stable(b.model_evidence)
}

function differingFields(a, b) {
  const fields = new Set([...Object.keys(a), ...Object.keys(b)])
  fields.delete('captured_at')
  return [...fields].filter((field) => stable(a[field]) !== stable(b[field])).sort()
}

function validBaseRow(row) {
  return row && typeof row === 'object' && !Array.isArray(row) &&
    typeof row.session_id === 'string' && row.session_id.length > 0 &&
    Number.isSafeInteger(row.seq) && row.seq >= 0 &&
    typeof row.role === 'string' && typeof row.origin === 'string' &&
    typeof row.text === 'string'
}

function validV2Row(row) {
  return validBaseRow(row) && row.v === 1 &&
    Number.isFinite(row.time) &&
    typeof row.raw_sha256 === 'string' && row.raw_sha256.length > 0
}

/**
 * Parse one JSONL file. Legacy files tolerate old crash tails and malformed
 * lines; V2 files fail closed because a valid-looking row without complete
 * evidence must not enter the canonical stream.
 */
export function parseRawFile(file, { strictV2 = false, expectedSessionId = null } = {}) {
  const data = fs.readFileSync(file, 'utf8')
  const name = path.basename(file)
  const missingFinalNewline = data.length > 0 && !data.endsWith('\n')
  if (strictV2 && missingFinalNewline)
    throw new Error('raw_writer_incomplete_tail: V2 journal requires recovery')

  const parts = data.split('\n')
  let tail = ''
  if (parts.length && parts[parts.length - 1] !== '') tail = parts.pop()
  const rows = []
  let invalidLines = 0
  let truncatedTail = false

  for (const [position, line] of parts.entries()) {
    if (!line.trim()) {
      if (strictV2 && line !== '')
        throw new Error('raw_writer_corrupt_journal: whitespace-only V2 row')
      continue
    }
    let parsed
    try { parsed = JSON.parse(line) } catch {
      if (strictV2) throw new Error('raw_writer_corrupt_journal: invalid V2 JSONL row')
      invalidLines++
      continue
    }
    if (strictV2) {
      if (!validV2Row(parsed))
        throw new Error('raw_writer_corrupt_journal: invalid V2 row identity/evidence')
      if (expectedSessionId !== null && parsed.session_id !== expectedSessionId)
        throw new Error('v2 journal filename/source mismatch')
      if (expectedSessionId !== null && name !== hashSessionId(expectedSessionId) + '.jsonl')
        throw new Error('v2 journal filename/source mismatch')
    } else if (!validBaseRow(parsed)) {
      invalidLines++
      continue
    }
    rows.push(parsed)
  }

  if (tail.trim()) {
    let parsed
    try { parsed = JSON.parse(tail) } catch {
      if (strictV2) throw new Error('raw_writer_incomplete_tail: V2 journal requires recovery')
      truncatedTail = true
    }
    if (parsed !== undefined) {
      if (strictV2) {
        if (!validV2Row(parsed))
          throw new Error('raw_writer_corrupt_journal: invalid V2 tail row')
        if (expectedSessionId !== null && parsed.session_id !== expectedSessionId)
          throw new Error('v2 journal filename/source mismatch')
      } else if (!validBaseRow(parsed)) {
        invalidLines++
        truncatedTail = true
      } else {
        rows.push(parsed)
      }
    }
  }

  return { file, name, rows, invalidLines, truncatedTail, missingFinalNewline }
}

function mergeEntries(entries) {
  const bySeq = new Map()
  for (const entry of entries) {
    const list = bySeq.get(entry.row.seq)
    if (list) list.push(entry)
    else bySeq.set(entry.row.seq, [entry])
  }

  let duplicateIdentical = 0
  const conflicts = []
  const alternates = []
  const records = []
  let maxSeq = -1

  for (const [seq, group] of [...bySeq.entries()].sort((a, b) => a[0] - b[0])) {
    maxSeq = Math.max(maxSeq, seq)
    group.sort((a, b) => (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9) ||
      a.name.localeCompare(b.name))
    const unique = []
    for (const entry of group) {
      if (!unique.some((other) => sameRow(other.row, entry.row))) unique.push(entry)
    }
    const display = unique[0]
    records.push(display.row)
    if (unique.length === 1) {
      if (group.length > 1) duplicateIdentical += group.length - 1
      continue
    }
    conflicts.push({
      seq,
      fields: (() => {
        const fields = new Set()
        for (const other of unique.slice(1))
          for (const field of differingFields(unique[0].row, other.row)) fields.add(field)
        return [...fields].sort()
      })(),
      sources: unique.map((entry) => ({
        file: entry.name,
        kind: entry.kind,
        row_hash: rowHash(entry.row),
      })),
    })
    alternates.push({
      seq,
      display: {
        file: display.name,
        kind: display.kind,
        row_hash: rowHash(display.row),
      },
      sources: unique.map((entry) => ({
        file: entry.name,
        kind: entry.kind,
        row_hash: rowHash(entry.row),
        row: entry.row,
      })),
    })
  }

  return { records, duplicateIdentical, conflicts, alternates, maxSeq }
}

function lstatIfPresent(file) {
  try { return fs.lstatSync(file) } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

function readOneFile(entry, sessionId) {
  const stat = lstatIfPresent(entry.file)
  if (!stat) return { entry, rows: [], issues: [] }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) {
    if (entry.kind === 'v2') throw new Error('raw_writer_unsafe_journal: linked V2 source')
    return { entry, rows: [], issues: [{ file: entry.relative, issue: 'unsafe_file' }] }
  }
  const parsed = parseRawFile(entry.file, {
    strictV2: entry.kind === 'v2',
    expectedSessionId: entry.kind === 'v2' ? sessionId : null,
  })
  const issues = []
  if (parsed.invalidLines) issues.push({ file: entry.relative, issue: 'invalid_lines', count: parsed.invalidLines })
  if (parsed.truncatedTail) issues.push({ file: entry.relative, issue: 'truncated_tail' })
  if (parsed.missingFinalNewline) issues.push({ file: entry.relative, issue: 'missing_final_newline' })
  const rows = parsed.rows.filter((row) => row.session_id === sessionId)
  return { entry, rows, issues }
}

export function readSessionRecords(rawDir, sessionId, { strictConflicts = false } = {}) {
  validateSessionId(sessionId)
  const entries = []
  const files = []
  const issues = []
  for (const candidate of candidateSessionFiles(rawDir, sessionId)) {
    const read = readOneFile(candidate, sessionId)
    if (read.rows.length || lstatIfPresent(candidate.file)) files.push(candidate.relative)
    issues.push(...read.issues)
    for (const row of read.rows)
      entries.push({ row, name: candidate.relative, kind: candidate.kind })
  }
  const merged = entries.length
    ? mergeEntries(entries)
    : { records: [], duplicateIdentical: 0, conflicts: [], alternates: [], maxSeq: -1 }
  const result = {
    sessionId,
    sessionHash: hashSessionId(sessionId),
    records: merged.records,
    files,
    issues,
    duplicateIdentical: merged.duplicateIdentical,
    conflicts: merged.conflicts,
    contested: merged.conflicts.length > 0,
    alternates: merged.alternates,
    maxSeq: merged.maxSeq,
    displayAuthority: 'display-only',
  }
  if (strictConflicts && result.contested) {
    const err = new Error('raw_read_conflict: dual-read found disagreeing rows for the same sequence')
    err.code = 'raw_read_conflict'
    err.read = result
    throw err
  }
  return result
}

function listJsonl(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith('.jsonl'))
      .map((entry) => entry.name)
  } catch (err) {
    if (err?.code === 'ENOENT') return []
    throw err
  }
}

/**
 * Scan the whole raw root. `includeRecords: false` returns counts and conflict
 * fingerprints only; it still parses every row to detect conflicts.
 */
export function scanRawDirectory(rawDir, { includeRecords = false } = {}) {
  const files = []
  for (const name of listJsonl(rawDir)) files.push({ name, file: path.join(rawDir, name), kind: classifyRawFileName(name) })
  const v2Dir = path.join(rawDir, ISOLATED_SESSION_DIR)
  for (const name of listJsonl(v2Dir)) files.push({ name, file: path.join(v2Dir, name), kind: 'v2' })

  const entriesBySession = new Map()
  const stats = {
    files: 0, v2Files: 0, legacyFiles: 0, records: 0,
    invalidLines: 0, truncatedTails: 0, missingFinalNewlines: 0,
    duplicateIdentical: 0, conflictingSeqs: 0, contestedSessions: 0,
    fileKinds: {},
  }

  for (const candidate of files) {
    const stat = lstatIfPresent(candidate.file)
    if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) continue
    if (candidate.kind === 'v2' && !/^[a-f0-9]{64}\.jsonl$/.test(candidate.name))
      throw new Error('raw_writer_corrupt_journal: invalid V2 filename')
    const parsed = parseRawFile(candidate.file, {
      strictV2: candidate.kind === 'v2',
      expectedSessionId: null,
    })
    if (candidate.kind === 'v2') {
      for (const row of parsed.rows) {
        if (hashSessionId(row.session_id) + '.jsonl' !== candidate.name)
          throw new Error('v2 journal filename/source mismatch')
      }
    }
    stats.files++
    if (candidate.kind === 'v2') stats.v2Files++
    else stats.legacyFiles++
    stats.fileKinds[candidate.kind] = (stats.fileKinds[candidate.kind] ?? 0) + 1
    stats.invalidLines += parsed.invalidLines
    if (parsed.truncatedTail) stats.truncatedTails++
    if (parsed.missingFinalNewline) stats.missingFinalNewlines++
    for (const row of parsed.rows) {
      stats.records++
      const list = entriesBySession.get(row.session_id)
      const entry = { row, name: candidate.kind === 'v2'
        ? path.join(ISOLATED_SESSION_DIR, candidate.name)
        : candidate.name, kind: candidate.kind }
      if (list) list.push(entry)
      else entriesBySession.set(row.session_id, [entry])
    }
  }

  const sessions = new Map()
  for (const [sessionId, entries] of entriesBySession) {
    const merged = mergeEntries(entries)
    stats.duplicateIdentical += merged.duplicateIdentical
    stats.conflictingSeqs += merged.conflicts.length
    if (merged.conflicts.length) stats.contestedSessions++
    const fileNames = [...new Set(entries.map((entry) => entry.name))].sort()
    sessions.set(sessionId, includeRecords
      ? {
          sessionId, sessionHash: hashSessionId(sessionId),
          records: merged.records, count: merged.records.length,
          files: fileNames, conflicts: merged.conflicts,
          contested: merged.conflicts.length > 0,
          alternates: merged.alternates, maxSeq: merged.maxSeq,
        }
      : {
          sessionId, sessionHash: hashSessionId(sessionId),
          count: merged.records.length, files: fileNames,
          conflicts: merged.conflicts,
          contested: merged.conflicts.length > 0,
          maxSeq: merged.maxSeq,
        })
  }

  return {
    dir: rawDir,
    scannedAt: new Date().toISOString(),
    complete: true,
    files: stats.files,
    stats,
    sessions,
  }
}

export function redactedReadSummary(read, hash = hashSessionId) {
  return {
    sessionHash: hash(read.sessionId ?? ''),
    files: read.files?.length ?? 0,
    records: read.records?.length ?? 0,
    maxSeq: read.maxSeq ?? -1,
    duplicateIdentical: read.duplicateIdentical ?? 0,
    contested: Boolean(read.contested),
    conflicts: (read.conflicts ?? []).map((conflict) => ({
      seq: conflict.seq,
      fields: conflict.fields,
      sources: conflict.sources,
    })),
  }
}
