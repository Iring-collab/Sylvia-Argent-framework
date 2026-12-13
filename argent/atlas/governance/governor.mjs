#!/usr/bin/env node
// repo/argent/atlas/governance/governor.mjs
// ATLAS Memory Governance（星图记忆治理）总控调度器 —— 全四支柱完整版（frames / indexes / tiers / facts）

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GOVERNANCE_SCHEMA_VERSION,
  GOVERNANCE_COMPONENT_ID,
  resolveGovernanceConfig,
} from './config.mjs';
import { runFrameCompactorPass } from './frame-compactor.mjs';
import { runIndexHygienePass } from './index-hygiene.mjs';
import { runTierLifecyclePass } from './tier-lifecycle.mjs';
import { runFactGovernancePass } from './fact-governance.mjs';

const VALID_PASSES = ['frames', 'indexes', 'tiers', 'facts'];

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function appendLog(logPath, line) {
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, 'utf8');
  } catch {}
}

function acquireLock(lockFile) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  try {
    fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    try {
      const oldPid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (oldPid && oldPid !== process.pid && fs.existsSync(`/proc/${oldPid}`)) {
        return false;
      }
      fs.rmSync(lockFile, { force: true });
      fs.writeFileSync(lockFile, String(process.pid), { flag: 'wx' });
      return true;
    } catch {
      return false;
    }
  }
}

