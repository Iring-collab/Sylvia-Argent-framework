/**
 * Three-Primitive Memory Physics (ATLAS × LANTERN Wave 2).
 *
 * Classifies memories along:
 *   mutability  : 'supersede' | 'append_only'
 *   memoryScope : 'local' | 'global'   (distinct from AEGIS privacy `scope`)
 *   polarity    : 'descriptive' | 'normative'
 *
 * Enforces sacred/emotional append_only protection and normative
 * `notApplicableWhen` negative routing.
 */

import fs from 'node:fs';

const POLICY = (() => {
  let base = {};
  try {
    base = JSON.parse(fs.readFileSync(new URL('./memory-policy.json', import.meta.url), 'utf8'));
  } catch {
    base = {};
  }
  const overlayPath = process.env.ARGENT_POLICY_OVERLAY;
  if (overlayPath) {
    try {
      const overlay = JSON.parse(fs.readFileSync(overlayPath, 'utf8'));
      if (overlay && typeof overlay === 'object') Object.assign(base, overlay);
    } catch { /* ignore unreadable overlay */ }
  }
  return base;
})();

export const MUTABILITY = Object.freeze({
  SUPERSEDE: 'supersede',
  APPEND_ONLY: 'append_only',
});

export const SCOPE = Object.freeze({
  LOCAL: 'local',
  GLOBAL: 'global',
});

export const POLARITY = Object.freeze({
  DESCRIPTIVE: 'descriptive',
  NORMATIVE: 'normative',
});

export const SACRED_EXEMPT_RE = new RegExp(
  (POLICY.sacred_exempt_patterns || []).join('|') || '生日|全忆永不删',
  'i'
);

export const APPEND_ONLY_TYPES = new Set(POLICY.append_only_types || []);
export const ENGINEERING_CONFIG_TYPES = new Set(POLICY.engineering_config_types || []);
export const GLOBAL_SCOPE_TYPES = new Set(POLICY.global_scope_types || []);
export const NORMATIVE_TYPES = new Set(POLICY.normative_types || []);

const NORMATIVE_PHRASE_RE = new RegExp(
  (POLICY.normative_phrase_patterns || []).join('|') || '严禁|禁止|不得'
);

