// repo/argent/pulse/core/host-probes.mjs
// Single-sweep low-overhead read-only host, systemd, process, socket, SQLite & powertools probes.
// Zero third-party dependencies. Never spawns per-module redundant subprocesses.

import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let sqliteMod;
function getSqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  try {
    sqliteMod = require('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  return sqliteMod;
}

export function readJsonSafe(filePath, maxBytes = 2 * 1024 * 1024) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function readTailText(filePath, maxBytes = 128 * 1024) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const size = Math.min(st.size, maxBytes);
    const start = Math.max(0, st.size - size);
    const buf = Buffer.alloc(size);
    fd = fs.openSync(filePath, 'r');
    const n = fs.readSync(fd, buf, 0, size, start);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
}

export function readLocalSvToken(svDataDir) {
  try {
    const p = path.join(svDataDir, 'token.txt');
    const tok = fs.readFileSync(p, 'utf8').trim();
    return tok || null;
  } catch {
    return null;
  }
}

export function sha256File(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

export function statSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { exists: true, isFile: st.isFile(), isDir: st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0 };
  }
}

export function countDirFiles(dirPath, suffix = '') {
  try {
    const entries = fs.readdirSync(dirPath);
    if (!suffix) return entries.length;
    let n = 0;
    for (const e of entries) if (e.endsWith(suffix)) n += 1;
    return n;
  } catch {
    return null;
  }
}

export const TRACKED_UNITS = Object.freeze([
  'argent-host.service',
  'argent-host-sample.service',
  'argent-memory-mcp.service',
  'argent-workers.service',
  'argent-lantern.service',
  'argent-beacon.service',
  'argent-embedding.service',
  'argent-reranker.service',
  'argent-archive-catalog.service',
  'aegis-viewer.service',
  'argent-entry-gate.service',
  'argent-browser-gate.service',
  'pcshare-mount.service',
  'caddy.service',
  'working-state.service',
  'argent-atlas-governance.timer',
  'argent-atlas-governance.service',
  'argent-session-slim.timer',
  'argent-session-index.timer',
  'embedding-rebuild.timer',
  'argent-pulse-collector.timer',
]);

function parseCgroupBytesMB(raw) {
  if (!raw || raw === 'infinity' || raw === '[not set]') return null;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0 || n >= 1e15) return null;
  return Number((n / 1048576).toFixed(1));
}

