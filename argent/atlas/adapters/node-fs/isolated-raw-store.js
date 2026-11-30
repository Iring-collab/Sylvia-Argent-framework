/**
 * ATLAS candidate: collision-resistant raw JSONL namespace for future hosts.
 *
 * Draft only. Explicitly NOT wired into DSH or deployed.
 *
 * Extends the extraction-compatible RawStore's append/metadata logic, but
 * hardens pathname isolation and reconstructs independent tails from mixed
 * legacy files. Does not claim cross-process append/dedup transactionality.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { RawStore } from './raw-store.js'

export const ISOLATED_SESSION_DIR = 'sessions-sha256-v2'

export function hashSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0)
    throw new TypeError('sessionId must be a nonempty string')
  return createHash('sha256').update(sessionId, 'utf8').digest('hex')
}

export class IsolatedRawStore extends RawStore {
  // The RawStore constructor initializes dir/seen/tails before calling _load().
  _namespaceDir() {
    // RawStore's compatibility constructor creates `raw/` before calling
    // our _load(). Do not let a symbolic-link replacement redirect an
    // opt-in V2 reader/writer outside the host-authorized data root.
    // The frozen compatibility RawStore itself stays unchanged.
    const root = fs.lstatSync(this.dir)
    if (!root.isDirectory() || root.isSymbolicLink())
      throw new Error('raw_writer_unsafe_root: raw must be a real directory')
    return path.join(this.dir, ISOLATED_SESSION_DIR)
  }

  // Base RawStore mirrors the old host and permits unspecified fields.
  // V2 is opt-in and strict: do not allow records that can be persisted but
  // cannot be trusted on the next startup. The old compatibility API stays
  // unchanged in raw-store.js.
  append(rec) {
    if (!rec || typeof rec.sessionId !== 'string' || !rec.sessionId ||
        !Number.isSafeInteger(rec.seq) || rec.seq < 0 ||
        !Number.isFinite(rec.time) ||
        typeof rec.role !== 'string' || typeof rec.origin !== 'string' ||
        typeof rec.text !== 'string' || typeof rec.rawSha256 !== 'string' ||
        !rec.rawSha256)
      throw new TypeError('raw_writer_invalid_record: required V2 identity and evidence fields')
    return super.append(rec)
  }

  _fileFor(sessionId) {
    const file = hashSessionId(sessionId) + '.jsonl'
    const dir = this._namespaceDir()
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    // A caller can reuse this standalone store after construction. Validate
    // its V2 directory again before opening an append path: a replacement
    // symlink would otherwise redirect a new journal to another tree.
    const ns = fs.lstatSync(dir)
    if (!ns.isDirectory() || ns.isSymbolicLink())
      throw new Error('raw_writer_unsafe_namespace: V2 must be a real directory')
    // A hash-only filename cannot collide due to lossy filename sanitization.
    // It does not claim mathematical zero collision risk (SHA-256).
    return path.join(dir, file)
  }

  _load(targetSessionId = null) {
    this._legacyDuplicateSessions ??= new Set()
    if (typeof targetSessionId === 'string') this._legacyDuplicateSessions.delete(targetSessionId)
    else this._legacyDuplicateSessions.clear()
    // A locked writer may refresh just one authoritative session snapshot.
    // Full unfiltered reads are still available for the standalone reader.
    const targeted = typeof targetSessionId === 'string'
    const expectedV2File = targeted ? hashSessionId(targetSessionId)+'.jsonl' : null
    const dirs = [
      {dir:this.dir, legacy:true},
      {dir:this._namespaceDir(), legacy:false}
    ]
    let totalFiles=0
    for (const {dir,legacy} of dirs) {
      let entries=[]
      try {
        if (!legacy) {
          const st=fs.lstatSync(dir)
          if (!st.isDirectory() || st.isSymbolicLink())
            throw new Error('raw_writer_unsafe_namespace: v2 namespace must be an actual directory')
          if (targeted) {
            // A session writer must not enumerate EVERY V2 session on each
            // append; the SHA-256 path is known and can be looked up directly.
            const stat=fs.lstatSync(path.join(dir,expectedV2File),
              {throwIfNoEntry:false})
            entries=stat?[{
              name:expectedV2File,
              isSymbolicLink:()=>stat.isSymbolicLink(),
              isFile:()=>stat.isFile()
            }]:[]
          } else {
            entries=fs.readdirSync(dir,{withFileTypes:true})
          }
        } else {
          entries=fs.readdirSync(dir,{withFileTypes:true})
        }
      } catch (err) {
        if (err?.code === 'ENOENT') continue
        throw err
      }
      for (const entry of entries) {
        if (!entry.name.endsWith('.jsonl')) continue
        // A per-session refresh must not open another session's V2 journal.
        // Other cooperating writers may currently be appending there.
        if (!legacy && targeted && entry.name !== expectedV2File) continue
        // Do not trust symlinks that could lead outside the authorized data root.
        if (entry.isSymbolicLink()) throw new Error('symlinked raw journal not allowed')
        if (!entry.isFile()) continue
        const file=path.join(dir,entry.name)
        // Legacy journals may include old crash tails. V2 journals are a NEW
        // source and must never silently skip damaged or conflicting rows.
        // Failing on corruption is deliberate: caller must preserve original
        // bytes and obtain authorized recovery, not erase evidence on reload.
        if (!legacy) {
          if (!/^[a-f0-9]{64}\.jsonl$/.test(entry.name))
            throw new Error('raw_writer_corrupt_journal: invalid V2 filename')
          const stat=fs.lstatSync(file)
          if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
            throw new Error('raw_writer_unsafe_journal: linked V2 source')
        }
        const data=fs.readFileSync(file,'utf8')
        if (!legacy && data.length > 0 && !data.endsWith('\n'))
          throw new Error('raw_writer_incomplete_tail: V2 journal requires recovery')
        totalFiles++
        const lines=data.split('\n')
        for (const [position,line] of lines.entries()) {
          if (!line.trim()) {
            if (!legacy && (line !== '' || position !== lines.length-1)) {
              throw new Error('raw_writer_corrupt_journal: whitespace-only V2 row')
            }
            continue
          }
          let row
          try { row=JSON.parse(line) } catch {
            if (legacy) continue // preserve tolerant, read-only legacy replay
            throw new Error('raw_writer_corrupt_journal: invalid V2 JSONL row')
          }
          const validIdentity = row && typeof row === 'object' &&
            typeof row.session_id === 'string' && Boolean(row.session_id) &&
            Number.isSafeInteger(row.seq) && row.seq >= 0
          if (targeted && validIdentity && row.session_id !== targetSessionId) {
            if (legacy) continue // old sanitized filenames may mix sessions
            throw new Error('v2 journal filename/source mismatch')
          }
          const validV2Evidence = validIdentity && row.v === 1 &&
            Number.isFinite(row.time) && typeof row.role === 'string' &&
            typeof row.origin === 'string' && typeof row.text === 'string' &&
            typeof row.raw_sha256 === 'string' && Boolean(row.raw_sha256)
          if (!validIdentity || (!legacy && !validV2Evidence)) {
            if (legacy) continue // old rows did not require new V2 fields
            throw new Error('raw_writer_corrupt_journal: invalid V2 row identity/evidence')
          }
          if (!legacy && entry.name !== hashSessionId(row.session_id)+'.jsonl')
            throw new Error('v2 journal filename/source mismatch')
          const key=row.session_id+'#'+row.seq
          if (this.seen.has(key)) {
            if (!legacy)
              throw new Error('raw_writer_duplicate_source: V2 replayed a legacy or V2 key')
            // Legacy sources can contain duplicate identities (including
            // independent writers). Preserve every file untouched and mark
            // the session ambiguous; recordsFor() must not expose the
            // first-enumerated row as if it were a complete canonical view.
            this._legacyDuplicateSessions.add(row.session_id)
            continue
          }
          this.seen.add(key)
          const old=this.tails.get(row.session_id)??[]
          old.push(row)
          this.tails.set(row.session_id,old.length>4000?old.slice(-4000):old)
        }
      }
    }
    if (typeof this.log === 'function')
      this.log('isolated raw store loaded: '+this.seen.size+' records across '+totalFiles+' session files')
  }

  /** Number of sessions whose legacy view contains repeated exact keys. */
  get legacyDuplicateSessionCount() {
    return this._legacyDuplicateSessions?.size ?? 0
  }

  /** True when legacy rows for this session require source-level review. */
  hasLegacyDuplicateSession(sessionId) {
    return this._legacyDuplicateSessions?.has(String(sessionId)) ?? false
  }

  /** Fail closed rather than expose a first-writer-wins legacy projection. */
  recordsFor(sessionId) {
    const sid = String(sessionId)
    if (this.hasLegacyDuplicateSession(sid))
      throw new Error('raw_writer_legacy_duplicate_requires_source_review')
    // Never hand callers the mutable internal tail array or row objects.
    // A shallow row snapshot is sufficient for the current flat schema,
    // except model_evidence which is the only supported nested record field.
    const rows = super.recordsFor(sid)
    return Object.freeze(rows.map(row => {
      const snapshot = { ...row }
      if (row.model_evidence && typeof row.model_evidence === 'object')
        snapshot.model_evidence = Object.freeze({ ...row.model_evidence })
      return Object.freeze(snapshot)
    }))
  }
}
