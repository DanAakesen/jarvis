using System.Text.RegularExpressions;

namespace Jarvis.PcHost.Core;

public sealed record InstalledApp(
    string Name,
    string Target,
    bool IsPackaged = false,
    string? ExecutablePath = null,
    string? AppUserModelId = null);

public static class InstalledAppMatcher
{
    // The names the backend accepts as the Codex desktop app (codexAppName in pc-tools.ts).
    private static readonly Regex CodexApp = new(
        @"^(?:openai )?codex(?: \((?:beta|preview)\))?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // OpenAI's Codex and Codex Beta. Another publisher's package, or another app in these, is not the desktop app.
    private static readonly HashSet<string> CodexPackages = new(StringComparer.OrdinalIgnoreCase)
    {
        "OpenAI.Codex_2p2nqsd0c76g0!App",
        "OpenAI.CodexBeta_2p2nqsd0c76g0!App",
    };

    public static bool IsCodexPackage(string target) => CodexPackages.Contains(target);

    // "Codex" means the desktop app alone, however Dan words it.
    public static bool IsCodexRequest(string requestedName) => RequestWords(requestedName)
        .Except(["the", "openai", "desktop", "app", "beta", "preview"]).SequenceEqual(["codex"]);

    private static string[] RequestWords(string requestedName) =>
        Words(requestedName.ToLowerInvariant()).Where(word => word.Length > 0).ToArray();

    // What opening may start: FindBestMatches never returns Edge, so only asking for the browser itself gets it.
    public static IReadOnlyList<InstalledApp> FindOpenMatches(string requestedName, IReadOnlyList<InstalledApp> apps) =>
        Normalize(requestedName) is "edge" or "microsoftedge" or "msedge" &&
        apps.FirstOrDefault(IsEdgeBrowser) is { } edge
            ? [edge]
            : FindBestMatches(requestedName, apps);

    public static IReadOnlyList<InstalledApp> FindBestMatches(string requestedName, IEnumerable<InstalledApp> apps)
    {
        if (Normalize(requestedName).Length == 0) return [];
        // An explicit qualifier ("Chrome (Work)") is never dropped to settle for the plain app.
        var qualifiers = Regex.Matches(requestedName, @"\(([^()]*)\)")
            .Select(match => Normalize(match.Groups[1].Value)).ToList();

        // "Codex" means the desktop app alone: "Code", "Codex CLI" or a shortcut of the same name never stands
        // in for it. The backend trusts an opened app's name, so no request may return another app under it.
        var codex = IsCodexRequest(requestedName);
        if (codex)
        {
            var channels = RequestWords(requestedName).Intersect(["beta", "preview"]).ToArray();
            qualifiers.AddRange(channels);
            requestedName = string.Join(' ', ["codex", .. channels]);
        }

        var scored = apps
            .Where(app => !string.IsNullOrWhiteSpace(app.Name) && !IsEdge(app))
            .Where(app => CodexApp.IsMatch(app.Name) ? app.IsPackaged && IsCodexPackage(app.Target) : !codex)
            .Where(app => qualifiers.All(Normalize(app.Name).Contains))
            .GroupBy(app => Normalize(app.Name), StringComparer.Ordinal)
            .Select(group => (App: group.First(), Score: Score(requestedName, group.First().Name)))
            .Where(match => match.Score >= 60)
            .OrderByDescending(match => match.Score)
            .ThenBy(match => match.App.Name, StringComparer.OrdinalIgnoreCase)
            .ToArray();

        if (scored.Length == 0) return [];
        var best = scored[0].Score;
        return scored
            .TakeWhile(match => best - match.Score <= 4)
            .Take(8)
            .Select(match => match.App)
            .ToArray();
    }

    // Process names that differ from what the app is called.
    private static readonly Dictionary<string, string[]> ProcessAliases = new(StringComparer.Ordinal)
    {
        ["winword"] = ["word", "microsoftword"],
        ["excel"] = ["microsoftexcel"],
        ["powerpnt"] = ["powerpoint", "microsoftpowerpoint"],
        ["code"] = ["visualstudiocode"],
        ["codeinsiders"] = ["visualstudiocodeinsiders"],
        ["ssms"] = ["sqlservermanagementstudio", "microsoftsqlservermanagementstudio"],
        ["pbidesktop"] = ["powerbi", "powerbidesktop"],
        ["acrobat"] = ["adobeacrobat", "adobeacrobatreader"],
        ["chrome"] = ["googlechrome"],
        ["msedge"] = ["edge", "microsoftedge"],
        ["firefox"] = ["mozillafirefox"],
        ["msteams"] = ["teams", "microsoftteams"],
        ["olk"] = ["outlook", "microsoftoutlook"],
        ["outlook"] = ["microsoftoutlook"],
        ["windowsterminal"] = ["terminal"],
        ["mspaint"] = ["paint"],
        ["explorer"] = ["fileexplorer"],
        ["devenv"] = ["visualstudio", "microsoftvisualstudio"],
    };

    // Both names are already normalized.
    public static bool IsProcessOf(string process, string wanted) =>
        process.Length > 0 && (process == wanted || Expand(process) == wanted ||
            ProcessAliases.TryGetValue(process, out var names) && names.Contains(wanted));

    // The app's own name, with or without its maker's: no app installed since could be meant more.
    public static bool IsNamed(string requestedName, string appName)
    {
        var query = Expand(Normalize(requestedName));
        var name = Expand(Normalize(appName));
        return query == name || Makers.Any(maker => name == maker + query);
    }

    private static int Score(string requestedName, string appName)
    {
        var query = Expand(Normalize(requestedName));
        var name = Expand(Normalize(appName));
        if (query == name) return 100;
        if (DiffersBySymbol(query, name)) return 0;
        // One name counts inside another only as whole words: "Codex" is not "Code", "MyCodex" or "CodexBar".
        if (query.Length >= 3 && name.Contains(query, StringComparison.Ordinal))
            return Spans(appName, query).Any() ? 80 + Math.Min(query.Length, 20) / 2 : 0;
        if (name.Length >= 3 && query.Contains(name, StringComparison.Ordinal))
            return NamesNothingElse(requestedName, name) ? 75 + Math.Min(name.Length, 20) / 2 : 0;

        // A profile or channel in the app's name is never matched by likeness: "Home" is not "(Work)".
        if (Regex.Matches(appName, @"\(([^()]*)\)").Select(match => Normalize(match.Groups[1].Value))
            .Any(qualifier => !Architecture.IsMatch(qualifier) && !query.Contains(qualifier))) return 0;
        // Likeness is judged without the symbols, so spelling them out does not make "C#" pass for "F#".
        query = Regex.Replace(query, SymbolWords, "");
        name = Regex.Replace(name, SymbolWords, "");
        // A short name one letter off is usually another app ("Codec"), so only a longer one may be misspelt.
        var length = Math.Max(query.Length, name.Length);
        if (length < 7) return 0;
        var similarity = 1d - (double)EditDistance(query, name) / length;
        return similarity >= 0.6 ? (int)(similarity * 75) : 0;
    }

    private const string SymbolWords = "plus|sharp";

    private static string[] Words(string text) => Regex.Split(text, @"[^\p{L}\p{N}+#]+");

    private static readonly Regex Architecture = new("^(x64|x86|arm64|(64|32)bit)$");

    // Words that say nothing about which app is meant, and makers' names that may stand before it.
    private static readonly string[] Filler =
        ["app", "application", "desktop", "program", "browser", "window", "the", "my"];
    private static readonly string[] Makers =
        ["microsoft", "google", "adobe", "mozilla", "openai", "apple", "jetbrains"];

    // The runs of whole words in the text that read as this name.
    private static IEnumerable<(string[] Words, int First, int End)> Spans(string text, string part)
    {
        var words = Words(text).Where(word => word.Length > 0).ToArray();
        return from first in Enumerable.Range(0, words.Length)
               from end in Enumerable.Range(first + 1, words.Length - first)
               where Expand(Normalize(string.Concat(words[first..end]))) == part
               select (words, first, end);
    }

    // Any further word can name a profile, channel or other product ("Chrome Work", "Codex Beta").
    private static bool NamesNothingElse(string requested, string name) => Spans(requested, name).Any(span =>
        span.Words.Select((word, at) => (Word: Normalize(word), At: at)).All(item =>
            item.At >= span.First && item.At < span.End || Filler.Contains(item.Word) ||
            item.At < span.First && Makers.Contains(item.Word)));

    // "Notepad" is not "Notepad++" and "Visual C" is not "Visual C#", however alike the names look.
    private static bool DiffersBySymbol(string query, string name)
    {
        var (shorter, longer) = query.Length <= name.Length ? (query, name) : (name, query);
        var at = longer.IndexOf(shorter, StringComparison.Ordinal);
        if (at < 0) return Symbols(query) != Symbols(name);
        var rest = longer.AsSpan(at + shorter.Length);
        return rest.StartsWith("plus") || rest.StartsWith("sharp");
    }

    private static string Symbols(string normalized) =>
        string.Concat(Regex.Matches(normalized, SymbolWords).Select(match => match.Value));

    // Spoken short forms of app names, applied to normalized text ("VS Code Insiders" and
    // "vscode-insiders" both become "visualstudiocodeinsiders"). A form cut from a single word counts only as
    // the whole name, so "Snipaste" is not the Snipping Tool.
    private static readonly (string Short, string Full, bool WholeName)[] Abbreviations =
    [
        ("vscode", "visualstudiocode", false),
        ("vsc", "visualstudiocode", false),
        ("calc", "calculator", true),
        ("snip", "snippingtool", true),
        // Danish for Notepad; this PC lists only the English name.
        ("notesblok", "notepad", true),
    ];

    public static string Expand(string normalized)
    {
        foreach (var (shortForm, full, wholeName) in Abbreviations)
        {
            if (wholeName
                ? normalized == shortForm
                : normalized.StartsWith(shortForm, StringComparison.Ordinal) &&
                    !normalized.StartsWith(full, StringComparison.Ordinal))
            {
                return full + normalized[shortForm.Length..];
            }
        }
        return normalized;
    }

    private static bool IsEdge(InstalledApp app)
    {
        var name = Normalize(app.Name);
        var executable = app.ExecutablePath?.Replace('\\', '/').Split('/').Last();
        return name is "edge" or "microsoftedge" ||
            app.Target.Contains("Microsoft.MicrosoftEdge", StringComparison.OrdinalIgnoreCase) ||
            executable is not null && (executable.Equals("msedge.exe", StringComparison.OrdinalIgnoreCase) ||
                executable.Equals("msedge_proxy.exe", StringComparison.OrdinalIgnoreCase));
    }

    // The browser's own entry, under its own name: not a web app, a proxy, a profile or another channel.
    private static bool IsEdgeBrowser(InstalledApp app) => Normalize(app.Name) == "microsoftedge" &&
        (app.IsPackaged
            ? app.Target.Equals("MSEdge", StringComparison.OrdinalIgnoreCase)
            : app.ExecutablePath?.Replace('\\', '/').Split('/').Last()
                  .Equals("msedge.exe", StringComparison.OrdinalIgnoreCase) == true &&
              app.AppUserModelId?.Contains("_crx_", StringComparison.OrdinalIgnoreCase) != true);

    // "+" and "#" are part of a name ("Notepad++", "C#"), so they read as the words Dan says for them.
    public static string Normalize(string value) =>
        new(value.Replace("+", "plus").Replace("#", "sharp")
            .Where(char.IsLetterOrDigit).Select(char.ToLowerInvariant).ToArray());

    private static int EditDistance(string left, string right)
    {
        var previous = Enumerable.Range(0, right.Length + 1).ToArray();
        var current = new int[right.Length + 1];
        for (var i = 1; i <= left.Length; i++)
        {
            current[0] = i;
            for (var j = 1; j <= right.Length; j++)
            {
                current[j] = Math.Min(
                    Math.Min(current[j - 1] + 1, previous[j] + 1),
                    previous[j - 1] + (left[i - 1] == right[j - 1] ? 0 : 1));
            }
            (previous, current) = (current, previous);
        }
        return previous[right.Length];
    }
}
