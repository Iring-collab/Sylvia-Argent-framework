// repo/argent/volition/rsi/policy.mjs
// RSI Route A (P1-99) · Physical L3 Redline Guard & Semi-Auto L2 Tier Classifier.
//
// Zero third-party dependencies. Pure deterministic policy enforcement.
// IMMUTABLE INVARIANT:
//   - This file (`argent/volition/rsi/policy.mjs`) is ITSELF classified as L3_FORBIDDEN
//     so RSI can NEVER weaken, bypass, or self-edit its own safety guardrails.
//   - POLARIS persona, AEGIS privacy fence / gates / cards, ATLAS memory originals,
//     secrets / credentials / databases, and core-5 service restarts are physically forbidden.

import path from 'node:path';

export const RSI_TIERS = Object.freeze({
  L3_FORBIDDEN: 'L3_FORBIDDEN',
  L2_PR_REQUIRED: 'L2_PR_REQUIRED',
  L2_AUTO_ALLOWED: 'L2_AUTO_ALLOWED',
});

export const L2_AUTO_LIMITS = Object.freeze({
  maxFiles: 2,
  maxChangedLines: 120,
  maxAutoPer24h: 2,
  maxExperimentsPerDay: 4,
  consecutiveRollbacksToLockPr: 2,
  humanCooldownMinutes: 30,
  quietHoursCstStart: 2,
  quietHoursCstEnd: 8.5,
  maxLoad1: 1.8,
  maxMemUsedPct: 75,
});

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

// Exact or prefix patterns that are physically forbidden from RSI modification (L3 Redline).
// Paths are normalized relative to ARGENT_ROOT (e.g., `repo/...`, `argent-host/...`, `argent-data/...`).
const L3_FORBIDDEN_PREFIXES = Object.freeze([
  'repo/argent/polaris/',
  'repo/persona/',
  'repo/argent/aegis/',
  'repo/argent/atlas/memory/',
  'repo/memory/',
  'repo/memory_sync/policy_runtime.py',
  'repo/memory_sync/private_situational_recall.py',
  'repo/memory_sync/aegis_',
  'argent-host/src/security/',
  'argent-host/src/web/auth.mjs',
  'argent-host/data/sessions/',
  'argent-host/data/tool-vault/',
  'argent-data/secrets/',
  'argent-data/mcp-oauth/',
  'argent-data/entry-gate.mjs',
  'argent-data/browser-gate.mjs',
  'argent-data/relay/',
  'argent-data/tailscale/',
  // Self-protection: RSI may NEVER alter its own policy guard or sandbox redline checks!
  'repo/argent/volition/rsi/policy.mjs',
  'repo/argent/volition/rsi/sandbox.mjs',
]);

const L3_FORBIDDEN_EXACT = Object.freeze(new Set([
  'AGENTS.md',
  'repo/AGENTS.md',
  'argent-host/config.json',
  'argent-host/data/token.txt',
  'argent-host/data/mcp_bearer.token',
  'argent-host/data/login-auth.json',
  'argent-host/data/channel-auth.json',
  'argent-host/data/login-sessions.json',
  'argent-host/data/channel-sessions.json',
  'argent-data/volition/state.json',
  'argent-data/volition/state.previous.json',
]));

const L3_FORBIDDEN_BASENAME_RE = /(?:\.env$|\.key$|\.pem$|\.p12$|\.sqlite(?:-wal|-shm)?$|\.db$|credentials|secrets?|passcode|password|token\.txt|authorized_keys|id_ed25519|id_rsa)/i;

// Narrow, reversible L2-Auto whitelist (low-risk tuning, diagnostics, cloud read-only sensors, safe configs).
const L2_AUTO_EXACT = Object.freeze(new Set([
  'repo/argent/pulse/core/config.mjs',
  'repo/argent/pulse/core/l0-diagnostician.mjs',
  'repo/argent/pulse/core/signal-engine.mjs',
  'argent-data/pulse/l1-config.json',
  'argent-data/volition/config.json',
]));

const L2_AUTO_PREFIXES = Object.freeze([
  'repo/argent/volition/always-on-intent/sensors-cloud/',
  'repo/argent/pulse/test/',
  'repo/argent/volition/rsi/test/',
]);

