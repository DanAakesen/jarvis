using System.Text.Json;

namespace Jarvis.PcHost.Core;

/// <summary>
/// A command's place in line: what came before it, how it says the next one may be read, and whether Dan has
/// paused control since it was let through.
/// </summary>
public sealed record CommandTurn(Task Earlier, Action Launched)
{
    public static CommandTurn Alone { get; } = new(Task.CompletedTask, () => { });

    public Func<bool> Paused { get; init; } = () => false;
}

public enum CommandLane
{
    /// <summary>Waits for everything earlier, and nothing later starts until it is answered.</summary>
    InOrder,
    /// <summary>Starts beside other launches; raises its window only after everything earlier is answered.</summary>
    Launch,
    /// <summary>Takes no focus and reads no window, so it does not wait for launches still being answered.</summary>
    Beside,
}

/// <summary>
/// Takes commands in arrival order. A launch lets the next command be read as soon as its own start is done, so
/// two apps or an app and a web page start together. Its foreground work, and every command that types, points or
/// reads the screen, still waits for all earlier ones to be answered.
/// </summary>
public sealed class CommandOrder
{
    private Task _earlier = Task.CompletedTask;

    /// <summary>
    /// The lane for a command not yet validated. A web address is a launch only while the extension is connected:
    /// then Chrome is already running, and an app open before it cannot be what starts Chrome.
    /// </summary>
    public static CommandLane LaneFor(BridgeCommand command, bool extensionReady) => command.Command switch
    {
        "open_app" => CommandLane.Launch,
        "open_url" when extensionReady => CommandLane.Launch,
        "clipboard_read" or "clipboard_write" => CommandLane.Beside,
        "media" when command.Arguments.ValueKind == JsonValueKind.Object &&
            command.Arguments.TryGetProperty("action", out var action) &&
            action.ValueKind == JsonValueKind.String &&
            action.GetString() is "volume_up" or "volume_down" or "mute" => CommandLane.Beside,
        _ => CommandLane.InOrder,
    };

    /// <summary>Returns when the next command may be taken. Not to be called again before that.</summary>
    public async Task NextAsync(CommandLane lane, Func<CommandTurn, Task> run)
    {
        var earlier = _earlier;
        if (lane != CommandLane.Launch)
        {
            if (lane == CommandLane.InOrder) await earlier.ConfigureAwait(false);
            await run(CommandTurn.Alone).ConfigureAwait(false);
            return;
        }
        var launched = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var current = run(new CommandTurn(earlier, () => launched.TrySetResult()));
        _earlier = Task.WhenAll(earlier, current);
        await Task.WhenAny(launched.Task, current).ConfigureAwait(false);
    }
}
