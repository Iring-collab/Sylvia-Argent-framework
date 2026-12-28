/**
 * VOLITION × MORPH — 「想了想算了」Unsent Draft Box & Restraint Ledger
 *
 * Append-only JSONL ledger (`drafts.jsonl`, mode 0600) + atomic metadata-only
 * `index.json` + strictly non-sensitive `gate-events.jsonl` telemetry.
 * Enforces AEGIS fail-closed audience isolation across listing & reawakening.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  evaluateExpressionGate,
  normalizeChannel,
  normalizeChannelAudience,
  hasForbiddenScoreField,
  VISIBILITIES,
  SOURCE_CLASSES,
} from './gate-core.mjs';

const CST_OFFSET_MS = 8 * 3600_000;
const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

export const DRAFT_STATUSES = Object.freeze([
  'simmering',
  'reawakened',
  'sent',
  'spoken',
  'archived',
  'dismissed',
  'promoted_to_cabinet',
]);

export const VALID_TRANSITIONS = Object.freeze({
  simmering: Object.freeze(['reawakened', 'sent', 'spoken', 'archived', 'dismissed', 'promoted_to_cabinet']),
  reawakened: Object.freeze(['simmering', 'sent', 'spoken', 'archived', 'dismissed', 'promoted_to_cabinet']),
  archived: Object.freeze(['reawakened', 'promoted_to_cabinet', 'dismissed']),
  promoted_to_cabinet: Object.freeze(['archived', 'sent', 'spoken']),
  sent: Object.freeze([]),
  spoken: Object.freeze([]),
  dismissed: Object.freeze([]),
});

function cstDayCompact(nowMs) {
  return new Date(nowMs + CST_OFFSET_MS).toISOString().slice(0, 10).replace(/-/gu, '');
}

function cleanText(val, maxLen) {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, '').trim().slice(0, maxLen);
}

function safeChmod600(filePath) {
  try { fs.chmodSync(filePath, 0o600); } catch { /* ignore on Windows/non-POSIX */ }
}

function appendJsonLine(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', { encoding: 'utf8', mode: 0o600 });
  safeChmod600(filePath);
}

const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    safeChmod600(tmp);
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmp, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt < 3 && ['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) {
          try { Atomics.wait(SLEEP_SAB, 0, 0, 15 * (attempt + 1)); } catch { /* ignore */ }
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
  } finally {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

export function resolveStorePaths(dataDir) {
  const dir = path.resolve(String(dataDir || '.'));
  return {
    dataDir: dir,
    ledgerPath: path.join(dir, 'drafts.jsonl'),
    indexPath: path.join(dir, 'index.json'),
    eventsPath: path.join(dir, 'gate-events.jsonl'),
  };
}

const CJK_FILLER_RE = /(?:其实|我觉得|今天|刚才|这个|那个|一下|什么|时候|东西|可以|已经|还是|就是|不是|没有|如果|因为|所以|但是|不过|然后|比较|有点|真的|突然|想到|我们|你们|他们|自己|现在|之前|之后|感觉|出来|起来|算了|想了想|一下吧|觉得|的话|而已|怎么|这样|那样)/gu;

const STOPWORD_TOKENS = new Set([
  '其实', '觉得', '今天', '刚才', '这个', '那个', '一下', '什么', '时候', '东西', '可以', '已经',
  '还是', '就是', '不是', '没有', '如果', '因为', '所以', '但是', '不过', '然后', '比较', '有点',
  '真的', '突然', '想到', '我们', '你们', '他们', '自己', '现在', '之前', '之后', '感觉', '出来',
  '起来', '算了', '想了', '了想', '的', '了', '在', '是', '我', '你', '他', '她',
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'just', 'have', 'been', 'will',
]);

export function extractTokens(text, extraTags = []) {
  const tokens = new Set();
  const tagTokens = new Set();
  const add = (s, isTag = false) => {
    const t = String(s || '').trim().toLowerCase();
    if (t.length < 2) return;
    if (!isTag && STOPWORD_TOKENS.has(t)) return;
    tokens.add(t);
    if (isTag) tagTokens.add(t);
  };
  for (const tag of Array.isArray(extraTags) ? extraTags : []) {
    add(tag, true);
  }
  const src = String(text || '');
  // Latin / alphanumeric words >= 2 chars
  for (const m of src.matchAll(/[a-z0-9_-]{2,32}/giu)) {
    add(m[0]);
  }
  // Strip CJK conversational filler phrases into separators BEFORE bigram extraction
  // so boundary bigrams across filler words (e.g. "我觉", "个东") cannot false-match.
  const cjkCleaned = src.replace(CJK_FILLER_RE, ' ');
  for (const m of cjkCleaned.matchAll(/[\u4e00-\u9fff]{2,}/gu)) {
    const run = m[0];
    if (run.length <= 6) add(run);
    for (let i = 0; i < run.length - 1; i += 1) {
      add(run.slice(i, i + 2));
    }
  }
  return { tokens, tagTokens };
}

function extractCueKeywords(draftText, topicTags = [], maxCount = 16) {
  const out = [];
  const seen = new Set();
  const push = (w) => {
    const clean = cleanText(String(w || ''), 32);
    const key = clean.toLowerCase();
    if (!clean || clean.length < 2 || seen.has(key)) return;
    seen.add(key);
    out.push(clean);
  };
  for (const t of Array.isArray(topicTags) ? topicTags : []) push(t);
  for (const m of String(draftText || '').matchAll(/[a-z0-9_-]{3,24}/giu)) push(m[0].toLowerCase());
  for (const m of String(draftText || '').matchAll(/[\u4e00-\u9fff]{2,6}/gu)) push(m[0]);
  return out.slice(0, maxCount);
}

function readJsonlSafe(filePath) {
  const records = [];
  let corruptedLines = 0;
  if (!fs.existsSync(filePath)) return { records, corruptedLines };
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') records.push(parsed);
      else corruptedLines += 1;
    } catch {
      corruptedLines += 1;
    }
  }
  return { records, corruptedLines };
}

