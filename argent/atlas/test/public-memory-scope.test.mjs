import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { derivePublicScopeId, isPrivateAudience } from '../core/public-memory-scope.mjs';
import { purgeSessionFromMetaIndex } from '../tools/purge-session-index.mjs';

test('ATLAS public-memory: deterministic scope_id derivation & audience isolation', () => {
  const s1 = derivePublicScopeId({ platform: 'telegram', chatId: '-100123456' });
  const s2 = derivePublicScopeId({ platform: 'telegram', chatId: '-100123456' });
  assert.equal(s1, s2);
  assert.ok(s1.startsWith('tg-group-'));
  assert.equal(derivePublicScopeId({ platform: 'web', channel: 'web', audience: 'private' }), null);
  assert.equal(isPrivateAudience('private'), true);
  assert.equal(isPrivateAudience('group'), false);
});

test('ATLAS purge-session-index: removes FTS5, frame_index and sessions rows atomically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-pub-purge-'));
  const dbPath = path.join(dir, 'meta.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY);
    CREATE TABLE frame_index (session_id TEXT, seq INT, snippet TEXT);
    CREATE VIRTUAL TABLE frame_fts USING fts5(raw_text, session_id);
    INSERT INTO sessions VALUES ('s_pub_1'), ('s_priv_1');
    INSERT INTO frame_index VALUES ('s_pub_1', 1, 'hello group'), ('s_priv_1', 1, 'hello private');
    INSERT INTO frame_fts VALUES ('hello group', 's_pub_1'), ('hello private', 's_priv_1');
  `);
  db.close();
  const res = purgeSessionFromMetaIndex(dbPath, 's_pub_1');
  assert.equal(res.ok, true);
  assert.equal(res.fts, 1);
  assert.equal(res.idx, 1);
  assert.equal(res.ses, 1);
  const checkDb = new DatabaseSync(dbPath);
  assert.equal(checkDb.prepare('SELECT count(*) n FROM sessions').get().n, 1);
  checkDb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
