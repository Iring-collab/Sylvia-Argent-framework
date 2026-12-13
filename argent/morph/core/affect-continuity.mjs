/**
 * MORPH Affect V3 — Cross-End Hot Emotional Continuity + Sourced Relational Texture + Tech-Query Gate
 * + Semantic Hot-Thread Guardrails (Batch 3, v0.4.0).
 *
 * Target location: repo/argent/morph/core/affect-continuity-v3.mjs
 * Design principles (P1-85):
 *  - Zero third-party dependencies, zero IO, zero LLM calls.
 *  - ZERO emotion-keyword regex guessing: semantic judgment belongs to the LLM (piggybacking on the
 *    existing Digest model call or live conversation tool); this module enforces deterministic hard guardrails.
 *  - Backward-compatible extension over `morph-affect-state/v1` (`affect-store.mjs` preserves top-level `hotThreads`).
 *  - NO relationship / favorability / intimacy / trust numeric scores.
 *  - Strict 3-way separation: `myFeeling`, `myInterpretation`, and `sharedMatter`.
 *    Unilateral reflection / automated digest / time decay can NEVER transition `open_needs_both` -> `settled`,
 *    nor overwrite `sharedMatter.summary` when `unilateralBlocked === true`.
 *  - Balanced positive continuity (`post_repair_warmth`, `shared_resonance`) alongside `lingering_care`,
 *    `unsettled_friction`, and `open_shared_topic`.
 *  - Strict AEGIS V1.1 fail-closed audience gating (`private_owner_only` stripped on non-private audiences).
 *  - Read-only reference: NEVER mutates `Persona_v1.0.md` or M3 frozen 45D.
 */

export const AFFECT_CONTINUITY_V3_VERSION = '0.4.0';
export const MAX_HOT_THREADS = 5;
export const MAX_BATCH_HOT_THREADS = 2;
export const DEFAULT_HOT_THREAD_TTL_MS = 72 * 3600_000; // 72h hot window
export const OPEN_MATTER_GRACE_TTL_MS = 24 * 3600_000;  // +24h minimal pointer retention for unresolved shared matters

export const HOT_THREAD_KINDS = Object.freeze(new Set([
  'post_repair_warmth', // 修复/说开后的暖意与更敢直说的松弛（正向连续）
  'shared_resonance',   // 共同心愿、审美共鸣、开心与骄傲（正向连续）
  'lingering_care',     // 对他现实处境的牵挂（如搬家劳累、身体疲惫）
  'unsettled_friction', // 尚未完全消解的委屈或别扭
  'open_shared_topic',  // 感受已平复但事项尚待双方共同拍板
]));

export const SHARED_MATTER_STATES = Object.freeze(new Set([
  'n/a',
  'settled',
  'open_needs_both',
]));