function foldDraftLedger(ledgerPath) {
  const { records, corruptedLines: initialCorruption } = readJsonlSafe(ledgerPath);
  let corruptedLines = initialCorruption;
  const draftsMap = new Map();

  for (const rec of records) {
    if (rec.op === 'create' && rec.id && rec.record && typeof rec.record === 'object') {
      const r = rec.record;
      draftsMap.set(rec.id, {
        ...r,
        id: rec.id,
        notes: Array.isArray(r.notes) ? [...r.notes] : [],
        history: [
          {
            op: 'create',
            at: Number(rec.at) || Number(r.createdAt) || 0,
            status: r.status || 'simmering',
            reason: r.restraintReason || '',
          },
        ],
      });
    } else if (rec.op === 'transition' && rec.id && draftsMap.has(rec.id)) {
      if (!DRAFT_STATUSES.includes(rec.to)) {
        corruptedLines += 1;
        continue;
      }
      const d = draftsMap.get(rec.id);
      d.status = rec.to;
      d.updatedAt = Number(rec.at) || d.updatedAt;
      if (rec.sentMessageId) d.sentMessageId = rec.sentMessageId;
      if (rec.cabinetId) d.cabinetId = rec.cabinetId;
      d.history.push({
        op: 'transition',
        at: Number(rec.at) || 0,
        from: rec.from,
        to: rec.to,
        reason: rec.reason || '',
        actor: rec.actor || 'agent',
        evidenceRef: rec.evidenceRef ?? null,
      });
    } else if (rec.op === 'note' && rec.id && draftsMap.has(rec.id)) {
      const d = draftsMap.get(rec.id);
      const at = Number(rec.at) || 0;
      d.notes.push({
        at,
        author: rec.author || 'agent',
        text: rec.text || '',
      });
      d.updatedAt = Math.max(d.updatedAt || 0, at);
    }
  }
  return { draftsMap, corruptedLines };
}

function isPublicSafeDraft(draft) {
  if (!draft) return false;
  return (
    draft.visibility === 'shareable' &&
    (draft.sourceClass === 'none' || draft.sourceClass === 'public_topic') &&
    draft.aegisBlocked !== true
  );
}

