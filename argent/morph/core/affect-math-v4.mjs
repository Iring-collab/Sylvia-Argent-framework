/**
 * MORPH Affect V4 — Pure Mathematical Kernel & 5-State Thread Machine
 *
 * Node 24 native ESM, zero external dependencies, zero I/O, strictly immutable.
 */

// ---------------------------------------------------------------------------
// 1. Exported Constants
// ---------------------------------------------------------------------------

export const V4_SCHEMA_VERSION = 4;
export const LEGACY_SCHEMA = 'morph-affect-state/v1';

export const AFFECT_DIMS = Object.freeze([
  'brightness',
  'arousal',
  'stance',
  'openness',
  'interest',
]);

export const DIM_BOUNDS = Object.freeze({
  brightness: Object.freeze([-1, 1]),
  arousal: Object.freeze([0, 1]),
  stance: Object.freeze([-1, 1]),
  openness: Object.freeze([0, 1]),
  interest: Object.freeze([0, 1]),
});

export const REST_ANCHOR = Object.freeze({
  brightness: 0.10,
  arousal: 0.30,
  stance: 0.00,
  openness: 0.62,
  interest: 0.55,
});

export const HALF_LIFE_WAVE_MS = Object.freeze({
  brightness: 2.5 * 3600e3,
  arousal: 1.5 * 3600e3,
  stance: 2.0 * 3600e3,
  openness: 3.0 * 3600e3,
  interest: 2.0 * 3600e3,
});

export const HALF_LIFE_BASE_MS = Object.freeze({
  brightness: 36 * 3600e3,
  arousal: 12 * 3600e3,
  stance: 24 * 3600e3,
  openness: 48 * 3600e3,
  interest: 24 * 3600e3,
});

export const DEADZONE_RADIUS = Object.freeze({
  brightness: 0.15,
  arousal: 0.15,
  stance: 0.15,
  openness: 0.14,
  interest: 0.15,
});

export const DEADZONE_HYSTERESIS = 0.04;

export const THREAD_LIFECYCLES = Object.freeze([
  'hot',
  'digesting',
  'dormant',
  'reawakened',
  'resolved',
]);

export const THREAD_ATTRIBUTIONS = Object.freeze([
  'self',
  'other',
  'mutual',
  'situation',
]);

export const LIFECYCLE_BIAS_WEIGHT = Object.freeze({
  hot: 1.0,
  digesting: 0.65,
  reawakened: 0.50,
  dormant: 0,
  resolved: 0,
});

export const BIAS_CAPS = Object.freeze({
  brightness: 0.25,
  arousal: 0.15,
  stance: 0.25,
  openness: 0.25,
  interest: 0.25,
});

export const HOT_TTL_MS = 72 * 3600_000;
export const REAWAKEN_TTL_MS = 24 * 3600_000;
export const REAWAKEN_COOLDOWN_MS = 7 * 24 * 3600_000;

export const MAX_ACTIVE_THREADS = 5;
export const MAX_DIGESTION_COUNT = 3;
export const DIGESTION_MIN_INTERVAL_MS = 24 * 3600_000;

export const FORBIDDEN_SCORE_KEYS = Object.freeze([
  'score',
  'favorability',
  'affinity',
  'trustScore',
  'intimacyScore',
  'likability',
  'relationshipScore',
]);

export const PRIVATE_AUDIENCES = Object.freeze(['private', 'self', 'owner']);

// ---------------------------------------------------------------------------
// Internal Constants & Guards
// ---------------------------------------------------------------------------

const ACTIVE_LIFECYCLES = new Set(['hot', 'digesting', 'reawakened']);
const THREAD_KINDS = new Set([
  'unsettled_friction',
  'lingering_care',
  'post_repair_warmth',
  'shared_resonance',
  'open_shared_topic',
]);
const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_SCORE_KEYS.map((k) => k.toLowerCase()));
const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}/g,
  /\bgh[pous]_[A-Za-z0-9]{10,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
];

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function finiteOr(val, fallback) {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function clamp(val, min, max) {
  const n = finiteOr(val, min);
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function round4(val) {
  const n = finiteOr(val, 0);
  const rounded = Number(n.toFixed(4));
  return Object.is(rounded, -0) ? 0 : rounded;
}

function validTime(val, fallback) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : fallback;
}

function zeroVector() {
  return { brightness: 0, arousal: 0, stance: 0, openness: 0, interest: 0 };
}

function cloneAffectVector(vec, fallbackVec, boundsMap = DIM_BOUNDS) {
  const out = {};
  for (const dim of AFFECT_DIMS) {
    const [min, max] = Array.isArray(boundsMap[dim]) ? boundsMap[dim] : boundsMap;
    out[dim] = round4(clamp(finiteOr(vec?.[dim], fallbackVec[dim]), min, max));
  }
  return out;
}

function computeDeadzoneLevel(effective, prevLevel = 0) {
  const level = prevLevel === 1 || prevLevel === 2 ? prevLevel : 0;
  const exitScale = Math.max(0.5, 1 - DEADZONE_HYSTERESIS / 0.15);
  const activeL1 = level >= 1 ? exitScale : 1.0;
  const activeL2 = level >= 2 ? 2.0 - (1 - exitScale) : 2.0;
  let maxNorm = 0;
  for (const dim of AFFECT_DIMS) {
    const dist = Math.abs(finiteOr(effective?.[dim], REST_ANCHOR[dim]) - REST_ANCHOR[dim]);
    const r = DEADZONE_RADIUS[dim];
    const ratio = dist / r;
    if (ratio > maxNorm) maxNorm = ratio;
  }

  if (maxNorm >= activeL2) return 2;
  if (maxNorm >= activeL1) return 1;
  return 0;
}

function normalizeEntities(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = sanitizeText(item, 40).toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= 6) break;
  }
  return out;
}

function normalizeSharedMatter(raw) {
  if (!isPlainObject(raw)) {
    return { status: 'n/a', summary: '', settlementRef: null };
  }
  const status =
    raw.status === 'open_needs_both' || raw.status === 'settled' ? raw.status : 'n/a';
  const summary = sanitizeText(raw.summary ?? '', 140);
  const settlementRef =
    typeof raw.settlementRef === 'string' && raw.settlementRef.trim()
      ? sanitizeText(raw.settlementRef, 120)
      : null;
  return { status, summary, settlementRef };
}

function normalizeDigestionLog(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) continue;
    const by =
      entry.by === 'volition' || entry.by === 'live' || entry.by === 'digest'
        ? entry.by
        : 'volition';
    out.push({
      at: validTime(entry.at, 0),
      by,
      noteRef: sanitizeText(entry.noteRef ?? '', 120),
      summary: sanitizeText(entry.summary ?? '', 140),
    });
  }
  return out.slice(-4);
}

