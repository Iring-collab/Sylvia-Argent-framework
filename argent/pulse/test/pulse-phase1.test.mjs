// repo/argent/pulse/test/pulse-phase1.test.mjs
// Unit & integration tests for PULSE Phase 1 (config, SQLite WAL telemetry store, collector).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SUBSYSTEM_IDS,
  describeProbeCoverage,
  normalizeHealth,
  toLegacyHealth,
  worstHealth,
  sanitizeText,
  sanitizeTree,
} from '../core/config.mjs';
import { openTelemetryStore } from '../core/telemetry-store.mjs';
import { collectPulseSnapshot } from '../core/collectors.mjs';
import { runCollection } from '../core/collector-cli.mjs';

test('config: canonical health normalization & legacy mapping', () => {
  assert.equal(SUBSYSTEM_IDS.length, 10);
  assert.equal(normalizeHealth('idle_on_demand'), 'idle_on_demand');
  assert.equal(normalizeHealth('unknown'), 'unobserved');
  assert.equal(normalizeHealth('not_assessed'), 'unobserved');
  assert.equal(normalizeHealth('active'), 'ok');
  assert.equal(normalizeHealth('dead'), 'down');
  assert.equal(toLegacyHealth('idle_on_demand'), 'ok');
  assert.equal(toLegacyHealth('unobserved'), 'unknown');
  assert.equal(toLegacyHealth('down'), 'degraded');
  assert.equal(worstHealth(['ok', 'idle_on_demand']), 'ok');
  assert.equal(worstHealth(['ok', 'unobserved', 'behind']), 'behind');
  assert.equal(worstHealth(['ok', 'attention', 'down']), 'down');
});

test('config: sanitizeText & sanitizeTree scrub paths and tokens', () => {
  const dirty = 'Failed reading /home/alice/project/secrets/foo.env with Bearer abcdef123456 and sk-secret9999';
  const clean = sanitizeText(dirty);
  assert.ok(!clean.includes('/home/alice'));
  assert.ok(!clean.includes('abcdef123456'));
  assert.ok(!clean.includes('sk-secret9999'));
  assert.ok(clean.includes('foo.env'));
  assert.ok(clean.includes('Bearer [redacted]'));
  const tree = sanitizeTree({ a: 'C:\\Users\\alice\\token.txt', b: [1, 'ghp_123456789'] });
  assert.equal(tree.a, 'token.txt');
  assert.equal(tree.b[1], '[redacted]');
});

