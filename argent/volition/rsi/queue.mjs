// repo/argent/volition/rsi/queue.mjs
// RSI Route A (P1-99) · Candidate Queue, Immutable Experiment Ledger & Meta-Learning Lesson Store.
//
// Single authoritative runtime state directory: `<root>/argent-data/volition/rsi/` (0700).
// Files:
//   - config.json         : semi-auto limits & mode (pr-only | semi-auto)
//   - queue.json          : prioritized, deduplicated RSI candidate tasks
//   - experiments.jsonl   : append-only experiment audit ledger (hypothesis -> gate -> outcome -> T+1h/24h)
//   - lessons.json        : meta-learning index (subsystem/signal/file -> outcomes, lessons, auto->PR circuit lock)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { L2_AUTO_LIMITS } from './policy.mjs';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const CST_OFFSET_MS = 8 * HOUR_MS;

export const DEFAULT_RSI_CONFIG = Object.freeze({
  enabled: true,
  mode: 'semi-auto', // 'semi-auto' | 'pr-only'
  maxAutoPer24h: L2_AUTO_LIMITS.maxAutoPer24h,
  maxExperimentsPerDay: L2_AUTO_LIMITS.maxExperimentsPerDay,
  cooldownHoursAfterFail: 48,
  quietHoursCstStart: L2_AUTO_LIMITS.quietHoursCstStart,
  quietHoursCstEnd: L2_AUTO_LIMITS.quietHoursCstEnd,
  humanCooldownMinutes: L2_AUTO_LIMITS.humanCooldownMinutes,
  maxLoad1: L2_AUTO_LIMITS.maxLoad1,
  maxMemUsedPct: L2_AUTO_LIMITS.maxMemUsedPct,
});

export function cstDayKey(nowMs = Date.now()) {
  return new Date(nowMs + CST_OFFSET_MS).toISOString().slice(0, 10);
}

export function cstTimestamp(nowMs = Date.now()) {
  return `${new Date(nowMs + CST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ')} +08:00`;
}

export function isQuietHoursCst(nowMs, cfg = DEFAULT_RSI_CONFIG) {
  const d = new Date(nowMs + CST_OFFSET_MS);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  const start = Number.isFinite(Number(cfg.quietHoursCstStart)) ? Number(cfg.quietHoursCstStart) : 2;
  const end = Number.isFinite(Number(cfg.quietHoursCstEnd)) ? Number(cfg.quietHoursCstEnd) : 8.5;
  return h >= start && h < end;
}

export function ensureRsiDirs(root) {
  const rsiDir = path.join(root, 'argent-data', 'volition', 'rsi');
  const rollbacksDir = path.join(rsiDir, 'rollbacks');
  fs.mkdirSync(rsiDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(rollbacksDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(rsiDir, 0o700); } catch {}
  try { fs.chmodSync(rollbacksDir, 0o700); } catch {}
  return {
    rsiDir,
    rollbacksDir,
    configPath: path.join(rsiDir, 'config.json'),
    queuePath: path.join(rsiDir, 'queue.json'),
    experimentsPath: path.join(rsiDir, 'experiments.jsonl'),
    lessonsPath: path.join(rsiDir, 'lessons.json'),
    methodFeedbackPath: path.join(rsiDir, 'method-feedback.jsonl'),
  };
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, obj, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch {}
}

export function loadRsiConfig(root) {
  const { configPath } = ensureRsiDirs(root);
  const raw = readJsonSafe(configPath, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_RSI_CONFIG, configPath };
  }
  const mode = raw.mode === 'pr-only' ? 'pr-only' : 'semi-auto';
  return {
    ...DEFAULT_RSI_CONFIG,
    enabled: raw.enabled !== false,
    mode,
    maxAutoPer24h: Number.isFinite(Number(raw.maxAutoPer24h)) ? Math.max(0, Math.min(4, Number(raw.maxAutoPer24h))) : DEFAULT_RSI_CONFIG.maxAutoPer24h,
    maxExperimentsPerDay: Number.isFinite(Number(raw.maxExperimentsPerDay)) ? Math.max(1, Math.min(12, Number(raw.maxExperimentsPerDay))) : DEFAULT_RSI_CONFIG.maxExperimentsPerDay,
    cooldownHoursAfterFail: Number.isFinite(Number(raw.cooldownHoursAfterFail)) ? Math.max(1, Math.min(168, Number(raw.cooldownHoursAfterFail))) : DEFAULT_RSI_CONFIG.cooldownHoursAfterFail,
    quietHoursCstStart: Number.isFinite(Number(raw.quietHoursCstStart)) ? Number(raw.quietHoursCstStart) : DEFAULT_RSI_CONFIG.quietHoursCstStart,
    quietHoursCstEnd: Number.isFinite(Number(raw.quietHoursCstEnd)) ? Number(raw.quietHoursCstEnd) : DEFAULT_RSI_CONFIG.quietHoursCstEnd,
    humanCooldownMinutes: Number.isFinite(Number(raw.humanCooldownMinutes)) ? Math.max(5, Number(raw.humanCooldownMinutes)) : DEFAULT_RSI_CONFIG.humanCooldownMinutes,
    maxLoad1: Number.isFinite(Number(raw.maxLoad1)) ? Number(raw.maxLoad1) : DEFAULT_RSI_CONFIG.maxLoad1,
    maxMemUsedPct: Number.isFinite(Number(raw.maxMemUsedPct)) ? Number(raw.maxMemUsedPct) : DEFAULT_RSI_CONFIG.maxMemUsedPct,
    configPath,
  };
}

