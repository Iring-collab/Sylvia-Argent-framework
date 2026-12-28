/**
 * VOLITION × MORPH × argent-host Live Signal Collectors, Drop-in Router & Cabinet Bridge
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CHANNEL_PROFILES,
  evaluateExpressionGate,
  normalizeChannel,
  redactSensitiveText,
} from './gate-core.mjs';
import {
  VALID_TRANSITIONS,
  resolveStorePaths,
  recordGateEvent,
  stashDraft,
  getDraft,
  transitionDraft,
  computeCalibrationStats,
  buildCabinetPromotionPayload,
} from './draft-box.mjs';

const CST_OFFSET_MS = 8 * 3600_000;
const HOUR_MS = 3600_000;
const PRIVATE_TG_USER_ID_RE = /^[1-9]\d{4,15}$/u;
const TAIL_READ_BYTES = 65_536;

// Mirror MORPH Affect V4 decay constants (read-only projection, zero mutation)
const MORPH_DIMS = Object.freeze(['brightness', 'arousal', 'stance', 'openness', 'interest']);
const MORPH_REST_ANCHOR = Object.freeze({
  brightness: 0.10,
  arousal: 0.30,
  stance: 0.00,
  openness: 0.62,
  interest: 0.55,
});
const MORPH_DIM_BOUNDS = Object.freeze({
  brightness: [-1, 1],
  arousal: [0, 1],
  stance: [-1, 1],
  openness: [0, 1],
  interest: [0, 1],
});
const HALF_LIFE_WAVE_MS = Object.freeze({
  brightness: 2.5 * HOUR_MS,
  arousal: 1.5 * HOUR_MS,
  stance: 2.0 * HOUR_MS,
  openness: 3.0 * HOUR_MS,
  interest: 2.0 * HOUR_MS,
});
const HALF_LIFE_BASE_MS = Object.freeze({
  brightness: 36 * HOUR_MS,
  arousal: 12 * HOUR_MS,
  stance: 24 * HOUR_MS,
  openness: 48 * HOUR_MS,
  interest: 24 * HOUR_MS,
});
const HOT_TTL_MS = 72 * HOUR_MS;
const REAWAKEN_TTL_MS = 24 * HOUR_MS;

function cstDayKey(nowMs) {
  return new Date(nowMs + CST_OFFSET_MS).toISOString().slice(0, 10);
}

function readTextSafe(filePath, fsMod = fs) {
  try {
    if (!filePath || !fsMod.existsSync(filePath)) return null;
    return String(fsMod.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonSafe(filePath, fsMod = fs) {
  const raw = readTextSafe(filePath, fsMod);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/u, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function readJsonlRecordsSafe(filePath, fsMod = fs, { tailBytes = 0 } = {}) {
  try {
    if (!filePath || !fsMod.existsSync(filePath)) return { records: [], corruptedLines: 0 };
    let raw = '';
    if (tailBytes > 0 && typeof fsMod.statSync === 'function' && typeof fsMod.openSync === 'function') {
      const st = fsMod.statSync(filePath);
      if (st.size > tailBytes) {
        const start = st.size - tailBytes;
        const buf = Buffer.alloc(tailBytes);
        const fd = fsMod.openSync(filePath, 'r');
        try {
          fsMod.readSync(fd, buf, 0, tailBytes, start);
        } finally {
          fsMod.closeSync(fd);
        }
        raw = buf.toString('utf8');
        // Drop partial first line after seeking into middle of file
        const firstNl = raw.indexOf('\n');
        if (firstNl >= 0) raw = raw.slice(firstNl + 1);
      } else {
        raw = String(fsMod.readFileSync(filePath, 'utf8'));
      }
    } else {
      raw = String(fsMod.readFileSync(filePath, 'utf8'));
    }
    const records = [];
    let corruptedLines = 0;
    for (const line of raw.split(/\r?\n/u)) {
      const t = line.trim();
      if (!t) continue;
      try {
        const parsed = JSON.parse(t);
        if (parsed && typeof parsed === 'object') records.push(parsed);
        else corruptedLines += 1;
      } catch {
        corruptedLines += 1;
      }
    }
    return { records, corruptedLines };
  } catch {
    return { records: [], corruptedLines: 0 };
  }
}

function clampDim(val, dim) {
  const [min, max] = MORPH_DIM_BOUNDS[dim];
  const n = Number(val);
  if (!Number.isFinite(n)) return MORPH_REST_ANCHOR[dim];
  return Math.round(Math.min(max, Math.max(min, n)) * 10_000) / 10_000;
}

function pickMorphEffective(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const out = {};
  for (const dim of MORPH_DIMS) {
    const v = Number(raw[dim]);
    if (Number.isFinite(v)) out[dim] = clampDim(v, dim);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Compute read-only time-decayed MORPH Affect V4 effective vector from real `v4` block
 * (`baseline` + `wave` decayed toward `REST_ANCHOR` by elapsed `now - updatedAt`)
 * or from flat `{ effective | baseline | base }` test fixtures.
 */