export function parsePrimitivesFromNote(note = '') {
  const raw = String(note || '');
  const out = {};
  const mutMatch = raw.match(/mutability=([a-z_]+)/i);
  if (mutMatch) out.mutability = mutMatch[1].toLowerCase();
  const scopeMatch = raw.match(/memory_scope=([a-z_]+)/i);
  if (scopeMatch) out.memoryScope = scopeMatch[1].toLowerCase();
  const polMatch = raw.match(/polarity=([a-z_]+)/i);
  if (polMatch) out.polarity = polMatch[1].toLowerCase();
  const slotMatch = raw.match(/slot_key=([^\s;|]+)/i);
  if (slotMatch) out.slotKey = slotMatch[1];
  const nawMatch = raw.match(/not_applicable_when=([^;\n]+)/i);
  if (nawMatch) {
    out.notApplicableWhen = nawMatch[1]
      .split(/[|,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return out;
}

export function encodePrimitivesNote(primitives = {}, baseNote = '') {
  const parts = [];
  if (baseNote && String(baseNote).trim()) parts.push(String(baseNote).trim());
  if (primitives.mutability) parts.push(`mutability=${primitives.mutability}`);
  if (primitives.memoryScope) parts.push(`memory_scope=${primitives.memoryScope}`);
  if (primitives.polarity) parts.push(`polarity=${primitives.polarity}`);
  if (primitives.slotKey) parts.push(`slot_key=${primitives.slotKey}`);
  const naw = primitives.notApplicableWhen || primitives.not_applicable_when;
  if (Array.isArray(naw) && naw.length > 0) {
    parts.push(`not_applicable_when=${naw.join('|')}`);
  } else if (typeof naw === 'string' && naw.trim()) {
    parts.push(`not_applicable_when=${naw.trim()}`);
  }
  return parts.join('; ');
}

export function classifyMemoryPrimitives(record = {}, opts = {}) {
  const rec = record || {};
  const typeOrKind = String(rec.type || rec.kind || rec.category || '').toLowerCase().trim();
  const noteMeta = parsePrimitivesFromNote(rec.note || '');

  const text = [
    rec.title,
    rec.heading,
    rec.content,
    rec.snippet,
    rec.text,
    rec.body,
    rec.factValue,
    rec.fact_value,
  ]
    .filter(Boolean)
    .join('\n');

  const explicitMut = String(rec.mutability || noteMeta.mutability || '').toLowerCase();
  const isPureEngineering = ENGINEERING_CONFIG_TYPES.has(typeOrKind);

  let mutability = MUTABILITY.SUPERSEDE;
  if (explicitMut === MUTABILITY.APPEND_ONLY) {
    mutability = MUTABILITY.APPEND_ONLY;
  } else if (APPEND_ONLY_TYPES.has(typeOrKind)) {
    mutability = MUTABILITY.APPEND_ONLY;
  } else if (!isPureEngineering && SACRED_EXEMPT_RE.test(text)) {
    mutability = MUTABILITY.APPEND_ONLY;
  } else if (explicitMut === MUTABILITY.SUPERSEDE) {
    mutability = MUTABILITY.SUPERSEDE;
  }

  const hTopic = Number(opts.hTopic ?? rec.hTopic ?? rec.h_topic ?? 0);
  const explicitScope = String(
    rec.scope_level || rec.memoryScope || rec.memory_scope || noteMeta.memoryScope || ''
  ).toLowerCase();

  let memoryScope = SCOPE.LOCAL;
  if (explicitScope === SCOPE.GLOBAL || GLOBAL_SCOPE_TYPES.has(typeOrKind) || hTopic >= 0.58) {
    memoryScope = SCOPE.GLOBAL;
  }

  const explicitPolarity = String(rec.polarity || noteMeta.polarity || '').toLowerCase();
  const hasCondition = Boolean(
    rec.applicableWhen ||
      rec.applicable_when ||
      rec.notApplicableWhen ||
      rec.not_applicable_when ||
      noteMeta.notApplicableWhen
  );

  let polarity = POLARITY.DESCRIPTIVE;
  if (
    explicitPolarity === POLARITY.NORMATIVE ||
    NORMATIVE_TYPES.has(typeOrKind) ||
    hasCondition ||
    NORMATIVE_PHRASE_RE.test(text)
  ) {
    polarity = POLARITY.NORMATIVE;
  }

  return {
    mutability,
    memoryScope,
    polarity,
    isAppendOnly: mutability === MUTABILITY.APPEND_ONLY,
    isGlobal: memoryScope === SCOPE.GLOBAL,
    isNormative: polarity === POLARITY.NORMATIVE,
  };
}

export function evaluateNormativeCondition(record = {}, queryOrContext = '') {
  const rec = record || {};
  const noteMeta = parsePrimitivesFromNote(rec.note || '');
  const rawExclusions =
    rec.notApplicableWhen ??
    rec.not_applicable_when ??
    noteMeta.notApplicableWhen ??
    null;

  if (!rawExclusions) {
    return { applicable: true, matchedExclusion: null };
  }

  const exclusions = Array.isArray(rawExclusions)
    ? rawExclusions.map((x) => String(x).trim()).filter(Boolean)
    : String(rawExclusions)
        .split(/[|,，]/)
        .map((x) => x.trim())
        .filter(Boolean);

  if (exclusions.length === 0) {
    return { applicable: true, matchedExclusion: null };
  }

  let contextText = '';
  if (typeof queryOrContext === 'string') {
    contextText = queryOrContext;
  } else if (queryOrContext && typeof queryOrContext === 'object') {
    contextText = [
      queryOrContext.query,
      queryOrContext.channel,
      queryOrContext.context,
      queryOrContext.mode,
      queryOrContext.environment,
      Array.isArray(queryOrContext.tags) ? queryOrContext.tags.join(' ') : '',
    ]
      .filter(Boolean)
      .join(' ');
  }

  const normContext = contextText.toLowerCase();
  if (!normContext) {
    return { applicable: true, matchedExclusion: null };
  }

  for (const excl of exclusions) {
    if (excl && normContext.includes(excl.toLowerCase())) {
      return { applicable: false, matchedExclusion: excl };
    }
  }

  return { applicable: true, matchedExclusion: null };
}
