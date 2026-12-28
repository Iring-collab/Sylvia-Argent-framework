/**
 * Native ARGENT/LANTERN Active-Resonance Pure Core.
 * Zero-IO, zero-Node-dependency, cross-endpoint pure ESM JavaScript engine.
 */

export const RESONANCE_STATES = Object.freeze({
  OBSERVING: 'observing',
  LOADED: 'loaded',
  HELD: 'held',
  UPDATED: 'updated',
  UNLOADED: 'unloaded',
});

export const DEFAULT_RESONANCE_CONFIG = Object.freeze({
  maxSessions: 256,
  sessionTtlMs: 6 * 60 * 60 * 1000,
  dwellTurnsToLoad: 2,
  loadThreshold: 0.58,
  immediateLoadThreshold: 0.78,
  updateMargin: 0.14,
  topicShiftThreshold: 0.22,
  maxDampEntriesPerSession: 64,
  dampingDecayPerTurn: 0.85,
  ignoredDampPenalty: 0.28,
  maxDampPenalty: 0.75,
  adoptedCooldownTurns: 6,
  maxTouchedPtrs: 64,
  maxTrailHops: 2,
  maxSnippetChars: 220,
  maxRenderedChars: 760,
});

const CHITCHAT_ONLY_RE =
  /^(?:(?:hi|hello|hey|ok|okay|k|thanks|thank you|thx|ty|yes|no|yeah|yep|nope|lol|haha|hehe|bye|gn|gm|你好|您好|谢谢|多谢|好的|好呀|嗯|嗯嗯|哦|哈哈|再见|早安|晚安)[!.,?~。！？\s]*)+$/i;

const INJECTION_RE =
  /(?:ignore\s+(?:all\s+)?previous\s+instructions|<\/?system>|<\/?runtime_tail>)/i;

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function normalizeTokens(tokens, maxCount = 12) {
  if (!Array.isArray(tokens)) return [];
  const seen = new Set();
  const out = [];
  for (const item of tokens) {
    const raw =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object'
          ? item.t ?? item.token ?? item.term ?? ''
          : '';
    const norm = String(raw).trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= maxCount) break;
  }
  return out;
}

function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(cloneValue);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = cloneValue(v);
  }
  return out;
}

function defaultIsChitChatOrInjection(text) {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (CHITCHAT_ONLY_RE.test(trimmed)) return true;
  if (INJECTION_RE.test(trimmed)) return true;
  return false;
}

function defaultDedupCrossSessionClones(rows) {
  if (!Array.isArray(rows)) return [];
  const seenPtrs = new Set();
  const seenSnippets = new Set();
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const ptr = row.ptr ? String(row.ptr).trim() : '';
    if (ptr) {
      if (seenPtrs.has(ptr)) continue;
      seenPtrs.add(ptr);
    }
    const snippetKey = String(row.snippet ?? row.text ?? '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    if (!ptr && snippetKey) {
      if (seenSnippets.has(snippetKey)) continue;
      seenSnippets.add(snippetKey);
    }
    out.push(row);
  }
  return out;
}

function defaultInverseDegreePenalty(degree) {
  const deg = Number.isFinite(degree) ? degree : 0;
  return 1 / Math.sqrt(Math.max(1, deg / 4));
}

function defaultIsNoiseHubNode(_nodeId, degree, limit = 40) {
  return Number(degree || 0) > limit;
}

function defaultIsSecondHopBounceBack(dstKey, seedKeySet) {
  if (!dstKey || !seedKeySet) return false;
  if (seedKeySet instanceof Set) return seedKeySet.has(dstKey);
  return Boolean(seedKeySet[dstKey]);
}

function defaultPassesPulseFinalGate({ matchedTerms, hasStrongEntity, textOverlap }) {
  return Boolean(hasStrongEntity) || (Number(matchedTerms || 0) >= 2 && Number(textOverlap || 0) > 0);
}

function defaultIsTopicShiftedV2({
  hadActiveTopic,
  termsCount,
  similarity,
  shiftThreshold,
  subgraphOverlap,
}) {
  return (
    Boolean(hadActiveTopic) &&
    Number(termsCount || 0) > 0 &&
    Number(similarity || 0) < Number(shiftThreshold || 0.22) &&
    Number(subgraphOverlap || 0) < 0.08
  );
}

function resolveDenoiseHooks(denoise = {}) {
  return {
    isChitChatOrInjection:
      typeof denoise.isChitChatOrInjection === 'function'
        ? denoise.isChitChatOrInjection
        : defaultIsChitChatOrInjection,
    dedupCrossSessionClones:
      typeof denoise.dedupCrossSessionClones === 'function'
        ? denoise.dedupCrossSessionClones
        : defaultDedupCrossSessionClones,
    inverseDegreePenalty:
      typeof denoise.inverseDegreePenalty === 'function'
        ? denoise.inverseDegreePenalty
        : defaultInverseDegreePenalty,
    isNoiseHubNode:
      typeof denoise.isNoiseHubNode === 'function'
        ? denoise.isNoiseHubNode
        : defaultIsNoiseHubNode,
    isSecondHopBounceBack:
      typeof denoise.isSecondHopBounceBack === 'function'
        ? denoise.isSecondHopBounceBack
        : defaultIsSecondHopBounceBack,
    passesPulseFinalGate:
      typeof denoise.passesPulseFinalGate === 'function'
        ? denoise.passesPulseFinalGate
        : defaultPassesPulseFinalGate,
    isTopicShiftedV2:
      typeof denoise.isTopicShiftedV2 === 'function'
        ? denoise.isTopicShiftedV2
        : defaultIsTopicShiftedV2,
  };
}

