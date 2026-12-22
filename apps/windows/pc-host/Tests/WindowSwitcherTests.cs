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
        var id = await Open(() => _desktop.After(6000, () => _desktop.Add(2, "Untitled - Notepad", "notepad")));

        Assert.NotNull(id);
        Assert.Equal((IntPtr)2, _desktop.Foreground);
        Assert.Equal((IntPtr)2, _switcher.FindById(id));
    }

    [Fact]
    public async Task Open_PrefersTheNewWindow_AndOtherwiseUsesTheRunningOne()
    {
        var old = _desktop.Add(2, "Old - Notepad", "notepad");

        await Open(() => _desktop.After(1500, () => _desktop.Add(3, "Untitled - Notepad", "notepad")));
        Assert.Equal([3], _desktop.Activations);

        _desktop.Close(3);
        _desktop.Foreground = _chat;
        Assert.NotNull(await Open(() => { }));
        Assert.Equal(old, _desktop.Foreground);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Open_WithoutAConfirmedForeground_ReportsNothingAndBlocksOnlyThePreviousWindow(bool flashes)
    {
        var other = _desktop.Add(2, "Other", "other");
        _desktop.Add(3, "Untitled - Notepad", "notepad");
        // Windows either refuses the switch, or the previous window takes the foreground straight back.
        _desktop.Activated = handle =>
        {
            if (!flashes) return;
            _desktop.Foreground = handle;
            _desktop.After(100, () => _desktop.Foreground = _chat);
        };

        Assert.Null(await Open(() => { }));
        Assert.InRange(_desktop.Activations.Count, 1, 3);
        Assert.True(_switcher.PreviousStillInFront);

        _desktop.Foreground = other;
        Assert.False(_switcher.PreviousStillInFront);
        _desktop.Foreground = _chat;
        Assert.True(_switcher.PreviousStillInFront);
        await _desktop.DelayAsync(TimeSpan.FromSeconds(30), CancellationToken.None);
        Assert.False(_switcher.PreviousStillInFront);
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

        _desktop.Close(later);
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
        Task<string?> Run() => _switcher.OpenAsync(Notepad, () =>
        {
            launches++;
            _desktop.After(500, stop.Cancel);
            _desktop.After(1000, () => _desktop.Add(2, "Untitled - Notepad", "notepad"));
            return Task.CompletedTask;
        }, TimeSpan.FromSeconds(8), TimeSpan.FromSeconds(2), stop.Token);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(Run);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(Run);

        Assert.Equal(1, launches);
        Assert.Empty(_desktop.Activations);
        Assert.False(_switcher.PreviousStillInFront);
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
        Assert.Equal("not_found", await Refusal("uia_snapshot", new { }));
        Assert.Equal("not_found", await Refusal("window_capture", new { }));
        Assert.Equal("not_found", await Refusal("focus_window", new { windowId = Guid.NewGuid().ToString("D") }));
        Assert.Equal("not_allowed", await Refusal("focus_window", new { windowId, title = "Chat" }));
    }

    [Fact]
    public void OpenApp_OnlyAcceptsTheAppsOwnWindowAndKeepsTheOldResultForOldBackends()
    {
        var notepad = WindowsCommandExecutor.IsWindowOf(new InstalledApp("Notepad", @"C:\Windows\notepad.exe"));
        var word = WindowsCommandExecutor.IsWindowOf(new InstalledApp("Word", @"C:\Office\WINWORD.EXE"));
        DesktopWindow Window(string title, string process) => new(default, title, process);

        Assert.True(notepad(Window("Untitled - Notepad", "applicationframehost")));
        Assert.True(word(Window("Budget - Word", "winword")));
        Assert.False(notepad(Window("Notepad tips - Chat", "chat")));
        Assert.False(word(Window("Passwords", "1password")));

        string Json(string? windowId, bool identity) =>
            JsonSerializer.Serialize(WindowsCommandExecutor.OpenedResult("Notepad", windowId, identity));
        Assert.Equal("""{"opened":true,"app":"Notepad"}""", Json(null, false));
        Assert.Equal("""{"opened":true,"app":"Notepad","foreground":false}""", Json(null, true));
        Assert.Equal("""{"opened":true,"app":"Notepad","windowId":"a"}""", Json("a", true));
    }

    private Task<string?> Open(Action launch) => _switcher.OpenAsync(Notepad, () =>
    {
        launch();
        return Task.CompletedTask;
    }, TimeSpan.FromSeconds(8), TimeSpan.FromSeconds(2), CancellationToken.None);

    // A synthetic desktop with its own clock: nothing here touches a real window.
    private sealed class FakeDesktop : IWindowSystem
    {
        private readonly Dictionary<IntPtr, DesktopWindow> _windows = [];
        private readonly List<IntPtr> _order = [];
        private readonly List<(long At, Action Run)> _events = [];

        public long Now { get; private set; }
        public IntPtr Foreground { get; set; }
        public Action<IntPtr>? Activated { get; set; }
        public List<IntPtr> Activations { get; } = [];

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

        public IntPtr RootOwner(IntPtr handle) => handle;

        public IReadOnlyList<IntPtr> Windows() => _order.ToArray();

        public DesktopWindow? Describe(IntPtr handle) => _windows.GetValueOrDefault(handle);

        public void Activate(IntPtr handle)
        {
            Activations.Add(handle);
            if (Activated is null) Foreground = handle;
            else Activated(handle);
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
