using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;

namespace Argent.Beacon.Supervisor
{
    public sealed class OnDemandProxy : IDisposable
    {
        private const int MaxConcurrentConnections = 64;
        private const int SocketIoTimeoutMs = 120000;

        private readonly string _serviceId;
        private readonly int _listenPort;
        private readonly int _upstreamPort;
        private readonly Func<OnDemandProxy, CancellationToken, bool> _ensureStarted;
        private readonly Action<string, string> _log;

        private readonly object _connLock = new object();
        private readonly HashSet<TcpClient> _activeSockets = new HashSet<TcpClient>();
        private readonly HashSet<Task> _activeTasks = new HashSet<Task>();
        private readonly SemaphoreSlim _connLimit = new SemaphoreSlim(MaxConcurrentConnections, MaxConcurrentConnections);
        private CancellationTokenSource _cts;
        private TcpListener _listener;
        private Task _acceptTask;
        private volatile bool _running;
        private bool _disposed;

        // Per-proxy isolated telemetry (an old stopped proxy can NEVER corrupt a newer proxy's counters)
        private int _activeConnections;
        private long _lastActivityUtcTicks;

        public int ListenPort { get { return _listenPort; } }
        public int UpstreamPort { get { return _upstreamPort; } }
        public bool IsListening { get { return _running; } }
        public int ActiveConnections { get { return Math.Max(0, Volatile.Read(ref _activeConnections)); } }
        public DateTime? LastActivityUtc
        {
            get
            {
                long ticks = Interlocked.Read(ref _lastActivityUtcTicks);
                return ticks > 0 ? (DateTime?)new DateTime(ticks, DateTimeKind.Utc) : null;
            }
        }

        public OnDemandProxy(
            string serviceId,
            int listenPort,
            int upstreamPort,
            Func<OnDemandProxy, CancellationToken, bool> ensureStarted,
            Action<string, string> log)
        {
            _serviceId = serviceId;
            _listenPort = listenPort;
            _upstreamPort = upstreamPort;
            _ensureStarted = ensureStarted;
            _log = log;
        }

        public void TouchActivity()
        {
            Interlocked.Exchange(ref _lastActivityUtcTicks, DateTime.UtcNow.Ticks);
        }

        public void Start()
        {
            if (_running) return;
            _cts = new CancellationTokenSource();
            _listener = new TcpListener(IPAddress.Loopback, _listenPort);
            _listener.Start();
            _running = true;
            try
            {
                _log("SYS", string.Format("On-demand TCP proxy listening on 127.0.0.1:{0} -> 127.0.0.1:{1}", _listenPort, _upstreamPort));
            }
            catch { }
            _acceptTask = Task.Run(delegate { return AcceptLoopAsync(_cts.Token); });
        }

        /// <summary>
        /// Non-blocking stop signal (safe to call while holding caller's LifecycleLock):
        /// stops listener, cancels token, and closes all active sockets immediately.
        /// Caller MUST follow up with WaitDrainedAndDispose() OUTSIDE LifecycleLock!
        /// </summary>
        public void BeginStop()
        {
            List<TcpClient> toClose;
            lock (_connLock)
            {
                _running = false;
                toClose = new List<TcpClient>(_activeSockets);
                _activeSockets.Clear();
            }

            CancellationTokenSource cts = _cts;
            if (cts != null)
            {
                try { cts.Cancel(); } catch { }
            }
            TcpListener l = _listener;
            _listener = null;
            if (l != null)
            {
                try { l.Stop(); } catch { }
            }

            foreach (TcpClient c in toClose)
            {
                try { c.Close(); } catch { }
            }
        }

        /// <summary>
        /// Drains accept loop and all atomically-registered client handler tasks.
        /// MUST be called OUTSIDE ServiceSupervisor's LifecycleLock to avoid lock inversion!
        /// </summary>
        public void WaitDrainedAndDispose()
        {
            BeginStop();

            bool acceptDone = true;
            Task at = _acceptTask;
            if (at != null)
            {
                try { acceptDone = at.Wait(2000); } catch { acceptDone = at.IsCompleted; }
                if (acceptDone) _acceptTask = null;
            }

            bool tasksDone = true;
            List<Task> tasksToDrain;
            lock (_connLock)
            {
                tasksToDrain = new List<Task>(_activeTasks);
            }
            if (tasksToDrain.Count > 0)
            {
                try { tasksDone = Task.WaitAll(tasksToDrain.ToArray(), 5000); }
                catch
                {
                    tasksDone = true;
                    foreach (Task t in tasksToDrain)
                    {
                        if (!t.IsCompleted) { tasksDone = false; break; }
                    }
                }
            }

            if (acceptDone && tasksDone)
            {
                DisposeSyncPrimitivesOnce();
            }
            else
            {
                // Defer disposal until all lingering tasks actually finish — never dispose in-use SemaphoreSlim/CTS!
                List<Task> pending = new List<Task>();
                if (!acceptDone && at != null) pending.Add(at);
                if (!tasksDone) pending.AddRange(tasksToDrain);
                if (pending.Count > 0)
                {
                    Task deferred = Task.WhenAll(pending.ToArray()).ContinueWith(delegate { DisposeSyncPrimitivesOnce(); });
                }
                else
                {
                    DisposeSyncPrimitivesOnce();
                }
            }
        }

