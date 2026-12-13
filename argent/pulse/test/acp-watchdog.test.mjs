// repo/argent/pulse/test/acp-watchdog.test.mjs
// Comprehensive unit & negative-case tests for P2-25 ACP Link Watchdog & Controlled Self-Wake Bridge.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ACP_WATCHDOG_SIGNAL_RULE,
  inspectAcpProcessTree,
  extractActiveAcpWork,
  evaluateAcpWatchdog,
  decideAcpWatchdogWake,
  buildAcpWakePrompt,
  enrichSnapshotWithAcpWatchdog,
  maybeTriggerAcpWatchdogWake,
} from '../core/acp-watchdog.mjs';
import { DEFAULT_SIGNAL_RULES, evaluateSignals } from '../core/signal-engine.mjs';
import { resolvePulseConfig } from '../core/config.mjs';

test('process-tree: isolates argent-host ACP children from old orphan opencode processes', () => {
  const svPid = 4054405;
  const processes = [
    { pid: svPid, ppid: 1, rssMB: 235.1, uptimeSec: 3600, args: '/path/to/home/.local/node/bin/node /path/to/argent-instance/argent-host/src/index.mjs' },
    { pid: 4067237, ppid: svPid, rssMB: 96.2, uptimeSec: 900, args: '/path/to/home/.opencode/bin/opencode acp' },
    { pid: 4067370, ppid: 4067237, rssMB: 207.1, uptimeSec: 899, args: '/path/to/home/.opencode/bin/opencode serve --stdio --port 0' },
    // Stale orphans from 3 days ago (NOT under svPid)
    { pid: 3976391, ppid: 1, rssMB: 74.5, uptimeSec: 250000, args: '/path/to/home/.opencode/bin/opencode serve --service' },
    { pid: 3950130, ppid: 3950093, rssMB: 80.6, uptimeSec: 250500, args: '/path/to/home/.opencode/bin/opencode auth login' },
    // Short-lived manual CLI (< 30m) should NOT be flagged as orphan yet
    { pid: 4100999, ppid: 3584455, rssMB: 40.0, uptimeSec: 60, args: '/path/to/home/.opencode/bin/opencode --version' },
  ];

  const tree = inspectAcpProcessTree(processes, svPid, { orphanMinUptimeSec: 1800 });
  assert.equal(tree.bridgePid, 4067237);
  assert.equal(tree.servePid, 4067370);
  assert.deepEqual(tree.treePids, [4067237, 4067370]);
  assert.equal(tree.treeRssMB, 303.3);
  assert.equal(tree.orphanCount, 2);
  assert.deepEqual(tree.orphanProcs.map((p) => p.pid), [3976391, 3950130]);
  assert.equal(tree.orphanRssMB, 155.1);
});

test('false-positive guard: idle_on_demand (connected=false) and 15m cached activeSessions=2 never fire', () => {
  const backendsData = {
    backends: [{ id: 'acp:opencode', kind: 'acp', connected: false, activeSessions: 2, pendingApprovals: 0 }],
    pendingApprovals: [],
    pulse: { backends: [{ id: 'acp:opencode', status: 'idle_on_demand' }] },
  };
  const delegatesData = {
    jobs: [{ jobId: 'del_finished', sessionId: 'sub_1', status: 'done', backendId: 'acp:opencode', ms: 12000, steps: 3 }],
  };
  const harnessData = { activeTurns: [] };

  const extracted = extractActiveAcpWork({ backendsData, harnessData, delegatesData });
  assert.equal(extracted.backendStatus, 'idle_on_demand');
  assert.equal(extracted.cachedSessions, 2);
  assert.equal(extracted.activeWork.length, 0);

  const tree = inspectAcpProcessTree([], 4054405);
  const evalRes = evaluateAcpWatchdog({
    activeWork: extracted.activeWork,
    backendStatus: extracted.backendStatus,
    backendConnected: false,
    svHealthy: true,
    tree,
    nowMs: 1_800_000_000_000,
  });
  assert.equal(evalRes.anomalies.length, 0);
});

