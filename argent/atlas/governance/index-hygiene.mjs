// repo/argent/atlas/governance/index-hygiene.mjs
// ATLAS Memory Governance · Pass 2: SQLite 索引库健康监控、安全 WAL Checkpoint 与历史退役派生副本回收
//
// 安全红线：
//   1. 绝不触碰任何不可变原始记忆、事件原件、原始会话或冷备 tar；
//   2. 只对受管派生 SQLite 索引库执行只读探针；仅当 -wal >= 阈值且 apply=true 时执行安全 wal_checkpoint(TRUNCATE)，
//      遇活跃长事务 busy=1 时优雅跳过，绝不卡死线上服务；
//   3. 历史退役派生副本清理严格限定白名单 + 超保护期 + SHA-256 审计日志留档，绝不误删活库。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function statSafe(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function findRecallIndexDb(dataDir) {
  const dir = path.join(dataDir, 'recall-index');
  if (!fs.existsSync(dir)) return null;
  try {
    const files = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.sqlite') && !f.endsWith('-wal') && !f.endsWith('-shm'))
      .map((f) => ({ name: f, full: path.join(dir, f), size: statSafe(path.join(dir, f))?.size || 0 }))
      .sort((a, b) => b.size - a.size);
    return files[0]?.full || null;
  } catch {
    return null;
  }
}

export function discoverManagedDatabases(cfg) {
  const list = [
    { id: 'host_meta', path: path.join(cfg.svDataDir, 'meta.sqlite'), allowCheckpoint: true },
    { id: 'raw_sessions_fts', path: path.join(cfg.dataDir, 'raw-fts/dsh_sessions_fts.sqlite'), allowCheckpoint: true },
    { id: 'shared_history', path: path.join(cfg.dataDir, 'shared-history/shared_history.sqlite3'), allowCheckpoint: true },
    { id: 'atlas_vault_index', path: path.join(cfg.vaultDir, 'vault-index.db'), allowCheckpoint: true },
    { id: 'dejavu_beliefs', path: path.join(cfg.svDataDir, 'plugins/dejavu/data/dejavu.db'), allowCheckpoint: true },
  ];
  const recallDb = findRecallIndexDb(cfg.dataDir);
  if (recallDb) {
    list.splice(1, 0, { id: 'lantern_recall_index', path: recallDb, allowCheckpoint: true });
  }
  return list;
}

