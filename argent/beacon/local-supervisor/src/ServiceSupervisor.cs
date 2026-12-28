using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;

namespace Argent.Beacon.Supervisor
{
    public sealed class ServiceSupervisor : IDisposable
    {
        private const int AdoptedLossThreshold = 3;

        private sealed class ManagedService
        {
            public readonly object LifecycleLock = new object();
            public readonly object StateLock = new object();
            public ServiceManifest Manifest;
            public string SourceFilePath;
            public string ManifestSha256;
            public ServiceLogBuffer Logs;
            public ManagedRunInstance ActiveRun;
            public OnDemandProxy Proxy;
            public long Generation;
            public bool Removed;
            public bool AllowedByPreset;
            public string State; // stopped | starting | running | adopted | sleeping | tripped | error | running_job
            public string Health; // unknown | healthy | unhealthy
            public int AdoptedConsecutiveFails;
            public int LastExitCode;
            public string LastError;
            public DateTime? StartedAt;
            public DateTime? LastRunAt;
            public DateTime? LastActivityAt;
            public DateTime NextHealthProbeUtc;
            public DateTime NextScheduledRunUtc;
            public DateTime NextRestartAtUtc;
            public bool PendingRestart;
            public bool StoppingIntentionally;
            public int TotalRestarts;
            public readonly Queue<DateTime> RecentRestartTimes = new Queue<DateTime>();
            public int ConsecutiveBackoffLevel;

            public ManagedService(ServiceManifest manifest, string sourceFilePath, string sha256, ServiceLogBuffer logs)
            {
                Manifest = manifest;
                SourceFilePath = sourceFilePath;
                ManifestSha256 = sha256;
                Logs = logs;
                AllowedByPreset = true;
                State = "stopped";
                Health = "unknown";
                LastError = "";
                NextHealthProbeUtc = DateTime.UtcNow;
                NextScheduledRunUtc = DateTime.UtcNow.AddSeconds(Math.Min(5, manifest.schedule_interval_sec));
                NextRestartAtUtc = DateTime.MaxValue;
            }
        }

        private sealed class PendingManifestChange
        {
            public ManagedService Service;
            public ServiceManifest NewManifest;
            public string NewSourcePath;
            public string NewSha;
        }

        private readonly string _dataDir;
        private readonly string _servicesDir;
        private readonly string _logsDir;
        private readonly string _presetsPath;
        private readonly DateTime _startedUtc;

        private readonly object _mapLock = new object();
        private readonly object _reloadLock = new object();
        private readonly Dictionary<string, ManagedService> _services = new Dictionary<string, ManagedService>(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, string> _manifestErrors = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private List<PresetConfig> _presets = new List<PresetConfig>();
        private readonly ServiceLogBuffer _supervisorLogs;
        private readonly ManualResetEvent _watchdogWake = new ManualResetEvent(false);

        private FileSystemWatcher _watcher;
        private System.Threading.Timer _reloadDebounce;
        private Thread _watchdogThread;
        private volatile bool _running;
        private volatile bool _shuttingDown;
        private volatile bool _watchdogExitedCleanly;
        private int _shutdownOnce;
        private bool _disposed;

        public void BeginShutdown()
        {
            _shuttingDown = true;
            _running = false;
            try { _watchdogWake.Set(); } catch { }
        }

        public event Action StateChanged;

        public string DataDir { get { return _dataDir; } }
        public string ServicesDir { get { return _servicesDir; } }
        public string LogsDir { get { return _logsDir; } }
        public long UptimeSeconds { get { return (long)(DateTime.UtcNow - _startedUtc).TotalSeconds; } }

        public ServiceSupervisor(string dataDir)
        {
            _dataDir = Path.GetFullPath(dataDir);
            _servicesDir = Path.Combine(_dataDir, "services.d");
            _logsDir = Path.Combine(_dataDir, "logs");
            _presetsPath = Path.Combine(_dataDir, "presets.json");
            _startedUtc = DateTime.UtcNow;

            JsonUtil.EnsureSecureDirectory(_dataDir);
            JsonUtil.EnsureSecureDirectory(_servicesDir);
            JsonUtil.EnsureSecureDirectory(_logsDir);

            _supervisorLogs = new ServiceLogBuffer(_logsDir, "_supervisor", 500, 5 * 1024 * 1024, 3);
            EnsureDefaultPresetsFile();
        }

        private void EnsureDefaultPresetsFile()
        {
            if (File.Exists(_presetsPath)) return;
            PresetFile pf = new PresetFile();
            PresetConfig daily = new PresetConfig();
            daily.id = "daily";
            daily.name = "日常全开";
            daily.description = "允许并启动全部已启用的常驻、按需与定时服务";
            daily.start_groups.Add("core");
            daily.start_groups.Add("bridge");
            daily.start_groups.Add("ai-heavy");
            daily.start_groups.Add("backup");
            pf.presets.Add(daily);

            PresetConfig gaming = new PresetConfig();
            gaming.id = "gaming";
            gaming.name = "游戏降载";
            gaming.description = "保留 core 与 bridge，暂停并停用 ai-heavy（禁止唤醒与调度）";
            gaming.start_groups.Add("core");
            gaming.start_groups.Add("bridge");
            gaming.stop_groups.Add("ai-heavy");
            pf.presets.Add(gaming);

            PresetConfig minimal = new PresetConfig();
            minimal.id = "minimal";
            minimal.name = "极简保活";
            minimal.description = "仅保留 core 组，其余全部暂停";
            minimal.start_groups.Add("core");
            minimal.stop_groups.Add("bridge");
            minimal.stop_groups.Add("ai-heavy");
            minimal.stop_groups.Add("backup");
            pf.presets.Add(minimal);

            JsonUtil.WriteTextAtomic(_presetsPath, JsonUtil.SerializePretty(pf), true);
        }

        public void Start()
        {
            if (_running || _shuttingDown) return;
            _running = true;
            _supervisorLogs.Append("SYS", "BEACON Local Supervisor starting. DataDir=" + _dataDir);
            ReloadAll();
            StartWatcher();
            _watchdogThread = new Thread(new ThreadStart(WatchdogLoop));
            _watchdogThread.IsBackground = true;
            _watchdogThread.Name = "BeaconSupervisorWatchdog";
            _watchdogThread.Start();
            NotifyStateChanged();
        }

        private void StartWatcher()
        {
            try
            {
                _watcher = new FileSystemWatcher(_servicesDir, "*.json");
                _watcher.NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime;
                _watcher.Created += OnServicesDirChanged;
                _watcher.Changed += OnServicesDirChanged;
                _watcher.Deleted += OnServicesDirChanged;
                _watcher.Renamed += OnServicesDirRenamed;
                _watcher.EnableRaisingEvents = true;
            }
            catch (Exception ex)
            {
                _supervisorLogs.Append("ERR", "FileSystemWatcher init failed: " + ex.Message);
            }
        }

        private void OnServicesDirChanged(object sender, FileSystemEventArgs e)
        {
            ScheduleDebouncedReload();
        }

        private void OnServicesDirRenamed(object sender, RenamedEventArgs e)
        {
            ScheduleDebouncedReload();
        }

        private void ScheduleDebouncedReload()
        {
            if (!_running || _shuttingDown) return;
            if (_reloadDebounce == null)
            {
                _reloadDebounce = new System.Threading.Timer(delegate
                {
                    if (_running && !_shuttingDown) ReloadAll();
                }, null, 450, Timeout.Infinite);
            }
            else
            {
                _reloadDebounce.Change(450, Timeout.Infinite);
            }
        }

        public Dictionary<string, object> ReloadAll()
        {
            lock (_reloadLock)
            {
                return ReloadAllLocked();
            }
        }

        private Dictionary<string, object> ReloadAllLocked()
        {
            if (_shuttingDown)
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "Shutting down" } };
            }

