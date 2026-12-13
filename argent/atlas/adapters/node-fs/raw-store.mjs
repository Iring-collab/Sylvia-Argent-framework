/**
 * Clean, single-file append-only session raw evidence store with SHA-256 chain & conflict detection.
 * Replaces legacy multi-file candidate drafts.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,180}$/;
const HEX64_RE = /^[a-f0-9]{64}$/;

export function normalizeRawRecord(input) {
  if (!input || typeof input !== 'object') throw new Error('raw record object required');
  const { sessionId, seq, time, role, origin, text, rawSha256 } = input;
  if (!SAFE_ID_RE.test(String(sessionId || ''))) throw new Error('invalid sessionId');
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('invalid seq');
  if (!Number.isSafeInteger(time) || time < 0) throw new Error('invalid time');
  if (!['user', 'assistant', 'tool', 'system'].includes(role)) throw new Error('invalid role');
  if (typeof text !== 'string') throw new Error('invalid text');
  const digest = HEX64_RE.test(String(rawSha256 || ''))
    ? rawSha256
    : createHash('sha256').update(JSON.stringify([sessionId, seq, time, role, text]), 'utf8').digest('hex');
  return {
    schema: 'argent.raw.v1',
    sessionId,
    seq,
    time,
    role,
    origin: String(origin || role),
    text,
    rawSha256: digest,
  };
}

export class RawSessionWriter {
  constructor({ rawDir, writerId = 'argent-host' } = {}) {
    if (!rawDir || !path.isAbsolute(rawDir)) throw new Error('absolute rawDir required');
    this.rawDir = rawDir;
    this.writerId = String(writerId);
    this.closed = false;
  }

  _fileFor(sessionId) {
    if (!SAFE_ID_RE.test(String(sessionId || ''))) throw new Error('invalid sessionId');
    const digest = createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, 16);
    return path.join(this.rawDir, `session-${digest}.jsonl`);
  }

  append(record) {
    if (this.closed) return { written: false, duplicate: false, reason: 'writer_closed' };
    const normalized = normalizeRawRecord(record);
    const extra = {};
    for (const [k, v] of Object.entries(record)) {
      if (!(k in normalized) && v !== undefined) extra[k] = v;
    }
    const row = { ...normalized, ...extra, writerId: this.writerId };
    fs.mkdirSync(this.rawDir, { recursive: true, mode: 0o700 });
    const file = this._fileFor(row.sessionId);
    if (fs.existsSync(file)) {
      const existing = this.read(row.sessionId, { strictConflicts: true });
      if (existing.contested) return { written: false, duplicate: false, reason: 'contested_session' };
      const sameSeq = existing.records.find((r) => r.seq === row.seq);
      if (sameSeq) {
        if (sameSeq.rawSha256 === row.rawSha256) {
          return { written: false, duplicate: true, seq: row.seq };
        }
        return { written: false, duplicate: false, reason: 'seq_conflict' };
      }
    }
    fs.appendFileSync(file, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 });
    return { written: true, duplicate: false, seq: row.seq };
  }

  read(sessionId) {
    const file = this._fileFor(sessionId);
    if (!fs.existsSync(file)) return { records: [], contested: false, issues: [] };
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const records = [];
    const bySeq = new Map();
    const issues = [];
    let contested = false;
    for (const [idx, line] of lines.entries()) {
      try {
        const parsed = JSON.parse(line);
        if (parsed.sessionId !== sessionId) continue;
        if (bySeq.has(parsed.seq) && bySeq.get(parsed.seq) !== parsed.rawSha256) {
          contested = true;
          issues.push(`seq_conflict:${parsed.seq}`);
        }
        bySeq.set(parsed.seq, parsed.rawSha256);
        records.push(parsed);
      } catch {
        contested = true;
        issues.push(`corrupt_line:${idx + 1}`);
      }
    }
    records.sort((a, b) => a.seq - b.seq);
    return { records, contested, issues };
  }

  close() {
    this.closed = true;
  }
}
