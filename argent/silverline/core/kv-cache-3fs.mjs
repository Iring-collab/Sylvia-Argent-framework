// argent/silverline/core/kv-cache-3fs.mjs
// ARGENT SILVERLINE · 3FS Long-TTL Aware KV Cache Attribution, Step-4+ Tail Decay & Hot-Cache Compaction Gate
// Pure zero-dependency module .

import crypto from 'node:crypto';

export const DEFAULT_3FS_HOT_CACHE_WATERMARK = 0.55;
export const DEFAULT_IDLE_COMPACT_MIN_IDLE_MS = 10 * 3600 * 1000;
export const DEFAULT_IDLE_COMPACT_MIN_FRAMES = 40;
export const DEFAULT_STEP_DECAY_START = 4;
export const DEFAULT_STEP_DECAY_INDEX_CHARS = 200;

export const PREFIX_BREAK_REASONS = Object.freeze([
  'first_request',
  'tools_changed',
  'system_prompt_changed',
  'history_tool_result_mutated',
  'history_user_mutated',
  'history_message_mutated',
  'history_truncated_or_compacted',
  'checkpoint_compacted',
]);

const BREAK_REASON_SET = new Set(PREFIX_BREAK_REASONS);

// Note: 'no_local_prefix_change' is strictly a prepared-state observation (logical prefix unchanged on the same
// provider & baseline); it does NOT by itself prove upstream/external causation when wire-level retry rewrites occur.
export const CACHE_DROP_CAUSES = Object.freeze([
  'internal_compaction',
  'internal_prefix_drift',
  'no_local_prefix_change',
  'unknown',
]);

const CACHE_DROP_CAUSE_SET = new Set(CACHE_DROP_CAUSES);

export const BACKGROUND_MEMORY_SECTION_IDS = Object.freeze([
  'argent-short-term',
  'argent-public-scoped-short-term',
  'argent-cross-room',
  'lantern-resonance',
  'argent-hot-threads',
  'argent-proactive-outbox',
  'argent-simmering-draft',
  'argent-cabinet-desk-notes',
]);

const BACKGROUND_MEM_SET = new Set(BACKGROUND_MEMORY_SECTION_IDS);

// Fixed non-sensitive labels so free-form titles (potentially private) are NEVER copied into synthetic index text.
const SAFE_BG_LABELS = Object.freeze({
  'argent-short-term': 'short_term',
  'argent-public-scoped-short-term': 'public_short_term',
  'argent-cross-room': 'cross_room',
  'lantern-resonance': 'resonance',
  'argent-hot-threads': 'hot_threads',
  'argent-proactive-outbox': 'outbox',
  'argent-simmering-draft': 'draft',
  'argent-cabinet-desk-notes': 'cabinet',
});

export const DIRECT_RECALL_SECTION_IDS = Object.freeze([
  'argent-memory-recall',
  'lantern-l0-reflex',
]);

const DIRECT_RECALL_SET = new Set(DIRECT_RECALL_SECTION_IDS);

/**
 * Deterministic fingerprint over BOTH normalized title and text (guards against title-only updates with identical text).
 */
export function hashSectionSnapshot(sec) {
  const title = sec && typeof sec === 'object' ? String(sec.title || '').trim() : '';
  const text = sec && typeof sec === 'object' ? String(sec.text || '') : String(sec || '');
  return crypto.createHash('sha256').update(JSON.stringify([title, text]), 'utf8').digest('hex').slice(0, 16);
}

/** Back-compat helper for plain text callers. */
export function hashSectionContent(text) {
  return hashSectionSnapshot({ title: '', text: String(text || '') });
}

/**
 * Resolve persisted cacheDropCause from a stored powertools record without reverse-order recomputation.
 * Legacy rows without a persisted valid cacheDropCause ALWAYS resolve to 'unknown'.
 */