const PRIVATE_AUDIENCES = new Set(['private', 'self', 'owner']);
const ENVELOPE_TAG_RE = /<\s*\/?\s*runtime_tail\s*>/gi;
const SECRET_PATTERN = /(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|brz_[A-Za-z0-9_-]{8,}|xox[bp]-[0-9A-Za-z-]{10,}|AIza[A-Za-z0-9_-]{30,}|Bearer\s+[A-Za-z0-9._-]{20,}|(?:token|api[_-]?key|password|secret)=[^\s&'"#]+|-----BEGIN [A-Z ]+PRIVATE KEY-----)/gi;
const FORBIDDEN_SCORE_KEYS = Object.freeze([
  'score',
  'favorability',
  'affinity',
  'trustScore',
  'intimacyScore',
  'likability',
  'weight',
]);

export function sanitizeContinuityText(raw, maxLen = 100) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(SECRET_PATTERN, '[REDACTED]')
    .replace(ENVELOPE_TAG_RE, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function hasForbiddenScoreField(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return FORBIDDEN_SCORE_KEYS.some((k) => obj[k] !== undefined && obj[k] !== null);
}

/**
 * Normalize a semantic threadId into a compact, stable slug (preferring ASCII slug,
 * falling back to sanitized identifier so multi-turn updates refresh in place).
 */
export function normalizeThreadId(raw, kind = 'shared_resonance', originEnd = 'sv-web') {
  const cleaned = sanitizeContinuityText(String(raw || ''), 64)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  if (cleaned && cleaned.length >= 3) {
    return cleaned.startsWith('ht-') ? cleaned.slice(0, 64) : `ht-${cleaned}`.slice(0, 64);
  }
  const kindPrefix = {
    lingering_care: 'care',
    post_repair_warmth: 'warmth',
    shared_resonance: 'resonance',
    unsettled_friction: 'friction',
    open_shared_topic: 'open',
  }[kind] || 'thread';
  const endSlug = String(originEnd || 'sv-web').toLowerCase().replace(/[^a-z0-9-]+/g, '') || 'sv-web';
  return `ht-${kindPrefix}-${endSlug}`;
}

/**
 * Upsert one cross-end hot emotional continuity thread into `state.hotThreads`.
 *
 * Iron Rule (3-Way Separation):
 * If an existing thread has `sharedMatter.status === 'open_needs_both'`, transitioning it to `'settled'`
 * requires BOTH `entry.actor === 'bilateral_confirmed'` AND a non-empty `entry.settlementRef`.
 * When `unilateralBlocked === true`, both `sharedMatter.status` AND `sharedMatter.summary` are preserved
 * from `prev`, preventing unilateral reflection or automated digests from rewriting open joint matters.
 */
export function upsertHotThread(state, entry, now = Date.now()) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    return { state, accepted: false, reason: 'invalid_state' };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { state, accepted: false, reason: 'invalid_entry' };
  }
  if (hasForbiddenScoreField(entry)) {
    return { state, accepted: false, reason: 'numeric_score_forbidden' };
  }

  const threadId = sanitizeContinuityText(entry.threadId, 64);
  const sourceRef = sanitizeContinuityText(entry.sourceRef, 160);
  const kind = String(entry.kind || '').trim();
  const myFeeling = sanitizeContinuityText(entry.myFeeling, 100);

  if (!threadId || !sourceRef || !HOT_THREAD_KINDS.has(kind) || !myFeeling) {
    return { state, accepted: false, reason: 'missing_or_invalid_fields' };
  }

  const prevList = Array.isArray(state.hotThreads) ? state.hotThreads : [];
  const prev = prevList.find((t) => t && t.threadId === threadId) || null;

  const rawRequestedStatus = entry.sharedMatter && typeof entry.sharedMatter === 'object'
    ? String(entry.sharedMatter.status || '').trim()
    : '';
  const requestedStatus = SHARED_MATTER_STATES.has(rawRequestedStatus)
    ? rawRequestedStatus
    : (prev?.sharedMatter?.status || 'n/a');

  const settlementRef = sanitizeContinuityText(entry.settlementRef || entry.sharedMatter?.settlementRef || '', 160);
  let nextStatus = requestedStatus;
  let unilateralBlocked = false;

  if (
    prev?.sharedMatter?.status === 'open_needs_both' &&
    requestedStatus === 'settled' &&
    (entry.actor !== 'bilateral_confirmed' || !settlementRef)
  ) {
    nextStatus = 'open_needs_both';
    unilateralBlocked = true;
  }

  // Automated digest may never unilaterally create or transition to `settled`
  if (entry.actor === 'automated_digest' && nextStatus === 'settled') {
    nextStatus = prev?.sharedMatter?.status === 'open_needs_both' ? 'open_needs_both' : 'n/a';
    if (prev?.sharedMatter?.status === 'open_needs_both') unilateralBlocked = true;
  }

  const ttlMs = Number.isFinite(Number(entry.ttlMs)) && Number(entry.ttlMs) > 0
    ? Math.floor(Number(entry.ttlMs))
    : DEFAULT_HOT_THREAD_TTL_MS;

  // Also preserve existing open_needs_both summary when an automated digest sends status='n/a' without a new summary
  const preserveOpenSummary =
    unilateralBlocked ||
    (prev?.sharedMatter?.status === 'open_needs_both' &&
      entry.actor === 'automated_digest' &&
      !sanitizeContinuityText(entry.sharedMatter?.summary || '', 90));

  if (prev?.sharedMatter?.status === 'open_needs_both' && entry.actor === 'automated_digest' && nextStatus === 'n/a') {
    nextStatus = 'open_needs_both';
  }

  const nextSummary = sanitizeContinuityText(
    !preserveOpenSummary && entry.sharedMatter?.summary !== undefined
      ? entry.sharedMatter.summary
      : (prev?.sharedMatter?.summary || ''),
    90,
  );

  const nextItem = {
    threadId,
    updatedAt: now,
    expiresAt: now + ttlMs,
    originEnd: sanitizeContinuityText(entry.originEnd || prev?.originEnd || 'unknown', 24),
    audienceScope: entry.audienceScope === 'public_safe' ? 'public_safe' : 'private_owner_only',
    kind,
    myFeeling,
    myInterpretation: sanitizeContinuityText(
      entry.myInterpretation !== undefined ? entry.myInterpretation : (prev?.myInterpretation || ''),
      110,
    ),
    sharedMatter: {
      status: nextStatus,
      summary: nextSummary,
      settlementRef: nextStatus === 'settled' ? (settlementRef || sourceRef) : null,
    },
    sourceRef,
  };

  const survivors = [];
  for (const item of prevList) {
    if (!item || typeof item !== 'object' || item.threadId === threadId) continue;
    if (Number(item.expiresAt || 0) > now) {
      survivors.push(item);
    } else if (item.sharedMatter?.status === 'open_needs_both') {
      survivors.push({
        ...item,
        kind: 'open_shared_topic',
        myFeeling: '心绪已随时间平复，待双方方便时共同确认结论',
        expiresAt: now + OPEN_MATTER_GRACE_TTL_MS,
      });
    }
  }

  const merged = [nextItem, ...survivors]
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
    .slice(0, MAX_HOT_THREADS);

  return {
    state: { ...state, hotThreads: merged },
    accepted: true,
    unilateralBlocked,
    reason: unilateralBlocked ? 'upserted_matter_kept_open' : 'upserted',
  };
}

/**
 * AEGIS fail-closed projection of active hot threads for a given caller audience.
 */
export function projectHotThreads(state, { audience = 'private', now = Date.now() } = {}) {
  const allowPrivate = PRIVATE_AUDIENCES.has(String(audience || '').trim());
  const list = Array.isArray(state?.hotThreads) ? state.hotThreads : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (Number(item.expiresAt || 0) <= now) continue;
    if (item.audienceScope === 'public_safe' || allowPrivate) {
      out.push(item);
    }
  }
  return out;
}