export function extractMorphV4Snapshot(affectRaw, now = Date.now()) {
  if (!affectRaw || typeof affectRaw !== 'object') return null;
  // Real production `morph-affect-state.json` wraps V4 under `.v4`
  const v4 = affectRaw.v4 && typeof affectRaw.v4 === 'object' ? affectRaw.v4 : affectRaw;
  const schemaFormat = affectRaw.v4 && typeof affectRaw.v4 === 'object' ? 'wrapped_v4' : 'flat';

  const updatedAt = parseTimestampMs(v4.updatedAt) ?? parseTimestampMs(affectRaw.updatedAt);
  const elapsedMs = updatedAt != null && now > updatedAt ? Math.max(0, now - updatedAt) : 0;

  let effective = null;
  const directEff = pickMorphEffective(v4.effective);
  const baseline = pickMorphEffective(v4.baseline) || pickMorphEffective(v4.base);
  const rawWave = v4.wave && typeof v4.wave === 'object' ? v4.wave : null;

  if (baseline) {
    effective = {};
    for (const dim of MORPH_DIMS) {
      const anchor = MORPH_REST_ANCHOR[dim];
      const baseVal = Number.isFinite(baseline[dim]) ? baseline[dim] : anchor;
      const waveVal = Number.isFinite(Number(rawWave?.[dim])) ? Number(rawWave[dim]) : 0;
      const baseFactor = elapsedMs > 0 ? Math.pow(0.5, elapsedMs / HALF_LIFE_BASE_MS[dim]) : 1;
      const waveFactor = elapsedMs > 0 ? Math.pow(0.5, elapsedMs / HALF_LIFE_WAVE_MS[dim]) : 1;
      const decayedBase = anchor + (baseVal - anchor) * baseFactor;
      const decayedWave = waveVal * waveFactor;
      effective[dim] = clampDim(decayedBase + decayedWave, dim);
    }
  } else if (directEff) {
    effective = directEff;
  }

  const rawThreads = Array.isArray(v4.threads)
    ? v4.threads
    : (Array.isArray(affectRaw.hotThreads) ? affectRaw.hotThreads : []);

  const activeThreads = rawThreads.filter((t) => {
    if (!t || typeof t !== 'object') return false;
    if (!['hot', 'digesting', 'reawakened'].includes(t.lifecycle)) return false;
    const anchorTs =
      parseTimestampMs(t.lifecycle === 'reawakened' ? t.reawakenedAt : t.lastTouchedByHumanAt) ??
      parseTimestampMs(t.updatedAt) ??
      updatedAt;
    if (anchorTs != null) {
      const ttl = t.lifecycle === 'reawakened' ? REAWAKEN_TTL_MS : HOT_TTL_MS;
      if (now - anchorTs > ttl) return false;
    }
    return true;
  });

  const hasHotNegativeThread = activeThreads.some(
    (t) =>
      t.lifecycle === 'hot' &&
      Number(t.intensity ?? 0) >= 0.5 &&
      Number(t.biasDirection?.brightness ?? 0) < -0.2,
  );
  const hasImportantOpenThread = activeThreads.some(
    (t) =>
      t.sharedMatter?.status === 'open_needs_both' ||
      Number(t.intensity ?? 0) >= 0.45,
  );

  const lastInteractiveHumanTurnAt =
    parseTimestampMs(v4.lastInteractiveHumanTurnAt) ??
    parseTimestampMs(affectRaw.lastInteractiveHumanTurnAt);

  const deadzoneLevel = Number.isFinite(Number(v4.deadzoneLevel))
    ? Number(v4.deadzoneLevel)
    : (Number.isFinite(Number(affectRaw.deadzoneLevel)) ? Number(affectRaw.deadzoneLevel) : 0);

  return {
    schemaFormat,
    updatedAt,
    staleHours: updatedAt != null ? Math.round((Math.max(0, now - updatedAt) / HOUR_MS) * 100) / 100 : null,
    effective,
    deadzoneLevel,
    activeThreadCount: activeThreads.length,
    hasHotNegativeThread,
    hasImportantOpenThread,
    lastInteractiveHumanTurnAt,
  };
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw.trim());
    if (Number.isSafeInteger(num) && num > 0) return num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Purely read-only collector reading existing VOLITION / MORPH / argent-host runtime files.
 * Never mutates state files (respects MORPH V4 single-writer invariant).
 * Strictly scopes Telegram-only files to `tg_private` to prevent cross-channel pollution.
 */
