/**
 * Read-only local socket exposing the live M2 RetrievalIndex to the host-side
 * Memory Recall MCP service.
 *
 * Contract: candidates only. This socket never returns document bodies — the
 * MCP layer resolves and verifies sources itself (SHA + provenance). Adding it
 * does not create a second index: it is a thin view over the same in-process
 * `index` the plugin already keeps for its own recall.
 *
 * Robustness note (2026-11-07): something on this host unlinks
 * .runtime/recall.sock about a minute after it is bound, while the server keeps
 * listening on the orphaned inode — clients then get "no such file". A watchdog
 * re-binds the path whenever it disappears, so the socket self-heals instead of
 * depending on the deletion never happening. Linux abstract sockets were tried
 * first; Node here never fired the listen callback for them.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

const MAX_REQUEST_BYTES = 64 * 1024
const WATCH_INTERVAL_MS = 15_000
export const DEFAULT_SOCKET_PATH = null

/**
 * @param {object} index RetrievalIndex instance (live, shared with recall)
 * @param {{socketPath?: string, log?: Function}} options
 */
export function startRecallSocket(index, options = {}) {
  const socketPath = options.socketPath
  const log = options.log ?? (() => {})
  const semantic = options.semantic
  if (!socketPath) throw new Error('recall socket path is required')

  try { fs.mkdirSync(path.dirname(socketPath), { recursive: true }) } catch {}

  let current = null
  let timer = null

  const handle = (sock) => {
    let buf = ''
    let done = false, started = false
    const reply = (payload) => {
      if (done) return
      done = true
      try { sock.end(JSON.stringify(payload) + '\n') } catch {}
    }
    sock.setTimeout(10_000, () => reply({ error: 'timeout' }))
    sock.on('data', async (chunk) => {
      if (started || done) return
      buf += chunk.toString('utf8')
      if (buf.length > MAX_REQUEST_BYTES) return reply({ error: 'request too large' })
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      started = true
      let req
      try {
        req = JSON.parse(buf.slice(0, nl))
      } catch {
        return reply({ error: 'invalid json' })
      }
      try {
        const query = typeof req?.query === 'string' ? req.query : ''
        if (!query.trim()) return reply({ error: 'empty query' })
        const limit = Number.isInteger(req?.limit) ? Math.min(Math.max(req.limit, 1), 20) : 8
        const hits = await index.search(query.slice(0, 800), { topK: limit, includeText:false })
        const lexical = hits.map((hit) => ({
          id: hit.doc.id,
          ref: hit.doc.ref,
          kind: hit.doc.kind,
          type: hit.doc.type ?? null,
          status: hit.doc.status ?? null,
          date: hit.doc.date ?? '',
          score: Number(hit.score),
          retrieved_by: ['bm25'],
        }))
        // Semantic candidates from the same in-process client are added on top,
        // tagged so callers can report how each hit was retrieved. A missing
        // or failing embedding layer must not block the lexical answer.
        const finish = (semanticCandidates) => {
          const seen = new Set(lexical.map((hit) => hit.id))
          const semanticHits = (semanticCandidates || [])
            .filter((cand) => !seen.has(cand.doc.id) && !['archived','superseded'].includes(index.effectiveStatus(cand.doc)))
            .map((cand) => {
              const out = {
                id: cand.doc.id,
                ref: cand.doc.ref,
                kind: cand.doc.kind,
                type: cand.doc.type ?? null,
                status: cand.doc.status ?? null,
                date: cand.doc.date ?? '',
                score: Number(cand.score),
                retrieved_by: ['semantic'],
              }
              if (typeof cand.zScore === 'number' && Number.isFinite(cand.zScore)) {
                out.z_score = Number(cand.zScore.toFixed(4))
                out.whitened_score = Number(Number(cand.score).toFixed(6))
              }
              return out
            })
          log(`recall socket: semantic kept=${semanticHits.length} of ${(semanticCandidates || []).length}`)
          // Interleave instead of concatenating: a full lexical page would
          // otherwise push every semantic-only hit past the limit.
          const merged = []
          const maxLen = Math.max(lexical.length, semanticHits.length)
          for (let i = 0; i < maxLen && merged.length < limit; i += 1) {
            if (i < lexical.length) merged.push(lexical[i])
            if (i < semanticHits.length && merged.length < limit) merged.push(semanticHits[i])
          }
          reply({ hits: merged })
        }
        if (!semantic) {
          log('recall socket: semantic client unavailable, lexical only')
          return finish([])
        }
        semantic.candidates(query.slice(0, 800), index.docs, { topK: limit })
          .then(async (cands) => {
            cands = await index.hydrateHits(cands)
            log(`recall socket: lexical=${lexical.length} semantic=${cands.length} sample=${cands.slice(0, 2).map((c) => c.doc.id).join(' | ')}`)
            finish(cands)
          })
          .catch((error) => {
            log(`recall socket: semantic failed: ${error?.message ?? error}`)
            finish([])
          })
      } catch (error) {
        reply({ error: error?.message ?? 'search failed' })
      }
    })
    sock.on('error', () => {})
  }

  let binding = false, stopped = false, owned = null, boundAt = null
  const identity = () => {
    try { const st = fs.lstatSync(socketPath); return st.isSocket() ? st.dev + ':' + st.ino : null } catch { return null }
  }
  // The web service is the sole owner of the shared path. A live incumbent
  // is never removed; a stale socket is removed only if its identity is stable.
  const probe = () => new Promise(resolve => {
    const client = net.createConnection(socketPath)
    let done = false
    const finish = value => { if (done) return; done = true; client.destroy(); resolve(value) }
    client.once('connect', () => finish('live'))
    client.once('error', e => finish(e?.code === 'ECONNREFUSED' || e?.code === 'ENOENT' ? 'stale' : 'unknown'))
    client.setTimeout(500, () => finish('unknown'))
  })
  const bind = async reason => {
    if (binding || stopped) return
    binding = true
    try {
      if (current && owned && identity() === owned) return
      if (current) {
        // Do not call close on an orphaned listener after another owner has
        // bound a new inode at this path. Ownership is supplied by the unit.
        if (fs.existsSync(socketPath)) { log('recall socket ownership conflict'); return }
        const old = current; current = null; owned = null
        try { old.close() } catch {}
      }
      if (fs.existsSync(socketPath)) {
        const before = identity()
        if (!before) { log('recall socket path is not a socket'); return }
        if (await probe() !== 'stale' || stopped || identity() !== before) {
          log('recall socket incumbent active or unknown'); return
        }
        try { fs.unlinkSync(socketPath) } catch (e) { if (e?.code !== 'ENOENT') throw e }
      }
      if (stopped) return
      await new Promise(resolve => {
        const server = net.createServer(handle)
        current = server
        server.on('error', e => { log('recall socket error: ' + e?.code); if (current === server) { current = null; owned = null } resolve() })
        server.listen(socketPath, () => {
          owned = identity()
          boundAt = Date.now()
          try { fs.chmodSync(socketPath, 0o600) } catch {}
          log('recall socket listening: ' + socketPath + (reason ? ' (' + reason + ')' : ''))
          if (stopped) { try { server.close() } catch {} }
          resolve()
        })
      })
    } catch (e) { log('recall socket bind failed: ' + e?.code) }
    finally { binding = false }
  }

  void bind()
  timer = setInterval(() => {
    if (!current || !fs.existsSync(socketPath)) void bind('recovery')
  }, WATCH_INTERVAL_MS)
  timer.unref?.()

  return {
    status() { return {state:stopped?'closed':current?.listening&&owned&&identity()===owned?'ready':binding?'binding':'unavailable',boundAt} },
    close() {
      stopped = true
      if (timer) { clearInterval(timer); timer = null }
      if (current && (!fs.existsSync(socketPath) || identity() === owned)) {
        try { current.close() } catch {}
      }
      current = null; owned = null
      // net.Server owns its own unlink; never remove another listener's path.
    },
  }
}
