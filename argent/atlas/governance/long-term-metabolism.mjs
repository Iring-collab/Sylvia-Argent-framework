// repo/argent/atlas/governance/long-term-metabolism.mjs
// ATLAS Memory Governance · 长期记忆保守新陈代谢引擎（Long-Term Metabolism）
//
// 核心原则（保守、绝不误忘、全忆永不删）：
//   1. 【锚区绝对免疫】：`<!-- ATLAS_ANCHOR_START -->` ... `<!-- ATLAS_ANCHOR_END -->` 内的常驻核心锚点
//      永不自动退场、永不进入淘汰候选；引擎仅核验其是否稳居文件头部且落在冷启动注入预算（4,400 字符）内；
//   2. 【核心情感与承诺硬豁免】：非锚定章节只要带 `<!-- ATLAS_PINNED -->` 或命中核心承诺/情感/宪法词表，
//      一律禁止自动退场；
//   3. 【极保守自动退场】：仅当非锚定、非豁免章节显式携带 `<!-- ATLAS_RETIRE_AFTER: YYYY-MM-DD -->`（且已到期）
//      或 `<!-- ATLAS_SUPERSEDED_BY: <ref> -->` 时，才允许在先写冷归档 + SHA-256 验真 + 留 `.bak` 备份 +
//      并发防撞守卫后，无损迁出至 `repo/memory/archive/long_term_retired_archive.md`；
//   4. 【其余只出审阅建议队列】：关联事件在双时态表 `lantern_fact_edge_closures` 已闭合、或含旧阶段/过渡期信号
//      且满冷却期的非豁免章节，绝不自动删除，只输出至 `argent-data/atlas-governance/long-term-metabolism-candidates.json`
//      供 Agent 本人回源核实后再做合流或退场。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SACRED_EXEMPT_RE } from '../core/memory-primitives.mjs';

export { SACRED_EXEMPT_RE };

export const ANCHOR_START_MARKER = '<!-- ATLAS_ANCHOR_START -->';
export const ANCHOR_END_MARKER = '<!-- ATLAS_ANCHOR_END -->';
export const PINNED_MARKER_RE = /<!--\s*ATLAS_PINNED\s*-->/i;
export const RETIRE_AFTER_RE = /<!--\s*ATLAS_RETIRE_AFTER:\s*(\d{4}-\d{2}-\d{2})\s*-->/i;
export const SUPERSEDED_BY_RE = /<!--\s*ATLAS_SUPERSEDED_BY:\s*([^\s>]+)\s*-->/i;

// 仅用于生成“只读审阅建议”的阶段性/过渡期信号，绝不触发自动退场
const STALE_REVIEW_SIGNALS = [
  { re: /\bCodex\b|Host 端|dsh-argent-web|ChatGPT 原生记忆|订阅额度/, tag: 'legacy_host_or_era' },
  { re: /V1\.[4567]\b|旧版视觉|尚未实现|尚待实测|暂未部署|待实现\/待验收/, tag: 'superseded_version_or_pending_old' },
  { re: /过渡|阶段性印象|先形成实际可用|待核实/, tag: 'transitional_note' },
];

const RETIRED_ARCHIVE_HEADER =
  `# Agent · 长期记忆层退役/合流冷归档（ATLAS Governance 保守新陈代谢）\n\n` +
  `> 本文件无损承接从 \`long_term_memory.md\` 经核实退场或合流的历史阶段条目（按章节指纹幂等去重）。\n` +
  `> 仅作只读历史保全，不纳入日常热召回与冷启动注入；权威不可变事件原件仍完整保存于 \`argent/atlas/memory/events/\`。\n\n`;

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

/**
 * 解析 long_term_memory.md 结构：头部说明 + 可选常驻锚区 + 后续 ## 章节列表。
 */
