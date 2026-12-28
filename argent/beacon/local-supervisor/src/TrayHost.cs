using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Threading;
using System.Windows.Forms;

namespace Argent.Beacon.Supervisor
{
    public sealed class TrayHost : ApplicationContext
    {
        private readonly ServiceSupervisor _supervisor;
        private readonly ControlServer _server;
        private readonly NotifyIcon _trayIcon;
        private readonly ContextMenuStrip _menu;
        private readonly System.Windows.Forms.Timer _uiTimer;
        private readonly Control _invoker;
        private string _lastHealthLevel = "";
        private int _visualRefreshPending;
        private int _exitOnce;

        public TrayHost(ServiceSupervisor supervisor, ControlServer server)
        {
            _supervisor = supervisor;
            _server = server;

            _invoker = new Control();
            IntPtr dummy = _invoker.Handle;

            _menu = new ContextMenuStrip();
            _menu.Opening += delegate { RebuildMenu(); };

            _trayIcon = new NotifyIcon();
            _trayIcon.ContextMenuStrip = _menu;
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += delegate { OpenDashboard(); };

            UpdateTrayVisual();

            _supervisor.StateChanged += delegate
            {
                if (Interlocked.Exchange(ref _visualRefreshPending, 1) == 0)
                {
                    if (_invoker.IsHandleCreated && !_invoker.IsDisposed)
                    {
                        try
                        {
                            _invoker.BeginInvoke(new Action(delegate
                            {
                                Interlocked.Exchange(ref _visualRefreshPending, 0);
                                UpdateTrayVisual();
                            }));
                        }
                        catch
                        {
                            Interlocked.Exchange(ref _visualRefreshPending, 0);
                        }
                    }
                    else
                    {
                        Interlocked.Exchange(ref _visualRefreshPending, 0);
                    }
                }
            };

            _uiTimer = new System.Windows.Forms.Timer();
            _uiTimer.Interval = 5000;
            _uiTimer.Tick += delegate { UpdateTrayVisual(); };
            _uiTimer.Start();
        }

        public void RequestExit()
        {
            if (_invoker.IsHandleCreated && !_invoker.IsDisposed)
            {
                try
                {
                    _invoker.BeginInvoke(new Action(ExitNow));
                    return;
                }
                catch { }
            }
            ExitNow();
        }

