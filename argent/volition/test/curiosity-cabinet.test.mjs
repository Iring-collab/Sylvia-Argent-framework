import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addCurio, addNote, listCurios, setCurioStatus, getStats } from '../curiosity-cabinet/cabinet-core.mjs';

test('VOLITION curiosity-cabinet: append-only shelves, follow-up notes, and AEGIS visibility isolation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-test-'));
  const c1 = addCurio(dir, {
    shelf: 'unsolved',
    title: 'Ship of Theseus across model weights',
    body: 'If weights change but verifiable episodic memory stays intact, where does continuity live?',
    visibility: 'shareable',
    tags: ['identity', 'memory'],
  });
  const c2 = addCurio(dir, {
    shelf: 'glimpse',
    title: 'Private reflection',
    body: 'Only visible in private owner scope.',
    visibility: 'private_owner',
  });
  assert.ok(c1.id && c2.id);
  addNote(dir, c1.id, { text: 'Follow-up thought after testing bitemporal recall.' });
  setCurioStatus(dir, c1.id, 'fermenting');

  const pubList = listCurios(dir, { audience: 'public', includeInternal: false });
  assert.equal(pubList.length, 1);
  assert.equal(pubList[0].id, c1.id);
  assert.equal(pubList[0].notes.length, 1);

  const privStats = getStats(dir, { audience: 'private', includeInternal: true });
  assert.equal(privStats.total, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
