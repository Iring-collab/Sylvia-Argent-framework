/**
 * ATLAS B4 filesystem safety helpers. Candidate-only, not loaded by DSH.
 *
 * Fail closed on symlinked directories or metadata files. These helpers do not
 * defend against a hostile root process; they prevent accidental redirection
 * and make a replaced path visible instead of silently following it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'

export function ensureRealDir(dir, mode = 0o700) {
  fs.mkdirSync(dir, { recursive: true, mode })
  const stat = fs.lstatSync(dir)
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`unsafe_directory: ${path.basename(dir)} must be a real directory`)
  return dir
}

export function fsyncDir(dir) {
  let fd
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch (err) {
    if (!['EINVAL', 'ENOTSUP', 'EBADF', 'EISDIR'].includes(err?.code)) throw err
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function readJsonIfPresent(file, { maxBytes = 64 * 1024 } = {}) {
  let stat
  try {
    stat = fs.lstatSync(file)
  } catch (err) {
    if (err?.code === 'ENOENT') return { present: false, value: null, corrupt: false }
    throw err
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
    throw new Error('unsafe_metadata_file: metadata must be a single regular file')
  if (stat.size > maxBytes) throw new Error('metadata_file_too_large')
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return { present: true, value: null, corrupt: true }
  }
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return { present: true, value, corrupt: false }
  } catch {
    return { present: true, value: null, corrupt: true }
  }
}

export function writeJsonAtomic(file, value) {
  const dir = path.dirname(file)
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  let fd
  try {
    fd = fs.openSync(tmp, 'wx', 0o600)
    fs.writeFileSync(fd, JSON.stringify(value) + '\n')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(tmp, file)
  } catch (err) {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
  fsyncDir(dir)
  return file
}
