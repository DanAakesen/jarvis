using System.Text.Json;

namespace Jarvis.PcHost.Core.Tests;

public sealed class BrowserExecutorTests
{
    [Fact]
    public async Task Chrome_is_reached_through_the_extension_only_so_no_debugging_port_is_read()
    {
        using var http = new HttpClient(new NoDebugPortHandler());
        using var browser = new BrowserExecutor(() => true, () => null, http);
        using var arguments = JsonDocument.Parse("{}");
        var command = new BridgeCommand(Guid.NewGuid().ToString("D"), "command", "browser_tabs", arguments.RootElement);

        var refused = await Assert.ThrowsAsync<BrowserActionRefusedException>(
            () => browser.ExecuteAsync(command, CancellationToken.None));

        Assert.Equal("not_found", refused.Code);
        await Assert.ThrowsAsync<HttpRequestException>(() => http.GetAsync("http://127.0.0.1:9222/json/list"));
    }
}
