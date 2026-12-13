// repo/argent/atlas/core/tool-vault.mjs
// ATLAS 纯 Node.js 工具原文压缩分卷库（SQLite WAL 索引 + 跨进程写锁 + 独立可自解释 gzip 分卷）
// P1-93 (2026-12-11):
//   1. 索引从单体 manifest.json 升格为 vault-index.db（WAL），彻底消灭全量重写与并发覆盖；
//   2. 严格不可变防碰撞：同 sessionId#callId 若出现不同 sha256 内容，自动附加内容哈希短后缀，绝不覆盖已有原文索引；
//   3. 冷启动并发安全：先设 busy_timeout 再建表/切 WAL，冷库初始化串行受目录锁保护。
//
// 存储布局（vaultDir，例如 argent-data/atlas-tool-vault/）：
//   - vault-index.db                 SQLite WAL 索引（O(1) 字节偏移、分片封口状态、跨进程安全）
//   - manifest.json                  极简 v2 元数据头（<500B，仅记版本/策略/DB 路径，兼容旧检查）
//   - shards/<YYYYMM>p<N>.jsonl.gz   按月+体积滚动的独立 concatenated gzip 分卷（无索引也可全卷自恢复）
//
// 门牌格式：atlas:tool:<shardId>:<sessionId>#call=<callId>

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const DEFAULT_MAX_SHARD_BYTES = 32 * 1024 * 1024; // 32 MiB compressed per shard
const PTR_RE = /^atlas:tool:(\d{6}p[1-9]\d*):([A-Za-z0-9._~:-]{1,128})#call=([A-Za-z0-9._~:-]{1,128})$/;
const LOCK_STALE_MS = 60_000;
const LOCK_WAIT_MS = 15_000;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str ?? ''), 'utf8').digest('hex');
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function sleepSync(ms) {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

function withDirLock(lockDir, fn) {
  const deadline = Date.now() + LOCK_WAIT_MS;
  let acquired = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {}
      sleepSync(20);
    }
  }
  if (!acquired) {
    throw new Error(`ATLAS tool-vault write lock timeout: ${lockDir}`);
  }
  try {
    return fn();
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
}

export function parseAtlasToolPtr(ptr) {
  const m = PTR_RE.exec(String(ptr || '').trim());
  if (!m) return null;
  return { raw: m[0], shardId: m[1], sessionId: m[2], callId: m[3] };
}

export function formatAtlasToolPtr(shardId, sessionId, callId) {
  const raw = `atlas:tool:${shardId}:${sessionId}#call=${callId}`;
  if (!parseAtlasToolPtr(raw)) {
    throw new Error(`Invalid ATLAS tool pointer components: ${raw}`);
  }
  return raw;
}

function deriveCollisionCallId(baseCallId, contentSha) {
  const suffix = `_${contentSha.slice(0, 12)}`;
  const maxBase = Math.max(1, 128 - suffix.length);
  return `${String(baseCallId).slice(0, maxBase)}${suffix}`;
}

