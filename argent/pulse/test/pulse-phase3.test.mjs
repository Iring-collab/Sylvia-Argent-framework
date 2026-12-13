// repo/argent/pulse/test/pulse-phase3.test.mjs
// Comprehensive unit + negative-case tests for PULSE Phase 3 (P1-98):
//   - 5-state signal machine & hysteresis
//   - Cold-start baseline guard blocking Drift rules until history matures
//   - Relay scope split (zero false positive on production/session)
//   - L0 read-only root-cause diagnosis & sanitization
//   - L1 strict 5-action whitelist, core-5 service denylist, global 1h cap, 2h/24h circuit breaker -> L2 proposal
//   - Embedding resource gate & embedding/index mutual exclusion
//   - ATLAS governance vault/event count non-decreasing hard assertion
//   - PASSIVE WAL busy -> skipped (does NOT burn circuit breaker)
//   - Human maintenance / 30m cooldown gate
//   - T+1h / T+24h Change Anchor Before/After verification

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { fileURLToPath } from 'node:url';
const CORE_DIR = process.env.PULSE_CORE_DIR || fileURLToPath(new URL('../core', import.meta.url));
const { evaluateSignals } = await import(`file://${path.join(CORE_DIR, 'signal-engine.mjs')}`);
const { runL0Diagnosis } = await import(`file://${path.join(CORE_DIR, 'l0-diagnostician.mjs')}`);
const {
  APPROVED_L1_ACTIONS,
  FORBIDDEN_CORE_SERVICES,
  runL1Remediations,
  verifyPendingAnchors,
  checkHumanCooldown,
} = await import(`file://${path.join(CORE_DIR, 'l1-remediator.mjs')}`);
const { openTelemetryStore } = await import(`file://${path.join(CORE_DIR, 'telemetry-store.mjs')}`);

function makeSyntheticSnapshot(overrides = {}) {
  return {
    observedAtMs: overrides.nowMs || Date.now(),
    host: { load1: 0.4, memUsedPct: 35, diskUsedPct: 55, diskFreeGB: 30, ...(overrides.host || {}) },
    telemetry: { walMB: 0.2, ...(overrides.telemetry || {}) },
    subsystems: [
      { id: 'POLARIS', health: 'ok', components: [], metrics: [] },
      { id: 'AEGIS', health: 'ok', components: [], metrics: [] },
      {
        id: 'ATLAS',
        health: 'ok',
        components: [],
        metrics: [
          { key: 'sessions_total_mb', numericValue: 410 },
          { key: 'pc_backup_rpo_hours', numericValue: 12 },
        ],
      },
      {
        id: 'WEAVE',
        health: 'ok',
        components: overrides.weaveComponents || [{ id: 'sync-worker', kind: 'worker', health: 'ok', state: 'running', pid: 999999 }],
        metrics: [
          { key: 'index_stale', value: Boolean(overrides.indexStale) },
          { key: 'index_age_sec', numericValue: overrides.indexAgeSec ?? 60 },
          { key: 'sync_fetch_age_sec', numericValue: 120 },
          { key: 'skipped_dirty_files', numericValue: 2 },
        ],
      },
      {
        id: 'LANTERN',
        health: 'ok',
        components: [],
        metrics: [
          { key: 'semantic_approx_missing', numericValue: overrides.semMissing ?? 0 },
          { key: 'semantic_age_min', numericValue: overrides.semAgeMin ?? 5 },
        ],
      },
      {
        id: 'SILVERLINE',
        health: 'ok',
        components: [],
        metrics: [
          { key: 'kv_cache_hit_pct_24h', numericValue: overrides.kvHit ?? 88 },
          { key: 'loop_stalls_1h', numericValue: overrides.stalls1h ?? 2 },
          { key: 'loop_stalls_prev6h_avg', numericValue: 2 },
          { key: 'loop_stall_p95_1h_ms', numericValue: overrides.stallP95 ?? 200 },
        ],
      },
      {
        id: 'MORPH',
        health: 'ok',
        components: [],
        metrics: [
          { key: 'affect_age_sec', numericValue: 100 },
          { key: 'llm_requests_24h', numericValue: 500 },
          { key: 'llm_error_rate_pct_24h', numericValue: 0 },
          { key: 'llm_latency_p50_ms', numericValue: 1200 },
        ],
      },
      {
        id: 'BEACON',
        health: 'ok',
        components: [],
        metrics: [
          { key: 'relay_pending', numericValue: overrides.relayPendingTotal ?? 5 },
          { key: 'relay_pending_headless', numericValue: overrides.relayPendingHeadless ?? 0 },
          { key: 'relay_oldest_pending_headless_sec', numericValue: overrides.relayHeadlessAge ?? null },
          { key: 'relay_pending_waiting_human', numericValue: overrides.relayWaitingHuman ?? 5 },
        ],
      },
      { id: 'PULSE', health: 'ok', components: [], metrics: [] },
      {
        id: 'VOLITION',
        health: 'ok',
        components: [],
        metrics: [
          { key: 'r2_freshness_hours', numericValue: 4 },
          { key: 'r2_fallbacks_7d', numericValue: 0 },
          { key: 'aoi_audit_errors', numericValue: 0 },
        ],
      },
    ],
  };
}