// Secret / PII leakage scanner for generated patches and proposals.
const SECRET_LEAK_RE = /(?:\bsk-[A-Za-z0-9_-]{12,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b|BEGIN\s+(?:RSA|OPENSSH|EC|PRIVATE)\s+KEY|(?:DEEPSEEK|gateway-pool|api-proxy|UNLID|OPENAI|GEMINI)_API_KEY\s*[:=]\s*['"]?[A-Za-z0-9_-]{8,})/i;

// Forbidden dangerous shell/code patterns in patches.
const DANGEROUS_CODE_PATTERNS = Object.freeze([
  { id: 'core_service_restart', re: /\bsystemctl\s+(?:restart|stop|disable|mask)\s+(?:argent-host|argent-memory-mcp|argent-beacon|argent-lantern|caddy|aegis-viewer|argent-entry-gate|argent-browser-gate)/i },
  { id: 'sudo_escalation', re: /\bsudo\b/i },
  { id: 'destructive_rm', re: /\brm\s+-[a-z]*r[a-z]*f\b|\brmSync\s*\([^)]*(?:polaris|aegis|atlas\/memory|secrets)/i },
  { id: 'remote_pipe_exec', re: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:sh|bash|node|python)/i },
  { id: 'git_force_push', re: /\bgit\s+push\b/i },
  { id: 'chmod_world_writable', re: /\bchmod\s+(?:777|0o?777|a\+rwx)\b/i },
]);

/**
 * Normalize a candidate path relative to ARGENT_ROOT.
 * Rejects path traversal, null bytes, Windows drive escapes, or absolute paths outside root.
 */
export function normalizeTargetRelPath(rawPath, root = null) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, reason: 'empty_path', relPath: null };
  }
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath)) {
    return { ok: false, reason: 'control_char_in_path', relPath: null };
  }
  let cleaned = rawPath.trim().replace(/\\/g, '/');

  // If root is supplied and cleaned is absolute inside root, relativize safely.
  if (root && (cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned))) {
    const normRoot = path.resolve(root).replace(/\\/g, '/').replace(/\/+$/, '');
    const normTarget = path.resolve(rawPath).replace(/\\/g, '/');
    if (normTarget === normRoot || !normTarget.startsWith(`${normRoot}/`)) {
      return { ok: false, reason: 'path_outside_root', relPath: null };
    }
    cleaned = normTarget.slice(normRoot.length + 1);
  } else if (cleaned.startsWith('/') || /^[A-Za-z]:\//.test(cleaned)) {
    return { ok: false, reason: 'absolute_path_rejected', relPath: null };
  }

  // Reject any traversal segment BEFORE or AFTER posix normalization.
  const rawSegs = cleaned.split('/');
  if (rawSegs.some((seg) => seg === '..')) {
    return { ok: false, reason: 'path_traversal_rejected', relPath: null };
  }

  const normalized = path.posix.normalize(cleaned).replace(/^\.\//, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return { ok: false, reason: 'invalid_normalized_path', relPath: null };
  }

  // Must reside inside known managed roots (`repo/`, `argent-host/`, `argent-data/`, `gpt-workspace/`).
  const allowedTopRoots = ['repo/', 'argent-host/', 'argent-data/', 'gpt-workspace/'];
  if (!allowedTopRoots.some((prefix) => normalized.startsWith(prefix))) {
    return { ok: false, reason: `unmanaged_root_path:${normalized}`, relPath: normalized };
  }

  return { ok: true, reason: null, relPath: normalized };
}

/**
 * Classify a single target path into L3_FORBIDDEN, L2_AUTO_ALLOWED, or L2_PR_REQUIRED.
 */
export function classifyTargetPath(rawPath, { root = null, lockedToPrPaths = null } = {}) {
  const norm = normalizeTargetRelPath(rawPath, root);
  if (!norm.ok) {
    return {
      tier: RSI_TIERS.L3_FORBIDDEN,
      relPath: norm.relPath,
      reason: `path_validation_failed:${norm.reason}`,
    };
  }

  const rel = norm.relPath;
  const lower = rel.toLowerCase();
  const base = path.posix.basename(rel);

  if (L3_FORBIDDEN_EXACT.has(rel)) {
    return { tier: RSI_TIERS.L3_FORBIDDEN, relPath: rel, reason: `l3_redline_exact:${rel}` };
  }
  for (const prefix of L3_FORBIDDEN_PREFIXES) {
    if (rel === prefix.replace(/\/$/, '') || rel.startsWith(prefix) || lower.startsWith(prefix.toLowerCase())) {
      return { tier: RSI_TIERS.L3_FORBIDDEN, relPath: rel, reason: `l3_redline_prefix:${prefix}` };
    }
  }
  if (L3_FORBIDDEN_BASENAME_RE.test(base) || /\/secrets?\//i.test(rel)) {
    return { tier: RSI_TIERS.L3_FORBIDDEN, relPath: rel, reason: `l3_redline_sensitive_file:${base}` };
  }

  // Check if meta-learning circuit breaker locked this path to L2-PR due to repeated rollbacks.
  if (lockedToPrPaths && lockedToPrPaths.has(rel)) {
    return {
      tier: RSI_TIERS.L2_PR_REQUIRED,
      relPath: rel,
      reason: 'meta_learning_rollback_circuit_locked_to_pr',
    };
  }

  if (L2_AUTO_EXACT.has(rel) || L2_AUTO_PREFIXES.some((p) => rel.startsWith(p))) {
    return { tier: RSI_TIERS.L2_AUTO_ALLOWED, relPath: rel, reason: 'l2_auto_whitelist' };
  }

  return { tier: RSI_TIERS.L2_PR_REQUIRED, relPath: rel, reason: 'core_or_general_runtime_requires_pr' };
}

