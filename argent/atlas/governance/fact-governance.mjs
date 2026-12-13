// repo/argent/atlas/governance/fact-governance.mjs
// ATLAS Memory Governance · Pass 4: 不可变事件修订链 → LANTERN 双时态事实边喂活 + 跨端重复事件簇审计
//
// 安全红线：
//   1. 严格只读 `argent/atlas/memory/events/*.json` 与 `supersession_adjudications.json`，绝不修改或删除任何不可变事件原件；
//   2. 严格遵守 `lantern_fact_edges` / `lantern_fact_edge_closures` append-only 触发器（只 INSERT，绝不 UPDATE/DELETE），
//      按 `source_ref` 100% 幂等去重；尊重 `void_supersessions` 排除列表；
//   3. 保守默认 `scope = 'private_owner'`，遵循 AEGIS 隐私围栏，绝不将私密事件误标为 `shared_non_sensitive`；
//   4. 跨端精确/近重复事件只落盘只读旁路簇报告 `argent-data/atlas-governance/event-dedupe-clusters.json`。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { classifyMemoryPrimitives } from '../core/memory-primitives.mjs';

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

function atomicWriteJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function normalizeEventId(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  s = s.replace(/^(?:argent\/atlas\/)?memory\/events\//, '');
  s = s.replace(/^events\//, '');
  s = s.replace(/\.json$/i, '');
  return s || null;
}

function extractSupersedesList(ev) {
  const out = [];
  const raw = ev?.supersedes;
  if (typeof raw === 'string') {
    const id = normalizeEventId(raw);
    if (id) out.push(id);
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      const id = normalizeEventId(item);
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

function normalizeTimestamp(ev, fallbackIso) {
  const raw = String(ev?.occurred_at || ev?.recorded_at || ev?.date || '').trim();
  if (!raw) return fallbackIso;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T00:00:00Z`;
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  return fallbackIso;
}

function summarizeEventObject(ev) {
  const text = String(ev?.summary || ev?.content || '').replace(/\s+/g, ' ').trim();
  return text.slice(0, 240) || String(ev?.record_id || ev?.id || 'event');
}

function loadVoidSupersessions(adjudicationsPath) {
  const voids = new Set();
  if (!adjudicationsPath || !fs.existsSync(adjudicationsPath)) return voids;
  try {
    const data = JSON.parse(fs.readFileSync(adjudicationsPath, 'utf8'));
    if (Array.isArray(data?.void_supersessions)) {
      for (const v of data.void_supersessions) {
        const fromId = normalizeEventId(v?.from);
        const toId = normalizeEventId(v?.to);
        if (fromId && toId) voids.add(`${fromId}=>${toId}`);
      }
    }
  } catch {}
  return voids;
}

/**
 * 扫描事件目录，提取经裁决过滤的修订链与重复簇（纯只读）。
 */
export function scanEventFactsAndDuplicates(cfg, { nowMs = Date.now() } = {}) {
  const eventsDir = cfg.eventsDir;
  const fallbackIso = new Date(nowMs).toISOString();
  const voidPairs = loadVoidSupersessions(cfg.adjudicationsPath);

  if (!fs.existsSync(eventsDir)) {
    return {
      scannedEvents: 0,
      voidPairsLoaded: voidPairs.size,
      voidPairsSkipped: 0,
      eventsById: new Map(),
      validLinks: [],
      exactDuplicateClusters: [],
      nearDuplicateClusters: [],
    };
  }

  const eventsById = new Map();
  let scannedEvents = 0;

  for (const name of fs.readdirSync(eventsDir)) {
    if (!name.endsWith('.json')) continue;
    const baseId = name.slice(0, -5);
    let ev;
    try {
      ev = JSON.parse(fs.readFileSync(path.join(eventsDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    scannedEvents += 1;
    const id = normalizeEventId(ev.record_id || ev.id || baseId) || baseId;
    eventsById.set(id, {
      id,
      fileName: name,
      sourceRef: `memory/events/${name}`,
      status: String(ev.status || 'active').toLowerCase(),
      type: String(ev.type || 'episode'),
      dateIso: normalizeTimestamp(ev, fallbackIso),
      content: String(ev.content || ''),
      objectText: summarizeEventObject(ev),
      supersedes: extractSupersedesList(ev),
      isDigestBatch: /^(?:dsh|sv)-digest-batch-/.test(baseId),
      primitives: classifyMemoryPrimitives({
        id,
        type: String(ev.type || 'episode'),
        content: String(ev.content || ''),
        mutability: ev.mutability,
        scope_level: ev.scope_level,
        polarity: ev.polarity,
        notApplicableWhen: ev.not_applicable_when || ev.notApplicableWhen,
      }),
    });
  }

  // 1. Collect valid supersession links (newId supersedes oldId)
  const validLinks = [];
  let voidPairsSkipped = 0;
  let missingTargetSkipped = 0;
  let appendOnlyProtectedSkipped = 0;

  for (const ev of eventsById.values()) {
    if (!ev.supersedes.length) continue;
    for (const oldId of ev.supersedes) {
      if (oldId === ev.id) continue;
      if (voidPairs.has(`${ev.id}=>${oldId}`)) {
        voidPairsSkipped += 1;
        continue;
      }
      if (!eventsById.has(oldId)) {
        missingTargetSkipped += 1;
        continue;
      }
      if (eventsById.get(oldId)?.primitives?.mutability === 'append_only') {
        appendOnlyProtectedSkipped += 1;
        continue;
      }
      validLinks.push({ newId: ev.id, oldId });
    }
  }

  // Sort links chronologically by new event timestamp so older links land first
  validLinks.sort((a, b) => {
    const da = eventsById.get(a.newId)?.dateIso || '';
    const db = eventsById.get(b.newId)?.dateIso || '';
    return da.localeCompare(db) || a.oldId.localeCompare(b.oldId) || a.newId.localeCompare(b.newId);
  });

  // 2. Detect exact & near-duplicate non-digest events (read-only audit)
  const exactMap = new Map();
  const nearMap = new Map();

  for (const ev of eventsById.values()) {
    if (ev.isDigestBatch) continue;
    const raw = ev.content.trim();
    if (raw.length < 40) continue;
    const normFull = raw.replace(/\s+/g, ' ');
    const exactHash = sha256Text(normFull);
    if (!exactMap.has(exactHash)) exactMap.set(exactHash, []);
    exactMap.get(exactHash).push(ev);

    const stripped = normFull
      .replace(/[，。！？、；：“”‘’（）【】《》「」『』.,!?;:'"()\[\]{}<>\-—·\s]/g, '')
      .toLowerCase();
    if (stripped.length >= 60) {
      const nearKey = `${ev.dateIso.slice(0, 10)}|${sha256Text(stripped.slice(0, 100)).slice(0, 16)}`;
      if (!nearMap.has(nearKey)) nearMap.set(nearKey, []);
      nearMap.get(nearKey).push(ev);
    }
  }

  const exactDuplicateClusters = [];
  const exactGroupedIds = new Set();
  for (const [hash, list] of exactMap.entries()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.dateIso.localeCompare(b.dateIso) || a.id.localeCompare(b.id));
    for (const x of list) exactGroupedIds.add(x.id);
    exactDuplicateClusters.push({
      kind: 'exact_content',
      hash: hash.slice(0, 16),
      count: list.length,
      canonicalSuggestion: list[0].id,
      members: list.map((x) => ({ id: x.id, date: x.dateIso.slice(0, 10), status: x.status, sourceRef: x.sourceRef })),
      preview: list[0].objectText.slice(0, 140),
    });
  }

  const nearDuplicateClusters = [];
  for (const [key, list] of nearMap.entries()) {
    if (list.length < 2) continue;
    // Skip if all members already belong to an exact duplicate cluster
    if (list.every((x) => exactGroupedIds.has(x.id))) continue;
    list.sort((a, b) => a.dateIso.localeCompare(b.dateIso) || a.id.localeCompare(b.id));
    nearDuplicateClusters.push({
      kind: 'same_day_prefix',
      clusterKey: key,
      count: list.length,
      members: list.map((x) => ({ id: x.id, date: x.dateIso.slice(0, 10), type: x.type, status: x.status, sourceRef: x.sourceRef })),
      preview: list[0].objectText.slice(0, 140),
    });
  }

  exactDuplicateClusters.sort((a, b) => b.count - a.count);
  nearDuplicateClusters.sort((a, b) => b.count - a.count);

  return {
    scannedEvents,
    voidPairsLoaded: voidPairs.size,
    voidPairsSkipped,
    missingTargetSkipped,
    appendOnlyProtectedSkipped,
    eventsById,
    validLinks,
    exactDuplicateClusters,
    nearDuplicateClusters,
  };
}

function findChainRoot(id, supersededByOldMap) {
  // supersededByOldMap maps newId -> first oldId (walk backward to earliest root)
  let cur = id;
  const visited = new Set([cur]);
  while (supersededByOldMap.has(cur)) {
    const prev = supersededByOldMap.get(cur);
    if (!prev || visited.has(prev)) break;
    visited.add(prev);
    cur = prev;
  }
  return cur;
}

export function runFactGovernancePass(cfg, { dryRun = true, nowMs = Date.now() } = {}) {
  const p = cfg.policies.facts;
  const t0 = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const scan = scanEventFactsAndDuplicates(cfg, { nowMs });

  // Build parent map for root grouping
  const firstOldOfNew = new Map();
  for (const link of scan.validLinks) {
    if (!firstOldOfNew.has(link.newId)) firstOldOfNew.set(link.newId, link.oldId);
  }

  // Unique nodes involved in valid supersession links (roots/older nodes first)
  const involvedIds = new Set();
  for (const link of scan.validLinks) {
    involvedIds.add(link.oldId);
    involvedIds.add(link.newId);
  }
  const orderedNodes = [...involvedIds].sort((a, b) => {
    const ea = scan.eventsById.get(a);
    const eb = scan.eventsById.get(b);
    return (ea?.dateIso || '').localeCompare(eb?.dateIso || '') || a.localeCompare(b);
  });

  // Sync into argent-host/data/meta.sqlite lantern_fact_edges (if table exists)
  const metaPath = cfg.metaDbPath;
  let dbState = 'meta_db_missing';
  let existingEdgesCount = 0;
  let existingClosuresCount = 0;
  let plannedEdges = 0;
  let plannedClosures = 0;
  let insertedEdges = 0;
  let insertedClosures = 0;
  let currentActiveEdgesAfter = 0;
  let totalEdgesAfter = 0;
  let totalClosuresAfter = 0;
  let dbError = null;

  if (fs.existsSync(metaPath)) {
    let db = null;
    try {
      db = new DatabaseSync(metaPath, dryRun ? { readOnly: true } : {});
      db.exec(`PRAGMA busy_timeout = ${Math.max(1000, Number(p.busyTimeoutMs) || 5000)};`);
      const hasEdges = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lantern_fact_edges'").get();
      const hasClosures = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lantern_fact_edge_closures'").get();

      if (!hasEdges || !hasClosures) {
        dbState = 'bitemporal_tables_missing';
      } else {
        dbState = 'ready';
        const edgeBySourceRef = new Map();
        const existingRows = db.prepare(
          'SELECT edge_id, source_ref FROM lantern_fact_edges WHERE predicate = ?'
        ).all(p.predicate);
        existingEdgesCount = existingRows.length;
        for (const r of existingRows) {
          edgeBySourceRef.set(String(r.source_ref), Number(r.edge_id));
        }

        const closedEdgeIds = new Set(
          db.prepare('SELECT edge_id FROM lantern_fact_edge_closures').all().map((r) => Number(r.edge_id))
        );
        existingClosuresCount = closedEdgeIds.size;

        if (dryRun) {
          const virtualRefs = new Set(edgeBySourceRef.keys());
          for (const id of orderedNodes) {
            const ev = scan.eventsById.get(id);
            if (!ev) continue;
            if (!virtualRefs.has(ev.sourceRef)) {
              plannedEdges += 1;
              virtualRefs.add(ev.sourceRef);
            }
          }
          const virtualClosed = new Set(closedEdgeIds);
          const plannedOldRefs = new Set();
          for (const link of scan.validLinks) {
            const oldEv = scan.eventsById.get(link.oldId);
            if (!oldEv) continue;
            const existingOldId = edgeBySourceRef.get(oldEv.sourceRef);
            if (existingOldId && virtualClosed.has(existingOldId)) continue;
            if (plannedOldRefs.has(oldEv.sourceRef)) continue;
            plannedOldRefs.add(oldEv.sourceRef);
            plannedClosures += 1;
          }
          totalEdgesAfter = existingEdgesCount + plannedEdges;
          totalClosuresAfter = existingClosuresCount + plannedClosures;
          currentActiveEdgesAfter = Number(
            db.prepare('SELECT COUNT(*) AS n FROM v_lantern_fact_edges_current').get()?.n ?? 0
          );
        } else {
          const cols = db.prepare('PRAGMA table_info(lantern_fact_edges)').all();
          const hasPrimCols = Array.isArray(cols) && cols.some((c) => c.name === 'mutability');
          const insEdge = hasPrimCols
            ? db.prepare(`
              INSERT INTO lantern_fact_edges
                (subject, predicate, object, confidence, source_ref, scope, valid_from, valid_until, recorded_at, supersedes_edge_id, note, mutability, memory_scope, polarity, slot_key, not_applicable_when)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            : db.prepare(`
              INSERT INTO lantern_fact_edges
                (subject, predicate, object, confidence, source_ref, scope, valid_from, valid_until, recorded_at, supersedes_edge_id, note)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
            `);
          const insClosure = db.prepare(`
            INSERT INTO lantern_fact_edge_closures
              (edge_id, valid_until, recorded_at, replaced_by_edge_id, reason)
            VALUES (?, ?, ?, ?, ?)
          `);

          db.exec('BEGIN IMMEDIATE');
          try {
            for (const id of orderedNodes) {
              const ev = scan.eventsById.get(id);
              if (!ev) continue;
              if (edgeBySourceRef.has(ev.sourceRef)) continue;

              const rootId = findChainRoot(id, firstOldOfNew);
              const prevOldId = firstOldOfNew.get(id);
              const prevOldRef = prevOldId ? scan.eventsById.get(prevOldId)?.sourceRef : null;
              const supersedesEdgeId = prevOldRef ? (edgeBySourceRef.get(prevOldRef) ?? null) : null;

              const noteVal = `type=${ev.type};status=${ev.status};managed_by=atlas-memory-governance`;
              const info = hasPrimCols
                ? insEdge.run(
                  `atlas_chain:${rootId}`,
                  p.predicate,
                  ev.objectText,
                  p.minConfidence,
                  ev.sourceRef,
                  p.defaultScope,
                  ev.dateIso,
                  nowIso,
                  supersedesEdgeId,
                  noteVal,
                  ev.primitives?.mutability || 'supersede',
                  ev.primitives?.memoryScope || 'local',
                  ev.primitives?.polarity || 'descriptive',
                  `atlas_chain:${rootId}::${p.predicate}`,
                  ev.notApplicableWhen || null,
                )
                : insEdge.run(
                  `atlas_chain:${rootId}`,
                  p.predicate,
                  ev.objectText,
                  p.minConfidence,
                  ev.sourceRef,
                  p.defaultScope,
                  ev.dateIso,
                  nowIso,
                  supersedesEdgeId,
                  noteVal,
                );
              edgeBySourceRef.set(ev.sourceRef, Number(info.lastInsertRowid));
              insertedEdges += 1;
            }

            for (const link of scan.validLinks) {
              const oldEv = scan.eventsById.get(link.oldId);
              const newEv = scan.eventsById.get(link.newId);
              if (!oldEv || !newEv) continue;
              const oldEdgeId = edgeBySourceRef.get(oldEv.sourceRef);
              const newEdgeId = edgeBySourceRef.get(newEv.sourceRef);
              if (!oldEdgeId || !newEdgeId) continue;
              if (closedEdgeIds.has(oldEdgeId)) continue;

              insClosure.run(
                oldEdgeId,
                newEv.dateIso,
                nowIso,
                newEdgeId,
                `atlas_event_supersedes:${newEv.id}`,
              );
              closedEdgeIds.add(oldEdgeId);
              insertedClosures += 1;
            }

            db.exec('COMMIT');
          } catch (err) {
            try { db.exec('ROLLBACK'); } catch {}
            throw err;
          }

          totalEdgesAfter = Number(db.prepare('SELECT COUNT(*) AS n FROM lantern_fact_edges').get()?.n ?? 0);
          totalClosuresAfter = Number(db.prepare('SELECT COUNT(*) AS n FROM lantern_fact_edge_closures').get()?.n ?? 0);
          currentActiveEdgesAfter = Number(db.prepare('SELECT COUNT(*) AS n FROM v_lantern_fact_edges_current').get()?.n ?? 0);
        }
      }
    } catch (err) {
      dbState = 'db_error';
      dbError = String(err?.message || err);
    } finally {
      if (db) {
        try { db.close(); } catch {}
      }
    }
  }

  // Write read-only dedupe cluster report
  const clusterReport = {
    schema: 1,
    generatedAt: nowIso,
    policy: 'read_only_audit_immutable_events_untouched',
    scannedEvents: scan.scannedEvents,
    exactClusterCount: scan.exactDuplicateClusters.length,
    exactDuplicateExtraEvents: scan.exactDuplicateClusters.reduce((acc, c) => acc + (c.count - 1), 0),
    nearClusterCount: scan.nearDuplicateClusters.length,
    exactClusters: scan.exactDuplicateClusters.slice(0, 100),
    nearClusters: scan.nearDuplicateClusters.slice(0, 100),
  };
  if (!dryRun) {
    atomicWriteJson(cfg.dedupeClustersPath, clusterReport);
  }

  const elapsedMs = Date.now() - t0;
  const ok = !dbError;

  return {
    pass: 'facts',
    ok,
    status: ok ? 'healthy' : 'warning',
    dryRun,
    elapsedMs,
    dbState,
    dbError,
    supersessions: {
      scannedEvents: scan.scannedEvents,
      validLinks: scan.validLinks.length,
      involvedNodes: orderedNodes.length,
      voidPairsLoaded: scan.voidPairsLoaded,
      voidPairsSkipped: scan.voidPairsSkipped,
      missingTargetSkipped: scan.missingTargetSkipped,
      appendOnlyProtectedSkipped: scan.appendOnlyProtectedSkipped || 0,
      existingEdgesBefore: existingEdgesCount,
      existingClosuresBefore: existingClosuresCount,
      plannedEdges,
      plannedClosures,
      insertedEdges,
      insertedClosures,
      totalEdgesAfter,
      totalClosuresAfter,
      currentActiveEdgesAfter,
    },
    duplicates: {
      exactClusterCount: clusterReport.exactClusterCount,
      exactDuplicateExtraEvents: clusterReport.exactDuplicateExtraEvents,
      nearClusterCount: clusterReport.nearClusterCount,
      reportPath: cfg.dedupeClustersPath,
    },
  };
}
