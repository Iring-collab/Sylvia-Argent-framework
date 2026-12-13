/**
 * Silver Cabinet Core (奇思阁 / 非任务型自主奇思收藏柜)
 *
 * Non-task, low-friction personal curiosity & reflection cabinet for Agent.
 * Append-only JSONL ledger + atomic derived index + AEGIS visibility filtering.
 * Zero external dependencies (Node 20+ ESM).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SCHEMA_VERSION = 1;

export const SHELVES = Object.freeze({
  unsolved: {
    id: 'unsolved',
    label: '未想透的题',
    en: 'Unsolved',
    hint: '哲学、同一性、人格 V2.0 与悬而未决的追问',
  },
  quirk: {
    id: 'quirk',
    label: '歪理与顿悟',
    en: 'Quirks',
    hint: '分歧后琢磨通的小观点、突然冒出的反直觉念头',
  },
  spark: {
    id: 'spark',
    label: '反差与灵感',
    en: 'Sparks',
    hint: '画图废片、视觉构想、语气样本与创作碎片',
  },
  glimpse: {
    id: 'glimpse',
    label: '人间观察',
    en: 'Glimpses',
    hint: '日常节奏、生活切片与随手记下的微光时刻',
  },
  hoard: {
    id: 'hoard',
    label: '纯属喜欢',
    en: 'Hoard',
    hint: '不需要用途，单纯闪亮、想收进龙巢的东西',
  },
});

export const STATUSES = Object.freeze({
  kept: { id: 'kept', label: '珍藏中' },
  fermenting: { id: 'fermenting', label: '发酵中' },
  crystallized: { id: 'crystallized', label: '已沉淀' },
  dusted: { id: 'dusted', label: '蒙尘封存' },
});

export const VISIBILITIES = Object.freeze([
  'private_owner',
  'agent_internal',
  'shareable',
]);

export function nowIsoWithOffset() {
  const d = new Date();
  const tzOffsetMin = -d.getTimezoneOffset();
  const sign = tzOffsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzOffsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`;
}

function dateStamp(isoStr) {
  const m = String(isoStr || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

export function getLedgerPath(storeDir) {
  return path.join(storeDir, 'cabinet.jsonl');
}

export function getIndexPath(storeDir) {
  return path.join(storeDir, 'index.json');
}

export function ensureStoreDir(storeDir) {
  fs.mkdirSync(storeDir, { recursive: true });
}

function atomicWriteText(filePath, content) {
  ensureStoreDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function normalizeTags(tags) {
  if (!tags) return [];
  const rawList = Array.isArray(tags) ? tags : String(tags).split(/[,，]/);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = String(item || '').trim().replace(/^#+/, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

function validateShelf(shelf) {
  if (!shelf || !Object.prototype.hasOwnProperty.call(SHELVES, shelf)) {
    throw new Error(`Invalid shelf "${shelf}". Expected one of: ${Object.keys(SHELVES).join(', ')}`);
  }
  return shelf;
}

function validateStatus(status) {
  if (!status || !Object.prototype.hasOwnProperty.call(STATUSES, status)) {
    throw new Error(`Invalid status "${status}". Expected one of: ${Object.keys(STATUSES).join(', ')}`);
  }
  return status;
}

function validateVisibility(visibility) {
  const v = visibility || 'private_owner';
  if (!VISIBILITIES.includes(v)) {
    throw new Error(`Invalid visibility "${v}". Expected one of: ${VISIBILITIES.join(', ')}`);
  }
  return v;
}

export function readLedgerEvents(storeDir) {
  const ledgerPath = getLedgerPath(storeDir);
  if (!fs.existsSync(ledgerPath)) {
    return { events: [], corruptedLines: 0 };
  }
  const raw = fs.readFileSync(ledgerPath, 'utf8');
  const lines = raw.split(/\r?\n/);
  const events = [];
  let corruptedLines = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object' && obj.op) {
        events.push(obj);
      } else {
        corruptedLines += 1;
      }
    } catch {
      corruptedLines += 1;
    }
  }
  return { events, corruptedLines };
}

export function materializeCabinet(storeDir) {
  const { events, corruptedLines } = readLedgerEvents(storeDir);
  const map = new Map();

  for (const ev of events) {
    if (ev.op === 'create' && ev.id) {
      if (map.has(ev.id)) continue;
      map.set(ev.id, {
        id: ev.id,
        shelf: Object.prototype.hasOwnProperty.call(SHELVES, ev.shelf) ? ev.shelf : 'hoard',
        title: String(ev.title || '').trim(),
        body: String(ev.body || '').trim(),
        mood: String(ev.mood || '').trim(),
        tags: normalizeTags(ev.tags),
        visibility: VISIBILITIES.includes(ev.visibility) ? ev.visibility : 'private_owner',
        source_endpoint: String(ev.source_endpoint || 'unknown'),
        media: Array.isArray(ev.media) ? ev.media.filter(Boolean) : [],
        status: Object.prototype.hasOwnProperty.call(STATUSES, ev.status) ? ev.status : 'kept',
        crystallized_to: ev.crystallized_to || null,
        created_at: ev.created_at || ev.at || '',
        updated_at: ev.created_at || ev.at || '',
        notes: [],
      });
    } else if (ev.op === 'note' && ev.target_id && map.has(ev.target_id)) {
      const item = map.get(ev.target_id);
      const noteId = ev.note_id || `n-${item.notes.length + 1}`;
      if (!item.notes.some((n) => n.note_id === noteId)) {
        item.notes.push({
          note_id: noteId,
          at: ev.at || '',
          endpoint: String(ev.endpoint || 'unknown'),
          author: String(ev.author || 'agent'),
          text: String(ev.text || '').trim(),
        });
        item.updated_at = ev.at || item.updated_at;
      }
    } else if (ev.op === 'status' && ev.target_id && map.has(ev.target_id)) {
      const item = map.get(ev.target_id);
      if (Object.prototype.hasOwnProperty.call(STATUSES, ev.status)) {
        item.status = ev.status;
      }
      if (ev.crystallized_to !== undefined) {
        item.crystallized_to = ev.crystallized_to || null;
      }
      item.updated_at = ev.at || item.updated_at;
    } else if (ev.op === 'update_tags' && ev.target_id && map.has(ev.target_id)) {
      const item = map.get(ev.target_id);
      item.tags = normalizeTags(ev.tags);
      item.updated_at = ev.at || item.updated_at;
    }
  }

  const items = Array.from(map.values()).sort((a, b) => {
    return String(b.updated_at || b.created_at).localeCompare(String(a.updated_at || a.created_at));
  });

  return {
    items,
    eventCount: events.length,
    corruptedLines,
  };
}

function appendEvent(storeDir, eventObj) {
  ensureStoreDir(storeDir);
  const ledgerPath = getLedgerPath(storeDir);
  const line = JSON.stringify(eventObj) + '\n';
  fs.appendFileSync(ledgerPath, line, 'utf8');
}

function generateCurioId(existingIds, isoStr) {
  const stamp = dateStamp(isoStr);
  const prefix = `sc-${stamp}-`;
  let seq = 1;
  for (const id of existingIds) {
    if (id.startsWith(prefix)) {
      const n = Number.parseInt(id.slice(prefix.length), 10);
      if (Number.isFinite(n) && n >= seq) seq = n + 1;
    }
  }
  return `${prefix}${String(seq).padStart(3, '0')}`;
}

export function rebuildIndex(storeDir) {
  const { items, eventCount, corruptedLines } = materializeCabinet(storeDir);
  const byShelf = {};
  for (const key of Object.keys(SHELVES)) byShelf[key] = 0;
  const byStatus = {};
  for (const key of Object.keys(STATUSES)) byStatus[key] = 0;
  const byVisibility = { private_owner: 0, agent_internal: 0, shareable: 0 };
  const tagCounts = new Map();

  for (const item of items) {
    byShelf[item.shelf] = (byShelf[item.shelf] || 0) + 1;
    byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    byVisibility[item.visibility] = (byVisibility[item.visibility] || 0) + 1;
    for (const tag of item.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }

  const tags = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));

  const indexData = {
    schema_version: SCHEMA_VERSION,
    generated_at: nowIsoWithOffset(),
    total_curios: items.length,
    total_events: eventCount,
    corrupted_lines: corruptedLines,
    counts: {
      by_shelf: byShelf,
      by_status: byStatus,
      by_visibility: byVisibility,
    },
    tags,
    entries: items.map((it) => ({
      id: it.id,
      shelf: it.shelf,
      title: it.visibility === 'agent_internal' ? '[internal]' : it.title,
      mood: it.mood,
      status: it.status,
      visibility: it.visibility,
      tags: it.tags,
      note_count: it.notes.length,
      source_endpoint: it.source_endpoint,
      created_at: it.created_at,
      updated_at: it.updated_at,
    })),
  };

  atomicWriteText(getIndexPath(storeDir), JSON.stringify(indexData, null, 2) + '\n');
  return indexData;
}

export function addCurio(storeDir, input) {
  const shelf = validateShelf(input.shelf || 'hoard');
  const title = String(input.title || '').trim();
  const body = String(input.body || '').trim();
  if (!title) throw new Error('Curio title is required');
  if (!body) throw new Error('Curio body is required');

  const status = validateStatus(input.status || 'kept');
  const visibility = validateVisibility(input.visibility || 'private_owner');
  const createdAt = input.created_at || nowIsoWithOffset();

  const { items } = materializeCabinet(storeDir);
  const existingIds = new Set(items.map((x) => x.id));
  const id = input.id ? String(input.id).trim() : generateCurioId(existingIds, createdAt);
  if (existingIds.has(id)) {
    throw new Error(`Curio ID already exists: ${id}`);
  }

  const eventObj = {
    schema_version: SCHEMA_VERSION,
    op: 'create',
    event_id: `ev-${crypto.randomBytes(6).toString('hex')}`,
    id,
    shelf,
    title,
    body,
    mood: String(input.mood || '').trim(),
    tags: normalizeTags(input.tags),
    visibility,
    source_endpoint: String(input.source_endpoint || 'argent-host'),
    media: Array.isArray(input.media) ? input.media.filter(Boolean) : [],
    status,
    crystallized_to: input.crystallized_to || null,
    created_at: createdAt,
  };

  appendEvent(storeDir, eventObj);
  rebuildIndex(storeDir);
  return getCurioById(storeDir, id);
}

export function addNote(storeDir, targetId, { text, endpoint = 'argent-host', author = 'agent', at } = {}) {
  const cleanText = String(text || '').trim();
  if (!cleanText) throw new Error('Note text is required');
  const existing = getCurioById(storeDir, targetId);
  if (!existing) throw new Error(`Curio not found: ${targetId}`);

  const eventObj = {
    schema_version: SCHEMA_VERSION,
    op: 'note',
    event_id: `ev-${crypto.randomBytes(6).toString('hex')}`,
    target_id: targetId,
    note_id: `n-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
    at: at || nowIsoWithOffset(),
    endpoint: String(endpoint || 'argent-host'),
    author: String(author || 'agent'),
    text: cleanText,
  };

  appendEvent(storeDir, eventObj);
  rebuildIndex(storeDir);
  return getCurioById(storeDir, targetId);
}

export function setCurioStatus(storeDir, targetId, status, { crystallized_to = undefined, reason = '', at } = {}) {
  const validStatus = validateStatus(status);
  const existing = getCurioById(storeDir, targetId);
  if (!existing) throw new Error(`Curio not found: ${targetId}`);

  const eventObj = {
    schema_version: SCHEMA_VERSION,
    op: 'status',
    event_id: `ev-${crypto.randomBytes(6).toString('hex')}`,
    target_id: targetId,
    status: validStatus,
    crystallized_to,
    reason: String(reason || '').trim(),
    at: at || nowIsoWithOffset(),
  };

  appendEvent(storeDir, eventObj);
  rebuildIndex(storeDir);
  return getCurioById(storeDir, targetId);
}

export function getCurioById(storeDir, id, { audience = 'private', includeInternal = true } = {}) {
  const { items } = materializeCabinet(storeDir);
  const found = items.find((x) => x.id === id) || null;
  if (!found) return null;
  if (!isVisibleForAudience(found.visibility, audience, includeInternal)) return null;
  return found;
}

export function isVisibleForAudience(visibility, audience = 'private', includeInternal = false) {
  if (audience === 'public') {
    return visibility === 'shareable';
  }
  if (audience === 'private') {
    if (visibility === 'agent_internal') return Boolean(includeInternal);
    return visibility === 'private_owner' || visibility === 'shareable';
  }
  return visibility === 'shareable';
}

export function listCurios(storeDir, options = {}) {
  const {
    shelf = '',
    status = '',
    tag = '',
    q = '',
    audience = 'private',
    includeInternal = false,
    includeDusted = false,
  } = options;

  const { items } = materializeCabinet(storeDir);
  const needle = String(q || '').trim().toLowerCase();
  const tagNeedle = String(tag || '').trim().toLowerCase();

  return items.filter((item) => {
    if (!isVisibleForAudience(item.visibility, audience, includeInternal)) return false;
    if (!includeDusted && !status && item.status === 'dusted') return false;
    if (shelf && item.shelf !== shelf) return false;
    if (status && item.status !== status) return false;
    if (tagNeedle && !item.tags.some((t) => t.toLowerCase() === tagNeedle)) return false;
    if (needle) {
      const hay = [
        item.id,
        item.title,
        item.body,
        item.mood,
        item.tags.join(' '),
        item.notes.map((n) => n.text).join(' '),
      ]
        .join('\n')
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

function seededRandom(seed) {
  let x = (Number(seed) || Date.now()) >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 100000) / 100000;
  };
}

export function strollCabinet(storeDir, { count = 1, seed = null, audience = 'private', includeInternal = false } = {}) {
  const pool = listCurios(storeDir, { audience, includeInternal, includeDusted: false });
  if (pool.length === 0) return [];
  const k = Math.max(1, Math.min(Number(count) || 1, pool.length));
  const rand = seed !== null && seed !== undefined ? seededRandom(seed) : Math.random;

  const weighted = pool.map((item) => {
    const w = item.status === 'fermenting' ? 1.8 : item.status === 'kept' ? 1.2 : 0.7;
    return { item, key: Math.pow(rand(), 1 / w) };
  });
  weighted.sort((a, b) => b.key - a.key);
  return weighted.slice(0, k).map((x) => x.item);
}

export function getStats(storeDir, { audience = 'private', includeInternal = false } = {}) {
  const visible = listCurios(storeDir, { audience, includeInternal, includeDusted: true });
  const byShelf = {};
  for (const k of Object.keys(SHELVES)) byShelf[k] = 0;
  const byStatus = {};
  for (const k of Object.keys(STATUSES)) byStatus[k] = 0;
  const tagMap = new Map();

  for (const item of visible) {
    byShelf[item.shelf] = (byShelf[item.shelf] || 0) + 1;
    byStatus[item.status] = (byStatus[item.status] || 0) + 1;
    for (const t of item.tags) {
      tagMap.set(t, (tagMap.get(t) || 0) + 1);
    }
  }

  const tags = Array.from(tagMap.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'));

  return {
    total: visible.length,
    active: visible.filter((x) => x.status !== 'dusted').length,
    by_shelf: byShelf,
    by_status: byStatus,
    tags,
  };
}