function projectDraftForAudience(draft, audience = 'public_group') {
  if (!draft) return null;
  if (audience === 'private') {
    return JSON.parse(JSON.stringify(draft));
  }
  if (!isPublicSafeDraft(draft)) return null;
  // Strictly strip private restraintNote, targetId, notes, and internal gate breakdown
  return {
    id: draft.id,
    createdAt: draft.createdAt,
    updatedAt: draft.updatedAt,
    channel: draft.channel,
    audience: draft.audience,
    visibility: draft.visibility,
    sourceClass: draft.sourceClass,
    draftText: draft.draftText,
    topicTags: [...(draft.topicTags || [])],
    cueKeywords: [...(draft.cueKeywords || [])],
    restraintReason: draft.restraintReason,
    status: draft.status,
    origin: draft.origin,
  };
}

/**
 * Append strictly non-sensitive gate evaluation telemetry to `gate-events.jsonl`.
 * ZERO draft text, ZERO restraintNote, ZERO targetId.
 */
export function recordGateEvent(dataDir, evaluation, meta = {}) {
  if (!evaluation || typeof evaluation !== 'object') {
    throw new Error('invalid_evaluation');
  }
  const { eventsPath } = resolveStorePaths(dataDir);
  const event = {
    at: Number.isSafeInteger(evaluation.evaluatedAt) ? evaluation.evaluatedAt : Date.now(),
    channel: normalizeChannel(evaluation.channel),
    audience: evaluation.audience === 'private' ? 'private' : 'public_group',
    decision: String(evaluation.decision || 'unknown'),
    allowSend: evaluation.allowSend === true,
    reasonCode: String(evaluation.reasonCode || 'unknown'),
    effectiveUrge: Number(evaluation.effectiveUrge ?? 0),
    effectiveThreshold: Number(evaluation.effectiveThreshold ?? 0),
    margin: Number(evaluation.margin ?? 0),
    origin: cleanText(String(meta?.origin || 'unknown'), 64) || 'unknown',
    draftId: typeof meta?.draftId === 'string' && meta.draftId.trim() ? meta.draftId.trim().slice(0, 64) : null,
  };
  appendJsonLine(eventsPath, event);
  return event;
}

export function rebuildIndex(dataDir) {
  const { ledgerPath, indexPath } = resolveStorePaths(dataDir);
  const { draftsMap, corruptedLines } = foldDraftLedger(ledgerPath);

  const byStatus = Object.create(null);
  const byChannel = Object.create(null);
  const byReasonCode = Object.create(null);
  const activeSimmeringIds = [];

  for (const d of draftsMap.values()) {
    const st = String(d.status || 'unknown');
    const ch = String(d.channel || 'unknown');
    const rc = String(d.restraintReason || 'unknown');
    byStatus[st] = (byStatus[st] || 0) + 1;
    byChannel[ch] = (byChannel[ch] || 0) + 1;
    byReasonCode[rc] = (byReasonCode[rc] || 0) + 1;
    if (d.status === 'simmering') activeSimmeringIds.push(d.id);
  }

  // Strictly metadata & counts ONLY — never store draftText in index.json
  const index = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    totalDrafts: draftsMap.size,
    corruptedLines,
    byStatus: { ...byStatus },
    byChannel: { ...byChannel },
    byReasonCode: { ...byReasonCode },
    activeSimmeringIds,
  };
  writeJsonAtomic(indexPath, index);
  return { draftsMap, index };
}

