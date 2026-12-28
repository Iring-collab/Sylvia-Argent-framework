using System;
using System.Collections.Generic;
using System.IO;
using System.Text.RegularExpressions;

namespace Argent.Beacon.Supervisor
{
    public sealed class ServiceManifest
    {
        public string id;
        public string name;
        public string description;
        public string group;
        public bool enabled;
        public string mode; // always | on_demand | scheduled | manual
        public string command;
        public List<string> args;
        public string cwd;
        public Dictionary<string, string> env;
        public int port;
        public int upstream_port;
        public string health_url;
        public string stop_url;
        public int health_interval_sec;
        public int idle_stop_min;
        public int idle_stop_sec;
        public int schedule_interval_sec;
        public string restart_policy; // always | on_failure | never
        public int max_restarts;
        public int restart_window_sec;
        public int startup_timeout_sec;
        public bool adopt_existing;
        public List<string> tags;

        public ServiceManifest()
        {
            id = "";
            name = "";
            description = "";
            group = "core";
            enabled = true;
            mode = "always";
            command = "";
            args = new List<string>();
            cwd = "";
            env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            port = 0;
            upstream_port = 0;
            health_url = "";
            stop_url = "";
            health_interval_sec = 15;
            idle_stop_min = 30;
            idle_stop_sec = 0;
            schedule_interval_sec = 300;
            restart_policy = "on_failure";
            max_restarts = 5;
            restart_window_sec = 300;
            startup_timeout_sec = 25;
            adopt_existing = false;
            tags = new List<string>();
        }

        private static readonly Regex IdRegex = new Regex("^[a-z0-9][a-z0-9_-]{0,63}$", RegexOptions.Compiled);
        private static readonly Regex GroupRegex = new Regex("^[a-z0-9][a-z0-9_-]{0,31}$", RegexOptions.Compiled);
        private static readonly HashSet<string> ReservedWinNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "con", "prn", "aux", "nul",
            "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
            "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
            "_supervisor"
        };

        public static bool IsValidId(string candidate)
        {
            if (string.IsNullOrEmpty(candidate)) return false;
            if (!IdRegex.IsMatch(candidate)) return false;
            if (ReservedWinNames.Contains(candidate)) return false;
            return true;
        }

        public int EffectiveIdleStopSec()
        {
            if (idle_stop_sec > 0) return idle_stop_sec;
            return (idle_stop_min > 0 ? idle_stop_min : 30) * 60;
        }

        public ServiceManifest Clone()
        {
            ServiceManifest c = new ServiceManifest();
            c.id = id;
            c.name = name;
            c.description = description;
            c.group = group;
            c.enabled = enabled;
            c.mode = mode;
            c.command = command;
            c.args = new List<string>(args ?? new List<string>());
            c.cwd = cwd;
            c.env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (env != null)
            {
                foreach (KeyValuePair<string, string> kv in env) c.env[kv.Key] = kv.Value;
            }
            c.port = port;
            c.upstream_port = upstream_port;
            c.health_url = health_url;
            c.stop_url = stop_url;
            c.health_interval_sec = health_interval_sec;
            c.idle_stop_min = idle_stop_min;
            c.idle_stop_sec = idle_stop_sec;
            c.schedule_interval_sec = schedule_interval_sec;
            c.restart_policy = restart_policy;
            c.max_restarts = max_restarts;
            c.restart_window_sec = restart_window_sec;
            c.startup_timeout_sec = startup_timeout_sec;
            c.adopt_existing = adopt_existing;
            c.tags = new List<string>(tags ?? new List<string>());
            return c;
        }

        public string Validate()
        {
            if (!IsValidId(id))
            {
                return "Invalid service id (must match ^[a-z0-9][a-z0-9_-]{0,63}$ and not be a Windows reserved device name)";
            }
            if (string.IsNullOrWhiteSpace(name))
            {
                name = id;
            }
            if (string.IsNullOrWhiteSpace(group))
            {
                group = "core";
            }
            else if (!GroupRegex.IsMatch(group))
            {
                return "Invalid group name (must match ^[a-z0-9][a-z0-9_-]{0,31}$)";
            }
            if (string.IsNullOrWhiteSpace(command))
            {
                return "Service command is required";
            }
            string resolvedExe;
            string cmdErr = ResolveExecutablePath(command, out resolvedExe);
            if (cmdErr != null)
            {
                return cmdErr;
            }
            if (!string.IsNullOrWhiteSpace(cwd))
            {
                if (!Directory.Exists(cwd))
                {
                    return "Working directory (cwd) does not exist: " + cwd;
                }
            }
            if (mode != "always" && mode != "on_demand" && mode != "scheduled" && mode != "manual")
            {
                return "Invalid mode (must be always | on_demand | scheduled | manual)";
            }
            if (restart_policy != "always" && restart_policy != "on_failure" && restart_policy != "never")
            {
                return "Invalid restart_policy (must be always | on_failure | never)";
            }
            if (port < 0 || port > 65535 || upstream_port < 0 || upstream_port > 65535)
            {
                return "Port must be between 0 and 65535";
            }
            if (mode == "on_demand")
            {
                if (port <= 0 || upstream_port <= 0)
                {
                    return "on_demand mode requires both port (listen) and upstream_port (child)";
                }
                if (port == upstream_port)
                {
                    return "on_demand port and upstream_port must be different";
                }
            }
            if (mode == "scheduled" && schedule_interval_sec < 5)
            {
                return "scheduled mode requires schedule_interval_sec >= 5";
            }
            if (!string.IsNullOrWhiteSpace(health_url) && !IsLoopbackHttpUrl(health_url))
            {
                return "health_url must be a valid local http://127.0.0.1 or http://localhost URL";
            }
            if (!string.IsNullOrWhiteSpace(stop_url) && !IsLoopbackHttpUrl(stop_url))
            {
                return "stop_url must be a valid local http://127.0.0.1 or http://localhost URL";
            }
            if (health_interval_sec < 3) return "health_interval_sec must be >= 3";
            if (idle_stop_min < 1) return "idle_stop_min must be >= 1";
            if (idle_stop_sec < 0) return "idle_stop_sec must be >= 0";
            if (max_restarts < 0) return "max_restarts must be >= 0";
            if (restart_window_sec < 10) return "restart_window_sec must be >= 10";
            if (startup_timeout_sec < 3) return "startup_timeout_sec must be >= 3";
            if (args == null) args = new List<string>();
            if (env == null) env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (tags == null) tags = new List<string>();
            return null;
        }

