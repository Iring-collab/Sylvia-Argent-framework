using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace Argent.Beacon.Supervisor
{
    public sealed class ServiceLogBuffer
    {
        private const int MaxSingleLineChars = 4096;
        private const int MaxRingUtf8Bytes = 512 * 1024;

        private readonly object _sync = new object();
        private readonly string _logDir;
        private readonly string _logPath;
        private readonly int _maxLines;
        private readonly long _maxBytes;
        private readonly int _maxBackups;
        private readonly LinkedList<string> _ring = new LinkedList<string>();
        private int _ringUtf8Bytes;

        public ServiceLogBuffer(string logDir, string serviceId, int maxLines, long maxBytes, int maxBackups)
        {
            _logDir = Path.GetFullPath(logDir);
            if (!Directory.Exists(_logDir)) Directory.CreateDirectory(_logDir);
            _logPath = Path.Combine(_logDir, serviceId + ".log");
            _maxLines = maxLines > 50 ? maxLines : 50;
            _maxBytes = maxBytes > 65536 ? maxBytes : 65536;
            _maxBackups = maxBackups >= 1 ? maxBackups : 1;
            LoadTailFromDisk();
        }

        public string LogPath { get { return _logPath; } }

        private void LoadTailFromDisk()
        {
            try
            {
                if (!File.Exists(_logPath)) return;
                JsonUtil.RejectReparsePoint(_logDir);
                JsonUtil.RejectReparsePoint(_logPath);
                string[] lines = File.ReadAllLines(_logPath, Encoding.UTF8);
                int start = Math.Max(0, lines.Length - _maxLines);
                for (int i = start; i < lines.Length; i++)
                {
                    AddToRingLocked(TruncateLine(lines[i]));
                }
            }
            catch { }
        }

        private static string TruncateLine(string s)
        {
            if (s == null) return "";
            if (s.Length <= MaxSingleLineChars) return s;
            return s.Substring(0, MaxSingleLineChars) + " ...[truncated]";
        }

        private void AddToRingLocked(string line)
        {
            int lineBytes = Encoding.UTF8.GetByteCount(line);
            _ring.AddLast(line);
            _ringUtf8Bytes += lineBytes;
            while (_ring.Count > _maxLines || (_ring.Count > 1 && _ringUtf8Bytes > MaxRingUtf8Bytes))
            {
                string oldest = _ring.First.Value;
                _ring.RemoveFirst();
                _ringUtf8Bytes -= Encoding.UTF8.GetByteCount(oldest);
            }
        }

        public void Append(string tag, string message)
        {
            if (message == null) return;
            string line = TruncateLine(string.Format("{0} [{1}] {2}",
                DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff"),
                tag,
                message));
            lock (_sync)
            {
                AddToRingLocked(line);
                try
                {
                    JsonUtil.RejectReparsePoint(_logDir);
                    if (File.Exists(_logPath)) JsonUtil.RejectReparsePoint(_logPath);
                    RotateIfNeeded();
                    File.AppendAllText(_logPath, line + "\n", new UTF8Encoding(false));
                }
                catch { }
            }
        }

        public List<string> Tail(int count)
        {
            if (count <= 0) count = 100;
            if (count > _maxLines) count = _maxLines;
            lock (_sync)
            {
                List<string> result = new List<string>(Math.Min(count, _ring.Count));
                int skip = Math.Max(0, _ring.Count - count);
                int idx = 0;
                foreach (string line in _ring)
                {
                    if (idx >= skip) result.Add(line);
                    idx++;
                }
                return result;
            }
        }

        private void RotateIfNeeded()
        {
            FileInfo fi = new FileInfo(_logPath);
            if (!fi.Exists || fi.Length < _maxBytes) return;

            for (int i = _maxBackups; i >= 1; i--)
            {
                string src = (i == 1) ? _logPath : (_logPath + "." + (i - 1));
                string dst = _logPath + "." + i;
                if (File.Exists(dst))
                {
                    JsonUtil.RejectReparsePoint(dst);
                    File.Delete(dst);
                }
                if (File.Exists(src))
                {
                    JsonUtil.RejectReparsePoint(src);
                    File.Move(src, dst);
                }
            }
        }
    }
}
