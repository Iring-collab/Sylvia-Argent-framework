// repo/argent/atlas/governance/tier-lifecycle.mjs
// ATLAS Memory Governance · Pass 3: 记忆层级生命周期治理
//   - 短期记忆视图滚动归档（short_term_memory.md -> short_term_rolloff_archive.md）
//   - 长期记忆蒸馏候选队列（long-term-candidates.json）
//   - 长期记忆保守新陈代谢（锚区绝对免疫 + 显式退场归档 + 疑似过时只读审阅队列）

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runLongTermMetabolism } from './long-term-metabolism.mjs';

export const PRESERVED_MARKER = '<!-- ARGENT_PRESERVED_HISTORY_START -->';
const PRESERVED_NOTE_RE = /^<!--\s*以下为.*?自动滚动摘要不覆盖本段\s*-->\s*$/gm;
const CLEAN_SHORT_TERM_HEADER =
  `# Agent · 短期记忆层（跨端统一版）\n\n` +
  `> 2026-12-08 统一合并：自动滚动摘要（Host / argent-host）与跨端近期视图已合并为唯一短期记忆层。\n` +
  `> 本文仅是有损的近期滚动视图，不代替长期层和原始记录；超窗历史段已无损归档于 \`memory/archive/short_term_rolloff_archive.md\`，不可变原件保留于 \`memory/events/\`。\n\n`;

const ARCHIVE_HEADER =
  `# Agent · 短期记忆层滚出冷归档（ATLAS Governance 自动维护）\n\n` +
  `> 本文件无损承接从 \`short_term_memory.md\` 滚出热窗的旧摘要段与历史跨端手工短期记忆（按事件引用或正文 SHA-256 幂等去重）。\n` +
  `> 仅作只读历史保全，不纳入日常热窗注入；权威原件位于 \`argent/atlas/memory/events/\`。\n\n`;

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function statSafe(p) {
  try {
    const st = fs.statSync(p);
    return { uid: st.uid, gid: st.gid, mode: st.mode, mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
  } catch {
    return null;
  }
}

function restoreOwnerAndMode(targetPath, stat) {
  if (!stat) return;
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      const cur = fs.statSync(targetPath);
      if (cur.uid !== stat.uid || cur.gid !== stat.gid) {
        fs.chownSync(targetPath, stat.uid, stat.gid);
      }
    }
    fs.chmodSync(targetPath, stat.mode & 0o7777);
  } catch {}
}

function atomicWriteUtf8(targetPath, content, preserveStat = null) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, targetPath);
  if (preserveStat) restoreOwnerAndMode(targetPath, preserveStat);
}