test('false-positive guard: turn waiting on pendingApprovals never fires stall', () => {
  const backendsData = {
    backends: [{ id: 'acp:opencode', kind: 'acp', connected: true, activeSessions: 1, pendingApprovals: 1 }],
    pendingApprovals: [{ ticketId: 'apv_1', sessionId: 'sub_wait', backendId: 'acp:opencode' }],
    pulse: { pendingApprovalCount: 1, backends: [{ id: 'acp:opencode', status: 'online' }] },
  };
  const delegatesData = {
    jobs: [{ jobId: 'del_wait', sessionId: 'sub_wait', status: 'running', backendId: 'acp:opencode', ms: 900_000, steps: 2 }],
  };
  const extracted = extractActiveAcpWork({
    backendsData,
    harnessData: { activeTurns: [] },
    delegatesData,
    statFrameFn: () => ({ exists: true, size: 1024, mtimeMs: 1000 }),
  });
  assert.equal(extracted.activeWork.length, 1);
  assert.equal(extracted.activeWork[0].waitingApproval, true);

  const tree = { serveProcs: [{ pid: 5001 }], bridgeProcs: [{ pid: 5000 }], treePids: [5000, 5001] };
  const t0 = 1_800_000_000_000;
  const r1 = evaluateAcpWatchdog({
    activeWork: extracted.activeWork,
    backendStatus: 'online',
    backendConnected: true,
    svHealthy: true,
    tree,
    nowMs: t0,
    readProcIoFn: () => 50_000,
  });
  const r2 = evaluateAcpWatchdog({
    activeWork: extracted.activeWork,
    backendStatus: 'online',
    backendConnected: true,
    svHealthy: true,
    tree,
    prevState: { workObservations: r1.nextObservations },
    nowMs: t0 + 360_000,
    readProcIoFn: () => 50_000,
  });
  assert.equal(r2.anomalies.length, 0);
});

test('Rule A (N=1) & Rule B (N=2): detects mid-flight disconnect immediately and zombie stall on 2nd 5m sweep (immune to rapid polls & active IO)', () => {
  const t0 = 1_800_000_000_000;
  const runningJob = (ms, steps = 2, frameSize = 2048) => ([{
    workKey: 'job:del_42',
    kind: 'delegate',
    jobId: 'del_42',
    turnId: null,
    sessionId: 'sub_42',
    backendId: 'acp:opencode',
    model: 'google-ai-plan/gemini-4-carbon',
    elapsedMs: ms,
    steps,
    eventsCount: 0,
    waitingApproval: false,
    frameSize,
    frameMtimeMs: t0 - 60_000,
  }]);

  // 1) Rule A: running 45s, backend disconnected and 0 live child procs -> immediate N=1 anomaly
  const deadTree = { serveProcs: [], bridgeProcs: [], treePids: [] };
  const crashRes = evaluateAcpWatchdog({
    activeWork: runningJob(45_000),
    backendStatus: 'idle_on_demand',
    backendConnected: false,
    svHealthy: true,
    tree: deadTree,
    nowMs: t0,
  });
  assert.equal(crashRes.anomalies.length, 1);
  assert.equal(crashRes.anomalies[0].anomalyKind, 'acp_midflight_disconnect');

  // 2) Rule B: live child procs exist
  const liveTree = { serveProcs: [{ pid: 7002 }], bridgeProcs: [{ pid: 7001 }], treePids: [7001, 7002] };

  // Sweep 1 (baseline at 2m elapsed): 0 anomalies
  const s1 = evaluateAcpWatchdog({
    activeWork: runningJob(120_000),
    backendStatus: 'online',
    backendConnected: true,
    svHealthy: true,
    tree: liveTree,
    nowMs: t0,
    readProcIoFn: () => 100_000,
  });
  assert.equal(s1.anomalies.length, 0);

  // Manual rapid re-poll 15s later (<3m gap) with 0 IO: MUST NOT count as 2nd sweep
  const sRapid = evaluateAcpWatchdog({
    activeWork: runningJob(315_000),
    backendStatus: 'online',
    backendConnected: true,
    svHealthy: true,
    tree: liveTree,
    prevState: { workObservations: s1.nextObservations },
    nowMs: t0 + 15_000,
    readProcIoFn: () => 100_000,
  });
  assert.equal(sRapid.anomalies.length, 0);
  assert.equal(sRapid.nextObservations['job:del_42'].stagnantSweeps, 0);

  // Active thinking sweep (+5m, steps unchanged, frames unchanged, BUT /proc/io grew +64 KB): healthy, 0 anomalies!
  const sActiveIo = evaluateAcpWatchdog({
    activeWork: runningJob(420_000),
    backendStatus: 'online',
    backendConnected: true,
    svHealthy: true,
    tree: liveTree,
    prevState: { workObservations: s1.nextObservations },
    nowMs: t0 + 300_000,
    readProcIoFn: () => 165_536,
  });
  assert.equal(sActiveIo.anomalies.length, 0);
  assert.equal(sActiveIo.nextObservations['job:del_42'].stagnantSweeps, 0);

  // True zombie freeze (+5m more, 12m elapsed, steps unchanged, frames unchanged, IO grew only +128 bytes < 4KB) -> FIRES!
  const sStalled = evaluateAcpWatchdog({
    activeWork: runningJob(720_000),
    backendStatus: 'online',
    backendConnected: true,
    svHealthy: true,
    tree: liveTree,
    prevState: { workObservations: sActiveIo.nextObservations },
    nowMs: t0 + 600_000,
    readProcIoFn: () => 165_664,
  });
  assert.equal(sStalled.anomalies.length, 1);
  assert.equal(sStalled.anomalies[0].anomalyKind, 'acp_zombie_stall');
  assert.equal(sStalled.anomalies[0].ioDeltaBytes, 128);
});

