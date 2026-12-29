using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text.Json;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed partial class WindowSwitcherTests
{
    private static readonly Func<DesktopWindow, bool> Notepad = window => window.ProcessName == "notepad";
    private readonly FakeDesktop _desktop = new();
    private readonly IntPtr _chat;
    private readonly WindowSwitcher _switcher;

    public WindowSwitcherTests()
    {
        _chat = _desktop.Add(1, "Chat", "chat");
        _desktop.Foreground = _chat;
        _switcher = new WindowSwitcher(_desktop);
    }

    [Fact]
    public async Task Open_WaitsForALateWindow()
    {
        var result = await Open(() => _desktop.After(6000, () => _desktop.Add(2, "Untitled - Notepad", "notepad")));

        Assert.True(result.InFront);
        Assert.Equal((IntPtr)2, _desktop.Foreground);
        Assert.Equal((IntPtr)2, _switcher.FindById(result.WindowId!)?.Handle);
    }

    [Fact]
    public async Task Open_PrefersTheNewWindow_AndOtherwiseUsesTheRunningOneWithoutAPause()
    {
        var old = _desktop.Add(2, "Old - Notepad", "notepad");

        await Open(() => _desktop.After(300, () => _desktop.Add(3, "Untitled - Notepad", "notepad")));
        Assert.Equal([3], _desktop.Activations);

        _desktop.Close(3);
        foreach (var front in new[] { _chat, old })
        {
            _desktop.Foreground = front;
            var started = _desktop.Now;
            Assert.True((await Open(() => { })).InFront);
            Assert.Equal(old, _desktop.Foreground);
            Assert.InRange(_desktop.Now - started, 0, 1000);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Open_WithoutAConfirmedForeground_NamesTheWindowAndCanBeRetriedAtOnce(bool flashes)
    {
        var editor = _desktop.Add(2, "Untitled - Notepad", "notepad");
        // Windows either refuses the switch, or the previous window takes the foreground straight back.
        _desktop.Activated = handle =>
        {
            if (!flashes) return;
            _desktop.Foreground = handle;
            _desktop.After(100, () => _desktop.Foreground = _chat);
        };

        var started = _desktop.Now;
        var result = await Open(() => { });

        Assert.False(result.InFront);
        Assert.InRange(_desktop.Activations.Count, 1, 3);
        Assert.InRange(_desktop.Now - started, 0, 3000);
        Assert.Equal(editor, _switcher.FindById(result.WindowId!)?.Handle);
        Assert.False(_switcher.IsInFront(result.WindowId!));
        _desktop.Activated = null;
        Assert.Equal(result.WindowId,
            await _switcher.FocusAsync(_desktop.Describe(editor)!.Identity, CancellationToken.None));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Switch_NeverAcceptsAHandleReusedWhileWaiting(bool reusedComesForward)
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        _desktop.Activated = handle =>
        {
            _desktop.Add(2, "Password manager", "vault", processId: 99);
            if (reusedComesForward) _desktop.Foreground = handle;
        };

        Assert.Null(await _switcher.FocusAsync(_desktop.Describe(editor)!.Identity, CancellationToken.None));
        Assert.Equal([2], _desktop.Activations);
    }

    [Fact]
    public void Find_FollowsATitleChange_ButNotAnAmbiguousOne()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        var id = Remember(editor)!;
        _desktop.Rename(editor, "Report - Editor");
        Assert.Equal(editor, _switcher.FindByTitle("Draft - Editor")?.Handle);
        Assert.Equal(editor, _switcher.FindById(id)?.Handle);

        // A window that has the title now wins over one that had it before.
        var later = _desktop.Add(3, "Draft - Editor", "editor");
        Assert.Equal(later, _switcher.FindByTitle("Draft - Editor")?.Handle);
        _desktop.Add(5, "Draft - Editor", "editor");
        Assert.Null(_switcher.FindByTitle("Draft - Editor"));

        _desktop.Close(later);
        _desktop.Close(5);
        var second = _desktop.Add(4, "Draft - Editor", "editor");
        Remember(second);
        _desktop.Rename(second, "Notes - Editor");
        Assert.Null(_switcher.FindByTitle("Draft - Editor"));
    }

    [Fact]
    public void Find_NeverFollowsAClosedOrReusedHandle()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        var id = Remember(editor)!;

        _desktop.Add(2, "Password manager", "vault", processId: 99);
        Assert.Null(_switcher.FindById(id));
        Assert.Null(_switcher.FindByTitle("Draft - Editor"));
        _desktop.Close(editor);
        Assert.Null(_switcher.FindById(id));
    }

    [Fact]
    public async Task Focus_NeverReportsAWindowThatChangedHandsAsItWasRecorded()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor", processId: 42, started: 10);
        _desktop.Foreground = editor;
        var identity = _desktop.Describe(editor)!.Identity;
        var looks = 0;
        // Three looks confirm it; by the fourth, which records it, the process id is a new process.
        _desktop.Described = _ =>
        {
            if (++looks == 3) _desktop.Add(2, "Password manager", "vault", processId: 42, started: 20);
        };

        Assert.Null(await _switcher.FocusAsync(identity, CancellationToken.None));
        Assert.Empty(_desktop.Activations);
        Assert.Null(_switcher.FindByTitle("Draft - Editor"));
    }

    [Fact]
    public void ProcessCache_NeverKeepsANameForAProcessThatReusedTheId()
    {
        long started = 10;
        var reads = 0;
        var cache = new ProcessCache(_ => started,
            _ => (++reads == 1 ? "codex" : "mycodex", string.Empty, string.Empty));

        Assert.Equal((10, "codex", "", ""), cache.Get(42));
        Assert.Equal((10, "codex", "", ""), cache.Get(42));
        started = 20;
        Assert.Equal((20, "mycodex", "", ""), cache.Get(42));
    }

    [Fact]
    public async Task Cancel_StopsTheLaunchOrTheSwitch()
    {
        using var stop = new CancellationTokenSource();
        var launches = 0;
        Task<SwitchResult> Run() => _switcher.OpenAsync(Notepad, TopMost, () =>
        {
            launches++;
            _desktop.After(500, stop.Cancel);
            _desktop.After(1000, () => _desktop.Add(2, "Untitled - Notepad", "notepad"));
            return Task.CompletedTask;
        }, TimeSpan.FromSeconds(8), TimeSpan.FromMilliseconds(600), stop.Token);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(Run);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(Run);

        Assert.Equal(1, launches);
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public async Task Commands_ReportOnlyAConfirmedWindow()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        _desktop.Foreground = editor;
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        async Task<string> Run(string command, object arguments, bool identity = false) =>
            JsonSerializer.Serialize(await executor.ExecuteAsync(new BridgeCommand(Guid.NewGuid().ToString(), "command",
                command, JsonSerializer.SerializeToElement(arguments), identity), CancellationToken.None));

        var active = JsonDocument.Parse(await Run("active_window", new { }, identity: true)).RootElement;
        var windowId = active.GetProperty("windowId").GetString()!;
        Assert.Equal("""{"title":"Draft - Editor"}""", await Run("active_window", new { }));
        _desktop.Rename(editor, "Report - Editor");
        _desktop.Foreground = _chat;

        Assert.Equal("""{"activated":true}""", await Run("focus_window", new { title = "Draft - Editor" }));
        Assert.Equal(editor, _desktop.Foreground);
        _desktop.Foreground = _chat;
        Assert.Equal($$"""{"activated":true,"windowId":"{{windowId}}"}""",
            await Run("focus_window", new { windowId }, identity: true));

        _desktop.Foreground = _chat;
        _desktop.Activated = _ => { };
        async Task<string> Refusal(string command, object arguments) =>
            (await Assert.ThrowsAsync<CommandRefusedException>(() => Run(command, arguments))).Code;
        Assert.Equal("failed", await Refusal("focus_window", new { windowId }));
        // Follow-ups that name the window are refused; everything else still runs.
        Assert.Equal("not_found", await Refusal("uia_snapshot", new { windowId }));
        Assert.Equal("not_found", await Refusal("window_capture", new { windowId }));
        Assert.Equal("""{"title":"Chat"}""", await Run("active_window", new { }));
        Assert.Equal("not_found", await Refusal("focus_window", new { windowId = Guid.NewGuid().ToString("D") }));
        Assert.Equal("not_allowed", await Refusal("focus_window", new { windowId, title = "Chat" }));
        Assert.Equal("not_allowed", await Refusal("uia_snapshot", new { windowId = "editor" }));
    }

    [Fact]
    public async Task FocusWindow_LeavesAHandleReusedAfterTheLookupAlone()
    {
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments), true), CancellationToken.None));
        _desktop.Foreground = _desktop.Add(2, "Draft - Editor", "editor");
        var windowId = (await Run("active_window", new { })).GetProperty("windowId").GetString();
        _desktop.Foreground = _chat;

        foreach (var arguments in new object[] { new { windowId }, new { title = "Draft - Editor" } })
        {
            _desktop.Add(2, "Draft - Editor", "editor");
            // The handle goes to another program right after the window was found.
            _desktop.Described = window =>
            {
                if (window.ProcessName == "editor") _desktop.Add(2, "Password manager", "vault", processId: 99);
            };
            Assert.Equal("failed", (await Assert.ThrowsAsync<CommandRefusedException>(
                () => Run("focus_window", arguments))).Code);
            _desktop.Described = null;
        }
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public async Task PreviousWindow_IsTheOneDanLeftForJarvis()
    {
        var (executor, jarvis, mail, editor) = InFrontOfJarvis();
        var from = await ActiveWindow(executor);

        // Mail is higher in the stacking order; the editor is where Dan was.
        var previous = await Run(executor, "previous_window", new { from });

        Assert.Equal("editor", previous.GetProperty("application").GetString());
        var windowId = previous.GetProperty("windowId").GetString();
        Assert.True((await Run(executor, "focus_window", new { windowId, from })).GetProperty("activated").GetBoolean());
        Assert.Equal(editor, _desktop.Foreground);
        // Asking again while already there raises nothing.
        await Run(executor, "focus_window", new { windowId, from });
        Assert.Equal([editor], _desktop.Activations);

        _desktop.Foreground = jarvis;
        _desktop.NotWork.Add(editor);
        // One he can no longer work in is not swapped for an older one.
        Assert.Equal("not_found", await Refused(executor, "previous_window", new { from }));
        Assert.Equal("taken", await Refused(executor, "previous_window", new { from = windowId }));
        Assert.Equal("not_allowed", await Refused(executor, "previous_window", new { }));
    }

    [Theory]
    [InlineData("closed")]
    [InlineData("untitled")]
    [InlineData("reused")]
    public async Task PreviousWindow_TakesNoOlderOneForTheOneThatIsGone(string gone)
    {
        var (executor, _, mail, editor) = InFrontOfJarvis();
        var from = await ActiveWindow(executor);
        if (gone == "closed") _desktop.Close(editor);
        // The real host describes no window without a title.
        else if (gone == "untitled") _desktop.Unseen.Add(editor);
        else _desktop.Add(5, "Other", "other", processId: 77);
        var looked = new List<IntPtr>();
        _desktop.Described = window => looked.Add(window.Identity.Handle);

        Assert.Equal("not_found", await Refused(executor, "previous_window", new { from }));

        Assert.DoesNotContain(mail, looked);
        Assert.Empty(_desktop.Activations);
    }

    [Theory]
    [InlineData("before the window is picked")]
    [InlineData("before it is raised")]
    [InlineData("while it is being raised")]
    public async Task PreviousWindow_TakesNothingBackOnceDanMovesOn(string moved)
    {
        var (executor, _, mail, editor) = InFrontOfJarvis();
        var from = await ActiveWindow(executor);
        if (moved == "before the window is picked")
        {
            _desktop.Foreground = mail;
            Assert.Equal("taken", await Refused(executor, "previous_window", new { from }));
            Assert.Empty(_desktop.Activations);
            return;
        }
        var windowId = (await Run(executor, "previous_window", new { from })).GetProperty("windowId").GetString();
        if (moved == "before it is raised") _desktop.Foreground = mail;
        // Windows gives Dan's own switch the foreground while the raise is retried.
        else _desktop.Activated = _ => _desktop.Foreground = mail;

        Assert.Equal("taken", await Refused(executor, "focus_window", new { windowId, from }));

        Assert.Equal(mail, _desktop.Foreground);
        Assert.Equal(moved == "before it is raised" ? [] : [editor], _desktop.Activations);
    }

    [Fact]
    public async Task PreviousWindow_IsUnknownBeforeDanHasBeenAnywhereElse()
    {
        var jarvis = _desktop.Add(3, "Jarvis", "jarvis", processId: 50);
        _desktop.Add(5, "Draft - Editor", "editor");
        _desktop.Foreground = jarvis;
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        executor.NoteForeground(jarvis);

        Assert.Equal("not_found",
            await Refused(executor, "previous_window", new { from = await ActiveWindow(executor) }));
    }

    // Dan was in the editor and is now in Jarvis; mail lies above the editor behind Jarvis.
    private (WindowsCommandExecutor, IntPtr Jarvis, IntPtr Mail, IntPtr Editor) InFrontOfJarvis()
    {
        var jarvis = _desktop.Add(3, "Jarvis", "jarvis", processId: 50);
        var mail = _desktop.Add(4, "Inbox", "mail");
        var editor = _desktop.Add(5, "Draft - Editor", "editor");
        _desktop.Foreground = jarvis;
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        foreach (var window in new[] { mail, editor, jarvis }) executor.NoteForeground(window);
        return (executor, jarvis, mail, editor);
    }

    private static async Task<JsonElement> Run(WindowsCommandExecutor executor, string command, object arguments) =>
        JsonSerializer.SerializeToElement(await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
            JsonSerializer.SerializeToElement(arguments), true), CancellationToken.None));

    private static async Task<string> Refused(WindowsCommandExecutor executor, string command, object arguments) =>
        (await Assert.ThrowsAsync<CommandRefusedException>(() => Run(executor, command, arguments))).Code;

    private static async Task<string> ActiveWindow(WindowsCommandExecutor executor) =>
        (await Run(executor, "active_window", new { })).GetProperty("windowId").GetString()!;

    [Fact]
    public async Task Observe_BoundToAWindow_IsRefusedWhenItLosesTheForeground()
    {
        _desktop.Foreground = _desktop.Add(2, "Draft - Editor", "editor");
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        var active = JsonSerializer.SerializeToElement(await executor.ExecuteAsync(new BridgeCommand("1", "command",
            "active_window", JsonSerializer.SerializeToElement(new { }), true), CancellationToken.None));
        var arguments = JsonSerializer.SerializeToElement(
            new { windowId = active.GetProperty("windowId").GetString() });

        Assert.Equal("seen", executor.ObserveNamed(arguments, () => "seen"));
        Assert.Equal("not_found", Assert.Throws<CommandRefusedException>(() => executor.ObserveNamed(arguments, () =>
        {
            _desktop.Foreground = _chat;
            return "seen";
        })).Code);
    }

    [Fact]
    public void OpenApp_IdentifiesTheAppByItsProcessAndNeverByATitleAlone()
    {
        var notepad = WindowsCommandExecutor.WindowsOf(new InstalledApp("Notepad", @"C:\Windows\notepad.exe"));
        var word = WindowsCommandExecutor.WindowsOf(new InstalledApp("Word", @"C:\Office\WINWORD.EXE"));
        var codex = WindowsCommandExecutor.WindowsOf(new InstalledApp("Codex", "OpenAI.Codex_x!App", true));
        var calculator = WindowsCommandExecutor.WindowsOf(Calculator);
        DesktopWindow Window(string title, string process, string appId = "") => new(default, title, process, appId);

        Assert.True(notepad(Window("Draft", "notepad")));
        Assert.True(word(Window("Budget - Word", "winword")));
        Assert.True(codex(Window("New chat", "renderer", "openai.codex_x!app")));
        // A title counts only inside the frame host that shows a packaged app's windows.
        Assert.True(calculator(Window("Calculator", "applicationframehost")));

        Assert.False(codex(Window("B - Codex", "renderer", "Other_y!App")));
        Assert.False(codex(Window("Codex", "explorer")));
        Assert.False(codex(Window("B - Codex", "windowsterminal")));
        // A package's app is its id, so a like-named process is not it.
        Assert.False(codex(Window("Codex", "mycodex", "Other_y!App")));
        Assert.False(codex(Window("Codex", "codex", "Other_y!App")));
        Assert.False(codex(Window("Codex", "codex")));
        // A shortcut that names no executable goes by the process, unless that process belongs to a package.
        var shortcut = WindowsCommandExecutor.WindowsOf(new InstalledApp("Codex", "Codex.lnk",
            ExecutablePath: @"C:\Codex\Update.exe"));
        Assert.True(shortcut(Window("Codex", "codex")));
        Assert.False(shortcut(Window("Codex", "codex", "Other_y!App")));
        Assert.False(shortcut(Window("Codex", "mycodex")));
        Assert.False(word(Window("Word", "editor")));
        Assert.False(word(Window("Passwords", "1password")));
        Assert.False(calculator(Window("Calculator", "explorer")));
        Assert.False(notepad(Window("Untitled - Notepad", "applicationframehost")));
        Assert.False(notepad(Window("Notepad", "chrome")));
    }

    private static readonly InstalledApp Music = new("Music", "Music.lnk",
        ExecutablePath: @"C:\Chrome\chrome_proxy.exe", AppUserModelId: "Chrome._crx_music");

    [Fact]
    public void OpenApp_TellsBrowserAppsAndProfilesApartByTheirIdNotTheirTitle()
    {
        Func<DesktopWindow, bool> Shortcut(string name, string executable, string? id) =>
            WindowsCommandExecutor.WindowsOf(new(name, $"{name}.lnk",
                ExecutablePath: $@"C:\Browser\{executable}", AppUserModelId: id));
        var music = WindowsCommandExecutor.WindowsOf(Music);
        // The same web app as the Start menu's app list reports it.
        var listed = WindowsCommandExecutor.WindowsOf(new("Music", "Chrome._crx_music", true));
        var chrome = Shortcut("Google Chrome", "chrome.exe", "Chrome");
        var beta = Shortcut("Google Chrome Beta", "chrome.exe", "ChromeBeta");
        DesktopWindow Window(string title, string appId) => new(default, title, "chrome", appId);

        Assert.True(music(Window("Now playing", "Chrome._crx_music")));
        Assert.True(listed(Window("Now playing", "Chrome._crx_music")));
        Assert.True(chrome(Window("Inbox - Google Chrome", "Chrome")));
        Assert.True(beta(Window("Inbox - Google Chrome", "ChromeBeta")));
        Assert.False(beta(Window("Inbox - Google Chrome", "Chrome")));

        // No id, the browser's own id and a copied browser shortcut prove nothing about a web app.
        foreach (var app in new[]
        {
            music, listed, Shortcut("Music", "chrome_proxy.exe", null), Shortcut("Music", "chrome.exe", ""),
            Shortcut("Music", "chrome.exe", "Chrome"), Shortcut("Music", "msedge_proxy.exe", "MSEdge"),
            WindowsCommandExecutor.WindowsOf(new("Music", "Chrome", true)),
        })
        {
            Assert.False(app(Window("Music", "Chrome")));
            Assert.False(app(Window("Music", "")));
            Assert.False(app(Window("Lofi - Music", "Chrome._crx_videos")));
        }
    }

    [Fact]
    public async Task OpenApp_LeavesAWebAppUnverifiedUntilItsOwnWindowShows()
    {
        var named = _desktop.Add(2, "Music", "chrome", appId: "Chrome");

        var missed = await OpenApp(Music, () => _desktop.After(100, () => _desktop.Foreground = named));

        Assert.Equal(default, missed);
        Assert.Empty(_desktop.Activations);

        var opened = await OpenApp(Music, () =>
            _desktop.After(900, () => _desktop.Add(3, "Now playing", "chrome", appId: "Chrome._crx_music")));
        Assert.True(opened.InFront);
        Assert.Equal([3], _desktop.Activations);
    }

    [Fact]
    public async Task OpenApp_WaitsForTheAppInsteadOfTakingAWindowTitledLikeIt()
    {
        var lookalike = _desktop.Add(2, "Draft - Codex", "editor");
        Task<SwitchResult> Run(Action launch) => OpenApp("Codex", @"C:\Apps\Codex.exe", launch);

        // The real app never shows: neither the lookalike's title change nor its coming forward counts.
        var missed = await Run(() => _desktop.After(100, () =>
        {
            _desktop.Rename(lookalike, "B - Codex");
            _desktop.Foreground = lookalike;
        }));
        Assert.Equal(default, missed);
        Assert.Empty(_desktop.Activations);

        // A folder window named like the app shows up before the app does.
        var opened = await Run(() =>
        {
            _desktop.After(900, () => _desktop.Add(3, "Codex", "explorer"));
            _desktop.After(1600, () => _desktop.Add(4, "Codex", "codex"));
        });
        Assert.True(opened.InFront);
        Assert.Equal([4], _desktop.Activations);
    }

    [Fact]
    public async Task OpenApp_PicksNoneOfTwoGenuineWindowsUnlessOneIsInFront()
    {
        var first = _desktop.Add(2, "Chat | Teams", "teams");
        var second = _desktop.Add(3, "Meeting | Teams", "teams");
        Task<SwitchResult> Run() => OpenApp("Teams", @"C:\Apps\Teams.exe", () => { });

        Assert.Equal(default, await Run());
        Assert.Empty(_desktop.Activations);

        _desktop.Foreground = first;
        Assert.True((await Run()).InFront);
        Assert.Empty(_desktop.Activations);

        // A dialog is not a second window.
        _desktop.Owners[second] = first;
        _desktop.Foreground = _chat;
        Assert.True((await Run()).InFront);
        Assert.Equal([first], _desktop.Activations);
    }

    [Fact]
    public async Task Open_WithTwoNewWindows_ConfirmsOnlyOneThatTakesTheFront()
    {
        Task<SwitchResult> Run(int first, bool secondComesForward) => OpenApp("Teams", @"C:\Apps\launcher.exe", () =>
        {
            _desktop.Add(first, "Chat | Teams", "teams");
            var second = _desktop.Add(first + 1, "Meeting | Teams", "teams");
            if (secondComesForward) _desktop.After(1000, () => _desktop.Foreground = second);
        });

        Assert.False((await Run(2, false)).InFront);
        _desktop.Close(2);
        _desktop.Close(3);
        var opened = await Run(4, true);

        Assert.True(opened.InFront);
        Assert.Equal((IntPtr)5, _switcher.FindById(opened.WindowId!)?.Handle);
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public async Task OpenApp_ColdStartRestoringTwoSameTitledWindows_RaisesAndNamesTheTopOne()
    {
        const string id = "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App";
        var opened = await OpenApp(new InstalledApp("Notepad", id, IsPackaged: true), () =>
        {
            _desktop.Add(2, "Untitled - Notepad", "notepad", processId: 70, appId: id);
            _desktop.Add(3, "Untitled - Notepad", "notepad", processId: 70, appId: id);
        });

        Assert.True(opened.InFront);
        Assert.Equal([2], _desktop.Activations);
        // The title alone cannot say which, so the receipt's id is the only way back to it.
        Assert.Null(_switcher.FindByTitle("Untitled - Notepad"));
        Assert.Equal((IntPtr)2, _switcher.FindById(opened.WindowId!)?.Handle);
    }

    [Fact]
    public async Task OpenApp_ColdStartRefusedTheFront_StillNamesTheWindowToSwitchTo()
    {
        _desktop.Activated = _ => { };
        var opened = await OpenApp("Editor", @"C:\Apps\Editor.exe", () =>
        {
            _desktop.Add(2, "Untitled", "editor", processId: 70);
            _desktop.Add(3, "Untitled", "editor", processId: 70);
        });

        Assert.False(opened.InFront);
        Assert.Equal((IntPtr)2, _switcher.FindById(opened.WindowId!)?.Handle);
    }

    [Fact]
    public async Task OpenApp_AlreadyOpen_StillPicksNoneOfSeveralNewWindows()
    {
        _desktop.Add(2, "Untitled", "editor", processId: 70);
        var opened = await OpenApp("Editor", @"C:\Apps\Editor.exe", () =>
        {
            _desktop.Add(3, "Untitled", "editor", processId: 70);
            _desktop.Add(4, "Untitled", "editor", processId: 70);
        });

        Assert.Equal(default, opened);
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public async Task CloseApp_ClosesOnlyWindowsOfThatAppNeverOneThatOnlyHasItsName()
    {
        _desktop.Add(2, "Passwords - 1Password", "1password");
        _desktop.Add(3, "Codex", "windowsterminal");
        var word = _desktop.Add(4, "Budget - Word", "winword");
        _desktop.Add(5, "Word", "editor");
        var calculator = _desktop.Add(6, "Calculator", "applicationframehost");

        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Word"));
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Calculator"));
        Assert.Equal([word, calculator], _desktop.CloseRequests);

        var insiders = _desktop.Add(7, "a.cs - jarvis - Visual Studio Code - Insiders", "code - insiders");
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("VS Code Insiders"));
        Assert.Equal(insiders, _desktop.CloseRequests[^1]);
        _desktop.CloseRequests.RemoveAt(2);

        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(() => Close("Codex"))).Code);
        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(() => Close("Pass"))).Code);
        Assert.Equal(2, _desktop.CloseRequests.Count);

        // With the apps themselves gone, windows that merely carry their names stay open.
        _desktop.Close(word);
        _desktop.Close(calculator);
        _desktop.Add(8, "Calculator", "explorer");
        _desktop.CloseRequests.Clear();
        foreach (var app in new[] { "Word", "Calculator" })
            Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(() => Close(app))).Code);
        Assert.Empty(_desktop.CloseRequests);
    }

    [Fact]
    public async Task CloseApp_ChecksEachWindowAndTheCancellationBeforeAskingAndReportsOnlyDelivered()
    {
        var first = _desktop.Add(2, "a - Notepad", "notepad");
        _desktop.Add(3, "b - Notepad", "notepad");

        _desktop.CloseRequested = _ => false;
        Assert.Equal("failed", (await Assert.ThrowsAsync<CommandRefusedException>(() => Close("Notepad"))).Code);

        // The second handle goes to another program while the first window is asked to close.
        _desktop.CloseRequests.Clear();
        _desktop.CloseRequested = _ =>
        {
            _desktop.Add(3, "Password manager", "vault", processId: 99);
            return true;
        };
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Notepad"));
        Assert.Equal([first], _desktop.CloseRequests);

        _desktop.Add(3, "b - Notepad", "notepad");
        _desktop.CloseRequests.Clear();
        using var stop = new CancellationTokenSource();
        _desktop.CloseRequested = _ =>
        {
            stop.Cancel();
            return true;
        };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Close("Notepad", stop.Token));
        Assert.Equal([first], _desktop.CloseRequests);

        // Stopped while the first window is being looked up again, right before it would be asked to close.
        using var late = new CancellationTokenSource();
        var looks = 0;
        _desktop.CloseRequests.Clear();
        _desktop.Described = window =>
        {
            if (window.Identity.Handle == first && ++looks == 2) late.Cancel();
        };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Close("Notepad", late.Token));
        Assert.Empty(_desktop.CloseRequests);
    }

    [Fact]
    public async Task CloseApp_NeverTakesAnOrdinaryBrowserWindowForAWebApp()
    {
        InstalledApp[] installed =
        [
            Music,
            new("Notes", "Notes.lnk", ExecutablePath: @"C:\Chrome\chrome.exe"),
        ];
        // A window the user named, another web app's page and an ordinary window.
        _desktop.Add(2, "Music", "chrome", appId: "Chrome");
        _desktop.Add(3, "Lofi - Music", "chrome", appId: "Chrome._crx_videos");
        _desktop.Add(4, "Inbox - Google Chrome", "chrome", appId: "Chrome");

        foreach (var app in new[] { "Music", "Notes" })
            Assert.Equal("not_found",
                (await Assert.ThrowsAsync<CommandRefusedException>(() => Close(app, installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        var music = _desktop.Add(5, "Now playing", "chrome", appId: "Chrome._crx_music");
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Music", installed: installed));
        Assert.Equal([music], _desktop.CloseRequests);
    }

    [Fact]
    public async Task CloseApp_NeverTakesAnotherPackagesLikeNamedProcessForTheApp()
    {
        InstalledApp[] installed =
        [
            new("Codex", CodexId, true),
            new("Codex (Beta)", "OpenAI.CodexBeta_2p2nqsd0c76g0!App", true),
        ];
        _desktop.Add(2, "Codex", "mycodex", appId: "Other_y!App");
        _desktop.Add(3, "Codex", "codex", appId: "Other_y!App");
        _desktop.Add(4, "Codex", "codex", appId: "OpenAI.CodexBeta_2p2nqsd0c76g0!App");

        Assert.Equal("not_found",
            (await Assert.ThrowsAsync<CommandRefusedException>(() => Close("Codex", installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        var codex = _desktop.Add(5, "New chat", "chatgpt", appId: CodexId);
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Codex", installed: installed));
        Assert.Equal([codex], _desktop.CloseRequests);
    }

    private static readonly InstalledApp PlainEditor = new("Notepad", @"C:\Windows\notepad.exe");
    private static readonly InstalledApp PlusEditor = new("Notepad++", "Notepad++.lnk",
        ExecutablePath: @"C:\Notepad++\notepad++.exe");

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Notepad_AndNotepadPlusPlus_AreNeverTakenForEachOther(bool plusFirst)
    {
        InstalledApp[] installed = plusFirst ? [PlusEditor, PlainEditor] : [PlainEditor, PlusEditor];
        InstalledApp Match(string name) => Assert.Single(InstalledAppMatcher.FindBestMatches(name, installed));
        Assert.Equal(PlainEditor, Match("notepad"));
        Assert.Equal(PlusEditor, Match("Notepad++"));
        Assert.Equal(PlusEditor, Match("notepad plus plus"));
        Assert.Empty(InstalledAppMatcher.FindBestMatches("Notepad plus", installed));

        // Opening switches to the named editor, and follow-on input is bound to that window alone.
        var plain = _desktop.Add(2, "a - Notepad", "notepad");
        var plus = _desktop.Add(3, "b - Notepad++", "notepad++");
        _desktop.Foreground = plus;
        var opened = await OpenApp(Match("Notepad"), () => { });
        Assert.Equal([plain], _desktop.Activations);
        Assert.True(_switcher.IsInFront(opened.WindowId!));
        _desktop.Foreground = plus;
        Assert.False(_switcher.IsInFront(opened.WindowId!));

        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Notepad", installed: installed));
        Assert.Equal([plain], _desktop.CloseRequests);
        _desktop.CloseRequests.Clear();
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("notepad plus plus", installed: installed));
        Assert.Equal([plus], _desktop.CloseRequests);

        // With only the other editor running, it is neither switched to nor closed.
        _desktop.Close(plain);
        _desktop.Activations.Clear();
        _desktop.CloseRequests.Clear();
        Assert.Equal(default, await OpenApp(Match("Notepad"), () => { }));
        Assert.Equal("not_found",
            (await Assert.ThrowsAsync<CommandRefusedException>(() => Close("Notepad", installed: installed))).Code);
        Assert.Empty(_desktop.Activations);
        Assert.Empty(_desktop.CloseRequests);
    }

    [Theory]
    [InlineData("Notepad", true)]
    [InlineData("Notepad++", false)]
    public async Task TheOtherNotepad_IsNeitherOpenedNorClosedInPlaceOfAMissingOne(string wanted, bool onlyPlus)
    {
        var other = onlyPlus ? PlusEditor : PlainEditor;
        Assert.Empty(InstalledAppMatcher.FindBestMatches(wanted, [other]));

        _desktop.Add(2, "a", onlyPlus ? "notepad++" : "notepad");
        // Installed, or running without being installed.
        foreach (var installed in new InstalledApp[][] { [other], [] })
            Assert.Equal("not_found",
                (await Assert.ThrowsAsync<CommandRefusedException>(() => Close(wanted, installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);
    }

    [Fact]
    public void FuzzyMatching_NeverBridgesAPlusOrSharpName()
    {
        static IReadOnlyList<InstalledApp> Find(string wanted, params string[] names) =>
            InstalledAppMatcher.FindBestMatches(wanted, names.Select(name => new InstalledApp(name, name)));

        Assert.Empty(Find("Visual C", "Visual C#", "Visual C++"));
        Assert.Equal("Visual C#", Assert.Single(Find("visual c sharp", "Visual C#", "Visual C++")).Name);
        // Close enough by edit distance to match if the symbols did not count, or if they counted as letters.
        Assert.Empty(Find("Sourcetree Database Studio Profesional", "Sourcetree Database Studio Professional+"));
        Assert.Empty(Find("C#", "F#"));
        Assert.Empty(Find("C++", "D++"));
        Assert.Empty(Find("C#", "C+"));
        // A misspelt name with the same symbols still finds it.
        Assert.Single(Find("notpad plus plus", "Notepad++"));
        // A part of a name that does not stop just before the symbol still finds it.
        Assert.Single(Find("keys", "Sharp Keys"));
    }

    [Fact]
    public async Task ChromeProfile_IsNeverStoodInForByAnotherChromeWindowOrAWebApp()
    {
        static InstalledApp Chrome(string name, string id) =>
            new(name, $"{name}.lnk", ExecutablePath: @"C:\Chrome\chrome.exe", AppUserModelId: id);
        var work = Chrome("Google Chrome (Work)", "Chrome.UserData.Profile1");
        InstalledApp[] installed = [Chrome("Google Chrome", "Chrome"), work, Music];
        Assert.Equal(work, Assert.Single(InstalledAppMatcher.FindBestMatches("Google Chrome (Work)", installed)));
        Assert.Empty(InstalledAppMatcher.FindBestMatches("Google Chrome (Work)", [installed[0]]));

        _desktop.Add(2, "Now playing", "chrome", appId: "Chrome._crx_music");
        Assert.Equal(default, await OpenApp(work, () => { }));
        var personal = _desktop.Add(3, "Inbox - Google Chrome", "chrome", appId: "Chrome");
        _desktop.Add(4, "New tab - Google Chrome", "chrome", appId: "ChromeBeta");
        Assert.Equal(default, await OpenApp(work, () => { }));
        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close(work.Name, installed: installed))).Code);
        Assert.Empty(_desktop.Activations);
        Assert.Empty(_desktop.CloseRequests);

        var profile = _desktop.Add(5, "Board - Google Chrome", "chrome", appId: "Chrome.UserData.Profile1");
        Assert.Equal("""{"closing":true,"windows":1}""", await Close(work.Name, installed: installed));
        Assert.Equal([profile], _desktop.CloseRequests);

        // The browser by name takes its profiles, but not its web apps or another channel.
        foreach (var name in new[] { "Google Chrome", "Chrome" })
        {
            _desktop.CloseRequests.Clear();
            Assert.Equal("""{"closing":true,"windows":2}""", await Close(name, installed: installed));
            Assert.Equal([personal, profile], _desktop.CloseRequests);
        }
    }

    [Fact]
    public async Task CloseApp_TakesANameWithoutItsQualifierOnlyWhileOneInstalledAppFitsIt()
    {
        InstalledApp beta = new("Studio (Beta)", "Contoso.StudioBeta_x!App", true);
        InstalledApp preview = new("Studio (Preview)", "Contoso.StudioPreview_x!App", true);
        var betaWindow = _desktop.Add(2, "Studio", "studio", appId: beta.Target);
        _desktop.Add(3, "Studio", "studio", appId: preview.Target);

        Assert.Equal("not_allowed", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close("Studio", installed: [beta, preview]))).Code);
        Assert.Empty(_desktop.CloseRequests);

        // Listed twice, it is still one app.
        foreach (var (name, installed) in new (string, InstalledApp[])[]
            { ("Studio", [beta, beta]), ("Studio (Beta)", [beta, preview]) })
        {
            _desktop.CloseRequests.Clear();
            Assert.Equal("""{"closing":true,"windows":1}""", await Close(name, installed: installed));
            Assert.Equal([betaWindow], _desktop.CloseRequests);
        }
    }

    [Fact]
    public async Task CloseApp_LeavesAWindowThatCarriesAnotherInstalledAppsId()
    {
        InstalledApp stable = new("Studio", "Studio.lnk", ExecutablePath: @"C:\Studio\Studio.exe");
        InstalledApp beta = new("Studio (Beta)", "Contoso.StudioBeta_x!App", true);
        var own = _desktop.Add(2, "Studio", "studio");
        _desktop.Add(3, "Studio", "studio", appId: beta.Target);

        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Studio", installed: [stable, beta]));
        Assert.Equal([own], _desktop.CloseRequests);
    }

    private const string CodexId = "OpenAI.Codex_2p2nqsd0c76g0!App";

    [Fact]
    public async Task Codex_NeverMeansAnotherAppThatOnlyLooksLikeIt()
    {
        static IReadOnlyList<InstalledApp> Find(string wanted, string name) =>
            InstalledAppMatcher.FindBestMatches(wanted, [new InstalledApp(name, CodexId, true)]);

        // Only OpenAI's Codex packages are the desktop app: a shortcut, a listed program or another publisher's
        // package of that name is not, however it is asked for.
        foreach (var wanted in new[] { "Codex", "OpenAI Codex", "Codex application" })
            foreach (var other in new InstalledApp[]
            {
                new("Codex", "OtherPublisher.App_xyz!App", true), new("Codex", "Codex.lnk"),
                new("OpenAI Codex", @"C:\Tools\codex.exe", true),
            })
                Assert.Empty(InstalledAppMatcher.FindBestMatches(wanted, [other]));

        foreach (var (wanted, other) in new[]
        {
            ("Codex", "MyCodex"), ("Codex", "xCodex"), ("MyCodex", "Codex"), ("Codex", "Code"), ("Code", "Codex"),
            ("Codex", "Codec"), ("Codex", "CodexBar"), ("Word", "WordPad"),
            ("Codex", "Codex CLI"), ("Codex", "Uninstall Codex"), ("OpenAI Codex", "OpenAI"),
            ("Codex Beta", "Codex"), ("Codex (Preview)", "Codex (Beta)"),
        })
            Assert.Empty(Find(wanted, other));
        foreach (var wanted in new[] { "Codex", "codex app", "the Codex desktop app", "OpenAI Codex" })
            foreach (var name in new[] { "Codex", "OpenAI Codex", "Codex (Beta)", "Codex (Preview)" })
                Assert.Single(Find(wanted, name));
        Assert.Single(Find("Codex Beta", "OpenAI Codex (Beta)"));
        Assert.Single(Find("Codex app (Preview)", "Codex (Preview)"));
        Assert.Single(Find("Codex CLI", "Codex CLI"));
        Assert.Single(Find("code", "VS Code"));
        Assert.Single(Find("studio code", "Visual Studio Code"));
        // A longer name that is only misspelt is still found.
        Assert.Single(Find("Spotfy", "Spotify"));

        _desktop.Add(2, "Codex", "mycodex");
        foreach (var installed in new InstalledApp[][] { [new("MyCodex", @"C:\MyCodex\MyCodex.exe")], [] })
            Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
                () => Close("Codex", installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);
    }

    [Fact]
    public async Task OpenApp_ForCodex_OpensNothingWhenOnlyLookAlikesAreInstalled()
    {
        // The targets do not exist, so a wrong match could not start anything.
        InstalledApp[] installed =
        [
            .. new[] { "Code", "Visual Studio Code", "Codec", "MyCodex", "CodexBar", "Codex CLI", "Codex", "OpenAI" }
                .Select(name => new InstalledApp(name, $@"C:\jarvis-test-missing\{name}.lnk")),
        ];
        _desktop.Add(2, "codex - Visual Studio Code", "code");
        _desktop.Add(3, "Codex", "codex");
        var executor = new WindowsCommandExecutor(null, null, _desktop, () => installed);

        // Refused, so there is no window id for follow-on input to use.
        foreach (var app in new[] { "Codex", "OpenAI Codex", "Codex app" })
            Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(() => executor.ExecuteAsync(
                new BridgeCommand("1", "command", "open_app", JsonSerializer.SerializeToElement(new { app }), true),
                CancellationToken.None))).Code);
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public void Codex_IsPreferredOverItsChannelsAndItsLookAlikes()
    {
        InstalledApp stable = new("Codex", CodexId, true);
        InstalledApp[] installed =
        [
            new("Visual Studio Code", "Code.lnk"), new("Codex CLI", "Cli.lnk"),
            new("Codex (Beta)", "OpenAI.CodexBeta_2p2nqsd0c76g0!App", true), stable,
        ];
        foreach (var wanted in new[] { "Codex", "Codex app", "OpenAI Codex" })
            Assert.Equal(stable, Assert.Single(InstalledAppMatcher.FindBestMatches(wanted, installed)));
    }

    [Fact]
    public async Task OpenApp_ForCodex_TakesOnlyItsPackagesWindow()
    {
        // Another app's window in Windows' frame host, titled like Codex.
        _desktop.Add(2, "Codex", "applicationframehost");

        var opened = await OpenApp(new InstalledApp("Codex", CodexId, true),
            () => _desktop.After(900, () => _desktop.Add(3, "ChatGPT", "chatgpt", appId: CodexId)));

        Assert.True(opened.InFront);
        Assert.Equal([3], _desktop.Activations);
    }

    [Fact]
    public void DanishNotepadName_FindsNotepadAndNothingElse()
    {
        InstalledApp notepad = new("Notepad", "Microsoft.WindowsNotepad_x!App", true);
        InstalledApp[] installed = [new("Notepad++", "Notepad++.lnk"), notepad];

        Assert.Equal(notepad, Assert.Single(InstalledAppMatcher.FindBestMatches("Notesblok", installed)));
        Assert.Empty(InstalledAppMatcher.FindBestMatches("Notesblok", [new("Notes", "Notes.lnk")]));
    }

    [Fact]
    public async Task ShortNames_CalcAndSnipStillMeanTheWindowsApps()
    {
        InstalledApp snipping = new("Snipping Tool", "Microsoft.ScreenSketch_x!App", true);
        InstalledApp[] others = [new("Calcite", "Calcite.lnk"), new("Snipaste", "Snipaste.lnk")];
        InstalledApp[] installed = [.. others, Calculator, snipping];
        InstalledApp Match(string name) => Assert.Single(InstalledAppMatcher.FindBestMatches(name, installed));

        Assert.Equal(Calculator, Match("calc"));
        Assert.Equal(snipping, Match("Snip"));
        Assert.Equal("Snipaste", Match("Snipaste").Name);
        foreach (var name in new[] { "calc", "snip" })
            Assert.Empty(InstalledAppMatcher.FindBestMatches(name, others));

        var window = _desktop.Add(2, "Calculator", "applicationframehost");
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("calc"));
        Assert.Equal([window], _desktop.CloseRequests);
    }

    [Fact]
    public async Task AppsThatShareAnExecutableName_AreToldApartByItsPath()
    {
        InstalledApp beta = new("Studio (Beta)", "Beta.lnk", ExecutablePath: @"C:\Apps\Beta\Studio.exe");
        InstalledApp preview = new("Studio (Preview)", "Preview.lnk", ExecutablePath: @"C:\Apps\Preview\Studio.exe");
        InstalledApp[] installed = [beta, preview];
        var other = _desktop.Add(2, "Studio", "studio", path: preview.ExecutablePath!);
        // A path that cannot be read proves nothing while two apps share the name.
        _desktop.Add(3, "Studio", "studio");

        Assert.Equal(default, await OpenApp(beta, () => { }, installed));
        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close(beta.Name, installed: installed))).Code);
        Assert.Empty(_desktop.Activations);
        Assert.Empty(_desktop.CloseRequests);

        var wanted = _desktop.Add(4, "Studio", "studio", path: @"c:\apps\beta\studio.exe");
        var opened = await OpenApp(beta, () => { }, installed);
        Assert.Equal([wanted], _desktop.Activations);
        Assert.Equal(wanted, _switcher.FindById(opened.WindowId!)?.Handle);
        Assert.Equal("""{"closing":true,"windows":1}""", await Close(beta.Name, installed: installed));
        Assert.Equal([wanted], _desktop.CloseRequests);
        _desktop.CloseRequests.Clear();
        Assert.Equal("""{"closing":true,"windows":1}""", await Close(preview.Name, installed: installed));
        Assert.Equal([other], _desktop.CloseRequests);
    }

    [Fact]
    public async Task AnAppWithoutANamesake_IsStillFoundWhereverItRunsFrom()
    {
        InstalledApp app = new("Studio", "Studio.lnk", ExecutablePath: @"C:\Apps\Studio\Studio.exe");
        var window = _desktop.Add(2, "Studio", "studio", path: @"C:\Apps\Studio\app-1.2\Studio.exe");

        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Studio", installed: [app]));
        Assert.Equal([window], _desktop.CloseRequests);
    }

    [Fact]
    public async Task AWindowWhoseProcessStartCannotBeRead_IsNeverNamedOrSentInput()
    {
        var editor = _desktop.Add(2, "Untitled - Notepad", "notepad", started: 0);
        var identity = _desktop.Describe(editor)!.Identity;

        var opened = await Open(() => { });
        Assert.Equal(default, opened);
        Assert.Null(Remember(editor));
        Assert.Null(await _switcher.FocusAsync(identity, CancellationToken.None));
        // Not even raised: the handle and id may already name a newer process.
        Assert.Empty(_desktop.Activations);

        // The handle and process id can be reused without anything to tell the two apart.
        _desktop.Foreground = editor;
        var effects = 0;
        Assert.Equal("stale", Assert.Throws<UiAutomationRefusedException>(() => InputGuard.Run(
            identity, () => editor, _ => identity, () => effects++, CancellationToken.None)).Code);
        var keyboard = new WindowsKeyboardProvider(
            () => editor, _ => identity, () => false, inputs => { effects++; return (uint)inputs.Length; });
        Assert.Equal("stale", Assert.Throws<UiAutomationRefusedException>(
            () => keyboard.TypeFocused("hi", identity, CancellationToken.None)).Code);
        var frame = new WindowCaptureFrame("notepad", "2", 100, 200, 800, 600, 400, 300, [], identity);
        Assert.Equal("stale", Assert.Throws<WindowCaptureRefusedException>(() => WindowCaptureExecutor.ScreenPoint(
            frame, 1, 1, () => false, () => editor, _ => identity, _ => (100, 200, 800, 600))).Code);
        Assert.Equal(0, effects);
    }

    [Fact]
    public async Task OpenUrl_NamesTheCreatedTabAndTheChromeWindowItUsed()
    {
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        var browser = _desktop.Add(4, "Budget - Google Chrome", "chrome", appId: "Chrome");
        async Task<JsonElement> OpenUrl(object opened, bool tabIdentity = true) => JsonSerializer.SerializeToElement(
            await executor.OpenInBrowserAsync(() => Task.FromResult(opened), CancellationToken.None, tabIdentity),
            new JsonSerializerOptions(JsonSerializerDefaults.Web));

        var named = await OpenUrl(new OpenedTab("tab_9"));
        Assert.Equal("tab_9", named.GetProperty("tab").GetString());
        var windowId = named.GetProperty("windowId").GetString();
        Assert.True(executor.Switcher.IsInFront(windowId!));
        // The tab id stays good proof even when Chrome would not come forward.
        _desktop.Foreground = _chat;
        _desktop.Activated = _ => { };
        Assert.Equal(windowId, (await OpenUrl(new OpenedTab("tab_9"))).GetProperty("windowId").GetString());

        Assert.Equal("""{"opened":true}""", (await OpenUrl(new OpenedTab("tab_9"), tabIdentity: false)).GetRawText());
        // Without the extension no tab is known, whether or not the window came forward.
        var direct = new OpenedWithoutExtension(true, "Opened directly.");
        var behind = await OpenUrl(direct);
        Assert.Equal("unknown", behind.GetProperty("tab").GetString());
        Assert.Equal(windowId, behind.GetProperty("windowId").GetString());
        _desktop.Activated = null;
        var unnamed = await OpenUrl(direct);
        Assert.Equal("Opened directly.", unnamed.GetProperty("note").GetString());
        Assert.Equal("unknown", unnamed.GetProperty("tab").GetString());
        Assert.Equal(windowId, unnamed.GetProperty("windowId").GetString());
        Assert.Equal(browser, _desktop.Foreground);
        // An extension Chrome has not reloaded yet opens the page but names no tab.
        var legacy = await OpenUrl(new OpenedTab(null));
        Assert.Equal("unknown", legacy.GetProperty("tab").GetString());
        Assert.Equal(windowId, legacy.GetProperty("windowId").GetString());
    }

    [Theory]
    [InlineData("tab_9", "tab_9")]
    [InlineData(null, "unknown")]
    public async Task OpenUrl_StillReportsThePageWhenChromeShowsNoWindowYet(string? created, string tab)
    {
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        using var cancel = new CancellationTokenSource();

        var named = JsonSerializer.SerializeToElement(await executor.OpenInBrowserAsync(
            () =>
            {
                // Ends the wait for a window early, as running out of time would.
                cancel.Cancel();
                return Task.FromResult<object>(new OpenedTab(created));
            },
            cancel.Token,
            tabIdentity: true));

        Assert.Equal($$"""{"opened":true,"tab":"{{tab}}"}""", named.GetRawText());
    }

    [Theory]
    [InlineData("tab_3", "tab_3")]
    [InlineData(null, "unknown")]
    [InlineData("timeout", "unknown")]
    [InlineData("switched", "unknown")]
    public async Task AWindowSwitch_NamesTheChromeTabOnlyWhileItsWindowStaysInFront(string? shown, string tab)
    {
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        var browser = _desktop.Add(4, "Budget - Google Chrome", "chrome", appId: "Chrome");
        _desktop.Foreground = browser;
        var windowId = executor.Switcher.Remember(_desktop.Describe(browser)!.Identity)!;

        var named = JsonSerializer.SerializeToElement(await executor.NameShownTabAsync(
            new { focused = true, windowId },
            async token =>
            {
                if (shown == "timeout") await Task.Delay(Timeout.Infinite, token);
                if (shown == "switched") _desktop.Foreground = _chat;
                return shown;
            },
            CancellationToken.None));

        Assert.Equal(tab, named.GetProperty("tab").GetString());
        Assert.Equal(windowId, named.GetProperty("windowId").GetString());
    }

    [Fact]
    public async Task AWindowSwitch_AsksChromeNothingForAnotherAppOrAWindowNotInFront()
    {
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        _desktop.Foreground = editor;
        var windowId = executor.Switcher.Remember(_desktop.Describe(editor)!.Identity)!;
        Task<string?> Never(CancellationToken _) => throw new InvalidOperationException("Chrome was asked.");

        var named = JsonSerializer.SerializeToElement(
            await executor.NameShownTabAsync(new { focused = true, windowId }, Never, CancellationToken.None));
        Assert.Equal("none", named.GetProperty("tab").GetString());

        object waiting = new { opened = true, app = "Editor", windowId, foreground = false };
        Assert.Same(waiting, await executor.NameShownTabAsync(waiting, Never, CancellationToken.None));

        // Chrome left in the background: its tab cannot be proven, and is not looked up.
        var browser = _desktop.Add(4, "Budget - Google Chrome", "chrome", appId: "Chrome");
        var chrome = executor.Switcher.Remember(_desktop.Describe(browser)!.Identity)!;
        var behind = JsonSerializer.SerializeToElement(await executor.NameShownTabAsync(
            new { opened = true, app = "Google Chrome", windowId = chrome, foreground = false },
            Never, CancellationToken.None));
        Assert.Equal("unknown", behind.GetProperty("tab").GetString());
        Assert.False(behind.GetProperty("foreground").GetBoolean());
    }

    [Fact]
    public async Task OpenUrl_NeverRaisesAWebAppOrAnotherChromeChannel()
    {
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        Task<object> OpenUrl() => executor.OpenInBrowserAsync(
            () => Task.FromResult<object>(new { opened = true }), CancellationToken.None);
        _desktop.Add(2, "Now playing", "chrome", appId: "Chrome._crx_music");
        _desktop.Add(3, "New tab - Google Chrome Beta", "chrome", appId: "ChromeBeta");

        await OpenUrl();
        Assert.Empty(_desktop.Activations);

        var browser = _desktop.Add(4, "Example - Google Chrome", "chrome", appId: "Chrome");
        await OpenUrl();
        Assert.Equal([browser], _desktop.Activations);
    }

    [Theory]
    [InlineData("Google Chrome Work", "Google Chrome")]
    [InlineData("Chrome Work profile", "Google Chrome")]
    [InlineData("Slack Beta", "Slack")]
    [InlineData("Visual Studio Code Insiders", "Visual Studio Code")]
    [InlineData("Google Chrome Home", "Google Chrome (Work)")]
    public void Matcher_NeverDropsAWordThatNamesAProfileOrChannel(string wanted, string installed) =>
        Assert.Empty(InstalledAppMatcher.FindBestMatches(wanted, [new InstalledApp(installed, installed)]));

    [Theory]
    [InlineData("Slack app", "Slack")]
    [InlineData("the Slack desktop application", "Slack")]
    [InlineData("Microsoft Word", "Word")]
    [InlineData("Google Chrome", "Chrome")]
    [InlineData("Google Chrome Work", "Google Chrome (Work)")]
    [InlineData("Brave browser", "Brave")]
    public void Matcher_StillTakesAPlainNameWithFillerWords(string wanted, string installed) =>
        Assert.Single(InstalledAppMatcher.FindBestMatches(wanted, [new InstalledApp(installed, installed)]));

    private static readonly InstalledApp Edge = new("Microsoft Edge", "Microsoft Edge.lnk",
        ExecutablePath: @"C:\Edge\Application\msedge.exe", AppUserModelId: "MSEdge");

    [Theory]
    [InlineData("Edge")]
    [InlineData("Microsoft Edge")]
    [InlineData("msedge")]
    public void Matcher_OpensEdgeItselfOnlyWhenAskedForByName(string wanted)
    {
        var listed = new InstalledApp("Microsoft Edge", "MSEdge", IsPackaged: true);
        InstalledApp[] installed = [new("Solid Edge", "SolidEdge.lnk"), Edge, listed];

        Assert.Equal(Edge, Assert.Single(InstalledAppMatcher.FindOpenMatches(wanted, installed)));
        Assert.Equal(listed, Assert.Single(InstalledAppMatcher.FindOpenMatches(wanted, [listed])));
        // Closing and everything else that matches names still never get it.
        Assert.Empty(InstalledAppMatcher.FindBestMatches(wanted, [Edge, listed]));
    }

    [Fact]
    public void Matcher_KeepsOtherEdgeEntriesExcluded()
    {
        InstalledApp[] others =
        [
            new("Microsoft Edge", "Edge.lnk", ExecutablePath: @"C:\Edge\msedge_proxy.exe"),
            new("Microsoft Edge", "Edge.lnk", ExecutablePath: @"C:\Edge\msedge.exe",
                AppUserModelId: "MSEdge._crx_site"),
            new("Microsoft Edge", "MSEdge._crx_site", IsPackaged: true),
            new("Edge", "Edge.lnk", ExecutablePath: @"C:\Edge\msedge_proxy.exe"),
        ];

        Assert.Empty(InstalledAppMatcher.FindOpenMatches("Microsoft Edge", others));
        foreach (var wanted in new[] { "Microsoft", "Edge Beta", "Microsoft Edge (Work)", "Edg" })
            Assert.Empty(InstalledAppMatcher.FindOpenMatches(wanted, [Edge]));
    }

    [Fact]
    public void OpenApp_TakesAnEdgeWindowButNotAnEdgeWebAppAsProof()
    {
        var edge = WindowsCommandExecutor.WindowsOf(Edge, [Edge]);
        DesktopWindow Window(string appId) => new(default, "New tab", "msedge", appId);

        Assert.True(edge(Window("MSEdge")));
        Assert.True(edge(Window("MSEdge.UserData.Profile1")));
        Assert.False(edge(Window("MSEdge._crx_site")));
    }

    [Fact]
    public async Task OpenInEditor_TheNamedWindowStopsCountingOnceItShowsAnotherDocument()
    {
        const string path = @"C:\Repo\jarvis\README.md";
        const string title = path + " - jarvis - Visual Studio Code";
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        var editor = _desktop.Add(2, title, "code");
        _desktop.Foreground = editor;

        var (result, _) = await OpenInEditor(path, () => { }, switcher: executor.Switcher);
        var windowId = JsonDocument.Parse(result).RootElement.GetProperty("windowId").GetString()!;
        var arguments = JsonSerializer.SerializeToElement(new { windowId });
        var window = executor.Switcher.Remember(_desktop.Describe(editor)!.Identity)!;
        // Focusing by the document's id does not trade it for an id of the whole window.
        var focused = JsonSerializer.SerializeToElement(await executor.ExecuteAsync(
            new BridgeCommand("1", "command", "focus_window", arguments, true), CancellationToken.None));
        Assert.Equal(windowId, focused.GetProperty("windowId").GetString());

        _desktop.Rename(editor, "● " + title);
        Assert.Equal("seen", executor.ObserveNamed(arguments, () => "seen"));

        // Another tab in the same window.
        _desktop.Rename(editor, @"C:\Repo\jarvis\secrets.md - jarvis - Visual Studio Code");
        Assert.Equal("stale", (await Assert.ThrowsAsync<CommandRefusedException>(() => executor.ExecuteAsync(
            new BridgeCommand("1", "command", "uia_act", JsonSerializer.SerializeToElement(
                new { snapshotId = Guid.NewGuid(), elementIndex = 0, action = "click", confirmed = false })),
            CancellationToken.None))).Code);
        Assert.Equal("not_found", Assert.Throws<CommandRefusedException>(
            () => executor.ObserveNamed(arguments, () => "seen")).Code);
        Assert.Null(executor.Switcher.FindById(windowId));
        Assert.Equal(editor, executor.Switcher.FindById(window)?.Handle);
        // The window itself can still be found by the title it had.
        Assert.Equal(editor, executor.Switcher.FindByTitle(title)?.Handle);

        _desktop.Rename(editor, title);
        Assert.Equal(editor, executor.Switcher.FindById(windowId)?.Handle);
    }

    [Fact]
    public void FollowOnInput_AcceptsNotepadPlusPlusByItsExactProcessName()
    {
        Assert.True(UiAutomationPolicy.IsAllowedApplication("notepad++"));
        Assert.False(UiAutomationPolicy.IsAllowedApplication("notepad++ (1)"));
        Assert.False(UiAutomationPolicy.IsAllowedApplication("g++"));
    }

    private static readonly InstalledApp Calculator = new("Calculator", "Microsoft.WindowsCalculator_x!App", true);

    private async Task<string> Close(
        string app, CancellationToken cancellationToken = default, InstalledApp[]? installed = null) =>
        JsonSerializer.Serialize(await new WindowsCommandExecutor(null, null, _desktop,
            () => installed ?? [new("Word", @"C:\Office\WINWORD.EXE"), Calculator]).ExecuteAsync(
            new BridgeCommand("1", "command", "close_app", JsonSerializer.SerializeToElement(new { app })),
            cancellationToken));

    private const string Unverified = """{"launched":true,"verified":false}""";

    [Theory]
    [InlineData(@"C:\Repo\jarvis\README.md", "README.md - jarvis - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis", "a.cs - jarvis - Visual Studio Code")]
    public async Task OpenInEditor_DefaultTitlesAcknowledgeTheLaunchQuicklyWithoutClaimingSuccess(
        string path, string title)
    {
        // A namesake in another folder has the same title.
        var editor = _desktop.Add(2, title, "code");

        var (result, took) = await OpenInEditor(path, () => _desktop.After(300, () => _desktop.Foreground = editor));

        Assert.Equal(Unverified, result);
        Assert.InRange(took, 0, 1000);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task OpenInEditor_RaisesAnOldNamesakeOnlyWhenVsCodeHasNoOtherWindow(bool otherWindow)
    {
        var namesake = _desktop.Add(2, "● README.md - other - Visual Studio Code", "code");
        if (otherWindow) _desktop.Add(3, "a.cs - jarvis - Visual Studio Code", "code");

        var (result, took) = await OpenInEditor(@"C:\Repo\jarvis\README.md", () => { });

        Assert.Equal(Unverified, result);
        Assert.Equal(otherWindow ? [] : [namesake], _desktop.Activations);
        Assert.InRange(took, 0, 3000);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OpenInEditor_ARestoredNamesakeOnAColdStartIsNotSuccess(bool windowIdentity)
    {
        Task<(string Result, long Milliseconds)> Run() => OpenInEditor(@"C:\Repo\jarvis\README.md", () =>
            _desktop.After(5000, () => _desktop.Add(2, "README.md - other - Visual Studio Code", "code")),
            windowIdentity);

        // An older backend rejects an unverified receipt, so it is told the open failed.
        if (windowIdentity) Assert.Equal(Unverified, (await Run()).Result);
        else Assert.Equal("failed", (await Assert.ThrowsAsync<CommandRefusedException>(Run)).Code);
    }

    [Fact]
    public async Task OpenInEditor_ConfirmsATitleCarryingTheWholePath_AlsoWhenAlreadyOpen()
    {
        const string path = @"C:\Repo\jarvis\README.md";
        _desktop.Add(2, @"C:\Repo\other\README.md - other - Visual Studio Code", "code");
        var editor = _desktop.Add(3, "a.cs - jarvis - Visual Studio Code", "code");

        var (result, _) = await OpenInEditor(path, () => _desktop.After(2000,
            () => _desktop.Rename(editor, path + " - jarvis - Visual Studio Code")));

        var windowId = JsonDocument.Parse(result).RootElement.GetProperty("windowId").GetString()!;
        Assert.Equal($$"""{"opened":true,"windowId":"{{windowId}}"}""", result);
        Assert.Equal(editor, _switcher.FindById(windowId)?.Handle);
        Assert.Equal([editor], _desktop.Activations);

        (result, var took) = await OpenInEditor(path, () => { });

        Assert.Equal($$"""{"opened":true,"windowId":"{{windowId}}"}""", result);
        Assert.InRange(took, 0, 2000);
        // An older backend takes nothing beside "opened".
        Assert.Equal("""{"opened":true}""", (await OpenInEditor(path, () => { }, windowIdentity: false)).Result);
    }

    [Fact]
    public void PointInput_IsRefusedUnlessTheCapturedWindowIsStillInFrontAndInPlace()
    {
        var identity = new WindowIdentity(7, 70, 1);
        var frame = new WindowCaptureFrame("notepad", "7", 100, 200, 800, 600, 400, 300, [], identity);
        IntPtr front = 7;
        var owner = identity;
        (int, int, int, int)? bounds = (100, 200, 800, 600);
        Func<bool> sensitive = () => false;
        (int X, int Y) Point() =>
            WindowCaptureExecutor.ScreenPoint(frame, 10, 20, sensitive, () => front, _ => owner, _ => bounds);
        string Refusal() => Assert.Throws<WindowCaptureRefusedException>(() => Point()).Code;

        Assert.Equal((121, 241), Point());
        // Focus moves while the sensitive-field check runs.
        sensitive = () => { front = 8; return false; };
        Assert.Equal("stale", Refusal());
        (front, sensitive) = (7, () => false);
        owner = identity with { ProcessId = 71 };
        Assert.Equal("stale", Refusal());
        (owner, bounds) = (identity, (101, 200, 800, 600));
        Assert.Equal("stale", Refusal());
        bounds = null;
        Assert.Equal("stale", Refusal());
        sensitive = () => true;
        Assert.Equal("blocked", Refusal());
    }

    [Fact]
    public void PointInput_ChecksTheWindowAndTheCancellationAgainAfterThePointerMoved()
    {
        var desktop = new FakePointDesktop();
        using var stop = new CancellationTokenSource();

        desktop.Send(stop.Token);
        Assert.Equal(1, desktop.Sent);
        desktop.Moved = () => false;
        Assert.Equal("failed", desktop.Refusal(stop.Token));
        desktop.Moved = () => { desktop.Foreground = 8; return true; };
        Assert.Equal("stale", desktop.Refusal(stop.Token));
        (desktop.Foreground, desktop.Moved) = (7, () => { stop.Cancel(); return true; });
        Assert.ThrowsAny<OperationCanceledException>(() => desktop.Send(stop.Token));
        Assert.Equal(1, desktop.Sent);

        // Stopped while the window under the pointer is being looked up.
        using var late = new CancellationTokenSource();
        desktop.Moved = () => true;
        desktop.Hit = () => { late.Cancel(); return 7; };
        Assert.ThrowsAny<OperationCanceledException>(() => desktop.Send(late.Token));
        Assert.Equal(1, desktop.Sent);
    }

    [Theory]
    [InlineData(7, true)] // the window itself
    [InlineData(70, true)] // a control inside it
    [InlineData(80, true)] // a drop-down it owns
    [InlineData(81, true)] // a submenu of that drop-down
    [InlineData(90, true)] // a Win32 menu of its UI thread
    [InlineData(91, false)] // another program's menu
    [InlineData(50, false)] // a notification on top
    [InlineData(51, false)] // another window of the same UI thread
    [InlineData(0, false)]
    public void PointInput_GoesOnlyToTheWindowItsControlsAndItsPopups(int hit, bool allowed)
    {
        var desktop = new FakePointDesktop { Hit = () => hit };
        desktop.Roots[70] = 7;
        desktop.Owners[80] = 7;
        desktop.Owners[81] = 80;
        desktop.Classes[90] = desktop.Classes[91] = "#32768";
        desktop.Threads[7] = desktop.Threads[90] = desktop.Threads[51] = 1;
        desktop.Threads[91] = 2;

        if (allowed) desktop.Send(CancellationToken.None);
        else Assert.Equal("stale", desktop.Refusal(CancellationToken.None));

        Assert.Equal(allowed ? 1 : 0, desktop.Sent);
    }

    [Fact]
    public void WindowPicture_IsDrawnByTheWindowAndItsPopupsNeverByWhatElseCoversThem()
    {
        var desktop = new FakePointDesktop();
        desktop.Owners[80] = 7;
        desktop.Owners[81] = 80;
        desktop.Owners[82] = 7;
        desktop.Classes[90] = desktop.Classes[91] = "#32768";
        desktop.Threads[7] = desktop.Threads[90] = desktop.Threads[51] = 1;
        desktop.Threads[91] = 2;
        desktop.Places[80] = (110, 210, 20, 20);
        desktop.Places[81] = (120, 220, 20, 20);
        desktop.Places[82] = (2000, 2000, 20, 20);
        desktop.Places[90] = (880, 790, 40, 30);
        // From the top: a notification, another program's menu and another window, all over the target.
        IntPtr[] windows = [50, 91, 51, 81, 90, 80, 82, 7, 40];
        var colors = new Dictionary<IntPtr, Color>
            { [7] = Color.White, [80] = Color.Red, [81] = Color.Lime, [90] = Color.Blue };
        var asked = new List<IntPtr>();
        Bitmap? Draw(IntPtr window, Size size)
        {
            asked.Add(window);
            var drawing = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppArgb);
            using var graphics = Graphics.FromImage(drawing);
            graphics.Clear(colors.GetValueOrDefault(window, Color.Black));
            return drawing;
        }
        var bounds = new Rectangle(100, 200, 800, 600);

        using var picture = WindowPicture.Take(7, bounds, windows, desktop, Draw)!;

        Assert.Equal([7, 80, 90, 81], asked);
        Assert.Equal(Color.White.ToArgb(), picture.GetPixel(400, 300).ToArgb());
        Assert.Equal(Color.Red.ToArgb(), picture.GetPixel(15, 15).ToArgb());
        Assert.Equal(Color.Lime.ToArgb(), picture.GetPixel(25, 25).ToArgb());
        Assert.Equal(Color.Blue.ToArgb(), picture.GetPixel(790, 595).ToArgb());
        // A word the notification covers can be read, but no click goes through to it.
        desktop.Hit = () => 50;
        Assert.Equal("stale", desktop.Refusal(CancellationToken.None));

        // Nothing is read when the window cannot draw itself; a popup that cannot is blanked.
        Assert.Null(WindowPicture.Take(7, bounds, windows, desktop, (_, _) => null));
        using var blanked = WindowPicture.Take(7, bounds, windows, desktop,
            (window, size) => window == 81 ? null : Draw(window, size))!;
        Assert.Equal(Color.Gray.ToArgb(), blanked.GetPixel(25, 25).ToArgb());
    }

    [Fact]
    public void PointInput_IsRefusedWhenThePointerWasMovedAway()
    {
        var desktop = new FakePointDesktop();

        // Screen scaling can round the pointer by a pixel; the window there is still the one checked.
        desktop.Drift = (1, -1);
        desktop.Send(CancellationToken.None);
        Assert.Equal([(122, 240)], desktop.HitTests);

        desktop.Drift = (40, 0);
        Assert.Equal("stale", desktop.Refusal(CancellationToken.None));
        desktop.CursorReadable = false;
        Assert.Equal("stale", desktop.Refusal(CancellationToken.None));
        Assert.Equal(1, desktop.Sent);
    }

    private sealed class FakePointDesktop : IPointDesktop
    {
        public WindowIdentity Target { get; set; } = new(7, 70, 1);
        private (int X, int Y) _cursor;

        public IntPtr Foreground { get; set; } = 7;
        public Func<bool> Moved { get; set; } = () => true;
        public Func<IntPtr> Hit { get; set; } = () => 7;
        public (int X, int Y) Drift { get; set; }
        public bool CursorReadable { get; set; } = true;
        public int Sent { get; private set; }
        public List<(int X, int Y)> HitTests { get; } = [];
        public Dictionary<IntPtr, IntPtr> Roots { get; } = [];
        public Dictionary<IntPtr, IntPtr> Owners { get; } = [];
        public Dictionary<IntPtr, string> Classes { get; } = [];
        public Dictionary<IntPtr, uint> Threads { get; } = [];
        public Dictionary<IntPtr, (int Left, int Top, int Width, int Height)> Places { get; } = [];

        public void Send(CancellationToken cancellationToken) => WindowCaptureExecutor.SendAt(
            new WindowCaptureFrame("notepad", "7", 100, 200, 800, 600, 400, 300, [], Target),
            10, 20, () => false, this, () => Sent++, cancellationToken);

        public string Refusal(CancellationToken cancellationToken) =>
            Assert.Throws<WindowCaptureRefusedException>(() => Send(cancellationToken)).Code;

        public WindowIdentity? Identify(IntPtr handle) => Target;
        public (int Left, int Top, int Width, int Height)? Bounds(IntPtr handle) =>
            Places.TryGetValue(handle, out var place) ? place : (100, 200, 800, 600);

        public bool MoveCursor(int x, int y)
        {
            _cursor = (x + Drift.X, y + Drift.Y);
            return Moved();
        }

        public (int X, int Y)? Cursor() => CursorReadable ? _cursor : null;

        public IntPtr WindowAt(int x, int y)
        {
            HitTests.Add((x, y));
            return Hit();
        }

        public IntPtr Root(IntPtr handle) => Roots.GetValueOrDefault(handle, handle);
        public IntPtr Owner(IntPtr handle) => Owners.GetValueOrDefault(handle);
        public string ClassName(IntPtr handle) => Classes.GetValueOrDefault(handle, "Window");
        public uint Thread(IntPtr handle) => Threads.GetValueOrDefault(handle);
        public uint LastInput { get; set; }
    }

    [Fact]
    public void ControlInput_RunsOnlyForTheWindowStillInFrontAndACommandStillWanted()
    {
        var identity = new WindowIdentity(7, 70, 1);
        IntPtr front = 7;
        var owner = identity;
        using var stop = new CancellationTokenSource();
        var effects = 0;
        void Run() => InputGuard.Run(identity, () => front, _ => owner, () => effects++, stop.Token);
        string Refusal() => Assert.Throws<UiAutomationRefusedException>(Run).Code;

        Run();
        front = 8;
        Assert.Equal("stale", Refusal());
        (front, owner) = (7, identity with { ProcessId = 71 });
        Assert.Equal("stale", Refusal());
        owner = identity;
        stop.Cancel();
        Assert.ThrowsAny<OperationCanceledException>(Run);
        Assert.Equal(1, effects);
    }

    [Fact]
    public void Cancel_ReachesEveryQueuedOrRunningCommandAndKeepsNoOtherIds()
    {
        var limit = TimeSpan.FromSeconds(14);
        var cancellations = new CommandCancellations();
        cancellations.Add("running");
        cancellations.Add("queued");
        var running = cancellations.Start("running", limit);
        for (var late = 0; late < 200; late++) cancellations.Cancel($"finished-{late}");
        Assert.Equal(2, cancellations.Count);

        cancellations.Cancel("queued");
        cancellations.Cancel("running");
        Assert.True(cancellations.Start("queued", limit).IsCancellationRequested);
        Assert.True(running.IsCancellationRequested);

        cancellations.Remove("running");
        cancellations.Remove("queued");
        Assert.Equal(0, cancellations.Count);
    }

    [Fact]
    public void Cancel_IsSeenByTheVeryNextEffectCheck()
    {
        using var stopping = new CancellationTokenSource();
        var cancellations = new CommandCancellations(stopping.Token);
        var identity = new WindowIdentity(7, 70, 1);
        var effects = 0;
        CancellationToken Start(string id)
        {
            cancellations.Add(id);
            return cancellations.Start(id, TimeSpan.FromSeconds(14));
        }

        // Stop is delivered on another thread than the one about to act, so repeat to catch a late hand-over.
        for (var run = 0; run < 1000; run++)
        {
            var id = run.ToString();
            var token = Start(id);
            cancellations.Cancel(id);
            Assert.ThrowsAny<OperationCanceledException>(() =>
                InputGuard.Run(identity, () => 7, _ => identity, () => effects++, token));
            cancellations.Remove(id);
        }
        Assert.Equal(0, effects);

        var running = Start("running");
        stopping.Cancel();
        Assert.True(running.IsCancellationRequested);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Cancel_DuringEnumeration_NeitherLaunchesNorActivates(bool afterLaunch)
    {
        using var stop = new CancellationTokenSource();
        var launches = 0;
        if (!afterLaunch) _desktop.Enumerated = stop.Cancel;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => _switcher.OpenAsync(Notepad, TopMost, () =>
        {
            launches++;
            _desktop.Add(2, "Untitled - Notepad", "notepad");
            _desktop.Enumerated = stop.Cancel;
            return Task.CompletedTask;
        }, TimeSpan.FromSeconds(8), TimeSpan.FromMilliseconds(600), stop.Token));

        Assert.Equal(afterLaunch ? 1 : 0, launches);
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public void Keyboard_SendsOnlyWhileTheSnapshotWindowIsStillInFront()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        var target = _desktop.Describe(editor)!.Identity;
        var sent = 0;
        var duringCheck = () => { };
        var keyboard = new WindowsKeyboardProvider(
            () => _desktop.Foreground,
            handle => _desktop.Describe(handle)?.Identity,
            () => { duringCheck(); return false; },
            inputs => { sent++; return (uint)inputs.Length; });
        static string Refusal(Action send) => Assert.Throws<UiAutomationRefusedException>(send).Code;

        _desktop.Foreground = editor;
        keyboard.TypeFocused("hi", target, CancellationToken.None);
        Assert.Equal(1, sent);

        duringCheck = () => _desktop.Foreground = _chat;
        Assert.Equal("stale", Refusal(() => keyboard.TypeFocused("hi", target, CancellationToken.None)));
        Assert.Equal(_chat, _desktop.Foreground);

        _desktop.Foreground = editor;
        duringCheck = () => _desktop.Add(2, "Password manager", "vault", processId: 99);
        Assert.Equal("stale", Refusal(() => keyboard.SendKeys(["Enter"], target, CancellationToken.None)));
        Assert.Equal(1, sent);
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public void OpenApp_NeverTellsAnOldBackendThatAFailedSwitchOpened()
    {
        static string Json(string? windowId, bool inFront, bool identity) => JsonSerializer.Serialize(
            WindowsCommandExecutor.OpenedResult("Notepad", new SwitchResult(windowId, inFront), identity));

        Assert.Equal("""{"opened":true,"app":"Notepad"}""", Json("a", true, false));
        Assert.Equal("""{"opened":true,"app":"Notepad","windowId":"a"}""", Json("a", true, true));
        Assert.Equal("failed", Assert.Throws<CommandRefusedException>(() => Json("a", false, false)).Code);
        Assert.Equal("""{"opened":true,"app":"Notepad","foreground":false,"windowId":"a"}""", Json("a", false, true));
        Assert.Equal("""{"opened":true,"app":"Notepad","foreground":false}""", Json(null, false, true));
    }

    [Theory]
    [InlineData("type_focused")]
    [InlineData("keys")]
    [InlineData("type")]
    [InlineData("click_point")]
    [InlineData("scroll_point")]
    public async Task Input_GoesOnlyToTheTabThatWasObserved(string action)
    {
        // Both tabs have the title the window shows, so no switch below changes the window at all.
        var chrome = _desktop.Add(7, "New Tab - Google Chrome", "chrome", processId: 70);
        _desktop.Foreground = chrome;
        Element first = new() { IsTab = true, Selected = true }, second = new() { IsTab = true };
        Element pageTab = new() { IsTab = true, Selected = true };
        var sent = 0;
        var duringChecks = () => { };
        var input = new SyntheticInput(_desktop, () => { duringChecks(); return false; }, () => sent++)
        {
            Application = "chrome",
            Tabs = new(children:
            [
                new(children: [first, second]),
                new(isDocument: true, children: [pageTab]),
            ]),
        };
        var executor = new WindowsCommandExecutor(
            new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
                handle => _desktop.Describe(handle)?.Identity, input.Sensitive,
                events => { sent++; return (uint)events.Length; })),
            null, _desktop, uiAutomation: input, capture: input);
        var point = action is "click_point" or "scroll_point";
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments)), CancellationToken.None));
        async Task<string> Observe() =>
            (await Run(point ? "window_capture" : "uia_snapshot", new { })).GetProperty("SnapshotId").GetString()!;
        Task<JsonElement> Act(string snapshotId) => action switch
        {
            "click_point" => Run(action, new { snapshotId, x = 10, y = 20, confirmed = false }),
            "scroll_point" => Run(action, new { snapshotId, x = 10, y = 20, direction = "down" }),
            "keys" => Run("uia_act",
                new { snapshotId, action, keys = new[] { "Enter" }, closeIntent = false, confirmed = false }),
            "type" => Run("uia_act",
                new { snapshotId, action, elementIndex = 0, text = "hi", confirmed = false }),
            _ => Run("uia_act", new { snapshotId, action, text = "hi" }),
        };
        async Task Refused(string snapshotId) => Assert.Equal("stale", point
            ? (await Assert.ThrowsAsync<WindowCaptureRefusedException>(() => Act(snapshotId))).Code
            : (await Assert.ThrowsAsync<UiAutomationRefusedException>(() => Act(snapshotId))).Code);
        void Select(params Element[] tabs) =>
            (first.Selected, second.Selected) = (tabs.Contains(first), tabs.Contains(second));

        // A tab inside the page is not one of the window's tabs.
        var observed = await Observe();
        pageTab.Selected = false;
        await Act(observed);
        Assert.Equal(1, sent);

        observed = await Observe();
        Select(second);
        await Refused(observed);

        // A new reading takes the tab that is showing then, and the one it replaces stays refused.
        Select(first);
        var replaced = await Observe();
        Select(second);
        observed = await Observe();
        await Refused(replaced);
        await Act(observed);
        Assert.Equal(2, sent);

        observed = await Observe();
        duringChecks = () => Select(first);
        await Refused(observed);
        duringChecks = () => { };

        // Adding a tab to the selection shows it, while the one that was showing stays selected.
        observed = await Observe();
        Select(first, second);
        await Refused(observed);
        observed = await Observe();
        await Act(observed);
        Assert.Equal(3, sent);
        observed = await Observe();
        Select(first);
        await Refused(observed);

        // Closing a tab behind the one that shows changes nothing; closing the one that shows does.
        observed = await Observe();
        second.Closed = true;
        await Act(observed);
        Assert.Equal(4, sent);
        observed = await Observe();
        first.Closed = true;
        await Refused(observed);
        Assert.Equal(4, sent);
        Assert.Empty(_desktop.Activations);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task APictureTakenWhileTheTabsChanged_TakesNoInput(bool switchedBack)
    {
        var chrome = _desktop.Add(7, "New Tab - Google Chrome", "chrome", processId: 70);
        _desktop.Foreground = chrome;
        Element first = new() { IsTab = true, Selected = true }, second = new() { IsTab = true };
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++)
        {
            Application = "chrome",
            Tabs = new(children: [first, second]),
            WhilePictured = () => (first.Selected, second.Selected) = (false, true),
        };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        Task<object> Run(string command, object arguments) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)),
            CancellationToken.None);

        // The picture can still be looked at.
        var snapshotId = JsonSerializer.SerializeToElement(await Run("window_capture", new { }))
            .GetProperty("SnapshotId").GetString()!;
        if (switchedBack) (first.Selected, second.Selected) = (true, false);

        Assert.Equal("stale", (await Assert.ThrowsAsync<WindowCaptureRefusedException>(
            () => Run("click_point", new { snapshotId, x = 10, y = 20, confirmed = false }))).Code);
        Assert.Equal(0, sent);
    }

    [Theory]
    [InlineData("type_focused")]
    [InlineData("keys")]
    [InlineData("type")]
    [InlineData("click_point")]
    public async Task Input_IsRefusedWhenTheDocumentChangesDuringTheLastChecks(string action)
    {
        const string path = @"C:\Repo\jarvis\README.md";
        const string title = path + " - jarvis - Visual Studio Code";
        var editor = _desktop.Add(7, title, "code", processId: 70);
        _desktop.Foreground = editor;
        var sent = 0;
        var duringChecks = () => { };
        var input = new SyntheticInput(_desktop, () => { duringChecks(); return false; }, () => sent++);
        var executor = new WindowsCommandExecutor(
            new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
                handle => _desktop.Describe(handle)?.Identity, input.Sensitive,
                events => { sent++; return (uint)events.Length; })),
            null, _desktop, uiAutomation: input, capture: input);
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments)), CancellationToken.None));

        var (opened, _) = await OpenInEditor(path, () => { }, switcher: executor.Switcher);
        var windowId = JsonDocument.Parse(opened).RootElement.GetProperty("windowId").GetString()!;
        async Task Act()
        {
            var observed = await Run(action == "click_point" ? "window_capture" : "uia_snapshot", new { windowId });
            var snapshotId = observed.GetProperty("SnapshotId").GetString()!;
            _ = action switch
            {
                "click_point" => await Run(action, new { snapshotId, x = 10, y = 20, confirmed = false }),
                "keys" => await Run("uia_act", new
                    { snapshotId, action, keys = new[] { "Enter" }, closeIntent = false, confirmed = false }),
                "type" => await Run("uia_act",
                    new { snapshotId, action, elementIndex = 0, text = "hi", confirmed = false }),
                _ => await Run("uia_act", new { snapshotId, action, text = "hi" }),
            };
        }

        await Act();
        Assert.Equal(1, sent);

        // Another tab comes to the front of the same window while the slow checks run.
        duringChecks = () => _desktop.Rename(editor, @"C:\Repo\jarvis\secrets.md - jarvis - Visual Studio Code");
        Assert.Equal("stale", (await Assert.ThrowsAsync<CommandRefusedException>(Act)).Code);
        Assert.Equal(1, sent);
    }

    [Theory]
    [InlineData("uia_snapshot")]
    [InlineData("window_capture")]
    public async Task Observe_BoundToAWindow_RefusesAReadingOfAnotherOne(string command)
    {
        var editor = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        var vault = _desktop.Add(8, "Vault", "vault");
        var dialog = _desktop.Add(9, "Find", "editor", processId: 70);
        _desktop.Owners[dialog] = editor;
        _desktop.Foreground = editor;
        var input = new SyntheticInput(_desktop, () => false, () => { });
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        var windowId = executor.Switcher.Remember(_desktop.Describe(editor)!.Identity)!;
        Task<object> Observe() => executor.ExecuteAsync(new BridgeCommand("1", "command", command,
            JsonSerializer.SerializeToElement(new { windowId })), CancellationToken.None);

        await Observe();
        // Its own dialog is still that window.
        input.Seen = _desktop.Describe(dialog)!.Identity;
        await Observe();

        // Another window was in front for just the reading, or the handle had changed owner by then.
        foreach (var other in new[]
        {
            _desktop.Describe(vault)!.Identity, _desktop.Describe(editor)!.Identity with { ProcessId = 71 },
            default(WindowIdentity),
        })
        {
            input.Seen = other;
            Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(Observe)).Code);
        }
    }

    // Notepad after a new tab: an identically titled window of the same process is in front of the held one.
    // Nothing may be read or typed there, and only the held id, not the title, can name the first window again.
    [Fact]
    public async Task HeldWindow_WhoseSameTitledSiblingTookTheFront_IsSwitchedBackToByIdOnly()
    {
        var held = _desktop.Add(7, "Untitled - Notepad", "notepad", processId: 70);
        var sibling = _desktop.Add(8, "Untitled - Notepad", "notepad", processId: 70);
        _desktop.Foreground = held;
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++) { Application = "notepad" };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        var windowId = executor.Switcher.Remember(_desktop.Describe(held)!.Identity)!;
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments), WindowIdentity: true), CancellationToken.None));
        async Task<string> Refused(string command, object arguments) =>
            (await Assert.ThrowsAsync<CommandRefusedException>(() => Run(command, arguments))).Code;
        async Task Type()
        {
            var snapshotId = (await Run("uia_snapshot", new { windowId })).GetProperty("SnapshotId").GetString();
            await Run("uia_act",
                new { snapshotId, action = "type", elementIndex = 0, text = "hi", confirmed = false });
        }

        _desktop.Foreground = sibling;
        Assert.Equal("not_found", await Refused("uia_snapshot", new { windowId }));
        Assert.Equal("not_found", await Refused("focus_window", new { title = "Untitled - Notepad" }));
        Assert.Equal(0, sent);

        await Run("focus_window", new { windowId });
        await Type();

        Assert.Equal([held], _desktop.Activations);
        Assert.Equal(1, sent);
    }

    // None of these files exist: only the title can tell them apart.
    [Theory]
    [InlineData(@"C:\Repo\jarvis\README.md", @"C:\Repo\jarvis\README.md - backup.md - jarvis - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis\README.md", @"C:\Repo\jarvis\README.md - backup.md - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis\README.md", @"● C:\Repo\jarvis\README.md - backup.md")]
    [InlineData(@"C:\Repo\jarvis", @"a.cs - C:\Repo\jarvis - backup - Visual Studio Code")]
    // A folder called "jarvis - Repo", not the folder jarvis inside Repo.
    [InlineData(@"C:\Repo\jarvis", @"a.cs - C:\Repo\jarvis - Repo - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis", @"C:\Repo\jarvis\README.md - jarvis - Visual Studio Code")]
    public async Task OpenInEditor_NeverTakesAPathThatOnlyStartsTheName(string path, string title)
    {
        var (result, _) = await OpenInEditor(path,
            () => _desktop.Foreground = _desktop.Add(2, title, "code"));

        Assert.Equal(Unverified, result);
    }

    [Theory]
    [InlineData(@"C:\Repo\jarvis\README.md", @"C:\Repo\jarvis\README.md - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis\README.md", @"● C:\Repo\jarvis\README.md - Repo - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis\README.md",
        @"C:\Repo\jarvis\README.md - C:\Repo\jarvis - Visual Studio Code [Administrator]")]
    [InlineData(@"C:\Repo\jarvis", @"C:\Repo\jarvis\README.md - C:\Repo\jarvis - Visual Studio Code")]
    [InlineData(@"C:\Repo\jarvis", @"C:\Repo\jarvis - Visual Studio Code")]
    public async Task OpenInEditor_ConfirmsTheTitlesVsCodeWrites(string path, string title)
    {
        var (result, _) = await OpenInEditor(path,
            () => _desktop.Foreground = _desktop.Add(2, title, "code"));

        Assert.StartsWith("""{"opened":true,"windowId":""", result);
    }

    // VS Code opens a file in its last window, whatever folder that has.
    [Theory]
    [InlineData(@"C:\Repo\notes\todo.md - notes - Visual Studio Code", true)]
    // No document inside "notes", so it could as well be a part of the file's name.
    [InlineData("todo.md - notes - Visual Studio Code", false)]
    [InlineData(@"C:\Repo\jarvis\todo.md - notes - Visual Studio Code", false)]
    public async Task OpenInEditor_TakesAnotherFolderOnlyWhenTheWindowWasShownToHaveIt(string before, bool opened)
    {
        const string path = @"C:\Repo\jarvis\README.md";
        var editor = _desktop.Add(2, before, "code");

        var (result, _) = await OpenInEditor(path, () =>
        {
            _desktop.Foreground = editor;
            _desktop.Rename(editor, path + " - notes - Visual Studio Code");
        });

        Assert.Equal(opened, result != Unverified);
    }

    [Fact]
    public async Task FocusWindow_ByADocumentId_FailsWhenRaisingTheWindowShowsSomethingElse()
    {
        const string path = @"C:\Repo\jarvis\README.md";
        const string title = path + " - jarvis - Visual Studio Code";
        var executor = new WindowsCommandExecutor(null, null, _desktop);
        var editor = _desktop.Add(2, title, "code");
        _desktop.Foreground = editor;
        var (opened, _) = await OpenInEditor(path, () => { }, switcher: executor.Switcher);
        var windowId = JsonDocument.Parse(opened).RootElement.GetProperty("windowId").GetString()!;
        _desktop.Foreground = _chat;
        _desktop.Activated = handle =>
        {
            _desktop.Foreground = handle;
            _desktop.Rename(handle, @"C:\Repo\jarvis\secrets.md - jarvis - Visual Studio Code");
        };

        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(() => executor.ExecuteAsync(
            new BridgeCommand("1", "command", "focus_window",
                JsonSerializer.SerializeToElement(new { windowId }), true), CancellationToken.None))).Code);
        Assert.Equal([editor], _desktop.Activations);
    }

    [Theory]
    [InlineData(true)]
    // Chromium's tabs that were never read share one empty page, so only the title can tell those apart.
    [InlineData(false)]
    public void ShownTab_InAChromiumWindow_IsItsPage_WhateverTheTabStripShows(bool hasContent)
    {
        // The strip has no room for the tab that shows, so no tab in it says that it is selected.
        Element strip = new(children: [.. Enumerable.Range(0, 600).Select(_ => new Element { IsTab = true })])
        {
            IsTabList = true,
        };
        Element page = new(isDocument: true, children: hasContent ? [new()] : []);
        Element other = new(isDocument: true, children: [new()]);
        Element contents = new(children: [page]);
        Element root = new(children: [new(children: [strip]), new(children: [contents])]);
        var title = "New Tab - Google Chrome";

        var same = ShownTab.Hold(new FakeTabbedWindow(() => title) { IsChromium = true }, root, default)!;
        Assert.True(same());
        title = "Inbox - Google Chrome";
        Assert.Equal(hasContent, same());
        title = "New Tab - Google Chrome";
        contents.Children = [other];

        Assert.False(same());
        Assert.Equal(0, strip.Read);
    }

    [Theory]
    // No tab says that it is the one showing.
    [InlineData(3, false)]
    // More than the search reads, so the one showing can be among the rest.
    [InlineData(600, false)]
    // No time to find any tab.
    [InlineData(3, true)]
    public void ShownTab_WhenItCannotTellWhichTabShows_HoldsTheTitle(int tabs, bool outOfTime)
    {
        Element root = new(children: [.. Enumerable.Range(0, tabs).Select(_ => new Element { IsTab = true })]);
        var title = "New Tab - Editor";

        var same = ShownTab.Hold(new FakeTabbedWindow(() => title) { OutOfTime = outOfTime }, root, default)!;
        Assert.True(same());
        title = "Inbox - Editor";

        Assert.False(same());
    }

    [Fact]
    public void ShownTab_InAWindowWithoutTabs_HoldsNothing()
    {
        Assert.Null(ShownTab.Hold(new FakeTabbedWindow(() => "Editor"), new Element(children: [new()]), default));
        // A tab list that cannot say what is selected, and has no tabs to ask, holds nothing either.
        Assert.Null(ShownTab.Hold(new FakeTabbedWindow(() => "Editor"),
            new Element(children: [new() { IsTabList = true }]), default));
    }

    // A tab list as .NET Windows Forms has it: only the page showing is among its children, and only the list
    // itself says which tab that is.
    private sealed class PagedTabs
    {
        public readonly Element First = new() { IsTab = true }, Second = new() { IsTab = true };

        public PagedTabs(int controls = 1)
        {
            Selected = First;
            Element page = new(children: [.. Enumerable.Range(0, controls).Select(_ => new Element())]);
            Root = new(children:
            [
                new(children: [page])
                {
                    IsTabList = true,
                    Selection = () => Gone ? throw new InvalidOperationException("The element is gone.") : [Selected],
                },
            ]);
        }

        public Element Root { get; }
        public Element Selected { get; set; }
        public bool Gone { get; set; }
    }

    [Theory]
    [InlineData("unchanged", 1, true)]
    [InlineData("switched", 1, false)]
    [InlineData("switched back", 1, true)]
    // A title of its own changes nothing where the tab list says which tab shows.
    [InlineData("retitled", 1, true)]
    [InlineData("gone", 1, false)]
    // Too much to read to the end: the title is held as before, and the list as well.
    [InlineData("switched", 600, false)]
    [InlineData("retitled", 600, false)]
    public void ShownTab_WhenOnlyTheTabListSaysWhichTabShows_HoldsThat(string change, int controls, bool same)
    {
        var tabs = new PagedTabs(controls);
        var title = "Editor";
        var held = ShownTab.Hold(new FakeTabbedWindow(() => title), tabs.Root, default)!;
        Assert.True(held());

        if (change is "switched" or "switched back") tabs.Selected = tabs.Second;
        if (change == "switched back") tabs.Selected = tabs.First;
        if (change == "retitled") title = "Editor - 2";
        if (change == "gone") tabs.Gone = true;

        Assert.Equal(same, held());
    }

    [Fact]
    public void ShownTab_WhenTheTabListCannotSay_StillHoldsItsTabs()
    {
        var first = new Element { IsTab = true, Selected = true };
        var second = new Element { IsTab = true };
        Element root = new(children:
        [
            new(children: [first, second])
            {
                IsTabList = true,
                Selection = () => throw new InvalidOperationException("This list cannot say."),
            },
        ]);
        var held = ShownTab.Hold(new FakeTabbedWindow(() => "Editor"), root, default)!;
        Assert.True(held());

        first.Selected = false;
        second.Selected = true;

        Assert.False(held());
    }

    // .NET Framework lists a page only inside its tab, where the search does not go.
    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public void ShownTab_ATabControlTheSearchDoesNotReach_IsHeldByItsWindow(bool outOfTime, bool switched)
    {
        var first = new Element { IsTab = true };
        var second = new Element { IsTab = true };
        var shown = first;
        var inner = new Element(children: [first, second]) { IsTabList = true, Selection = () => [shown] };
        var page = new Element(children: [inner]);
        var outer = new Element(children: [page]) { IsTab = true, Selected = true };
        Element root = new(children:
            [new(children: [outer]) { IsTabList = true, IsWindow = true, Selection = () => [outer] }]);
        var window = new FakeTabbedWindow(() => "Editor") { OutOfTime = outOfTime, Windows = [inner] };
        var held = ShownTab.Hold(window, root, default)!;

        if (switched) shown = second;

        Assert.Equal(!switched, held());
    }

    // WPF has the page inside the shown tab and no window for it.
    [Theory]
    [InlineData("unchanged", true)]
    [InlineData("inner switched", false)]
    [InlineData("deeper switched", false)]
    [InlineData("outer switched", false)]
    public void ShownTab_TabControlsInsideTheShownPage_AreHeld(string change, bool same)
    {
        var deep = new Element { IsTab = true };
        var deeper = new Element { IsTab = true };
        var deepShown = deep;
        var deepest = new Element(children: [deep, deeper]) { IsTabList = true, Selection = () => [deepShown] };
        var first = new Element(children: [new(children: [deepest])]) { IsTab = true, Selected = true };
        var second = new Element { IsTab = true };
        var innerShown = first;
        var inner = new Element(children: [first, second]) { IsTabList = true, Selection = () => [innerShown] };
        var outer = new Element(children: [new(), new(children: [inner])]) { IsTab = true, Selected = true };
        var other = new Element { IsTab = true };
        var outerShown = outer;
        Element root = new(children:
            [new(children: [outer, other]) { IsTabList = true, Selection = () => [outerShown] }]);
        var held = ShownTab.Hold(new FakeTabbedWindow(() => "Editor"), root, default)!;

        if (change == "inner switched") innerShown = second;
        if (change == "deeper switched") deepShown = deeper;
        if (change == "outer switched") outerShown = other;

        Assert.Equal(same, held());
    }

    [Fact]
    public void ShownTab_WhenAPageCannotBeAskedInTime_HoldsTheTitle()
    {
        var tab = new Element { IsTab = true, Selected = true };
        Element root = new(children: [new(children: [tab]) { IsTabList = true }]);
        var title = "Editor";
        var held = ShownTab.Hold(new FakeTabbedWindow(() => title) { SlowPages = true }, root, default)!;

        title = "Editor - 2";

        Assert.False(held());
    }

    [Fact]
    public void ShownTab_ATabListThatFailedToReadIsReadWhereItIsMetAgain()
    {
        var first = new Element { IsTab = true, Selected = true };
        var second = new Element { IsTab = true };
        var shown = first;
        var reads = 0;
        var list = new Element(children: [first, second])
        {
            IsTabList = true,
            Selection = () => reads++ == 0 ? throw new InvalidOperationException("Not yet.") : [shown],
        };
        var held = ShownTab.Hold(
            new FakeTabbedWindow(() => "Editor") { Windows = [list] }, new Element(children: [list]), default)!;
        Assert.True(held());

        shown = second;

        Assert.False(held());
    }

    [Theory]
    // Out of time already, so listing the whole desktop for a zero handle would show as not all read.
    [InlineData("no window", true)]
    [InlineData("desktop", false)]
    public void TabWindows_AreOnlySoughtInsideAGivenWindowAndInTime(string root, bool all)
    {
        var (handles, read) = WindowsUiAutomationProvider.TabWindows(
            root == "no window" ? IntPtr.Zero : GetDesktopWindow(), () => true, default);

        Assert.Empty(handles);
        Assert.Equal(all, read);
    }

    [Fact]
    public void TabWindows_StopsWhenCancelled()
    {
        using var stop = new CancellationTokenSource();
        stop.Cancel();

        Assert.Throws<OperationCanceledException>(() =>
            WindowsUiAutomationProvider.TabWindows(GetDesktopWindow(), () => false, stop.Token));
    }

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern IntPtr GetDesktopWindow();

    [Fact]
    public void ShownTab_ATabControlFoundByItsWindowAndBySearch_IsReadOnce()
    {
        var reads = 0;
        var tab = new Element { IsTab = true, Selected = true };
        var list = new Element(children: [tab]) { IsTabList = true, Selection = () => { reads++; return [tab]; } };
        var held = ShownTab.Hold(
            new FakeTabbedWindow(() => "Editor") { Windows = [list] }, new Element(children: [list]), default)!;
        Assert.Equal(1, reads);

        Assert.True(held());
        Assert.Equal(2, reads);
    }

    [Fact]
    public void ShownTab_WhenTheTabWindowsCannotBeListed_StillHoldsWhatItSearches()
    {
        var tab = new Element { IsTab = true, Selected = true };
        Element root = new(children: [new(children: [tab]) { IsTabList = true }]);
        var gone = Enumerable.Range(0, 1)
            .Select<int, Element>(_ => throw new InvalidOperationException("The window is gone."));
        var held = ShownTab.Hold(new FakeTabbedWindow(() => "Editor") { Windows = gone }, root, default)!;

        tab.Selected = false;

        Assert.False(held());
    }

    [Theory]
    [InlineData("click_point")]
    [InlineData("keys")]
    [InlineData("type_focused")]
    [InlineData("type")]
    public async Task Input_GoesOnlyToTheTabItWasChosenOn_WhenTwoTabsLookAlike(string action)
    {
        var editor = _desktop.Add(7, "Editor", "editor", processId: 70);
        _desktop.Foreground = editor;
        var tabs = new PagedTabs();
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++) { Tabs = tabs.Root };
        var executor = new WindowsCommandExecutor(
            new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
                handle => _desktop.Describe(handle)?.Identity, input.Sensitive,
                events => { sent++; return (uint)events.Length; })),
            null, _desktop, uiAutomation: input, capture: input);
        var point = action == "click_point";
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments)), CancellationToken.None));
        async Task<string> Observe() =>
            (await Run(point ? "window_capture" : "uia_snapshot", new { })).GetProperty("SnapshotId").GetString()!;
        Task<JsonElement> Act(string snapshotId) => action switch
        {
            "click_point" => Run(action, new { snapshotId, x = 10, y = 20, confirmed = false }),
            "keys" => Run("uia_act",
                new { snapshotId, action, keys = new[] { "Enter" }, closeIntent = false, confirmed = false }),
            "type" => Run("uia_act", new { snapshotId, action, elementIndex = 0, text = "hi", confirmed = false }),
            _ => Run("uia_act", new { snapshotId, action, text = "hi" }),
        };

        await Act(await Observe());
        Assert.Equal(1, sent);

        var observed = await Observe();
        tabs.Selected = tabs.Second;

        Assert.Equal("stale", await Refusal(() => Act(observed)));
        Assert.Equal(1, sent);
    }

    // A native element of a window: a tab, a tab strip, a page or whatever holds them.
    private sealed class Element(bool isDocument = false, params Element[] children)
    {
        private bool _selected;
        private Element[] _children = children;

        public bool Selected
        {
            get => Closed ? throw new InvalidOperationException("The element is gone.") : _selected;
            set => _selected = value;
        }

        public bool Closed { get; set; }
        public bool IsTab { get; init; }
        public bool IsTabList { get; init; }
        // A tab control that is a window of its own, as in .NET Framework.
        public bool IsWindow { get; init; }
        // What a tab list says is selected, when it says anything.
        public Func<Element[]>? Selection { get; init; }
        // Set for a "new tab" button: what pressing it does.
        public Action? Pressed { get; init; }
        public string Text { get; set; } = "";
        public string ControlId { get; set; } = "";
        // How many readings still find no focus, as with a tab just opened.
        public int UnfocusedReadings { get; set; }
        private bool _focused;
        public bool Focused
        {
            get
            {
                if (UnfocusedReadings == 0) return _focused;
                UnfocusedReadings--;
                return false;
            }
            set => _focused = value;
        }
        public string Id { get; } = Guid.NewGuid().ToString();
        public int Read { get; private set; }

        public TabElement Kind => IsTab ? TabElement.Tab
            : IsTabList ? TabElement.TabList
            : isDocument ? TabElement.Document
            : TabElement.Other;

        public Element[] Children
        {
            get
            {
                Read++;
                return _children;
            }
            set => _children = value;
        }
    }

    private sealed class FakeTabbedWindow(Func<string> title) : IDocumentWindow<Element>
    {
        public bool IsShown(Element element) => true;
        public bool IsAddTabButton(Element element) => element.Pressed is not null;
        public void Press(Element element) => element.Pressed!();
        public bool IsEmpty(Element element) => element.Text.Length == 0;
        public bool HasFocus(Element element) => element.Focused;
        public string? Text(Element element) => element.Text;
        public string ControlId(Element element) => element.ControlId;
        public bool IsChromium { get; init; }
        public bool OutOfTime { get; init; }
        public string Title => title();
        public IEnumerable<Element> Children(Element element) => element.Children;
        public TabElement Kind(Element element) => element.Kind;
        public bool IsSelected(Element element) => element.Selected;
        public Func<string>? Selection(Element element) => element.Selection is { } selected
            ? () => string.Join(',', selected().Select(item => item.Id))
            : null;
        public string Identify(Element element) => element.Id;
        public IEnumerable<Element> Windows { get; init; } = [];
        public (IEnumerable<Element> Lists, bool All) TabListWindows(CancellationToken cancellationToken) =>
            (Windows, true);
        // Set when the page inside a tab cannot be asked in time.
        public bool SlowPages { get; init; }
        public (IEnumerable<Element> Lists, bool All) TabListsIn(
            Element tabList, Element tab, CancellationToken cancellationToken) =>
            SlowPages ? ([], false)
            : tabList.IsWindow ? ([], true)
            : (Inside(tab).Where(element => element.IsTabList), true);
        private static IEnumerable<Element> Inside(Element element) =>
            element.Children.SelectMany(child => Inside(child).Prepend(child));
    }

    // Notepad's window: its tabs, the "new tab" button and the one editor in sight, which shows the selected tab.
    private sealed class TabbedEditor
    {
        private readonly List<(Element Tab, string Text)> _tabs = [];
        private readonly Element _strip = new() { IsTabList = true };
        // The snapshot's one control.
        private readonly Element _editor = new(isDocument: true) { ControlId = "1", Focused = true };

        public TabbedEditor(string text)
        {
            Root = new(children: [_strip, new Element { Pressed = Press }, _editor]);
            Open(text);
        }

        public Element Root { get; }
        public Element Editor => _editor;
        public int Presses { get; private set; }
        public bool Ignores { get; init; }
        // The window cannot be read to the end.
        public bool Unreadable { get; init; }
        // What a new tab shows.
        public string NewTabText { get; init; } = "";
        // A tab that a late restore brings back as the new one opens.
        public string? Restores { get; init; }
        public IEnumerable<string> Texts => _tabs.Select(tab => tab.Text);

        public void Select(int index)
        {
            foreach (var (tab, _) in _tabs) tab.Selected = false;
            _tabs[index].Tab.Selected = true;
            _editor.Text = _tabs[index].Text;
        }

        private void Press()
        {
            Presses++;
            if (Ignores) return;
            if (Restores is not null) Open(Restores);
            Open(NewTabText);
        }

        public void Open(string text)
        {
            _tabs.Add((new Element { IsTab = true }, text));
            _strip.Children = [.. _tabs.Select(tab => tab.Tab)];
            Select(_tabs.Count - 1);
        }
    }

    private const string NotepadId = "Microsoft.WindowsNotepad_8wekyb3d8bbwe!App";

    private IntPtr AddNotepad(int number) =>
        _desktop.Add(number, "Untitled - Notepad", "notepad", processId: 70, appId: NotepadId);

    private (WindowsCommandExecutor Executor, Func<string, object, Task<JsonElement>> Run) NotepadHost(
        Func<IntPtr, TabbedEditor?> editor, Action start, Action? send = null, Func<bool>? sensitive = null,
        Action<SyntheticInput>? provided = null, Action? reading = null)
    {
        var input = new SyntheticInput(_desktop, sensitive ?? (() => false), send ?? (() => { }))
        {
            Application = "notepad",
        };
        input.Typed = (window, text) =>
        {
            if (editor(window) is { } typedInto) typedInto.Editor.Text = text;
        };
        provided?.Invoke(input);
        var keyboard = new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
            handle => _desktop.Describe(handle)?.Identity, input.Sensitive, events =>
            {
                send?.Invoke();
                return (uint)events.Length;
            }));
        var executor = new WindowsCommandExecutor(keyboard, null, _desktop,
            () => [new InstalledApp("Notepad", NotepadId, true)], input, input, _ => start(),
            openBlankTab: (handle, cancellationToken) =>
            {
                var window = editor(handle);
                return BlankTabs.OpenAsync(
                    () =>
                    {
                        reading?.Invoke();
                        return new FakeTabbedWindow(() => "Untitled - Notepad") { OutOfTime = window?.Unreadable == true };
                    },
                    window?.Root ?? new Element(), _ => Task.CompletedTask, cancellationToken);
            });
        return (executor, async (command, arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments), WindowIdentity: true), CancellationToken.None)));
    }

    [Fact]
    public async Task OpenApp_NewDocument_InARunningAppWithSameTitledWindows_TypesOnlyIntoItsOwnEmptyTab()
    {
        var top = AddNotepad(7);
        AddNotepad(8);
        _desktop.Foreground = _chat;
        TabbedEditor first = new("Dan's text"), second = new("more text");
        var (started, sent) = (0, 0);
        var (_, run) = NotepadHost(handle => handle == top ? first : second, () => started++, () => sent++);

        var opened = await run("open_app", new { app = "Notepad", newDocument = true });
        var windowId = opened.GetProperty("windowId").GetString()!;
        async Task<Func<Task>> Read()
        {
            var snapshotId = (await run("uia_snapshot", new { windowId })).GetProperty("SnapshotId").GetString();
            return () => run("uia_act",
                new { snapshotId, action = "type", elementIndex = 0, text = "hi", confirmed = false });
        }
        await (await Read())();

        Assert.False(opened.TryGetProperty("foreground", out _));
        Assert.Equal((0, 1, 0, 1), (started, first.Presses, second.Presses, sent));
        Assert.Equal(["Dan's text", ""], first.Texts);
        Assert.Equal([top], _desktop.Activations);

        // Dan goes back to his own tab: nothing may be read or typed through the new one's id.
        var type = await Read();
        first.Select(0);
        Assert.Equal("stale", (await Assert.ThrowsAsync<CommandRefusedException>(type)).Code);
        await Assert.ThrowsAsync<CommandRefusedException>(Read);
        Assert.Equal(1, sent);
    }

    [Theory]
    // Nothing happens, the new tab holds text, the window does not come forward, or a restore adds a tab too.
    [InlineData(true, "", true)]
    [InlineData(false, "restored", true)]
    [InlineData(false, "", false)]
    [InlineData(false, "", true, "restored")]
    public async Task OpenApp_NewDocument_WithoutAProvenEmptyTab_HandsOutNoWindow(
        bool ignores, string newTabText, bool comesForward, string? restores = null)
    {
        var top = AddNotepad(7);
        AddNotepad(8);
        _desktop.Foreground = _chat;
        if (!comesForward) _desktop.Activated = _ => { };
        TabbedEditor editor = new("Dan's text") { Ignores = ignores, NewTabText = newTabText, Restores = restores };
        var started = 0;
        var (_, run) = NotepadHost(_ => editor, () => started++);

        var opened = await run("open_app", new { app = "Notepad", newDocument = true });

        Assert.Equal("""{"opened":true,"app":"Notepad","foreground":false}""", opened.GetRawText());
        Assert.Equal((0, comesForward ? 1 : 0), (started, editor.Presses));
    }

    [Theory]
    // A window just opened may hold a restored note, or still be about to restore one into an empty tab.
    [InlineData("restored note")]
    [InlineData("")]
    public async Task OpenApp_NewDocument_InAnAppJustStarted_AlwaysOpensAFreshTab(string restored)
    {
        _desktop.Foreground = _chat;
        TabbedEditor editor = new(restored);
        var (_, run) = NotepadHost(_ => editor, () => _desktop.Foreground = AddNotepad(7));

        var opened = await run("open_app", new { app = "Notepad", newDocument = true });

        Assert.True(opened.TryGetProperty("windowId", out _));
        Assert.Equal(1, editor.Presses);
        Assert.Equal([restored, ""], editor.Texts);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OpenApp_NewDocument_InAWindowThatCannotBeReadToTheEnd_PressesAndStartsNothing(bool running)
    {
        if (running) AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text") { Unreadable = true };
        var started = 0;
        var (_, run) = NotepadHost(_ => editor, () =>
        {
            started++;
            _desktop.Foreground = AddNotepad(7);
        });

        var opened = await run("open_app", new { app = "Notepad", newDocument = true });

        Assert.Equal("""{"opened":true,"app":"Notepad","foreground":false}""", opened.GetRawText());
        Assert.Equal((running ? 0 : 1, 0), (started, editor.Presses));
    }

    [Theory]
    // What happens between the reading and the input itself.
    [InlineData("type", "nothing", true)]
    [InlineData("type_focused", "nothing", true)]
    [InlineData("type", "Dan types", false)]
    [InlineData("type_focused", "Dan types", false)]
    [InlineData("type", "a restore shows its tab", false)]
    [InlineData("type_focused", "a restore shows its tab", false)]
    [InlineData("type", "the editor is replaced", false)]
    [InlineData("type_focused", "focus moves", false)]
    public async Task NewDocument_IsWrittenOnlyWhileItsOwnEditorIsStillEmpty(string action, string meanwhile, bool writes)
    {
        AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text");
        var sent = 0;
        var during = () => { };
        var (_, run) = NotepadHost(_ => editor, () => { }, () => sent++, () =>
        {
            during();
            return false;
        });
        var windowId = (await run("open_app", new { app = "Notepad", newDocument = true }))
            .GetProperty("windowId").GetString()!;
        var write = await Write(run, windowId, action);
        during = meanwhile switch
        {
            "Dan types" => () => editor.Editor.Text = "Dan's words",
            "a restore shows its tab" => () => { if (editor.Texts.Count() == 2) editor.Open("restored"); },
            "the editor is replaced" => () => editor.Editor.ControlId = "2",
            "focus moves" => () => editor.Editor.Focused = false,
            _ => () => { },
        };

        if (writes) await write();
        else Assert.Equal("stale", await Refusal(write));

        Assert.Equal(writes ? 1 : 0, sent);
    }

    [Theory]
    // The editor takes the text whole. One the reading cannot set takes keystrokes. Both are read back.
    [InlineData("type", "1", "mere tekst", true)]
    [InlineData("type", "1", "mere ttttt", false)]
    [InlineData("type_focused", "1", "mere tekst", true)]
    [InlineData("type_focused", "1", "mere ttttt", false)]
    [InlineData("type_focused", "9", "mere tekst", true)]
    [InlineData("type_focused", "9", "mere ttttt", false)]
    public async Task NewDocument_SaysWrittenOnlyWhenItsEditorShowsTheText(
        string action, string editorId, string arrives, bool written)
    {
        AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text");
        editor.Editor.ControlId = editorId;
        var sent = 0;
        SyntheticInput input = null!;
        var (_, run) = NotepadHost(_ => editor, () => { }, () =>
        {
            sent++;
            editor.Editor.Text = arrives;
        }, provided: made => input = made);
        var windowId = (await run("open_app", new { app = "Notepad", newDocument = true }))
            .GetProperty("windowId").GetString()!;
        var snapshotId = (await run("uia_snapshot", new { windowId })).GetProperty("SnapshotId").GetString();
        object arguments = action == "type"
            ? new { snapshotId, action, elementIndex = 0, text = "mere tekst", confirmed = false }
            : new { snapshotId, action, text = "mere tekst" };

        var result = await run("uia_act", arguments);

        Assert.Equal(
            written
                ? $$"""{"acted":true,"action":"{{action}}"}"""
                : $$"""{"acted":true,"action":"{{action}}","written":false}""",
            result.GetRawText());
        Assert.Equal((1, editorId == "1" ? 1 : 0), (sent, input.Values.Count));
        // Whatever arrived, nothing is added to it.
        Assert.Equal("stale", await Refusal(await Write(run, windowId, action)));
        Assert.Equal(1, sent);
    }

    [Theory]
    [InlineData(3, true)]
    [InlineData(100, false)]
    public async Task NewDocument_WaitsShortlyForItsNewTabToTakeTheFocus(int readings, bool writes)
    {
        AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text");
        var sent = 0;
        var (_, run) = NotepadHost(_ => editor, () => { }, () => sent++);
        var windowId = (await run("open_app", new { app = "Notepad", newDocument = true }))
            .GetProperty("windowId").GetString()!;
        var write = await Write(run, windowId, "type_focused");
        editor.Editor.UnfocusedReadings = readings;

        if (writes) await write();
        else Assert.Equal("stale", await Refusal(write));

        Assert.Equal(writes ? 1 : 0, sent);
    }

    [Fact]
    public async Task NewDocument_TakesOneWriteOnly_AndItsDialogsAreLeftAlone()
    {
        var top = AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text");
        var sent = 0;
        SyntheticInput input = null!;
        var (_, run) = NotepadHost(_ => editor, () => { }, () => sent++, provided: made => input = made);
        var windowId = (await run("open_app", new { app = "Notepad", newDocument = true }))
            .GetProperty("windowId").GetString()!;
        async Task Keys(string chord)
        {
            var snapshot = await run("uia_snapshot", new { windowId });
            await run("uia_act", new
            {
                snapshotId = snapshot.GetProperty("SnapshotId").GetString(),
                action = "keys",
                keys = new[] { chord },
                closeIntent = false,
                confirmed = false,
            });
        }

        // Moving around leaves the one write; after it the editor stays as it is, even once emptied again.
        await Keys("Ctrl+End");
        await (await Write(run, windowId, "type"))();
        foreach (var action in new[] { "type", "type_focused" })
        {
            var again = await Write(run, windowId, action);
            Assert.Equal("stale", await Refusal(again));
        }
        Assert.Equal("stale", await Refusal(() => Keys("Ctrl+V")));
        await Keys("Ctrl+S");
        Assert.Equal(3, sent);

        // A file name is typed in Save As as before.
        var dialog = _desktop.Add(9, "Save as", "notepad", processId: 70, appId: NotepadId);
        _desktop.Owners[dialog] = top;
        _desktop.Foreground = dialog;
        input.Seen = _desktop.Describe(dialog)!.Identity;
        await (await Write(run, windowId, "type"))();
        Assert.Equal(4, sent);
    }

    [Fact]
    public async Task NewDocument_TakesSeveralLinesAsOneSetValue_AndNoOtherTargetDoes()
    {
        var top = AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text");
        var sent = 0;
        SyntheticInput input = null!;
        var (_, run) = NotepadHost(_ => editor, () => { }, () => sent++, provided: made => input = made);
        const string lines = "Monday: dentist\nTuesday: report\r\nWednesday: run";
        var windowId = (await run("open_app", new { app = "Notepad", newDocument = true }))
            .GetProperty("windowId").GetString()!;
        async Task<Func<Task>> Type(string action, string text, string? window = null)
        {
            var snapshotId = (await run("uia_snapshot", window is null ? new { } : new { windowId = window }))
                .GetProperty("SnapshotId").GetString();
            object arguments = action == "type"
                ? new { snapshotId, action, elementIndex = 0, text, confirmed = false }
                : new { snapshotId, action, text };
            return () => run("uia_act", arguments);
        }

        // Keystrokes would turn each break into Enter, so type_focused never takes one.
        await Assert.ThrowsAsync<CommandRefusedException>(await Type("type_focused", lines, windowId));
        Assert.Equal(0, sent);

        await (await Type("type", lines, windowId))();
        Assert.Equal(["Monday: dentist\r\nTuesday: report\r\nWednesday: run"], input.Values);
        Assert.Equal("stale", await Refusal(await Type("type", lines, windowId)));

        // A dialog of the document and any other window keep one line.
        var dialog = _desktop.Add(9, "Save as", "notepad", processId: 70, appId: NotepadId);
        _desktop.Owners[dialog] = top;
        _desktop.Foreground = dialog;
        input.Seen = _desktop.Describe(dialog)!.Identity;
        Assert.Equal("blocked", await Refusal(await Type("type", lines)));
        Assert.Equal(1, sent);
    }

    [Theory]
    [InlineData("type", "first\nsecond", true)]
    [InlineData("type", "first\r\nsecond", true)]
    [InlineData("type", "first\tsecond", false)]
    // A card number split over lines is still refused.
    [InlineData("type", "411\n111\n111\n111\n111\n1", false)]
    [InlineData("type_focused", "first\nsecond", false)]
    public void LineBreaksPassOnlyAsAValueThatIsSetWhole(string action, string text, bool valid)
    {
        var snapshotId = Guid.NewGuid().ToString("D");
        object arguments = action == "type"
            ? new { snapshotId, action, elementIndex = 0, text, confirmed = false }
            : new { snapshotId, action, text };

        Assert.Equal(valid, CommandPolicy.IsValid("uia_act", JsonSerializer.SerializeToElement(arguments)));
    }

    [Theory]
    [InlineData("type", "true", false)]
    [InlineData("type", "false", true)]
    [InlineData("type", "\"yes\"", false)]
    [InlineData("click", "true", false)]
    [InlineData("type_focused", "true", false)]
    public void ReplaceFlagAloneCannotSetAWholeValue(string action, string replace, bool valid)
    {
        var id = Guid.NewGuid().ToString("D");
        var rest = action switch
        {
            "type" => "\"elementIndex\":0,\"text\":\"hi\",\"confirmed\":false,",
            "click" => "\"elementIndex\":0,\"confirmed\":false,",
            _ => "\"text\":\"hi\",",
        };
        using var arguments = JsonDocument.Parse(
            $"{{\"snapshotId\":\"{id}\",\"action\":\"{action}\",{rest}\"replace\":{replace}}}");

        Assert.Equal(valid, CommandPolicy.IsValid("uia_act", arguments.RootElement));
    }

    // The code the bridge answers with.
    private static async Task<string?> Refusal(Func<Task> act) => await Record.ExceptionAsync(act) switch
    {
        CommandRefusedException refused => refused.Code,
        UiAutomationRefusedException refused => refused.Code,
        WindowCaptureRefusedException refused => refused.Code,
        var other => other?.ToString(),
    };

    // Reads the window and returns the write that rests on that reading.
    private static async Task<Func<Task>> Write(
        Func<string, object, Task<JsonElement>> run, string windowId, string action)
    {
        var snapshotId = (await run("uia_snapshot", new { windowId })).GetProperty("SnapshotId").GetString();
        object arguments = action == "type"
            ? new { snapshotId, action, elementIndex = 0, text = "hi", confirmed = false }
            : new { snapshotId, action, text = "hi" };
        return () => run("uia_act", arguments);
    }

    [Fact]
    public async Task OpenApp_NewDocument_InAWindowWithoutTabs_StartsTheAppAndHandsOutNoWindow()
    {
        AddNotepad(7);
        _desktop.Foreground = _chat;
        var started = 0;
        var (_, run) = NotepadHost(_ => null, () => started++);

        var opened = await run("open_app", new { app = "Notepad", newDocument = true });

        Assert.False(opened.TryGetProperty("windowId", out _));
        Assert.Equal(1, started);
    }

    [Fact]
    public void OpenApp_TakesNewDocumentOnlyAsABoolean()
    {
        static bool Valid(object arguments) =>
            CommandPolicy.IsValid("open_app", JsonSerializer.SerializeToElement(arguments));

        Assert.True(Valid(new { app = "Notepad", newDocument = true }));
        Assert.True(Valid(new { app = "Notepad", newDocument = false }));
        Assert.False(Valid(new { app = "Notepad", newDocument = "true" }));
        Assert.False(Valid(new { app = "Notepad", newWindow = true }));
        Assert.False(Valid(new { newDocument = true }));
    }

    // One control and one picture of the editor; the input runs through the same guards as the real providers.
    private sealed class SyntheticInput(FakeDesktop desktop, Func<bool> sensitive, Action send)
        : IUiAutomationProvider, IWindowCaptureProvider
    {
        private static readonly WindowIdentity Editor = new(7, 70, 1);
        private readonly FakePointDesktop _pointer = new();

        public Func<bool> Sensitive => sensitive;

        public IntPtr FrontWindow => desktop.Foreground;

        // What happens while the tabs held with a picture are read again.
        public Action? TabCheck { get; set; }

        public List<string?> Values { get; } = [];

        public Action<IntPtr, string>? Typed { get; set; }

        // The window a reading binds to; the real providers take whichever is in front at that moment.
        public WindowIdentity Seen { get; set; } = Editor;

        public string Application { get; set; } = "code";

        // The window's elements, when the test gives it a tab strip.
        public Element? Tabs { get; init; }

        public int Readings { get; private set; }
        public int Checks { get; private set; }

        public UiAutomationView? Observe(CancellationToken cancellationToken)
        {
            Readings++;
            WhileRead();
            return new(Application, "7",
                [new UiAutomationControl("1", "edit", "Editor", true, false, false, false, true, false)], Seen);
        }

        public UiAutomationView? ObserveWindow(CancellationToken cancellationToken)
        {
            Checks++;
            WhileRead();
            return new(Application, "7", [], Seen);
        }

        // What happens while the app is asked for its controls.
        public Action WhileRead { get; set; } = () => { };

        public UiAutomationView? ObserveForInput(CancellationToken cancellationToken) =>
            Observe(cancellationToken)! with { SameTabs = HoldTabs(cancellationToken) };

        // What happens to the window between the reading of its tabs and the end of its picture.
        public Action WhilePictured { get; init; } = () => { };

        // How often the window was searched for its tabs.
        public int Searches { get; private set; }

        private Func<bool>? HoldTabs(CancellationToken cancellationToken)
        {
            Searches++;
            return Tabs is null ? null : ShownTab.Hold(
                new FakeTabbedWindow(() => desktop.Describe(Editor.Handle)?.Title ?? "")
                {
                    IsChromium = Application == "chrome",
                },
                Tabs, cancellationToken);
        }

        public void Act(UiAutomationControl control, UiAutomationAction action, string? value,
            WindowIdentity target, CancellationToken cancellationToken, Action? stillTargeted = null)
        {
            // Stands for the time the app takes to hand out the control.
            _ = sensitive();
            InputGuard.Run(target, () => desktop.Foreground, handle => desktop.Describe(handle)?.Identity, () =>
            {
                Values.Add(value);
                if (action == UiAutomationAction.Type) Typed?.Invoke(target.Handle, value!);
                send();
            }, cancellationToken, stillTargeted);
        }

        public Color Icon { get; set; } = Color.Green;
        public Color Clock { get; set; } = Color.Blue;
        public bool DuplicateLabels { get; init; }
        public bool Dense { get; init; }
        public bool Selection { get; set; }
        // Where the written field sits, for the tests that run the real provider's Notepad rule.
        internal FieldPlace? Field { get; set; }
        // What happens while the app is asked what its field holds.
        public Action<string> Asked { get; set; } = _ => { };
        public bool HasSelection()
        {
            Asked("selection");
            return Selection && Field?.IsFileNameBox != true;
        }
        public string CurrentText { get; set; } = "";
        public bool HasExactValue(UiAutomationControl control, string expectedHash)
        {
            Asked("exact value");
            return !Selection && HashOf(CurrentText) == expectedHash;
        }
        public bool ExistingText { get; set; }
        public bool HoldsText(UiAutomationControl control)
        {
            Asked("holds text");
            return Field is { } field
                ? WindowsUiAutomationProvider.HoldsPlainText(CurrentText, () => field)
                : ExistingText || Selection;
        }
        public WindowCaptureFrame? Capture(CancellationToken cancellationToken, bool withText = false) =>
            Picture(() => HoldTabs(cancellationToken), withText);

        public WindowCaptureFrame? Recapture(Func<bool>? heldTabs, int width, int height,
            CancellationToken cancellationToken) =>
            Picture(() => heldTabs ?? HoldTabs(cancellationToken), withText: false);

        // Every picture's bytes handed out, to see that they are cleared.
        public List<byte[]> Pictures { get; } = [];

        private WindowCaptureFrame Picture(Func<Func<bool>?> holdTabs, bool withText)
        {
            using var picture = new Bitmap(400, 300);
            using var png = new MemoryStream();
            picture.SetPixel(12, 21, Icon);
            picture.SetPixel(399, 299, Icon);
            picture.SetPixel(320, 55, Clock);
            picture.Save(png, ImageFormat.Png);
            // The window and its picture are fixed before the app is asked for anything that can take long.
            var (seen, bytes) = (Seen, png.ToArray());
            Pictures.Add(bytes);
            var held = WindowCaptureExecutor.PictureWithTabs(holdTabs, WhilePictured);
            if (TabCheck is { } check)
            {
                var tabs = held;
                held = () => { check(); return tabs?.Invoke() != false; };
            }
            return new WindowCaptureFrame(Application, seen.Handle.ToString(), 100, 200, 800, 600, 400, 300,
                bytes, seen, held, _pointer.LastInput,
                withText && Dense ? [.. Enumerable.Range(0, 100).Select(i => new WindowTextWord("X", i, 230, i, 5, 1)),
                    new("7", 100, 5, 15, 10, 10), new("3", 101, 45, 15, 10, 10)] :
                withText && DuplicateLabels ? [new("7", 0, 5, 15, 10, 10), new("7", 1, 45, 15, 10, 10)] : null);
        }

        public void ActAt(WindowCaptureFrame frame, int x, int y, WindowPointAction action,
            CancellationToken cancellationToken, Action? stillTargeted = null) => WindowCaptureExecutor.SendAt(
            frame, x, y, sensitive, _pointer, send, cancellationToken, stillTargeted);

        // Dan's mouse and keyboard, as the pointer checks read them.
        public void UseMouse() => _pointer.LastInput++;

        // Another window comes to the front, to be read and clicked.
        public void Front(WindowIdentity window)
        {
            Seen = _pointer.Target = window;
            _pointer.Foreground = window.Handle;
            _pointer.Hit = () => window.Handle;
        }

        public (WindowCaptureFrame Frame, IReadOnlyList<WindowTextWord> Words)? ReadText(
            CancellationToken cancellationToken) => (Picture(() => HoldTabs(cancellationToken), withText: false),
            [new WindowTextWord("Gem", 0, 40, 20, 30, 10), new WindowTextWord(new string('x', 80), 1, 0, 40, 200, 10)]);
    }

    [Theory]
    [InlineData(10, true)]
    [InlineData(50, false)]
    public async Task LabelOutsidePreview_IsCheckedAgainstTheSameImage(int x, bool allowed)
    {
        _desktop.Foreground = _desktop.Add(7, "Editor", "editor", processId: 70);
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++) { Dense = true };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        Task<object> Run(string command, object arguments) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)), CancellationToken.None);
        var frame = JsonSerializer.SerializeToElement(await Run("window_capture", new { withText = true }));
        var snapshotId = frame.GetProperty("SnapshotId").GetString();
        Assert.Equal(100, frame.GetProperty("Words").GetArrayLength());
        Task<object> Click() => Run("click_point", new { snapshotId, x, y = 20, confirmed = false, expectedLabel = "7" });
        if (allowed) await Click();
        else Assert.Equal("stale", (await Assert.ThrowsAsync<WindowCaptureRefusedException>(Click)).Code);
        Assert.Equal(allowed ? 1 : 0, sent);
    }

    private static string HashOf(string value) => Convert.ToHexString(
        System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(value))).ToLowerInvariant();

    // A file dialog preselects its name box. Dan's document in a plain Edit, another field of a dialog and a
    // look-alike that no window of Notepad owns stay protected.
    [Theory]
    [InlineData("Untitled", "FileNameControlHost", "#32770", 70u, true)]
    [InlineData("*.txt", "FileNameControlHost", "#32770", 70u, true)]
    [InlineData("Dan's text", "", "Notepad", 0u, false)]
    [InlineData("Dan's text", "", "#32770", 70u, false)]
    [InlineData("*.txt", "FileNameControlHost", "#32770", 0u, false)]
    [InlineData("*.txt", "FileNameControlHost", "#32770", 80u, false)]
    public async Task Notepad_OnlyTheNameBoxOfAnOwnedFileDialogIsReplaced(
        string value, string container, string windowClass, uint ownerProcess, bool allowed)
    {
        _desktop.Foreground = _desktop.Add(7, "Notes", "notepad", processId: 70);
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++)
        {
            Application = "notepad", CurrentText = value, Selection = true,
            Field = new FieldPlace(container, windowClass, 70, ownerProcess),
        };
        var keyboard = new WindowsKeyboardProvider(() => _desktop.Foreground, h => _desktop.Describe(h)?.Identity,
            () => false, events => { sent++; return (uint)events.Length; });
        var executor = new WindowsCommandExecutor(new KeyboardExecutor(keyboard), null, _desktop, uiAutomation: input);
        Task<object> Run(string command, object args) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(args)), CancellationToken.None);
        foreach (var action in new[] { "type", "type_focused" })
        {
            var snapshotId = JsonSerializer.SerializeToElement(await Run("uia_snapshot", new { }))
                .GetProperty("SnapshotId").GetString();
            object request = action == "type"
                ? new { snapshotId, action, elementIndex = 0, text = "report.txt", confirmed = false }
                : new { snapshotId, action, text = "report.txt" };
            if (allowed) await Run("uia_act", request);
            else Assert.Equal("has_text",
                (await Assert.ThrowsAsync<UiAutomationRefusedException>(() => Run("uia_act", request))).Code);
        }
        Assert.Equal(allowed ? 2 : 0, sent);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public void Notepad_DifferentFocusOrSelectionDuringValueReadRefusesTheOriginalEditor(bool move, bool select)
    {
        var focusedControl = 1;
        var selected = false;
        var matched = WindowsUiAutomationProvider.MatchesEditor(HashOf("first"),
            () => focusedControl == 1, () => !selected, () =>
            {
                if (move) focusedControl = 2;  // A second editor in the same foreground window.
                selected = select;
                return "first";
            });
        Assert.False(matched);
    }

    [Theory]
    [InlineData("first", false, true)]
    [InlineData("first ", false, false)]
    [InlineData("before first after", false, false)]
    [InlineData("first first", false, false)]
    [InlineData("second", false, false)]
    [InlineData("first", true, false)]
    public async Task Notepad_OnlyTheExactUnselectedValueAtInputCanBeReplaced(string now, bool selected, bool allowed)
    {
        _desktop.Foreground = _desktop.Add(7, "Notes", "notepad", processId: 70);
        SyntheticInput? input = null;
        input = new SyntheticInput(_desktop, () =>
        {
            input!.CurrentText = now;
            input.Selection = selected;
            return false;
        }, () => { }) { Application = "notepad", CurrentText = "first", ExistingText = true };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input);
        Task<object> Run(string command, object args) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(args)), CancellationToken.None);
        var snapshotId = JsonSerializer.SerializeToElement(await Run("uia_snapshot", new { })).GetProperty("SnapshotId").GetString();
        Task<object> Write() => Run("uia_act", new { snapshotId, elementIndex = 0, action = "type",
            text = "next", confirmed = true, replace = true, expectedValueHash = HashOf("first") });
        if (allowed)
        {
            await Write();
            Assert.Equal("next", Assert.Single(input.Values));
            await Assert.ThrowsAsync<UiAutomationRefusedException>(Write);
            Assert.Single(input.Values);
        }
        else
        {
            Assert.Equal("has_text", (await Assert.ThrowsAsync<UiAutomationRefusedException>(Write)).Code);
            Assert.Empty(input.Values);
        }
    }

    [Theory]
    [InlineData("type_focused", false, false, true)]
    [InlineData("type_focused", true, false, false)]
    [InlineData("type_focused", true, true, false)]
    [InlineData("Delete", true, false, false)]
    [InlineData("Backspace", false, false, false)]
    [InlineData("Ctrl+X", true, false, false)]
    [InlineData("Ctrl+A", false, false, true)]
    [InlineData("Ctrl+A,Delete", false, false, false)]
    public async Task Notepad_SelectionAtDispatchControlsReplacement(string action, bool selection, bool replace, bool allowed)
    {
        _desktop.Foreground = _desktop.Add(7, "Notes", "notepad", processId: 70);
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++) { Application = "notepad" };
        var keyboard = new WindowsKeyboardProvider(() => _desktop.Foreground, h => _desktop.Describe(h)?.Identity,
            () => { input.Selection = selection; return false; }, events => { sent++; return (uint)events.Length; });
        var executor = new WindowsCommandExecutor(new KeyboardExecutor(keyboard), null, _desktop, uiAutomation: input);
        Task<object> Run(string command, object args) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(args)), CancellationToken.None);
        var snapshotId = JsonSerializer.SerializeToElement(await Run("uia_snapshot", new { })).GetProperty("SnapshotId").GetString();
        object request = action != "type_focused"
            ? new { snapshotId, action = "keys", keys = action.Split(','), confirmed = true, closeIntent = false }
            : replace ? new { snapshotId, action, text = "hello", replaceSelection = true }
            : new { snapshotId, action, text = "hello" };
        if (replace) await Assert.ThrowsAsync<CommandRefusedException>(() => Run("uia_act", request));
        else if (allowed) await Run("uia_act", request);
        else Assert.Equal("has_text", (await Assert.ThrowsAsync<UiAutomationRefusedException>(() => Run("uia_act", request))).Code);
        Assert.Equal(allowed ? 1 : 0, sent);
    }

    [Fact]
    public async Task Notepad_ChangingInputMethodsCannotReplaceTheFirstWrite()
    {
        _desktop.Foreground = _desktop.Add(7, "Draft", "notepad", processId: 70);
        var presses = 0;
        var input = new SyntheticInput(_desktop, () => false, () => { }) { Application = "notepad" };
        var keyboard = new WindowsKeyboardProvider(() => _desktop.Foreground, h => _desktop.Describe(h)?.Identity,
            input.Sensitive, events => { presses++; input.Selection = true; return (uint)events.Length; });
        var executor = new WindowsCommandExecutor(new KeyboardExecutor(keyboard), null, _desktop, uiAutomation: input);
        Task<object> Run(string command, object args) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(args)), CancellationToken.None);
        async Task<string> Snapshot() =>
            JsonSerializer.SerializeToElement(await Run("uia_snapshot", new { })).GetProperty("SnapshotId").GetString()!;
        await Run("uia_act", new { snapshotId = await Snapshot(), action = "type", text = "first", elementIndex = 0, confirmed = false });
        input.ExistingText = true;
        var attempt = new { snapshotId = await Snapshot(), action = "type", text = "second", elementIndex = 0, confirmed = true };
        Assert.Equal("has_text", (await Assert.ThrowsAsync<UiAutomationRefusedException>(() => Run("uia_act", attempt))).Code);
        await Run("uia_act", new { snapshotId = await Snapshot(), action = "keys", keys = new[] { "Ctrl+A" }, confirmed = true, closeIntent = false });
        var focused = new { snapshotId = await Snapshot(), action = "type_focused", text = "second" };
        Assert.Equal("has_text", (await Assert.ThrowsAsync<UiAutomationRefusedException>(() => Run("uia_act", focused))).Code);
        Assert.Equal("first", Assert.Single(input.Values));
        Assert.Equal(1, presses);
    }

    [Fact]
    public async Task LegacyCaptureKeepsItsShapeWhilePairedCaptureReportsUnavailableText()
    {
        _desktop.Foreground = _desktop.Add(7, "Editor", "editor", processId: 70);
        var input = new SyntheticInput(_desktop, () => false, () => { });
        var executor = new WindowsCommandExecutor(null, null, _desktop, capture: input);
        async Task<JsonElement> Capture(object args)
        {
            var id = Guid.NewGuid().ToString();
            var cmd = new BridgeCommand(id, "command", "window_capture", JsonSerializer.SerializeToElement(args));
            var answer = await executor.ExecuteAsync(cmd, CancellationToken.None);
            using var body = JsonDocument.Parse(BridgeProtocol.Success(id, answer));
            Assert.False(body.RootElement.TryGetProperty("userInput", out _));
            return body.RootElement.GetProperty("result").Clone();
        }
        var legacy = await Capture(new { });
        Assert.Equal(5, legacy.EnumerateObject().Count());
        Assert.False(legacy.TryGetProperty("words", out _));
        var paired = await Capture(new { withText = true });
        Assert.Equal("unavailable", paired.GetProperty("ocr").GetString());
        Assert.Empty(paired.GetProperty("words").EnumerateArray());
    }

    [Fact]
    public void VisionCapture_MaximumPictureAndEscapedWordsFitTheBridge()
    {
        var png = new byte[750_000];
        Array.Fill(png, (byte)0xfb);
        var words = Enumerable.Repeat(new WindowTextWord(new string('ø', 64), 1999, 1279, 719, 1, 1), 100).ToArray();
        var frame = new WindowCaptureResult(Guid.NewGuid().ToString(), "editor", 1280, 720, png, words);
        using var reply = JsonDocument.Parse(BridgeProtocol.Success(Guid.NewGuid().ToString(), frame));
        var result = reply.RootElement.GetProperty("result");
        Assert.Equal(png, result.GetProperty("png").GetBytesFromBase64());
        Assert.Equal(100, result.GetProperty("words").GetArrayLength());
    }

    [Theory]
    [InlineData("nothing", 1, null)]
    [InlineData("switched before the click", 1, "stale")]
    [InlineData("switched back during the second picture", 1, "stale")]
    [InlineData("switched during the second picture", 1, "stale")]
    [InlineData("stopped during the second picture", 1, null)]
    // Nothing was held, so the window is looked at again as before.
    [InlineData("no tabs", 2, null)]
    public async Task VisionClick_ChecksItsSecondPictureAgainstTheTabsTheFirstOneHeld(
        string change, int searches, string? refusal)
    {
        _desktop.Foreground = _desktop.Add(7, "Editor", "editor", processId: 70);
        Element first = new() { IsTab = true, Selected = true }, second = new() { IsTab = true };
        var sent = 0;
        var during = () => { };
        var input = new SyntheticInput(_desktop, () => false, () => sent++)
        {
            Tabs = change == "no tabs" ? null : new(children: [first, second]), Application = "chrome",
            WhilePictured = () => during(),
        };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        using var stop = new CancellationTokenSource();
        Task<object> Run(string command, object arguments) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)), stop.Token);
        var snapshotId = JsonSerializer.SerializeToElement(await Run("window_capture", new { withText = true }))
            .GetProperty("SnapshotId").GetString();
        void Switch() => (first.Selected, second.Selected) = (false, true);
        if (change == "switched before the click") Switch();
        else if (change == "switched back during the second picture")
        {
            Switch();
            during = () => (first.Selected, second.Selected) = (true, false);
        }
        else if (change == "switched during the second picture") during = Switch;
        else if (change == "stopped during the second picture") during = stop.Cancel;

        var ended = await Record.ExceptionAsync(
            () => Run("click_point", new { snapshotId, x = 10, y = 20, confirmed = false }));

        if (change == "stopped during the second picture") Assert.IsAssignableFrom<OperationCanceledException>(ended);
        else Assert.Equal(refusal, (ended as WindowCaptureRefusedException)?.Code);
        Assert.Equal((searches, ended is null ? 1 : 0), (input.Searches, sent));
    }

    [Theory]
    [InlineData("icons")]
    [InlineData("edge swapped")]
    [InlineData("edge unchanged")]
    [InlineData("identical names")]
    [InlineData("mouse")]
    [InlineData("tab")]
    [InlineData("unchanged")]
    [InlineData("clock")]
    public async Task VisionClick_KeepsTheOriginalPixelsInputAndTab(string change)
    {
        _desktop.Foreground = _desktop.Add(7, "Editor", "editor", processId: 70);
        Element first = new() { IsTab = true, Selected = true }, second = new() { IsTab = true };
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++)
        {
            Tabs = new(children: [first, second]), Application = "chrome", DuplicateLabels = change == "identical names",
        };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        Task<object> Run(string command, object arguments) => executor.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)), CancellationToken.None);
        var frame = JsonSerializer.SerializeToElement(await Run("window_capture", new { withText = true }));
        var snapshotId = frame.GetProperty("SnapshotId").GetString();
        Assert.Equal(input.DuplicateLabels ? 2 : 0, frame.GetProperty("Words").GetArrayLength());
        var edge = change.StartsWith("edge", StringComparison.Ordinal);
        Task<object> Click() => Run("click_point", new { snapshotId, x = edge ? 399 : 10, y = edge ? 299 : 20, confirmed = false });
        if (change == "clock") input.Clock = Color.Red;
        if (change is "unchanged" or "edge unchanged" or "clock")
        {
            await Click();
            Assert.Equal(1, sent);
            return;
        }
        if (change == "tab") (first.Selected, second.Selected) = (false, true);
        else if (change == "mouse") input.UseMouse();
        else input.Icon = Color.Red;
        Assert.Equal("stale", (await Assert.ThrowsAsync<WindowCaptureRefusedException>(Click)).Code);
        Assert.Equal(0, sent);
    }

    // Whatever was read of the window, a later click is compared with that picture.
    [Theory]
    [InlineData("window_capture", "unchanged", null)]
    [InlineData("window_capture", "replaced", "stale")]
    [InlineData("window_capture", "elsewhere", null)]
    [InlineData("window_capture with text", "unchanged", null)]
    [InlineData("window_capture with text", "replaced", "stale")]
    [InlineData("window_capture with text", "elsewhere", null)]
    [InlineData("window_text", "unchanged", null)]
    [InlineData("window_text", "replaced", "stale")]
    [InlineData("window_text", "elsewhere", null)]
    [InlineData("window_text", "stopped", "cancelled")]
    public async Task ClickPoint_IsRefusedOnceWhatWasReadThereIsReplaced(string read, string change, string? refusal)
    {
        _desktop.Foreground = _desktop.Add(7, "Editor", "editor", processId: 70);
        var sent = 0;
        using var stop = new CancellationTokenSource();
        var during = () => { };
        var input = new SyntheticInput(_desktop, () => false, () => sent++) { WhilePictured = () => during() };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments)), stop.Token));
        var picture = read == "window_text"
            ? await Run("window_text", new { })
            : await Run("window_capture", read.EndsWith("text") ? new { withText = true } : new { });
        var snapshotId = picture.GetProperty("SnapshotId").GetString();
        if (change == "replaced") input.Icon = Color.Red;
        if (change == "elsewhere") input.Clock = Color.Red;
        if (change == "stopped") during = stop.Cancel;

        var ended = await Record.ExceptionAsync(
            () => Run("click_point", new { snapshotId, x = 10, y = 20, confirmed = false }));

        if (refusal == "cancelled") Assert.IsAssignableFrom<OperationCanceledException>(ended);
        else Assert.Equal(refusal, (ended as WindowCaptureRefusedException)?.Code);
        Assert.Equal(refusal is null ? 1 : 0, sent);
        // Neither picture is kept, however the click ended. A stopped one is let go by the thread still reading it.
        Assert.Equal(2, input.Pictures.Count);
        Assert.True(SpinWait.SpinUntil(() => input.Pictures.All(bytes => bytes.All(value => value == 0)),
            TimeSpan.FromSeconds(5)));
    }

    // A frozen app is read only to look: Stop ends the command, the next window is served, and what the frozen one
    // says later publishes and sends nothing.
    [Theory]
    [InlineData("picture")]
    [InlineData("words")]
    [InlineData("comparison")]
    [InlineData("before input")]
    public async Task StopLeavesAFrozenAppsPictureOrTabCheckBehind(string stalled)
    {
        var frozenApp = _desktop.Add(7, "Frozen", "editor", processId: 70);
        var healthy = _desktop.Add(8, "Healthy", "editor", processId: 80);
        _desktop.Foreground = frozenApp;
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var left = new ManualResetEventSlim();
        var frozen = false;
        void Stall()
        {
            if (!Volatile.Read(ref frozen)) return;
            entered.Set();
            release.Wait();
            left.Set();
        }
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++)
        {
            WhilePictured = () => { if (stalled != "before input") Stall(); },
        };
        if (stalled == "before input") input.TabCheck = Stall;
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        async Task<JsonElement> Run(string command, object arguments, CancellationToken stop = default) =>
            JsonSerializer.SerializeToElement(await executor.ExecuteAsync(
                new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)), stop));
        Task<JsonElement> Point(string command, JsonElement read, CancellationToken stop = default) => Run(command,
            command == "click_point"
                ? new { snapshotId = read.GetProperty("SnapshotId").GetString(), x = 10, y = 20, confirmed = false }
                : new { snapshotId = read.GetProperty("SnapshotId").GetString(), x = 10, y = 20, direction = "down" },
            stop);
        // The command runs away from the test's thread, as the frozen app would hold it.
        async Task Stopped(Func<CancellationToken, Task<JsonElement>> command)
        {
            using var stop = new CancellationTokenSource();
            var running = Task.Run(() => command(stop.Token));
            if (!entered.IsSet) Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
            stop.CancelAfter(50);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running.WaitAsync(TimeSpan.FromSeconds(5)));
        }

        var earlier = stalled is "comparison" or "before input" ? await Run("window_capture", new { }) : default;
        frozen = true;
        if (stalled == "comparison") await Stopped(stop => Point("click_point", earlier, stop));
        else if (stalled == "before input") await Stopped(stop => Point("scroll_point", earlier, stop));
        else
        {
            var read = stalled == "words" ? "window_text" : "window_capture";
            await Stopped(stop => Run(read, new { }, stop));
            // Asked again while still frozen, it is waited for, not read a second time.
            var readings = input.Pictures.Count;
            await Stopped(stop => Run(read, new { }, stop));
            Assert.Equal(readings, input.Pictures.Count);
        }
        frozen = false;

        _desktop.Foreground = healthy;
        input.Front(_desktop.Describe(healthy)!.Identity);
        await Point("click_point", await Run("window_capture", new { }));
        var next = await Run("window_capture", new { });
        release.Set();
        Assert.True(left.Wait(TimeSpan.FromSeconds(5)));
        Assert.True(SpinWait.SpinUntil(() => input.Pictures.All(bytes => bytes.All(value => value == 0)),
            TimeSpan.FromSeconds(5)));
        await Point("click_point", next);

        // Only the healthy window's two clicks.
        Assert.Equal(2, sent);
    }

    // Every channel random, with fully transparent pixels that still carry colour among them.
    private static Bitmap Noise(int width, int height)
    {
        var bitmap = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        var data = bitmap.LockBits(new Rectangle(System.Drawing.Point.Empty, bitmap.Size), ImageLockMode.WriteOnly,
            PixelFormat.Format32bppArgb);
        var bytes = new byte[data.Stride * height];
        new Random(width * 31 + height).NextBytes(bytes);
        for (var alpha = 3; alpha < bytes.Length; alpha += 20) bytes[alpha] = 0;
        Marshal.Copy(bytes, 0, data.Scan0, bytes.Length);
        bitmap.UnlockBits(data);
        return bitmap;
    }

    private static byte[] Pixels(Bitmap bitmap)
    {
        var data = bitmap.LockBits(new Rectangle(System.Drawing.Point.Empty, bitmap.Size), ImageLockMode.ReadOnly,
            PixelFormat.Format32bppArgb);
        var bytes = new byte[data.Stride * data.Height];
        Marshal.Copy(data.Scan0, bytes, 0, bytes.Length);
        bitmap.UnlockBits(data);
        return bytes;
    }

    // The second picture is compared from its pixels, which its PNG would have given back unchanged.
    [Theory]
    [InlineData(1, 1, 1, 1)]
    [InlineData(17, 33, 17, 33)]
    [InlineData(301, 199, 151, 99)]
    [InlineData(1921, 1083, 1277, 719)]
    public void AScaledPictureHasTheSamePixelsAsItsPng(int width, int height, int toWidth, int toHeight)
    {
        using var source = Noise(width, height);
        using var scaled = WindowsCommandExecutor.Scaled(source, toWidth, toHeight);
        using var stream = new MemoryStream(WindowsCommandExecutor.ScaledPng(source, toWidth, toHeight));
        using var decoded = new Bitmap(stream);
        Assert.Equal(Pixels(scaled), Pixels(decoded));
    }

    // A change of one pixel, at the edges of the tiles compared around the point, decides the same either way.
    [Theory]
    [InlineData(50, 40, -1, -1, true)]
    [InlineData(50, 40, 50, 40, false)]
    [InlineData(50, 40, 32, 16, false)]
    [InlineData(50, 40, 31, 40, true)]
    [InlineData(50, 40, 79, 63, false)]
    [InlineData(50, 40, 80, 40, true)]
    [InlineData(100, 66, 100, 66, false)]
    [InlineData(100, 66, 79, 66, true)]
    [InlineData(0, 0, 31, 31, false)]
    [InlineData(0, 0, 32, 0, true)]
    public void PixelsHandedOverDecideAClickAsTheirPngWould(int x, int y, int changedX, int changedY, bool sends)
    {
        using var first = Noise(101, 67);
        using var second = (Bitmap)first.Clone();
        if (changedX >= 0)
        {
            // Only the alpha differs, the hardest difference to keep.
            var colour = second.GetPixel(changedX, changedY);
            second.SetPixel(changedX, changedY, Color.FromArgb((colour.A + 1) % 256, colour));
        }
        foreach (var asPixels in new[] { false, true })
        {
            var provider = new TwoPictures(first, second, asPixels);
            var executor = new WindowCaptureExecutor(provider);
            var id = executor.Capture(default).SnapshotId;

            var ended = Record.Exception(() => executor.ActAt(id, x, y, WindowPointAction.Click, default));

            Assert.Equal(sends ? null : "stale", (ended as WindowCaptureRefusedException)?.Code);
            Assert.Equal(sends ? 1 : 0, provider.Sent);
            if (asPixels) Assert.True(Disposed(provider.Handed!));
        }
    }

    [Fact]
    public void AStoppedComparisonStillLetsGoOfThePixels()
    {
        using var picture = Noise(101, 67);
        using var stop = new CancellationTokenSource();
        var provider = new TwoPictures(picture, picture, asPixels: true) { Recaptured = stop.Cancel };
        var executor = new WindowCaptureExecutor(provider);
        var id = executor.Capture(default).SnapshotId;

        Assert.ThrowsAny<OperationCanceledException>(
            () => executor.ActAt(id, 50, 40, WindowPointAction.Click, stop.Token));

        Assert.Equal(0, provider.Sent);
        Assert.True(SpinWait.SpinUntil(() => provider.Handed is { } handed && Disposed(handed),
            TimeSpan.FromSeconds(5)));
    }

    private static bool Disposed(Bitmap bitmap)
    {
        try
        {
            _ = bitmap.Width;
            return false;
        }
        catch (ArgumentException) { return true; }
        // Still being compared on another thread.
        catch (InvalidOperationException) { return false; }
    }

    private sealed class TwoPictures(Bitmap first, Bitmap second, bool asPixels) : IWindowCaptureProvider
    {
        public Bitmap? Handed { get; private set; }
        public int Sent { get; private set; }
        public Action Recaptured { get; init; } = () => { };

        public WindowCaptureFrame? Capture(CancellationToken cancellationToken, bool withText = false) =>
            Frame(Png(first), null);

        public WindowCaptureFrame? Recapture(Func<bool>? heldTabs, int width, int height,
            CancellationToken cancellationToken)
        {
            Recaptured();
            return asPixels ? Frame([], Handed = (Bitmap)second.Clone()) : Frame(Png(second), null);
        }

        public (WindowCaptureFrame Frame, IReadOnlyList<WindowTextWord> Words)? ReadText(
            CancellationToken cancellationToken) => null;

        public void ActAt(WindowCaptureFrame frame, int x, int y, WindowPointAction action,
            CancellationToken cancellationToken, Action? stillTargeted = null) => Sent++;

        private static byte[] Png(Bitmap bitmap)
        {
            using var stream = new MemoryStream();
            bitmap.Save(stream, ImageFormat.Png);
            return stream.ToArray();
        }

        private WindowCaptureFrame Frame(byte[] png, Bitmap? picture) => new(
            "editor", "7", 0, 0, first.Width, first.Height, first.Width, first.Height, png,
            new WindowIdentity(7, 70, 1), Picture: picture);
    }

    // A frozen app holds one of these looks before input. Stop ends the command, another app is served, and the late
    // answer types nothing, there or anywhere.
    [Theory]
    [InlineData("secret field")]
    [InlineData("secret field at input")]
    [InlineData("selection")]
    [InlineData("holds text")]
    [InlineData("exact value")]
    public async Task StopLeavesAFrozenAppsInputChecksBehind(string stalled)
    {
        var frozenApp = _desktop.Add(7, "Frozen", "notepad", processId: 70);
        var healthy = _desktop.Add(8, "Healthy", "notepad", processId: 80);
        _desktop.Foreground = frozenApp;
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var left = new ManualResetEventSlim();
        var frozen = false;
        void Stall()
        {
            if (!Volatile.Read(ref frozen)) return;
            entered.Set();
            release.Wait();
            left.Set();
        }
        var sent = 0;
        var looks = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++)
        {
            Application = "notepad", CurrentText = "first",
            Asked = look => { if (look == stalled) Stall(); },
        };
        var keyboard = new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
            handle => _desktop.Describe(handle)?.Identity, () =>
            {
                if (stalled == (++looks == 1 ? "secret field" : "secret field at input")) Stall();
                return false;
            }, events => { sent++; return (uint)events.Length; }));
        var executor = new WindowsCommandExecutor(keyboard, null, _desktop, uiAutomation: input);
        async Task<JsonElement> Run(string command, object arguments, CancellationToken stop = default) =>
            JsonSerializer.SerializeToElement(await executor.ExecuteAsync(
                new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)), stop));
        async Task<string> Snapshot() => (await Run("uia_snapshot", new { })).GetProperty("SnapshotId").GetString()!;
        Task<JsonElement> Enter(string snapshotId, CancellationToken stop = default) => Run("uia_act",
            new { snapshotId, action = "keys", keys = new[] { "Enter" }, closeIntent = false, confirmed = true }, stop);

        var earlier = await Snapshot();
        object request = stalled switch
        {
            "holds text" => new { snapshotId = earlier, action = "type", elementIndex = 0, text = "hi", confirmed = false },
            "exact value" => new { snapshotId = earlier, action = "type", elementIndex = 0, text = "next",
                confirmed = true, replace = true, expectedValueHash = HashOf("first") },
            "selection" => new { snapshotId = earlier, action = "type_focused", text = "hi" },
            _ => new { snapshotId = earlier, action = "keys", keys = new[] { "Enter" }, closeIntent = false,
                confirmed = true },
        };
        frozen = true;
        using (var stop = new CancellationTokenSource())
        {
            var running = Task.Run(() => Run("uia_act", request, stop.Token));
            Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
            stop.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running.WaitAsync(TimeSpan.FromSeconds(5)));
        }
        frozen = false;

        _desktop.Foreground = healthy;
        input.Front(_desktop.Describe(healthy)!.Identity);
        await Enter(await Snapshot());
        var held = await Snapshot();
        release.Set();
        Assert.True(left.Wait(TimeSpan.FromSeconds(5)));
        await Enter(held);

        // Only the healthy app's two key presses.
        Assert.Equal(2, sent);
    }

    // The same for the new document's own looks at its editor. A read-back that is stopped leaves what was sent
    // unproven, and is answered rather than left waiting.
    [Theory]
    [InlineData("blank check")]
    [InlineData("read back")]
    public async Task StopLeavesAFrozenNewDocumentsReadingBehind(string stalled)
    {
        AddNotepad(7);
        _desktop.Foreground = _chat;
        TabbedEditor editor = new("Dan's text");
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        var (frozen, sent) = (false, 0);
        var (executor, run) = NotepadHost(_ => editor, () => { }, () => sent++, reading: () =>
        {
            if (!Volatile.Read(ref frozen) || stalled == "read back" && sent == 0) return;
            entered.Set();
            release.Wait();
        });
        var windowId = (await run("open_app", new { app = "Notepad", newDocument = true }))
            .GetProperty("windowId").GetString();
        var snapshotId = (await run("uia_snapshot", new { windowId })).GetProperty("SnapshotId").GetString();
        frozen = true;
        using var stop = new CancellationTokenSource();
        var running = Task.Run(() => executor.ExecuteAsync(new BridgeCommand("1", "command", "uia_act",
            JsonSerializer.SerializeToElement(new { snapshotId, action = "type", elementIndex = 0, text = "hi",
                confirmed = false })), stop.Token));
        Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
        stop.Cancel();

        if (stalled == "read back")
        {
            var reply = JsonSerializer.SerializeToElement(await running.WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.True(reply.GetProperty("acted").GetBoolean());
            Assert.False(reply.GetProperty("written").GetBoolean());
        }
        else
        {
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running.WaitAsync(TimeSpan.FromSeconds(5)));
        }
        release.Set();
        frozen = false;

        Assert.Equal(stalled == "read back" ? 1 : 0, sent);
    }

    [Fact]
    public async Task StopWhileANewTabIsLookedForPressesNothing()
    {
        TabbedEditor editor = new("Dan's text");
        using var entered = new ManualResetEventSlim();
        using var release = new ManualResetEventSlim();
        using var stop = new CancellationTokenSource();

        var opening = Task.Run(() => BlankTabs.OpenAsync(() =>
            {
                entered.Set();
                release.Wait();
                return new FakeTabbedWindow(() => "Untitled - Notepad");
            }, editor.Root, _ => Task.CompletedTask, stop.Token, new StoppableReads(), 7));
        Assert.True(entered.Wait(TimeSpan.FromSeconds(5)));
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => opening.WaitAsync(TimeSpan.FromSeconds(5)));
        release.Set();
        await Task.Delay(100);

        Assert.Equal(0, editor.Presses);
    }

    [Fact]
    public async Task ScrollPoint_TakesASecondPictureOnlyAfterAPictureWithWords()
    {
        _desktop.Foreground = _desktop.Add(7, "Editor", "editor", processId: 70);
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++);
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments)), CancellationToken.None));
        Task<JsonElement> Scroll(JsonElement read) => Run("scroll_point",
            new { snapshotId = read.GetProperty("SnapshotId").GetString(), x = 10, y = 20, direction = "down" });

        await Scroll(await Run("window_capture", new { }));
        await Scroll(await Run("window_text", new { }));
        Assert.Equal((2, 2), (sent, input.Pictures.Count));
    }

    [Fact]
    public async Task WindowText_ClicksAWordThroughThePointChecksUnlessDanUsedTheInput()
    {
        _desktop.Foreground = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++);
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        async Task<JsonElement> Run(string command, object arguments) => JsonSerializer.SerializeToElement(
            await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments)), CancellationToken.None));
        Task<JsonElement> Click(string snapshotId) =>
            Run("click_point", new { snapshotId, x = 55, y = 25, confirmed = false });

        var read = await Run("window_text", new { });
        var words = read.GetProperty("Words").EnumerateArray().ToList();
        Assert.Equal("Gem", words[0].GetProperty("Text").GetString());
        Assert.Equal(64, words[1].GetProperty("Text").GetString()!.Length);

        await Click(read.GetProperty("SnapshotId").GetString()!);
        Assert.Equal(1, sent);

        // Dan scrolled or moved the mouse after the picture, so what was seen there may be gone.
        var again = await Run("window_text", new { });
        input.UseMouse();
        Assert.Equal("stale", (await Assert.ThrowsAsync<WindowCaptureRefusedException>(
            () => Click(again.GetProperty("SnapshotId").GetString()!))).Code);
        Assert.Equal(1, sent);
    }

    [Fact]
    public void UserInput_CountsDanButNotWhatProgramsSendOrARestingMouse()
    {
        var counter = new UserInputCounter();
        counter.PlacePointer(100, 100);
        var start = counter.Generation;

        Press(counter, injected: true);
        Point(counter, 0x200, 500, 500, injected: true);
        Point(counter, 0x201, 100, 100, injected: true);
        Point(counter, 0x200, 103, 97);
        Hooked(data => counter.Keyboard(0x101, data), 65, 30, 0x80);
        // Jarvis puts the pointer somewhere, which Windows can report like Dan's own move.
        counter.PlacePointer(700, 400);
        Point(counter, 0x200, 701, 400);
        Assert.Equal(start, counter.Generation);

        foreach (var used in new Action[]
        {
            () => Press(counter), () => Point(counter, 0x200, 720, 400), () => Point(counter, 0x201, 720, 400),
            () => Point(counter, 0x204, 720, 400), () => Point(counter, 0x20A, 720, 400),
        })
        {
            var before = counter.Generation;
            used();
            Assert.NotEqual(before, counter.Generation);
        }
    }

    [Theory]
    [InlineData("key", "gap")]
    [InlineData("mouse", "gap")]
    [InlineData("wheel", "gap")]
    [InlineData("key", "captured")]
    [InlineData("mouse", "captured")]
    [InlineData("key", "checks")]
    [InlineData("mouse", "checks")]
    [InlineData("stop", "checks")]
    public async Task PointInput_IsRefusedOnceDanUsesThePcSinceTheRequestBegan(string device, string when)
    {
        _desktop.Foreground = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        var counter = new UserInputCounter();
        counter.PlacePointer(100, 100);
        using var stop = new CancellationTokenSource();
        void Dan()
        {
            if (device == "key") Press(counter);
            else if (device == "mouse") Point(counter, 0x200, 300, 300);
            else if (device == "wheel") Point(counter, 0x20A, 100, 100);
            else stop.Cancel();
        }
        var sent = 0;
        var checks = () => { };
        var input = new SyntheticInput(_desktop, () => { checks(); return false; }, () =>
        {
            // What Jarvis's own input looks like to the hooks.
            counter.PlacePointer(500, 500);
            Point(counter, 0x200, 500, 500);
            Point(counter, 0x201, 500, 500, injected: true);
            Press(counter, injected: true);
            sent++;
        });
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input,
            userInput: counter);
        async Task<string> Capture() => JsonSerializer.SerializeToElement(await executor.ExecuteAsync(
            new BridgeCommand("1", "command", "window_capture", JsonSerializer.SerializeToElement(new { })),
            CancellationToken.None)).GetProperty("SnapshotId").GetString()!;
        Task<object> Click(string snapshotId, long since) => executor.ExecuteAsync(new BridgeCommand(
            "1", "command", "click_point",
            JsonSerializer.SerializeToElement(new { snapshotId, x = 10, y = 20, confirmed = false }),
            InputSince: since), stop.Token);

        var since = counter.Generation;
        await Click(await Capture(), since);
        await Click(await Capture(), since);
        Assert.Equal(2, sent);

        if (when == "gap") Dan();
        var snapshotId = await Capture();
        if (when == "captured") Dan();
        if (when == "checks") checks = Dan;
        if (device == "stop")
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Click(snapshotId, since));
        else
            Assert.Equal("user_input",
                (await Assert.ThrowsAsync<CommandRefusedException>(() => Click(snapshotId, since))).Code);
        Assert.Equal(2, sent);

        // What Dan asks next starts from what the PC has counted by then.
        if (device == "stop") return;
        checks = () => { };
        await Click(await Capture(), counter.Generation);
        Assert.Equal(3, sent);
    }

    [Theory]
    [InlineData("type")]
    [InlineData("type_focused")]
    [InlineData("keys")]
    public async Task ControlInput_IsRefusedWhenDanTakesOverDuringTheLastChecks(string action)
    {
        _desktop.Foreground = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        var counter = new UserInputCounter();
        var sent = 0;
        var checks = () => { };
        var input = new SyntheticInput(_desktop, () => { checks(); return false; }, () => sent++);
        var executor = new WindowsCommandExecutor(
            new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
                handle => _desktop.Describe(handle)?.Identity, input.Sensitive,
                events => { sent++; return (uint)events.Length; })),
            null, _desktop, uiAutomation: input, capture: input, userInput: counter);
        async Task<JsonElement> Run(string command, object arguments, long? since = null) =>
            JsonSerializer.SerializeToElement(await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments), InputSince: since), CancellationToken.None));
        async Task Act(long since)
        {
            var snapshotId = (await Run("uia_snapshot", new { })).GetProperty("SnapshotId").GetString()!;
            await Run("uia_act", action switch
            {
                "type" => new { snapshotId, action, elementIndex = 0, text = "hi", confirmed = false },
                "type_focused" => new { snapshotId, action, text = "hi" },
                _ => (object)new { snapshotId, action, keys = new[] { "Enter" }, closeIntent = false, confirmed = false },
            }, since);
        }

        var since = counter.Generation;
        await Act(since);
        Assert.Equal(1, sent);

        checks = () => Press(counter);
        Assert.Equal("user_input", (await Assert.ThrowsAsync<CommandRefusedException>(() => Act(since))).Code);
        Assert.Equal(1, sent);
    }

    [Theory]
    [InlineData("key", "user_input")]
    [InlineData("window", "stale")]
    [InlineData("stop", null)]
    public async Task ControlInput_IsNotSentWhenTheAppAnswersAfterDanMovedOn(string what, string? refusal)
    {
        _desktop.Foreground = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        var counter = new UserInputCounter();
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++);
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input,
            userInput: counter);
        using var stop = new CancellationTokenSource();
        async Task<JsonElement> Run(string command, object arguments) =>
            JsonSerializer.SerializeToElement(await executor.ExecuteAsync(new BridgeCommand("1", "command", command,
                JsonSerializer.SerializeToElement(arguments), InputSince: counter.Generation), stop.Token));
        var snapshotId = (await Run("uia_snapshot", new { })).GetProperty("SnapshotId").GetString();
        // The app stops answering before the check ahead of the input.
        using var asked = new ManualResetEventSlim();
        using var answers = new ManualResetEventSlim();
        input.WhileRead = () =>
        {
            asked.Set();
            answers.Wait();
        };

        var write = Task.Run(() => Run("uia_act",
            new { snapshotId, action = "type", elementIndex = 0, text = "hi", confirmed = false }));
        Assert.True(asked.Wait(TimeSpan.FromSeconds(5)));
        if (what == "key") Press(counter);
        else if (what == "window") _desktop.Foreground = _chat;
        else stop.Cancel();
        if (refusal is not null) answers.Set();

        var ended = await Record.ExceptionAsync(() => write.WaitAsync(TimeSpan.FromSeconds(5)));
        if (refusal is null) Assert.IsAssignableFrom<OperationCanceledException>(ended);
        else Assert.Equal(refusal, (ended as CommandRefusedException)?.Code ?? (ended as UiAutomationRefusedException)?.Code);
        answers.Set();
        Assert.Equal(0, sent);
    }

    // A frame as the desktop app writes it, with the flags the backend puts on a window snapshot.
    private static BridgeCommand Frame(string command, object arguments, bool windowOnly = false, long? since = null) =>
        JsonSerializer.Deserialize<BridgeCommand>(
            $$"""{"type":"command","id":"{{Guid.NewGuid():D}}","command":"{{command}}","arguments":{{JsonSerializer.Serialize(arguments)}},"windowIdentity":true,"controlIdentity":true{{(windowOnly ? ",\"windowOnly\":true" : "")}}{{(since is null ? "" : $",\"inputSince\":{since}")}}}""",
            new JsonSerializerOptions(JsonSerializerDefaults.Web))!;

    // The reply as the helper writes it.
    private static async Task<JsonElement> Reply(WindowsCommandExecutor executor, BridgeCommand frame,
        CancellationToken stop = default) => JsonSerializer.SerializeToElement(
        await executor.ExecuteAsync(frame, stop), new JsonSerializerOptions(JsonSerializerDefaults.Web));

    [Fact]
    public async Task WindowCheck_NamesTheAppWithoutReadingControlsAndNothingCanBeSentWithItsId()
    {
        var editor = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        _desktop.Foreground = editor;
        var sent = 0;
        var input = new SyntheticInput(_desktop, () => false, () => sent++);
        var executor = new WindowsCommandExecutor(
            new KeyboardExecutor(new WindowsKeyboardProvider(() => _desktop.Foreground,
                handle => _desktop.Describe(handle)?.Identity, () => false,
                events => { sent++; return (uint)events.Length; })),
            null, _desktop, uiAutomation: input, capture: input);
        var windowId = executor.Switcher.Remember(_desktop.Describe(editor)!.Identity)!;

        var read = await Reply(executor, Frame("uia_snapshot", new { windowId }));
        var picture = await Reply(executor, Frame("window_capture", new { windowId, withText = true }));
        var check = await Reply(executor, Frame("uia_snapshot", new { windowId }, windowOnly: true));

        Assert.Equal(["snapshotId", "application", "elements"], check.EnumerateObject().Select(item => item.Name));
        Assert.Equal("code", check.GetProperty("application").GetString());
        Assert.Empty(check.GetProperty("elements").EnumerateArray());
        Assert.NotEqual(read.GetProperty("snapshotId").GetString(), check.GetProperty("snapshotId").GetString());
        Assert.Equal((1, 1), (input.Readings, input.Checks));
        foreach (var snapshotId in new[] { check, read }.Select(item => item.GetProperty("snapshotId").GetString()))
        {
            object[] inputs =
            [
                new { snapshotId, action = "click", elementIndex = 0, confirmed = false },
                new { snapshotId, action = "type", elementIndex = 0, text = "hi", confirmed = false },
                new { snapshotId, action = "scroll_down", elementIndex = 0 },
                new { snapshotId, action = "type_focused", text = "hi" },
                new { snapshotId, action = "keys", keys = new[] { "Enter" }, closeIntent = false, confirmed = false },
            ];
            foreach (var arguments in inputs)
                Assert.Equal("stale", await Refusal(() => Reply(executor, Frame("uia_act", arguments))));
        }
        Assert.Equal(0, sent);

        // The picture taken before the check still takes its click.
        await Reply(executor, Frame("click_point",
            new { snapshotId = picture.GetProperty("snapshotId").GetString(), x = 10, y = 20, confirmed = false }));
        Assert.Equal(1, sent);
    }

    [Theory]
    [InlineData("chrome", true, "uia_snapshot")]
    [InlineData("code", false, "uia_snapshot")]
    [InlineData("code", true, "window_capture")]
    public async Task WindowCheck_LeavesChromeAnUnnamedWindowAndOtherCommandsAsTheyWere(
        string application, bool named, string command)
    {
        var editor = _desktop.Add(7, "Draft - Editor", "editor", processId: 70);
        _desktop.Foreground = editor;
        var input = new SyntheticInput(_desktop, () => false, () => { }) { Application = application };
        var executor = new WindowsCommandExecutor(null, null, _desktop, uiAutomation: input, capture: input);
        var windowId = executor.Switcher.Remember(_desktop.Describe(editor)!.Identity)!;
        object arguments = named ? new { windowId } : new { };

        var reply = await Reply(executor, Frame(command, arguments, windowOnly: true));

        if (command == "window_capture") Assert.NotEmpty(reply.GetProperty("png").GetString()!);
        else
        {
            Assert.Single(reply.GetProperty("elements").EnumerateArray());
            Assert.Equal(1, input.Readings);
        }
    }

    [Theory]
    [InlineData("behind", "not_found", false)]
    [InlineData("switched while read", "not_found", true)]
    [InlineData("another window read", "not_found", true)]
    [InlineData("handle reused", "not_found", false)]
    [InlineData("unknown id", "not_found", false)]
    [InlineData("malformed id", "not_allowed", false)]
    [InlineData("blocked app", "not_allowed", false)]
    [InlineData("user input", "user_input", false)]
    [InlineData("stop while read", null, false)]
    public async Task WindowCheck_IsRefusedWhereAReadingIs(string what, string? refusal, bool dropsThePicture)
    {
        foreach (var windowOnly in new[] { false, true })
        {
            var desktop = new FakeDesktop();
            var chat = desktop.Add(1, "Chat", "chat");
            var editor = desktop.Add(7, "Draft - Editor", "editor", processId: 70);
            desktop.Foreground = editor;
            var counter = new UserInputCounter();
            var sent = 0;
            var input = new SyntheticInput(desktop, () => false, () => sent++);
            var executor = new WindowsCommandExecutor(null, null, desktop, uiAutomation: input, capture: input,
                userInput: counter);
            var windowId = executor.Switcher.Remember(desktop.Describe(editor)!.Identity)!;
            var picture = await Reply(executor, Frame("window_capture", new { windowId }));
            var since = counter.Generation;
            using var stop = new CancellationTokenSource();
            switch (what)
            {
                case "behind": desktop.Foreground = chat; break;
                case "blocked app": input.Application = "two words"; break;
                case "switched while read": input.WhileRead = () => desktop.Foreground = chat; break;
                // Another window was in front for just the moment it was read.
                case "another window read": input.Seen = desktop.Describe(chat)!.Identity; break;
                case "handle reused": desktop.Add(7, "Draft - Editor", "editor", processId: 99); break;
                case "unknown id": windowId = Guid.NewGuid().ToString("D"); break;
                case "malformed id": windowId = "7"; break;
                case "user input": Press(counter); break;
                case "stop while read": input.WhileRead = stop.Cancel; break;
            }

            var ended = await Record.ExceptionAsync(() => Reply(executor,
                Frame("uia_snapshot", new { windowId }, windowOnly, since), stop.Token));

            if (refusal is null) Assert.IsAssignableFrom<OperationCanceledException>(ended);
            else Assert.Equal(refusal,
                (ended as CommandRefusedException)?.Code ?? (ended as UiAutomationRefusedException)?.Code);
            if (!dropsThePicture) continue;
            desktop.Foreground = editor;
            Assert.Equal("stale", await Refusal(() => Reply(executor, Frame("click_point",
                new { snapshotId = picture.GetProperty("snapshotId").GetString(), x = 10, y = 20, confirmed = false }))));
            Assert.Equal(0, sent);
        }
    }

    [Theory]
    [InlineData("focus_window")]
    [InlineData("close_app")]
    [InlineData("open_app")]
    public async Task WindowCommands_AreRefusedOnceDanUsesThePc(string command)
    {
        var editor = _desktop.Add(2, "Untitled - Notepad", "notepad");
        var counter = new UserInputCounter();
        var started = 0;
        var whileListed = () => { };
        IReadOnlyList<InstalledApp> Listed()
        {
            whileListed();
            return [new InstalledApp("Notepad", @"C:\jarvis-test-missing\notepad.lnk")];
        }
        var executor = new WindowsCommandExecutor(null, null, _desktop, Listed,
            startApp: _ => started++, userInput: counter);
        var since = counter.Generation;
        Task<object> Run(WindowsCommandExecutor on) => on.ExecuteAsync(new BridgeCommand("1", "command", command,
            JsonSerializer.SerializeToElement(command == "focus_window"
                ? new { title = "Untitled - Notepad" }
                : (object)new { app = "Notepad" }), WindowIdentity: true, InputSince: since), CancellationToken.None);
        async Task Refused(WindowsCommandExecutor on) => Assert.Equal("user_input",
            (await Assert.ThrowsAsync<CommandRefusedException>(() => Run(on))).Code);

        // While the installed apps are read, when the command reads them at all.
        whileListed = () => Press(counter);
        if (command == "focus_window") Press(counter);
        await Refused(executor);
        // A PC app that could not watch for Dan's input refuses what was sent with a count.
        await Refused(new WindowsCommandExecutor(null, null, _desktop, Listed, startApp: _ => started++));

        Assert.Equal(0, started);
        Assert.Empty(_desktop.CloseRequests);
        Assert.Empty(_desktop.Activations);
        Assert.NotEqual(editor, _desktop.Foreground);
    }

    // As the low-level hooks report input: a structure whose flags say whether a program sent it.
    private static void Hooked(Action<IntPtr> report, params int[] fields)
    {
        var data = Marshal.AllocHGlobal(32);
        try
        {
            for (var at = 0; at < 8; at++) Marshal.WriteInt32(data, at * 4, at < fields.Length ? fields[at] : 0);
            report(data);
        }
        finally
        {
            Marshal.FreeHGlobal(data);
        }
    }

    private static void Press(UserInputCounter counter, bool injected = false) =>
        Hooked(data => counter.Keyboard(0x100, data), 65, 30, injected ? 0x10 : 0);

    private static void Point(UserInputCounter counter, int message, int x, int y, bool injected = false) =>
        Hooked(data => counter.Mouse(message, data), x, y, 0, injected ? 0x1 : 0);

    // Windows' own recognition on a drawn picture: no window, screen or network is involved.
    [Fact]
    public void WindowText_ReadsDrawnLabelsAtTheirPlacesAndLeavesOutSecrets()
    {
        using var picture = new Bitmap(1600, 900, PixelFormat.Format32bppArgb);
        using (var graphics = Graphics.FromImage(picture))
        using (var font = new Font("Segoe UI", 34, GraphicsUnit.Pixel))
        {
            graphics.Clear(Color.White);
            graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            graphics.DrawString("Gem kladde", font, Brushes.Black, 900, 600);
            graphics.DrawString("Password: hunter two", font, Brushes.Black, 100, 100);
            graphics.DrawString("Order 48213377 shipped", font, Brushes.Black, 100, 300);
        }

        var words = WindowsTextRecognizer.Read(picture, 800, 450, CancellationToken.None);

        var save = Assert.Single(words, word => word.Text == "Gem");
        Assert.InRange(save.X, 445, 465);
        Assert.InRange(save.Y, 295, 320);
        Assert.Contains(words, word => word.Text == "kladde" && word.Line == save.Line);
        Assert.Contains(words, word => word.Text == "shipped");
        Assert.DoesNotContain(words, word => word.Text.Contains("hunter") || word.Text.Any(char.IsDigit));
    }

    // Rows of touching buttons, with a labelled field beside its value in the last row.
    private static Bitmap TouchingButtons()
    {
        var picture = new Bitmap(1600, 400, PixelFormat.Format32bppArgb);
        string[] names = ["Open orders", "Team billing", "Export data", "Audit log", "User roles", "New invoice"];
        using var graphics = Graphics.FromImage(picture);
        using var font = new Font("Segoe UI", 9);
        using var fill = new SolidBrush(Color.FromArgb(221, 221, 221));
        using var border = new Pen(Color.FromArgb(112, 112, 112));
        graphics.Clear(Color.White);
        graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        var at = 0;
        for (var row = 0; row < 5; row++)
        for (var x = 8; ; at++)
        {
            var name = row switch
            {
                0 when at == 3 => "Sales reports",
                4 => x == 8 ? "Recovery key" : "blue river stone",
                _ => names[at % names.Length],
            };
            var size = graphics.MeasureString(name, font, PointF.Empty, StringFormat.GenericTypographic);
            var button = new Rectangle(x, 100 + row * 26, (int)size.Width + 6, 26);
            if (button.Right > (row == 4 ? 240 : 1590)) break;
            graphics.FillRectangle(fill, button);
            graphics.DrawRectangle(border, button);
            graphics.DrawString(name, font, Brushes.Black, x + 3, button.Y + 5, StringFormat.GenericTypographic);
            x = button.Right + 1;
        }
        return picture;
    }

    private static List<string> Labels(IReadOnlyList<WindowTextWord> words) => words.GroupBy(word => word.Line)
        .Select(line => string.Join(' ', line.OrderBy(word => word.X).Select(word => word.Text))).ToList();

    [Fact]
    public void WindowText_ReadsEachBoxedControlApartAndKeepsSecretsOut()
    {
        using var picture = TouchingButtons();

        var words = WindowsTextRecognizer.Read(picture, 800, 200, CancellationToken.None);

        var labels = Labels(words);
        var named = Assert.Single(labels, label => label == "Sales reports");
        Assert.True(labels.Count(label => label == "Team billing") > 3);
        var sales = words.First(word => word.Text == "Sales");
        Assert.InRange(sales.Y, 50, 62);
        // The secret's name and value are in two boxes of one row.
        Assert.DoesNotContain(words, word => word.Text is "Recovery" or "river" or "stone");
    }

    // A highlight is no control: the rest of the label it is part of stays with it.
    [Fact]
    public void WindowText_KeepsAHighlightedPartInItsLabel()
    {
        using var picture = new Bitmap(900, 300, PixelFormat.Format32bppArgb);
        using (var graphics = Graphics.FromImage(picture))
        using (var font = new Font("Segoe UI", 11))
        {
            graphics.Clear(Color.White);
            graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
            graphics.DrawRectangle(Pens.Gray, 40, 100, 420, 30);
            var selected = graphics.MeasureString("Sales reports", font, PointF.Empty, StringFormat.GenericTypographic);
            graphics.FillRectangle(SystemBrushes.Highlight, 46, 104, selected.Width + 4, 22);
            graphics.DrawString("Sales reports", font, Brushes.White, 48, 105, StringFormat.GenericTypographic);
            graphics.DrawString("archive", font, Brushes.Black, 54 + selected.Width, 105,
                StringFormat.GenericTypographic);
        }

        var words = WindowsTextRecognizer.Read(picture, 900, 300, CancellationToken.None);

        Assert.DoesNotContain("Sales reports", Labels(words));
    }

    [Fact]
    public void ControlSheets_ShowEveryBoxedControlOnceAndKeepBlocksWhereTheyAre()
    {
        using var picture = new Bitmap(600, 300, PixelFormat.Format32bppArgb);
        Rectangle[] buttons = [new(10, 10, 80, 24), new(90, 10, 80, 24), new(10, 34, 80, 24), new(90, 34, 80, 24)];
        using (var graphics = Graphics.FromImage(picture))
        {
            graphics.Clear(Color.White);
            foreach (var button in buttons) graphics.DrawRectangle(Pens.DimGray, button);
            // A highlighted part inside a field, and a coloured block with no lines around it.
            graphics.DrawRectangle(Pens.DimGray, 10, 100, 300, 30);
            graphics.FillRectangle(Brushes.RoyalBlue, 16, 104, 90, 22);
            graphics.FillRectangle(Brushes.RoyalBlue, 10, 160, 120, 40);
        }

        var controls = ControlSheets.Find(picture);

        Assert.Equal([new(11, 11, 79, 23), new(91, 11, 79, 23), new(11, 35, 79, 23), new(91, 35, 79, 23),
            new(11, 101, 299, 29)], controls);
        var sheets = ControlSheets.Lay(picture, controls, tallest: 60);
        try
        {
            Assert.Equal(controls, sheets.SelectMany(sheet => sheet.Tiles).Select(tile => tile.From));
            Assert.All(sheets, sheet => Assert.All(sheet.Tiles, tile =>
                Assert.True(new Rectangle(System.Drawing.Point.Empty, sheet.Image.Size).Contains(tile.At))));
            // The first sheet is the picture with its controls painted out.
            Assert.Equal(Color.White.ToArgb(), sheets[0].Image.GetPixel(50, 22).ToArgb());
            Assert.Equal(Color.RoyalBlue.ToArgb(), sheets[0].Image.GetPixel(60, 180).ToArgb());
        }
        finally
        {
            foreach (var sheet in sheets) sheet.Dispose();
        }
    }

    [Fact]
    public void WindowText_LeavesOutTheTitleBar()
    {
        // A 31 pixel title bar of a 900 pixel window is the top 15.5 rows of its 450 pixel picture.
        WindowTextWord[] words = [new("Demo", 0, 8, 2, 40, 10), new("Start", 1, 8, 12, 40, 10)];

        Assert.Equal(["Start"], TitleBar.Without(words, 31, 900, 450).Select(word => word.Text));
        Assert.Equal(2, TitleBar.Without(words, 0, 900, 450).Count);
    }

    [Fact]
    public void WindowText_IsAskedForAndPausedLikeAPicture()
    {
        static bool Valid(object arguments) =>
            CommandPolicy.IsValid("window_text", JsonSerializer.SerializeToElement(arguments));

        Assert.True(Valid(new { }));
        Assert.True(Valid(new { windowId = Guid.NewGuid().ToString("D") }));
        Assert.False(Valid(new { x = 1 }));
        Assert.True(CommandPolicy.IsControlAction("window_text"));
    }

    [Fact]
    public async Task CloseApp_ForCodex_TakesOnlyWhatOpeningWouldTake()
    {
        // The Codex command line in terminals titled Codex, and a shortcut of that name that starts one.
        _desktop.Add(2, "Codex", "codex", path: @"C:\tools\codex.exe");
        _desktop.Add(3, "Codex", "cmd", path: @"C:\Windows\System32\cmd.exe");
        InstalledApp terminal = new("Codex", "Codex.lnk", ExecutablePath: @"C:\Windows\System32\cmd.exe");
        string[] names = ["Codex", "OpenAI Codex", "Codex app"];
        foreach (var installed in new InstalledApp[][] { [], [terminal] })
            foreach (var name in names)
                Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
                    () => Close(name, installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        var codex = _desktop.Add(4, "ChatGPT", "chatgpt", appId: CodexId);
        foreach (var name in names)
        {
            _desktop.CloseRequests.Clear();
            Assert.Equal("""{"closing":true,"windows":1}""",
                await Close(name, installed: [terminal, new("Codex", CodexId, true)]));
            Assert.Equal([codex], _desktop.CloseRequests);
        }
    }

    [Fact]
    public async Task ShortcutsSharingOneExecutable_AreToldApartByTheTitleForOpeningAndClosing()
    {
        const string cmd = @"C:\Windows\System32\cmd.exe";
        InstalledApp prompt = new("Command Prompt", "Command Prompt.lnk", ExecutablePath: cmd);
        InstalledApp developer = new("Developer Command Prompt for VS 2022", "Developer.lnk", ExecutablePath: cmd);
        InstalledApp[] installed = [prompt, developer];
        var other = _desktop.Add(2, developer.Name, "cmd", path: cmd);

        // Neither the other shortcut's window nor one that says nothing is switched to or closed.
        Assert.Equal(default, await OpenApp(prompt, () => { }, installed));
        Assert.Empty(_desktop.Activations);
        var unnamed = _desktop.Add(3, cmd, "cmd", path: cmd);
        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close(prompt.Name, installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        var own = _desktop.Add(4, "Administrator: Command Prompt", "cmd", path: cmd);
        Assert.Equal("""{"closing":true,"windows":1}""", await Close(prompt.Name, installed: installed));
        Assert.Equal([own], _desktop.CloseRequests);
        _desktop.CloseRequests.Clear();
        Assert.Equal("""{"closing":true,"windows":1}""", await Close(developer.Name, installed: installed));
        Assert.Equal([other], _desktop.CloseRequests);

        // With one shortcut for the executable, all its windows are that app's.
        _desktop.CloseRequests.Clear();
        Assert.Equal("""{"closing":true,"windows":3}""", await Close(prompt.Name, installed: [prompt]));
        Assert.Equal([other, unnamed, own], _desktop.CloseRequests);
    }

    [Fact]
    public async Task TwoInstallationsUnderOneName_OnlyTheOneOpeningTakesIsOpenedOrClosed()
    {
        const string first = @"C:\Studio 1\studio.exe", second = @"C:\Studio 2\studio.exe";
        InstalledApp[] installed =
        [
            new("Studio", "Studio 1.lnk", ExecutablePath: first),
            new("Studio", "Studio 2.lnk", ExecutablePath: second),
            // The Start menu's app list repeats it, and that entry goes by the process name alone.
            new("Studio", @"{Programs}\Studio\studio.exe", true),
        ];
        _desktop.Add(2, "Studio", "studio", path: second);

        Assert.Equal(default, await OpenApp(installed[0], () => { }, installed));
        Assert.Empty(_desktop.Activations);
        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close("Studio", installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        var own = _desktop.Add(3, "Studio", "studio", path: first);
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Studio", installed: installed));
        Assert.Equal([own], _desktop.CloseRequests);
    }

    [Theory]
    [InlineData(@"C:\Studio B\studio.exe")]
    [InlineData(@"C:\Studio A\other\studio.exe")]
    public async Task ADifferentProgramUnderTheSameName_IsNeverTakenForTheOneOpeningTakes(string other)
    {
        InstalledApp[] installed =
        [
            new("Studio", "Studio A.lnk", ExecutablePath: @"C:\Studio A\launcher.exe"),
            new("Studio", "Studio B.lnk", ExecutablePath: other),
        ];
        _desktop.Add(2, "Studio", "studio", path: other);
        _desktop.Add(3, "Studio", "studio");

        Assert.Equal(default, await OpenApp(installed[0], () => { }, installed));
        Assert.Empty(_desktop.Activations);
        Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close("Studio", installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        var own = _desktop.Add(4, "Studio", "studio", path: @"C:\Studio A\app\studio.exe");
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Studio", installed: installed));
        Assert.Equal([own], _desktop.CloseRequests);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AWindowRetitledToAnotherApp_IsNeitherRaisedNorReportedAsOpened(bool onceInFront)
    {
        const string path = @"C:\Studio\studio.exe";
        InstalledApp[] installed =
        [
            new("Studio", "Studio.lnk", ExecutablePath: path), new("Viewer", "Viewer.lnk", ExecutablePath: path),
        ];
        var window = IntPtr.Zero;

        var result = await OpenApp(installed[0], () =>
        {
            window = _desktop.Add(2, "Studio", "studio", path: path);
            // It changes right after being picked: before it is raised, or on the look that would confirm it.
            _desktop.Described = seen =>
            {
                if (seen.ProcessName != "studio" || onceInFront && _desktop.Now < 300) return;
                _desktop.Described = null;
                _desktop.Rename(seen.Identity.Handle, "Viewer");
            };
        }, installed);

        Assert.Equal(default, result);
        Assert.Equal(onceInFront ? [window] : [], _desktop.Activations);
    }

    [Fact]
    public async Task AWebAppShortcutWithoutAnId_TakesTheOneListedForItAndNoLikeNamedProgram()
    {
        _desktop.Add(2, "Music", "music", path: @"C:\Music\Music.exe");
        var own = _desktop.Add(3, "Now playing", "chrome", appId: "Chrome._crx_music");
        InstalledApp shortcut = new("Music", "Music.lnk", ExecutablePath: @"C:\Chrome\chrome_proxy.exe");
        InstalledApp[] installed = [shortcut, new("Music", "Chrome._crx_music", true)];

        Assert.True((await OpenApp(shortcut, () => { }, installed)).InFront);
        Assert.Equal([own], _desktop.Activations);
        Assert.Equal("""{"closing":true,"windows":1}""", await Close("Music", installed: installed));
        Assert.Equal([own], _desktop.CloseRequests);

        // A listed program is not the web app, and two listed web apps do not say which the shortcut starts.
        _desktop.CloseRequests.Clear();
        foreach (var listed in new InstalledApp[][]
        {
            [new("Music", @"{ProgramFiles}\Music\Music.exe", true)],
            [new("Music", "Chrome._crx_music", true), new("Music", "ChromeBeta._crx_music", true)],
        })
        {
            Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
                () => Close("Music", installed: [shortcut, .. listed]))).Code);
        }
        Assert.Empty(_desktop.CloseRequests);
    }

    [Fact]
    public async Task AWebApp_NeverTakesALikeNamedProgram()
    {
        var program = _desktop.Add(2, "Music", "music", path: @"C:\Music\Music.exe");
        _desktop.Add(3, "Music", "applicationframehost");
        InstalledApp listed = new("Music", "Chrome._crx_music", true);
        InstalledApp unnamed = new("Music", "Music.lnk", ExecutablePath: @"C:\Chrome\chrome_proxy.exe");

        foreach (var app in new[] { Music, listed, unnamed })
        {
            Assert.Equal(default, await OpenApp(app, () => { }, [app]));
            Assert.Equal("not_found", (await Assert.ThrowsAsync<CommandRefusedException>(
                () => Close("Music", installed: [app]))).Code);
        }
        Assert.Empty(_desktop.Activations);
        Assert.Empty(_desktop.CloseRequests);

        var own = _desktop.Add(4, "Now playing", "chrome", appId: "Chrome._crx_music");
        foreach (var installed in new InstalledApp[][] { [Music, listed], [listed] })
        {
            _desktop.CloseRequests.Clear();
            Assert.Equal("""{"closing":true,"windows":1}""", await Close("Music", installed: installed));
            Assert.Equal([own], _desktop.CloseRequests);
        }
        Assert.NotEqual(program, own);
    }

    [Fact]
    public async Task CloseApp_ChecksAgainThatTheWindowIsStillTheAppsRightBeforeAsking()
    {
        const string path = @"C:\Studio\studio.exe";
        InstalledApp[] installed =
        [
            new("Studio", "Studio.lnk", ExecutablePath: path), new("Viewer", "Viewer.lnk", ExecutablePath: path),
        ];
        _desktop.Add(2, "Studio", "studio", path: path);
        // The same window turns into the other app's after it was picked.
        _desktop.Described = window =>
        {
            if (window.ProcessName != "studio") return;
            _desktop.Described = null;
            _desktop.Rename(window.Identity.Handle, "Viewer");
        };

        Assert.Equal("failed", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close("Studio", installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);

        // Without a start time a new process with the same handle and id would pass as this one.
        _desktop.Add(2, "Studio", "studio", started: 0, path: path);
        Assert.Equal("failed", (await Assert.ThrowsAsync<CommandRefusedException>(
            () => Close("Studio", installed: installed))).Code);
        Assert.Empty(_desktop.CloseRequests);
    }

    private static DesktopWindow? TopMost(IReadOnlyList<DesktopWindow> windows) => windows.FirstOrDefault();

    private string? Remember(IntPtr handle) => _switcher.Remember(_desktop.Describe(handle)!.Identity);

    private async Task<(string Result, long Milliseconds)> OpenInEditor(
        string path, Action launch, bool windowIdentity = true, WindowSwitcher? switcher = null)
    {
        var started = _desktop.Now;
        var result = await WindowsCommandExecutor.OpenInEditorAsync(
            switcher ?? _switcher, path, Path.HasExtension(path), windowIdentity, () =>
        {
            launch();
            return Task.CompletedTask;
        }, CancellationToken.None);
        return (JsonSerializer.Serialize(result), _desktop.Now - started);
    }

    private Task<SwitchResult> OpenApp(string name, string target, Action launch) =>
        OpenApp(new InstalledApp(name, target), launch);

    private Task<SwitchResult> OpenApp(InstalledApp app, Action launch, InstalledApp[]? installed = null) =>
        _switcher.OpenAppAsync(WindowsCommandExecutor.WindowsOf(app, installed), () =>
        {
            launch();
            return Task.CompletedTask;
        }, TimeSpan.FromSeconds(8), TimeSpan.FromMilliseconds(600), CancellationToken.None);

    private Task<SwitchResult> Open(Action launch) => _switcher.OpenAsync(Notepad, TopMost, () =>
    {
        launch();
        return Task.CompletedTask;
    }, TimeSpan.FromSeconds(8), TimeSpan.FromMilliseconds(600), CancellationToken.None);

    // A synthetic desktop with its own clock: nothing here touches a real window.
    private sealed class FakeDesktop : IWindowSystem
    {
        private readonly Dictionary<IntPtr, DesktopWindow> _windows = [];
        private readonly List<IntPtr> _order = [];
        private readonly List<(long At, Action Run)> _events = [];

        public long Now { get; private set; }
        public IntPtr Foreground { get; set; }
        public Action<IntPtr>? Activated { get; set; }
        public Action? Enumerated { get; set; }
        // Runs after the window was read, so whatever it changes shows from the next look.
        public Action<DesktopWindow>? Described { get; set; }
        public Dictionary<IntPtr, IntPtr> Owners { get; } = [];
        public List<IntPtr> Activations { get; } = [];
        public Func<IntPtr, bool>? CloseRequested { get; set; }
        public List<IntPtr> CloseRequests { get; } = [];

        public IntPtr Add(int number, string title, string process, uint? processId = null, string appId = "",
            long started = 1, string path = "")
        {
            var handle = (IntPtr)number;
            _windows[handle] = new(
                new WindowIdentity(handle, processId ?? (uint)number, started), title, process, appId, path);
            if (!_order.Contains(handle)) _order.Add(handle);
            return handle;
        }

        public void Rename(IntPtr handle, string title) => _windows[handle] = _windows[handle] with { Title = title };

        public void Close(IntPtr handle)
        {
            _windows.Remove(handle);
            _order.Remove(handle);
        }

        public void After(int milliseconds, Action run) => _events.Add((Now + milliseconds, run));

        public IntPtr RootOwner(IntPtr handle) => Owners.GetValueOrDefault(handle, handle);
        public HashSet<IntPtr> NotWork { get; } = [];
        public bool IsWorkWindow(IntPtr handle) => !NotWork.Contains(handle);
        // Windows that are there but cannot be described, such as one without a title.
        public HashSet<IntPtr> Unseen { get; } = [];

        public IReadOnlyList<IntPtr> Windows()
        {
            Enumerated?.Invoke();
            return _order.ToArray();
        }

        public DesktopWindow? Describe(IntPtr handle)
        {
            var window = Unseen.Contains(handle) ? null : _windows.GetValueOrDefault(handle);
            if (window is not null) Described?.Invoke(window);
            return window;
        }

        public void Activate(IntPtr handle)
        {
            Activations.Add(handle);
            if (Activated is null) Foreground = handle;
            else Activated(handle);
        }

        public bool RequestClose(IntPtr handle)
        {
            CloseRequests.Add(handle);
            return CloseRequested?.Invoke(handle) ?? true;
        }

        // Keeps whoever is waiting on a window waiting, until the test lets go.
        public Task? Hold { get; set; }

        public async Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken)
        {
            if (Hold is { } held) await held.WaitAsync(cancellationToken);
            cancellationToken.ThrowIfCancellationRequested();
            Now += (long)delay.TotalMilliseconds;
            foreach (var due in _events.Where(item => item.At <= Now).ToArray())
            {
                _events.Remove(due);
                due.Run();
            }
        }
    }
}
