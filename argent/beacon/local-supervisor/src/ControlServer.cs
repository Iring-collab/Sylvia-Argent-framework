using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

namespace Argent.Beacon.Supervisor
{
    public sealed class ControlServer : IDisposable
    {
        private static readonly Regex Hex64Regex = new Regex("^[0-9a-fA-F]{64}$", RegexOptions.Compiled);

        private sealed class LaunchTicket
        {
            public string Code;
            public DateTime ExpiresUtc;
        }

        private sealed class EphemeralSession
        {
            public string Token;
            public DateTime ExpiresUtc;
        }

        private readonly ServiceSupervisor _supervisor;
        private readonly int _port;
        private readonly string _tokenPath;
        private readonly string _authToken;
        private readonly string _dashboardHtml;
        private readonly string _dashboardJs;
        private readonly Action _onShutdownRequested;

        private readonly object _authLock = new object();
        private readonly Dictionary<string, LaunchTicket> _tickets = new Dictionary<string, LaunchTicket>(StringComparer.Ordinal);
        private readonly Dictionary<string, EphemeralSession> _sessions = new Dictionary<string, EphemeralSession>(StringComparer.Ordinal);

        private readonly object _inflightLock = new object();
        private int _inFlightRequests;
        private volatile bool _acceptingRequests;
        private int _shutdownScheduled;

        private HttpListener _listener;
        private Thread _thread;
        private volatile bool _running;
        private bool _disposed;

        public int Port { get { return _port; } }
        public string TokenPath { get { return _tokenPath; } }

        public ControlServer(ServiceSupervisor supervisor, int port, Action onShutdownRequested)
        {
            _supervisor = supervisor;
            _port = port;
            _onShutdownRequested = onShutdownRequested;
            _tokenPath = Path.Combine(supervisor.DataDir, "auth.token");
            _authToken = LoadOrCreateToken(_tokenPath);
            _dashboardHtml = LoadEmbeddedResource("dashboard.html", "<!doctype html><html><body><h1>BEACON Local Supervisor</h1></body></html>");
            _dashboardJs = LoadEmbeddedResource("dashboard.js", "");
        }

        private static string LoadOrCreateToken(string path)
        {
            if (File.Exists(path))
            {
                JsonUtil.RejectReparsePoint(path);
                string existing = File.ReadAllText(path, Encoding.UTF8).Trim();
                if (Hex64Regex.IsMatch(existing))
                {
                    JsonUtil.ApplyRestrictedFileAcl(path);
                    return existing;
                }
            }

            string token = RandomHex(32);
            JsonUtil.WriteTextAtomic(path, token, true);
            return token;
        }

