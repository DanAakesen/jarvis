using System.Text.Json;

namespace Jarvis.PcHost.Core;

public interface IExtensionBrowserPort
{
    bool IsConnected { get; }
    event Action<string>? TabRemoved;

    /// <summary>The id of the tab this open created, or null from an extension that does not report it.</summary>
    Task<string?> OpenUrlAsync(string url, CancellationToken cancellationToken);

    Task<BrowserTabPage> ListTabsAsync(int offset, int limit, CancellationToken cancellationToken);

    Task<JsonDocument> SendCommandAsync(
        string tabId,
        string method,
        JsonElement parameters,
        CancellationToken cancellationToken);

    Task DetachAsync(string tabId, CancellationToken cancellationToken);
}

public sealed record BrowserTabPage(IReadOnlyList<BrowserTab> Tabs, int? NextOffset);
