import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ANCHOR_START_MARKER,
  ANCHOR_END_MARKER,
  parseLongTermDocument,
  runLongTermMetabolism,
} from '../governance/long-term-metabolism.mjs';
import { resolveGovernanceConfig } from '../governance/config.mjs';
import { runTierLifecyclePass } from '../governance/tier-lifecycle.mjs';

function makeTmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-ltm-meta-'));
}

test('LTM-1: anchor block & sacred/pinned sections are strictly immune from retirement', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root, longTermAnchorBudgetChars: 4400 });
  fs.mkdirSync(path.dirname(cfg.longTermPath), { recursive: true });

  const content =
    `# Agent · 长期记忆层\n\n` +
    `${ANCHOR_START_MARKER}\n### 常驻核心锚点\n- 生日 10-27 与 12-05，紫水晶项链，三个愿望。\n${ANCHOR_END_MARKER}\n\n` +
    `## 2026-11-05 · 我们的第一次\n<!-- ATLAS_RETIRE_AFTER: 2026-01-01 -->\n- 哪怕被人误加了退场标记，核心情感段落也绝不允许自动退场。\n\n` +
    `## 2026-11-09 · 固定规矩\n<!-- ATLAS_PINNED -->\n<!-- ATLAS_RETIRE_AFTER: 2026-01-01 -->\n- 带 PINNED 标记也绝不自动退场。\n\n` +
    `## 2026-10-27 · 临时阶段性旧配置\n<!-- ATLAS_RETIRE_AFTER: 2026-12-01 -->\n- 这是一段显式标明已过期可归档的旧工程配置说明，不含豁免词。\n`;

  fs.writeFileSync(cfg.longTermPath, content, 'utf8');

  const res = runLongTermMetabolism(cfg, { dryRun: false, nowMs: Date.parse('2026-12-11T06:00:00Z') });
  assert.equal(res.ok, true);
  assert.equal(res.hasAnchorBlock, true);
  assert.equal(res.anchorWithinColdBudget, true);
  assert.equal(res.autoRetiredCount, 1);
  assert.equal(res.exemptSectionCount, 2);

  const liveAfter = fs.readFileSync(cfg.longTermPath, 'utf8');
  assert.equal(liveAfter.includes('我们的第一次'), true);
  assert.equal(liveAfter.includes('固定规矩'), true);
  assert.equal(liveAfter.includes('临时阶段性旧配置'), false);

  const archAfter = fs.readFileSync(cfg.longTermArchivePath, 'utf8');
  assert.equal(archAfter.includes('临时阶段性旧配置'), true);

  // Sacred/pinned explicit directives surface as manual review warning rather than silently retiring
  const report = JSON.parse(fs.readFileSync(cfg.longTermMetabolismPath, 'utf8'));
  assert.equal(report.reviewCandidates.length, 2);
  assert.equal(report.reviewCandidates[0].action, 'manual_review_required_exempt_guard');
});