export function stashDraft(dataDir, payload = {}) {
  if (hasForbiddenScoreField(payload)) {
    throw new Error('forbidden_score_field');
  }
  const draftText = cleanText(payload?.draftText, 2000);
  if (!draftText) {
    throw new Error('empty_draft_text');
  }

  const now = Number.isSafeInteger(payload?.now) ? payload.now : Date.now();
  const channel = normalizeChannel(payload?.channel);
  const audience = normalizeChannelAudience(channel, payload?.audience);
  const aegisBlocked =
    payload?.aegisBlocked === true || payload?.gateResult?.decision === 'block_aegis';

  let visibility = VISIBILITIES.includes(payload?.visibility)
    ? payload.visibility
    : 'private_owner';
  if (aegisBlocked) {
    // Fail-closed: AEGIS-blocked drafts can NEVER become shareable
    visibility = 'agent_internal';
  }

  // Strictly fail-closed: omitted/invalid sourceClass ALWAYS defaults to 'class_b_shared'
  const sourceClass = SOURCE_CLASSES.includes(payload?.sourceClass)
    ? payload.sourceClass
    : 'class_b_shared';

  const topicTags = Array.isArray(payload?.topicTags)
    ? [...new Set(payload.topicTags.map((t) => cleanText(String(t), 32)).filter(Boolean))].slice(0, 12)
    : [];
  const cueKeywords = Array.isArray(payload?.cueKeywords) && payload.cueKeywords.length > 0
    ? [...new Set(payload.cueKeywords.map((t) => cleanText(String(t), 32)).filter(Boolean))].slice(0, 16)
    : extractCueKeywords(draftText, topicTags, 16);

  const { ledgerPath } = resolveStorePaths(dataDir);
  const { draftsMap } = foldDraftLedger(ledgerPath);
  const seq = String(draftsMap.size + 1).padStart(3, '0');
  let id;
  if (typeof payload?.id === 'string' && payload.id.trim()) {
    id = cleanText(payload.id, 64);
    if (draftsMap.has(id)) {
      throw new Error('duplicate_draft_id');
    }
  } else {
    do {
      id = `dr-${cstDayCompact(now)}-${seq}-${crypto.randomBytes(4).toString('hex')}`;
    } while (draftsMap.has(id));
  }

  const record = {
    id,
    createdAt: now,
    updatedAt: now,
    channel,
    audience,
    targetId: payload?.targetId != null ? cleanText(String(payload.targetId), 64) : null,
    visibility,
    sourceClass,
    aegisBlocked,
    draftText,
    topicTags,
    cueKeywords,
    tone: cleanText(String(payload?.tone || 'natural'), 32) || 'natural',
    restraintReason: cleanText(
      String(payload?.restraintReason || payload?.gateResult?.reasonCode || 'self_restraint'),
      64,
    ),
    restraintNote: cleanText(
      String(payload?.restraintNote || payload?.gateResult?.humanReason || ''),
      500,
    ),
    origin: cleanText(String(payload?.origin || 'volition'), 64) || 'volition',
    ...(payload?.inquiryRef ? {inquiryRef: cleanText(String(payload.inquiryRef), 120)} : {}),
    status: 'simmering',
    gateResult: payload?.gateResult
      ? {
          decision: payload.gateResult.decision,
          reasonCode: payload.gateResult.reasonCode,
          effectiveUrge: payload.gateResult.effectiveUrge,
          effectiveThreshold: payload.gateResult.effectiveThreshold,
          margin: payload.gateResult.margin,
          suggestedShelf: payload.gateResult.suggestedShelf ?? null,
          breakdown: payload.gateResult.breakdown ?? null,
        }
      : null,
    notes: [],
  };

  appendJsonLine(ledgerPath, { op: 'create', at: now, id, record });
  const { draftsMap: afterMap } = rebuildIndex(dataDir);
  return JSON.parse(JSON.stringify(afterMap.get(id)));
}

export function getDraft(dataDir, id, { audience = 'public_group' } = {}) {
  const { ledgerPath } = resolveStorePaths(dataDir);
  const { draftsMap } = foldDraftLedger(ledgerPath);
  const found = draftsMap.get(String(id || ''));
  return projectDraftForAudience(found, audience);
}

