// repo/argent/volition/rsi/engine.mjs
// RSI Route A (P1-99) · Semi-Autonomous Recursive Self-Improvement Orchestrator.
//
// Full lifecycle:
//   queued -> diagnosing -> synthesizing -> sandbox_testing
//     -> (rejected | gate_failed | pr_ready | auto_applied)
//     -> monitoring (T+1h / T+24h) -> (adopted | rolled_back)
//     -> meta-learning writeback (`lessons.json` + `method-feedback.jsonl` + PULSE audit)
//
// Hard Safety Invariants:
//   - L3 Redline physically blocked by `policy.mjs` before any sandbox or disk write.
//   - L2-Auto requires: semi-auto mode, narrow whitelist, <= 2 files, <= 120 diff lines,
//     passing syntax + test gates, zero human cooldown, outside quiet hours, <= 2/24h quota,
//     live disk SHA match (never overwrites concurrent human edits), and atomic pre-change backup.
//   - Automatic rollback on metric worsening or new crit incident at T+1h / T+24h;
//     2 consecutive rollbacks on a file permanently lock that file to L2-PR.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  RSI_TIERS,
  L2_AUTO_LIMITS,
} from './policy.mjs';
import {
  ensureRsiDirs,
  loadRsiConfig,
  readQueue,
  writeQueue,
  readExperiments,
  appendExperiment,
  updateQueueItem,
  pickNextQueuedCandidate,
  ingestPulseSnapshotToRsiQueue,
  recordLesson,
  getLockedToPrSet,
  isQuietHoursCst,
  cstDayKey,
  cstTimestamp,
  buildRsiStatusSummary,
} from './queue.mjs';
import { buildEvidenceBundle } from './diagnostician.mjs';
import { runSandboxVerification } from './sandbox.mjs';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function readJsonSafe(file, fallback = null) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeFileAtomic(targetPath, text, mode = null) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.rsi-tmp.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(tmp, text, mode ? { encoding: 'utf8', mode } : 'utf8');
  fs.renameSync(tmp, targetPath);
  if (mode) {
    try { fs.chmodSync(targetPath, mode); } catch {}
  }
}

/**
 * Check 30-minute human operation cooldown (compatible with PULSE L1 human cooldown contract).
 */
export function checkRsiHumanCooldown(root, nowMs = Date.now(), cooldownMin = 30) {
  const pulseDir = path.join(root, 'argent-data', 'pulse');
  if (fs.existsSync(path.join(pulseDir, 'maintenance.lock'))) {
    return { active: true, reason: 'maintenance_lock_present' };
  }
  const cooldownMs = cooldownMin * 60_000;
  const stamp = readJsonSafe(path.join(pulseDir, 'human-op-stamp.json'), null);
  if (stamp) {
    const t = Number(stamp.atMs) || Date.parse(stamp.at || '');
    if (Number.isFinite(t) && nowMs - t >= 0 && nowMs - t < cooldownMs) {
      return { active: true, reason: `human_op_cooldown_${Math.ceil((cooldownMs - (nowMs - t)) / 60_000)}m_left` };
    }
  }
  return { active: false, reason: null };
}

function readMetricFromSnapshot(snapshot, spec) {
  if (!snapshot || !spec) return null;
  if (spec.key === 'host_disk_used_pct') return snapshot.host?.diskUsedPct ?? null;
  const sub = (snapshot.subsystems || []).find((s) => String(s.id || s.subsystem || '').toUpperCase() === String(spec.subsystem || '').toUpperCase());
  if (!sub) return null;
  const m = (sub.metrics || []).find((x) => x.key === spec.key);
  if (!m) return null;
  return typeof m.numericValue === 'number' ? m.numericValue : (typeof m.value === 'number' ? m.value : null);
}

/**
 * Emit a self-contained, reviewable L2-PR delivery package under `gpt-workspace/self-iterations/`.
 * Maintains top-level `<expId>.json` compatibility with VOLITION active-self & PULSE Section 4.
 */