        private static string LoadEmbeddedResource(string name, string fallback)
        {
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream s = asm.GetManifestResourceStream(name))
                {
                    if (s != null)
                    {
                        using (StreamReader sr = new StreamReader(s, Encoding.UTF8))
                        {
                            return sr.ReadToEnd();
                        }
                    }
                }
            }
            catch { }
            return fallback;
        }

        public static string RandomHex(int byteCount)
        {
            byte[] buf = new byte[byteCount];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(buf);
            }
            StringBuilder sb = new StringBuilder(byteCount * 2);
            for (int i = 0; i < buf.Length; i++) sb.Append(buf[i].ToString("x2"));
            return sb.ToString();
        }

        private static bool FixedTimeEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= (a[i] ^ b[i]);
            return diff == 0;
        }

        public string CreateOneTimeLaunchUrl()
        {
            string code = RandomHex(24);
            lock (_authLock)
            {
                CleanupExpiredAuth();
                LaunchTicket t = new LaunchTicket();
                t.Code = code;
                t.ExpiresUtc = DateTime.UtcNow.AddSeconds(45);
                _tickets[code] = t;
            }
            return string.Format("http://127.0.0.1:{0}/#launch={1}", _port, code);
        }

        private void CleanupExpiredAuth()
        {
            DateTime now = DateTime.UtcNow;
            List<string> expiredTickets = new List<string>();
            foreach (KeyValuePair<string, LaunchTicket> kv in _tickets)
            {
                if (now > kv.Value.ExpiresUtc) expiredTickets.Add(kv.Key);
            }
            foreach (string k in expiredTickets) _tickets.Remove(k);

            List<string> expiredSessions = new List<string>();
            foreach (KeyValuePair<string, EphemeralSession> kv in _sessions)
            {
                if (now > kv.Value.ExpiresUtc) expiredSessions.Add(kv.Key);
            }
            foreach (string k in expiredSessions) _sessions.Remove(k);
        }

        public void Start()
        {
            if (_running) return;
            _listener = new HttpListener();
            _listener.Prefixes.Add(string.Format("http://127.0.0.1:{0}/", _port));
            _listener.Start();
            _running = true;
            _acceptingRequests = true;
            _thread = new Thread(new ThreadStart(ListenLoop));
            _thread.IsBackground = true;
            _thread.Name = "BeaconControlServer";
            _thread.Start();
        }

        /// <summary>
        /// Signals supervisor shutdown immediately, stops accepting new HTTP requests, and drains all
        /// in-flight API handlers cleanly before returning.
        /// </summary>
        public void Stop()
        {
            _acceptingRequests = false;
            _running = false;
            // Interrupt any in-flight cold-start waits inside supervisor immediately so handlers drain fast
            _supervisor.BeginShutdown();

            HttpListener l = _listener;
            _listener = null;
            if (l != null)
            {
                try { l.Stop(); l.Close(); } catch { }
            }

            DateTime deadline = DateTime.UtcNow.AddSeconds(15);
            lock (_inflightLock)
            {
                while (_inFlightRequests > 0)
                {
                    int remain = (int)(deadline - DateTime.UtcNow).TotalMilliseconds;
                    if (remain <= 0) break;
                    Monitor.Wait(_inflightLock, remain);
                }
            }
        }

        private void ScheduleShutdownOnce()
        {
            if (Interlocked.Exchange(ref _shutdownScheduled, 1) != 0) return;
            ThreadPool.QueueUserWorkItem(delegate
            {
                Thread.Sleep(80);
                if (_onShutdownRequested != null) _onShutdownRequested();
            });
        }

        private void ListenLoop()
        {
            while (_running)
            {
                HttpListenerContext ctx = null;
                try
                {
                    HttpListener l = _listener;
                    if (l == null) break;
                    ctx = l.GetContext();
                }
                catch
                {
                    if (!_running) break;
                    Thread.Sleep(50);
                    continue;
                }

                bool admitted = false;
                lock (_inflightLock)
                {
                    if (_acceptingRequests)
                    {
                        _inFlightRequests++;
                        admitted = true;
                    }
                }
                if (!admitted)
                {
                    try { WriteJson(ctx.Response, 503, new Dictionary<string, object> { { "ok", false }, { "error", "Shutting down" } }); } catch { }
                    continue;
                }

                HttpListenerContext captured = ctx;
                ThreadPool.QueueUserWorkItem(delegate
                {
                    try { HandleRequest(captured); }
                    finally
                    {
                        lock (_inflightLock)
                        {
                            _inFlightRequests--;
                            if (_inFlightRequests <= 0) Monitor.PulseAll(_inflightLock);
                        }
                    }
                });
            }
        }

        private bool IsAllowedHost(HttpListenerRequest req)
        {
            string host = (req.Headers["Host"] ?? "").Trim().ToLowerInvariant();
            return host == ("127.0.0.1:" + _port) || host == ("localhost:" + _port);
        }

        private bool IsAllowedOrigin(HttpListenerRequest req)
        {
            string origin = req.Headers["Origin"];
            if (string.IsNullOrEmpty(origin)) return true;
            string norm = origin.Trim().ToLowerInvariant();
            return norm == ("http://127.0.0.1:" + _port) || norm == ("http://localhost:" + _port);
        }

        private bool IsAuthenticated(HttpListenerRequest req)
        {
            string authHeader = req.Headers["Authorization"] ?? "";
            if (authHeader.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
            {
                string candidate = authHeader.Substring(7).Trim();
                if (FixedTimeEquals(candidate, _authToken)) return true;
            }
            string xToken = req.Headers["X-Beacon-Token"];
            if (!string.IsNullOrEmpty(xToken) && FixedTimeEquals(xToken.Trim(), _authToken))
            {
                return true;
            }
            string sessHeader = req.Headers["X-Beacon-Session"];
            if (!string.IsNullOrEmpty(sessHeader))
            {
                string tok = sessHeader.Trim();
                EphemeralSession sess = null;
                lock (_authLock)
                {
                    CleanupExpiredAuth();
                    _sessions.TryGetValue(tok, out sess);
                }
                if (sess != null && DateTime.UtcNow <= sess.ExpiresUtc)
                {
                    return true;
                }
            }
            return false;
        }

        private EphemeralSession IssueEphemeralSession()
        {
            EphemeralSession s = new EphemeralSession();
            s.Token = RandomHex(32);
            s.ExpiresUtc = DateTime.UtcNow.AddHours(8);
            lock (_authLock)
            {
                CleanupExpiredAuth();
                _sessions[s.Token] = s;
            }
            return s;
        }

        private void HandleRequest(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            HttpListenerResponse resp = ctx.Response;
            try
            {
                resp.Headers["X-Content-Type-Options"] = "nosniff";
                resp.Headers["X-Frame-Options"] = "DENY";
                resp.Headers["Referrer-Policy"] = "no-referrer";
                resp.Headers["Cache-Control"] = "no-store";
                resp.Headers["Content-Security-Policy"] = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

                if (!IsAllowedHost(req) || !IsAllowedOrigin(req))
                {
                    WriteJson(resp, 403, new Dictionary<string, object> { { "ok", false }, { "error", "Forbidden host or origin" } });
                    return;
                }

                string path = (req.Url.AbsolutePath ?? "/").TrimEnd('/');
                if (path == "") path = "/";
                string method = (req.HttpMethod ?? "GET").ToUpperInvariant();

                if (method == "GET" && path == "/health")
                {
                    Dictionary<string, object> health = new Dictionary<string, object>();
                    health["ok"] = true;
                    health["service"] = "beacon-local-supervisor";
                    health["version"] = "1.2.0";
                    health["uptime_sec"] = _supervisor.UptimeSeconds;
                    health["health_level"] = _supervisor.GetOverallHealthLevel();
                    WriteJson(resp, 200, health);
                    return;
                }

                if (method == "POST" && path == "/auth/exchange")
                {
                    string body = ReadBodyLimited(req, 4096);
                    Dictionary<string, object> payload = JsonUtil.DeserializeDict(body);
                    string ticketCode = JsonUtil.RequireOptionalString(payload, "ticket", "").Trim();
                    bool valid = false;
                    lock (_authLock)
                    {
                        CleanupExpiredAuth();
                        LaunchTicket t;
                        if (_tickets.TryGetValue(ticketCode, out t))
                        {
                            _tickets.Remove(ticketCode);
                            if (DateTime.UtcNow <= t.ExpiresUtc) valid = true;
                        }
                    }
                    if (!valid)
                    {
                        WriteJson(resp, 403, new Dictionary<string, object> { { "ok", false }, { "error", "Launch ticket invalid or expired" } });
                        return;
                    }
                    EphemeralSession sess = IssueEphemeralSession();
                    WriteJson(resp, 200, new Dictionary<string, object> { { "ok", true }, { "session_token", sess.Token }, { "expires_in", 28800 } });
                    return;
                }

                if (method == "POST" && path == "/auth/login")
                {
                    string body = ReadBodyLimited(req, 8192);
                    Dictionary<string, object> payload = JsonUtil.DeserializeDict(body);
                    string tok = JsonUtil.RequireOptionalString(payload, "token", "").Trim();
                    if (!FixedTimeEquals(tok, _authToken))
                    {
                        WriteJson(resp, 401, new Dictionary<string, object> { { "ok", false }, { "error", "Invalid token" } });
                        return;
                    }
                    EphemeralSession sess = IssueEphemeralSession();
                    WriteJson(resp, 200, new Dictionary<string, object> { { "ok", true }, { "session_token", sess.Token }, { "expires_in", 28800 } });
                    return;
                }

                if (method == "GET" && path == "/")
                {
                    WriteText(resp, 200, "text/html; charset=utf-8", _dashboardHtml);
                    return;
                }
                if (method == "GET" && path == "/app.js")
                {
                    WriteText(resp, 200, "application/javascript; charset=utf-8", _dashboardJs);
                    return;
                }

                if (path.StartsWith("/api/", StringComparison.Ordinal) || path == "/api")
                {
                    if (!IsAuthenticated(req))
                    {
                        WriteJson(resp, 401, new Dictionary<string, object> { { "ok", false }, { "error", "Unauthorized" } });
                        return;
                    }
                    HandleApi(req, resp, method, path);
                    return;
                }

                WriteJson(resp, 404, new Dictionary<string, object> { { "ok", false }, { "error", "Not found" } });
            }
            catch (Exception ex)
            {
                try { WriteJson(resp, 500, new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } }); } catch { }
            }
        }

        private void HandleApi(HttpListenerRequest req, HttpListenerResponse resp, string method, string path)
        {
            if (method == "GET" && path == "/api/status")
            {
                List<ServiceSnapshot> snaps = _supervisor.GetSnapshots();
                double totalRam = 0;
                int totalProcs = 0;
                int runningCount = 0;
                foreach (ServiceSnapshot s in snaps)
                {
                    totalRam += s.ram_mb;
                    totalProcs += s.tree_process_count;
                    if (s.state == "running" || s.state == "adopted" || s.state == "running_job") runningCount++;
                }
                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["ok"] = true;
                payload["version"] = "1.2.0";
                payload["uptime_sec"] = _supervisor.UptimeSeconds;
                payload["data_dir"] = _supervisor.DataDir;
                payload["health_level"] = _supervisor.GetOverallHealthLevel();
                payload["summary"] = new Dictionary<string, object>
                {
                    { "total_services", snaps.Count },
                    { "active_services", runningCount },
                    { "total_tree_processes", totalProcs },
                    { "total_ram_mb", Math.Round(totalRam, 1) }
                };
                payload["services"] = snaps;
                payload["presets"] = _supervisor.GetPresets();
                payload["manifest_errors"] = _supervisor.GetManifestErrors();
                WriteJson(resp, 200, payload);
                return;
            }

            if (method == "POST" && path == "/api/reload")
            {
                WriteJson(resp, 200, _supervisor.ReloadAll());
                return;
            }

            if (method == "POST" && path == "/api/shutdown")
            {
                _acceptingRequests = false;
                _supervisor.BeginShutdown();
                try
                {
                    WriteJson(resp, 200, new Dictionary<string, object> { { "ok", true }, { "message", "Shutdown scheduled" } });
                }
                finally
                {
                    // Guaranteed to schedule shutdown even if client disconnects mid-response!
                    ScheduleShutdownOnce();
                }
                return;
            }

            if (method == "POST" && path == "/api/services")
            {
                string body = ReadBodyLimited(req, 262144);
                string err;
                int statusCode;
                bool ok = _supervisor.CreateManifest(body, out err, out statusCode);
                WriteJson(resp, ok ? 200 : statusCode, new Dictionary<string, object> { { "ok", ok }, { "error", err ?? "" } });
                return;
            }

            if (method == "POST" && path.StartsWith("/api/presets/", StringComparison.Ordinal))
            {
                string rest = path.Substring("/api/presets/".Length);
                string[] parts = rest.Split('/');
                if (parts.Length == 2 && parts[1] == "apply")
                {
                    string err;
                    bool ok = _supervisor.ApplyPreset(Uri.UnescapeDataString(parts[0]), out err);
                    WriteJson(resp, ok ? 200 : 404, new Dictionary<string, object> { { "ok", ok }, { "error", err ?? "" } });
                    return;
                }
            }

            if (path.StartsWith("/api/services/", StringComparison.Ordinal))
            {
                string rest = path.Substring("/api/services/".Length);
                string[] parts = rest.Split('/');
                string svcId = Uri.UnescapeDataString(parts[0]);

                if (parts.Length == 1 && method == "PUT")
                {
                    string body = ReadBodyLimited(req, 262144);
                    string ifMatch = req.Headers["If-Match"] ?? "";
                    string err;
                    int statusCode;
                    bool ok = _supervisor.UpdateManifest(svcId, body, ifMatch, out err, out statusCode);
                    WriteJson(resp, ok ? 200 : statusCode, new Dictionary<string, object> { { "ok", ok }, { "error", err ?? "" } });
                    return;
                }

                if (parts.Length == 1 && method == "DELETE")
                {
                    string err;
                    int statusCode;
                    bool ok = _supervisor.DeleteManifest(svcId, out err, out statusCode);
                    WriteJson(resp, ok ? 200 : statusCode, new Dictionary<string, object> { { "ok", ok }, { "error", err ?? "" } });
                    return;
                }

                if (parts.Length == 2 && method == "GET" && parts[1] == "manifest")
                {
                    ServiceManifest m;
                    string sha;
                    if (!_supervisor.GetFullManifest(svcId, out m, out sha))
                    {
                        WriteJson(resp, 404, new Dictionary<string, object> { { "ok", false }, { "error", "Service not found" } });
                        return;
                    }
                    WriteJson(resp, 200, new Dictionary<string, object> { { "ok", true }, { "manifest_sha256", sha }, { "manifest", m } });
                    return;
                }

                if (parts.Length == 2 && method == "GET" && parts[1] == "logs")
                {
                    int tail = 150;
                    int parsed;
                    if (int.TryParse(req.QueryString["tail"], out parsed) && parsed > 0) tail = parsed;
                    List<string> lines = _supervisor.GetServiceLogs(svcId, tail);
                    if (lines == null)
                    {
                        WriteJson(resp, 404, new Dictionary<string, object> { { "ok", false }, { "error", "Service not found" } });
                        return;
                    }
                    WriteJson(resp, 200, new Dictionary<string, object> { { "ok", true }, { "id", svcId }, { "lines", lines } });
                    return;
                }

                if (parts.Length == 2 && method == "POST")
                {
                    string action = parts[1];
                    string err;
                    bool ok = false;
                    if (action == "start") ok = _supervisor.StartService(svcId, out err);
                    else if (action == "stop") ok = _supervisor.StopService(svcId, out err);
                    else if (action == "restart") ok = _supervisor.RestartService(svcId, out err);
                    else if (action == "unload") ok = _supervisor.UnloadServiceResources(svcId, out err);
                    else
                    {
                        WriteJson(resp, 400, new Dictionary<string, object> { { "ok", false }, { "error", "Unknown action" } });
                        return;
                    }
                    WriteJson(resp, ok ? 200 : 400, new Dictionary<string, object> { { "ok", ok }, { "error", err ?? "" } });
                    return;
                }
            }

            WriteJson(resp, 404, new Dictionary<string, object> { { "ok", false }, { "error", "Unknown API route" } });
        }

        private static string ReadBodyLimited(HttpListenerRequest req, int maxBytes)
        {
            using (MemoryStream ms = new MemoryStream())
            {
                byte[] buf = new byte[4096];
                int total = 0;
                while (true)
                {
                    int n = req.InputStream.Read(buf, 0, buf.Length);
                    if (n <= 0) break;
                    total += n;
                    if (total > maxBytes) throw new InvalidOperationException("Request body too large");
                    ms.Write(buf, 0, n);
                }
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        private static void WriteJson(HttpListenerResponse resp, int status, object data)
        {
            WriteText(resp, status, "application/json; charset=utf-8", JsonUtil.Serialize(data));
        }

        private static void WriteText(HttpListenerResponse resp, int status, string contentType, string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text ?? "");
            resp.StatusCode = status;
            resp.ContentType = contentType;
            resp.ContentLength64 = bytes.Length;
            using (Stream os = resp.OutputStream)
            {
                os.Write(bytes, 0, bytes.Length);
            }
        }

        public void Dispose()
        {
            if (!_disposed)
            {
                _disposed = true;
                Stop();
            }
        }
    }
}
