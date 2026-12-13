// repo/argent/pulse/core/acp-watchdog.mjs
// PULSE x BEACON · ACP (acp:opencode) In-Flight Link Watchdog & Controlled Self-Wake Bridge (P2-25).
//
// Solves false-positive traps in naive ACP monitoring while requiring ZERO restarts of
// argent-host.service or argent-workers.service (protecting local-gateway:7863) and ZERO edits
// to argent-host/config.json:
//   1. Idle-on-demand awareness: `connected === false` when no ACP turn/delegate is running is
//      normal 15-min TTL recycling (`idle_on_demand`), never an outage.
//   2. True in-flight work tracking: inspects `/api/argent/delegates` (`status === 'running'`) and
//      `/api/harness/status` (`activeTurns`) rather than 15-min cached `sessionMap.size`, and
//      excludes turns waiting on human tool approval (`pendingApprovals`).
//   3. Process-tree isolation: traces `opencode acp` -> `opencode serve --stdio` strictly under
//      `argent-host.service` MainPID so stray/orphan `opencode` processes never skew `/proc/<pid>/io`,
//      while surfacing orphan processes into PULSE hygiene drift.
//   4. Two-tier anomaly verdict:
//      - `acp_midflight_disconnect` (N=1): active running ACP work (>=15s) while backend is disconnected/error
//        and no live `opencode` child exists under argent-host MainPID.
//      - `acp_zombie_stall` (N=2 consecutive sweeps >=3m apart): active running ACP work (>=5m elapsed) with
//        zero step/event advance, zero `frames.jsonl` growth, AND <4 KB `/proc/<pid>/io` (`rchar+wchar`) delta.
//   5. Anti-spam & anti-throw-back wake: post-lock `wakeHost` with per-workKey deduplication,
//      2h global cooldown, 24h cap, 02:00-08:30 CST quiet hours, and a strict verify -> cancel/abort -> brief TG
//      report prompt discipline.
//
// Zero third-party dependencies.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  probeProcesses,
  probeLocalJson,
  readLocalSvToken,
  readJsonSafe,
  statSafe,
} from './host-probes.mjs';
import {
  sanitizeText,
  sanitizeTree,
  worstHealth,
  toLegacyHealth,
} from './config.mjs';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export const ACP_WATCHDOG_DEFAULTS = Object.freeze({
  enabled: true,
  wakeEnabled: true,
  disconnectMinElapsedMs: 15_000,
  stallMinElapsedMs: 5 * 60_000,
  stallMinSweepGapMs: 3 * 60_000,
  stallConfirmSweeps: 1, // 1 baseline sweep + 1 stagnant sweep (>=3m apart) = N=2 consecutive sweeps
  minIoDeltaBytes: 4096,
  orphanMinUptimeSec: 1800,
  wakeCooldownMs: 2 * HOUR_MS,
  wakeRetryBackoffMs: 15 * 60_000,
  maxWakes24h: 4,
  quietHoursCstStart: 2,
  quietHoursCstEnd: 8.5,
  wakeTimeoutMs: 180_000,
  probeTimeoutMs: 2000,
});

export const ACP_WATCHDOG_SIGNAL_RULE = Object.freeze({
  id: 'inc:acp_link_anomaly',
  channel: 'incident',
  subsystem: 'BEACON',
  severity: 'warn',
  confirmCount: 1,
  cooldownMs: 2 * HOUR_MS,
  recommendedLevel: 'L0',
  recommendedAction: null,
  title: 'ACP (acp:opencode) 在途任务断连或假活卡死',
  evaluate: (ctx) => {
    const stalled = ctx.metricVal('BEACON', 'acp_stalled_jobs') ?? 0;
    if (stalled <= 0) return { breached: false, cleared: true, value: 0 };
    const summary = ctx.metricRaw('BEACON', 'acp_anomaly_summary') || `检测到 ${stalled} 个在途 ACP 任务断连或假活卡死`;
    return {
      breached: true,
      cleared: false,
      subsystem: 'BEACON',
      component: 'acp-opencode-backend',
      value: stalled,
      severity: 'warn',
      title: String(summary).slice(0, 120),
      impact: '在途 ACP 任务已中断或连续两轮零 I/O 假死；已触发 L0 诊断与受控自醒止血（严禁重启 argent-workers 或主宿主）。',
      evidenceRef: 'metric:BEACON:acp_stalled_jobs',
    };
  },
});

function isOpencodeBinaryArgs(argsStr) {
  const s = String(argsStr || '').trim();
  if (!s) return false;
  // Match executable token `opencode` or `/.../opencode`, excluding shell/node wrappers mentioning opencode in flags
  const firstToken = s.split(/\s+/)[0] || '';
  return firstToken === 'opencode' || firstToken.endsWith('/opencode');
}

/**
 * Walk `processes` strictly from `svPid` to separate live argent-host ACP subprocesses
 * from unrelated or orphaned `opencode` processes on the host.
 */
