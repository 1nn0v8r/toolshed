using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

namespace ToolshedLauncher
{
    static class Program
    {
        private const int Port = 4317;
        private static readonly string UiUrl = "http://127.0.0.1:" + Port;
        private static readonly string HealthUrl = UiUrl + "/api/state";

        [STAThread]
        static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            // If Toolshed UI is already listening on 4317, just open the browser and exit.
            if (IsServerUp(400))
            {
                OpenBrowser(UiUrl);
                return;
            }

            string exeDir = Path.GetDirectoryName(Application.ExecutablePath);
            string homeDir = Path.GetFullPath(Path.Combine(exeDir, ".."));
            string nodeExe = Path.Combine(homeDir, "runtime", "node.exe");
            string entryJs = Path.Combine(homeDir, "app", "bin", "toolshed.js");

            if (!File.Exists(nodeExe) || !File.Exists(entryJs))
            {
                MessageBox.Show(
                    "Toolshed installation is incomplete.\nMissing: " + (!File.Exists(nodeExe) ? nodeExe : entryJs),
                    "Toolshed UI",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + entryJs + "\" ui --port " + Port + " --no-open",
                WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
            };
            psi.EnvironmentVariables["TOOLSHED_BUNDLED_NODE"] = nodeExe;

            Process child;
            try
            {
                child = Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Failed to start Toolshed UI:\n" + ex.Message, "Toolshed UI", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            // Wait briefly for the HTTP server to accept connections before opening browser.
            bool ready = false;
            for (int i = 0; i < 60; i++)
            {
                if (child.HasExited) break;
                if (IsServerUp(200))
                {
                    ready = true;
                    break;
                }
                Thread.Sleep(120);
            }

            if (ready)
            {
                OpenBrowser(UiUrl);
            }
            else if (child.HasExited)
            {
                MessageBox.Show("Toolshed UI exited unexpectedly (code " + child.ExitCode + ").", "Toolshed UI", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }

            var trayIcon = new NotifyIcon
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application,
                Text = "Toolshed UI (" + UiUrl + ")",
                Visible = true,
            };

            var menu = new ContextMenuStrip();
            var openItem = new ToolStripMenuItem("Open Toolshed UI");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += (s, e) => OpenBrowser(UiUrl);

            var exitItem = new ToolStripMenuItem("Exit Toolshed");
            exitItem.Click += (s, e) =>
            {
                trayIcon.Visible = false;
                StopChild(child);
                Application.Exit();
            };

            menu.Items.Add(openItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            trayIcon.ContextMenuStrip = menu;
            trayIcon.DoubleClick += (s, e) => OpenBrowser(UiUrl);

            // Exit tray cleanly if child server exits externally.
            var watchTimer = new System.Windows.Forms.Timer { Interval = 2000 };
            watchTimer.Tick += (s, e) =>
            {
                if (child.HasExited)
                {
                    watchTimer.Stop();
                    trayIcon.Visible = false;
                    Application.Exit();
                }
            };
            watchTimer.Start();

            Application.ApplicationExit += (s, e) =>
            {
                trayIcon.Visible = false;
                trayIcon.Dispose();
                StopChild(child);
            };

            Application.Run();
        }

        private static bool IsServerUp(int timeoutMs)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create(HealthUrl);
                req.Method = "GET";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode == 200;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void OpenBrowser(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo { FileName = url, UseShellExecute = true });
            }
            catch
            {
                // Best effort
            }
        }

        private static void StopChild(Process child)
        {
            try
            {
                if (child != null && !child.HasExited)
                {
                    child.Kill();
                }
            }
            catch
            {
                // Already exited
            }
        }
    }
}
