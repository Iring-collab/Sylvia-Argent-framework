/**
 * Optional semantic candidate retrieval over the local embedding socket.
 *
 * Design contract (deployment directive V1.1):
 *   - never blocks a turn longer than semanticTimeoutMs
 *   - any failure (socket down, service OOM-killed, bad response) degrades to
 *     "no semantic candidates"; BM25 alone still runs
 *   - candidates are additions, never replacements: score/order of lexical
 *     hits is untouched, and every candidate still passes mayInject()
 *   - nothing here reads or discloses private text; the socket only receives
 *     a query string and returns a vector
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {
  computeZScore,
  loadIsotropyFrame,
  parseIsotropyFrame,
  projectWhitenedVector,
} from '../../core/isotropy-frame.mjs'

const DEFAULT_THRESHOLD = 0.45
const DEFAULT_MIN_Z_SCORE = 2.6
const MIN_QUERY_CHARS = 4
const BINARY_SCHEMA = 'semantic-recall-binary/v1'
const META_LIMIT = 64 * 1024 * 1024
const LEGACY_LIMIT = 128 * 1024 * 1024
const identity = st => `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}`

export class SemanticClient {
  constructor({ socketPath, artifactPath, timeoutMs = 800, threshold = DEFAULT_THRESHOLD, minZScore = DEFAULT_MIN_Z_SCORE, log } = {}) {
    this.socketPath = socketPath
    this.artifactPath = artifactPath
    this.timeoutMs = timeoutMs
    this.threshold = threshold
    this.minZScore = minZScore
    this.log = log ?? (() => {})
    /** @type {Map<string, Float32Array>} record_id -> unit vector (raw or whitened) */
    this.vectors = new Map()
    this.isotropyFrame = null
    this.loadedAt = 0
    this.lastError = null
    this.failures = 0
    this.successes = 0
    // Persisted-through-health observability for acceptance, not behaviour.
    this.lastHitCount = 0
    this.lastTopScore = 0
    this.lastLatencyMs = 0
    // Used to notice a rebuild between turns without restarting the host.
    this.artifactIdentity = null
    this.dimensions = 0
    this.artifactFormat = 'none'
  }

  /** Binary artifact lives beside the historical JSON path (P1-86 Phase 3). */
  _binaryPaths() {
    const base = /\.json$/i.test(this.artifactPath)
      ? this.artifactPath.replace(/\.json$/i, '')
      : this.artifactPath
    return {meta: `${base}.meta.json`, data: `${base}.f32`}
  }

  _isotropyPath() {
    return path.join(path.dirname(this.artifactPath), 'isotropy_frame.json')
  }

  _isotropyIdentity() {
    try {
      return `iso:${identity(fs.statSync(this._isotropyPath()))}`
    } catch {
      return 'iso:none'
    }
  }

  _loadOptionalIsotropy(dimensions, modelFingerprint = '', embeddedFrame = null) {
    let frame = null
    if (embeddedFrame && typeof embeddedFrame === 'object') {
      frame = parseIsotropyFrame(embeddedFrame)
    }
    if (!frame) {
      frame = loadIsotropyFrame(this._isotropyPath())
    }
    if (!frame) return null
    if (frame.dimensions !== dimensions) return null
    if (modelFingerprint && frame.modelFingerprint && frame.modelFingerprint !== modelFingerprint) {
      return null
    }
    return frame
  }

  _artifactIdentity() {
    const {meta, data} = this._binaryPaths()
    const isoId = this._isotropyIdentity()
    try {
      return `bin:${identity(fs.statSync(meta))}:${identity(fs.statSync(data))}:${isoId}`
    } catch {
      return `json:${identity(fs.statSync(this.artifactPath))}:${isoId}`
    }
  }

  /**
   * Rebuilds replace the artifact atomically, but this host loads it once at
   * startup. Stat the files per recall turn so a rebuild takes effect without
   * restarting the web process; a failed reload keeps the previous vectors.
   */
  _maybeReload() {
    try {
      if (this._artifactIdentity() !== this.artifactIdentity) this._load()
    } catch {}
  }

  /** Load the derived artifact once; missing/broken file just disables semantics. */
  _load() {
    if (this._loadBinary() || this._loadLegacy()) {
      this.loadedAt = Date.now()
      this.lastError = null
      return true
    }
    this.vectors = new Map()
    this.dimensions = 0
    this.artifactIdentity = null
    this.artifactFormat = 'none'
    this.lastError = 'artifact unavailable'
    return false
  }

  /**
   * Flat float32 matrix: one read, one Float32Array, slot views per record id.
   * No JSON parse and no 128 MiB text ceiling; a broken file returns false so
   * the caller can fall back to legacy JSON and then to BM25.
   */
  _loadBinary() {
    const {meta: metaPath, data: dataPath} = this._binaryPaths()
    let mfd
    let dfd
    try {
      mfd = fs.openSync(metaPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      const mstat = fs.fstatSync(mfd)
      if (!mstat.isFile() || mstat.size > META_LIMIT) throw Error('metadata outside budget')
      const meta = JSON.parse(fs.readFileSync(mfd, 'utf8'))
      if (meta?.schema !== BINARY_SCHEMA) throw Error('unsupported binary schema')
      const dimensions = meta.dimensions
      const count = meta.count
      if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 4096) throw Error('bad dimensions')
      if (!Number.isInteger(count) || count < 1) throw Error('bad count')
      if (!Array.isArray(meta.records) || meta.records.length !== count) throw Error('bad slot table')
      const expected = count * dimensions * 4
      if (meta.vectors?.bytes !== expected) throw Error('metadata size mismatch')

      dfd = fs.openSync(dataPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      const dstat = fs.fstatSync(dfd)
      if (!dstat.isFile() || dstat.size !== expected) throw Error('data size mismatch')
      const raw = fs.readFileSync(dfd)
      if (raw.length !== expected || identity(fs.fstatSync(dfd)) !== identity(dstat)) {
        throw Error('artifact changed during read')
      }
      // Reject a metadata/data mismatch instead of pairing new vectors with an
      // old slot table during a rebuild (legacy JSON replace was one atomic file).
      const checksum = crypto.createHash('sha256').update(raw).digest('hex')
      if (checksum !== meta.vectors?.sha256) throw Error('data checksum mismatch')

      let matrix
      if (os.endianness() === 'LE' && raw.byteOffset % 4 === 0) {
        matrix = new Float32Array(raw.buffer, raw.byteOffset, count * dimensions)
      } else {
        matrix = new Float32Array(count * dimensions)
        const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
        for (let i = 0; i < matrix.length; i += 1) matrix[i] = view.getFloat32(i * 4, true)
      }

      const embeddedFrame = meta.isotropy_frame || meta._isotropy_frame || null
      const frame = this._loadOptionalIsotropy(dimensions, meta.model_fingerprint || '', embeddedFrame)
      const vectors = new Map()
      const cBuf = frame ? new Float32Array(dimensions) : null
      for (let slot = 0; slot < count; slot += 1) {
        const ids = Array.isArray(meta.records[slot]?.record_ids) ? meta.records[slot].record_ids : []
        if (!ids.some(id => typeof id === 'string' && id)) continue
        const rawSlice = matrix.subarray(slot * dimensions, (slot + 1) * dimensions)
        const packed = frame ? projectWhitenedVector(rawSlice, frame, new Float32Array(dimensions), cBuf) : rawSlice
        for (const id of ids) if (typeof id === 'string' && id) vectors.set(id, packed)
      }
      if (!vectors.size) throw Error('no valid artifact vectors')
      this.vectors = vectors
      this.isotropyFrame = frame
      this.dimensions = dimensions
      this.artifactFormat = 'binary'
      this.artifactIdentity = `bin:${identity(mstat)}:${identity(dstat)}:${embeddedFrame ? 'embedded' : this._isotropyIdentity()}`
      return true
    } catch {
      return false
    } finally {
      if (mfd !== undefined) fs.closeSync(mfd)
      if (dfd !== undefined) fs.closeSync(dfd)
    }
  }

  /** Legacy JSON reader, kept so an existing artifact remains usable. */
  _loadLegacy() {
    let fd
    try {
      fd = fs.openSync(this.artifactPath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > LEGACY_LIMIT) throw Error('artifact outside file budget')
      const art = JSON.parse(fs.readFileSync(fd, 'utf8'))
      if (identity(fs.fstatSync(fd)) !== identity(stat)) throw Error('artifact changed during read')
      if (!Array.isArray(art?.records) || !art.records.length) throw new Error('empty artifact')
      const vectors = new Map()
      let dimensions = 0
      for (const record of art.records) {
        const ids = Array.isArray(record?.record_ids) ? record.record_ids : []
        const vector = record?.vector
        if (!Array.isArray(vector) || !ids.some(id => typeof id === 'string' && id) || !vector.length || vector.length > 4096 || !vector.every(Number.isFinite)) continue
        if (dimensions && vector.length !== dimensions) throw Error('mixed artifact dimensions')
        dimensions = vector.length
        const packed = Float32Array.from(vector)
        for (const id of ids) if (typeof id === 'string' && id) vectors.set(id, packed)
      }
      if (!vectors.size) throw Error('no valid artifact vectors')
      const frame = this._loadOptionalIsotropy(dimensions, art.model_fingerprint || '')
      if (frame) {
        const cBuf = new Float32Array(dimensions)
        const seen = new Map()
        for (const [id, rawVec] of vectors.entries()) {
          let w = seen.get(rawVec)
          if (!w) {
            w = projectWhitenedVector(rawVec, frame, new Float32Array(dimensions), cBuf)
            seen.set(rawVec, w)
          }
          vectors.set(id, w)
        }
      }
      this.vectors = vectors
      this.isotropyFrame = frame
      this.dimensions = dimensions
      this.artifactFormat = 'json'
      this.artifactIdentity = `json:${identity(stat)}:${this._isotropyIdentity()}`
      return true
    } catch {
      return false
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
    }
  }

  /** Ask the socket for one query vector. Resolves null on any failure. */
  embed(text) {
    return new Promise((resolve) => {
      let settled = false
      let buf = ''
      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try { sock.destroy() } catch {}
        resolve(value)
      }
      const sock = net.createConnection({ path: this.socketPath })
      const timer = setTimeout(() => finish(null), this.timeoutMs)
      sock.on('connect', () => {
        try {
          sock.write(JSON.stringify({ texts: [String(text).slice(0, 2000)] }) + '\n')
        } catch {
          finish(null)
        }
      })
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.length > 4 * 1024 * 1024) return finish(null)
        const nl = buf.indexOf('\n')
        if (nl < 0) return
        try {
          const payload = JSON.parse(buf.slice(0, nl))
          const vec = payload?.vectors?.[0]
          finish(Array.isArray(vec) && vec.length ? vec : null)
        } catch {
          finish(null)
        }
      })
      sock.on('error', () => finish(null))
      sock.on('close', () => finish(null))
    })
  }

  /**
   * Rank known docs by cosine similarity against the query.
   * @param {string} query
   * @param {object[]} docs RetrievalIndex.docs
   * @param {{topK?: number}} [options]
   * @returns {Promise<{doc: object, score: number}[]>}
   */
  async candidates(query, docs, options = {}) {
    if (!query || String(query).trim().length < MIN_QUERY_CHARS) return []
    this._maybeReload()
    if (this.vectors.size === 0 && !this._load()) return []

    const startedAt = Date.now()
    const qvec = await this.embed(query)
    this.lastLatencyMs = Date.now() - startedAt
    let normSquared = 0
    if (qvec?.length === this.dimensions && qvec.every(Number.isFinite)) {
      for (const x of qvec) normSquared += x * x
    }
    if (!Number.isFinite(normSquared) || normSquared <= 0) {
      this.failures += 1
      this.lastError = 'embedding unavailable'
      this.lastHitCount = 0
      this.lastTopScore = 0
      return []
    }
    this.lastError = null
    this.successes += 1

    // Artifact vectors are unit-length (semantic_recall._normalize_vector);
    // normalize the query too, otherwise `threshold` would be a raw dot product
    // and every long Chinese sentence would trivially clear 0.45.
    const qnorm = Math.sqrt(normSquared)
    let unit = qvec.map(x => x / qnorm)
    const activeFrame = this.isotropyFrame
    if (activeFrame && activeFrame.dimensions === unit.length) {
      unit = projectWhitenedVector(Float32Array.from(unit), activeFrame)
    }

    const topK = options.topK ?? 6
    const scored = []
    for (const doc of docs) {
      const vec = this.vectors.get(doc.id)
      if (!vec) continue
      let dot = 0
      if (vec.length !== unit.length) continue
      const n = vec.length
      for (let i = 0; i < n; i += 1) dot += vec[i] * unit[i]
      if (activeFrame) {
        const zScore = computeZScore(dot, activeFrame)
        if (zScore >= this.minZScore) scored.push({ doc, score: dot, zScore })
      } else {
        if (dot >= this.threshold) scored.push({ doc, score: dot })
      }
    }
    scored.sort((a, b) => b.score - a.score)
    this.lastHitCount = scored.length
    this.lastTopScore = scored[0]?.score ?? 0
    return scored.slice(0, topK)
  }

  status() {
    return {
      enabled: true,
      vectors: this.vectors.size,
      format: this.artifactFormat,
      loadedAt: this.loadedAt || null,
      successes: this.successes,
      failures: this.failures,
      lastError: this.lastError,
      lastHitCount: this.lastHitCount,
      lastTopScore: Number((this.lastTopScore || 0).toFixed(4)),
      lastLatencyMs: this.lastLatencyMs,
    }
  }
}