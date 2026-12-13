import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  slimSessionsDirectory,
  hydrateSessionFrames,
  readLastFrameTimestampMs,
} from '../tools/slim-session-tools.mjs';
import { runIndexHygienePass } from '../governance/index-hygiene.mjs';
import { resolveGovernanceConfig } from '../governance/config.mjs';
import { runAtlasGovernance } from '../governance/governor.mjs';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-gov-p2-'));
}

test('P2-1: cold session judged by lastFrameTsMs even when file mtime was refreshed recently (>=30min)', () => {
  const dir = makeTmp();
  const sessionsDir = path.join(dir, 'sessions');
  const vaultDir = path.join(dir, 'vault');
  const backupDir = path.join(dir, 'backups');
  const statePath = path.join(vaultDir, 'slim-state.json');
  const fp = path.join(sessionsDir, 's_rewritten_old/frames.jsonl');

  const oldReasoning = '十天前的深度思考：' + '排查历史细节。'.repeat(240);
  const frames = [
    { seq: 0, t: '2026-12-01T00:00:00Z', type: 'session' },
    { seq: 1, t: '2026-12-01T00:05:00Z', type: 'assistant', text: '旧会话正文', reasoning: oldReasoning },
  ];
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, frames.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8');

  const nowMs = Date.parse('2026-12-11T04:00:00Z');
  const twoHoursAgo = new Date(nowMs - 2 * 3600_000);
  fs.utimesSync(fp, twoHoursAgo, twoHoursAgo);

  const lastTs = readLastFrameTimestampMs(fp);
  assert.equal(lastTs, Date.parse('2026-12-01T00:05:00Z'));

  // Seed legacy v2 clean cache entry with reasoningCovered=false to verify auto-invalidation
  fs.mkdirSync(vaultDir, { recursive: true });
  const st = fs.statSync(fp);
  fs.writeFileSync(statePath, JSON.stringify({
    version: 2,
    clean: {
      s_rewritten_old: {
        mtimeMs: st.mtimeMs,
        size: st.size,
        minFoldChars: 4096,
        foldReasoning: true,
        minReasoningChars: 1024,
        reasoningCovered: false,
      },
    },
  }), 'utf8');

  const res = slimSessionsDirectory({
    sessionsDir,
    vaultDir,
    backupDir,
    statePath,
    apply: true,
    minIdleMs: 30 * 60_000,
    foldReasoning: true,
    minReasoningChars: 1024,
    reasoningMinIdleMs: 24 * 3600_000,
    nowMs,
  });

  assert.equal(res.skippedCleanCache, 0);
  assert.equal(res.totalFoldedReasoningFrames, 1);
  assert.ok(res.totalSavedBytes > 1000);

  const h = hydrateSessionFrames({ framesPath: fp, vaultDir, verifySha: true, includeFrames: true });
  assert.equal(h.ok, true);
  assert.deepEqual(h.frames, frames);

  const res2 = slimSessionsDirectory({
    sessionsDir,
    vaultDir,
    backupDir,
    statePath,
    apply: true,
    minIdleMs: 30 * 60_000,
    foldReasoning: true,
    minReasoningChars: 1024,
    reasoningMinIdleMs: 24 * 3600_000,
    nowMs: nowMs + 60_000,
  });
  assert.equal(res2.skippedCleanCache, 1);
});

test('P2-2: index-hygiene WAL checkpoint (with live open connection) & allowlisted retired artifact reclamation', () => {
  const root = makeTmp();
  const dbPath = path.join(root, 'argent-host/data/meta.sqlite');
  const walPath = `${dbPath}-wal`;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  // Keep db connection open (simulating live daemon holding WAL open so Node v24 close() doesn't auto-checkpoint & delete -wal)
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE t(id INTEGER PRIMARY KEY, pad TEXT);');
    const ins = db.prepare('INSERT INTO t(pad) VALUES (?)');
    db.exec('BEGIN');
    for (let i = 0; i < 60; i += 1) ins.run('A'.repeat(4000));
    db.exec('COMMIT');

    const walBefore = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.ok(walBefore > 100_000, `expected wal > 100KB while connection open, got ${walBefore}`);

    // Create allowlisted retired pre-phase3 semantic JSON backup + active binary vector file
    const mergedDir = path.join(root, 'repo/memory/merged');
    const bakDir = path.join(mergedDir, 'backups');
    fs.mkdirSync(bakDir, { recursive: true });
    fs.writeFileSync(path.join(mergedDir, 'semantic_recall.f32'), Buffer.alloc(64));
    const retiredPath = path.join(bakDir, 'semantic_recall.json.pre-phase3-20261207T234829');
    fs.writeFileSync(retiredPath, 'x'.repeat(20_000), 'utf8');
    const oldTime = new Date(Date.now() - 96 * 3600_000);
    fs.utimesSync(retiredPath, oldTime, oldTime);

    const cfg = resolveGovernanceConfig({
      root,
      walCheckpointThresholdBytes: 50_000,
      retiredMinAgeHours: 72,
    });

    // Dry run leaves WAL and retired file untouched
    const dry = runIndexHygienePass(cfg, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.summary.retiredCandidates, 1);
    assert.equal(dry.summary.retiredCleanedCount, 0);
    assert.equal(fs.existsSync(retiredPath), true);
    assert.ok((fs.existsSync(walPath) ? fs.statSync(walPath).size : 0) > 100_000);

    // Apply checkpoints WAL (TRUNCATE -> 0 bytes) and reclaims retired artifact with SHA-256 audit log
    const applied = runIndexHygienePass(cfg, { dryRun: false });
    assert.equal(applied.ok, true);
    assert.equal(applied.summary.checkpointsAttempted, 1);
    assert.equal(applied.summary.checkpointsSucceeded, 1);
    assert.equal(applied.summary.retiredCleanedCount, 1);
    assert.equal(fs.existsSync(retiredPath), false);
    const walAfter = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.equal(walAfter, 0, `expected wal truncated to 0, got ${walAfter}`);
    assert.equal(fs.existsSync(cfg.retiredAuditLogPath), true);
  } finally {
    try { db.close(); } catch {}
  }
});

test('P2-3: governor runs both frames and indexes passes together cleanly', () => {
  const root = makeTmp();
  fs.mkdirSync(path.join(root, 'argent-host/data/sessions'), { recursive: true });
  const res = runAtlasGovernance({ root, apply: true, pass: 'frames,indexes' });
  assert.equal(res.ok, true);
  assert.equal(res.passes.frames.status, 'healthy');
  assert.equal(res.passes.indexes.status, 'healthy');
});
