namespace Jarvis.PcHost.Core;

// Tells two windows apart even after Windows reuses a handle. None of this leaves the PC.
public readonly record struct WindowIdentity(IntPtr Handle, uint ProcessId, long ProcessStartTicks);

public sealed record DesktopWindow(WindowIdentity Identity, string Title, string ProcessName, string AppId = "");

// Own: the window's process says it is the app. Named: its whole title is the app's name.
public sealed record AppWindows(
    Func<DesktopWindow, bool> Wanted,
    Func<DesktopWindow, bool> Own,
    Func<DesktopWindow, bool> Named);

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
    // Asks the window to close; false when the request could not be delivered.
    bool RequestClose(IntPtr handle);
    Task DelayAsync(TimeSpan delay, CancellationToken cancellationToken);
}

// WindowId names the intended window, when there was one; InFront says whether it got there.
public readonly record struct SwitchResult(string? WindowId, bool InFront);

/// <summary>Confirms that a switch ended in the intended window, and finds a window again after its title changes.</summary>
public sealed class WindowSwitcher(IWindowSystem system)
{
    private const int MaxRemembered = 32, MaxTitles = 4, StablePolls = 3, MaxActivations = 3, PollsPerActivation = 5;
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(100);
    private static readonly TimeSpan FocusTimeout = TimeSpan.FromSeconds(2);
    private readonly List<Remembered> _remembered = [];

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

    /// <summary>
    /// The one window with this title now, else the only one Jarvis saw with it before its title changed.
    /// Nothing when several windows fit.
    /// </summary>
    public IntPtr FindByTitle(string title)
    {
        var current = system.Windows().Where(handle => system.Describe(handle)?.Title == title).Take(2).ToArray();
        if (current.Length > 0) return current.Length == 1 ? current[0] : IntPtr.Zero;
        var earlier = _remembered.Where(entry => entry.Titles.Contains(title) && IsStillOpen(entry)).Take(2).ToArray();
        return earlier.Length == 1 ? earlier[0].Identity.Handle : IntPtr.Zero;
    }

    public IReadOnlyList<DesktopWindow> Find(Func<DesktopWindow, bool> wanted) => Matching(wanted).ToArray();

    /// <summary>True while the remembered window, or a dialog of it, is in front.</summary>
    public bool IsInFront(string windowId) =>
        FindById(windowId) is var handle && handle != IntPtr.Zero && IsInFront(handle);

    /// <summary>Returns the window's id once it is in front, or null when Windows did not put it there.</summary>
    public async Task<string?> FocusAsync(IntPtr handle, CancellationToken cancellationToken)
    {
        var identity = system.Describe(handle)?.Identity;
        var result = await SwitchAsync(() => identity, FocusTimeout, cancellationToken).ConfigureAwait(false);
        return result.InFront ? result.WindowId : null;
    }

    /// <summary>
    /// Launches, then confirms that the new window is in front. When none shows up within <paramref name="settle"/>,
    /// <paramref name="running"/> picks which already open window was meant, or none.
    /// </summary>
    public Task<SwitchResult> OpenAsync(
        Func<DesktopWindow, bool> wanted,
        Func<IReadOnlyList<DesktopWindow>, DesktopWindow?> running,
        Func<Task> launch,
        TimeSpan timeout,
        TimeSpan settle,
        CancellationToken cancellationToken) =>
        LaunchAsync(wanted, running, null, launch, timeout, settle, cancellationToken);

    /// <summary>
    /// The same for an installed app: windows its process identifies win over matching titles, and between
    /// several of them only one that takes the front counts.
    /// </summary>
    public Task<SwitchResult> OpenAppAsync(
        AppWindows app,
        Func<Task> launch,
        TimeSpan timeout,
        TimeSpan settle,
        CancellationToken cancellationToken) =>
        LaunchAsync(app.Wanted, OnlyMainWindow, app, launch, timeout, settle, cancellationToken);

