using System.Collections.Concurrent;

namespace Jarvis.PcHost.Core;

/// <summary>
/// A cancel source for every queued or running command; a cancel for any other id is not kept. A command runs
/// under that source's own token: a linked copy would hear of a cancel only later, on another thread, when the
/// input may already have been sent.
/// </summary>
public sealed class CommandCancellations(CancellationToken stopping = default)
{
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _pending = new(StringComparer.Ordinal);

    internal int Count => _pending.Count;

    /// <summary>False when this id is already queued or running, so it is not run a second time.</summary>
    public bool Add(string id)
    {
        var source = CancellationTokenSource.CreateLinkedTokenSource(stopping);
        if (_pending.TryAdd(id, source)) return true;
        source.Dispose();
        return false;
    }

    /// <summary>The token the command runs under; already cancelled when it is no longer wanted.</summary>
    public CancellationToken Start(string id, TimeSpan limit)
    {
        if (!_pending.TryGetValue(id, out var source)) return new CancellationToken(canceled: true);
        source.CancelAfter(limit);
        return source.Token;
    }

    // CancelAsync marks the token before it returns and runs what waits on it elsewhere, so the reader never stalls.
    public void Cancel(string id)
    {
        if (!_pending.TryGetValue(id, out var source)) return;
        try { _ = source.CancelAsync(); }
        catch (ObjectDisposedException) { } // The command has just finished.
    }

    public void Remove(string id)
    {
        if (_pending.TryRemove(id, out var source)) source.Dispose();
    }
}

/// <summary>The last step before input: the intended window is still in front and the command is still wanted.</summary>
public static class InputGuard
{
    public static void Run(
        WindowIdentity target,
        Func<IntPtr> foreground,
        Func<IntPtr, WindowIdentity?> identify,
        Action effect,
        CancellationToken cancellationToken,
        Action? stillTargeted = null)
    {
        if (target.Handle == IntPtr.Zero || !target.IsVerifiable || foreground() != target.Handle ||
            identify(target.Handle) != target)
            throw new UiAutomationRefusedException("stale");
        stillTargeted?.Invoke();
        cancellationToken.ThrowIfCancellationRequested();
        effect();
    }
}