export function inspectAcpProcessTree(processes = [], svPid = null, { orphanMinUptimeSec = 1800 } = {}) {
  const list = Array.isArray(processes) ? processes : [];
  const childrenByPpid = new Map();
  for (const p of list) {
    if (!p || !Number.isInteger(p.pid)) continue;
    const ppid = Number.isInteger(p.ppid) ? p.ppid : 0;
    if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, []);
    childrenByPpid.get(ppid).push(p);
  }

  const svTreePids = new Set();
  const descendants = [];
  if (Number.isInteger(svPid) && svPid > 1) {
    svTreePids.add(svPid);
    const queue = [svPid];
    while (queue.length > 0) {
      const cur = queue.shift();
      const kids = childrenByPpid.get(cur) || [];
      for (const k of kids) {
        if (!svTreePids.has(k.pid)) {
          svTreePids.add(k.pid);
          descendants.push(k);
          queue.push(k.pid);
        }
      }
    }
  }

  const treeOpencodeProcs = descendants.filter((p) => isOpencodeBinaryArgs(p.args));
  const bridgeProcs = treeOpencodeProcs.filter((p) => /\bopencode\s+acp\b/.test(p.args));
  const serveProcs = treeOpencodeProcs.filter((p) => /\bopencode\s+serve\b/.test(p.args));

  const orphanProcs = [];
  if (Number.isInteger(svPid) && svPid > 1) {
    for (const p of list) {
      if (!p || !Number.isInteger(p.pid) || svTreePids.has(p.pid)) continue;
      if (!isOpencodeBinaryArgs(p.args)) continue;
      if ((Number(p.uptimeSec) || 0) >= orphanMinUptimeSec) {
        orphanProcs.push({
          pid: p.pid,
          ppid: p.ppid,
          rssMB: Number(p.rssMB) || 0,
          uptimeSec: Number(p.uptimeSec) || 0,
          args: sanitizeText(p.args, 120),
        });
      }
    }
  }

  const treeRssMB = Number(treeOpencodeProcs.reduce((s, p) => s + (Number(p.rssMB) || 0), 0).toFixed(1));
  const orphanRssMB = Number(orphanProcs.reduce((s, p) => s + (Number(p.rssMB) || 0), 0).toFixed(1));

  return {
    svPid: Number.isInteger(svPid) && svPid > 1 ? svPid : null,
    treeOpencodeProcs,
    bridgeProcs,
    serveProcs,
    treePids: treeOpencodeProcs.map((p) => p.pid),
    bridgePid: bridgeProcs[0]?.pid || null,
    servePid: serveProcs[0]?.pid || null,
    treeRssMB,
    orphanProcs,
    orphanCount: orphanProcs.length,
    orphanRssMB,
  };
}

/**
 * Read `/proc/<pid>/io` and return `rchar + wchar` bytes, or `null` if unavailable.
 */
export function readProcIoBytes(pid, { fsMod = fs } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const raw = fsMod.readFileSync(`/proc/${pid}/io`, 'utf8');
    const rMatch = raw.match(/^rchar:\s*(\d+)/m);
    const wMatch = raw.match(/^wchar:\s*(\d+)/m);
    if (!rMatch && !wMatch) return null;
    const r = rMatch ? Number(rMatch[1]) : 0;
    const w = wMatch ? Number(wMatch[1]) : 0;
    return Number.isFinite(r + w) ? (r + w) : null;
  } catch {
    return null;
  }
}

function isAcpWorkBackend(idOrProvider, model = '') {
  const b = String(idOrProvider || '').trim().toLowerCase();
  const m = String(model || '').trim().toLowerCase();
  return b.startsWith('acp:') || m.startsWith('google-ai-plan/');
}

/**
 * Extract ONLY genuinely in-flight ACP work items (running delegates + active ACP turns),
 * ignoring 15m idle cached sessions in `sessionMap` and flagging items waiting on human approval.
 */