function readJsonSafe(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function parsePassSelection(passArg) {
  if (!passArg || passArg === 'all') return [...VALID_PASSES];
  const requested = String(passArg)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const selected = [];
  for (const r of requested) {
    if (r === 'all') return [...VALID_PASSES];
    if (!VALID_PASSES.includes(r)) {
      throw new Error(`Unknown ATLAS governance pass: ${r} (valid: ${VALID_PASSES.join(', ')})`);
    }
    if (!selected.includes(r)) selected.push(r);
  }
  return selected.length ? selected : [...VALID_PASSES];
}

export function runAtlasGovernance(opts = {}) {
  const cfg = resolveGovernanceConfig(opts);
  const dryRun = opts.apply === true ? false : (opts.dryRun !== undefined ? Boolean(opts.dryRun) : true);
  const selectedPasses = parsePassSelection(opts.pass || 'all');
  const forceCensus = Boolean(opts.census);
  const nowMs = Number(opts.nowMs) || Date.now();

  if (!acquireLock(cfg.lockFile)) {
    return { ok: true, skipped: true, reason: 'another_governor_running', component: GOVERNANCE_COMPONENT_ID };
  }

  const startedAt = new Date(nowMs).toISOString();
  const t0 = Date.now();
  const prevHealth = readJsonSafe(cfg.healthPath) || {};
  const prevVaultHealth = readJsonSafe(cfg.vaultHealthPath) || null;
  const passResults = {};

  try {
    for (const passName of selectedPasses) {
      if (passName === 'frames') {
        passResults.frames = runFrameCompactorPass(cfg, {
          dryRun,
          forceCensus,
          prevPassHealth: prevHealth?.passes?.frames || prevVaultHealth,
          nowMs,
        });
      } else if (passName === 'indexes') {
        passResults.indexes = runIndexHygienePass(cfg, {
          dryRun,
          nowMs,
        });
      } else if (passName === 'tiers') {
        passResults.tiers = runTierLifecyclePass(cfg, {
          dryRun,
          nowMs,
        });
      } else if (passName === 'facts') {
        passResults.facts = runFactGovernancePass(cfg, {
          dryRun,
          nowMs,
        });
      }
    }

    const elapsedMs = Date.now() - t0;
    const allOk = Object.values(passResults).every((r) => r.ok !== false);

    const health = {
      schema: GOVERNANCE_SCHEMA_VERSION,
      component: GOVERNANCE_COMPONENT_ID,
      module: 'ATLAS',
      ok: allOk,
      status: allOk ? 'healthy' : 'warning',
      dryRun,
      startedAt,
      finishedAt: new Date().toISOString(),
      elapsedMs,
      selectedPasses,
      passes: {
        ...(prevHealth?.passes || {}),
        ...passResults,
      },
    };

    if (!dryRun || !fs.existsSync(cfg.healthPath)) {
      atomicWriteJson(cfg.healthPath, health);
    }

    if (passResults.frames && (!dryRun || !fs.existsSync(cfg.vaultHealthPath))) {
      const f = passResults.frames;
      atomicWriteJson(cfg.vaultHealthPath, {
        schema: 1,
        managedBy: GOVERNANCE_COMPONENT_ID,
        ok: f.ok,
        status: f.status,
        dryRun: f.dryRun,
        startedAt,
        finishedAt: health.finishedAt,
        elapsedMs: f.elapsedMs,
        config: f.config,
        vault: f.vault,
        lastRun: f.lastRun,
        integrity: f.integrity,
        backupGc: f.backupGc,
        censusAt: f.censusAt,
        census: f.census,
      });
    }

    const fr = passResults.frames;
    const ix = passResults.indexes;
    const tr = passResults.tiers;
    const fc = passResults.facts;
    const summaryBits = [
      `ok=${health.ok}`,
      `dry=${dryRun}`,
      `passes=${selectedPasses.join(',')}`,
      ...(fr ? [
        `frames(scanned=${fr.lastRun.scannedSessions},applied=${fr.lastRun.appliedCount},tool=${fr.lastRun.foldedToolFrames},rsn=${fr.lastRun.foldedReasoningFrames},saved=${fr.lastRun.savedMB}MB,sample=${fr.integrity.samplePassed}/${fr.integrity.sampleChecked},gc=${fr.backupGc.cleaned}/${fr.backupGc.reclaimedMB}MB)`,
      ] : []),
      ...(ix ? [
        `indexes(dbs=${ix.summary.managedCount},wal=${ix.summary.totalWalBeforeMB}->${ix.summary.totalWalAfterMB}MB,ckpt=${ix.summary.checkpointsSucceeded}/${ix.summary.checkpointsAttempted},retired=${ix.summary.retiredCleanedCount}/${ix.summary.retiredReclaimedMB}MB)`,
      ] : []),
      ...(tr ? [
        `tiers(stm=${tr.shortTerm.action}:${Math.round((tr.shortTerm.beforeBytes || 0) / 1024)}->${Math.round((tr.shortTerm.afterBytes || 0) / 1024)}KB,ltm_cand=${tr.longTermCandidates.candidatesCount}/${tr.longTermCandidates.eligibleCount})`,
      ] : []),
      ...(fc ? [
        `facts(db=${fc.dbState},edges=+${fc.supersessions.insertedEdges}/${fc.supersessions.totalEdgesAfter},cur=${fc.supersessions.currentActiveEdgesAfter},closures=+${fc.supersessions.insertedClosures}/${fc.supersessions.totalClosuresAfter},dup=${fc.duplicates.exactClusterCount}/${fc.duplicates.nearClusterCount})`,
      ] : []),
      `elapsed=${elapsedMs}ms`,
    ];
    appendLog(cfg.logPath, summaryBits.join(' '));
    return health;
  } finally {
    try { fs.rmSync(cfg.lockFile, { force: true }); } catch {}
  }
}

function parseCli(argv) {
  const opts = { apply: false, dryRun: true, pass: 'all' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') { opts.apply = true; opts.dryRun = false; }
    else if (a === '--dry-run') { opts.apply = false; opts.dryRun = true; }
    else if (a === '--census') opts.census = true;
    else if (a === '--no-reasoning') opts.foldReasoning = false;
    else if (a === '--no-reclaim-retired') opts.reclaimRetiredDerived = false;
    else if (a.startsWith('--pass=')) opts.pass = a.slice('--pass='.length);
    else if (a === '--pass' && argv[i + 1]) opts.pass = argv[++i];
    else if (a === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (a === '--sessions-dir' && argv[i + 1]) opts.sessionsDir = argv[++i];
    else if (a === '--vault-dir' && argv[i + 1]) opts.vaultDir = argv[++i];
    else if (a === '--min-idle-min' && argv[i + 1]) opts.minIdleMs = (Number(argv[++i]) || 0) * 60_000;
    else if (a === '--reasoning-idle-hours' && argv[i + 1]) opts.reasoningMinIdleMs = (Number(argv[++i]) || 0) * 3600_000;
    else if (a === '--min-chars' && argv[i + 1]) opts.minFoldChars = Number(argv[++i]) || 4096;
    else if (a === '--min-reasoning-chars' && argv[i + 1]) opts.minReasoningChars = Number(argv[++i]) || 1024;
    else if (a === '--gc-hours' && argv[i + 1]) opts.gcHours = Number(argv[++i]);
    else if (a === '--sample' && argv[i + 1]) opts.sampleCount = Number(argv[++i]) || 40;
    else if (a === '--wal-threshold-mb' && argv[i + 1]) opts.walCheckpointThresholdBytes = (Number(argv[++i]) || 16) * 1024 * 1024;
    else if (a === '--short-term-max-chars' && argv[i + 1]) opts.shortTermMaxChars = Number(argv[++i]) || 160000;
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const res = runAtlasGovernance(parseCli(process.argv.slice(2)));
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) process.exitCode = 1;
}
