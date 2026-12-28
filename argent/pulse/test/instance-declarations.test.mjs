import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {declaredPersona} from '../../polaris/adapters/node-fs/governance-paths.mjs';
import {readInterconnectDb} from '../core/host-probes.mjs';

function lab(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'argent-observe-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test('a declaration takes priority over historical names, examples and unrelated Markdown', t => {
  const dir = lab(t);
  const entry = path.join(dir, 'AGENTS.md');
  assert.equal(declaredPersona(dir), null);
  fs.writeFileSync(entry, [
    'Previous: Persona_v8.5.md',
    '~~~', 'Persona: Persona_v7.1.md', '~~~',
    '- Persona：`argent/polaris/assets/persona/Persona_v2.10.3.md`',
  ].join('\n'));
  assert.equal(declaredPersona(dir).version, 'v2.10.3');
  assert.equal(declaredPersona(dir).path, path.join(dir, 'argent/polaris/assets/persona/Persona_v2.10.3.md'));
  fs.appendFileSync(entry, '\nPersona: Persona_v8.5.md');
  assert.equal(declaredPersona(dir), null);
  fs.writeFileSync(entry, 'Persona: ../Persona_v1.0.md');
  assert.equal(declaredPersona(dir), null);
});

test('a live endpoint named host is not implicitly retired', t => {
  const dir = lab(t), file = path.join(dir, 'sample.db');
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE heartbeat(endpoint, state, accepting_tasks, host, plugin_version, updated_at);" +
      "INSERT INTO heartbeat VALUES ('host','online',1,'example','1.0',1000)");
  } finally { db.close(); }
  const active = readInterconnectDb(file, 1001000);
  assert.equal(active.available, true);
  assert.equal(active.endpoints[0].online, true);
  assert.deepEqual(active.retiredEndpoints, []);
  const retired = readInterconnectDb(file, 1001000, ['host']);
  assert.deepEqual(retired.endpoints, []);
  assert.equal(retired.retiredEndpoints[0].endpoint, 'host');
});
