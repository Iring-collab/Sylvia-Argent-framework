/**
 * Drop-in Cloud Sensor: ARGENT PULSE Signal Bridge (`argent_pulse_signals`).
 *
 * Implements argent-host Option A (zero AOI engine DSL changes):
 * PULSE's 5-state signal machine evaluates all metric thresholds, hysteresis, and
 * baseline guards inside `argent-pulse-collector`. This lightweight sensor only
 * reads structured firing/tripped transitions from `argent-data/pulse/latest.json`
 * and emits standard event-driven `triggerKind` signals into `always-on-intent`:
 *   - `task:pulse_incident_firing` (warn/crit incidents only; skips info)
 *   - `task:pulse_drift_firing` (confirmed slow drifts after baseline warm-up)
 *
 * Zero PII / zero chat-content / zero secret exposure.
 */

import fs from 'node:fs';
import path from 'node:path';

const CST_OFFSET_MS = 8 * 3600 * 1000;
const EMIT_COOLDOWN_MS = 2 * 3600 * 1000;

export const meta = {
  sensorKey: 'argent_pulse_signals',
  label: 'ARGENT PULSE 急症/慢病信号桥接探针（零引擎改动事件合成）',
  domain: 'task',
  privacyNote: '仅读取 argent-data/pulse/latest.json 中的结构化 signalEngine 状态元数据，不读对话或私人原文',
  supportedTriggerKinds: [
    'task:pulse_incident_firing',
    'task:pulse_drift_firing',
  ],
  supportedTags: ['pulse_signal', 'pulse_incident', 'pulse_drift', 'host_health'],
  pollIntervalMs: 60_000,
  enabledByDefault: true,
};

function getRoot() {
  return process.env.ARGENT_ROOT || process.cwd();
}

function computeTimeBucketCST(nowMs = Date.now()) {
  const h = new Date(nowMs + CST_OFFSET_MS).getUTCHours();
  if (h < 6) return 'late_night';
  if (h < 12) return 'morning';
  if (h < 14) return 'noon';
  if (h < 18) return 'afternoon';
  if (h < 23) return 'evening';
  return 'late_night';
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch {}
}

export async function probe() {
  const root = getRoot();
  const latestPath = path.join(root, 'argent-data', 'pulse', 'latest.json');
  const snap = readJsonSafe(latestPath);
  if (!snap) return { available: false, liveSample: '未发现 argent-data/pulse/latest.json' };
  const se = snap.signalEngine || null;
  const firingCount = Array.isArray(se?.firingSignals) ? se.firingSignals.length : 0;
  const obsCount = se?.observingBaselineCount ?? 0;
  return {
    available: true,
    liveSample: `已连接 PULSE 信号总线（firing=${firingCount}, observingBaseline=${obsCount}, span=${se?.historySpanHours ?? 0}h）`,
  };
}

export async function poll(ctx) {
  const root = getRoot();
  const snap = readJsonSafe(path.join(root, 'argent-data', 'pulse', 'latest.json'));
  const se = snap && snap.signalEngine;
  if (!se || !Array.isArray(se.firingSignals)) return;

  const stateFile = path.join(ctx.stateDir || path.join(ctx.sensorsDir, '.state'), 'pulse_signals.json');
  const prev = readJsonSafe(stateFile) || { seenRevisions: {}, lastEmitByKey: {} };
  const seenRevisions = { ...(prev.seenRevisions || {}) };
  const lastEmitByKey = { ...(prev.lastEmitByKey || {}) };
  const nowMs = Date.now();
  const timeBucket = computeTimeBucketCST(nowMs);
  let dirty = false;

  for (const sig of se.firingSignals) {
    if (!sig || !sig.id) continue;
    // Never disturb fast-loop AOI for `info` severity items
    if (String(sig.severity || '').toLowerCase() === 'info') continue;

    const revKey = `${sig.id}@${sig.revision || 1}`;
    const lastAt = Number(lastEmitByKey[sig.id]) || 0;
    if (seenRevisions[sig.id] === revKey) continue;
    if (nowMs - lastAt < EMIT_COOLDOWN_MS) continue;

    const isDrift = sig.channel === 'drift';
    const triggerKind = isDrift ? 'task:pulse_drift_firing' : 'task:pulse_incident_firing';
    const emitted = ctx.emit({
      triggerKind,
      appName: 'pulse_signal_bus',
      appCategory: 'terminal',
      domain: 'task',
      signalTags: ['pulse_signal', isDrift ? 'pulse_drift' : 'pulse_incident', 'host_health'],
      rhythm: 'steady',
      dwellSec: isDrift ? 300 : 120,
      timeBucket,
      untrustedTitle: `[${sig.subsystem}] ${sig.title || sig.id} (${sig.recommendedLevel || 'L0'})`.slice(0, 140),
      nowMs,
    });
    if (emitted) {
      seenRevisions[sig.id] = revKey;
      lastEmitByKey[sig.id] = nowMs;
      dirty = true;
    }
  }

  if (dirty || !fs.existsSync(stateFile)) {
    writeJsonAtomic(stateFile, {
      seenRevisions,
      lastEmitByKey,
      updatedAt: new Date(nowMs).toISOString(),
    });
  }
}