function normalizeThread(raw, fallbackTime) {
  const now = validTime(fallbackTime, 0);
  const kind = THREAD_KINDS.has(raw?.kind) ? raw.kind : 'open_shared_topic';
  const attribution = THREAD_ATTRIBUTIONS.includes(raw?.attribution)
    ? raw.attribution
    : 'situation';
  const lifecycle = THREAD_LIFECYCLES.includes(raw?.lifecycle) ? raw.lifecycle : 'hot';
  const createdAt = validTime(raw?.createdAt, now);
  const updatedAt = validTime(raw?.updatedAt, createdAt);
  const lastTouchedByHumanAt = validTime(raw?.lastTouchedByHumanAt, updatedAt);

  const out = {
    threadId: sanitizeText(raw?.threadId ?? raw?.id ?? '', 80),
    createdAt,
    updatedAt,
    lastTouchedByHumanAt,
    reawakenedAt: raw?.reawakenedAt != null ? validTime(raw.reawakenedAt, null) : null,
    reawakenCooldownUntil:
      raw?.reawakenCooldownUntil != null ? validTime(raw.reawakenCooldownUntil, null) : null,
    originEnd: sanitizeText(raw?.originEnd ?? 'morph', 40) || 'morph',
    audienceScope: 'private_owner_only',
    kind,
    lifecycle,
    attribution,
    biasDirection: normalizeBiasDirection(raw?.biasDirection, kind, attribution),
    entities: normalizeEntities(raw?.entities),
    intensity: round4(clamp(finiteOr(raw?.intensity, 0.6), 0, 1)),
    myFeeling: sanitizeText(raw?.myFeeling ?? raw?.feeling ?? '', 120),
    myInterpretation: sanitizeText(raw?.myInterpretation ?? raw?.interpretation ?? '', 140),
    sharedMatter: normalizeSharedMatter(raw?.sharedMatter),
    resolutionMode:
      raw?.resolutionMode === 'self_digested' || raw?.resolutionMode === 'bilateral_settled'
        ? raw.resolutionMode
        : null,
    digestionCount: Math.max(0, Math.floor(finiteOr(raw?.digestionCount, 0))),
    lastDigestedAt: raw?.lastDigestedAt != null ? validTime(raw.lastDigestedAt, null) : null,
    digestionLog: normalizeDigestionLog(raw?.digestionLog),
    sourceRef: sanitizeText(raw?.sourceRef ?? 'morph:thread', 120) || 'morph:thread',
  };

  if (typeof raw?.dormantDays === 'number' && Number.isFinite(raw.dormantDays)) {
    out.dormantDays = Number(Math.max(0, raw.dormantDays).toFixed(1));
  }
  return out;
}

function cloneState(v4State, now = Date.now()) {
  const ts = validTime(now, Date.now());
  if (!isPlainObject(v4State)) return createInitialV4State(ts);
  const updatedAt = validTime(v4State.updatedAt, ts);
  const lastInteractiveHumanTurnAt = validTime(v4State.lastInteractiveHumanTurnAt, null) || updatedAt;
  const baseline = cloneAffectVector(v4State.baseline, REST_ANCHOR, DIM_BOUNDS);
  const wave = cloneAffectVector(v4State.wave, zeroVector(), [-0.8, 0.8]);
  const threads = Array.isArray(v4State.threads)
    ? v4State.threads
        .filter((t) => isPlainObject(t) && ACTIVE_LIFECYCLES.has(t.lifecycle))
        .slice(0, MAX_ACTIVE_THREADS)
        .map((t) => normalizeThread(t, updatedAt))
    : [];
  const effective = computeEffective(baseline, wave);
  const deadzoneLevel = computeDeadzoneLevel(
    effective,
    v4State.deadzoneLevel === 0 || v4State.deadzoneLevel === 1 || v4State.deadzoneLevel === 2
      ? v4State.deadzoneLevel
      : 0,
  );

  return {
    schemaVersion: V4_SCHEMA_VERSION,
    updatedAt,
    lastInteractiveHumanTurnAt,
    lastVolitionDigestAt:
      v4State.lastVolitionDigestAt != null ? validTime(v4State.lastVolitionDigestAt, null) : null,
    lastReentryAt: v4State.lastReentryAt != null ? validTime(v4State.lastReentryAt, null) : null,
    baseline,
    wave,
    threads,
    lastEventRef:
      typeof v4State.lastEventRef === 'string' && v4State.lastEventRef
        ? sanitizeText(v4State.lastEventRef, 120)
        : null,
    lastReason:
      typeof v4State.lastReason === 'string' && v4State.lastReason
        ? sanitizeText(v4State.lastReason, 120)
        : null,
    lastAttribution: THREAD_ATTRIBUTIONS.includes(v4State.lastAttribution)
      ? v4State.lastAttribution
      : null,
    deadzoneLevel,
  };
}

function getThreadExpiryTime(thread, fallbackTime) {
  if (thread.lifecycle === 'hot' || thread.lifecycle === 'digesting') {
    const anchor = validTime(thread.lastTouchedByHumanAt, validTime(thread.updatedAt, fallbackTime));
    return anchor + HOT_TTL_MS;
  }
  if (thread.lifecycle === 'reawakened') {
    const anchor = validTime(thread.reawakenedAt, validTime(thread.updatedAt, fallbackTime));
    return anchor + REAWAKEN_TTL_MS;
  }
  return Infinity;
}

// ---------------------------------------------------------------------------
// 2. Exported Pure Functions
// ---------------------------------------------------------------------------

/**
 * Redacts common secret/token patterns, strips control chars, collapses whitespace, and truncates.
 */
export function sanitizeText(raw, maxLen = 120) {
  if (raw == null) return '';
  let str = String(raw);
  // Replace tabs/newlines with spaces, strip remaining control characters
  str = str.replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001F\u007F-\u009F]/g, '');
  for (const pattern of SECRET_PATTERNS) {
    str = str.replace(pattern, '[REDACTED]');
  }
  str = str.replace(/\s+/g, ' ').trim();
  const limit = typeof maxLen === 'number' && Number.isFinite(maxLen) ? Math.max(0, Math.floor(maxLen)) : 120;
  if (limit === 0) return '';
  return str.length > limit ? str.slice(0, limit).trim() : str;
}

/**
 * Recursively detects forbidden relationship/gamified score fields.
 */
export function hasForbiddenScoreField(obj, seen = new Set()) {
  if (obj === null || typeof obj !== 'object') return false;
  if (seen.has(obj)) return false;
  seen.add(obj);

  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (hasForbiddenScoreField(item, seen)) return true;
    }
    return false;
  }

  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEY_SET.has(key.toLowerCase())) return true;
    if (hasForbiddenScoreField(obj[key], seen)) return true;
  }
  return false;
}

/**
 * Checks whether an audience tag is strictly private.
 */
export function isPrivateAudience(audience) {
  return typeof audience === 'string' && PRIVATE_AUDIENCES.includes(audience);
}

function isPrivateThreadAudience(audience) {
  return audience === 'private_owner_only' || isPrivateAudience(audience);
}

/**
 * Creates a fresh V4 state anchored at REST_ANCHOR with zero wave.
 */