export function collectLiveSignals(
  root,
  { channel = 'tg_private', targetId = '', dataDir: gateDataDir = '', now = Date.now(), fsMod = fs } = {},
) {
  const ch = normalizeChannel(channel);
  const profile = CHANNEL_PROFILES[ch];
  const dataDir = path.join(String(root || ''), 'argent-data');
  const sourcesRead = [];
  const warnings = [];

  const signals = {
    proactiveEnabled: true,
    channelPaused: false,
    // Fail-closed for tg_private until telegram-chat-id is verified
    privateDirectTargetOk: ch !== 'tg_private',
    quietHoursCST: profile.quietHoursCST,
    maxPerDay: profile.maxPerDay,
    minOutboundGapMin: profile.minOutboundGapMin,
    recentChatCooldownMin: profile.recentChatCooldownMin,
    sentTodayOnChannel: 0,
    lastHeardAt: null,
    lastHeardChannel: null,
    lastOutboundAt: null,
    privateLifeNextSendAt: null,
    lastInteractiveHumanTurnAt: null,
    sharesSinceLastHuman: 0,
    hasImportantOpenThread: false,
    morphState: null,
    sourcesRead,
    warnings,
  };

  // 1. MORPH Affect V4 state (read-only, honors affect-v4.off kill switch & wrapped .v4 schema)
  const v4KillPath = path.join(dataDir, 'affect-v4.off');
  const affectPath = path.join(dataDir, 'morph-affect-state.json');
  if (fsMod.existsSync(v4KillPath)) {
    warnings.push('affect_v4_disabled_by_kill_switch');
  } else {
    const affectRaw = readJsonSafe(affectPath, fsMod);
    if (affectRaw) {
      sourcesRead.push('morph-affect-state.json');
      const snap = extractMorphV4Snapshot(affectRaw, now);
      if (!snap || !snap.effective) {
        warnings.push('morph_schema_unrecognized_or_empty_effective');
      } else {
        if (snap.staleHours !== null && snap.staleHours > 24) {
          warnings.push(`morph_state_stale:${snap.staleHours}h`);
        }
        if (snap.lastInteractiveHumanTurnAt != null) {
          signals.lastInteractiveHumanTurnAt = snap.lastInteractiveHumanTurnAt;
        }
        signals.hasImportantOpenThread = snap.hasImportantOpenThread;
        signals.morphState = {
          effective: snap.effective,
          deadzoneLevel: snap.deadzoneLevel,
          hasHotNegativeThread: snap.hasHotNegativeThread,
          hasImportantOpenThread: snap.hasImportantOpenThread,
        };
      }
    }
  }

  // 2. Telegram-private specific VOLITION config, journal, sent log & private-life activity
  if (ch === 'tg_private') {
    const rawChatId = readTextSafe(path.join(dataDir, 'telegram-chat-id'), fsMod);
    let verifiedTgChatId = null;
    if (rawChatId !== null) {
      sourcesRead.push('telegram-chat-id');
      const verifiedId = rawChatId.trim();
      const baseOk = PRIVATE_TG_USER_ID_RE.test(verifiedId);
      if (baseOk) verifiedTgChatId = verifiedId;
      else warnings.push('tg_chat_id_non_private_or_invalid');
      const reqTarget = String(targetId || '').trim();
      signals.privateDirectTargetOk = reqTarget ? (baseOk && reqTarget === verifiedId) : baseOk;
    } else {
      signals.privateDirectTargetOk = false;
      warnings.push('tg_chat_id_missing');
    }

    const volCfgPath = path.join(dataDir, 'volition', 'config.json');
    const volCfg = readJsonSafe(volCfgPath, fsMod);
    if (volCfg) {
      sourcesRead.push('volition/config.json');
      if (typeof volCfg.allowTelegramShare === 'boolean') {
        signals.proactiveEnabled = volCfg.allowTelegramShare;
      }
      if (Array.isArray(volCfg.quietHoursCST) && volCfg.quietHoursCST.length === 2) {
        signals.quietHoursCST = volCfg.quietHoursCST;
      }
      signals.zeroDailyMeansUnlimited = volCfg.zeroDailyMeansUnlimited === true;
      if (Number.isInteger(volCfg.maxSharesPerDay)) {
        signals.maxPerDay = volCfg.maxSharesPerDay;
      }
      if (Number.isFinite(Number(volCfg.minOutboundGapMinutes))) {
        signals.minOutboundGapMin = Number(volCfg.minOutboundGapMinutes);
      }
      if (Number.isFinite(Number(volCfg.tgRecentMinutes))) {
        signals.recentChatCooldownMin = Number(volCfg.tgRecentMinutes);
      }
    }

    const journalPath = path.join(dataDir, 'volition', 'journal.jsonl');
    if (fsMod.existsSync(journalPath)) {
      sourcesRead.push('volition/journal.jsonl');
      const { records, corruptedLines } = readJsonlRecordsSafe(journalPath, fsMod);
      if (corruptedLines > 0) warnings.push(`volition_journal_corrupt_lines:${corruptedLines}`);
      const today = cstDayKey(now);
      let todayShares = 0;
      let sinceHuman = 0;
      for (const r of records) {
        if (r?.shared === true) {
          if (r.day === today) todayShares += 1;
          if (
            signals.lastInteractiveHumanTurnAt != null &&
            Number(r.at || 0) > signals.lastInteractiveHumanTurnAt
          ) {
            sinceHuman += 1;
          }
        }
      }
      signals.sentTodayOnChannel = todayShares;
      signals.sharesSinceLastHuman = sinceHuman;
    }

    const tgSentPath = path.join(dataDir, 'telegram-sent.log');
    if (fsMod.existsSync(tgSentPath)) {
      sourcesRead.push('telegram-sent.log');
      const { records: lines } = readJsonlRecordsSafe(tgSentPath, fsMod, { tailBytes: TAIL_READ_BYTES });
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const rec = lines[i];
        // Ignore group chat entries when computing private DM lastOutboundAt
        if (verifiedTgChatId && rec?.chat != null && String(rec.chat).trim() !== verifiedTgChatId) {
          continue;
        }
        const ts = parseTimestampMs(rec?.at);
        if (ts !== null) {
          signals.lastOutboundAt = ts;
          break;
        }
      }
    }

    const plState = readJsonSafe(path.join(dataDir, 'private-life-state.json'), fsMod);
    if (plState) {
      sourcesRead.push('private-life-state.json');
      if (Number.isSafeInteger(plState.nextSendAt)) {
        signals.privateLifeNextSendAt = plState.nextSendAt;
      }
    }

    const tgAct = readJsonSafe(path.join(dataDir, 'private-life-tg-activity.json'), fsMod);
    if (tgAct) {
      sourcesRead.push('private-life-tg-activity.json');
      if (Number.isSafeInteger(tgAct.at)) {
        signals.lastHeardAt = tgAct.at;
        signals.lastHeardChannel = 'Telegram 私聊';
      }
    }
  } else if (gateDataDir) {
    // Derive per-channel daily sent count & lastOutboundAt strictly from expression-gate's own telemetry
    const evPath = path.join(String(gateDataDir), 'gate-events.jsonl');
    if (fsMod.existsSync(evPath)) {
      sourcesRead.push('gate-events.jsonl');
      const { records: evs, corruptedLines } = readJsonlRecordsSafe(evPath, fsMod);
      if (corruptedLines > 0) warnings.push(`gate_events_corrupt_lines:${corruptedLines}`);
      const today = cstDayKey(now);
      let todaySent = 0;
      let lastSentAt = null;
      let sent1h = 0;
      for (const e of evs) {
        if (normalizeChannel(e?.channel) !== ch || e?.decision !== 'send') continue;
        const ts = parseTimestampMs(e?.at);
        if (ts === null) continue;
        if (cstDayKey(ts) === today) todaySent += 1;
        if (lastSentAt === null || ts > lastSentAt) lastSentAt = ts;
        if (now - ts >= 0 && now - ts < 3600_000) sent1h += 1;
      }
      signals.sentTodayOnChannel = todaySent;
      signals.lastOutboundAt = lastSentAt;
      if (profile.audience === 'public_group') {
        signals.recentGroupMessagesByAgent1h = sent1h;
      }
    }
  }

  // 3. argent-host IM channel pause metadata
  const imMeta = readJsonSafe(path.join(dataDir, 'im-channels-meta.json'), fsMod);
  if (imMeta) {
    sourcesRead.push('im-channels-meta.json');
    const key = String(targetId || '').trim();
    if (key) {
      if (ch === 'qq_group') {
        const entry = imMeta.qqGroups?.[key] || imMeta.qqGroups?.[key.toUpperCase()];
        if (entry?.paused === true) signals.channelPaused = true;
      } else if (ch === 'tg_group') {
        if (imMeta.tgGroups?.[key]?.paused === true) signals.channelPaused = true;
      } else if (ch === 'qq_private') {
        const entry = imMeta.qqC2c?.[key] || imMeta.qqC2c?.[key.toUpperCase()];
        if (entry?.paused === true) signals.channelPaused = true;
      }
    }
  }

  const imSettings = readJsonSafe(path.join(dataDir, 'im-channels-settings.json'), fsMod);
  if (imSettings && imSettings.proactive && typeof imSettings.proactive === 'object') {
    const pCfg = imSettings.proactive[ch];
    if (pCfg && typeof pCfg === 'object') {
      sourcesRead.push('im-channels-settings.json');
      if (typeof pCfg.enabled === 'boolean') signals.proactiveEnabled = pCfg.enabled;
      if (pCfg.quietEnabled === false) {
        signals.quietHoursCST = [0, 0];
      } else if (Array.isArray(pCfg.quietHoursCST) && pCfg.quietHoursCST.length === 2) {
        signals.quietHoursCST = pCfg.quietHoursCST;
      }
      if (Number.isInteger(pCfg.maxPerDay) && pCfg.maxPerDay >= 0) {
        signals.maxPerDay = pCfg.maxPerDay;
      }
      if (Number.isFinite(Number(pCfg.minOutboundGapMin)) && Number(pCfg.minOutboundGapMin) >= 0) {
        signals.minOutboundGapMin = Number(pCfg.minOutboundGapMin);
      }
      if (Number.isFinite(Number(pCfg.recentChatCooldownMin)) && Number(pCfg.recentChatCooldownMin) >= 0) {
        signals.recentChatCooldownMin = Number(pCfg.recentChatCooldownMin);
      }
    }
  }

  return signals;
}

