/**
 * MORPH Affect V4 — PID/TTL Lease Lock, Crash-Idempotent Archive Store & Shadow Telemetry (P1-104 Phase 1).
 *
 * Target location: repo/argent/morph/core/affect-v4-store.mjs
 * Contracts:
 *  - Lease lock (`morph-affect.lock` + `owner.json` { pid, token, acquiredAt, ttlMs: 5000 }):
 *    reclaims expired locks held by dead PIDs (or legacy locks exceeding staleFallbackMs),
 *    and only releases if `owner.token` still matches this holder.
 *  - Archive (`argent-data/morph-affect-archive.jsonl`, mode 0600):
 *    append-only under lock + crash-idempotent folding on read (`foldArchiveRecords`)
 *    + atomic compaction (`pruneArchive`, protecting `open_needs_both` up to 90d).
 *  - Shadow log (`argent-data/logs/morph-affect-v4-shadow.jsonl`):
 *    STRICTLY non-sensitive telemetry only — ZERO private feelings, quotes, or guidance text.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { foldArchiveRecords, pruneArchive } from './affect-math-v4.mjs';

export const DEFAULT_LOCK_TTL_MS = 5_000;
export const LEGACY_LOCK_STALE_MS = 5 * 60_000;
const OWNER_FILE = 'owner.json';
const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(SLEEP_SAB, 0, 0, Math.min(150, Math.trunc(ms)));
  } catch {
    /* ignore if Atomics.wait unavailable */
  }
}

export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    // EPERM means process exists but owned by another user
    return error?.code === 'EPERM';
  }
}