    private async Task<SwitchResult> LaunchAsync(
        Func<DesktopWindow, bool> wanted,
        Func<IReadOnlyList<DesktopWindow>, DesktopWindow?> running,
        AppWindows? app,
        Func<Task> launch,
        TimeSpan timeout,
        TimeSpan settle,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var previous = system.Foreground;
        var previousTitle = system.Describe(previous)?.Title;
        var before = Matching(wanted).Select(window => window.Identity).ToHashSet();
        var existed = app is null ? [] : Matching(_ => true).Select(window => window.Identity).ToHashSet();
        cancellationToken.ThrowIfCancellationRequested();
        await launch().ConfigureAwait(false);
        var settled = system.Now + (long)Math.Min(settle.TotalMilliseconds, timeout.TotalMilliseconds * 0.8);

        WindowIdentity? Pick()
        {
            var matches = Matching(wanted).ToArray();
            var front = system.Foreground;
            if (app is not null)
            {
                var own = matches.Where(app.Own).ToArray();
                // Another program's "B - Codex" that was open all along is not Codex, unless the launch raised it.
                matches = own.Length > 0 ? own : matches.Where(window => app.Named(window) ||
                    !existed.Contains(window.Identity) ||
                    window.Identity.Handle == front && front != previous).ToArray();
            }
            var current = matches.FirstOrDefault(window => window.Identity.Handle == front);
            if (current is not null &&
                (front != previous || !before.Contains(current.Identity) || current.Title != previousTitle))
                return current.Identity;
            var added = matches.Where(window => !before.Contains(window.Identity)).ToArray();
            // Several new windows and none preferred: wait for one to take the front instead of guessing.
            if (added.Length > 0) return running(added)?.Identity;
            // With several possible windows and none preferred, only the one already in front is unambiguous.
            return system.Now < settled ? null : (running(matches) ?? current)?.Identity;
        }

        return await SwitchAsync(Pick, timeout, cancellationToken).ConfigureAwait(false);
    }

    private async Task<SwitchResult> SwitchAsync(
        Func<WindowIdentity?> pick,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        var started = system.Now;
        WindowIdentity? last = null;
        int stable = 0, activations = 0, nextActivation = 0;
        for (var poll = 0; ; poll++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var target = pick();
            if (target != last) (last, stable, activations, nextActivation) = (target, 0, 0, poll);
            // Never activate a handle that Windows has since given to another window.
            if (target is { } window && IsSameWindow(window))
            {
                if (IsInFront(window.Handle))
                {
                    if (++stable >= StablePolls && Remember(window.Handle) is { } windowId) return new(windowId, true);
                }
                else
                {
                    stable = 0;
                    if (poll >= nextActivation)
                    {
                        // Refused every time: say so now so it can be corrected, without waiting out the timeout.
                        if (activations == MaxActivations) break;
                        cancellationToken.ThrowIfCancellationRequested();
                        system.Activate(window.Handle);
                        activations++;
                        nextActivation = poll + PollsPerActivation;
                    }
                }
            }
            if (system.Now - started >= timeout.TotalMilliseconds) break;
            await system.DelayAsync(Poll, cancellationToken).ConfigureAwait(false);
        }

        return new(last is { } missed && IsSameWindow(missed) ? Remember(missed.Handle) : null, false);
    }

    private IEnumerable<DesktopWindow> Matching(Func<DesktopWindow, bool> wanted) =>
        system.Windows().Select(system.Describe).OfType<DesktopWindow>().Where(wanted);

    // A dialog is not a second window of the app.
    private DesktopWindow? OnlyMainWindow(IReadOnlyList<DesktopWindow> windows)
    {
        var main = windows.Where(window =>
            system.RootOwner(window.Identity.Handle) == window.Identity.Handle).ToArray();
        return (main.Length > 0 ? main : [.. windows]) is [var only] ? only : null;
    }

    // A dialog of the window counts as the window.
    private bool IsInFront(IntPtr target)
    {
        var front = system.Foreground;
        return front != IntPtr.Zero && (front == target || system.RootOwner(front) == target);
    }

    private bool IsSameWindow(WindowIdentity identity) => system.Describe(identity.Handle)?.Identity == identity;

    private bool IsStillOpen(Remembered entry) => IsSameWindow(entry.Identity);

    private sealed class Remembered(WindowIdentity identity)
    {
        public string Id { get; } = Guid.NewGuid().ToString("D");
        public WindowIdentity Identity { get; } = identity;
        public List<string> Titles { get; } = [];
    }
}