        public static string ResolveExecutablePath(string command, out string resolved)
        {
            resolved = null;
            if (string.IsNullOrWhiteSpace(command)) return "Command is empty";
            string trimmed = command.Trim();

            string ext = Path.GetExtension(trimmed);
            if (!string.IsNullOrEmpty(ext))
            {
                if (!string.Equals(ext, ".exe", StringComparison.OrdinalIgnoreCase))
                {
                    return "Direct script/non-exe files (" + ext + ") are not allowed as command; invoke an explicit .exe binary";
                }
            }

            if (Path.IsPathRooted(trimmed) || trimmed.IndexOf('\\') >= 0 || trimmed.IndexOf('/') >= 0)
            {
                string full = Path.GetFullPath(trimmed);
                if (File.Exists(full))
                {
                    if (!full.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    {
                        return "Executable must be a .exe binary: " + full;
                    }
                    resolved = full;
                    return null;
                }
                if (string.IsNullOrEmpty(ext) && File.Exists(full + ".exe"))
                {
                    resolved = full + ".exe";
                    return null;
                }
                return "Executable not found: " + trimmed;
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string rawDir in dirs)
            {
                string d = rawDir.Trim().Trim('"');
                if (string.IsNullOrEmpty(d)) continue;
                try
                {
                    string candidate = Path.Combine(d, trimmed);
                    if (File.Exists(candidate) && candidate.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                    {
                        resolved = Path.GetFullPath(candidate);
                        return null;
                    }
                    if (string.IsNullOrEmpty(ext))
                    {
                        string withExe = candidate + ".exe";
                        if (File.Exists(withExe))
                        {
                            resolved = Path.GetFullPath(withExe);
                            return null;
                        }
                    }
                }
                catch { }
            }
            return "Executable not found on PATH: " + trimmed;
        }

        public static bool IsLoopbackHttpUrl(string raw)
        {
            Uri u;
            if (!Uri.TryCreate(raw, UriKind.Absolute, out u)) return false;
            if (u.Scheme != Uri.UriSchemeHttp && u.Scheme != Uri.UriSchemeHttps) return false;
            string host = (u.Host ?? "").ToLowerInvariant();
            return host == "127.0.0.1" || host == "localhost" || host == "::1";
        }

        public bool DiffersInExecution(ServiceManifest other)
        {
            if (other == null) return true;
            if (!string.Equals(command, other.command, StringComparison.OrdinalIgnoreCase)) return true;
            if (!string.Equals(cwd ?? "", other.cwd ?? "", StringComparison.OrdinalIgnoreCase)) return true;
            if (mode != other.mode) return true;
            if (port != other.port) return true;
            if (upstream_port != other.upstream_port) return true;
            if (enabled != other.enabled) return true;
            if (args.Count != other.args.Count) return true;
            for (int i = 0; i < args.Count; i++)
            {
                if (args[i] != other.args[i]) return true;
            }
            if (env.Count != other.env.Count) return true;
            foreach (KeyValuePair<string, string> kv in env)
            {
                string ov;
                if (!other.env.TryGetValue(kv.Key, out ov) || ov != kv.Value) return true;
            }
            return false;
        }
    }

    public sealed class PresetConfig
    {
        public string id;
        public string name;
        public string description;
        public List<string> start_groups;
        public List<string> stop_groups;
        public List<string> start_services;
        public List<string> stop_services;

        public PresetConfig()
        {
            id = "";
            name = "";
            description = "";
            start_groups = new List<string>();
            stop_groups = new List<string>();
            start_services = new List<string>();
            stop_services = new List<string>();
        }
    }

    public sealed class PresetFile
    {
        public List<PresetConfig> presets;

        public PresetFile()
        {
            presets = new List<PresetConfig>();
        }
    }

    public sealed class ServiceSnapshot
    {
        public string id;
        public string name;
        public string description;
        public string group;
        public bool enabled;
        public bool allowed_by_preset;
        public string mode;
        public string state; // stopped | starting | running | adopted | sleeping | tripped | error | running_job
        public string health; // unknown | healthy | unhealthy
        public int pid;
        public int tree_process_count;
        public double ram_mb;
        public int port;
        public int upstream_port;
        public int restarts;
        public int last_exit_code;
        public string last_error;
        public string started_at;
        public string last_run_at;
        public string last_activity_at;
        public int active_connections;
        public int idle_stop_min;
        public int idle_stop_sec;
        public int schedule_interval_sec;
        public string health_url;
        public string stop_url;
        public string command;
        public List<string> args;
        public string cwd;
        public List<string> tags;
        public bool managed_by_job;
        public string manifest_sha256;
    }
}
