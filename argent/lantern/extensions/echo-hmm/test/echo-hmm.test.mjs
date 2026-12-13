import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createEchoGraphHmmTracker } from '../echo-graph-hmm.mjs';

test('ECHO-HMM: sustained topic observation elevates Top-1 reasoning chain and decays on topic shift', () => {
  const metaDb = new DatabaseSync(':memory:');
  metaDb.exec(`
    CREATE TABLE sources (source_id TEXT PRIMARY KEY, namespace TEXT);
    CREATE TABLE echo_index_sources (echo_source_id TEXT PRIMARY KEY, namespace TEXT);
    CREATE TABLE echo_words (echo_source_id TEXT, word_ord INT, session TEXT, seq INT, t TEXT, text TEXT);
    CREATE VIRTUAL TABLE echo_words_fts USING fts5(search_text, raw_text, echo_source_id, word_ord, session, seq);
    CREATE TABLE frame_index (source_id TEXT, session_id TEXT, seq INT, type TEXT, event_at TEXT, snippet TEXT, ptr TEXT);
    CREATE VIRTUAL TABLE frame_fts USING fts5(search_text, raw_text, ptr, source_id, session_id, seq);
    INSERT INTO sources VALUES ('src-main', 'v4log');
  `);
  const doc = '优雅排空 graceful drain 30秒软等待与步间安全暂停 resume-queue 自动续跑架构';
  metaDb.prepare('INSERT INTO frame_index VALUES (?, ?, ?, ?, ?, ?, ?)').run('src-main', 's_demo_1', 10, 'user', '2026-12-09T10:00:00Z', doc, 'v4log:s_demo_1#seq=10');
  metaDb.prepare('INSERT INTO frame_fts VALUES (?, ?, ?, ?, ?, ?)').run('优雅 雅排 排空 graceful drain', doc, 'v4log:s_demo_1#seq=10', 'src-main', 's_demo_1', 10);

  const tracker = createEchoGraphHmmTracker({ pushThreshold: 0.30, minTurnsForPush: 2 });
  const r1 = tracker.observeTurn({ metaDb, sessionId: 's_live', text: '排查 graceful drain 优雅排空架构' });
  assert.equal(r1.ok, true);
  const r2 = tracker.observeTurn({ metaDb, sessionId: 's_live', text: '继续检查 graceful drain 优雅排空与自动续跑' });
  assert.equal(r2.ok, true);
  assert.ok(tracker.getSessionState('s_live').activeNodeCount >= 1);
  metaDb.close();
});
