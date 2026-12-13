// repo/argent/pulse/core/telemetry-store.mjs
// Lightweight SQLite WAL time-series, incident lifecycle & audit store for PULSE.
// Uses native Node 24 node:sqlite (zero third-party deps).

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let sqliteMod;

function loadSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  sqliteMod = require('node:sqlite');
  return sqliteMod;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS metric_samples (
  ts INTEGER NOT NULL,
  subsystem TEXT NOT NULL,
  metric TEXT NOT NULL,
  value REAL NOT NULL,
  unit TEXT,
  state TEXT,
  PRIMARY KEY (ts, subsystem, metric)
);
CREATE INDEX IF NOT EXISTS idx_metric_samples_sub_m_ts
  ON metric_samples (subsystem, metric, ts);

CREATE TABLE IF NOT EXISTS metric_hourly (
  hour_ts INTEGER NOT NULL,
  subsystem TEXT NOT NULL,
  metric TEXT NOT NULL,
  avg_val REAL NOT NULL,
  min_val REAL NOT NULL,
  max_val REAL NOT NULL,
  last_val REAL NOT NULL,
  samples INTEGER NOT NULL,
  unit TEXT,
  PRIMARY KEY (hour_ts, subsystem, metric)
);
CREATE INDEX IF NOT EXISTS idx_metric_hourly_sub_m_ts
  ON metric_hourly (subsystem, metric, hour_ts);