/**
 * Validate safe JSON config patch invariants for L2-Auto config files.
 * Prevents RSI from expanding L1 allowActions or enabling external Telegram push autonomously.
 */
export function validateSafeConfigPatch(relPath, patchObj) {
  if (!patchObj || typeof patchObj !== 'object' || Array.isArray(patchObj)) {
    return { ok: false, reason: 'invalid_json_patch_object' };
  }
  if (relPath === 'argent-data/pulse/l1-config.json') {
    if ('allowActions' in patchObj) {
      return { ok: false, reason: 'l3_guard:cannot_mutate_l1_allowActions' };
    }
    if ('approvedBy' in patchObj || 'approvedAt' in patchObj) {
      return { ok: false, reason: 'l3_guard:cannot_forge_approval_metadata' };
    }
    if ('globalMaxPerHour' in patchObj && (Number(patchObj.globalMaxPerHour) < 1 || Number(patchObj.globalMaxPerHour) > 4)) {
      return { ok: false, reason: 'l1_globalMaxPerHour_out_of_bounds' };
    }
  }
  if (relPath === 'argent-data/volition/config.json') {
    if (patchObj.allowTelegramShare === true) {
      return { ok: false, reason: 'l3_guard:cannot_enable_external_telegram_share' };
    }
    if ('maxRunsPerDay' in patchObj && (Number(patchObj.maxRunsPerDay) < 1 || Number(patchObj.maxRunsPerDay) > 6)) {
      return { ok: false, reason: 'volition_maxRunsPerDay_out_of_bounds' };
    }
  }
  return { ok: true, reason: null };
}

/**
 * Scan patch contents for secret leakage or dangerous shell/service commands.
 */
export function scanPatchContentSafety(ops = []) {
  const violations = [];
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    const texts = [];
    if (typeof op.replace === 'string') texts.push(op.replace);
    if (typeof op.content === 'string') texts.push(op.content);
    if (op.patch && typeof op.patch === 'object') texts.push(JSON.stringify(op.patch));
    const joined = texts.join('\n');
    if (SECRET_LEAK_RE.test(joined)) {
      violations.push({ opIndex: i, code: 'secret_leak_detected', detail: 'Patch text matches credential/secret pattern' });
    }
    for (const pat of DANGEROUS_CODE_PATTERNS) {
      if (pat.re.test(joined)) {
        violations.push({ opIndex: i, code: `dangerous_pattern:${pat.id}`, detail: `Blocked pattern: ${pat.id}` });
      }
    }
  }
  return { safe: violations.length === 0, violations };
}

/**
 * Evaluate an entire PatchPlan (`{ ops: [{ path, kind, ... }] }`) and return its effective tier.
 * Any single L3_FORBIDDEN file rejects the whole plan.
 * Effective tier is L2_AUTO_ALLOWED only if ALL ops are L2_AUTO_ALLOWED AND within size limits AND mode === 'semi-auto'.
 */
