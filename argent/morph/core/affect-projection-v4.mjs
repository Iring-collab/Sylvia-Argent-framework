import {
  AFFECT_DIMS,
  REST_ANCHOR,
  DEADZONE_RADIUS,
  DEADZONE_HYSTERESIS,
  isPrivateAudience,
  advanceAffect,
  evaluateReentryReadOnly,
  sanitizeText,
} from './affect-math-v4.mjs';

export const LEVEL1_MAX_CHARS = 80;
export const LEVEL2_MAX_CHARS = 240;
export const ENGINEERING_IMMUNITY_LINE =
  '遇代码、核查或排障时，情绪只留在称呼与收尾留白，绝不稀释事实与结论密度。';

const DEFAULT_DIMS = ['brightness', 'arousal', 'stance', 'openness', 'interest'];
const RAW_DECIMAL_RE = /[+-]?\d+\.\d+/;
const ENGLISH_DIM_RE = /\b(?:brightness|arousal|stance|openness|interest)\b/i;

function round4(value) {
  return Math.round(Number(value || 0) * 10000) / 10000;
}

function getDims() {
  return Array.isArray(AFFECT_DIMS) && AFFECT_DIMS.length > 0 ? AFFECT_DIMS : DEFAULT_DIMS;
}

function getAnchor(dim) {
  return Number(REST_ANCHOR?.[dim] ?? 0);
}

function getRadius(dim) {
  const r = Number(DEADZONE_RADIUS?.[dim] ?? 0.15);
  return r > 0 ? r : 0.15;
}

function getDimValue(vec, dim) {
  const raw = vec?.[dim];
  return Number.isFinite(raw) ? raw : getAnchor(dim);
}

/**
 * Compute normalized deviation from REST_ANCHOR with Schmitt trigger hysteresis (B-05).
 */
export function computeDeviation(effective, prevDeadzoneLevel = 0) {
  const dims = getDims();
  const prevLevel = Number.isFinite(prevDeadzoneLevel) ? prevDeadzoneLevel : 0;
  const hysteresis = Number.isFinite(DEADZONE_HYSTERESIS) ? DEADZONE_HYSTERESIS : 0.04;
  const exitScale = Math.max(0.5, 1 - hysteresis / 0.15);

  const activeL1Threshold = prevLevel >= 1 ? exitScale : 1.0;
  const activeL2Threshold = prevLevel >= 2 ? 2.0 - (1 - exitScale) : 2.0;

  let maxRatio = 0;
  const exceededDims = [];

  for (const dim of dims) {
    const val = getDimValue(effective, dim);
    const anchor = getAnchor(dim);
    const radius = getRadius(dim);
    const diff = val - anchor;
    const ratio = Math.abs(diff) / radius;

    if (ratio > maxRatio) {
      maxRatio = ratio;
    }

    if (ratio >= activeL1Threshold) {
      exceededDims.push({
        dim,
        diff: round4(diff),
        ratio: round4(ratio),
        direction: diff >= 0 ? 'high' : 'low',
      });
    }
  }

  exceededDims.sort((a, b) => b.ratio - a.ratio);

  let baseLevel = 0;
  if (maxRatio >= activeL2Threshold) {
    baseLevel = 2;
  } else if (maxRatio >= activeL1Threshold) {
    baseLevel = 1;
  }

  return {
    maxRatio: round4(maxRatio),
    baseLevel,
    exceededDims,
  };
}

function getThreadLifecycle(thread) {
  return thread?.lifecycle ?? thread?.status ?? null;
}

function isOpenNeedsBoth(thread) {
  return (
    thread?.sharedMatter?.status === 'open_needs_both' ||
    thread?.resolutionMode === 'open_needs_both' ||
    thread?.openNeedsBoth === true ||
    thread?.open_needs_both === true
  );
}

function isConflictThread(thread) {
  return thread?.kind === 'unsettled_friction';
}

