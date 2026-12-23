using System.Text.RegularExpressions;

namespace Jarvis.PcHost.Core;

public enum UiAutomationAction
{
    Click,
    Type,
    ScrollUp,
    ScrollDown,
}

public sealed class UiAutomationRefusedException(string code) : Exception
{
    public string Code { get; } = code;
}

public sealed record UiAutomationNode(int Index, string Role, string Name);

public sealed record UiAutomationSnapshot(
    string SnapshotId,
    string Application,
    IReadOnlyList<UiAutomationNode> Elements);

public sealed record UiAutomationControl(
    string RuntimeId,
    string Role,
    string Name,
    bool IsEnabled,
    bool IsOffscreen,
    bool IsSensitive,
    bool CanClick,
    bool CanType,
    bool CanScroll,
    object? NativeElement = null,
    bool? IsChecked = null);

public sealed record UiAutomationView(
    string Application,
    string WindowId,
    IReadOnlyList<UiAutomationControl> Controls,
    WindowIdentity Identity = default,
    Func<bool>? SameTabs = null);

public interface IUiAutomationProvider
{
    UiAutomationView? Observe(CancellationToken cancellationToken);

    // The reading input is bound to. It also holds the window's selected tabs, such as the Chrome tab.
    UiAutomationView? ObserveForInput(CancellationToken cancellationToken) => Observe(cancellationToken);

    // Acts only while the target window is still in front. stillTargeted runs right before the effect and throws
    // when the window no longer shows what was named.
    void Act(
        UiAutomationControl control,
        UiAutomationAction action,
        string? value,
        WindowIdentity target,
        CancellationToken cancellationToken,
        Action? stillTargeted = null);
}

internal enum UiAutomationFreshness
{
    Current,
    ExpiredOrMissing,
    WindowChanged,
    ControlChanged,
}

public sealed class UiAutomationExecutor
{
    private static readonly TimeSpan SnapshotLifetime = TimeSpan.FromSeconds(30);
    private const int MaxElements = 100;
    private const int MaxTabSearch = 500;
    private readonly IUiAutomationProvider _provider;
    private readonly Func<DateTimeOffset> _clock;
    private volatile SnapshotState? _snapshot;

    public UiAutomationExecutor(IUiAutomationProvider provider)
        : this(provider, null)
    {
    }

    internal UiAutomationExecutor(IUiAutomationProvider provider, Func<DateTimeOffset>? clock)
    {
        _provider = provider ?? throw new ArgumentNullException(nameof(provider));
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
    }

    internal static TimeSpan DefaultSnapshotLifetime => SnapshotLifetime;

    internal static bool IsEligibleControl(UiAutomationControl control) =>
        control.IsEnabled &&
        !control.IsOffscreen &&
        !control.IsSensitive &&
        !UiAutomationPolicy.IsSensitiveControl(control.Name) &&
        !string.IsNullOrWhiteSpace(control.RuntimeId) &&
        !control.RuntimeId.Any(char.IsControl) &&
        control.Name.Length <= 256 &&
        !control.Name.Any(char.IsControl) &&
        (control.CanClick || control.CanType || control.CanScroll);

    internal static bool SupportsAction(UiAutomationControl control, UiAutomationAction action) =>
        action switch
        {
            UiAutomationAction.Click => control.CanClick,
            UiAutomationAction.Type => control.CanType && !control.IsSensitive,
            UiAutomationAction.ScrollUp or UiAutomationAction.ScrollDown => control.CanScroll,
            _ => false,
        };

    internal UiAutomationView? ObserveView(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return _provider.Observe(cancellationToken);
    }

    internal void StoreSnapshot(
        string id,
        UiAutomationView view,
        UiAutomationControl[] controls,
        DateTimeOffset createdAt)
    {
        _snapshot = new SnapshotState(id, view, controls, createdAt);
    }

    internal void InvalidateSnapshot() => _snapshot = null;

    internal WindowIdentity? SnapshotIdentity => _snapshot?.View.Identity;

    internal UiAutomationFreshness TryVerifyWindow(
        string snapshotId,
        CancellationToken cancellationToken,
        out UiAutomationView? currentView)
    {
        cancellationToken.ThrowIfCancellationRequested();
        currentView = null;
        var snapshot = _snapshot;
        if (snapshot is null || snapshot.Id != snapshotId ||
            _clock() - snapshot.CreatedAt > SnapshotLifetime)
        {
            return UiAutomationFreshness.ExpiredOrMissing;
        }

        var current = _provider.Observe(cancellationToken);
        if (current is null || current.Application != snapshot.View.Application ||
            current.WindowId != snapshot.View.WindowId || current.Identity != snapshot.View.Identity)
        {
            return UiAutomationFreshness.WindowChanged;
        }

        currentView = current;
        return UiAutomationFreshness.Current;
    }

