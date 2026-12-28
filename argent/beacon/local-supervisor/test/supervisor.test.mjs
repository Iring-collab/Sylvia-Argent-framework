import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function httpReq({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const hdrs = { Host: `127.0.0.1:${port}`, ...headers };
    if (payload !== null && !hdrs['Content-Length']) {
      hdrs['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: hdrs,
      timeout: 15000,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitUntil(fn, timeoutMs = 15000, intervalMs = 120) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ''}`);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('BEACON Local Supervisor v1.2.0 hardened E2E & concurrency regression suite', { timeout: 120000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beacon-sup-r3-'));
  const testExePath = path.join(tmpDir, 'BeaconSupervisor.test.exe');
  const dataDir = path.join(tmpDir, 'data');
  const servicesDir = path.join(dataDir, 'services.d');
  fs.mkdirSync(servicesDir, { recursive: true });

  // 1. Compile into isolated temp exe (never overwrites dist/)
  execFileSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(ROOT, 'build.ps1'),
    '-OutPath', testExePath,
  ], { stdio: 'pipe' });
  assert.ok(fs.existsSync(testExePath), 'Isolated test binary should compile cleanly');

  const ctrlPort = await getFreePort();
  const treePort = await getFreePort();
  const onDemandListenPort = await getFreePort();
  const onDemandListenPort2 = await getFreePort();
  const onDemandUpstreamPort = await getFreePort();
  const redirectPort = await getFreePort();
  const dynamicPort = await getFreePort();

  // Redirect trap server (local 302 -> cloud metadata IP) to verify AllowAutoRedirect=false
  const redirectTrap = http.createServer((req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  await new Promise((r) => redirectTrap.listen(redirectPort, '127.0.0.1', r));

  // Script 1: parent spawns grandchild immediately + emits an overlong 20KB single line (tests bounded reader)
  const treeScript = path.join(tmpDir, 'tree-svc.mjs');
  const grandchildPidFile = path.join(tmpDir, 'grandchild.pid');
  fs.writeFileSync(treeScript, `
    import fs from 'node:fs';
    import http from 'node:http';
    import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 10000)'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(${JSON.stringify(grandchildPidFile)}, String(child.pid));
    console.log('tree-svc-ready env=' + (process.env.KEEP_THIS_ENV || '') + ' child=' + child.pid);
    console.log('LONG:' + 'A'.repeat(20000));
    http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pid: process.pid, childPid: child.pid, env: process.env.KEEP_THIS_ENV || '' }));
    }).listen(${treePort}, '127.0.0.1');
  `);

  // Script 2: on-demand HTTP server counting boot count
  const odBootCountFile = path.join(tmpDir, 'od-boots.txt');
  const onDemandScript = path.join(tmpDir, 'ondemand-svc.mjs');
  fs.writeFileSync(onDemandScript, `
    import fs from 'node:fs';
    import http from 'node:http';
    fs.appendFileSync(${JSON.stringify(odBootCountFile)}, process.pid + '\\n');
    http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('hello-from-ondemand:' + process.pid);
    }).listen(${onDemandUpstreamPort}, '127.0.0.1');
  `);

  // Script 3: scheduled job in ai-heavy group
  const schedOutFile = path.join(tmpDir, 'sched-runs.txt');
  const schedScript = path.join(tmpDir, 'sched-svc.mjs');
  fs.writeFileSync(schedScript, `
    import fs from 'node:fs';
    fs.appendFileSync(${JSON.stringify(schedOutFile)}, 'run\\n');
    console.log('scheduled-job-ran');
  `);

  // Initial manifests
  fs.writeFileSync(path.join(servicesDir, 'tree-svc.json'), JSON.stringify({
    id: 'tree-svc',
    name: 'Tree Test Service',
    group: 'core',
    enabled: true,
    mode: 'always',
    command: process.execPath,
    args: [treeScript],
    env: { KEEP_THIS_ENV: 'silver-dragon-env' },
    port: treePort,
    health_url: `http://127.0.0.1:${treePort}/`,
    health_interval_sec: 3,
    restart_policy: 'always',
    max_restarts: 7,
    adopt_existing: false,
  }, null, 2));

  fs.writeFileSync(path.join(servicesDir, 'ondemand-svc.json'), JSON.stringify({
    id: 'ondemand-svc',
    name: 'OnDemand Fast-Idle Test',
    group: 'ai-heavy',
    enabled: true,
    mode: 'on_demand',
    command: process.execPath,
    args: [onDemandScript],
    port: onDemandListenPort,
    upstream_port: onDemandUpstreamPort,
    idle_stop_min: 1,
    idle_stop_sec: 2,
    startup_timeout_sec: 15,
    adopt_existing: false,
  }, null, 2));

  fs.writeFileSync(path.join(servicesDir, 'sched-svc.json'), JSON.stringify({
    id: 'sched-svc',
    name: 'Scheduled Test Service',
    group: 'ai-heavy',
    enabled: true,
    mode: 'scheduled',
    command: process.execPath,
    args: [schedScript],
    schedule_interval_sec: 5,
    restart_policy: 'never',
  }, null, 2));

  fs.writeFileSync(path.join(servicesDir, 'redirect-svc.json'), JSON.stringify({
    id: 'redirect-svc',
    name: 'Redirect SSRF Probe Test',
    group: 'core',
    enabled: true,
    mode: 'always',
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{}, 10000)'],
    health_url: `http://127.0.0.1:${redirectPort}/`,
    health_interval_sec: 3,
    adopt_existing: false,
  }, null, 2));

  // Instant-exit crash service (tests publish-before-StartMonitoring: fast 0ms exit MUST trigger restart & circuit breaker!)
  fs.writeFileSync(path.join(servicesDir, 'crash-svc.json'), JSON.stringify({
    id: 'crash-svc',
    name: 'Instant Exit Circuit Breaker Test',
    group: 'core',
    enabled: false,
    mode: 'always',
    command: process.execPath,
    args: ['-e', 'process.exit(2)'],
    restart_policy: 'on_failure',
    max_restarts: 2,
    restart_window_sec: 60,
    adopt_existing: false,
  }, null, 2));

  const sup = spawn(testExePath, ['--data-dir', dataDir, '--port', String(ctrlPort), '--no-tray'], {
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    // 2. Public /health + CSP + zero cookies
    const health = await waitUntil(async () => {
      const r = await httpReq({ port: ctrlPort, reqPath: '/health' });
      return r.status === 200 && r.json?.ok ? r : null;
    });
    assert.equal(health.json.service, 'beacon-local-supervisor');
    assert.equal(health.json.data_dir, undefined);
    assert.ok((health.headers['content-security-policy'] || '').includes("script-src 'self'"));

    const token = fs.readFileSync(path.join(dataDir, 'auth.token'), 'utf8').trim();
    assert.match(token, /^[0-9a-f]{64}$/);
    const authHdr = { Authorization: `Bearer ${token}` };

    // 3. AEGIS security & zero-cookie cross-port isolation
    assert.equal((await httpReq({ port: ctrlPort, reqPath: '/api/status' })).status, 401);
    assert.equal((await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: { ...authHdr, Host: 'evil.local:18925' } })).status, 403);
    assert.equal((await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: { ...authHdr, Origin: 'https://evil.example' } })).status, 403);

    const loginResp = await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/auth/login', body: { token } });
    assert.equal(loginResp.status, 200);
    assert.equal(loginResp.headers['set-cookie'], undefined, 'Must NEVER issue cookies');
    const sessHdr = { 'X-Beacon-Session': loginResp.json.session_token };
    assert.equal((await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: sessHdr })).status, 200);

    // Reject reserved names, traversal, unknown keys, invalid cwd, .bat/.com, NUL in env, non-loopback health_url
    for (const badBody of [
      { id: '../escape', command: process.execPath },
      { id: 'con', command: process.execPath },
      { id: 'nul', command: process.execPath },
      { id: 'bad-unknown', command: process.execPath, unknown_extra_key: 123 },
      { id: 'bad-cwd', command: process.execPath, cwd: 'Z:\\definitely-does-not-exist-99999' },
      { id: 'bad-bat', command: 'C:\\Windows\\System32\\foo.bat' },
      { id: 'bad-com', command: 'C:\\Windows\\System32\\more.com' },
      { id: 'bad-env-nul', command: process.execPath, env: { A: 'bad\u0000val' } },
      { id: 'bad-ssrf', command: process.execPath, health_url: 'http://169.254.169.254/' },
    ]) {
      const r = await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/services', headers: authHdr, body: badBody });
      assert.equal(r.status, 400, `Expected 400 for invalid manifest: ${JSON.stringify(badBody)}`);
    }

    // Duplicate POST for existing ID must return 409 Conflict (never overwrite!)
    const dupPost = await httpReq({
      port: ctrlPort,
      method: 'POST',
      reqPath: '/api/services',
      headers: authHdr,
      body: { id: 'tree-svc', command: process.execPath },
    });
    assert.equal(dupPost.status, 409, 'Duplicate POST for existing service must return 409');

    // 4. Verify redirect SSRF trap is rejected
    await waitUntil(async () => {
      const r = await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: authHdr });
      const s = r.json.services.find((x) => x.id === 'redirect-svc');
      return s && s.state === 'running' && s.health === 'unhealthy';
    }, 10000);

    // 5. Verify tree-svc atomic Job Object binding + bounded log truncation
    const treeSnap = await waitUntil(async () => {
      const r = await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: authHdr });
      const s = r.json.services.find((x) => x.id === 'tree-svc');
      return s && s.state === 'running' && s.health === 'healthy' && s.tree_process_count >= 2 ? s : null;
    });
    const origPid = treeSnap.pid;
    const grandchildPid = Number(fs.readFileSync(grandchildPidFile, 'utf8').trim());
    assert.ok(isPidAlive(origPid) && isPidAlive(grandchildPid));

    const longLine = await waitUntil(async () => {
      const treeLogs = await httpReq({ port: ctrlPort, reqPath: '/api/services/tree-svc/logs?tail=50', headers: authHdr });
      return (treeLogs.json?.lines || []).find((l) => l.includes('LONG:AAAA'));
    }, 5000);
    assert.ok(longLine && longLine.includes('...[truncated]') && longLine.length < 4300, 'Overlong stdout line must be truncated boundedly');

    // 6. P0-4 strict optimistic locking: 428 missing If-Match, concurrent same-version PUT => exactly ONE 200 + ONE 409!
    const missingPre = await httpReq({
      port: ctrlPort,
      method: 'PUT',
      reqPath: '/api/services/tree-svc',
      headers: authHdr,
      body: { name: 'Missing Precondition' },
    });
    assert.equal(missingPre.status, 428, 'PUT without If-Match/expected_sha256 must return 428');

    const fullM = await httpReq({ port: ctrlPort, reqPath: '/api/services/tree-svc/manifest', headers: authHdr });
    assert.equal(fullM.status, 200);
    const sha = fullM.json.manifest_sha256;

    const [putA, putB] = await Promise.all([
      httpReq({ port: ctrlPort, method: 'PUT', reqPath: '/api/services/tree-svc', headers: { ...authHdr, 'If-Match': sha }, body: { name: "Concurrent A 'Quotes'" } }),
      httpReq({ port: ctrlPort, method: 'PUT', reqPath: '/api/services/tree-svc', headers: { ...authHdr, 'If-Match': sha }, body: { name: "Concurrent B 'Quotes'" } }),
    ]);
    const codes = [putA.status, putB.status].sort();
    assert.deepEqual(codes, [200, 409], 'Exactly ONE concurrent PUT with identical If-Match may succeed; the second must get 409');

    const diskAfterEdit = JSON.parse(fs.readFileSync(path.join(servicesDir, 'tree-svc.json'), 'utf8'));
    assert.equal(diskAfterEdit.env.KEEP_THIS_ENV, 'silver-dragon-env', 'env must be preserved');
    assert.equal(diskAfterEdit.restart_policy, 'always', 'restart_policy must be preserved');
    const treeAfterEdit = (await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: authHdr }))
      .json.services.find((x) => x.id === 'tree-svc');
    assert.equal(treeAfterEdit.pid, origPid, 'Name-only PUT must NOT restart running PID');

    // 7. Transient manifest corruption preserves running service
    const validBackup = fs.readFileSync(path.join(servicesDir, 'tree-svc.json'), 'utf8');
    fs.writeFileSync(path.join(servicesDir, 'tree-svc.json'), '{ broken json mid-write');
    const reloadBroken = await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/reload', headers: authHdr });
    assert.equal(reloadBroken.json.ok, false);
    assert.equal(isPidAlive(origPid), true);
    fs.writeFileSync(path.join(servicesDir, 'tree-svc.json'), validBackup);
    assert.equal((await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/reload', headers: authHdr })).json.ok, true);

    // 8. Concurrent on_demand cold-start (6 simultaneous clients -> 1 boot) + 2s idle auto-unload
    const concurrentReqs = await Promise.all(
      Array.from({ length: 6 }, () => httpReq({ port: onDemandListenPort, reqPath: '/' }))
    );
    for (const r of concurrentReqs) {
      assert.equal(r.status, 200);
      assert.match(r.text, /^hello-from-ondemand:\d+$/);
    }
    const bootPids = fs.readFileSync(odBootCountFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(bootPids.length, 1);
    const odPid = Number(bootPids[0]);
    await waitUntil(() => !isPidAlive(odPid), 10000);
    const odAfterIdle = (await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: authHdr }))
      .json.services.find((x) => x.id === 'ondemand-svc');
    assert.equal(odAfterIdle.state, 'sleeping', 'Idle unload keeps on_demand proxy listening in sleeping state');

    // Reload on_demand service to a new listen port -> old port closed, new port wakes cleanly
    const odManifestResp = await httpReq({ port: ctrlPort, reqPath: '/api/services/ondemand-svc/manifest', headers: authHdr });
    const odPut = await httpReq({
      port: ctrlPort,
      method: 'PUT',
      reqPath: '/api/services/ondemand-svc',
      headers: { ...authHdr, 'If-Match': odManifestResp.json.manifest_sha256 },
      body: { port: onDemandListenPort2 },
    });
    assert.equal(odPut.status, 200);
    await assert.rejects(() => httpReq({ port: onDemandListenPort, reqPath: '/' }));
    const wakeNewPort = await httpReq({ port: onDemandListenPort2, reqPath: '/' });
    assert.equal(wakeNewPort.status, 200);

    // Explicit /stop on on_demand service MUST close its proxy listener too (cannot revive on connect)
    const explicitStopOd = await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/services/ondemand-svc/stop', headers: authHdr });
    assert.equal(explicitStopOd.status, 200);
    await assert.rejects(() => httpReq({ port: onDemandListenPort2, reqPath: '/' }));

    // 9. Scheduled service runs, then preset 'gaming' stops ai-heavy
    await waitUntil(() => fs.existsSync(schedOutFile), 10000);
    assert.equal((await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/presets/gaming/apply', headers: authHdr })).status, 200);

    // 10. Stop tree-svc -> verifies BOTH parent AND grandchild PIDs die via Job Object
    assert.equal((await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/services/tree-svc/stop', headers: authHdr })).status, 200);
    await waitUntil(() => !isPidAlive(origPid) && !isPidAlive(grandchildPid), 8000);

    // 11. Dynamic create + delete CRUD
    assert.equal((await httpReq({
      port: ctrlPort,
      method: 'POST',
      reqPath: '/api/services',
      headers: authHdr,
      body: {
        id: 'dyn-svc',
        name: 'Dynamic Service',
        group: 'core',
        enabled: true,
        mode: 'always',
        command: process.execPath,
        args: ['-e', `require('http').createServer((q,s)=>s.end('dyn')).listen(${dynamicPort},'127.0.0.1')`],
        port: dynamicPort,
      },
    })).status, 200);
    await waitUntil(async () => (await httpReq({ port: dynamicPort, reqPath: '/' })).text === 'dyn');
    assert.equal((await httpReq({ port: ctrlPort, method: 'DELETE', reqPath: '/api/services/dyn-svc', headers: authHdr })).status, 200);

    // 12. Instant-exit crash service triggers restart & circuit breaker (proves zero lost fast-exit callbacks)
    assert.equal((await httpReq({ port: ctrlPort, method: 'POST', reqPath: '/api/services/crash-svc/start', headers: authHdr })).status, 200);
    await waitUntil(async () => {
      const r = await httpReq({ port: ctrlPort, reqPath: '/api/status', headers: authHdr });
      return r.json.services.find((x) => x.id === 'crash-svc')?.state === 'tripped';
    }, 15000);

    // 13. Graceful shutdown EVEN IF client abruptly drops socket mid-response!
    await new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: ctrlPort }, () => {
        sock.write(
          `POST /api/shutdown HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${ctrlPort}\r\n` +
          `Authorization: Bearer ${token}\r\n` +
          `Content-Length: 0\r\n\r\n`
        );
        // Abruptly reset socket immediately to prove shutdown still executes cleanly
        setTimeout(() => { sock.destroy(); resolve(); }, 30);
      });
      sock.on('error', () => resolve());
    });
    await waitUntil(() => !isPidAlive(sup.pid), 10000);
  } finally {
    redirectTrap.close();
    try { if (isPidAlive(sup.pid)) sup.kill(); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