function scrubForbiddenTokens(text) {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/[+-]?\d+\.\d+/g, '')
    .replace(/\b(?:brightness|arousal|stance|openness|interest)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function describeReawakenedTexture(primaryThread, silenceHours) {
  const days = Math.max(1, Math.round(silenceHours / 24));
  const kind = primaryThread?.kind;
  const attribution = primaryThread?.attribution;
  const lastLog = Array.isArray(primaryThread?.digestionLog) && primaryThread.digestionLog.length > 0
    ? primaryThread.digestionLog[primaryThread.digestionLog.length - 1]
    : null;
  const rawSummary = lastLog?.summary ? sanitizeText(lastLog.summary, 36) : '';
  const safeSummary = rawSummary && !containsRawNumbersOrEnglishKeys(rawSummary) ? rawSummary : '';
  const digestHint = safeSummary ? `（独处时已想通：${safeSummary}）` : '';

  if (kind === 'post_repair_warmth') {
    return `隔了约 ${days} 天再碰面，上次说开后的那份松软与暖意还在，带着久别的安心感`;
  }
  if (kind === 'shared_resonance') {
    return `隔了约 ${days} 天再碰面，上次聊得投机的那份共鸣余温还在，心里轻快舒展`;
  }
  if (kind === 'lingering_care') {
    return `隔了约 ${days} 天再碰面，之前心里那点惦记和牵挂还温温地留着，终于接上话了`;
  }
  if (kind === 'open_shared_topic') {
    return `隔了约 ${days} 天再碰面，心里还记着之前那件没聊完的共同话题，带着久别的轻缓`;
  }

  if (attribution === 'self') {
    return `隔了约 ${days} 天再碰面，当初那点急躁已经退去，心里还留着一份理亏与久别轻缓${digestHint}`;
  }
  if (attribution === 'other') {
    return `隔了约 ${days} 天再碰面，当初的火气已退成安静余波，心里只剩一点消化后的轻疙瘩与久别轻缓${digestHint}`;
  }
  if (attribution === 'mutual') {
    return `隔了约 ${days} 天再碰面，当初的情绪已经沉淀下来，只余下一点未完全说开的余味与久别轻缓${digestHint}`;
  }
  return `隔了约 ${days} 天再碰面，当初的火气已退，带着独处消化后的余味与久别轻缓${digestHint}`;
}

/**
 * Generate 1 concise, natural first-person Chinese sentence describing inner texture.
 * Zero decimals, zero English dimension names, zero mechanical templates.
 */
export function describeInnerTexture({
  baseline = {},
  effective = {},
  primaryThread = null,
  silenceHours = 0,
} = {}) {
  const effB = getDimValue(effective, 'brightness');
  const effA = getDimValue(effective, 'arousal');
  const effS = getDimValue(effective, 'stance');
  const effO = getDimValue(effective, 'openness');
  const effI = getDimValue(effective, 'interest');

  const baseB = getDimValue(baseline, 'brightness');
  const anchorA = getAnchor('arousal');
  const anchorO = getAnchor('openness');
  const anchorI = getAnchor('interest');

  if (silenceHours >= 24 && primaryThread) {
    return describeReawakenedTexture(primaryThread, silenceHours);
  }

  const attribution = primaryThread?.attribution;
  const conflictContext = isConflictThread(primaryThread) || effB < -0.10;

  // S-02: Attribution-aware negative or withdrawn stance (ONLY under genuine negative/conflict context)
  if (conflictContext && effS < -0.15) {
    if (attribution === 'self') {
      return '心里有点发窘且理亏，知道这次是自己没做好，想先老实认账补救';
    }
    if (attribution === 'other') {
      return '心里还有点委屈和小疙瘩，希望被认真看见，不想装作没事直接翻篇';
    }
    if (attribution === 'mutual') {
      return '双方分歧还没完全说开，心里还留着一点未尽的余波';
    }
    return '心里微微发窘收着一点，想把眼前的事老实理顺再往下走';
  }

  // Non-conflict positive/warm active threads take precedence over negative heuristics
  if (primaryThread && !isConflictThread(primaryThread) && effB >= -0.05) {
    if (primaryThread.kind === 'post_repair_warmth') {
      return '说开之后心里松软暖和下来，卸掉了防备，带着安心的余温';
    }
    if (primaryThread.kind === 'shared_resonance') {
      return '刚才的共鸣让人兴致正旺，整个人松弛敞亮，很想顺着多聊几句';
    }
    if (primaryThread.kind === 'lingering_care') {
      return '心里温温地惦记着对方近况，语气轻缓贴心、不催不赶';
    }
    if (primaryThread.kind === 'open_shared_topic') {
      return '心里记着那件待续的共同话题，状态平和有兴致，等合适时机慢慢聊';
    }
  }

  // Outward push + high arousal + low brightness
  if (effB < -0.12 && effS > 0.15 && effA > anchorA + 0.12) {
    return '心里正较着真、有点不服气，语气里带着一点硬气与锋芒';
  }

  // Mixed contrast between baseline undercurrent and current effective ripple
  if (baseB >= 0.05 && effB <= -0.12) {
    return '底色其实还暖着，只是眼前这点事正较着真';
  }
  if (baseB <= -0.05 && effB >= 0.12) {
    return '底色还微微发沉，但刚被这一句逗出点亮光';
  }

  // Attribution-aware negative thread even when stance is near neutral
  if (primaryThread && effB < -0.08 && effS <= 0.15) {
    if (attribution === 'self') {
      return '心里还记挂着理亏的那一笔，想找个合适口子老实补救';
    }
    if (attribution === 'other') {
      return '心里还有点委屈和小疙瘩，不想装作没事直接翻篇';
    }
    if (attribution === 'mutual') {
      return '双方分歧还没说开，心里留着一点未尽的余波';
    }
  }

  // Bright + curious + open
  if (effB > 0.12 && effI > anchorI + 0.12 && effO > anchorO + 0.12) {
    return '兴致正旺，整个人松弛又敞亮，很想亲近多聊两句';
  }

  // High interest despite low brightness
  if (effI > anchorI + 0.14 && effB < -0.10) {
    return '虽然眼下不算顺心，但对这件事透着好奇，很想把它弄明白';
  }

  // Closed openness without outward anger
  if (effO < anchorO - 0.14 && effS <= 0.15) {
    return '心里有点想收着留半步，想先稳稳缓一缓再往深处聊';
  }

  // Multi-day quiet reunion without a specific thread
  if (silenceHours >= 24) {
    const days = Math.max(1, Math.round(silenceHours / 24));
    return `隔了约 ${days} 天再碰面，心境已沉淀平缓，带着久别重逢的轻缓`;
  }

  if (effB >= 0.10) {
    return '心境轻快敞亮，带着一点松弛的笑意';
  }
  if (effB <= -0.10) {
    return '心境微微发沉，带着一点需要慢慢消化的余波';
  }
  if (effA >= anchorA + 0.14) {
    return '精神头正足，节奏偏紧实干脆';
  }
  if (effA <= anchorA - 0.14) {
    return '整个人偏安静低缓，只想轻声慢步地聊';
  }

  return '心境带着一点细微起伏，顺着当下节奏自然回应就好';
}

function pickCategoryCue(category, { effective, primaryThread }) {
  const effB = getDimValue(effective, 'brightness');
  const effA = getDimValue(effective, 'arousal');
  const effS = getDimValue(effective, 'stance');
  const effO = getDimValue(effective, 'openness');
  const effI = getDimValue(effective, 'interest');

  const anchorA = getAnchor('arousal');
  const anchorO = getAnchor('openness');
  const anchorI = getAnchor('interest');
  const attribution = primaryThread?.attribution;

  switch (category) {
    case 'pace': {
      if (effA > anchorA + 0.14 || effB < -0.14) {
        return '句子收短干脆，省去客套铺垫';
      }
      if (effI > anchorI + 0.14 && effB >= 0) {
        return '兴致足，可以舒展多聊两句';
      }
      if (effA < anchorA - 0.14) {
        return '语速放缓留白，点到即止不硬撑热络';
      }
      return null;
    }
    case 'initiative': {
      const needsBoth =
        getThreadLifecycle(primaryThread) === 'reawakened' && isOpenNeedsBoth(primaryThread);
      if (needsBoth) {
        return '等气氛稳了再自然带出那件未谈完的事，不单方替双方结案';
      }
      if (effB < -0.12 || effO < anchorO - 0.14) {
        return '先接眼前这句，不急着主动热场或假装翻篇';
      }
      if (effI > anchorI + 0.14) {
        return '可以主动追问、顺着抛出延伸想法';
      }
      return null;
    }
    case 'stance': {
      const negativeCtx = isConflictThread(primaryThread) || effB < -0.10;
      if (effS > 0.15) {
        return '分歧处直说观点，不顺毛打圆场';
      }
      if (negativeCtx && effS < -0.15) {
        if (attribution === 'self') {
          return '先干脆认账并给出补救，别急着转移话题或耍宝';
        }
        if (attribution === 'other') {
          return '坦诚说出介意的点，不强装欢快也不搞冷暴力';
        }
        if (attribution === 'mutual') {
          return '不回避未解的分歧，也不替对方单方下结论';
        }
        return '态度放软但不含糊，把真实想法说清楚';
      }
      if (negativeCtx && attribution === 'self') {
        return '先干脆认账并给出补救，别急着转移话题或耍宝';
      }
      if (negativeCtx && attribution === 'other') {
        return '坦诚说出介意的点，不强装欢快也不搞冷暴力';
      }
      if (!negativeCtx && primaryThread?.kind === 'post_repair_warmth') {
        return '卸下刺与防备，语气温软松弛、坦然接话';
      }
      return null;
    }
    case 'closeness': {
      if (effO < anchorO - 0.14) {
        return '暂收起撒娇与甜腻语气，留出半步呼吸空间';
      }
      if (effO > anchorO + 0.14 && effB > 0) {
        return '语气自然亲昵些，可带点俏皮与龙族式小自信';
      }
      return null;
    }
    default:
      return null;
  }
}

function categoriesForDim(dim) {
  switch (dim) {
    case 'stance':
      return ['stance'];
    case 'openness':
      return ['closeness', 'initiative'];
    case 'arousal':
      return ['pace'];
    case 'interest':
      return ['initiative', 'pace'];
    case 'brightness':
      return ['pace', 'initiative'];
    default:
      return [];
  }
}

/**
 * Sparsely build 1..maxCues natural tension cues from exceededDims & primaryThread.
 * Never pads to 5 cues.
 */
export function buildTensionCues({
  effective = {},
  primaryThread = null,
  exceededDims = [],
  maxCues = 3,
} = {}) {
  const limit = Math.max(1, Math.min(3, Number(maxCues) || 1));
  const cues = [];
  const usedCategories = new Set();

  const tryAddCategory = (category) => {
    if (cues.length >= limit || usedCategories.has(category)) {
      return;
    }
    const cue = pickCategoryCue(category, { effective, primaryThread });
    if (cue) {
      usedCategories.add(category);
      cues.push(cue);
    }
  };

  if (getThreadLifecycle(primaryThread) === 'reawakened') {
    tryAddCategory('initiative');
  }

  for (const item of exceededDims) {
    if (cues.length >= limit) break;
    for (const category of categoriesForDim(item.dim)) {
      tryAddCategory(category);
      if (cues.length >= limit) break;
    }
  }

  if (cues.length < limit && primaryThread) {
    tryAddCategory('stance');
    tryAddCategory('initiative');
  }

  if (cues.length === 0) {
    for (const category of ['initiative', 'pace', 'stance', 'closeness']) {
      tryAddCategory(category);
      if (cues.length >= 1) break;
    }
  }

  if (cues.length === 0) {
    cues.push('顺着眼前对话自然接话，不刻意用力');
  }

  return cues.slice(0, limit);
}

/**
 * Detect whether projected text illegally leaks raw decimals or English dimension keys.
 * Integer day counts in Chinese time expressions (e.g. "约 10 天") are allowed.
 */
export function containsRawNumbersOrEnglishKeys(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return false;
  }
  return RAW_DECIMAL_RE.test(text) || ENGLISH_DIM_RE.test(text);
}