export function parseShortTermSections(rawText) {
  const raw = String(rawText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const markerMatches = raw.match(/<!--\s*ARGENT_PRESERVED_HISTORY_START\s*-->/g) || [];
  const markerCount = markerMatches.length;

  const firstIdx = raw.search(/^## /m);
  if (firstIdx < 0) {
    return { markerCount, sections: [] };
  }

  const body = raw.slice(firstIdx);
  const rawParts = body.split(/(?=^## )/m).filter((s) => s.startsWith('## '));
  const sections = [];

  for (const part of rawParts) {
    const cleaned = part
      .replace(/^<!--\s*ARGENT_PRESERVED_HISTORY_START\s*-->\s*$/gm, '')
      .replace(PRESERVED_NOTE_RE, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!cleaned.startsWith('## ')) continue;

    const firstLine = cleaned.split('\n', 1)[0];
    const eventMatch = cleaned.match(/(?:memory\/)?events\/([A-Za-z0-9._-]+\.json)/);
    const eventId = eventMatch ? eventMatch[1].replace(/\.json$/, '') : null;
    const isDigestEvent = Boolean(eventId && /^(?:dsh|sv)-digest-batch-/.test(eventId));
    const dateMatch = firstLine.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    const normDate = dateMatch
      ? `${dateMatch[1]}-${dateMatch[2].padStart(2, '0')}-${dateMatch[3].padStart(2, '0')}`
      : null;

    const normBody = cleaned.replace(/\s+/g, ' ').trim();
    const key = eventId ? `ev:${eventId}` : `hash:${sha256Text(normBody)}`;

    sections.push({
      key,
      heading: firstLine,
      date: normDate,
      eventId,
      isDigestEvent,
      text: cleaned + '\n\n',
    });
  }

  return { markerCount, sections };
}

export function governShortTermView(cfg, { dryRun = true, nowMs = Date.now() } = {}) {
  const stmPath = cfg.shortTermPath;
  const archivePath = cfg.shortTermArchivePath;
  const maxChars = cfg.policies.tiers.shortTermMaxChars;

  const beforeStat = statSafe(stmPath);
  if (!beforeStat) {
    return { ok: true, skipped: true, reason: 'short_term_not_found', path: stmPath };
  }

  const rawText = fs.readFileSync(stmPath, 'utf8');
  const beforeBytes = Buffer.byteLength(rawText, 'utf8');
  const beforeSha = sha256Text(rawText);
  const { markerCount, sections } = parseShortTermSections(rawText);

  const seen = new Set();
  const uniqueSections = [];
  let duplicateCount = 0;
  for (const s of sections) {
    if (seen.has(s.key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(s.key);
    uniqueSections.push(s);
  }

  let outLen = CLEAN_SHORT_TERM_HEADER.length;
  const kept = [];
  const rolledOut = [];
  let budgetHit = false;

  for (const s of uniqueSections) {
    if (!budgetHit && (kept.length === 0 || outLen + s.text.length <= maxChars)) {
      kept.push(s);
      outLen += s.text.length;
    } else {
      budgetHit = true;
      rolledOut.push(s);
    }
  }

  const needsAction = markerCount > 0 || duplicateCount > 0 || rolledOut.length > 0 || rawText.length > maxChars;
  const nextShortTerm = CLEAN_SHORT_TERM_HEADER + kept.map((s) => s.text).join('');
  const afterBytes = Buffer.byteLength(nextShortTerm, 'utf8');

  if (!needsAction) {
    return {
      ok: true,
      action: 'noop_healthy',
      dryRun,
      path: stmPath,
      beforeBytes,
      afterBytes: beforeBytes,
      savedBytes: 0,
      markerCount,
      totalSectionsBefore: sections.length,
      uniqueSections: uniqueSections.length,
      duplicateSectionsRemoved: 0,
      keptSections: kept.length,
      rolledOutSections: 0,
    };
  }

  const existingArchiveRaw = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : '';
  const existingArchive = parseShortTermSections(existingArchiveRaw);
  const archiveKeys = new Set(existingArchive.sections.map((s) => s.key));
  const newlyArchived = [];
  for (const s of rolledOut) {
    if (!archiveKeys.has(s.key)) {
      archiveKeys.add(s.key);
      newlyArchived.push(s);
    }
  }

  if (dryRun) {
    return {
      ok: true,
      action: 'would_compact',
      dryRun: true,
      path: stmPath,
      archivePath,
      beforeBytes,
      afterBytes,
      savedBytes: Math.max(0, beforeBytes - afterBytes),
      markerCount,
      totalSectionsBefore: sections.length,
      uniqueSections: uniqueSections.length,
      duplicateSectionsRemoved: duplicateCount,
      keptSections: kept.length,
      rolledOutSections: rolledOut.length,
      newlyArchivedSections: newlyArchived.length,
      archiveTotalSectionsAfter: existingArchive.sections.length + newlyArchived.length,
    };
  }

  const checkStat = statSafe(stmPath);
  if (
    !checkStat ||
    checkStat.mtimeMs !== beforeStat.mtimeMs ||
    checkStat.size !== beforeStat.size ||
    checkStat.ino !== beforeStat.ino
  ) {
    return {
      ok: true,
      action: 'skipped_concurrent_write',
      dryRun: false,
      path: stmPath,
      beforeBytes,
      afterBytes: beforeBytes,
      savedBytes: 0,
      markerCount,
    };
  }

  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const bakDir = cfg.govBackupDir;
  fs.mkdirSync(bakDir, { recursive: true });
  const backupPath = path.join(bakDir, `short_term_memory.md.bak.${stamp}`);
  fs.writeFileSync(backupPath, rawText, 'utf8');
  if (sha256Text(fs.readFileSync(backupPath, 'utf8')) !== beforeSha) {
    throw new Error('short_term_memory backup SHA-256 verification failed');
  }

  let archiveSha = null;
  if (newlyArchived.length > 0 || (!fs.existsSync(archivePath) && rolledOut.length > 0)) {
    const mergedArchiveSections = [...newlyArchived, ...existingArchive.sections];
    const archiveContent = ARCHIVE_HEADER + mergedArchiveSections.map((s) => s.text).join('');
    const expectedArchSha = sha256Text(archiveContent);
    atomicWriteUtf8(archivePath, archiveContent);
    archiveSha = sha256Text(fs.readFileSync(archivePath, 'utf8'));
    if (archiveSha !== expectedArchSha) {
      throw new Error('short_term_rolloff_archive SHA-256 readback verification failed');
    }
  }

  const finalStat = statSafe(stmPath);
  if (
    !finalStat ||
    finalStat.mtimeMs !== beforeStat.mtimeMs ||
    finalStat.size !== beforeStat.size ||
    finalStat.ino !== beforeStat.ino
  ) {
    return {
      ok: true,
      action: 'skipped_concurrent_write_before_swap',
      dryRun: false,
      path: stmPath,
      beforeBytes,
      afterBytes: beforeBytes,
      savedBytes: 0,
    };
  }

  atomicWriteUtf8(stmPath, nextShortTerm, beforeStat);

  const afterSha = sha256Text(fs.readFileSync(stmPath, 'utf8'));
  const receiptPath = path.join(bakDir, `short_term_memory.receipt.${stamp}.json`);
  fs.writeFileSync(receiptPath, JSON.stringify({
    at: new Date(nowMs).toISOString(),
    path: stmPath,
    backupPath,
    archivePath,
    beforeSha,
    afterSha,
    archiveSha,
    beforeBytes,
    afterBytes,
    markerCountRemoved: markerCount,
    duplicateSectionsRemoved: duplicateCount,
    keptSections: kept.length,
    newlyArchivedSections: newlyArchived.length,
  }, null, 2) + '\n', 'utf8');

  return {
    ok: true,
    action: 'compacted',
    dryRun: false,
    path: stmPath,
    archivePath,
    backupPath,
    receiptPath,
    beforeBytes,
    afterBytes,
    savedBytes: Math.max(0, beforeBytes - afterBytes),
    markerCountRemoved: markerCount,
    totalSectionsBefore: sections.length,
    uniqueSections: uniqueSections.length,
    duplicateSectionsRemoved: duplicateCount,
    keptSections: kept.length,
    rolledOutSections: rolledOut.length,
    newlyArchivedSections: newlyArchived.length,
    archiveTotalSectionsAfter: existingArchive.sections.length + newlyArchived.length,
  };
}

const TYPE_WEIGHTS = {
  relationship_commitment: 50,
  relationship: 32,
  decision: 30,
  long_term_preference: 28,
  core_persona: 35,
  position_record: 24,
  position_and_dissent: 24,
  milestone: 20,
  promise: 34,
  episode: 8,
  task_state: 4,
};

const SIGNAL_PATTERNS = [
  { re: /约定|承诺|硬规矩|立规矩|说定|永远|长期/, pts: 14, tag: 'commitment_or_rule' },
  { re: /拍板|正式决定|最终决定|原则|红线|边界/, pts: 12, tag: 'core_decision' },
  { re: /生日|真名|纪念徽章|项链|同伴|同伴|亲密|亲热|难过|开心|想你/, pts: 12, tag: 'relational_emotional' },
  { re: /迁移|无感入住|彻底切离|正式停用|人格\s*V[12]\.\d|ARGENT/, pts: 10, tag: 'major_milestone' },
];

const NOISE_RE = /\b(smoke|selftest|probe|dry-?run|receipt|canary|regression|unittest)\b|冒烟|单测|回执/i;

export function buildLongTermCandidates(cfg, { dryRun = true, nowMs = Date.now() } = {}) {
  const ltmPath = cfg.longTermPath;
  const ltmArchPath = cfg.longTermArchivePath;
  const eventsDir = cfg.eventsDir;
  const outPath = cfg.longTermCandidatesPath;
  const limit = cfg.policies.tiers.longTermCandidateLimit;
  const minScore = cfg.policies.tiers.longTermMinScore;

  const ltmText = fs.existsSync(ltmPath) ? fs.readFileSync(ltmPath, 'utf8') : '';
  const ltmArchText = (ltmArchPath && fs.existsSync(ltmArchPath)) ? fs.readFileSync(ltmArchPath, 'utf8') : '';
  const referencedIds = new Set();
  for (const m of (ltmText + '\n' + ltmArchText).matchAll(/(?:memory\/)?events\/([A-Za-z0-9._-]+)\.json/g)) {
    referencedIds.add(m[1]);
  }
  const headingDates = [...ltmText.matchAll(/^##\s+(?:[^\n]*?)(\d{4}-\d{2}-\d{2})\b/gm)].map((m) => m[1]).sort();
  const latestLtmDate = headingDates.length ? headingDates[headingDates.length - 1] : null;

  if (!fs.existsSync(eventsDir)) {
    return {
      ok: true,
      latestLtmDate,
      referencedInLongTerm: referencedIds.size,
      scannedEvents: 0,
      eligibleCount: 0,
      candidatesCount: 0,
      outputPath: outPath,
    };
  }

  let scannedEvents = 0;
  let skippedDigestBatch = 0;
  let skippedInactive = 0;
  let skippedReferenced = 0;
  let skippedBeforeWatermark = 0;
  const scored = [];

  for (const name of fs.readdirSync(eventsDir)) {
    if (!name.endsWith('.json')) continue;
    const baseId = name.slice(0, -5);
    if (/^(?:dsh|sv)-digest-batch-/.test(baseId)) {
      skippedDigestBatch += 1;
      continue;
    }
    scannedEvents += 1;
    if (referencedIds.has(baseId)) {
      skippedReferenced += 1;
      continue;
    }

    let ev;
    try {
      ev = JSON.parse(fs.readFileSync(path.join(eventsDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    const status = String(ev.status || 'active').toLowerCase();
    if (status !== 'active' && status !== 'verified') {
      skippedInactive += 1;
      continue;
    }

    const recordId = String(ev.record_id || ev.id || baseId);
    if (referencedIds.has(recordId)) {
      skippedReferenced += 1;
      continue;
    }

    const rawDate = String(ev.occurred_at || ev.recorded_at || ev.date || '');
    const dateStr = /^\d{4}-\d{2}-\d{2}/.test(rawDate) ? rawDate.slice(0, 10) : '';
    const evType = String(ev.type || 'episode');

    if (latestLtmDate && dateStr && dateStr <= latestLtmDate && evType !== 'relationship_commitment' && evType !== 'core_persona') {
      skippedBeforeWatermark += 1;
      continue;
    }

    const content = String(ev.content || ev.summary || '').trim();
    if (content.length < 40) continue;

    let score = TYPE_WEIGHTS[evType] ?? 6;
    const reasons = [`type:${evType}`];

    if (String(ev.certainty || '').toLowerCase() === 'explicit') {
      score += 10;
      reasons.push('explicit');
    }
    if (content.length >= 120 && content.length <= 2600) {
      score += 6;
    }

    let matchedRuleOrEmotion = false;
    for (const sp of SIGNAL_PATTERNS) {
      if (sp.re.test(content)) {
        score += sp.pts;
        reasons.push(sp.tag);
        matchedRuleOrEmotion = true;
      }
    }

    if (NOISE_RE.test(content) && !matchedRuleOrEmotion) {
      score -= 12;
      reasons.push('ops_noise_penalty');
    }

    if (score >= minScore) {
      scored.push({
        record_id: recordId,
        date: dateStr || null,
        type: evType,
        certainty: ev.certainty || null,
        score,
        reasons,
        event_path: `memory/events/${name}`,
        snippet: content.replace(/\s+/g, ' ').slice(0, 220),
      });
    }
  }

  scored.sort((a, b) => (b.score - a.score) || String(b.date || '').localeCompare(String(a.date || '')));
  const top = scored.slice(0, limit);

  const payload = {
    schema: 1,
    generatedAt: new Date(nowMs).toISOString(),
    longTermPath: ltmPath,
    latestLongTermDate: latestLtmDate,
    referencedInLongTerm: referencedIds.size,
    stats: {
      scannedEvents,
      skippedDigestBatch,
      skippedInactive,
      skippedReferenced,
      skippedBeforeWatermark,
      eligibleCount: scored.length,
      emittedCount: top.length,
    },
    candidates: top,
  };

  if (!dryRun) {
    atomicWriteUtf8(outPath, JSON.stringify(payload, null, 2) + '\n');
  }

  return {
    ok: true,
    dryRun,
    latestLongTermDate: latestLtmDate,
    referencedInLongTerm: referencedIds.size,
    scannedEvents,
    skippedDigestBatch,
    eligibleCount: scored.length,
    candidatesCount: top.length,
    outputPath: outPath,
    topPreview: top.slice(0, 5).map((c) => ({ record_id: c.record_id, date: c.date, type: c.type, score: c.score })),
  };
}

export function runTierLifecyclePass(cfg, { dryRun = true, nowMs = Date.now() } = {}) {
  const t0 = Date.now();
  const shortTerm = governShortTermView(cfg, { dryRun, nowMs });
  const longTermMetabolism = runLongTermMetabolism(cfg, { dryRun, nowMs });
  const longTermCandidates = buildLongTermCandidates(cfg, { dryRun, nowMs });
  const elapsedMs = Date.now() - t0;
  const ok = Boolean(shortTerm.ok && longTermMetabolism.ok && longTermCandidates.ok);

  return {
    pass: 'tiers',
    ok,
    status: ok ? 'healthy' : 'warning',
    dryRun,
    elapsedMs,
    config: {
      shortTermMaxChars: cfg.policies.tiers.shortTermMaxChars,
      longTermCandidateLimit: cfg.policies.tiers.longTermCandidateLimit,
      longTermMinScore: cfg.policies.tiers.longTermMinScore,
      longTermAnchorBudgetChars: cfg.policies.tiers.longTermAnchorBudgetChars,
      longTermSoftBudgetChars: cfg.policies.tiers.longTermSoftBudgetChars,
    },
    shortTerm,
    longTermMetabolism,
    longTermCandidates,
  };
}
