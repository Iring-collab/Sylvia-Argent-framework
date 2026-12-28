import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shouldFoldToolPayload, isAlreadyFolded } from '../../silverline/core/tool-digest.mjs';
import { createAtlasToolVault } from '../core/tool-vault.mjs';
import {
  slimSessionFramesFile,
  rollbackSessionFrames,
  slimSessionsDirectory,
} from '../tools/slim-session-tools.mjs';

test('tool-digest preserves errors and short payloads, folds oversized read outputs', () => {
  assert.equal(shouldFoldToolPayload('bash', 'short output').fold, false);
  const errText = 'Error: ENOENT no such file\n' + 'x'.repeat(5000);
  assert.equal(shouldFoldToolPayload('bash', errText, { meta: { ok: false } }).fold, false);
  const bigJson = JSON.stringify({ results: Array.from({ length: 120 }, (_, i) => ({ id: i, text: 'hello'.repeat(10) })) });
  assert.equal(shouldFoldToolPayload('memory_search', bigJson).fold, true);
  assert.equal(isAlreadyFolded('{"_folded":"[SILVERLINE:TOOL_REF atlas:tool:202612p1:s#call=c]"}'), true);
});

test('ATLAS tool-vault roundtrip, dedup, O(1) offset read, and manifest-less fallback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-vault-'));
  const vault = createAtlasToolVault(tmp);
  const payload1 = '原始工具输出正文 A\n'.repeat(400);
  const payload2 = '原始工具输出正文 B\n'.repeat(300);

  const p1 = vault.put({ sessionId: 'sess-1', callId: 'c1', toolName: 'fs_read', content: payload1 });
  assert.ok(p1.ptr.startsWith('atlas:tool:'));
  assert.equal(p1.deduped, false);
  assert.equal(p1.offset, 0);
  assert.ok(p1.compressedLength > 0);

  const p2 = vault.put({ sessionId: 'sess-1', callId: 'c1', toolName: 'fs_read', content: payload1 });
  assert.equal(p2.deduped, true);
  assert.equal(p2.ptr, p1.ptr);

  const p3 = vault.put({ sessionId: 'sess-1', callId: 'c2', toolName: 'bash', content: payload2 });
  assert.ok(p3.offset > 0);

  // Fast O(1) indexed read
  const got1 = vault.get(p1.ptr);
  assert.equal(got1.ok, true);
  assert.equal(got1.record.content, payload1);

  const got2 = vault.get(p3.ptr);
  assert.equal(got2.ok, true);
  assert.equal(got2.record.content, payload2);
  assert.equal(vault.stats().policy, 'lossless_no_autoprune');

  // Remove manifest to verify self-contained full-shard fallback read
  fs.unlinkSync(vault.manifestPath);
  const fallbackGot = vault.get(p3.ptr);
  assert.equal(fallbackGot.ok, true);
  assert.equal(fallbackGot.record.content, payload2);

  vault.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('slimSessionFramesFile dry-run, apply, idempotency, 1:1 seq preservation, and byte-exact rollback', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-slim-'));
  const sessDir = path.join(tmp, 'sessions', 's_demo');
  fs.mkdirSync(sessDir, { recursive: true });
  const framesPath = path.join(sessDir, 'frames.jsonl');
  const vaultDir = path.join(tmp, 'vault');
  const backupDir = path.join(tmp, 'backup');

  const bigOutput = JSON.stringify({ ok: true, hits: Array.from({ length: 150 }, (_, i) => ({ seq: i, body: '内容'.repeat(25) })) });
  const bigArgs = { content: '大段写入参数'.repeat(1200) };
  const frames = [
    { seq: 1, t: 1000, type: 'user', content: '查一下历史日志' },
    { seq: 2, t: 1001, type: 'tool_call', callId: 'call_42', name: 'fs_write', args: bigArgs },
    { seq: 3, t: 1002, type: 'tool_result', callId: 'call_42', name: 'memory_search', ok: true, content: bigOutput },
    { seq: 4, t: 1003, type: 'assistant', content: '查到了。' },
  ];
  const originalRaw = frames.map((f) => JSON.stringify(f)).join('\n') + '\n';
  fs.writeFileSync(framesPath, originalRaw, 'utf8');

  // 1. Directory dry-run makes zero mutations
  const dirDry = slimSessionsDirectory({
    sessionsDir: path.join(tmp, 'sessions'),
    vaultDir,
    backupDir,
    apply: false,
  });
  assert.equal(dirDry.scannedSessions, 1);
  assert.equal(dirDry.totalEligibleFrames, 2);
  assert.equal(dirDry.totalEligibleToolResults, 1);
  assert.equal(dirDry.totalEligibleToolCalls, 1);
  assert.equal(fs.readFileSync(framesPath, 'utf8'), originalRaw);

  // 2. Apply slims frame 2 & 3 while preserving seq 1..4 and allowing lossless vault readback
  const applied = slimSessionFramesFile({ sessionId: 's_demo', framesPath, vaultDir, backupDir, apply: true });
  assert.equal(applied.foldedFrames, 2);
  assert.ok(applied.savedBytes > 10000);

  const afterLines = fs.readFileSync(framesPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(afterLines.map((f) => f.seq), [1, 2, 3, 4]);
  assert.ok(afterLines[1].args._folded.startsWith('[SILVERLINE:TOOL_REF atlas:tool:'));
  assert.ok(afterLines[2].content.startsWith('[SILVERLINE:TOOL_REF atlas:tool:'));

  const vault = createAtlasToolVault(vaultDir);
  const restoredCall = vault.get(afterLines[1].atlasToolPtr);
  assert.equal(restoredCall.ok, true);
  assert.equal(restoredCall.record.content, JSON.stringify(bigArgs));

  const restoredRes = vault.get(afterLines[2].atlasToolPtr);
  assert.equal(restoredRes.ok, true);
  assert.equal(restoredRes.record.content, bigOutput);

  // 3. Second apply is strictly idempotent (0 folded)
  const second = slimSessionFramesFile({ sessionId: 's_demo', framesPath, vaultDir, backupDir, apply: true });
  assert.equal(second.mode, 'apply_noop');
  assert.equal(second.foldedFrames, 0);

  // 4. Rollback restores exact original bytes
  const rb = rollbackSessionFrames(applied.receiptPath);
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(framesPath, 'utf8'), originalRaw);

  vault.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