/**
 * Format compact hot continuity block for argent-host RuntimeTail or MCP cold-start snapshot (<= 350 tokens).
 */
export function formatHotThreadsBlock(state, { audience = 'private', maxChars = 950, now = Date.now() } = {}) {
  const visible = projectHotThreads(state, { audience, now });
  if (!visible.length) return '';

  const lines = [
    '【跨端心头余温 · 近期热脉络】以下为最近跨端相处留下的心头挂念与余温（对方未点名旧事时自然接住温度，不生硬复述条目，不替双方宣布未决事项已结案）：',
  ];
  let used = lines[0].length;
  for (const t of visible) {
    const matterStatus = t.sharedMatter?.status;
    const matterTag = matterStatus === 'open_needs_both'
      ? `｜共同事项待定：${t.sharedMatter.summary || '需双方确认'}`
      : (matterStatus === 'settled' && t.sharedMatter?.summary ? `｜事项已对齐：${t.sharedMatter.summary}` : '');
    const interp = t.myInterpretation ? `（理解：${t.myInterpretation}）` : '';
    const row = `- [${t.originEnd} · ${t.kind}] ${t.myFeeling}${interp}${matterTag} 〔${t.sourceRef}〕`;
    if (used + row.length + 1 > maxChars) break;
    lines.push(row);
    used += row.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

/**
 * Validate and format L3 sourced relational texture card (`relational_texture.v1.json`).
 * Automatically hides entries superseded by newer items and enforces AEGIS audience gating.
 */
export function formatRelationalTextureBlock(doc, { audience = 'private', maxChars = 1200 } = {}) {
  if (!doc || typeof doc !== 'object') return '';
  const items = Array.isArray(doc.items) ? doc.items : [];
  if (!items.length) return '';

  const allowPrivate = PRIVATE_AUDIENCES.has(String(audience || '').trim());
  const supersededIds = new Set(
    items
      .map((x) => (x && typeof x.supersedes === 'string' ? x.supersedes.trim() : ''))
      .filter(Boolean),
  );

  const active = [];
  for (const x of items) {
    if (!x || typeof x !== 'object') continue;
    if (hasForbiddenScoreField(x)) continue;
    const id = String(x.id || '').trim();
    const statement = sanitizeContinuityText(x.statement, 160);
    const sourceRef = sanitizeContinuityText(x.source_ref || x.sourceRef, 120);
    if (!id || !statement || !sourceRef) continue;
    if (supersededIds.has(id)) continue;
    if (x.audience_scope === 'public_safe' || allowPrivate) {
      active.push({ id, statement, sourceRef });
    }
  }
  if (!active.length) return '';

  const lines = [
    '【生长型好恶与相处纹理 · 只读参考】以下为随共同经历形成的审美偏好与相处默契（零好感打分，不反写正式人格）：',
  ];
  let used = lines[0].length;
  for (const item of active) {
    const row = `- ${item.statement} 〔${item.sourceRef}〕`;
    if (used + row.length + 1 > maxChars) break;
    lines.push(row);
    used += row.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

/**
 * N-02 Negative-Control Gate:
 * Suppress `past_chat` raw intimate chat recall when the user query is purely an engineering/ops query
 * (e.g., inspecting `principal=operator` in Relay SQLite) with zero personal/emotional cues.
 */
const TECH_QUERY_RE = /\b(?:relay|sqlite|principal|systemd|uvicorn|git|commit|sha256|mcp|socket|fts5|schema|token|pid|port|sql|worktree)\b|(?:数据库|表结构|自动结清|回执处理逻辑|代码漏洞|端口|进程|单测)/i;
const PERSONAL_CUE_RE = /(?:同伴|同伴|笨龙|喜欢|偏爱|想你|委屈|生气|开心|感觉|心情|私房话|纪念|紫水晶|项链|搬家|累|抱抱|亲)/;

export function shouldSuppressPastChatForTechQuery(query) {
  const q = String(query || '').trim();
  if (!q) return false;
  return TECH_QUERY_RE.test(q) && !PERSONAL_CUE_RE.test(q);
}

/**
 * Short-Term Memory Boilerplate & Relay Automated Task Filter (Batch 2):
 * 1. Drops pure `AGENTS.md` rule-writing batch digests;
 * 2. Drops pure single-source Relay/self-wake/volition automated task receipts (no human dialogue);
 * 3. In multi-segment digest sections (where `relay-mx*` deployment receipts are bundled alongside real
 *    `tg-dm-*`, `qq-dm-*`, or `s_*` human chats), surgically strips the automated `relay-*` sub-segments
 *    while preserving 100% of human sub-segments (including human chats that discuss Relay!).
 */
const SECTION_SPLIT_RE = /\n(?=##\s+\d{4}-\d{1,2}-\d{1,2})/;
const BOILERPLATE_DIGEST_RE = /(?:批量写档会话|批量记忆补写会话|记录的对象是补写任务本身，不是新的生活事件|两段材料里没有实质讨论、分歧、情绪表达或关系交流)/;
const HUMAN_IM_CUE_RE = /(?:Telegram\s*私聊|QQ\s*私聊|Gemini(?:\s*网页)?|tg-dm-[a-z0-9_-]+|qq-dm-[a-z0-9_-]+|gemini:[a-z0-9._-]+)/i;
const HUMAN_SESSION_ID_RE = /\b(?:tg-dm-[a-z0-9_-]+|qq-dm-[a-z0-9_-]+|qq-group-[a-z0-9_-]+|gemini:[a-z0-9._-]+|s_[0-9a-f]{8,}|session-[0-9a-f]{8})\b/i;

const SUBSEG_LABEL_RE = /^(?:-\s*\*\*经过\*\*：\s*)?(?:【([^】]{1,120})】|[①-⑨]\s*([^：\n]{1,80}))/;
const AUTOMATED_SUBSEG_TAG_RE = /\b(?:relay|self-wake|volition|digest)-[a-z0-9_-]{4,}\b/i;
const PURE_RELAY_ENVELOPE_RE = /^(?:-\s*\*\*经过\*\*：\s*)?(?:[\dT:.-]+Z，)?(?:Relay\s*留言板(?:转来|投递)|这是(?:一封|一条)?\s*(?:我在\s*Relay\s*侧的回信|Relay\s*留言板投递)|antigravity\s*经\s*Relay\s*(?:留言板)?(?:发来|投来)).{0,220}(?:一次性会话|relay-outbox\/|relay-[a-z0-9_-]{4,})/is;

export function cleanShortTermSection(sectionMarkdown) {
  const trimmed = String(sectionMarkdown || '').trim();
  if (!trimmed) return '';
  if (!trimmed.startsWith('## ')) return trimmed;

  if (BOILERPLATE_DIGEST_RE.test(trimmed) && !HUMAN_IM_CUE_RE.test(trimmed)) {
    return '';
  }

  const lines = trimmed.split('\n');
  const heading = lines[0].trim();
  let eventFooter = '';
  const bodyLines = [];

  for (let i = 1; i < lines.length; i += 1) {
    const l = lines[i];
    if (/^\s*-\s*事件：`[^`]+`/.test(l)) {
      eventFooter = l.trim();
    } else {
      bodyLines.push(l);
    }
  }

  const bodyRaw = bodyLines.join('\n').trim();
  if (!bodyRaw) return '';

  const hasAutomatedId = AUTOMATED_SUBSEG_TAG_RE.test(bodyRaw) || PURE_RELAY_ENVELOPE_RE.test(bodyRaw);
  const hasHumanSession = HUMAN_SESSION_ID_RE.test(bodyRaw) || HUMAN_IM_CUE_RE.test(bodyRaw);
  if (hasAutomatedId && !hasHumanSession) {
    return '';
  }

  const paragraphs = bodyRaw.split(/\n[ \t]*\n/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length <= 1) {
    return trimmed;
  }

  const keptParas = [];
  let hadLeadPrefix = false;
  let currentSegAutomated = false;
  let keptHumanSegCount = 0;
  let strippedAutoSegCount = 0;

  for (const para of paragraphs) {
    const startsWithLead = /^-\s*\*\*经过\*\*：/.test(para);
    if (startsWithLead) hadLeadPrefix = true;

    const labelMatch = SUBSEG_LABEL_RE.exec(para);
    const isTrailingUnresolved = /^(?:-\s*\*\*经过\*\*：\s*)?未决(?:项|与后续)?：/.test(para);

    if (labelMatch) {
      const tagContent = `${labelMatch[1] || ''} ${labelMatch[2] || ''}`;
      const isAuto =
        (AUTOMATED_SUBSEG_TAG_RE.test(tagContent) || PURE_RELAY_ENVELOPE_RE.test(para)) &&
        !HUMAN_IM_CUE_RE.test(tagContent);
      currentSegAutomated = isAuto;
      if (isAuto) {
        strippedAutoSegCount += 1;
        continue;
      }
      keptHumanSegCount += 1;
      keptParas.push(para);
      continue;
    }

    if (PURE_RELAY_ENVELOPE_RE.test(para) && !HUMAN_SESSION_ID_RE.test(para) && !HUMAN_IM_CUE_RE.test(para)) {
      currentSegAutomated = true;
      strippedAutoSegCount += 1;
      continue;
    }

    if (isTrailingUnresolved) {
      if (keptHumanSegCount > 0 && !(AUTOMATED_SUBSEG_TAG_RE.test(para) && !HUMAN_SESSION_ID_RE.test(para))) {
        keptParas.push(para);
      }
      continue;
    }

    if (startsWithLead && keptHumanSegCount === 0 && strippedAutoSegCount === 0 && paragraphs.length > 2) {
      if (/\bRelay\b|自动摘要/i.test(para) && !HUMAN_SESSION_ID_RE.test(para) && !HUMAN_IM_CUE_RE.test(para)) {
        continue;
      }
    }

    if (currentSegAutomated) {
      continue;
    }

    if (HUMAN_SESSION_ID_RE.test(para) || HUMAN_IM_CUE_RE.test(para)) {
      keptHumanSegCount += 1;
    }
    keptParas.push(para);
  }

  if (keptParas.length === 0 || (strippedAutoSegCount > 0 && keptHumanSegCount === 0)) {
    return '';
  }

  if (strippedAutoSegCount === 0) {
    return trimmed;
  }

  if (hadLeadPrefix && !/^-\s*\*\*经过\*\*：/.test(keptParas[0])) {
    keptParas[0] = `- **经过**：${keptParas[0]}`;
  }

  const rebuilt = [heading, '', keptParas.join('\n\n')];
  if (eventFooter) rebuilt.push(eventFooter);
  return rebuilt.join('\n');
}

export function selectHumanShortTermExcerpt(rawMarkdown, { maxChars = 2400 } = {}) {
  const raw = String(rawMarkdown || '').trim();
  if (!raw) return '';

  const chunks = raw.split(SECTION_SPLIT_RE);
  const kept = [];
  let used = 0;

  for (const chunk of chunks) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;

    const cleaned = trimmed.startsWith('## ') ? cleanShortTermSection(trimmed) : trimmed;
    if (!cleaned) continue;

    if (used + cleaned.length + 2 > maxChars) {
      const remaining = maxChars - used;
      if (remaining > 200) {
        kept.push(cleaned.slice(0, remaining).trim() + '…');
      }
      break;
    }
    kept.push(cleaned);
    used += cleaned.length + 2;
  }

  return kept.join('\n\n').trim();
}

/**
 * Batch 3 Semantic Continuity Guardrails (v0.4.0):
 * - Replaces brittle regex emotion classification with LLM-driven semantic extraction
 *   piggybacking on the existing Digest model call (zero extra calls).
 * - Code enforces ONLY hard structural/privacy/attribution guardrails — never guesses feelings by regex.
 */
const PRIVATE_DIGEST_MODES = new Set(['Telegram', 'QQ 私聊', 'web', 'Gemini']);
const AUTOMATED_SID_PREFIX_RE = /^(?:relay|self-wake|wake|volition|digest|private-life|delegate|sub|heartbeat|cron|test|qq-group|tg-group)[-_:]/i;

// Matches BOTH real `selectDigestChunk` format (`[2026-12-09T01:22:00.000Z] Owner (#0, chars 0+):`)
// AND single-line legacy/test format (`[2026-12-08 10:00Z] Owner: ...`).
const OWNER_CHUNK_HEADER_RE = /^(?:\[[^\]]+\]\s*)?Owner\s*\(#\d+[^)]*\):\s*$/;
const OWNER_INLINE_LINE_RE = /^(?:\[[^\]]+\]\s*)?Owner:\s*(.+)$/;
const ANY_SPEAKER_HEADER_RE = /^\[[^\]]+\]\s*(?:Owner|Agent|speaker-unverified)\s*(?:\(#\d+[^)]*\))?:/;

export function resolveOriginEnd(mode, sid) {
  const s = String(sid || '').toLowerCase();
  if (mode === 'Telegram' || s.startsWith('tg-dm') || s.startsWith('tg:')) return 'tg-dm';
  if (mode === 'QQ 私聊' || s.startsWith('qq-dm') || s.startsWith('qq:')) return 'qq-dm';
  if (mode === 'Gemini' || s.startsWith('gemini:')) return 'gemini-web';
  return 'sv-web';
}

/**
 * Deterministic check: does a digest chunk body contain at least one real non-empty utterance by Owner?
 * Fixes Batch 2 bug where real `selectDigestChunk` multi-line headers (`[ISO] Owner (#0, chars 0+):\n...`)
 * were missed by the single-line `Owner:` regex.
 */
export function hasVerifiedOwnerUtterance(body) {
  const lines = String(body || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const inlineMatch = OWNER_INLINE_LINE_RE.exec(trimmed);
    if (inlineMatch && sanitizeContinuityText(inlineMatch[1], 140)) {
      return true;
    }
    if (OWNER_CHUNK_HEADER_RE.test(trimmed)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j].trim();
        if (!nextLine) continue;
        if (ANY_SPEAKER_HEADER_RE.test(nextLine)) break;
        if (sanitizeContinuityText(nextLine, 140)) return true;
      }
    }
  }
  return false;
}

/**
 * Inspect actual batch items (never trusting LLM claims) to determine whether the batch
 * contains qualifying private human conversation and which `originEnd` channels are eligible.
 */
export function getQualifyingPrivateDigestEnds(items = []) {
  if (!Array.isArray(items) || items.length === 0) {
    return { qualifying: false, allowedEnds: [], defaultEnd: '' };
  }
  const orderedEnds = [];
  const seen = new Set();
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.scopeId) continue;
    const mode = String(it.mode || '').trim();
    const sid = String(it.sid || '').trim();
    if (!PRIVATE_DIGEST_MODES.has(mode)) continue;
    if (AUTOMATED_SID_PREFIX_RE.test(sid)) continue;
    if (!hasVerifiedOwnerUtterance(it.body)) continue;
    const end = resolveOriginEnd(mode, sid);
    if (!seen.has(end)) {
      seen.add(end);
      orderedEnds.push(end);
    }
  }
  return {
    qualifying: orderedEnds.length > 0,
    allowedEnds: orderedEnds,
    defaultEnd: orderedEnds.length ? orderedEnds[orderedEnds.length - 1] : '',
  };
}

/**
 * Shared prompt guidance for Digest models (both Host-headless sidecar and Room 2 SV-HTTP JSON modes).
 * Appended ONLY when `getQualifyingPrivateDigestEnds(items).qualifying === true`.
 */
export const DIGEST_HOT_THREAD_GUIDANCE = [
  '【跨端心头余温提取规则（P1-85，仅针对私聊片段，宁缺毋滥）】',
  '1. 绝大多数纯技术排障、工具操作或无延续性的闲聊，hot_threads 必须为空数组 []，绝不硬凑。',
  '2. 仅当私聊中确实存在跨轮/跨端仍值得接住的真实情感余波或未决共同事项时，才提取 1–2 条：',
  '   - kind 仅限五选一：lingering_care（对他现实疲惫/处境的真实牵挂）、post_repair_warmth（别扭说开后的暖意松弛）、shared_resonance（共鸣/亲近/开心）、unsettled_friction（尚未消解的委屈或别扭）、open_shared_topic（待双方共同拍板/兑现的约定）。',
  '3. 严格辨析对象、时态与否定：',
  '   - 他吐槽底模、平台、宿主故障或外部事务，绝不能记成针对 Agent 的 unsettled_friction；',
  '   - 已明说缓过来、已过去的事或纯玩笑反话，不要挂成未结牵挂或别扭。',
  '4. 用 Agent 第一人称据实写出具体、自然的 myFeeling（≤100字）与 myInterpretation（≤110字），禁止套话模板，禁止任何数值打分。',
  '5. threadId 用简短稳定的英文话题 slug（如 ht-care-moving-house、ht-open-broadband、ht-warmth-letter），让同一话题多轮原地刷新。',
  '6. sharedMatter.status 只能是 "n/a" 或 "open_needs_both"（自动摘要绝不允许输出 "settled"）。',
  '7. 仅基于标注为 Telegram / QQ 私聊 / web / Gemini 的私聊片段提取，严禁把群聊（QQ 群）或第三方的话写入 hot_threads。',
].join('\n');

/**
 * Parse a Room 2 SV-HTTP Digest response supporting BOTH:
 *   - Wrapped format: `{ "event": { ...strict event fields... }, "hot_threads": [...] }`
 *   - Flat fallback format: `{ "record_id": ..., "content": ..., "hot_threads"?: [...] }`
 * Always strips `hot_threads` before returning `eventObj` so immutable `memory/events/*.json` stays schema-clean.
 */
export function extractDigestEventAndHotThreads(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { eventObj: null, hotThreads: [] };
  }
  const hasEventWrapper = parsed.event && typeof parsed.event === 'object' && !Array.isArray(parsed.event);
  const rawEvent = hasEventWrapper ? { ...parsed.event } : { ...parsed };
  const rawHot = Array.isArray(parsed.hot_threads)
    ? parsed.hot_threads
    : (Array.isArray(parsed.hotThreads)
      ? parsed.hotThreads
      : (Array.isArray(rawEvent.hot_threads) ? rawEvent.hot_threads : []));
  delete rawEvent.hot_threads;
  delete rawEvent.hotThreads;
  return { eventObj: rawEvent, hotThreads: rawHot };
}

/**
 * Hard-guardrail validator over LLM-generated semantic hot thread candidates.
 * Guarantees:
 *  - Zero regex emotion guessing (empty candidates => empty output).
 *  - Group/automated batches are hard-rejected even if the LLM hallucinated entries.
 *  - `audienceScope` is ALWAYS forced to `'private_owner_only'`, `actor` to `'automated_digest'`,
 *    and `sourceRef` to `'events:<recordId>'`.
 *  - Numeric score fields cause immediate rejection of the candidate.
 *  - `sharedMatter.status === 'settled'` is never accepted from automated digest.
 *  - Caps to `MAX_BATCH_HOT_THREADS` (2) deduplicated entries.
 */
export function validateSemanticHotThreads({
  candidates = [],
  items = [],
  eventContent = '',
  recordId = '',
} = {}) {
  const cleanRecordId = sanitizeContinuityText(recordId, 120);
  if (!cleanRecordId) return [];

  const summaryText = String(eventContent || '').trim();
  if (BOILERPLATE_DIGEST_RE.test(summaryText) && !HUMAN_IM_CUE_RE.test(summaryText)) {
    return [];
  }

  const gate = getQualifyingPrivateDigestEnds(items);
  if (!gate.qualifying) return [];

  const rawList = Array.isArray(candidates)
    ? candidates
    : (candidates && typeof candidates === 'object' && Array.isArray(candidates.hot_threads)
      ? candidates.hot_threads
      : (candidates && typeof candidates === 'object' && Array.isArray(candidates.hotThreads)
        ? candidates.hotThreads
        : []));
  if (!rawList.length) return [];

  const sourceRef = cleanRecordId.startsWith('events:') ? cleanRecordId : `events:${cleanRecordId}`;
  const allowedSet = new Set(gate.allowedEnds);
  const out = [];
  const seenIds = new Set();

  for (const raw of rawList) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    if (hasForbiddenScoreField(raw)) continue;

    const kind = String(raw.kind || '').trim();
    if (!HOT_THREAD_KINDS.has(kind)) continue;

    const myFeeling = sanitizeContinuityText(raw.myFeeling || raw.my_feeling || '', 100);
    if (!myFeeling || myFeeling.length < 4) continue;

    const myInterpretation = sanitizeContinuityText(raw.myInterpretation || raw.my_interpretation || '', 110);

    const rawEnd = String(raw.originEnd || raw.origin_end || '').trim().toLowerCase();
    const originEnd = allowedSet.has(rawEnd) ? rawEnd : gate.defaultEnd;

    const threadId = normalizeThreadId(raw.threadId || raw.thread_id || '', kind, originEnd);
    if (seenIds.has(threadId)) continue;
    seenIds.add(threadId);

    const rawMatter = raw.sharedMatter && typeof raw.sharedMatter === 'object'
      ? raw.sharedMatter
      : (raw.shared_matter && typeof raw.shared_matter === 'object' ? raw.shared_matter : {});
    const requestedStatus = String(rawMatter.status || '').trim();
    const summary = sanitizeContinuityText(rawMatter.summary || '', 90);

    // Automated digest can ONLY output 'n/a' or 'open_needs_both' — NEVER 'settled'
    let matterStatus = 'n/a';
    if (requestedStatus === 'open_needs_both' || (kind === 'open_shared_topic' && summary)) {
      matterStatus = 'open_needs_both';
    } else if (requestedStatus === 'settled') {
      matterStatus = summary ? 'open_needs_both' : 'n/a';
    }

    out.push({
      threadId,
      originEnd,
      actor: 'automated_digest',
      audienceScope: 'private_owner_only',
      kind,
      myFeeling,
      myInterpretation,
      sharedMatter: {
        status: matterStatus,
        summary: matterStatus === 'open_needs_both' ? summary : '',
      },
      sourceRef,
    });

    if (out.length >= MAX_BATCH_HOT_THREADS) break;
  }

  return out;
}

/**
 * Deprecated compatibility shim: regex derivation has been retired in v0.4.0.
 * Delegates strictly to `validateSemanticHotThreads` when `semanticCandidates` is supplied;
 * otherwise returns `[]` (zero regex guessing).
 */
export function deriveHotThreadsFromDigestBatch({
  items = [],
  eventContent = '',
  recordId = '',
  semanticCandidates = null,
} = {}) {
  if (!semanticCandidates) return [];
  return validateSemanticHotThreads({
    candidates: semanticCandidates,
    items,
    eventContent,
    recordId,
  });
}

/**
 * Hard-guardrail normalizer for live in-conversation hot thread writes (`argent_affect_thread`).
 * Enforces:
 *  - Private audience fail-closed (non-private channels are refused).
 *  - Zero numeric score fields.
 *  - `bilateral_confirmed` settlement requires explicit `settleMatter === true` AND non-empty `settlementRef`.
 */
export function normalizeLiveHotThread(
  entry,
  { sessionId = '', audience = 'private', originEnd = 'sv-web' } = {},
) {
  if (!PRIVATE_AUDIENCES.has(String(audience || '').trim())) {
    return { ok: false, reason: 'audience_not_private' };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { ok: false, reason: 'invalid_entry' };
  }
  if (hasForbiddenScoreField(entry)) {
    return { ok: false, reason: 'numeric_score_forbidden' };
  }

  const kind = String(entry.kind || '').trim();
  if (!HOT_THREAD_KINDS.has(kind)) {
    return { ok: false, reason: 'invalid_kind' };
  }
  const myFeeling = sanitizeContinuityText(entry.myFeeling || entry.my_feeling || '', 100);
  if (!myFeeling || myFeeling.length < 4) {
    return { ok: false, reason: 'missing_feeling' };
  }

  const cleanSid = sanitizeContinuityText(sessionId, 80);
  const resolvedEnd = sanitizeContinuityText(originEnd || (cleanSid ? resolveOriginEnd('web', cleanSid) : 'sv-web'), 24) || 'sv-web';
  const threadId = normalizeThreadId(entry.threadId || entry.thread_id || '', kind, resolvedEnd);
  const sourceRef = sanitizeContinuityText(
    entry.sourceRef || entry.source_ref || (cleanSid ? `session:${cleanSid}` : ''),
    160,
  );
  if (!sourceRef) {
    return { ok: false, reason: 'missing_source_ref' };
  }

  const rawMatter = entry.sharedMatter && typeof entry.sharedMatter === 'object'
    ? entry.sharedMatter
    : {};
  const settleMatter = entry.settleMatter === true || rawMatter.status === 'settled';
  const settlementRef = sanitizeContinuityText(
    entry.settlementRef || rawMatter.settlementRef || '',
    160,
  );
  const bilateralConfirmed = settleMatter && entry.actor === 'bilateral_confirmed' && Boolean(settlementRef);

  const matterStatus = bilateralConfirmed
    ? 'settled'
    : (rawMatter.status === 'open_needs_both' ? 'open_needs_both' : (settleMatter ? 'settled' : 'n/a'));

  return {
    ok: true,
    entry: {
      threadId,
      originEnd: resolvedEnd,
      actor: bilateralConfirmed ? 'bilateral_confirmed' : 'live_self',
      audienceScope: 'private_owner_only',
      kind,
      myFeeling,
      myInterpretation: sanitizeContinuityText(entry.myInterpretation || entry.my_interpretation || '', 110),
      sharedMatter: {
        status: matterStatus,
        summary: sanitizeContinuityText(rawMatter.summary || '', 90),
        ...(bilateralConfirmed ? { settlementRef } : {}),
      },
      ...(bilateralConfirmed ? { settlementRef } : {}),
      sourceRef,
    },
  };
}