function readOwnerFile(lockDir) {
  try {
    const raw = fs.readFileSync(path.join(lockDir, OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function tryEvictStaleLock(lockDir, now, { ttlMs, legacyStaleMs, isPidAliveFn }) {
  const owner = readOwnerFile(lockDir);
  if (owner) {
    const acquiredAt = Number(owner.acquiredAt);
    const effectiveTtl = Number.isFinite(Number(owner.ttlMs)) && Number(owner.ttlMs) > 0
      ? Number(owner.ttlMs)
      : ttlMs;
    const age = Number.isFinite(acquiredAt) ? now - acquiredAt : Infinity;
    const dead = !isPidAliveFn(owner.pid);
    // Reclaim if TTL expired AND (holder PID is dead OR exceeded 3x TTL hard ceiling)
    if (age >= effectiveTtl && (dead || age >= effectiveTtl * 3)) {
      try {
        for (const entry of fs.readdirSync(lockDir)) {
          if (entry === OWNER_FILE || entry.startsWith('.owner.')) {
            try { fs.unlinkSync(path.join(lockDir, entry)); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      try {
        fs.rmdirSync(lockDir);
        return true;
      } catch (err) {
        return err?.code === 'ENOENT';
      }
    }
    return false;
  }

  // Legacy lock without owner.json (or crashed before renameSync left .owner.*.tmp)
  try {
    const stat = fs.statSync(lockDir);
    const age = now - stat.mtimeMs;
    if (age >= legacyStaleMs) {
      try {
        for (const entry of fs.readdirSync(lockDir)) {
          if (entry.startsWith('.owner.')) {
            try { fs.unlinkSync(path.join(lockDir, entry)); } catch { /* ignore */ }
          }
        }
      } catch { /* ignore */ }
      try {
        fs.rmdirSync(lockDir);
        return true;
      } catch (err) {
        return err?.code === 'ENOENT';
      }
    }
  } catch (err) {
    return err?.code === 'ENOENT';
  }
  return false;
}

/**
 * Acquire the shared MORPH affect directory lock with PID/TTL lease & safe owner verification.
 * Never throws on lock contention; returns `{ skipped: true, reason: 'locked' }`.
 */
export function withAffectLeaseLock(
  lockDir,
  action,
  {
    ttlMs = DEFAULT_LOCK_TTL_MS,
    legacyStaleMs = LEGACY_LOCK_STALE_MS,
    retries = 4,
    retrySleepMs = 25,
    maxWaitMs = 150,
    nowFn = Date.now,
    isPidAliveFn = isPidAlive,
  } = {},
) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const token = crypto.randomBytes(8).toString('hex');
  const startWall = nowFn();
  let acquired = false;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const now = nowFn();
    try {
      fs.mkdirSync(lockDir);
      const ownerPayload = JSON.stringify({
        pid: process.pid,
        token,
        acquiredAt: now,
        ttlMs,
      });
      const tmpOwner = path.join(lockDir, `.owner.${process.pid}.${token}.tmp`);
      try {
        fs.writeFileSync(tmpOwner, ownerPayload, { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpOwner, path.join(lockDir, OWNER_FILE));
      } catch (writeErr) {
        try { fs.unlinkSync(tmpOwner); } catch { /* ignore */ }
        try { fs.rmdirSync(lockDir); } catch { /* ignore */ }
        throw writeErr;
      }
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const evicted = tryEvictStaleLock(lockDir, now, { ttlMs, legacyStaleMs, isPidAliveFn });
      if (evicted) continue;
      if (attempt < retries && (nowFn() - startWall) < maxWaitMs) {
        syncSleepMs(retrySleepMs);
      } else {
        break;
      }
    }
  }

  if (!acquired) {
    return { skipped: true, reason: 'locked' };
  }

  try {
    return action();
  } finally {
    // Strictly release ONLY if our exact lease token is still the owner (prevent tearing down a newer holder)
    const current = readOwnerFile(lockDir);
    if (current && current.token === token) {
      try { fs.unlinkSync(path.join(lockDir, OWNER_FILE)); } catch { /* best effort */ }
      try { fs.rmdirSync(lockDir); } catch { /* best effort */ }
    }
  }
}

/**
 * Append archived (dormant/resolved) thread snapshots atomically as NDJSON lines (mode 0600).
 * Caller MUST hold `withAffectLeaseLock`.
 */
export function appendArchiveThreads(archiveFile, threads) {
  if (!archiveFile || !Array.isArray(threads) || threads.length === 0) return 0;
  fs.mkdirSync(path.dirname(archiveFile), { recursive: true });
  const lines = [];
  for (const t of threads) {
    if (!t || typeof t !== 'object' || !t.threadId) continue;
    lines.push(JSON.stringify(t));
  }
  if (lines.length === 0) return 0;

  const fd = fs.openSync(archiveFile, 'a', 0o600);
  try {
    fs.writeFileSync(fd, `${lines.join('\n')}\n`, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  try { fs.chmodSync(archiveFile, 0o600); } catch { /* windows/fs best effort */ }
  return lines.length;
}

/**
 * Lock-free crash-idempotent archive reader.
 * Parses valid NDJSON lines, folds by `threadId` keeping latest `updatedAt`, and excludes active IDs.
 */
export function readFoldedArchive(archiveFile, activeThreadIds = []) {
  if (!archiveFile) return [];
  let raw;
  try {
    raw = fs.readFileSync(archiveFile, 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') records.push(parsed);
    } catch {
      /* ignore truncated/malformed trailing line */
    }
  }
  return foldArchiveRecords(records, activeThreadIds);
}

/**
 * Compact & prune archive file atomically (mode 0600), protecting `open_needs_both` up to 90d.
 * Caller MUST hold `withAffectLeaseLock`.
 */
export function compactArchiveFile(
  archiveFile,
  activeThreadIds = [],
  now = Date.now(),
  { maxItems = 60, ttlDays = 30, openMatterTtlDays = 90 } = {},
) {
  if (!archiveFile) return { kept: 0 };
  const folded = readFoldedArchive(archiveFile, activeThreadIds);
  const pruned = pruneArchive(folded, now, { maxItems, ttlDays, openMatterTtlDays });
  fs.mkdirSync(path.dirname(archiveFile), { recursive: true });

  const tmp = `${archiveFile}.${process.pid}.${Date.now()}.tmp`;
  const payload = pruned.length > 0 ? `${pruned.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  fs.renameSync(tmp, archiveFile);
  try { fs.chmodSync(archiveFile, 0o600); } catch { /* best effort */ }
  return { kept: pruned.length };
}

/**
 * Append a strictly non-sensitive Shadow Mode observation line.
 * NEVER records private feelings, interpretations, quotes, or guidance text.
 */
export function appendShadowLog(shadowLogFile, metrics = {}, { maxLines = 600, keepLines = 300 } = {}) {
  if (!shadowLogFile) return false;
  const safeRecord = {
    at: metrics.at || new Date().toISOString(),
    mode: 'v4_shadow',
    level: Number.isInteger(metrics.level) ? metrics.level : 0,
    nextDeadzoneLevel: Number.isInteger(metrics.nextDeadzoneLevel) ? metrics.nextDeadzoneLevel : 0,
    deviation: Number.isFinite(Number(metrics.deviation)) ? Number(Number(metrics.deviation).toFixed(4)) : 0,
    exceededDims: Array.isArray(metrics.exceededDims)
      ? metrics.exceededDims.slice(0, 5).map((d) => `${d.dim}:${d.direction}`)
      : [],
    silenceHours: Number.isFinite(Number(metrics.silenceHours)) ? Number(Number(metrics.silenceHours).toFixed(2)) : 0,
    activeThreads: Number.isFinite(Number(metrics.activeThreads)) ? Number(metrics.activeThreads) : 0,
    archivedThreads: Number.isFinite(Number(metrics.archivedThreads)) ? Number(metrics.archivedThreads) : 0,
    reawakenedCandidate: Boolean(metrics.reawakenedCandidate),
    projectionChars: Number.isFinite(Number(metrics.projectionChars)) ? Number(metrics.projectionChars) : 0,
    appliedInbox: Number.isFinite(Number(metrics.appliedInbox)) ? Number(metrics.appliedInbox) : 0,
    blockedNonPrivate: Number.isFinite(Number(metrics.blockedNonPrivate)) ? Number(metrics.blockedNonPrivate) : 0,
    legacyTone: typeof metrics.legacyTone === 'string' ? metrics.legacyTone.slice(0, 32) : null,
  };
  try {
    fs.mkdirSync(path.dirname(shadowLogFile), { recursive: true });
    fs.appendFileSync(shadowLogFile, `${JSON.stringify(safeRecord)}\n`, 'utf8');
    // Best-effort bounded log
    try {
      const lines = fs.readFileSync(shadowLogFile, 'utf8').split(/\r?\n/).filter((l) => l.trim());
      if (lines.length > maxLines) {
        const tmp = `${shadowLogFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, `${lines.slice(-keepLines).join('\n')}\n`, 'utf8');
        fs.renameSync(tmp, shadowLogFile);
      }
    } catch { /* best effort */ }
    return true;
  } catch {
    return false;
  }
}