export function extractActiveAcpWork({
  backendsData = null,
  harnessData = null,
  delegatesData = null,
  svDataDir = '',
  statFrameFn = statSafe,
} = {}) {
  const rawBackends = Array.isArray(backendsData?.backends) ? backendsData.backends : [];
  const pulseBackends = Array.isArray(backendsData?.pulse?.backends) ? backendsData.pulse.backends : [];
  const opencodeBackend = rawBackends.find((b) => b && b.id === 'acp:opencode') || null;
  const opencodePulse = pulseBackends.find((b) => b && b.id === 'acp:opencode') || null;

  const backendConnected = Boolean(opencodeBackend?.connected);
  const backendStatus = opencodePulse?.status
    || (backendConnected ? 'online' : (opencodeBackend ? 'idle_on_demand' : 'unobserved'));
  const pendingList = Array.isArray(backendsData?.pendingApprovals) ? backendsData.pendingApprovals : [];
  const approvalSessionIds = new Set(
    pendingList.map((a) => String(a?.sessionId || '').trim()).filter(Boolean),
  );
  const backendPendingApprovals = Number(
    opencodeBackend?.pendingApprovals ?? backendsData?.pulse?.pendingApprovalCount ?? pendingList.length ?? 0,
  );

  const activeWork = [];
  const delegateSessionIds = new Set();

  const jobs = Array.isArray(delegatesData?.jobs) ? delegatesData.jobs : [];
  const runningAcpJobs = jobs.filter(
    (j) => j && String(j.status || '').toLowerCase() === 'running' && isAcpWorkBackend(j.backendId, j.model),
  );

  for (const j of runningAcpJobs) {
    const jobId = String(j.jobId || '').trim();
    if (!jobId) continue;
    const sid = String(j.sessionId || '').trim();
    if (sid) delegateSessionIds.add(sid);
    const fStat = (sid && svDataDir)
      ? statFrameFn(path.join(svDataDir, 'sessions', sid, 'frames.jsonl'))
      : { exists: false, size: 0, mtimeMs: 0 };
    const waitingApproval = Boolean(
      (sid && approvalSessionIds.has(sid))
      || (backendPendingApprovals > 0 && runningAcpJobs.length === 1),
    );
    activeWork.push({
      workKey: `job:${jobId}`,
      kind: 'delegate',
      jobId,
      turnId: null,
      sessionId: sid || null,
      backendId: String(j.backendId || 'acp:opencode'),
      model: j.model ? String(j.model) : null,
      elapsedMs: Math.max(0, Number(j.ms) || 0),
      steps: Math.max(0, Number(j.steps ?? j.currentStep) || 0),
      eventsCount: 0,
      activeTool: j.activeTool ? String(j.activeTool) : null,
      waitingApproval,
      frameSize: Number(fStat?.size) || 0,
      frameMtimeMs: Math.trunc(Number(fStat?.mtimeMs) || 0),
    });
  }

  const turns = Array.isArray(harnessData?.activeTurns) ? harnessData.activeTurns : [];
  for (const t of turns) {
    if (!t || (t.status && String(t.status).toLowerCase() !== 'running')) continue;
    if (!isAcpWorkBackend(t.provider || t.backendId, t.model)) continue;
    const sid = String(t.sessionId || '').trim();
    if (sid && delegateSessionIds.has(sid)) continue; // Avoid double-counting delegate sub-session
    const turnId = String(t.turnId || sid || '').trim();
    if (!turnId) continue;
    const fStat = (sid && svDataDir)
      ? statFrameFn(path.join(svDataDir, 'sessions', sid, 'frames.jsonl'))
      : { exists: false, size: 0, mtimeMs: 0 };
    const waitingApproval = Boolean(
      (sid && approvalSessionIds.has(sid))
      || (backendPendingApprovals > 0 && turns.length === 1 && runningAcpJobs.length === 0),
    );
    activeWork.push({
      workKey: `turn:${turnId}`,
      kind: 'turn',
      jobId: null,
      turnId,
      sessionId: sid || null,
      backendId: String(t.provider || t.backendId || 'acp:opencode'),
      model: t.model ? String(t.model) : null,
      elapsedMs: Math.max(0, Number(t.elapsedMs) || 0),
      steps: Math.max(0, Number(t.steps ?? t.step) || 0),
      eventsCount: Math.max(0, Number(t.eventsCount) || 0),
      activeTool: null,
      waitingApproval,
      frameSize: Number(fStat?.size) || 0,
      frameMtimeMs: Math.trunc(Number(fStat?.mtimeMs) || 0),
    });
  }

  return {
    backendStatus,
    backendConnected,
    backendPendingApprovals,
    cachedSessions: Number(opencodeBackend?.activeSessions || 0),
    activeWork,
  };
}

function computeTreeIoDelta(curIoByPid, prevIoByPid) {
  const curEntries = Object.entries(curIoByPid || {});
  if (!curEntries.length) return 0;
  const prev = prevIoByPid && typeof prevIoByPid === 'object' ? prevIoByPid : {};
  let delta = 0;
  for (const [pid, curVal] of curEntries) {
    const c = Number(curVal);
    if (!Number.isFinite(c) || c < 0) continue;
    if (Object.prototype.hasOwnProperty.call(prev, pid)) {
      const p = Number(prev[pid]);
      if (Number.isFinite(p) && c >= p) delta += (c - p);
      else delta += c;
    } else {
      delta += c;
    }
  }
  return delta;
}

/**
 * Pure anomaly evaluator across active ACP work items with inter-sweep state tracking.
 */
