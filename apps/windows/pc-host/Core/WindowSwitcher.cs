namespace Jarvis.PcHost.Core;

// Tells two windows apart even after Windows reuses a handle. None of this leaves the PC.
public readonly record struct WindowIdentity(IntPtr Handle, uint ProcessId, long ProcessStartTicks);

public sealed record DesktopWindow(WindowIdentity Identity, string Title, string ProcessName);

public interface IWindowSystem
{
    long Now { get; }
    IntPtr Foreground { get; }
    IntPtr RootOwner(IntPtr handle);
    // The titled windows on screen, top-most first.
    IReadOnlyList<IntPtr> Windows();
    // Null when the handle is no longer a titled window on screen.
    DesktopWindow? Describe(IntPtr handle);
    void Activate(IntPtr handle);
    Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken);
}

/// <summary>Confirms that a switch ended in the intended window, and finds a window again after its title changes.</summary>
public sealed class WindowSwitcher(IWindowSystem system)
{
    private const int MaxRemembered = 32, MaxTitles = 4, StablePolls = 3, MaxActivations = 3, PollsPerActivation = 5;
    private const long BlockMilliseconds = 30_000;
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(100);
    private static readonly TimeSpan FocusTimeout = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan SameAppGrace = TimeSpan.FromSeconds(5);
    private readonly List<Remembered> _remembered = [];
    private IntPtr _leftBehind;
    private long _leftBehindAt;

    /// <summary>An unconfirmed switch has left the previous window in front, so nothing may be sent to it.</summary>
    public bool PreviousStillInFront =>
        _leftBehind != IntPtr.Zero && system.Now - _leftBehindAt < BlockMilliseconds && IsInFront(_leftBehind);

    /// <summary>The id that finds this window again while it is open.</summary>
    public string? Remember(IntPtr handle)
    {
        if (handle == IntPtr.Zero || system.Describe(handle) is not { } window) return null;
        var entry = _remembered.Find(item => item.Identity == window.Identity) ?? new Remembered(window.Identity);
        _remembered.Remove(entry);
        _remembered.Add(entry);
        if (_remembered.Count > MaxRemembered) _remembered.RemoveAt(0);
        entry.Titles.Remove(window.Title);
        entry.Titles.Add(window.Title);
        if (entry.Titles.Count > MaxTitles) entry.Titles.RemoveAt(0);
        return entry.Id;
    }

    public IntPtr FindById(string windowId)
    {
        var entry = _remembered.Find(item => item.Id.Equals(windowId, StringComparison.OrdinalIgnoreCase));
        return entry is not null && IsStillOpen(entry) ? entry.Identity.Handle : IntPtr.Zero;
    }

    /// <summary>A window with this title now, else the only one Jarvis saw with it before its title changed.</summary>
    public IntPtr FindByTitle(string title)
    {
        var current = system.Windows().FirstOrDefault(handle => system.Describe(handle)?.Title == title);
        if (current != IntPtr.Zero) return current;
        var earlier = _remembered.Where(entry => entry.Titles.Contains(title) && IsStillOpen(entry)).Take(2).ToArray();
        return earlier.Length == 1 ? earlier[0].Identity.Handle : IntPtr.Zero;
    }

    /// <summary>Returns the window's id once it is in front, or null when Windows did not put it there.</summary>
    public Task<string?> FocusAsync(IntPtr handle, CancellationToken cancellationToken) =>
        SwitchAsync(() => handle, system.Foreground, FocusTimeout, cancellationToken);

    /// <summary>Launches and waits for a wanted window to be in front; null when none got there in time.</summary>
    public async Task<string?> OpenAsync(
        Func<DesktopWindow, bool> wanted,
        Func<Task> launch,
        TimeSpan timeout,
        TimeSpan grace,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var previous = system.Foreground;
        var previousWindow = previous == IntPtr.Zero ? null : system.Describe(previous);
        var before = Matching(wanted).Select(window => window.Identity).ToHashSet();
        await launch().ConfigureAwait(false);

        // An app already in front may still be about to show its new window.
        if (previousWindow is not null && wanted(previousWindow) && grace < SameAppGrace) grace = SameAppGrace;
        var graceEnds = system.Now + (long)Math.Min(grace.TotalMilliseconds, timeout.TotalMilliseconds * 0.8);

        IntPtr Pick()
        {
            var front = system.Foreground;
            if (front != IntPtr.Zero && system.Describe(front) is { } current && wanted(current) &&
                (front != previous || !before.Contains(current.Identity) || current.Title != previousWindow?.Title))
                return front;
            var matches = Matching(wanted).ToArray();
            var choice = matches.FirstOrDefault(window => !before.Contains(window.Identity)) ??
                (system.Now >= graceEnds ? matches.FirstOrDefault() : null);
            return choice?.Identity.Handle ?? IntPtr.Zero;
        }

        return await SwitchAsync(Pick, previous, timeout, cancellationToken).ConfigureAwait(false);
    }

    private async Task<string?> SwitchAsync(
        Func<IntPtr> pick,
        IntPtr previous,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var started = system.Now;
        var last = IntPtr.Zero;
        int stable = 0, activations = 0, nextActivation = 0;
        for (var poll = 0; ; poll++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var target = pick();
            if (target != last) (last, stable, activations, nextActivation) = (target, 0, 0, poll);
            if (target != IntPtr.Zero)
            {
                if (IsInFront(target))
                {
                    if (++stable >= StablePolls && Remember(target) is { } windowId)
                    {
                        _leftBehind = IntPtr.Zero;
                        return windowId;
                    }
                }
                else
                {
                    stable = 0;
                    if (activations < MaxActivations && poll >= nextActivation)
                    {
                        system.Activate(target);
                        activations++;
                        nextActivation = poll + PollsPerActivation;
                    }
                }
            }
            if (system.Now - started >= timeout.TotalMilliseconds) break;
            await system.DelayAsync(Poll, cancellationToken).ConfigureAwait(false);
        }

        _leftBehind = previous;
        _leftBehindAt = system.Now;
        return null;
    }

    private IEnumerable<DesktopWindow> Matching(Func<DesktopWindow, bool> wanted) =>
        system.Windows().Select(system.Describe).OfType<DesktopWindow>().Where(wanted);

    // A dialog of the window counts as the window.
    private bool IsInFront(IntPtr target)
    {
        var front = system.Foreground;
        return front != IntPtr.Zero && (front == target || system.RootOwner(front) == target);
    }

    private bool IsStillOpen(Remembered entry) =>
        system.Describe(entry.Identity.Handle)?.Identity == entry.Identity;

    private sealed class Remembered(WindowIdentity identity)
    {
        public string Id { get; } = Guid.NewGuid().ToString("D");
        public WindowIdentity Identity { get; } = identity;
        public List<string> Titles { get; } = [];
    }
}
