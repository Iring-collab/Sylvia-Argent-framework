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
  (POLICY.sacred_exempt_patterns || []).join('|') || '生日|永久保留',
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
  const awMatch = raw.match(/(?:^|[;\s])applicable_when=([^;\n]+)/i);
  if (awMatch) {
    out.applicableWhen = awMatch[1]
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
  const aw = primitives.applicableWhen || primitives.applicable_when;
  if (Array.isArray(aw) && aw.length > 0) {
    parts.push(`applicable_when=${aw.join('|')}`);
  } else if (typeof aw === 'string' && aw.trim()) {
    parts.push(`applicable_when=${aw.trim()}`);
  }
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
      noteMeta.applicableWhen ||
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

const CONDITION_DIMENSION_GROUPS = POLICY.condition_dimension_groups || {};
const HYGIENE_SYSTEM_SESSION_PREFIXES = (POLICY.hygiene_system_session_prefixes || []).map((p) => String(p).toLowerCase());
const HYGIENE_INJECTION_REGEXES = (POLICY.hygiene_injection_patterns || [])
  .map((pat) => {
    try { return new RegExp(pat, 'im'); } catch { return null; }
  })
  .filter(Boolean);
const HYGIENE_TRANSCRIPT_REGEXES = (POLICY.hygiene_transcript_patterns || [])
  .map((pat) => {
    try { return new RegExp(pat, 'i'); } catch { return null; }
  })
  .filter(Boolean);
const MULTI_SPEAKER_LINE_RE = /^(?:\[\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2})?[^\]]*\]\s*|\[\d{1,2}:\d{2}(?::\d{2})?\]\s*)?(User|Assistant|System|Human|AI|QQ|TG|Telegram|群友(?:[·・][^\s:：]{1,20})?|助手|用户)\s*[:：]\s+\S+/i;

function parseConditionArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  return String(raw).split(/[|,，]/).map((x) => x.trim()).filter(Boolean);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function aliasMatchesText(alias, normText) {
  const low = String(alias || '').trim().toLowerCase();
  if (!low || !normText) return false;
  if (/^[a-z0-9_.-]+$/.test(low)) {
    const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(low)}(?:$|[^a-z0-9_-])`, 'i');
    return re.test(normText);
  }
  return normText.includes(low);
}

export function evaluateNormativeCondition(record = {}, queryOrContext = '') {
  const rec = record || {};
  const noteMeta = parsePrimitivesFromNote(rec.note || '');
  const exclusions = parseConditionArray(
    rec.notApplicableWhen ?? rec.not_applicable_when ?? noteMeta.notApplicableWhen ?? null
  );
  const whitelists = parseConditionArray(
    rec.applicableWhen ?? rec.applicable_when ?? noteMeta.applicableWhen ?? null
  );

  if (exclusions.length === 0 && whitelists.length === 0) {
    return { applicable: true, matchedExclusion: null, matchedDimension: null, reason: null };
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
    return { applicable: true, matchedExclusion: null, matchedDimension: null, reason: null };
  }

  for (const excl of exclusions) {
    const low = excl ? excl.toLowerCase() : '';
    if (!low) continue;
    const hit = (/^[a-z0-9_.-]+$/.test(low) && low.length <= 4)
      ? aliasMatchesText(low, normContext)
      : normContext.includes(low);
    if (hit) {
      return {
        applicable: false,
        matchedExclusion: excl,
        matchedDimension: null,
        reason: 'blacklist_exclusion',
      };
    }
  }

  if (whitelists.length > 0 && CONDITION_DIMENSION_GROUPS && typeof CONDITION_DIMENSION_GROUPS === 'object') {
    const allowedByDim = new Map();
    for (const token of whitelists) {
      const tokLow = token.toLowerCase();
      for (const [dimension, members] of Object.entries(CONDITION_DIMENSION_GROUPS)) {
        if (!members || typeof members !== 'object') continue;
        for (const [memberKey, aliases] of Object.entries(members)) {
          const allNames = [memberKey, ...(Array.isArray(aliases) ? aliases : [])];
          const matched = allNames.some((name) => {
            const nameLow = String(name || '').trim().toLowerCase();
            if (!nameLow) return false;
            return tokLow === nameLow || aliasMatchesText(nameLow, tokLow);
          });
          if (matched) {
            if (!allowedByDim.has(dimension)) allowedByDim.set(dimension, new Set());
            allowedByDim.get(dimension).add(memberKey);
          }
        }
      }
    }

    for (const [dimension, allowedSet] of allowedByDim.entries()) {
      const members = CONDITION_DIMENSION_GROUPS[dimension];
      if (!members || typeof members !== 'object') continue;
      let mentionedAllowed = false;
      const mentionedSiblings = [];
      for (const [memberKey, aliases] of Object.entries(members)) {
        const allNames = [memberKey, ...(Array.isArray(aliases) ? aliases : [])];
        const hit = allNames.some((name) => aliasMatchesText(name, normContext));
        if (!hit) continue;
        if (allowedSet.has(memberKey)) {
          mentionedAllowed = true;
        } else {
          mentionedSiblings.push(memberKey);
        }
      }
      if (mentionedSiblings.length > 0 && !mentionedAllowed) {
        return {
          applicable: false,
          matchedExclusion: `applicable_when:${dimension}:${mentionedSiblings[0]}`,
          matchedDimension: dimension,
          reason: 'whitelist_sibling_mismatch',
        };
      }
    }
  }

  return { applicable: true, matchedExclusion: null, matchedDimension: null, reason: null };
}

export function classifyFrameContentHygiene({ text = '', sessionId = '', role = '', type = '' } = {}) {
  const rawText = String(text ?? '');
  const sid = String(sessionId || '').trim().toLowerCase();
  const normRole = String(role || '').trim().toLowerCase();
  const normType = String(type || '').trim().toLowerCase();
  const isInjectionMatch = HYGIENE_INJECTION_REGEXES.some((re) => re.test(rawText));

  if (sid && HYGIENE_SYSTEM_SESSION_PREFIXES.some((prefix) => sid.startsWith(prefix))) {
    if (normRole === 'user' || normType === 'user' || isInjectionMatch) {
      return {
        contentClass: 'injection',
        reason: 'system_wrapper_session',
        quarantineRecommended: true,
      };
    }
  }

  if (isInjectionMatch) {
    return {
      contentClass: 'injection',
      reason: 'prompt_wrapper_or_injection_block',
      quarantineRecommended: true,
    };
  }

  const isSacredAppendOnly =
    APPEND_ONLY_TYPES.has(normType) ||
    SACRED_EXEMPT_RE.test(rawText);

  if (!isSacredAppendOnly && rawText) {
    const isAssistantTurn = normRole === 'assistant' || normType === 'assistant';
    const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length >= 5) {
      let transcriptHits = 0;
      const speakers = new Set();
      let speakerLines = 0;
      for (const line of lines) {
        if (HYGIENE_TRANSCRIPT_REGEXES.some((re) => re.test(line))) {
          transcriptHits += 1;
        }
        const spMatch = MULTI_SPEAKER_LINE_RE.exec(line);
        if (spMatch) {
          speakerLines += 1;
          speakers.add(spMatch[1].toLowerCase());
        }
      }
      const hitTranscript = isAssistantTurn
        ? transcriptHits >= 8
        : (transcriptHits >= 5 || (speakerLines >= 5 && speakers.size >= 2));
      if (hitTranscript) {
        return {
          contentClass: 'secondhand_transcript',
          reason: 'pasted_log_or_transcript_dump',
          quarantineRecommended: true,
        };
      }
    }
  }

  return {
    contentClass: 'dialogue',
    reason: null,
    quarantineRecommended: false,
  };
}