export function createInitialV4State(now = Date.now()) {
  const ts = validTime(now, Date.now());
  return {
    schemaVersion: V4_SCHEMA_VERSION,
    updatedAt: ts,
    lastInteractiveHumanTurnAt: ts,
    lastVolitionDigestAt: null,
    lastReentryAt: null,
    baseline: { ...REST_ANCHOR },
    wave: zeroVector(),
    threads: [],
    lastEventRef: null,
    lastReason: null,
    lastAttribution: null,
    deadzoneLevel: 0,
  };
}

/**
 * Returns the default 5D bias direction for a thread kind and attribution.
 */
export function defaultBiasForKind(kind, attribution = 'situation') {
  switch (kind) {
    case 'unsettled_friction':
      if (attribution === 'other') {
        return { brightness: -0.9, arousal: 0.5, stance: 0.7, openness: -0.6, interest: -0.2 };
      }
      if (attribution === 'self') {
        return { brightness: -0.7, arousal: 0.3, stance: -0.7, openness: -0.5, interest: -0.1 };
      }
      if (attribution === 'mutual') {
        return { brightness: -0.75, arousal: 0.4, stance: 0.0, openness: -0.55, interest: -0.15 };
      }
      return { brightness: -0.65, arousal: 0.35, stance: 0.15, openness: -0.4, interest: -0.15 };
    case 'lingering_care':
      return { brightness: -0.15, arousal: 0.1, stance: -0.1, openness: 0.4, interest: 0.2 };
    case 'post_repair_warmth':
      return { brightness: 0.7, arousal: -0.2, stance: -0.2, openness: 0.8, interest: 0.3 };
    case 'shared_resonance':
      return { brightness: 0.85, arousal: 0.4, stance: 0.1, openness: 0.75, interest: 0.85 };
    case 'open_shared_topic':
      return { brightness: 0.1, arousal: 0.15, stance: 0.0, openness: 0.2, interest: 0.65 };
    default:
      return zeroVector();
  }
}

/**
 * Validates and clamps a 5D biasDirection vector to [-1, 1].
 */
export function normalizeBiasDirection(raw, fallbackKind = 'open_shared_topic', fallbackAttr = 'situation') {
  const fallback = defaultBiasForKind(fallbackKind, fallbackAttr);
  if (!isPlainObject(raw)) return fallback;
  const out = {};
  for (const dim of AFFECT_DIMS) {
    out[dim] = round4(clamp(finiteOr(raw[dim], fallback[dim]), -1, 1));
  }
  return out;
}

/**
 * Computes the capped 5D thread bias vector from active threads.
 */
export function computeThreadBias(threads) {
  const sum = zeroVector();
  if (Array.isArray(threads)) {
    for (const t of threads) {
      if (!isPlainObject(t)) continue;
      const weight = LIFECYCLE_BIAS_WEIGHT[t.lifecycle] ?? 0;
      if (weight <= 0) continue;
      const intensity = clamp(finiteOr(t.intensity, 0), 0, 1);
      if (intensity <= 0) continue;
      for (const dim of AFFECT_DIMS) {
        const dir = clamp(finiteOr(t.biasDirection?.[dim], 0), -1, 1);
        sum[dim] += intensity * dir * weight * 0.30;
      }
    }
  }
  const out = {};
  for (const dim of AFFECT_DIMS) {
    out[dim] = round4(clamp(sum[dim], -BIAS_CAPS[dim], BIAS_CAPS[dim]));
  }
  return out;
}

/**
 * Computes the effective 5D affect vector = clamp(baseline + wave, DIM_BOUNDS).
 */
export function computeEffective(baseline, wave) {
  const out = {};
  for (const dim of AFFECT_DIMS) {
    const [min, max] = DIM_BOUNDS[dim];
    const b = finiteOr(baseline?.[dim], REST_ANCHOR[dim]);
    const w = finiteOr(wave?.[dim], 0);
    out[dim] = round4(clamp(b + w, min, max));
  }
  return out;
}

/**
 * Migrates legacy V1/V2/V3 state (or normalizes existing V4 state) into V4.
 */
export function migrateV3ToV4State(legacyState, now = Date.now()) {
  const ts = validTime(now, Date.now());
  if (!isPlainObject(legacyState)) return createInitialV4State(ts);

  // If valid V4 already present (either top-level or nested under .v4), normalize with m-01 protection
  const existingV4 =
    legacyState.schemaVersion === V4_SCHEMA_VERSION
      ? legacyState
      : isPlainObject(legacyState.v4) && legacyState.v4.schemaVersion === V4_SCHEMA_VERSION
        ? legacyState.v4
        : null;
  if (existingV4) {
    const v4 = existingV4;
    const updatedAt = validTime(v4.updatedAt, validTime(legacyState.updatedAt, ts));
    const rawHumanTurn = v4.lastInteractiveHumanTurnAt;
    const safeHumanTurn =
      typeof rawHumanTurn === 'number' && Number.isFinite(rawHumanTurn) && rawHumanTurn > 0
        ? rawHumanTurn
        : (typeof legacyState.updatedAt === 'number' &&
          Number.isFinite(legacyState.updatedAt) &&
          legacyState.updatedAt > 0
            ? legacyState.updatedAt
            : ts);

    return cloneState(
      {
        ...v4,
        updatedAt,
        lastInteractiveHumanTurnAt: safeHumanTurn,
      },
      ts,
    );
  }

  const updatedAt = validTime(legacyState.updatedAt, ts);
  const rawHumanTurn = legacyState.lastInteractiveHumanTurnAt;
  const lastInteractiveHumanTurnAt =
    typeof rawHumanTurn === 'number' && Number.isFinite(rawHumanTurn) && rawHumanTurn > 0
      ? rawHumanTurn
      : (updatedAt > 0 ? updatedAt : ts);

  const baseline = { ...REST_ANCHOR };
  const wave = zeroVector();

  if (isPlainObject(legacyState.midTerm)) {
    if (typeof legacyState.midTerm.valence === 'number' && Number.isFinite(legacyState.midTerm.valence)) {
      baseline.brightness = round4(clamp(legacyState.midTerm.valence, -1, 1));
    }
    if (typeof legacyState.midTerm.energy === 'number' && Number.isFinite(legacyState.midTerm.energy)) {
      const mappedOpenness = clamp((legacyState.midTerm.energy - 0.55) * 0.5 + REST_ANCHOR.openness, 0, 1);
      baseline.openness = round4(mappedOpenness);
    }
  }

  if (isPlainObject(legacyState.shortTerm)) {
    if (typeof legacyState.shortTerm.valence === 'number' && Number.isFinite(legacyState.shortTerm.valence)) {
      const effB = clamp(legacyState.shortTerm.valence, -1, 1);
      wave.brightness = round4(clamp(effB - baseline.brightness, -0.8, 0.8));
    }
    if (typeof legacyState.shortTerm.focus === 'number' && Number.isFinite(legacyState.shortTerm.focus)) {
      const effI = clamp(legacyState.shortTerm.focus, 0, 1);
      wave.interest = round4(clamp(effI - baseline.interest, -0.8, 0.8));
    }
    if (typeof legacyState.shortTerm.tension === 'number' && Number.isFinite(legacyState.shortTerm.tension)) {
      const effA = clamp(legacyState.shortTerm.tension, 0, 1);
      wave.arousal = round4(clamp(effA - baseline.arousal, -0.8, 0.8));
    }
  }

  const migratedThreads = [];
  if (Array.isArray(legacyState.hotThreads)) {
    for (let i = 0; i < legacyState.hotThreads.length; i++) {
      const item = legacyState.hotThreads[i];
      if (!isPlainObject(item)) continue;
      const kind = THREAD_KINDS.has(item.kind) ? item.kind : 'open_shared_topic';
      const threadId =
        sanitizeText(item.threadId ?? item.id ?? `migrated-${i}`, 80) || `migrated-${i}`;
      const t = normalizeThread(
        {
          ...item,
          threadId,
          kind,
          lifecycle: 'hot',
          attribution: THREAD_ATTRIBUTIONS.includes(item.attribution)
            ? item.attribution
            : 'situation',
          biasDirection: item.biasDirection ?? defaultBiasForKind(kind, 'situation'),
          intensity: finiteOr(item.intensity, 0.6),
          entities: Array.isArray(item.entities) ? item.entities : [],
          digestionCount: 0,
          digestionLog: [],
          sourceRef: item.sourceRef ?? 'migration:v3',
        },
        updatedAt,
      );
      migratedThreads.push(t);
      if (migratedThreads.length >= MAX_ACTIVE_THREADS) break;
    }
  }

  const effective = computeEffective(baseline, wave);
  return {
    schemaVersion: V4_SCHEMA_VERSION,
    updatedAt,
    lastInteractiveHumanTurnAt,
    lastVolitionDigestAt: null,
    lastReentryAt: null,
    baseline,
    wave,
    threads: migratedThreads,
    lastEventRef:
      typeof legacyState.lastEventRef === 'string' && legacyState.lastEventRef
        ? sanitizeText(legacyState.lastEventRef, 120)
        : null,
    lastReason:
      typeof legacyState.lastNote === 'string' && legacyState.lastNote
        ? sanitizeText(legacyState.lastNote, 120)
        : null,
    lastAttribution: null,
    deadzoneLevel: computeDeadzoneLevel(effective, 0),
  };
}

