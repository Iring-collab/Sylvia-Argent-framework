import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function purgeSessionFromMetaIndex(metaPath, sessionId) {
  if (!metaPath || !sessionId) return { ok: false, reason: 'no-meta-path-or-session' };
  if (!fs.existsSync(metaPath)) return { ok: false, reason: 'meta-db-missing' };
  let db = null;
  try {
    db = new DatabaseSync(metaPath);
    try { db.exec('PRAGMA busy_timeout = 3000'); } catch {}
    db.exec('BEGIN IMMEDIATE');
    try {
      let fts = 0;
      const hasFts = db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name='frame_fts'").get();
      if (hasFts) {
        const rows = db.prepare('SELECT rowid FROM frame_fts WHERE session_id = ?').all(sessionId);
        for (const r of rows) {
          fts += db.prepare('DELETE FROM frame_fts WHERE rowid = ?').run(r.rowid).changes;
        }
      }
      const hasIdx = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='frame_index'").get();
      const idx = hasIdx ? db.prepare('DELETE FROM frame_index WHERE session_id = ?').run(sessionId).changes : 0;
      const hasSes = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get();
      const ses = hasSes ? db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId).changes : 0;
      db.exec('COMMIT');
      return { ok: true, fts, idx, ses };
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  } catch (e) {
    return { ok: false, reason: String((e && (e.code || e.message)) || e).slice(0, 200) };
  } finally {
    if (db) { try { db.close(); } catch {} }
  }
}