            Dictionary<string, ServiceManifest> loaded = new Dictionary<string, ServiceManifest>(StringComparer.OrdinalIgnoreCase);
            Dictionary<string, string> loadedPath = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            Dictionary<string, string> loadedSha = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            Dictionary<string, string> errors = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            HashSet<string> existingFilePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            if (Directory.Exists(_servicesDir))
            {
                string[] files = Directory.GetFiles(_servicesDir, "*.json");
                Array.Sort(files, StringComparer.OrdinalIgnoreCase);
                foreach (string file in files)
                {
                    string fullPath = Path.GetFullPath(file);
                    existingFilePaths.Add(fullPath);
                    string fname = Path.GetFileName(fullPath);
                    string stem = Path.GetFileNameWithoutExtension(fullPath);
                    try
                    {
                        JsonUtil.RejectReparsePoint(fullPath);
                        string text = File.ReadAllText(fullPath, Encoding.UTF8);
                        ServiceManifest m = JsonUtil.ParseManifestStrict(text);
                        string err = m.Validate();
                        if (err != null)
                        {
                            errors[fname] = err;
                            continue;
                        }
                        if (!string.Equals(stem, m.id, StringComparison.OrdinalIgnoreCase))
                        {
                            errors[fname] = string.Format("Filename '{0}' must match service id '{1}.json'", fname, m.id);
                            continue;
                        }
                        if (loaded.ContainsKey(m.id))
                        {
                            errors[fname] = "Duplicate service id: " + m.id;
                            continue;
                        }
                        loaded[m.id] = m;
                        loadedPath[m.id] = fullPath;
                        loadedSha[m.id] = JsonUtil.Sha256Hex(JsonUtil.Serialize(m));
                    }
                    catch (Exception ex)
                    {
                        errors[fname] = ex.Message;
                    }
                }
            }

            List<PresetConfig> newPresets = null;
            try
            {
                if (File.Exists(_presetsPath))
                {
                    JsonUtil.RejectReparsePoint(_presetsPath);
                    newPresets = JsonUtil.ParsePresets(File.ReadAllText(_presetsPath, Encoding.UTF8));
                }
            }
            catch (Exception ex)
            {
                errors["presets.json"] = ex.Message;
            }

            List<ManagedService> toStopAndRemove = new List<ManagedService>();
            List<ManagedService> toActivate = new List<ManagedService>();
            List<PendingManifestChange> toUpdate = new List<PendingManifestChange>();

            lock (_mapLock)
            {
                _manifestErrors.Clear();
                foreach (KeyValuePair<string, string> kv in errors)
                {
                    _manifestErrors[kv.Key] = kv.Value;
                    _supervisorLogs.Append("ERR", string.Format("Manifest error [{0}]: {1}", kv.Key, kv.Value));
                }
                if (newPresets != null)
                {
                    _presets = newPresets;
                }

                // Resilient deletion check: ONLY remove if source file is genuinely absent from disk
                List<string> removedIds = new List<string>();
                foreach (KeyValuePair<string, ManagedService> kv in _services)
                {
                    if (!loaded.ContainsKey(kv.Key))
                    {
                        string srcPath = kv.Value.SourceFilePath;
                        bool fileStillPresent = !string.IsNullOrEmpty(srcPath) && existingFilePaths.Contains(srcPath);
                        if (!fileStillPresent)
                        {
                            removedIds.Add(kv.Key);
                        }
                        else
                        {
                            _supervisorLogs.Append("SYS", string.Format("Preserving last-known-good service '{0}' despite transient manifest error.", kv.Key));
                        }
                    }
                }

                foreach (string rid in removedIds)
                {
                    ManagedService doomed = _services[rid];
                    doomed.Removed = true;
                    toStopAndRemove.Add(doomed);
                    _services.Remove(rid);
                }

                foreach (KeyValuePair<string, ServiceManifest> kv in loaded)
                {
                    ManagedService ms;
                    if (!_services.TryGetValue(kv.Key, out ms))
                    {
                        ServiceLogBuffer buf = new ServiceLogBuffer(_logsDir, kv.Value.id, 500, 5 * 1024 * 1024, 3);
                        ms = new ManagedService(kv.Value, loadedPath[kv.Key], loadedSha[kv.Key], buf);
                        _services[kv.Key] = ms;
                        if (kv.Value.enabled)
                        {
                            if (kv.Value.mode == "always" || kv.Value.mode == "on_demand")
                            {
                                toActivate.Add(ms);
                            }
                            else if (kv.Value.mode == "scheduled")
                            {
                                ms.State = "sleeping";
                                ms.NextScheduledRunUtc = DateTime.UtcNow.AddSeconds(Math.Min(5, kv.Value.schedule_interval_sec));
                            }
                        }
                    }
                    else
                    {
                        // Defer swapping Manifest into ms.LifecycleLock so in-flight start/wake NEVER mixes two versions!
                        PendingManifestChange chg = new PendingManifestChange();
                        chg.Service = ms;
                        chg.NewManifest = kv.Value;
                        chg.NewSourcePath = loadedPath[kv.Key];
                        chg.NewSha = loadedSha[kv.Key];
                        toUpdate.Add(chg);
                    }
                }
            }

            foreach (ManagedService ms in toStopAndRemove)
            {
                _supervisorLogs.Append("SYS", "Removing deleted service: " + ms.Manifest.id);
                StopServiceSerialized(ms, true);
            }

            foreach (ManagedService ms in toActivate)
            {
                ActivateServiceSerialized(ms);
            }

            foreach (PendingManifestChange chg in toUpdate)
            {
                ManagedService ms = chg.Service;
                OnDemandProxy detachedProxy = null;
                lock (ms.LifecycleLock)
                {
                    if (ms.Removed || _shuttingDown) continue;
                    bool execChanged = ms.Manifest.DiffersInExecution(chg.NewManifest);
                    if (execChanged)
                    {
                        _supervisorLogs.Append("SYS", "Reloading changed service: " + ms.Manifest.id);
                        detachedProxy = StopInternalLocked(ms, true);
                    }

                    lock (ms.StateLock)
                    {
                        ms.Manifest = chg.NewManifest;
                        ms.SourceFilePath = chg.NewSourcePath;
                        ms.ManifestSha256 = chg.NewSha;
                    }

                    if (execChanged && !ms.Removed && !_shuttingDown && ms.Manifest.enabled && ms.AllowedByPreset)
                    {
                        if (ms.Manifest.mode == "always" || ms.Manifest.mode == "on_demand")
                        {
                            ActivateInternalLocked(ms);
                        }
                        else if (ms.Manifest.mode == "scheduled")
                        {
                            lock (ms.StateLock)
                            {
                                ms.State = "sleeping";
                                ms.NextScheduledRunUtc = DateTime.UtcNow.AddSeconds(Math.Min(5, ms.Manifest.schedule_interval_sec));
                            }
                        }
                    }
                }
                if (detachedProxy != null)
                {
                    detachedProxy.WaitDrainedAndDispose();
                }
            }