    internal UiAutomationFreshness TryVerifyControl(
        string snapshotId,
        UiAutomationControl selected,
        UiAutomationAction action,
        CancellationToken cancellationToken,
        out UiAutomationControl? currentControl,
        bool requireUniqueRuntimeId = false)
    {
        currentControl = null;
        var windowFreshness = TryVerifyWindow(snapshotId, cancellationToken, out var view);
        if (windowFreshness != UiAutomationFreshness.Current || view is null)
            return windowFreshness;

        UiAutomationControl? current = null;
        if (requireUniqueRuntimeId)
        {
            var matches = 0;
            foreach (var candidate in view.Controls)
            {
                if (candidate.RuntimeId != selected.RuntimeId) continue;
                matches++;
                if (matches > 1) return UiAutomationFreshness.ControlChanged;
                current = candidate;
            }
        }
        else
        {
            current = view.Controls.FirstOrDefault(control => control.RuntimeId == selected.RuntimeId);
        }

        if (current is null || current.Role != selected.Role || current.Name != selected.Name ||
            !current.IsEnabled || current.IsOffscreen || current.IsSensitive ||
            UiAutomationPolicy.IsSensitiveControl(current.Name) ||
            !SupportsAction(current, action))
        {
            return UiAutomationFreshness.ControlChanged;
        }

        currentControl = current;
        return UiAutomationFreshness.Current;
    }

    // Another tab keeps the window's handle and can keep its title, so which tabs are selected is held: a switch
    // unselects the one that was showing, and adding another to a multi-selection shows the added one.
    // A page's own tabs are inside its document and are not the window's. Null when the window shows no tabs.
    internal static Func<bool>? HoldTabSelection<T>(
        T window,
        Func<T, IEnumerable<T>> children,
        Func<T, bool> isDocument,
        Func<T, bool> isTab,
        Func<T, bool> isSelected,
        CancellationToken cancellationToken)
    {
        var held = new List<(T Element, bool Selected)>();
        var queue = new Queue<T>([window]);
        var queued = 1;
        while (queue.TryDequeue(out var element))
        {
            cancellationToken.ThrowIfCancellationRequested();
            try
            {
                if (isTab(element)) held.Add((element, isSelected(element)));
                else if (!isDocument(element))
                {
                    foreach (var child in children(element))
                    {
                        if (queued == MaxTabSearch) break;
                        queue.Enqueue(child);
                        queued++;
                    }
                }
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                // An element that vanished during the search has nothing to hold.
            }
        }

        if (held.Count == 0) return null;
        return () => held.TrueForAll(tab =>
        {
            try { return isSelected(tab.Element) == tab.Selected; }
            // A tab closed behind the one that shows is gone without changing what shows.
            catch { return !tab.Selected; }
        });
    }

    internal void RequireSameTabs(string snapshotId)
    {
        if (_snapshot is { } snapshot && snapshot.Id == snapshotId && snapshot.View.SameTabs?.Invoke() == false)
            throw new UiAutomationRefusedException("stale");
    }

    public UiAutomationSnapshot Observe(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var view = _provider.ObserveForInput(cancellationToken);
        if (view is null) throw new UiAutomationRefusedException("not_found");
        if (!UiAutomationPolicy.IsAllowedApplication(view.Application))
            throw new UiAutomationRefusedException("not_allowed");

        var controls = view.Controls
            .Where(IsEligibleControl)
            .Take(MaxElements)
            .ToArray();
        var id = Guid.NewGuid().ToString("D");
        _snapshot = new SnapshotState(id, view, controls, _clock());
        return new UiAutomationSnapshot(id, view.Application, controls
            .Select((control, index) => new UiAutomationNode(index, control.Role, control.Name))
            .ToArray());
    }

    /// <summary>The snapshot's window, for input that has to re-check it at the last moment.</summary>
    public WindowIdentity EnsureCurrentWindow(string snapshotId, CancellationToken cancellationToken)
    {
        if (TryVerifyWindow(snapshotId, cancellationToken, out var view) != UiAutomationFreshness.Current ||
            view is null)
            throw new UiAutomationRefusedException("stale");
        return view.Identity;
    }