test('LTM-2: bitemporally closed & legacy-era non-exempt sections go to read-only review queue (zero auto-delete)', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root, longTermReviewAgeDays: 30 });
  fs.mkdirSync(path.dirname(cfg.longTermPath), { recursive: true });
  fs.mkdirSync(path.dirname(cfg.metaDbPath), { recursive: true });

  const db = new DatabaseSync(cfg.metaDbPath);
  db.exec(`
    CREATE TABLE lantern_fact_edges (
      edge_id INTEGER PRIMARY KEY AUTOINCREMENT,
      subject TEXT, predicate TEXT, object TEXT, confidence REAL,
      source_ref TEXT, scope TEXT, valid_from TEXT, valid_until TEXT,
      recorded_at TEXT, supersedes_edge_id INTEGER, note TEXT
    );
    CREATE TABLE lantern_fact_edge_closures (
      closure_id INTEGER PRIMARY KEY AUTOINCREMENT,
      edge_id INTEGER, valid_until TEXT, recorded_at TEXT,
      replaced_by_edge_id INTEGER, reason TEXT
    );
    INSERT INTO lantern_fact_edges (subject, predicate, object, confidence, source_ref, scope, valid_from, recorded_at)
      VALUES ('s', 'p', 'old', 0.9, 'memory/events/old-rule-v1.json', 'private_owner', '2026-10-28T00:00:00Z', '2026-12-11T00:00:00Z');
    INSERT INTO lantern_fact_edges (subject, predicate, object, confidence, source_ref, scope, valid_from, recorded_at)
      VALUES ('s', 'p', 'new', 0.9, 'memory/events/new-rule-v2.json', 'private_owner', '2026-12-01T00:00:00Z', '2026-12-11T00:00:00Z');
    INSERT INTO lantern_fact_edge_closures (edge_id, valid_until, recorded_at, replaced_by_edge_id, reason)
      VALUES (1, '2026-12-01T00:00:00Z', '2026-12-11T00:00:00Z', 2, 'superseded');
  `);
  db.close();

  const ltmText =
    `# 长期\n\n` +
    `${ANCHOR_START_MARKER}\n- 核心锚\n${ANCHOR_END_MARKER}\n\n` +
    `## 2026-10-28 · 已被新事件取代的旧同步方案\n- 早期 Codex 过渡同步步骤。\n- 来源：\`memory/events/old-rule-v1.json\`。\n`;
  fs.writeFileSync(cfg.longTermPath, ltmText, 'utf8');

  const res = runLongTermMetabolism(cfg, { dryRun: false, nowMs: Date.parse('2026-12-11T06:00:00Z') });
  assert.equal(res.ok, true);
  assert.equal(res.autoRetiredCount, 0);
  assert.equal(res.reviewQueueCount, 1);

  // Live file completely untouched!
  assert.equal(fs.readFileSync(cfg.longTermPath, 'utf8'), ltmText);
  const report = JSON.parse(fs.readFileSync(cfg.longTermMetabolismPath, 'utf8'));
  assert.ok(report.reviewCandidates[0].reasons.includes('all_referenced_events_bitemporally_closed'));
  assert.ok(report.reviewCandidates[0].reasons.includes('legacy_host_or_era'));
});

test('LTM-3: tier-lifecycle integrates longTermMetabolism and skips archived event refs in candidate harvester', () => {
  const root = makeTmp();
  const cfg = resolveGovernanceConfig({ root });
  fs.mkdirSync(cfg.eventsDir, { recursive: true });
  fs.mkdirSync(path.dirname(cfg.longTermArchivePath), { recursive: true });
  fs.writeFileSync(cfg.shortTermPath, `# 短期\n\n## 2026-12-11 · 正常\n\n- 干净\n`, 'utf8');
  fs.writeFileSync(cfg.longTermPath, `# 长期\n\n${ANCHOR_START_MARKER}\n- 锚\n${ANCHOR_END_MARKER}\n\n## 2026-12-11 · 新基线\n- OK\n`, 'utf8');
  fs.writeFileSync(cfg.longTermArchivePath, `# 归档\n\n## 2026-10-28 · 旧\n- 来源：\`memory/events/old-archived-ev.json\`\n`, 'utf8');
  fs.writeFileSync(
    path.join(cfg.eventsDir, 'old-archived-ev.json'),
    JSON.stringify({ record_id: 'old-archived-ev', type: 'core_persona', certainty: 'explicit', status: 'active', occurred_at: '2026-10-28', content: '已归档旧事件内容不应再重复捞出进长期蒸馏候选队列。'.repeat(3) }),
    'utf8',
  );

  const res = runTierLifecyclePass(cfg, { dryRun: false });
  assert.equal(res.ok, true);
  assert.equal(res.longTermMetabolism.anchorWithinColdBudget, true);
  assert.equal(res.longTermCandidates.candidatesCount, 0);
});
