/**
 * LANTERN Wave 3: Zero-Wordlist Confidence-Cliff Associative 2-Hop,
 * Multi-Peak Session Diversity, and Fast/Deep Track Circuit Breaker.
 *
 * Pure zero-dependency Node.js core module (mirrors associative_2hop.py).
 * Zero semantic intent wordlists, zero question-type peeking.
 */

import fs from 'node:fs';
import {
  extractLexicalTerms as extractIsoLexicalTerms,
} from './isotropy-frame.mjs';
import {
  classifyMemoryPrimitives,
  evaluateNormativeCondition,
} from '../../atlas/core/memory-primitives.mjs';

const POLICY = (() => {
  let base = {};
  try {
    base = JSON.parse(fs.readFileSync(new URL('../../atlas/core/memory-policy.json', import.meta.url), 'utf8'));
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

const HIGH_DF_STOP_SET = new Set(POLICY.high_df_stop_terms || []);
const EXTRA_STOPWORDS = new Set([
  ...(POLICY.ascii_stopwords || []),
  ...(POLICY.cjk_stop_bigrams || []),
]);

const PROPER_NOUN_RE = /\b[A-Z][a-zA-Z0-9_-]{2,}\b/g;
const DATE_OR_YEAR_RE = /\b(?:\d{4}-\d{2}-\d{2}|\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?)\b/gi;
const IDENTIFIER_RE = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}|\b[a-zA-Z][a-zA-Z0-9]*(?:[_-][a-zA-Z0-9]+)+\b/g;

function getItemText(item) {
  if (!item || typeof item !== 'object') return '';
  return String(
    item._internal_text || item.content || item.text || item.snippet || item.summary || item.title || ''
  ).trim();
}

function getItemRef(item, fallbackIdx = 0) {
  if (!item || typeof item !== 'object') return `item:${fallbackIdx}`;
  return String(item.ptr || item.reference || item.id || item.record_id || `item:${fallbackIdx}`);
}

function getItemScore(item) {
  if (!item || typeof item !== 'object') return 0;
  const s = item.rrfScore ?? item.rrf_score ?? item.score ?? item.raw_score ?? 0;
  return Number.isFinite(Number(s)) ? Number(s) : 0;
}

function getItemZScore(item) {
  if (!item || typeof item !== 'object') return null;
  const z = item.zScore ?? item.z_score;
  return typeof z === 'number' && Number.isFinite(z) ? z : null;
}

function getItemChannels(item) {
  if (!item || typeof item !== 'object') return [];
  const ch = item.channels || item.rrf_channels || item.retrieved_by || [];
  return Array.isArray(ch) ? ch : [];
}

function getItemLexCov(item, query) {
  if (typeof item?.lexicalCoverage === 'number') return item.lexicalCoverage;
  if (typeof item?.lexical_coverage === 'number') return item.lexical_coverage;
  const qTerms = extractIsoLexicalTerms(query, { dropStopwords: true }).allTerms;
  if (!qTerms.length) return 0;
  const low = getItemText(item).toLowerCase();
  if (!low) return 0;
  let hits = 0;
  for (const t of qTerms) {
    if (low.includes(t)) hits += 1;
  }
  return hits / qTerms.length;
}

export function parseSessionKey(item = {}) {
  if (!item || typeof item !== 'object') return 'unknown';
  if (item.sessionKey) return String(item.sessionKey);
  if (item.session_id) return String(item.session_id);
  if (item.session) return String(item.session);
  const ptr = String(item.ptr || item.reference || '');
  if (ptr.startsWith('log:') || ptr.startsWith('v4log:')) {
    const body = ptr.replace(/^(?:v4)?log:/, '');
    const hashIdx = body.indexOf('#');
    if (hashIdx > 0) return body.slice(0, hashIdx);
    const parts = body.split(':');
    if (parts.length >= 3) return `${parts[0]}:${parts[1]}`;
    if (parts.length >= 2) return parts[0];
  }
  const dateVal = String(item.date || item.recorded_at || item.t || '').slice(0, 10);
  if (dateVal) return `date:${dateVal}`;
  return 'default';
}

/**
 * Pure probability confidence-cliff & partial-query split detector (zero intent wordlists).
 */
export function shouldTriggerAssociative2Hop(query, hop1Results = [], opts = {}) {
  if (!Array.isArray(hop1Results) || hop1Results.length === 0) {
    return { triggered: false, reason: 'empty_hop1', cliffScore: 0 };
  }
  const q = String(query || '').trim();
  if (!q) return { triggered: false, reason: 'empty_query', cliffScore: 0 };

  const r1 = hop1Results[0];
  const r2 = hop1Results[1] || null;
  const r3 = hop1Results[2] || null;
  const r4 = hop1Results[3] || null;

  const z1 = getItemZScore(r1);
  const z2 = getItemZScore(r2);
  const z3 = getItemZScore(r3);
  const z4 = getItemZScore(r4);

  const s1 = getItemScore(r1);
  const s4 = getItemScore(r4);
  const lexCov1 = getItemLexCov(r1, q);
  const ch1 = getItemChannels(r1);
  const top1DualChannel = ch1.length >= 2;

  // Fast-path bypass 1: OOV / completely unrelated top-1
  if (opts.oovTriggered || (z1 !== null && z1 < 1.8 && lexCov1 === 0)) {
    return { triggered: false, reason: 'oov_or_unrelated_top1', cliffScore: 0 };
  }

  // Fast-path bypass 2: Strong engineering symbol direct hit
  const qEntities = Array.isArray(opts.queryEntities) ? opts.queryEntities : [];
  if (qEntities.length > 0) {
    const matched = Array.isArray(r1?.matchedEntities)
      ? r1.matchedEntities
      : (Array.isArray(r1?.matched_entities) ? r1.matched_entities : []);
    const entCov = matched.length / qEntities.length;
    if (entCov >= 1.0 && (z1 === null || z1 >= 5.5) && lexCov1 >= 0.75) {
      return { triggered: false, reason: 'strong_symbol_direct_hit', cliffScore: 0 };
    }
  }

  // Feature A: Z-score / RRF local confidence cliff
  const strongTop1 = (z1 !== null && z1 >= 2.4) || top1DualChannel || (z1 === null && s1 > 0);
  const zCliff13 = (z1 !== null && z3 !== null) ? (z1 - z3) : 0;
  const zCliff24 = (z2 !== null && z4 !== null) ? (z2 - z4) : 0;
  const rrfRatio14 = s4 > 0 ? (s1 / Math.max(s4, 1e-6)) : 0;

  if (strongTop1 && (zCliff13 >= 1.15 || zCliff24 >= 0.95 || rrfRatio14 >= 1.65)) {
    return {
      triggered: true,
      reason: 'confidence_cliff',
      cliffScore: Number(Math.max(zCliff13, zCliff24, rrfRatio14 - 1.0).toFixed(4)),
    };
  }

  // Feature B: Partial-Query Split (>= 3 non-stop terms, 0.20 <= lexCov_1 <= 0.72, uncovered terms don't co-occur in Top-3)
  const qTerms = extractIsoLexicalTerms(q, { dropStopwords: true }).allTerms
    .filter((t) => !EXTRA_STOPWORDS.has(t) && !HIGH_DF_STOP_SET.has(t));
  if (qTerms.length >= 3 && lexCov1 >= 0.20 && lexCov1 <= 0.72) {
    const top1Text = getItemText(r1).toLowerCase();
    const uncovered = qTerms.filter((t) => !top1Text.includes(t));
    if (uncovered.length > 0) {
      // Check if any single session in Top-3 covers both the covered terms and all uncovered terms
      const top3 = hop1Results.slice(0, 3);
      const sessionTexts = new Map();
      for (const item of top3) {
        const sk = parseSessionKey(item);
        const prev = sessionTexts.get(sk) || '';
        sessionTexts.set(sk, `${prev} ${getItemText(item).toLowerCase()}`);
      }
      let coOccursInSameSession = false;
      for (const combined of sessionTexts.values()) {
        if (qTerms.every((t) => combined.includes(t))) {
          coOccursInSameSession = true;
          break;
        }
      }
      if (!coOccursInSameSession) {
        return {
          triggered: true,
          reason: 'partial_query_split',
          cliffScore: Number((1.0 - lexCov1).toFixed(4)),
          uncoveredTerms: uncovered,
        };
      }
    }
  }

  return { triggered: false, reason: 'no_cliff_detected', cliffScore: 0 };
}

/**
 * Extract low-DF rare bridge anchors from Hop-1 Top-3 that were NOT in the original query.
 */
export function extractBridgeAnchors(query, hop1TopK = [], {
  termDfMap = null,
  corpusDocCount = 0,
  maxAnchors = 6,
} = {}) {
  const q = String(query || '').trim();
  const qLower = q.toLowerCase();
  const qTerms = new Set(extractIsoLexicalTerms(q, { dropStopwords: true }).allTerms);
  const top3 = Array.isArray(hop1TopK) ? hop1TopK.slice(0, 3) : [];
  if (!top3.length) return { anchors: [], bridgeQuery: q };

  const scores = new Map();
  const addCandidate = (rawTok, weight, isStructured = false) => {
    const tok = String(rawTok || '').trim();
    const low = tok.toLowerCase();
    if (!low || low.length < 2) return;
    if (EXTRA_STOPWORDS.has(low) || HIGH_DF_STOP_SET.has(low)) return;
    if (qTerms.has(low) || qLower.includes(low)) return;

    const hasDfMap = termDfMap && typeof termDfMap === 'object';
    const df = hasDfMap ? Number(termDfMap[low] || 0) : 0;
    if (hasDfMap && corpusDocCount >= 50 && !isStructured && df < 1) return;
    if (corpusDocCount > 0 && df > 0 && (df / corpusDocCount) > 0.08) return;

    const idfScore = weight / Math.log2(2 + Math.max(0, df));
    const prev = scores.get(low);
    if (!prev || idfScore > prev.score) {
      scores.set(low, { term: tok, low, score: idfScore, df });
    }
  };

  for (let idx = 0; idx < top3.length; idx += 1) {
    const item = top3[idx];
    const rankDecay = idx === 0 ? 1.0 : (idx === 1 ? 0.85 : 0.72);
    const rawText = getItemText(item);
    if (!rawText) continue;
    const text = rawText
      .replace(/^\[[^\]]*\]\s*(?:\([^)]*\)\s*)?/, '')
      .replace(/^[A-Z][a-zA-Z0-9_ -]{1,24}:\s*/, '')
      .trim();
    if (!text) continue;

    for (const m of text.matchAll(IDENTIFIER_RE)) {
      addCandidate(m[0], 2.2 * rankDecay, true);
    }
    for (const m of text.matchAll(DATE_OR_YEAR_RE)) {
      addCandidate(m[0], 1.8 * rankDecay, true);
    }
    for (const m of text.matchAll(PROPER_NOUN_RE)) {
      addCandidate(m[0], 1.6 * rankDecay, false);
    }
    const iso = extractIsoLexicalTerms(text, { dropStopwords: true });
    for (const t of iso.allTerms) {
      addCandidate(t, 1.0 * rankDecay, false);
    }
  }

  const ranked = Array.from(scores.values())
    .sort((a, b) => b.score - a.score || a.df - b.df || a.low.localeCompare(b.low))
    .slice(0, maxAnchors);

  const anchors = ranked.map((r) => r.term);
  const uncovered = extractIsoLexicalTerms(q, { dropStopwords: true }).allTerms
    .filter((t) => !EXTRA_STOPWORDS.has(t));
  const bridgeParts = [];
  const seenBridge = new Set();
  for (const t of [...uncovered.slice(0, 4), ...anchors]) {
    const low = t.toLowerCase();
    if (!seenBridge.has(low)) {
      seenBridge.add(low);
      bridgeParts.push(t);
    }
  }
  return {
    anchors,
    bridgeQuery: bridgeParts.join(' ').trim() || q,
  };
}

