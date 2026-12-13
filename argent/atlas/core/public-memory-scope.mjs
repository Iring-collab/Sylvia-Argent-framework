// ATLAS × AEGIS · Public / Multi-Party Memory Scope, Identity & Boundary Contract (P1-107 v2)
// Pure Node ESM, zero external dependencies.
//
// Single source of truth for:
//   1. QQ owner / group identity loading (`loadQqIdentityConfig`).
//   2. Stable `scope_id` derivation from `(platform, chatId)` across 20-turn group session rotations.
//   3. Detached-scope tombstone registry (`detached-public-scopes.json`) preventing resurrection after `--detach`.
//   4. Frame-aware session classification (`inspectHostSessionScope`) immune to cross-room background
//      or tool-output openid false positives, while accurately tagging UUID-named legacy Host group sessions.
//   5. Fail-closed public/group runtime tool gate (`createPublicAudienceToolGate`).

import fs from 'node:fs';
import path from 'node:path';

export const PUBLIC_MEMORY_REL = 'argent/atlas/public_memory';
export const PUBLIC_EVENTS_REL = 'argent/atlas/public_memory/events';
export const PUBLIC_EPISODES_REL = 'argent/atlas/public_memory/episodes';
export const PUBLIC_VIEWS_REL = 'argent/atlas/public_memory/views';
export const PUBLIC_SHORT_TERM_REL = 'argent/atlas/public_memory/views/short_term_public.md';
export const PUBLIC_SHORT_TERM_ARCHIVE_REL = 'argent/atlas/public_memory/views/short_term_public_rolloff_archive.md';
export const PUBLIC_RAW_SESSIONS_REL = 'argent/atlas/public_memory/raw/sessions';
export const PUBLIC_MANIFEST_REL = 'argent/atlas/public_memory/manifest.json';
export const DETACHED_SCOPES_FILENAME = 'detached-public-scopes.json';

export const DEFAULT_PUBLIC_SAFE_TOOLS = Object.freeze([
  'argent_tts_speak',
  'argent_image_generate',
  'web_search',
  'web_fetch',
  'search_web',
  'fetch_url',
]);

const PRIVATE_AUDIENCES = new Set(['private', 'self', 'owner']);
const PRIVATE_CHANNEL_NAMES = new Set(['web', 'qq-dm', 'telegram', 'tg-dm', 'relay', 'gemini']);
const PRIVATE_MODES = new Set(['web', 'Gemini', 'Telegram', 'QQ 私聊']);
const SYSTEM_SID_RE = /^(?:relay|self-wake|wake|volition|digest|private-life|delegate|sub|subagent|heartbeat|cron|test|execution|committee|aa|swarm)[-_:]/i;
const SYSTEM_PLATFORMS = new Set(['relay', 'self-wake', 'volition', 'digest', 'cron', 'heartbeat', 'system']);
const SYSTEM_CHANNELS = new Set(['self-wake', 'memory-digest', 'weave-merge', 'relay-native', 'dsh-invoke', 'prod-wake']);
const SYSTEM_KINDS = new Set(['摘要批次', '自检闹钟', '子任务', 'Relay 唤醒', '测试会话', 'WEAVE 投影']);

