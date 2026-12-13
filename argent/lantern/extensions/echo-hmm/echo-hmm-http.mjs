// src/web/echo-hmm-http.mjs — ECHO-HMM 主动推理链轻量 HTTP 观测与控制路由（零第三方依赖）
//   GET  /api/echo/hmm/state[?session=<id>]  只读查看活跃会话 HMM 临时权重与 Top-1 推理链状态
//   POST /api/echo/hmm/observe               推进一轮只读观测（纯内存态，不写库）
//   POST /api/echo/hmm/reset                 清空指定会话的临时权重

import fs from 'node:fs';
import path from 'node:path';
import { openExternalReadonly } from './support/engine.mjs';

function sendJson(res, code, obj) {
  if (!res || res.writableEnded || res.headersSent) return;
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 131072) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > maxBytes) {
        try { req.destroy(); } catch {}
        reject(new Error('BODY_TOO_LARGE'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('BAD_JSON')); }
    });
    req.on('error', reject);
  });
}

export function isEchoHmmPath(pathname) {
  const p = String(pathname || '');
  return p === '/api/echo/hmm/state' || p === '/api/echo/hmm/observe' || p === '/api/echo/hmm/reset';
}

export async function handleEchoHmmHttp(req, res, pathname, deps = {}) {
  const p = String(pathname || '');
  const method = String(req.method || 'GET').toUpperCase();
  const tracker = deps.hmmTracker || globalThis.__echoHmmTracker || null;
  const dispatcher = deps.hmmDispatcher || globalThis.__hmmActiveDispatcher || null;
  const metaDbFile = deps.metaDbFile || '';

  if (p === '/api/echo/hmm/state') {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      return true;
    }
    if (!tracker || !dispatcher) {
      sendJson(res, 503, { ok: false, error: 'hmm-not-initialized' });
      return true;
    }
    let sessionId = '';
    try {
      const u = new URL(req.url, 'http://localhost');
      sessionId = String(u.searchParams.get('session') || u.searchParams.get('sessionId') || '').trim();
    } catch {}
    const trackerState = sessionId
      ? (typeof tracker.getSessionState === 'function' ? tracker.getSessionState(sessionId) : null)
      : (typeof tracker.listSessions === 'function'
        ? { sessions: tracker.listSessions() }
        : null);
    const dispatcherView = sessionId
      ? (typeof dispatcher.getWindowState === 'function' ? dispatcher.getWindowState(sessionId) : null)
      : (typeof dispatcher.listWindows === 'function'
        ? { windows: dispatcher.listWindows() }
        : null);
    sendJson(res, 200, {
      ok: true,
      sessionId: sessionId || null,
      tracker: trackerState,
      dispatcher: dispatcherView,
    });
    return true;
  }

  if (p === '/api/echo/hmm/observe') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      return true;
    }
    if (!dispatcher) {
      sendJson(res, 503, { ok: false, error: 'hmm-not-initialized' });
      return true;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch (e) {
      sendJson(res, 400, { ok: false, error: String((e && e.message) || 'bad_json') });
      return true;
    }
    const sid = String(body.sessionId || body.session || '').trim();
    const text = String(body.text || '').trim();
    if (!sid || !text) {
      sendJson(res, 400, { ok: false, error: 'sessionId and text are required' });
      return true;
    }
    let metaSt = null;
    let graphDb = null;
    try {
      if (metaDbFile && fs.existsSync(metaDbFile)) {
        metaSt = openMetaStore({ path: metaDbFile, mode: 'readonly' });
        const graphPath = process.env.SOUL_ECHO_GRAPH || path.join(path.dirname(metaDbFile), 'echo-graph.db');
        if (fs.existsSync(graphPath)) {
          graphDb = openExternalReadonly(graphPath);
        }
      }
      const out = await dispatcher.observeAndDeliver({
        sessionId: sid,
        text,
        host: String(body.host || 'native'),
        workspace: body.workspace || deps.workspace || null,
        milestone: Boolean(body.milestone),
        metaDb: metaSt ? metaSt.db : null,
        graphDb,
      });
      sendJson(res, 200, { ok: true, ...(out || {}) });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String((e && e.message) || e).slice(0, 200) });
    } finally {
      try { if (graphDb) graphDb.close(); } catch {}
      try { if (metaSt) metaSt.close(); } catch {}
    }
    return true;
  }

  if (p === '/api/echo/hmm/reset') {
    if (method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
      return true;
    }
    if (!tracker) {
      sendJson(res, 503, { ok: false, error: 'hmm-not-initialized' });
      return true;
    }
    let body = {};
    try { body = await readJsonBody(req); } catch (e) {
      sendJson(res, 400, { ok: false, error: String((e && e.message) || 'bad_json') });
      return true;
    }
    const sid = String(body.sessionId || body.session || '').trim();
    if (!sid) {
      sendJson(res, 400, { ok: false, error: 'sessionId is required' });
      return true;
    }
    const cleared = typeof tracker.resetSession === 'function' ? tracker.resetSession(sid) : false;
    if (dispatcher && typeof dispatcher.resetWindow === 'function') {
      try { dispatcher.resetWindow(sid, { reason: 'api-reset' }); } catch {}
    }
    sendJson(res, 200, { ok: true, sessionId: sid, cleared: Boolean(cleared) });
    return true;
  }

  return false;
}