export function emitL2PrPackage({
  root,
  expId,
  candidate,
  plan,
  evidence,
  sandboxRes,
  downgradeReason = null,
  store = null,
  nowMs = Date.now(),
}) {
  const baseDir = path.join(root, 'gpt-workspace', 'self-iterations');
  const pkgDir = path.join(baseDir, expId);
  fs.mkdirSync(pkgDir, { recursive: true });

  const patchPath = path.join(pkgDir, 'changes.patch');
  fs.writeFileSync(patchPath, sandboxRes.combinedDiff || '', 'utf8');

  const applyManifest = {
    schemaVersion: 1,
    experimentId: expId,
    candidateId: candidate.id,
    createdAt: new Date(nowMs).toISOString(),
    patchSha256: sandboxRes.patchSha256,
    files: sandboxRes.fileChanges.map((fc) => ({
      relPath: fc.relPath,
      existed: fc.existed,
      beforeSha: fc.beforeSha,
      afterSha: fc.afterSha,
      changedLines: fc.changedLines,
    })),
  };
  fs.writeFileSync(path.join(pkgDir, 'manifest.json'), `${JSON.stringify(applyManifest, null, 2)}\n`, 'utf8');

  const stagedDir = path.join(pkgDir, 'staged');
  for (const fc of sandboxRes.fileChanges) {
    const out = path.join(stagedDir, fc.relPath);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, fc.afterContent, 'utf8');
  }

  const applyScript = `#!/usr/bin/env node
// Auto-generated SHA-verified apply script for RSI L2-PR package ${expId}
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = process.env.ARGENT_ROOT || process.cwd();
const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'manifest.json'), 'utf8'));
const bakDir = path.join(pkgDir, 'backup-before-apply');
fs.mkdirSync(bakDir, { recursive: true });

for (const f of manifest.files) {
  const dst = path.join(root, f.relPath);
  if (f.existed) {
    const cur = fs.readFileSync(dst, 'utf8');
    const curSha = crypto.createHash('sha256').update(cur, 'utf8').digest('hex');
    if (curSha !== f.beforeSha) {
      throw new Error(\`SHA mismatch on \${f.relPath}: expected \${f.beforeSha}, got \${curSha}. Aborting to protect concurrent edits.\`);
    }
    const bak = path.join(bakDir, f.relPath);
    fs.mkdirSync(path.dirname(bak), { recursive: true });
    fs.writeFileSync(bak, cur, 'utf8');
  }
}
for (const f of manifest.files) {
  const src = path.join(pkgDir, 'staged', f.relPath);
  const dst = path.join(root, f.relPath);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const tmp = \`\${dst}.apply.\${process.pid}\`;
  fs.writeFileSync(tmp, fs.readFileSync(src, 'utf8'), 'utf8');
  fs.renameSync(tmp, dst);
}
console.log(JSON.stringify({ ok: true, applied: manifest.experimentId, files: manifest.files.length }));
`;
  fs.writeFileSync(path.join(pkgDir, 'apply.mjs'), applyScript, { encoding: 'utf8', mode: 0o750 });

  const rollbackScript = `#!/usr/bin/env node
// Auto-generated rollback script for RSI L2-PR package ${expId}
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = process.env.ARGENT_ROOT || process.cwd();
const pkgDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(pkgDir, 'manifest.json'), 'utf8'));
for (const f of manifest.files) {
  const dst = path.join(root, f.relPath);
  const bak = path.join(pkgDir, 'backup-before-apply', f.relPath);
  if (f.existed) {
    if (!fs.existsSync(bak)) throw new Error(\`Missing backup for \${f.relPath}\`);
    fs.writeFileSync(dst, fs.readFileSync(bak, 'utf8'), 'utf8');
  } else if (fs.existsSync(dst)) {
    fs.unlinkSync(dst);
  }
}
console.log(JSON.stringify({ ok: true, rolledBack: manifest.experimentId }));
`;
  fs.writeFileSync(path.join(pkgDir, 'rollback.mjs'), rollbackScript, { encoding: 'utf8', mode: 0o750 });

  const reportMd = [
    `# [RSI L2-PR] ${candidate.title}`,
    '',
    `- 实验 ID：\`${expId}\``,
    `- 候选 ID：\`${candidate.id}\``,
    `- 子系统 / 信号：\`${candidate.subsystem}\` / \`${candidate.signalId || 'custom'}\``,
    `- 创建时间：${cstTimestamp(nowMs)}`,
    `- 沙盒门禁：**PASSED**（${sandboxRes.sandboxBackend || 'sandbox'}，patch SHA \`${sandboxRes.patchSha256}\`）`,
    downgradeReason ? `- 走 L2-PR 原因：${downgradeReason}` : '- 走 L2-PR 原因：涉及核心代码或非 L2-Auto 白名单目标，需人工确认合入',
    '',
    '## 根因假设与改动思路',
    plan.hypothesis || candidate.summary || '',
    '',
    plan.rationale ? `> ${plan.rationale}` : '',
    '',
    '## 涉及文件与变更量',
    ...sandboxRes.fileChanges.map((fc) => `- \`${fc.relPath}\`（${fc.changedLines} 行变更，before \`${(fc.beforeSha || 'new').slice(0, 12)}\` → after \`${fc.afterSha.slice(0, 12)}\`）`),
    '',
    '## 沙盒测试门禁回执',
    `- 语法检查：${(sandboxRes.gateResults?.syntax?.checks || []).length} 项全绿`,
    `- 回归单测：${(sandboxRes.gateResults?.tests?.runs || []).length} 套全绿`,
    '',
    '## 合入与一键回滚',
    `- 合入：\`node gpt-workspace/self-iterations/${expId}/apply.mjs\``,
    `- 回滚：\`node gpt-workspace/self-iterations/${expId}/rollback.mjs\``,
    '',
    '## 证据摘要 SHA',
    `- \`${evidence?.evidenceSha256 || 'n/a'}\``,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(pkgDir, 'REPORT.md'), reportMd, 'utf8');

  const topCard = {
    schemaVersion: 1,
    id: expId,
    source: 'volition-rsi-l2-pr',
    level: 'L2',
    status: 'proposed',
    createdAt: new Date(nowMs).toISOString(),
    createdAtCST: cstTimestamp(nowMs),
    candidateId: candidate.id,
    signalId: candidate.signalId || null,
    subsystem: candidate.subsystem,
    component: candidate.component || null,
    title: `[RSI L2-PR] ${candidate.title}`,
    motivation: plan.hypothesis || candidate.summary || '',
    reason: downgradeReason || 'sandbox_verified_awaiting_operator_approval',
    patchSha256: sandboxRes.patchSha256,
    files: sandboxRes.fileChanges.map((fc) => fc.relPath),
    packageDir: `gpt-workspace/self-iterations/${expId}`,
    applyCmd: `node gpt-workspace/self-iterations/${expId}/apply.mjs`,
    rollbackCmd: `node gpt-workspace/self-iterations/${expId}/rollback.mjs`,
    guardrail: 'SANDBOX_PASSED_L2_PR: requires operator approval to apply; L3 redlines physically untouched.',
  };
  writeFileAtomic(path.join(baseDir, `${expId}.json`), `${JSON.stringify(topCard, null, 2)}\n`, 0o644);

  if (store && typeof store.recordAuditEvent === 'function') {
    store.recordAuditEvent({
      ts: nowMs,
      subsystem: candidate.subsystem,
      kind: 'l2_proposal',
      actor: 'volition-rsi',
      summary: `RSI L2-PR 沙盒全绿待批 [${expId}]：${candidate.title}`.slice(0, 380),
      detail: { expId, candidateId: candidate.id, patchSha256: sandboxRes.patchSha256, files: topCard.files },
      ref: `rsi-pr:${expId}`,
    });
  }

  return { packageDir: `gpt-workspace/self-iterations/${expId}`, topCard };
}

