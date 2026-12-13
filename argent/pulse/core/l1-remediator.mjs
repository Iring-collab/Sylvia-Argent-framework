// repo/argent/pulse/core/l1-remediator.mjs
// PULSE Phase 3 · Approved 5-Action L1 Whitelist Remediator, Circuit Breaker,
// Change Anchors (Annotations), T+1h/T+24h Auto-Verification & L2 Proposal Escalator.
//
// Strictly approved by Owner (2026-12-11) after Gemini + argent-host + Antigravity 3-way review.
// Hard Red Lines:
//   - ONLY the 5 whitelisted idempotent actions may ever execute.
//   - Core 5 services (argent-host, argent-memory-mcp, argent-beacon, argent-lantern, caddy)
//     and AEGIS gates are HARD-FORBIDDEN from restart.
//   - Cross-host / PC tasks (e.g. PC backup) are NEVER executed on server L1.
//   - L3 domains (POLARIS, AEGIS, memory originals, secrets, permissions, cross-file code edits)
//     are strictly report-only (never mutated).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeText } from './config.mjs';
import { extractSanitizedLogSnippets } from './l0-diagnostician.mjs';
import { readJsonSafe, readLocalSvToken, probeLocalJson, countDirFiles, readVaultDbStats } from './host-probes.mjs';

export const APPROVED_L1_ACTIONS = Object.freeze([
  'trigger_embedding_rebuild',
  'trigger_session_index',
  'trigger_atlas_governance_safe',
  'restart_stalled_worker',
  'checkpoint_telemetry_wal',
]);

export const FORBIDDEN_CORE_SERVICES = Object.freeze(new Set([
  'argent-host',
  'argent-host.service',
  'argent-memory-mcp',
  'argent-memory-mcp.service',
  'argent-beacon',
  'argent-beacon.service',
  'argent-lantern',
  'argent-lantern.service',
  'caddy',
  'caddy.service',
  'aegis-viewer',
  'aegis-viewer.service',
  'argent-entry-gate',
  'argent-entry-gate.service',
  'argent-browser-gate',
  'argent-browser-gate.service',
]));

export const DEFAULT_L1_CONFIG = Object.freeze({
  enabled: true,
  allowActions: [...APPROVED_L1_ACTIONS],
  globalMaxPerHour: 2,
  perTargetMax2h: 1,
  perTargetMax24h: 2,
  humanCooldownMinutes: 30,
  quietHoursCstStart: 2,
  quietHoursCstEnd: 8.5,
  embeddingMaxLoad1: 2.0,
  embeddingMaxMemPct: 75,
});

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export function loadL1Config(dataDir) {
  const cfgPath = path.join(dataDir, 'pulse', 'l1-config.json');
  const raw = readJsonSafe(cfgPath);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_L1_CONFIG, configPath: cfgPath };
  const allow = Array.isArray(raw.allowActions)
    ? raw.allowActions.filter((a) => APPROVED_L1_ACTIONS.includes(a))
    : [...APPROVED_L1_ACTIONS];
  return {
    ...DEFAULT_L1_CONFIG,
    enabled: raw.enabled !== false,
    allowActions: allow,
    globalMaxPerHour: Number.isFinite(Number(raw.globalMaxPerHour)) ? Math.max(1, Math.min(4, Number(raw.globalMaxPerHour))) : DEFAULT_L1_CONFIG.globalMaxPerHour,
    perTargetMax2h: Number.isFinite(Number(raw.perTargetMax2h)) ? Math.max(1, Math.min(2, Number(raw.perTargetMax2h))) : DEFAULT_L1_CONFIG.perTargetMax2h,
    perTargetMax24h: Number.isFinite(Number(raw.perTargetMax24h)) ? Math.max(1, Math.min(3, Number(raw.perTargetMax24h))) : DEFAULT_L1_CONFIG.perTargetMax24h,
    humanCooldownMinutes: Number.isFinite(Number(raw.humanCooldownMinutes)) ? Math.max(5, Number(raw.humanCooldownMinutes)) : DEFAULT_L1_CONFIG.humanCooldownMinutes,
    configPath: cfgPath,
  };
}