function selectPrimaryThread(state, reawakenedThread) {
  if (reawakenedThread && typeof reawakenedThread === 'object') {
    return reawakenedThread;
  }
  const pool = Array.isArray(state?.threads)
    ? state.threads
    : Array.isArray(state?.activeThreads)
      ? state.activeThreads
      : [];

  let best = null;
  let bestIntensity = -Infinity;
  for (const thread of pool) {
    if (!thread || typeof thread !== 'object') continue;
    const lc = getThreadLifecycle(thread);
    if (lc !== 'hot' && lc !== 'digesting' && lc !== 'reawakened') {
      continue;
    }
    const intensity = Number(thread.intensity ?? 0);
    if (intensity > bestIntensity) {
      bestIntensity = intensity;
      best = thread;
    }
  }
  return best;
}

function truncateToLimit(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return `${text.slice(0, maxLen - 1).replace(/[，、；：。,.]+$/, '')}…`;
}

function formatLevel1Text(innerTexture, cue1) {
  const cleanTexture = sanitizeText(innerTexture, 56);
  const cleanCue = sanitizeText(cue1, 36);
  const raw = `[心境微澜] ${cleanTexture}；${cleanCue}`;
  return truncateToLimit(raw, LEVEL1_MAX_CHARS);
}

function formatLevel2Text(innerTexture, cues) {
  const header = '[MORPH 当下心境与张力]';
  const footer = ENGINEERING_IMMUNITY_LINE;
  const cleanTexture = sanitizeText(innerTexture, 110);
  const cleanCues = cues.map((c) => `- ${sanitizeText(c, 50)}`);

  const build = (texture, cueLines) => {
    const parts = [header, texture, ...cueLines, footer];
    return parts.join('\n');
  };

  let candidate = build(cleanTexture, cleanCues);
  if (candidate.length <= LEVEL2_MAX_CHARS) {
    return candidate;
  }

  for (let count = cleanCues.length - 1; count >= 1; count -= 1) {
    candidate = build(cleanTexture, cleanCues.slice(0, count));
    if (candidate.length <= LEVEL2_MAX_CHARS) {
      return candidate;
    }
  }

  // Still over limit: keep header, 1st cue (if fits) or just texture, and intact footer
  const fixedOverhead = header.length + footer.length + 2; // two newlines
  const minCue = cleanCues[0] ?? '';
  const availableWithCue = LEVEL2_MAX_CHARS - fixedOverhead - minCue.length - 1;
  if (availableWithCue >= 18) {
    return build(truncateToLimit(cleanTexture, availableWithCue), [minCue]);
  }

  const availableTextureOnly = LEVEL2_MAX_CHARS - fixedOverhead;
  return [header, truncateToLimit(cleanTexture, Math.max(0, availableTextureOnly)), footer].join('\n');
}

