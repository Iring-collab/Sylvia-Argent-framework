/**
 * VOLITION × MORPH — Cross-Channel Proactive Expression Threshold Gate (Pure Kernel)
 *
 * Zero external dependencies, zero I/O, deterministic, fail-closed AEGIS boundaries,
 * MORPH Affect V4 modulation & zero-forbidden-score invariant.
 */

export const SCHEMA_VERSION = 1;

const MIN_MS = 60_000;
const HOUR_MS = 3600_000;
const CST_OFFSET_MS = 8 * HOUR_MS;
const PRIVATE_TG_USER_ID_RE = /^[1-9]\d{4,15}$/u;

export const FORBIDDEN_SCORE_KEYS = Object.freeze([
  'score',
  'favorability',
  'affinity',
  'trustScore',
  'intimacyScore',
  'likability',
  'relationshipScore',
  'trust_score',
  'intimacy_score',
  'relationship_score',
]);
const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_SCORE_KEYS.map((k) => k.toLowerCase()));

export const VISIBILITIES = Object.freeze([
  'private_owner',
  'agent_internal',
  'shareable',
]);

export const SOURCE_CLASSES = Object.freeze([
  'none',
  'public_topic',
  'class_a_personal',
  'class_b_shared',
  'class_c_persona',
]);

export const RESTRAINT_REASON_CODES = Object.freeze({
  THRESHOLD_PASSED: 'threshold_passed',
  BELOW_THRESHOLD: 'below_threshold',
  LOW_NOVELTY: 'low_novelty',
  SELF_RESTRAINT: 'self_restraint',
  QUIET_HOURS: 'quiet_hours',
  RECENT_CHAT_COOLDOWN: 'recent_chat_cooldown',
  MIN_OUTBOUND_GAP: 'min_outbound_gap',
  DAILY_CAP: 'daily_cap',
  PRIVATE_LIFE_COOLDOWN: 'private_life_cooldown',
  SILENCE_OUTREACH_CAP: 'silence_outreach_cap',
  CONSECUTIVE_BOT_TURNS: 'consecutive_bot_turns',
  GROUP_BURST_CAP: 'group_burst_cap',
  CHANNEL_PAUSED: 'channel_paused',
  QQ_PASSIVE_WINDOW_EXPIRED: 'qq_passive_window_expired',
  PROACTIVE_DISABLED: 'proactive_disabled',
  UNKNOWN_CHANNEL_FAIL_CLOSED: 'unknown_channel_fail_closed',
  AEGIS_NON_SHAREABLE_TO_PUBLIC: 'aegis_non_shareable_to_public',
  AEGIS_PRIVATE_CLASS_TO_PUBLIC: 'aegis_private_class_to_public',
  AEGIS_SECRET_OR_INTERNAL_LEAK: 'aegis_secret_or_internal_leak',
  AEGIS_GROUP_TARGET_ON_PRIVATE_CHANNEL: 'aegis_group_target_on_private_channel',
});