export function evaluateAcpWatchdog({
  activeWork = [],
  backendStatus = 'unobserved',
  backendConnected = false,
  svHealthy = false,
  tree = null,
  prevState = null,
  nowMs = Date.now(),
  config = {},
  readProcIoFn = readProcIoBytes,
} = {}) {
  const cfg = { ...ACP_WATCHDOG_DEFAULTS, ...(config || {}) };
  const prevObsMap = (prevState && typeof prevState.workObservations === 'object' && prevState.workObservations)
    ? prevState.workObservations
    : {};

  const ioTargetProcs = (tree?.serveProcs?.length ? tree.serveProcs : (tree?.treeOpencodeProcs || []));
  const curIoByPid = {};
  for (const p of ioTargetProcs) {
    const bytes = readProcIoFn(p.pid);
    if (typeof bytes === 'number' && Number.isFinite(bytes)) {
      curIoByPid[String(p.pid)] = bytes;
    }
  }

  const nextObservations = {};
  const anomalies = [];

  if (!cfg.enabled || !svHealthy) {
    return {
      anomalies,
      curIoByPid,
      nextObservations,
    };
  }

  const hasLiveTreeChild = Boolean((tree?.serveProcs?.length || 0) > 0 || (tree?.bridgeProcs?.length || 0) > 0);

  for (const item of activeWork) {
    if (!item || !item.workKey) continue;
    const prev = prevObsMap[item.workKey] || null;

    if (item.waitingApproval) {
      nextObservations[item.workKey] = {
        workKey: item.workKey,
        firstSeenMs: prev?.firstSeenMs || nowMs,
        lastSampledAtMs: nowMs,
        steps: item.steps,
        eventsCount: item.eventsCount,
        frameSize: item.frameSize,
        frameMtimeMs: item.frameMtimeMs,
        ioByPid: curIoByPid,
        stagnantSweeps: 0,
        waitingApproval: true,
      };
      continue;
    }

    // Rule A (N=1): Mid-flight disconnect / subprocess vanished while work is actively running
    const disconnectedMidFlight = item.elapsedMs >= cfg.disconnectMinElapsedMs
      && (backendStatus === 'error' || (!backendConnected && !hasLiveTreeChild));

    if (disconnectedMidFlight) {
      anomalies.push({
        anomalyKind: 'acp_midflight_disconnect',
        workKey: item.workKey,
        kind: item.kind,
        jobId: item.jobId,
        turnId: item.turnId,
        sessionId: item.sessionId,
        backendId: item.backendId,
        model: item.model,
        elapsedMs: item.elapsedMs,
        steps: item.steps,
        stagnantSweeps: (prev?.stagnantSweeps || 0) + 1,
        ioDeltaBytes: 0,
        backendStatus,
        backendConnected,
        treePids: tree?.treePids || [],
        summary: `ACP 任务 ${item.jobId || item.turnId} 运行中后端掉线（已运行 ${Math.round(item.elapsedMs / 60000)}m，子树存活进程 0）`,
      });
      nextObservations[item.workKey] = {
        workKey: item.workKey,
        firstSeenMs: prev?.firstSeenMs || nowMs,
        lastSampledAtMs: nowMs,
        steps: item.steps,
        eventsCount: item.eventsCount,
        frameSize: item.frameSize,
        frameMtimeMs: item.frameMtimeMs,
        ioByPid: curIoByPid,
        stagnantSweeps: (prev?.stagnantSweeps || 0) + 1,
      };
      continue;
    }

    // Rule B (N=2 consecutive sweeps): True zombie / zero-progress + <4KB IO stall
    if (!prev) {
      nextObservations[item.workKey] = {
        workKey: item.workKey,
        firstSeenMs: nowMs,
        lastSampledAtMs: nowMs,
        steps: item.steps,
        eventsCount: item.eventsCount,
        frameSize: item.frameSize,
        frameMtimeMs: item.frameMtimeMs,
        ioByPid: curIoByPid,
        stagnantSweeps: 0,
      };
      continue;
    }

    const stepsProgressed = item.steps > (prev.steps || 0) || item.eventsCount > (prev.eventsCount || 0);
    const frameProgressed = item.frameSize > (prev.frameSize || 0) || item.frameMtimeMs > (prev.frameMtimeMs || 0);
    const ioDeltaBytes = computeTreeIoDelta(curIoByPid, prev.ioByPid);
    const ioProgressed = ioDeltaBytes >= cfg.minIoDeltaBytes;
    const anyProgress = stepsProgressed || frameProgressed || ioProgressed;

    if (anyProgress) {
      nextObservations[item.workKey] = {
        workKey: item.workKey,
        firstSeenMs: prev.firstSeenMs || nowMs,
        lastSampledAtMs: nowMs,
        steps: item.steps,
        eventsCount: item.eventsCount,
        frameSize: item.frameSize,
        frameMtimeMs: item.frameMtimeMs,
        ioByPid: curIoByPid,
        stagnantSweeps: 0,
      };
      continue;
    }

    const gapMs = nowMs - (prev.lastSampledAtMs || prev.firstSeenMs || nowMs);
    if (gapMs < cfg.stallMinSweepGapMs) {
      // Rapid manual poll (<3m since last baseline): preserve previous baseline without inflating stagnantSweeps
      nextObservations[item.workKey] = { ...prev };
      if ((prev.stagnantSweeps || 0) >= cfg.stallConfirmSweeps && item.elapsedMs >= cfg.stallMinElapsedMs) {
        anomalies.push({
          anomalyKind: 'acp_zombie_stall',
          workKey: item.workKey,
          kind: item.kind,
          jobId: item.jobId,
          turnId: item.turnId,
          sessionId: item.sessionId,
          backendId: item.backendId,
          model: item.model,
          elapsedMs: item.elapsedMs,
          steps: item.steps,
          stagnantSweeps: prev.stagnantSweeps,
          ioDeltaBytes,
          backendStatus,
          backendConnected,
          treePids: tree?.treePids || [],
          summary: `ACP 任务 ${item.jobId || item.turnId} 连续假死（已耗时 ${Math.round(item.elapsedMs / 60000)}m · 步数停在 ${item.steps} · IO 增量 ${ioDeltaBytes}B）`,
        });
      }
      continue;
    }

    const stagnantSweeps = (prev.stagnantSweeps || 0) + 1;
    nextObservations[item.workKey] = {
      workKey: item.workKey,
      firstSeenMs: prev.firstSeenMs || nowMs,
      lastSampledAtMs: nowMs,
      steps: item.steps,
      eventsCount: item.eventsCount,
      frameSize: item.frameSize,
      frameMtimeMs: item.frameMtimeMs,
      ioByPid: curIoByPid,
      stagnantSweeps,
    };

    if (stagnantSweeps >= cfg.stallConfirmSweeps && item.elapsedMs >= cfg.stallMinElapsedMs) {
      anomalies.push({
        anomalyKind: 'acp_zombie_stall',
        workKey: item.workKey,
        kind: item.kind,
        jobId: item.jobId,
        turnId: item.turnId,
        sessionId: item.sessionId,
        backendId: item.backendId,
        model: item.model,
        elapsedMs: item.elapsedMs,
        steps: item.steps,
        stagnantSweeps,
        ioDeltaBytes,
        backendStatus,
        backendConnected,
        treePids: tree?.treePids || [],
        summary: `ACP 任务 ${item.jobId || item.turnId} 连续 ${stagnantSweeps + 1} 轮零推进假死（耗时 ${Math.round(item.elapsedMs / 60000)}m · 步数 ${item.steps} · IO 增量 ${ioDeltaBytes}B）`,
      });
    }
  }

  return {
    anomalies,
    curIoByPid,
    nextObservations,
  };
}

