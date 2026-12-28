namespace Jarvis.PcHost.Core;

// A reading waits as long as the other app takes to answer, however long it stays frozen. It changes nothing there,
// so a stopped command leaves it behind, and that window is not read again until it has answered.
internal sealed class StoppableReads
{
    // Each one left behind holds a thread while its app stays frozen.
    private const int MaxOut = 4;
    private readonly Lock _gate = new();
    private readonly Dictionary<IntPtr, Task> _out = [];

    public T Run<T>(IntPtr window, Func<T> read, CancellationToken cancellationToken)
    {
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            Task? busy;
            Task<T>? reading = null;
            lock (_gate)
            {
                foreach (var answered in _out.Where(entry => entry.Value.IsCompleted).ToArray())
                    _out.Remove(answered.Key);
                if (!_out.TryGetValue(window, out busy))
                {
                    if (_out.Count < MaxOut) _out[window] = reading = Task.Run(read);
                    else busy = Task.WhenAny(_out.Values);
                }
            }
            if (reading is not null)
            {
                _ = reading.ContinueWith(late => late.Exception, TaskContinuationOptions.OnlyOnFaulted);
                var result = reading.WaitAsync(cancellationToken).GetAwaiter().GetResult();
                cancellationToken.ThrowIfCancellationRequested();
                return result;
            }
            Task.WhenAny(busy!).Wait(cancellationToken);
        }
    }
}

// A call into another app cannot be stopped once sent. It is waited for a limited time, no second one starts while
// it is still out, and an answer or failure that comes later is dropped.
internal sealed class BoundedCall
{
    private readonly Lock _gate = new();
    private Task _last = Task.CompletedTask;

    /// <summary>Null when the call failed, took too long or one is still out.</summary>
    public T? Try<T>(Func<T?> call, TimeSpan limit, CancellationToken cancellationToken) where T : class
    {
        cancellationToken.ThrowIfCancellationRequested();
        Task<T?> sent;
        lock (_gate)
        {
            if (!_last.IsCompleted) return null;
            _last = sent = Task.Run(() =>
            {
                try { return call(); }
                catch { return null; }
            });
        }
        return sent.Wait((int)limit.TotalMilliseconds, cancellationToken) ? sent.Result : null;
    }
}