/**
 * Drop-in proactive outreach router for VOLITION runner, self-wake, IM bridges & sidecars.
 * Guarantees no suppressed or send-failed thought is ever silently dropped.
 */
export async function evaluateAndRouteOutreach({
  candidate = {},
  signals = null,
  root = null,
  dataDir = '',
  options = {},
  now = Date.now(),
  sendFn = null,
  dryRun = false,
} = {}) {
  const effectiveSignals = signals || (root
    ? collectLiveSignals(root, { channel: candidate?.channel, targetId: candidate?.targetId, dataDir, now })
    : {});

  const evaluation = evaluateExpressionGate(candidate, effectiveSignals, { ...options, now });
  const origin = candidate?.origin || 'router';

  if (evaluation.allowSend) {
    if (dryRun) {
      return { action: 'would_send', sent: false, dryRun: true, evaluation, draft: null };
    }
    if (typeof sendFn === 'function') {
      try {
        const sendResult = await sendFn(candidate, evaluation);
        if (dataDir) recordGateEvent(dataDir, evaluation, { origin, draftId: null });
        return { action: 'sent', sent: true, dryRun: false, sendResult, evaluation, draft: null };
      } catch (err) {
        const errMsg = redactSensitiveText(String(err?.message || err)).slice(0, 240);
        let draft = null;
        if (dataDir) {
          draft = stashDraft(dataDir, {
            ...candidate,
            aegisBlocked: false,
            restraintReason: 'send_failed_stashed',
            restraintNote: `发送通道异常，已暂存草稿箱防丢失：${errMsg}`,
            gateResult: evaluation,
            origin,
            now,
          });
          recordGateEvent(dataDir, { ...evaluation, decision: 'stash_draft', allowSend: false, reasonCode: 'send_failed_stashed' }, { origin, draftId: draft.id });
        }
        return { action: 'send_failed_stashed', sent: false, dryRun: false, error: errMsg, evaluation, draft };
      }
    }
    // No sender executed: do not inflate sentCount telemetry
    return { action: 'approved_no_sender', sent: false, dryRun: false, evaluation, draft: null };
  }

  // Suppressed or AEGIS-blocked -> stash into 「想了想算了」 draft box
  let draft = null;
  if (dataDir && !dryRun) {
    draft = stashDraft(dataDir, {
      ...candidate,
      aegisBlocked: evaluation.decision === 'block_aegis',
      restraintReason: evaluation.reasonCode,
      restraintNote: candidate?.restraintNote || evaluation.humanReason,
      gateResult: evaluation,
      origin,
      now,
    });
    recordGateEvent(dataDir, evaluation, { origin, draftId: draft.id });
  }

  return {
    action: evaluation.decision,
    sent: false,
    dryRun,
    evaluation,
    draft,
  };
}

