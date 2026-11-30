/**
 * M1 durable raw store.
 *
 * Every captured record is appended to a per-session JSONL file and fsynced
 * before the call returns, so a crash or restart cannot lose bytes that the
 * host already observed. Capture is idempotent on `(session_id, seq)`; replaying
 * the same event twice never duplicates a record.
 *
 * The store is deliberately append-only: nothing here rewrites or deletes an
 * earlier record. Compaction of this queue is a separate, explicit operation.
 */
import fs from 'node:fs'
import path from 'node:path'
import { ensureDir } from './file-io.js'

const RECORD_VERSION = 1
const CHANNELS = new Set(['web', 'tg', 'qq', 'codex', 'chatgpt'])
const MODEL_BUCKETS = new Set(['gpt6', 'dsv4f', 'dsv4fa'])
const safeRouteToken = (v) => typeof v === 'string' && /^[A-Za-z0-9_.+-]{1,120}$/.test(v) ? v : null

export class RawStore {
  /**
   * @param {string} dataRoot - application-owned data root.
   * @param {(...args: unknown[]) => void} log
   */
  constructor(dataRoot, log) {
    this.dir = path.join(dataRoot, 'raw')
    this.log = log
    ensureDir(this.dir)
    /** @type {Set<string>} `${sessionId}#${seq}` already durable. */
    this.seen = new Set()
    /** @type {Map<string, object[]>} bounded in-memory tail per session. */
    this.tails = new Map()
    this._load()
  }

  _fileFor(sessionId) {
    const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 180) || 'unknown'
    return path.join(this.dir, `${safe}.jsonl`)
  }

  _load() {
    let files = []
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith('.jsonl'))
    } catch {
      return
    }
    for (const file of files) {
      const full = path.join(this.dir, file)
      let raw = ''
      try {
        raw = fs.readFileSync(full, 'utf8')
      } catch {
        continue
      }
      const tail = []
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        let rec
        try {
          rec = JSON.parse(line)
        } catch {
          continue
        }
        if (!rec || typeof rec !== 'object') continue
        this.seen.add(`${rec.session_id}#${rec.seq}`)
        tail.push(rec)
      }
      if (tail.length > 0) {
        const sid = String(tail[tail.length - 1].session_id ?? file.replace(/\.jsonl$/, ''))
        this.tails.set(sid, tail.slice(-4000))
      }
    }
    this.log(`raw store loaded: ${this.seen.size} records across ${files.length} session files`)
  }

  /** Number of durable records (diagnostics only). */
  get size() {
    return this.seen.size
  }

  /**
   * Append one captured record. Returns false when it was already durable.
   * @param {{sessionId: string, seq: number, time: number, turn?: number, step?: number,
   *          role: string, origin: string, text: string, rawSha256: string, cwd?: string,
   *          channel?: string, provider?: string, modelId?: string, model?: string,
   *          modelEvidence?: {basis: string, source_ref?: string}}} rec
   */
  append(rec) {
    const key = `${rec.sessionId}#${rec.seq}`
    if (this.seen.has(key)) return false
    const record = {
      v: RECORD_VERSION,
      session_id: String(rec.sessionId),
      seq: rec.seq,
      time: rec.time,
      turn: rec.turn ?? null,
      step: rec.step ?? null,
      role: rec.role,
      origin: rec.origin,
      text: rec.text,
      raw_sha256: rec.rawSha256,
      cwd: rec.cwd ?? null,
      captured_at: Date.now(),
    }
    // M3 V2: additive metadata only. These fields are transport/call hints,
    // never personality evidence without independent host route verification.
    // Old JSONL rows stay immutable, and missing data remains 'unknown'.
    // Provenance capture is optional. When the feature is disabled the
    // existing raw JSONL shape must remain byte-compatible for old readers.
    if (typeof rec.channel === 'string') {
      record.channel = CHANNELS.has(rec.channel) ? rec.channel : 'unknown'
      record.model = 'unknown'
      const authorizedAssistant = rec.role === 'assistant' &&
        (rec.origin === 'assistant' || rec.origin === 'model')
      const provider = safeRouteToken(rec.provider)
      const modelId = safeRouteToken(rec.modelId)
      const evidence = rec.modelEvidence
      const expectedRef = Number.isSafeInteger(rec.turn) &&
        Number.isSafeInteger(rec.step) && rec.turn >= 0 && rec.step >= 0
        ? `turn:${rec.turn}/step:${rec.step}` : null
      const sourceRef = evidence?.basis === 'request_header' &&
        expectedRef && evidence.source_ref === expectedRef
        ? expectedRef : null
      if (authorizedAssistant && provider && modelId && sourceRef) {
        record.provider = provider
        record.model_id = modelId
        record.model = MODEL_BUCKETS.has(rec.model) ? rec.model : 'unknown'
        record.model_evidence = { basis: 'request_header', source_ref: sourceRef }
      }
    }
    const file = this._fileFor(rec.sessionId)
    const line = `${JSON.stringify(record)}\n`
    const fd = fs.openSync(file, 'a', 0o600)
    try {
      fs.writeSync(fd, line)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    this.seen.add(key)
    const tail = this.tails.get(record.session_id) ?? []
    tail.push(record)
    this.tails.set(record.session_id, tail.length > 4000 ? tail.slice(-4000) : tail)
    return true
  }

  /** All in-memory records for one session (most recent last). */
  recordsFor(sessionId) {
    return this.tails.get(String(sessionId)) ?? []
  }

  /** Human-authored user messages captured for one turn. */
  humanMessagesForTurn(sessionId, turn) {
    return this.recordsFor(sessionId).filter(
      (r) => r.turn === turn && r.role === 'user' && r.origin === 'human',
    )
  }

  /** Every captured session id currently known. */
  sessionIds() {
    return [...this.tails.keys()]
  }
}
