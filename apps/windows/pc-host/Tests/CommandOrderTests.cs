using System.Diagnostics;
using System.Text.Json;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed partial class WindowSwitcherTests
{
    [Fact]
    public async Task TwoAppOpens_LaunchTogether_AndDependentInputWaitsForBothReceipts()
    {
        _desktop.Add(1, "Jarvis", "jarvis");
        _desktop.Foreground = 1;
        var queue = new Queue(_desktop, "Spotify", "Chrome");
        var firstWindow = new TaskCompletionSource();
        _desktop.Hold = firstWindow.Task;

        await queue.Take("open_app", new { app = "Spotify" });
        await queue.Take("open_app", new { app = "Chrome" });
        var next = queue.Take("uia_snapshot", new { });

        Assert.Equal(["Spotify.lnk", "Chrome.lnk"], queue.Launched);
        Assert.Empty(queue.Receipts);
        Assert.False(next.IsCompleted);

        // Chrome answers first and takes the front; Spotify's window comes later.
        _desktop.Foreground = _desktop.Add(3, "New Tab - Google Chrome", "chrome");
        _desktop.After(300, () => _desktop.Add(2, "Spotify", "spotify"));
        firstWindow.SetResult();
        await next;
        await queue.Settled;

        Assert.Equal(["Spotify", "Chrome", "uia_snapshot"], queue.Receipts.Select(receipt => receipt.Name));
        Assert.All(queue.Receipts.Take(2), receipt => Assert.False(receipt.Result.TryGetProperty("foreground", out _)));
        Assert.Equal(new IntPtr[] { 2, 3 }, _desktop.Activations.Distinct());
        Assert.Equal((IntPtr)3, _desktop.Foreground);
        Assert.NotEqual(queue.Receipts[0].Result.GetProperty("windowId").GetString(),
            queue.Receipts[1].Result.GetProperty("windowId").GetString());
        Assert.Equal(2, queue.Launched.Count);
    }

    [Fact]
    public async Task AppThatAnsweredAndWasCovered_IsStillTheOneRaised()
    {
        var chrome = _desktop.Add(3, "Mail - Google Chrome", "chrome", processId: 9);
        _desktop.Add(4, "Docs - Google Chrome", "chrome", processId: 9);
        _desktop.Add(1, "Jarvis", "jarvis");
        _desktop.Foreground = 1;
        var queue = new Queue(_desktop, "Spotify", "Chrome");
        var firstWindow = new TaskCompletionSource();
        _desktop.Hold = firstWindow.Task;

        await queue.Take("open_app", new { app = "Spotify" });
        await queue.Take("open_app", new { app = "Chrome" });
        _desktop.After(100, () => _desktop.Foreground = chrome);
        _desktop.After(300, () => _desktop.Add(2, "Spotify", "spotify"));
        firstWindow.SetResult();
        await queue.Settled;

        Assert.False(queue.Receipts[1].Result.TryGetProperty("foreground", out _));
        Assert.Equal(chrome, _desktop.Foreground);
    }

    [Fact]
    public async Task SameAppTwice_WaitsForTheFirstWindow()
    {
        var queue = new Queue(_desktop, "Spotify");
        var firstWindow = new TaskCompletionSource();
        _desktop.Hold = firstWindow.Task;

        await queue.Take("open_app", new { app = "Spotify" });
        var second = queue.Take("open_app", new { app = "Spotify" });
        Assert.Single(queue.Launched);
        Assert.False(second.IsCompleted);

        _desktop.After(100, () => _desktop.Foreground = _desktop.Add(2, "Spotify", "spotify"));
        firstWindow.SetResult();
        await second;
        await queue.Settled;

        Assert.Equal(2, queue.Launched.Count);
        Assert.Equal(queue.Receipts[0].Result.GetProperty("windowId").GetString(),
            queue.Receipts[1].Result.GetProperty("windowId").GetString());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StopOrPause_WhileAnAppWaitsItsTurn_RaisesNothingForIt(bool stopped)
    {
        _desktop.Add(1, "Jarvis", "jarvis");
        _desktop.Foreground = 1;
        var queue = new Queue(_desktop, "Spotify", "Chrome");
        var firstWindow = new TaskCompletionSource();
        _desktop.Hold = firstWindow.Task;
        using var stop = new CancellationTokenSource();

        await queue.Take("open_app", new { app = "Spotify" });
        await queue.Take("open_app", new { app = "Chrome" }, stop.Token);
        if (stopped) await stop.CancelAsync();
        else queue.Paused = true;
        _desktop.After(100, () =>
        {
            _desktop.Add(2, "Spotify", "spotify");
            _desktop.Add(3, "New Tab - Google Chrome", "chrome");
        });
        firstWindow.SetResult();
        await queue.Settled;

        Assert.DoesNotContain((IntPtr)3, _desktop.Activations);
    }

    [Fact]
    public async Task WebPage_StartsBesideAnAppOpen_AndChromeIsRaisedAfterIt()
    {
        _desktop.Add(1, "Jarvis", "jarvis");
        var chrome = _desktop.Add(3, "Mail - Google Chrome", "chrome", appId: "Chrome");
        _desktop.Foreground = 1;
        var queue = new Queue(_desktop, "Spotify") { ShowPage = () => _desktop.Foreground = chrome };
        var firstWindow = new TaskCompletionSource();
        _desktop.Hold = firstWindow.Task;

        await queue.Take("open_app", new { app = "Spotify" });
        await queue.Take("open_url", new { url = "https://example.com/" });
        var next = queue.Take("uia_snapshot", new { });

        Assert.Equal(["Spotify.lnk", "https://example.com/"], queue.Launched);
        Assert.Empty(queue.Receipts);
        Assert.False(next.IsCompleted);

        _desktop.After(300, () => _desktop.Add(2, "Spotify", "spotify"));
        firstWindow.SetResult();
        await next;
        await queue.Settled;

        Assert.Equal(["Spotify", "open_url", "uia_snapshot"], queue.Receipts.Select(receipt => receipt.Name));
        Assert.Equal(new IntPtr[] { 2, 3 }, _desktop.Activations.Distinct());
        Assert.Equal(chrome, _desktop.Foreground);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StopOrPause_WhileAWebPageWaitsItsTurn_DoesNotRaiseChrome(bool stopped)
    {
        _desktop.Add(1, "Jarvis", "jarvis");
        _desktop.Add(3, "Mail - Google Chrome", "chrome", appId: "Chrome");
        _desktop.Foreground = 1;
        var queue = new Queue(_desktop, "Spotify");
        var firstWindow = new TaskCompletionSource();
        _desktop.Hold = firstWindow.Task;
        using var stop = new CancellationTokenSource();

        await queue.Take("open_app", new { app = "Spotify" });
        await queue.Take("open_url", new { url = "https://example.com/" }, stop.Token);
        if (stopped) await stop.CancelAsync();
        else queue.Paused = true;
        _desktop.After(100, () => _desktop.Add(2, "Spotify", "spotify"));
        firstWindow.SetResult();
        await queue.Settled;

        Assert.DoesNotContain((IntPtr)3, _desktop.Activations);
    }

    [Theory]
    [InlineData("open_app", "app", "Spotify", CommandLane.Launch)]
    [InlineData("clipboard_read", "x", "", CommandLane.Beside)]
    [InlineData("clipboard_write", "text", "hello", CommandLane.Beside)]
    [InlineData("media", "action", "volume_up", CommandLane.Beside)]
    [InlineData("media", "action", "volume_down", CommandLane.Beside)]
    [InlineData("media", "action", "mute", CommandLane.Beside)]
    // Play and skip may be meant for the player an open before them starts.
    [InlineData("media", "action", "play_pause", CommandLane.InOrder)]
    [InlineData("media", "action", "next", CommandLane.InOrder)]
    [InlineData("open_folder", "relativePath", "jarvis", CommandLane.InOrder)]
    [InlineData("open_file", "relativePath", "jarvis", CommandLane.InOrder)]
    [InlineData("focus_window", "windowId", "w", CommandLane.InOrder)]
    [InlineData("close_app", "app", "Spotify", CommandLane.InOrder)]
    [InlineData("uia_act", "x", "", CommandLane.InOrder)]
    [InlineData("click_point", "x", "", CommandLane.InOrder)]
    [InlineData("active_window", "x", "", CommandLane.InOrder)]
    [InlineData("browser_act", "x", "", CommandLane.InOrder)]
    public void Lane_OnlyLetsIndependentCommandsOverlap(
        string name, string argument, string value, CommandLane expected) =>
        Assert.Equal(expected, CommandOrder.LaneFor(Command(name, new Dictionary<string, string> { [argument] = value }),
            extensionReady: true));

    [Fact]
    public void Lane_AWebPageWaitsUnlessChromeIsKnownToBeRunning()
    {
        var page = Command("open_url", new { url = "https://example.com/" });

        Assert.Equal(CommandLane.Launch, CommandOrder.LaneFor(page, extensionReady: true));
        Assert.Equal(CommandLane.InOrder, CommandOrder.LaneFor(page, extensionReady: false));
    }

    [Fact]
    public async Task Beside_RunsWhileALaunchWaits_ButNeverPassesAWaitingCommand()
    {
        var order = new CommandOrder();
        var window = new TaskCompletionSource();
        var ran = new List<string>();
        Task Take(CommandLane lane, string name, Task? answered = null) => order.NextAsync(lane, async turn =>
        {
            ran.Add(name);
            turn.Launched();
            await (answered ?? Task.CompletedTask);
        });

        await Take(CommandLane.Launch, "open", window.Task);
        await Take(CommandLane.Beside, "mute");
        var typing = Take(CommandLane.InOrder, "type");

        Assert.Equal(["open", "mute"], ran);
        Assert.False(typing.IsCompleted);
        // The reader takes nothing after a waiting command, so a later mute cannot reach the PC before it.
        window.SetResult();
        await typing;
        Assert.Equal(["open", "mute", "type"], ran);
    }

    private static BridgeCommand Command(string name, object arguments) =>
        new("1", "command", name, JsonSerializer.SerializeToElement(arguments), true);

    // What the host does with its queue, over the synthetic desktop: no process is started.
    private sealed class Queue
    {
        private readonly CommandOrder _order = new();
        private readonly WindowsCommandExecutor _executor;
        private readonly List<Task> _running = [];
        private int _taken;

        public Queue(FakeDesktop desktop, params string[] apps)
        {
            InstalledApp[] installed =
                [.. apps.Select(name => new InstalledApp(name, $"{name}.lnk", ExecutablePath: $@"C:\apps\{name}.exe"))];
            _executor = new WindowsCommandExecutor(null, null, desktop, () => installed,
                new SyntheticInput(desktop, () => false, () => { }),
                startApp: (ProcessStartInfo start) => Launched.Add(start.FileName));
        }

        public List<string> Launched { get; } = [];
        public List<(string Name, JsonElement Result)> Receipts { get; } = [];
        public bool Paused { get; set; }
        /// <summary>What the extension does to the desktop when it creates a tab.</summary>
        public Action? ShowPage { get; set; }
        public Task Settled => Task.WhenAll(_running);

        public Task Take(string name, object arguments, CancellationToken cancellationToken = default)
        {
            var command = new BridgeCommand($"{++_taken}", "command", name,
                JsonSerializer.SerializeToElement(arguments), true);
            return _order.NextAsync(CommandOrder.LaneFor(command, extensionReady: true), turn =>
            {
                var running = Run(command, turn with { Paused = () => Paused }, cancellationToken);
                _running.Add(running);
                return running;
            });
        }

        private async Task Run(BridgeCommand command, CommandTurn turn, CancellationToken cancellationToken)
        {
            try
            {
                var value = command.Command == "open_url"
                    ? await _executor.OpenInBrowserAsync(() =>
                    {
                        Launched.Add(command.Arguments.GetProperty("url").GetString()!);
                        ShowPage?.Invoke();
                        return Task.FromResult<object>(new { opened = true });
                    }, cancellationToken, turn: turn)
                    : await _executor.ExecuteAsync(command, cancellationToken, turn);
                Receipts.Add((command.Command == "open_app"
                    ? command.Arguments.GetProperty("app").GetString()!
                    : command.Command, JsonSerializer.SerializeToElement(value, JsonSerializerOptions.Web)));
            }
            catch (OperationCanceledException) { }
        }
    }
}
