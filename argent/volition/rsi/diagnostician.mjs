// repo/argent/volition/rsi/diagnostician.mjs
// RSI Route A (P1-99) · Deep Read-Only Evidence Bundle Builder.
//
// Upgrades beyond static regex L0 templates:
//   - Signal-aware log mapping (prevents unrelated 429 lines from polluting KV-cache / stall diagnosis)
//   - Read-only telemetry baseline + 24h metric snapshot extraction
//   - Safe whitelisted source code context snippets (zero secrets, zero private memories)
//   - Injects historical meta-learning lessons so planner never repeats rolled-back mistakes

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { queryRelevantLessons } from './queue.mjs';
import { classifyTargetPath, RSI_TIERS } from './policy.mjs';

const SECRET_REDACT_RE = /(?:\bsk-[A-Za-z0-9_-]{8,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b|(?:api[_-]?key|token|password|passwd|secret)\s*[:=]\s*['"]?[^\s'",;}]{6,})/gi;

function sanitizeLine(line, maxLen = 220) {
  return String(line || '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')
    .replace(SECRET_REDACT_RE, '[REDACTED]')
    .trim()
    .slice(0, maxLen);
}

// Signal-specific read-only log & source maps so diagnosis stays laser-focused.
export const SIGNAL_DIAGNOSIS_PROFILES = Object.freeze({
  'drift:kv_cache_degradation': {
    logs: ['argent-host/data/sync-spans.log', 'argent-host/data/silverline-health.json'],
    sources: [
      'argent-host/src/agent/context-manager.mjs',
      'repo/argent/pulse/core/signal-engine.mjs',
      'repo/argent/pulse/core/l0-diagnostician.mjs',
    ],
    tests: ['repo/argent/pulse/test/pulse-phase3.test.mjs'],
    focusHint: '排查前缀缓存命中下滑：检查 system/dynamic_tail 稳定前缀是否被易变时间戳/随机字段破坏，以及模型路由切换是否拉低 24h 均值。',
  },
  'drift:loop_stall_surge': {
    logs: ['argent-host/data/loop-stall.log', 'argent-host/data/fs-slow.log'],
    sources: [
      'repo/argent/pulse/core/l0-diagnostician.mjs',
      'repo/argent/pulse/core/signal-engine.mjs',
      'argent-host/src/web/agent-pulse.mjs',
    ],
    tests: ['repo/argent/pulse/test/pulse-phase3.test.mjs'],
    focusHint: '排查主循环阻塞：优先关联 fs-slow.log 同步大文件 I/O、SQLite 锁等待与索引重建，不与上游 429 限流混淆。',
  },
  'drift:llm_routing_degradation': {
    logs: ['argent-data/logs/gateway-panel.log', 'argent-data/logs/morph-affect.log'],
    sources: [
      'repo/argent/pulse/core/signal-engine.mjs',
      'repo/argent/pulse/core/l0-diagnostician.mjs',
    ],
    tests: ['repo/argent/pulse/test/pulse-phase3.test.mjs'],
    focusHint: '排查底模路由报错或 P50 延迟抬升：核对 finops.byModel 分布、上游 429/5xx 限流与主备路由延迟。',
  },
  'drift:disk_forecast_14d': {
    logs: ['argent-data/logs/atlas-governance.log', 'argent-data/logs/index-sync.log'],
    sources: [
      'repo/argent/pulse/core/config.mjs',
      'repo/argent/pulse/core/l0-diagnostician.mjs',
    ],
    tests: ['repo/argent/pulse/test/pulse-phase3.test.mjs'],
    focusHint: '排查磁盘斜率增长：定位膨胀目录（日志、备份、热会话、临时缓存），严禁删原始记忆或数据库。',
  },
});

const SUBSYSTEM_DEFAULT_SOURCES = Object.freeze({
  PULSE: ['repo/argent/pulse/core/config.mjs', 'repo/argent/pulse/core/l0-diagnostician.mjs', 'repo/argent/pulse/core/signal-engine.mjs'],
  VOLITION: ['repo/argent/volition/always-on-intent/sensors-cloud/argent_pulse_signals.mjs', 'repo/integrations/dsh/volition/runner.mjs'],
  SILVERLINE: ['repo/argent/pulse/core/l0-diagnostician.mjs', 'repo/argent/pulse/core/signal-engine.mjs'],
  LANTERN: ['repo/argent/pulse/core/signal-engine.mjs', 'repo/argent/pulse/core/l0-diagnostician.mjs'],
  WEAVE: ['repo/argent/pulse/core/signal-engine.mjs', 'repo/argent/pulse/core/l0-diagnostician.mjs'],
  ATLAS: ['repo/argent/pulse/core/config.mjs'],
  MORPH: ['repo/argent/pulse/core/signal-engine.mjs'],
  BEACON: ['repo/argent/pulse/core/signal-engine.mjs'],
});

function readTailLines(absPath, maxBytes = 24 * 1024, maxLines = 20) {
  try {
    const st = fs.statSync(absPath);
    if (!st.isFile() || st.size <= 0) return [];
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(absPath, 'r');
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      return buf
        .toString('utf8')
        .split(/\r?\n/)
        .map((l) => sanitizeLine(l))
        .filter(Boolean)
        .slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function readSafeSourceExcerpt(root, relPath, maxChars = 3500) {
  const cls = classifyTargetPath(relPath, { root });
  if (cls.tier === RSI_TIERS.L3_FORBIDDEN) return null;
  const abs = path.join(root, cls.relPath);
  try {
    const st = fs.statSync(abs);
    if (!st.isFile() || st.size > 256 * 1024) return null;
    const raw = fs.readFileSync(abs, 'utf8');
    const sha = crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
    const clean = raw.replace(SECRET_REDACT_RE, '[REDACTED]');
    return {
      relPath: cls.relPath,
      tier: cls.tier,
      bytes: st.size,
      sha256: sha,
      excerpt: clean.slice(0, maxChars),
      truncated: clean.length > maxChars,
    };
  } catch {
    return null;
  }
}

function extractSubsystemMetrics(snapshot, subsystem) {
  const sub = (snapshot?.subsystems || []).find((s) => String(s.id || s.subsystem || '').toUpperCase() === String(subsystem || '').toUpperCase());
  if (!sub) return [];
  return (sub.metrics || []).map((m) => ({
    key: m.key,
    label: m.label,
    value: m.numericValue ?? m.value,
    displayValue: m.displayValue,
    status: m.status,
  }));
}

/**
 * Build a sanitized, evidence-backed deep diagnosis bundle for an RSI candidate.
 */
export function buildEvidenceBundle(root, candidate, { snapshot = null, nowMs = Date.now() } = {}) {
  const profile = (candidate?.signalId && SIGNAL_DIAGNOSIS_PROFILES[candidate.signalId]) || null;
  const targetSources = [
    ...(Array.isArray(candidate?.suggestedTargets) ? candidate.suggestedTargets : []),
    ...(profile?.sources || []),
    ...(SUBSYSTEM_DEFAULT_SOURCES[String(candidate?.subsystem || '').toUpperCase()] || []),
  ];
  const dedupSources = [...new Set(targetSources)].slice(0, 5);

  const logEvidence = [];
  for (const relLog of (profile?.logs || [])) {
    const abs = path.join(root, relLog);
    const lines = readTailLines(abs, 24 * 1024, 15);
    if (lines.length) {
      logEvidence.push({ file: relLog, lines });
    }
  }

  const sourceExcerpts = [];
  for (const relSrc of dedupSources) {
    const ex = readSafeSourceExcerpt(root, relSrc);
    if (ex) sourceExcerpts.push(ex);
  }

  const metrics = snapshot ? extractSubsystemMetrics(snapshot, candidate.subsystem) : [];
  const finopsSummary = snapshot?.finops ? {
    kvCacheHitPct24h: snapshot.finops.kvCacheHitPct24h,
    errorRatePct24h: snapshot.finops.errorRatePct24h,
    latencyP50Ms: snapshot.finops.latencyP50Ms,
    byModel: Array.isArray(snapshot.finops.byModel)
      ? snapshot.finops.byModel.slice(0, 5).map((m) => ({ route: m.route, requests: m.requests, kvHitPct: m.kvHitPct, errorRatePct: m.errorRatePct, latencyP50Ms: m.latencyP50Ms }))
      : [],
  } : null;

  const pastLessons = queryRelevantLessons(root, {
    subsystem: candidate.subsystem,
    signalId: candidate.signalId,
    targetPaths: sourceExcerpts.map((s) => s.relPath),
    limit: 6,
  });

  const bundle = {
    schemaVersion: 1,
    builtAt: new Date(nowMs).toISOString(),
    candidateId: candidate.id,
    signalId: candidate.signalId || null,
    subsystem: candidate.subsystem,
    component: candidate.component || null,
    title: candidate.title,
    summary: candidate.summary,
    focusHint: profile?.focusHint || '结合指标、脱敏日志与历史教训定位根因，优先最小可验证修改。',
    metrics,
    host: snapshot?.host ? {
      load1: snapshot.host.load1,
      memUsedPct: snapshot.host.memUsedPct,
      diskUsedPct: snapshot.host.diskUsedPct,
      diskFreeGB: snapshot.host.diskFreeGB,
      diskDaysToFullEst: snapshot.host.diskDaysToFullEst ?? null,
    } : null,
    finops: finopsSummary,
    logEvidence,
    sourceExcerpts,
    recommendedTests: profile?.tests || [],
    pastLessons,
  };

  const evidenceSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(bundle), 'utf8')
    .digest('hex')
    .slice(0, 16);

  return { ...bundle, evidenceSha256 };
}