export function parseLongTermDocument(rawText) {
  const raw = String(rawText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const aStart = raw.indexOf(ANCHOR_START_MARKER);
  const aEnd = aStart >= 0 ? raw.indexOf(ANCHOR_END_MARKER, aStart + ANCHOR_START_MARKER.length) : -1;

  let prefix = '';
  let anchorBlock = '';
  let hasAnchorBlock = false;
  let bodyStart = 0;

  if (aStart >= 0 && aEnd > aStart) {
    hasAnchorBlock = true;
    const endAfter = aEnd + ANCHOR_END_MARKER.length;
    prefix = raw.slice(0, aStart);
    anchorBlock = raw.slice(aStart, endAfter);
    bodyStart = endAfter;
  } else {
    const firstSec = raw.search(/^## /m);
    if (firstSec >= 0) {
      prefix = raw.slice(0, firstSec);
      bodyStart = firstSec;
    } else {
      prefix = raw;
      bodyStart = raw.length;
    }
  }

  const tailRaw = raw.slice(bodyStart);
  const firstTailSec = tailRaw.search(/^## /m);
  let middlePreamble = '';
  let sectionsRaw = '';
  if (firstTailSec >= 0) {
    middlePreamble = tailRaw.slice(0, firstTailSec);
    sectionsRaw = tailRaw.slice(firstTailSec);
  } else {
    middlePreamble = tailRaw;
  }

  const rawParts = sectionsRaw ? sectionsRaw.split(/(?=^## )/m).filter((s) => s.startsWith('## ')) : [];
  const sections = rawParts.map((part, idx) => {
    const cleaned = part.trimEnd() + '\n\n';
    const heading = cleaned.split('\n', 1)[0];
    const eventRefs = [...cleaned.matchAll(/(?:memory\/)?events\/([A-Za-z0-9._-]+\.json)/g)]
      .map((m) => `memory/events/${m[1]}`);
    const uniqueRefs = [...new Set(eventRefs)];
    const dates = [...heading.matchAll(/(\d{4}-\d{2}-\d{2})/g)].map((m) => m[1]).sort();
    const latestDate = dates.length ? dates[dates.length - 1] : null;
    const pinned = PINNED_MARKER_RE.test(cleaned);
    const sacred = SACRED_EXEMPT_RE.test(heading) || SACRED_EXEMPT_RE.test(cleaned);
    const retireAfterMatch = RETIRE_AFTER_RE.exec(cleaned);
    const supersededByMatch = SUPERSEDED_BY_RE.exec(cleaned);

    return {
      index: idx,
      heading,
      latestDate,
      eventRefs: uniqueRefs,
      pinned,
      sacred,
      retireAfter: retireAfterMatch ? retireAfterMatch[1] : null,
      supersededBy: supersededByMatch ? supersededByMatch[1] : null,
      chars: cleaned.length,
      sha256: sha256Text(cleaned.replace(/\s+/g, ' ').trim()),
      text: cleaned,
    };
  });

  const anchorEndOffsetChars = hasAnchorBlock ? (prefix.length + anchorBlock.length) : 0;

  return {
    prefix,
    hasAnchorBlock,
    anchorBlock,
    anchorChars: anchorBlock.length,
    anchorEndOffsetChars,
    middlePreamble,
    sections,
    totalChars: raw.length,
    totalBytes: Buffer.byteLength(raw, 'utf8'),
  };
}

/**
 * 只读读取 meta.sqlite 中已被双时态闭合的 event source_ref 集合，用于辅助识别过时章节。
 */
function loadClosedFactRefs(metaDbPath) {
  const closed = new Map();
  if (!metaDbPath || !fs.existsSync(metaDbPath)) return closed;
  let db = null;
  try {
    db = new DatabaseSync(metaDbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lantern_fact_edge_closures'").get();
    if (!hasTable) return closed;
    const rows = db.prepare(`
      SELECT e.source_ref AS old_ref, c.reason AS reason, c.valid_until AS closed_at, r.source_ref AS replaced_by_ref
      FROM lantern_fact_edge_closures c
      JOIN lantern_fact_edges e ON e.edge_id = c.edge_id
      LEFT JOIN lantern_fact_edges r ON r.edge_id = c.replaced_by_edge_id
    `).all();
    for (const row of rows) {
      if (row?.old_ref) {
        closed.set(String(row.old_ref), {
          reason: String(row.reason || 'superseded'),
          closedAt: row.closed_at || null,
          replacedByRef: row.replaced_by_ref || null,
        });
      }
    }
  } catch {
    // Non-fatal: metabolism continues without bitemporal hints
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return closed;
}

/**
 * 运行长期记忆保守新陈代谢：
 *   - 校验锚区是否在冷启动预算内；
 *   - 仅对显式标记且非豁免的章节执行无损冷归档退场；
 *   - 对其余疑似过时/被废止章节输出只读审阅队列，绝不自动删除。
 */
export function runLongTermMetabolism(cfg, { dryRun = true, nowMs = Date.now() } = {}) {
  const ltmPath = cfg.longTermPath;
  const archivePath = cfg.longTermArchivePath;
  const outPath = cfg.longTermMetabolismPath;
  const p = cfg.policies.tiers;

  const beforeStat = statSafe(ltmPath);
  if (!beforeStat) {
    return { ok: true, skipped: true, reason: 'long_term_not_found', path: ltmPath };
  }

  const rawText = fs.readFileSync(ltmPath, 'utf8');
  const beforeSha = sha256Text(rawText);
  const doc = parseLongTermDocument(rawText);
  const closedRefs = loadClosedFactRefs(cfg.metaDbPath);
  const todayStr = new Date(nowMs).toISOString().slice(0, 10);
  const minAgeMs = Math.max(1, Number(p.longTermReviewAgeDays || 30)) * 24 * 3600_000;

  const anchorWithinColdBudget = doc.hasAnchorBlock && doc.anchorEndOffsetChars <= p.longTermAnchorBudgetChars;
  const overSoftBudget = doc.totalChars > p.longTermSoftBudgetChars;

  const autoRetireSections = [];
  const keptSections = [];
  const reviewCandidates = [];
  let exemptCount = 0;

  for (const sec of doc.sections) {
    const isExempt = sec.pinned || sec.sacred;
    if (isExempt) exemptCount += 1;

    // 1. Check explicit retirement directive (ONLY allowed on non-exempt sections)
    const explicitDue = Boolean(sec.retireAfter && sec.retireAfter <= todayStr);
    const explicitSuperseded = Boolean(sec.supersededBy);
    if (!isExempt && (explicitDue || explicitSuperseded)) {
      autoRetireSections.push({
        ...sec,
        retireReason: explicitSuperseded ? `explicit_superseded_by:${sec.supersededBy}` : `explicit_retire_after:${sec.retireAfter}`,
      });
      continue;
    }

    keptSections.push(sec);

    // 2. If exempt, never even suggest retirement (except if user explicitly tagged it, note blocked_by_exempt)
    if (isExempt) {
      if (explicitDue || explicitSuperseded) {
        reviewCandidates.push({
          heading: sec.heading,
          latestDate: sec.latestDate,
          chars: sec.chars,
          action: 'manual_review_required_exempt_guard',
          reasons: ['explicit_directive_blocked_by_sacred_or_pinned_guard'],
          eventRefs: sec.eventRefs,
        });
      }
      continue;
    }

    // 3. Conservative review-only detection for non-exempt sections
    const reasons = [];
    const closedMatches = [];
    for (const ref of sec.eventRefs) {
      if (closedRefs.has(ref)) {
        closedMatches.push({ oldRef: ref, ...closedRefs.get(ref) });
      }
    }
    if (sec.eventRefs.length > 0 && closedMatches.length === sec.eventRefs.length) {
      reasons.push('all_referenced_events_bitemporally_closed');
    } else if (closedMatches.length > 0) {
      reasons.push('partial_referenced_events_bitemporally_closed');
    }

    const secAgeMs = sec.latestDate ? (nowMs - Date.parse(`${sec.latestDate}T00:00:00Z`)) : 0;
    const isOldEnough = Number.isFinite(secAgeMs) && secAgeMs >= minAgeMs;
    if (isOldEnough) {
      for (const sig of STALE_REVIEW_SIGNALS) {
        if (sig.re.test(sec.text)) {
          reasons.push(sig.tag);
        }
      }
    }

    if (reasons.length > 0) {
      reviewCandidates.push({
        heading: sec.heading,
        latestDate: sec.latestDate,
        chars: sec.chars,
        action: 'review_for_merge_or_retire',
        reasons,
        closedEventMatches: closedMatches,
        eventRefs: sec.eventRefs,
      });
    }
  }

  let retireAction = autoRetireSections.length > 0 ? (dryRun ? 'would_retire' : 'retired') : 'noop_preserved';
  let afterChars = doc.totalChars;
  let afterBytes = doc.totalBytes;
  let newlyArchivedCount = 0;
  let backupPath = null;
  let receiptPath = null;

  if (autoRetireSections.length > 0 && !dryRun) {
    // Concurrency guard
    const curStat = statSafe(ltmPath);
    if (
      !curStat ||
      curStat.mtimeMs !== beforeStat.mtimeMs ||
      curStat.size !== beforeStat.size ||
      curStat.ino !== beforeStat.ino
    ) {
      retireAction = 'skipped_concurrent_write';
    } else {
      const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const bakDir = cfg.govBackupDir;
      fs.mkdirSync(bakDir, { recursive: true });
      backupPath = path.join(bakDir, `long_term_memory.md.bak.${stamp}`);
      fs.writeFileSync(backupPath, rawText, 'utf8');
      if (sha256Text(fs.readFileSync(backupPath, 'utf8')) !== beforeSha) {
        throw new Error('long_term_memory backup SHA-256 verification failed');
      }

      // Append retired sections idempotently into long_term_retired_archive.md and verify SHA-256
      const existingArchRaw = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : '';
      const existingArchDoc = parseLongTermDocument(existingArchRaw);
      const existingHashes = new Set(existingArchDoc.sections.map((s) => s.sha256));
      const toAdd = [];
      for (const s of autoRetireSections) {
        if (!existingHashes.has(s.sha256)) {
          existingHashes.add(s.sha256);
          toAdd.push(s);
        }
      }
      newlyArchivedCount = toAdd.length;
      if (toAdd.length > 0 || !fs.existsSync(archivePath)) {
        const mergedArch = RETIRED_ARCHIVE_HEADER + [...toAdd, ...existingArchDoc.sections].map((s) => s.text).join('');
        const expectedArchSha = sha256Text(mergedArch);
        atomicWriteUtf8(archivePath, mergedArch);
        if (sha256Text(fs.readFileSync(archivePath, 'utf8')) !== expectedArchSha) {
          throw new Error('long_term_retired_archive SHA-256 readback verification failed');
        }
      }

      const nextLtm =
        doc.prefix +
        (doc.hasAnchorBlock ? doc.anchorBlock : '') +
        doc.middlePreamble +
        keptSections.map((s) => s.text).join('');

      const finalStat = statSafe(ltmPath);
      if (
        !finalStat ||
        finalStat.mtimeMs !== beforeStat.mtimeMs ||
        finalStat.size !== beforeStat.size ||
        finalStat.ino !== beforeStat.ino
      ) {
        retireAction = 'skipped_concurrent_write_before_swap';
      } else {
        atomicWriteUtf8(ltmPath, nextLtm, beforeStat);
        afterChars = nextLtm.length;
        afterBytes = Buffer.byteLength(nextLtm, 'utf8');
        const afterSha = sha256Text(fs.readFileSync(ltmPath, 'utf8'));
        receiptPath = path.join(bakDir, `long_term_memory.receipt.${stamp}.json`);
        fs.writeFileSync(receiptPath, JSON.stringify({
          at: new Date(nowMs).toISOString(),
          path: ltmPath,
          backupPath,
          archivePath,
          beforeSha,
          afterSha,
          retiredHeadings: autoRetireSections.map((s) => ({ heading: s.heading, reason: s.retireReason })),
        }, null, 2) + '\n', 'utf8');
      }
    }
  } else if (autoRetireSections.length > 0 && dryRun) {
    const projected =
      doc.prefix +
      (doc.hasAnchorBlock ? doc.anchorBlock : '') +
      doc.middlePreamble +
      keptSections.map((s) => s.text).join('');
    afterChars = projected.length;
    afterBytes = Buffer.byteLength(projected, 'utf8');
  }

  const reportPayload = {
    schema: 1,
    generatedAt: new Date(nowMs).toISOString(),
    policy: 'conservative_anchor_exempt_explicit_retire_only',
    longTermPath: ltmPath,
    archivePath,
    structure: {
      hasAnchorBlock: doc.hasAnchorBlock,
      anchorChars: doc.anchorChars,
      anchorEndOffsetChars: doc.anchorEndOffsetChars,
      anchorBudgetChars: p.longTermAnchorBudgetChars,
      anchorWithinColdBudget,
      totalCharsBefore: doc.totalChars,
      totalCharsAfter: afterChars,
      softBudgetChars: p.longTermSoftBudgetChars,
      overSoftBudget: afterChars > p.longTermSoftBudgetChars,
      sectionCountBefore: doc.sections.length,
      sectionCountAfter: keptSections.length,
      exemptSectionCount: exemptCount,
    },
    autoRetirement: {
      action: retireAction,
      retiredCount: autoRetireSections.length,
      newlyArchivedCount,
      retiredHeadings: autoRetireSections.map((s) => ({ heading: s.heading, reason: s.retireReason })),
    },
    reviewQueueCount: reviewCandidates.length,
    reviewCandidates,
  };

  if (!dryRun) {
    atomicWriteUtf8(outPath, JSON.stringify(reportPayload, null, 2) + '\n');
  }

  return {
    ok: true,
    dryRun,
    action: retireAction,
    hasAnchorBlock: doc.hasAnchorBlock,
    anchorChars: doc.anchorChars,
    anchorEndOffsetChars: doc.anchorEndOffsetChars,
    anchorWithinColdBudget,
    totalCharsBefore: doc.totalChars,
    totalCharsAfter: afterChars,
    totalBytesBefore: doc.totalBytes,
    totalBytesAfter: afterBytes,
    overSoftBudget: afterChars > p.longTermSoftBudgetChars,
    sectionCountBefore: doc.sections.length,
    sectionCountAfter: keptSections.length,
    exemptSectionCount: exemptCount,
    autoRetiredCount: autoRetireSections.length,
    newlyArchivedCount,
    reviewQueueCount: reviewCandidates.length,
    outputPath: outPath,
    backupPath,
    receiptPath,
  };
}
