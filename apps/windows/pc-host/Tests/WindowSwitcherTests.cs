using System.Text.Json;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed class WindowSwitcherTests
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
        Assert.Equal((IntPtr)2, _switcher.FindById(result.WindowId!));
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
        Assert.Equal(editor, _switcher.FindById(result.WindowId!));
        Assert.False(_switcher.IsInFront(result.WindowId!));
        _desktop.Activated = null;
        Assert.Equal(result.WindowId, await _switcher.FocusAsync(editor, CancellationToken.None));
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

        Assert.Null(await _switcher.FocusAsync(editor, CancellationToken.None));
        Assert.Equal([2], _desktop.Activations);
    }

    [Fact]
    public void Find_FollowsATitleChange_ButNotAnAmbiguousOne()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        var id = _switcher.Remember(editor)!;
        _desktop.Rename(editor, "Report - Editor");
        Assert.Equal(editor, _switcher.FindByTitle("Draft - Editor"));
        Assert.Equal(editor, _switcher.FindById(id));

        // A window that has the title now wins over one that had it before.
        var later = _desktop.Add(3, "Draft - Editor", "editor");
        Assert.Equal(later, _switcher.FindByTitle("Draft - Editor"));
        _desktop.Add(5, "Draft - Editor", "editor");
        Assert.Equal(IntPtr.Zero, _switcher.FindByTitle("Draft - Editor"));

        _desktop.Close(later);
        _desktop.Close(5);
        var second = _desktop.Add(4, "Draft - Editor", "editor");
        _switcher.Remember(second);
        _desktop.Rename(second, "Notes - Editor");
        Assert.Equal(IntPtr.Zero, _switcher.FindByTitle("Draft - Editor"));
    }

    [Fact]
    public void Find_NeverFollowsAClosedOrReusedHandle()
    {
        var editor = _desktop.Add(2, "Draft - Editor", "editor");
        var id = _switcher.Remember(editor)!;

        _desktop.Add(2, "Password manager", "vault", processId: 99);
        Assert.Equal(IntPtr.Zero, _switcher.FindById(id));
        Assert.Equal(IntPtr.Zero, _switcher.FindByTitle("Draft - Editor"));
        _desktop.Close(editor);
        Assert.Equal(IntPtr.Zero, _switcher.FindById(id));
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
    public void OpenApp_IdentifiesTheAppByItsProcessBeforeItsTitle()
    {
        var notepad = WindowsCommandExecutor.WindowsOf(new InstalledApp("Notepad", @"C:\Windows\notepad.exe"));
        var word = WindowsCommandExecutor.WindowsOf(new InstalledApp("Word", @"C:\Office\WINWORD.EXE"));
        var codex = WindowsCommandExecutor.WindowsOf(new InstalledApp("Codex", "OpenAI.Codex_x!App", true));
        DesktopWindow Window(string title, string process, string appId = "") => new(default, title, process, appId);
        var titled = Window("Untitled - Notepad", "applicationframehost");

        Assert.True(notepad.Wanted(titled));
        Assert.False(notepad.Own(titled));
        Assert.True(notepad.Own(Window("Draft", "notepad")));
        Assert.True(word.Own(Window("Budget - Word", "winword")));
        Assert.True(codex.Own(Window("New chat", "renderer", "openai.codex_x!app")));
        Assert.False(codex.Own(Window("B - Codex", "renderer", "Other_y!App")));
        Assert.False(notepad.Wanted(Window("Notepad tips - Chat", "chat")));
        Assert.False(notepad.Wanted(Window("Notepad", "chrome")));
        Assert.False(codex.Wanted(Window("B - Codex", "windowsterminal")));
        Assert.False(word.Wanted(Window("Passwords", "1password")));
        Assert.True(WindowsCommandExecutor.WindowsOf(new InstalledApp("Music", @"C:\Chrome\chrome_proxy.exe"))
            .Wanted(Window("Music", "chrome")));
    }

    [Fact]
    public async Task OpenApp_NeverAcceptsALookalikeTitleThatWasAlreadyOpen()
    {
        var lookalike = _desktop.Add(2, "Draft - Codex", "editor");
        Task<SwitchResult> Run(Action launch) => OpenApp("Codex", @"C:\Apps\Codex.exe", launch);

        // The real app never shows: neither the lookalike's title change nor its being in front counts.
        foreach (var front in new[] { _chat, lookalike })
        {
            _desktop.Foreground = front;
            var missed = await Run(() => _desktop.After(300, () => _desktop.Rename(lookalike, "B - Codex")));
            Assert.Equal(default, missed);
        }
        Assert.Empty(_desktop.Activations);

        _desktop.Foreground = lookalike;
        var opened = await Run(() => _desktop.After(3000, () => _desktop.Add(3, "Codex", "codex")));
        Assert.True(opened.InFront);
        Assert.Equal((IntPtr)3, _desktop.Foreground);

        // The launch raising an open window is still a match when only the title can tell.
        _desktop.Close(3);
        _desktop.Foreground = _chat;
        var raised = await Run(() => _desktop.After(300, () => _desktop.Foreground = lookalike));
        Assert.True(raised.InFront);
        Assert.Equal(lookalike, _switcher.FindById(raised.WindowId!));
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
    public async Task Open_WithTwoNewTitleMatches_ConfirmsOnlyOneThatTakesTheFront()
    {
        Task<SwitchResult> Run(int first, bool secondComesForward) => OpenApp("Teams", @"C:\Apps\launcher.exe", () =>
        {
            _desktop.Add(first, "Chat | Teams", "other-process");
            var second = _desktop.Add(first + 1, "Meeting | Teams", "other-process");
            if (secondComesForward) _desktop.After(1000, () => _desktop.Foreground = second);
        });

        Assert.False((await Run(2, false)).InFront);
        var opened = await Run(4, true);

        Assert.True(opened.InFront);
        Assert.Equal((IntPtr)5, _switcher.FindById(opened.WindowId!));
        Assert.Empty(_desktop.Activations);
    }

    [Fact]
    public async Task CloseApp_ClosesOnlyWindowsOfThatAppByProcessOrWholeTitle()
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
    }

    private async Task<string> Close(string app, CancellationToken cancellationToken = default) =>
        JsonSerializer.Serialize(await new WindowsCommandExecutor(null, null, _desktop).ExecuteAsync(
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

    [Fact]
    public async Task OpenInEditor_ARestoredNamesakeOnAColdStartIsNotSuccess()
    {
        var (result, _) = await OpenInEditor(@"C:\Repo\jarvis\README.md", () =>
            _desktop.After(5000, () => _desktop.Add(2, "README.md - other - Visual Studio Code", "code")));

        Assert.Equal(Unverified, result);
    }

    [Fact]
    public async Task OpenInEditor_ConfirmsATitleCarryingTheWholePath_AlsoWhenAlreadyOpen()
    {
        const string path = @"C:\Repo\jarvis\README.md";
        _desktop.Add(2, @"C:\Repo\other\README.md - other - Visual Studio Code", "code");
        var editor = _desktop.Add(3, "a.cs - jarvis - Visual Studio Code", "code");

        var (result, _) = await OpenInEditor(path, () => _desktop.After(2000,
            () => _desktop.Rename(editor, path + " - jarvis - Visual Studio Code")));

        Assert.Equal("""{"opened":true}""", result);
        Assert.Equal([editor], _desktop.Activations);

        (result, var took) = await OpenInEditor(path, () => { });

        Assert.Equal("""{"opened":true}""", result);
        Assert.InRange(took, 0, 2000);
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
        private static readonly WindowIdentity Target = new(7, 70, 1);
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

        public void Send(CancellationToken cancellationToken) => WindowCaptureExecutor.SendAt(
            new WindowCaptureFrame("notepad", "7", 100, 200, 800, 600, 400, 300, [], Target),
            10, 20, () => false, this, () => Sent++, cancellationToken);

        public string Refusal(CancellationToken cancellationToken) =>
            Assert.Throws<WindowCaptureRefusedException>(() => Send(cancellationToken)).Code;

        public WindowIdentity? Identify(IntPtr handle) => Target;
        public (int Left, int Top, int Width, int Height)? Bounds(IntPtr handle) => (100, 200, 800, 600);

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
        var cancellations = new CommandCancellations();
        var running = cancellations.Add("running");
        var queued = cancellations.Add("queued");
        for (var late = 0; late < 200; late++) cancellations.Cancel($"finished-{late}");
        Assert.Equal(2, cancellations.Count);

        cancellations.Cancel("queued");
        cancellations.Cancel("running");
        Assert.True(queued.IsCancellationRequested);
        Assert.True(running.IsCancellationRequested);

        cancellations.Remove("running");
        cancellations.Remove("queued");
        Assert.Equal(0, cancellations.Count);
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

    private static DesktopWindow? TopMost(IReadOnlyList<DesktopWindow> windows) => windows.FirstOrDefault();

    private async Task<(string Result, long Milliseconds)> OpenInEditor(string path, Action launch)
    {
        var started = _desktop.Now;
        var result = await WindowsCommandExecutor.OpenInEditorAsync(_switcher, path, () =>
        {
            launch();
            return Task.CompletedTask;
        }, CancellationToken.None);
        return (JsonSerializer.Serialize(result), _desktop.Now - started);
    }

    private Task<SwitchResult> OpenApp(string name, string target, Action launch) =>
        _switcher.OpenAppAsync(WindowsCommandExecutor.WindowsOf(new InstalledApp(name, target)), () =>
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
        public Dictionary<IntPtr, IntPtr> Owners { get; } = [];
        public List<IntPtr> Activations { get; } = [];
        public Func<IntPtr, bool>? CloseRequested { get; set; }
        public List<IntPtr> CloseRequests { get; } = [];

        public IntPtr Add(int number, string title, string process, uint? processId = null)
        {
            var handle = (IntPtr)number;
            _windows[handle] = new(new WindowIdentity(handle, processId ?? (uint)number, 1), title, process);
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

        public IReadOnlyList<IntPtr> Windows()
        {
            Enumerated?.Invoke();
            return _order.ToArray();
        }

        public DesktopWindow? Describe(IntPtr handle) => _windows.GetValueOrDefault(handle);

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

        public Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Now += (long)delay.TotalMilliseconds;
            foreach (var due in _events.Where(item => item.At <= Now).ToArray())
            {
                _events.Remove(due);
                due.Run();
            }
            return Task.CompletedTask;
        }
    }
}
