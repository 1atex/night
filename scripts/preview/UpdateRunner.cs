using System;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Windows.Forms;

internal static class UpdateRunner
{
    private static bool CanReplace(string path)
    {
        try
        {
            using (new FileStream(path, FileMode.Open, FileAccess.Write, FileShare.None)) { }
            return true;
        }
        catch (FileNotFoundException) { return true; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static bool WaitForShutdown(string root, uint caller)
    {
        string runtime = Path.Combine(root, "runtime");
        string[] files = {
            Path.Combine(runtime, "NightBrowser.exe"), Path.Combine(runtime, "xul.dll"),
            Path.Combine(runtime, "browser", "omni.ja"), Path.Combine(root, "Night.exe")
        };
        Launcher.CloseOtherWindows(files[0], caller);
        var elapsed = Stopwatch.StartNew();
        while (true)
        {
            string locked = Array.Find(files, path => !CanReplace(path));
            if (locked == null) return true;
            if (elapsed.Elapsed.TotalSeconds >= 120)
            {
                string message = "Не удалось освободить " + Path.GetFileName(locked) +
                    ". Закрой оставшиеся окна Night и нажми «Повторить». Обновление уже скачано.";
                if (MessageBox.Show(message, "Обновление Night", MessageBoxButtons.RetryCancel,
                    MessageBoxIcon.Warning) != DialogResult.Retry) return false;
                elapsed.Restart();
            }
            Thread.Sleep(250);
        }
    }

    public static int Run(string planPath)
    {
        try
        {
            var plan = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(File.ReadAllText(planPath));
            string root = Path.GetFullPath(plan["root"]);
            string setup = Path.GetFullPath(plan["setup"]);
            if (!File.Exists(Path.Combine(root, "installed.marker"))) throw new IOException("Обновление доступно для установленной версии Night.");
            if (!System.Text.RegularExpressions.Regex.IsMatch(plan["profile"], "^(default|[a-f0-9]{32})$")) throw new IOException("Неизвестный профиль.");
            string pid;
            uint caller;
            plan.TryGetValue("browserPid", out pid);
            uint.TryParse(pid, out caller);
            using (var stream = File.OpenRead(setup))
            {
                string actual;
                using (var hash = SHA256.Create())
                    actual = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
                if (actual != plan["sha256"]) throw new IOException("Контрольная сумма обновления не совпала.");
                if (!WaitForShutdown(root, caller)) return 1;
                using (var setupProcess = Process.Start(new ProcessStartInfo(setup) {UseShellExecute = false, Arguments = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCLOSEAPPLICATIONS /DIR=\"" + root + "\""}))
                {
                    setupProcess.WaitForExit();
                    if (setupProcess.ExitCode != 0) throw new IOException("Установщик не завершил обновление. Код: " + setupProcess.ExitCode);
                }
            }
            string data = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "NightBrowser");
            string profile = plan["profile"] == "default" ? Path.Combine(data, "profile") : Path.Combine(data, "profiles", plan["profile"], "profile");
            File.WriteAllText(Path.Combine(profile, "night-update-completed.json"), "{\"completed\":true}", new UTF8Encoding(false));
            Process.Start(new ProcessStartInfo(Path.Combine(root, "Night.exe")) {UseShellExecute = false, Arguments = "--profile-id " + plan["profile"]});
            File.Delete(setup);
            File.Delete(planPath);
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "Обновление Night", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