function isQuietHoursCst(nowMs, cfg) {
  const d = new Date(nowMs + 8 * HOUR_MS);
  const h = d.getUTCHours() + d.getUTCMinutes() / 60;
  return h >= (cfg.quietHoursCstStart ?? 2) && h < (cfg.quietHoursCstEnd ?? 8.5);
}

/**
 * Machine-readable human operation cooldown check (AGY #4):
 * Checks maintenance.lock, human-op-stamp.json, or recent backup directory creation within 30m.
 */
export function checkHumanCooldown(dataDir, nowMs, cooldownMin = 30) {
  const lockFile = path.join(dataDir, 'pulse', 'maintenance.lock');
  if (fs.existsSync(lockFile)) {
    return { active: true, reason: 'maintenance_lock_present' };
  }
  const cooldownMs = cooldownMin * 60_000;
  const stamp = readJsonSafe(path.join(dataDir, 'pulse', 'human-op-stamp.json'));
  if (stamp) {
    const t = Number(stamp.atMs) || Date.parse(stamp.at || '');
    if (Number.isFinite(t) && nowMs - t >= 0 && nowMs - t < cooldownMs) {
      return { active: true, reason: `human_op_cooldown_${Math.ceil((cooldownMs - (nowMs - t)) / 60_000)}m_left` };
    }
  }
  // Also detect recent manual deploy backups in argent-data/backup/
  const backupRoot = path.join(dataDir, 'backup');
  try {
    if (fs.existsSync(backupRoot)) {
      let newestMs = 0;
      for (const name of fs.readdirSync(backupRoot)) {
        const st = fs.statSync(path.join(backupRoot, name));
        if (st.mtimeMs > newestMs) newestMs = st.mtimeMs;
      }
      if (newestMs > 0 && nowMs - newestMs >= 0 && nowMs - newestMs < cooldownMs) {
        return { active: true, reason: 'recent_deploy_backup_cooldown' };
      }
    }
  } catch { /* ignore */ }
  return { active: false, reason: null };
}