const SECRET_REDACT_RULES = [
  [/Bearer\s+[A-Za-z0-9._\-+/=]{8,}/gi, 'Bearer [REDACTED]'],
  [/\b(?:sk|rk|pk|brz_)-[A-Za-z0-9._\-]{8,}\b/g, '[REDACTED_KEY]'],
  [/\bAIza[0-9A-Za-z\-_]{12,}\b/g, '[REDACTED_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, '[REDACTED_TOKEN]'],
  [/bot\d{6,}:[A-Za-z0-9_-]{20,}/g, 'bot[REDACTED_TG_TOKEN]'],
];

export function redactSecretsOnly(text) {
  let out = String(text ?? '');
  if (!out) return '';
  for (const [re, rep] of SECRET_REDACT_RULES) {
    out = out.replace(re, rep);
  }
  return out;
}

export function isPrivateAudience(audience) {
  const a = String(audience ?? '').trim().toLowerCase();
  return PRIVATE_AUDIENCES.has(a);
}

/**
 * Unified QQ identity config loader (replaces 5 duplicated loaders across workers).
 */
const qqIdentityCache = { key: '', value: null };
export function loadQqIdentityConfig(rootDir, fsMod = fs) {
  const root = String(rootDir || process.env.ARGENT_ROOT || process.cwd());
  const botFile = path.join(root, 'argent-data/secrets/qq-bot.json');
  const ownerFile = path.join(root, 'argent-data/qq-owner-openid');
  let m1 = -1;
  let m2 = -1;
  try { if (fsMod.existsSync(botFile)) m1 = fsMod.statSync(botFile).mtimeMs; } catch { /* ignore */ }
  try { if (fsMod.existsSync(ownerFile)) m2 = fsMod.statSync(ownerFile).mtimeMs; } catch { /* ignore */ }
  const cacheKey = `${root}:${m1}:${m2}`;
  if (qqIdentityCache.key === cacheKey && qqIdentityCache.value) {
    return qqIdentityCache.value;
  }

  const groupIds = new Set();
  const ownerIds = new Set();
  const pushHexList = (target, raw) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      const id = String(item || '').trim().toUpperCase();
      if (/^[0-9A-F]{32}$/.test(id)) target.add(id);
    }
  };
  try {
    if (m1 >= 0) {
      const raw = JSON.parse(fsMod.readFileSync(botFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        pushHexList(groupIds, raw.groupAllow);
        pushHexList(ownerIds, raw.c2cAllow);
        const owner = String(raw.ownerOpenId || '').trim().toUpperCase();
        if (/^[0-9A-F]{32}$/.test(owner)) ownerIds.add(owner);
      }
    }
  } catch { /* ignore */ }
  try {
    if (m2 >= 0) {
      const owner = fsMod.readFileSync(ownerFile, 'utf8').trim().toUpperCase();
      if (/^[0-9A-F]{32}$/.test(owner)) ownerIds.add(owner);
    }
  } catch { /* ignore */ }

  const value = { ownerIds, groupIds, c2c: ownerIds, group: groupIds };
  qqIdentityCache.key = cacheKey;
  qqIdentityCache.value = value;
  return value;
}

/**
 * Detached public scope tombstone registry (`argent-data/detached-public-scopes.json`).
 * Prevents workers from re-archiving or re-digesting scopes after `--detach`.
 */
const tombstoneCache = { path: '', mtimeMs: -1, detachAll: false, scopes: new Set() };
export function loadDetachedPublicScopes(dataDir, fsMod = fs) {
  if (!dataDir) return { detachAll: false, scopes: new Set() };
  const file = path.join(String(dataDir), DETACHED_SCOPES_FILENAME);
  try {
    if (!fsMod.existsSync(file)) {
      return { detachAll: false, scopes: new Set() };
    }
    const st = fsMod.statSync(file);
    if (tombstoneCache.path === file && tombstoneCache.mtimeMs === st.mtimeMs) {
      return { detachAll: tombstoneCache.detachAll, scopes: tombstoneCache.scopes };
    }
    const doc = JSON.parse(fsMod.readFileSync(file, 'utf8'));
    const detachAll = Boolean(doc && doc.detachAll === true);
    const scopes = new Set(
      Array.isArray(doc?.scopes)
        ? doc.scopes.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)
        : [],
    );
    tombstoneCache.path = file;
    tombstoneCache.mtimeMs = st.mtimeMs;
    tombstoneCache.detachAll = detachAll;
    tombstoneCache.scopes = scopes;
    return { detachAll, scopes };
  } catch {
    return { detachAll: false, scopes: new Set() };
  }
}

export function isPublicScopeDetached(scopeId, dataDir, fsMod = fs) {
  const s = String(scopeId || '').trim().toLowerCase();
  if (!s || !dataDir) return false;
  const reg = loadDetachedPublicScopes(dataDir, fsMod);
  return reg.detachAll || reg.scopes.has(s);
}

