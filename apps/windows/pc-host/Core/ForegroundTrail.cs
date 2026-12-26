namespace Jarvis.PcHost.Core;

// The windows that have held the foreground, latest last: what Dan worked in, which the stacking order alone
// does not tell. Noted on the UI thread and read by commands.
internal sealed class ForegroundTrail
{
    private const int MaxWindows = 16;
    private readonly List<WindowIdentity> _windows = [];
    private readonly Lock _gate = new();

    public void Note(WindowIdentity window)
    {
        lock (_gate)
        {
            _windows.Remove(window);
            _windows.Add(window);
            if (_windows.Count > MaxWindows) _windows.RemoveAt(0);
        }
    }

    /// <summary>The latest window that <paramref name="wanted"/> accepts.</summary>
    public WindowIdentity? Latest(Func<WindowIdentity, bool> wanted)
    {
        WindowIdentity[] windows;
        lock (_gate) windows = [.. _windows];
        for (var index = windows.Length - 1; index >= 0; index--)
            if (wanted(windows[index])) return windows[index];
        return null;
    }
}