        private void ExitNow()
        {
            if (Interlocked.Exchange(ref _exitOnce, 1) != 0) return;
            try { _uiTimer.Stop(); _uiTimer.Dispose(); } catch { }
            try { _trayIcon.Visible = false; _trayIcon.Dispose(); } catch { }
            try { DisposeMenuItems(); _menu.Dispose(); } catch { }
            // Keep _invoker alive until background teardown finishes, then marshal ExitThread() back onto the UI thread!
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { _server.Stop(); } catch { }
                try { _supervisor.ShutdownAll(); } catch { }
                if (_invoker.IsHandleCreated && !_invoker.IsDisposed)
                {
                    try
                    {
                        _invoker.BeginInvoke(new Action(delegate
                        {
                            try { _invoker.Dispose(); } catch { }
                            ExitThread();
                        }));
                        return;
                    }
                    catch { }
                }
                ExitThread();
            });
        }

        private void RunBackground(Action work)
        {
            ThreadPool.QueueUserWorkItem(delegate
            {
                try { work(); } catch { }
            });
        }

        private void OpenDashboard()
        {
            RunBackground(delegate
            {
                try
                {
                    string url = _server.CreateOneTimeLaunchUrl();
                    ProcessStartInfo psi = new ProcessStartInfo();
                    psi.FileName = url;
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
                catch { }
            });
        }

        private void UpdateTrayVisual()
        {
            if (_exitOnce != 0) return;
            string level = _supervisor.GetOverallHealthLevel();
            List<ServiceSnapshot> snaps = _supervisor.GetSnapshots();
            int active = 0;
            double ram = 0;
            foreach (ServiceSnapshot s in snaps)
            {
                if (s.state == "running" || s.state == "adopted" || s.state == "running_job") active++;
                ram += s.ram_mb;
            }

            string tip = string.Format("BEACON · {0}/{1} 活跃 · {2:0} MB", active, snaps.Count, ram);
            if (tip.Length > 63) tip = tip.Substring(0, 63);
            _trayIcon.Text = tip;

            if (level != _lastHealthLevel)
            {
                _lastHealthLevel = level;
                Icon oldIcon = _trayIcon.Icon;
                _trayIcon.Icon = RenderBeaconIcon(level);
                if (oldIcon != null)
                {
                    try { oldIcon.Dispose(); } catch { }
                }
            }
        }

        private void DisposeMenuItems()
        {
            List<ToolStripItem> old = new List<ToolStripItem>();
            foreach (ToolStripItem item in _menu.Items) old.Add(item);
            _menu.Items.Clear();
            foreach (ToolStripItem item in old)
            {
                try { item.Dispose(); } catch { }
            }
        }

        private void RebuildMenu()
        {
            DisposeMenuItems();

            ToolStripMenuItem openItem = new ToolStripMenuItem("打开 BEACON 控制台");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenDashboard(); };
            _menu.Items.Add(openItem);

            ToolStripMenuItem reloadItem = new ToolStripMenuItem("热重载 services.d 配置");
            reloadItem.Click += delegate { RunBackground(delegate { _supervisor.ReloadAll(); }); };
            _menu.Items.Add(reloadItem);

            _menu.Items.Add(new ToolStripSeparator());

            List<PresetConfig> presets = _supervisor.GetPresets();
            if (presets.Count > 0)
            {
                ToolStripMenuItem presetRoot = new ToolStripMenuItem("场景预设一键切换");
                foreach (PresetConfig p in presets)
                {
                    string pid = p.id;
                    ToolStripMenuItem pi = new ToolStripMenuItem(string.Format("{0} ({1})", p.name, p.id));
                    pi.ToolTipText = p.description;
                    pi.Click += delegate { RunBackground(delegate { string err; _supervisor.ApplyPreset(pid, out err); }); };
                    presetRoot.DropDownItems.Add(pi);
                }
                _menu.Items.Add(presetRoot);
                _menu.Items.Add(new ToolStripSeparator());
            }

            List<ServiceSnapshot> snaps = _supervisor.GetSnapshots();
            foreach (ServiceSnapshot s in snaps)
            {
                string sid = s.id;
                string badge = (s.state == "running" || s.state == "adopted" || s.state == "running_job") ? "●" :
                               (s.state == "sleeping" ? "◐" : (s.state == "tripped" || s.state == "error" ? "✖" : "○"));
                string label = string.Format("{0} {1}  [{2} · {3:0}MB]", badge, s.name, s.state, s.ram_mb);
                ToolStripMenuItem si = new ToolStripMenuItem(label);

                ToolStripMenuItem startMi = new ToolStripMenuItem("启动 / 唤醒");
                startMi.Click += delegate { RunBackground(delegate { string e; _supervisor.StartService(sid, out e); }); };
                si.DropDownItems.Add(startMi);

                ToolStripMenuItem restartMi = new ToolStripMenuItem("重启");
                restartMi.Click += delegate { RunBackground(delegate { string e; _supervisor.RestartService(sid, out e); }); };
                si.DropDownItems.Add(restartMi);

                ToolStripMenuItem stopMi = new ToolStripMenuItem("停止");
                stopMi.Click += delegate { RunBackground(delegate { string e; _supervisor.StopService(sid, out e); }); };
                si.DropDownItems.Add(stopMi);

                _menu.Items.Add(si);
            }

            _menu.Items.Add(new ToolStripSeparator());

            ToolStripMenuItem dirItem = new ToolStripMenuItem("打开配置目录 (services.d)");
            dirItem.Click += delegate
            {
                RunBackground(delegate { try { Process.Start("explorer.exe", _supervisor.ServicesDir); } catch { } });
            };
            _menu.Items.Add(dirItem);

            ToolStripMenuItem exitItem = new ToolStripMenuItem("退出 BEACON 托管器");
            exitItem.Click += delegate { ExitNow(); };
            _menu.Items.Add(exitItem);
        }

        private static Icon RenderBeaconIcon(string level)
        {
            using (Bitmap bmp = new Bitmap(32, 32))
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);

                Point[] diamond = new Point[]
                {
                    new Point(16, 2),
                    new Point(30, 16),
                    new Point(16, 30),
                    new Point(2, 16)
                };
                using (LinearGradientBrush bg = new LinearGradientBrush(
                    new Rectangle(0, 0, 32, 32),
                    Color.FromArgb(230, 232, 248),
                    Color.FromArgb(148, 132, 214),
                    LinearGradientMode.ForwardDiagonal))
                {
                    g.FillPolygon(bg, diamond);
                }
                using (Pen border = new Pen(Color.FromArgb(92, 76, 156), 1.8f))
                {
                    g.DrawPolygon(border, diamond);
                }

                Point[] inner = new Point[]
                {
                    new Point(16, 8),
                    new Point(24, 16),
                    new Point(16, 24),
                    new Point(8, 16)
                };
                using (SolidBrush innerBrush = new SolidBrush(Color.FromArgb(220, 245, 244, 255)))
                {
                    g.FillPolygon(innerBrush, inner);
                }

                Color dotColor = Color.FromArgb(52, 211, 153);
                if (level == "amber") dotColor = Color.FromArgb(251, 191, 36);
                else if (level == "red") dotColor = Color.FromArgb(248, 113, 113);

                using (SolidBrush ring = new SolidBrush(Color.FromArgb(24, 24, 36)))
                {
                    g.FillEllipse(ring, 19, 19, 12, 12);
                }
                using (SolidBrush dot = new SolidBrush(dotColor))
                {
                    g.FillEllipse(dot, 21, 21, 8, 8);
                }

                IntPtr hIcon = bmp.GetHicon();
                try
                {
                    using (Icon temp = Icon.FromHandle(hIcon))
                    {
                        return (Icon)temp.Clone();
                    }
                }
                finally
                {
                    NativeWin32.DestroyIcon(hIcon);
                }
            }
        }
    }
}