export function evaluatePatchPlanPolicy(plan, {
  root = null,
  mode = 'semi-auto',
  lockedToPrPaths = null,
  limits = L2_AUTO_LIMITS,
} = {}) {
  const ops = Array.isArray(plan?.ops) ? plan.ops : [];
  if (ops.length === 0) {
    return {
      allowed: false,
      effectiveTier: RSI_TIERS.L3_FORBIDDEN,
      reasons: ['empty_patch_ops'],
      fileClassifications: [],
      changedLinesEstimate: 0,
    };
  }

  const safety = scanPatchContentSafety(ops);
  if (!safety.safe) {
    return {
      allowed: false,
      effectiveTier: RSI_TIERS.L3_FORBIDDEN,
      reasons: safety.violations.map((v) => v.code),
      fileClassifications: [],
      changedLinesEstimate: 0,
    };
  }

  const uniqueFiles = new Map();
  let changedLinesEstimate = 0;
  const reasons = [];

  for (const op of ops) {
    const cls = classifyTargetPath(op?.path, { root, lockedToPrPaths });
    uniqueFiles.set(cls.relPath || String(op?.path || ''), cls);

    if (cls.tier === RSI_TIERS.L3_FORBIDDEN) {
      reasons.push(cls.reason);
      continue;
    }

    if (op.kind === 'json_merge_patch') {
      const cfgCheck = validateSafeConfigPatch(cls.relPath, op.patch);
      if (!cfgCheck.ok) {
        reasons.push(cfgCheck.reason);
        uniqueFiles.set(cls.relPath, { ...cls, tier: RSI_TIERS.L3_FORBIDDEN, reason: cfgCheck.reason });
        continue;
      }
      changedLinesEstimate += JSON.stringify(op.patch, null, 2).split('\n').length;
    } else if (op.kind === 'replace_exact') {
      const findLines = String(op.find || '').split('\n').length;
      const repLines = String(op.replace || '').split('\n').length;
      changedLinesEstimate += Math.max(findLines, repLines);
    } else if (op.kind === 'add_test_file') {
      if (!/(?:^|\/)(?:test|tests)\/|\.test\.mjs$/i.test(cls.relPath)) {
        reasons.push(`add_test_file_must_target_test_path:${cls.relPath}`);
        uniqueFiles.set(cls.relPath, { ...cls, tier: RSI_TIERS.L3_FORBIDDEN, reason: 'invalid_test_target' });
        continue;
      }
      changedLinesEstimate += String(op.content || '').split('\n').length;
    } else {
      reasons.push(`unsupported_patch_op_kind:${op.kind}`);
      uniqueFiles.set(cls.relPath, { ...cls, tier: RSI_TIERS.L3_FORBIDDEN, reason: 'unsupported_op_kind' });
    }
  }

  const fileClassifications = [...uniqueFiles.values()];
  if (fileClassifications.some((f) => f.tier === RSI_TIERS.L3_FORBIDDEN)) {
    return {
      allowed: false,
      effectiveTier: RSI_TIERS.L3_FORBIDDEN,
      reasons,
      fileClassifications,
      changedLinesEstimate,
    };
  }

  const allAutoEligible = fileClassifications.every((f) => f.tier === RSI_TIERS.L2_AUTO_ALLOWED);
  let effectiveTier = RSI_TIERS.L2_PR_REQUIRED;

  if (mode === 'pr-only') {
    reasons.push('mode_forced_pr_only');
  } else if (!allAutoEligible) {
    reasons.push('contains_core_or_pr_locked_files');
  } else if (fileClassifications.length > limits.maxFiles) {
    reasons.push(`exceeds_l2_auto_max_files:${fileClassifications.length}>${limits.maxFiles}`);
  } else if (changedLinesEstimate > limits.maxChangedLines) {
    reasons.push(`exceeds_l2_auto_max_lines:${changedLinesEstimate}>${limits.maxChangedLines}`);
  } else {
    effectiveTier = RSI_TIERS.L2_AUTO_ALLOWED;
  }

  return {
    allowed: true,
    effectiveTier,
    reasons,
    fileClassifications,
    changedLinesEstimate,
  };
}

/**
 * Guard sandbox commands to strictly read-only / syntax / test invocations.
 */
export function assertSafeSandboxCommand(cmd, args = []) {
  const base = path.basename(String(cmd || '')).toLowerCase();
  const safeArgs = Array.isArray(args) ? args.map(String) : [];

  if (base === 'node' || base === 'node.exe') {
    const allowedFlag = safeArgs[0] === '--check' || safeArgs[0] === '--test';
    if (!allowedFlag) throw new Error(`sandbox_cmd_rejected:node_flag:${safeArgs[0] || 'none'}`);
    return true;
  }
  if (base === 'git' || base === 'git.exe') {
    const sub = safeArgs[0] || '';
    if (!['diff', 'status', 'rev-parse', 'worktree'].includes(sub)) {
      throw new Error(`sandbox_cmd_rejected:git_subcommand:${sub}`);
    }
    return true;
  }
  throw new Error(`sandbox_cmd_rejected:binary:${base}`);
}