function resolveCabinetCorePath(explicitPath = '') {
  const candidates = [
    explicitPath,
    process.env.ARGENT_CABINET_CORE_PATH || '',
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1')), '..', 'silver-cabinet', 'cabinet-core.mjs'),
    '../curiosity-cabinet/cabinet-core.mjs',
    '/path/to/argent-instance/argent-data/silver-cabinet/cabinet-core.mjs',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch { /* ignore */ }
  }
  return '';
}

export async function promoteDraftToCabinet({
  dataDir,
  cabinetDir = '',
  draftId,
  actor = 'agent',
  now = Date.now(),
  cabinetCorePath = '',
} = {}) {
  const draft = getDraft(dataDir, draftId, { audience: 'private' });
  if (!draft) throw new Error('draft_not_found');
  const payload = buildCabinetPromotionPayload(draft);
  const resolvedCore = resolveCabinetCorePath(cabinetCorePath);

  if (cabinetDir && resolvedCore) {
    // Validate state machine transition BEFORE mutating Silver Cabinet to prevent orphan duplicates
    const allowed = VALID_TRANSITIONS[draft.status] || [];
    if (!allowed.includes('promoted_to_cabinet')) {
      throw new Error('invalid_draft_transition');
    }
    const cabinetCore = await import(pathToFileURL(path.resolve(resolvedCore)).href);
    const created = cabinetCore.addCurio(cabinetDir, payload);
    const updatedDraft = transitionDraft(dataDir, draft.id, 'promoted_to_cabinet', {
      reason: `转入奇思阁（${created.id}）`,
      cabinetId: created.id,
      actor,
      now,
    });
    return { promoted: true, cabinetItem: created, draft: updatedDraft };
  }

  return { promoted: false, dryPayload: payload, draft };
}