CREATE TABLE IF NOT EXISTS incidents (
  incident_id TEXT PRIMARY KEY,
  subsystem TEXT NOT NULL,
  component TEXT,
  severity TEXT NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  impact TEXT NOT NULL,
  evidence_ref TEXT,
  state TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  resolved_at INTEGER,
  hit_count INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_incidents_state_sub
  ON incidents (state, subsystem, last_seen_at);

CREATE TABLE IF NOT EXISTS audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  subsystem TEXT NOT NULL,
  kind TEXT NOT NULL,
  actor TEXT,
  summary TEXT NOT NULL,
  detail_json TEXT,
  ref TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_events_ts
  ON audit_events (ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_sub_ts
  ON audit_events (subsystem, ts DESC);

CREATE TABLE IF NOT EXISTS snapshots_meta (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export function openTelemetryStore(dbPath, { readonly = false, busyTimeoutMs = 5000 } = {}) {
  const { DatabaseSync } = loadSqlite();
  if (!readonly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o750 });
  }
  const db = new DatabaseSync(dbPath, {
    readOnly: readonly,
    timeout: busyTimeoutMs,
  });
  if (!readonly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Number(busyTimeoutMs) || 5000)};`);
    db.exec(SCHEMA_SQL);
  } else {
    db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Number(busyTimeoutMs) || 5000)};`);
  }

  function close() {
    try { db.close(); } catch { /* ignore */ }
  }

  function getMeta(key) {
    const row = db.prepare('SELECT value_json, updated_at FROM snapshots_meta WHERE key = ?').get(String(key));
    if (!row) return null;
    try { return JSON.parse(row.value_json); } catch { return null; }
  }

  function setMeta(key, value, ts = Date.now()) {
    db.prepare(
      `INSERT INTO snapshots_meta (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    ).run(String(key), JSON.stringify(value), ts);
  }

  function recordAuditEvent({ ts = Date.now(), subsystem = 'PULSE', kind = 'note', actor = 'pulse-collector', summary = '', detail = null, ref = null }) {
    const res = db.prepare(
      `INSERT INTO audit_events (ts, subsystem, kind, actor, summary, detail_json, ref)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      Math.trunc(ts),
      String(subsystem).toUpperCase(),
      String(kind),
      actor ? String(actor) : null,
      String(summary).slice(0, 400),
      detail != null ? JSON.stringify(detail) : null,
      ref ? String(ref).slice(0, 200) : null,
    );
    return Number(res.lastInsertRowid || 0);
  }

  function recordCollection(snapshot, { retention = {} } = {}) {
    const ts = snapshot.observedAtMs || Date.parse(snapshot.observedAt || '') || Date.now();
    const hourTs = Math.floor(ts / 3600_000) * 3600_000;
    const rawDays = Number(retention.rawDays) || 7;
    const hourlyDays = Number(retention.hourlyDays) || 90;
    const auditDays = Number(retention.auditDays) || 90;
    const resolvedIncidentDays = Number(retention.resolvedIncidentDays) || 60;

    const prevServices = getMeta('service_fingerprints') || {};
    const nextServices = {};
    let samplesInserted = 0;
    let incidentsOpened = 0;
    let incidentsResolved = 0;
    let restartsDetected = 0;

    const insertSample = db.prepare(
      `INSERT OR REPLACE INTO metric_samples (ts, subsystem, metric, value, unit, state)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const selectHour = db.prepare(
      `SELECT avg_val, min_val, max_val, samples FROM metric_hourly
       WHERE hour_ts = ? AND subsystem = ? AND metric = ?`,
    );
    const upsertHour = db.prepare(
      `INSERT INTO metric_hourly (hour_ts, subsystem, metric, avg_val, min_val, max_val, last_val, samples, unit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(hour_ts, subsystem, metric) DO UPDATE SET
         avg_val = excluded.avg_val,
         min_val = excluded.min_val,
         max_val = excluded.max_val,
         last_val = excluded.last_val,
         samples = excluded.samples,
         unit = excluded.unit`,
    );

    const recordMetric = (subsystem, metric, value, unit = null, state = null) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return;
      insertSample.run(ts, subsystem, metric, value, unit, state);
      const existing = selectHour.get(hourTs, subsystem, metric);
      if (existing) {
        const n = existing.samples + 1;
        const avg = ((existing.avg_val * existing.samples) + value) / n;
        upsertHour.run(
          hourTs,
          subsystem,
          metric,
          Number(avg.toFixed(6)),
          Math.min(existing.min_val, value),
          Math.max(existing.max_val, value),
          value,
          n,
          unit,
        );
      } else {
        upsertHour.run(hourTs, subsystem, metric, value, value, value, value, 1, unit);
      }
      samplesInserted += 1;
    };

    db.exec('BEGIN IMMEDIATE');
    try {
      // 1. Numeric metrics per subsystem + service restart tracking
      const subs = Array.isArray(snapshot.subsystems) ? snapshot.subsystems : [];
      for (const sub of subs) {
        const subId = String(sub.id || '').toUpperCase();
        if (!subId) continue;
        const metrics = Array.isArray(sub.metrics) ? sub.metrics : [];
        for (const m of metrics) {
          if (typeof m.numericValue === 'number' && Number.isFinite(m.numericValue)) {
            recordMetric(subId, String(m.key), m.numericValue, m.unit || null, m.status || null);
          }
        }
        const comps = Array.isArray(sub.components) ? sub.components : [];
        for (const c of comps) {
          if (typeof c.rssMB === 'number' && Number.isFinite(c.rssMB) && c.rssMB > 0 && c.id) {
            recordMetric(subId, `comp_rss_mb:${c.id}`, c.rssMB, 'MB', c.health || null);
          }
          if ((c.kind === 'service' || c.kind === 'worker') && c.pid && c.id) {
            const fpKey = `${subId}:${c.id}`;
            const curFp = { pid: c.pid, activeSince: c.activeSince || null, state: c.state || null };
            nextServices[fpKey] = curFp;
            const oldFp = prevServices[fpKey];
            if (oldFp && oldFp.pid && oldFp.pid !== curFp.pid) {
              restartsDetected += 1;
              recordAuditEvent({
                ts,
                subsystem: subId,
                kind: 'service_restart',
                actor: 'pulse-collector',
                summary: `${c.name || c.id} PID 变更 (${oldFp.pid} → ${curFp.pid})`,
                detail: { component: c.id, oldPid: oldFp.pid, newPid: curFp.pid, activeSince: curFp.activeSince },
                ref: `component:${fpKey}`,
              });
            }
          }
        }
      }

      // 2. Host-level metrics
      if (snapshot.host && typeof snapshot.host === 'object') {
        const h = snapshot.host;
        recordMetric('HOST', 'load1', h.load1, 'load', null);
        recordMetric('HOST', 'mem_used_pct', h.memUsedPct, '%', null);
        recordMetric('HOST', 'swap_used_pct', h.swapUsedPct, '%', null);
        recordMetric('HOST', 'disk_used_pct', h.diskUsedPct, '%', null);
        recordMetric('HOST', 'disk_used_gb', h.diskUsedGB, 'GB', null);
        recordMetric('HOST', 'disk_free_gb', h.diskFreeGB, 'GB', null);
      }

      // 3. FinOps & Cognitive summary metrics
      if (snapshot.finops && typeof snapshot.finops === 'object') {
        recordMetric('FINOPS', 'requests_24h', snapshot.finops.requests24h, 'req', null);
        recordMetric('FINOPS', 'kv_hit_pct_24h', snapshot.finops.kvCacheHitPct24h, '%', null);
        recordMetric('FINOPS', 'error_rate_pct_24h', snapshot.finops.errorRatePct24h, '%', null);
        recordMetric('FINOPS', 'estimated_usd_24h', snapshot.finops.estimatedUsd24h, 'USD', null);
      }
      if (snapshot.cognitive && typeof snapshot.cognitive === 'object') {
        recordMetric('COGNITIVE', 'semantic_coverage_pct', snapshot.cognitive.semanticCoveragePct, '%', null);
        recordMetric('COGNITIVE', 'bitemporal_active_edges', snapshot.cognitive.bitemporalActiveEdges, 'edges', null);
      }

      // 4. Incident lifecycle diffing
      const incomingList = Array.isArray(snapshot.incidents) ? snapshot.incidents : [];
      const incomingMap = new Map();
      for (const inc of incomingList) {
        if (!inc || !inc.incident_id) continue;
        incomingMap.set(String(inc.incident_id), inc);
      }

      const openRows = db.prepare(`SELECT incident_id, subsystem, component, severity, title, hit_count, first_seen_at FROM incidents WHERE state = 'open'`).all();
      const openMap = new Map(openRows.map((r) => [r.incident_id, r]));

      const upsertInc = db.prepare(
        `INSERT INTO incidents (incident_id, subsystem, component, severity, code, title, impact, evidence_ref, state, first_seen_at, last_seen_at, resolved_at, hit_count, meta_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL, 1, ?)
         ON CONFLICT(incident_id) DO UPDATE SET
           severity = excluded.severity,
           title = excluded.title,
           impact = excluded.impact,
           evidence_ref = excluded.evidence_ref,
           state = 'open',
           first_seen_at = CASE WHEN incidents.state = 'resolved' THEN excluded.first_seen_at ELSE incidents.first_seen_at END,
           last_seen_at = excluded.last_seen_at,
           resolved_at = NULL,
           hit_count = CASE WHEN incidents.state = 'resolved' THEN 1 ELSE incidents.hit_count + 1 END,
           meta_json = excluded.meta_json`,
      );

      for (const [id, inc] of incomingMap.entries()) {
        const wasOpen = openMap.has(id);
        upsertInc.run(
          id,
          String(inc.subsystem || 'PULSE').toUpperCase(),
          inc.component ? String(inc.component) : null,
          String(inc.severity || 'warn'),
          String(inc.code || 'unknown'),
          String(inc.title || id).slice(0, 240),
          String(inc.impact || '').slice(0, 400),
          inc.evidence_ref ? String(inc.evidence_ref).slice(0, 240) : null,
          ts,
          ts,
          inc.meta ? JSON.stringify(inc.meta) : null,
        );
        if (!wasOpen) {
          incidentsOpened += 1;
          recordAuditEvent({
            ts,
            subsystem: inc.subsystem || 'PULSE',
            kind: 'incident_opened',
            actor: 'pulse-collector',
            summary: `[${inc.severity || 'warn'}] ${inc.title || id}`,
            detail: { incident_id: id, component: inc.component || null, impact: inc.impact || '' },
            ref: `incident:${id}`,
          });
        }
      }

      const resolveStmt = db.prepare(
        `UPDATE incidents SET state = 'resolved', resolved_at = ? WHERE incident_id = ? AND state = 'open'`,
      );
      for (const [id, oldRow] of openMap.entries()) {
        if (!incomingMap.has(id)) {
          resolveStmt.run(ts, id);
          incidentsResolved += 1;
          const durMin = Math.max(0, Math.round((ts - oldRow.first_seen_at) / 60_000));
          recordAuditEvent({
            ts,
            subsystem: oldRow.subsystem,
            kind: 'incident_resolved',
            actor: 'pulse-collector',
            summary: `已恢复：${oldRow.title}（持续 ${durMin} 分钟）`,
            detail: { incident_id: id, durationMin: durMin, hitCount: oldRow.hit_count },
            ref: `incident:${id}`,
          });
        }
      }

      // 5. Save service fingerprints & last collection metadata
      setMeta('service_fingerprints', { ...prevServices, ...nextServices }, ts);
      setMeta('last_collection', { ts, samplesInserted, incidentsOpened, incidentsResolved, restartsDetected }, ts);

      // 6. Retention pruning
      const rawCutoff = ts - rawDays * 86400_000;
      const hourlyCutoff = ts - hourlyDays * 86400_000;
      const auditCutoff = ts - auditDays * 86400_000;
      const incCutoff = ts - resolvedIncidentDays * 86400_000;

      db.prepare('DELETE FROM metric_samples WHERE ts < ?').run(rawCutoff);
      db.prepare('DELETE FROM metric_hourly WHERE hour_ts < ?').run(hourlyCutoff);
      db.prepare('DELETE FROM audit_events WHERE ts < ?').run(auditCutoff);
      db.prepare(`DELETE FROM incidents WHERE state = 'resolved' AND resolved_at IS NOT NULL AND resolved_at < ?`).run(incCutoff);

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }

    return { ts, samplesInserted, incidentsOpened, incidentsResolved, restartsDetected };
  }

  function queryTimeseries({ subsystem, metric = null, rangeHours = 24, bucket = 'auto', nowMs = Date.now() } = {}) {
    const sub = String(subsystem || '').toUpperCase();
    const hours = Math.max(1, Math.min(24 * 90, Number(rangeHours) || 24));
    const since = nowMs - hours * 3600_000;
    const useHourly = bucket === 'hourly' || (bucket === 'auto' && hours > 48);

    if (useHourly) {
      const sql = metric
        ? `SELECT hour_ts AS ts, metric, avg_val AS value, min_val AS minVal, max_val AS maxVal, last_val AS lastVal, samples, unit
           FROM metric_hourly WHERE subsystem = ? AND metric = ? AND hour_ts >= ? ORDER BY hour_ts ASC`
        : `SELECT hour_ts AS ts, metric, avg_val AS value, min_val AS minVal, max_val AS maxVal, last_val AS lastVal, samples, unit
           FROM metric_hourly WHERE subsystem = ? AND hour_ts >= ? ORDER BY metric ASC, hour_ts ASC`;
      const rows = metric ? db.prepare(sql).all(sub, String(metric), since) : db.prepare(sql).all(sub, since);
      return { subsystem: sub, bucket: 'hourly', rangeHours: hours, series: groupSeries(rows) };
    }

    const sql = metric
      ? `SELECT ts, metric, value, unit, state FROM metric_samples WHERE subsystem = ? AND metric = ? AND ts >= ? ORDER BY ts ASC`
      : `SELECT ts, metric, value, unit, state FROM metric_samples WHERE subsystem = ? AND ts >= ? ORDER BY metric ASC, ts ASC`;
    const rows = metric ? db.prepare(sql).all(sub, String(metric), since) : db.prepare(sql).all(sub, since);
    return { subsystem: sub, bucket: 'raw', rangeHours: hours, series: groupSeries(rows) };
  }

  function groupSeries(rows) {
    const byMetric = {};
    for (const r of rows) {
      if (!byMetric[r.metric]) {
        byMetric[r.metric] = { metric: r.metric, unit: r.unit || null, points: [] };
      }
      const pt = { ts: r.ts, value: r.value };
      if (r.minVal !== undefined) pt.min = r.minVal;
      if (r.maxVal !== undefined) pt.max = r.maxVal;
      if (r.state !== undefined && r.state !== null) pt.state = r.state;
      byMetric[r.metric].points.push(pt);
    }
    return byMetric;
  }

  function queryIncidents({ subsystem = null, state = 'all', limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 50));
    const where = [];
    const args = [];
    if (subsystem) {
      where.push('subsystem = ?');
      args.push(String(subsystem).toUpperCase());
    }
    if (state && state !== 'all') {
      where.push('state = ?');
      args.push(String(state));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = db.prepare(
      `SELECT incident_id, subsystem, component, severity, code, title, impact, evidence_ref, state, first_seen_at, last_seen_at, resolved_at, hit_count, meta_json
       FROM incidents ${clause}
       ORDER BY CASE WHEN state = 'open' THEN 0 ELSE 1 END, last_seen_at DESC
       LIMIT ?`,
    ).all(...args, lim);
    const nowMs = Date.now();
    return rows.map((r) => ({
      incident_id: r.incident_id,
      subsystem: r.subsystem,
      component: r.component,
      severity: r.severity,
      code: r.code,
      title: r.title,
      impact: r.impact,
      evidence_ref: r.evidence_ref,
      state: r.state,
      firstSeenAt: new Date(r.first_seen_at).toISOString(),
      lastSeenAt: new Date(r.last_seen_at).toISOString(),
      resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
      durationSec: Math.max(0, Math.round(((r.resolved_at || nowMs) - r.first_seen_at) / 1000)),
      hitCount: r.hit_count,
      meta: r.meta_json ? safeJson(r.meta_json) : null,
    }));
  }

  function queryAudit({ subsystem = null, kind = null, rangeHours = 168, limit = 100, nowMs = Date.now() } = {}) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 100));
    const hours = Math.max(1, Math.min(24 * 90, Number(rangeHours) || 168));
    const since = nowMs - hours * 3600_000;
    const where = ['ts >= ?'];
    const args = [since];
    if (subsystem) {
      where.push('subsystem = ?');
      args.push(String(subsystem).toUpperCase());
    }
    if (kind) {
      where.push('kind = ?');
      args.push(String(kind));
    }
    const rows = db.prepare(
      `SELECT id, ts, subsystem, kind, actor, summary, detail_json, ref
       FROM audit_events
       WHERE ${where.join(' AND ')}
       ORDER BY ts DESC, id DESC
       LIMIT ?`,
    ).all(...args, lim);
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      at: new Date(r.ts).toISOString(),
      subsystem: r.subsystem,
      kind: r.kind,
      actor: r.actor,
      summary: r.summary,
      detail: r.detail_json ? safeJson(r.detail_json) : null,
      ref: r.ref,
    }));
  }

  function getDiskGrowthForecast(nowMs = Date.now()) {
    const since = nowMs - 7 * 86400_000;
    const rows = db.prepare(
      `SELECT hour_ts AS ts, last_val AS val FROM metric_hourly
       WHERE subsystem = 'HOST' AND metric = 'disk_used_gb' AND hour_ts >= ?
       ORDER BY hour_ts ASC`,
    ).all(since);
    if (rows.length < 4) return { available: false, reason: 'insufficient_history', points: rows.length };
    const first = rows[0];
    const last = rows[rows.length - 1];
    const dtDays = (last.ts - first.ts) / 86400_000;
    if (dtDays < 0.25) return { available: false, reason: 'window_too_short', points: rows.length };
    const gbPerDay = (last.val - first.val) / dtDays;
    return {
      available: true,
      points: rows.length,
      windowDays: Number(dtDays.toFixed(2)),
      gbPerDay: Number(gbPerDay.toFixed(3)),
    };
  }

  function getHistorySpanHours() {
    try {
      const r = db.prepare('SELECT MIN(ts) AS minTs, MAX(ts) AS maxTs FROM metric_samples').get();
      const h = db.prepare('SELECT MIN(hour_ts) AS minH, MAX(hour_ts) AS maxH FROM metric_hourly').get();
      const mins = [r?.minTs, h?.minH].filter((x) => Number.isFinite(Number(x)) && Number(x) > 0);
      const maxs = [r?.maxTs, h?.maxH].filter((x) => Number.isFinite(Number(x)) && Number(x) > 0);
      if (!mins.length || !maxs.length) return 0;
      return Math.max(0, (Math.max(...maxs) - Math.min(...mins)) / 3600_000);
    } catch {
      return 0;
    }
  }

  function attachDiagnosisToIncident(signalOrIncidentId, diagnosisCard) {
    if (readonly || !signalOrIncidentId || !diagnosisCard) return false;
    try {
      const rows = db.prepare(
        `SELECT incident_id, meta_json FROM incidents WHERE state = 'open' AND (incident_id = ? OR subsystem = ?) ORDER BY last_seen_at DESC LIMIT 3`,
      ).all(String(signalOrIncidentId), String(diagnosisCard.subsystem || '').toUpperCase());
      if (!rows.length) return false;
      const target = rows.find((r) => r.incident_id === signalOrIncidentId) || rows[0];
      const existing = target.meta_json ? (safeJson(target.meta_json) || {}) : {};
      const nextMeta = { ...existing, diagnosis: diagnosisCard };
      db.prepare('UPDATE incidents SET meta_json = ? WHERE incident_id = ?')
        .run(JSON.stringify(nextMeta), target.incident_id);
      return true;
    } catch {
      return false;
    }
  }

  function getStoreStats() {
    let dbBytes = 0;
    let walBytes = 0;
    try { dbBytes = fs.statSync(dbPath).size; } catch { /* ignore */ }
    try { walBytes = fs.statSync(`${dbPath}-wal`).size; } catch { /* ignore */ }
    const rawCount = db.prepare('SELECT COUNT(*) AS c FROM metric_samples').get().c;
    const hourlyCount = db.prepare('SELECT COUNT(*) AS c FROM metric_hourly').get().c;
    const openInc = db.prepare(`SELECT COUNT(*) AS c FROM incidents WHERE state = 'open'`).get().c;
    const totalInc = db.prepare('SELECT COUNT(*) AS c FROM incidents').get().c;
    const auditCount = db.prepare('SELECT COUNT(*) AS c FROM audit_events').get().c;
    return {
      dbMB: Number((dbBytes / 1048576).toFixed(2)),
      walMB: Number((walBytes / 1048576).toFixed(2)),
      rawSamples: rawCount,
      hourlySamples: hourlyCount,
      openIncidents: openInc,
      totalIncidents: totalInc,
      auditEvents: auditCount,
      lastCollection: getMeta('last_collection'),
    };
  }

  return {
    db,
    close,
    getMeta,
    setMeta,
    recordAuditEvent,
    recordCollection,
    queryTimeseries,
    queryIncidents,
    queryAudit,
    getDiskGrowthForecast,
    getStoreStats,
    getHistorySpanHours,
    attachDiagnosisToIncident,
  };
}

function safeJson(str) {
  try { return JSON.parse(str); } catch { return null; }
}
