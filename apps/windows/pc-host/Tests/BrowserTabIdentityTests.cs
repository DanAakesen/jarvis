using System.Text.Json;
using Jarvis.PcHost;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed class BrowserTabIdentityTests : IDisposable
{
    private static readonly WindowIdentity ChromeWindow = new(7, 70, 1);
    private readonly FakeExtension _extension = new();
    private readonly BrowserExecutor _browser;
    private Action _duringFieldCheck = () => { };
    private int _sent;

    public BrowserTabIdentityTests()
    {
        var keyboard = new WindowsKeyboardProvider(
            () => ChromeWindow.Handle,
            _ => ChromeWindow,
            () => { _duringFieldCheck(); return false; },
            inputs => { _sent++; return (uint)inputs.Length; });
        _browser = new BrowserExecutor(() => true, () => "Budget - Google Chrome", extensionPort: _extension,
            keyboardExecutor: new KeyboardExecutor(keyboard), focusedWindow: () => ChromeWindow);
    }

    [Fact]
    public async Task SameTitledTabs_OnlyTheSelectedOneIsFocusedAndReceivesKeys()
    {
        Assert.Equal(["tab_2"], await FocusedTabs());

        Assert.Equal("blocked", Code(await Record.ExceptionAsync(() => PressTab("tab_1"))));
        Assert.Equal(0, _sent);

        await PressTab("tab_2");
        Assert.Equal(1, _sent);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TabSwitchedDuringASafetyCheck_SendsNothing(bool duringPageCheck)
    {
        if (duringPageCheck) _extension.DuringPageCheck = () => _extension.Select("tab_1");
        else _duringFieldCheck = () => _extension.Select("tab_1");

        Assert.Equal("blocked", Code(await Record.ExceptionAsync(() => PressTab("tab_2"))));
        Assert.Equal(0, _sent);
    }

    [Fact]
    public async Task CancelledDuringTheLastSafetyCheck_SendsNothing()
    {
        using var stop = new CancellationTokenSource();
        _duringFieldCheck = stop.Cancel;

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => PressTab("tab_2", stop.Token));
        Assert.Equal(0, _sent);
    }

    [Fact]
    public async Task SeveralSelectedTabsWithTheSameTitle_NoneIsFocusedAndOnlyExplicitElementActionsRun()
    {
        // An extension not yet reloaded reports every window's active tab when it cannot read the last-focused one.
        _extension.Select("tab_1", "tab_2");

        Assert.Empty(await FocusedTabs());
        Assert.Equal("blocked", Code(await Record.ExceptionAsync(() => PressTab("tab_2"))));
        Assert.Equal(0, _sent);

        var snapshot = (BrowserSnapshot)await Run("browser_snapshot", new { tabId = "tab_1" });
        Assert.Null(Code(await Record.ExceptionAsync(() => Run("browser_act", new
        {
            tabId = "tab_1",
            snapshotId = snapshot.SnapshotId,
            action = "click",
            elementIndex = 0,
            confirmed = false,
        }))));
        Assert.Equal(["tab_1"], _extension.Clicked);
    }

    [Theory]
    [InlineData("tab_23", "tab_23")]
    [InlineData("tab_2,tab_23", "")]
    public async Task AcrossPages_AtMostOneSameTitledTabIsFocused(string selected, string focused)
    {
        _extension.TabCount = 25;
        _extension.Select(selected.Split(','));

        Assert.Equal(focused, string.Join(',', [.. await FocusedTabs(0), .. await FocusedTabs(20)]));
    }

    [Theory]
    [InlineData(false, true, "tab_41")]
    [InlineData(false, false, "tab_41")]
    [InlineData(true, true, null)]
    public async Task OpeningAnAddress_NamesItsTab_AndOpensOnceWithAnExtensionNotYetReloaded(bool old, bool focused, string? tabId)
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var name = $"jarvis-test-{Guid.NewGuid():N}";
        await using var port = new NativeMessagingBrowserPort(name);
        await using var relay = await BrowserStopTests.ConnectRelayAsync(port, name, limit.Token);
        var opens = 0;

        var opening = port.OpenUrlAsync("https://example.com/", limit.Token);
        await Answer(request => old
            ? new { id = request.GetProperty("id").GetString(), type = "error", error = "not_allowed" }
            : Opened(request, "tab_41"));
        if (old) await Answer(request => Opened(request, null));

        Assert.Equal(tabId, await opening);
        Assert.Equal(1, opens);

        if (!old && !focused)
        {
            var rejected = port.OpenUrlAsync("https://example.com/", limit.Token);
            await Answer(request => new { id = request.GetProperty("id").GetString(), type = "error", error = "not_created" });
            Assert.Equal("not_created", (await Assert.ThrowsAsync<BrowserActionRefusedException>(() => rejected)).Code);
        }

        object Opened(JsonElement request, string? tab)
        {
            opens++;
            Assert.Equal(tab is not null, request.TryGetProperty("identify", out _));
            return new
            {
                id = request.GetProperty("id").GetString(),
                type = "result",
                result = tab is null
                    ? (object)new { opened = true, focused = true }
                    : new { opened = true, focused, tabId = tab },
            };
        }

        async Task Answer(Func<JsonElement, object> reply)
        {
            using var request = JsonDocument.Parse(
                (await NativeMessagingBrowserPort.ReadFrameAsync(relay, limit.Token))!);
            var payload = JsonSerializer.SerializeToUtf8Bytes(reply(request.RootElement));
            await relay.WriteAsync(BitConverter.GetBytes(payload.Length), limit.Token);
            await relay.WriteAsync(payload, limit.Token);
        }
    }

    public void Dispose() => _browser.Dispose();

    private async Task<string[]> FocusedTabs(int offset = 0)
    {
        var listed = JsonSerializer.SerializeToElement(await Run("browser_tabs", new { offset }));
        return [.. listed.GetProperty("tabs").EnumerateArray()
            .Where(tab => tab.GetProperty("Focused").GetBoolean())
            .Select(tab => tab.GetProperty("Id").GetString()!)];
    }

    private static string? Code(Exception? exception) => exception switch
    {
        BrowserActionRefusedException refused => refused.Code,
        UiAutomationRefusedException refused => refused.Code,
        _ => exception?.GetType().Name,
    };

    private Task<object> Run(string command, object arguments, CancellationToken cancellationToken = default) =>
        _browser.ExecuteAsync(
            new BridgeCommand("1", "command", command, JsonSerializer.SerializeToElement(arguments)), cancellationToken);

    private async Task PressTab(string tabId, CancellationToken cancellationToken = default)
    {
        var snapshot = (BrowserSnapshot)await Run("browser_snapshot", new { tabId }, cancellationToken);
        await Run("browser_act", new
        {
            tabId,
            snapshotId = snapshot.SnapshotId,
            action = "keys",
            keys = new[] { "Tab" },
            closeIntent = false,
            confirmed = false,
        }, cancellationToken);
    }

    private sealed class FakeExtension : IExtensionBrowserPort
    {
        private HashSet<string> _selected = ["tab_2"];

        public Action DuringPageCheck { get; set; } = () => { };
        public int TabCount { get; set; } = 2;
        public List<string> Clicked { get; } = [];
        public bool IsConnected => true;
        public event Action<string>? TabRemoved { add { } remove { } }

        public void Select(params string[] tabIds) => _selected = [.. tabIds];

        public Task<string?> OpenUrlAsync(string url, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task<BrowserTabPage> ListTabsAsync(int offset, int limit, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            BrowserTab[] tabs = [.. Enumerable.Range(1, TabCount).Skip(offset).Take(limit).Select(number =>
                new BrowserTab($"tab_{number}", "Budget", $"https://example.com/{number}",
                    _selected.Contains($"tab_{number}")))];
            var next = offset + tabs.Length;
            return Task.FromResult(new BrowserTabPage(tabs, next < TabCount ? next : null));
        }

        public Task<JsonDocument> SendCommandAsync(
            string tabId, string method, JsonElement parameters, CancellationToken cancellationToken)
        {
            if (method == "Runtime.callFunctionOn") Clicked.Add(tabId);
            var result = method switch
            {
                "Runtime.evaluate" => Evaluate(parameters),
                "Runtime.getProperties" when parameters.GetProperty("objectId").GetString() == "elements" =>
                    """{"result":[{"name":"0","value":{"objectId":"button"}}]}""",
                "Runtime.getProperties" => """
                    {"result":[{"name":"node","value":{"objectId":"node"}},{"name":"role","value":{"value":"button"}},
                    {"name":"name","value":{"value":"Save"}},{"name":"value","value":{"value":""}},
                    {"name":"fingerprint","value":{"value":"save"}},{"name":"sensitive","value":{"value":false}}]}
                    """,
                "Runtime.callFunctionOn" => """{"result":{"type":"object","value":{"status":"acted"}}}""",
                _ => "{}",
            };
            return Task.FromResult(JsonDocument.Parse($$"""{"id":1,"result":{{result}}}"""));
        }

        // The installed extension accepts only this evaluate shape.
        private string Evaluate(JsonElement parameters)
        {
            var expression = parameters.GetProperty("expression").GetString()!;
            if (parameters.EnumerateObject().Count() != 4 ||
                !parameters.TryGetProperty("objectGroup", out var group) ||
                !group.GetString()!.StartsWith("jarvis-", StringComparison.Ordinal) ||
                parameters.GetProperty("returnByValue").GetBoolean() ||
                !expression.StartsWith("(() => {", StringComparison.Ordinal) ||
                !expression.Contains("document.querySelectorAll", StringComparison.Ordinal))
                throw new BrowserActionRefusedException("not_allowed");

            if (!expression.Contains("activeElement", StringComparison.Ordinal))
                return """{"result":{"type":"object","objectId":"elements"}}""";
            DuringPageCheck();
            return """{"result":{"type":"boolean","value":false}}""";
        }

        public Task DetachAsync(string tabId, CancellationToken cancellationToken) => Task.CompletedTask;
    }
}