export function probeSystemdUnits(unitNames = TRACKED_UNITS) {
  const units = {};
  const failedUnits = [];
  const suspiciousTimers = [];

  try {
    const props = [
      'Id', 'LoadState', 'ActiveState', 'SubState', 'MainPID', 'NRestarts',
      'MemoryCurrent', 'MemoryHigh', 'MemoryMax', 'ExecMainStartTimestamp',
      'Result', 'LastTriggerUSec', 'NextElapseUSecRealtime', 'Description',
    ];
    const args = ['show', ...unitNames, ...props.flatMap((p) => ['-p', p])];
    const out = execFileSync('systemctl', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
    const blocks = out.split(/\n\n+/);
    for (const block of blocks) {
      if (!block.trim()) continue;
      const obj = {};
      for (const line of block.split('\n')) {
        const idx = line.indexOf('=');
        if (idx <= 0) continue;
        obj[line.slice(0, idx)] = line.slice(idx + 1);
      }
      if (!obj.Id) continue;
      const pid = Number.parseInt(obj.MainPID || '0', 10);
      const startMs = obj.ExecMainStartTimestamp && obj.ExecMainStartTimestamp.trim()
        ? Date.parse(obj.ExecMainStartTimestamp)
        : NaN;
      units[obj.Id] = {
        unit: obj.Id,
        loadState: obj.LoadState || 'unknown',
        activeState: obj.ActiveState || 'unknown',
        subState: obj.SubState || 'unknown',
        pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        restarts: Number.parseInt(obj.NRestarts || '0', 10) || 0,
        rssMB: parseCgroupBytesMB(obj.MemoryCurrent),
        cgroupMemMB: parseCgroupBytesMB(obj.MemoryCurrent),
        memHighMB: parseCgroupBytesMB(obj.MemoryHigh),
        memMaxMB: parseCgroupBytesMB(obj.MemoryMax),
        activeSince: obj.ExecMainStartTimestamp || null,
        uptimeSec: Number.isFinite(startMs) && obj.ActiveState === 'active'
          ? Math.max(0, Math.floor((Date.now() - startMs) / 1000))
          : null,
        result: obj.Result || null,
        lastTrigger: obj.LastTriggerUSec || null,
        nextElapse: obj.NextElapseUSecRealtime || null,
        description: obj.Description || '',
      };
    }
  } catch { /* non-systemd or sandbox */ }

  try {
    const out = execFileSync('systemctl', ['list-units', '--failed', '--plain', '--no-legend'], {
      encoding: 'utf8', timeout: 4000,
    });
    for (const line of out.split('\n')) {
      const cols = line.trim().split(/\s+/);
      if (cols[0]) failedUnits.push({ unit: cols[0], load: cols[1] || '', active: cols[2] || '', sub: cols[3] || '' });
    }
  } catch { /* ignore */ }

  try {
    const out = execFileSync('systemctl', ['list-timers', '--all', '--plain', '--no-legend'], {
      encoding: 'utf8', timeout: 4000,
    });
    for (const line of out.split('\n')) {
      const m = line.match(/\b((?:sv|agent|dsh|argent)-[A-Za-z0-9._-]+\.timer)\b/);
      if (!m) continue;
      const timerName = m[1];
      if (/(?:fix-restart|202\d{5}|oneoff|tmp|hotfix)/i.test(timerName)) {
        suspiciousTimers.push(timerName);
      }
    }
  } catch { /* ignore */ }

  return { units, failedUnits, suspiciousTimers };
}

export function probeProcesses() {
  const list = [];
  try {
    const out = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,etimes=,args='], {
      encoding: 'utf8', timeout: 4000, maxBuffer: 4 * 1024 * 1024,
    });
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const m = trimmed.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      list.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        rssMB: Number((Number(m[3]) / 1024).toFixed(1)),
        uptimeSec: Number(m[4]),
        args: m[5],
      });
    }
  } catch { /* ignore */ }
  return list;
}

export function matchProcess(processes, pattern) {
  const hits = [];
  for (const p of processes) {
    if (typeof pattern === 'string' ? p.args.includes(pattern) : pattern.test(p.args)) {
      hits.push(p);
    }
  }
  if (!hits.length) return { running: false, count: 0, pid: null, rssMB: null, uptimeSec: null };
  const nonShell = hits.find((h) => !/\bbash\b/.test(h.args)) || hits[0];
  const totalRss = hits.reduce((s, h) => s + (h.rssMB || 0), 0);
  return {
    running: true,
    count: hits.length,
    pid: nonShell.pid,
    rssMB: Number(totalRss.toFixed(1)),
    uptimeSec: nonShell.uptimeSec,
  };
}

