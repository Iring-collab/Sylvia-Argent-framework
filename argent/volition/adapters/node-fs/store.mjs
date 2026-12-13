// One trusted host owner must hold its OS-level exclusion lease for the entire lifetime.
// This adapter does not acquire or break the host lease; the supplied assertOwner must verify it.
// No silent backup restoration: a prior snapshot may predate an external side effect.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createState, validateState } from '../../core/state.mjs';

export function openStore({ directory, ownerEpoch, assertOwner, maxBytes = 16 * 1024 * 1024 }) {
  if (!path.isAbsolute(directory) || !Number.isSafeInteger(ownerEpoch) || ownerEpoch < 1 ||
      typeof assertOwner !== 'function' || !Number.isSafeInteger(maxBytes) || maxBytes < 1024)
    throw new Error('bad-store-config');
  const primary = path.join(directory, 'state.json');
  const backup = path.join(directory, 'state.previous.json');
  let busy = false;
  function owner() {
    if (assertOwner(ownerEpoch) !== true) throw new Error('owner-lease-required');
    const st = fs.lstatSync(directory);
    if (!st.isDirectory() || (st.mode & 0o077) || (process.getuid && st.uid !== process.getuid()))
      throw new Error('unsafe-state-directory');
  }
  function load(file) {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o077) || st.size > maxBytes ||
          (process.getuid && st.uid !== process.getuid())) throw new Error('unsafe-state-file');
      const data = fs.readFileSync(fd, 'utf8');
      if (Buffer.byteLength(data) > maxBytes) throw new Error('snapshot-too-large');
      const s = validateState(JSON.parse(data));
      if (s.ownerEpoch !== ownerEpoch) throw new Error('owner-epoch-mismatch');
      return s;
    } finally { fs.closeSync(fd); }
  }
  function atomic(file, state) {
    owner();
    const data = JSON.stringify(validateState(state)) + '\n';
    if (Buffer.byteLength(data) > maxBytes) throw new Error('snapshot-too-large');
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      owner();
      fs.renameSync(tmp, file);
      const d = fs.openSync(directory, 'r');
      try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
    } finally {
      try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  function read() { owner(); return load(primary); }
  function init() {
    owner();
    for (const file of [primary, backup]) {
      try { fs.lstatSync(file); throw new Error('snapshot-already-exists'); }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    const state = createState(ownerEpoch);
    atomic(primary, state);
    return state;
  }
  function transact(expectedRevision, transition) {
    if (busy) throw new Error('reentrant-transaction');
    busy = true;
    try {
      const old = read();
      if (old.revision !== expectedRevision) throw new Error('revision-conflict');
      const outcome = transition(old);
      if (!outcome?.state) throw new Error('invalid-transition');
      const next = validateState(outcome.state);
      if (next.ownerEpoch !== ownerEpoch) throw new Error('owner-epoch-mismatch');
      if (next.revision === old.revision) {
        if (JSON.stringify(next) !== JSON.stringify(old)) throw new Error('changed-without-revision');
        return outcome;
      }
      if (next.revision !== old.revision + 1) throw new Error('invalid-revision-step');
      atomic(backup, old);
      atomic(primary, next);
      return outcome;
    } finally { busy = false; }
  }
  return { init, read, transact, inspectPrevious: () => { owner(); return load(backup); } };
}