export function inspectSqliteDb(dbPath, { busyTimeoutMs = 5000 } = {}) {
  const mainStat = statSafe(dbPath);
  if (!mainStat || !mainStat.isFile()) {
    return { exists: false, path: dbPath };
  }
  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  const walBytes = statSafe(walPath)?.size || 0;
  const shmBytes = statSafe(shmPath)?.size || 0;

  let pageCount = null;
  let freelistCount = null;
  let pageSize = null;
  let journalMode = null;
  let probeError = null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Number(busyTimeoutMs) || 5000)};`);
    const row = db.prepare(`
      SELECT
        (SELECT page_count FROM pragma_page_count) AS page_count,
        (SELECT freelist_count FROM pragma_freelist_count) AS freelist_count,
        (SELECT page_size FROM pragma_page_size) AS page_size,
        (SELECT journal_mode FROM pragma_journal_mode) AS journal_mode
    `).get();
    pageCount = Number(row?.page_count ?? 0);
    freelistCount = Number(row?.freelist_count ?? 0);
    pageSize = Number(row?.page_size ?? 4096);
    journalMode = String(row?.journal_mode || '');
  } catch (err) {
    probeError = String(err?.message || err);
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }

  const freelistBytes = (pageSize && freelistCount != null) ? freelistCount * pageSize : 0;
  return {
    exists: true,
    path: dbPath,
    bytes: mainStat.size,
    mb: Number((mainStat.size / 1048576).toFixed(2)),
    walBytes,
    walMB: Number((walBytes / 1048576).toFixed(2)),
    shmBytes,
    totalBytes: mainStat.size + walBytes + shmBytes,
    totalMB: Number(((mainStat.size + walBytes + shmBytes) / 1048576).toFixed(2)),
    pageCount,
    freelistCount,
    pageSize,
    freelistMB: Number((freelistBytes / 1048576).toFixed(2)),
    journalMode,
    probeError,
  };
}

export function safeWalCheckpoint(dbPath, { mode = 'TRUNCATE', busyTimeoutMs = 5000 } = {}) {
  const safeMode = ['PASSIVE', 'FULL', 'RESTART', 'TRUNCATE'].includes(mode) ? mode : 'TRUNCATE';
  const beforeWal = statSafe(`${dbPath}-wal`)?.size || 0;
  const beforeMain = statSafe(dbPath)?.size || 0;
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Number(busyTimeoutMs) || 5000)};`);
    const row = db.prepare(`PRAGMA wal_checkpoint(${safeMode});`).get();
    const afterWal = statSafe(`${dbPath}-wal`)?.size || 0;
    const afterMain = statSafe(dbPath)?.size || 0;
    return {
      ok: true,
      mode: safeMode,
      busy: Number(row?.busy ?? 0),
      logFrames: Number(row?.log ?? 0),
      checkpointedFrames: Number(row?.checkpointed ?? 0),
      beforeWalBytes: beforeWal,
      afterWalBytes: afterWal,
      reclaimedWalBytes: Math.max(0, beforeWal - afterWal),
      beforeMainBytes: beforeMain,
      afterMainBytes: afterMain,
    };
  } catch (err) {
    return {
      ok: false,
      mode: safeMode,
      error: String(err?.message || err),
      beforeWalBytes: beforeWal,
      afterWalBytes: statSafe(`${dbPath}-wal`)?.size || 0,
      reclaimedWalBytes: 0,
    };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

/**
 * 严格白名单：仅扫描已确认退役、可重建的派生旧索引 / 旧 JSON 向量备份。
 * 绝不包含任何原始记忆事件、原始会话、冷备归档或活跃索引。
 */
export function discoverRetiredDerivedArtifacts(cfg) {
  const candidates = [];

  // 1. Pre-Phase3 legacy JSON semantic vectors (superseded by binary semantic_recall.f32)
  const mergedBakDir = path.join(cfg.repoDir, 'memory/merged/backups');
  const binaryVec = path.join(cfg.repoDir, 'memory/merged/semantic_recall.f32');
  if (fs.existsSync(mergedBakDir) && fs.existsSync(binaryVec)) {
    for (const name of fs.readdirSync(mergedBakDir)) {
      if (/^semantic_recall\.json\.pre-phase3-\d{8}T\d{6}$/.test(name)) {
        candidates.push({
          reason: 'retired_pre_binary_semantic_json',
          path: path.join(mergedBakDir, name),
        });
      }
    }
  }

  // 2. Legacy repo/.runtime/recall-index/*.sqlite* (superseded by argent-data/recall-index/)
  const oldRuntimeIdx = path.join(cfg.repoDir, '.runtime/recall-index');
  if (fs.existsSync(oldRuntimeIdx) && findRecallIndexDb(cfg.dataDir)) {
    for (const name of fs.readdirSync(oldRuntimeIdx)) {
      if (/\.(sqlite|sqlite-wal|sqlite-shm)$/.test(name)) {
        candidates.push({
          reason: 'retired_repo_runtime_recall_index',
          path: path.join(oldRuntimeIdx, name),
        });
      }
    }
  }

  // 3. One-off test fixture DB from 2026-11-27
  const fixtureDir = path.join(cfg.dataDir, 'logs/late-opaque-fixture');
  if (fs.existsSync(fixtureDir)) {
    for (const name of fs.readdirSync(fixtureDir)) {
      if (/^fixture\.sqlite(-wal|-shm)?$/.test(name)) {
        candidates.push({
          reason: 'retired_20261127_test_fixture_db',
          path: path.join(fixtureDir, name),
        });
      }
    }
  }

  // 4. Legacy pre-lineage recall-index backup from 2026-11-28
  const lineageDir = path.join(cfg.dataDir, 'deploy-backup/lineage-20261128T043821');
  if (fs.existsSync(lineageDir)) {
    for (const name of fs.readdirSync(lineageDir)) {
      if (/^recall-index-before-lineage\.sqlite(-wal|-shm)?$/.test(name)) {
        candidates.push({
          reason: 'retired_20261128_pre_lineage_recall_backup',
          path: path.join(lineageDir, name),
        });
      }
    }
  }

  return candidates;
}

export function runIndexHygienePass(cfg, {
  dryRun = true,
  nowMs = Date.now(),
} = {}) {
  const p = cfg.policies.indexes;
  const t0 = Date.now();
  const managed = discoverManagedDatabases(cfg);
  const dbReports = [];

  let totalDbBytes = 0;
  let totalWalBytesBefore = 0;
  let totalWalBytesAfter = 0;
  let checkpointsAttempted = 0;
  let checkpointsSucceeded = 0;
  let checkpointsBusy = 0;
  let walReclaimedBytes = 0;
  let probeErrors = 0;

  for (const item of managed) {
    const before = inspectSqliteDb(item.path, { busyTimeoutMs: p.busyTimeoutMs });
    if (!before.exists) {
      dbReports.push({ id: item.id, exists: false, path: item.path });
      continue;
    }
    if (before.probeError) probeErrors += 1;
    totalDbBytes += before.bytes;
    totalWalBytesBefore += before.walBytes;

    let checkpoint = null;
    let afterWalBytes = before.walBytes;
    const needsCheckpoint =
      item.allowCheckpoint &&
      before.journalMode === 'wal' &&
      before.walBytes >= p.walCheckpointThresholdBytes;

    if (needsCheckpoint) {
      if (dryRun) {
        checkpoint = { planned: true, mode: 'TRUNCATE', walMB: before.walMB };
      } else {
        checkpointsAttempted += 1;
        checkpoint = safeWalCheckpoint(item.path, { mode: 'TRUNCATE', busyTimeoutMs: p.busyTimeoutMs });
        afterWalBytes = checkpoint.afterWalBytes;
        if (checkpoint.ok) {
          checkpointsSucceeded += 1;
          walReclaimedBytes += checkpoint.reclaimedWalBytes;
          if (checkpoint.busy > 0) checkpointsBusy += 1;
        }
      }
    }

    totalWalBytesAfter += afterWalBytes;
    dbReports.push({
      id: item.id,
      ...before,
      afterWalBytes,
      afterWalMB: Number((afterWalBytes / 1048576).toFixed(2)),
      needsCheckpoint,
      checkpoint,
    });
  }

  // Retired derived artifacts cleanup (strictly allowlisted & audited)
  const retiredCandidates = discoverRetiredDerivedArtifacts(cfg);
  const minAgeMs = Math.max(0, Number(p.retiredMinAgeHours || 72)) * 3600_000;
  const retiredItems = [];
  let retiredReclaimedBytes = 0;
  let retiredCleanedCount = 0;

  for (const cand of retiredCandidates) {
    const st = statSafe(cand.path);
    if (!st || !st.isFile()) continue;
    const ageMs = nowMs - st.mtimeMs;
    if (minAgeMs > 0 && ageMs < minAgeMs) {
      retiredItems.push({ path: cand.path, reason: cand.reason, bytes: st.size, action: 'kept_recent' });
      continue;
    }
    if (dryRun || !p.reclaimRetiredDerived) {
      retiredReclaimedBytes += st.size;
      retiredItems.push({ path: cand.path, reason: cand.reason, bytes: st.size, action: 'would_reclaim' });
      continue;
    }
    const sha256 = sha256File(cand.path);
    fs.rmSync(cand.path, { force: true });
    retiredCleanedCount += 1;
    retiredReclaimedBytes += st.size;
    const auditRecord = {
      at: new Date(nowMs).toISOString(),
      action: 'reclaimed_retired_derived_index',
      reason: cand.reason,
      path: cand.path,
      bytes: st.size,
      sha256,
    };
    try {
      fs.mkdirSync(path.dirname(cfg.retiredAuditLogPath), { recursive: true });
      fs.appendFileSync(cfg.retiredAuditLogPath, JSON.stringify(auditRecord) + '\n', 'utf8');
    } catch {}
    retiredItems.push({ ...auditRecord, action: 'reclaimed' });
  }

  const elapsedMs = Date.now() - t0;
  const ok = probeErrors === 0;

  return {
    pass: 'indexes',
    ok,
    status: ok ? 'healthy' : 'warning',
    dryRun,
    elapsedMs,
    config: {
      walCheckpointThresholdMB: Number((p.walCheckpointThresholdBytes / 1048576).toFixed(2)),
      retiredMinAgeHours: p.retiredMinAgeHours,
      reclaimRetiredDerived: p.reclaimRetiredDerived,
    },
    summary: {
      managedCount: dbReports.filter((d) => d.exists).length,
      probeErrors,
      totalDbMB: Number((totalDbBytes / 1048576).toFixed(2)),
      totalWalBeforeMB: Number((totalWalBytesBefore / 1048576).toFixed(2)),
      totalWalAfterMB: Number((totalWalBytesAfter / 1048576).toFixed(2)),
      checkpointsAttempted,
      checkpointsSucceeded,
      checkpointsBusy,
      walReclaimedMB: Number((walReclaimedBytes / 1048576).toFixed(2)),
      retiredCandidates: retiredCandidates.length,
      retiredCleanedCount,
      retiredReclaimedMB: Number((retiredReclaimedBytes / 1048576).toFixed(2)),
    },
    databases: dbReports,
    retiredArtifacts: retiredItems,
  };
}