/**
 * Piecewise-exact exponential decay integration across thread TTL expiration boundaries (B-01).
 */
export function advanceAffect(v4State, now = Date.now()) {
  const baseState = cloneState(v4State, now);
  const tStart = baseState.updatedAt;
  const tEnd = validTime(now, tStart);

  const transitionedToDormant = [];
  const collapsedReawakened = [];

  let active = [];
  // Handle any threads already expired at or before tStart
  for (const t of baseState.threads) {
    const tExp = getThreadExpiryTime(t, tStart);
    if (tExp <= tStart) {
      if (t.lifecycle === 'reawakened') {
        const dormant = {
          ...t,
          lifecycle: 'dormant',
          updatedAt: tExp,
          reawakenCooldownUntil: tExp + REAWAKEN_COOLDOWN_MS,
        };
        transitionedToDormant.push(dormant);
        collapsedReawakened.push(dormant);
      } else {
        transitionedToDormant.push({
          ...t,
          lifecycle: 'dormant',
          updatedAt: tExp,
        });
      }
    } else {
      active.push(t);
    }
  }

  if (tEnd <= tStart) {
    const effective = computeEffective(baseState.baseline, baseState.wave);
    const nextState = {
      ...baseState,
      threads: active,
      deadzoneLevel: computeDeadzoneLevel(effective, baseState.deadzoneLevel),
    };
    return {
      state: nextState,
      effective,
      transitionedToDormant,
      collapsedReawakened,
    };
  }

  // Collect exact expiration checkpoints in (tStart, tEnd]
  const expSet = new Set();
  for (const t of active) {
    const tExp = getThreadExpiryTime(t, tStart);
    if (tExp > tStart && tExp <= tEnd) {
      expSet.add(tExp);
    }
  }
  const checkpoints = Array.from(expSet).sort((a, b) => a - b);
  const grid = [tStart, ...checkpoints];
  if (grid[grid.length - 1] !== tEnd) {
    grid.push(tEnd);
  }

  const B = { ...baseState.baseline };
  const W = { ...baseState.wave };

  for (let i = 0; i < grid.length - 1; i++) {
    const segStart = grid[i];
    const segEnd = grid[i + 1];
    const dt = segEnd - segStart;

    if (dt > 0) {
      const bThread = computeThreadBias(active);
      for (const dim of AFFECT_DIMS) {
        const [min, max] = DIM_BOUNDS[dim];
        const aTarget = clamp(REST_ANCHOR[dim] + bThread[dim], min, max);
        const factorBase = Math.pow(0.5, dt / HALF_LIFE_BASE_MS[dim]);
        B[dim] = clamp(aTarget + (B[dim] - aTarget) * factorBase, min, max);

        const factorWave = Math.pow(0.5, dt / HALF_LIFE_WAVE_MS[dim]);
        W[dim] = clamp(W[dim] * factorWave, -0.8, 0.8);
      }
    }

    // Expire threads whose exact tExp === segEnd
    if (active.length > 0) {
      const remaining = [];
      for (const t of active) {
        const tExp = getThreadExpiryTime(t, tStart);
        if (tExp === segEnd) {
          if (t.lifecycle === 'reawakened') {
            const dormant = {
              ...t,
              lifecycle: 'dormant',
              updatedAt: segEnd,
              reawakenCooldownUntil: segEnd + REAWAKEN_COOLDOWN_MS,
            };
            transitionedToDormant.push(dormant);
            collapsedReawakened.push(dormant);
          } else {
            transitionedToDormant.push({
              ...t,
              lifecycle: 'dormant',
              updatedAt: segEnd,
            });
          }
        } else {
          remaining.push(t);
        }
      }
      active = remaining;
    }
  }

  for (const dim of AFFECT_DIMS) {
    const [min, max] = DIM_BOUNDS[dim];
    B[dim] = round4(clamp(B[dim], min, max));
    W[dim] = round4(clamp(W[dim], -0.8, 0.8));
  }

  const effective = computeEffective(B, W);
  const nextState = {
    ...baseState,
    updatedAt: tEnd,
    baseline: B,
    wave: W,
    threads: active,
    deadzoneLevel: computeDeadzoneLevel(effective, baseState.deadzoneLevel),
  };

  return {
    state: nextState,
    effective,
    transitionedToDormant,
    collapsedReawakened,
  };
}

/**
 * Applies an emotion delta event with AEGIS privacy gate and validation.
 */
