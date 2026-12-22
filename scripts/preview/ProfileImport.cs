using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

internal static class ProfileImport
{
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
    private const string CacheMarker = "night-import-cache-v1.json";
    private const string NetworkMarker = "night-import-network-v1.json";
    private static readonly string[] RouteCaches = {
        "AlternateServices.bin", "AlternateServices.txt", "TRRBlacklist.txt"
    };
    private static readonly HashSet<string> Excluded = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "parent.lock", "lock", ".parentlock", "cache2", "startupCache", "shader-cache", "thumbnails",
        "serviceworker.txt", "ssl_tokens_cache.bin", "ssl_tokens_cache.sqlite", "ssl_tokens_cache.sqlite-wal",
        "ssl_tokens_cache.sqlite-shm", "ssl_tokens_cache.sqlite-journal", CacheMarker, CacheMarker + ".tmp", NetworkMarker, NetworkMarker + ".tmp",
        "crashes", "minidumps", "datareporting", "safebrowsing", "chrome", "zen-themes", "user.js",
        "compatibility.ini", "addonStartup.json.lz4", "xulstore.json", "sessionCheckpoints.json",
        "signedInUser.json", "weave", "night-together.json", "night-notices.json", "night-watch-history.json"
    };
    static ProfileImport()
    {
        Excluded.UnionWith(RouteCaches);
    }
    private static void Write(string path, object value)
    {
        string temporary = path + ".tmp";
        File.WriteAllText(temporary, Json.Serialize(value), new UTF8Encoding(false));
        if (File.Exists(path)) File.Delete(path);
        File.Move(temporary, path);
    }
    private static string Child(string root, string name, string prefix)
    {
        if (!Regex.IsMatch(name ?? "", "^" + prefix + "[a-f0-9]{32}$")) throw new IOException("Некорректный путь импорта.");
        return Path.Combine(root, name);
    }
    private static void Regular(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Импорт не следует по символическим ссылкам. Выбери обычную папку профиля.");
    }
    private static string LongPath(string path)
    {
        if (path.StartsWith(@"\\?\")) return path;
        return path.StartsWith(@"\\") ? @"\\?\UNC\" + path.Substring(2) : @"\\?\" + path;
    }
    private static bool Contains(string parent, string child)
    {
        return child.Equals(parent, StringComparison.OrdinalIgnoreCase) || child.StartsWith(parent.TrimEnd('\\', '/') + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }
    private static Version EngineVersion(string path, string key)
    {
        var match = Regex.Match(File.ReadAllText(path), "(?m)^" + key + "=(\\d+)\\.(\\d+)(?:\\.(\\d+))?");
        if (!match.Success) throw new IOException("Не удалось определить версию профиля или Night.");
        return new Version(int.Parse(match.Groups[1].Value), int.Parse(match.Groups[2].Value), match.Groups[3].Success ? int.Parse(match.Groups[3].Value) : 0);
    }
    public static int Copy(string root, string source, string stageName, string applicationRoot)
    {
        string stage = Child(root, stageName, "import-stage-");
        string report = stage + ".json";
        long bytes = 0;
        int files = 0;
        try
        {
            source = Path.GetFullPath(source).TrimEnd('\\', '/');
            if (Contains(root, source) || Contains(source, root) || Contains(applicationRoot, source) || Contains(source, applicationRoot)) throw new IOException("Выбери профиль исходного браузера вне папки Night.");
            Regular(source);
            if (!File.Exists(Path.Combine(source, "prefs.js")) || !File.Exists(Path.Combine(source, "places.sqlite")))
                throw new IOException("В папке нет профиля браузера: нужны prefs.js и places.sqlite.");
            if (Directory.Exists(stage)) throw new IOException("Папка импорта уже существует.");
            using (var profileLock = new FileStream(Path.Combine(source, "parent.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
            {
                if (EngineVersion(Path.Combine(source, "compatibility.ini"), "LastVersion") > EngineVersion(Path.Combine(applicationRoot, "runtime", "browser", "application.ini"), "MaxVersion"))
                    throw new IOException("Профиль исходного браузера новее движка Night. Сначала обнови Night.");
                string sourceTree = LongPath(source);
                string stageTree = LongPath(stage);
                Directory.CreateDirectory(stageTree);
                var pending = new Stack<KeyValuePair<string, string>>();
                pending.Push(new KeyValuePair<string, string>(sourceTree, stageTree));
                while (pending.Count != 0)
                {
                    var directory = pending.Pop();
                    foreach (string path in Directory.EnumerateFileSystemEntries(directory.Key))
                    {
                        string name = Path.GetFileName(path);
                        if (directory.Key == sourceTree && Excluded.Contains(name)) continue;
                        Regular(path);
                        string target = Path.Combine(directory.Value, name);
                        if (Directory.Exists(path))
                        {
                            Directory.CreateDirectory(target);
                            pending.Push(new KeyValuePair<string, string>(path, target));
                        }
                        else
                        {
                            File.Copy(path, target, false);
                            bytes += new FileInfo(target).Length;
                            files++;
                            if (files % 100 == 0) Write(report, new { status = "copying", files, bytes });
                        }
                    }
                }
            }
            Write(Path.Combine(stage, CacheMarker), new { status = "clean" });
            Write(Path.Combine(stage, NetworkMarker), new { status = "clean" });
            Write(report, new { status = "copied", files, bytes });
            return 0;
        }
        catch (Exception error)
        {
            try { if (Directory.Exists(LongPath(stage))) Directory.Delete(LongPath(stage), true); } catch { }
            Write(report, new { status = "error", message = "Не удалось скопировать профиль. Закрой исходный браузер и проверь свободное место и доступ к папке. " + error.Message, detail = error.StackTrace });
            return 1;
        }
    }
    private static string FilterZenWorkers(string path, long importedMicros, out int removed)
    {
        removed = 0;
        if (!File.Exists(path)) return null;
        Regular(path);
        if (new FileInfo(path).Length > 16 * 1024 * 1024) return null;
        string[] lines = File.ReadAllLines(path, new UTF8Encoding(false, true));
        if (lines.Length == 0 || (lines[0] != "12" && lines[0] != "11")) return null;
        int fields = lines[0] == "12" ? 17 : 16;
        var kept = new StringBuilder(lines[0]).Append('\n');
        int count = 0;
        for (int i = 1; i < lines.Length;)
        {
            const int HandlesFetch = 3, Installed = 6, Expandos = 11;
            int pairs;
            long installed;
            if (lines.Length - i < fields ||
                !int.TryParse(lines[i + Expandos], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out pairs) ||
                pairs < 0 || pairs > (lines.Length - i - fields) / 2 ||
                !long.TryParse(lines[i + Installed], NumberStyles.None, CultureInfo.InvariantCulture, out installed))
                return null;
            int next = i + fields + pairs * 2;
            if (lines[next - 1] != "#") return null;
            string scope = lines[i + 1];
            if (installed > 0 && installed <= importedMicros && lines[i + HandlesFetch] == "true" &&
                (scope.StartsWith("https://", StringComparison.Ordinal) || scope.StartsWith("http://", StringComparison.Ordinal)))
                count++;
            else
                for (int n = i; n < next; n++) kept.Append(lines[n]).Append('\n');
            i = next;
        }
        removed = count;
        return count == 0 ? null : kept.ToString();
    }
    private static void ResetPageCache(string profile, string marker)
    {
        if (File.Exists(marker + ".tmp")) Regular(marker + ".tmp");
        string cache = Path.Combine(profile, "cache2");
        if (Directory.Exists(cache))
        {
            Regular(cache);
            string entries = Path.Combine(cache, "entries");
            if (Directory.Exists(entries))
            {
                Regular(entries);
                Directory.Move(entries, Path.Combine(cache, "trash" + Guid.NewGuid().ToString("N")));
            }
            foreach (string index in new[] { "index", "index.log", "index.tmp" })
            {
                string path = Path.Combine(cache, index);
                if (!File.Exists(path)) continue;
                Regular(path);
                File.Delete(path);
            }
        }
        Write(marker, new { status = "rebuilt" });
    }
    public static void RepairZenNetwork(string root)
    {
        string profile = Path.Combine(root, "profile");
        string marker = Path.Combine(profile, NetworkMarker);
        string report = Path.Combine(profile, "night-import-report.json");
        string cacheMarker = Path.Combine(profile, CacheMarker);
        if (!File.Exists(report) || (File.Exists(marker) && File.Exists(cacheMarker))) return;
        try
        {
            Regular(profile);
            Regular(report);
            string parentLock = Path.Combine(profile, "parent.lock");
            if (File.Exists(parentLock)) Regular(parentLock);
            using (var profileLock = new FileStream(parentLock, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
            {
                if (new FileInfo(report).Length > Json.MaxJsonLength) return;
                var import = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(report));
                object source, date;
                DateTimeOffset imported;
                if (import == null || !import.TryGetValue("source", out source) || (source as string) != "Zen" ||
                    !import.TryGetValue("importedAt", out date) ||
                    !DateTimeOffset.TryParse(date as string, CultureInfo.InvariantCulture, DateTimeStyles.None, out imported))
                    return;
                if (!File.Exists(cacheMarker)) ResetPageCache(profile, cacheMarker);
                if (File.Exists(marker)) return;
                long micros = (imported.UtcDateTime.Ticks - new DateTime(1970, 1, 1).Ticks) / 10;
                if (File.Exists(marker + ".tmp")) Regular(marker + ".tmp");
                string workers = Path.Combine(profile, "serviceworker.txt");
                int removed;
                string filtered = FilterZenWorkers(workers, micros, out removed);
                string backupName = "network-backup-" + Guid.NewGuid().ToString("N");
                string backup = Path.Combine(root, backupName);
                foreach (string name in RouteCaches)
                {
                    string path = Path.Combine(profile, name);
                    if (!File.Exists(path)) continue;
                    Regular(path);
                    Directory.CreateDirectory(backup);
                    File.Move(path, Path.Combine(backup, name));
                }
                if (filtered != null)
                {
                    Directory.CreateDirectory(backup);
                    string replacement = Path.Combine(backup, "workers.tmp");
                    File.WriteAllText(replacement, filtered, new UTF8Encoding(false));
                    File.Replace(replacement, workers, Path.Combine(backup, "serviceworker.txt"));
                }
                Write(marker, new { status = "repaired", removed, backup = Directory.Exists(backup) ? backupName : null });
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
    }
    public static bool Apply(string root)
    {
        string journal = Path.Combine(root, "night-import.json");
        if (!File.Exists(journal)) return false;
        var plan = Json.Deserialize<Dictionary<string, string>>(File.ReadAllText(journal));
        string stage = Child(root, plan["stage"], "import-stage-");
        string backup = Child(root, plan["backup"], "profile-backup-");
        string profile = Path.Combine(root, "profile");
        string ready = Path.Combine(stage, "night-import-ready.json");
        if (!Directory.Exists(stage))
        {
            string completed = Path.Combine(profile, "night-import-ready.json");
            if (File.Exists(completed) && File.ReadAllText(completed).Trim() == plan["stage"])
            {
                File.Delete(journal);
                return true;
            }
            throw new IOException("Копия для импорта отсутствует. Текущий профиль не изменён.");
        }
        Regular(stage);
        if (!File.Exists(ready) || File.ReadAllText(ready).Trim() != plan["stage"])
            throw new IOException("Импорт ещё не готов. Текущий профиль не изменён.");
        if (Directory.Exists(profile))
        {
            Regular(profile);
            try { using (var profileLock = new FileStream(Path.Combine(profile, "parent.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None)) { } }
            catch (IOException) { return false; }
            if (Directory.Exists(backup)) throw new IOException("Резервная копия уже существует; профиль сохранён без изменений.");
            Directory.Move(profile, backup);
        }
        try
        {
            Directory.Move(stage, profile);
            File.Delete(journal);
        }
        catch
        {
            if (!Directory.Exists(profile) && Directory.Exists(backup)) Directory.Move(backup, profile);
            throw;
        }
        return true;
    }
}
