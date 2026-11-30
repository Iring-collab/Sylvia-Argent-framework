// Host-side writer for the existing private Focus exchange. It does not issue
// room grants. The hosting operator must supply the checked writer ACL and
// primary durable event reader; this module deliberately has no standalone CLI.
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectFocusProgress } from '../focus-progress.mjs'

const CATALOG = 'focus-catalog.json'
const SCHEMA = 'silverline-focus-catalog/v1'
const CAP = 128 * 1024
const exchangeMode = mode => mode & 0o777 & ~0o111
const bytesOf = value => Buffer.from(JSON.stringify(value) + '\n')

function read(dir, file, uid, gid, mode) {
  const target = path.join(dir, file)
  let fd
  try { fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK) }
  catch (error) { if (error.code === 'ENOENT') return null; throw error }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.uid !== uid || st.gid !== gid || st.nlink !== 1 ||
        (st.mode & 0o777) !== mode || st.size < 2 || st.size > CAP) throw new Error('unsafe Focus exchange file')
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}

function stage(dir, bytes, gid, mode) {
  const tmp = path.join(dir, `.focus-${randomUUID()}`)
  const fd = fs.openSync(tmp, 'wx', 0o600)
  try {
    if (fs.fstatSync(fd).gid !== gid) fs.fchownSync(fd, -1, gid)
    fs.fchmodSync(fd, mode)
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
  } catch (error) { fs.unlinkSync(tmp); throw error } finally { fs.closeSync(fd) }
  return tmp
}

// Host composition binds the exchange once; requests cannot choose a path.
export function createFocusCatalogWriterService(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new TypeError('absolute Focus exchange directory required')
  const dir = path.resolve(directory)
  const uid = process.geteuid()
  return Object.freeze({
    createPublisher: authority => createFocusCatalogWriter(dir, authority),
    readProjection(name) {
      if (typeof name !== 'string' || !/^focus-(?:catalog|[a-f0-9]{64})\.json$/.test(name)) return null
      let fd
      try {
        const st = verifyFocusDirectory(dir, uid)
        fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
        const opened = fs.fstatSync(fd)
        if (opened.dev !== st.dev || opened.ino !== st.ino || opened.uid !== uid || opened.gid !== st.gid ||
            (opened.mode & 0o777) !== (st.mode & 0o777)) return null
        const bytes = read(`/proc/self/fd/${fd}`, name, uid, st.gid, exchangeMode(st.mode))
        return bytes ? JSON.parse(bytes.toString('utf8')) : null
      } catch { return null } finally { if (fd !== undefined) fs.closeSync(fd) }
    },
  })
}

function verifyFocusDirectory(dir, uid) {
  const st = fs.lstatSync(dir)
  const bits = st.mode & 0o777
  if (fs.realpathSync(dir) !== dir || !st.isDirectory() || st.uid !== uid ||
      !(bits === 0o700 || (uid === 0 && bits === 0o750))) throw new Error('unsafe Focus exchange directory')
  return st
}

export function createFocusCatalogWriter(directory, authority) {
  const dir = path.resolve(directory)
  const uid = process.geteuid()
  return async function publish(address, { replaces } = {}) {
    const entry = await projectFocusProgress(address, authority)
    if (!entry) return { status: 'denied' }
    const st = verifyFocusDirectory(dir, uid)
    const mode = exchangeMode(st.mode)
    const rootFd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
    // Linux host adapter: anchor all mutations to the checked inode, so a
    // parent-directory replacement cannot redirect the privileged publication.
    const pinned = `/proc/self/fd/${rootFd}`
    const lock = path.join(pinned, '.focus-catalog.lock')
    let locked = false
    try {
      const opened = fs.fstatSync(rootFd)
      if (opened.dev !== st.dev || opened.ino !== st.ino || opened.uid !== uid || opened.gid !== st.gid ||
          (opened.mode & 0o777) !== (st.mode & 0o777)) throw new Error('Focus exchange directory changed')
      // A crashed publisher leaves a recoverable operator lock, not a half catalog.
      fs.mkdirSync(lock, { mode: 0o700 })
      locked = true
      const readFile = file => read(pinned, file, uid, st.gid, mode)
      const raw = readFile(CATALOG)
      const previous = raw ? JSON.parse(raw.toString('utf8')) : { schema: SCHEMA, rows: [] }
      if (previous?.schema !== SCHEMA || !Array.isArray(previous.rows) || previous.rows.length > 512) throw new Error('invalid Focus catalog')
      if (authority?.beforeCommit !== undefined && authority.beforeCommit(address) !== true) return { status: 'denied' }
      const { row, body, filename } = entry
      const sameScope = value => value?.sourceSessionId === row.sourceSessionId && value?.taskId === row.taskId
      const sameRefs = previous.rows.filter(value => value?.sourceRef === row.sourceRef)
      const bodyBytes = bytesOf(body)
      const oldBody = readFile(filename)
      if (oldBody && !oldBody.equals(bodyBytes)) throw new Error('Focus body conflicts with immutable source')
      if (sameRefs.length) {
        if (sameRefs.length !== 1 || !bytesOf(sameRefs[0]).equals(bytesOf(row)) || !oldBody) throw new Error('Focus catalog conflicts with source')
        return { status: 'unchanged', sourceRef: row.sourceRef }
      }
      let rows = previous.rows
      if (replaces !== undefined) {
        const matches = rows.filter(value => value?.sourceRef === replaces)
        if (matches.length !== 1 || !sameScope(matches[0])) throw new Error('Focus replacement does not address current room and task')
        rows = rows.filter(value => value.sourceRef !== replaces)
      }
      const catalogBytes = bytesOf({ schema: SCHEMA, rows: [...rows, row] })
      if (rows.length >= 512 || catalogBytes.length > CAP) throw new Error('Focus catalog capacity exceeded')
      if (!oldBody) {
        const tmp = stage(pinned, bodyBytes, st.gid, mode)
        try { fs.linkSync(tmp, path.join(pinned, filename)) } finally { fs.unlinkSync(tmp) }
        fs.fsyncSync(rootFd)
      }
      const tmp = stage(pinned, catalogBytes, st.gid, mode)
      try { fs.renameSync(tmp, path.join(pinned, CATALOG)) } finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) }
      fs.fsyncSync(rootFd)
      return { status: 'published', sourceRef: row.sourceRef }
    } finally { try { if (locked) fs.rmdirSync(lock) } finally { fs.closeSync(rootFd) } }
  }
}