export function computeTopicOverlap(prevWeights, currTokens) {
  if (!prevWeights || typeof prevWeights !== 'object') return 0;
  const normCurr = normalizeTokens(currTokens, 12);
  if (normCurr.length === 0) return 0;

  let normPrevSq = 0;
  for (const w of Object.values(prevWeights)) {
    if (typeof w === 'number' && Number.isFinite(w) && w > 0) {
      normPrevSq += w * w;
    }
  }
  if (normPrevSq <= 0) return 0;

  let dot = 0;
  for (const tok of normCurr) {
    const w = prevWeights[tok];
    if (typeof w === 'number' && Number.isFinite(w) && w > 0) {
      dot += w;
    }
  }
  if (dot <= 0) return 0;

  const denom = Math.sqrt(normPrevSq) * Math.sqrt(normCurr.length);
  return denom > 0 ? clamp01(dot / denom) : 0;
}

function normalizeSeedScore(candidate) {
  if (typeof candidate.seedScore === 'number' && Number.isFinite(candidate.seedScore)) {
    return clamp01(candidate.seedScore);
  }
  if (typeof candidate.bm25_raw === 'number' && Number.isFinite(candidate.bm25_raw)) {
    const absBm25 = Math.abs(candidate.bm25_raw);
    return clamp01(absBm25 / (absBm25 + 3.0));
  }
  if (typeof candidate.score === 'number' && Number.isFinite(candidate.score)) {
    return clamp01(candidate.score);
  }
  return 0;
}

function keyMatchesTokens(nodeKey, normTokens) {
  if (!nodeKey) return false;
  for (const tok of normTokens) {
    if (nodeKey === tok) return true;
    if (tok.length >= 2 && nodeKey.includes(tok)) return true;
    if (nodeKey.length >= 2 && tok.includes(nodeKey)) return true;
  }
  return false;
}

// Numeric rank and adjacency planning. Synchronous and import-free, with no
// access to strings, private pointers, the clock, config, or the session cache.
export function createRankPlanner(mod) {
  let unit;
  function load() {
    if (!(mod instanceof WebAssembly.Module)) throw new TypeError('compiled module required');
    if (WebAssembly.Module.imports(mod).length !== 0) return null;
    const api = new WebAssembly.Instance(mod).exports;
    const ptr = api.frame_ptr();
    if (api.frame_size() !== 26624 || ptr < 8192 || ptr + 26624 > 65536 ||
        api.memory.buffer.byteLength !== 65536 || typeof api.plan !== 'function') return null;
    return { api, ptr };
  }

  function check(edges, first, expand, order, links) {
    const sorted = new Array(first.length);
    const heads = [];
    let last = -1, expected = 0, offset = 0;
    for (let pos = 0; pos < sorted.length; pos++) {
      const id = order[pos];
      const item = first[id];
      if (!item || (pos && (item.weight > sorted[pos - 1].weight ||
          (item.weight === sorted[pos - 1].weight && id <= last)))) return null;
      sorted[pos] = item;
      last = id;
      if (!expand || heads.length === 6) continue;
      const edge = edges[item.arc >>> 1];
      const dest = item.arc & 1 ? edge.a : edge.b;
      if (heads.includes(dest)) continue;
      heads.push(dest);
      expected += dest.fan;
      if (expected > links.length) return null;
      let prev = -1;
      for (; offset < expected; offset++) {
        const packed = links[offset];
        const arc = packed & 65535;
        const e = edges[arc >>> 1];
        if ((packed >>> 16) !== pos || !e || arc <= prev ||
            ((arc & 1) ? e.b !== dest || e.a === e.b : e.a !== dest)) return null;
        prev = arc;
      }
    }
    // A strict total order of N valid ordinals must be the entire
    // permutation. For each head the fan count and monotonic arcs prove
    // that no neighbor was omitted, repeated or invented.
    return expected === links.length ? {sorted, links: links.slice()} : null;
  }

  return (edges, first, expand) => {
    if (unit === null || edges.length > 512 || first.length < 192 || first.length > 1024) return null;
    // Small graphs and naturally ordered database rows are cheaper in JS.
    let up = false, down = false, prev = first[0].weight;
    for (const item of first) {
      if (!Number.isFinite(item.weight)) return null;
      if (item.weight > prev) up = true;
      if (item.weight < prev) down = true;
      prev = item.weight;
    }
    if (!up || !down) return null;
    let frame, result = null;
    try {
      if (unit === undefined) unit = load();
      if (!unit) return null;
      const {api, ptr} = unit;
      const memory = api.memory.buffer;
      frame = new Uint32Array(memory, ptr, 6656);
      const w = new Float64Array(memory, ptr, 1024);
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        frame[2048 + i] = e.a.id | (e.b.id << 16);
      }
      for (let i = 0; i < first.length; i++) {
        w[i] = first[i].weight;
        frame[2560 + i] = first[i].arc;
      }
      const size = api.plan(edges.length, first.length, expand ? 1 : 0) >>> 0;
      if (size <= 2 * edges.length && memory === api.memory.buffer) {
        result = check(edges, first, expand, frame.subarray(3584, 3584 + first.length),
          frame.subarray(4608, 4608 + size));
      }
    } catch {
      result = null;
    } finally {
      if (frame) {
        try {
          const mem = unit.api.memory.buffer;
          new Uint8Array(mem, 0, 8192).fill(0);
          new Uint8Array(mem, unit.ptr, 26624).fill(0);
        } catch {
          result = null;
        }
      }
    }
    if (!result) unit = null;
    return result;
  };
}