test('telemetry-store: WAL rollup, incident lifecycle, restart detection & pruning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-store-test-'));
  const dbPath = path.join(dir, 'pulse-telemetry.sqlite');
  const store = openTelemetryStore(dbPath);
  try {
    const t1 = Date.now() - 120_000;
    const snap1 = {
      observedAtMs: t1,
      subsystems: [
        {
          id: 'LANTERN',
          components: [{ id: 'argent-lantern.service', name: 'LANTERN', kind: 'service', pid: 1001, rssMB: 400, health: 'ok', state: 'running' }],
          metrics: [{ key: 'lantern_rss_mb', numericValue: 400, unit: 'MB', status: 'ok' }],
        },
      ],
      host: { load1: 0.8, memUsedPct: 50, swapUsedPct: 10, diskUsedPct: 54, diskUsedGB: 40, diskFreeGB: 35 },
      incidents: [
        { incident_id: 'lantern:semantic-behind', subsystem: 'LANTERN', component: 'embedding', severity: 'warn', code: 'semantic-behind', title: '语义滞后', impact: '暂走词法' },
      ],
    };
    const r1 = store.recordCollection(snap1);
    assert.ok(r1.samplesInserted >= 8);
    assert.equal(r1.incidentsOpened, 1);
    assert.equal(r1.restartsDetected, 0);

    // Second sweep: PID changed (restart!), incident resolved, metric changed
    const t2 = Date.now() - 60_000;
    const snap2 = {
      observedAtMs: t2,
      subsystems: [
        {
          id: 'LANTERN',
          components: [{ id: 'argent-lantern.service', name: 'LANTERN', kind: 'service', pid: 2002, rssMB: 420, health: 'ok', state: 'running' }],
          metrics: [{ key: 'lantern_rss_mb', numericValue: 420, unit: 'MB', status: 'ok' }],
        },
      ],
      host: { load1: 1.0, memUsedPct: 52, swapUsedPct: 10, diskUsedPct: 54.1, diskUsedGB: 40.1, diskFreeGB: 34.9 },
      incidents: [],
    };
    const r2 = store.recordCollection(snap2);
    assert.equal(r2.restartsDetected, 1);
    assert.equal(r2.incidentsResolved, 1);

    const tsRaw = store.queryTimeseries({ subsystem: 'LANTERN', metric: 'lantern_rss_mb', rangeHours: 24, bucket: 'raw' });
    assert.equal(tsRaw.series.lantern_rss_mb.points.length, 2);
    assert.equal(tsRaw.series.lantern_rss_mb.points[1].value, 420);

    const tsHr = store.queryTimeseries({ subsystem: 'LANTERN', metric: 'lantern_rss_mb', rangeHours: 24, bucket: 'hourly' });
    assert.ok(tsHr.series.lantern_rss_mb.points.length >= 1);

    const incs = store.queryIncidents({ subsystem: 'LANTERN', state: 'resolved' });
    assert.equal(incs.length, 1);
    assert.equal(incs[0].state, 'resolved');

    const audit = store.queryAudit({ subsystem: 'LANTERN', rangeHours: 24 });
    const kinds = new Set(audit.map((a) => a.kind));
    assert.ok(kinds.has('incident_opened'));
    assert.ok(kinds.has('incident_resolved'));
    assert.ok(kinds.has('service_restart'));

    const stats = store.getStoreStats();
    assert.equal(stats.openIncidents, 0);
    assert.ok(stats.rawSamples >= 16);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const registryUrl = new URL('../../registry.json', import.meta.url);

test('missing registries and duplicate IDs do not imply full coverage', () => {
  assert.equal(describeProbeCoverage(null), null);
  assert.equal(describeProbeCoverage({subsystems: [{id: 'ATLAS'}, {id: 'ATLAS'}]}), null);
  assert.deepEqual(describeProbeCoverage({subsystems: [{id: 'ATLAS'}]}, ['PULSE']),
    {declared: 1, configured: 1, unobserved: ['ATLAS'], undeclared: ['PULSE']});
});

test('collector: built-in probes leave uninstrumented contracts visible', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-collect-test-'));
  try {
    fs.mkdirSync(path.join(root, 'repo/argent/polaris/assets/persona'), { recursive: true });
    fs.mkdirSync(path.join(root, 'repo/argent/aegis/rules'), { recursive: true });
    fs.mkdirSync(path.join(root, 'repo/argent/atlas/memory/events'), { recursive: true });
    fs.mkdirSync(path.join(root, 'repo/argent/atlas/memory/episodes'), { recursive: true });
    fs.mkdirSync(path.join(root, 'argent-data/pulse'), { recursive: true });
    fs.mkdirSync(path.join(root, 'argent-host/data'), { recursive: true });

    fs.writeFileSync(path.join(root, 'repo/AGENTS.md'), '旧版 Persona_v1.0.md\n- Persona：argent/polaris/assets/persona/Persona_v3.2.md\n');
    fs.writeFileSync(path.join(root, 'repo/argent/polaris/assets/persona/Persona_v3.2.md'), '# Persona v3.2\n');
    fs.writeFileSync(path.join(root, 'repo/argent/aegis/rules/Privacy_Fence.md'), '# Fence\n');
    fs.writeFileSync(path.join(root, 'repo/argent/aegis/rules/Interim_Directives.md'), '# Interim\n');
    fs.writeFileSync(path.join(root, 'repo/argent/atlas/memory/events/e1.json'), '{"id":"e1"}');
    fs.writeFileSync(path.join(root, 'repo/argent/atlas/memory/short_term_memory.md'), '# short');
    fs.writeFileSync(path.join(root, 'repo/argent/atlas/memory/long_term_memory.md'), '# long');

    const gateCode = path.join(root, 'repo/argent/volition/expression-gate');
    fs.mkdirSync(gateCode, {recursive: true});
    for (const file of ['gate-core.mjs', 'draft-box.mjs', 'adapters.mjs', 'gate-cli.mjs'])
      fs.writeFileSync(path.join(gateCode, file), '// fixture');
    fs.mkdirSync(path.join(root, 'argent-data/expression-gate/data'), {recursive: true});
    fs.copyFileSync(registryUrl, path.join(root, 'repo/argent/registry.json'));
    const res = await runCollection({ root, svHealthUrl: 'http://127.0.0.1:1' }, { dryRun: false });
    assert.equal(res.ok, true);
    assert.equal(res.snapshot.schemaVersion, 2);
    assert.equal(res.snapshot.subsystems.length, 10);
    assert.deepEqual(res.snapshot.probeCoverage,
      {declared: 11, configured: 10, unobserved: ['INCARNATION'], undeclared: []});
    assert.equal(res.snapshot.memory.coverage.events, 'available');
    const polaris = res.snapshot.subsystems.find(sub => sub.id === 'POLARIS');
    const file = polaris.components.find(c => c.id === 'polaris-persona-file');
    assert.equal(file.state, 'verified');
    assert.match(file.name, /v3\.2/);
    assert.equal(polaris.layers.loaded, 'unknown');
    assert.equal(polaris.layers.deployed, 'unknown');
    const volition = res.snapshot.subsystems.find(sub => sub.id === 'VOLITION');
    assert.ok(volition.metrics.find(m => m.key === 'gate_doctor_checks').value > 0);
    assert.deepEqual(res.snapshot.subsystems.map((s) => s.id), [...SUBSYSTEM_IDS]);
    assert.ok(fs.existsSync(path.join(root, 'argent-data/pulse/latest.json')));
    assert.ok(fs.existsSync(path.join(root, 'argent-data/pulse/pulse-telemetry.sqlite')));
    const rawLatest = fs.readFileSync(path.join(root, 'argent-data/pulse/latest.json'), 'utf8');
    assert.ok(!rawLatest.includes(root), 'latest.json must scrub absolute temp root path');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