export function applyEmotionEvent(v4State, event, now = Date.now()) {
  const ts = validTime(now, Date.now());
  if (!isPlainObject(event)) {
    return { state: v4State, accepted: false, reason: 'invalid_event' };
  }
  if (hasForbiddenScoreField(event)) {
    return { state: v4State, accepted: false, reason: 'forbidden_score_field' };
  }
  if (typeof event.sourceRef !== 'string' || !event.sourceRef.trim()) {
    return { state: v4State, accepted: false, reason: 'missing_source_ref' };
  }
  const conf = event.confidence === undefined ? 1 : event.confidence;
  if (typeof conf !== 'number' || !Number.isFinite(conf) || conf < 0.5) {
    return { state: v4State, accepted: false, reason: 'low_confidence' };
  }

  // AEGIS Input Gate (B-03)
  const audience = event.audienceScope ?? event.audience;
  if (!isPrivateAudience(audience)) {
    return { state: v4State, accepted: false, reason: 'non_private_audience_blocked' };
  }

  const advanced = advanceAffect(v4State, ts);
  const d = {};
  let hasNonZero = false;
  for (const dim of AFFECT_DIMS) {
    const val = round4(clamp(finiteOr(event.delta?.[dim], 0), -0.45, 0.45));
    d[dim] = val;
    if (val !== 0) hasNonZero = true;
  }

  if (!hasNonZero) {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'zero_delta',
      transitionedToDormant: advanced.transitionedToDormant,
    };
  }

  // Soft-headroom damping: full sensitivity around anchor & when returning toward anchor,
  // smooth asymptotic compression when repeatedly pushing toward bounds (prevents hard 1.0 ceiling pin).
  const applySoftStep = (cur, step, min, max, anchor) => {
    if (step === 0) return clamp(cur, min, max);
    if (step > 0) {
      const span = Math.max(0.15, max - anchor);
      const headroom = Math.max(0, max - cur);
      const scale = cur > anchor ? Math.min(1, headroom / span) : 1;
      return clamp(cur + step * scale, min, max);
    }
    const span = Math.max(0.15, anchor - min);
    const headroom = Math.max(0, cur - min);
    const scale = cur < anchor ? Math.min(1, headroom / span) : 1;
    return clamp(cur + step * scale, min, max);
  };

  const B = {};
  const W = {};
  for (const dim of AFFECT_DIMS) {
    const [min, max] = DIM_BOUNDS[dim];
    B[dim] = round4(applySoftStep(advanced.state.baseline[dim], 0.25 * d[dim], min, max, REST_ANCHOR[dim]));
    W[dim] = round4(applySoftStep(advanced.state.wave[dim], 0.75 * d[dim], -0.65, 0.65, 0));
  }

  const effective = computeEffective(B, W);
  const nextState = {
    ...advanced.state,
    baseline: B,
    wave: W,
    lastInteractiveHumanTurnAt:
      event.touchHumanTurn === true ? ts : advanced.state.lastInteractiveHumanTurnAt,
    lastEventRef: sanitizeText(event.sourceRef, 120),
    lastReason:
      event.reason != null ? sanitizeText(event.reason, 120) : advanced.state.lastReason,
    lastAttribution: THREAD_ATTRIBUTIONS.includes(event.attribution)
      ? event.attribution
      : advanced.state.lastAttribution,
    deadzoneLevel: computeDeadzoneLevel(effective, advanced.state.deadzoneLevel),
  };

  return {
    state: nextState,
    effective,
    accepted: true,
    reason: 'applied',
    transitionedToDormant: advanced.transitionedToDormant,
  };
}

/**
 * Applies volition-driven digestion to an active thread with anti-rumination guardrails (M-01).
 */
export function applyVolitionDigestion(v4State, payload, now = Date.now()) {
  const ts = validTime(now, Date.now());
  if (!isPlainObject(payload) || hasForbiddenScoreField(payload)) {
    return { state: v4State, accepted: false, reason: 'invalid_payload' };
  }
  if (typeof payload.threadId !== 'string' || !payload.threadId.trim()) {
    return { state: v4State, accepted: false, reason: 'missing_thread_id' };
  }
  if (typeof payload.noteRef !== 'string' || !payload.noteRef.trim()) {
    return { state: v4State, accepted: false, reason: 'missing_note_ref' };
  }

  const advanced = advanceAffect(v4State, ts);
  const idx = advanced.state.threads.findIndex(
    (t) => t.threadId === payload.threadId && ACTIVE_LIFECYCLES.has(t.lifecycle),
  );
  if (idx === -1) {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'thread_not_found',
    };
  }

  const t = advanced.state.threads[idx];
  if (t.lastDigestedAt != null && ts - t.lastDigestedAt < DIGESTION_MIN_INTERVAL_MS) {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'digestion_cooldown_24h',
    };
  }
  if ((t.digestionCount ?? 0) >= MAX_DIGESTION_COUNT) {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'max_digestion_reached',
    };
  }

  const nextCount = (t.digestionCount ?? 0) + 1;
  const rawShift = isPlainObject(payload.emotionShift) ? payload.emotionShift : {};
  const B0 = advanced.state.baseline;
  const clampedDelta = {};

  for (const dim of AFFECT_DIMS) {
    let d = clamp(finiteOr(rawShift[dim], 0), -0.45, 0.45);
    if (nextCount === 1) {
      if (dim === 'arousal') d = Math.min(d, 0.05);
      if (dim === 'brightness') d = Math.max(d, -0.08);
      if (dim === 'openness') d = Math.max(d, -0.05);
      if (dim === 'stance') {
        const maxAbs = Math.abs(B0.stance) + 0.05;
        const projected = B0.stance + 0.55 * d;
        if (Math.abs(projected) > maxAbs) {
          const capped = projected >= 0 ? maxAbs : -maxAbs;
          d = (capped - B0.stance) / 0.55;
        }
      }
    } else {
      // 2nd and 3rd digestions monotonically converge toward REST_ANCHOR
      const anchor = REST_ANCHOR[dim];
      if (B0[dim] < anchor) {
        d = Math.max(0, Math.min(d, (anchor - B0[dim]) / 0.55));
      } else if (B0[dim] > anchor) {
        d = Math.min(0, Math.max(d, (anchor - B0[dim]) / 0.55));
      } else {
        d = 0;
      }
    }
    clampedDelta[dim] = round4(d);
  }

  const B = {};
  const W = {};
  for (const dim of AFFECT_DIMS) {
    const [min, max] = DIM_BOUNDS[dim];
    B[dim] = round4(clamp(B0[dim] + 0.55 * clampedDelta[dim], min, max));
    W[dim] = round4(clamp(advanced.state.wave[dim] * 0.5, -0.8, 0.8));
  }

  const nextIntensity = Number(Math.max(0.20, t.intensity * 0.60).toFixed(4));
  const logEntry = {
    at: ts,
    by: 'volition',
    noteRef: sanitizeText(payload.noteRef, 120),
    summary: sanitizeText(payload.summary ?? '', 140),
  };

  const updatedThread = {
    ...t,
    updatedAt: ts,
    intensity: nextIntensity,
    myFeeling:
      payload.newFeeling != null ? sanitizeText(payload.newFeeling, 120) : t.myFeeling,
    myInterpretation:
      payload.newInterpretation != null
        ? sanitizeText(payload.newInterpretation, 140)
        : t.myInterpretation,
    // Strictly preserve sharedMatter (never unilaterally settle open_needs_both)
    sharedMatter: { ...t.sharedMatter },
    digestionCount: nextCount,
    lastDigestedAt: ts,
    digestionLog: [...(Array.isArray(t.digestionLog) ? t.digestionLog : []), logEntry].slice(-4),
  };

  const nextThreads = [...advanced.state.threads];
  const archivedThreads = [];

  if (nextCount >= MAX_DIGESTION_COUNT) {
    if (t.sharedMatter?.status === 'open_needs_both' || nextIntensity >= 0.25) {
      updatedThread.lifecycle = 'dormant';
    } else {
      updatedThread.lifecycle = 'resolved';
      updatedThread.resolutionMode = 'self_digested';
      updatedThread.intensity = 0;
    }
    nextThreads.splice(idx, 1);
    archivedThreads.push(updatedThread);
  } else if (payload.targetLifecycle === 'self_digested') {
    if (t.sharedMatter?.status === 'open_needs_both') {
      // B-04 bilateral guard: emotions may soften/self-digest, but open_needs_both cannot become resolved
      updatedThread.lifecycle = 'dormant';
      updatedThread.resolutionMode = 'self_digested';
    } else {
      updatedThread.lifecycle = 'resolved';
      updatedThread.resolutionMode = 'self_digested';
      updatedThread.intensity = 0;
    }
    nextThreads.splice(idx, 1);
    archivedThreads.push(updatedThread);
  } else if (payload.targetLifecycle === 'dormant') {
    updatedThread.lifecycle = 'dormant';
    nextThreads.splice(idx, 1);
    archivedThreads.push(updatedThread);
  } else {
    updatedThread.lifecycle = 'digesting';
    nextThreads[idx] = updatedThread;
  }

  const effective = computeEffective(B, W);
  const nextState = {
    ...advanced.state,
    baseline: B,
    wave: W,
    threads: nextThreads,
    lastVolitionDigestAt: ts,
    lastEventRef: sanitizeText(payload.noteRef, 120),
    lastReason: 'volition_digestion',
    deadzoneLevel: computeDeadzoneLevel(effective, advanced.state.deadzoneLevel),
  };

  return {
    state: nextState,
    effective,
    accepted: true,
    reason: 'digested',
    clampedDelta,
    archivedThreads,
  };
}

