namespace Jarvis.PcHost.Core;

// A reading waits as long as the other app takes to answer, however long it stays frozen. It changes nothing there,
// so a stopped command leaves it behind, and that window is not read again until it has answered.
internal sealed class StoppableReads
{
    // Each one left behind holds a thread while its app stays frozen.
    private const int MaxOut = 4;
    private readonly Lock _gate = new();
    private readonly Dictionary<IntPtr, Task> _out = [];

    // What a read left behind by a stop still returns is handed to abandoned, to be let go of.
    public T Run<T>(IntPtr window, Func<T> read, CancellationToken cancellationToken, Action<T>? abandoned = null)
    {
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Task? busy = null;
            Task<T>? reading;
            lock (_gate)
            {
                reading = Start(window, read);
                if (reading is null) busy = _out.TryGetValue(window, out var own) ? own : Task.WhenAny(_out.Values);
            }
            if (reading is not null)
            {
                try
                {
                    var result = reading.WaitAsync(cancellationToken).GetAwaiter().GetResult();
                    cancellationToken.ThrowIfCancellationRequested();
                    return result;
                }
                catch (OperationCanceledException) when (abandoned is not null)
                {
                    _ = reading.ContinueWith(late => abandoned(late.Result),
                        TaskContinuationOptions.OnlyOnRanToCompletion);
                    throw;
                }
            }
            Task.WhenAny(busy!).Wait(cancellationToken);
        }
    }

    // Null, without waiting, while the window's earlier read is still out or as many as allowed are.
    public Task<T>? Start<T>(IntPtr window, Func<T> read)
    {
        lock (_gate)
        {
            foreach (var answered in _out.Where(entry => entry.Value.IsCompleted).ToArray())
                _out.Remove(answered.Key);
            if (_out.ContainsKey(window) || _out.Count == MaxOut) return null;
            var reading = Task.Run(read);
            _ = reading.ContinueWith(late => late.Exception, TaskContinuationOptions.OnlyOnFaulted);
            _out[window] = reading;
            return reading;
        }
    }
}

// A call into another app cannot be stopped once sent. It is waited for a limited time, no second one for its window
// starts while it is still out, and an answer or failure that comes later is dropped.
internal sealed class BoundedCall
{
    private readonly StoppableReads _calls = new();

    /// <summary>Null when the call failed, took too long or one is still out for the window.</summary>
    public T? Try<T>(IntPtr window, Func<T?> call, TimeSpan limit, CancellationToken cancellationToken)
        where T : class
    {
        cancellationToken.ThrowIfCancellationRequested();
        var sent = _calls.Start(window, () =>
        {
            try { return call(); }
            catch { return null; }
        });
        return sent is not null && sent.Wait((int)limit.TotalMilliseconds, cancellationToken) ? sent.Result : null;
    }
}