/**
 * Atomically apply a verified L2-Auto patch with live-disk SHA guard and full rollback backup.
 */
export function applyL2Auto({
  root,
  expId,
  candidate,
  plan,
  sandboxRes,
  snapshot = null,
  store = null,
  nowMs = Date.now(),
}) {
  const { rollbacksDir } = ensureRsiDirs(root);
  const rbDir = path.join(rollbacksDir, expId);
  fs.mkdirSync(rbDir, { recursive: true, mode: 0o700 });

  for (const fc of sandboxRes.fileChanges) {
    const abs = path.join(root, fc.relPath);
    if (fc.existed) {
      if (!fs.existsSync(abs)) {
        return { applied: false, reason: `target_disappeared_before_apply:${fc.relPath}` };
      }
      const liveContent = fs.readFileSync(abs, 'utf8');
      const liveSha = sha256(liveContent);
      if (liveSha !== fc.beforeSha) {
        return { applied: false, reason: `concurrent_modification_detected:${fc.relPath}` };
      }
    } else if (fs.existsSync(abs)) {
      return { applied: false, reason: `new_file_already_exists:${fc.relPath}` };
    }
  }

  const backupEntries = [];
  for (const fc of sandboxRes.fileChanges) {
    const bakRel = fc.relPath;
    if (fc.existed) {
      const bakAbs = path.join(rbDir, 'originals', bakRel);
      fs.mkdirSync(path.dirname(bakAbs), { recursive: true });
      fs.writeFileSync(bakAbs, fc.beforeContent, 'utf8');
    }
    backupEntries.push({
      relPath: fc.relPath,
      existed: fc.existed,
      beforeSha: fc.beforeSha,
      afterSha: fc.afterSha,
    });
  }

  const metricSpec = plan.metricSpec || candidate.metricSpec || null;
  const beforeValue = readMetricFromSnapshot(snapshot, metricSpec);

  const manifest = {
    schemaVersion: 1,
    experimentId: expId,
    candidateId: candidate.id,
    signalId: candidate.signalId || null,
    subsystem: candidate.subsystem,
    appliedAt: new Date(nowMs).toISOString(),
    appliedAtMs: nowMs,
    status: 'monitoring',
    metricSpec,
    beforeValue,
    verify1hAtMs: nowMs + HOUR_MS,
    verify24hAtMs: nowMs + DAY_MS,
    verified1h: null,
    verified24h: null,
    files: backupEntries,
  };
  writeFileAtomic(path.join(rbDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 0o600);

  for (const fc of sandboxRes.fileChanges) {
    const abs = path.join(root, fc.relPath);
    writeFileAtomic(abs, fc.afterContent);
  }

  if (store && typeof store.recordAuditEvent === 'function') {
    store.recordAuditEvent({
      ts: nowMs,
      subsystem: candidate.subsystem,
      kind: 'change_anchor',
      actor: 'volition-rsi-l2-auto',
      summary: `RSI L2-Auto [${expId}] 灰度生效（${backupEntries.length} 文件，patch ${sandboxRes.patchSha256}）：${candidate.title}`.slice(0, 380),
      detail: {
        expId,
        candidateId: candidate.id,
        signalId: candidate.signalId || null,
        files: backupEntries.map((f) => f.relPath),
        beforeValue,
        metricSpec,
      },
      ref: `rsi-auto:${expId}`,
    });
  }

  return { applied: true, reason: null, manifest, beforeValue, metricSpec };
}

/**
 * Idempotently roll back an L2-Auto experiment using its SHA-verified backup manifest.
 */
export function rollbackExperiment(root, expId, { reason = 'manual_or_auto_rollback', store = null, nowMs = Date.now() } = {}) {
  const { rollbacksDir } = ensureRsiDirs(root);
  const rbDir = path.join(rollbacksDir, expId);
  const manifestPath = path.join(rbDir, 'manifest.json');
  const manifest = readJsonSafe(manifestPath, null);
  if (!manifest) {
    return { ok: false, reason: `rollback_manifest_not_found:${expId}` };
  }
  if (manifest.status === 'rolled_back') {
    return { ok: true, alreadyRolledBack: true, experimentId: expId };
  }

  const restoredFiles = [];
  for (const f of (manifest.files || [])) {
    const prodAbs = path.join(root, f.relPath);
    if (f.existed) {
      const bakAbs = path.join(rbDir, 'originals', f.relPath);
      if (!fs.existsSync(bakAbs)) {
        return { ok: false, reason: `missing_backup_file:${f.relPath}` };
      }
      const bakContent = fs.readFileSync(bakAbs, 'utf8');
      if (sha256(bakContent) !== f.beforeSha) {
        return { ok: false, reason: `backup_sha_corrupted:${f.relPath}` };
      }
      writeFileAtomic(prodAbs, bakContent);
      restoredFiles.push(f.relPath);
    } else if (fs.existsSync(prodAbs)) {
      fs.unlinkSync(prodAbs);
      restoredFiles.push(f.relPath);
    }
  }

  manifest.status = 'rolled_back';
  manifest.rolledBackAt = new Date(nowMs).toISOString();
  manifest.rolledBackAtMs = nowMs;
  manifest.rollbackReason = reason;
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);

  if (manifest.candidateId) {
    updateQueueItem(root, manifest.candidateId, { status: 'rolled_back', lastRollbackReason: reason }, nowMs);
  }

  appendExperiment(root, {
    experimentId: expId,
    candidateId: manifest.candidateId || null,
    signalId: manifest.signalId || null,
    subsystem: manifest.subsystem || 'VOLITION',
    delivery: 'l2_auto',
    status: 'rolled_back',
    atMs: nowMs,
    at: new Date(nowMs).toISOString(),
    atCST: cstTimestamp(nowMs),
    day: cstDayKey(nowMs),
    files: restoredFiles,
    summary: `L2-Auto 自动/手动回滚：${reason}`,
  });

  const lessonOut = recordLesson(root, {
    source: 'rsi_l2_rollback',
    experimentId: expId,
    signalId: manifest.signalId || null,
    subsystem: manifest.subsystem || 'VOLITION',
    targetPaths: restoredFiles,
    verdict: 'rolled_back',
    beforeValue: manifest.beforeValue ?? null,
    afterValue: manifest.verified24h?.afterValue ?? manifest.verified1h?.afterValue ?? null,
    summary: `实验 ${expId} 已回滚：${reason}`,
    lesson: `对 ${restoredFiles.join(', ')} 的 L2-Auto 变更触发回滚（${reason}），后续方案须避开同类改动；连续 2 次回滚将自动锁为 L2-PR。`,
    nowMs,
  });

  if (store && typeof store.recordAuditEvent === 'function') {
    store.recordAuditEvent({
      ts: nowMs,
      subsystem: manifest.subsystem || 'VOLITION',
      kind: 'volition_action',
      actor: 'volition-rsi-rollback',
      summary: `RSI L2-Auto 回滚 [${expId}]：${reason}`.slice(0, 380),
      detail: { expId, reason, restoredFiles, lockedToPrPaths: lessonOut.lockedToPrPaths },
      ref: `rsi-rollback:${expId}`,
    });
  }

  return {
    ok: true,
    experimentId: expId,
    restoredFiles,
    lockedToPrPaths: lessonOut.lockedToPrPaths,
  };
}