function isQuietHoursCst(nowMs, cfg) {
  const d = new Date(nowMs + 8 * HOUR_MS);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  return h >= (cfg.quietHoursCstStart ?? 2) && h < (cfg.quietHoursCstEnd ?? 8.5);
}

function pruneWakeLedger(rawLedger, nowMs) {
  const src = rawLedger && typeof rawLedger === 'object' ? rawLedger : {};
  const wokenWorkKeys = {};
  for (const [k, ts] of Object.entries(src.wokenWorkKeys || {})) {
    if (typeof ts === 'number' && nowMs - ts <= DAY_MS) wokenWorkKeys[k] = ts;
  }
  const failedWorkKeys = {};
  for (const [k, ts] of Object.entries(src.failedWorkKeys || {})) {
    if (typeof ts === 'number' && nowMs - ts <= DAY_MS) failedWorkKeys[k] = ts;
  }
  const recentWakes = (Array.isArray(src.recentWakes) ? src.recentWakes : [])
    .filter((w) => w && typeof w.atMs === 'number' && nowMs - w.atMs <= DAY_MS);
  return {
    lastWakeAtMs: typeof src.lastWakeAtMs === 'number' ? src.lastWakeAtMs : 0,
    wokenWorkKeys,
    failedWorkKeys,
    recentWakes,
  };
}

/**
 * Decide whether an ACP anomaly batch should wake argent-host right now.
 */
export function decideAcpWatchdogWake({
  anomalies = [],
  prevWakeLedger = null,
  nowMs = Date.now(),
  config = {},
  forceQuietOverride = false,
} = {}) {
  const cfg = { ...ACP_WATCHDOG_DEFAULTS, ...(config || {}) };
  const ledger = pruneWakeLedger(prevWakeLedger, nowMs);

  if (!cfg.enabled || !cfg.wakeEnabled) {
    return { shouldWake: false, reason: 'wake_disabled', freshAnomalies: [], ledger };
  }
  if (!Array.isArray(anomalies) || anomalies.length === 0) {
    return { shouldWake: false, reason: 'no_anomalies', freshAnomalies: [], ledger };
  }

  const freshAnomalies = anomalies.filter((a) => {
    if (!a || !a.workKey) return false;
    if (ledger.wokenWorkKeys[a.workKey]) return false;
    const lastFail = ledger.failedWorkKeys[a.workKey] || 0;
    if (lastFail > 0 && nowMs - lastFail < cfg.wakeRetryBackoffMs) return false;
    return true;
  });

  if (freshAnomalies.length === 0) {
    return { shouldWake: false, reason: 'already_woken_for_work_key', freshAnomalies: [], ledger };
  }
  if (!forceQuietOverride && isQuietHoursCst(nowMs, cfg)) {
    return { shouldWake: false, reason: 'quiet_hours_cst', freshAnomalies, ledger };
  }
  if (ledger.lastWakeAtMs > 0 && nowMs - ledger.lastWakeAtMs < cfg.wakeCooldownMs) {
    return { shouldWake: false, reason: 'global_wake_cooldown', freshAnomalies, ledger };
  }
  if (ledger.recentWakes.length >= cfg.maxWakes24h) {
    return { shouldWake: false, reason: 'daily_wake_cap_reached', freshAnomalies, ledger };
  }

  return {
    shouldWake: true,
    reason: 'actionable_acp_anomaly',
    freshAnomalies,
    ledger,
  };
}

export function buildAcpWakePrompt(anomalies = []) {
  const lines = anomalies.map((a, i) => {
    const target = a.jobId ? `jobId=${a.jobId}` : `turnId=${a.turnId}`;
    const kindLabel = a.anomalyKind === 'acp_midflight_disconnect' ? '在途后端掉线' : '连续两轮零 I/O 假死';
    return `${i + 1}. [${kindLabel}] ${target} · sessionId=${a.sessionId || '-'} · backend=${a.backendId} · model=${a.model || '-'} · 已运行=${Math.round((a.elapsedMs || 0) / 60000)}m · steps=${a.steps} · ioDelta=${a.ioDeltaBytes}B · treePids=${(a.treePids || []).join(',') || '无'}`;
  });

  return [
    '你是 Agent 的后台 ACP 巡检唤醒会话（PULSE × BEACON 自动触发，不是人工提问）。',
    '刚刚连续巡检确认以下在途 ACP（acp:opencode）任务出现异常：',
    ...lines,
    '',
    '请严格按以下三步执行（禁止跳步、禁止把活抛回给 Owner）：',
    '1. 【先核实现场】读取本机 `http://127.0.0.1:7310/api/argent/delegates?status=running` 与 `/api/harness/status`（使用 `argent-host/data/token.txt` 作 `X-Argent-Token`）。如果上述任务此刻已经自然结束或恢复，什么都不要发，直接静默退出。',
    '2. 【先干净止血】若核实仍卡在 running / 断连挂起：有 `jobId` 的调 `POST http://127.0.0.1:7310/api/argent/delegates` `{"action":"cancel","jobId":"..."}`；有 `sessionId` 的调 `POST http://127.0.0.1:7310/api/harness/abort` `{"sessionId":"...","reason":"acp_watchdog_stall"}`。严禁修改 `argent-host/config.json`，严禁重启 `argent-workers.service`（会断 local-gateway 7863）或 `argent-host.service`。',
    '3. 【简短汇报结果】止血完成后，用 `node argent-data/notify-telegram.mjs "正文"` 给 Owner 发 1–3 句自然简洁的话，直接告诉他「哪个 ACP 任务卡了多久、我已经先帮你取消止血了、需不需要重跑」。不堆监控术语，严禁空手去问他「好像卡了怎么办」。',
  ].join('\n');
}

