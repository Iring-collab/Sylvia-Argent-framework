#!/usr/bin/env node
// repo/argent/pulse/core/collector-cli.mjs
// Unified PULSE collector CLI: runs single-sweep collection, writes SQLite WAL telemetry & atomic latest.json.
// Supports:
//   --run                 collect + persist to SQLite & latest.json
//   --dry-run             collect only, print JSON without mutating SQLite/files
//   --query-module <ID>   read latest module detail + 24h timeseries + incidents + audit
//   --query-timeseries    --subsystem <ID> [--metric <K>] [--hours 24]
//   --query-audit         [--subsystem <ID>] [--hours 168] [--limit 50]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolvePulseConfig } from './config.mjs';
import { openTelemetryStore } from './telemetry-store.mjs';
import { collectPulseSnapshot } from './collectors.mjs';
import { DEFAULT_SIGNAL_RULES, evaluateSignals } from './signal-engine.mjs';
import { ACP_WATCHDOG_SIGNAL_RULE, enrichSnapshotWithAcpWatchdog, maybeTriggerAcpWatchdogWake } from './acp-watchdog.mjs';
import { runL0Diagnosis } from './l0-diagnostician.mjs';
import { runL1Remediations, verifyPendingAnchors, buildVolitionLinkageBySubsystem } from './l1-remediator.mjs';
import { ingestPulseSnapshotToRsiQueue, buildRsiStatusSummary } from '../../volition/rsi/queue.mjs';
import { evaluateActiveRollouts, recordL1VerdictsToRsiLessons } from '../../volition/rsi/engine.mjs';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq > 2) {
        args[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          args[key] = next;
          i += 1;
        } else {
          args[key] = true;
        }
      }
    } else {
      args._.push(tok);
    }
  }
  return args;
}

function writeAtomicJson(targetPath, obj) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o750 });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o644 });
  fs.renameSync(tmp, targetPath);
}

function acquireLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o750 });
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o644);
    fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    // Check stale lock (> 120s)
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > 120_000) {
        fs.unlinkSync(lockPath);
        const fd = fs.openSync(lockPath, 'wx', 0o644);
        fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
        fs.closeSync(fd);
        return true;
      }
    } catch { /* ignore */ }
    return false;
  }
}

function releaseLock(lockPath) {
  try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
}