export function transitionDraft(
  dataDir,
  id,
  nextStatus,
  { reason = '', evidenceRef = null, sentMessageId = null, cabinetId = null, actor = 'agent', now = Date.now(), force = false } = {},
) {
  const { ledgerPath } = resolveStorePaths(dataDir);
  const { draftsMap } = foldDraftLedger(ledgerPath);
  const current = draftsMap.get(String(id || ''));
  if (!current) throw new Error('draft_not_found');
  if (!DRAFT_STATUSES.includes(nextStatus)) throw new Error('invalid_draft_transition');
  if (current.aegisBlocked === true && (nextStatus === 'sent' || nextStatus === 'spoken' || nextStatus === 'reawakened')) {
    throw new Error('aegis_blocked_draft_cannot_send');
  }
  const allowed = VALID_TRANSITIONS[current.status] || [];
  if (!force && !allowed.includes(nextStatus)) {
    throw new Error('invalid_draft_transition');
  }

  const ts = Number.isSafeInteger(now) ? now : Date.now();
  appendJsonLine(ledgerPath, {
    op: 'transition',
    at: ts,
    id: current.id,
    from: current.status,
    to: nextStatus,
    reason: cleanText(String(reason || ''), 240),
    evidenceRef: evidenceRef != null ? cleanText(String(evidenceRef), 120) : null,
    sentMessageId: sentMessageId != null ? cleanText(String(sentMessageId), 120) : null,
    cabinetId: cabinetId != null ? cleanText(String(cabinetId), 80) : null,
    actor: cleanText(String(actor || 'agent'), 64) || 'agent',
  });

  const { draftsMap: afterMap } = rebuildIndex(dataDir);
  return JSON.parse(JSON.stringify(afterMap.get(current.id)));
}

export function addDraftNote(dataDir, id, opts = {}) {
  if (hasForbiddenScoreField(opts)) throw new Error('forbidden_score_field');
  const { text = '', author = 'agent', now = Date.now() } = opts;
  const clean = cleanText(text, 1000);
  if (!clean) throw new Error('empty_note_text');
  const { ledgerPath } = resolveStorePaths(dataDir);
  const { draftsMap } = foldDraftLedger(ledgerPath);
  const current = draftsMap.get(String(id || ''));
  if (!current) throw new Error('draft_not_found');

  const ts = Number.isSafeInteger(now) ? now : Date.now();
  appendJsonLine(ledgerPath, {
    op: 'note',
    at: ts,
    id: current.id,
    text: clean,
    author: cleanText(String(author || 'agent'), 64) || 'agent',
  });

  const { draftsMap: afterMap } = rebuildIndex(dataDir);
  return JSON.parse(JSON.stringify(afterMap.get(current.id)));
}

export function listDrafts(
  dataDir,
  {
    audience = 'public_group',
    status = '',
    channel = '',
    reasonCode = '',
    tag = '',
    q = '',
    includeAegisBlocked = false,
    limit = 50,
  } = {},
) {
  const { ledgerPath } = resolveStorePaths(dataDir);
  const { draftsMap } = foldDraftLedger(ledgerPath);
  const isPrivate = audience === 'private';
  const normStatus = String(status || '').trim();
  const normChannel = channel ? normalizeChannel(channel) : '';
  const normReason = String(reasonCode || '').trim();
  const normTag = String(tag || '').trim().toLowerCase();
  const normQ = String(q || '').trim().toLowerCase();

  const out = [];
  for (const d of draftsMap.values()) {
    if (!isPrivate) {
      if (!isPublicSafeDraft(d)) continue;
    } else if (d.aegisBlocked && !includeAegisBlocked) {
      continue;
    }

    if (normStatus && d.status !== normStatus) continue;
    if (normChannel && d.channel !== normChannel) continue;
    if (normReason && d.restraintReason !== normReason) continue;
    if (normTag && !(d.topicTags || []).some((t) => String(t).toLowerCase() === normTag)) continue;
    if (normQ) {
      const hay = isPrivate
        ? `${d.draftText} ${(d.topicTags || []).join(' ')} ${d.restraintReason} ${d.restraintNote}`
        : `${d.draftText} ${(d.topicTags || []).join(' ')}`;
      if (!hay.toLowerCase().includes(normQ)) continue;
    }

    const projected = projectDraftForAudience(d, audience);
    if (projected) out.push(projected);
  }

  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 50;
  return out.slice(0, cap);
}

