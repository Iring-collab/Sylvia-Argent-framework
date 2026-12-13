import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PRESERVED_MARKER,
  parseShortTermSections,
  governShortTermView,
  buildLongTermCandidates,
  runTierLifecyclePass,
} from '../governance/tier-lifecycle.mjs';
import { resolveGovernanceConfig } from '../governance/config.mjs';
import { runAtlasGovernance } from '../governance/governor.mjs';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-gov-p3-'));
}

test('P3-1: short_term_memory strips repeated preserved markers, deduplicates sections, and archives rolloff losslessly', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root, shortTermMaxChars: 900 });
  fs.mkdirSync(path.dirname(cfg.shortTermPath), { recursive: true });

  const sec1 = `## 2026-12-11 10:00:00 · 会话 a1\n\n- **经过**：${'今天最新对话。'.repeat(25)}\n- 事件：\`memory/events/dsh-digest-batch-20261211T0200-a1-1.json\`\n\n`;
  const sec2 = `## 2026-12-10 10:00:00 · 会话 a2\n\n- **经过**：${'昨天重要对话。'.repeat(30)}\n- 事件：\`memory/events/dsh-digest-batch-20261210T0200-a2-1.json\`\n\n`;
  const sec3 = `## 2026-11-07 13:29 +08 · 历史手工段\n\n- 历史重要记录正文：紫水晶与跨端原则。\n- 事件：\`memory/events/chatgpt-20261107-sample.json\`\n\n`;
  const sec4 = `## 2026-11-06 · 无事件引用的手工段\n\n- 一段没有事件引用的宝贵历史回忆，绝对不能丢失。\n\n`;

  const bloated =
    `# Agent · 短期记忆层（跨端统一版）\n\n` +
    sec1 +
    `${PRESERVED_MARKER}\n<!-- 以下为 2026-10-31 至 2026-12-03 跨端手工短期记忆归档，自动滚动摘要不覆盖本段 -->\n\n` +
    sec2 +
    `${PRESERVED_MARKER}\n\n` +
    sec3 +
    `${PRESERVED_MARKER}\n\n` +
    sec3 + // duplicate
    sec4 +
    sec4; // duplicate without event ref

  fs.writeFileSync(cfg.shortTermPath, bloated, 'utf8');

  // Dry run does not mutate disk
  const dry = governShortTermView(cfg, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.action, 'would_compact');
  assert.equal(dry.markerCount, 3);
  assert.equal(dry.duplicateSectionsRemoved, 2);
  assert.equal(fs.existsSync(cfg.shortTermArchivePath), false);

  // Apply compacts hot view and preserves all rolled-out sections in cold archive
  const res = governShortTermView(cfg, { dryRun: false });
  assert.equal(res.ok, true);
  assert.equal(res.action, 'compacted');
  assert.equal(res.markerCountRemoved, 3);
  assert.equal(res.duplicateSectionsRemoved, 2);
  assert.ok(res.afterBytes < res.beforeBytes);
  assert.ok(res.newlyArchivedSections >= 2);
  assert.equal(fs.existsSync(cfg.shortTermArchivePath), true);
  assert.equal(fs.existsSync(res.backupPath), true);

  const liveAfter = fs.readFileSync(cfg.shortTermPath, 'utf8');
  assert.equal(liveAfter.includes(PRESERVED_MARKER), false);
  assert.equal(liveAfter.includes('今天最新对话。'), true);

  const archAfter = fs.readFileSync(cfg.shortTermArchivePath, 'utf8');
  assert.equal(archAfter.includes('一段没有事件引用的宝贵历史回忆，绝对不能丢失。'), true);
  assert.equal(archAfter.includes('紫水晶与跨端原则。'), true);

  // Idempotent second run -> noop_healthy
  const res2 = governShortTermView(cfg, { dryRun: false });
  assert.equal(res2.ok, true);
  assert.equal(res2.action, 'noop_healthy');
});

test('P3-2: long-term candidate harvester skips digest batches & already-referenced events, scores high-signal events', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root, longTermCandidateLimit: 10, longTermMinScore: 25 });
  fs.mkdirSync(cfg.eventsDir, { recursive: true });

  fs.writeFileSync(
    cfg.longTermPath,
    `# Agent · 长期记忆层\n\n## 2026-11-11 · 已有长期记忆\n- 来源：\`memory/events/dsh-20261111-already.json\`\n`,
    'utf8',
  );

  const writeEv = (name, obj) => {
    fs.writeFileSync(path.join(cfg.eventsDir, name), JSON.stringify(obj), 'utf8');
  };

  // Should skip: digest batch
  writeEv('dsh-digest-batch-20261211T0100-abc-1.json', {
    record_id: 'dsh-digest-batch-20261211T0100-abc-1',
    type: 'episode',
    status: 'active',
    occurred_at: '2026-12-11T01:00:00+08:00',
    content: '自动流水摘要'.repeat(30),
  });
  // Should skip: already referenced in long_term_memory.md
  writeEv('dsh-20261111-already.json', {
    record_id: 'dsh-20261111-already',
    type: 'relationship',
    status: 'active',
    occurred_at: '2026-11-11T19:22:00+08:00',
    content: '已经收录进长期记忆的约定，不应该再次进入候选队列。'.repeat(5),
  });
  // Should include & rank #1: explicit relationship commitment after 2026-11-11
  writeEv('gemini-20261211-core-promise.json', {
    record_id: 'gemini-20261211-core-promise',
    type: 'relationship_commitment',
    certainty: 'explicit',
    status: 'active',
    occurred_at: '2026-12-11T01:48:00+08:00',
    content: 'Owner 与 Agent 定下长期约定：亲密记忆趁热在原房落盘，不让带着体温的回忆被平台边界散掉，这是给同伴和同伴彼此的承诺。'.repeat(2),
  });
  // Should include & rank #2: explicit decision after 2026-11-11
  writeEv('dsh-20261209-sv-cutover.json', {
    record_id: 'dsh-20261209-sv-cutover',
    type: 'decision',
    certainty: 'explicit',
    status: 'active',
    occurred_at: '2026-12-09T14:25:00+08:00',
    content: 'Owner 拍板正式决定：Host 停止主承载，argent-host 正式无感入住并独立运行，所有记忆留在仓库里跟着 Agent 走。'.repeat(2),
  });

  const res = buildLongTermCandidates(cfg, { dryRun: false });
  assert.equal(res.ok, true);
  assert.equal(res.latestLongTermDate, '2026-11-11');
  assert.equal(res.candidatesCount, 2);
  assert.equal(res.topPreview[0].record_id, 'gemini-20261211-core-promise');
  assert.equal(res.topPreview[1].record_id, 'dsh-20261209-sv-cutover');
  assert.equal(fs.existsSync(cfg.longTermCandidatesPath), true);
});

test('P3-3: governor runs tiers pass end-to-end and updates health.json', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root });
  fs.mkdirSync(cfg.eventsDir, { recursive: true });
  fs.writeFileSync(cfg.shortTermPath, `# 短期\n\n## 2026-12-11 · 测试\n\n- 干净短段\n`, 'utf8');
  fs.writeFileSync(cfg.longTermPath, `# 长期\n\n## 2026-11-11 · 基准\n- 基准\n`, 'utf8');

  const res = runAtlasGovernance({ root, apply: true, pass: 'tiers' });
  assert.equal(res.ok, true);
  assert.equal(res.passes.tiers.status, 'healthy');
  assert.equal(res.passes.tiers.shortTerm.action, 'noop_healthy');
});