export function probeHostResources(rootPath = '/') {
  const cpus = os.cpus()?.length || 1;
  let load1 = null; let load5 = null; let load15 = null;
  try {
    const [l1, l5, l15] = os.loadavg();
    load1 = Number(l1.toFixed(2));
    load5 = Number(l5.toFixed(2));
    load15 = Number(l15.toFixed(2));
  } catch { /* ignore */ }

  let memTotalMB = null; let memAvailMB = null; let memUsedPct = null;
  let swapTotalMB = null; let swapFreeMB = null; let swapUsedPct = null;
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8');
    const getKb = (k) => {
      const m = txt.match(new RegExp(`^${k}:\\s+(\\d+)\\s+kB`, 'm'));
      return m ? Number(m[1]) : null;
    };
    const mt = getKb('MemTotal');
    const ma = getKb('MemAvailable');
    const st = getKb('SwapTotal');
    const sf = getKb('SwapFree');
    if (mt && ma != null) {
      memTotalMB = Math.round(mt / 1024);
      memAvailMB = Math.round(ma / 1024);
      memUsedPct = Number((((mt - ma) / mt) * 100).toFixed(1));
    }
    if (st && st > 0 && sf != null) {
      swapTotalMB = Math.round(st / 1024);
      swapFreeMB = Math.round(sf / 1024);
      swapUsedPct = Number((((st - sf) / st) * 100).toFixed(1));
    } else if (st === 0) {
      swapTotalMB = 0; swapFreeMB = 0; swapUsedPct = 0;
    }
  } catch {
    memTotalMB = Math.round(os.totalmem() / 1048576);
    memAvailMB = Math.round(os.freemem() / 1048576);
    memUsedPct = Number((((os.totalmem() - os.freemem()) / os.totalmem()) * 100).toFixed(1));
  }

  let diskTotalGB = null; let diskUsedGB = null; let diskFreeGB = null; let diskUsedPct = null;
  try {
    const out = execFileSync('df', ['-B1', '-P', rootPath], { encoding: 'utf8', timeout: 3000 });
    const lines = out.trim().split('\n');
    if (lines.length >= 2) {
      const cols = lines[lines.length - 1].trim().split(/\s+/);
      const total = Number(cols[1]);
      const used = Number(cols[2]);
      const avail = Number(cols[3]);
      if (Number.isFinite(total) && total > 0) {
        diskTotalGB = Number((total / 1073741824).toFixed(2));
        diskUsedGB = Number((used / 1073741824).toFixed(2));
        diskFreeGB = Number((avail / 1073741824).toFixed(2));
        diskUsedPct = Number(((used / total) * 100).toFixed(1));
      }
    }
  } catch { /* ignore */ }

  return {
    hostname: os.hostname(),
    uptimeSec: Math.floor(os.uptime()),
    cpus,
    load1,
    load5,
    load15,
    memTotalMB,
    memAvailMB,
    memUsedPct,
    swapTotalMB,
    swapFreeMB,
    swapUsedPct,
    diskTotalGB,
    diskUsedGB,
    diskFreeGB,
    diskUsedPct,
  };
}

export function probeUnixSocket(sockPath, timeoutMs = 1500) {
  return new Promise((resolve) => {
    try {
      if (!fs.existsSync(sockPath)) {
        resolve({ state: 'absent', listening: false });
        return;
      }
    } catch (err) {
      resolve({ state: 'unreachable', listening: false, error: err?.code || 'stat_error' });
      return;
    }
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    const sock = net.createConnection({ path: sockPath });
    const timer = setTimeout(() => {
      try { sock.destroy(); } catch { /* ignore */ }
      done({ state: 'timeout', listening: false });
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      try { sock.end(); } catch { /* ignore */ }
      done({ state: 'listening', listening: true });
    });
    sock.once('error', (err) => {
      clearTimeout(timer);
      done({ state: 'unreachable', listening: false, error: err?.code || 'connect_error' });
    });
  });
}

export function probeLocalJson(urlStr, timeoutMs = 2000, extraHeaders = {}) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch {
      resolve({ ok: false, status: 0, data: null, error: 'invalid_url' });
      return;
    }
    const t0 = Date.now();
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port || 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: { Accept: 'application/json', ...(extraHeaders || {}) },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
        if (bytes <= 512 * 1024) chunks.push(c);
      });
      res.on('end', () => {
        const latencyMs = Date.now() - t0;
        const body = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = JSON.parse(body); } catch { data = null; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, latencyMs, data });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, status: 0, data: null, error: 'timeout' });
    });
    req.on('error', (err) => {
      resolve({ ok: false, status: 0, data: null, error: err?.code || 'request_error' });
    });
    req.end();
  });
}

const MODEL_PRICE_HINTS = [
  { match: 'deepseek-v4-pro', input: 1.5, cacheRead: 0.15, output: 6.0 },
  { match: 'deepseek-v4.1-flash', input: 0.28, cacheRead: 0.028, output: 0.42 },
  { match: 'deepseek-flash', input: 0.28, cacheRead: 0.028, output: 0.42 },
  { match: 'deepseek', input: 0.28, cacheRead: 0.028, output: 0.42 },
  { match: 'gemini-4-argon', input: 4.0, cacheRead: 0.4, output: 20.0 },
  { match: 'gemini-4-carbon', input: 4.0, cacheRead: 0.4, output: 20.0 },
  { match: 'gemini-4-neon', input: 3.0, cacheRead: 0.3, output: 15.0 },
  { match: 'gemini-4-hydrogen', input: 1.5, cacheRead: 0.15, output: 7.5 },
  { match: 'gemini-3.5-pro', input: 2.0, cacheRead: 0.2, output: 12.0 },
  { match: 'gemini-3', input: 0.75, cacheRead: 0.075, output: 3.75 },
  { match: 'gpt-6', input: 2.5, cacheRead: 0.25, output: 10.0 },
  { match: 'hy4flash-free', input: 0, cacheRead: 0, output: 0 },
  { match: 'free', input: 0, cacheRead: 0, output: 0 },
];

