namespace Jarvis.PcHost.Core;

// Listing the installed apps takes seconds, too long to repeat before every launch. A list is kept
// for as long as the much cheaper fingerprint of its sources stays the same.
internal sealed class InstalledAppCache(Func<string> fingerprint, Func<IReadOnlyList<InstalledApp>> scan)
{
    private readonly Lock _gate = new();
    private (string State, Task<IReadOnlyList<InstalledApp>> Apps)? _kept;
    private IReadOnlyList<InstalledApp>? _last;
    private Task _refresh = Task.CompletedTask;

    /// <summary>
    /// The kept list, or a new reading when it no longer stands. A reading under way is shared, and until it
    /// ends the previous list serves a caller that finds it <paramref name="usable"/>.
    /// </summary>
    public Task<IReadOnlyList<InstalledApp>> Load(
        bool fresh = false, Func<IReadOnlyList<InstalledApp>, bool>? usable = null)
    {
        var state = fingerprint();
        Task<IReadOnlyList<InstalledApp>> current;
        IReadOnlyList<InstalledApp>? previous;
        lock (_gate)
        {
            if (_kept is { Apps.IsCompletedSuccessfully: true } read) _last = read.Apps.Result;
            if (fresh || _kept is not { } kept || kept.State != state || kept.Apps.IsFaulted)
                _kept = kept = (state, Task.Run(scan));
            (current, previous) = (kept.Apps, _last);
        }
        return !fresh && !current.IsCompletedSuccessfully && previous is not null && usable?.Invoke(previous) == true
            ? Task.FromResult(previous)
            : current;
    }

    /// <summary>
    /// Reads again in the background, for what the fingerprint cannot see. The kept list serves until then.
    /// </summary>
    public Task Refresh()
    {
        lock (_gate)
        {
            if (_refresh.IsCompleted)
            {
                _refresh = Task.Run(() =>
                {
                    var state = fingerprint();
                    var apps = scan();
                    lock (_gate) _kept = (state, Task.FromResult(apps));
                });
            }
            return _refresh;
        }
    }
}
