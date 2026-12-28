namespace Jarvis.PcHost.Core;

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
