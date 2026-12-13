// repo/argent/pulse/core/l0-diagnostician.mjs
// L0 Zero-Side-Effect Read-Only Root Cause Diagnostician.
// On firing incident/drift transitions, collects sanitized log tails + recent audit correlations
// and writes structured Diagnosis Cards back into existing `incidents.meta_json` + `audit_events`
// (no extra SQLite tables, strictly read-only on target services).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sanitizeText } from './config.mjs';
import { readTailText } from './host-probes.mjs';

const COMPONENT_LOG_MAP = Object.freeze({
  'sync-worker': ['argent-data/logs/sync-worker.log', 'argent-data/sync-worker.log'],
  'bridge-episode': ['argent-data/logs/bridge-episode.log'],
  'memory-digest-worker': ['argent-data/logs/memory-digest-worker.log'],
  'session-archive-worker': ['argent-data/logs/session-archive-worker.log'],
  'relay-consumer': ['argent-data/logs/relay-consumer.log', 'argent-data/relay-consumer.log'],
  'acp-opencode-backend': ['argent-data/logs/acp-watchdog.log', 'argent-host/data/loop-stall.log', 'argent-data/self-wake.log'],
  'telegram-bridge': ['argent-data/logs/telegram-bridge.log'],
  'comfy-tunnel': ['argent-data/logs/comfy-tunnel.log'],
  'sv-watch': ['argent-data/logs/sv-watch.log'],
  'morph-affect': ['argent-data/logs/morph-affect.log'],
  'self-wake-worker': ['argent-data/self-wake.log'],
  'context-usage-worker': ['argent-data/logs/context-usage-worker.log'],
  'stallscan-worker': ['argent-data/logs/stallscan-worker.log'],
  'gateway-panel': ['argent-data/logs/gateway-panel.log'],
  'embedding-rebuild.timer': ['argent-data/embedding-rebuild.log'],
  'weave-merged-index': ['argent-data/logs/index-sync.log'],
  'argent-host.service': ['argent-host/data/loop-stall.log', 'argent-host/data/fs-slow.log'],
  'silverline-runtime-hook': ['argent-host/data/loop-stall.log', 'argent-host/data/fs-slow.log'],
  'atlas-governance-engine': ['argent-data/logs/atlas-governance.log'],
  'argent-workers.service': ['argent-data/logs/supervisor.log'],
});

const SUBSYSTEM_FALLBACK_LOGS = Object.freeze({
  ATLAS: ['argent-data/logs/atlas-governance.log', 'argent-data/logs/memory-digest-worker.log'],
  WEAVE: ['argent-data/logs/index-sync.log', 'argent-data/sync-worker.log'],
  LANTERN: ['argent-data/embedding-rebuild.log'],
  SILVERLINE: ['argent-host/data/loop-stall.log', 'argent-host/data/fs-slow.log'],
  MORPH: ['argent-data/logs/morph-affect.log', 'argent-data/logs/gateway-panel.log'],
  BEACON: ['argent-data/logs/relay-consumer.log', 'argent-data/logs/supervisor.log'],
  VOLITION: ['argent-data/self-wake.log'],
  PULSE: ['argent-data/logs/supervisor.log'],
});

function pickLogPaths(root, subsystem, component) {
  const rels = (component && COMPONENT_LOG_MAP[component]) || SUBSYSTEM_FALLBACK_LOGS[subsystem] || [];
  const out = [];
  for (const rel of rels) {
    const abs = path.join(root, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) out.push({ rel, abs });
    } catch { /* ignore */ }
  }
  return out;
}

export function extractSanitizedLogSnippets(root, subsystem, component, { maxLines = 18 } = {}) {
  const files = pickLogPaths(root, subsystem, component);
  const snippets = [];
  for (const { rel, abs } of files.slice(0, 2)) {
    const tail = readTailText(abs, 32 * 1024);
    if (!tail) continue;
    const rawLines = tail.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const tailLines = rawLines.slice(-maxLines).map((l) => sanitizeText(l, 220));
    const errLines = rawLines
      .slice(-80)
      .filter((l) => /\b(error|err|fail|failed|exception|timeout|oom|killed|enoent|eaddrinuse|429|502|503)\b/i.test(l))
      .slice(-6)
      .map((l) => sanitizeText(l, 220));
    snippets.push({
      file: path.basename(rel),
      totalTailLines: rawLines.length,
      errorLines: errLines,
      lastLines: tailLines.slice(-6),
    });
  }
  return snippets;
}