export function findReawakenCandidates(
  dataDir,
  {
    contextText = '',
    contextTags = [],
    channel = 'unknown',
    audience,
    targetId,
    signals = {},
    options = {},
    now = Date.now(),
    minCueOverlap = 0.2,
    maxAgeHours = 72,
    limit = 5,
  } = {},
) {
  if (hasForbiddenScoreField(signals) || hasForbiddenScoreField(options)) {
    throw new Error('forbidden_score_field');
  }
  const targetChannel = normalizeChannel(channel);
  const targetAudience = normalizeChannelAudience(targetChannel, audience);
  const { tokens: ctxTokens, tagTokens: ctxTagTokens } = extractTokens(contextText, contextTags);
  if (ctxTokens.size === 0) return [];

  const { ledgerPath } = resolveStorePaths(dataDir);
  const { draftsMap } = foldDraftLedger(ledgerPath);
  const hits = [];

  for (const d of draftsMap.values()) {
    if (d.status !== 'simmering') continue;

    // Strict AEGIS audience isolation: NEVER consider private or blocked drafts for public/group reawakening
    if (targetAudience !== 'private' && !isPublicSafeDraft(d)) continue;
    if (d.aegisBlocked === true) continue;

    const ageMs = Math.max(0, now - (d.createdAt || now));
    const ageHours = ageMs / HOUR_MS;
    if (ageHours > maxAgeHours) continue;

    const { tokens: draftTokens, tagTokens: draftTagTokens } = extractTokens(
      `${d.draftText} ${(d.cueKeywords || []).join(' ')}`,
      d.topicTags || [],
    );
    if (draftTokens.size === 0) continue;

    let overlapWeight = 0;
    let rawMatches = 0;
    let tagMatches = 0;
    for (const tok of ctxTokens) {
      if (draftTokens.has(tok)) {
        rawMatches += 1;
        const isTag = ctxTagTokens.has(tok) || draftTagTokens.has(tok);
        if (isTag) tagMatches += 1;
        overlapWeight += isTag ? 1.5 : 1.0;
      }
    }
    if (ctxTokens.size >= 3 && rawMatches < 2 && tagMatches === 0) continue;
    const denom = Math.max(1, Math.min(ctxTokens.size, draftTokens.size));
    const cueScore = Math.min(1, Math.round((overlapWeight / denom) * 10_000) / 10_000);
    if (cueScore < minCueOverlap) continue;

    const freshness = Math.round(Math.max(0.2, 1 - ageHours / (maxAgeHours * 1.25)) * 10_000) / 10_000;
    const origWeights = d.gateResult?.breakdown?.weights || {};
    const evalCandidate = {
      channel: targetChannel,
      audience: targetAudience,
      targetId: targetId !== undefined ? targetId : (d.targetId ?? undefined),
      draftText: d.draftText,
      topicTags: d.topicTags,
      visibility: d.visibility,
      sourceClass: d.sourceClass,
      tone: d.tone || 'natural',
      relevance: Math.min(1, Math.max(Number(origWeights.relevance ?? 0.5), 0.5 + cueScore * 0.4)),
      novelty: Math.min(1, Math.max(Number(origWeights.novelty ?? 0.55), 0.55)),
      resonance: Math.min(1, Math.max(Number(origWeights.resonance ?? 0.55), 0.55)),
      contextProximity: Math.min(1, Math.max(Number(origWeights.contextProximity ?? 0.45), 0.55 + cueScore * 0.4)),
      urgency: Number(origWeights.urgency ?? 0),
    };

    const evaluation = evaluateExpressionGate(evalCandidate, signals, { ...options, now });
    // Never surface any AEGIS-blocked candidate in reawaken results
    if (evaluation.decision === 'block_aegis') continue;
    const projected = projectDraftForAudience(d, targetAudience);
    if (!projected) continue;

    hits.push({
      draft: projected,
      cueScore,
      freshness,
      ageHours: Math.round(ageHours * 100) / 100,
      readyToSend: evaluation.allowSend,
      evaluation,
    });
  }

  hits.sort((a, b) => {
    if (a.readyToSend !== b.readyToSend) return a.readyToSend ? -1 : 1;
    return b.cueScore * b.freshness - a.cueScore * a.freshness;
  });

  const cap = Number.isInteger(limit) && limit > 0 ? limit : 5;
  return hits.slice(0, cap);
}

