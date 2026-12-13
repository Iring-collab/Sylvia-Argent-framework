import { Worker } from 'node:worker_threads'

// Two deadlines: return lexical results promptly; only recycle a genuinely
// stuck worker. A just-loaded vector artifact must survive a slow first turn.
export class SemanticClient {
  constructor({ log, ...cfg } = {}) {
    this.cfg = cfg
    this.timeout = cfg.timeoutMs ?? 800
    this.last = { enabled: true, state: 'building', vectors: 0 }
    this.seq = 0
    this.revCounter = 0
    this.closed = false
  }

  start() {
    if (this.w) return
    const w = new Worker(new URL('./semantic-worker.mjs', import.meta.url), {
      execArgv: [], workerData: this.cfg, resourceLimits: { maxOldGenerationSizeMb: 512 },
    })
    this.w = w
    this.docs = null
    w.on('message', m => {
      const p = this.pending
      if (this.w !== w || !p || p.id !== m.id) return
      this.finish(p)
      if (m.status) this.last = {
        ...m.status,
        state: m.status.vectors > 0 && !m.status.lastError ? 'ready' : 'degraded',
      }
      if (m.error) {
        this.last = { ...this.last, state: 'degraded', lastError: m.error }
        this.docs = null
      }
      p.resolve(m.error ? [] : (m.hits ?? []))
    })
    const dead = () => {
      if (this.w !== w) return
      this.w = null
      this.docs = null
      this.last = { ...this.last, state: 'degraded', lastError: 'worker stopped' }
      if (this.pending) {
        const p = this.pending
        this.finish(p)
        p.resolve([])
      }
    }
    w.on('error', dead)
    w.on('exit', dead)
    w.unref()
  }

  finish(p) {
    clearTimeout(p.soft)
    clearTimeout(p.hard)
    this.pending = null
  }

  call(message, timeout) {
    if (this.closed || this.pending || this.retiring) return Promise.resolve([])
    this.start()
    return new Promise(resolve => {
      const w = this.w
      const p = { id: ++this.seq, resolve }
      p.soft = setTimeout(() => {
        this.last = { ...this.last, state: 'degraded', lastError: 'timeout' }
        resolve([])
      }, timeout)
      p.hard = setTimeout(() => {
        this.finish(p)
        this.last = { ...this.last, state: 'degraded', lastError: 'worker deadline' }
        this.w = null
        this.docs = null
        this.retiring = w
        const retired = () => { if (this.retiring === w) this.retiring = null }
        w.once('exit', retired)
        void w.terminate().then(retired, () => {})
        w.unref()
        resolve([])
      }, Math.max(5000, timeout + 1500))
      p.hard.unref()
      this.pending = p
      try { w.postMessage({ ...message, id: p.id }) } catch {
        this.finish(p)
        this.docs = null
        this.last = { ...this.last, state: 'degraded', lastError: 'worker send failed' }
        resolve([])
      }
    })
  }

  _load() { void this.call({ op: 'load' }, 5000); return true }

  async candidates(query, docs, options = {}) {
    if (this.pending || this.closed || this.retiring) return []
    this.start()
    const same = this.docs === docs
    const rev = same ? this.rev : ++this.revCounter
    this.rev = rev
    this.docs = docs
    return this.call({ op: 'search', query, options, rev, ...(!same ? {
      docs: docs.map(d => ({ id: d.id, ref: d.ref, pk: d.pk, kind: d.kind,
        status: d.status, effectiveStatus: d.effectiveStatus, date: d.date, type: d.type })),
    } : {}) }, this.timeout + 250)
  }

  status() { return this.last }

  close() {
    this.closed = true
    if (this.pending) {
      const p = this.pending
      this.finish(p)
      p.resolve([])
    }
    const w = this.w
    this.w = null
    if (w) {
      void w.terminate().catch(() => {})
      w.unref()
    }
  }
}