/**
 * Merge Hop-1 and Hop-2 candidates with 0.72x damped RRF and Hop-1 #1 Top-2 lock.
 */
export function fuseHop1AndHop2(hop1Results = [], hop2Results = [], opts = {}) {
  const gammaHop2 = Number.isFinite(Number(opts.gammaHop2)) ? Number(opts.gammaHop2) : 0.72;
  const resonanceBoost = Number.isFinite(Number(opts.resonanceBoost)) ? Number(opts.resonanceBoost) : 0.45;
  const k = Number.isFinite(Number(opts.k)) ? Number(opts.k) : 60;
  const limit = Number.isFinite(Number(opts.limit)) ? Number(opts.limit) : Math.max(hop1Results.length, 15);

  if (!hop1Results.length) return hop2Results.slice(0, limit);
  if (!hop2Results.length) return hop1Results.slice(0, limit);

  const top1Ref = getItemRef(hop1Results[0], 0);
  const protectCore = hop1Results.length >= 5 ? 5 : 1;
  const hop1ByRef = new Map();
  const hop2NovelByRef = new Map();

  for (let i = 0; i < hop1Results.length; i += 1) {
    const item = { ...hop1Results[i] };
    const ref = getItemRef(item, i);
    const baseScore = getItemScore(item) > 0 ? getItemScore(item) : (1.0 / (k + i + 1));
    item._hop1Score = baseScore;
    item._fused2HopScore = baseScore;
    item.hop1Rank = i + 1;
    hop1ByRef.set(ref, { ref, item });
  }

  for (let j = 0; j < hop2Results.length; j += 1) {
    const h2 = hop2Results[j];
    const ref = getItemRef(h2, j);
    const h2Rrf = getItemScore(h2) > 0 ? getItemScore(h2) : (1.0 / (k + j + 1));
    const existing = hop1ByRef.get(ref);
    if (existing) {
      existing.item._fused2HopScore += resonanceBoost * h2Rrf;
      existing.item.hop2Resonance = true;
    } else if (!hop2NovelByRef.has(ref)) {
      const cloned = { ...h2 };
      cloned._fused2HopScore = gammaHop2 * h2Rrf;
      cloned.fromHop2 = true;
      cloned.hop2Rank = j + 1;
      hop2NovelByRef.set(ref, { ref, item: cloned });
    }
  }

  const hop1List = Array.from(hop1ByRef.values());
  const coreSlice = hop1List.slice(0, protectCore);
  const tailCombined = [...hop1List.slice(protectCore), ...hop2NovelByRef.values()]
    .sort((a, b) => b.item._fused2HopScore - a.item._fused2HopScore || a.ref.localeCompare(b.ref));

  const merged = [...coreSlice, ...tailCombined].map(({ item }) => {
    const out = { ...item, score: Number(item._fused2HopScore.toFixed(7)) };
    delete out._hop1Score;
    delete out._fused2HopScore;
    return out;
  });

  // Guarantee Hop-1 Rank #1 stays in Top-2
  const top1Idx = merged.findIndex((it, idx) => getItemRef(it, idx) === top1Ref);
  if (top1Idx > 1) {
    const [top1Item] = merged.splice(top1Idx, 1);
    merged.splice(1, 0, top1Item);
  }

  return merged.slice(0, limit);
}

