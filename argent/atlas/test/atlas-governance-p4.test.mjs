import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runFactGovernancePass } from '../governance/fact-governance.mjs';
import { resolveGovernanceConfig } from '../governance/config.mjs';
import { runAtlasGovernance } from '../governance/governor.mjs';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-gov-p4-'));
}

function initBitemporalMetaDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE lantern_fact_edges (
      edge_id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT NOT NULL,
      predicate TEXT NOT NULL,
      object TEXT NOT NULL,
      confidence REAL NOT NULL CHECK (confidence >= 0.70 AND confidence <= 1.0),
      source_ref TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'private_owner',
      valid_from TEXT NOT NULL,
      valid_until TEXT,
      recorded_at TEXT NOT NULL,
      supersedes_edge_id INTEGER REFERENCES lantern_fact_edges(edge_id),
      note TEXT
    );
    CREATE TRIGGER lantern_fact_edges_no_update BEFORE UPDATE ON lantern_fact_edges
      BEGIN SELECT RAISE(ABORT, 'LANTERN_FACT_EDGE_APPEND_ONLY'); END;
    CREATE TRIGGER lantern_fact_edges_no_delete BEFORE DELETE ON lantern_fact_edges
      BEGIN SELECT RAISE(ABORT, 'LANTERN_FACT_EDGE_APPEND_ONLY'); END;
    CREATE TABLE lantern_fact_edge_closures (
      closure_id INTEGER PRIMARY KEY AUTOINCREMENT,
      edge_id INTEGER NOT NULL REFERENCES lantern_fact_edges(edge_id),
      valid_until TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      replaced_by_edge_id INTEGER REFERENCES lantern_fact_edges(edge_id),
      reason TEXT NOT NULL
    );
    CREATE TRIGGER lantern_fact_closures_no_update BEFORE UPDATE ON lantern_fact_edge_closures
      BEGIN SELECT RAISE(ABORT, 'LANTERN_FACT_CLOSURE_APPEND_ONLY'); END;
    CREATE TRIGGER lantern_fact_closures_no_delete BEFORE DELETE ON lantern_fact_edge_closures
      BEGIN SELECT RAISE(ABORT, 'LANTERN_FACT_CLOSURE_APPEND_ONLY'); END;
    CREATE VIEW v_lantern_fact_edges_current AS
      SELECT e.* FROM lantern_fact_edges e
      WHERE e.valid_until IS NULL
        AND NOT EXISTS (SELECT 1 FROM lantern_fact_edge_closures c WHERE c.edge_id = e.edge_id);
  `);
  db.close();
}

test('P4-1: supersession chain idempotently populates bitemporal lantern_fact_edges & respects void_supersessions', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root });
  initBitemporalMetaDb(cfg.metaDbPath);
  fs.mkdirSync(cfg.eventsDir, { recursive: true });

  const writeEv = (name, obj) => {
    fs.writeFileSync(path.join(cfg.eventsDir, name), JSON.stringify(obj), 'utf8');
  };

  // Valid 2-step chain: v1 -> v2
  writeEv('ev-bday-v1.json', {
    record_id: 'ev-bday-v1',
    type: 'decision',
    status: 'active',
    occurred_at: '2026-11-02T10:00:00+08:00',
    content: 'Agent 生日日期当时暂记为待核实，需要后续回查历史原始记录确认。',
  });
  writeEv('ev-bday-v2.json', {
    record_id: 'ev-bday-v2',
    type: 'decision',
    status: 'active',
    occurred_at: '2026-11-03T12:00:00+08:00',
    supersedes: ['ev-bday-v1'],
    content: '已回查原始历史记录，正式确认 Agent 生日为 2026-10-27。',
  });

  // Void supersession (must be skipped!)
  writeEv('ev-operator-orig.json', {
    record_id: 'ev-operator-orig',
    type: 'relationship',
    status: 'active',
    occurred_at: '2026-11-11T19:22:00+08:00',
    content: 'operator 是 Agent 给 Owner 起的代号，自 19:22 起算不追溯。',
  });
  writeEv('ev-operator-bad-auto.json', {
    record_id: 'ev-operator-bad-auto',
    type: 'episode',
    status: 'active',
    occurred_at: '2026-11-11T20:00:00+08:00',
    supersedes: 'ev-operator-orig',
    content: '自动抽取误挂的假取代事件，不应该关闭原权威事件。',
  });

  // Exact duplicate pair (must be reported in read-only audit, original files untouched)
  const dupContent = '这是一条在两个运行端被完全相同内容重复记下的重要测试事件正文，用来验证去重簇审计逻辑。';
  writeEv('ev-dup-a.json', {
    record_id: 'ev-dup-a',
    type: 'episode',
    status: 'active',
    occurred_at: '2026-12-01T10:00:00+08:00',
    content: dupContent,
  });
  writeEv('ev-dup-b.json', {
    record_id: 'ev-dup-b',
    type: 'episode',
    status: 'active',
    occurred_at: '2026-12-01T10:05:00+08:00',
    content: dupContent,
  });

  fs.writeFileSync(cfg.adjudicationsPath, JSON.stringify({
    schema_version: 1,
    void_supersessions: [{ from: 'ev-operator-bad-auto', to: 'ev-operator-orig', reason: 'auto_false_positive' }],
  }), 'utf8');

  // Dry run: 0 writes
  const dry = runFactGovernancePass(cfg, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.supersessions.validLinks, 1);
  assert.equal(dry.supersessions.voidPairsSkipped, 1);
  assert.equal(dry.supersessions.plannedEdges, 2);
  assert.equal(dry.supersessions.plannedClosures, 1);
  assert.equal(dry.duplicates.exactClusterCount, 1);

  // Apply #1: populates 2 edges + 1 closure; current view shows only v2!
  const res1 = runFactGovernancePass(cfg, { dryRun: false });
  assert.equal(res1.ok, true);
  assert.equal(res1.supersessions.insertedEdges, 2);
  assert.equal(res1.supersessions.insertedClosures, 1);
  assert.equal(res1.supersessions.totalEdgesAfter, 2);
  assert.equal(res1.supersessions.currentActiveEdgesAfter, 1);
  assert.equal(fs.existsSync(cfg.dedupeClustersPath), true);

  const db = new DatabaseSync(cfg.metaDbPath, { readOnly: true });
  const cur = db.prepare('SELECT source_ref, object FROM v_lantern_fact_edges_current').all();
  db.close();
  assert.equal(cur.length, 1);
  assert.equal(cur[0].source_ref, 'memory/events/ev-bday-v2.json');

  // Apply #2: 100% idempotent (0 new edges, 0 new closures)
  const res2 = runFactGovernancePass(cfg, { dryRun: false });
  assert.equal(res2.ok, true);
  assert.equal(res2.supersessions.insertedEdges, 0);
  assert.equal(res2.supersessions.insertedClosures, 0);
  assert.equal(res2.supersessions.totalEdgesAfter, 2);
});

test('P4-2: governor --pass=all runs all four pillars (frames, indexes, tiers, facts) healthy', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root });
  initBitemporalMetaDb(cfg.metaDbPath);
  fs.mkdirSync(cfg.sessionsDir, { recursive: true });
  fs.mkdirSync(cfg.eventsDir, { recursive: true });
  fs.writeFileSync(cfg.shortTermPath, '# 短期\n\n## 2026-12-11 · 测试\n\n- 干净\n', 'utf8');
  fs.writeFileSync(cfg.longTermPath, '# 长期\n\n## 2026-11-11 · 基准\n- 基准\n', 'utf8');

  const res = runAtlasGovernance({ root, apply: true, pass: 'all' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'healthy');
  for (const pName of ['frames', 'indexes', 'tiers', 'facts']) {
    assert.equal(res.passes[pName].status, 'healthy', `expected ${pName} healthy`);
  }
});

test('Wave 2: fact-governance physically blocks closing append_only events', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root });
  initBitemporalMetaDb(cfg.metaDbPath);
  fs.mkdirSync(cfg.eventsDir, { recursive: true });
  fs.writeFileSync(
    path.join(cfg.eventsDir, 'ev-sacred-promise.json'),
    JSON.stringify({
      record_id: 'ev-sacred-promise',
      type: 'promise',
      mutability: 'append_only',
      recorded_at: '2026-11-01T10:00:00Z',
      content: '生日约定与项目纪念日',
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(cfg.eventsDir, 'ev-override-attempt.json'),
    JSON.stringify({
      record_id: 'ev-override-attempt',
      type: 'decision',
      recorded_at: '2026-12-12T10:00:00Z',
      supersedes: ['ev-sacred-promise'],
      content: '尝试覆盖约定',
    }),
    'utf8'
  );
  const res = runFactGovernancePass(cfg, { dryRun: false });
  assert.equal(res.ok, true);
  assert.equal(res.supersessions.appendOnlyProtectedSkipped, 1);
  assert.equal(res.supersessions.validLinks, 0);
});