export function resolvePersistedCacheDropCause(rec) {
  if (!rec || rec.cacheDrop !== true) return null;
  if (typeof rec.cacheDropCause === 'string' && CACHE_DROP_CAUSE_SET.has(rec.cacheDropCause)) {
    return rec.cacheDropCause;
  }
  return 'unknown';
}

/**
 * Observational classification for a live powertools cacheDrop event in store.add().
 * - Returns null when rec.cacheDrop !== true.
 * - First request or wire-level retry transform -> 'unknown'.
 * - Explicit compaction on current request -> 'internal_compaction'.
 * - All comparative classifications (BOTH prefixStable===false AND prefixStable===true) MUST first verify
 *   that prev is on the same non-empty provider AND rec.prevPrefixHash === prev.prefixHash.
 *   Any baseline mismatch (route switch, failed intermediate turn, or wire transform) resolves to 'unknown'.
 * - 'no_local_prefix_change' represents prepared logical prefix stability only (not proof of external causation).
 */
export function classifyCacheDropCause(rec, prev = null) {
  if (!rec || rec.cacheDrop !== true) return null;
  if (rec.isFirstRequest === true) return 'unknown';
  if (rec.wireTransformed === true) return 'unknown';
  if (rec.compacted === true) return 'internal_compaction';
  if (rec.prefixStable !== true && rec.prefixStable !== false) return 'unknown';
  if (!prev || typeof prev !== 'object') return 'unknown';

  const sameProvider = Boolean(prev.provider && rec.provider && prev.provider === rec.provider);
  const baselineAligned = Boolean(
    prev.prefixHash
    && rec.prevPrefixHash
    && prev.prefixHash === rec.prevPrefixHash,
  );
  if (!sameProvider || !baselineAligned) return 'unknown';

  return rec.prefixStable === false ? 'internal_prefix_drift' : 'no_local_prefix_change';
}

/**
 * Normalize optional prefix-stability telemetry metadata (strict enum allowlist, zero prompt/content bytes).
 */
export function normalizePrefixTelemetry(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (typeof raw.prefixStable === 'boolean') out.prefixStable = raw.prefixStable;
  if (typeof raw.compacted === 'boolean') out.compacted = raw.compacted;
  if (typeof raw.isFirstRequest === 'boolean') out.isFirstRequest = raw.isFirstRequest;
  if (typeof raw.wireTransformed === 'boolean') out.wireTransformed = raw.wireTransformed;
  if (Number.isInteger(raw.breakAtIndex) && raw.breakAtIndex >= -1 && raw.breakAtIndex <= 100000) {
    out.breakAtIndex = raw.breakAtIndex;
  }
  if (typeof raw.breakReason === 'string') {
    const br = raw.breakReason.trim();
    if (BREAK_REASON_SET.has(br)) out.breakReason = br;
  }
  if (typeof raw.prefixHash === 'string' && /^[a-f0-9]{6,64}$/i.test(raw.prefixHash.trim())) {
    out.prefixHash = raw.prefixHash.trim().slice(0, 16);
  }
  if (typeof raw.prevPrefixHash === 'string' && /^[a-f0-9]{6,64}$/i.test(raw.prevPrefixHash.trim())) {
    out.prevPrefixHash = raw.prevPrefixHash.trim().slice(0, 16);
  }
  if (typeof raw.wirePrefixHash === 'string' && /^[a-f0-9]{6,64}$/i.test(raw.wirePrefixHash.trim())) {
    out.wirePrefixHash = raw.wirePrefixHash.trim().slice(0, 16);
  }
  if (typeof raw.systemPrefixHash === 'string' && /^[a-f0-9]{6,64}$/i.test(raw.systemPrefixHash.trim())) {
    out.systemPrefixHash = raw.systemPrefixHash.trim().slice(0, 16);
  }
  if (typeof raw.toolsHash === 'string' && /^[a-f0-9]{6,64}$/i.test(raw.toolsHash.trim())) {
    out.toolsHash = raw.toolsHash.trim().slice(0, 16);
  }
  return out;
}

/**
 * 3FS-aware idle/overnight compaction gate (host opts in).
 */
