using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Web.Script.Serialization;

namespace Argent.Beacon.Supervisor
{
    public static class JsonUtil
    {
        private static readonly HashSet<string> AllowedManifestKeys = new HashSet<string>(StringComparer.Ordinal)
        {
            "id", "name", "description", "group", "enabled", "mode",
            "command", "args", "cwd", "env",
            "port", "upstream_port", "health_url", "stop_url",
            "health_interval_sec", "idle_stop_min", "idle_stop_sec", "schedule_interval_sec",
            "restart_policy", "max_restarts", "restart_window_sec", "startup_timeout_sec",
            "adopt_existing", "tags"
        };

        private static JavaScriptSerializer CreateSerializer()
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            ser.MaxJsonLength = 8 * 1024 * 1024;
            return ser;
        }

        public static string Serialize(object obj)
        {
            return CreateSerializer().Serialize(obj);
        }

        public static string SerializePretty(object obj)
        {
            return FormatJson(Serialize(obj));
        }

        public static Dictionary<string, object> DeserializeDict(string json)
        {
            object parsed = CreateSerializer().DeserializeObject(json);
            return parsed as Dictionary<string, object>;
        }

        public static string Sha256Hex(string text)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(text ?? ""));
                StringBuilder sb = new StringBuilder(64);
                for (int i = 0; i < bytes.Length; i++) sb.Append(bytes[i].ToString("x2"));
                return sb.ToString();
            }
        }

        public static ServiceManifest ParseManifestStrict(string json)
        {
            Dictionary<string, object> d = DeserializeDict(json);
            if (d == null)
            {
                throw new InvalidOperationException("Manifest root must be a JSON object");
            }
            foreach (string k in d.Keys)
            {
                if (!AllowedManifestKeys.Contains(k))
                {
                    throw new InvalidOperationException("Unknown manifest field: " + k);
                }
            }

            ServiceManifest m = new ServiceManifest();
            m.id = RequireOptionalString(d, "id", "");
            m.name = RequireOptionalString(d, "name", "");
            m.description = RequireOptionalString(d, "description", "");
            m.group = RequireOptionalString(d, "group", "core");
            m.enabled = RequireOptionalBool(d, "enabled", true);
            m.mode = RequireOptionalString(d, "mode", "always");
            m.command = RequireOptionalString(d, "command", "");
            m.args = RequireOptionalStringList(d, "args");
            m.cwd = RequireOptionalString(d, "cwd", "");
            m.env = RequireOptionalStringMap(d, "env");
            m.port = RequireOptionalInt(d, "port", 0);
            m.upstream_port = RequireOptionalInt(d, "upstream_port", 0);
            m.health_url = RequireOptionalString(d, "health_url", "");
            m.stop_url = RequireOptionalString(d, "stop_url", "");
            m.health_interval_sec = RequireOptionalInt(d, "health_interval_sec", 15);
            m.idle_stop_min = RequireOptionalInt(d, "idle_stop_min", 30);
            m.idle_stop_sec = RequireOptionalInt(d, "idle_stop_sec", 0);
            m.schedule_interval_sec = RequireOptionalInt(d, "schedule_interval_sec", 300);
            m.restart_policy = RequireOptionalString(d, "restart_policy", "on_failure");
            m.max_restarts = RequireOptionalInt(d, "max_restarts", 5);
            m.restart_window_sec = RequireOptionalInt(d, "restart_window_sec", 300);
            m.startup_timeout_sec = RequireOptionalInt(d, "startup_timeout_sec", 25);
            m.adopt_existing = RequireOptionalBool(d, "adopt_existing", false);
            m.tags = RequireOptionalStringList(d, "tags");
            return m;
        }

        public static ServiceManifest MergeManifestPatch(ServiceManifest existing, Dictionary<string, object> patch)
        {
            if (patch == null) throw new InvalidOperationException("Patch payload must be a JSON object");
            foreach (string k in patch.Keys)
            {
                if (k == "expected_sha256" || k == "clear_env" || k == "unset_env") continue;
                if (!AllowedManifestKeys.Contains(k))
                {
                    throw new InvalidOperationException("Unknown manifest field: " + k);
                }
            }
            ServiceManifest m = existing.Clone();
            if (patch.ContainsKey("name")) m.name = RequireOptionalString(patch, "name", m.name);
            if (patch.ContainsKey("description")) m.description = RequireOptionalString(patch, "description", "");
            if (patch.ContainsKey("group")) m.group = RequireOptionalString(patch, "group", m.group);
            if (patch.ContainsKey("enabled")) m.enabled = RequireOptionalBool(patch, "enabled", m.enabled);
            if (patch.ContainsKey("mode")) m.mode = RequireOptionalString(patch, "mode", m.mode);
            if (patch.ContainsKey("command")) m.command = RequireOptionalString(patch, "command", m.command);
            if (patch.ContainsKey("args")) m.args = RequireOptionalStringList(patch, "args");
            if (patch.ContainsKey("cwd")) m.cwd = RequireOptionalString(patch, "cwd", "");
            if (patch.ContainsKey("clear_env") && RequireOptionalBool(patch, "clear_env", false))
            {
                m.env.Clear();
            }
            if (patch.ContainsKey("unset_env"))
            {
                List<string> unsetKeys = RequireOptionalStringList(patch, "unset_env");
                foreach (string uk in unsetKeys) m.env.Remove(uk);
            }
            if (patch.ContainsKey("env"))
            {
                m.env = RequireOptionalStringMap(patch, "env");
            }
            if (patch.ContainsKey("port")) m.port = RequireOptionalInt(patch, "port", m.port);
            if (patch.ContainsKey("upstream_port")) m.upstream_port = RequireOptionalInt(patch, "upstream_port", m.upstream_port);
            if (patch.ContainsKey("health_url")) m.health_url = RequireOptionalString(patch, "health_url", "");
            if (patch.ContainsKey("stop_url")) m.stop_url = RequireOptionalString(patch, "stop_url", "");
            if (patch.ContainsKey("health_interval_sec")) m.health_interval_sec = RequireOptionalInt(patch, "health_interval_sec", m.health_interval_sec);
            if (patch.ContainsKey("idle_stop_min")) m.idle_stop_min = RequireOptionalInt(patch, "idle_stop_min", m.idle_stop_min);
            if (patch.ContainsKey("idle_stop_sec")) m.idle_stop_sec = RequireOptionalInt(patch, "idle_stop_sec", m.idle_stop_sec);
            if (patch.ContainsKey("schedule_interval_sec")) m.schedule_interval_sec = RequireOptionalInt(patch, "schedule_interval_sec", m.schedule_interval_sec);
            if (patch.ContainsKey("restart_policy")) m.restart_policy = RequireOptionalString(patch, "restart_policy", m.restart_policy);
            if (patch.ContainsKey("max_restarts")) m.max_restarts = RequireOptionalInt(patch, "max_restarts", m.max_restarts);
            if (patch.ContainsKey("restart_window_sec")) m.restart_window_sec = RequireOptionalInt(patch, "restart_window_sec", m.restart_window_sec);
            if (patch.ContainsKey("startup_timeout_sec")) m.startup_timeout_sec = RequireOptionalInt(patch, "startup_timeout_sec", m.startup_timeout_sec);
            if (patch.ContainsKey("adopt_existing")) m.adopt_existing = RequireOptionalBool(patch, "adopt_existing", m.adopt_existing);
            if (patch.ContainsKey("tags")) m.tags = RequireOptionalStringList(patch, "tags");
            return m;
        }

        public static List<PresetConfig> ParsePresets(string json)
        {
            List<PresetConfig> list = new List<PresetConfig>();
            Dictionary<string, object> root = DeserializeDict(json);
            if (root == null) return list;
            object raw;
            if (!root.TryGetValue("presets", out raw) || raw == null) return list;
            object[] arr = raw as object[];
            if (arr == null) return list;
            foreach (object item in arr)
            {
                Dictionary<string, object> pd = item as Dictionary<string, object>;
                if (pd == null) continue;
                PresetConfig pc = new PresetConfig();
                pc.id = RequireOptionalString(pd, "id", "");
                pc.name = RequireOptionalString(pd, "name", pc.id);
                pc.description = RequireOptionalString(pd, "description", "");
                pc.start_groups = RequireOptionalStringList(pd, "start_groups");
                pc.stop_groups = RequireOptionalStringList(pd, "stop_groups");
                pc.start_services = RequireOptionalStringList(pd, "start_services");
                pc.stop_services = RequireOptionalStringList(pd, "stop_services");
                if (!string.IsNullOrWhiteSpace(pc.id))
                {
                    list.Add(pc);
                }
            }
            return list;
        }

        public static void EnsureSecureDirectory(string dirPath)
        {
            string full = Path.GetFullPath(dirPath);
            if (Directory.Exists(full))
            {
                RejectReparsePoint(full);
            }
            else
            {
                Directory.CreateDirectory(full);
            }
            ApplyRestrictedDirectoryAcl(full);
        }

        public static void RejectReparsePoint(string path)
        {
            if (File.Exists(path) || Directory.Exists(path))
            {
                FileAttributes attrs = File.GetAttributes(path);
                if ((attrs & FileAttributes.ReparsePoint) != 0)
                {
                    throw new UnauthorizedAccessException("Refusing reparse point / symlink path: " + path);
                }
            }
        }

        public static void ApplyRestrictedDirectoryAcl(string dirPath)
        {
            DirectorySecurity sec = new DirectorySecurity();
            sec.SetAccessRuleProtection(true, false);
            SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
            SecurityIdentifier systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            SecurityIdentifier adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            InheritanceFlags inh = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
            sec.AddAccessRule(new FileSystemAccessRule(currentUser, FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(systemSid, FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(adminSid, FileSystemRights.FullControl, inh, PropagationFlags.None, AccessControlType.Allow));
            Directory.SetAccessControl(dirPath, sec);
        }

        public static void ApplyRestrictedFileAcl(string filePath)
        {
            FileSecurity sec = new FileSecurity();
            sec.SetAccessRuleProtection(true, false);
            SecurityIdentifier currentUser = WindowsIdentity.GetCurrent().User;
            SecurityIdentifier systemSid = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            SecurityIdentifier adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            sec.AddAccessRule(new FileSystemAccessRule(currentUser, FileSystemRights.FullControl, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(systemSid, FileSystemRights.FullControl, AccessControlType.Allow));
            sec.AddAccessRule(new FileSystemAccessRule(adminSid, FileSystemRights.FullControl, AccessControlType.Allow));
            File.SetAccessControl(filePath, sec);
        }

        public static void WriteTextAtomic(string targetPath, string content, bool restrictAcl)
        {
            string dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrEmpty(dir))
            {
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                RejectReparsePoint(dir);
            }
            if (File.Exists(targetPath)) RejectReparsePoint(targetPath);

            string tmp = targetPath + ".tmp." + Guid.NewGuid().ToString("N");
            File.WriteAllText(tmp, content, new UTF8Encoding(false));
            if (restrictAcl) ApplyRestrictedFileAcl(tmp);
            if (File.Exists(targetPath))
            {
                File.Replace(tmp, targetPath, null);
            }
            else
            {
                File.Move(tmp, targetPath);
            }
            if (restrictAcl) ApplyRestrictedFileAcl(targetPath);
        }

        public static string RequireOptionalString(Dictionary<string, object> d, string key, string def)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return def;
            string s = v as string;
            if (s == null) throw new InvalidOperationException("Field '" + key + "' must be a string");
            return s;
        }

        public static bool RequireOptionalBool(Dictionary<string, object> d, string key, bool def)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return def;
            if (v is bool) return (bool)v;
            throw new InvalidOperationException("Field '" + key + "' must be a boolean");
        }

        public static int RequireOptionalInt(Dictionary<string, object> d, string key, int def)
        {
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return def;
            if (v is int) return (int)v;
            throw new InvalidOperationException("Field '" + key + "' must be an integer");
        }

        public static List<string> RequireOptionalStringList(Dictionary<string, object> d, string key)
        {
            List<string> res = new List<string>();
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return res;
            object[] arr = v as object[];
            if (arr == null) throw new InvalidOperationException("Field '" + key + "' must be an array of strings");
            foreach (object item in arr)
            {
                string s = item as string;
                if (s == null) throw new InvalidOperationException("All items in '" + key + "' must be strings");
                res.Add(s);
            }
            return res;
        }

        public static Dictionary<string, string> RequireOptionalStringMap(Dictionary<string, object> d, string key)
        {
            Dictionary<string, string> res = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            object v;
            if (d == null || !d.TryGetValue(key, out v) || v == null) return res;
            Dictionary<string, object> sub = v as Dictionary<string, object>;
            if (sub == null) throw new InvalidOperationException("Field '" + key + "' must be an object of string key/value pairs");
            foreach (KeyValuePair<string, object> kv in sub)
            {
                if (string.IsNullOrWhiteSpace(kv.Key)) throw new InvalidOperationException("Empty env key is not allowed");
                if (kv.Key.IndexOf('=') >= 0 || kv.Key.IndexOf('\0') >= 0) throw new InvalidOperationException("Invalid env key: " + kv.Key);
                string val = kv.Value as string;
                if (val == null) throw new InvalidOperationException("Env value for '" + kv.Key + "' must be a string");
                if (val.IndexOf('\0') >= 0) throw new InvalidOperationException("Env value for '" + kv.Key + "' must not contain NUL");
                if (res.ContainsKey(kv.Key)) throw new InvalidOperationException("Duplicate case-insensitive env key: " + kv.Key);
                res[kv.Key] = val;
            }
            return res;
        }

        public static string FormatJson(string raw)
        {
            if (string.IsNullOrEmpty(raw)) return raw;
            StringBuilder sb = new StringBuilder(raw.Length + 128);
            bool inQuotes = false;
            bool escaped = false;
            int indent = 0;
            for (int i = 0; i < raw.Length; i++)
            {
                char ch = raw[i];
                if (inQuotes)
                {
                    sb.Append(ch);
                    if (escaped) escaped = false;
                    else if (ch == '\\') escaped = true;
                    else if (ch == '"') inQuotes = false;
                }
                else
                {
                    if (ch == '"')
                    {
                        inQuotes = true;
                        sb.Append(ch);
                    }
                    else if (ch == '{' || ch == '[')
                    {
                        sb.Append(ch);
                        indent++;
                        sb.Append('\n');
                        AppendIndent(sb, indent);
                    }
                    else if (ch == '}' || ch == ']')
                    {
                        indent = Math.Max(0, indent - 1);
                        sb.Append('\n');
                        AppendIndent(sb, indent);
                        sb.Append(ch);
                    }
                    else if (ch == ',')
                    {
                        sb.Append(ch);
                        sb.Append('\n');
                        AppendIndent(sb, indent);
                    }
                    else if (ch == ':')
                    {
                        sb.Append(": ");
                    }
                    else if (!char.IsWhiteSpace(ch))
                    {
                        sb.Append(ch);
                    }
                }
            }
            sb.Append('\n');
            return sb.ToString();
        }

        private static void AppendIndent(StringBuilder sb, int indent)
        {
            for (int i = 0; i < indent * 2; i++) sb.Append(' ');
        }
    }
}