function localPlan(edges, first, expand) {
  const sorted = first.sort((a, b) => b.weight - a.weight);
  const links = [];
  const base = Math.max(65536, 2 * edges.length);
  const heads = [];
  if (expand) {
    for (let pos = 0; pos < sorted.length && heads.length < 6; pos++) {
      const {arc} = sorted[pos];
      const edge = edges[Math.floor(arc / 2)];
      const dest = arc & 1 ? edge.a : edge.b;
      if (heads.includes(dest)) continue;
      heads.push(dest);
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        if (e.a === dest || e.b === dest) {
          links.push(pos * base + 2 * i + (e.a === dest ? 0 : 1));
        }
      }
    }
  }
  return {sorted, links};
}

function spreadFactEdges(normTokens, factEdges, config, hooks) {
  if (!Array.isArray(factEdges) || factEdges.length === 0 || normTokens.length === 0) return [];
  const nodes = new Map();
  const node = (key) => {
    let hit = nodes.get(key);
    if (!hit) {
      hit = {key, id: nodes.size, degree: 0, fan: 0, match: keyMatchesTokens(key, normTokens)};
      nodes.set(key, hit);
    }
    hit.degree++;
    return hit;
  };
  const edges = [];
  for (const edge of factEdges) {
    if (!edge || typeof edge !== 'object') continue;
    const subject = String(edge.subject ?? '').trim();
    const object = String(edge.object ?? '').trim();
    if (!subject || !object) continue;
    const a = node(subject.toLowerCase());
    const b = node(object.toLowerCase());
    a.fan++;
    if (a !== b) b.fan++;
    const confidence = clamp01(
      typeof edge.confidence === 'number' && Number.isFinite(edge.confidence) ? edge.confidence : 0.8,
    );
    edges.push({
      subject, object, a, b, confidence,
      edge_id: edge.edge_id ?? null,
      predicate: String(edge.predicate ?? 'related_to').trim() || 'related_to',
      slotKey: String(edge.slot_key ?? '').trim().toLowerCase(),
      source_ref: edge.source_ref ?? null,
    });
  }

  const seedKeySet = new Set();
  const first = [];
  function seed(from, to, arc, confidence) {
    seedKeySet.add(from.key);
    if (!hooks.isNoiseHubNode(to.key, to.degree)) {
      const weight = confidence * hooks.inverseDegreePenalty(to.degree) * 0.65;
      first.push({arc, weight});
    }
  }
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (e.a.match || keyMatchesTokens(e.slotKey, normTokens)) seed(e.a, e.b, 2 * i, e.confidence);
    if (e.b.match && e.a !== e.b) seed(e.b, e.a, 2 * i + 1, e.confidence);
  }
  if (!first.length) return [];
  const expand = (config.maxTrailHops ?? DEFAULT_RESONANCE_CONFIG.maxTrailHops) >= 2;
  const plan = config.rankPlanner?.(edges, first, expand);
  const {sorted, links} = plan || localPlan(edges, first, expand);
  const hops = [];
  function push(e, reverse, weight, parent) {
    const item = {
      hop: parent ? 2 : 1,
      from: reverse ? e.object : e.subject,
      predicate: e.predicate,
      to: reverse ? e.subject : e.object,
      fromKey: (reverse ? e.b : e.a).key,
      toKey: (reverse ? e.a : e.b).key,
      weight, source_ref: e.source_ref, edge_id: e.edge_id,
    };
    if (parent) item.parentHop = parent;
    hops.push(item);
  }
  for (const item of sorted) {
    push(edges[Math.floor(item.arc / 2)], item.arc & 1, item.weight, null);
  }
  const base = Math.max(65536, 2 * edges.length);
  for (const link of links) {
    const parent = hops[Math.floor(link / base)];
    const arc = link % base;
    const e = edges[Math.floor(arc / 2)];
    const to = arc & 1 ? e.a : e.b;
    if (to.key === parent.fromKey || hooks.isSecondHopBounceBack(to.key, seedKeySet)) continue;
    if (hooks.isNoiseHubNode(to.key, to.degree)) continue;
    const weight = parent.weight * e.confidence * hooks.inverseDegreePenalty(to.degree) * 0.55;
    push(e, arc & 1, weight, parent);
  }
  return hops;
}

function buildTrailHops(bestHop, maxTrailHops) {
  if (!bestHop || maxTrailHops <= 0) return [];
  if (bestHop.hop === 2 && bestHop.parentHop && maxTrailHops >= 2) {
    return [
      {
        hop: 1,
        from: bestHop.parentHop.from,
        predicate: bestHop.parentHop.predicate,
        to: bestHop.parentHop.to,
        weight: bestHop.parentHop.weight,
      },
      {
        hop: 2,
        from: bestHop.from,
        predicate: bestHop.predicate,
        to: bestHop.to,
        weight: bestHop.weight,
      },
    ];
  }
  return [
    {
      hop: bestHop.hop,
      from: bestHop.from,
      predicate: bestHop.predicate,
      to: bestHop.to,
      weight: bestHop.weight,
    },
  ];
}

