using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace Argent.Beacon.Supervisor
{
    public static class Program
    {
        [STAThread]
        public static int Main(string[] args)
        {
            string defaultDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "ARGENT",
                "beacon-supervisor");
            string dataDir = defaultDataDir;
            int port = 18925;
            bool noTray = false;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--data-dir" && i + 1 < args.Length)
                {
                    dataDir = args[++i];
                }
                else if (a == "--port" && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p) && p > 0 && p <= 65535) port = p;
                }
                else if (a == "--no-tray")
                {
                    noTray = true;
                }
            }

            dataDir = Path.GetFullPath(dataDir);
            JsonUtil.EnsureSecureDirectory(dataDir);

            string mutexName = "Local\\ARGENT_BEACON_SUPERVISOR_" + ShortHash(dataDir.ToLowerInvariant());
            bool createdNew;
            using (Mutex singleInstance = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew)
                {
                    return 0;
                }

                ServiceSupervisor supervisor = new ServiceSupervisor(dataDir);
                ManualResetEvent headlessExit = new ManualResetEvent(false);
                TrayHost tray = null;

                ControlServer server = new ControlServer(supervisor, port, delegate
                {
                    if (tray != null) tray.RequestExit();
                    else headlessExit.Set();
                });

                try
                {
                    supervisor.Start();
                    server.Start();

                    if (noTray)
                    {
                        headlessExit.WaitOne();
                        server.Stop();
                        supervisor.ShutdownAll();
                    }
                    else
                    {
                        Application.EnableVisualStyles();
                        Application.SetCompatibleTextRenderingDefault(false);
                        tray = new TrayHost(supervisor, server);
                        Application.Run(tray);
                    }
                }
                catch (Exception ex)
                {
                    try
                    {
                        File.AppendAllText(
                            Path.Combine(dataDir, "fatal.log"),
                            DateTime.Now.ToString("o") + " FATAL: " + ex + "\n",
                            Encoding.UTF8);
                    }
                    catch { }
                    return 1;
                }
                finally
                {
                    try { server.Dispose(); } catch { }
                    try { supervisor.Dispose(); } catch { }
                    try { headlessExit.Dispose(); } catch { }
                }
            }
            return 0;
        }

        private static string ShortHash(string input)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(input));
                StringBuilder sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++) sb.Append(bytes[i].ToString("x2"));
                return sb.ToString();
            }
        }
    }
}