export function computeCalibrationStats(dataDir, { windowDays = 7, now = Date.now() } = {}) {
  const { ledgerPath, eventsPath } = resolveStorePaths(dataDir);
  const { draftsMap, corruptedLines: draftCorrupt } = foldDraftLedger(ledgerPath);
  const { records: events, corruptedLines: eventCorrupt } = readJsonlSafe(eventsPath);

  const clampedDays = Math.max(1, Number(windowDays) || 7);
  const cutoff = now - clampedDays * DAY_MS;
  const recentEvents = events.filter((e) => Number(e.at || 0) >= cutoff);

  let sentCount = 0;
  let stashedCount = 0;
  let aegisBlockedCount = 0;
  const byChannel = Object.create(null);
  const byReasonCode = Object.create(null);

  for (const e of recentEvents) {
    const ch = normalizeChannel(e.channel);
    if (!byChannel[ch]) {
      byChannel[ch] = { evaluated: 0, sent: 0, stashed: 0, aegisBlocked: 0, restraintRate: 0 };
    }
    byChannel[ch].evaluated += 1;
    const rc = String(e.reasonCode || 'unknown');
    byReasonCode[rc] = (byReasonCode[rc] || 0) + 1;

    if (e.decision === 'send') {
      sentCount += 1;
      byChannel[ch].sent += 1;
    } else if (e.decision === 'block_aegis') {
      aegisBlockedCount += 1;
      byChannel[ch].aegisBlocked += 1;
    } else {
      stashedCount += 1;
      byChannel[ch].stashed += 1;
    }
  }

  for (const ch of Object.keys(byChannel)) {
    const row = byChannel[ch];
    row.restraintRate = row.evaluated > 0
      ? Math.round(((row.stashed + row.aegisBlocked) / row.evaluated) * 10_000) / 10_000
      : 0;
  }

  const evaluatedCount = recentEvents.length;
  const restraintRate = evaluatedCount > 0
    ? Math.round(((stashedCount + aegisBlockedCount) / evaluatedCount) * 10_000) / 10_000
    : 0;
  const sendRate = evaluatedCount > 0
    ? Math.round((sentCount / evaluatedCount) * 10_000) / 10_000
    : 0;

  let simmeringCount = 0;
  let staleSimmeringCount = 0;
  let reawakenedCount = 0;
  let promotedCount = 0;
  let archivedCount = 0;
  let draftSentCount = 0;
  let spokenCount = 0;

  for (const d of draftsMap.values()) {
    if (d.status === 'simmering') {
      simmeringCount += 1;
      if (now - (d.createdAt || now) > 72 * HOUR_MS) staleSimmeringCount += 1;
    } else if (d.status === 'reawakened') {
      reawakenedCount += 1;
    } else if (d.status === 'promoted_to_cabinet') {
      promotedCount += 1;
    } else if (d.status === 'archived') {
      archivedCount += 1;
    } else if (d.status === 'sent') {
      draftSentCount += 1;
    } else if (d.status === 'spoken') {
      spokenCount += 1;
    }
  }

  const totalDrafts = draftsMap.size;
  const reawakenConversionRate = totalDrafts > 0
    ? Math.round(((reawakenedCount + draftSentCount + spokenCount) / totalDrafts) * 10_000) / 10_000
    : 0;

  const anomalies = [];
  const calibrationHints = [];
  if (aegisBlockedCount > 0) {
    anomalies.push('aegis_blocks_detected');
    calibrationHints.push(`近 ${clampedDays} 天触发 ${aegisBlockedCount} 次 AEGIS 隐私硬拦截，建议核查上游触发源的受众分类。`);
  }
  if (draftCorrupt + eventCorrupt > 0) {
    anomalies.push('corrupted_ledger_lines');
    calibrationHints.push(`检测到 ${draftCorrupt + eventCorrupt} 行损坏的 JSONL 记录（已容错跳过），建议核查磁盘写入与锁状态。`);
  }
  if (evaluatedCount >= 5 && restraintRate >= 0.9) {
    anomalies.push('high_restraint_silence_risk');
    calibrationHints.push(`近 ${clampedDays} 天克制率达 ${(restraintRate * 100).toFixed(1)}%，当前阈值或冷却窗口可能偏紧，或触发器过频。`);
  }
  if (evaluatedCount >= 5 && restraintRate <= 0.15) {
    anomalies.push('low_restraint_spam_risk');
    calibrationHints.push(`近 ${clampedDays} 天克制率仅 ${(restraintRate * 100).toFixed(1)}%，注意防止退化为高频播报员，可适度上调阈值。`);
  }
  if (staleSimmeringCount >= 5) {
    anomalies.push('stale_simmering_backlog');
    calibrationHints.push(`草稿箱有 ${staleSimmeringCount} 条静置超过 72 小时的念头，可批量复盘归档或转入奇思阁。`);
  }
  if (calibrationHints.length === 0) {
    calibrationHints.push('当前克制率与草稿箱水位处于健康平衡区间。');
  }

  const health = anomalies.includes('aegis_blocks_detected') || anomalies.includes('corrupted_ledger_lines')
    ? 'alert'
    : (anomalies.length > 0 ? 'warn' : 'ok');

  return {
    health,
    anomalies,
    windowDays: clampedDays,
    evaluatedCount,
    sentCount,
    stashedCount,
    aegisBlockedCount,
    restraintRate,
    sendRate,
    totalDrafts,
    simmeringCount,
    staleSimmeringCount,
    reawakenedCount,
    spokenCount,
    promotedCount,
    archivedCount,
    reawakenConversionRate,
    byChannel: { ...byChannel },
    byReasonCode: { ...byReasonCode },
    corruptedLines: draftCorrupt + eventCorrupt,
    calibrationHints,
  };
}