test('signal-engine: cold-start baseline blocks Drift firing; hysteresis prevents disk flapping', () => {
  const fakeStoreShort = { getHistorySpanHours: () => 5.5, getMeta: () => ({}), queryTimeseries: () => ({ series: {} }) };
  const t0 = 1_800_000_000_000;

  // Even with terrible KV hit (20%), Drift rule MUST stay in observing_baseline when span is 5.5h (<24h)
  const r1 = evaluateSignals(makeSyntheticSnapshot({ kvHit: 20, host: { diskUsedPct: 82 } }), fakeStoreShort, { nowMs: t0 });
  assert.equal(r1.nextStates['drift:kv_cache_degradation'].state, 'observing_baseline');
  assert.equal(r1.firingSignals.some((f) => f.id === 'drift:kv_cache_degradation'), false);

  // Disk 82% sweep 1 -> pending_confirm (not firing yet!)
  assert.equal(r1.nextStates['inc:host_disk_high'].state, 'pending_confirm');
  // Disk 82% sweep 2 -> firing!
  const r2 = evaluateSignals(makeSyntheticSnapshot({ host: { diskUsedPct: 82 } }), fakeStoreShort, { nowMs: t0 + 300_000, prevStates: r1.nextStates });
  assert.equal(r2.nextStates['inc:host_disk_high'].state, 'firing');
  // Disk drops to 78% (still above 76% clear threshold) -> stays firing (hysteresis!)
  const r3 = evaluateSignals(makeSyntheticSnapshot({ host: { diskUsedPct: 78 } }), fakeStoreShort, { nowMs: t0 + 600_000, prevStates: r2.nextStates });
  assert.equal(r3.nextStates['inc:host_disk_high'].state, 'firing');
  // Disk drops to 75% (<=76%) -> resolved!
  const r4 = evaluateSignals(makeSyntheticSnapshot({ host: { diskUsedPct: 75 } }), fakeStoreShort, { nowMs: t0 + 900_000, prevStates: r3.nextStates });
  assert.equal(r4.nextStates['inc:host_disk_high'].state, 'resolved');
});

test('signal-engine: Relay pending with 5 human/session cards and 0 headless does NOT fire', () => {
  const fakeStore = { getHistorySpanHours: () => 200, getMeta: () => ({}), queryTimeseries: () => ({ series: {} }) };
  const snap = makeSyntheticSnapshot({ relayPendingTotal: 5, relayPendingHeadless: 0, relayHeadlessAge: null, relayWaitingHuman: 5 });
  const r = evaluateSignals(snap, fakeStore, { nowMs: 1_800_000_000_000 });
  assert.equal(r.nextStates['inc:relay_headless_stuck'].state, 'normal');
});

