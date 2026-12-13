import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  slimSessionFramesFile,
  slimSessionsDirectory,
  hydrateSessionFrames,
  analyzeSessionsStorage,
} from '../tools/slim-session-tools.mjs';
import { runAtlasGovernance } from '../governance/governor.mjs';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-gov-p1-'));
}

function writeFrames(filePath, frames, ageMs = 0) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, frames.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8');
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(filePath, t, t);
  }
}

test('P1-1: cold assistant.reasoning lossless offload + exact hydrate roundtrip', () => {
  const dir = makeTmp();
  const vaultDir = path.join(dir, 'vault');
  const backupDir = path.join(dir, 'backups');
  const fp = path.join(dir, 'sessions/s_cold/frames.jsonl');

  const longReasoning = '思考链路开始：' + '排查索引与帧体积细节。'.repeat(180) + '最终决定保持严格无损。';
  const shortReasoning = '简短思考，不到阈值。';
  const longToolOut = 'TOOL_LINE_' + 'x'.repeat(5000);
  const origFrames = [
    { seq: 0, t: '2026-12-09T00:00:00Z', type: 'session', title: 'test' },
    { seq: 1, t: '2026-12-09T00:00:01Z', type: 'user', text: '帮我查一下' },
    { seq: 2, t: '2026-12-09T00:00:02Z', type: 'assistant', text: '好的，我查到了。', reasoning: longReasoning },
    { seq: 3, t: '2026-12-09T00:00:03Z', type: 'tool_result', callId: 'c1', name: 'fs_read', ok: true, content: longToolOut },
    { seq: 4, t: '2026-12-09T00:00:04Z', type: 'assistant', text: '第二句回答。', reasoning: shortReasoning },
  ];
  writeFrames(fp, origFrames, 48 * 3600_000);

  const dry = slimSessionFramesFile({
    sessionId: 's_cold',
    framesPath: fp,
    vaultDir,
    backupDir,
    apply: false,
    foldReasoning: true,
    minReasoningChars: 1024,
    reasoningMinIdleMs: 24 * 3600_000,
    minIdleMs: 30 * 60_000,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.eligibleReasoning, 1);
  assert.equal(dry.eligibleToolResults, 1);
  assert.ok(dry.estimatedSavedBytes > 4000);

  const res = slimSessionFramesFile({
    sessionId: 's_cold',
    framesPath: fp,
    vaultDir,
    backupDir,
    apply: true,
    foldReasoning: true,
    minReasoningChars: 1024,
    reasoningMinIdleMs: 24 * 3600_000,
    minIdleMs: 30 * 60_000,
  });
  assert.equal(res.ok, true);
  assert.equal(res.mode, 'applied');
  assert.equal(res.foldedReasoningFrames, 1);
  assert.equal(res.foldedToolFrames, 1);
  assert.ok(res.savedBytes > 4000);

  const liveFrames = fs.readFileSync(fp, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(liveFrames[2].text, '好的，我查到了。');
  assert.match(liveFrames[2].reasoning, /^\[SILVERLINE:REASONING_REF atlas:tool:/);
  assert.ok(liveFrames[2].atlasReasoningPtr);
  assert.equal(liveFrames[4].reasoning, shortReasoning);
  assert.equal(liveFrames[4].atlasReasoningPtr, undefined);

  const h = hydrateSessionFrames({ framesPath: fp, vaultDir, verifySha: true, includeFrames: true });
  assert.equal(h.ok, true);
  assert.equal(h.pointerFrames, 2);
  assert.equal(h.toolPointerFrames, 1);
  assert.equal(h.reasoningPointerFrames, 1);
  assert.equal(h.brokenCount, 0);
  assert.deepEqual(h.frames, origFrames);
});

test('P1-2: hot cooling window separation & clean cache re-evaluation after 24h', () => {
  const dir = makeTmp();
  const sessionsDir = path.join(dir, 'sessions');
  const vaultDir = path.join(dir, 'vault');
  const backupDir = path.join(dir, 'backups');
  const statePath = path.join(vaultDir, 'slim-state.json');
  const fp = path.join(sessionsDir, 's_warm/frames.jsonl');

  const longReasoning = '温热会话的思考链：' + '推理步骤。'.repeat(300);
  const longToolOut = 'OUT_' + 'z'.repeat(5000);
  writeFrames(fp, [
    { seq: 1, type: 'assistant', text: '正文保留', reasoning: longReasoning },
    { seq: 2, type: 'tool_result', callId: 'c1', name: 'read', ok: true, content: longToolOut },
  ]);

  const baseMtime = fs.statSync(fp).mtimeMs;

  const run2h = slimSessionsDirectory({
    sessionsDir,
    vaultDir,
    backupDir,
    statePath,
    apply: true,
    minIdleMs: 30 * 60_000,
    foldReasoning: true,
    reasoningMinIdleMs: 24 * 3600_000,
    nowMs: baseMtime + 2 * 3600_000,
  });
  assert.equal(run2h.totalFoldedToolFrames, 1);
  assert.equal(run2h.totalFoldedReasoningFrames, 0);

  const after2hMtime = fs.statSync(fp).mtimeMs;
  const run3h = slimSessionsDirectory({
    sessionsDir,
    vaultDir,
    backupDir,
    statePath,
    apply: true,
    minIdleMs: 30 * 60_000,
    foldReasoning: true,
    reasoningMinIdleMs: 24 * 3600_000,
    nowMs: after2hMtime + 1 * 3600_000,
  });
  assert.equal(run3h.skippedCleanCache, 1);

  const run25h = slimSessionsDirectory({
    sessionsDir,
    vaultDir,
    backupDir,
    statePath,
    apply: true,
    minIdleMs: 30 * 60_000,
    foldReasoning: true,
    reasoningMinIdleMs: 24 * 3600_000,
    nowMs: after2hMtime + 25 * 3600_000,
  });
  assert.equal(run25h.skippedCleanCache, 0);
  assert.equal(run25h.totalFoldedReasoningFrames, 1);

  const census = analyzeSessionsStorage(sessionsDir);
  assert.equal(census.foldedToolFrames, 1);
  assert.equal(census.foldedReasoningFrames, 1);
  assert.equal(census.inlineReasoningBytes, 0);
});

test('P1-3: governor end-to-end (dry-run -> apply -> health.json -> backup GC)', () => {
  const dir = makeTmp();
  const root = dir;
  const sessionsDir = path.join(root, 'argent-host/data/sessions');
  const fp = path.join(sessionsDir, 's_gov/frames.jsonl');
  writeFrames(fp, [
    { seq: 1, type: 'assistant', text: '核心结论', reasoning: '思考内容'.repeat(400) },
  ], 72 * 3600_000);

  const dryRes = runAtlasGovernance({ root, apply: false, pass: 'all', census: true });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.passes.frames.lastRun.eligibleReasoning, 1);
  assert.equal(dryRes.passes.frames.lastRun.appliedCount, 0);
  for (const pName of ['frames', 'indexes', 'tiers', 'facts']) {
    assert.ok(dryRes.passes[pName], `expected pass ${pName} in dryRes`);
    assert.equal(dryRes.passes[pName].ok, true);
    assert.ok(['healthy', 'pending_phase'].includes(dryRes.passes[pName].status));
  }

  const applyRes = runAtlasGovernance({ root, apply: true, pass: 'frames', census: true, gcHours: 0 });
  assert.equal(applyRes.ok, true);
  assert.equal(applyRes.dryRun, false);
  assert.equal(applyRes.passes.frames.lastRun.appliedCount, 1);
  assert.equal(applyRes.passes.frames.lastRun.foldedReasoningFrames, 1);
  assert.equal(applyRes.passes.frames.integrity.ok, true);
  assert.equal(applyRes.passes.frames.backupGc.cleaned, 1);

  const healthFile = path.join(root, 'argent-data/atlas-governance/health.json');
  assert.equal(fs.existsSync(healthFile), true);
  const parsed = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
  assert.equal(parsed.component, 'atlas-memory-governance');
  assert.equal(parsed.ok, true);
});
