// repo/argent/pulse/core/config.mjs
// PULSE (脉搏) unified telemetry configuration, canonical health semantics, and sanitization.
// Zero third-party dependencies.

import path from 'node:path';

export const PULSE_SCHEMA_VERSION = 2;
export const PULSE_COMPONENT_ID = 'pulse-health-telemetry';

// Built-in collectors only. A contract in the registry need not have a running probe.
export const SUBSYSTEM_SPECS = Object.freeze([
  { id: 'POLARIS', displayName: 'Polaris', cnCode: '北辰', cnTitle: '身份与价值' },
  { id: 'AEGIS', displayName: 'Aegis', cnCode: '守界', cnTitle: '权限与防卫' },
  { id: 'ATLAS', displayName: 'Atlas', cnCode: '星图', cnTitle: '记忆与经历' },
  { id: 'WEAVE', displayName: 'Weave', cnCode: '织网', cnTitle: '跨端一体' },
  { id: 'LANTERN', displayName: 'Lantern', cnCode: '引灯', cnTitle: '回忆与联想' },
  { id: 'SILVERLINE', displayName: 'Silverline', cnCode: '银线', cnTitle: '当下意识流' },
  { id: 'MORPH', displayName: 'Morph', cnCode: '演化', cnTitle: '心境、认知与方法' },
  { id: 'BEACON', displayName: 'Beacon', cnCode: '信标', cnTitle: '通信与协作' },
  { id: 'PULSE', displayName: 'Pulse', cnCode: '脉搏', cnTitle: '本体感知与处境' },
  { id: 'VOLITION', displayName: 'Volition', cnCode: '意志', cnTitle: '动机与目标' },
]);

export const SUBSYSTEM_IDS = Object.freeze(SUBSYSTEM_SPECS.map((s) => s.id));

/** Configuration coverage, independent of runtime health and collection success. */
export function describeProbeCoverage(registry, configuredIds = SUBSYSTEM_IDS) {
  if (!Array.isArray(registry?.subsystems)) return null;
  const ids = registry.subsystems.map((spec) => spec?.id);
  const declared = new Set(ids);
  if (!ids.length || declared.size !== ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) return null;
  const configured = new Set(configuredIds);
  return {
    declared: declared.size,
    configured: configured.size,
    unobserved: ids.filter(id => !configured.has(id)),
    undeclared: [...configured].filter(id => !declared.has(id)),
  };
}

// Canonical health states ordered by severity (higher = worse)
export const HEALTH_SEVERITY = Object.freeze({
  ok: 0,
  idle_on_demand: 0,
  paused: 1,
  unobserved: 2,
  behind: 3,
  attention: 4,
  degraded: 5,
  down: 6,
});

const HEALTH_ALIASES = new Map([
  ['ok', 'ok'], ['healthy', 'ok'], ['up', 'ok'], ['online', 'ok'], ['ready', 'ok'], ['active', 'ok'], ['running', 'ok'], ['listening', 'ok'],
  ['idle_on_demand', 'idle_on_demand'], ['idle', 'idle_on_demand'], ['standby', 'idle_on_demand'], ['waiting', 'ok'],
  ['paused', 'paused'], ['suspended', 'paused'], ['disabled', 'paused'],
  ['unobserved', 'unobserved'], ['unknown', 'unobserved'], ['not_assessed', 'unobserved'], ['not-assessed', 'unobserved'], ['n/a', 'unobserved'], ['na', 'unobserved'],
  ['behind', 'behind'], ['lagging', 'behind'], ['stale', 'behind'], ['delayed', 'behind'], ['slow', 'behind'],
  ['attention', 'attention'], ['warn', 'attention'], ['warning', 'attention'],
  ['degraded', 'degraded'], ['partial', 'degraded'], ['incomplete', 'degraded'],
  ['down', 'down'], ['error', 'down'], ['failed', 'down'], ['fail', 'down'], ['missing', 'down'], ['offline', 'down'], ['unreachable', 'down'], ['absent', 'down'], ['not_running', 'down'], ['dead', 'down'],
]);

export function normalizeHealth(raw) {
  const key = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!key) return 'unobserved';
  return HEALTH_ALIASES.get(key) || 'attention';
}

// Map v2 canonical health back to legacy UI health when needed
export function toLegacyHealth(v2Health) {
  const h = normalizeHealth(v2Health);
  if (h === 'idle_on_demand') return 'ok';
  if (h === 'unobserved') return 'unknown';
  if (h === 'down') return 'degraded';
  return h;
}

export function worstHealth(states = []) {
  let worst = 'ok';
  let maxSev = -1;
  for (const raw of states) {
    if (raw == null || raw === '') continue;
    const h = normalizeHealth(raw);
    const sev = HEALTH_SEVERITY[h] ?? 4;
    if (sev > maxSev) {
      maxSev = sev;
      worst = h;
    }
  }
  return maxSev < 0 ? 'unobserved' : worst;
}

export function basenameOf(p) {
  const parts = String(p || '').split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '[path]';
}

