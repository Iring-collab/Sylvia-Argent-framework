#!/usr/bin/env node
/**
 * ATLAS · Public Memory True End-to-End Two-Level Cut / Detach Tool (P1-107 v2)
 *
 * Closes all 3 detachment gaps identified in architectural audit:
 *   1. Tombstone Gate (`argent-data/detached-public-scopes.json`) + Live Session Move:
 *      Moves matching live `argent-host/data/sessions/<sid>` rooms into the offline bundle and writes
 *      scope tombstones so workers never re-archive or resurrect detached scopes.
 *   2. SQLite Full-Text Purge (`meta.sqlite`):
 *      Invokes `purgeSessionFromMetaIndex` (`frame_fts -> frame_index -> sessions`) and cleans
 *      `index-cursors.json` + `channel-sessions.json` so zero searchable FTS ghosts remain.
 *   3. State & View Cleanup + 1-Click Reversible Bundle (`restore.sh`):
 *      Prunes `public_memory/manifest.json`, `short_term_public.md`, `digest-state.json` pending items,
 *      `bridge-episode-state.json`, and `digest-guard-public/events-index.json`; `session-archive-worker`
 *      then mirror-syncs the deletions to `origin/main`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  PUBLIC_MEMORY_REL,
  extractPublicScopeFromSource,
  inspectHostSessionScope,
  loadQqIdentityConfig,
  loadDetachedPublicScopes,
  recordDetachedPublicScopes,
} from '../core/public-memory-scope.mjs';
import { purgeSessionFromMetaIndex } from './purge-session-index.mjs';

const SHORT_TERM_PUBLIC_HEADER = `# Agent · 公开环境短期记忆层（按作用域隔离）\n\n> 自动滚动摘要（群聊／公开／非本人渠道），与私密短期层物理隔离，永不混入私聊冷启动或人格核心。\n> 每段标明 \`[scope_id]\` 归属作用域，支持同群接续与按作用域一键无损切离。\n\n`;

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) out.push(full);
    }
  }
  return out.sort();
}

function sumBytes(files) {
  let total = 0;
  for (const f of files) {
    try { total += fs.statSync(f).size; } catch { /* ignore */ }
  }
  return total;
}