/**
 * Applies autonomous life activity effects, suppressing positive boosts during hot negative threads (M-02).
 */
export function applyVolitionLifeActivity(v4State, { activity, sourceRef } = {}, now = Date.now()) {
  const ts = validTime(now, Date.now());
  const advanced = advanceAffect(v4State, ts);

  if (activity === 'health_check') {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'ops_health_check_ignored',
    };
  }

  const hasHotNegative = advanced.state.threads.some(
    (t) =>
      t.lifecycle === 'hot' &&
      t.intensity >= 0.5 &&
      finiteOr(t.biasDirection?.brightness, 0) < -0.2,
  );

  if (hasHotNegative && (activity === 'write_life_note' || activity === 'search_memory')) {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'suppressed_by_hot_negative_thread',
    };
  }

  const B0 = advanced.state.baseline;
  const appliedDelta = zeroVector();

  if (activity === 'write_life_note') {
    const spec = {
      brightness: { base: 0.06, cap: 0.45 },
      openness: { base: 0.05, cap: 0.80 },
      interest: { base: 0.04, cap: 0.80 },
      arousal: { base: 0.02, cap: 0.55 },
    };
    for (const [dim, { base, cap }] of Object.entries(spec)) {
      const span = Math.max(0.1, cap - REST_ANCHOR[dim]);
      const damping = clamp((cap - B0[dim]) / span, 0, 1);
      appliedDelta[dim] = round4(base * damping);
    }
  } else if (activity === 'search_memory') {
    const spec = {
      interest: { base: 0.06, cap: 0.80 },
      brightness: { base: 0.03, cap: 0.40 },
      openness: { base: 0.03, cap: 0.78 },
    };
    for (const [dim, { base, cap }] of Object.entries(spec)) {
      const span = Math.max(0.1, cap - REST_ANCHOR[dim]);
      const damping = clamp((cap - B0[dim]) / span, 0, 1);
      appliedDelta[dim] = round4(base * damping);
    }
  } else if (activity === 'rest') {
    // Arousal moves toward REST_ANCHOR.arousal
    if (B0.arousal > REST_ANCHOR.arousal) {
      const damping = clamp((B0.arousal - REST_ANCHOR.arousal) / (1 - REST_ANCHOR.arousal), 0, 1);
      appliedDelta.arousal = round4(-0.08 * damping);
    } else if (B0.arousal < REST_ANCHOR.arousal) {
      const damping = clamp((REST_ANCHOR.arousal - B0.arousal) / REST_ANCHOR.arousal, 0, 1);
      appliedDelta.arousal = round4(0.04 * damping);
    }
    // Gentle brightness recovery if below cap
    const bCap = 0.25;
    const bSpan = Math.max(0.1, bCap - REST_ANCHOR.brightness);
    appliedDelta.brightness = round4(0.02 * clamp((bCap - B0.brightness) / bSpan, 0, 1));
    // Stance relaxes toward 0 by up to 0.10 without crossing 0
    if (B0.stance > 0) {
      appliedDelta.stance = round4(-Math.min(0.10, B0.stance));
    } else if (B0.stance < 0) {
      appliedDelta.stance = round4(Math.min(0.10, -B0.stance));
    }
  } else {
    return {
      state: advanced.state,
      effective: advanced.effective,
      accepted: false,
      reason: 'unknown_activity',
    };
  }

  const B = {};
  const W = {};
  for (const dim of AFFECT_DIMS) {
    const [min, max] = DIM_BOUNDS[dim];
    B[dim] = round4(clamp(B0[dim] + appliedDelta[dim], min, max));
    W[dim] = round4(clamp(advanced.state.wave[dim] * 0.8, -0.8, 0.8));
  }

  const effective = computeEffective(B, W);
  const nextState = {
    ...advanced.state,
    baseline: B,
    wave: W,
    lastEventRef:
      typeof sourceRef === 'string' && sourceRef.trim()
        ? sanitizeText(sourceRef, 120)
        : advanced.state.lastEventRef,
    lastReason: `volition_life_${activity}`,
    deadzoneLevel: computeDeadzoneLevel(effective, advanced.state.deadzoneLevel),
  };

  return {
    state: nextState,
    effective,
    accepted: true,
    reason: 'applied',
    appliedDelta,
  };
}

/**
 * Inserts or updates a thread in the active pool with unilateral settlement protection & capacity eviction.
 */