/**
 * Inspect all active `monitoring` L2-Auto rollouts at T+1h / T+24h.
 */
export function evaluateActiveRollouts(root, { snapshot = null, store = null, nowMs = Date.now() } = {}) {
  const { rollbacksDir } = ensureRsiDirs(root);
  const actions = [];
  if (!fs.existsSync(rollbacksDir)) return actions;

  const openCritSubsystems = new Set(
    (snapshot?.incidents || [])
      .filter((inc) => inc && inc.severity === 'crit')
      .map((inc) => String(inc.subsystem || '').toUpperCase()),
  );

  for (const name of fs.readdirSync(rollbacksDir)) {
    const manifestPath = path.join(rollbacksDir, name, 'manifest.json');
    const manifest = readJsonSafe(manifestPath, null);
    if (!manifest || manifest.status !== 'monitoring') continue;

    if (openCritSubsystems.has(String(manifest.subsystem || '').toUpperCase())) {
      const rb = rollbackExperiment(root, manifest.experimentId, {
        reason: `new_crit_incident_in_${manifest.subsystem}`,
        store,
        nowMs,
      });
      actions.push({ experimentId: manifest.experimentId, action: 'auto_rolled_back', reason: 'crit_incident', rb });
      continue;
    }

    let dirty = false;
    let rolledBack = false;

    for (const [windowKey, dueField, resField] of [['1h', 'verify1hAtMs', 'verified1h'], ['24h', 'verify24hAtMs', 'verified24h']]) {
      if (manifest[resField] || !manifest[dueField] || nowMs < manifest[dueField]) continue;

      const afterVal = readMetricFromSnapshot(snapshot, manifest.metricSpec);
      let verdict = 'unobserved';
      if (manifest.metricSpec && typeof manifest.beforeValue === 'number' && typeof afterVal === 'number') {
        const delta = afterVal - manifest.beforeValue;
        const better = manifest.metricSpec.lowerIsBetter ? (delta < 0) : (delta > 0);
        const worse = manifest.metricSpec.lowerIsBetter ? (delta > 0) : (delta < 0);
        verdict = better ? 'improved' : (worse ? 'worsened' : 'unchanged');
      }

      manifest[resField] = {
        window: windowKey,
        at: new Date(nowMs).toISOString(),
        atMs: nowMs,
        beforeValue: manifest.beforeValue,
        afterValue: afterVal,
        verdict,
      };
      dirty = true;

      if (verdict === 'worsened') {
        writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
        const rb = rollbackExperiment(root, manifest.experimentId, {
          reason: `metric_worsened_at_T+${windowKey}:${manifest.metricSpec?.key}:${manifest.beforeValue}->${afterVal}`,
          store,
          nowMs,
        });
        actions.push({ experimentId: manifest.experimentId, action: 'auto_rolled_back', window: windowKey, verdict, rb });
        rolledBack = true;
        break;
      }

      if (windowKey === '24h') {
        manifest.status = 'adopted';
        manifest.adoptedAt = new Date(nowMs).toISOString();
        manifest.adoptedAtMs = nowMs;
        if (manifest.candidateId) {
          updateQueueItem(root, manifest.candidateId, { status: 'adopted' }, nowMs);
        }
        appendExperiment(root, {
          experimentId: manifest.experimentId,
          candidateId: manifest.candidateId || null,
          signalId: manifest.signalId || null,
          subsystem: manifest.subsystem || 'VOLITION',
          delivery: 'l2_auto',
          status: 'adopted',
          atMs: nowMs,
          at: new Date(nowMs).toISOString(),
          atCST: cstTimestamp(nowMs),
          day: cstDayKey(nowMs),
          files: (manifest.files || []).map((f) => f.relPath),
          summary: `T+24h 验收通过 (${verdict}: ${manifest.beforeValue ?? '?'} -> ${afterVal ?? '?'})`,
        });
        recordLesson(root, {
          source: 'rsi_l2_verify',
          experimentId: manifest.experimentId,
          signalId: manifest.signalId || null,
          subsystem: manifest.subsystem || 'VOLITION',
          targetPaths: (manifest.files || []).map((f) => f.relPath),
          verdict: verdict === 'improved' ? 'improved' : 'unchanged',
          beforeValue: manifest.beforeValue ?? null,
          afterValue: afterVal ?? null,
          summary: `L2-Auto [${manifest.experimentId}] T+24h 结算：${verdict}`,
          lesson: `对 ${(manifest.files || []).map((f) => f.relPath).join(', ')} 的改进经 T+24h 验证为 ${verdict}（${manifest.beforeValue ?? '?'} → ${afterVal ?? '?'}），可保留为有效策略。`,
          nowMs,
        });
        if (store && typeof store.recordAuditEvent === 'function') {
          store.recordAuditEvent({
            ts: nowMs,
            subsystem: manifest.subsystem || 'VOLITION',
            kind: 'volition_action',
            actor: 'volition-rsi-verifier',
            summary: `RSI T+24h 结算 [${manifest.experimentId}]：${verdict} (${manifest.beforeValue ?? '?'} → ${afterVal ?? '?'})`.slice(0, 380),
            detail: { expId: manifest.experimentId, verdict, beforeValue: manifest.beforeValue, afterValue: afterVal },
            ref: `rsi-verify:${manifest.experimentId}:24h`,
          });
        }
        actions.push({ experimentId: manifest.experimentId, action: 'adopted', window: windowKey, verdict });
      } else {
        actions.push({ experimentId: manifest.experimentId, action: 'verified_1h', window: windowKey, verdict });
      }
    }

    if (dirty && !rolledBack) {
      writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 0o600);
    }
  }

  return actions;
}