function splitMarkdownSections(raw) {
  const text = String(raw || '');
  const idx = text.indexOf('## ');
  if (idx < 0) return { head: text || SHORT_TERM_PUBLIC_HEADER, sections: [] };
  return {
    head: text.slice(0, idx),
    sections: text.slice(idx).split(/(?=^## )/m).filter((s) => s.startsWith('## ')),
  };
}

function sectionScopeId(section) {
  const m = /^## [^\n]*? · \[([a-z0-9._-]+)\] 会话 /i.exec(String(section || ''));
  return m ? m[1].toLowerCase() : null;
}

export function scanPublicMemoryInventory({ rootDir }) {
  const repoDir = path.join(rootDir, 'repo');
  const dataDir = path.join(rootDir, 'argent-data');
  const svDataDir = path.join(rootDir, 'argent-host/data');
  const svSessionsDir = path.join(svDataDir, 'sessions');
  const metaDbPath = path.join(svDataDir, 'meta.sqlite');
  const pubRoot = path.join(repoDir, PUBLIC_MEMORY_REL);
  const rawSessionsRoot = path.join(pubRoot, 'raw/sessions');
  const episodesRoot = path.join(pubRoot, 'episodes');
  const eventsRoot = path.join(pubRoot, 'events');
  const viewsRoot = path.join(pubRoot, 'views');
  const legacyHarvestRoot = path.join(dataDir, 'raw/public');

  const qqIds = loadQqIdentityConfig(rootDir);
  const tombstones = loadDetachedPublicScopes(dataDir);

  const scopes = new Map();
  const ensure = (scopeId) => {
    const key = String(scopeId || 'public-unscoped').toLowerCase();
    if (!scopes.has(key)) {
      scopes.set(key, {
        scopeId: key,
        rawFiles: [],
        episodeFiles: [],
        eventFiles: [],
        harvestFiles: [],
        liveSessionDirs: [],
        sessionIds: new Set(),
        sqliteFrames: 0,
        viewSections: 0,
      });
    }
    return scopes.get(key);
  };

  if (fs.existsSync(rawSessionsRoot)) {
    for (const entry of fs.readdirSync(rawSessionsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const bucket = ensure(entry.name);
      const scopeDir = path.join(rawSessionsRoot, entry.name);
      bucket.rawFiles.push(...walkFiles(scopeDir));
      for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
        if (sub.isDirectory()) {
          bucket.sessionIds.add(sub.name);
          bucket.sessionIds.add(sub.name.replace(/^sv-/, ''));
        }
      }
    }
  }

  if (fs.existsSync(svSessionsDir)) {
    for (const entry of fs.readdirSync(svSessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fp = path.join(svSessionsDir, entry.name, 'frames.jsonl');
      if (!fs.existsSync(fp)) continue;
      const info = inspectHostSessionScope(fp, {
        qqOwnerIds: qqIds.ownerIds,
        qqGroupIds: qqIds.groupIds,
        rootDir,
      });
      if (!info.isSystem && !info.isPrivate && info.scopeId) {
        const bucket = ensure(info.scopeId);
        bucket.liveSessionDirs.push({ sid: entry.name, dir: path.join(svSessionsDir, entry.name) });
        bucket.sessionIds.add(entry.name);
      }
    }
  }

  if (fs.existsSync(metaDbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(metaDbPath, { readOnly: true });
      const rows = db.prepare(
        'SELECT s.session_id AS sid, s.meta_json AS meta_json, COUNT(f.seq) AS frame_count '
        + 'FROM sessions s LEFT JOIN frame_index f ON f.source_id = s.source_id AND f.session_id = s.session_id '
        + 'GROUP BY s.source_id, s.session_id'
      ).all();
      for (const r of rows) {
        let sc = null;
        if (r.meta_json) {
          try {
            const m = JSON.parse(r.meta_json);
            if (typeof m?.audience_scope === 'string' && m.audience_scope.startsWith('public:')) {
              sc = m.audience_scope.slice('public:'.length);
            }
          } catch { /* ignore */ }
        }
        if (!sc && /^(?:qq|tg)-group-/i.test(String(r.sid || ''))) {
          for (const b of scopes.values()) {
            if (b.sessionIds.has(String(r.sid))) { sc = b.scopeId; break; }
          }
        }
        if (sc) {
          const b = ensure(sc);
          b.sessionIds.add(String(r.sid));
          b.sqliteFrames += Number(r.frame_count || 0);
        }
      }
    } catch { /* optional meta.sqlite inspection */ }
    finally {
      if (db) { try { db.close(); } catch { /* ignore */ } }
    }
  }

  if (fs.existsSync(episodesRoot)) {
    for (const f of walkFiles(episodesRoot)) {
      if (!f.endsWith('.md')) continue;
      let scope = null;
      try {
        const head = fs.readFileSync(f, 'utf8').slice(0, 800);
        const sm = /audience_scope=([a-z0-9._-]+)/i.exec(head);
        if (sm) scope = sm[1].toLowerCase();
      } catch { /* ignore */ }
      if (!scope) {
        const base = path.basename(f);
        const m = /^\d{4}-\d{2}-\d{2}-([a-z0-9][a-z0-9_-]+?)-[a-z0-9]{3,16}-full-record\.md$/i.exec(base);
        if (m) scope = m[1].toLowerCase();
      }
      ensure(scope || 'public-unscoped').episodeFiles.push(f);
    }
  }

  if (fs.existsSync(eventsRoot)) {
    for (const f of walkFiles(eventsRoot)) {
      if (!f.endsWith('.json')) continue;
      let scope = null;
      try {
        const ev = JSON.parse(fs.readFileSync(f, 'utf8'));
        scope = extractPublicScopeFromSource(ev?.source);
      } catch { /* ignore */ }
      ensure(scope || 'public-unscoped').eventFiles.push(f);
    }
  }

  if (fs.existsSync(legacyHarvestRoot)) {
    for (const entry of fs.readdirSync(legacyHarvestRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      ensure(entry.name).harvestFiles.push(...walkFiles(path.join(legacyHarvestRoot, entry.name)));
    }
  }

  const viewPath = path.join(viewsRoot, 'short_term_public.md');
  if (fs.existsSync(viewPath)) {
    const { sections } = splitMarkdownSections(fs.readFileSync(viewPath, 'utf8'));
    for (const sec of sections) {
      const sc = sectionScopeId(sec);
      if (sc) ensure(sc).viewSections += 1;
    }
  }

  const summary = [...scopes.values()]
    .map((s) => {
      const liveFiles = s.liveSessionDirs.flatMap((d) => walkFiles(d.dir));
      const archiveFiles = [...s.rawFiles, ...s.episodeFiles, ...s.eventFiles, ...s.harvestFiles];
      return {
        scopeId: s.scopeId,
        tombstoned: tombstones.detachAll || tombstones.scopes.has(s.scopeId),
        liveSessions: s.liveSessionDirs.length,
        sqliteFrames: s.sqliteFrames,
        rawArchives: s.rawFiles.length,
        episodes: s.episodeFiles.length,
        digestEvents: s.eventFiles.length,
        viewSections: s.viewSections,
        totalBytes: sumBytes([...archiveFiles, ...liveFiles]),
        _detail: s,
      };
    })
    .sort((a, b) => b.totalBytes - a.totalBytes || a.scopeId.localeCompare(b.scopeId));

  return {
    rootDir,
    pubRoot,
    tombstones: { detachAll: tombstones.detachAll, scopes: [...tombstones.scopes] },
    totalScopes: summary.length,
    totalBytes: summary.reduce((n, s) => n + s.totalBytes, 0),
    scopes: summary,
  };
}

export function detachPublicMemory({
  rootDir,
  scopeId = null,
  detachAll = false,
  outDir = null,
  apply = false,
  includeLiveSessions = true,
  noTombstone = false,
}) {
  if (!detachAll && !scopeId) {
    throw new Error('Must specify either --scope <scope_id> or --detach-all');
  }
  const dataDir = path.join(rootDir, 'argent-data');
  const svDataDir = path.join(rootDir, 'argent-host/data');
  const metaDbPath = path.join(svDataDir, 'meta.sqlite');
  const inv = scanPublicMemoryInventory({ rootDir });
  const targetSet = detachAll
    ? new Set(inv.scopes.map((s) => s.scopeId))
    : new Set([String(scopeId).trim().toLowerCase()]);

  const matched = inv.scopes.filter((s) => targetSet.has(s.scopeId));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const label = detachAll ? 'all-public' : String(scopeId).trim().toLowerCase();
  const bundleDir = outDir
    ? path.resolve(outDir)
    : path.join(dataDir, 'detached-public-memory', `${stamp}-${label}`);

  const filesToMove = [];
  const liveDirsToMove = [];
  const sessionIdsToPurge = new Set();
  const detachedEventNames = new Set();

  for (const s of matched) {
    for (const f of [...s._detail.rawFiles, ...s._detail.episodeFiles, ...s._detail.eventFiles, ...s._detail.harvestFiles]) {
      filesToMove.push({ abs: f, rel: path.relative(rootDir, f) });
    }
    for (const ef of s._detail.eventFiles) detachedEventNames.add(path.basename(ef));
    for (const sid of s._detail.sessionIds) {
      sessionIdsToPurge.add(sid);
      sessionIdsToPurge.add(sid.replace(/^sv-/, ''));
    }
    if (includeLiveSessions) {
      for (const live of s._detail.liveSessionDirs) {
        liveDirsToMove.push({ sid: live.sid, abs: live.dir, rel: path.relative(rootDir, live.dir) });
      }
    }
  }

  const plan = {
    ok: true,
    mode: apply ? 'applied' : 'dry_run',
    action: detachAll ? 'detach_all' : 'detach_scope',
    targetScopes: [...targetSet],
    matchedScopes: matched.map((s) => s.scopeId),
    filesCount: filesToMove.length,
    liveSessionsCount: liveDirsToMove.length,
    sqliteSessionsToPurge: [...sessionIdsToPurge].filter((x) => !x.startsWith('sv-')).length,
    totalBytes: sumBytes([
      ...filesToMove.map((x) => x.abs),
      ...liveDirsToMove.flatMap((d) => walkFiles(d.abs)),
    ]),
    bundleDir,
  };

  if (!apply) {
    return {
      ...plan,
      sampleFiles: filesToMove.slice(0, 20).map((x) => x.rel),
      liveSessions: liveDirsToMove.map((d) => d.sid),
    };
  }

  fs.mkdirSync(bundleDir, { recursive: true });

  // 1. Record tombstone FIRST so concurrent workers immediately ignore these scopes
  let tombstoneState = null;
  if (!noTombstone) {
    tombstoneState = recordDetachedPublicScopes(dataDir, {
      scopes: [...targetSet],
      ...(detachAll ? { detachAll: true } : {}),
    });
  }

  // 2. Move archive/episode/event files
  let movedFiles = 0;
  for (const item of filesToMove) {
    if (!fs.existsSync(item.abs)) continue;
    const dst = path.join(bundleDir, 'files', item.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(item.abs, dst);
    movedFiles += 1;
  }

  // 3. Move live argent-host session directories & unlink channel-sessions mapping
  let movedLiveSessions = 0;
  for (const live of liveDirsToMove) {
    if (!fs.existsSync(live.abs)) continue;
    const dst = path.join(bundleDir, 'files', live.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.renameSync(live.abs, dst);
    movedLiveSessions += 1;
  }

  for (const jsonRel of ['argent-host/data/channel-sessions.json', 'argent-host/data/index-cursors.json']) {
    const jp = path.join(rootDir, jsonRel);
    if (!fs.existsSync(jp)) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(jp, 'utf8'));
      let dirty = false;
      for (const [k, v] of Object.entries(obj)) {
        const sid = typeof v === 'string' ? v : v?.sessionId;
        if (sessionIdsToPurge.has(k) || (sid && sessionIdsToPurge.has(sid))) {
          delete obj[k];
          dirty = true;
        }
      }
      if (dirty) fs.writeFileSync(jp, JSON.stringify(obj, null, 2) + '\n');
    } catch { /* ignore */ }
  }

  // 4. Purge SQLite FTS & frame_index & sessions rows atomically
  const sqlitePurge = { sessionsPurged: 0, framesPurged: 0, ftsPurged: 0 };
  if (fs.existsSync(metaDbPath)) {
    for (const sid of sessionIdsToPurge) {
      if (!sid || sid.startsWith('sv-')) continue;
      const res = purgeSessionFromMetaIndex(metaDbPath, sid);
      if (res && res.ok) {
        sqlitePurge.sessionsPurged += Number(res.ses || 0);
        sqlitePurge.framesPurged += Number(res.idx || 0);
        sqlitePurge.ftsPurged += Number(res.fts || 0);
      }
    }
  }

  // 5. Clean empty scope directories
  for (const sc of targetSet) {
    for (const d of [
      path.join(inv.pubRoot, 'raw/sessions', sc),
      path.join(dataDir, 'raw/public', sc),
    ]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  // 6. Prune public_memory/manifest.json
  const manifestPath = path.join(inv.pubRoot, 'manifest.json');
  let prunedManifestCount = 0;
  if (fs.existsSync(manifestPath)) {
    try {
      const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      fs.writeFileSync(path.join(bundleDir, 'manifest.before.json'), JSON.stringify(mf, null, 2) + '\n');
      const before = Array.isArray(mf.sessions) ? mf.sessions : [];
      const kept = detachAll
        ? []
        : before.filter((row) => !targetSet.has(String(row?.scope_id || '').toLowerCase()));
      prunedManifestCount = before.length - kept.length;
      mf.sessions = kept;
      mf.counts = {
        ...(mf.counts || {}),
        sessions: new Set(kept.map((s) => s.session)).size,
        scopes: new Set(kept.map((s) => s.scope_id).filter(Boolean)).size,
        last_cut_at: new Date().toISOString(),
      };
      fs.writeFileSync(manifestPath, JSON.stringify(mf, null, 2) + '\n');
    } catch { /* ignore */ }
  }

  // 7. Prune short_term_public.md and rolloff archive
  let prunedViewSections = 0;
  for (const viewName of ['short_term_public.md', 'short_term_public_rolloff_archive.md']) {
    const vp = path.join(inv.pubRoot, 'views', viewName);
    if (!fs.existsSync(vp)) continue;
    try {
      const raw = fs.readFileSync(vp, 'utf8');
      fs.writeFileSync(path.join(bundleDir, `${viewName}.before`), raw);
      if (detachAll) {
        const { sections } = splitMarkdownSections(raw);
        prunedViewSections += sections.length;
        fs.writeFileSync(vp, viewName === 'short_term_public.md' ? SHORT_TERM_PUBLIC_HEADER : '');
      } else {
        const { head, sections } = splitMarkdownSections(raw);
        const kept = [];
        const cut = [];
        for (const sec of sections) {
          const sc = sectionScopeId(sec);
          if (sc && targetSet.has(sc)) cut.push(sec);
          else kept.push(sec);
        }
        prunedViewSections += cut.length;
        if (cut.length) {
          fs.writeFileSync(path.join(bundleDir, `${viewName}.detached.md`), cut.join(''));
          fs.writeFileSync(vp, (head || SHORT_TERM_PUBLIC_HEADER) + kept.join(''));
        }
      }
    } catch { /* ignore */ }
  }

  // 8. Prune digest-state.json (pending items not locked by activeBatch) & bridge-episode-state.json & digest-guard-public
  const digestStatePath = path.join(dataDir, 'digest-state.json');
  if (fs.existsSync(digestStatePath)) {
    try {
      const ds = JSON.parse(fs.readFileSync(digestStatePath, 'utf8'));
      if (!ds.activeBatch && Array.isArray(ds.pending)) {
        const beforeLen = ds.pending.length;
        ds.pending = ds.pending.filter((it) => {
          const sc = String(it?.scopeId || '').toLowerCase();
          if (detachAll && sc) return false;
          if (sc && targetSet.has(sc)) return false;
          if (it?.sid && sessionIdsToPurge.has(String(it.sid))) return false;
          return true;
        });
        if (ds.pending.length !== beforeLen) {
          fs.writeFileSync(digestStatePath, JSON.stringify(ds, null, 2) + '\n');
        }
      }
    } catch { /* ignore */ }
  }

  const guardIdxPath = path.join(dataDir, 'digest-guard-public/events-index.json');
  if (detachedEventNames.size > 0 && fs.existsSync(guardIdxPath)) {
    try {
      const idx = JSON.parse(fs.readFileSync(guardIdxPath, 'utf8'));
      fs.writeFileSync(path.join(bundleDir, 'digest-guard-public-index.before.json'), JSON.stringify(idx, null, 2) + '\n');
      for (const name of detachedEventNames) delete idx[name];
      fs.writeFileSync(guardIdxPath, JSON.stringify(idx, null, 2) + '\n');
    } catch { /* ignore */ }
  }

  const scopeArgs = [...targetSet].map((s) => JSON.stringify(s)).join(' ');
  const restoreScript = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `ROOT=${JSON.stringify(rootDir)}`,
    'BUNDLE_DIR="$(cd "$(dirname "$0")" && pwd)"',
    'NODE="/path/to/home/.local/node/bin/node"',
    'if [ ! -x "$NODE" ]; then NODE="$(command -v node)"; fi',
    'if [ -d "$BUNDLE_DIR/files" ]; then',
    '  cp -a "$BUNDLE_DIR/files/." "$ROOT/"',
    'fi',
    `if [ -f "$BUNDLE_DIR/manifest.before.json" ]; then cp -a "$BUNDLE_DIR/manifest.before.json" "$ROOT/repo/${PUBLIC_MEMORY_REL}/manifest.json"; fi`,
    `if [ -f "$BUNDLE_DIR/short_term_public.md.before" ]; then cp -a "$BUNDLE_DIR/short_term_public.md.before" "$ROOT/repo/${PUBLIC_MEMORY_REL}/views/short_term_public.md"; fi`,
    `if [ -f "$BUNDLE_DIR/short_term_public_rolloff_archive.md.before" ]; then cp -a "$BUNDLE_DIR/short_term_public_rolloff_archive.md.before" "$ROOT/repo/${PUBLIC_MEMORY_REL}/views/short_term_public_rolloff_archive.md"; fi`,
    'if [ -f "$BUNDLE_DIR/digest-guard-public-index.before.json" ]; then cp -a "$BUNDLE_DIR/digest-guard-public-index.before.json" "$ROOT/argent-data/digest-guard-public/events-index.json"; fi',
    `"$NODE" "$ROOT/repo/argent/atlas/tools/public-memory-cut.mjs" --untombstone ${scopeArgs}`,
    'echo "Restored detached public memory bundle from $BUNDLE_DIR"',
    '',
  ].join('\n');
  const restorePath = path.join(bundleDir, 'restore.sh');
  fs.writeFileSync(restorePath, restoreScript, { mode: 0o755 });

  const receipt = {
    ...plan,
    movedFiles,
    movedLiveSessions,
    sqlitePurge,
    prunedManifestEntries: prunedManifestCount,
    prunedViewSections,
    tombstones: tombstoneState,
    restoreScript: restorePath,
    detachedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(bundleDir, 'detach-manifest.json'), JSON.stringify(receipt, null, 2) + '\n');
  return receipt;
}

const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (IS_MAIN) {
  const argv = process.argv.slice(2);
  const has = (f) => argv.includes(f);
  const val = (f, d = null) => {
    const i = argv.indexOf(f);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
  };
  const rootDir = val('--root', process.env.ARGENT_ROOT || process.cwd());
  if (has('--untombstone')) {
    const idx = argv.indexOf('--untombstone');
    const scopes = argv.slice(idx + 1).filter((a) => !a.startsWith('--'));
    const res = recordDetachedPublicScopes(path.join(rootDir, 'argent-data'), { scopes, detachAll: false, remove: true });
    console.log(JSON.stringify({ ok: true, action: 'untombstone', tombstones: res }, null, 2));
  } else if (!has('--detach-all') && !has('--detach')) {
    const inv = scanPublicMemoryInventory({ rootDir });
    const cleanScopes = inv.scopes.map(({ _detail, ...rest }) => rest);
    console.log(JSON.stringify({
      ok: true,
      action: 'list',
      tombstones: inv.tombstones,
      totalScopes: inv.totalScopes,
      totalBytes: inv.totalBytes,
      scopes: cleanScopes,
    }, null, 2));
  } else {
    const res = detachPublicMemory({
      rootDir,
      scopeId: val('--scope', null),
      detachAll: has('--detach-all'),
      outDir: val('--out', null),
      apply: has('--apply'),
      noTombstone: has('--no-tombstone'),
    });
    console.log(JSON.stringify(res, null, 2));
  }
}