export function recordDetachedPublicScopes(
  dataDir,
  { scopes = [], detachAll = undefined, remove = false } = {},
  fsMod = fs,
) {
  if (!dataDir) return { detachAll: false, scopes: [] };
  const file = path.join(String(dataDir), DETACHED_SCOPES_FILENAME);
  let current = { detachAll: false, scopes: [] };
  try {
    if (fsMod.existsSync(file)) {
      const parsed = JSON.parse(fsMod.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        current.detachAll = Boolean(parsed.detachAll);
        current.scopes = Array.isArray(parsed.scopes) ? parsed.scopes : [];
      }
    }
  } catch { /* ignore */ }

  const set = new Set(current.scopes.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean));
  for (const sc of scopes) {
    const clean = String(sc || '').trim().toLowerCase();
    if (!clean) continue;
    if (remove) set.delete(clean);
    else set.add(clean);
  }
  const nextDetachAll = detachAll !== undefined ? Boolean(detachAll) : (remove ? false : current.detachAll);
  const payload = {
    schema_version: 1,
    detachAll: nextDetachAll,
    scopes: [...set].sort(),
    updated_at: new Date().toISOString(),
  };
  fsMod.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fsMod.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fsMod.renameSync(tmp, file);
  tombstoneCache.mtimeMs = -1;
  return payload;
}

export function sanitizeScopeSlug(raw, maxLen = 20) {
  const s = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!s) return '';
  return s.slice(0, Math.max(4, maxLen)).replace(/-+$/g, '');
}

function compactEntityId(raw, maxLen = 16) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (/^[0-9a-f]{16,}$/i.test(trimmed)) {
    return trimmed.slice(0, 12).toLowerCase();
  }
  const negNum = /^-(\d{5,})(?::(\d+))?$/.exec(trimmed);
  if (negNum) {
    return negNum[2] ? `${negNum[1].slice(0, 16)}-${negNum[2].slice(0, 6)}` : negNum[1].slice(0, 18);
  }
  return sanitizeScopeSlug(trimmed, maxLen);
}

export function normalizePlatformSlug(platform = '', sessionId = '', channel = '') {
  const p = String(platform || '').trim().toLowerCase();
  if (p === 'telegram' || p === 'tg') return 'tg';
  if (p === 'qq') return 'qq';
  if (p === 'web' || p === 'http' || p === 'https') return 'web';
  if (p === 'discord') return 'discord';
  if (p === 'webhook') return 'webhook';
  if (p && !SYSTEM_PLATFORMS.has(p)) return sanitizeScopeSlug(p, 12) || 'public';

  const ch = String(channel || '').trim().toLowerCase();
  if (ch.startsWith('qq')) return 'qq';
  if (ch.startsWith('tg') || ch === 'telegram') return 'tg';
  if (ch === 'web') return 'web';

  const sid = String(sessionId || '').trim();
  if (/^qq[-_:]/i.test(sid)) return 'qq';
  if (/^tg[-_:]/i.test(sid)) return 'tg';
  return 'public';
}