function estimateCostUsd(model, input, cacheRead, output) {
  const lower = String(model || '').toLowerCase();
  const tier = MODEL_PRICE_HINTS.find((t) => lower.includes(t.match)) || { input: 0.5, cacheRead: 0.05, output: 2.0 };
  const cr = Math.min(input, Math.max(0, cacheRead));
  const uncached = Math.max(0, input - cr);
  const actual = (uncached * tier.input + cr * tier.cacheRead + output * tier.output) / 1e6;
  const saved = (cr * Math.max(0, tier.input - tier.cacheRead)) / 1e6;
  return { actual, saved };
}

function percentile(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}

export function readPowertoolsWindow(svDataDir, { nowMs = Date.now(), windowHours = 24, maxTailBytes = 2.5 * 1024 * 1024 } = {}) {
  const ptDir = path.join(svDataDir, 'powertools');
  const empty = {
    available: false,
    requests24h: 0,
    ok24h: 0,
    error24h: 0,
    aborted24h: 0,
    errorRatePct24h: 0,
    inputTokens24h: 0,
    outputTokens24h: 0,
    cacheReadTokens24h: 0,
    cacheWriteTokens24h: 0,
    kvCacheHitPct24h: null,
    cacheDrops24h: 0,
    latencyP50Ms: null,
    latencyP95Ms: null,
    estimatedUsd24h: 0,
    estimatedSavedUsd24h: 0,
    byModel: [],
    bySource: {},
  };
  let files = [];
  try {
    files = fs.readdirSync(ptDir)
      .filter((f) => /^requests-\d{6}\.jsonl$/.test(f))
      .sort()
      .reverse()
      .slice(0, 2);
  } catch {
    return empty;
  }
  if (!files.length) return empty;

  const cutoff = nowMs - windowHours * 3600_000;
  const latencies = [];
  const modelMap = new Map();
  const sourceMap = {};
  let reqs = 0; let ok = 0; let err = 0; let aborted = 0;
  let inTok = 0; let outTok = 0; let crTok = 0; let cwTok = 0;
  let hitInBase = 0; let hitCrBase = 0; let cacheDrops = 0;
  let usdTotal = 0; let usdSaved = 0;

  for (const fname of files) {
    const tail = readTailText(path.join(ptDir, fname), maxTailBytes);
    if (!tail) continue;
    const lines = tail.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i].trim();
      if (!ln || ln[0] !== '{') continue;
      let o;
      try { o = JSON.parse(ln); } catch { continue; }
      const ts = Number(o.ts);
      if (!Number.isFinite(ts) || ts < cutoff || ts > nowMs + 60_000) continue;
      reqs += 1;
      const st = String(o.status || '');
      if (st === 'ok') ok += 1;
      else if (st === 'aborted') aborted += 1;
      else err += 1;

      const inp = Number(o.inputTokens) || 0;
      const out = Number(o.outputTokens) || 0;
      const cr = Number(o.cacheReadTokens) || 0;
      const cw = Number(o.cacheWriteTokens) || 0;
      inTok += inp; outTok += out; crTok += cr; cwTok += cw;
      if (inp > 0 && o.cacheReadTokens != null) {
        hitInBase += inp;
        hitCrBase += Math.min(inp, cr);
      }
      if (o.cacheDrop === true) cacheDrops += 1;
      if (typeof o.latencyMs === 'number' && Number.isFinite(o.latencyMs) && o.latencyMs > 0) {
        latencies.push(o.latencyMs);
      }
      const { actual, saved } = estimateCostUsd(o.model, inp, cr, out);
      usdTotal += actual;
      usdSaved += saved;

      const mKey = `${o.provider || 'unknown'}/${o.model || 'unknown'}`;
      let mEntry = modelMap.get(mKey);
      if (!mEntry) {
        mEntry = { route: mKey, provider: o.provider || 'unknown', model: o.model || 'unknown', requests: 0, errors: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, usd: 0, latencies: [] };
        modelMap.set(mKey, mEntry);
      }
      mEntry.requests += 1;
      if (st !== 'ok' && st !== 'aborted') mEntry.errors += 1;
      mEntry.inputTokens += inp;
      mEntry.cacheReadTokens += cr;
      mEntry.outputTokens += out;
      mEntry.usd += actual;
      if (typeof o.latencyMs === 'number' && o.latencyMs > 0) mEntry.latencies.push(o.latencyMs);

      const src = classifySessionSource(o.sessionId, o.source);
      if (!sourceMap[src]) sourceMap[src] = { requests: 0, inputTokens: 0, outputTokens: 0, usd: 0 };
      sourceMap[src].requests += 1;
      sourceMap[src].inputTokens += inp;
      sourceMap[src].outputTokens += out;
      sourceMap[src].usd += actual;
    }
  }

  latencies.sort((a, b) => a - b);
  const byModel = [...modelMap.values()]
    .map((m) => {
      m.latencies.sort((a, b) => a - b);
      return {
        route: m.route,
        provider: m.provider,
        model: m.model,
        requests: m.requests,
        errors: m.errors,
        errorRatePct: m.requests > 0 ? Number(((m.errors / m.requests) * 100).toFixed(1)) : 0,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        outputTokens: m.outputTokens,
        kvHitPct: m.inputTokens > 0 ? Number(((Math.min(m.inputTokens, m.cacheReadTokens) / m.inputTokens) * 100).toFixed(1)) : null,
        latencyP50Ms: percentile(m.latencies, 50),
        estimatedUsd: Number(m.usd.toFixed(4)),
      };
    })
    .sort((a, b) => b.requests - a.requests)
    .slice(0, 12);

  for (const k of Object.keys(sourceMap)) {
    sourceMap[k].usd = Number(sourceMap[k].usd.toFixed(4));
  }

  return {
    available: true,
    requests24h: reqs,
    ok24h: ok,
    error24h: err,
    aborted24h: aborted,
    errorRatePct24h: reqs > 0 ? Number(((err / reqs) * 100).toFixed(1)) : 0,
    inputTokens24h: inTok,
    outputTokens24h: outTok,
    cacheReadTokens24h: crTok,
    cacheWriteTokens24h: cwTok,
    kvCacheHitPct24h: hitInBase > 0 ? Number(((hitCrBase / hitInBase) * 100).toFixed(1)) : null,
    cacheDrops24h: cacheDrops,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    estimatedUsd24h: Number(usdTotal.toFixed(4)),
    estimatedSavedUsd24h: Number(usdSaved.toFixed(4)),
    byModel,
    bySource: sourceMap,
  };
}