export function evaluateIdleCompactionGate({
  activeTokens = 0,
  budgetTokens = 200000,
  idleMs = 0,
  framesSinceCheckpoint = 0,
  hasUnclosedTools = false,
  hasActiveTurn = false,
  versionMatches = true,
  minIdleMs = DEFAULT_IDLE_COMPACT_MIN_IDLE_MS,
  minFrames = DEFAULT_IDLE_COMPACT_MIN_FRAMES,
  minWatermarkRatio = DEFAULT_3FS_HOT_CACHE_WATERMARK,
} = {}) {
  const safeBudget = Number.isFinite(Number(budgetTokens)) && Number(budgetTokens) > 0
    ? Number(budgetTokens)
    : 200000;
  const safeActive = Number.isFinite(Number(activeTokens)) && Number(activeTokens) >= 0
    ? Number(activeTokens)
    : 0;
  const watermarkRatio = Number((safeActive / safeBudget).toFixed(4));

  if (hasActiveTurn) return { allow: false, reason: 'active_turn_running', watermarkRatio };
  if (!versionMatches) return { allow: false, reason: 'session_version_mismatch', watermarkRatio };
  if (hasUnclosedTools) return { allow: false, reason: 'unclosed_tool_calls', watermarkRatio };
  if (!Number.isFinite(Number(idleMs)) || Number(idleMs) < minIdleMs) {
    return { allow: false, reason: 'below_min_idle_window', watermarkRatio };
  }
  if (!Number.isFinite(Number(framesSinceCheckpoint)) || Number(framesSinceCheckpoint) < minFrames) {
    return { allow: false, reason: 'below_min_frames', watermarkRatio };
  }
  if (watermarkRatio < minWatermarkRatio) {
    return { allow: false, reason: 'below_3fs_hot_cache_watermark', watermarkRatio };
  }
  return { allow: true, reason: 'eligible', watermarkRatio };
}

function getFingerprint(mapOrObj, id) {
  if (!mapOrObj || !id) return null;
  if (mapOrObj instanceof Map) return mapOrObj.get(id) || null;
  if (typeof mapOrObj === 'object' && Object.prototype.hasOwnProperty.call(mapOrObj, id)) {
    return mapOrObj[id] || null;
  }
  return null;
}

/**
 * Step 4+ engineering-loop runtime_tail background memory decay.
 * Runs AFTER Step-1 permission filter AND Step-2 record-level dedup (preserving dupRemovedCount & memoryPriority).
 * - Requires STRICT boolean `enabled === true` AND `isEngineeringLoop === true` AND `step >= decayStartStep`.
 * - Immediately bypassed on `hasSteer === true`, `hasTopicShift === true`, or `hasFactualDispute === true`.
 * - NEVER collapses sections carrying `images` (prevents losing new/windowed visual blocks).
 * - Requires exact Step-1 intact delivery snapshot match (`hashSectionSnapshot(sec)` covering BOTH title & text)
 *   from a SUCCEEDED Step-1 request, and unique section ID in the current list.
 * - `collapsibleBackground === true` is a reserved extension hook for (currently unwired in production;
 *   only the 8 fixed BACKGROUND_MEMORY_SECTION_IDS are active today).
 * - Never copies free-form section titles (uses fixed safe IDs only) and inherits `privateOnly: true`.
 * - Strictly requires net positive savings (`collapsedChars > summary.length`); otherwise keeps originals untouched.
 */
