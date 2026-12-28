#!/usr/bin/env node
/**
 * BEACON Local Supervisor CLI client (zero third-party dependencies).
 * Talks strictly to http://127.0.0.1:<port> with auth.token from <data-dir>.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

function defaultDataDir() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'ARGENT', 'beacon-supervisor');
}

function sanitizeTerminalText(s) {
  return String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
}

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.BEACON_SUPERVISOR_PORT || 18925),
    dataDir: process.env.BEACON_SUPERVISOR_DATA_DIR || defaultDataDir(),
    json: false,
    tail: 100,
    ifMatch: '',
    pos: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port' && i + 1 < argv.length) opts.port = Number(argv[++i]);
    else if (a === '--data-dir' && i + 1 < argv.length) opts.dataDir = argv[++i];
    else if (a === '--tail' && i + 1 < argv.length) opts.tail = Number(argv[++i]);
    else if (a === '--if-match' && i + 1 < argv.length) opts.ifMatch = argv[++i];
    else if (a === '--json') opts.json = true;
    else opts.pos.push(a);
  }
  return opts;
}

function readToken(dataDir) {
  const p = path.join(dataDir, 'auth.token');
  if (!fs.existsSync(p)) {
    throw new Error(`auth.token not found at ${p}`);
  }
  return fs.readFileSync(p, 'utf8').trim();
}

function request(port, token, method, reqPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const headers = {
      Host: `127.0.0.1:${port}`,
      ...extraHeaders,
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
      timeout: 15000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: res.statusCode, body: JSON.parse(text) });
        } catch {
          resolve({ status: res.statusCode, body: text });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Request timed out')); });
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const [cmd, arg1, arg2] = opts.pos;
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log([
      'Usage: node ctl.mjs [--port 18925] [--data-dir <dir>] [--json] <command>',
      'Commands:',
      '  health                        Public loopback liveness probe',
      '  status                        Show all managed services and resource usage',
      '  manifest <id>                 Read full manifest (including env & policies) + sha256',
      '  start <id>                    Start or wake a service',
      '  stop <id>                     Stop a managed service tree',
      '  restart <id>                  Restart a service',
      '  unload <id>                   Trigger stop_url resource unload (without killing proxy)',
      '  logs <id> [--tail 100]        Show service logs (use _supervisor for host logs)',
      '  reload                        Hot-reload services.d/*.json and presets.json',
      '  preset <id>                   Apply a preset (e.g. daily, gaming, minimal)',
      '  create <manifest.json>        Validate & create a new service manifest',
      '  update <id> <patch.json>      Update an existing manifest preserving untouched fields',
      '  delete <id>                   Remove a service manifest and stop it',
      '  shutdown                      Gracefully stop all services and exit supervisor',
    ].join('\n'));
    return;
  }

  if (cmd === 'health') {
    const res = await request(opts.port, null, 'GET', '/health');
    console.log(JSON.stringify(res.body, null, 2));
    process.exitCode = res.status === 200 ? 0 : 1;
    return;
  }

  const token = readToken(opts.dataDir);
  let res;
  if (cmd === 'status') {
    res = await request(opts.port, token, 'GET', '/api/status');
    if (opts.json) {
      console.log(JSON.stringify(res.body, null, 2));
    } else if (res.body && res.body.ok) {
      const sum = res.body.summary || {};
      console.log(`BEACON Local Supervisor v${sanitizeTerminalText(res.body.version)} | health=${sanitizeTerminalText(res.body.health_level)} | active=${sum.active_services}/${sum.total_services} | tree_procs=${sum.total_tree_processes} | ram=${sum.total_ram_mb} MB`);
      for (const s of res.body.services || []) {
        const portInfo = s.mode === 'on_demand' ? `:${s.port}->:${s.upstream_port}` : (s.port > 0 ? `:${s.port}` : '-');
        const errPart = s.last_error ? ` err=${sanitizeTerminalText(s.last_error)}` : '';
        console.log(`  [${sanitizeTerminalText(s.state)}/${sanitizeTerminalText(s.health)}] ${sanitizeTerminalText(s.id)} (${sanitizeTerminalText(s.group)}/${sanitizeTerminalText(s.mode)}) pid=${s.pid || '-'} procs=${s.tree_process_count} ram=${s.ram_mb}MB port=${portInfo}${errPart}`);
      }
      const errMap = res.body.manifest_errors || {};
      for (const [k, v] of Object.entries(errMap)) {
        console.log(`  [MANIFEST_ERROR] ${sanitizeTerminalText(k)}: ${sanitizeTerminalText(v)}`);
      }
    } else {
      console.error(JSON.stringify(res.body, null, 2));
    }
  } else if (cmd === 'manifest' && arg1) {
    res = await request(opts.port, token, 'GET', `/api/services/${encodeURIComponent(arg1)}/manifest`);
    console.log(JSON.stringify(res.body, null, 2));
  } else if (['start', 'stop', 'restart', 'unload'].includes(cmd) && arg1) {
    res = await request(opts.port, token, 'POST', `/api/services/${encodeURIComponent(arg1)}/${cmd}`);
    console.log(JSON.stringify(res.body, null, 2));
  } else if (cmd === 'logs' && arg1) {
    res = await request(opts.port, token, 'GET', `/api/services/${encodeURIComponent(arg1)}/logs?tail=${opts.tail}`);
    if (opts.json) console.log(JSON.stringify(res.body, null, 2));
    else console.log((res.body?.lines || []).map(sanitizeTerminalText).join('\n'));
  } else if (cmd === 'reload') {
    res = await request(opts.port, token, 'POST', '/api/reload');
    console.log(JSON.stringify(res.body, null, 2));
  } else if (cmd === 'preset' && arg1) {
    res = await request(opts.port, token, 'POST', `/api/presets/${encodeURIComponent(arg1)}/apply`);
    console.log(JSON.stringify(res.body, null, 2));
  } else if ((cmd === 'create' || cmd === 'upsert') && arg1) {
    const raw = fs.readFileSync(arg1, 'utf8');
    res = await request(opts.port, token, 'POST', '/api/services', raw);
    console.log(JSON.stringify(res.body, null, 2));
  } else if (cmd === 'update' && arg1 && arg2) {
    const raw = fs.readFileSync(arg2, 'utf8');
    const hdrs = opts.ifMatch ? { 'If-Match': opts.ifMatch } : {};
    res = await request(opts.port, token, 'PUT', `/api/services/${encodeURIComponent(arg1)}`, raw, hdrs);
    console.log(JSON.stringify(res.body, null, 2));
  } else if (cmd === 'delete' && arg1) {
    res = await request(opts.port, token, 'DELETE', `/api/services/${encodeURIComponent(arg1)}`);
    console.log(JSON.stringify(res.body, null, 2));
  } else if (cmd === 'shutdown') {
    res = await request(opts.port, token, 'POST', '/api/shutdown');
    console.log(JSON.stringify(res.body, null, 2));
  } else {
    throw new Error(`Unknown command or missing argument: ${opts.pos.join(' ')}`);
  }

  if (!res || res.status >= 400 || (res.body && res.body.ok === false)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[beacon-ctl] error:', sanitizeTerminalText(err.message));
  process.exitCode = 1;
});