export function sanitizeText(input, maxLen = 280) {
  let s = String(input == null ? '' : input).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  s = s.replace(
    /(^|[^A-Za-z0-9])([A-Za-z]:[\\/][^\s"'`<>|,;)\]]*)/g,
    (_m, prefix, p) => prefix + basenameOf(p),
  );
  s = s.replace(/\\\\[^\s"'`<>|,;)\]]+/g, (m) => basenameOf(m));
  s = s.replace(
    /\/(?:home|Users|root|var|etc|tmp|opt|mnt|srv|proc|usr|bin|sbin|run)\/[^\s"'`<>|,;)\]]*/g,
    (m) => basenameOf(m),
  );
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]{4,}/gi, 'Bearer [redacted]');
  s = s.replace(/\b(?:brz_|sk-|ghp_|gho_|github_pat_|AIza)[A-Za-z0-9._-]{4,}/g, '[redacted]');
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export function sanitizeTree(value) {
  if (typeof value === 'string') return sanitizeText(value);
  if (Array.isArray(value)) return value.map(sanitizeTree);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeTree(v);
    return out;
  }
  return value;
}

export function resolvePulseConfig(overrides = {}) {
  const root = path.resolve(overrides.root || process.env.ARGENT_ROOT || process.cwd());
  const repoDir = path.resolve(overrides.repoDir || path.join(root, 'repo'));
  const dataDir = path.resolve(overrides.dataDir || path.join(root, 'argent-data'));
  const svDir = path.resolve(overrides.svDir || path.join(root, 'argent-host'));
  const svDataDir = path.resolve(overrides.svDataDir || path.join(svDir, 'data'));
  const pulseDir = path.resolve(overrides.pulseDir || path.join(dataDir, 'pulse'));

  return {
    root,
    repoDir,
    dataDir,
    svDir,
    svDataDir,
    pulseDir,
    registryPath: path.resolve(overrides.registryPath || path.join(repoDir, 'argent/registry.json')),
    telemetryDbPath: path.resolve(overrides.telemetryDbPath || path.join(pulseDir, 'pulse-telemetry.sqlite')),
    latestSnapshotPath: path.resolve(overrides.latestSnapshotPath || path.join(pulseDir, 'latest.json')),
    lockPath: path.resolve(overrides.lockPath || path.join(pulseDir, '.collector.lock')),
    retiredEndpoints: Array.isArray(overrides.retiredEndpoints)
      ? overrides.retiredEndpoints.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim())
      : [],
    interconnectDbPath: path.resolve(overrides.interconnectDbPath || path.join(root, '.mcp-venv/oauth/interconnect.db')),
    relayDbPath: path.resolve(overrides.relayDbPath || path.join(dataDir, 'relay/relay.db')),
    vaultDbPath: path.resolve(overrides.vaultDbPath || path.join(dataDir, 'atlas-tool-vault/vault-index.db')),
    atlasGovHealthPath: path.resolve(overrides.atlasGovHealthPath || path.join(dataDir, 'atlas-governance/health.json')),
    atlasLongTermCandidatesPath: path.resolve(overrides.atlasLongTermCandidatesPath || path.join(dataDir, 'atlas-governance/long-term-candidates.json')),
    svMetaDbPath: path.resolve(overrides.svMetaDbPath || path.join(svDataDir, 'meta.sqlite')),
    svHealthUrl: overrides.svHealthUrl || process.env.ARGENT_SV_BASE_URL || 'http://127.0.0.1:7310',
    recallSocketPath: overrides.recallSocketPath || process.env.ARGENT_RECALL_SOCKET || '/run/argent-recall/recall.sock',
    embeddingSocketPath: overrides.embeddingSocketPath || process.env.ARGENT_EMBEDDING_SOCKET || '/run/argent-embedding/sock',
    archiveCatalogSocketPath: overrides.archiveCatalogSocketPath || '/run/argent-archive-catalog/catalog.sock',
    retention: {
      rawDays: Number(overrides.rawDays) || 7,
      hourlyDays: Number(overrides.hourlyDays) || 90,
      auditDays: Number(overrides.auditDays) || 90,
      resolvedIncidentDays: Number(overrides.resolvedIncidentDays) || 60,
    },
    thresholds: {
      diskWarnPct: 80,
      diskCritPct: 90,
      memWarnPct: 85,
      swapWarnPct: 60,
      mcpRssWarnMB: 192,
      lanternRssWarnMB: 768,
      semanticMissingWarn: 10,
      semanticMissingCrit: 50,
      relayPendingAgeWarnSec: 900,
      relayPendingAgeCritSec: 3600,
      kvCacheWarnPct: 45,
      oversizedLogMB: 15,
      bootCardHardMaxChars: 4500,
      bootCardWarnChars: 4000,
      cosAgeWarnSec: 26 * 3600,
      pcBackupAgeWarnSec: 36 * 3600,
      affectAgeWarnSec: 30 * 60,
      r2StaleHours: 36,
    },
  };
}
