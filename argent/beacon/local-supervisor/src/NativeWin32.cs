using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace Argent.Beacon.Supervisor
{
    public sealed class JobObjectHandle : IDisposable
    {
        private readonly object _lock = new object();
        private IntPtr _handle;
        private bool _disposed;

        public IntPtr Handle { get { return _handle; } }
        public bool IsValid { get { lock (_lock) { return _handle != IntPtr.Zero && !_disposed; } } }

        public JobObjectHandle()
        {
            _handle = NativeWin32.CreateJobObjectW(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero)
            {
                throw new InvalidOperationException("CreateJobObjectW failed: " + Marshal.GetLastWin32Error());
            }

            NativeWin32.JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new NativeWin32.JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = NativeWin32.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            int length = Marshal.SizeOf(typeof(NativeWin32.JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                bool ok = NativeWin32.SetInformationJobObject(
                    _handle,
                    NativeWin32.JobObjectInfoType.ExtendedLimitInformation,
                    ptr,
                    (uint)length);
                if (!ok)
                {
                    int err = Marshal.GetLastWin32Error();
                    NativeWin32.CloseHandle(_handle);
                    _handle = IntPtr.Zero;
                    throw new InvalidOperationException("SetInformationJobObject failed: " + err);
                }
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public bool AssignProcessHandle(IntPtr processHandle)
        {
            lock (_lock)
            {
                if (_disposed || _handle == IntPtr.Zero || processHandle == IntPtr.Zero) return false;
                return NativeWin32.AssignProcessToJobObject(_handle, processHandle);
            }
        }

        public List<int> GetProcessIds()
        {
            List<int> pids = new List<int>();
            lock (_lock)
            {
                if (_disposed || _handle == IntPtr.Zero) return pids;

                int bufSize = 4096;
                IntPtr buf = Marshal.AllocHGlobal(bufSize);
                try
                {
                    uint retLen;
                    bool ok = NativeWin32.QueryInformationJobObject(
                        _handle,
                        NativeWin32.JobObjectInfoType.BasicProcessIdList,
                        buf,
                        (uint)bufSize,
                        out retLen);
                    if (!ok) return pids;

                    int inList = Marshal.ReadInt32(buf, 4);
                    int offset = IntPtr.Size;
                    if (offset < 8) offset = 8;
                    int maxCount = (bufSize - offset) / IntPtr.Size;
                    if (inList > maxCount) inList = maxCount;
                    for (int i = 0; i < inList; i++)
                    {
                        IntPtr pidPtr = Marshal.ReadIntPtr(buf, offset + i * IntPtr.Size);
                        int pid = pidPtr.ToInt32();
                        if (pid > 0) pids.Add(pid);
                    }
                }
                catch { }
                finally
                {
                    Marshal.FreeHGlobal(buf);
                }
            }
            return pids;
        }

        public void Terminate(uint exitCode)
        {
            lock (_lock)
            {
                if (_disposed || _handle == IntPtr.Zero) return;
                try { NativeWin32.TerminateJobObject(_handle, exitCode); } catch { }
            }
        }

        public void Dispose()
        {
            lock (_lock)
            {
                if (!_disposed)
                {
                    _disposed = true;
                    if (_handle != IntPtr.Zero)
                    {
                        NativeWin32.CloseHandle(_handle);
                        _handle = IntPtr.Zero;
                    }
                }
            }
        }
    }

    public sealed class ManagedRunInstance : IDisposable
    {
        private const int MaxStreamLineChars = 4096;

        // Serializes CreateProcessW(bInheritHandles=true) so concurrent spawns never inherit each other's pipe handles
        private static readonly object SpawnInheritLock = new object();

        private readonly object _disposeLock = new object();
        private IntPtr _processHandle;
        private IntPtr _waiterHandle; // Independent duplicated handle owned exclusively by the wait thread
        private FileStream _stdinWriteStream;
        private FileStream _stdoutReadStream;
        private FileStream _stderrReadStream;
        private volatile bool _disposed;
        private volatile bool _hasExited;
        private int _exitCode = -1;
        private bool _monitoringStarted;

        public long Generation { get; private set; }
        public int Pid { get; private set; }
        public JobObjectHandle Job { get; private set; }
        public string StopUrl { get; private set; }
        public DateTime StartedUtc { get; private set; }
        public bool HasExited { get { return _hasExited; } }
        public int ExitCode { get { return _exitCode; } }

        private ManagedRunInstance(
            long generation,
            int pid,
            IntPtr processHandle,
            IntPtr waiterHandle,
            JobObjectHandle job,
            string stopUrl,
            FileStream stdinWrite,
            FileStream stdoutRead,
            FileStream stderrRead)
        {
            Generation = generation;
            Pid = pid;
            _processHandle = processHandle;
            _waiterHandle = waiterHandle;
            Job = job;
            StopUrl = stopUrl ?? "";
            StartedUtc = DateTime.UtcNow;
            _stdinWriteStream = stdinWrite;
            _stdoutReadStream = stdoutRead;
            _stderrReadStream = stderrRead;
        }

        /// <summary>
        /// Spawns a process SUSPENDED with CREATE_NO_WINDOW + redirected pipes, binds it to a fresh
        /// KILL_ON_JOB_CLOSE Job Object BEFORE resuming a single instruction (zero grandchild escape race).
        /// Caller MUST publish the returned instance as ActiveRun BEFORE calling StartMonitoring()
        /// so even an instant 0ms exit cannot fire onExited before ActiveRun is visible!
        /// </summary>
        public static ManagedRunInstance SpawnInJob(
            long generation,
            string resolvedExe,
            List<string> args,
            string cwd,
            Dictionary<string, string> envOverrides,
            string stopUrl,
            bool closeStdinImmediately)
        {
            JobObjectHandle job = null;
            IntPtr stdinRead = IntPtr.Zero, stdinWrite = IntPtr.Zero;
            IntPtr stdoutRead = IntPtr.Zero, stdoutWrite = IntPtr.Zero;
            IntPtr stderrRead = IntPtr.Zero, stderrWrite = IntPtr.Zero;
            IntPtr hProcess = IntPtr.Zero, hWaiter = IntPtr.Zero, hThread = IntPtr.Zero;
            IntPtr envBlock = IntPtr.Zero;
            FileStream stdinFs = null, stdoutFs = null, stderrFs = null;

            try
            {
                job = new JobObjectHandle();

                string cmdLine = NativeWin32.QuoteWindowsArg(resolvedExe);
                string joinedArgs = NativeWin32.JoinWindowsArgs(args);
                if (!string.IsNullOrEmpty(joinedArgs)) cmdLine = cmdLine + " " + joinedArgs;

                envBlock = NativeWin32.BuildUnicodeEnvironmentBlock(envOverrides);
                string workDir = string.IsNullOrWhiteSpace(cwd) ? null : cwd;

                NativeWin32.PROCESS_INFORMATION pi;

                // Hold SpawnInheritLock across pipe creation -> CreateProcessW -> guaranteed cleanup of child ends (and parent ends on failure)
                lock (SpawnInheritLock)
                {
                    bool spawnSucceeded = false;
                    try
                    {
                        NativeWin32.SECURITY_ATTRIBUTES sa = new NativeWin32.SECURITY_ATTRIBUTES();
                        sa.nLength = Marshal.SizeOf(typeof(NativeWin32.SECURITY_ATTRIBUTES));
                        sa.bInheritHandle = true;
                        sa.lpSecurityDescriptor = IntPtr.Zero;

                        if (!NativeWin32.CreatePipe(out stdinRead, out stdinWrite, ref sa, 0))
                            throw new InvalidOperationException("CreatePipe(stdin) failed: " + Marshal.GetLastWin32Error());
                        if (!NativeWin32.CreatePipe(out stdoutRead, out stdoutWrite, ref sa, 0))
                            throw new InvalidOperationException("CreatePipe(stdout) failed: " + Marshal.GetLastWin32Error());
                        if (!NativeWin32.CreatePipe(out stderrRead, out stderrWrite, ref sa, 0))
                            throw new InvalidOperationException("CreatePipe(stderr) failed: " + Marshal.GetLastWin32Error());

                        if (!NativeWin32.SetHandleInformation(stdinWrite, NativeWin32.HANDLE_FLAG_INHERIT, 0))
                            throw new InvalidOperationException("SetHandleInformation(stdinWrite) failed: " + Marshal.GetLastWin32Error());
                        if (!NativeWin32.SetHandleInformation(stdoutRead, NativeWin32.HANDLE_FLAG_INHERIT, 0))
                            throw new InvalidOperationException("SetHandleInformation(stdoutRead) failed: " + Marshal.GetLastWin32Error());
                        if (!NativeWin32.SetHandleInformation(stderrRead, NativeWin32.HANDLE_FLAG_INHERIT, 0))
                            throw new InvalidOperationException("SetHandleInformation(stderrRead) failed: " + Marshal.GetLastWin32Error());

                        NativeWin32.STARTUPINFO si = new NativeWin32.STARTUPINFO();
                        si.cb = Marshal.SizeOf(typeof(NativeWin32.STARTUPINFO));
                        si.dwFlags = NativeWin32.STARTF_USESTDHANDLES | NativeWin32.STARTF_USESHOWWINDOW;
                        si.wShowWindow = 0; // SW_HIDE
                        si.hStdInput = stdinRead;
                        si.hStdOutput = stdoutWrite;
                        si.hStdError = stderrWrite;

                        uint flags = NativeWin32.CREATE_SUSPENDED | NativeWin32.CREATE_NO_WINDOW | NativeWin32.CREATE_UNICODE_ENVIRONMENT;

                        bool ok = NativeWin32.CreateProcessW(
                            resolvedExe,
                            new StringBuilder(cmdLine),
                            IntPtr.Zero,
                            IntPtr.Zero,
                            true,
                            flags,
                            envBlock,
                            workDir,
                            ref si,
                            out pi);

                        if (!ok)
                        {
                            throw new InvalidOperationException("CreateProcessW failed (Win32=" + Marshal.GetLastWin32Error() + ") for " + resolvedExe);
                        }
                        spawnSucceeded = true;
                    }
                    finally
                    {
                        // Always close child pipe ends INSIDE SpawnInheritLock (including on any exception)
                        NativeWin32.SafeClose(ref stdinRead);
                        NativeWin32.SafeClose(ref stdoutWrite);
                        NativeWin32.SafeClose(ref stderrWrite);
                        if (!spawnSucceeded)
                        {
                            NativeWin32.SafeClose(ref stdinWrite);
                            NativeWin32.SafeClose(ref stdoutRead);
                            NativeWin32.SafeClose(ref stderrRead);
                        }
                    }
                }

                hProcess = pi.hProcess;
                hThread = pi.hThread;

                // Duplicate process handle for exclusive wait-thread ownership (prevents close-while-waiting race)
                IntPtr curProc = NativeWin32.GetCurrentProcess();
                if (!NativeWin32.DuplicateHandle(
                    curProc, hProcess, curProc, out hWaiter,
                    NativeWin32.SYNCHRONIZE | NativeWin32.PROCESS_QUERY_LIMITED_INFORMATION,
                    false, 0))
                {
                    throw new InvalidOperationException("DuplicateHandle(hProcess) failed: " + Marshal.GetLastWin32Error());
                }

                // Atomic Job assignment BEFORE resuming main thread!
                if (!job.AssignProcessHandle(hProcess))
                {
                    int err = Marshal.GetLastWin32Error();
                    throw new InvalidOperationException("AssignProcessToJobObject failed (Win32=" + err + "); refusing unmanaged launch");
                }

                stdinFs = new FileStream(new SafeFileHandle(stdinWrite, true), FileAccess.Write, 4096, false);
                stdinWrite = IntPtr.Zero;
                stdoutFs = new FileStream(new SafeFileHandle(stdoutRead, true), FileAccess.Read, 4096, false);
                stdoutRead = IntPtr.Zero;
                stderrFs = new FileStream(new SafeFileHandle(stderrRead, true), FileAccess.Read, 4096, false);
                stderrRead = IntPtr.Zero;

                if (closeStdinImmediately)
                {
                    try { stdinFs.Close(); } catch { }
                    stdinFs = null;
                }

                uint resumeRes = NativeWin32.ResumeThread(hThread);
                if (resumeRes == 0xFFFFFFFF)
                {
                    throw new InvalidOperationException("ResumeThread failed (Win32=" + Marshal.GetLastWin32Error() + ")");
                }
                NativeWin32.SafeClose(ref hThread);

                ManagedRunInstance inst = new ManagedRunInstance(
                    generation,
                    (int)pi.dwProcessId,
                    hProcess,
                    hWaiter,
                    job,
                    stopUrl,
                    stdinFs,
                    stdoutFs,
                    stderrFs);

                hProcess = IntPtr.Zero;
                hWaiter = IntPtr.Zero;
                job = null;
                stdinFs = null;
                stdoutFs = null;
                stderrFs = null;
                return inst;
            }
            catch
            {
                if (hProcess != IntPtr.Zero)
                {
                    try { NativeWin32.TerminateProcess(hProcess, 1); } catch { }
                }
                if (job != null)
                {
                    try { job.Terminate(1); job.Dispose(); } catch { }
                }
                NativeWin32.SafeClose(ref hThread);
                NativeWin32.SafeClose(ref hWaiter);
                NativeWin32.SafeClose(ref hProcess);
                NativeWin32.SafeClose(ref stdinRead);
                NativeWin32.SafeClose(ref stdinWrite);
                NativeWin32.SafeClose(ref stdoutRead);
                NativeWin32.SafeClose(ref stdoutWrite);
                NativeWin32.SafeClose(ref stderrRead);
                NativeWin32.SafeClose(ref stderrWrite);
                try { if (stdinFs != null) stdinFs.Dispose(); } catch { }
                try { if (stdoutFs != null) stdoutFs.Dispose(); } catch { }
                try { if (stderrFs != null) stderrFs.Dispose(); } catch { }
                throw;
            }
            finally
            {
                if (envBlock != IntPtr.Zero) Marshal.FreeHGlobal(envBlock);
            }
        }

        /// <summary>
        /// Starts stdout/stderr bounded readers and the exit wait thread AFTER ActiveRun is published.
        /// If thread creation throws, terminates the entire Job tree and releases all resources.
        /// </summary>
        public void StartMonitoring(Action<string, string> onLog, Action<ManagedRunInstance, int> onExited)
        {
            if (_monitoringStarted) return;
            _monitoringStarted = true;
            try
            {
                Thread outThread = new Thread(new ThreadStart(delegate { PumpStreamBounded(_stdoutReadStream, "OUT", onLog); }));
                outThread.IsBackground = true;
                outThread.Name = "BeaconOut-" + Pid;
                outThread.Start();

                Thread errThread = new Thread(new ThreadStart(delegate { PumpStreamBounded(_stderrReadStream, "ERR", onLog); }));
                errThread.IsBackground = true;
                errThread.Name = "BeaconErr-" + Pid;
                errThread.Start();

                IntPtr waitHandle = _waiterHandle;
                _waiterHandle = IntPtr.Zero;
                try
                {
                    Thread waitThread = new Thread(new ThreadStart(delegate
                    {
                        int code = -1;
                        try
                        {
                            if (waitHandle != IntPtr.Zero)
                            {
                                uint wr = NativeWin32.WaitForSingleObject(waitHandle, NativeWin32.INFINITE);
                                if (wr == NativeWin32.WAIT_OBJECT_0)
                                {
                                    uint ec;
                                    if (NativeWin32.GetExitCodeProcess(waitHandle, out ec))
                                    {
                                        code = unchecked((int)ec);
                                    }
                                }
                            }
                        }
                        catch { }
                        finally
                        {
                            NativeWin32.SafeClose(ref waitHandle);
                        }
                        _exitCode = code;
                        _hasExited = true;
                        try { onExited(this, code); } catch { }
                    }));
                    waitThread.IsBackground = true;
                    waitThread.Name = "BeaconWait-" + Pid;
                    waitThread.Start();
                }
                catch
                {
                    // waitThread never started; recover waitHandle here so it can never leak
                    NativeWin32.SafeClose(ref waitHandle);
                    throw;
                }
            }
            catch
            {
                TerminateTreeAndDispose();
                throw;
            }
        }

        /// <summary>
        /// Bounded non-buffering chunked UTF-8 reader: reads raw bytes immediately as pipe data arrives
        /// (never stalls waiting to fill a StreamReader buffer) and caps line length at MaxStreamLineChars.
        /// </summary>
        private static void PumpStreamBounded(FileStream fs, string tag, Action<string, string> onLog)
        {
            if (fs == null) return;
            try
            {
                byte[] byteBuf = new byte[4096];
                char[] charBuf = new char[4096];
                Decoder decoder = Encoding.UTF8.GetDecoder();
                StringBuilder line = new StringBuilder(256);
                bool skippingOversized = false;
                int bytesRead;
                while ((bytesRead = fs.Read(byteBuf, 0, byteBuf.Length)) > 0)
                {
                    int charCount = decoder.GetChars(byteBuf, 0, bytesRead, charBuf, 0, false);
                    for (int i = 0; i < charCount; i++)
                    {
                        char c = charBuf[i];
                        if (c == '\r') continue;
                        if (c == '\n')
                        {
                            if (skippingOversized) line.Append(" ...[truncated]");
                            onLog(tag, line.ToString());
                            line.Length = 0;
                            skippingOversized = false;
                        }
                        else if (!skippingOversized)
                        {
                            if (line.Length < MaxStreamLineChars)
                            {
                                line.Append(c);
                            }
                            else
                            {
                                skippingOversized = true;
                            }
                        }
                    }
                }
                if (line.Length > 0)
                {
                    if (skippingOversized) line.Append(" ...[truncated]");
                    onLog(tag, line.ToString());
                }
            }
            catch
            {
                // normal pipe close
            }
        }

        public void TerminateTreeAndDispose()
        {
            lock (_disposeLock)
            {
                if (_disposed) return;
                _disposed = true;
                if (Job != null)
                {
                    Job.Terminate(0);
                    Job.Dispose();
                }
                if (_processHandle != IntPtr.Zero)
                {
                    try { NativeWin32.TerminateProcess(_processHandle, 0); } catch { }
                    NativeWin32.WaitForSingleObject(_processHandle, 1500);
                    NativeWin32.SafeClose(ref _processHandle);
                }
                // Only non-zero if StartMonitoring was never reached (error before thread launch)
                NativeWin32.SafeClose(ref _waiterHandle);
                try { if (_stdinWriteStream != null) { _stdinWriteStream.Dispose(); _stdinWriteStream = null; } } catch { }
                try { if (_stdoutReadStream != null) { _stdoutReadStream.Dispose(); _stdoutReadStream = null; } } catch { }
                try { if (_stderrReadStream != null) { _stderrReadStream.Dispose(); _stderrReadStream = null; } } catch { }
            }
        }

        public void Dispose()
        {
            TerminateTreeAndDispose();
        }
    }

    public static class NativeWin32
    {
        public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        public const uint CREATE_SUSPENDED = 0x00000004;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const uint HANDLE_FLAG_INHERIT = 0x00000001;
        public const int STARTF_USESHOWWINDOW = 0x00000001;
        public const int STARTF_USESTDHANDLES = 0x00000100;
        public const uint INFINITE = 0xFFFFFFFF;
        public const uint WAIT_OBJECT_0 = 0x00000000;
        public const uint SYNCHRONIZE = 0x00100000;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

        public enum JobObjectInfoType
        {
            BasicProcessIdList = 3,
            ExtendedLimitInformation = 9
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public Int64 PerProcessUserTimeLimit;
            public Int64 PerJobUserTimeLimit;
            public UInt32 LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public UInt32 ActiveProcessLimit;
            public UIntPtr Affinity;
            public UInt32 PriorityClass;
            public UInt32 SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct IO_COUNTERS
        {
            public UInt64 ReadOperationCount;
            public UInt64 WriteOperationCount;
            public UInt64 OtherOperationCount;
            public UInt64 ReadTransferCount;
            public UInt64 WriteTransferCount;
            public UInt64 OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetInformationJobObject(
            IntPtr hJob,
            JobObjectInfoType infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool QueryInformationJobObject(
            IntPtr hJob,
            JobObjectInfoType infoType,
            IntPtr lpJobObjectInfo,
            uint cbJobObjectInfoLength,
            out uint lpReturnLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreatePipe(
            out IntPtr hReadPipe,
            out IntPtr hWritePipe,
            ref SECURITY_ATTRIBUTES lpPipeAttributes,
            uint nSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CreateProcessW(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            [MarshalAs(UnmanagedType.Bool)] bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint ResumeThread(IntPtr hThread);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DuplicateHandle(
            IntPtr hSourceProcessHandle,
            IntPtr hSourceHandle,
            IntPtr hTargetProcessHandle,
            out IntPtr lpTargetHandle,
            uint dwDesiredAccess,
            [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle,
            uint dwOptions);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool DestroyIcon(IntPtr hIcon);

        public static void SafeClose(ref IntPtr handle)
        {
            if (handle != IntPtr.Zero)
            {
                try { CloseHandle(handle); } catch { }
                handle = IntPtr.Zero;
            }
        }

        public static IntPtr BuildUnicodeEnvironmentBlock(Dictionary<string, string> overrides)
        {
            Dictionary<string, string> merged = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            IDictionary current = Environment.GetEnvironmentVariables();
            foreach (DictionaryEntry de in current)
            {
                string k = de.Key as string;
                string v = de.Value as string;
                if (!string.IsNullOrEmpty(k) && v != null) merged[k] = v;
            }
            if (!merged.ContainsKey("PYTHONUTF8")) merged["PYTHONUTF8"] = "1";
            if (!merged.ContainsKey("PYTHONIOENCODING")) merged["PYTHONIOENCODING"] = "utf-8";
            if (overrides != null)
            {
                foreach (KeyValuePair<string, string> kv in overrides)
                {
                    merged[kv.Key] = kv.Value ?? "";
                }
            }

            List<string> keys = new List<string>(merged.Keys);
            keys.Sort(StringComparer.OrdinalIgnoreCase);
            StringBuilder sb = new StringBuilder();
            foreach (string k in keys)
            {
                sb.Append(k);
                sb.Append('=');
                sb.Append(merged[k]);
                sb.Append('\0');
            }
            sb.Append('\0');

            byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
            IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
            Marshal.Copy(bytes, 0, ptr, bytes.Length);
            return ptr;
        }

        public static string QuoteWindowsArg(string arg)
        {
            if (arg == null) return "\"\"";
            if (arg.Length == 0) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\r')
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return arg;

            StringBuilder sb = new StringBuilder(arg.Length + 8);
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < arg.Length; i++)
            {
                char c = arg[i];
                if (c == '\\')
                {
                    backslashes++;
                }
                else if (c == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(c);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        public static string JoinWindowsArgs(List<string> args)
        {
            if (args == null || args.Count == 0) return "";
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < args.Count; i++)
            {
                if (i > 0) sb.Append(' ');
                sb.Append(QuoteWindowsArg(args[i]));
            }
            return sb.ToString();
        }
    }
}
