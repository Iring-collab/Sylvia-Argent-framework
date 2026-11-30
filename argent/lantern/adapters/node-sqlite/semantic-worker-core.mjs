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
import fs from 'node:fs'
import net from 'node:net'

const DEFAULT_THRESHOLD = 0.45
const MIN_QUERY_CHARS = 4

export class SemanticClient {
  constructor({ socketPath, artifactPath, timeoutMs = 800, threshold = DEFAULT_THRESHOLD, log } = {}) {
    this.socketPath = socketPath
    this.artifactPath = artifactPath
    this.timeoutMs = timeoutMs
    this.threshold = threshold
    this.log = log ?? (() => {})
    /** @type {Map<string, number[]>} record_id -> unit vector */
    this.vectors = new Map()
    this.loadedAt = 0
    this.lastError = null
    this.failures = 0
    this.successes = 0
    // Persisted-through-health observability for acceptance, not behaviour.
    this.lastHitCount = 0
    this.lastTopScore = 0
    this.lastLatencyMs = 0
    // Used to notice a rebuild between turns without restarting the host.
    this.artifactMtime = 0
  }

  /**
   * Rebuilds replace the artifact atomically, but this host loads it once at
   * startup. Stat the file per recall turn so a rebuild takes effect without
   * restarting the web process; a failed reload keeps the previous vectors.
   */
  _maybeReload() {
    try {
      const mtime = fs.statSync(this.artifactPath).mtimeMs
      if (mtime !== this.artifactMtime) this._load()
    } catch {}
  }

  /** Load the derived artifact once; missing/broken file just disables semantics. */
  _load() {
    try {
      if(fs.statSync(this.artifactPath).size > 128*1024*1024) throw Error('artifact exceeds 128MiB budget')
      const raw = fs.readFileSync(this.artifactPath, 'utf8')
      const art = JSON.parse(raw)
      if (!Array.isArray(art?.records) || !art.records.length) throw new Error('empty artifact')
      const vectors = new Map()
      for (const record of art.records) {
        const ids = Array.isArray(record?.record_ids) ? record.record_ids : []
        const vector = record?.vector
        if (!Array.isArray(vector) || !ids.length || !vector.length || vector.length>4096 || !vector.every(Number.isFinite)) continue
        for (const id of ids) if (typeof id === 'string' && id) vectors.set(id, Float32Array.from(vector))
      }
      this.vectors = vectors
      this.loadedAt = Date.now()
      this.lastError = null
      try {
        this.artifactMtime = fs.statSync(this.artifactPath).mtimeMs
      } catch {}
      return true
    } catch (error) {
      this.vectors = new Map()
      this.lastError = error?.message ?? String(error)
      return false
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
    if (!qvec) {
      this.failures += 1
      this.lastHitCount = 0
      return []
    }
    this.successes += 1

    // Artifact vectors are unit-length (semantic_recall._normalize_vector);
    // normalize the query too, otherwise `threshold` would be a raw dot product
    // and every long Chinese sentence would trivially clear 0.45.
    let qnorm = 0
    for (const x of qvec) qnorm += x * x
    qnorm = Math.sqrt(qnorm) || 1
    const unit = qvec.map((x) => x / qnorm)

    const topK = options.topK ?? 6
    const scored = []
    for (const doc of docs) {
      const vec = this.vectors.get(doc.id)
      if (!vec) continue
      let dot = 0
      if (vec.length!==unit.length || !unit.every(Number.isFinite)) continue
      const n = vec.length
      for (let i = 0; i < n; i += 1) dot += vec[i] * unit[i]
      if (dot >= this.threshold) scored.push({ doc, score: dot })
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