/**
 * Bridge PULSE Phase 3 L1 anchor verification results into RSI meta-learning lessons.
 */
export function recordL1VerdictsToRsiLessons(root, verifiedAnchors = [], nowMs = Date.now()) {
  const recorded = [];
  for (const v of (Array.isArray(verifiedAnchors) ? verifiedAnchors : [])) {
    if (!v || !v.actionId) continue;
    const out = recordLesson(root, {
      source: `pulse_l1_verify_${v.window || '24h'}`,
      experimentId: v.actionId,
      signalId: v.action || null,
      subsystem: v.subsystem || 'PULSE',
      targetPaths: [],
      verdict: v.verdict === 'improved' ? 'improved' : (v.verdict === 'worsened' ? 'worsened' : 'unchanged'),
      beforeValue: v.beforeValue ?? null,
      afterValue: v.afterValue ?? null,
      summary: `PULSE L1 [${v.actionId}] ${v.action} T+${v.window} 回验：${v.beforeValue ?? '?'} → ${v.afterValue ?? '?'} (${v.verdict})`,
      lesson: v.verdict === 'improved'
        ? `L1 动作 ${v.action} 在 T+${v.window} 有效改善指标（${v.beforeValue} → ${v.afterValue}）。`
        : `L1 动作 ${v.action} 在 T+${v.window} 未带来预期改善（${v.verdict}：${v.beforeValue} → ${v.afterValue}），重复出现时应转向 L2 根因排查。`,
      nowMs,
    });
    recorded.push(out.entry);
  }
  return recorded;
}