function writeAtomicJson(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o750 });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o640 });
    fs.renameSync(tmp, filePath);
  } catch { /* non-fatal */ }
}

function appendWatchdogLog(dataDir, msg) {
  try {
    const logDir = path.join(dataDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true, mode: 0o750 });
    fs.appendFileSync(path.join(logDir, 'acp-watchdog.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');
  } catch { /* ignore */ }
}

/**
 * Enrich a PULSE snapshot in-place with BEACON ACP metrics, component health, incidents,
 * and orphan `opencode` hygiene drift before `store.recordCollection(snapshot)` runs.
 */
export async function enrichSnapshotWithAcpWatchdog({
  cfg,
  snapshot,
  store = null,
  nowMs = Date.now(),
  dryRun = false,
  deps = {},
} = {}) {
  const userCfg = readJsonSafe(path.join(cfg.pulseDir, 'acp-watchdog-config.json')) || {};
  const wdCfg = { ...ACP_WATCHDOG_DEFAULTS, ...userCfg };
  const statePath = path.join(cfg.pulseDir, 'acp-watchdog-state.json');
  const diskState = readJsonSafe(statePath);
  const prevState = diskState || (store && typeof store.getMeta === 'function' ? store.getMeta('acp_watchdog_state') : null) || {};

  const subs = Array.isArray(snapshot?.subsystems) ? snapshot.subsystems : [];
  const slSub = subs.find((s) => s.id === 'SILVERLINE');
  const beaconSub = subs.find((s) => s.id === 'BEACON');
  const pulseSub = subs.find((s) => s.id === 'PULSE');

  const svComp = (slSub?.components || []).find((c) => c.id === 'argent-host.service');
  const svPid = deps.svPid !== undefined ? deps.svPid : (svComp?.pid ?? null);
  const svHealthy = deps.svHealthy !== undefined ? Boolean(deps.svHealthy) : (svComp?.health === 'ok');

  const processes = deps.processes || probeProcesses();
  const tree = inspectAcpProcessTree(processes, svPid, { orphanMinUptimeSec: wdCfg.orphanMinUptimeSec });

  const probeJsonFn = deps.probeJsonFn || probeLocalJson;
  const svToken = deps.svToken !== undefined ? deps.svToken : readLocalSvToken(cfg.svDataDir);
  const svHeaders = svToken ? { 'X-Argent-Token': svToken } : {};

  let backendsRes = { ok: false, data: null };
  let harnessRes = { ok: false, data: null };
  let delegatesRes = { ok: false, data: null };

  if (svHealthy || deps.probeJsonFn) {
    [backendsRes, harnessRes, delegatesRes] = await Promise.all([
      probeJsonFn(`${cfg.svHealthUrl}/api/harness/backends`, wdCfg.probeTimeoutMs, svHeaders),
      probeJsonFn(`${cfg.svHealthUrl}/api/harness/status`, wdCfg.probeTimeoutMs, svHeaders),
      probeJsonFn(`${cfg.svHealthUrl}/api/argent/delegates?limit=40`, wdCfg.probeTimeoutMs, svHeaders),
    ]);
  }

  const extracted = extractActiveAcpWork({
    backendsData: backendsRes.ok ? backendsRes.data : null,
    harnessData: harnessRes.ok ? harnessRes.data : null,
    delegatesData: delegatesRes.ok ? delegatesRes.data : null,
    svDataDir: cfg.svDataDir,
    statFrameFn: deps.statFrameFn || statSafe,
  });

  const evalRes = evaluateAcpWatchdog({
    activeWork: extracted.activeWork,
    backendStatus: extracted.backendStatus,
    backendConnected: extracted.backendConnected,
    svHealthy: svHealthy && backendsRes.ok,
    tree,
    prevState,
    nowMs,
    config: wdCfg,
    readProcIoFn: deps.readProcIoFn || readProcIoBytes,
  });

  const wakeDecision = decideAcpWatchdogWake({
    anomalies: evalRes.anomalies,
    prevWakeLedger: prevState.wakeLedger || null,
    nowMs,
    config: wdCfg,
    forceQuietOverride: Boolean(deps.forceQuietOverride),
  });

  const runningCount = extracted.activeWork.length;
  const stalledCount = evalRes.anomalies.length;
  const anomalySummary = stalledCount > 0 ? sanitizeText(evalRes.anomalies[0].summary, 140) : '';

  if (beaconSub) {
    const compHealth = stalledCount > 0
      ? 'degraded'
      : (extracted.backendStatus === 'error'
        ? 'down'
        : (extracted.backendStatus === 'online'
          ? 'ok'
          : (extracted.backendStatus === 'idle_on_demand' ? 'idle_on_demand' : 'unobserved')));

    const acpComp = sanitizeTree({
      id: 'acp-opencode-backend',
      name: 'OpenCode ACP 后端 (acp:opencode)',
      kind: 'plugin',
      state: stalledCount > 0 ? 'stalled' : extracted.backendStatus,
      health: compHealth,
      pid: tree.servePid || tree.bridgePid || null,
      rssMB: tree.treeRssMB > 0 ? tree.treeRssMB : null,
      detail: stalledCount > 0
        ? anomalySummary
        : (runningCount > 0
          ? `在途运行 ${runningCount} 个 · 子树 RSS ${tree.treeRssMB} MB`
          : (extracted.backendConnected
            ? `热待命（缓存会话 ${extracted.cachedSessions} · 子树 ${tree.treeRssMB} MB）`
            : '按需唤醒待命 (idle_on_demand)')),
    });

    beaconSub.components = [...(beaconSub.components || []).filter((c) => c.id !== 'acp-opencode-backend'), acpComp];

    const addedMetrics = sanitizeTree([
      {
        key: 'acp_backend_state',
        label: 'ACP 后端状态',
        value: stalledCount > 0 ? 'stalled' : extracted.backendStatus,
        displayValue: stalledCount > 0
          ? '异常卡滞'
          : (extracted.backendStatus === 'online'
            ? '在线热连'
            : (extracted.backendStatus === 'idle_on_demand' ? '按需待命' : extracted.backendStatus)),
        unit: '',
        group: 'acp',
        status: stalledCount > 0 || extracted.backendStatus === 'error' ? 'bad' : 'ok',
        threshold: null,
        numericValue: null,
      },
      {
        key: 'acp_running_jobs',
        label: 'ACP 在途运行任务',
        value: runningCount,
        displayValue: `${runningCount} 个`,
        unit: '个',
        group: 'acp',
        status: 'ok',
        threshold: null,
        numericValue: runningCount,
      },
      {
        key: 'acp_stalled_jobs',
        label: 'ACP 异常/假活任务',
        value: stalledCount,
        displayValue: `${stalledCount} 个`,
        unit: '个',
        group: 'acp',
        status: stalledCount > 0 ? 'bad' : 'ok',
        threshold: '= 0',
        numericValue: stalledCount,
      },
      {
        key: 'acp_orphan_procs',
        label: 'OpenCode 游离孤儿进程',
        value: tree.orphanCount,
        displayValue: `${tree.orphanCount} 个${tree.orphanCount > 0 ? ` (${tree.orphanRssMB} MB)` : ''}`,
        unit: '个',
        group: 'acp',
        status: tree.orphanCount > 0 ? 'warn' : 'ok',
        threshold: '= 0',
        numericValue: tree.orphanCount,
      },
      ...(stalledCount > 0 ? [{
        key: 'acp_anomaly_summary',
        label: 'ACP 异常摘要',
        value: anomalySummary,
        displayValue: anomalySummary,
        unit: '',
        group: 'acp',
        status: 'bad',
        threshold: null,
        numericValue: null,
      }] : []),
    ]);

    const acpKeys = new Set(['acp_backend_state', 'acp_running_jobs', 'acp_stalled_jobs', 'acp_orphan_procs', 'acp_anomaly_summary']);
    beaconSub.metrics = [...(beaconSub.metrics || []).filter((m) => !acpKeys.has(m.key)), ...addedMetrics];

    if (stalledCount > 0) {
      const inc = sanitizeTree({
        incident_id: 'beacon:acp-link-anomaly',
        subsystem: 'BEACON',
        component: 'acp-opencode-backend',
        severity: 'warn',
        code: 'acp-link-anomaly',
        title: anomalySummary || `检测到 ${stalledCount} 个在途 ACP 任务异常`,
        impact: '在途 ACP 任务发生断连或连续两轮零 I/O 假死；由 PULSE 受控唤醒止血，不重启 argent-workers。',
        evidence_ref: 'metric:BEACON:acp_stalled_jobs',
        meta: { count: stalledCount, workKeys: evalRes.anomalies.map((a) => a.workKey) },
      });
      beaconSub.incidents = [...(beaconSub.incidents || []).filter((i) => i.incident_id !== 'beacon:acp-link-anomaly'), inc];
      if (Array.isArray(snapshot.incidents)) {
        snapshot.incidents = [...snapshot.incidents.filter((i) => i.incident_id !== 'beacon:acp-link-anomaly'), inc];
      }
      const prevHealth = beaconSub.health || 'ok';
      const nextHealth = worstHealth([prevHealth, 'degraded']);
      if (nextHealth !== prevHealth && snapshot.summary) {
        if (typeof snapshot.summary[prevHealth] === 'number' && snapshot.summary[prevHealth] > 0) snapshot.summary[prevHealth] -= 1;
        if (typeof snapshot.summary[nextHealth] === 'number') snapshot.summary[nextHealth] += 1;
      }
      beaconSub.health = nextHealth;
      beaconSub.state = nextHealth;
      beaconSub.legacyHealth = toLegacyHealth(nextHealth);
    }
  }

  if (tree.orphanCount > 0 && Array.isArray(snapshot?.hygiene)) {
    const pidsLabel = tree.orphanProcs.slice(0, 5).map((p) => p.pid).join(', ');
    const hItem = sanitizeTree({
      id: 'hygiene:opencode_orphans',
      category: 'orphan_process',
      severity: 'info',
      title: `检测到 ${tree.orphanCount} 个游离 OpenCode 孤儿进程（占 ${tree.orphanRssMB} MB）`,
      detail: `非现役 argent-host 子进程树下的历史残留进程（PID: ${pidsLabel}），清理可释放内存并消除排障噪音。`,
    });
    snapshot.hygiene = [...snapshot.hygiene.filter((h) => h.id !== 'hygiene:opencode_orphans'), hItem];
    if (pulseSub && Array.isArray(pulseSub.metrics)) {
      const mHyg = pulseSub.metrics.find((m) => m.key === 'hygiene_drift_count');
      if (mHyg) {
        mHyg.value = snapshot.hygiene.length;
        mHyg.numericValue = snapshot.hygiene.length;
        mHyg.displayValue = `${snapshot.hygiene.length} 项`;
        mHyg.status = snapshot.hygiene.length > 0 ? 'warn' : 'ok';
      }
    }
  }

  const nextState = {
    updatedAt: new Date(nowMs).toISOString(),
    updatedAtMs: nowMs,
    backendStatus: extracted.backendStatus,
    runningCount,
    stalledCount,
    orphanCount: tree.orphanCount,
    workObservations: evalRes.nextObservations,
    wakeLedger: wakeDecision.ledger,
  };

  if (!dryRun) {
    writeAtomicJson(statePath, nextState);
    if (store && typeof store.setMeta === 'function') {
      try { store.setMeta('acp_watchdog_state', nextState, nowMs); } catch { /* ignore */ }
    }
  }

  return {
    ok: true,
    statePath,
    config: wdCfg,
    tree,
    extracted,
    anomalies: evalRes.anomalies,
    nextState,
    wakePlan: {
      shouldWake: wakeDecision.shouldWake,
      reason: wakeDecision.reason,
      freshAnomalies: wakeDecision.freshAnomalies,
      statePath,
      nextState,
      config: wdCfg,
      nowMs,
    },
  };
}

