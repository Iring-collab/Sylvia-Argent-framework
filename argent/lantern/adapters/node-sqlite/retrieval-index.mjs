import { BoundedRPC } from './bounded-rpc.mjs';

class RPC extends BoundedRPC {
  constructor(cfg, writer, log) {
    const safe = Object.fromEntries(
      ['repoRoot', 'dataRoot', 'includeLongTerm', 'includeShortTerm', 'searchPersonalCollection', 'personalCollectionPath', 'recallSkipRefs', 'recallTopK']
        .map((k) => [k, cfg[k]]),
    );
    super(new URL('./retrieve-worker.mjs', import.meta.url), {
      execArgv: [],
      workerData: { cfg: safe, writer },
      resourceLimits: { maxOldGenerationSizeMb: writer ? 384 : 192 },
    }, { maxQueued: writer ? 1 : 6 });
  }
}

export class RetrievalIndex {
  constructor(cfg, log = () => {}) {
    if (process.env.ARGENT_RECALL_OWNER_MODE === 'standalone'
      && (process.env.ARGENT_RECALL_INDEX_OWNER === '1' || process.env.ARGENT_RECALL_SOCKET_OWNER === '1')) {
      throw Error('standalone owner conflicts with host ownership flags');
    }
    this.cfg = cfg; this.log = log; this.docs = []; this.latencies = [];
    this.queryCount = 0; this.queryFailures = 0; this.builtAt = 0;
    this.health = { state: 'building' };
    this.reader = new RPC(cfg, false, log);
    this.owner = process.env.ARGENT_RECALL_INDEX_OWNER === '1';
    this.writer = this.owner ? new RPC(cfg, true, log) : null;
    this.refresh();
    this.timer = setInterval(() => this.poll(), 2000);
    this.timer.unref();
  }
  async poll() {
    if (this.polling || this.closed || this.reader.active || this.reader.queue.length) return;
    this.polling = true;
    try {
      const x = await this.reader.call('snapshot', [this.revision]);
      this.health = x.health;
      if (x.docs) {
        this.docs = x.docs;
        this.revision = x.generation.indexRevision;
        this.generation = Object.freeze(x.generation);
        this.inputs = Object.freeze(x.inputs.map(Object.freeze));
        this.builtAt = x.generation.activatedAtMs;
      }
      if (!x.generation) { this.docs = []; this.revision = null; this.generation = null; this.inputs = null; this.builtAt = 0; }
    } catch (e) {
      this.health = { state: 'unavailable', error: e.message };
    } finally { this.polling = false; }
  }
  refresh() {
    if (this.closed) return this;
    if (this.writer && !this.writing) {
      this.writing = true;
      this.writer.call('refresh', [], 120000)
        .catch((e) => { this.health = { state: 'stale', error: e.message }; this.log('recall refresh: ' + e.message); })
        .finally(() => { this.writing = false; this.poll(); });
    } else this.poll();
    return this;
  }
  requestRefresh() {
    if (this.writing) {
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.requestRefresh(), 1000);
      this.debounce.unref();
    } else this.refresh();
  }
  coverageGeneration() { return this.health.state === 'ready' ? (this.generation ?? null) : null; }
  coverageInputs(active) { return active && active === this.coverageGeneration() ? this.inputs : null; }
  effectiveStatus(d) { return d.effectiveStatus ?? d.status; }
  async search(q, o = {}) {
    const at = Date.now();
    this.queryCount++;
    try { return await this.reader.call('search', [q, o], 4000); }
    catch (e) { this.queryFailures++; this.log('recall search: ' + e.message); return []; }
    finally { this.latencies.push(Date.now() - at); if (this.latencies.length > 128) this.latencies.shift(); }
  }
  queryMetrics() {
    const a = [...this.latencies].sort((x, y) => x - y);
    return {
      count: this.queryCount, failures: this.queryFailures, window: a.length,
      p50Ms: a.length ? a[Math.floor((a.length - 1) * 0.5)] : null,
      p95Ms: a.length ? a[Math.floor((a.length - 1) * 0.95)] : null,
    };
  }
  async messageCoverage(ref) {
    try { return await this.reader.call('messageCoverage', [{ ...ref, revision: this.revision }]); }
    catch { return { state: 'unknown' }; }
  }
  async shortTerm(o) { try { return await this.reader.call('shortTerm', [o]); } catch { return []; } }
  async hydrateDocuments(docs) {
    const revision = this.revision;
    try {
      const requested = new Map(docs.map((d) => [d.pk, JSON.stringify([d.ref, d.id])]));
      const hits = await this.reader.call('hydrate', [docs.map((d) => d.pk), revision, true]);
      return this.revision === revision ? hits.filter((d) => requested.get(d.pk) === JSON.stringify([d.ref, d.id])) : [];
    } catch { return []; }
  }
  async hydrateHits(hits) {
    const docs = await this.hydrateDocuments(hits.map((h) => h.doc));
    const m = new Map(docs.map((d) => [d.pk, d]));
    return hits.flatMap((h) => (m.has(h.doc.pk) ? [{ ...h, doc: m.get(h.doc.pk) }] : []));
  }
  close() {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.debounce);
    this.reader.close();
    this.writer?.close();
  }
}