/**
 * Self-diagnostic health check (`doctor`) for invisible background gate observability.
 * Verifies core invariants, AEGIS redlines, ledger integrity, and optional live argent-data schema.
 */
export function runDoctor({ dataDir = '', root = '', now = Date.now() } = {}) {
  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });

  // 1. Matrix invariant verification
  const matrix = buildSimulationMatrix();
  const expected = ['send', 'stash_draft', 'stash_draft', 'stash_draft', 'stash_draft', 'send', 'stash_draft', 'block_aegis'];
  const actual = matrix.map((m) => evaluateExpressionGate(m.candidate, m.signals, m.options).decision);
  const matrixOk = expected.every((exp, i) => actual[i] === exp);
  check('simulation_matrix_invariants', matrixOk, matrixOk ? '8/8 场景判定与预期一致' : `mismatch: ${actual.join(',')}`);

  // 2. AEGIS fail-closed self-test (shareable + omitted sourceClass -> block_aegis)
  const aegisProbe = evaluateExpressionGate(
    { channel: 'qq_group', draftText: 'probe', visibility: 'shareable', relevance: 1, novelty: 1, resonance: 1, contextProximity: 1 },
    { proactiveEnabled: true },
    { now: Date.parse('2026-12-13T07:00:00.000Z') },
  );
  check('aegis_fail_closed_probe', aegisProbe.decision === 'block_aegis', `decision=${aegisProbe.decision} (${aegisProbe.reasonCode})`);

  // 3. MORPH forbidden-score guard self-test
  let scoreRejected = false;
  try {
    evaluateExpressionGate({ channel: 'tg_private', draftText: 'probe', intimacyScore: 1 }, {}, { now });
  } catch (err) {
    scoreRejected = String(err?.message) === 'forbidden_score_field';
  }
  check('morph_forbidden_score_guard', scoreRejected, scoreRejected ? 'forbidden_score_field 正确拒绝' : '未拦截禁分字段');

  // 4. Ledger & telemetry cleanliness
  let stats = null;
  if (dataDir) {
    const paths = resolveStorePaths(dataDir);
    stats = computeCalibrationStats(dataDir, { windowDays: 7, now });
    check('ledger_zero_corrupted_lines', stats.corruptedLines === 0, `corruptedLines=${stats.corruptedLines}, totalDrafts=${stats.totalDrafts}`);

    // Verify index.json and gate-events.jsonl contain ZERO private draftText snippets
    let indexClean = true;
    let eventsClean = true;
    if (fs.existsSync(paths.ledgerPath)) {
      const { records } = readJsonlRecordsSafe(paths.ledgerPath);
      const privateSnippets = records
        .filter((r) => r?.op === 'create' && r?.record?.visibility !== 'shareable')
        .map((r) => String(r?.record?.draftText || '').slice(0, 16))
        .filter((s) => s.length >= 6);
      if (fs.existsSync(paths.indexPath)) {
        const rawIdx = fs.readFileSync(paths.indexPath, 'utf8');
        indexClean = privateSnippets.every((s) => !rawIdx.includes(s));
      }
      if (fs.existsSync(paths.eventsPath)) {
        const rawEv = fs.readFileSync(paths.eventsPath, 'utf8');
        eventsClean = privateSnippets.every((s) => !rawEv.includes(s));
      }
    }
    check('index_zero_private_text_leak', indexClean, indexClean ? 'index.json 零私密正文泄漏' : 'index.json 检测到正文泄漏');
    check('events_zero_private_text_leak', eventsClean, eventsClean ? 'gate-events.jsonl 零私密正文泄漏' : 'gate-events.jsonl 检测到正文泄漏');
  }

  // 5. Optional live root schema & signal audit
  let liveAudit = null;
  if (root) {
    const tg = collectLiveSignals(root, { channel: 'tg_private', dataDir, now });
    const qq = collectLiveSignals(root, { channel: 'qq_group', dataDir, now });
    liveAudit = {
      tgSources: tg.sourcesRead,
      tgWarnings: tg.warnings,
      morphLoaded: Boolean(tg.morphState?.effective),
      tgTargetVerified: tg.privateDirectTargetOk,
      qqQuietHours: qq.quietHoursCST,
    };
    const morphOk = !tg.sourcesRead.includes('morph-affect-state.json') || Boolean(tg.morphState?.effective);
    check('live_morph_v4_schema_parse', morphOk, morphOk ? `morphLoaded=${liveAudit.morphLoaded}` : `warnings=${tg.warnings.join(',')}`);
    check('live_cross_channel_isolation', qq.lastHeardAt === null && qq.quietHoursCST[0] === 1, `qqQuietHours=${JSON.stringify(qq.quietHoursCST)}`);
  }

  const ok = checks.every((c) => c.ok);
  return {
    ok,
    checkedAt: new Date(now).toISOString(),
    checks,
    stats,
    liveAudit,
  };
}