function acquireExclusiveLock(lockPath, staleMs = 300_000) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o750 });
  try {
    const fd = fs.openSync(lockPath, 'wx', 0o644);
    fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`, 'utf8');
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      const st = fs.statSync(lockPath);
      if (Date.now() - st.mtimeMs > staleMs) {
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

/**
 * Parse allowed managed worker names from ops/workers-supervisor.sh (single source of truth).
 */
export function loadSupervisorWorkerAllowlist(root) {
  const fallback = new Set([
    'sync-worker', 'bridge-episode',
    'memory-digest-worker', 'session-archive-worker',
    'relay-consumer', 'telegram-bridge', 'comfy-tunnel',
    'morph-affect', 'gateway-panel', 'sv-watch',
    'context-usage-worker', 'stallscan-worker', 'argent-heartbeat',
    'self-wake-worker',
  ]);
  const supPath = path.join(root, 'ops', 'workers-supervisor.sh');
  try {
    if (!fs.existsSync(supPath)) return fallback;
    const raw = fs.readFileSync(supPath, 'utf8');
    const names = new Set();
    for (const m of raw.matchAll(/^\s*([a-z0-9][a-z0-9_-]{2,40})\|/gm)) {
      if (!FORBIDDEN_CORE_SERVICES.has(m[1])) names.add(m[1]);
    }
    return names.size >= 5 ? names : fallback;
  } catch {
    return fallback;
  }
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, Math.max(1, ms));
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function getTargetMetricSpec(signal) {
  switch (signal.recommendedAction) {
    case 'trigger_embedding_rebuild':
      return { subsystem: 'LANTERN', key: 'semantic_approx_missing', lowerIsBetter: true };
    case 'trigger_session_index':
      return { subsystem: 'WEAVE', key: 'index_age_sec', lowerIsBetter: true };
    case 'trigger_atlas_governance_safe':
      return { subsystem: 'ATLAS', key: 'sessions_total_mb', lowerIsBetter: true };
    case 'restart_stalled_worker':
      return { subsystem: signal.subsystem, key: 'worker_health', lowerIsBetter: false };
    case 'checkpoint_telemetry_wal':
      return { subsystem: 'PULSE', key: 'telemetry_wal_mb', lowerIsBetter: true };
    default:
      return null;
  }
}

function readMetricFromSnapshot(snapshot, spec) {
  if (!snapshot || !spec) return null;
  if (spec.key === 'telemetry_wal_mb') return snapshot.telemetry?.walMB ?? null;
  const sub = (snapshot.subsystems || []).find((s) => s.id === spec.subsystem);
  if (!sub) return null;
  const m = (sub.metrics || []).find((x) => x.key === spec.key);
  if (!m) return null;
  return typeof m.numericValue === 'number' ? m.numericValue : (typeof m.value === 'number' ? m.value : null);
}

/**
 * Emit a read-only L2 Self-Improvement Proposal JSON (never mutates code/persona/rules).
 */
export function emitL2Proposal({ root, signal, reason, store, nowMs = Date.now() }) {
  const slug = String(signal.id || 'pulse').replace(/[^a-z0-9_-]+/gi, '-').toLowerCase();
  const day = new Date(nowMs + 8 * HOUR_MS).toISOString().slice(0, 10);
  const propId = `pulse-l2-${day}-${slug}`;
  const outDir = path.join(root, 'gpt-workspace', 'self-iterations');
  const outPath = path.join(outDir, `${propId}.json`);
  const proposal = {
    schemaVersion: 1,
    id: propId,
    source: 'pulse-phase3-l2',
    status: 'proposed',
    createdAt: new Date(nowMs).toISOString(),
    signalId: signal.id,
    subsystem: signal.subsystem,
    component: signal.component || null,
    severity: signal.severity,
    title: `PULSE L2 自我改善提案：${signal.title}`,
    reason: sanitizeText(reason, 300),
    impact: sanitizeText(signal.impact || '', 300),
    evidenceRef: signal.evidenceRef || null,
    guardrail: 'READ_ONLY_PROPOSAL: requires operator approval before any code/config change; L3 redlines strictly untouched.',
  };
  try {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o750 });
    if (!fs.existsSync(outPath)) {
      fs.writeFileSync(outPath, JSON.stringify(proposal, null, 2) + '\n', 'utf8');
    }
  } catch { /* ignore */ }

  if (store && typeof store.recordAuditEvent === 'function') {
    store.recordAuditEvent({
      ts: nowMs,
      subsystem: signal.subsystem,
      kind: 'l2_proposal',
      actor: 'pulse-volition',
      summary: `升级 L2 提案 [${propId}]：${reason}`.slice(0, 380),
      detail: { proposalId: propId, signalId: signal.id, component: signal.component || null },
      ref: `proposal:${propId}`,
    });
  }
  return proposal;
}

/**
 * Execute one approved L1 action with all hard preconditions & post-assertions.
 * Supports dependency injection (`executors`) for clean isolated unit tests.
 */
async function executeApprovedAction({ action, signal, root, dataDir, svDataDir, svHealthUrl, telemetryDbPath, snapshot, cfg, dryRun = false, executors = {} }) {
  if (!APPROVED_L1_ACTIONS.includes(action)) {
    return { outcome: 'rejected', detail: `action '${action}' is not in approved L1 whitelist` };
  }

  // 1. trigger_embedding_rebuild
  if (action === 'trigger_embedding_rebuild') {
    const load1 = snapshot?.host?.load1 ?? 99;
    const memPct = snapshot?.host?.memUsedPct ?? 100;
    if (load1 >= cfg.embeddingMaxLoad1 || memPct >= cfg.embeddingMaxMemPct) {
      return { outcome: 'skipped', detail: `resource_gate_blocked (load1=${load1}, mem=${memPct}%)` };
    }
    // Check no active argent-host turn
    let activeTurns = 0;
    if (executors.checkActiveTurns) {
      activeTurns = await executors.checkActiveTurns();
    } else {
      const tok = readLocalSvToken(svDataDir);
      const st = await probeLocalJson(`${svHealthUrl}/api/harness/status`, 2000, tok ? { 'X-Argent-Token': tok } : {});
      if (st.ok && Array.isArray(st.data?.activeTurns)) activeTurns = st.data.activeTurns.length;
    }
    if (activeTurns > 0) {
      return { outcome: 'skipped', detail: `active_sv_turns=${activeTurns}` };
    }
    if (dryRun) return { outcome: 'dry_run', detail: 'would run embedding-rebuild.sh' };
    if (executors.trigger_embedding_rebuild) return await executors.trigger_embedding_rebuild();
    execFileSync('/usr/bin/env', ['bash', path.join(dataDir, 'embedding-rebuild.sh')], {
      cwd: root,
      timeout: 180_000,
      stdio: 'pipe',
    });
    return { outcome: 'executed', detail: 'embedding-rebuild.sh exited 0' };
  }

  // 2. trigger_session_index
  if (action === 'trigger_session_index') {
    const idxLock = path.join(dataDir, 'pulse', '.session-index.lock');
    if (!acquireExclusiveLock(idxLock, 300_000)) {
      return { outcome: 'skipped', detail: 'session_index_lock_busy' };
    }
    try {
      if (dryRun) return { outcome: 'dry_run', detail: 'would run session-index-build.mjs under lock' };
      if (executors.trigger_session_index) return await executors.trigger_session_index();
      execFileSync(process.execPath, [path.join(dataDir, 'session-index-build.mjs')], {
        cwd: root,
        timeout: 90_000,
        stdio: 'pipe',
      });
      return { outcome: 'executed', detail: 'session-index-build.mjs completed under lock' };
    } finally {
      releaseLock(idxLock);
    }
  }

  // 3. trigger_atlas_governance_safe
  if (action === 'trigger_atlas_governance_safe') {
    const eventsDir = path.join(root, 'repo', 'argent', 'atlas', 'memory', 'events');
    const vaultDb = path.join(svDataDir, 'tool-vault', 'vault-index.db');
    const beforeEvents = executors.countEvents ? executors.countEvents() : countDirFiles(eventsDir, '.json');
    const beforeVault = executors.countVault ? executors.countVault() : (readVaultDbStats(vaultDb)?.records ?? null);

    if (dryRun) {
      return { outcome: 'dry_run', detail: `would run governor.mjs --apply --pass=frames,indexes (beforeEvents=${beforeEvents}, beforeVault=${beforeVault})` };
    }
    if (executors.trigger_atlas_governance_safe) {
      const r = await executors.trigger_atlas_governance_safe();
      if (r && r.outcome !== 'executed') return r;
    } else {
      execFileSync(process.execPath, [
        path.join(root, 'repo', 'argent', 'atlas', 'governance', 'governor.mjs'),
        '--apply',
        '--pass=frames,indexes',
      ], { cwd: root, timeout: 180_000, stdio: 'pipe' });
    }
    const afterEvents = executors.countEvents ? executors.countEvents() : countDirFiles(eventsDir, '.json');
    const afterVault = executors.countVault ? executors.countVault() : (readVaultDbStats(vaultDb)?.records ?? null);
    if (beforeEvents != null && afterEvents != null && afterEvents < beforeEvents) {
      return { outcome: 'failed', detail: `ASSERTION_FAILED: event_files dropped ${beforeEvents} -> ${afterEvents}` };
    }
    if (beforeVault != null && afterVault != null && afterVault < beforeVault) {
      return { outcome: 'failed', detail: `ASSERTION_FAILED: vault_records dropped ${beforeVault} -> ${afterVault}` };
    }
    return {
      outcome: 'executed',
      detail: `governor --pass=frames,indexes ok (events ${beforeEvents}->${afterEvents}, vault ${beforeVault}->${afterVault})`,
    };
  }

  // 4. restart_stalled_worker
  if (action === 'restart_stalled_worker') {
    const workerId = String(signal.meta?.workerId || signal.component || '').trim();
    if (!workerId || FORBIDDEN_CORE_SERVICES.has(workerId)) {
      return { outcome: 'rejected', detail: `forbidden_core_service: ${workerId || 'empty'}` };
    }
    const allowlist = executors.workerAllowlist || loadSupervisorWorkerAllowlist(root);
    if (!allowlist.has(workerId)) {
      return { outcome: 'rejected', detail: `worker_not_in_supervisor_allowlist: ${workerId}` };
    }
    // Capture L0 log tail before killing
    const preLog = extractSanitizedLogSnippets(root, signal.subsystem, workerId, { maxLines: 20 });
    const comp = (snapshot?.subsystems || []).flatMap((s) => s.components || []).find((c) => c.id === workerId);
    const pid = comp?.pid || null;
    if (!pid || !Number.isInteger(pid) || pid <= 1) {
      return { outcome: 'skipped', detail: `worker ${workerId} has no live PID (supervisor should already respawn)` };
    }
    if (dryRun) {
      return { outcome: 'dry_run', detail: `would SIGTERM->10s->SIGKILL worker ${workerId} (PID ${pid})`, preLogCount: preLog.length };
    }
    if (executors.restart_stalled_worker) {
      return await executors.restart_stalled_worker({ workerId, pid, preLog });
    }
    let forcedKill = false;
    try {
      process.kill(pid, 'SIGTERM');
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && isPidAlive(pid)) {
        sleepSync(250);
      }
      if (isPidAlive(pid)) {
        process.kill(pid, 'SIGKILL');
        forcedKill = true;
      }
    } catch (err) {
      if (err?.code !== 'ESRCH') {
        return { outcome: 'failed', detail: `kill_error: ${err?.message || err}` };
      }
    }
    return {
      outcome: 'executed',
      detail: `worker ${workerId} PID ${pid} stopped (${forcedKill ? 'SIGKILL after 10s' : 'graceful SIGTERM'}); supervisor respawns in 5s`,
    };
  }

  // 5. checkpoint_telemetry_wal
  if (action === 'checkpoint_telemetry_wal') {
    if (dryRun) return { outcome: 'dry_run', detail: 'would run PRAGMA wal_checkpoint(PASSIVE)' };
    if (executors.checkpoint_telemetry_wal) return await executors.checkpoint_telemetry_wal();
    const db = new DatabaseSync(telemetryDbPath, { timeout: 3000 });
    try {
      db.exec('PRAGMA busy_timeout = 3000;');
      const row = db.prepare('PRAGMA wal_checkpoint(PASSIVE);').get();
      const busy = Number(row?.busy ?? 0);
      if (busy > 0) {
        // AGY #3: busy > 0 -> skipped, do NOT burn circuit breaker quota
        return { outcome: 'skipped', detail: `wal_checkpoint_passive_busy (busy=${busy}, log=${row?.log}, checkpointed=${row?.checkpointed})` };
      }
      return { outcome: 'executed', detail: `wal_checkpoint(PASSIVE) ok (log=${row?.log}, checkpointed=${row?.checkpointed})` };
    } finally {
      db.close();
    }
  }

  return { outcome: 'rejected', detail: 'unhandled_action' };
}

/**
 * Evaluate firing signals for L1 remediation with global mutex, 1h global cap,
 * per-target 2h/24h circuit breaker, human cooldown, quiet hours, and change anchors.
 */
export async function runL1Remediations({
  root,
  dataDir,
  svDataDir,
  svHealthUrl,
  telemetryDbPath,
  snapshot,
  firingSignals = [],
  store,
  nowMs = Date.now(),
  dryRun = false,
  forceQuietOverride = false,
  executors = {},
}) {
  const cfg = loadL1Config(dataDir);
  const results = [];
  if (!cfg.enabled) {
    return { enabled: false, results, skippedReason: 'l1_disabled_by_config' };
  }

  const candidates = firingSignals.filter((s) => s && s.recommendedLevel === 'L1' && s.recommendedAction);
  if (!candidates.length) {
    return { enabled: true, results, skippedReason: null };
  }

  const globalLockPath = path.join(dataDir, 'pulse', '.l1-global.lock');
  if (!acquireExclusiveLock(globalLockPath, 300_000)) {
    return { enabled: true, results: [{ outcome: 'skipped', detail: 'global_l1_mutex_busy' }], skippedReason: 'global_l1_mutex_busy' };
  }

  try {
    const history = (store && typeof store.getMeta === 'function' ? store.getMeta('l1_action_history') : null) || [];
    const recent1hExecs = history.filter((h) => h.outcome === 'executed' && nowMs - h.atMs <= HOUR_MS).length;
    const humanCooldown = checkHumanCooldown(dataDir, nowMs, cfg.humanCooldownMinutes);
    const quiet = !forceQuietOverride && isQuietHoursCst(nowMs, cfg);
    let ranIndexOrEmbedThisSweep = false;

    for (const sig of candidates) {
      const action = sig.recommendedAction;
      const targetKey = `${action}::${sig.component || sig.subsystem}`;
      const actionId = `l1_${crypto.randomBytes(4).toString('hex')}`;

      if (!cfg.allowActions.includes(action)) {
        results.push({ actionId, signalId: sig.id, action, targetKey, outcome: 'skipped', detail: 'action_not_enabled_in_l1_config', atMs: nowMs });
        continue;
      }

      if (humanCooldown.active) {
        results.push({ actionId, signalId: sig.id, action, targetKey, outcome: 'skipped', detail: humanCooldown.reason, atMs: nowMs });
        continue;
      }

      if (quiet && sig.severity !== 'crit') {
        results.push({ actionId, signalId: sig.id, action, targetKey, outcome: 'skipped', detail: 'quiet_hours_cst', atMs: nowMs });
        continue;
      }

      // SV review: embedding rebuild & session index share .index-trigger.lock; never run both in one sweep
      if ((action === 'trigger_embedding_rebuild' || action === 'trigger_session_index') && ranIndexOrEmbedThisSweep) {
        results.push({ actionId, signalId: sig.id, action, targetKey, outcome: 'skipped', detail: 'mutex_embedding_vs_index_same_sweep', atMs: nowMs });
        continue;
      }

      const globalExecutedNow = recent1hExecs + results.filter((r) => r.outcome === 'executed').length;
      if (globalExecutedNow >= cfg.globalMaxPerHour) {
        results.push({ actionId, signalId: sig.id, action, targetKey, outcome: 'skipped', detail: `global_1h_cap_reached (${globalExecutedNow}/${cfg.globalMaxPerHour})`, atMs: nowMs });
        continue;
      }

      // Per-target circuit breaker: count only actual executed/failed attempts (NOT 'skipped')
      const targetRuns2h = history.filter((h) => h.targetKey === targetKey && (h.outcome === 'executed' || h.outcome === 'failed') && nowMs - h.atMs <= 2 * HOUR_MS).length;
      const targetRuns24h = history.filter((h) => h.targetKey === targetKey && (h.outcome === 'executed' || h.outcome === 'failed') && nowMs - h.atMs <= DAY_MS).length;

      if (targetRuns24h >= cfg.perTargetMax24h) {
        // 3rd attempt -> TRIP CIRCUIT & escalate to L2 proposal
        const rec = {
          actionId,
          signalId: sig.id,
          subsystem: sig.subsystem,
          component: sig.component || null,
          action,
          targetKey,
          outcome: 'tripped',
          detail: `circuit_open: reached ${targetRuns24h}/${cfg.perTargetMax24h} in 24h; escalated to L2`,
          atMs: nowMs,
          at: new Date(nowMs).toISOString(),
        };
        results.push(rec);
        history.push(rec);
        emitL2Proposal({ root, signal: sig, reason: `L1 动作 ${action} 24h 内已触发 ${targetRuns24h} 次仍未恢复，熔断并升级 L2 根治提案`, store, nowMs });
        continue;
      }

      if (targetRuns2h >= cfg.perTargetMax2h) {
        results.push({ actionId, signalId: sig.id, action, targetKey, outcome: 'skipped', detail: `target_2h_cooldown (${targetRuns2h}/${cfg.perTargetMax2h})`, atMs: nowMs });
        continue;
      }

      const metricSpec = getTargetMetricSpec(sig);
      const beforeVal = readMetricFromSnapshot(snapshot, metricSpec);

      let execOut;
      try {
        execOut = await executeApprovedAction({
          action,
          signal: sig,
          root,
          dataDir,
          svDataDir,
          svHealthUrl,
          telemetryDbPath,
          snapshot,
          cfg,
          dryRun,
          executors,
        });
      } catch (err) {
        execOut = { outcome: 'failed', detail: sanitizeText(String(err?.message || err), 200) };
      }

      const rec = {
        actionId,
        signalId: sig.id,
        subsystem: sig.subsystem,
        component: sig.component || null,
        action,
        targetKey,
        outcome: execOut.outcome,
        detail: sanitizeText(execOut.detail || '', 260),
        atMs: nowMs,
        at: new Date(nowMs).toISOString(),
        metricSpec,
        beforeValue: beforeVal,
        verify1hAtMs: execOut.outcome === 'executed' ? nowMs + HOUR_MS : null,
        verify24hAtMs: execOut.outcome === 'executed' ? nowMs + DAY_MS : null,
        verified1h: null,
        verified24h: null,
      };
      results.push(rec);

      if (execOut.outcome === 'executed' || execOut.outcome === 'failed') {
        history.push(rec);
        if (action === 'trigger_embedding_rebuild' || action === 'trigger_session_index') {
          ranIndexOrEmbedThisSweep = true;
        }
        if (store && typeof store.recordAuditEvent === 'function') {
          store.recordAuditEvent({
            ts: nowMs,
            subsystem: sig.subsystem,
            kind: execOut.outcome === 'executed' ? 'change_anchor' : 'volition_action',
            actor: 'pulse-l1',
            summary: `L1 [${actionId}] ${action} (${execOut.outcome})：${rec.detail}`.slice(0, 380),
            detail: { actionId, signalId: sig.id, action, outcome: execOut.outcome, beforeValue: beforeVal, metricSpec },
            ref: `l1:${actionId}`,
          });
        }
      }
    }

    // Prune history older than 14 days & cap length
    const trimmed = history.filter((h) => nowMs - (h.atMs || 0) <= 14 * DAY_MS).slice(-200);
    if (!dryRun && store && typeof store.setMeta === 'function') {
      store.setMeta('l1_action_history', trimmed);
    }
    return { enabled: true, results, skippedReason: null };
  } finally {
    releaseLock(globalLockPath);
  }
}

/**
 * Check pending change anchors at T+1h and T+24h, evaluate Before/After metric improvement,
 * record `anchor_verified` audit events, and return objective verdicts for VOLITION methodOp feedback.
 */
export function verifyPendingAnchors({ snapshot, store, nowMs = Date.now() }) {
  if (!store || typeof store.getMeta !== 'function') return [];
  const history = store.getMeta('l1_action_history') || [];
  let changed = false;
  const verifiedNow = [];

  for (const h of history) {
    if (!h || h.outcome !== 'executed' || !h.metricSpec) continue;
    for (const [windowKey, dueField, resField] of [['1h', 'verify1hAtMs', 'verified1h'], ['24h', 'verify24hAtMs', 'verified24h']]) {
      if (h[resField] || !h[dueField] || nowMs < h[dueField]) continue;
      const afterVal = readMetricFromSnapshot(snapshot, h.metricSpec);
      let verdict = 'unobserved';
      if (h.metricSpec.key === 'worker_health') {
        const comp = (snapshot?.subsystems || []).flatMap((s) => s.components || []).find((c) => c.id === h.component);
        verdict = comp && comp.health === 'ok' ? 'improved' : 'unchanged';
      } else if (typeof h.beforeValue === 'number' && typeof afterVal === 'number') {
        const delta = afterVal - h.beforeValue;
        const better = h.metricSpec.lowerIsBetter ? (delta < 0) : (delta > 0);
        const worse = h.metricSpec.lowerIsBetter ? (delta > 0) : (delta < 0);
        verdict = better ? 'improved' : (worse ? 'worsened' : 'unchanged');
      }
      const check = {
        window: windowKey,
        at: new Date(nowMs).toISOString(),
        atMs: nowMs,
        beforeValue: h.beforeValue,
        afterValue: afterVal,
        verdict,
      };
      h[resField] = check;
      changed = true;
      verifiedNow.push({ actionId: h.actionId, action: h.action, subsystem: h.subsystem, ...check });

      if (typeof store.recordAuditEvent === 'function') {
        store.recordAuditEvent({
          ts: nowMs,
          subsystem: h.subsystem,
          kind: 'volition_action',
          actor: 'pulse-verifier',
          summary: `T+${windowKey} 锚点回验 [${h.actionId}] ${h.action}：${h.beforeValue ?? '?'} → ${afterVal ?? '?'} (${verdict})`.slice(0, 380),
          detail: { actionId: h.actionId, window: windowKey, beforeValue: h.beforeValue, afterValue: afterVal, verdict },
          ref: `verify:${h.actionId}:${windowKey}`,
        });
      }
    }
  }

  if (changed && typeof store.setMeta === 'function') {
    store.setMeta('l1_action_history', history);
  }
  return verifiedNow;
}

/**
 * Build non-sensitive per-subsystem VOLITION linkage summaries for `latest.json`,
 * argent-host PULSE Panel Section ④, and Antigravity `pulse_snapshot_read`.
 */
export function buildVolitionLinkageBySubsystem({ snapshot, store, signalEval, root, nowMs = Date.now() }) {
  const history = (store && typeof store.getMeta === 'function' ? store.getMeta('l1_action_history') : null) || [];
  const proposalsDir = path.join(root, 'gpt-workspace', 'self-iterations');
  const proposals = [];
  try {
    if (fs.existsSync(proposalsDir)) {
      for (const name of fs.readdirSync(proposalsDir)) {
        if (!name.startsWith('pulse-l2-') || !name.endsWith('.json')) continue;
        const p = readJsonSafe(path.join(proposalsDir, name));
        if (p && p.status === 'proposed') proposals.push(p);
      }
    }
  } catch { /* ignore */ }

  const firing = Array.isArray(signalEval?.firingSignals) ? signalEval.firingSignals : [];
  const map = {};
  for (const s of (snapshot?.subsystems || [])) {
    const id = s.id;
    const subFiring = firing.filter((f) => f.subsystem === id);
    const subActions = history
      .filter((h) => h.subsystem === id && nowMs - (h.atMs || 0) <= 7 * DAY_MS)
      .slice(-5)
      .reverse()
      .map((h) => ({
        actionId: h.actionId,
        action: h.action,
        component: h.component,
        outcome: h.outcome,
        at: h.at,
        detail: h.detail,
        verified1h: h.verified1h ? { verdict: h.verified1h.verdict, before: h.verified1h.beforeValue, after: h.verified1h.afterValue } : null,
        verified24h: h.verified24h ? { verdict: h.verified24h.verdict, before: h.verified24h.beforeValue, after: h.verified24h.afterValue } : null,
      }));
    const subProposals = proposals
      .filter((p) => p.subsystem === id)
      .slice(0, 5)
      .map((p) => ({ id: p.id, title: p.title, reason: p.reason, createdAt: p.createdAt }));
    map[id] = {
      linkedIncidents: subFiring.length,
      firingSignals: subFiring.map((f) => ({ id: f.id, channel: f.channel, severity: f.severity, title: f.title, recommendedLevel: f.recommendedLevel })),
      recentActions: subActions,
      pendingProposals: id === 'VOLITION' ? Math.max(s.volition?.pendingProposals || 0, subProposals.length) : subProposals.length,
      proposals: subProposals,
    };
  }
  return map;
}