export function applyStepMemoryDecay(
  sections,
  {
    enabled = false,
    isEngineeringLoop = false,
    step = 1,
    hasSteer = false,
    hasTopicShift = false,
    hasFactualDispute = false,
    step1DeliveredFingerprints = null,
    decayStartStep = DEFAULT_STEP_DECAY_START,
    maxIndexChars = DEFAULT_STEP_DECAY_INDEX_CHARS,
  } = {},
) {
  const list = Array.isArray(sections) ? sections : [];
  const stepNum = Number.isFinite(Number(step)) ? Math.floor(Number(step)) : 1;
  const hasFpMap = step1DeliveredFingerprints instanceof Map
    ? step1DeliveredFingerprints.size > 0
    : Boolean(step1DeliveredFingerprints && typeof step1DeliveredFingerprints === 'object' && Object.keys(step1DeliveredFingerprints).length > 0);

  if (
    enabled !== true
    || isEngineeringLoop !== true
    || stepNum < decayStartStep
    || hasSteer === true
    || hasTopicShift === true
    || hasFactualDispute === true
    || !hasFpMap
  ) {
    return {
      sections: list,
      applied: false,
      collapsedCount: 0,
      savedChars: 0,
      collapsedIds: [],
    };
  }

  const idCounts = new Map();
  for (const sec of list) {
    if (sec && typeof sec === 'object' && sec.id) {
      const id = String(sec.id);
      idCounts.set(id, (idCounts.get(id) || 0) + 1);
    }
  }

  const kept = [];
  const collapsed = [];
  let collapsedChars = 0;
  let anyPrivate = false;

  for (const sec of list) {
    if (!sec || typeof sec !== 'object') {
      kept.push(sec);
      continue;
    }
    const id = String(sec.id || '');
    const isDirectRecall = DIRECT_RECALL_SET.has(id);
    const hasImages = Array.isArray(sec.images) && sec.images.length > 0;
    const parsedPrio = Number.isFinite(Number(sec.memoryPriority))
      ? Number(sec.memoryPriority)
      : (Number.isFinite(Number(sec.priority)) ? Number(sec.priority) : 3);
    // Note: sec.collapsibleBackground === true is reserved for future producers (unwired today).
    const isExplicitBg = BACKGROUND_MEM_SET.has(id)
      || (sec.collapsibleBackground === true && sec.isMemory === true && parsedPrio >= 2);
    const uniqueId = Boolean(id && idCounts.get(id) === 1);
    const step1Fp = uniqueId ? getFingerprint(step1DeliveredFingerprints, id) : null;
    const intactSnapshotMatch = Boolean(step1Fp && hashSectionSnapshot(sec) === step1Fp);

    if (isDirectRecall || hasImages || !isExplicitBg || parsedPrio < 2 || !intactSnapshotMatch) {
      kept.push(sec);
      continue;
    }
    const rawLen = String(sec.text || '').length;
    collapsedChars += rawLen;
    if (sec.privateOnly === true) anyPrivate = true;
    collapsed.push({
      id,
      safeLabel: SAFE_BG_LABELS[id] || 'bg_mem',
      chars: rawLen,
    });
  }

  if (collapsed.length === 0) {
    return {
      sections: list,
      applied: false,
      collapsedCount: 0,
      savedChars: 0,
      collapsedIds: [],
    };
  }

  const labels = [...new Set(collapsed.map((c) => c.safeLabel))];
  let summary = `[Step ${stepNum} 工程循环背景折叠] 已暂收 ${collapsed.length} 段首步完整载入的背景记忆（${labels.join('/')}）；需细节可主动查记忆。`;
  const cap = Math.max(80, Number(maxIndexChars) || DEFAULT_STEP_DECAY_INDEX_CHARS);
  if (summary.length > cap) {
    summary = summary.slice(0, cap - 1).trim() + '…';
  }

  const savedChars = collapsedChars - summary.length;
  if (savedChars <= 0) {
    return {
      sections: list,
      applied: false,
      collapsedCount: 0,
      savedChars: 0,
      collapsedIds: [],
    };
  }

  kept.push({
    id: 'argent-step-decay-index',
    title: '背景记忆折叠索引',
    text: summary,
    isMemory: true,
    memoryPriority: 3,
    ...(anyPrivate ? { privateOnly: true } : {}),
  });

  return {
    sections: kept,
    applied: true,
    collapsedCount: collapsed.length,
    savedChars,
    collapsedIds: collapsed.map((c) => c.id),
  };
}
