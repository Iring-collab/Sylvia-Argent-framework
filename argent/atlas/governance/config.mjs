// repo/argent/atlas/governance/config.mjs
// ATLAS Memory Governance（星图记忆治理）统一策略与路径配置（纯 JS，零外部依赖）

import path from 'node:path';

export const GOVERNANCE_SCHEMA_VERSION = 1;
export const GOVERNANCE_COMPONENT_ID = 'atlas-memory-governance';

export function resolveGovernanceConfig(overrides = {}) {
  const root = path.resolve(overrides.root || process.env.ARGENT_ROOT || process.cwd());
  const repoDir = path.resolve(overrides.repoDir || path.join(root, 'repo'));
  const dataDir = path.resolve(overrides.dataDir || path.join(root, 'argent-data'));
  const svDataDir = path.resolve(overrides.svDataDir || path.join(root, 'argent-host/data'));
  const govDir = path.resolve(overrides.govDir || path.join(dataDir, 'atlas-governance'));
  const vaultDir = path.resolve(overrides.vaultDir || path.join(dataDir, 'atlas-tool-vault'));
  const atlasMemDir = path.resolve(overrides.atlasMemDir || path.join(repoDir, 'argent/atlas/memory'));

  return {
    root,
    repoDir,
    dataDir,
    svDataDir,
    govDir,
    vaultDir,
    atlasMemDir,
    sessionsDir: path.resolve(overrides.sessionsDir || path.join(svDataDir, 'sessions')),
    metaDbPath: path.resolve(overrides.metaDbPath || path.join(svDataDir, 'meta.sqlite')),
    backupDir: path.resolve(overrides.backupDir || path.join(vaultDir, 'backups')),
    govBackupDir: path.resolve(overrides.govBackupDir || path.join(govDir, 'backups')),
    slimStatePath: path.resolve(overrides.slimStatePath || path.join(vaultDir, 'slim-state.json')),
    vaultHealthPath: path.resolve(overrides.vaultHealthPath || path.join(vaultDir, 'health.json')),
    healthPath: path.resolve(overrides.healthPath || path.join(govDir, 'health.json')),
    statePath: path.resolve(overrides.statePath || path.join(govDir, 'state.json')),
    retiredAuditLogPath: path.resolve(overrides.retiredAuditLogPath || path.join(govDir, 'retired-indexes-audit.jsonl')),
    shortTermPath: path.resolve(overrides.shortTermPath || path.join(atlasMemDir, 'short_term_memory.md')),
    shortTermArchivePath: path.resolve(overrides.shortTermArchivePath || path.join(repoDir, 'memory/archive/short_term_rolloff_archive.md')),
    longTermPath: path.resolve(overrides.longTermPath || path.join(atlasMemDir, 'long_term_memory.md')),
    longTermArchivePath: path.resolve(overrides.longTermArchivePath || path.join(repoDir, 'memory/archive/long_term_retired_archive.md')),
    eventsDir: path.resolve(overrides.eventsDir || path.join(atlasMemDir, 'events')),
    adjudicationsPath: path.resolve(overrides.adjudicationsPath || path.join(atlasMemDir, 'supersession_adjudications.json')),
    longTermCandidatesPath: path.resolve(overrides.longTermCandidatesPath || path.join(govDir, 'long-term-candidates.json')),
    longTermMetabolismPath: path.resolve(overrides.longTermMetabolismPath || path.join(govDir, 'long-term-metabolism-candidates.json')),
    dedupeClustersPath: path.resolve(overrides.dedupeClustersPath || path.join(govDir, 'event-dedupe-clusters.json')),
    lockFile: path.resolve(overrides.lockFile || path.join(govDir, '.governor.lock')),
    logPath: path.resolve(overrides.logPath || path.join(dataDir, 'logs/atlas-governance.log')),
    policies: {
      frames: {
        enabled: true,
        minIdleMs: Number.isFinite(Number(overrides.minIdleMs)) ? Number(overrides.minIdleMs) : 30 * 60_000,
        minFoldChars: Number.isFinite(Number(overrides.minFoldChars)) ? Number(overrides.minFoldChars) : 4096,
        foldReasoning: overrides.foldReasoning !== undefined ? Boolean(overrides.foldReasoning) : true,
        minReasoningChars: Number.isFinite(Number(overrides.minReasoningChars)) ? Number(overrides.minReasoningChars) : 1024,
        reasoningMinIdleMs: Number.isFinite(Number(overrides.reasoningMinIdleMs)) ? Number(overrides.reasoningMinIdleMs) : 24 * 3600_000,
        sampleCount: Number.isFinite(Number(overrides.sampleCount)) ? Number(overrides.sampleCount) : 40,
        gcHours: Number.isFinite(Number(overrides.gcHours)) ? Number(overrides.gcHours) : 48,
        censusIntervalMs: 24 * 3600_000,
      },
      indexes: {
        enabled: true,
        walCheckpointThresholdBytes: Number.isFinite(Number(overrides.walCheckpointThresholdBytes))
          ? Number(overrides.walCheckpointThresholdBytes)
          : 16 * 1024 * 1024,
        retiredMinAgeHours: Number.isFinite(Number(overrides.retiredMinAgeHours))
          ? Number(overrides.retiredMinAgeHours)
          : 72,
        reclaimRetiredDerived: overrides.reclaimRetiredDerived !== undefined ? Boolean(overrides.reclaimRetiredDerived) : true,
        busyTimeoutMs: 5000,
      },
      tiers: {
        enabled: true,
        shortTermMaxChars: Number.isFinite(Number(overrides.shortTermMaxChars))
          ? Number(overrides.shortTermMaxChars)
          : 160000,
        longTermCandidateLimit: Number.isFinite(Number(overrides.longTermCandidateLimit))
          ? Number(overrides.longTermCandidateLimit)
          : 80,
        longTermMinScore: Number.isFinite(Number(overrides.longTermMinScore))
          ? Number(overrides.longTermMinScore)
          : 25,
        longTermAnchorBudgetChars: Number.isFinite(Number(overrides.longTermAnchorBudgetChars))
          ? Number(overrides.longTermAnchorBudgetChars)
          : 4400,
        longTermSoftBudgetChars: Number.isFinite(Number(overrides.longTermSoftBudgetChars))
          ? Number(overrides.longTermSoftBudgetChars)
          : 32000,
        longTermReviewAgeDays: Number.isFinite(Number(overrides.longTermReviewAgeDays))
          ? Number(overrides.longTermReviewAgeDays)
          : 30,
      },
      facts: {
        enabled: true,
        minConfidence: Number.isFinite(Number(overrides.minConfidence)) ? Number(overrides.minConfidence) : 0.90,
        defaultScope: 'private_owner',
        predicate: 'atlas_event_supersession',
        busyTimeoutMs: 5000,
      },
    },
  };
}