function buildHypotheses(signal, logSnippets, recentAudit) {
  const hyps = [];
  const recentRestarts = recentAudit.filter((e) => e.kind === 'service_restart');
  if (recentRestarts.length > 0) {
    hyps.push(`近 2h 检测到 ${recentRestarts.length} 次进程重启（最近：${recentRestarts[0].summary}），可能为重启后瞬态或配置回归。`);
  }
  const allErrs = logSnippets.flatMap((s) => s.errorLines || []);
  if (signal.id === 'drift:kv_cache_degradation') {
    hyps.push('KV Cache 命中下滑通常源于系统提示前缀抖动（时间戳/动态段前移）或高比例切至低缓存命中路由（如 GLM/Flash 混用），建议进入 RSI L2 核查前缀稳定性与路由占比。');
  } else if (signal.id !== 'drift:loop_stall_surge' && allErrs.some((l) => /\b429\b|rate.?limit/i.test(l))) {
    hyps.push('日志尾部出现上游 429 限流痕迹，偏向外部额度/限速抖动而非本机代码故障。');
  }
  if (allErrs.some((l) => /\b(sqlite|busy|locked)\b/i.test(l))) {
    hyps.push('日志尾部出现 SQLite 锁竞争/busy 痕迹，建议检查 WAL 检查点或并发读锁。');
  }
  if (allErrs.some((l) => /\b(oom|killed|enomem|memory)\b/i.test(l))) {
    hyps.push('日志尾部出现内存/OOM 相关信号，建议复核主机内存水位与 cgroup 上限。');
  }
  if (signal.id === 'inc:relay_headless_stuck') {
    hyps.push('可能存在长时间运行的 headless 任务占满并发槽位，或 consumer 处于重试退避。');
  } else if (signal.id === 'inc:acp_link_anomaly') {
    hyps.push('在途 ACP (acp:opencode) 任务发生子进程掉线或连续两轮零 I/O 假死；已由 PULSE 受控唤醒复核并执行 cancel/abort 止血（严禁重启 argent-workers 或主宿主）。');
  } else if (signal.id === 'drift:loop_stall_surge') {
    hyps.push('主循环阻塞通常源于大文件同步 I/O 或密集重索引，先核对 fs-slow.log，严禁自动重启主宿主。');
  } else if (signal.id === 'drift:pc_backup_rpo_cross_host') {
    hyps.push('属家用 PC 端定时冷备任务滞后（PC 可能关机或重启），服务端不做 L1 干预。');
  }
  if (!hyps.length) {
    hyps.push('尾部日志未见明显报错关键字，建议结合 24h 指标曲线与近期变更锚点进一步复核。');
  }
  return hyps.slice(0, 4);
}

/**
 * Run L0 read-only root-cause diagnosis for a firing signal.
 * Never mutates external services; only records diagnosis card in PULSE SQLite.
 */
export function runL0Diagnosis({ root, signal, store, nowMs = Date.now() }) {
  const diagnosisId = `diag_${signal.subsystem.toLowerCase()}_${crypto.randomBytes(4).toString('hex')}`;
  const logSnippets = extractSanitizedLogSnippets(root, signal.subsystem, signal.component);
  const recentAudit = store && typeof store.queryAudit === 'function'
    ? store.queryAudit({ subsystem: signal.subsystem, rangeHours: 2, limit: 10, nowMs })
    : [];
  const hypotheses = buildHypotheses(signal, logSnippets, recentAudit);

  const card = {
    diagnosisId,
    signalId: signal.id,
    channel: signal.channel,
    subsystem: signal.subsystem,
    component: signal.component || null,
    severity: signal.severity,
    at: new Date(nowMs).toISOString(),
    atMs: nowMs,
    title: signal.title,
    value: signal.value ?? null,
    hypotheses,
    recentChangesCount: recentAudit.length,
    recentChanges: recentAudit.slice(0, 4).map((e) => ({ at: e.at, kind: e.kind, summary: e.summary })),
    logEvidence: logSnippets,
    recommendedLevel: signal.recommendedLevel || 'L0',
    recommendedAction: signal.recommendedAction || null,
  };

  if (store && typeof store.recordAuditEvent === 'function') {
    store.recordAuditEvent({
      ts: nowMs,
      subsystem: signal.subsystem,
      kind: 'l0_diagnosis',
      actor: 'pulse-l0',
      summary: `L0 诊断 [${signal.id}]：${hypotheses[0]}`.slice(0, 380),
      detail: {
        diagnosisId,
        signalId: signal.id,
        component: signal.component || null,
        hypotheses,
        recommendedLevel: card.recommendedLevel,
        recommendedAction: card.recommendedAction,
      },
      ref: `diagnosis:${diagnosisId}`,
    });
  }

  if (store && typeof store.attachDiagnosisToIncident === 'function') {
    store.attachDiagnosisToIncident(signal.id, card);
  }

  return card;
}