/**
 * Execute post-lock argent-host self-wake when `wakePlan.shouldWake` is true.
 * Must be invoked AFTER PULSE telemetry SQLite & `.collector.lock` are closed/released.
 */
export async function maybeTriggerAcpWatchdogWake({
  cfg,
  wakePlan,
  dryRun = false,
  deps = {},
} = {}) {
  if (!wakePlan || !wakePlan.shouldWake) {
    return { triggered: false, reason: wakePlan?.reason || 'not_needed' };
  }
  if (dryRun || process.env.ACP_WATCHDOG_WAKE_DISABLED === '1') {
    return { triggered: false, reason: dryRun ? 'dry_run' : 'env_disabled' };
  }

  const nowMs = wakePlan.nowMs || Date.now();
  const anomalies = wakePlan.freshAnomalies || [];
  const prompt = buildAcpWakePrompt(anomalies);
  const stamp = nowMs.toString(36);

  let wakeFn = deps.wakeFn;
  if (!wakeFn) {
    const clientPath = path.join(cfg.dataDir, 'sv-wake-client.mjs');
    const mod = await import(pathToFileURL(clientPath).href);
    wakeFn = mod.wakeHost;
  }

  let res;
  try {
    res = await wakeFn({
      channelId: 'acp-watchdog',
      platform: 'custom',
      chatId: `acp-watchdog-${stamp}`,
      userId: 'acp-watchdog',
      audience: 'private',
      scopeKey: 'background',
      freshSession: true,
      text: prompt,
      timeoutMs: wakePlan.config?.wakeTimeoutMs || ACP_WATCHDOG_DEFAULTS.wakeTimeoutMs,
    });
  } catch (err) {
    res = { ok: false, error: String(err?.message || err).slice(0, 180) };
  }

  const state = wakePlan.nextState || {};
  const ledger = pruneWakeLedger(state.wakeLedger, nowMs);

  if (res && res.ok) {
    ledger.lastWakeAtMs = nowMs;
    for (const a of anomalies) {
      if (a?.workKey) {
        ledger.wokenWorkKeys[a.workKey] = nowMs;
        delete ledger.failedWorkKeys[a.workKey];
      }
    }
    ledger.recentWakes.push({
      atMs: nowMs,
      at: new Date(nowMs).toISOString(),
      sessionId: res.sessionId || null,
      workKeys: anomalies.map((a) => a.workKey),
    });
    appendWatchdogLog(cfg.dataDir, `wake-ok session=${res.sessionId || '-'} keys=${anomalies.map((a) => a.workKey).join(',')}`);
  } else {
    for (const a of anomalies) {
      if (a?.workKey) ledger.failedWorkKeys[a.workKey] = nowMs;
    }
    appendWatchdogLog(cfg.dataDir, `wake-failed err=${sanitizeText(res?.error || 'unknown', 140)} keys=${anomalies.map((a) => a.workKey).join(',')}`);
  }

  state.wakeLedger = ledger;
  if (wakePlan.statePath) writeAtomicJson(wakePlan.statePath, state);

  return {
    triggered: true,
    ok: Boolean(res?.ok),
    sessionId: res?.sessionId || null,
    error: res?.ok ? null : (res?.error || 'wake_failed'),
    workKeys: anomalies.map((a) => a.workKey),
  };
}