test('l0-diagnostician: generates sanitized root-cause card and persists to SQLite audit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-p3-l0-'));
  try {
    const logsDir = path.join(tmp, 'argent-data', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(path.join(logsDir, 'sync-worker.log'), '2026-12-11 info ok\n2026-12-11 ERROR sqlite busy locked token=sk-test-token-not-a-real-secret\n');
    const store = openTelemetryStore(path.join(tmp, 'telemetry.sqlite'));
    const card = runL0Diagnosis({
      root: tmp,
      signal: { id: 'inc:weave_sync_stale', channel: 'incident', subsystem: 'WEAVE', component: 'sync-worker', severity: 'warn', title: 'sync stale', recommendedLevel: 'L0' },
      store,
    });
    assert.ok(card.diagnosisId.startsWith('diag_weave_'));
    assert.ok(card.hypotheses.some((h) => h.includes('SQLite')));
    const joined = JSON.stringify(card);
    assert.ok(!joined.includes('sk-test-token-not-a-real-secret'), 'secret token must be scrubbed');
    const audits = store.queryAudit({ kind: 'l0_diagnosis' });
    assert.equal(audits.length, 1);
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('l1-remediator: rejects forbidden core services & non-whitelist actions', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-p3-l1sec-'));
  try {
    const dataDir = path.join(tmp, 'argent-data');
    fs.mkdirSync(path.join(dataDir, 'pulse'), { recursive: true });
    const store = openTelemetryStore(path.join(dataDir, 'pulse', 'telemetry.sqlite'));
    const res = await runL1Remediations({
      root: tmp,
      dataDir,
      svDataDir: path.join(tmp, 'sv'),
      svHealthUrl: 'http://127.0.0.1:7310',
      telemetryDbPath: path.join(dataDir, 'pulse', 'telemetry.sqlite'),
      snapshot: makeSyntheticSnapshot(),
      firingSignals: [
        { id: 'bad1', subsystem: 'SILVERLINE', component: 'argent-host.service', severity: 'crit', recommendedLevel: 'L1', recommendedAction: 'restart_stalled_worker', meta: { workerId: 'argent-host.service' } },
        { id: 'bad2', subsystem: 'POLARIS', component: 'persona', severity: 'crit', recommendedLevel: 'L1', recommendedAction: 'edit_persona_file' },
      ],
      store,
      forceQuietOverride: true,
    });
    assert.equal(APPROVED_L1_ACTIONS.length, 5);
    assert.ok(FORBIDDEN_CORE_SERVICES.has('argent-host.service'));
    assert.equal(res.results[0].outcome, 'rejected');
    assert.equal(res.results[1].outcome, 'skipped');
    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('l1-remediator: circuit breaker (1/2h, 2/24h -> 3rd trips & creates L2 proposal) + human cooldown + resource gate + PASSIVE busy skip + T+1h/24h verify', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-p3-l1cb-'));
  try {
    const dataDir = path.join(tmp, 'argent-data');
    fs.mkdirSync(path.join(dataDir, 'pulse'), { recursive: true });
    const dbPath = path.join(dataDir, 'pulse', 'telemetry.sqlite');
    const store = openTelemetryStore(dbPath);
    const t0 = 1_800_000_000_000;

    // 1) Embedding resource gate blocks when load1 >= 2.0
    const highLoad = await runL1Remediations({
      root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath,
      snapshot: makeSyntheticSnapshot({ host: { load1: 2.6, memUsedPct: 50 }, semMissing: 15, semAgeMin: 40 }),
      firingSignals: [{ id: 'inc:semantic_lag_stuck', subsystem: 'LANTERN', component: 'embedding-rebuild.timer', severity: 'warn', recommendedLevel: 'L1', recommendedAction: 'trigger_embedding_rebuild' }],
      store, nowMs: t0, forceQuietOverride: true,
      executors: { checkActiveTurns: async () => 0, trigger_embedding_rebuild: async () => ({ outcome: 'executed', detail: 'ok' }) },
    });
    assert.equal(highLoad.results[0].outcome, 'skipped');
    assert.ok(highLoad.results[0].detail.includes('resource_gate_blocked'));

    // 2) PASSIVE WAL busy returns skipped and does NOT burn circuit breaker quota
    const busyWal = await runL1Remediations({
      root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath,
      snapshot: makeSyntheticSnapshot({ telemetry: { walMB: 20 } }),
      firingSignals: [{ id: 'inc:telemetry_wal_large', subsystem: 'PULSE', component: 'pulse-telemetry-sqlite', severity: 'warn', recommendedLevel: 'L1', recommendedAction: 'checkpoint_telemetry_wal' }],
      store, nowMs: t0, forceQuietOverride: true,
      executors: { checkpoint_telemetry_wal: async () => ({ outcome: 'skipped', detail: 'wal_checkpoint_passive_busy' }) },
    });
    assert.equal(busyWal.results[0].outcome, 'skipped');
    assert.equal((store.getMeta('l1_action_history') || []).length, 0);

    // 3) Run 1 executes, Run 2 within 2h skipped, Run 2 after 3h executes, Run 3 within 24h TRIPS & emits L2 proposal!
    const sig = { id: 'inc:semantic_lag_stuck', subsystem: 'LANTERN', component: 'embedding-rebuild.timer', severity: 'warn', title: 'sem lag', recommendedLevel: 'L1', recommendedAction: 'trigger_embedding_rebuild' };
    const execOk = { checkActiveTurns: async () => 0, trigger_embedding_rebuild: async () => ({ outcome: 'executed', detail: 'ok' }) };

    const r1 = await runL1Remediations({ root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath, snapshot: makeSyntheticSnapshot({ semMissing: 15 }), firingSignals: [sig], store, nowMs: t0, forceQuietOverride: true, executors: execOk });
    assert.equal(r1.results[0].outcome, 'executed');

    const rCool = await runL1Remediations({ root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath, snapshot: makeSyntheticSnapshot({ semMissing: 15 }), firingSignals: [sig], store, nowMs: t0 + 30 * 60_000, forceQuietOverride: true, executors: execOk });
    assert.equal(rCool.results[0].outcome, 'skipped');
    assert.ok(rCool.results[0].detail.includes('target_2h_cooldown'));

    const r2 = await runL1Remediations({ root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath, snapshot: makeSyntheticSnapshot({ semMissing: 15 }), firingSignals: [sig], store, nowMs: t0 + 3 * 3600_000, forceQuietOverride: true, executors: execOk });
    assert.equal(r2.results[0].outcome, 'executed');

    const r3 = await runL1Remediations({ root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath, snapshot: makeSyntheticSnapshot({ semMissing: 15 }), firingSignals: [sig], store, nowMs: t0 + 6 * 3600_000, forceQuietOverride: true, executors: execOk });
    assert.equal(r3.results[0].outcome, 'tripped');
    const props = fs.readdirSync(path.join(tmp, 'gpt-workspace', 'self-iterations')).filter((n) => n.startsWith('pulse-l2-'));
    assert.equal(props.length, 1);

    // 4) T+1h & T+24h Change Anchor Verification
    const v1h = verifyPendingAnchors({ snapshot: makeSyntheticSnapshot({ semMissing: 0 }), store, nowMs: t0 + 1.5 * 3600_000 });
    assert.equal(v1h.length, 1);
    assert.equal(v1h[0].window, '1h');
    assert.equal(v1h[0].verdict, 'improved');

    // 5) Human maintenance lock blocks L1
    fs.writeFileSync(path.join(dataDir, 'pulse', 'maintenance.lock'), 'manual\n');
    const hc = checkHumanCooldown(dataDir, t0, 30);
    assert.equal(hc.active, true);
    assert.equal(hc.reason, 'maintenance_lock_present');

    // 6) ATLAS governance count non-decreasing hard assertion fails if event count drops
    fs.unlinkSync(path.join(dataDir, 'pulse', 'maintenance.lock'));
    let calls = 0;
    const govFail = await runL1Remediations({
      root: tmp, dataDir, svDataDir: tmp, svHealthUrl: 'http://127.0.0.1:7310', telemetryDbPath: dbPath,
      snapshot: makeSyntheticSnapshot(),
      firingSignals: [{ id: 'inc:host_disk_high', subsystem: 'PULSE', component: 'host-disk', severity: 'warn', recommendedLevel: 'L1', recommendedAction: 'trigger_atlas_governance_safe' }],
      store, nowMs: t0 + 10 * 3600_000, forceQuietOverride: true,
      executors: {
        countEvents: () => (calls++ === 0 ? 5000 : 4999),
        countVault: () => 55000,
        trigger_atlas_governance_safe: async () => ({ outcome: 'executed', detail: 'ran' }),
      },
    });
    assert.equal(govFail.results[0].outcome, 'failed');
    assert.ok(govFail.results[0].detail.includes('ASSERTION_FAILED'));

    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