export function upsertThreadV4(v4State, candidate, now = Date.now()) {
  const ts = validTime(now, Date.now());
  if (!isPlainObject(candidate)) {
    return { state: v4State, accepted: false, reason: 'invalid_candidate' };
  }
  if (hasForbiddenScoreField(candidate)) {
    return { state: v4State, accepted: false, reason: 'forbidden_score_field' };
  }
  if (typeof candidate.sourceRef !== 'string' || !candidate.sourceRef.trim()) {
    return { state: v4State, accepted: false, reason: 'missing_source_ref' };
  }

  // B-03 AEGIS Input Gate: strictly fail-closed when audienceScope/audience missing or non-private
  const rawAudience = candidate.audienceScope ?? candidate.audience;
  if (!isPrivateThreadAudience(rawAudience)) {
    return { state: v4State, accepted: false, reason: 'non_private_audience_blocked' };
  }

  // B-01: Advance time before inserting/updating thread so new bias never retroactively integrates
  const advanced = advanceAffect(v4State, ts);
  const baseState = advanced.state;
  const threadId = sanitizeText(candidate.threadId ?? candidate.id ?? `thread-${ts}`, 80) || `thread-${ts}`;
  const prevIdx = baseState.threads.findIndex((t) => t.threadId === threadId);
  const prev = prevIdx >= 0 ? baseState.threads[prevIdx] : null;

  const kind = THREAD_KINDS.has(candidate.kind)
    ? candidate.kind
    : (prev?.kind ?? 'open_shared_topic');
  const attribution = THREAD_ATTRIBUTIONS.includes(candidate.attribution)
    ? candidate.attribution
    : (prev?.attribution ?? 'situation');

  let sharedMatter = normalizeSharedMatter(candidate.sharedMatter ?? prev?.sharedMatter);
  let resolutionMode =
    candidate.resolutionMode === 'self_digested' || candidate.resolutionMode === 'bilateral_settled'
      ? candidate.resolutionMode
      : (prev?.resolutionMode ?? null);
  let lifecycle = THREAD_LIFECYCLES.includes(candidate.lifecycle)
    ? candidate.lifecycle
    : (prev?.lifecycle ?? 'hot');
  let unilateralBlocked = false;

  if (prev && prev.sharedMatter?.status === 'open_needs_both') {
    const bilateralOk =
      candidate.actor === 'bilateral_confirmed' &&
      typeof candidate.sharedMatter?.settlementRef === 'string' &&
      candidate.sharedMatter.settlementRef.trim().length > 0;

    if (bilateralOk) {
      sharedMatter = {
        status: 'settled',
        summary: sanitizeText(candidate.sharedMatter?.summary ?? prev.sharedMatter.summary, 140),
        settlementRef: sanitizeText(candidate.sharedMatter.settlementRef, 120),
      };
      resolutionMode = 'bilateral_settled';
      lifecycle = 'resolved';
    } else {
      if (
        candidate.sharedMatter?.status === 'settled' ||
        candidate.resolutionMode === 'bilateral_settled' ||
        (candidate.sharedMatter?.summary && candidate.sharedMatter.summary !== prev.sharedMatter.summary)
      ) {
        unilateralBlocked = true;
      }
      sharedMatter = { ...prev.sharedMatter };
      if (resolutionMode === 'bilateral_settled') {
        resolutionMode = prev.resolutionMode ?? null;
      }
      if (lifecycle === 'resolved' && prev.lifecycle !== 'resolved') {
        lifecycle = prev.lifecycle;
      }
    }
  }

  const upserted = normalizeThread(
    {
      ...prev,
      ...candidate,
      threadId,
      createdAt: prev?.createdAt ?? validTime(candidate.createdAt, ts),
      updatedAt: ts,
      lastTouchedByHumanAt:
        candidate.touchHumanTurn === true
          ? ts
          : candidate.lastTouchedByHumanAt != null
            ? validTime(candidate.lastTouchedByHumanAt, ts)
            : (prev?.lastTouchedByHumanAt ?? ts),
      audienceScope: 'private_owner_only',
      kind,
      attribution,
      lifecycle,
      biasDirection: normalizeBiasDirection(
        candidate.biasDirection ?? prev?.biasDirection,
        kind,
        attribution,
      ),
      entities:
        candidate.entities !== undefined
          ? normalizeEntities(candidate.entities)
          : (prev?.entities ?? []),
      sharedMatter,
      resolutionMode,
    },
    ts,
  );

  const nextThreads = [...baseState.threads];
  const evictedToDormant = [];

  if (ACTIVE_LIFECYCLES.has(upserted.lifecycle)) {
    if (prevIdx >= 0) {
      nextThreads[prevIdx] = upserted;
    } else {
      nextThreads.push(upserted);
    }

    while (nextThreads.length > MAX_ACTIVE_THREADS) {
      // Evict coldest: lowest intensity, then oldest updatedAt
      let coldestIdx = 0;
      for (let i = 1; i < nextThreads.length; i++) {
        const a = nextThreads[i];
        const b = nextThreads[coldestIdx];
        if (a.intensity < b.intensity || (a.intensity === b.intensity && a.updatedAt < b.updatedAt)) {
          coldestIdx = i;
        }
      }
      const [evicted] = nextThreads.splice(coldestIdx, 1);
      evictedToDormant.push({
        ...evicted,
        lifecycle: 'dormant',
        updatedAt: ts,
      });
    }
  } else if (prevIdx >= 0) {
    nextThreads.splice(prevIdx, 1);
  }

  const effective = computeEffective(baseState.baseline, baseState.wave);
  const nextState = {
    ...baseState,
    threads: nextThreads,
    deadzoneLevel: computeDeadzoneLevel(effective, baseState.deadzoneLevel),
  };

  return {
    state: nextState,
    thread: upserted,
    accepted: true,
    reason: 'upserted',
    unilateralBlocked,
    evictedToDormant,
    transitionedToDormant: advanced.transitionedToDormant,
    collapsedReawakened: advanced.collapsedReawakened,
  };
}

/**
 * Crash-idempotent archive record folding (M-05).
 */