export async function runCollection(overrides = {}, { dryRun = false } = {}) {
  const cfg = resolvePulseConfig(overrides);
  if (dryRun) {
    const snap = await collectPulseSnapshot(overrides);
    try { await enrichSnapshotWithAcpWatchdog({ cfg, snapshot: snap, store: null, nowMs: snap.observedAtMs || Date.now(), dryRun: true }); } catch { /* non-fatal */ }
    return { ok: true, dryRun: true, snapshot: snap, persist: null };
  }

  if (!acquireLock(cfg.lockPath)) {
    return { ok: false, skipped: true, reason: 'collector_lock_busy' };
  }

  let store = null;
  let lockReleased = false;
  let acpWatchdogRes = null;
  let outResult = null;
  try {
    store = openTelemetryStore(cfg.telemetryDbPath, { readonly: false });
    const prevStats = store.getStoreStats();
    const diskForecast = store.getDiskGrowthForecast();
    const snapshot = await collectPulseSnapshot(overrides, { storeStats: prevStats, diskForecast });
    try {
      acpWatchdogRes = await enrichSnapshotWithAcpWatchdog({ cfg, snapshot, store, nowMs: snapshot.observedAtMs || Date.now(), dryRun: false });
    } catch { /* non-fatal */ }
    const persist = store.recordCollection(snapshot, { retention: cfg.retention });
    snapshot.telemetry = store.getStoreStats();

    // Phase 3 (P1-98): 5-state signal machine -> L0 read-only diagnosis -> L1 approved whitelist -> T+1h/24h verify
    const nowMs = snapshot.observedAtMs || Date.now();
    const signalEval = evaluateSignals(snapshot, store, { rules: [...DEFAULT_SIGNAL_RULES, ACP_WATCHDOG_SIGNAL_RULE], nowMs });
    store.setMeta('signal_engine_states', signalEval.nextStates, nowMs);

    const l0Diagnoses = [];
    for (const tr of signalEval.transitions) {
      if (tr.to === 'firing') {
        try {
          l0Diagnoses.push(runL0Diagnosis({ root: cfg.root, signal: tr, store, nowMs }));
        } catch { /* non-fatal */ }
      }
    }

    const l1Run = await runL1Remediations({
      root: cfg.root,
      dataDir: cfg.dataDir,
      svDataDir: cfg.svDataDir,
      svHealthUrl: cfg.svHealthUrl,
      telemetryDbPath: cfg.telemetryDbPath,
      snapshot,
      firingSignals: signalEval.firingSignals,
      store,
      nowMs,
      dryRun: Boolean(overrides.l1DryRun),
    });

    const verifiedAnchors = verifyPendingAnchors({ snapshot, store, nowMs });

    const volMap = buildVolitionLinkageBySubsystem({ snapshot, store, signalEval, root: cfg.root, nowMs });
    for (const sub of (snapshot.subsystems || [])) {
      if (volMap[sub.id]) sub.volition = volMap[sub.id];
    }

    snapshot.signalEngine = {
      historySpanHours: signalEval.historySpanHours,
      observingBaselineCount: signalEval.observingBaselineCount,
      firingCount: signalEval.firingSignals.length,
      firingSignals: signalEval.firingSignals.map((f) => ({
        id: f.id,
        channel: f.channel,
        subsystem: f.subsystem,
        component: f.component,
        severity: f.severity,
        revision: f.revision,
        title: f.title,
        recommendedLevel: f.recommendedLevel,
        recommendedAction: f.recommendedAction,
      })),
      transitionsCount: signalEval.transitions.length,
      l0DiagnosesCount: l0Diagnoses.length,
      l1Enabled: l1Run.enabled,
      l1Results: l1Run.results,
      verifiedAnchors,
    };

    // RSI Route A (P1-99): L1 verdicts -> meta-learning, L2 firing -> RSI queue, active L2-Auto rollouts -> T+1h/24h verify/rollback
    try {
      const l1Meta = recordL1VerdictsToRsiLessons(cfg.root, verifiedAnchors, nowMs);
      const rsiIngested = ingestPulseSnapshotToRsiQueue(cfg.root, snapshot, { nowMs });
      const rsiRollouts = evaluateActiveRollouts(cfg.root, { snapshot, store, nowMs });
      const rsiSummary = buildRsiStatusSummary(cfg.root, nowMs);
      snapshot.rsi = {
        ...rsiSummary,
        ingestedThisSweep: rsiIngested.length,
        rolloutActionsThisSweep: rsiRollouts.length,
        l1LessonsRecorded: l1Meta.length,
      };
      const volSub = (snapshot.subsystems || []).find((s) => s.id === 'VOLITION');
      if (volSub && volSub.volition) {
        volSub.volition.rsi = {
          mode: rsiSummary.mode,
          queuedCount: rsiSummary.queuedCount,
          monitoringCount: rsiSummary.monitoringCount,
          prReadyCount: rsiSummary.prReadyCount,
          autoApplied24h: rsiSummary.autoApplied24h,
          rolledBack24h: rsiSummary.rolledBack24h,
          lessonsCount: rsiSummary.lessonsCount,
        };
      }
    } catch { /* non-fatal: never interrupt PULSE telemetry */ }

    // Refresh storeStats & active incident durations after Phase 3 audit writes
    snapshot.telemetry = store.getStoreStats();
    snapshot.activeIncidentsHistory = store.queryIncidents({ state: 'open', limit: 50 });
    writeAtomicJson(cfg.latestSnapshotPath, snapshot);
    outResult = { ok: true, dryRun: false, snapshot, persist, signalEngine: snapshot.signalEngine };
  } finally {
    if (store) { store.close(); store = null; }
    releaseLock(cfg.lockPath);
    lockReleased = true;
  }
  if (lockReleased && outResult && acpWatchdogRes?.wakePlan?.shouldWake && !overrides.skipAcpWake) {
    try {
      outResult.acpWatchdogWake = await maybeTriggerAcpWatchdogWake({ cfg, wakePlan: acpWatchdogRes.wakePlan, dryRun: false });
    } catch { /* non-fatal */ }
  }
  return outResult;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const overrides = {};
  if (args.root) overrides.root = args.root;
  if (args['l1-dry-run']) overrides.l1DryRun = true;
  if (args['skip-acp-wake']) overrides.skipAcpWake = true;
  const cfg = resolvePulseConfig(overrides);

  if (args['query-timeseries']) {
    const store = openTelemetryStore(cfg.telemetryDbPath, { readonly: true });
    try {
      const data = store.queryTimeseries({
        subsystem: args.subsystem || 'HOST',
        metric: args.metric || null,
        rangeHours: Number(args.hours) || 24,
        bucket: args.bucket || 'auto',
      });
      process.stdout.write(JSON.stringify({ ok: true, ...data }, null, 2) + '\n');
    } finally { store.close(); }
    return;
  }

  if (args['query-audit']) {
    const store = openTelemetryStore(cfg.telemetryDbPath, { readonly: true });
    try {
      const incidents = store.queryIncidents({ subsystem: args.subsystem || null, state: args.state || 'all', limit: Number(args.limit) || 50 });
      const events = store.queryAudit({ subsystem: args.subsystem || null, kind: args.kind || null, rangeHours: Number(args.hours) || 168, limit: Number(args.limit) || 100 });
      process.stdout.write(JSON.stringify({ ok: true, incidents, events }, null, 2) + '\n');
    } finally { store.close(); }
    return;
  }

  if (args['query-module']) {
    const modId = String(args['query-module']).toUpperCase();
    const latest = JSON.parse(fs.readFileSync(cfg.latestSnapshotPath, 'utf8'));
    const mod = (latest.subsystems || []).find((s) => s.id === modId) || null;
    const store = openTelemetryStore(cfg.telemetryDbPath, { readonly: true });
    try {
      const ts24 = store.queryTimeseries({ subsystem: modId, rangeHours: Number(args.hours) || 24 });
      const incidents = store.queryIncidents({ subsystem: modId, state: 'all', limit: 30 });
      const audit = store.queryAudit({ subsystem: modId, rangeHours: 168, limit: 30 });
      process.stdout.write(JSON.stringify({ ok: Boolean(mod), module: mod, timeseries: ts24, incidents, audit }, null, 2) + '\n');
    } finally { store.close(); }
    return;
  }

  const dryRun = Boolean(args['dry-run']);
  const res = await runCollection(overrides, { dryRun });
  if (args.quiet) {
    process.stdout.write(JSON.stringify({
      ok: res.ok,
      dryRun: res.dryRun,
      skipped: res.skipped || false,
      collectMs: res.snapshot?.collectMs ?? null,
      summary: res.snapshot?.summary ?? null,
      incidentsCount: res.snapshot?.incidents?.length ?? 0,
      hygieneCount: res.snapshot?.hygiene?.length ?? 0,
      persist: res.persist || null,
    }) + '\n');
  } else {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  }
  if (!res.ok && !res.skipped) process.exitCode = 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`[pulse-collector] fatal: ${err?.stack || err}\n`);
    process.exitCode = 1;
  });
}