export function parsePlannerOutput(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    let text = raw.trim();
    const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/iu.exec(text);
    if (fence) text = fence[1].trim();
    obj = JSON.parse(text);
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('invalid_planner_output');
  }
  const action = ['patch', 'defer', 'no_action'].includes(obj.action) ? obj.action : 'defer';
  return {
    action,
    hypothesis: String(obj.hypothesis || '').slice(0, 600),
    rationale: String(obj.rationale || '').slice(0, 800),
    metricSpec: obj.metricSpec && typeof obj.metricSpec === 'object' ? obj.metricSpec : null,
    ops: Array.isArray(obj.ops) ? obj.ops : [],
    testFiles: Array.isArray(obj.testFiles) ? obj.testFiles : [],
    rollbackNote: String(obj.rollbackNote || '').slice(0, 400),
  };
}

export function buildRsiPlannerPrompt(evidence) {
  const system = [
    '你是 Agent 的工程态 RSI（递归自我改进）受控规划器。',
    '严格红线：绝对禁止修改 POLARIS 人格、AEGIS 隐私围栏/受控卡/鉴权、ATLAS 记忆原件、凭据、数据库，或 policy.mjs / sandbox.mjs 自身。',
    '输出必须是单个合法 JSON 对象（严禁 Markdown 围栏或多余文字）：',
    JSON.stringify({
      action: 'patch | defer | no_action',
      hypothesis: '一句话根因假设',
      rationale: '为何这个最小补丁能改善问题，且规避历史失败教训',
      metricSpec: { subsystem: 'SUBSYSTEM', key: 'metric_key', lowerIsBetter: true },
      ops: [
        { kind: 'replace_exact', path: 'repo/...', find: '精确原代码段', replace: '替换代码段' },
        { kind: 'json_merge_patch', path: 'argent-data/...json', patch: {} },
        { kind: 'add_test_file', path: 'repo/.../xxx.test.mjs', content: 'node:test 用例源码' },
      ],
      testFiles: ['repo/argent/pulse/test/pulse-phase3.test.mjs'],
      rollbackNote: '如何安全回滚',
    }),
    '规则：若证据不足或改动风险高，请返回 action="defer" 而不是猜测乱改；每条 replace_exact 的 find 必须从给定 sourceExcerpts 原样截取且唯一匹配。',
  ].join('\n\n');
  return { system, user: JSON.stringify(evidence) };
}