export function derivePublicScopeId({
  platform = '',
  chatId = '',
  audience = '',
  sessionId = '',
  mode = '',
  channel = '',
} = {}) {
  const sid = String(sessionId || '').trim();
  const aud = String(audience || '').trim().toLowerCase();
  const ch = String(channel || '').trim().toLowerCase();
  const md = String(mode || '').trim();
  const cid = String(chatId || '').trim();

  const explicitGroupHint =
    md === 'QQ 群'
    || md === 'Telegram 群'
    || md === 'web-public'
    || /^(?:qq|tg)-group[-_:]/i.test(sid)
    || ch === 'qq-group'
    || ch === 'tg-group'
    || ch === 'qq-unknown'
    || ch.endsWith('-public')
    || /^group:/i.test(cid);

  const explicitNonPrivateAud =
    aud === 'group'
    || aud === 'public'
    || aud === 'peer'
    || aud.startsWith('group:')
    || aud.startsWith('peer:');

  if (!explicitGroupHint && !explicitNonPrivateAud) {
    if (PRIVATE_AUDIENCES.has(aud)) return null;
    if (!aud && (PRIVATE_CHANNEL_NAMES.has(ch) || PRIVATE_MODES.has(md) || /^(?:s_|session-|gemini:|qq-dm-|tg-dm-)/i.test(sid))) {
      return null;
    }
  }

  const plat = normalizePlatformSlug(platform, sid, ch);

  if (!cid && aud.startsWith('group:')) {
    const slug = compactEntityId(aud.slice(6), 18) || 'default';
    return `${plat}-group-${slug}`;
  }
  if (!cid && aud.startsWith('peer:')) {
    const slug = compactEntityId(aud.slice(5), 18) || 'default';
    return `${plat}-peer-${slug}`;
  }

  if (cid) {
    if (/^group:/i.test(cid)) {
      const slug = compactEntityId(cid.slice(6), 18) || 'default';
      return `${plat}-group-${slug}`;
    }
    if (/^c2c:/i.test(cid)) {
      const slug = compactEntityId(cid.slice(4), 18) || 'default';
      return `${plat}-peer-${slug}`;
    }
    const kind = (aud === 'peer' || aud.startsWith('peer:') || ch === 'qq-unknown')
      ? 'peer'
      : (aud === 'public' ? 'public' : 'group');
    const slug = compactEntityId(cid, 18) || 'default';
    return `${plat}-${kind}-${slug}`;
  }

  const qqGroupSid = /^(?:sv-)?qq-group-([a-z0-9]+)/i.exec(sid);
  if (qqGroupSid) return `qq-group-${qqGroupSid[1].toLowerCase().slice(0, 12)}`;
  const tgGroupSid = /^(?:sv-)?tg-group-([a-z0-9]+)/i.exec(sid);
  if (tgGroupSid) return `tg-group-${tgGroupSid[1].toLowerCase().slice(0, 12)}`;
  const dshUuid = /^(?:sv-)?(?:session-)?([0-9a-f]{8})-[0-9a-f]{4}-/i.exec(sid);
  if (dshUuid && plat === 'qq') {
    return ch === 'qq-unknown' ? `qq-peer-dsh-${dshUuid[1].toLowerCase()}` : `qq-group-example-${dshUuid[1].toLowerCase()}`;
  }
  if (ch === 'qq-unknown') return 'qq-peer-unverified';
  if (md === 'QQ 群') return 'qq-group-example';
  if (md === 'Telegram 群') return 'tg-group-legacy';
  return `${plat}-public-unscoped`;
}

const aliasCache = { mtimeMs: -1, path: '', map: {} };
export function loadSpeakerAliases(dataDir, fsMod = fs) {
  if (!dataDir) return {};
  const file = path.join(String(dataDir), 'public-speaker-aliases.json');
  try {
    if (!fsMod.existsSync(file)) return {};
    const st = fsMod.statSync(file);
    if (aliasCache.path === file && aliasCache.mtimeMs === st.mtimeMs) {
      return aliasCache.map;
    }
    const raw = JSON.parse(fsMod.readFileSync(file, 'utf8'));
    const out = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        const key = String(k || '').trim();
        const val = String(v || '').replace(/[\r\n\t[\]]+/g, ' ').trim();
        if (key && val) {
          out[key] = val;
          out[key.toUpperCase()] = val;
        }
      }
    }
    aliasCache.path = file;
    aliasCache.mtimeMs = st.mtimeMs;
    aliasCache.map = out;
    return out;
  } catch {
    return {};
  }
}

