namespace Jarvis.PcHost.Core;

// Tells two windows apart even after Windows reuses a handle. None of this leaves the PC.
public readonly record struct WindowIdentity(IntPtr Handle, uint ProcessId, long ProcessStartTicks)
{
    // Without the start time, a later process that reused the handle and process id looks the same.
    public bool IsVerifiable => ProcessStartTicks != 0;
}

public sealed record DesktopWindow(
    WindowIdentity Identity, string Title, string ProcessName, string AppId = "", string ImagePath = "");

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

    /// <summary>
    /// The id that finds this window again while it is open. Null when its handle now names another window, or
    /// when nothing could tell if it did.
    /// </summary>
    public string? Remember(WindowIdentity identity)
    {
        if (Open(identity) is not { } window) return null;
        var entry = Keep(identity, null, null);
        entry.Titles.Remove(window.Title);
        entry.Titles.Add(window.Title);
        if (entry.Titles.Count > MaxTitles) entry.Titles.RemoveAt(0);
        return entry.Id;
    }

    /// <summary>
    /// An id that finds the window only while it still shows what was asked for, such as one file in an editor.
    /// </summary>
    public string? RememberDocument(WindowIdentity identity, string document, Func<DesktopWindow, bool> stillShows) =>
        Open(identity) is { } window && stillShows(window) ? Keep(identity, document, stillShows).Id : null;

    private DesktopWindow? Open(WindowIdentity identity) =>
        identity.Handle != IntPtr.Zero && identity.IsVerifiable &&
        system.Describe(identity.Handle) is { } window && window.Identity == identity ? window : null;

    private Remembered Keep(WindowIdentity identity, string? document, Func<DesktopWindow, bool>? stillShows)
    {
        var entry = _remembered.Find(item => item.Identity == identity && item.Document == document) ??
            new Remembered(identity, document);
        entry.StillShows = stillShows;
        _remembered.Remove(entry);
        _remembered.Add(entry);
        if (_remembered.Count > MaxRemembered) _remembered.RemoveAt(0);
        return entry;
    }

    public WindowIdentity? FindById(string windowId)
    {
        var entry = _remembered.Find(item => item.Id.Equals(windowId, StringComparison.OrdinalIgnoreCase));
        return entry is not null && IsStillOpen(entry) ? entry.Identity : null;
    }

    /// <summary>
    /// The one window with this title now, else the only one Jarvis saw with it before its title changed.
    /// Nothing when several windows fit.
    /// </summary>
    public WindowIdentity? FindByTitle(string title)
    {
        var current = Matching(window => window.Title == title).Take(2).ToArray();
        if (current.Length > 0) return current.Length == 1 ? current[0].Identity : null;
        var earlier = _remembered.Where(entry => entry.Titles.Contains(title) && IsStillOpen(entry)).Take(2).ToArray();
        return earlier.Length == 1 ? earlier[0].Identity : null;
    }

    public IReadOnlyList<DesktopWindow> Find(Func<DesktopWindow, bool> wanted) => Matching(wanted).ToArray();

    /// <summary>True while the remembered window, or a dialog of it, is in front.</summary>
    public bool IsInFront(string windowId) => FindById(windowId) is { } window && IsInFront(window.Handle);

    /// <summary>True when this is the remembered window itself, or a dialog of it.</summary>
    public bool IsPartOf(string windowId, WindowIdentity other) => FindById(windowId) is { } window &&
        (other.Handle == window.Handle ? other == window : system.RootOwner(other.Handle) == window.Handle);

    /// <summary>
    /// Returns the window's id once it is in front, or null when Windows did not put it there. A handle that
    /// another window has taken over since it was found is left alone.
    /// </summary>
    public async Task<string?> FocusAsync(WindowIdentity window, CancellationToken cancellationToken)
    {
        var result = await SwitchAsync(() => window, _ => true, FocusTimeout, cancellationToken)
            .ConfigureAwait(false);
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
        LaunchAsync(wanted, running, launch, timeout, settle, cancellationToken);

    /// <summary>
    /// The same for an installed app: between several of its windows only one that takes the front counts.
    /// </summary>
    public Task<SwitchResult> OpenAppAsync(
        Func<DesktopWindow, bool> wanted,
        Func<Task> launch,
        TimeSpan timeout,
        TimeSpan settle,
        CancellationToken cancellationToken) =>
        LaunchAsync(wanted, OnlyMainWindow, launch, timeout, settle, cancellationToken);

    private async Task<SwitchResult> LaunchAsync(
        Func<DesktopWindow, bool> wanted,
        Func<IReadOnlyList<DesktopWindow>, DesktopWindow?> running,
        Func<Task> launch,
        TimeSpan timeout,
        TimeSpan settle,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var previous = system.Foreground;
        var previousTitle = system.Describe(previous)?.Title;
        var before = Matching(wanted).Select(window => window.Identity).ToHashSet();
        cancellationToken.ThrowIfCancellationRequested();
        await launch().ConfigureAwait(false);
        var settled = system.Now + (long)Math.Min(settle.TotalMilliseconds, timeout.TotalMilliseconds * 0.8);

        WindowIdentity? Pick()
        {
            var matches = Matching(wanted).ToArray();
            var front = system.Foreground;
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

        return await SwitchAsync(Pick, wanted, timeout, cancellationToken).ConfigureAwait(false);
    }

    private async Task<SwitchResult> SwitchAsync(
        Func<WindowIdentity?> pick,
        Func<DesktopWindow, bool> wanted,
        TimeSpan timeout,
        CancellationToken cancellationToken)
    {
        // A handle can be given to another window, and a new title can make a window another app's.
        bool StillMeant(WindowIdentity window) => system.Describe(window.Handle) is { } now &&
            now.Identity == window && wanted(now);
        var started = system.Now;
        WindowIdentity? last = null;
        int stable = 0, activations = 0, nextActivation = 0;
        for (var poll = 0; ; poll++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var target = pick();
            if (target != last) (last, stable, activations, nextActivation) = (target, 0, 0, poll);
            if (target is { } window && StillMeant(window))
            {
                if (IsInFront(window.Handle))
                {
                    if (++stable >= StablePolls)
                    {
                        if (Remember(window) is { } windowId) return new(windowId, true);
                        // It can never be named again, so waiting would not help.
                        if (!window.IsVerifiable) break;
                    }
                }
                else
                {
                    stable = 0;
                    // Never raised: its handle may name a newer process by now without anything showing it.
                    if (!window.IsVerifiable) break;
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

        return new(last is { } missed && StillMeant(missed) ? Remember(missed) : null, false);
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

    private bool IsStillOpen(Remembered entry) => system.Describe(entry.Identity.Handle) is { } window &&
        window.Identity == entry.Identity && entry.StillShows?.Invoke(window) != false;

    private sealed class Remembered(WindowIdentity identity, string? document)
    {
        public string Id { get; } = Guid.NewGuid().ToString("D");
        public WindowIdentity Identity { get; } = identity;
        public string? Document { get; } = document;
        public Func<DesktopWindow, bool>? StillShows { get; set; }
        public List<string> Titles { get; } = [];
    }
}