export function readQueue(root) {
  const { queuePath } = ensureRsiDirs(root);
  const data = readJsonSafe(queuePath, null);
  if (!data || !Array.isArray(data.items)) {
    return { schemaVersion: 1, updatedAt: null, items: [] };
  }
  return data;
}

export function writeQueue(root, queue) {
  const { queuePath } = ensureRsiDirs(root);
  writeJsonAtomic(queuePath, {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    items: Array.isArray(queue.items) ? queue.items.slice(-200) : [],
  });
}

export function readExperiments(root, limit = 200) {
  const { experimentsPath } = ensureRsiDirs(root);
  try {
    if (!fs.existsSync(experimentsPath)) return [];
    const lines = fs.readFileSync(experimentsPath, 'utf8').trim().split('\n').filter(Boolean);
    return lines
      .slice(-limit)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function appendExperiment(root, record) {
  const { experimentsPath } = ensureRsiDirs(root);
  fs.appendFileSync(experimentsPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(experimentsPath, 0o600); } catch {}
  return record;
}

export function readLessons(root) {
  const { lessonsPath } = ensureRsiDirs(root);
  const raw = readJsonSafe(lessonsPath, null);
  if (!raw || typeof raw !== 'object') {
    return {
      schemaVersion: 1,
      updatedAt: null,
      entries: [],
      fileRollbackStreaks: {},
      lockedToPrPaths: [],
    };
  }
  return {
    schemaVersion: 1,
    updatedAt: raw.updatedAt || null,
    entries: Array.isArray(raw.entries) ? raw.entries : [],
    fileRollbackStreaks: raw.fileRollbackStreaks && typeof raw.fileRollbackStreaks === 'object' ? raw.fileRollbackStreaks : {},
    lockedToPrPaths: Array.isArray(raw.lockedToPrPaths) ? raw.lockedToPrPaths : [],
  };
}

/**
 * Record an objective experiment or L1 verification outcome into the meta-learning store.
 * Automatically tracks consecutive rollbacks per file and locks repeatedly failing targets to L2-PR.
 */
export function recordLesson(root, {
  source = 'rsi_l2',
  experimentId = null,
  signalId = null,
  subsystem = 'VOLITION',
  targetPaths = [],
  verdict = 'unchanged', // 'improved' | 'unchanged' | 'worsened' | 'rolled_back' | 'rejected' | 'pr_ready'
  summary = '',
  lesson = '',
  beforeValue = null,
  afterValue = null,
  nowMs = Date.now(),
} = {}) {
  const { lessonsPath, methodFeedbackPath } = ensureRsiDirs(root);
  const store = readLessons(root);

  const entry = {
    id: `les_${crypto.randomBytes(4).toString('hex')}`,
    at: new Date(nowMs).toISOString(),
    atCST: cstTimestamp(nowMs),
    atMs: nowMs,
    source,
    experimentId,
    signalId,
    subsystem: String(subsystem || 'VOLITION').toUpperCase(),
    targetPaths: Array.isArray(targetPaths) ? targetPaths.filter(Boolean).slice(0, 8) : [],
    verdict,
    beforeValue,
    afterValue,
    summary: String(summary || '').slice(0, 260),
    lesson: String(lesson || '').slice(0, 400),
  };

  store.entries.push(entry);
  store.entries = store.entries.slice(-300);

  // Update per-file consecutive rollback streaks & automatic L2-Auto -> L2-PR circuit lock.
  const locked = new Set(store.lockedToPrPaths);
  for (const rel of entry.targetPaths) {
    if (verdict === 'rolled_back' || verdict === 'worsened') {
      const nextStreak = Number(store.fileRollbackStreaks[rel] || 0) + 1;
      store.fileRollbackStreaks[rel] = nextStreak;
      if (nextStreak >= L2_AUTO_LIMITS.consecutiveRollbacksToLockPr) {
        locked.add(rel);
      }
    } else if (verdict === 'improved') {
      store.fileRollbackStreaks[rel] = 0;
    }
  }
  store.lockedToPrPaths = [...locked].sort();
  store.updatedAt = new Date(nowMs).toISOString();

  writeJsonAtomic(lessonsPath, store);

  // Also append structured method-feedback row for VOLITION R2 / active-self consumption.
  try {
    fs.appendFileSync(methodFeedbackPath, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(methodFeedbackPath, 0o600);
  } catch {}

  return { entry, lockedToPrPaths: store.lockedToPrPaths };
}

export function getLockedToPrSet(root) {
  const store = readLessons(root);
  return new Set(store.lockedToPrPaths || []);
}

export function queryRelevantLessons(root, { subsystem = null, signalId = null, targetPaths = [], limit = 6 } = {}) {
  const store = readLessons(root);
  const pathSet = new Set(targetPaths || []);
  const scored = [];
  for (const e of store.entries) {
    let score = 0;
    if (signalId && e.signalId === signalId) score += 5;
    if (subsystem && e.subsystem === String(subsystem).toUpperCase()) score += 2;
    if (e.targetPaths?.some((p) => pathSet.has(p))) score += 4;
    if (e.verdict === 'rolled_back' || e.verdict === 'worsened' || e.verdict === 'rejected') score += 2;
    if (score > 0) scored.push({ score, entry: e });
  }
  scored.sort((a, b) => (b.score - a.score) || ((b.entry.atMs || 0) - (a.entry.atMs || 0)));
  return scored.slice(0, limit).map((x) => x.entry);
}

/**
 * Enqueue a candidate task with dedupe + failure/defer cooldown protection.
 */
export function enqueueCandidate(root, candidate, { nowMs = Date.now(), cooldownHours = 48 } = {}) {
  const queue = readQueue(root);
  const dedupeKey = String(candidate.dedupeKey || `${candidate.source}:${candidate.signalId || candidate.title}`).slice(0, 140);
  const cooldownMs = cooldownHours * HOUR_MS;

  const existing = queue.items.find((it) => it.dedupeKey === dedupeKey);
  if (existing) {
    // Active item already queued or running -> refresh lastSeen only.
    if (['queued', 'running', 'pr_ready', 'monitoring'].includes(existing.status)) {
      existing.lastSeenAt = new Date(nowMs).toISOString();
      existing.lastSeenMs = nowMs;
      existing.hitCount = (existing.hitCount || 1) + 1;
      writeQueue(root, queue);
      return { enqueued: false, reason: `already_${existing.status}`, item: existing };
    }
    // Recently deferred by planner due to insufficient evidence -> cool down 12h to avoid busy-looping.
    if (existing.status === 'deferred') {
      const age = nowMs - (existing.updatedAtMs || existing.createdAtMs || 0);
      if (age < 12 * HOUR_MS) {
        return { enqueued: false, reason: 'deferred_cooldown_active', item: existing };
      }
    }
    // Recently failed / rolled_back / rejected -> respect cooldown.
    if (['rolled_back', 'gate_failed', 'rejected'].includes(existing.status)) {
      const age = nowMs - (existing.updatedAtMs || existing.createdAtMs || 0);
      if (age < cooldownMs) {
        return { enqueued: false, reason: 'cooldown_active', item: existing };
      }
    }
    // Adopted recently -> do not spam for 24h.
    if (existing.status === 'adopted' && nowMs - (existing.updatedAtMs || 0) < DAY_MS) {
      return { enqueued: false, reason: 'recently_adopted', item: existing };
    }
  }

  const id = `rsi_${cstDayKey(nowMs).replace(/-/g, '')}_${crypto.randomBytes(3).toString('hex')}`;
  const item = {
    id,
    dedupeKey,
    source: String(candidate.source || 'pulse_l2'),
    signalId: candidate.signalId || null,
    subsystem: String(candidate.subsystem || 'VOLITION').toUpperCase(),
    component: candidate.component || null,
    severity: candidate.severity || 'warn',
    recommendedLevel: candidate.recommendedLevel || 'L2',
    priority: Number.isFinite(Number(candidate.priority)) ? Number(candidate.priority) : 50,
    title: String(candidate.title || 'RSI 自我改进候选').slice(0, 140),
    summary: String(candidate.summary || '').slice(0, 360),
    evidenceRef: candidate.evidenceRef || null,
    metricSpec: candidate.metricSpec || null,
    suggestedTargets: Array.isArray(candidate.suggestedTargets) ? candidate.suggestedTargets.slice(0, 6) : [],
    status: 'queued',
    hitCount: 1,
    createdAt: new Date(nowMs).toISOString(),
    createdAtCST: cstTimestamp(nowMs),
    createdAtMs: nowMs,
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    lastSeenAt: new Date(nowMs).toISOString(),
    lastSeenMs: nowMs,
    lastExperimentId: null,
  };

  // Replace stale terminal entry with same dedupeKey or push new.
  queue.items = queue.items.filter((it) => it.dedupeKey !== dedupeKey);
  queue.items.push(item);
  writeQueue(root, queue);
  return { enqueued: true, reason: 'queued', item };
}

export function updateQueueItem(root, itemId, patch, nowMs = Date.now()) {
  const queue = readQueue(root);
  const item = queue.items.find((it) => it.id === itemId);
  if (!item) return null;
  Object.assign(item, patch, {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
  });
  writeQueue(root, queue);
  return item;
}

export function pickNextQueuedCandidate(root) {
  const queue = readQueue(root);
  const eligible = queue.items.filter((it) => it.status === 'queued');
  if (!eligible.length) return null;
  eligible.sort((a, b) => (b.priority - a.priority) || ((a.createdAtMs || 0) - (b.createdAtMs || 0)));
  return eligible[0];
}

/**
 * Ingest PULSE Phase 3 firing L2/persistent signals + hygiene drifts + L2 proposals into RSI queue.
 */
export function ingestPulseSnapshotToRsiQueue(root, snapshot, { nowMs = Date.now() } = {}) {
  const cfg = loadRsiConfig(root);
  const ingested = [];
  if (!snapshot || typeof snapshot !== 'object') return ingested;

  const firing = Array.isArray(snapshot?.signalEngine?.firingSignals) ? snapshot.signalEngine.firingSignals : [];
  for (const sig of firing) {
    if (!sig || !sig.id) continue;
    const isL2 = sig.recommendedLevel === 'L2';
    const isPersistentL0Drift = sig.channel === 'drift' && sig.recommendedLevel === 'L0' && sig.severity !== 'info' && (sig.revision || 1) >= 2;
    if (!isL2 && !isPersistentL0Drift) continue;

    const metricMap = {
      'drift:kv_cache_degradation': { subsystem: 'SILVERLINE', key: 'kv_cache_hit_pct_24h', lowerIsBetter: false },
      'drift:loop_stall_surge': { subsystem: 'SILVERLINE', key: 'loop_stalls_1h', lowerIsBetter: true },
      'drift:llm_routing_degradation': { subsystem: 'MORPH', key: 'llm_error_rate_pct_24h', lowerIsBetter: true },
      'drift:disk_forecast_14d': { subsystem: 'PULSE', key: 'host_disk_used_pct', lowerIsBetter: true },
    };

    const res = enqueueCandidate(root, {
      dedupeKey: `pulse:${sig.id}`,
      source: isL2 ? 'pulse_l2_signal' : 'pulse_persistent_drift',
      signalId: sig.id,
      subsystem: sig.subsystem,
      component: sig.component || null,
      severity: sig.severity || 'warn',
      recommendedLevel: sig.recommendedLevel || 'L2',
      priority: isL2 ? 80 : 60,
      title: sig.title || sig.id,
      summary: `[PULSE ${sig.channel}/${sig.subsystem}] ${sig.title || sig.id} (rev ${sig.revision || 1})`,
      evidenceRef: `pulse:latest.json#${sig.id}@rev${sig.revision || 1}`,
      metricSpec: metricMap[sig.id] || null,
    }, { nowMs, cooldownHours: cfg.cooldownHoursAfterFail });
    if (res.enqueued) ingested.push(res.item);
  }

  const propDir = path.join(root, 'gpt-workspace', 'self-iterations');
  try {
    if (fs.existsSync(propDir)) {
      for (const name of fs.readdirSync(propDir)) {
        if (!name.startsWith('pulse-l2-') || !name.endsWith('.json')) continue;
        const p = readJsonSafe(path.join(propDir, name), null);
        if (!p || p.status !== 'proposed') continue;
        const res = enqueueCandidate(root, {
          dedupeKey: `proposal:${p.id}`,
          source: 'pulse_l1_circuit_escalation',
          signalId: p.signalId || null,
          subsystem: p.subsystem || 'PULSE',
          component: p.component || null,
          severity: p.severity || 'warn',
          recommendedLevel: 'L2',
          priority: 90,
          title: p.title || p.id,
          summary: p.reason || p.impact || '',
          evidenceRef: `gpt-workspace/self-iterations/${name}`,
        }, { nowMs, cooldownHours: cfg.cooldownHoursAfterFail });
        if (res.enqueued) ingested.push(res.item);
      }
    }
  } catch {}

  return ingested;
}

/**
 * Compute read-only RSI summary for PULSE snapshot, VOLITION active-self.json, and CLI --status.
 */
export function buildRsiStatusSummary(root, nowMs = Date.now()) {
  const cfg = loadRsiConfig(root);
  const queue = readQueue(root);
  const experiments = readExperiments(root, 200);
  const lessons = readLessons(root);

  const byStatus = {};
  for (const it of queue.items) {
    byStatus[it.status] = (byStatus[it.status] || 0) + 1;
  }

  const last24h = experiments.filter((e) => nowMs - (e.atMs || 0) <= DAY_MS);
  const autoApplied24h = last24h.filter((e) => e.delivery === 'l2_auto' && e.status === 'auto_applied').length;
  const rolledBack24h = last24h.filter((e) => e.status === 'rolled_back').length;
  const prReadyCount = queue.items.filter((it) => it.status === 'pr_ready').length;
  const monitoringCount = queue.items.filter((it) => it.status === 'monitoring').length;

  return {
    enabled: cfg.enabled,
    mode: cfg.mode,
    queuedCount: byStatus.queued || 0,
    monitoringCount,
    prReadyCount,
    totalQueueItems: queue.items.length,
    autoApplied24h,
    maxAutoPer24h: cfg.maxAutoPer24h,
    rolledBack24h,
    experimentsToday: new Set(experiments.filter((e) => e.day === cstDayKey(nowMs)).map((e) => e.experimentId)).size,
    maxExperimentsPerDay: cfg.maxExperimentsPerDay,
    lessonsCount: lessons.entries.length,
    lockedToPrPaths: lessons.lockedToPrPaths,
    recentExperiments: experiments.slice(-5).reverse().map((e) => ({
      experimentId: e.experimentId,
      candidateId: e.candidateId,
      signalId: e.signalId,
      subsystem: e.subsystem,
      delivery: e.delivery,
      status: e.status,
      atCST: e.atCST,
      summary: e.summary,
    })),
    recentLessons: lessons.entries.slice(-5).reverse().map((l) => ({
      id: l.id,
      atCST: l.atCST,
      subsystem: l.subsystem,
      signalId: l.signalId,
      verdict: l.verdict,
      lesson: l.lesson,
    })),
  };
}