            NotifyStateChanged();
            Dictionary<string, object> result = new Dictionary<string, object>();
            result["ok"] = (errors.Count == 0);
            result["loaded_count"] = loaded.Count;
            result["errors"] = errors;
            return result;
        }

        private void ActivateServiceSerialized(ManagedService ms)
        {
            lock (ms.LifecycleLock)
            {
                if (_shuttingDown || ms.Removed || !ms.Manifest.enabled || !ms.AllowedByPreset) return;
                ActivateInternalLocked(ms);
            }
        }

        private bool ActivateInternalLocked(ManagedService ms)
        {
            if (ms.Manifest.mode == "on_demand")
            {
                return EnsureOnDemandProxyLocked(ms);
            }
            if (ms.Manifest.mode == "always")
            {
                string err;
                return StartInternalLocked(ms, false, out err);
            }
            return true;
        }

        private bool EnsureOnDemandProxyLocked(ManagedService ms)
        {
            if (_shuttingDown || ms.Removed || !ms.AllowedByPreset) return false;
            if (ms.Proxy != null && ms.Proxy.IsListening) return true;

            if (ms.Proxy != null)
            {
                ms.Proxy.BeginStop();
                ms.Proxy = null;
            }

            OnDemandProxy proxy = new OnDemandProxy(
                ms.Manifest.id,
                ms.Manifest.port,
                ms.Manifest.upstream_port,
                delegate(OnDemandProxy callerProxy, CancellationToken ct) { return EnsureOnDemandChildReady(ms, callerProxy, ct); },
                delegate(string tag, string msg) { ms.Logs.Append(tag, msg); });

            try
            {
                proxy.Start();
                ms.Proxy = proxy;
                lock (ms.StateLock)
                {
                    if (ms.ActiveRun == null || ms.ActiveRun.HasExited)
                    {
                        ms.State = "sleeping";
                    }
                    ms.LastError = "";
                }
                return true;
            }
            catch (Exception ex)
            {
                lock (ms.StateLock)
                {
                    ms.State = "error";
                    ms.LastError = "Proxy listen failed: " + ex.Message;
                }
                ms.Logs.Append("ERR", "Proxy listen failed: " + ex.Message);
                // Non-blocking stop inside LifecycleLock; drain & dispose strictly outside LifecycleLock!
                try { proxy.BeginStop(); } catch { }
                ThreadPool.QueueUserWorkItem(delegate { try { proxy.WaitDrainedAndDispose(); } catch { } });
                NotifyStateChanged();
                return false;
            }
        }

        /// <summary>
        /// Single-flight on-demand cold start serialized under ms.LifecycleLock.
        /// Validates callerProxy == ms.Proxy & !token.IsCancellationRequested so stale proxies across reload cannot wake!
        /// </summary>
        private bool EnsureOnDemandChildReady(ManagedService ms, OnDemandProxy callerProxy, CancellationToken token)
        {
            lock (ms.LifecycleLock)
            {
                if (_shuttingDown || ms.Removed || !ms.Manifest.enabled || !ms.AllowedByPreset || token.IsCancellationRequested || ms.Proxy != callerProxy)
                {
                    return false;
                }

                lock (ms.StateLock) { ms.LastActivityAt = DateTime.UtcNow; }

                if (ms.ActiveRun != null && !ms.ActiveRun.HasExited && IsUpstreamReady(ms.Manifest))
                {
                    return true;
                }

                if (ms.ActiveRun == null && ProbeTcpPort(ms.Manifest.upstream_port, 300))
                {
                    lock (ms.StateLock)
                    {
                        ms.State = "error";
                        ms.LastError = "Upstream port " + ms.Manifest.upstream_port + " is already occupied by an unmanaged process";
                    }
                    ms.Logs.Append("ERR", ms.LastError);
                    return false;
                }

                string err;
                if (!StartInternalLocked(ms, true, out err))
                {
                    return false;
                }

                ManagedRunInstance startedInst = ms.ActiveRun;
                DateTime deadline = DateTime.UtcNow.AddSeconds(ms.Manifest.startup_timeout_sec);
                while (DateTime.UtcNow < deadline && !_shuttingDown && !ms.Removed && !token.IsCancellationRequested && ms.Proxy == callerProxy)
                {
                    if (startedInst == null || startedInst.HasExited || ms.ActiveRun != startedInst)
                    {
                        return false;
                    }
                    if (IsUpstreamReady(ms.Manifest))
                    {
                        lock (ms.StateLock)
                        {
                            if (ms.ActiveRun == startedInst)
                            {
                                ms.State = "running";
                                ms.Health = "healthy";
                                ms.LastActivityAt = DateTime.UtcNow;
                            }
                        }
                        NotifyStateChanged();
                        return true;
                    }
                    Thread.Sleep(120);
                }

                ms.Logs.Append("ERR", "On-demand startup timed out or cancelled; terminating child tree.");
                StopInternalLocked(ms, false);
                lock (ms.StateLock)
                {
                    ms.LastError = token.IsCancellationRequested ? "On-demand startup cancelled" : "On-demand startup timed out";
                    ms.Health = "unhealthy";
                }
                NotifyStateChanged();
                return false;
            }
        }

        private bool IsUpstreamReady(ServiceManifest m)
        {
            if (m.upstream_port > 0 && !ProbeTcpPort(m.upstream_port, 400)) return false;
            if (!string.IsNullOrWhiteSpace(m.health_url))
            {
                return ProbeHttpHealth(m.health_url, 1500);
            }
            return true;
        }

        public bool StartService(string id, out string error)
        {
            error = null;
            if (_shuttingDown) { error = "Supervisor is shutting down"; return false; }
            ManagedService ms = GetService(id);
            if (ms == null) { error = "Service not found: " + id; return false; }

            lock (ms.LifecycleLock)
            {
                if (_shuttingDown || ms.Removed) { error = "Service removed or shutting down"; return false; }
                lock (ms.StateLock)
                {
                    ms.AllowedByPreset = true;
                    ms.RecentRestartTimes.Clear();
                    ms.ConsecutiveBackoffLevel = 0;
                    ms.PendingRestart = false;
                    ms.LastError = "";
                }

                if (ms.Manifest.mode == "on_demand")
                {
                    if (!EnsureOnDemandProxyLocked(ms))
                    {
                        error = ms.LastError;
                        return false;
                    }
                    return StartInternalLocked(ms, true, out error);
                }
                if (ms.Manifest.mode == "scheduled")
                {
                    return RunScheduledOnceLocked(ms, out error);
                }
                return StartInternalLocked(ms, false, out error);
            }
        }

        public bool StopService(string id, out string error)
        {
            error = null;
            ManagedService ms = GetService(id);
            if (ms == null) { error = "Service not found: " + id; return false; }

            OnDemandProxy detachedProxy = null;
            lock (ms.LifecycleLock)
            {
                if (ms.State == "adopted" && ms.ActiveRun == null)
                {
                    error = "Service is externally owned (adopted); stop external process manually before taking over";
                    return false;
                }
                detachedProxy = StopInternalLocked(ms, true);
                NotifyStateChanged();
            }
            if (detachedProxy != null) detachedProxy.WaitDrainedAndDispose();
            return true;
        }

        public bool RestartService(string id, out string error)
        {
            error = null;
            if (_shuttingDown) { error = "Supervisor is shutting down"; return false; }
            ManagedService ms = GetService(id);
            if (ms == null) { error = "Service not found: " + id; return false; }

            lock (ms.LifecycleLock)
            {
                if (ms.State == "adopted" && ms.ActiveRun == null)
                {
                    error = "Service is externally owned (adopted); stop external process first to transfer ownership";
                    return false;
                }
                StopInternalLocked(ms, false);
                if (_shuttingDown || ms.Removed) { error = "Service removed or shutting down"; return false; }
                lock (ms.StateLock)
                {
                    ms.AllowedByPreset = true;
                    ms.RecentRestartTimes.Clear();
                    ms.ConsecutiveBackoffLevel = 0;
                    ms.PendingRestart = false;
                    ms.LastError = "";
                }
                if (ms.Manifest.mode == "on_demand")
                {
                    if (!EnsureOnDemandProxyLocked(ms)) { error = ms.LastError; return false; }
                    return StartInternalLocked(ms, true, out error);
                }
                if (ms.Manifest.mode == "scheduled")
                {
                    return RunScheduledOnceLocked(ms, out error);
                }
                return StartInternalLocked(ms, false, out error);
            }
        }

        public bool UnloadServiceResources(string id, out string error)
        {
            error = null;
            ManagedService ms = GetService(id);
            if (ms == null) { error = "Service not found: " + id; return false; }

            lock (ms.LifecycleLock)
            {
                if (_shuttingDown || ms.Removed)
                {
                    error = "Service removed or shutting down";
                    return false;
                }
                ManagedRunInstance inst = ms.ActiveRun;
                if (inst == null || inst.HasExited)
                {
                    error = "Service is not running a managed instance to unload";
                    return false;
                }
                if (string.IsNullOrWhiteSpace(inst.StopUrl))
                {
                    error = "Running instance has no stop_url configured; use /stop to terminate process";
                    return false;
                }
                bool ok = TryPostStopUrl(inst.StopUrl, ms.Logs);
                if (!ok)
                {
                    error = "stop_url request failed";
                    return false;
                }
                ms.Logs.Append("SYS", string.Format("Triggered resource unload for gen={0} via {1}", inst.Generation, inst.StopUrl));
                NotifyStateChanged();
                return true;
            }
        }

        public bool GetFullManifest(string id, out ServiceManifest manifest, out string sha256)
        {
            manifest = null;
            sha256 = null;
            ManagedService ms = GetService(id);
            if (ms == null) return false;
            lock (ms.StateLock)
            {
                manifest = ms.Manifest.Clone();
                sha256 = ms.ManifestSha256;
            }
            return true;
        }

        public bool CreateManifest(string rawJson, out string error, out int statusCode)
        {
            error = null;
            statusCode = 200;
            ServiceManifest m;
            try
            {
                m = JsonUtil.ParseManifestStrict(rawJson);
            }
            catch (Exception ex)
            {
                error = "Invalid manifest JSON: " + ex.Message;
                statusCode = 400;
                return false;
            }
            string validation = m.Validate();
            if (validation != null)
            {
                error = validation;
                statusCode = 400;
                return false;
            }

            lock (_reloadLock)
            {
                if (_shuttingDown)
                {
                    error = "Supervisor is shutting down";
                    statusCode = 503;
                    return false;
                }
                string target = Path.Combine(_servicesDir, m.id + ".json");
                if (File.Exists(target))
                {
                    error = "Service '" + m.id + "' already exists; use PUT /api/services/" + m.id + " to update";
                    statusCode = 409;
                    return false;
                }
                JsonUtil.WriteTextAtomic(target, JsonUtil.SerializePretty(m), true);
                _supervisorLogs.Append("SYS", "Created manifest: " + m.id);
                ReloadAllLocked();
                return true;
            }
        }

        public bool UpdateManifest(string id, string rawJson, string expectedShaHeader, out string error, out int statusCode)
        {
            error = null;
            statusCode = 200;
            if (!ServiceManifest.IsValidId(id))
            {
                error = "Invalid service id";
                statusCode = 400;
                return false;
            }

            Dictionary<string, object> patch;
            try
            {
                patch = JsonUtil.DeserializeDict(rawJson);
            }
            catch (Exception ex)
            {
                error = "Invalid JSON: " + ex.Message;
                statusCode = 400;
                return false;
            }
            if (patch == null)
            {
                error = "Body must be a JSON object";
                statusCode = 400;
                return false;
            }

            if (patch.ContainsKey("id"))
            {
                string bodyId = patch["id"] as string;
                if (!string.Equals(bodyId, id, StringComparison.OrdinalIgnoreCase))
                {
                    error = "Service id cannot be changed during update";
                    statusCode = 400;
                    return false;
                }
            }

            string expectedSha = !string.IsNullOrWhiteSpace(expectedShaHeader)
                ? expectedShaHeader.Trim().Trim('"')
                : JsonUtil.RequireOptionalString(patch, "expected_sha256", "");

            if (string.IsNullOrWhiteSpace(expectedSha))
            {
                error = "Precondition required: provide If-Match header or expected_sha256";
                statusCode = 428;
                return false;
            }

            // Entire read-check-merge-write-reload runs atomically under _reloadLock
            lock (_reloadLock)
            {
                if (_shuttingDown)
                {
                    error = "Supervisor is shutting down";
                    statusCode = 503;
                    return false;
                }

                string target = Path.Combine(_servicesDir, id + ".json");
                if (!File.Exists(target))
                {
                    error = "Service manifest not found: " + id;
                    statusCode = 404;
                    return false;
                }

                ServiceManifest diskManifest;
                string diskSha;
                try
                {
                    JsonUtil.RejectReparsePoint(target);
                    string diskText = File.ReadAllText(target, Encoding.UTF8);
                    diskManifest = JsonUtil.ParseManifestStrict(diskText);
                    string verr = diskManifest.Validate();
                    if (verr != null) throw new InvalidOperationException(verr);
                    diskSha = JsonUtil.Sha256Hex(JsonUtil.Serialize(diskManifest));
                }
                catch (Exception ex)
                {
                    error = "Existing manifest on disk is unreadable or invalid: " + ex.Message;
                    statusCode = 409;
                    return false;
                }

                if (!string.Equals(expectedSha, diskSha, StringComparison.OrdinalIgnoreCase))
                {
                    error = "Manifest version conflict (If-Match mismatch); reload latest manifest and retry";
                    statusCode = 409;
                    return false;
                }

                ServiceManifest merged;
                try
                {
                    merged = JsonUtil.MergeManifestPatch(diskManifest, patch);
                    merged.id = diskManifest.id;
                }
                catch (Exception ex)
                {
                    error = ex.Message;
                    statusCode = 400;
                    return false;
                }

                string validation = merged.Validate();
                if (validation != null)
                {
                    error = validation;
                    statusCode = 400;
                    return false;
                }

                JsonUtil.WriteTextAtomic(target, JsonUtil.SerializePretty(merged), true);
                _supervisorLogs.Append("SYS", "Updated manifest: " + merged.id);
                ReloadAllLocked();
                return true;
            }
        }

        public bool DeleteManifest(string id, out string error, out int statusCode)
        {
            error = null;
            statusCode = 200;
            if (!ServiceManifest.IsValidId(id))
            {
                error = "Invalid service id";
                statusCode = 400;
                return false;
            }
            lock (_reloadLock)
            {
                if (_shuttingDown)
                {
                    error = "Supervisor is shutting down";
                    statusCode = 503;
                    return false;
                }
                string target = Path.Combine(_servicesDir, id + ".json");
                if (!File.Exists(target))
                {
                    error = "Manifest file not found for id: " + id;
                    statusCode = 404;
                    return false;
                }
                JsonUtil.RejectReparsePoint(target);
                File.Delete(target);
                _supervisorLogs.Append("SYS", "Deleted manifest: " + id);
                ReloadAllLocked();
                return true;
            }
        }

        public bool ApplyPreset(string presetId, out string error)
        {
            error = null;
            if (_shuttingDown) { error = "Supervisor is shutting down"; return false; }

            PresetConfig target = null;
            lock (_mapLock)
            {
                foreach (PresetConfig p in _presets)
                {
                    if (string.Equals(p.id, presetId, StringComparison.OrdinalIgnoreCase))
                    {
                        target = p;
                        break;
                    }
                }
            }
            if (target == null)
            {
                error = "Preset not found: " + presetId;
                return false;
            }

            _supervisorLogs.Append("SYS", "Applying preset: " + target.id);
            List<ManagedService> snapshot;
            lock (_mapLock)
            {
                snapshot = new List<ManagedService>(_services.Values);
            }

            foreach (ManagedService ms in snapshot)
            {
                bool shouldStop = target.stop_groups.Contains(ms.Manifest.group) || target.stop_services.Contains(ms.Manifest.id);
                bool shouldStart = target.start_groups.Contains(ms.Manifest.group) || target.start_services.Contains(ms.Manifest.id);

                OnDemandProxy detachedProxy = null;
                lock (ms.LifecycleLock)
                {
                    if (_shuttingDown || ms.Removed) continue;

                    if (shouldStop)
                    {
                        lock (ms.StateLock) { ms.AllowedByPreset = false; }
                        detachedProxy = StopInternalLocked(ms, true);
                    }
                    else if (shouldStart)
                    {
                        lock (ms.StateLock) { ms.AllowedByPreset = true; }
                        if (ms.Manifest.enabled)
                        {
                            if (ms.Manifest.mode == "always" || ms.Manifest.mode == "on_demand")
                            {
                                ActivateInternalLocked(ms);
                            }
                            else if (ms.Manifest.mode == "scheduled")
                            {
                                lock (ms.StateLock)
                                {
                                    ms.State = "sleeping";
                                    ms.NextScheduledRunUtc = DateTime.UtcNow.AddSeconds(Math.Min(5, ms.Manifest.schedule_interval_sec));
                                }
                            }
                        }
                    }
                }
                if (detachedProxy != null) detachedProxy.WaitDrainedAndDispose();
            }

            NotifyStateChanged();
            return true;
        }

        private bool StartInternalLocked(ManagedService ms, bool skipAdoptionCheck, out string error)
        {
            error = null;
            if (_shuttingDown || ms.Removed || !ms.AllowedByPreset)
            {
                error = "Service is not permitted to start";
                return false;
            }

            if (ms.ActiveRun != null && !ms.ActiveRun.HasExited)
            {
                return true;
            }
            if (ms.ActiveRun != null)
            {
                ms.ActiveRun.Dispose();
                ms.ActiveRun = null;
            }

            if (!skipAdoptionCheck && ms.Manifest.adopt_existing && IsExternalAlreadyHealthy(ms.Manifest))
            {
                lock (ms.StateLock)
                {
                    ms.State = "adopted";
                    ms.Health = "healthy";
                    ms.AdoptedConsecutiveFails = 0;
                    ms.LastError = "";
                }
                ms.Logs.Append("SYS", "Detected already-running external service; adopted without duplicate spawn.");
                NotifyStateChanged();
                return true;
            }

            string resolvedExe;
            string cmdErr = ServiceManifest.ResolveExecutablePath(ms.Manifest.command, out resolvedExe);
            if (cmdErr != null)
            {
                error = cmdErr;
                lock (ms.StateLock) { ms.State = "error"; ms.LastError = cmdErr; }
                ms.Logs.Append("ERR", cmdErr);
                NotifyStateChanged();
                return false;
            }

            if (!string.IsNullOrWhiteSpace(ms.Manifest.cwd) && !Directory.Exists(ms.Manifest.cwd))
            {
                error = "Working directory does not exist: " + ms.Manifest.cwd;
                lock (ms.StateLock) { ms.State = "error"; ms.LastError = error; }
                ms.Logs.Append("ERR", error);
                NotifyStateChanged();
                return false;
            }

            long gen;
            lock (ms.StateLock)
            {
                ms.StoppingIntentionally = false;
                ms.PendingRestart = false;
                ms.State = "starting";
                ms.LastError = "";
                ms.Generation++;
                gen = ms.Generation;
            }

            ManagedRunInstance inst = null;
            try
            {
                inst = ManagedRunInstance.SpawnInJob(
                    gen,
                    resolvedExe,
                    ms.Manifest.args,
                    ms.Manifest.cwd,
                    ms.Manifest.env,
                    ms.Manifest.stop_url,
                    false);

                // Publish ActiveRun BEFORE StartMonitoring so even an instant 0ms exit never loses its callback!
                lock (ms.StateLock)
                {
                    ms.ActiveRun = inst;
                    ms.StartedAt = inst.StartedUtc;
                    ms.LastActivityAt = inst.StartedUtc;
                    ms.State = (ms.Manifest.mode == "on_demand") ? "starting" : "running";
                    ms.Health = (string.IsNullOrWhiteSpace(ms.Manifest.health_url) && ms.Manifest.port <= 0) ? "healthy" : "unknown";
                    ms.NextHealthProbeUtc = DateTime.UtcNow.AddSeconds(2);
                }

                inst.StartMonitoring(
                    delegate(string tag, string line) { ms.Logs.Append(tag, line); },
                    delegate(ManagedRunInstance exitedInst, int code) { OnManagedRunExited(ms, exitedInst, code); });

                ms.Logs.Append("SYS", string.Format("Started PID={0} gen={1} exe={2}", inst.Pid, gen, resolvedExe));
                NotifyStateChanged();
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                lock (ms.StateLock)
                {
                    if (inst != null && ms.ActiveRun == inst) ms.ActiveRun = null;
                    ms.State = "error";
                    ms.LastError = ex.Message;
                }
                if (inst != null) { try { inst.TerminateTreeAndDispose(); } catch { } }
                ms.Logs.Append("ERR", "Failed to start: " + ex.Message);
                NotifyStateChanged();
                return false;
            }
        }

        private bool RunScheduledOnceLocked(ManagedService ms, out string error)
        {
            error = null;
            if (_shuttingDown || ms.Removed || !ms.AllowedByPreset)
            {
                error = "Service is not permitted to run";
                return false;
            }
            if (ms.ActiveRun != null && !ms.ActiveRun.HasExited)
            {
                error = "Previous scheduled run is still active";
                ms.Logs.Append("SYS", "Skipping scheduled run; previous run still active.");
                return false;
            }
            if (ms.ActiveRun != null)
            {
                ms.ActiveRun.Dispose();
                ms.ActiveRun = null;
            }

            string resolvedExe;
            string cmdErr = ServiceManifest.ResolveExecutablePath(ms.Manifest.command, out resolvedExe);
            if (cmdErr != null)
            {
                error = cmdErr;
                lock (ms.StateLock) { ms.State = "error"; ms.LastError = cmdErr; }
                ms.Logs.Append("ERR", cmdErr);
                NotifyStateChanged();
                return false;
            }
            if (!string.IsNullOrWhiteSpace(ms.Manifest.cwd) && !Directory.Exists(ms.Manifest.cwd))
            {
                error = "Working directory does not exist: " + ms.Manifest.cwd;
                lock (ms.StateLock) { ms.State = "error"; ms.LastError = error; }
                ms.Logs.Append("ERR", error);
                NotifyStateChanged();
                return false;
            }

            long gen;
            lock (ms.StateLock)
            {
                ms.StoppingIntentionally = false;
                ms.State = "running_job";
                ms.LastRunAt = DateTime.UtcNow;
                ms.NextScheduledRunUtc = DateTime.UtcNow.AddSeconds(ms.Manifest.schedule_interval_sec);
                ms.Generation++;
                gen = ms.Generation;
            }

            ManagedRunInstance inst = null;
            try
            {
                inst = ManagedRunInstance.SpawnInJob(
                    gen,
                    resolvedExe,
                    ms.Manifest.args,
                    ms.Manifest.cwd,
                    ms.Manifest.env,
                    ms.Manifest.stop_url,
                    true);

                // Publish ActiveRun BEFORE StartMonitoring!
                lock (ms.StateLock)
                {
                    ms.ActiveRun = inst;
                    ms.StartedAt = inst.StartedUtc;
                }

                inst.StartMonitoring(
                    delegate(string tag, string line) { ms.Logs.Append(tag, line); },
                    delegate(ManagedRunInstance exitedInst, int code) { OnScheduledRunExited(ms, exitedInst, code); });

                ms.Logs.Append("SYS", string.Format("Scheduled run started PID={0} gen={1}", inst.Pid, gen));
                NotifyStateChanged();
                return true;
            }
            catch (Exception ex)
            {
                error = ex.Message;
                lock (ms.StateLock)
                {
                    if (inst != null && ms.ActiveRun == inst) ms.ActiveRun = null;
                    ms.State = "error";
                    ms.LastError = ex.Message;
                }
                if (inst != null) { try { inst.TerminateTreeAndDispose(); } catch { } }
                ms.Logs.Append("ERR", "Scheduled run failed: " + ex.Message);
                NotifyStateChanged();
                return false;
            }
        }

        private void OnScheduledRunExited(ManagedService ms, ManagedRunInstance exitedInst, int code)
        {
            try { exitedInst.Dispose(); } catch { }

            lock (ms.StateLock)
            {
                if (ms.ActiveRun != exitedInst) return;
                ms.ActiveRun = null;
                ms.LastExitCode = code;
                ms.State = ms.AllowedByPreset ? "sleeping" : "stopped";
                ms.Health = (code == 0) ? "healthy" : "unhealthy";
                ms.LastError = (code == 0) ? "" : ("Scheduled exit code " + code);
                ms.Logs.Append("SYS", string.Format("Scheduled run gen={0} finished exit={1}", exitedInst.Generation, code));
            }
            NotifyStateChanged();
        }

        private void OnManagedRunExited(ManagedService ms, ManagedRunInstance exitedInst, int code)
        {
            try { exitedInst.Dispose(); } catch { }

            lock (ms.StateLock)
            {
                if (ms.ActiveRun != exitedInst) return;
                ms.ActiveRun = null;
                ms.LastExitCode = code;
                ms.Logs.Append("SYS", string.Format("Process PID={0} gen={1} exited with code {2}", exitedInst.Pid, exitedInst.Generation, code));

                if (ms.StoppingIntentionally || _shuttingDown || ms.Removed || !ms.AllowedByPreset)
                {
                    ms.State = (ms.Manifest.mode == "on_demand" && ms.Proxy != null && ms.Proxy.IsListening && ms.AllowedByPreset) ? "sleeping" : "stopped";
                    ms.Health = "unknown";
                    NotifyStateChanged();
                    return;
                }

                if (ms.Manifest.mode == "on_demand")
                {
                    ms.State = (ms.Proxy != null && ms.Proxy.IsListening) ? "sleeping" : "stopped";
                    ms.Health = (code == 0) ? "unknown" : "unhealthy";
                    if (code != 0) ms.LastError = "Child exited unexpectedly (code " + code + ")";
                    NotifyStateChanged();
                    return;
                }

                bool shouldRestart = false;
                if (ms.Manifest.restart_policy == "always") shouldRestart = true;
                else if (ms.Manifest.restart_policy == "on_failure" && code != 0) shouldRestart = true;

                if (!shouldRestart || ms.Manifest.mode == "manual")
                {
                    ms.State = "stopped";
                    ms.Health = (code == 0) ? "unknown" : "unhealthy";
                    NotifyStateChanged();
                    return;
                }

                DateTime now = DateTime.UtcNow;
                while (ms.RecentRestartTimes.Count > 0 && (now - ms.RecentRestartTimes.Peek()).TotalSeconds > ms.Manifest.restart_window_sec)
                {
                    ms.RecentRestartTimes.Dequeue();
                }

                if (ms.Manifest.max_restarts > 0 && ms.RecentRestartTimes.Count >= ms.Manifest.max_restarts)
                {
                    ms.State = "tripped";
                    ms.Health = "unhealthy";
                    ms.PendingRestart = false;
                    ms.LastError = string.Format("Circuit breaker tripped ({0} restarts in {1}s)", ms.RecentRestartTimes.Count, ms.Manifest.restart_window_sec);
                    ms.Logs.Append("ERR", ms.LastError);
                    _supervisorLogs.Append("ERR", string.Format("[{0}] {1}", ms.Manifest.id, ms.LastError));
                    NotifyStateChanged();
                    return;
                }

                ms.RecentRestartTimes.Enqueue(now);
                ms.TotalRestarts++;
                int backoff = Math.Min(30, 1 << Math.Min(5, ms.ConsecutiveBackoffLevel));
                ms.ConsecutiveBackoffLevel = Math.Min(5, ms.ConsecutiveBackoffLevel + 1);
                ms.PendingRestart = true;
                ms.NextRestartAtUtc = now.AddSeconds(backoff);
                ms.State = "starting";
                ms.Health = "unhealthy";
                ms.LastError = string.Format("Exited (code {0}); restarting in {1}s", code, backoff);
                ms.Logs.Append("SYS", ms.LastError);
            }
            NotifyStateChanged();
        }

        private void StopServiceSerialized(ManagedService ms, bool stopProxyToo)
        {
            OnDemandProxy detachedProxy = null;
            lock (ms.LifecycleLock)
            {
                detachedProxy = StopInternalLocked(ms, stopProxyToo);
            }
            // Drain proxy tasks strictly OUTSIDE LifecycleLock to eliminate lock inversion!
            if (detachedProxy != null) detachedProxy.WaitDrainedAndDispose();
        }

        private OnDemandProxy StopInternalLocked(ManagedService ms, bool stopProxyToo)
        {
            ManagedRunInstance instToStop;
            OnDemandProxy proxyToStop = null;
            string stopUrl = "";

            lock (ms.StateLock)
            {
                ms.StoppingIntentionally = true;
                ms.PendingRestart = false;
                instToStop = ms.ActiveRun;
                ms.ActiveRun = null;
                if (instToStop != null) stopUrl = instToStop.StopUrl;
                if (stopProxyToo && ms.Proxy != null)
                {
                    proxyToStop = ms.Proxy;
                    ms.Proxy = null;
                }
            }

            if (proxyToStop != null)
            {
                // Non-blocking cancellation & listener close inside LifecycleLock; caller drains tasks outside lock!
                try { proxyToStop.BeginStop(); } catch { }
            }

            if (instToStop != null)
            {
                if (!string.IsNullOrWhiteSpace(stopUrl))
                {
                    TryPostStopUrl(stopUrl, ms.Logs);
                    Thread.Sleep(350);
                }
                instToStop.TerminateTreeAndDispose();
                ms.Logs.Append("SYS", string.Format("Stopped managed service tree (PID={0}, gen={1}).", instToStop.Pid, instToStop.Generation));
            }

            lock (ms.StateLock)
            {
                ms.State = (!stopProxyToo && ms.Manifest.mode == "on_demand" && ms.Proxy != null && ms.Proxy.IsListening && ms.AllowedByPreset)
                    ? "sleeping"
                    : "stopped";
                ms.Health = "unknown";
            }
            return proxyToStop;
        }

        private void WatchdogLoop()
        {
            while (_running && !_shuttingDown)
            {
                try
                {
                    List<ManagedService> list;
                    lock (_mapLock)
                    {
                        list = new List<ManagedService>(_services.Values);
                    }
                    DateTime now = DateTime.UtcNow;

                    foreach (ManagedService ms in list)
                    {
                        if (!_running || _shuttingDown) break;

                        bool needRestart = false;
                        lock (ms.StateLock)
                        {
                            if (ms.PendingRestart && now >= ms.NextRestartAtUtc && ms.AllowedByPreset && !ms.Removed)
                            {
                                needRestart = true;
                            }
                        }
                        if (needRestart)
                        {
                            lock (ms.LifecycleLock)
                            {
                                bool stillDue = false;
                                lock (ms.StateLock)
                                {
                                    if (ms.PendingRestart && DateTime.UtcNow >= ms.NextRestartAtUtc && ms.AllowedByPreset && !ms.Removed && !_shuttingDown)
                                    {
                                        ms.PendingRestart = false;
                                        stillDue = true;
                                    }
                                }
                                if (stillDue)
                                {
                                    string err;
                                    StartInternalLocked(ms, false, out err);
                                }
                            }
                            continue;
                        }

                        bool needSchedule = false;
                        lock (ms.StateLock)
                        {
                            if (ms.Manifest.enabled && ms.AllowedByPreset && !ms.Removed && ms.Manifest.mode == "scheduled"
                                && now >= ms.NextScheduledRunUtc && (ms.ActiveRun == null || ms.ActiveRun.HasExited))
                            {
                                needSchedule = true;
                            }
                        }
                        if (needSchedule)
                        {
                            lock (ms.LifecycleLock)
                            {
                                if (ms.Manifest.enabled && ms.AllowedByPreset && !ms.Removed && !_shuttingDown && ms.Manifest.mode == "scheduled"
                                    && DateTime.UtcNow >= ms.NextScheduledRunUtc && (ms.ActiveRun == null || ms.ActiveRun.HasExited))
                                {
                                    string err;
                                    RunScheduledOnceLocked(ms, out err);
                                }
                            }
                            continue;
                        }

                        bool needIdleUnload = false;
                        lock (ms.StateLock)
                        {
                            if (ms.Manifest.mode == "on_demand" && ms.ActiveRun != null && !ms.ActiveRun.HasExited)
                            {
                                OnDemandProxy curProxy = ms.Proxy;
                                int activeConns = (curProxy != null) ? curProxy.ActiveConnections : 0;
                                DateTime? lastAct = (curProxy != null && curProxy.LastActivityUtc.HasValue) ? curProxy.LastActivityUtc : ms.LastActivityAt;
                                if (activeConns == 0 && lastAct.HasValue && (now - lastAct.Value).TotalSeconds >= ms.Manifest.EffectiveIdleStopSec())
                                {
                                    needIdleUnload = true;
                                }
                            }
                        }
                        if (needIdleUnload)
                        {
                            lock (ms.LifecycleLock)
                            {
                                bool stillIdle = false;
                                lock (ms.StateLock)
                                {
                                    if (ms.Manifest.mode == "on_demand" && ms.ActiveRun != null && !ms.ActiveRun.HasExited)
                                    {
                                        OnDemandProxy curProxy = ms.Proxy;
                                        int activeConns = (curProxy != null) ? curProxy.ActiveConnections : 0;
                                        DateTime? lastAct = (curProxy != null && curProxy.LastActivityUtc.HasValue) ? curProxy.LastActivityUtc : ms.LastActivityAt;
                                        if (activeConns == 0 && lastAct.HasValue && (DateTime.UtcNow - lastAct.Value).TotalSeconds >= ms.Manifest.EffectiveIdleStopSec())
                                        {
                                            stillIdle = true;
                                        }
                                    }
                                }
                                if (stillIdle)
                                {
                                    ms.Logs.Append("SYS", string.Format("Idle for {0}s; unloading on-demand service.", ms.Manifest.EffectiveIdleStopSec()));
                                    StopInternalLocked(ms, false);
                                    NotifyStateChanged();
                                }
                            }
                            continue;
                        }

                        bool doProbe = false;
                        string probeState = null;
                        ManagedRunInstance probeInst = null;
                        ServiceManifest probeManifest = null;
                        lock (ms.StateLock)
                        {
                            probeState = ms.State;
                            probeInst = ms.ActiveRun;
                            if ((probeState == "running" || probeState == "adopted") && now >= ms.NextHealthProbeUtc)
                            {
                                ms.NextHealthProbeUtc = now.AddSeconds(ms.Manifest.health_interval_sec);
                                probeManifest = ms.Manifest.Clone();
                                doProbe = true;
                            }
                        }
                        if (doProbe && probeManifest != null)
                        {
                            bool healthy = EvaluateHealth(probeManifest, probeState == "running");
                            bool shouldTakeover = false;
                            lock (ms.StateLock)
                            {
                                if (probeState == "running" && ms.ActiveRun == probeInst && ms.State == "running")
                                {
                                    ms.Health = healthy ? "healthy" : "unhealthy";
                                    if (healthy && ms.StartedAt.HasValue && (DateTime.UtcNow - ms.StartedAt.Value).TotalSeconds > 30)
                                    {
                                        ms.ConsecutiveBackoffLevel = 0;
                                    }
                                }
                                else if (probeState == "adopted" && ms.State == "adopted" && ms.ActiveRun == null)
                                {
                                    if (healthy)
                                    {
                                        ms.Health = "healthy";
                                        ms.AdoptedConsecutiveFails = 0;
                                    }
                                    else
                                    {
                                        ms.AdoptedConsecutiveFails++;
                                        ms.Health = "unhealthy";
                                        if (ms.AdoptedConsecutiveFails >= AdoptedLossThreshold)
                                        {
                                            ms.State = "stopped";
                                            ms.Logs.Append("SYS", string.Format("Adopted external service failed {0} consecutive health checks; taking over.", AdoptedLossThreshold));
                                            shouldTakeover = (ms.Manifest.enabled && ms.AllowedByPreset && ms.Manifest.mode == "always" && !ms.Removed);
                                        }
                                    }
                                }
                            }
                            if (shouldTakeover)
                            {
                                lock (ms.LifecycleLock)
                                {
                                    if (ms.State == "stopped" && ms.Manifest.enabled && ms.AllowedByPreset && !ms.Removed && !_shuttingDown)
                                    {
                                        string err;
                                        StartInternalLocked(ms, true, out err);
                                    }
                                }
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    _supervisorLogs.Append("ERR", "Watchdog tick error: " + ex.Message);
                }

                if (_watchdogWake.WaitOne(1000)) break;
            }
        }

        private bool IsExternalAlreadyHealthy(ServiceManifest m)
        {
            if (!string.IsNullOrWhiteSpace(m.health_url)) return ProbeHttpHealth(m.health_url, 1500);
            if (m.port > 0) return ProbeTcpPort(m.port, 500);
            return false;
        }

        private bool EvaluateHealth(ServiceManifest m, bool isManagedProcess)
        {
            if (!string.IsNullOrWhiteSpace(m.health_url)) return ProbeHttpHealth(m.health_url, 2000);
            if (m.mode == "on_demand" && m.upstream_port > 0) return ProbeTcpPort(m.upstream_port, 500);
            if (m.port > 0) return ProbeTcpPort(m.port, 500);
            return isManagedProcess;
        }

        private static bool ProbeTcpPort(int port, int timeoutMs)
        {
            if (port <= 0) return false;
            TcpClient client = new TcpClient();
            try
            {
                IAsyncResult ar = client.BeginConnect(IPAddress.Loopback, port, null, null);
                if (!ar.AsyncWaitHandle.WaitOne(timeoutMs, false)) return false;
                client.EndConnect(ar);
                return true;
            }
            catch { return false; }
            finally { try { client.Close(); } catch { } }
        }

        private static bool ProbeHttpHealth(string url, int timeoutMs)
        {
            if (!ServiceManifest.IsLoopbackHttpUrl(url)) return false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "GET";
                req.AllowAutoRedirect = false;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    int code = (int)resp.StatusCode;
                    return code >= 200 && code < 300;
                }
            }
            catch { return false; }
        }

        private static bool TryPostStopUrl(string url, ServiceLogBuffer logs)
        {
            if (!ServiceManifest.IsLoopbackHttpUrl(url))
            {
                logs.Append("ERR", "Refusing non-loopback stop_url: " + url);
                return false;
            }
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.AllowAutoRedirect = false;
                req.ContentLength = 0;
                req.Timeout = 4000;
                req.Proxy = null;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    int code = (int)resp.StatusCode;
                    return code >= 200 && code < 300;
                }
            }
            catch (Exception ex)
            {
                logs.Append("ERR", "stop_url failed: " + ex.Message);
                return false;
            }
        }

        private ManagedService GetService(string id)
        {
            if (string.IsNullOrEmpty(id)) return null;
            lock (_mapLock)
            {
                ManagedService ms;
                if (_services.TryGetValue(id, out ms)) return ms;
                return null;
            }
        }

        public List<ServiceSnapshot> GetSnapshots()
        {
            List<ManagedService> list;
            lock (_mapLock)
            {
                list = new List<ManagedService>(_services.Values);
            }
            list.Sort(delegate(ManagedService a, ManagedService b)
            {
                int g = string.Compare(a.Manifest.group, b.Manifest.group, StringComparison.OrdinalIgnoreCase);
                if (g != 0) return g;
                return string.Compare(a.Manifest.id, b.Manifest.id, StringComparison.OrdinalIgnoreCase);
            });

            List<ServiceSnapshot> snaps = new List<ServiceSnapshot>(list.Count);
            foreach (ManagedService ms in list) snaps.Add(BuildSnapshot(ms));
            return snaps;
        }

        private ServiceSnapshot BuildSnapshot(ManagedService ms)
        {
            ServiceSnapshot s = new ServiceSnapshot();
            ManagedRunInstance inst;
            lock (ms.StateLock)
            {
                s.id = ms.Manifest.id;
                s.name = ms.Manifest.name;
                s.description = ms.Manifest.description;
                s.group = ms.Manifest.group;
                s.enabled = ms.Manifest.enabled;
                s.allowed_by_preset = ms.AllowedByPreset;
                s.mode = ms.Manifest.mode;
                s.state = ms.State;
                s.health = ms.Health;
                s.port = ms.Manifest.port;
                s.upstream_port = ms.Manifest.upstream_port;
                s.restarts = ms.TotalRestarts;
                s.last_exit_code = ms.LastExitCode;
                s.last_error = ms.LastError ?? "";
                s.started_at = ms.StartedAt.HasValue ? ms.StartedAt.Value.ToString("o") : "";
                s.last_run_at = ms.LastRunAt.HasValue ? ms.LastRunAt.Value.ToString("o") : "";
                OnDemandProxy curProxy = ms.Proxy;
                DateTime? lastAct = (curProxy != null && curProxy.LastActivityUtc.HasValue) ? curProxy.LastActivityUtc : ms.LastActivityAt;
                s.last_activity_at = lastAct.HasValue ? lastAct.Value.ToString("o") : "";
                s.active_connections = (curProxy != null) ? curProxy.ActiveConnections : 0;
                s.idle_stop_min = ms.Manifest.idle_stop_min;
                s.idle_stop_sec = ms.Manifest.EffectiveIdleStopSec();
                s.schedule_interval_sec = ms.Manifest.schedule_interval_sec;
                s.health_url = ms.Manifest.health_url;
                s.stop_url = ms.Manifest.stop_url;
                s.command = ms.Manifest.command;
                s.args = new List<string>(ms.Manifest.args);
                s.cwd = ms.Manifest.cwd;
                s.tags = new List<string>(ms.Manifest.tags);
                s.manifest_sha256 = ms.ManifestSha256;
                inst = ms.ActiveRun;
            }

            int rootPid = 0;
            List<int> pids = new List<int>();
            if (inst != null && !inst.HasExited)
            {
                rootPid = inst.Pid;
                s.managed_by_job = (inst.Job != null && inst.Job.IsValid);
                if (s.managed_by_job) pids = inst.Job.GetProcessIds();
                if (pids.Count == 0 && rootPid > 0) pids.Add(rootPid);
            }
            s.pid = rootPid;
            s.tree_process_count = pids.Count;
            long totalBytes = 0;
            foreach (int pid in pids)
            {
                try
                {
                    using (Process p = Process.GetProcessById(pid)) { totalBytes += p.WorkingSet64; }
                }
                catch { }
            }
            s.ram_mb = Math.Round(totalBytes / (1024.0 * 1024.0), 1);
            return s;
        }

        public List<PresetConfig> GetPresets()
        {
            lock (_mapLock) { return new List<PresetConfig>(_presets); }
        }

        public Dictionary<string, string> GetManifestErrors()
        {
            lock (_mapLock) { return new Dictionary<string, string>(_manifestErrors); }
        }

        public List<string> GetServiceLogs(string id, int tail)
        {
            if (string.Equals(id, "_supervisor", StringComparison.OrdinalIgnoreCase)) return _supervisorLogs.Tail(tail);
            ManagedService ms = GetService(id);
            if (ms == null) return null;
            return ms.Logs.Tail(tail);
        }

        public string GetOverallHealthLevel()
        {
            List<ServiceSnapshot> snaps = GetSnapshots();
            bool hasError = false;
            bool hasDegraded = false;
            foreach (ServiceSnapshot s in snaps)
            {
                if (s.state == "tripped" || s.state == "error") hasError = true;
                else if (s.enabled && s.allowed_by_preset && (s.health == "unhealthy" || (s.mode == "always" && s.state == "stopped"))) hasDegraded = true;
            }
            if (hasError) return "red";
            if (hasDegraded) return "amber";
            return "green";
        }

        private void NotifyStateChanged()
        {
            Action handler = StateChanged;
            if (handler != null) { try { handler(); } catch { } }
        }

        public void ShutdownAll()
        {
            if (Interlocked.Exchange(ref _shutdownOnce, 1) != 0) return;
            _shuttingDown = true;
            _running = false;
            _supervisorLogs.Append("SYS", "Shutting down BEACON Local Supervisor cleanly.");

            try { _watchdogWake.Set(); } catch { }

            if (_watcher != null)
            {
                try { _watcher.EnableRaisingEvents = false; _watcher.Dispose(); } catch { }
                _watcher = null;
            }
            if (_reloadDebounce != null)
            {
                try { _reloadDebounce.Dispose(); } catch { }
                _reloadDebounce = null;
            }

            Thread wt = _watchdogThread;
            if (wt == null || !wt.IsAlive)
            {
                _watchdogExitedCleanly = true;
            }
            else
            {
                _watchdogExitedCleanly = wt.Join(15000);
                if (!_watchdogExitedCleanly)
                {
                    _supervisorLogs.Append("ERR", "Watchdog thread did not exit within 15s; retaining wake handle to avoid ObjectDisposedException.");
                }
            }

            // Drain any in-flight reload/manifest write before stopping all services
            lock (_reloadLock)
            {
                List<ManagedService> list;
                lock (_mapLock) { list = new List<ManagedService>(_services.Values); }
                foreach (ManagedService ms in list)
                {
                    ms.Removed = true;
                    StopServiceSerialized(ms, true);
                }
            }
        }

        public void Dispose()
        {
            if (!_disposed)
            {
                _disposed = true;
                ShutdownAll();
                if (_watchdogExitedCleanly)
                {
                    try { _watchdogWake.Dispose(); } catch { }
                }
            }
        }
    }
}