export async function runRsiCycle({
  root = process.env.ARGENT_ROOT || process.cwd(),
  mode = null,
  dryRun = false,
  force = false,
  planner = null,
  snapshot = null,
  store = null,
  nowMs = Date.now(),
  useGitWorktree = true,
} = {}) {
  const cfg = loadRsiConfig(root);
  if (!force && !cfg.enabled) {
    return { ok: true, status: 'disabled' };
  }

  const effectiveMode = mode || cfg.mode || 'semi-auto';
  const snap = snapshot || readJsonSafe(path.join(root, 'argent-data', 'pulse', 'latest.json'), null);

  const rolloutActions = evaluateActiveRollouts(root, { snapshot: snap, store, nowMs });
  const ingested = snap ? ingestPulseSnapshotToRsiQueue(root, snap, { nowMs }) : [];

  if (!force && snap?.host) {
    const load1 = Number(snap.host.load1 ?? 0);
    const memPct = Number(snap.host.memUsedPct ?? 0);
    if (load1 >= cfg.maxLoad1 || memPct >= cfg.maxMemUsedPct) {
      return {
        ok: true,
        status: 'resource_gated',
        detail: `load1=${load1}, memPct=${memPct}`,
        rolloutActions,
        ingestedCount: ingested.length,
      };
    }
  }

  const allExps = readExperiments(root, 200);
  const todayKey = cstDayKey(nowMs);
  const todayExps = new Set(allExps.filter((e) => e.day === todayKey).map((e) => e.experimentId)).size;
  if (!force && todayExps >= cfg.maxExperimentsPerDay) {
    return {
      ok: true,
      status: 'daily_experiment_cap_reached',
      todayExps,
      maxExperimentsPerDay: cfg.maxExperimentsPerDay,
      rolloutActions,
      ingestedCount: ingested.length,
    };
  }

  const candidate = pickNextQueuedCandidate(root);
  if (!candidate) {
    return {
      ok: true,
      status: 'idle_no_candidates',
      rolloutActions,
      ingestedCount: ingested.length,
      summary: buildRsiStatusSummary(root, nowMs),
    };
  }

  const expId = `rsi_exp_${todayKey.replace(/-/g, '')}_${crypto.randomBytes(4).toString('hex')}`;
  updateQueueItem(root, candidate.id, { status: 'running', lastExperimentId: expId }, nowMs);

  const evidence = buildEvidenceBundle(root, candidate, { snapshot: snap, nowMs });

  if (typeof planner !== 'function') {
    updateQueueItem(root, candidate.id, { status: 'queued' }, nowMs);
    return {
      ok: true,
      status: 'diagnosed_no_planner',
      experimentId: expId,
      candidateId: candidate.id,
      evidenceSha256: evidence.evidenceSha256,
      rolloutActions,
      ingestedCount: ingested.length,
    };
  }

  let plan;
  try {
    const rawPlan = await planner({ candidate, evidence, prompt: buildRsiPlannerPrompt(evidence) });
    plan = parsePlannerOutput(rawPlan);
  } catch (err) {
    const msg = String(err?.message || err).slice(0, 180);
    updateQueueItem(root, candidate.id, { status: 'gate_failed', lastError: msg }, nowMs);
    appendExperiment(root, {
      experimentId: expId,
      candidateId: candidate.id,
      signalId: candidate.signalId,
      subsystem: candidate.subsystem,
      delivery: 'none',
      status: 'planner_error',
      atMs: nowMs,
      at: new Date(nowMs).toISOString(),
      atCST: cstTimestamp(nowMs),
      day: todayKey,
      summary: `规划器异常安全退回：${msg}`,
    });
    return { ok: false, status: 'planner_error', error: msg, experimentId: expId, rolloutActions };
  }

  if (plan.action !== 'patch' || plan.ops.length === 0) {
    updateQueueItem(root, candidate.id, { status: 'deferred', lastNote: plan.hypothesis || plan.action }, nowMs);
    appendExperiment(root, {
      experimentId: expId,
      candidateId: candidate.id,
      signalId: candidate.signalId,
      subsystem: candidate.subsystem,
      delivery: 'none',
      status: 'deferred',
      atMs: nowMs,
      at: new Date(nowMs).toISOString(),
      atCST: cstTimestamp(nowMs),
      day: todayKey,
      summary: `规划器主动暂缓：${plan.hypothesis || plan.action}`,
    });
    recordLesson(root, {
      source: 'rsi_planner_defer',
      experimentId: expId,
      signalId: candidate.signalId,
      subsystem: candidate.subsystem,
      targetPaths: [],
      verdict: 'unchanged',
      summary: `规划器理性暂缓 [${expId}]：${candidate.title}`,
      lesson: (plan.hypothesis || plan.rationale || '当前证据不足以确定唯一根因，暂缓修改以避免盲改。').slice(0, 380),
      nowMs,
    });
    return { ok: true, status: 'deferred', experimentId: expId, hypothesis: plan.hypothesis, rolloutActions };
  }

  const lockedSet = getLockedToPrSet(root);
  const testFiles = [...new Set([...(evidence.recommendedTests || []), ...(plan.testFiles || [])])];
  const sandboxRes = runSandboxVerification({
    root,
    plan,
    mode: effectiveMode,
    lockedToPrPaths: lockedSet,
    testFiles,
    limits: L2_AUTO_LIMITS,
    useGitWorktree,
  });

  if (!sandboxRes.passed) {
    const isRedline = sandboxRes.stageFailed === 'policy_gate';
    const nextStatus = isRedline ? 'rejected' : 'gate_failed';
    updateQueueItem(root, candidate.id, { status: nextStatus, lastError: sandboxRes.reasons.join('; ').slice(0, 260) }, nowMs);
    appendExperiment(root, {
      experimentId: expId,
      candidateId: candidate.id,
      signalId: candidate.signalId,
      subsystem: candidate.subsystem,
      delivery: 'none',
      status: nextStatus,
      stageFailed: sandboxRes.stageFailed,
      reasons: sandboxRes.reasons,
      atMs: nowMs,
      at: new Date(nowMs).toISOString(),
      atCST: cstTimestamp(nowMs),
      day: todayKey,
      summary: `沙盒门禁拦截 (${sandboxRes.stageFailed})：${sandboxRes.reasons.join('; ').slice(0, 180)}`,
    });
    recordLesson(root, {
      source: 'rsi_sandbox_gate',
      experimentId: expId,
      signalId: candidate.signalId,
      subsystem: candidate.subsystem,
      targetPaths: plan.ops.map((o) => o.path),
      verdict: 'rejected',
      summary: `沙盒在 ${sandboxRes.stageFailed} 拦截提案：${sandboxRes.reasons[0] || ''}`,
      lesson: isRedline
        ? `触碰红线被物理拦截（${sandboxRes.reasons.join(', ')}），严禁再次规划此类路径或操作。`
        : `补丁未通过 ${sandboxRes.stageFailed}（${sandboxRes.reasons.join(', ')}），下次生成前需先核对精确上下文与测试约束。`,
      nowMs,
    });
    return {
      ok: true,
      status: nextStatus,
      experimentId: expId,
      stageFailed: sandboxRes.stageFailed,
      reasons: sandboxRes.reasons,
      rolloutActions,
    };
  }

  let deliverAsAuto = sandboxRes.effectiveTier === RSI_TIERS.L2_AUTO_ALLOWED && !dryRun;
  let downgradeReason = sandboxRes.reasons.length ? sandboxRes.reasons.join('; ') : null;

  if (deliverAsAuto) {
    const autoCount24h = allExps.filter((e) => e.delivery === 'l2_auto' && e.status === 'auto_applied' && nowMs - (e.atMs || 0) <= DAY_MS).length;
    const humanCd = checkRsiHumanCooldown(root, nowMs, cfg.humanCooldownMinutes);
    const quiet = !force && isQuietHoursCst(nowMs, cfg);

    if (autoCount24h >= cfg.maxAutoPer24h) {
      deliverAsAuto = false;
      downgradeReason = `l2_auto_24h_cap_reached (${autoCount24h}/${cfg.maxAutoPer24h})`;
    } else if (humanCd.active) {
      deliverAsAuto = false;
      downgradeReason = humanCd.reason;
    } else if (quiet) {
      deliverAsAuto = false;
      downgradeReason = 'quiet_hours_cst_downgraded_to_pr';
    }
  } else if (dryRun && sandboxRes.effectiveTier === RSI_TIERS.L2_AUTO_ALLOWED) {
    downgradeReason = 'dry_run_mode';
  }

  if (deliverAsAuto) {
    const applyOut = applyL2Auto({
      root,
      expId,
      candidate,
      plan,
      sandboxRes,
      snapshot: snap,
      store,
      nowMs,
    });
    if (applyOut.applied) {
      updateQueueItem(root, candidate.id, { status: 'monitoring', lastExperimentId: expId }, nowMs);
      appendExperiment(root, {
        experimentId: expId,
        candidateId: candidate.id,
        signalId: candidate.signalId,
        subsystem: candidate.subsystem,
        delivery: 'l2_auto',
        status: 'auto_applied',
        patchSha256: sandboxRes.patchSha256,
        files: sandboxRes.fileChanges.map((fc) => fc.relPath),
        beforeValue: applyOut.beforeValue,
        metricSpec: applyOut.metricSpec,
        atMs: nowMs,
        at: new Date(nowMs).toISOString(),
        atCST: cstTimestamp(nowMs),
        day: todayKey,
        summary: `L2-Auto 灰度生效（patch ${sandboxRes.patchSha256}），进入 T+1h/24h 自动验真监控`,
      });
      return {
        ok: true,
        status: 'auto_applied',
        delivery: 'l2_auto',
        experimentId: expId,
        patchSha256: sandboxRes.patchSha256,
        files: sandboxRes.fileChanges.map((fc) => fc.relPath),
        rolloutActions,
      };
    }
    downgradeReason = applyOut.reason;
  }

  const prOut = emitL2PrPackage({
    root,
    expId,
    candidate,
    plan,
    evidence,
    sandboxRes,
    downgradeReason,
    store,
    nowMs,
  });

  updateQueueItem(root, candidate.id, { status: 'pr_ready', lastExperimentId: expId, packageDir: prOut.packageDir }, nowMs);
  appendExperiment(root, {
    experimentId: expId,
    candidateId: candidate.id,
    signalId: candidate.signalId,
    subsystem: candidate.subsystem,
    delivery: 'l2_pr',
    status: 'pr_ready',
    patchSha256: sandboxRes.patchSha256,
    files: sandboxRes.fileChanges.map((fc) => fc.relPath),
    packageDir: prOut.packageDir,
    downgradeReason,
    atMs: nowMs,
    at: new Date(nowMs).toISOString(),
    atCST: cstTimestamp(nowMs),
    day: todayKey,
    summary: `L2-PR 沙盒全绿包已生成：${prOut.packageDir}`,
  });

  return {
    ok: true,
    status: 'pr_ready',
    delivery: 'l2_pr',
    experimentId: expId,
    packageDir: prOut.packageDir,
    patchSha256: sandboxRes.patchSha256,
    downgradeReason,
    rolloutActions,
  };
}
