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
        var listed = JsonSerializer.SerializeToElement(await Run("browser_tabs", new { }));
        Assert.Equal(["tab_2"], listed.GetProperty("tabs").EnumerateArray()
            .Where(tab => tab.GetProperty("Focused").GetBoolean())
            .Select(tab => tab.GetProperty("Id").GetString()));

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
    public async Task SeveralSelectedTabsWithTheSameTitle_SendNothing()
    {
        // The extension reports every window's active tab when it cannot read the last-focused window.
        _extension.Select("tab_1", "tab_2");

        Assert.Equal("blocked", Code(await Record.ExceptionAsync(() => PressTab("tab_2"))));
        Assert.Equal(0, _sent);
    }

    public void Dispose() => _browser.Dispose();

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
        public bool IsConnected => true;
        public event Action<string>? TabRemoved { add { } remove { } }

        public void Select(params string[] tabIds) => _selected = [.. tabIds];

        public Task OpenUrlAsync(string url, CancellationToken cancellationToken) => throw new NotSupportedException();

        public Task<BrowserTabPage> ListTabsAsync(int offset, int limit, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            BrowserTab[] tabs = [.. new[] { "tab_1", "tab_2" }.Select(id =>
                new BrowserTab(id, "Budget", "https://example.com/" + id, _selected.Contains(id)))];
            return Task.FromResult(new BrowserTabPage(tabs, null));
        }

        public Task<JsonDocument> SendCommandAsync(
            string tabId, string method, JsonElement parameters, CancellationToken cancellationToken)
        {
            var result = method switch
            {
                "Runtime.evaluate" => Evaluate(parameters),
                "Runtime.getProperties" => """{"result":[]}""",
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