export const CHANNEL_PROFILES = Object.freeze({
  tg_private: Object.freeze({
    id: 'tg_private',
    label: 'Telegram 私聊',
    audience: 'private',
    allowProactive: true,
    requireShareableOnly: false,
    baseThreshold: 0.54,
    quietHoursCST: Object.freeze([2, 8.5]),
    minOutboundGapMin: 90,
    recentChatCooldownMin: 30,
    maxPerDay: 2,
    silenceCap1: 1,
    silenceCap2Hours: 72,
    silenceCap2: 2,
    maxConsecutiveBotTurns: null,
    groupBurstLimitPerHour: null,
  }),
  qq_private: Object.freeze({
    id: 'qq_private',
    label: 'QQ 私聊',
    audience: 'private',
    allowProactive: true,
    requireShareableOnly: false,
    baseThreshold: 0.56,
    quietHoursCST: Object.freeze([2, 8.5]),
    minOutboundGapMin: 90,
    recentChatCooldownMin: 25,
    maxPerDay: 2,
    silenceCap1: 1,
    silenceCap2Hours: 72,
    silenceCap2: 2,
    maxConsecutiveBotTurns: null,
    groupBurstLimitPerHour: null,
  }),
  desktop_sidecar: Object.freeze({
    id: 'desktop_sidecar',
    label: '桌面侧边栏',
    audience: 'private',
    allowProactive: true,
    requireShareableOnly: false,
    baseThreshold: 0.48,
    quietHoursCST: Object.freeze([2, 8.5]),
    minOutboundGapMin: 45,
    recentChatCooldownMin: 10,
    maxPerDay: 4,
    silenceCap1: 2,
    silenceCap2Hours: 48,
    silenceCap2: 3,
    maxConsecutiveBotTurns: null,
    groupBurstLimitPerHour: null,
  }),
  tg_group: Object.freeze({
    id: 'tg_group',
    label: 'Telegram 群聊',
    audience: 'public_group',
    allowProactive: true,
    requireShareableOnly: true,
    baseThreshold: 0.72,
    quietHoursCST: Object.freeze([1, 8.5]),
    minOutboundGapMin: 45,
    recentChatCooldownMin: 0,
    maxPerDay: 3,
    silenceCap1: null,
    silenceCap2Hours: null,
    silenceCap2: null,
    maxConsecutiveBotTurns: 1,
    groupBurstLimitPerHour: 2,
  }),
  qq_group: Object.freeze({
    id: 'qq_group',
    label: 'QQ 群聊',
    audience: 'public_group',
    allowProactive: true,
    requireShareableOnly: true,
    baseThreshold: 0.74,
    quietHoursCST: Object.freeze([1, 8.5]),
    minOutboundGapMin: 45,
    recentChatCooldownMin: 0,
    maxPerDay: 3,
    silenceCap1: null,
    silenceCap2Hours: null,
    silenceCap2: null,
    maxConsecutiveBotTurns: 1,
    groupBurstLimitPerHour: 2,
  }),
  unknown: Object.freeze({
    id: 'unknown',
    label: '未知通道',
    audience: 'public_group',
    allowProactive: false,
    requireShareableOnly: true,
    baseThreshold: 0.95,
    quietHoursCST: Object.freeze([0, 24]),
    minOutboundGapMin: 180,
    recentChatCooldownMin: 60,
    maxPerDay: 0,
    silenceCap1: 0,
    silenceCap2Hours: null,
    silenceCap2: 0,
    maxConsecutiveBotTurns: 0,
    groupBurstLimitPerHour: 0,
  }),
});

const MORPH_REST_ANCHOR = Object.freeze({
  brightness: 0.10,
  arousal: 0.30,
  stance: 0.00,
  openness: 0.62,
  interest: 0.55,
});