        private void DisposeSyncPrimitivesOnce()
        {
            lock (_connLock)
            {
                if (_disposed) return;
                _disposed = true;
            }
            try { if (_cts != null) _cts.Dispose(); } catch { }
            try { _connLimit.Dispose(); } catch { }
        }

        private async Task AcceptLoopAsync(CancellationToken token)
        {
            while (_running && !token.IsCancellationRequested)
            {
                TcpClient client = null;
                bool acceptFailed = false;
                try
                {
                    TcpListener l = _listener;
                    if (l == null) break;
                    client = await l.AcceptTcpClientAsync().ConfigureAwait(false);
                }
                catch
                {
                    if (!_running || token.IsCancellationRequested) break;
                    acceptFailed = true;
                }
                if (acceptFailed)
                {
                    try { await Task.Delay(50, token).ConfigureAwait(false); } catch { }
                    continue;
                }

                if (!_running || token.IsCancellationRequested)
                {
                    try { client.Close(); } catch { }
                    break;
                }

                bool acquiredSlot = false;
                try
                {
                    acquiredSlot = _connLimit.Wait(0);
                }
                catch
                {
                    try { client.Close(); } catch { }
                    break;
                }
                if (!acquiredSlot)
                {
                    _log("ERR", "On-demand proxy connection cap reached; rejecting client");
                    try { client.Close(); } catch { }
                    continue;
                }

                // Atomically register BOTH socket AND handler task inside the SAME lock so BeginStop/WaitDrained never miss a task!
                TcpClient captured = client;
                Task handlerTask = null;
                bool accepted = false;
                lock (_connLock)
                {
                    if (_running && !token.IsCancellationRequested)
                    {
                        _activeSockets.Add(captured);
                        handlerTask = Task.Run(delegate { return HandleClientAsync(captured, token); });
                        _activeTasks.Add(handlerTask);
                        accepted = true;
                    }
                }
                if (!accepted)
                {
                    try { captured.Close(); } catch { }
                    try { _connLimit.Release(); } catch { }
                    break;
                }

                Task ignoredCleanup = handlerTask.ContinueWith(delegate(Task t)
                {
                    lock (_connLock) { _activeTasks.Remove(t); }
                });
            }
        }

        private async Task HandleClientAsync(TcpClient inbound, CancellationToken token)
        {
            TcpClient outbound = null;
            Interlocked.Increment(ref _activeConnections);
            TouchActivity();
            try
            {
                inbound.ReceiveTimeout = SocketIoTimeoutMs;
                inbound.SendTimeout = SocketIoTimeoutMs;

                bool ready = await Task.Run(delegate { return _ensureStarted(this, token); }, token).ConfigureAwait(false);
                if (!ready || token.IsCancellationRequested || !_running)
                {
                    if (!token.IsCancellationRequested) _log("ERR", "On-demand wake failed for incoming connection");
                    return;
                }

                outbound = new TcpClient();
                lock (_connLock)
                {
                    if (!_running || token.IsCancellationRequested)
                    {
                        outbound.Close();
                        outbound = null;
                        return;
                    }
                    _activeSockets.Add(outbound);
                }
                outbound.ReceiveTimeout = SocketIoTimeoutMs;
                outbound.SendTimeout = SocketIoTimeoutMs;
                await outbound.ConnectAsync(IPAddress.Loopback, _upstreamPort).ConfigureAwait(false);

                NetworkStream inStream = inbound.GetStream();
                NetworkStream outStream = outbound.GetStream();

                using (CancellationTokenSource pipeCts = CancellationTokenSource.CreateLinkedTokenSource(token))
                {
                    Task up = PumpAsync(inStream, outStream, outbound, pipeCts.Token);
                    Task down = PumpAsync(outStream, inStream, inbound, pipeCts.Token);
                    await Task.WhenAll(up, down).ConfigureAwait(false);
                }
            }
            catch (Exception ex)
            {
                if (!token.IsCancellationRequested && _running)
                {
                    _log("ERR", "On-demand proxy pipe error: " + ex.Message);
                }
            }
            finally
            {
                TouchActivity();
                Interlocked.Decrement(ref _activeConnections);
                UnregisterAndClose(outbound);
                UnregisterAndClose(inbound);
                try { _connLimit.Release(); } catch { }
            }
        }

        private async Task PumpAsync(Stream src, Stream dst, TcpClient dstSocket, CancellationToken token)
        {
            byte[] buf = new byte[16384];
            try
            {
                while (!token.IsCancellationRequested)
                {
                    int read = await src.ReadAsync(buf, 0, buf.Length, token).ConfigureAwait(false);
                    if (read <= 0) break;
                    TouchActivity();
                    await dst.WriteAsync(buf, 0, read, token).ConfigureAwait(false);
                    await dst.FlushAsync(token).ConfigureAwait(false);
                }
            }
            catch { }
            finally
            {
                try { dstSocket.Client.Shutdown(SocketShutdown.Send); } catch { }
            }
        }

        private void UnregisterAndClose(TcpClient c)
        {
            if (c == null) return;
            lock (_connLock) { _activeSockets.Remove(c); }
            try { c.Close(); } catch { }
        }

        public void Dispose()
        {
            WaitDrainedAndDispose();
        }
    }
}