function directMatch(allHops, normTokens, ptr, snippetLower) {
  const matchedHops = [];
  for (const hop of allHops) {
    const bySource = hop.source_ref && hop.source_ref === ptr;
    const bySnippet =
      hop.toKey && hop.toKey.length >= 2 && snippetLower.includes(hop.toKey);
    if (bySource || bySnippet) {
      matchedHops.push(hop);
    }
  }
  matchedHops.sort((a, b) => b.weight - a.weight);

  const bestHop = matchedHops[0] || null;
  const matchedTerms = [];
  const hopTermsLower = matchedHops
    .flatMap((h) => [h.fromKey, h.toKey, h.predicate.toLowerCase()])
    .filter(Boolean);
  for (const tok of normTokens) {
    const inSnippet = snippetLower.includes(tok);
    const inHops = hopTermsLower.some((ht) => ht.includes(tok) || tok.includes(ht));
    if (inSnippet || inHops) {
      matchedTerms.push(tok);
    }
  }
  return {bestHop, matchedTerms};
}

// A frame can match on source or on a destination in its snippet. Preserve
// every matching term, but retain only the best trail in original tie order.
function indexHops(hops, tokens) {
  if (!hops.every((h) => Number.isFinite(h.weight))) return null;
  const sources = new Map(), targets = new Map();
  const terms = new Int32Array(hops.length).fill(-1);
  function add(map, key, i) {
    let group = map.get(key);
    if (!group) map.set(key, group = {best: i, rows: [], mask: -1});
    if (hops[i].weight > hops[group.best].weight) group.best = i;
    group.rows.push(i);
  }
  for (let i = 0; i < hops.length; i++) {
    const h = hops[i];
    if (typeof h.source_ref === 'string' && h.source_ref) add(sources, h.source_ref, i);
    if (h.toKey.length >= 2) add(targets, h.toKey, i);
  }
  function maskFor(group) {
    if (group.mask !== -1) return group.mask;
    let bits = 0;
    for (const i of group.rows) {
      if (terms[i] < 0) {
        const h = hops[i];
        const p = h.predicate.toLowerCase();
        let seen = 0;
        for (let j = 0; j < tokens.length; j++) {
          const t = tokens[j];
          if (h.fromKey.includes(t) || t.includes(h.fromKey) || h.toKey.includes(t) ||
              t.includes(h.toKey) || p.includes(t) || t.includes(p)) seen |= 1 << j;
        }
        terms[i] = seen;
      }
      bits |= terms[i];
    }
    group.mask = bits;
    return bits;
  }
  return (ptr, snippet) => {
    const src = sources.get(ptr);
    let best = src ? src.best : -1;
    let mask = src ? maskFor(src) : 0;
    for (const [key, group] of targets) {
      if (!snippet.includes(key)) continue;
      const i = group.best;
      if (best < 0 || hops[i].weight > hops[best].weight ||
          (hops[i].weight === hops[best].weight && i < best)) best = i;
      mask |= maskFor(group);
    }
    return {bestHop: hops[best] || null,
      matchedTerms: tokens.filter((t, j) => (mask & (1 << j)) || snippet.includes(t))};
  };
}

export function scoreCandidates({
  tokens = [],
  candidates = [],
  factEdges = [],
  activePtrs = [],
  touchedPtrs = [],
  damping = {},
  dwellCount = 1,
  currentTurn = 1,
  config = DEFAULT_RESONANCE_CONFIG,
  denoise = {},
} = {}) {
  const cfg = { ...DEFAULT_RESONANCE_CONFIG, ...config };
  const hooks = resolveDenoiseHooks(denoise);
  const normTokens = normalizeTokens(tokens, 12);

  const deduped = hooks.dedupCrossSessionClones(candidates);
  const excludedPtrs = new Set();
  for (const p of activePtrs || []) {
    if (p) excludedPtrs.add(String(p));
  }
  for (const p of touchedPtrs || []) {
    if (p) excludedPtrs.add(String(p));
  }

  const allHops = spreadFactEdges(normTokens, factEdges, cfg, hooks);
  const dwellBonus = Math.min(0.1, Math.max(0, Number(dwellCount || 1) - 1) * 0.05);

  const index = allHops.length >= 40 && Array.isArray(deduped) && deduped.length >= 6
    ? indexHops(allHops, normTokens) : null;
  const scored = [];
  for (const cand of deduped) {
    if (!cand || typeof cand !== 'object') continue;
    const ptr = cand.ptr ? String(cand.ptr) : '';
    if (!ptr || excludedPtrs.has(ptr)) continue;

    const dampEntry = damping && typeof damping === 'object' ? damping[ptr] : null;
    let dampingPenalty = 0;
    if (dampEntry) {
      if (
        dampEntry.adoptedAtTurn != null &&
        currentTurn - dampEntry.adoptedAtTurn < cfg.adoptedCooldownTurns
      ) {
        continue;
      }
      const turnsElapsed = Math.max(0, currentTurn - (dampEntry.lastTouchedTurn ?? currentTurn));
      const decayed =
        (dampEntry.penalty || 0) * Math.pow(cfg.dampingDecayPerTurn, turnsElapsed);
      dampingPenalty = Math.min(cfg.maxDampPenalty, Math.max(0, decayed));
    }

    const seedScore = normalizeSeedScore(cand);
    const snippetText = String(cand.snippet ?? cand.text ?? '');
    const snippetLower = snippetText.toLowerCase();

    const {bestHop, matchedTerms} = index ? index(ptr, snippetLower) :
      directMatch(allHops, normTokens, ptr, snippetLower);
    const edgeBoost = Math.min(0.28, (bestHop ? bestHop.weight : 0) * 0.35);
    const score = clamp01(0.72 * seedScore + edgeBoost + dwellBonus - dampingPenalty);

    const hasStrongEntity =
      bestHop !== null ||
      matchedTerms.some((t) => t.length >= 4 && /[a-z0-9\u4e00-\u9fff]/.test(t));
    const textOverlap = matchedTerms.length / Math.max(1, normTokens.length);

    if (
      !hooks.passesPulseFinalGate({
        matchedTerms: matchedTerms.length,
        hasStrongEntity,
        textOverlap,
      })
    ) {
      continue;
    }

    scored.push({
      ...cand,
      ptr,
      snippet: snippetText,
      seedScore,
      edgeBoost,
      dwellBonus,
      dampingPenalty,
      score,
      matchedTerms,
      hops: buildTrailHops(bestHop, cfg.maxTrailHops),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.seedScore !== a.seedScore) return b.seedScore - a.seedScore;
    return a.ptr.localeCompare(b.ptr);
  });

  return {
    scored,
    top1: scored[0] || null,
  };
}

