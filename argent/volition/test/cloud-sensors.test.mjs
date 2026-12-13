import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as r2Bridge from '../extensions/always-on-intent/sensors-cloud/argent_volition_bridge.mjs';
import * as cloudRhythm from '../extensions/always-on-intent/sensors-cloud/argent_cloud_rhythm.mjs';

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'volition-sensors-'));
  fs.mkdirSync(path.join(root, 'argent-data', 'volition', 'artifacts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'argent-host', 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'sensors', '.state'), { recursive: true });
  return root;
}

test('argent_volition_bridge skips historical baseline then emits note, health finding, and consecutive error', async () => {
  const root = makeRoot();
  const prevRoot = process.env.ARGENT_ROOT;
  process.env.ARGENT_ROOT = root;
  const journal = path.join(root, 'argent-data', 'volition', 'journal.jsonl');
  const statePath = path.join(root, 'argent-data', 'volition', 'state.json');
  fs.writeFileSync(statePath, JSON.stringify({ revision: 65 }));
  fs.writeFileSync(journal, JSON.stringify({ at: 1000, outcome: 'rest', summary: 'old' }) + '\n');

  const emitted = [];
  const ctx = {
    sensorsDir: path.join(root, 'sensors'),
    stateDir: path.join(root, 'sensors', '.state'),
    emit: (sig) => { emitted.push(sig); return true; },
  };

  try {
    const p = await r2Bridge.probe();
    assert.equal(p.available, true);

    await r2Bridge.poll(ctx);
    assert.equal(emitted.length, 0);

    fs.appendFileSync(journal, JSON.stringify({
      at: 2000,
      capability: 'volition:write_life_note',
      outcome: 'performed',
      summary: '写入生活随笔《测试》',
    }) + '\n');
    fs.appendFileSync(journal, JSON.stringify({
      at: 3000,
      capability: 'volition:health_check',
      outcome: 'performed',
      summary: '完成宿主健康巡检，发现 2 项待关注状态',
    }) + '\n');

    await r2Bridge.poll(ctx);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].triggerKind, 'life:volition_note_written');
    assert.equal(emitted[1].triggerKind, 'task:volition_health_finding');

    fs.appendFileSync(journal, JSON.stringify({ at: 4000, outcome: 'rest', summary: '决策阶段异常安全回退休息：err1' }) + '\n');
    fs.appendFileSync(journal, JSON.stringify({ at: 5000, outcome: 'rest', summary: '决策阶段异常安全回退休息：err2' }) + '\n');
    await r2Bridge.poll(ctx);
    assert.equal(emitted.length, 3);
    assert.equal(emitted[2].triggerKind, 'task:volition_r2_error');
  } finally {
    if (prevRoot === undefined) delete process.env.ARGENT_ROOT;
    else process.env.ARGENT_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('argent_cloud_rhythm emits infra attention and session return after >=4h gap', async () => {
  const root = makeRoot();
  const prevRoot = process.env.ARGENT_ROOT;
  process.env.ARGENT_ROOT = root;
  const healthPath = path.join(root, 'argent-data', 'health.json');
  const metaPath = path.join(root, 'argent-host', 'data', '_sessions.meta.jsonl');
  fs.writeFileSync(healthPath, JSON.stringify({ recall: { semantic: { state: 'ready' } }, extract: { stages: { blocked: 0 } } }));
  fs.writeFileSync(metaPath, '{}\n');
  const oldMs = Date.now() - 5 * 3600 * 1000;
  fs.utimesSync(metaPath, oldMs / 1000, oldMs / 1000);

  const emitted = [];
  const ctx = {
    sensorsDir: path.join(root, 'sensors'),
    stateDir: path.join(root, 'sensors', '.state'),
    emit: (sig) => { emitted.push(sig); return true; },
  };

  try {
    const p = await cloudRhythm.probe();
    assert.equal(p.available, true);

    await cloudRhythm.poll(ctx);
    assert.equal(emitted.length, 0);

    fs.writeFileSync(healthPath, JSON.stringify({ recall: { semantic: { state: 'behind' } }, extract: { stages: { blocked: 0 } } }));
    fs.appendFileSync(metaPath, '{}\n');
    await cloudRhythm.poll(ctx);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].triggerKind, 'task:argent_infra_attention');
    assert.equal(emitted[1].triggerKind, 'life:cloud_session_return');
  } finally {
    if (prevRoot === undefined) delete process.env.ARGENT_ROOT;
    else process.env.ARGENT_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('argent_volition_bridge alerts on >36h stall and fast-loop audit error', async () => {
  const root = makeRoot();
  const prevRoot = process.env.ARGENT_ROOT;
  process.env.ARGENT_ROOT = root;
  const volDir = path.join(root, 'argent-data', 'volition');
  const engDir = path.join(root, 'argent-host', 'data', 'plugins', 'always-on-intent', 'data', 'engine');
  fs.mkdirSync(engDir, { recursive: true });
  const staleAt = Date.now() - 40 * 3600 * 1000;
  fs.writeFileSync(path.join(volDir, 'config.json'), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(volDir, 'state.json'), JSON.stringify({ revision: 75, paused: false }));
  fs.writeFileSync(path.join(volDir, 'journal.jsonl'), JSON.stringify({ at: staleAt, outcome: 'rest', summary: 'quiet' }) + '\n');
  const stateFile = path.join(root, 'sensors', '.state', 'volition_r2_bridge.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    lastSeenAt: staleAt,
    lastErrorEmitAt: 0,
    lastStallEmitAt: 0,
    lastAuditErrSig: '',
    lastAuditErrEmitAt: 0,
    lastCheckinEmitAt: Date.now(),
  }));
  fs.writeFileSync(path.join(engDir, 'audit-state.json'), JSON.stringify({ totalAuditsCompleted: 1, lastAuditError: 'timeout' }));
  const emitted = [];
  const ctx = {
    sensorsDir: path.join(root, 'sensors'),
    stateDir: path.join(root, 'sensors', '.state'),
    emit: (sig) => { emitted.push(sig); return true; },
  };
  try {
    await r2Bridge.poll(ctx);
    assert.equal(emitted.length, 2);
    assert.equal(emitted[0].triggerKind, 'task:volition_r2_error');
    assert.match(emitted[0].untrustedTitle, /stalled/i);
    assert.equal(emitted[1].triggerKind, 'task:volition_r2_error');
    assert.match(emitted[1].untrustedTitle, /audit error/i);
  } finally {
    if (prevRoot === undefined) delete process.env.ARGENT_ROOT;
    else process.env.ARGENT_ROOT = prevRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