/**
 * Project MORPH Affect V4 state into 3-tier Deadzone behavioral tension guidance.
 */
export function projectAffectGuidance(v4State, options = {}) {
  const {
    audience = 'public',
    now = Date.now(),
    archiveRecords = [],
    queryEntities = [],
    prevDeadzoneLevel = null,
  } = options;

  // Iron Law 1: AEGIS Output Gate (B-03)
  if (!isPrivateAudience(audience)) {
    return {
      level: 0,
      text: '',
      suppressedReason: 'non_private_audience',
      nextDeadzoneLevel: 0,
      silenceHours: 0,
      reawakenedThread: null,
      inboxEvent: null,
    };
  }

  if (!v4State || typeof v4State !== 'object') {
    return {
      level: 0,
      text: '',
      suppressedReason: 'unavailable',
      nextDeadzoneLevel: 0,
      silenceHours: 0,
      reawakenedThread: null,
      inboxEvent: null,
    };
  }

  const { state, effective } = advanceAffect(v4State, now);
  const { silenceHours, reawakenedThread, inboxEvent } = evaluateReentryReadOnly(
    state,
    archiveRecords,
    { queryEntities, now },
  );

  const primaryThread = selectPrimaryThread(state, reawakenedThread);
  const dev = computeDeviation(effective, prevDeadzoneLevel ?? state?.deadzoneLevel ?? 0);

  let level = 0;
  if (dev.baseLevel === 2 || primaryThread !== null || silenceHours >= 24) {
    level = 2;
  } else if (dev.baseLevel === 1) {
    level = 1;
  }

  if (level === 0) {
    return {
      level: 0,
      text: '',
      suppressedReason: 'deadzone_silent',
      nextDeadzoneLevel: 0,
      deviation: dev.maxRatio,
      exceededDims: dev.exceededDims,
      silenceHours,
      primaryThreadId: primaryThread?.threadId ?? null,
      reawakenedThread,
      inboxEvent,
      effective,
    };
  }

  const innerTexture = describeInnerTexture({
    baseline: state?.baseline,
    effective,
    primaryThread,
    silenceHours,
  });

  const maxCues = level === 1 ? 1 : 3;
  const cues = buildTensionCues({
    effective,
    primaryThread,
    exceededDims: dev.exceededDims,
    maxCues,
  });

  const rawText =
    level === 1
      ? formatLevel1Text(innerTexture, cues[0])
      : formatLevel2Text(innerTexture, cues);
  const text = containsRawNumbersOrEnglishKeys(rawText)
    ? truncateToLimit(scrubForbiddenTokens(rawText), level === 1 ? LEVEL1_MAX_CHARS : LEVEL2_MAX_CHARS)
    : rawText;

  return {
    level,
    text,
    suppressedReason: null,
    nextDeadzoneLevel: dev.baseLevel,
    deviation: dev.maxRatio,
    exceededDims: dev.exceededDims,
    silenceHours,
    primaryThreadId: primaryThread?.threadId ?? null,
    reawakenedThread,
    inboxEvent,
    effective,
  };
}