function readGzipMemberAt(shardFile, offset, length) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0) {
    return null;
  }
  const fd = fs.openSync(shardFile, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    if (bytesRead !== length) return null;
    const line = zlib.gunzipSync(buf).toString('utf8').trim();
    if (!line) return null;
    return JSON.parse(line);
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS shards (
    shard_id TEXT PRIMARY KEY,
    file TEXT NOT NULL,
    records INTEGER NOT NULL DEFAULT 0,
    compressed_bytes INTEGER NOT NULL DEFAULT 0,
    sealed INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS records (
    key TEXT PRIMARY KEY,
    ptr TEXT NOT NULL UNIQUE,
    shard_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    kind TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    offset INTEGER NOT NULL,
    compressed_length INTEGER NOT NULL,
    recorded_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_records_session ON records(session_id);
  CREATE INDEX IF NOT EXISTS idx_records_shard ON records(shard_id);
`;

function writeV2ManifestHeader(manifestPath, activeShard = null) {
  atomicWriteJson(manifestPath, {
    version: 2,
    storage: 'sqlite_wal',
    dbFile: 'vault-index.db',
    policy: 'lossless_no_autoprune',
    activeShard,
    shards: {},
    index: {},
    updatedAt: new Date().toISOString(),
  });
}

export function createAtlasToolVault(vaultDir, opts = {}) {
  const rootDir = path.resolve(vaultDir);
  const shardsDir = path.join(rootDir, 'shards');
  const manifestPath = path.join(rootDir, 'manifest.json');
  const dbPath = path.join(rootDir, 'vault-index.db');
  const lockDir = path.join(rootDir, '.vault.lock');
  const maxShardBytes = Number(opts.maxShardBytes) || DEFAULT_MAX_SHARD_BYTES;

  fs.mkdirSync(shardsDir, { recursive: true });

  let db = null;
  let dbInode = null;

  function ensureSchemaInitialized(conn, lockHeld) {
    // Always configure per-connection pragmas FIRST before any lock-taking query/DDL
    conn.exec('PRAGMA busy_timeout = 10000; PRAGMA synchronous = NORMAL;');
    const hasRecords = conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get();
    if (hasRecords) return;

    const doInit = () => {
      const again = conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='records'").get();
      if (again) return;
      conn.exec(SCHEMA_SQL);
    };
    if (lockHeld) doInit();
    else withDirLock(lockDir, doInit);
  }

  function ensureDb({ allowCreate = true, lockHeld = false } = {}) {
    if (!allowCreate && !fs.existsSync(dbPath)) {
      if (db) {
        try { db.close(); } catch {}
        db = null;
        dbInode = null;
      }
      return null;
    }
    if (db) {
      try {
        const st = fs.statSync(dbPath);
        if (st.ino === dbInode) return db;
      } catch {}
      try { db.close(); } catch {}
      db = null;
      dbInode = null;
    }
    const conn = new DatabaseSync(dbPath);
    try {
      ensureSchemaInitialized(conn, lockHeld);
    } catch (err) {
      try { conn.close(); } catch {}
      throw err;
    }
    db = conn;
    try { dbInode = fs.statSync(dbPath).ino; } catch { dbInode = null; }
    return db;
  }

  function migrateV1ManifestIfNeeded() {
    if (!fs.existsSync(manifestPath)) {
      withDirLock(lockDir, () => {
        if (fs.existsSync(manifestPath)) {
          ensureDb({ allowCreate: true, lockHeld: true });
          return;
        }
        const conn = ensureDb({ allowCreate: true, lockHeld: true });
        const active = conn.prepare('SELECT value FROM meta WHERE key = ?').get('active_shard')?.value ?? null;
        writeV2ManifestHeader(manifestPath, active);
      });
      return;
    }
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      return;
    }
    if (!raw || raw.version === 2) {
      ensureDb({ allowCreate: true, lockHeld: false });
      return;
    }
    const indexEntries = raw.index && typeof raw.index === 'object' ? Object.entries(raw.index) : [];
    const shardEntries = raw.shards && typeof raw.shards === 'object' ? Object.entries(raw.shards) : [];
    withDirLock(lockDir, () => {
      let latest;
      try { latest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { latest = null; }
      if (latest && latest.version === 2) return;

      const conn = ensureDb({ allowCreate: true, lockHeld: true });
      const insShard = conn.prepare(`
        INSERT OR REPLACE INTO shards (shard_id, file, records, compressed_bytes, sealed, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      const insRec = conn.prepare(`
        INSERT OR IGNORE INTO records
          (key, ptr, shard_id, session_id, call_id, tool_name, kind, bytes, sha256, offset, compressed_length, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const setMeta = conn.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)');

      const nowIso = new Date().toISOString();
      conn.exec('BEGIN IMMEDIATE');
      try {
        for (const [sid, s] of shardEntries) {
          const fp = path.join(shardsDir, `${sid}.jsonl.gz`);
          const actualBytes = fs.existsSync(fp) ? fs.statSync(fp).size : Number(s?.compressedBytes || 0);
          const isSealed = raw.activeShard && sid !== raw.activeShard ? 1 : (actualBytes >= maxShardBytes ? 1 : 0);
          insShard.run(
            sid,
            String(s?.file || `shards/${sid}.jsonl.gz`),
            Number(s?.records || 0),
            actualBytes,
            isSealed,
            String(s?.updatedAt || nowIso),
          );
        }
        for (const [key, r] of indexEntries) {
          if (!r || !r.ptr) continue;
          const parsed = parseAtlasToolPtr(r.ptr);
          const sessionId = parsed?.sessionId || String(key).split('#')[0] || 'unknown';
          const callId = parsed?.callId || String(key).split('#').slice(1).join('#') || 'unknown';
          insRec.run(
            key,
            String(r.ptr),
            String(r.shardId || parsed?.shardId || ''),
            sessionId,
            callId,
            String(r.toolName || 'tool'),
            String(r.kind || 'tool_result'),
            Number(r.bytes || 0),
            String(r.sha256 || ''),
            Number.isInteger(r.offset) ? r.offset : -1,
            Number.isInteger(r.compressedLength) ? r.compressedLength : -1,
            String(r.recordedAt || nowIso),
          );
        }
        setMeta.run('policy', String(raw.policy || 'lossless_no_autoprune'));
        if (raw.activeShard) setMeta.run('active_shard', String(raw.activeShard));
        setMeta.run('migrated_from_v1_at', nowIso);
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch {}
        throw err;
      }

      const v1Backup = path.join(rootDir, 'manifest.v1.migrated.json');
      if (!fs.existsSync(v1Backup)) {
        try { fs.copyFileSync(manifestPath, v1Backup); } catch {}
      }
      writeV2ManifestHeader(manifestPath, raw.activeShard || null);
    });
  }

  migrateV1ManifestIfNeeded();

  function pickNextShardId(conn, now = new Date()) {
    const ym = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const cur = conn.prepare('SELECT value FROM meta WHERE key = ?').get('active_shard')?.value ?? null;
    if (cur && cur.startsWith(`${ym}p`)) {
      const fp = path.join(shardsDir, `${cur}.jsonl.gz`);
      const size = fs.existsSync(fp) ? fs.statSync(fp).size : 0;
      if (size < maxShardBytes) return { shardId: cur, rolledFrom: null };
      let part = 1;
      while (
        conn.prepare('SELECT 1 FROM shards WHERE shard_id = ?').get(`${ym}p${part}`) ||
        fs.existsSync(path.join(shardsDir, `${ym}p${part}.jsonl.gz`))
      ) {
        part += 1;
      }
      return { shardId: `${ym}p${part}`, rolledFrom: cur };
    }
    let part = 1;
    while (
      conn.prepare('SELECT 1 FROM shards WHERE shard_id = ?').get(`${ym}p${part}`) ||
      fs.existsSync(path.join(shardsDir, `${ym}p${part}.jsonl.gz`))
    ) {
      part += 1;
    }
    return { shardId: `${ym}p${part}`, rolledFrom: cur };
  }

  function resolveKeySlot(conn, sessionId, callId, contentSha) {
    const baseKey = `${sessionId}#${callId}`;
    const existing = conn.prepare('SELECT ptr, shard_id, sha256, offset, compressed_length FROM records WHERE key = ?').get(baseKey);
    if (!existing) {
      return { deduped: false, effectiveKey: baseKey, effectiveCallId: callId };
    }
    if (existing.sha256 === contentSha) {
      return { deduped: true, existing };
    }
    const disambiguatedCallId = deriveCollisionCallId(callId, contentSha);
    const disambiguatedKey = `${sessionId}#${disambiguatedCallId}`;
    const existing2 = conn.prepare('SELECT ptr, shard_id, sha256, offset, compressed_length FROM records WHERE key = ?').get(disambiguatedKey);
    if (existing2 && existing2.sha256 === contentSha) {
      return { deduped: true, existing: existing2 };
    }
    if (!existing2) {
      return { deduped: false, effectiveKey: disambiguatedKey, effectiveCallId: disambiguatedCallId, collisionAvoided: true };
    }
    const fallbackCallId = `${String(callId).slice(0, 110)}_${contentSha.slice(0, 16)}`;
    return { deduped: false, effectiveKey: `${sessionId}#${fallbackCallId}`, effectiveCallId: fallbackCallId, collisionAvoided: true };
  }

  function put({ sessionId, callId, toolName, kind = 'tool_result', content, recordedAt = new Date().toISOString() }) {
    const rawContent = String(content ?? '');
    const contentSha = sha256(rawContent);

    // Fast read-only dedup check before taking write lock
    try {
      const conn = ensureDb({ allowCreate: true, lockHeld: false });
      const slot = resolveKeySlot(conn, sessionId, callId, contentSha);
      if (slot.deduped) {
        return {
          ptr: slot.existing.ptr,
          shardId: slot.existing.shard_id,
          sha256: contentSha,
          offset: slot.existing.offset >= 0 ? slot.existing.offset : null,
          compressedLength: slot.existing.compressed_length > 0 ? slot.existing.compressed_length : null,
          deduped: true,
        };
      }
    } catch {}

    return withDirLock(lockDir, () => {
      const conn = ensureDb({ allowCreate: true, lockHeld: true });
      const slot = resolveKeySlot(conn, sessionId, callId, contentSha);
      if (slot.deduped) {
        return {
          ptr: slot.existing.ptr,
          shardId: slot.existing.shard_id,
          sha256: contentSha,
          offset: slot.existing.offset >= 0 ? slot.existing.offset : null,
          compressedLength: slot.existing.compressed_length > 0 ? slot.existing.compressed_length : null,
          deduped: true,
        };
      }

      const { effectiveKey, effectiveCallId } = slot;
      const { shardId, rolledFrom } = pickNextShardId(conn);
      const shardFile = path.join(shardsDir, `${shardId}.jsonl.gz`);
      const ptr = formatAtlasToolPtr(shardId, sessionId, effectiveCallId);

      const record = {
        ptr,
        sessionId,
        callId: effectiveCallId,
        originalCallId: effectiveCallId === callId ? undefined : callId,
        toolName: String(toolName || 'tool'),
        kind,
        recordedAt,
        bytes: Buffer.byteLength(rawContent, 'utf8'),
        sha256: contentSha,
        content: rawContent,
      };

      const offset = fs.existsSync(shardFile) ? fs.statSync(shardFile).size : 0;
      const gzChunk = zlib.gzipSync(Buffer.from(JSON.stringify(record) + '\n', 'utf8'));
      fs.appendFileSync(shardFile, gzChunk);
      const newShardBytes = offset + gzChunk.length;

      conn.exec('BEGIN IMMEDIATE');
      try {
        if (rolledFrom && rolledFrom !== shardId) {
          conn.prepare('UPDATE shards SET sealed = 1, updated_at = ? WHERE shard_id = ?').run(recordedAt, rolledFrom);
        }
        const curShard = conn.prepare('SELECT records FROM shards WHERE shard_id = ?').get(shardId);
        const recCount = (curShard?.records || 0) + 1;
        conn.prepare(`
          INSERT INTO shards (shard_id, file, records, compressed_bytes, sealed, updated_at)
          VALUES (?, ?, ?, ?, 0, ?)
          ON CONFLICT(shard_id) DO UPDATE SET
            records = excluded.records,
            compressed_bytes = excluded.compressed_bytes,
            updated_at = excluded.updated_at
        `).run(shardId, `shards/${shardId}.jsonl.gz`, recCount, newShardBytes, recordedAt);

        conn.prepare(`
          INSERT OR IGNORE INTO records
            (key, ptr, shard_id, session_id, call_id, tool_name, kind, bytes, sha256, offset, compressed_length, recorded_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          effectiveKey,
          ptr,
          shardId,
          String(sessionId),
          String(effectiveCallId),
          record.toolName,
          String(kind),
          record.bytes,
          contentSha,
          offset,
          gzChunk.length,
          recordedAt,
        );
        conn.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('active_shard', shardId);
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch {}
        throw err;
      }

      if (rolledFrom && rolledFrom !== shardId) {
        try { writeV2ManifestHeader(manifestPath, shardId); } catch {}
      }

      return {
        ptr,
        shardId,
        sha256: contentSha,
        offset,
        compressedLength: gzChunk.length,
        deduped: false,
        collisionAvoided: Boolean(slot.collisionAvoided),
      };
    });
  }

  function get(ptr) {
    const parsed = parseAtlasToolPtr(ptr);
    if (!parsed) return { ok: false, code: 'INVALID_PTR', ptr };
    const shardFile = path.join(shardsDir, `${parsed.shardId}.jsonl.gz`);
    if (!fs.existsSync(shardFile)) {
      return { ok: false, code: 'SHARD_NOT_FOUND', ptr };
    }

    let matched = null;
    try {
      const conn = ensureDb({ allowCreate: false, lockHeld: false });
      if (conn) {
        const idx = conn.prepare(
          'SELECT ptr, offset, compressed_length FROM records WHERE ptr = ? LIMIT 1',
        ).get(parsed.raw);
        if (idx && idx.ptr === parsed.raw && Number.isInteger(idx.offset) && idx.offset >= 0 && Number.isInteger(idx.compressed_length) && idx.compressed_length > 0) {
          const rec = readGzipMemberAt(shardFile, idx.offset, idx.compressed_length);
          if (rec && rec.ptr === parsed.raw) {
            matched = rec;
          }
        }
      }
    } catch { /* fall through to self-contained shard scan */ }

    if (!matched) {
      try {
        const text = zlib.gunzipSync(fs.readFileSync(shardFile)).toString('utf8');
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          const rec = JSON.parse(line);
          if (rec.ptr === parsed.raw) matched = rec;
        }
      } catch {
        return { ok: false, code: 'SHARD_CORRUPT', ptr };
      }
    }

    if (!matched) return { ok: false, code: 'RECORD_NOT_FOUND', ptr };
    const actualSha = sha256(matched.content);
    if (actualSha !== matched.sha256) {
      return { ok: false, code: 'CHECKSUM_MISMATCH', ptr, expected: matched.sha256, actual: actualSha };
    }
    return { ok: true, record: matched };
  }

  function verifyPtr(ptr, expectedSha = null) {
    const res = get(ptr);
    if (!res.ok) return { ok: false, ptr, code: res.code };
    if (expectedSha && res.record.sha256 !== expectedSha) {
      return { ok: false, ptr, code: 'EXPECTED_SHA_MISMATCH', expected: expectedSha, actual: res.record.sha256 };
    }
    return { ok: true, ptr, bytes: res.record.bytes, sha256: res.record.sha256 };
  }

  function sampleVerify(count = 20) {
    const conn = ensureDb({ allowCreate: true, lockHeld: false });
    const latest = conn.prepare('SELECT ptr, sha256 FROM records ORDER BY recorded_at DESC LIMIT 5').all();
    const random = conn.prepare('SELECT ptr, sha256 FROM records ORDER BY RANDOM() LIMIT ?').all(Math.max(1, Number(count) || 20));
    const seen = new Set();
    const picked = [];
    for (const row of [...latest, ...random]) {
      if (seen.has(row.ptr)) continue;
      seen.add(row.ptr);
      picked.push(row);
    }
    let passed = 0;
    const failed = [];
    for (const row of picked) {
      const v = verifyPtr(row.ptr, row.sha256);
      if (v.ok) passed += 1;
      else failed.push(v);
    }
    return {
      ok: failed.length === 0,
      checked: picked.length,
      passed,
      failedCount: failed.length,
      failed: failed.slice(0, 10),
    };
  }

  function listShards() {
    const conn = ensureDb({ allowCreate: true, lockHeld: false });
    return conn.prepare('SELECT shard_id, file, records, compressed_bytes, sealed, updated_at FROM shards ORDER BY shard_id ASC').all();
  }

  function stats() {
    const conn = ensureDb({ allowCreate: true, lockHeld: false });
    const policy = conn.prepare('SELECT value FROM meta WHERE key = ?').get('policy')?.value || 'lossless_no_autoprune';
    const activeShard = conn.prepare('SELECT value FROM meta WHERE key = ?').get('active_shard')?.value || null;
    const shardRow = conn.prepare('SELECT COUNT(*) as c, COALESCE(SUM(compressed_bytes), 0) as b FROM shards').get();
    const recRow = conn.prepare('SELECT COUNT(*) as c, COALESCE(SUM(bytes), 0) as b FROM records').get();
    return {
      vaultDir: rootDir,
      storage: 'sqlite_wal',
      policy,
      shardCount: Number(shardRow?.c || 0),
      compressedBytes: Number(shardRow?.b || 0),
      recordCount: Number(recRow?.c || 0),
      rawBytes: Number(recRow?.b || 0),
      activeShard,
    };
  }

  function close() {
    if (db) {
      try { db.close(); } catch {}
      db = null;
      dbInode = null;
    }
  }

  return { put, get, verifyPtr, sampleVerify, listShards, stats, close, manifestPath, dbPath };
}