    public bool Act(
        string snapshotId,
        int index,
        UiAutomationAction action,
        string? value,
        bool confirmed,
        CancellationToken cancellationToken,
        Action? stillTargeted = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var snapshot = _snapshot;
        if (snapshot is null || snapshot.Id != snapshotId ||
            _clock() - snapshot.CreatedAt > SnapshotLifetime ||
            index < 0 || index >= snapshot.Controls.Length)
        {
            throw new UiAutomationRefusedException("stale");
        }

        if (action == UiAutomationAction.Type &&
            (value is null || !UiAutomationPolicy.IsSafeText(value)))
        {
            throw new UiAutomationRefusedException("blocked");
        }

        var selected = snapshot.Controls[index];
        if (TryVerifyControl(snapshotId, selected, action, cancellationToken, out var current) !=
            UiAutomationFreshness.Current || current is null)
        {
            throw new UiAutomationRefusedException("stale");
        }

        if ((action is UiAutomationAction.Click or UiAutomationAction.Type) &&
            UiAutomationPolicy.IsDestructiveControl(current.Name) && !confirmed)
            return false;

        cancellationToken.ThrowIfCancellationRequested();
        _provider.Act(current, action, value, snapshot.View.Identity, cancellationToken, stillTargeted);
        _snapshot = null;
        return true;
    }

    private sealed record SnapshotState(
        string Id,
        UiAutomationView View,
        UiAutomationControl[] Controls,
        DateTimeOffset CreatedAt);
}

public static partial class UiAutomationPolicy
{
    [GeneratedRegex(
        @"\b(?:pass(?:word|phrase|code)s?|one[- ]time (?:code|password)|verification code|security code|otp|(?:credit|debit)[ -]card(?: number)?|card number|cvv|cvc|ssn|social security(?: number)?|passport(?: number)?|national id(?:entification)?(?: number)?|driver'?s? license(?: number)?|tax(?:payer)? id(?:entification)?(?: number)?)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveControlPattern();

    [GeneratedRegex(@"(?<!\d)\d{3}[- ]?\d{2}[- ]?\d{4}(?!\d)", RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveIdentifierPattern();

    [GeneratedRegex(@"(?<!\d)\d{4,8}(?!\d)", RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveNumericPattern();

    [GeneratedRegex(
        @"\b(?:send|sending|delete|deletion|pay|paid|payment|purchase|post|posting|push|pushing|overwrite|overwriting)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex DestructiveControlPattern();

    [GeneratedRegex(@"^[\p{L}\p{N}_.-]{1,128}$", RegexOptions.CultureInvariant)]
    private static partial Regex ApplicationNamePattern();

    [GeneratedRegex(
        @"(?:\b(?:(?:api|access|private|secret|recovery|encryption|ssh)[ _-]?key|(?:access|refresh|auth|bearer|session|security|api|personal)[ _-]?token|client[ _-]?secret|secret|credentials?|authorization|pin[ _-]?code|(?:enter|security|device|bank|card)[ _-]?pin)\b|\bBearer\s+\S+|\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SensitiveLabelPattern();

    [GeneratedRegex(@"\bPIN\b", RegexOptions.CultureInvariant)]
    private static partial Regex AllCapsPinPattern();

    public static bool IsAllowedApplication(string application) =>
        !string.IsNullOrWhiteSpace(application) && (ApplicationNamePattern().IsMatch(application) ||
            application.Equals("notepad++", StringComparison.OrdinalIgnoreCase));

    public static bool IsSensitiveControl(string name) =>
        SensitiveControlPattern().IsMatch(name) ||
        SensitiveIdentifierPattern().IsMatch(name) ||
        SensitiveNumericPattern().IsMatch(name);

    internal static bool IsSensitiveLabel(string name) =>
        IsSensitiveControl(name) ||
        SensitiveLabelPattern().IsMatch(name) ||
        AllCapsPinPattern().IsMatch(name) ||
        HasLuhnCardNumber(name);

    public static bool IsSensitiveFocusedControl(bool isPassword, string? name) =>
        isPassword || IsSensitiveControl(name ?? string.Empty);

    public static bool IsDestructiveControl(string name) => DestructiveControlPattern().IsMatch(name);

    public static bool IsSafeText(string value) =>
        value.Length is > 0 and <= 4_096 &&
        !value.Any(char.IsControl) &&
        !SensitiveIdentifierPattern().IsMatch(value) &&
        !Regex.IsMatch(value, @"(?<!\d)\d{4,8}(?!\d)", RegexOptions.CultureInvariant) &&
        !HasLuhnCardNumber(value);

    private static bool HasLuhnCardNumber(string value)
    {
        foreach (Match match in Regex.Matches(value, @"(?:\d[ -]?){13,19}", RegexOptions.CultureInvariant))
        {
            var digits = new string(match.Value.Where(char.IsDigit).ToArray());
            if (digits.Length is < 13 or > 19) continue;

            var sum = 0;
            var doubleDigit = false;
            for (var index = digits.Length - 1; index >= 0; index--)
            {
                var digit = digits[index] - '0';
                if (doubleDigit)
                {
                    digit *= 2;
                    if (digit > 9) digit -= 9;
                }
                sum += digit;
                doubleDigit = !doubleDigit;
            }
            if (sum % 10 == 0) return true;
        }
        return false;
    }
}