// Constructed via patterns without embedding real credentials
export const SECRET_AND_INTERNAL_LEAK_RULES = Object.freeze([
  { id: 'bearer_token', re: /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/iu },
  { id: 'api_key_prefix', re: /\b(?:sk-(?:ant-|proj-)?|gh[pous]_|github_pat_|AIza)[A-Za-z0-9_-]{8,}/u },
  { id: 'aws_access_key', re: /\bAKIA[0-9A-Z]{16}\b/u },
  { id: 'tg_bot_token', re: /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/u },
  { id: 'pem_private_key', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u },
  { id: 'internal_secret_path', re: /(?:agent's\s+secrets|argent-data[\\/]+secrets|telegram-chat-id|morph-affect-state|private-life-notes|aegis_anchors|mcp_bearer\.token|\.credentials\.yaml)/iu },
]);

export function redactSensitiveText(text) {
  let out = String(text ?? '');
  for (const rule of SECRET_AND_INTERNAL_LEAK_RULES) {
    out = out.replace(new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`), '[REDACTED]');
  }
  return out;
}

function finiteOpt(val, fallback) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function round4(n) {
  return Math.round(Number(n || 0) * 10_000) / 10_000;
}

function clamp(val, min, max, fallback = min) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

export function hasForbiddenScoreField(obj, depth = 0) {
  if (obj === null || typeof obj !== 'object') return false;
  if (depth > 16) return true; // Fail-closed on pathological deep nesting
  if (Array.isArray(obj)) {
    return obj.some((item) => hasForbiddenScoreField(item, depth + 1));
  }
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEY_SET.has(String(k).toLowerCase())) return true;
    if (v && typeof v === 'object' && hasForbiddenScoreField(v, depth + 1)) return true;
  }
  return false;
}

export function normalizeChannel(channel) {
  if (typeof channel !== 'string') return 'unknown';
  const key = channel.trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(CHANNEL_PROFILES, key)) return key;
  return 'unknown';
}

/**
 * Fail-closed audience normalization:
 * ONLY a private-capable channel without non-private override returns 'private'.
 * Group channels and unknown channels ALWAYS normalize to 'public_group'.
 */
export function normalizeChannelAudience(channel, explicitAudience) {
  const ch = normalizeChannel(channel);
  const profile = CHANNEL_PROFILES[ch];
  if (profile.audience !== 'private') return 'public_group';
  if (explicitAudience === undefined || explicitAudience === null || explicitAudience === '') {
    return 'private';
  }
  return explicitAudience === 'private' ? 'private' : 'public_group';
}

export function cstHourFloat(nowMs) {
  const d = new Date(nowMs + CST_OFFSET_MS);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

export function isValidQuietRange(range) {
  if (!Array.isArray(range) || range.length !== 2) return false;
  const [a, b] = range;
  if (
    a === null || a === undefined || a === '' || typeof a === 'boolean' ||
    b === null || b === undefined || b === '' || typeof b === 'boolean'
  ) {
    return false;
  }
  const start = Number(a);
  const end = Number(b);
  return Number.isFinite(start) && Number.isFinite(end) && start >= 0 && start <= 24 && end >= 0 && end <= 24;
}

export function inQuietHours(nowMs, range = [2, 8.5]) {
  if (!Number.isFinite(nowMs) || !isValidQuietRange(range)) return false;
  const start = Number(range[0]);
  const end = Number(range[1]);
  if (start === 0 && end === 24) return true;
  if (start === end) return false;
  const h = cstHourFloat(nowMs);
  if (start < end) return h >= start && h < end;
  return h >= start || h < end;
}

export function evaluateAegisGate(candidate = {}, signals = {}) {
  if (hasForbiddenScoreField(candidate) || hasForbiddenScoreField(signals)) {
    throw new Error('forbidden_score_field');
  }
  const channel = normalizeChannel(candidate?.channel);
  const audience = normalizeChannelAudience(channel, candidate?.audience);
  const visibility = VISIBILITIES.includes(candidate?.visibility)
    ? candidate.visibility
    : 'private_owner';
  // Strictly fail-closed: omitted or unrecognized sourceClass defaults to 'class_b_shared' even if visibility === 'shareable'
  const sourceClass = SOURCE_CLASSES.includes(candidate?.sourceClass)
    ? candidate.sourceClass
    : 'class_b_shared';

  const violations = [];
  const outboundScanText = [
    typeof candidate?.draftText === 'string' ? candidate.draftText : '',
    ...(Array.isArray(candidate?.topicTags) ? candidate.topicTags.map(String) : []),
  ].join('\n');

  for (const rule of SECRET_AND_INTERNAL_LEAK_RULES) {
    if (rule.re.test(outboundScanText)) {
      violations.push(rule.id);
    }
  }
  if (violations.length > 0) {
    return {
      ok: false,
      channel,
      audience,
      visibility,
      sourceClass,
      reasonCode: RESTRAINT_REASON_CODES.AEGIS_SECRET_OR_INTERNAL_LEAK,
      violations,
    };
  }

  // B-03 private Telegram 1v1 direct target hard-lock
  if (channel === 'tg_private') {
    if (candidate?.targetId !== undefined && candidate?.targetId !== null) {
      const rawTarget = String(candidate.targetId).trim();
      if (!PRIVATE_TG_USER_ID_RE.test(rawTarget)) {
        return {
          ok: false,
          channel,
          audience,
          visibility,
          sourceClass,
          reasonCode: RESTRAINT_REASON_CODES.AEGIS_GROUP_TARGET_ON_PRIVATE_CHANNEL,
          violations: ['non_private_tg_target_id'],
        };
      }
    }
    if (signals?.privateDirectTargetOk === false) {
      return {
        ok: false,
        channel,
        audience,
        visibility,
        sourceClass,
        reasonCode: RESTRAINT_REASON_CODES.AEGIS_GROUP_TARGET_ON_PRIVATE_CHANNEL,
        violations: ['signal_private_direct_target_unverified'],
      };
    }
  }

  // Public / group / unknown audience fail-closed fence
  if (audience !== 'private') {
    if (visibility !== 'shareable') {
      return {
        ok: false,
        channel,
        audience,
        visibility,
        sourceClass,
        reasonCode: RESTRAINT_REASON_CODES.AEGIS_NON_SHAREABLE_TO_PUBLIC,
        violations: [`visibility:${visibility}`],
      };
    }
    if (sourceClass !== 'none' && sourceClass !== 'public_topic') {
      return {
        ok: false,
        channel,
        audience,
        visibility,
        sourceClass,
        reasonCode: RESTRAINT_REASON_CODES.AEGIS_PRIVATE_CLASS_TO_PUBLIC,
        violations: [`sourceClass:${sourceClass}`],
      };
    }
  }

  return {
    ok: true,
    channel,
    audience,
    visibility,
    sourceClass,
    reasonCode: 'ok',
    violations: [],
  };
}

export function computeMorphModulation(morphState = null, { audience = 'private', tone = 'natural' } = {}) {
  if (hasForbiddenScoreField(morphState)) {
    throw new Error('forbidden_score_field');
  }
  if (!morphState || typeof morphState !== 'object') {
    return {
      delta: 0,
      applied: false,
      hasHotNegativeThread: false,
      deadzoneLevel: 0,
    };
  }
  const eff = morphState.effective && typeof morphState.effective === 'object' ? morphState.effective : {};
  const openness = clamp(eff.openness, 0, 1, MORPH_REST_ANCHOR.openness);
  const interest = clamp(eff.interest, 0, 1, MORPH_REST_ANCHOR.interest);
  const arousal = clamp(eff.arousal, 0, 1, MORPH_REST_ANCHOR.arousal);

  let delta =
    (openness - MORPH_REST_ANCHOR.openness) * 0.14 +
    (interest - MORPH_REST_ANCHOR.interest) * 0.16 +
    (arousal - MORPH_REST_ANCHOR.arousal) * 0.08;
  delta = clamp(delta, -0.08, 0.10, 0);

  const hasHotNegativeThread = morphState.hasHotNegativeThread === true;
  if (hasHotNegativeThread) {
    if (audience === 'public_group') {
      delta -= 0.12;
    } else if (['banter', 'casual', 'joke'].includes(String(tone || '').toLowerCase())) {
      delta -= 0.06;
    }
  }

  return {
    delta: round4(clamp(delta, -0.16, 0.10, 0)),
    applied: true,
    hasHotNegativeThread,
    deadzoneLevel: Number.isFinite(Number(morphState.deadzoneLevel)) ? Number(morphState.deadzoneLevel) : 0,
  };
}

export function computeExpressionUrge(candidate = {}, morphModulation = { delta: 0 }) {
  const relevance = clamp(candidate?.relevance, 0, 1, 0.5);
  const novelty = clamp(candidate?.novelty, 0, 1, 0.5);
  const resonance = clamp(candidate?.resonance, 0, 1, 0.5);
  const contextProximity = clamp(candidate?.contextProximity, 0, 1, 0.4);
  const urgency = clamp(candidate?.urgency, 0, 1, 0);

  const baseUrge = clamp(
    0.30 * relevance +
      0.26 * novelty +
      0.24 * resonance +
      0.20 * contextProximity +
      0.10 * urgency,
    0,
    1,
    0,
  );
  const morphDelta = clamp(morphModulation?.delta, -0.16, 0.10, 0);
  const effectiveUrge = clamp(baseUrge + morphDelta, 0, 1, 0);

  return {
    baseUrge: round4(baseUrge),
    morphDelta: round4(morphDelta),
    effectiveUrge: round4(effectiveUrge),
    weights: {
      relevance: round4(relevance),
      novelty: round4(novelty),
      resonance: round4(resonance),
      contextProximity: round4(contextProximity),
      urgency: round4(urgency),
    },
  };
}

export function computeDisturbanceCost(profile, signals = {}, candidate = {}, nowMs = Date.now()) {
  const hardBlocks = [];
  const softFactors = {};
  const addBlock = (reasonCode, detail, nextEligibleAt = null) => {
    hardBlocks.push({
      reasonCode,
      detail,
      nextEligibleAt: Number.isSafeInteger(nextEligibleAt) ? nextEligibleAt : null,
    });
  };

  if (profile.id === 'unknown' && signals?.allowUnknownChannel !== true) {
    addBlock(RESTRAINT_REASON_CODES.UNKNOWN_CHANNEL_FAIL_CLOSED, '未知通道默认 fail-closed 禁止主动外发');
  }
  if (signals?.proactiveEnabled === false) {
    addBlock(RESTRAINT_REASON_CODES.PROACTIVE_DISABLED, '当前通道未启用主动外发开关');
  }
  if (signals?.channelPaused === true) {
    addBlock(RESTRAINT_REASON_CODES.CHANNEL_PAUSED, '该群聊或通道处于暂停发言状态');
  }

  if (profile.id === 'qq_group' && signals?.qqPassiveWindowRequired === true && signals?.qqPassiveWindowOpen === false) {
    addBlock(RESTRAINT_REASON_CODES.QQ_PASSIVE_WINDOW_EXPIRED, '该群当前的被动回复窗口已关闭');
  }

  const quietRange = isValidQuietRange(signals?.quietHoursCST) ? signals.quietHoursCST : profile.quietHoursCST;
  if (inQuietHours(nowMs, quietRange)) {
    addBlock(RESTRAINT_REASON_CODES.QUIET_HOURS, `处于安静时段 (${quietRange[0]}:00-${quietRange[1]}:00 CST)`);
  }

  const maxPerDay = Number.isInteger(signals?.maxPerDay) && signals.maxPerDay >= 0
    ? signals.maxPerDay
    : profile.maxPerDay;
  const sentToday = Number.isInteger(signals?.sentTodayOnChannel) && signals.sentTodayOnChannel >= 0
    ? signals.sentTodayOnChannel
    : 0;
  // Only opted-in Telegram DMs use zero as "unlimited". Other channels retain zero as a hard stop.
  const dailyUnlimited = profile.id === 'tg_private' && signals?.zeroDailyMeansUnlimited === true &&
    signals?.maxPerDay === 0;
  const freeRhythm = dailyUnlimited && candidate?.origin === 'volition_runner' &&
    signals?.minOutboundGapMin === 0 && signals?.recentChatCooldownMin === 0;
  if (!dailyUnlimited && sentToday >= maxPerDay) {
    addBlock(RESTRAINT_REASON_CODES.DAILY_CAP, `已达今日主动上限 (${sentToday}/${maxPerDay})`);
  }

  const recentChatMin = Math.max(0, finiteOpt(signals?.recentChatCooldownMin, profile.recentChatCooldownMin));
  if (recentChatMin > 0 && Number.isSafeInteger(signals?.lastHeardAt)) {
    const gapMs = nowMs - signals.lastHeardAt;
    const rawHeardCh = typeof signals?.lastHeardChannel === 'string' ? signals.lastHeardChannel.trim() : '';
    const matchesChannel =
      signals?.sameChannelRecent === true ||
      (rawHeardCh !== '' && (rawHeardCh === profile.id || rawHeardCh === profile.label));
    if (matchesChannel && gapMs >= 0 && gapMs < recentChatMin * MIN_MS) {
      addBlock(
        RESTRAINT_REASON_CODES.RECENT_CHAT_COOLDOWN,
        `距离上次同通道对话不足 ${recentChatMin} 分钟`,
        signals.lastHeardAt + recentChatMin * MIN_MS,
      );
    }
  }

  const minGapMin = Math.max(0, finiteOpt(signals?.minOutboundGapMin, profile.minOutboundGapMin));
  if (minGapMin > 0 && Number.isSafeInteger(signals?.lastOutboundAt)) {
    const gapMs = nowMs - signals.lastOutboundAt;
    if (gapMs >= 0 && gapMs < minGapMin * MIN_MS) {
      addBlock(
        RESTRAINT_REASON_CODES.MIN_OUTBOUND_GAP,
        `距上次主动外发不足 ${minGapMin} 分钟`,
        signals.lastOutboundAt + minGapMin * MIN_MS,
      );
    }
  }

  if (!freeRhythm && Number.isSafeInteger(signals?.privateLifeNextSendAt) && nowMs < signals.privateLifeNextSendAt) {
    addBlock(
      RESTRAINT_REASON_CODES.PRIVATE_LIFE_COOLDOWN,
      '处于 private-life 冷却窗口内',
      signals.privateLifeNextSendAt,
    );
  }

  // S-06 long-silence outreach cap (private channels)
  if (
    !freeRhythm && profile.silenceCap1 != null &&
    Number.isSafeInteger(signals?.lastInteractiveHumanTurnAt) &&
    signals.lastInteractiveHumanTurnAt > 0 &&
    nowMs >= signals.lastInteractiveHumanTurnAt
  ) {
    const silenceHours = (nowMs - signals.lastInteractiveHumanTurnAt) / HOUR_MS;
    const sentSince = Number.isInteger(signals?.sharesSinceLastHuman) && signals.sharesSinceLastHuman >= 0
      ? signals.sharesSinceLastHuman
      : 0;
    const rawCap2 = finiteOpt(signals?.silenceCap2Hours, profile.silenceCap2Hours ?? 72);
    const cap2Hours = rawCap2 > 0 ? rawCap2 : (profile.silenceCap2Hours ?? 72);
    const hasOpen = signals?.hasImportantOpenThread === true || signals?.morphState?.hasImportantOpenThread === true;
    const maxInSilence = silenceHours >= cap2Hours && hasOpen
      ? (profile.silenceCap2 ?? 2)
      : profile.silenceCap1;
    if (sentSince >= maxInSilence) {
      addBlock(
        RESTRAINT_REASON_CODES.SILENCE_OUTREACH_CAP,
        `连续静默 ${silenceHours.toFixed(1)}h 内已外发 ${sentSince}/${maxInSilence} 次，转入静默守望`,
      );
    }
  }

  // Group anti-chatterbox hard caps
  if (profile.audience === 'public_group') {
    const consec = Number.isInteger(signals?.consecutiveBotTurns) ? signals.consecutiveBotTurns : 0;
    if (profile.maxConsecutiveBotTurns != null && consec >= profile.maxConsecutiveBotTurns) {
      addBlock(
        RESTRAINT_REASON_CODES.CONSECUTIVE_BOT_TURNS,
        `群内已连续发言 ${consec} 轮，克制避免刷屏捧哏`,
      );
    }
    const burst1h = Number.isInteger(signals?.recentGroupMessagesByAgent1h)
      ? signals.recentGroupMessagesByAgent1h
      : 0;
    if (profile.groupBurstLimitPerHour != null && burst1h >= profile.groupBurstLimitPerHour) {
      addBlock(
        RESTRAINT_REASON_CODES.GROUP_BURST_CAP,
        `近 1 小时群内已发言 ${burst1h}/${profile.groupBurstLimitPerHour} 次`,
      );
    }
  }

  // Soft disturbance cost (0 .. 0.35)
  let softCost = 0;
  const h = cstHourFloat(nowMs);
  const quietStart = isValidQuietRange(quietRange) ? Number(quietRange[0]) : 2;
  const quietEnd = isValidQuietRange(quietRange) ? Number(quietRange[1]) : 8.5;
  if (!inQuietHours(nowMs, quietRange) && quietStart !== quietEnd) {
    const hoursUntilQuiet = (quietStart - h + 24) % 24;
    if (hoursUntilQuiet > 0 && hoursUntilQuiet <= 1.5) {
      softCost += 0.08;
      softFactors.lateEveningCaution = 0.08;
    }
  }

  if (minGapMin > 0 && Number.isSafeInteger(signals?.lastOutboundAt)) {
    const gapMin = (nowMs - signals.lastOutboundAt) / MIN_MS;
    if (gapMin >= minGapMin && gapMin < minGapMin * 2) {
      const decay = round4(0.10 * (1 - (gapMin - minGapMin) / minGapMin));
      softCost += decay;
      softFactors.recentOutboundDecay = decay;
    }
  }

  if (profile.audience === 'public_group') {
    const burst1h = Number.isInteger(signals?.recentGroupMessagesByAgent1h)
      ? signals.recentGroupMessagesByAgent1h
      : 0;
    if (burst1h > 0) {
      const sat = round4(Math.min(0.18, burst1h * 0.09));
      softCost += sat;
      softFactors.groupSaturation = sat;
    }
    const groupQuietMin = finiteOpt(signals?.groupQuietMinutes, 0);
    if (groupQuietMin > 180) {
      softCost += 0.06;
      softFactors.coldGroupCaution = 0.06;
    }
  }

  const selfHesitation = clamp(candidate?.selfHesitation, 0, 0.25, 0);
  if (selfHesitation > 0) {
    softCost += selfHesitation;
    softFactors.selfHesitation = round4(selfHesitation);
  }

  const eligibleTimes = hardBlocks.map((b) => b.nextEligibleAt).filter(Number.isSafeInteger);
  return {
    hardBlocks,
    softCost: round4(clamp(softCost, 0, 0.35, 0)),
    softFactors,
    nextEligibleAt: eligibleTimes.length > 0 ? Math.max(...eligibleTimes) : null,
  };
}

function buildHumanReason(decision, reasonCode, profile, disturbance) {
  if (decision === 'send') {
    return `综合表达欲越过 ${profile.label} 阈值且边界与冷却均通过，决定开口。`;
  }
  if (decision === 'block_aegis') {
    const map = {
      [RESTRAINT_REASON_CODES.AEGIS_NON_SHAREABLE_TO_PUBLIC]: 'AEGIS 隐私围栏硬拦截：非 shareable 内容禁止进入群聊/公共通道。',
      [RESTRAINT_REASON_CODES.AEGIS_PRIVATE_CLASS_TO_PUBLIC]: 'AEGIS 隐私围栏硬拦截：甲/乙/丙类私密来源禁止进入群聊/公共通道。',
      [RESTRAINT_REASON_CODES.AEGIS_SECRET_OR_INTERNAL_LEAK]: 'AEGIS 安全拦截：正文命中凭据或内部敏感路径特征。',
      [RESTRAINT_REASON_CODES.AEGIS_GROUP_TARGET_ON_PRIVATE_CHANNEL]: 'AEGIS 目标锁拦截：私聊通道拒绝非个人直连目标 ID。',
    };
    return map[reasonCode] || 'AEGIS 安全边界硬拦截，已转入内部隔离记录。';
  }
  if (disturbance.hardBlocks.length > 0) {
    return `想了想算了（${disturbance.hardBlocks[0].detail}），已静默存入草稿箱。`;
  }
  if (reasonCode === RESTRAINT_REASON_CODES.SELF_RESTRAINT) {
    return '想了想算了：主动选择按住念头不打扰，先收进草稿箱留待发酵。';
  }
  if (reasonCode === RESTRAINT_REASON_CODES.LOW_NOVELTY) {
    return '想了想算了：这条念头新意偏低、不够值得专门敲一句，已静默入箱。';
  }
  return `想了想算了：当前综合表达欲未越过 ${profile.label} 开口阈值，已静默存入草稿箱。`;
}

function suggestCabinetShelf(decision, urge, candidate) {
  if (decision === 'send') return null;
  if (urge.weights.novelty < 0.65 && urge.weights.resonance < 0.65) return null;
  const tags = Array.isArray(candidate?.topicTags) ? candidate.topicTags.join(' ') : '';
  const text = `${candidate?.draftText || ''} ${tags}`;
  if (/画|图|配色|光影|声音|审美|灵感|视觉/u.test(text)) return 'spark';
  if (/哲学|人格|边界|同一性|为什么|问题/u.test(text)) return 'unsolved';
  if (/歪理|冷笑话|反差|顿悟|机制|克制/u.test(text)) return 'quirk';
  return 'glimpse';
}

export function evaluateExpressionGate(candidate = {}, signals = {}, options = {}) {
  if (
    hasForbiddenScoreField(candidate) ||
    hasForbiddenScoreField(signals) ||
    hasForbiddenScoreField(options)
  ) {
    throw new Error('forbidden_score_field');
  }

  const nowMs = Number.isSafeInteger(options?.now) ? options.now : Date.now();
  const channel = normalizeChannel(candidate?.channel);
  const profile = CHANNEL_PROFILES[channel];
  const audience = normalizeChannelAudience(channel, candidate?.audience);

  const aegis = evaluateAegisGate(candidate, signals);
  const morphModulation = computeMorphModulation(signals?.morphState ?? null, {
    audience,
    tone: candidate?.tone || 'natural',
  });
  const urge = computeExpressionUrge(candidate, morphModulation);
  const disturbance = computeDisturbanceCost(profile, signals, candidate, nowMs);

  const thresholdOffset = clamp(finiteOpt(options?.thresholdOffset, 0), -0.35, 0.35, 0);
  const effectiveThreshold = round4(clamp(profile.baseThreshold + disturbance.softCost + thresholdOffset, 0.15, 0.98, profile.baseThreshold));
  const margin = round4(urge.effectiveUrge - effectiveThreshold);

  let decision = 'send';
  let allowSend = true;
  let reasonCode = RESTRAINT_REASON_CODES.THRESHOLD_PASSED;

  if (!aegis.ok) {
    decision = 'block_aegis';
    allowSend = false;
    reasonCode = aegis.reasonCode;
  } else if (disturbance.hardBlocks.length > 0) {
    decision = 'stash_draft';
    allowSend = false;
    reasonCode = disturbance.hardBlocks[0].reasonCode;
  } else if (candidate?.selfRestraint === true) {
    decision = 'stash_draft';
    allowSend = false;
    reasonCode = RESTRAINT_REASON_CODES.SELF_RESTRAINT;
  } else if (margin < 0) {
    decision = 'stash_draft';
    allowSend = false;
    reasonCode = urge.weights.novelty < 0.35
      ? RESTRAINT_REASON_CODES.LOW_NOVELTY
      : RESTRAINT_REASON_CODES.BELOW_THRESHOLD;
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    decision,
    allowSend,
    channel,
    channelLabel: profile.label,
    audience,
    reasonCode,
    humanReason: buildHumanReason(decision, reasonCode, profile, disturbance),
    effectiveUrge: urge.effectiveUrge,
    effectiveThreshold,
    margin,
    nextEligibleAt: disturbance.nextEligibleAt,
    suggestedShelf: suggestCabinetShelf(decision, urge, candidate),
    aegis,
    breakdown: {
      baseUrge: urge.baseUrge,
      morphDelta: urge.morphDelta,
      morphApplied: morphModulation.applied,
      hasHotNegativeThread: morphModulation.hasHotNegativeThread,
      weights: urge.weights,
      baseThreshold: profile.baseThreshold,
      softDisturbanceCost: disturbance.softCost,
      softFactors: disturbance.softFactors,
      thresholdOffset: round4(thresholdOffset),
      hardBlocks: disturbance.hardBlocks,
    },
    evaluatedAt: nowMs,
  };
}