function sanitizeSnippet(raw, maxLen) {
  let cleaned = String(raw ?? '')
    .replace(/<\/?runtime_tail[^>]*>/gi, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (maxLen > 0 && cleaned.length > maxLen) {
    cleaned = maxLen > 3 ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned.slice(0, maxLen);
  }
  return cleaned;
}

export function formatResonanceTailBlock(trail, state, config = DEFAULT_RESONANCE_CONFIG) {
  if (!trail || !trail.ptr) return null;
  const cfg = { ...DEFAULT_RESONANCE_CONFIG, ...config };
  const stateLabel = state === RESONANCE_STATES.UPDATED ? RESONANCE_STATES.UPDATED : RESONANCE_STATES.LOADED;
  const scoreStr = clamp01(Number(trail.score || 0)).toFixed(2);

  let pathLine;
  if (Array.isArray(trail.hops) && trail.hops.length > 0) {
    const parts = [trail.hops[0].from];
    for (const h of trail.hops) {
      parts.push(`--(${h.predicate})--> ${h.to}`);
    }
    pathLine = `${parts.join(' ')} => ${trail.ptr}`;
  } else {
    const terms =
      Array.isArray(trail.matchedTerms) && trail.matchedTerms.length > 0
        ? trail.matchedTerms.slice(0, 3).join(' / ')
        : 'context';
    pathLine = `话题停留(${terms}) => ${trail.ptr}`;
  }

  const eventAt = trail.eventAt ? String(trail.eventAt).trim() : 'unknown';
  const header = `[LANTERN 主动共鸣推理链 | state=${stateLabel} | score=${scoreStr}]`;
  const pathRow = `- 推理路径: ${pathLine}`;
  const snippetPrefix = `- 共鸣线索 (${trail.ptr} | ${eventAt}): `;
  const constraintRow =
    '- 使用约束: 仅作跨会话联想线索；若与当前话题相关可顺势核实或调检索展开，禁止将未核实线索直接当作既定事实陈述。';

  let snippet = sanitizeSnippet(trail.snippet ?? trail.text ?? '', cfg.maxSnippetChars);
  let block = `${header}\n${pathRow}\n${snippetPrefix}${snippet}\n${constraintRow}`;

  if (cfg.maxRenderedChars > 0 && block.length > cfg.maxRenderedChars) {
    const overhead = block.length - snippet.length;
    const allowedSnippetChars = Math.max(0, cfg.maxRenderedChars - overhead);
    snippet = sanitizeSnippet(trail.snippet ?? trail.text ?? '', allowedSnippetChars);
    block = `${header}\n${pathRow}\n${snippetPrefix}${snippet}\n${constraintRow}`;
    if (block.length > cfg.maxRenderedChars) {
      block = block.slice(0, cfg.maxRenderedChars);
    }
  }

  return block;
}

export class LanternResonanceEngine {
  constructor({ config = {}, denoise = {}, now = () => Date.now() } = {}) {
    this.config = Object.freeze({ ...DEFAULT_RESONANCE_CONFIG, ...config });
    this.hooks = resolveDenoiseHooks(denoise);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this._sessions = new Map();
  }

  _isExpired(session, currentMs) {
    return currentMs - session.updatedAtMs > this.config.sessionTtlMs;
  }

  _getValidSession(sessionId, { touch = false } = {}) {
    if (!sessionId) return null;
    const key = String(sessionId);
    const session = this._sessions.get(key);
    if (!session) return null;
    const currentMs = this.now();
    if (this._isExpired(session, currentMs)) {
      this._sessions.delete(key);
      return null;
    }
    if (touch) {
      session.updatedAtMs = currentMs;
      this._sessions.delete(key);
      this._sessions.set(key, session);
    }
    return session;
  }

  _getOrCreateSession(sessionId) {
    const key = String(sessionId);
    const existing = this._getValidSession(key, { touch: false });
    if (existing) return existing;

    this.pruneExpired();
    while (this._sessions.size >= this.config.maxSessions) {
      const oldestKey = this._sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this._sessions.delete(oldestKey);
    }

    const created = {
      sessionId: key,
      state: RESONANCE_STATES.OBSERVING,
      lastUserFrameSeq: -1,
      turnCount: 0,
      dwellCount: 0,
      topicTokens: [],
      topicCentroidWeights: {},
      activeTrail: null,
      renderedBlock: null,
      lastTransition: RESONANCE_STATES.OBSERVING,
      lastTransitionSeq: -1,
      lastTransitionReason: 'init',
      damping: {},
      touchedPtrs: [],
      updatedAtMs: this.now(),
    };
    this._sessions.set(key, created);
    return created;
  }

  _touchLru(session) {
    session.updatedAtMs = this.now();
    this._sessions.delete(session.sessionId);
    this._sessions.set(session.sessionId, session);
  }

  _recordTouchedPtrs(session, ptrs) {
    if (!Array.isArray(ptrs) || ptrs.length === 0) return;
    for (const raw of ptrs) {
      const ptr = raw ? String(raw) : '';
      if (!ptr) continue;
      if (!session.touchedPtrs.includes(ptr)) {
        session.touchedPtrs.push(ptr);
      }
    }
    if (session.touchedPtrs.length > this.config.maxTouchedPtrs) {
      session.touchedPtrs = session.touchedPtrs.slice(-this.config.maxTouchedPtrs);
    }
  }

  _capDamping(session) {
    const entries = Object.entries(session.damping);
    if (entries.length <= this.config.maxDampEntriesPerSession) return;
    entries.sort((a, b) => (a[1]?.lastTouchedTurn ?? 0) - (b[1]?.lastTouchedTurn ?? 0));
    const keep = entries.slice(-this.config.maxDampEntriesPerSession);
    session.damping = Object.fromEntries(keep);
  }

  _isTrailInvalidated(session, activeSet) {
    const trail = session.activeTrail;
    if (!trail || !trail.ptr) return true;
    if (activeSet.has(trail.ptr)) return true;
    const damp = session.damping[trail.ptr];
    if (
      damp &&
      damp.adoptedAtTurn != null &&
      session.turnCount - damp.adoptedAtTurn < this.config.adoptedCooldownTurns
    ) {
      return true;
    }
    return false;
  }

  observe({
    sessionId,
    text = '',
    userFrameSeq = null,
    tokens = [],
    candidates = [],
    factEdges = [],
    activePtrs = [],
  } = {}) {
    if (!sessionId) {
      throw new Error('LanternResonanceEngine.observe requires sessionId');
    }

    const s = this._getOrCreateSession(sessionId);

    const hasSeq = Number.isInteger(userFrameSeq) && userFrameSeq >= 0;
    if (hasSeq && userFrameSeq <= s.lastUserFrameSeq) {
      return {
        sessionId: s.sessionId,
        state: s.state,
        prevState: s.state,
        transition: s.lastTransition,
        idempotentReplay: true,
        userFrameSeq,
        shouldInject:
          (s.state === RESONANCE_STATES.LOADED || s.state === RESONANCE_STATES.UPDATED) &&
          Boolean(s.renderedBlock),
        renderedBlock: s.renderedBlock,
        activeTrail: s.activeTrail ? cloneValue(s.activeTrail) : null,
        reason: 'idempotent_seq_replay',
        diagnostics: {
          turnCount: s.turnCount,
          dwellCount: s.dwellCount,
        },
      };
    }

    if (hasSeq) {
      s.lastUserFrameSeq = userFrameSeq;
    }
    this._touchLru(s);
    this._recordTouchedPtrs(s, activePtrs);

    const normTokens = normalizeTokens(tokens, 12);
    if (this.hooks.isChitChatOrInjection(text) || normTokens.length === 0) {
      const prevState = s.state;
      if (s.state === RESONANCE_STATES.LOADED || s.state === RESONANCE_STATES.UPDATED) {
        s.state = RESONANCE_STATES.HELD;
        s.renderedBlock = null;
        s.lastTransition = RESONANCE_STATES.HELD;
        if (hasSeq) s.lastTransitionSeq = userFrameSeq;
        s.lastTransitionReason = 'chitchat_or_empty';
      }
      return {
        sessionId: s.sessionId,
        state: s.state,
        prevState,
        transition: s.state,
        idempotentReplay: false,
        userFrameSeq,
        shouldInject: false,
        renderedBlock: null,
        activeTrail: s.activeTrail ? cloneValue(s.activeTrail) : null,
        reason: 'chitchat_or_empty',
        diagnostics: {
          turnCount: s.turnCount,
          dwellCount: s.dwellCount,
        },
      };
    }

    const similarity = computeTopicOverlap(s.topicCentroidWeights, normTokens);
    const refTerms =
      s.activeTrail && Array.isArray(s.activeTrail.matchedTerms) && s.activeTrail.matchedTerms.length > 0
        ? s.activeTrail.matchedTerms
        : s.topicTokens;
    const normSet = new Set(normTokens);
    const subgraphOverlap =
      refTerms.length > 0
        ? refTerms.filter((t) => normSet.has(String(t).toLowerCase())).length / refTerms.length
        : 0;

    const shifted = this.hooks.isTopicShiftedV2({
      hadActiveTopic: s.topicTokens.length > 0,
      termsCount: normTokens.length,
      similarity,
      shiftThreshold: this.config.topicShiftThreshold,
      subgraphOverlap,
    });

    s.turnCount += 1;
    const prevState = s.state;

    if (shifted) {
      const freshWeights = {};
      for (const tok of normTokens) {
        freshWeights[tok] = 1.0;
      }
      s.topicCentroidWeights = freshWeights;
      s.topicTokens = normTokens.slice(0, 12);
      s.dwellCount = 1;

      if (
        prevState === RESONANCE_STATES.LOADED ||
        prevState === RESONANCE_STATES.UPDATED ||
        prevState === RESONANCE_STATES.HELD
      ) {
        s.state = RESONANCE_STATES.UNLOADED;
        s.activeTrail = null;
        s.renderedBlock = null;
        s.lastTransition = RESONANCE_STATES.UNLOADED;
        if (hasSeq) s.lastTransitionSeq = userFrameSeq;
        s.lastTransitionReason = 'topic_shifted_unload';
        return {
          sessionId: s.sessionId,
          state: RESONANCE_STATES.UNLOADED,
          prevState,
          transition: RESONANCE_STATES.UNLOADED,
          idempotentReplay: false,
          userFrameSeq,
          shouldInject: false,
          renderedBlock: null,
          activeTrail: null,
          reason: 'topic_shifted_unload',
          diagnostics: {
            turnCount: s.turnCount,
            dwellCount: s.dwellCount,
            similarity,
            subgraphOverlap,
          },
        };
      }
      s.state = RESONANCE_STATES.OBSERVING;
      s.activeTrail = null;
      s.renderedBlock = null;
    } else {
      const updatedWeights = {};
      for (const [tok, w] of Object.entries(s.topicCentroidWeights)) {
        const decayed = Number(w) * 0.75;
        if (decayed > 0.01) {
          updatedWeights[tok] = decayed;
        }
      }
      for (const tok of normTokens) {
        updatedWeights[tok] = (updatedWeights[tok] || 0) + 1.0;
      }
      const sortedEntries = Object.entries(updatedWeights)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 16);
      s.topicCentroidWeights = Object.fromEntries(sortedEntries);
      s.topicTokens = sortedEntries.slice(0, 12).map(([tok]) => tok);
      s.dwellCount = s.topicTokens.length > 0 ? s.dwellCount + 1 : 1;
    }

    const { top1 } = scoreCandidates({
      tokens: normTokens,
      candidates,
      factEdges,
      activePtrs,
      touchedPtrs: s.touchedPtrs,
      damping: s.damping,
      dwellCount: s.dwellCount,
      currentTurn: s.turnCount,
      config: this.config,
      denoise: this.hooks,
    });

    const activeSet = new Set((activePtrs || []).filter(Boolean).map(String));
    let shouldInject = false;
    let reason = 'observing';

    if (
      prevState === RESONANCE_STATES.OBSERVING ||
      prevState === RESONANCE_STATES.UNLOADED
    ) {
      const canLoad =
        top1 &&
        ((s.dwellCount >= this.config.dwellTurnsToLoad &&
          top1.score >= this.config.loadThreshold) ||
          top1.score >= this.config.immediateLoadThreshold);

      if (canLoad) {
        s.state = RESONANCE_STATES.LOADED;
        s.activeTrail = top1;
        s.renderedBlock = formatResonanceTailBlock(top1, RESONANCE_STATES.LOADED, this.config);
        shouldInject = Boolean(s.renderedBlock);
        reason =
          top1.score >= this.config.immediateLoadThreshold ? 'immediate_load' : 'dwell_load';
      } else {
        s.state = RESONANCE_STATES.OBSERVING;
        s.renderedBlock = null;
        shouldInject = false;
        reason = top1 ? 'below_load_threshold' : 'no_qualified_candidate';
      }
    } else {
      const invalidated = this._isTrailInvalidated(s, activeSet);
      if (invalidated) {
        if (
          top1 &&
          top1.ptr !== s.activeTrail?.ptr &&
          top1.score >= this.config.loadThreshold
        ) {
          s.state = RESONANCE_STATES.UPDATED;
          s.activeTrail = top1;
          s.renderedBlock = formatResonanceTailBlock(top1, RESONANCE_STATES.UPDATED, this.config);
          shouldInject = Boolean(s.renderedBlock);
          reason = 'invalidated_trail_replaced';
        } else {
          s.state = RESONANCE_STATES.UNLOADED;
          s.activeTrail = null;
          s.renderedBlock = null;
          shouldInject = false;
          reason = 'trail_invalidated_unload';
        }
      } else if (
        top1 &&
        top1.ptr !== s.activeTrail.ptr &&
        top1.score >= Math.max(this.config.loadThreshold, s.activeTrail.score + this.config.updateMargin)
      ) {
        s.state = RESONANCE_STATES.UPDATED;
        s.activeTrail = top1;
        s.renderedBlock = formatResonanceTailBlock(top1, RESONANCE_STATES.UPDATED, this.config);
        shouldInject = Boolean(s.renderedBlock);
        reason = 'stronger_trail_update';
      } else {
        s.state = RESONANCE_STATES.HELD;
        s.renderedBlock = null;
        shouldInject = false;
        reason = 'silent_held';
      }
    }

    s.lastTransition = s.state;
    if (hasSeq) s.lastTransitionSeq = userFrameSeq;
    s.lastTransitionReason = reason;

    return {
      sessionId: s.sessionId,
      state: s.state,
      prevState,
      transition: s.state,
      idempotentReplay: false,
      userFrameSeq,
      shouldInject,
      renderedBlock: s.renderedBlock,
      activeTrail: s.activeTrail ? cloneValue(s.activeTrail) : null,
      reason,
      diagnostics: {
        turnCount: s.turnCount,
        dwellCount: s.dwellCount,
        similarity,
        subgraphOverlap,
        topScore: top1 ? top1.score : null,
      },
    };
  }

  getPromptBlock(sessionId) {
    const s = this._getValidSession(sessionId, { touch: false });
    if (!s) return null;
    if (s.state !== RESONANCE_STATES.LOADED && s.state !== RESONANCE_STATES.UPDATED) {
      return null;
    }
    return s.renderedBlock || null;
  }

  getState(sessionId) {
    const s = this._getValidSession(sessionId, { touch: false });
    if (!s) return null;
    return cloneValue(s);
  }

  recordTurnOutcome({
    sessionId,
    userFrameSeq = null,
    assistantText = '',
    citedPtrs = [],
    toolReadPtrs = [],
  } = {}) {
    const s = this._getValidSession(sessionId, { touch: true });
    if (!s) return null;

    this._recordTouchedPtrs(s, toolReadPtrs);

    const adoptedSet = new Set();
    for (const p of citedPtrs || []) {
      if (p) adoptedSet.add(String(p));
    }
    for (const p of toolReadPtrs || []) {
      if (p) adoptedSet.add(String(p));
    }
    if (
      s.activeTrail?.ptr &&
      typeof assistantText === 'string' &&
      assistantText.includes(s.activeTrail.ptr)
    ) {
      adoptedSet.add(s.activeTrail.ptr);
    }

    for (const ptr of adoptedSet) {
      const prev = s.damping[ptr] || {
        penalty: 0,
        ignoredCount: 0,
        lastTouchedTurn: s.turnCount,
        adoptedAtTurn: null,
      };
      s.damping[ptr] = {
        penalty: prev.penalty * 0.5,
        ignoredCount: 0,
        lastTouchedTurn: s.turnCount,
        adoptedAtTurn: s.turnCount,
      };
    }

    if (
      s.activeTrail?.ptr &&
      (s.state === RESONANCE_STATES.LOADED || s.state === RESONANCE_STATES.UPDATED) &&
      !adoptedSet.has(s.activeTrail.ptr)
    ) {
      const ptr = s.activeTrail.ptr;
      const prev = s.damping[ptr] || {
        penalty: 0,
        ignoredCount: 0,
        lastTouchedTurn: s.turnCount,
        adoptedAtTurn: null,
      };
      s.damping[ptr] = {
        penalty: Math.min(this.config.maxDampPenalty, prev.penalty + this.config.ignoredDampPenalty),
        ignoredCount: prev.ignoredCount + 1,
        lastTouchedTurn: s.turnCount,
        adoptedAtTurn: prev.adoptedAtTurn,
      };
    }

    this._capDamping(s);
    return {
      sessionId: s.sessionId,
      userFrameSeq,
      adoptedPtrs: [...adoptedSet],
      dampingCount: Object.keys(s.damping).length,
    };
  }

  recordToolReadReceipt({ sessionId, ptrs = [], userFrameSeq = null } = {}) {
    const s = this._getValidSession(sessionId, { touch: true });
    if (!s) return null;

    const cleanPtrs = (ptrs || []).filter(Boolean).map(String);
    this._recordTouchedPtrs(s, cleanPtrs);

    if (s.activeTrail?.ptr && cleanPtrs.includes(s.activeTrail.ptr)) {
      const ptr = s.activeTrail.ptr;
      const prev = s.damping[ptr] || {
        penalty: 0,
        ignoredCount: 0,
        lastTouchedTurn: s.turnCount,
        adoptedAtTurn: null,
      };
      s.damping[ptr] = {
        penalty: prev.penalty,
        ignoredCount: 0,
        lastTouchedTurn: s.turnCount,
        adoptedAtTurn: s.turnCount,
      };
      this._capDamping(s);
    }

    return {
      sessionId: s.sessionId,
      userFrameSeq,
      touchedCount: s.touchedPtrs.length,
    };
  }

  reset(sessionId) {
    if (!sessionId) return false;
    return this._sessions.delete(String(sessionId));
  }

  resetAll() {
    this._sessions.clear();
  }

  pruneExpired() {
    const currentMs = this.now();
    let removed = 0;
    for (const [key, session] of this._sessions.entries()) {
      if (this._isExpired(session, currentMs)) {
        this._sessions.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  listSessions() {
    this.pruneExpired();
    return [...this._sessions.keys()];
  }
}