export function buildCabinetPromotionPayload(draft) {
  if (!draft || typeof draft !== 'object') {
    throw new Error('invalid_draft');
  }
  const shelf = ['unsolved', 'quirk', 'spark', 'glimpse', 'hoard'].includes(draft.gateResult?.suggestedShelf)
    ? draft.gateResult.suggestedShelf
    : 'quirk';
  const rawTitle = cleanText(draft.draftText || '', 42);
  const title = rawTitle.length >= 42 ? `${rawTitle.slice(0, 39)}…` : rawTitle;
  const noteLine = draft.restraintNote ? `\n\n【当时为什么忍住没发】${draft.restraintNote}` : '';

  return {
    shelf,
    title: title || `未发出的念头 (${draft.id})`,
    body: `${draft.draftText}${noteLine}`,
    mood: draft.tone || '克制沉淀',
    tags: [...new Set([...(draft.topicTags || []), '想了想算了'])].slice(0, 10),
    status: 'fermenting',
    visibility: draft.aegisBlocked ? 'agent_internal' : (VISIBILITIES.includes(draft.visibility) ? draft.visibility : 'private_owner'),
    source_endpoint: 'expression-gate',
    metadata: {
      promotedFromDraftId: draft.id,
      restraintReason: draft.restraintReason || 'self_restraint',
    },
  };
}

// A lexical match is a review hint, not a delivery receipt. Confirm the actual
// conversation and audience before recording a 'spoken' transition.
export function hasDraftSpokenOverlap(draft, assistantText, { minMatches = 2 } = {}) {
  if (!draft || typeof draft !== 'object') return { matched: false, score: 0, tagHits: 0, hits: [] };
  const reply = String(assistantText || '').trim();
  if (reply.length < 4) return { matched: false, score: 0, tagHits: 0, hits: [] };
  const { tokens: replyTokens } = extractTokens(reply, []);
  if (replyTokens.size === 0) return { matched: false, score: 0, tagHits: 0, hits: [] };

  const { tokens: draftTokens, tagTokens: draftTagTokens } = extractTokens(
    `${draft.draftText || ''} ${(draft.cueKeywords || []).join(' ')}`,
    draft.topicTags || [],
  );
  if (draftTokens.size === 0) return { matched: false, score: 0, tagHits: 0, hits: [] };

  const hits = [];
  let tagHits = 0;
  for (const tok of draftTokens) {
    if (replyTokens.has(tok)) {
      hits.push(tok);
      if (draftTagTokens.has(tok)) tagHits += 1;
    }
  }
  const denom = Math.max(1, Math.min(replyTokens.size, draftTokens.size));
  const score = Math.min(1, Math.round((hits.length / denom) * 10_000) / 10_000);
  const req = Math.max(2, Number(minMatches) || 2);
  const matched = hits.length >= req || (tagHits >= 1 && hits.length >= 2);
  return { matched, score, tagHits, hits: hits.slice(0, 12) };
}
