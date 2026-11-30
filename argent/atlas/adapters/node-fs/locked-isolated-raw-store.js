/**
 * ATLAS strict per-session writer experiment (not a production adapter).
 *
 * Cooperating Node processes on the SAME local filesystem serialize each
 * session's V2 journal through an exclusive creation lock. Lock contention
 * fails closed; the caller must retry explicitly. No stale lock auto-steal.
 * This does not protect against legacy/non-cooperating writers, NFS/object
 * stores, hostile processes sharing this directory, or interrupted writes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { IsolatedRawStore, hashSessionId } from './isolated-raw-store.js'

const LOCKS_DIRECTORY = 'writer-locks-v1'

export class LockedIsolatedRawStore extends IsolatedRawStore {
  _lockDir() {
    const namespace = this._namespaceDir()
    fs.mkdirSync(namespace, { recursive: true, mode: 0o700 })
    const locks = path.join(namespace, LOCKS_DIRECTORY)
    fs.mkdirSync(locks, { recursive: true, mode: 0o700 })
    // Check both components; do not follow symlinked lock directories.
    for (const dir of [namespace, locks]) {
      const stat = fs.lstatSync(dir)
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error('unsafe writer lock directory')
    }
    return locks
  }

  _fileFor(sessionId) {
    const file = super._fileFor(sessionId)
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
        throw new Error('unsafe v2 journal path')
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    return file
  }

  append(rec) {
    if (!rec || typeof rec.sessionId !== 'string' || !rec.sessionId)
      throw new TypeError('sessionId must be a nonempty string')
    if (!Number.isSafeInteger(rec.seq) || rec.seq < 0)
      throw new TypeError('seq must be a nonnegative safe integer')

    const lockPath = path.join(this._lockDir(), hashSessionId(rec.sessionId) + '.lock')
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0)
    let fd
    try {
      fd = fs.openSync(lockPath, flags, 0o600)
    } catch (err) {
      if (err?.code === 'EEXIST')
        throw new Error('raw_writer_lock_held: retry after the owner finishes')
      throw err
    }
    // fsync lock owner metadata. A crash leaves the lock present deliberately.
    let owner
    try {
      owner = fs.fstatSync(fd)
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }) + '\n')
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined

      // Reload ONLY the locked session from disk. Re-scanning every other
      // session under this per-session lock races concurrent independent
      // writers and can mistake an in-flight append for durable corruption.
      // Preserve other cached sessions for diagnostics; their snapshots are
      // not guaranteed current across independent processes.
      const keyPrefix = rec.sessionId+'#'
      for (const key of this.seen) {
        if (!key.startsWith(keyPrefix)) continue
        // RawStore's historical identity is sessionId + '#' + numeric seq.
        // A sessionId itself may contain '#': blindly deleting by prefix
        // would remove another session's cached evidence (e.g. room#guest).
        // Only clear exact (sessionId, integer seq) entries.
        const seq = key.slice(keyPrefix.length)
        if (/^(?:0|[1-9]\d*)$/.test(seq) &&
            Number.isSafeInteger(Number(seq)))
          this.seen.delete(key)
      }
      this.tails.delete(rec.sessionId)
      this._load(rec.sessionId)
      const journal = this._fileFor(rec.sessionId)
      if (fs.existsSync(journal)) {
        const source = fs.readFileSync(journal, 'utf8')
        // Never append after a partial line. Recovery is an explicit decision.
        if (source.length && !source.endsWith('\n'))
          throw new Error('raw_writer_incomplete_tail: manual recovery required')
        const priorSeq = new Set()
        for (const line of source.split('\n')) {
          if (!line) continue
          let row
          try { row = JSON.parse(line) } catch {
            throw new Error('raw_writer_corrupt_journal: invalid JSONL row')
          }
          if (!row || typeof row !== 'object' || row.session_id !== rec.sessionId ||
              !Number.isSafeInteger(row.seq) || row.seq < 0 || priorSeq.has(row.seq))
            throw new Error('raw_writer_corrupt_journal: invalid or duplicate session row')
          priorSeq.add(row.seq)
        }
      }
      // A duplicate sequence with different content is a provenance conflict,
      // not an idempotent replay. The compatibility loader retains only 4k
      // rows/session; if the old row fell outside that window, fail closed.
      if (this.seen.has(rec.sessionId + '#' + rec.seq)) {
        const old = this.recordsFor(rec.sessionId).find(row => row.seq === rec.seq)
        if (!old) throw new Error('raw_writer_duplicate_unverifiable')
        if (old.role !== rec.role || old.origin !== rec.origin ||
            old.text !== rec.text || old.raw_sha256 !== rec.rawSha256 ||
            old.time !== rec.time)
          throw new Error('raw_writer_conflicting_duplicate')
        return false
      }
      return super.append(rec)
    } finally {
      if (fd !== undefined) fs.closeSync(fd)
      // Do not delete another process's replacement lock.
      const current = fs.lstatSync(lockPath, { throwIfNoEntry: false })
      if (owner && current && owner.dev === current.dev && owner.ino === current.ino)
        fs.unlinkSync(lockPath)
    }
  }
}