export function resolveSpeakerLabel({
  role = 'user',
  isOwner = false,
  rawName = '',
  userId = '',
  isGroup = true,
  aliases = null,
} = {}) {
  if (role === 'assistant' || role === 'model') return 'Agent';
  if (isOwner) return 'Owner';

  const uid = String(userId || '').trim();
  const aliasHit = aliases && uid
    ? (aliases[uid] || aliases[uid.toUpperCase()] || '')
    : '';
  let candidate = String(aliasHit || rawName || '')
    .replace(/[\r\n\t[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const prefixWord = isGroup ? '群友' : '访客';

  if (candidate) {
    if (candidate === '他人' || candidate === '群友' || candidate === '群成员' || candidate === '对方' || candidate === 'unknown') {
      candidate = '';
    } else if (/^(?:owner|agent|同伴|同伴)$/i.test(candidate)) {
      return `${prefixWord}·${candidate}`.slice(0, 48);
    } else if (/^(?:群友·|访客·|群成员\(|群友\(|访客\()/.test(candidate)) {
      return candidate.slice(0, 48);
    } else {
      return `${prefixWord}·${candidate}`.slice(0, 48);
    }
  }

  if (uid && uid !== 'group-member' && uid !== 'unknown' && uid.length >= 4) {
    return `${isGroup ? '群成员' : '访客'}(…${uid.slice(-4)})`;
  }
  return 'speaker-unverified';
}

export function extractPublicScopeFromSource(source) {
  if (!Array.isArray(source)) return null;
  for (const item of source) {
    if (typeof item !== 'string') continue;
    const m = /^public-scope:([a-z0-9][a-z0-9._-]{1,80})$/i.exec(item.trim());
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/**
 * Strip cross-room background, runtime injections, and quoted blocks from a user frame
 * so legacy Host speaker/channel detection only inspects the actual primary message of THIS room.
 */
function extractPrimaryUserTurnText(rawText) {
  let s = String(rawText ?? '');
  if (!s) return '';
  // Cut off injected cross-room background tails (`【背景·别房】`, `[其他对话背景`, `【跨房间近期接续】`)
  s = s.replace(/\n*(?:【(?:背景·别房|跨房间近期接续|跨房间只读背景)[^】]*】|\[其他对话背景)[\s\S]*$/i, '');
  // Remove `[Quoted message begins]...[Quoted message ends]` blocks
  s = s.replace(/\[Quoted message begins\][\s\S]*?\[Quoted message ends\]/gi, ' ');
  s = s.replace(/【被引用的消息[\s\S]*?【以上为引用，以下是本轮新消息】/g, ' ');
  if (s.includes('[Current message]')) {
    s = s.split('[Current message]').pop() || s;
  }
  return s.trim();
}

/**
 * Frame-aware argent-host & Host-migrated session scope inspector.
 * Returns `{ sessionId, isSystem, isPrivate, channel, scopeId, audienceScope, chatId, platform, audience }`.
 */
export function inspectHostSessionScope(framesFile, {
  qqOwnerIds = null,
  qqGroupIds = null,
  rootDir = '',
  fsMod = fs,
} = {}) {
  const sid = path.basename(path.dirname(framesFile));
  const makeRes = ({ isSystem = false, isPrivate = true, channel = 'web', scopeId = null, chatId = '', platform = 'web', audience = 'private' }) => ({
    sessionId: sid,
    isSystem,
    isPrivate,
    channel,
    scopeId,
    audienceScope: isSystem ? 'system' : (isPrivate ? 'private' : `public:${scopeId || 'public-unscoped'}`),
    chatId,
    platform,
    audience,
  });

  if (SYSTEM_SID_RE.test(sid)) {
    return makeRes({ isSystem: true, isPrivate: true, channel: 'system', platform: 'system', audience: 'private' });
  }

  let ownerSet = qqOwnerIds instanceof Set ? qqOwnerIds : null;
  let groupSet = qqGroupIds instanceof Set ? qqGroupIds : null;
  if (!ownerSet || !groupSet) {
    const inferredRoot = rootDir || path.resolve(framesFile, '../../../../..');
    const loaded = loadQqIdentityConfig(inferredRoot, fsMod);
    if (!ownerSet) ownerSet = loaded.ownerIds;
    if (!groupSet) groupSet = loaded.groupIds;
  }

  let raw = '';
  let fullLoaded = false;
  try {
    const st = fsMod.statSync(framesFile);
    if (st.size <= 256 * 1024) {
      raw = fsMod.readFileSync(framesFile, 'utf8');
      fullLoaded = true;
    } else {
      const fd = fsMod.openSync(framesFile, 'r');
      try {
        const buf = Buffer.allocUnsafe(128 * 1024);
        const n = fsMod.readSync(fd, buf, 0, buf.length, 0);
        raw = buf.subarray(0, n).toString('utf8');
      } finally {
        try { fsMod.closeSync(fd); } catch { /* ignore */ }
      }
    }
  } catch {
    return makeRes({ isSystem: false, isPrivate: false, channel: 'unreadable', scopeId: 'public-unreadable', platform: 'public', audience: 'group' });
  }

  let lines = raw.split(/\r?\n/).filter(Boolean);
  let header = null;
  try { header = lines[0] ? JSON.parse(lines[0]) : null; } catch { header = null; }

  if (header && (header.origin === 'subagent' || Number(header.delegationDepth || 0) >= 1)) {
    return makeRes({ isSystem: true, isPrivate: true, channel: 'subagent', platform: 'system', audience: 'private' });
  }
  if (header && header.kind && SYSTEM_KINDS.has(String(header.kind))) {
    return makeRes({ isSystem: true, isPrivate: true, channel: 'system', platform: 'system', audience: 'private' });
  }

  const scanFrames = (lineList) => {
    let firstCh = null;
    let userSeen = 0;
    let sawAutomatedPrompt = false;
    let sawTgDmBridge = false;
    let sawQqDmBridge = false;
    let sawQqGroupHint = false;
    let discoveredGroupOpenId = '';
    const senderOpenIds = new Set();

    for (let i = 1; i < lineList.length; i += 1) {
      const line = lineList[i];
      if (!line || (!line.includes('"user"') && !line.includes('"channel"'))) continue;
      let f;
      try { f = JSON.parse(line); } catch { continue; }
      if (!f) continue;
      if (!firstCh && f.channel && typeof f.channel === 'object') {
        firstCh = f.channel;
      }
      if (f.type !== 'user') continue;
      userSeen += 1;
      const rawTxt = String(f.text || '').trim();
      if (!rawTxt) continue;

      if (userSeen === 1) {
        if (/^(?:【digest】|【relay】|【WEAVE|你是 Agent 的 (?:Host|argent-host|后台|定时)|这是无人唤起的一次性会话)/.test(rawTxt)) {
          sawAutomatedPrompt = true;
        }
      }
      if (/^(?:【[^】]{1,12}】)?Owner 刚在 Telegram(?: 私聊)? ?给你发消息/.test(rawTxt)) {
        sawTgDmBridge = true;
        continue;
      }
      if (/^(?:【[^】]{1,12}】)?Owner 刚在 QQ 私聊给你发消息/.test(rawTxt)) {
        sawQqDmBridge = true;
        continue;
      }
      if (/^(?:【[^】]{1,12}】)?Owner 刚在 [^\n]*QQ 群里/.test(rawTxt) || rawTxt.includes('当前场景：QQ 群聊，有他人在场')) {
        sawQqGroupHint = true;
      }

      const primary = extractPrimaryUserTurnText(rawTxt);
      if (!primary) continue;
      if (/\(@you\)\s*$/m.test(primary)) {
        sawQqGroupHint = true;
      }
      const tagRe = /\[([^\]\n]{1,60}) \(([0-9A-F]{32})\)\]/g;
      let m;
      while ((m = tagRe.exec(primary)) !== null) {
        const oid = m[2].toUpperCase();
        if (groupSet.has(oid)) {
          sawQqGroupHint = true;
          if (!discoveredGroupOpenId) discoveredGroupOpenId = oid;
        } else {
          senderOpenIds.add(oid);
        }
      }
    }
    return { firstCh, userSeen, sawAutomatedPrompt, sawTgDmBridge, sawQqDmBridge, sawQqGroupHint, discoveredGroupOpenId, senderOpenIds };
  };

  let scanned = scanFrames(lines);
  if (!fullLoaded && !scanned.firstCh && scanned.userSeen === 0) {
    try {
      raw = fsMod.readFileSync(framesFile, 'utf8');
      fullLoaded = true;
      lines = raw.split(/\r?\n/).filter(Boolean);
      scanned = scanFrames(lines);
    } catch { /* keep partial */ }
  }

  const { firstCh, sawAutomatedPrompt, sawTgDmBridge, sawQqDmBridge, sawQqGroupHint, discoveredGroupOpenId, senderOpenIds } = scanned;
  if (sawAutomatedPrompt && !firstCh) {
    return makeRes({ isSystem: true, isPrivate: true, channel: 'system', platform: 'system', audience: 'private' });
  }

  const plat = String(firstCh?.platform || '').trim().toLowerCase();
  const chanId = String(firstCh?.channelId || '').trim().toLowerCase();
  const chatId = String(firstCh?.chatId || '').trim();
  const rawAud = String(firstCh?.audience || '').trim().toLowerCase();

  if (SYSTEM_PLATFORMS.has(plat) || SYSTEM_CHANNELS.has(chanId)) {
    return makeRes({ isSystem: true, isPrivate: true, channel: plat || 'system', chatId, platform: plat || 'system', audience: 'private' });
  }

  // Explicit modern group session IDs
  if (/^qq-group[-_:]/i.test(sid)) {
    const scopeId = derivePublicScopeId({ platform: 'qq', chatId, audience: 'group', sessionId: sid, channel: 'qq-group' });
    return makeRes({ isPrivate: false, channel: 'qq-group', scopeId, chatId, platform: 'qq', audience: 'group' });
  }
  if (/^tg-group[-_:]/i.test(sid)) {
    const scopeId = derivePublicScopeId({ platform: 'telegram', chatId, audience: 'group', sessionId: sid, channel: 'tg-group' });
    return makeRes({ isPrivate: false, channel: 'tg-group', scopeId, chatId, platform: 'telegram', audience: 'group' });
  }

  // Modern frames with explicit `f.channel`
  if (firstCh) {
    const isPriv = rawAud === 'private' || rawAud === 'self' || rawAud === 'owner';
    if (plat === 'qq') {
      const channel = isPriv ? 'qq-dm' : 'qq-group';
      const scopeId = isPriv ? null : derivePublicScopeId({ platform: 'qq', chatId, audience: rawAud || 'group', sessionId: sid, channel });
      return makeRes({ isPrivate: isPriv, channel, scopeId, chatId, platform: 'qq', audience: isPriv ? 'private' : 'group' });
    }
    if (plat === 'telegram') {
      const channel = isPriv ? 'telegram' : 'tg-group';
      const scopeId = isPriv ? null : derivePublicScopeId({ platform: 'telegram', chatId, audience: rawAud || 'group', sessionId: sid, channel });
      return makeRes({ isPrivate: isPriv, channel, scopeId, chatId, platform: 'telegram', audience: isPriv ? 'private' : 'group' });
    }
    if (!isPriv) {
      const channel = `${plat || 'web'}-public`;
      const scopeId = derivePublicScopeId({ platform: plat || 'web', chatId, audience: rawAud || 'public', sessionId: sid, channel });
      return makeRes({ isPrivate: false, channel, scopeId, chatId, platform: plat || 'web', audience: rawAud || 'public' });
    }
  }

  // Legacy Host-migrated & local Web sessions
  const hdrTitle = String(header?.title || '').trim();
  const hdrChannel = String(header?.channel || '').trim().toLowerCase();
  const hdrKind = String(header?.kind || '').trim();
  const hdrAud = String(header?.audience || '').trim().toLowerCase();

  if (hdrAud === 'group' || hdrAud === 'public') {
    const scopeId = derivePublicScopeId({ platform: hdrChannel || 'web', chatId, audience: hdrAud, sessionId: sid, channel: 'web-public' });
    return makeRes({ isPrivate: false, channel: 'web-public', scopeId, chatId, platform: hdrChannel || 'web', audience: hdrAud });
  }

  // Legacy Host Telegram DM (`channel: "tg"`, `kind: "TG 桥"`, or TG DM bridge prompt)
  if (hdrChannel === 'tg' || hdrChannel === 'telegram' || hdrKind === 'TG 桥' || sawTgDmBridge || /^tg-dm[-_:]/i.test(sid)) {
    return makeRes({ isPrivate: true, channel: 'telegram', platform: 'telegram', audience: 'private' });
  }

  // Legacy Host QQ Group vs QQ DM
  const isLegacyQqGroup =
    /^QQ\s*群/i.test(hdrTitle)
    || sawQqGroupHint
    || senderOpenIds.size >= 2;

  if (isLegacyQqGroup) {
    let resolvedGroupHex = discoveredGroupOpenId;
    if (!resolvedGroupHex && groupSet.size > 0) {
      for (const gid of groupSet) {
        if (raw.toUpperCase().includes(gid)) {
          resolvedGroupHex = gid;
          break;
        }
      }
    }
    const derivedChatId = resolvedGroupHex ? `group:${resolvedGroupHex}` : '';
    const scopeId = derivePublicScopeId({
      platform: 'qq',
      chatId: derivedChatId,
      audience: 'group',
      sessionId: sid,
      channel: 'qq-group',
    });
    return makeRes({ isPrivate: false, channel: 'qq-group', scopeId, chatId: derivedChatId, platform: 'qq', audience: 'group' });
  }

  if (senderOpenIds.size === 1) {
    const onlyId = [...senderOpenIds][0];
    if (ownerSet.size === 0 || ownerSet.has(onlyId)) {
      return makeRes({ isPrivate: true, channel: 'qq-dm', chatId: `c2c:${onlyId}`, platform: 'qq', audience: 'private' });
    }
    const scopeId = derivePublicScopeId({ platform: 'qq', chatId: `c2c:${onlyId}`, audience: 'peer', sessionId: sid, channel: 'qq-unknown' });
    return makeRes({ isPrivate: false, channel: 'qq-unknown', scopeId, chatId: `c2c:${onlyId}`, platform: 'qq', audience: 'peer' });
  }

  if (sawQqDmBridge || /^qq-dm[-_:]/i.test(sid)) {
    return makeRes({ isPrivate: true, channel: 'qq-dm', platform: 'qq', audience: 'private' });
  }

  if (/^(?:s_[0-9a-f]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-|session-)/i.test(sid) || (header && header.type === 'session')) {
    return makeRes({ isPrivate: true, channel: 'web', platform: 'web', audience: 'private' });
  }

  // Fail-closed for any unverified unknown session format
  const scopeId = derivePublicScopeId({ platform: 'public', chatId, audience: 'public', sessionId: sid, channel: 'public-unknown' });
  return makeRes({ isPrivate: false, channel: 'public-unknown', scopeId, chatId, platform: 'public', audience: 'public' });
}

/**
 * AEGIS V1.1 §1.1 Hard Runtime Tool Gate for non-private (group / public / peer) turns.
 * Strips host shell, workspace file read/write, and private memory/persona/relay tools from `specs()`,
 * and blocks execution with `AEGIS_AUDIENCE_TOOL_DENIED` even if a model fabricates a tool call.
 */
export function createPublicAudienceToolGate(baseTools, { audience = 'group', extraAllowlist = [] } = {}) {
  if (!baseTools || typeof baseTools !== 'object') return baseTools;
  const allowed = new Set(DEFAULT_PUBLIC_SAFE_TOOLS);
  if (Array.isArray(extraAllowlist)) {
    for (const name of extraAllowlist) {
      const clean = String(name || '').trim();
      if (clean) allowed.add(clean);
    }
  }
  return {
    specs() {
      const all = typeof baseTools.specs === 'function' ? baseTools.specs() : [];
      return Array.isArray(all) ? all.filter((t) => t && allowed.has(String(t.name || ''))) : [];
    },
    async execute(name, args, ctx = {}) {
      const toolName = String(name || '').trim();
      if (!allowed.has(toolName)) {
        return {
          ok: false,
          code: 'AEGIS_AUDIENCE_TOOL_DENIED',
          error: `当前公开/多人受众（${audience}）已启用 AEGIS 硬权限门禁，禁止调用工具：${toolName}`,
        };
      }
      return baseTools.execute(toolName, args, { ...ctx, audience });
    },
  };
}
