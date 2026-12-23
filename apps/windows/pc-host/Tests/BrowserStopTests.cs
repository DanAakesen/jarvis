using System.IO.Pipes;
using System.Text.Json;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed class BrowserStopTests
{
    internal static async Task<NamedPipeClientStream> ConnectRelayAsync(
        NativeMessagingBrowserPort port, string pipeName, CancellationToken cancellationToken)
    {
        var relay = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, PipeOptions.Asynchronous);
        await relay.ConnectAsync(cancellationToken);
        while (!port.IsConnected) await Task.Delay(10, cancellationToken);
        return relay;
    }

    [Fact]
    public async Task A_stop_while_a_command_is_being_written_cannot_swallow_the_next_one()
    {
        using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var name = $"jarvis-test-{Guid.NewGuid():N}";
        await using var port = new NativeMessagingBrowserPort(name);
        await using var relay = await ConnectRelayAsync(port, name, limit.Token);

        using var stop = new CancellationTokenSource();
        var stopped = port.DetachAsync("tab_1", stop.Token);
        var header = new byte[sizeof(int)];
        await relay.ReadExactlyAsync(header, limit.Token);
        await stop.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => stopped);

        // The next command must not be read as the rest of the stopped one.
        var next = port.DetachAsync("tab_2", limit.Token);
        var rest = new byte[BitConverter.ToInt32(header)];
        Assert.Equal(0, await relay.ReadAtLeastAsync(rest, rest.Length, throwOnEndOfStream: false, limit.Token));
        await Assert.ThrowsAsync<BrowserActionRefusedException>(() => next);

        await using var reconnected = await ConnectRelayAsync(port, name, limit.Token);
        var after = port.DetachAsync("tab_3", limit.Token);
        var payload = await NativeMessagingBrowserPort.ReadFrameAsync(reconnected, limit.Token);
        using var frame = JsonDocument.Parse(payload!);
        Assert.Equal("tab_3", frame.RootElement.GetProperty("tabId").GetString());
    }
}