test('wake bridge: enforces per-workKey dedupe, 2h global cooldown, CST quiet hours & anti-throw-back prompt', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-wd-wake-'));
  try {
    const cfg = resolvePulseConfig({ root: tmp });
    // 2026-12-13 06:00:00Z = 14:00 CST (daytime)
    const daytimeMs = Date.parse('2026-12-13T06:00:00Z');
    const anomalyA = [{
      anomalyKind: 'acp_zombie_stall',
      workKey: 'job:del_a',
      jobId: 'del_a',
      sessionId: 'sub_a',
      backendId: 'acp:opencode',
      model: 'google-ai-plan/gemini-4-carbon',
      elapsedMs: 600_000,
      steps: 1,
      ioDeltaBytes: 0,
      treePids: [7001, 7002],
      summary: 'ACP 任务 del_a 假死',
    }];

    const d1 = decideAcpWatchdogWake({ anomalies: anomalyA, prevWakeLedger: null, nowMs: daytimeMs });
    assert.equal(d1.shouldWake, true);

    let capturedWakePayload = null;
    const w1 = await maybeTriggerAcpWatchdogWake({
      cfg,
      wakePlan: {
        ...d1,
        statePath: path.join(cfg.pulseDir, 'acp-watchdog-state.json'),
        nextState: { wakeLedger: d1.ledger },
        nowMs: daytimeMs,
      },
      deps: {
        wakeFn: async (payload) => {
          capturedWakePayload = payload;
          return { ok: true, sessionId: 's_woken_1' };
        },
      },
    });
    assert.equal(w1.triggered, true);
    assert.equal(w1.ok, true);
    assert.ok(capturedWakePayload.text.includes('notify-telegram.mjs'));
    assert.ok(capturedWakePayload.text.includes('严禁修改 `argent-host/config.json`'));
    assert.ok(capturedWakePayload.text.includes('禁止把活抛回给 Owner'));

    const savedState = JSON.parse(fs.readFileSync(path.join(cfg.pulseDir, 'acp-watchdog-state.json'), 'utf8'));

    // Same workKey 3 hours later -> blocked by per-workKey dedupe
    const dSame = decideAcpWatchdogWake({
      anomalies: anomalyA,
      prevWakeLedger: savedState.wakeLedger,
      nowMs: daytimeMs + 3 * 3600_000,
    });
    assert.equal(dSame.shouldWake, false);
    assert.equal(dSame.reason, 'already_woken_for_work_key');

    // Different workKey 30 min later -> blocked by 2h global cooldown
    const anomalyB = [{ ...anomalyA[0], workKey: 'job:del_b', jobId: 'del_b' }];
    const dCooldown = decideAcpWatchdogWake({
      anomalies: anomalyB,
      prevWakeLedger: savedState.wakeLedger,
      nowMs: daytimeMs + 30 * 60_000,
    });
    assert.equal(dCooldown.shouldWake, false);
    assert.equal(dCooldown.reason, 'global_wake_cooldown');

    // Different workKey at 03:30 CST (19:30 UTC) after cooldown -> blocked by quiet hours
    const nightMs = Date.parse('2026-12-13T19:30:00Z');
    const dNight = decideAcpWatchdogWake({
      anomalies: anomalyB,
      prevWakeLedger: savedState.wakeLedger,
      nowMs: nightMs,
    });
    assert.equal(dNight.shouldWake, false);
    assert.equal(dNight.reason, 'quiet_hours_cst');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('snapshot enrichment + signal rule: injects BEACON ACP metrics, orphan hygiene & fires inc:acp_link_anomaly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-wd-snap-'));
  try {
    const cfg = resolvePulseConfig({ root: tmp });
    const makeBaseSnap = () => ({
      summary: { total: 10, ok: 10, degraded: 0 },
      incidents: [],
      hygiene: [],
      subsystems: [
        {
          id: 'SILVERLINE',
          health: 'ok',
          components: [{ id: 'argent-host.service', pid: 4000, health: 'ok' }],
          metrics: [],
          incidents: [],
        },
        { id: 'BEACON', health: 'ok', state: 'ok', legacyHealth: 'ok', components: [], metrics: [], incidents: [] },
        { id: 'PULSE', health: 'ok', components: [], metrics: [{ key: 'hygiene_drift_count', value: 0, numericValue: 0, displayValue: '0 项', status: 'ok' }], incidents: [] },
      ],
    });

    const mockProcs = [
      { pid: 4000, ppid: 1, rssMB: 220, uptimeSec: 5000, args: 'node argent-host/src/index.mjs' },
      { pid: 9001, ppid: 1, rssMB: 75, uptimeSec: 86400, args: '/path/to/home/.opencode/bin/opencode serve --service' },
    ];
    const mockProbe = async (url) => {
      if (url.endsWith('/api/harness/backends')) {
        return { ok: true, data: { backends: [{ id: 'acp:opencode', kind: 'acp', connected: false, activeSessions: 0 }] } };
      }
      if (url.endsWith('/api/harness/status')) return { ok: true, data: { activeTurns: [] } };
      return {
        ok: true,
        data: { jobs: [{ jobId: 'del_crash1', sessionId: 'sub_c1', status: 'running', backendId: 'acp:opencode', ms: 60_000, steps: 1 }] },
      };
    };

    const snap = makeBaseSnap();
    const res = await enrichSnapshotWithAcpWatchdog({
      cfg,
      snapshot: snap,
      nowMs: Date.parse('2026-12-13T06:00:00Z'),
      deps: { processes: mockProcs, probeJsonFn: mockProbe, svToken: 'tok' },
    });

    assert.equal(res.anomalies.length, 1);
    assert.equal(snap.hygiene.some((h) => h.id === 'hygiene:opencode_orphans'), true);
    const beacon = snap.subsystems.find((s) => s.id === 'BEACON');
    assert.equal(beacon.health, 'degraded');
    assert.equal(beacon.metrics.find((m) => m.key === 'acp_stalled_jobs')?.numericValue, 1);
    assert.equal(beacon.metrics.find((m) => m.key === 'acp_orphan_procs')?.numericValue, 1);
    assert.ok(!JSON.stringify(snap).includes(tmp), 'enriched snapshot must scrub absolute temp root paths');

    const fakeStore = { getHistorySpanHours: () => 100, getMeta: () => ({}), queryTimeseries: () => ({ series: {} }) };
    const sigEval = evaluateSignals(snap, fakeStore, {
      rules: [...DEFAULT_SIGNAL_RULES, ACP_WATCHDOG_SIGNAL_RULE],
      nowMs: Date.parse('2026-12-13T06:00:00Z'),
    });
    assert.equal(sigEval.firingSignals.some((f) => f.id === 'inc:acp_link_anomaly'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