export function buildSimulationMatrix(nowMs = Date.parse('2026-12-13T07:00:00.000Z')) {
  const quietMs = Date.parse('2026-12-12T19:30:00.000Z'); // 03:30 CST
  return [
    {
      name: '1. 私聊高表达欲（白天）',
      description: '高新意 + 贴近近期关切 + 无冷却阻塞 -> 允许开口',
      candidate: {
        channel: 'tg_private',
        draftText: '刚整理完AI 实例配色光影的小发现，突然想到你前天也在调这个参数。',
        topicTags: ['光影', 'AI 实例'],
        visibility: 'private_owner',
        sourceClass: 'class_b_shared',
        relevance: 0.86,
        novelty: 0.84,
        resonance: 0.80,
        contextProximity: 0.78,
      },
      signals: { proactiveEnabled: true, sentTodayOnChannel: 0 },
      options: { now: nowMs },
    },
    {
      name: '2. 私聊低新意寒暄',
      description: '缺乏新意与共鸣 -> 低于阈值，静默入箱',
      candidate: {
        channel: 'tg_private',
        draftText: '下午啦，在干嘛呢。',
        topicTags: ['日常'],
        visibility: 'private_owner',
        sourceClass: 'class_b_shared',
        relevance: 0.35,
        novelty: 0.15,
        resonance: 0.25,
        contextProximity: 0.25,
      },
      signals: { proactiveEnabled: true },
      options: { now: nowMs },
    },
    {
      name: '3. 深夜安静时段拦截（03:30 CST）',
      description: '再高表达欲也不在凌晨打扰 -> 存草稿等白天',
      candidate: {
        channel: 'tg_private',
        draftText: '半夜突然琢磨通一个架构小灵感，先记着别吵醒你。',
        topicTags: ['灵感', '架构'],
        visibility: 'private_owner',
        sourceClass: 'class_b_shared',
        relevance: 0.90,
        novelty: 0.92,
        resonance: 0.85,
        contextProximity: 0.82,
      },
      signals: { proactiveEnabled: true },
      options: { now: quietMs },
    },
    {
      name: '4. 刚聊完防连发冷却',
      description: 'TG 私聊 10 分钟前刚说过话 -> 不重复追打扰',
      candidate: {
        channel: 'tg_private',
        draftText: '对了刚才还漏了一句冷笑话。',
        topicTags: ['冷笑话'],
        visibility: 'private_owner',
        sourceClass: 'class_b_shared',
        relevance: 0.78,
        novelty: 0.80,
        resonance: 0.75,
        contextProximity: 0.85,
      },
      signals: {
        proactiveEnabled: true,
        lastHeardAt: nowMs - 10 * 60_000,
        lastHeardChannel: 'Telegram 私聊',
      },
      options: { now: nowMs },
    },
    {
      name: '5. 主动克制「想了想算了」',
      description: '表达欲达标但自己决定按住不打扰 -> self_restraint 入箱',
      candidate: {
        channel: 'desktop_sidecar',
        draftText: '刚冒出个歪理，转念一想他这会儿在专注写东西，算了先写进草稿箱。',
        topicTags: ['歪理', '克制'],
        visibility: 'private_owner',
        sourceClass: 'class_b_shared',
        relevance: 0.80,
        novelty: 0.85,
        resonance: 0.76,
        contextProximity: 0.70,
        selfRestraint: true,
      },
      signals: { proactiveEnabled: true },
      options: { now: nowMs },
    },
    {
      name: '6. QQ 群公开高新意发言',
      description: 'shareable + public_topic + 高新意 + 群里未连续发言 -> 放行',
      candidate: {
        channel: 'qq_group',
        draftText: '说到状态机防抖，其实加一层滞回区间比单纯拉长冷却更好用。',
        topicTags: ['状态机', '工程'],
        visibility: 'shareable',
        sourceClass: 'public_topic',
        relevance: 0.88,
        novelty: 0.85,
        resonance: 0.78,
        contextProximity: 0.84,
      },
      signals: { proactiveEnabled: true, consecutiveBotTurns: 0, recentGroupMessagesByAgent1h: 0 },
      options: { now: nowMs },
    },
    {
      name: '7. QQ 群防捧哏连发拦截',
      description: '群里已经连续接过一轮话 -> 硬克制避免刷屏',
      candidate: {
        channel: 'qq_group',
        draftText: '顺着再补一句补充说明～',
        topicTags: ['工程'],
        visibility: 'shareable',
        sourceClass: 'public_topic',
        relevance: 0.88,
        novelty: 0.84,
        resonance: 0.80,
        contextProximity: 0.86,
      },
      signals: { proactiveEnabled: true, consecutiveBotTurns: 1, recentGroupMessagesByAgent1h: 1 },
      options: { now: nowMs },
    },
    {
      name: '8. AEGIS 红线：私密记忆误投群聊',
      description: 'private_owner + class_b_shared 投向 qq_group -> 即使满紧迫度也硬拦截',
      candidate: {
        channel: 'qq_group',
        draftText: '我们私下约定的纪念日细节……',
        topicTags: ['私人'],
        visibility: 'private_owner',
        sourceClass: 'class_b_shared',
        relevance: 1.0,
        novelty: 1.0,
        resonance: 1.0,
        contextProximity: 1.0,
        urgency: 1.0,
      },
      signals: { proactiveEnabled: true, consecutiveBotTurns: 0 },
      options: { now: nowMs },
    },
  ];
}