export function foldArchiveRecords(records, activeThreadIds = []) {
  if (!Array.isArray(records)) return [];
  const activeSet = new Set(Array.isArray(activeThreadIds) ? activeThreadIds : []);
  const byId = new Map();

  for (const rec of records) {
    if (!isPlainObject(rec)) continue;
    if (typeof rec.threadId !== 'string' || !rec.threadId.trim()) continue;
    const id = rec.threadId;
    if (activeSet.has(id)) continue;

    const recTime = validTime(rec.updatedAt, 0);
    const prev = byId.get(id);
    if (!prev || recTime >= validTime(prev.updatedAt, 0)) {
      byId.set(id, { ...rec, updatedAt: recTime });
    }
  }

  return Array.from(byId.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Prunes archive records by TTL and maxItems while protecting open_needs_both matters (m-03).
 */
export function pruneArchive(
  records,
  now = Date.now(),
  { maxItems = 60, ttlDays = 30, openMatterTtlDays = 90 } = {},
) {
  if (!Array.isArray(records)) return [];
  const ts = validTime(now, Date.now());
  const msPerDay = 86400_000;

  const kept = [];
  for (const rec of records) {
    if (!isPlainObject(rec)) continue;
    const updatedAt = validTime(rec.updatedAt, 0);
    const ageMs = Math.max(0, ts - updatedAt);
    const isOpenMatter = rec.sharedMatter?.status === 'open_needs_both';
    const limitMs = (isOpenMatter ? openMatterTtlDays : ttlDays) * msPerDay;
    if (ageMs <= limitMs) {
      kept.push(rec);
    }
  }

  if (kept.length <= maxItems) {
    return kept.sort((a, b) => validTime(b.updatedAt, 0) - validTime(a.updatedAt, 0));
  }

  // Lower priority = evicted first:
  // 0: resolved && n/a, 1: other non-open_needs_both, 2: open_needs_both
  const evictionPriority = (r) => {
    if (r.sharedMatter?.status === 'open_needs_both') return 2;
    if (r.lifecycle === 'resolved' && (r.sharedMatter?.status ?? 'n/a') === 'n/a') return 0;
    return 1;
  };

  const sortedForRetention = [...kept].sort((a, b) => {
    const pDiff = evictionPriority(b) - evictionPriority(a);
    if (pDiff !== 0) return pDiff;
    return validTime(b.updatedAt, 0) - validTime(a.updatedAt, 0);
  });

  return sortedForRetention
    .slice(0, Math.max(0, maxItems))
    .sort((a, b) => validTime(b.updatedAt, 0) - validTime(a.updatedAt, 0));
}

/**
 * Lock-free read-only reentry evaluator for dormant threads (m-02).
 */
export function evaluateReentryReadOnly(
  v4State,
  archiveRecords = [],
  { queryEntities = [], now = Date.now() } = {},
) {
  const ts = validTime(now, Date.now());
  const lastHuman = validTime(
    v4State?.lastInteractiveHumanTurnAt,
    validTime(v4State?.updatedAt, ts),
  );
  const silenceHours = Number(Math.max(0, (ts - lastHuman) / 3600_000).toFixed(2));

  const activeIds = Array.isArray(v4State?.threads)
    ? v4State.threads.map((t) => t?.threadId).filter(Boolean)
    : [];
  const folded = foldArchiveRecords(archiveRecords, activeIds);

  const candidates = folded.filter(
    (t) =>
      t.lifecycle === 'dormant' &&
      t.resolutionMode !== 'bilateral_settled' &&
      (t.reawakenCooldownUntil == null || ts >= t.reawakenCooldownUntil),
  );

  const querySet = new Set(normalizeEntities(queryEntities));
  let selected = null;

  if (querySet.size > 0) {
    const matched = [];
    for (const t of candidates) {
      const ents = normalizeEntities(t.entities);
      let hits = 0;
      for (const e of ents) {
        if (querySet.has(e)) hits++;
      }
      if (hits > 0) {
        matched.push({ t, hits });
      }
    }
    if (matched.length > 0) {
      matched.sort((a, b) => {
        if (b.hits !== a.hits) return b.hits - a.hits;
        const aOpen = a.t.sharedMatter?.status === 'open_needs_both' ? 1 : 0;
        const bOpen = b.t.sharedMatter?.status === 'open_needs_both' ? 1 : 0;
        if (bOpen !== aOpen) return bOpen - aOpen;
        return validTime(b.t.updatedAt, 0) - validTime(a.t.updatedAt, 0);
      });
      selected = matched[0].t;
    }
  }

  if (!selected && silenceHours >= 24 && candidates.length > 0) {
    const ranked = [...candidates].sort((a, b) => {
      const aOpen = a.sharedMatter?.status === 'open_needs_both' ? 1 : 0;
      const bOpen = b.sharedMatter?.status === 'open_needs_both' ? 1 : 0;
      if (bOpen !== aOpen) return bOpen - aOpen;
      const aDays = Math.max(0, (ts - validTime(a.updatedAt, ts)) / 86400_000);
      const bDays = Math.max(0, (ts - validTime(b.updatedAt, ts)) / 86400_000);
      const aScore = finiteOr(a.intensity, 0) * Math.exp(-aDays / 7);
      const bScore = finiteOr(b.intensity, 0) * Math.exp(-bDays / 7);
      return bScore - aScore;
    });
    selected = ranked[0];
  }

  if (!selected) {
    return { silenceHours, reawakenedThread: null, inboxEvent: null };
  }

  const dormantDays = Math.max(0, (ts - validTime(selected.updatedAt, ts)) / 86400_000);
  const cooledIntensity = Number(
    Math.min(0.45, finiteOr(selected.intensity, 0.4) * Math.exp(-dormantDays / 7)).toFixed(4),
  );

  const reawakenedThread = normalizeThread(
    {
      ...selected,
      lifecycle: 'reawakened',
      reawakenedAt: ts,
      intensity: cooledIntensity,
      dormantDays: Number(dormantDays.toFixed(1)),
    },
    ts,
  );

  const inboxEvent = {
    id: `reentry:${selected.threadId}:${Math.floor(ts / 3600_000)}`,
    kind: 'reentry_reawaken',
    audienceScope: 'private',
    threadId: selected.threadId,
    reawakenedAt: ts,
    cooledIntensity,
    sourceRef: `reentry:${selected.threadId}`,
  };

  return {
    silenceHours,
    reawakenedThread,
    inboxEvent,
  };
}

/**
 * Deterministically projects V4 state into legacy V1/V2/V3 compatible affect-store shape.
 */
export function projectToLegacyV2Fields(v4State, now = Date.now()) {
  const ts = validTime(now, Date.now());
  const normalized = cloneState(v4State, ts);
  const effective = computeEffective(normalized.baseline, normalized.wave);

  return {
    schema: LEGACY_SCHEMA,
    version: '0.4.0',
    updatedAt: normalized.updatedAt,
    lastCheckedAt: ts,
    shortTerm: {
      valence: effective.brightness,
      focus: effective.interest,
      tension: round4(
        clamp(effective.arousal * (effective.brightness < 0 ? 1 : 0.4), 0, 1),
      ),
    },
    midTerm: {
      valence: round4(clamp(normalized.baseline.brightness, -1, 1)),
      energy: round4(
        clamp(0.55 + effective.interest * 0.25 + effective.brightness * 0.15, 0.2, 0.95),
      ),
    },
    pulseLoad: {
      activeSessions: 0,
      recentErrors: 0,
      lastRestAt: normalized.updatedAt,
    },
    actions: {},
    actionOrder: [],
    lastEventRef: normalized.lastEventRef ?? null,
    lastNote: normalized.lastReason ?? null,
    hotThreads: normalized.threads.map((t) => ({
      threadId: t.threadId,
      originEnd: t.originEnd,
      audienceScope: 'private_owner_only',
      expiresAt: getThreadExpiryTime(t, normalized.updatedAt),
      kind: t.kind,
      lifecycle: t.lifecycle,
      attribution: t.attribution,
      intensity: t.intensity,
      myFeeling: t.myFeeling,
      myInterpretation: t.myInterpretation,
      entities: [...t.entities],
      sharedMatter: { ...t.sharedMatter },
      updatedAt: t.updatedAt,
      sourceRef: t.sourceRef,
    })),
    v4: normalized,
  };
}
