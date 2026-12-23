using System.Collections.Concurrent;

namespace Jarvis.PcHost.Core;

/// <summary>A token for every queued or running command. A cancel for any other id is not kept.</summary>
public sealed class CommandCancellations
{
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _pending = new(StringComparer.Ordinal);

    internal int Count => _pending.Count;

    public CancellationToken Add(string id) => _pending.GetOrAdd(id, static _ => new CancellationTokenSource()).Token;

    // CancelAsync marks the token at once and runs what waits on it elsewhere, so the reader never stalls.
    public void Cancel(string id)
    {
        if (_pending.TryGetValue(id, out var source)) _ = source.CancelAsync();
    }

    public void Remove(string id) => _pending.TryRemove(id, out _);
}

/// <summary>The last step before input: the intended window is still in front and the command is still wanted.</summary>
public static class InputGuard
{
    public static void Run(
        WindowIdentity target,
        Func<IntPtr> foreground,
        Func<IntPtr, WindowIdentity?> identify,
        Action effect,
        CancellationToken cancellationToken)
    {
        if (target.Handle == IntPtr.Zero || foreground() != target.Handle || identify(target.Handle) != target)
            throw new UiAutomationRefusedException("stale");
        cancellationToken.ThrowIfCancellationRequested();
        effect();
    }
}
