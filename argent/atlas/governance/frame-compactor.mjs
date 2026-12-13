// repo/argent/atlas/governance/frame-compactor.mjs
// ATLAS Memory Governance · Pass 1: 冷层会话帧无损外置、严格等效验真与备份回收

import { createAtlasToolVault } from '../core/tool-vault.mjs';
import {
  slimSessionsDirectory,
  hydrateSessionFrames,
  gcVerifiedBackups,
  analyzeSessionsStorage,
} from '../tools/slim-session-tools.mjs';

export function runFrameCompactorPass(cfg, {
  dryRun = true,
  forceCensus = false,
  prevPassHealth = null,
  nowMs = Date.now(),
} = {}) {
  const p = cfg.policies.frames;
  const t0 = Date.now();
  const vault = createAtlasToolVault(cfg.vaultDir);

  let slimRes;
  const newlyVerified = [];
  const brokenNew = [];
  let sampleRes;
  let gcRes;
  let vaultStats;
  let shards;

  try {
    slimRes = slimSessionsDirectory({
      sessionsDir: cfg.sessionsDir,
      vaultDir: cfg.vaultDir,
      backupDir: cfg.backupDir,
      apply: !dryRun,
      minFoldChars: p.minFoldChars,
      minIdleMs: p.minIdleMs,
      foldReasoning: p.foldReasoning,
      minReasoningChars: p.minReasoningChars,
      reasoningMinIdleMs: p.reasoningMinIdleMs,
      statePath: cfg.slimStatePath,
      nowMs,
    });

    for (const s of slimRes.appliedSessions) {
      const h = hydrateSessionFrames({
        framesPath: s.framesPath,
        vault,
        verifySha: true,
        includeFrames: false,
      });
      newlyVerified.push({
        sessionId: s.sessionId,
        ok: h.ok,
        pointerFrames: h.pointerFrames,
        toolPointerFrames: h.toolPointerFrames,
        reasoningPointerFrames: h.reasoningPointerFrames,
        brokenCount: h.brokenCount,
      });
      if (!h.ok) brokenNew.push(h);
    }

    sampleRes = vault.sampleVerify(p.sampleCount);

    gcRes = gcVerifiedBackups({
      backupDir: cfg.backupDir,
      vault,
      maxAgeHours: p.gcHours,
      dryRun,
      nowMs,
    });

    vaultStats = vault.stats();
    shards = vault.listShards();
  } finally {
    vault.close();
  }

  const prevCensusAt = Date.parse(prevPassHealth?.censusAt || '');
  const shouldCensus =
    Boolean(forceCensus) ||
    !Number.isFinite(prevCensusAt) ||
    (nowMs - prevCensusAt >= p.censusIntervalMs) ||
    (!dryRun && slimRes.appliedSessions.length > 0);
  const census = shouldCensus ? analyzeSessionsStorage(cfg.sessionsDir) : (prevPassHealth?.census || null);
  const censusAt = shouldCensus ? new Date(nowMs).toISOString() : (prevPassHealth?.censusAt || null);

  const elapsedMs = Date.now() - t0;
  const integrityOk = brokenNew.length === 0 && sampleRes.ok && gcRes.ok;

  return {
    pass: 'frames',
    ok: integrityOk,
    status: integrityOk ? 'healthy' : 'integrity_warning',
    dryRun,
    elapsedMs,
    config: {
      minIdleMin: Math.round(p.minIdleMs / 60_000),
      minFoldChars: p.minFoldChars,
      foldReasoning: p.foldReasoning,
      minReasoningChars: p.minReasoningChars,
      reasoningMinIdleHours: Math.round(p.reasoningMinIdleMs / 3600_000),
      gcHours: p.gcHours,
      sampleCount: p.sampleCount,
    },
    vault: {
      ...vaultStats,
      compressedMB: Number(((vaultStats.compressedBytes || 0) / 1048576).toFixed(2)),
      rawMB: Number(((vaultStats.rawBytes || 0) / 1048576).toFixed(2)),
      sealedShards: shards.filter((s) => s.sealed === 1).length,
      shards,
    },
    lastRun: {
      scannedSessions: slimRes.scannedSessions,
      skippedCleanCache: slimRes.skippedCleanCache,
      skippedHot: slimRes.skippedHot,
      skippedConcurrent: slimRes.skippedConcurrent,
      appliedCount: slimRes.appliedSessions.length,
      eligibleFrames: slimRes.totalEligibleFrames,
      eligibleToolResults: slimRes.totalEligibleToolResults,
      eligibleToolCalls: slimRes.totalEligibleToolCalls,
      eligibleReasoning: slimRes.totalEligibleReasoning,
      foldedFrames: slimRes.totalFoldedFrames,
      foldedToolFrames: slimRes.totalFoldedToolFrames,
      foldedReasoningFrames: slimRes.totalFoldedReasoningFrames,
      savedBytes: slimRes.totalSavedBytes,
      savedMB: Number((slimRes.totalSavedBytes / 1048576).toFixed(2)),
    },
    integrity: {
      ok: integrityOk,
      newlyVerifiedCount: newlyVerified.length,
      brokenNewCount: brokenNew.length,
      brokenNew: brokenNew.slice(0, 10),
      sampleChecked: sampleRes.checked,
      samplePassed: sampleRes.passed,
      sampleFailed: sampleRes.failedCount,
      sampleFailures: sampleRes.failed,
    },
    backupGc: gcRes,
    censusAt,
    census,
  };
}