function classifySessionSource(sessionId, rawSource) {
  const sid = String(sessionId || '');
  if (/^relay[-_]/i.test(sid)) return 'relay';
  if (/^digest[-_]/i.test(sid)) return 'digest';
  if (/^(?:wake|self-wake|volition|aoi)[-_]/i.test(sid)) return 'volition';
  if (/^qq[-_]/i.test(sid)) return 'qq';
  if (/^tg[-_]/i.test(sid)) return 'telegram';
  if (/^sub[-_]|delegate/i.test(sid)) return 'subagent';
  return rawSource === 'harness' ? 'chat' : String(rawSource || 'other');
}

export function readRelayDbStats(relayDbPath, nowMs = Date.now()) {
  const sq = getSqlite();
  if (!sq || !statSafe(relayDbPath).isFile) return { state: 'absent', messages: 0, pending: 0, delivery: {}, oldestPendingAgeSec: null, handled24h: 0 };
  let db = null;
  try {
    db = new sq.DatabaseSync(relayDbPath, { readOnly: true, timeout: 3000 });
    const total = db.prepare('SELECT COUNT(*) AS c FROM message').get().c;
    const rows = db.prepare('SELECT state, COUNT(*) AS c FROM delivery GROUP BY state').all();
    const delivery = {};
    for (const r of rows) delivery[r.state] = r.c;
    // 2026-12-11：待处理按「卡片」（message）计数，不按 delivery 行计数。
    // 一条消息发给多个收件人会产生多条 delivery，但界面上只出一张卡；
    // 按行数会出现「显示 5、只看到 4」的错位。与 argent-host 面板口径保持一致。
    const pending = db
      .prepare(
        `SELECT COUNT(DISTINCT d.message_id) AS c FROM delivery d
           JOIN message m ON m.id = d.message_id
          WHERE d.state = 'pending'
            AND (m.deleted_at IS NULL OR m.deleted_at = '')`,
      )
      .get().c;

    let oldestPendingAgeSec = null;
    let pendingHeadless = 0;
    let oldestPendingHeadlessSec = null;
    let pendingWaitingHuman = 0;
    if (pending > 0) {
      const oldest = db.prepare(
        `SELECT MIN(m.created_at_server) AS oldest
         FROM delivery d JOIN message m ON m.id = d.message_id
         WHERE d.state = 'pending' AND (m.deleted_at IS NULL OR m.deleted_at = '')`,
      ).get();
      if (oldest && oldest.oldest) {
        const ms = Date.parse(oldest.oldest);
        if (Number.isFinite(ms)) oldestPendingAgeSec = Math.max(0, Math.round((nowMs - ms) / 1000));
      }
      // split actionable daemon-consumed headless pending vs human-waiting (production/session/desktop)
      const hd = db.prepare(
        `SELECT COUNT(DISTINCT d.message_id) AS c, MIN(m.created_at_server) AS oldest
         FROM delivery d JOIN message m ON m.id = d.message_id
         WHERE d.state = 'pending'
           AND (m.deleted_at IS NULL OR m.deleted_at = '')
           AND d.recipient IN ('argent-host', 'host')
           AND COALESCE(m.handling, '') != 'none'
           AND COALESCE(d.scope, m.execution_scope, 'headless') IN ('headless', 'legacy', '')`,
      ).get();
      pendingHeadless = Number(hd?.c || 0);
      if (pendingHeadless > 0 && hd?.oldest) {
        const ms = Date.parse(hd.oldest);
        if (Number.isFinite(ms)) oldestPendingHeadlessSec = Math.max(0, Math.round((nowMs - ms) / 1000));
      }
      pendingWaitingHuman = Math.max(0, pending - pendingHeadless);
    }
    const sinceIso = new Date(nowMs - 86400_000).toISOString();
    const h24 = db.prepare(`SELECT COUNT(*) AS c FROM delivery WHERE state = 'handled' AND handled_at >= ?`).get(sinceIso).c;
    const d24 = db.prepare(`SELECT COUNT(*) AS c FROM delivery WHERE state = 'discarded' AND handled_at >= ?`).get(sinceIso).c;
    return {
      state: 'ok',
      messages: total,
      pending,
      pendingHeadless,
      pendingWaitingHuman,
      delivery,
      oldestPendingAgeSec,
      oldestPendingHeadlessSec,
      handled24h: h24,
      discarded24h: d24,
    };
  } catch (err) {
    return { state: 'unreadable', error: err?.code || 'sqlite_error', messages: 0, pending: 0, delivery: {}, oldestPendingAgeSec: null, handled24h: 0 };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

export function readInterconnectDb(interconnectDbPath, nowMs = Date.now(), retiredIds = []) {
  const explicitlyRetired = new Set(retiredIds);
  const sq = getSqlite();
  if (!sq || !statSafe(interconnectDbPath).isFile) return { available: false, endpoints: [], retiredEndpoints: [], jobs: {} };
  let db = null;
  try {
    db = new sq.DatabaseSync(interconnectDbPath, { readOnly: true, timeout: 3000 });
    const hbRows = db.prepare('SELECT endpoint, state, accepting_tasks, host, plugin_version, updated_at FROM heartbeat ORDER BY endpoint ASC').all();
    const nowSec = Math.floor(nowMs / 1000);
    const endpoints = [];
    const retiredEndpoints = [];
    for (const r of hbRows) {
      const ageSeconds = Number.isFinite(Number(r.updated_at)) ? Math.max(0, nowSec - Number(r.updated_at)) : null;
      const online = r.state === 'online' && ageSeconds !== null && ageSeconds <= 300;
      const item = {
        endpoint: r.endpoint,
        state: online ? 'online' : 'offline',
        online,
        acceptingTasks: Boolean(r.accepting_tasks),
        host: r.host || null,
        pluginVersion: r.plugin_version || null,
        ageSeconds,
      };
      if (explicitlyRetired.has(r.endpoint)) {
        retiredEndpoints.push(item);
      } else {
        endpoints.push(item);
      }
    }
    const jobs = {};
    try {
      const jRows = db.prepare('SELECT state, COUNT(*) AS c FROM job GROUP BY state').all();
      for (const r of jRows) jobs[r.state] = r.c;
    } catch { /* table may not exist */ }
    return { available: true, endpoints, retiredEndpoints, jobs };
  } catch {
    return { available: false, endpoints: [], retiredEndpoints: [], jobs: {} };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

export function readVaultDbStats(vaultDbPath) {
  const sq = getSqlite();
  if (!sq || !statSafe(vaultDbPath).isFile) return null;
  let db = null;
  try {
    db = new sq.DatabaseSync(vaultDbPath, { readOnly: true, timeout: 3000 });
    const rec = db.prepare('SELECT COUNT(*) AS records, COALESCE(SUM(bytes), 0) AS rawBytes FROM records').get();
    const sh = db.prepare('SELECT COUNT(*) AS shards, COALESCE(SUM(compressed_bytes), 0) AS compBytes FROM shards').get();
    return {
      records: rec.records || 0,
      rawMB: Number(((rec.rawBytes || 0) / 1048576).toFixed(2)),
      shards: sh.shards || 0,
      compressedMB: Number(((sh.compBytes || 0) / 1048576).toFixed(2)),
    };
  } catch {
    return null;
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

export function readDejavuDbStats(dejavuDbPath) {
  const sq = getSqlite();
  if (!sq || !statSafe(dejavuDbPath).isFile) return null;
  let db = null;
  try {
    db = new sq.DatabaseSync(dejavuDbPath, { readOnly: true, timeout: 3000 });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    let cards = null;
    for (const candidate of ['belief_cards', 'cards', 'memories']) {
      if (tables.includes(candidate)) {
        cards = db.prepare(`SELECT COUNT(*) AS c FROM "${candidate}"`).get().c;
        break;
      }
    }
    return { exists: true, sizeKB: Math.round(statSafe(dejavuDbPath).size / 1024), cards, tablesCount: tables.length };
  } catch {
    return { exists: true, sizeKB: Math.round(statSafe(dejavuDbPath).size / 1024), cards: null };
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

export function readBackupStatus(dataDir, nowMs = Date.now(), thresholds = {}) {
  const cosAgeWarn = thresholds.cosAgeWarnSec || 26 * 3600;
  const pcAgeWarn = thresholds.pcBackupAgeWarnSec || 36 * 3600;

  // 1. COS
  const cosEnvExists = statSafe(path.join(dataDir, 'secrets', 'cos.env')).isFile;
  const logPath = path.join(dataDir, 'upload-worker.log');
  const pidPath = path.join(dataDir, 'upload-worker.pid');
  let workerAlive = false;
  try {
    const pid = Number.parseInt(fs.readFileSync(pidPath, 'utf8').trim(), 10);
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); workerAlive = true; } catch (e) { workerAlive = e?.code === 'EPERM'; }
    }
  } catch { /* ignore */ }

  let lastRunAt = null; let exitCode = null; let stats = null;
  const tail = readTailText(logPath, 65536);
  if (tail) {
    const lines = tail.split(/\r?\n/).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const m = lines[i].match(/^(\S+)\s+run-done\s+exit\s+(\d+)\s+\S+\s+(\{.*)$/);
      if (m) {
        lastRunAt = m[1]; exitCode = Number(m[2]);
        try { stats = JSON.parse(m[3]); } catch {
          const pick = (k) => { const h = m[3].match(new RegExp(`"${k}"\\s*:\\s*(-?\\d+)`)); return h ? Number(h[1]) : null; };
          stats = { already_done: pick('already_done'), uploaded: pick('uploaded'), failed: pick('failed'), conflicts: pick('conflicts'), bytes: pick('bytes'), planned: pick('planned') };
        }
        break;
      }
    }
  }
  const cosLastMs = lastRunAt ? Date.parse(lastRunAt) : NaN;
  const cosAge = Number.isFinite(cosLastMs) ? Math.max(0, Math.round((nowMs - cosLastMs) / 1000)) : null;
  const alreadyDone = stats?.already_done ?? null;
  const uploaded = stats?.uploaded ?? null;
  const failed = stats?.failed ?? null;
  const totalObjects = (alreadyDone != null || uploaded != null) ? ((alreadyDone || 0) + (uploaded || 0)) : null;

  let cosHealth = 'unobserved';
  let cosState = 'unconfigured';
  if (!cosEnvExists && !lastRunAt && !workerAlive) { cosHealth = 'unobserved'; cosState = 'unconfigured'; }
  else if ((exitCode !== null && exitCode !== 0) || (failed !== null && failed > 0)) { cosHealth = 'attention'; cosState = 'error'; }
  else if (!workerAlive) { cosHealth = 'attention'; cosState = 'worker_stopped'; }
  else if (cosAge !== null && cosAge > cosAgeWarn) { cosHealth = 'behind'; cosState = 'stale'; }
  else { cosHealth = 'ok'; cosState = 'ok'; }

  const cos = {
    health: cosHealth,
    state: cosState,
    configured: cosEnvExists,
    workerAlive,
    lastRunAt,
    ageSeconds: cosAge,
    exitCode,
    alreadyDone,
    uploaded,
    failed,
    conflicts: stats?.conflicts ?? null,
    bytes: stats?.bytes ?? null,
    totalObjects,
  };

  // 2. PC local disaster backup
  const pcRaw = readJsonSafe(path.join(dataDir, 'pc-disaster-backup-status.json'));
  let pc = { health: 'unobserved', state: 'missing', ok: null, verified: null, completedAt: null, ageSeconds: null, totalBytes: null, archiveCount: null, archives: [], error: null };
  if (pcRaw) {
    const completedAt = pcRaw.completedAt || pcRaw.failedAt || null;
    const compMs = completedAt ? Date.parse(completedAt) : NaN;
    const ageSeconds = Number.isFinite(compMs) ? Math.max(0, Math.round((nowMs - compMs) / 1000)) : null;
    const rawArch = pcRaw.archives && typeof pcRaw.archives === 'object' ? pcRaw.archives : {};
    const archives = Object.entries(rawArch).filter(([, v]) => v && typeof v === 'object').map(([name, v]) => ({ name: path.basename(name), bytes: Number(v.bytes) || 0 }));
    const totalBytes = archives.length ? archives.reduce((s, a) => s + a.bytes, 0) : null;
    let pcHealth = 'ok'; let pcState = 'ok';
    if (pcRaw.ok === false || pcRaw.verified === false) { pcHealth = 'attention'; pcState = 'failed'; }
    else if (ageSeconds !== null && ageSeconds > pcAgeWarn) { pcHealth = 'behind'; pcState = 'stale'; }
    pc = {
      health: pcHealth,
      state: pcState,
      ok: typeof pcRaw.ok === 'boolean' ? pcRaw.ok : null,
      verified: typeof pcRaw.verified === 'boolean' ? pcRaw.verified : null,
      stamp: pcRaw.stamp || null,
      completedAt,
      ageSeconds,
      elapsedSec: Number.isFinite(Number(pcRaw.elapsedSec)) ? Number(pcRaw.elapsedSec) : null,
      repoCommit: pcRaw.repoCommit || null,
      atlasEvents: Number.isFinite(Number(pcRaw.atlasEvents)) ? Number(pcRaw.atlasEvents) : null,
      hostSessions: Number.isFinite(Number(pcRaw.hostSessions)) ? Number(pcRaw.hostSessions) : null,
      archiveCount: archives.length || null,
      totalBytes,
      archives,
      error: pcRaw.error || null,
    };
  }

  return { cos, pc };
}
