using System.Text.Json;
using System.Text.Json.Serialization;

namespace Jarvis.PcHost.Core;

public sealed record BridgeCommand(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("arguments")] JsonElement Arguments);

public sealed record BridgeResponse(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("result")] object? Result = null,
    [property: JsonPropertyName("error")] string? Error = null);

// One command or response line, and the native-messaging frame, may not exceed these sizes.
public static class BridgeProtocol
{
    public const int MaxMessageBytes = 128 * 1024;
    public const int MaxResponseBytes = 1_050_000;
}