/**
 * Per-Track Z-Score Circuit Breaker & Budget Packer for Fast/Deep Kernel Orchestration.
 * Track A (normative) > Track B (supersede) > Track C (append_only)
 */
export function orbitRouteAndPack(candidates = [], {
  query = '',
  maxResults = 4,
  maxBlockChars = 1000,
  mode = 'fast',
} = {}) {
  const trackA = [];
  const trackB = [];
  const trackC = [];

  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue;
    const prim = classifyMemoryPrimitives(item);
    const z = getItemZScore(item);
    const lexCov = getItemLexCov(item, query);
    const ch = getItemChannels(item);
    const isL0 = item.layer === 'L0' || item.tier === 'L0_REFLEX' || item.pinnedL0 === true;
    const isDualChannel = ch.length >= 2 || item.hasEntityExact === true;
    const hasStrongSymbol = item.hasEntityExact === true || (Array.isArray(item.matchedEntities) && item.matchedEntities.length > 0);
    const isSuperseded = item.lifecycleStatus === 'superseded' || item.lifecycleStatus === 'cascade_superseded';

    if (prim.isNormative) {
      const cond = evaluateNormativeCondition(item, query);
      if (!cond.applicable) continue;
      const pass = isL0 || (z !== null && z >= 3.0) || lexCov >= 0.35;
      if (pass) trackA.push({ ...item, _track: 'A_normative' });
    } else if (prim.mutability === 'supersede' && !prim.isAppendOnly) {
      if (isSuperseded && !item.counterfactualWarning && !item.supersededWarning) continue;
      const pass = isL0
        || hasStrongSymbol
        || (isDualChannel && z !== null && z >= 2.8)
        || (z !== null && z >= 3.6)
        || lexCov >= 0.40;
      if (pass) trackB.push({ ...item, _track: 'B_supersede' });
    } else {
      const pass = isL0
        || (z !== null && z >= 3.2)
        || isDualChannel
        || lexCov >= 0.38;
      if (pass) trackC.push({ ...item, _track: 'C_append_only' });
    }
  }

  const ordered = [...trackA, ...trackB, ...trackC].slice(0, maxResults);
  const header = mode === 'deep'
    ? '===== LANTERN 深度联想记忆（快慢双档 · Deep） ====='
    : '===== LANTERN 记忆神经总线（静默感知 · Fast） =====';

  const packed = [];
  const lines = [header];
  let currentChars = header.length;

  for (let i = 0; i < ordered.length; i += 1) {
    const r = ordered[i];
    const ptr = String(r.ptr || r.reference || '');
    const warn = r.counterfactualWarning || r.supersededWarning
      ? ` ${r.counterfactualWarning || r.supersededWarning}`
      : '';
    const rawLine = `${packed.length + 1}. [${r.kind || r.source || 'memory'}] ${r.text || r.snippet || ptr} (门牌: ${ptr})${warn}`;
    if (currentChars + 1 + rawLine.length <= maxBlockChars) {
      lines.push(rawLine);
      currentChars += 1 + rawLine.length;
      packed.push(r);
    } else {
      // Never truncate mid-pointer: either shrink text cleanly keeping full pointer or skip
      const suffix = ` (门牌: ${ptr})${warn}`;
      const prefix = `${packed.length + 1}. [${r.kind || r.source || 'memory'}] `;
      const availForText = maxBlockChars - currentChars - 1 - prefix.length - suffix.length - 1;
      if (availForText >= 16) {
        const body = String(r.text || r.snippet || ptr).slice(0, availForText) + '…';
        const trimmedLine = `${prefix}${body}${suffix}`;
        lines.push(trimmedLine);
        currentChars += 1 + trimmedLine.length;
        packed.push(r);
      }
      break;
    }
  }

  const block = packed.length > 0 ? lines.join('\n') : '';
  return {
    results: packed,
    block,
    trackCounts: {
      normative: trackA.length,
      supersede: trackB.length,
      appendOnly: trackC.length,
    },
  };
}
