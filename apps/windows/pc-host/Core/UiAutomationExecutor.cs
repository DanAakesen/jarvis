using System.Text.RegularExpressions;
using System.Text.Json.Serialization;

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

public sealed record UiAutomationNode(int Index, string Role, string Name,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ControlRef = null);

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
    Func<bool>? SameTabs = null,
    // False when the reading left anything out: past its depth, size or time, or gone while it was read.
    bool Complete = false,
    // Some window was listed more than once. Searching such a tree for one control goes through every listing.
    bool Repeats = false);

public interface IUiAutomationProvider
{
    UiAutomationView? Observe(CancellationToken cancellationToken);

    // The reading input is bound to. It also holds the window's selected tabs, such as the Chrome tab.
    UiAutomationView? ObserveForInput(CancellationToken cancellationToken) => Observe(cancellationToken);

    // The window in front, to tell one app's readings from another's.
    IntPtr FrontWindow => default;

    // Which window is in front. Its controls may be left unread.
    UiAutomationView? ObserveWindow(CancellationToken cancellationToken) => Observe(cancellationToken);

    // The front window with only this control, read afresh. Null when only a whole reading can tell: no element or
    // several answer to its id, a reading would not take it in, or the app does not answer in time.
    UiAutomationView? ObserveControl(UiAutomationControl control, CancellationToken cancellationToken) => null;

    // Whether the control is an editor that already has text, which setting its value would replace.
    bool HoldsText(UiAutomationControl control) => false;
    bool HasSelection() => true;
    bool HasExactValue(UiAutomationControl control, string expectedHash) => false;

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
    private readonly IUiAutomationProvider _provider;
    private readonly Func<DateTimeOffset> _clock;
    private readonly StoppableReads _reads;
    private volatile SnapshotState? _snapshot;

    public UiAutomationExecutor(IUiAutomationProvider provider)
        : this(provider, null)
    {
    }

    internal UiAutomationExecutor(IUiAutomationProvider provider, Func<DateTimeOffset>? clock,
        StoppableReads? reads = null)
    {
        _provider = provider ?? throw new ArgumentNullException(nameof(provider));
        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        _reads = reads ?? new StoppableReads();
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

    internal void InvalidateSnapshot()
    {
        _snapshot = null;
        _namesakes = null;
        _checked = null;
    }

    // The window a check without controls saw. It keeps no snapshot, so nothing can be sent for it.
    private WindowIdentity? _checked;

    internal WindowIdentity? SnapshotIdentity => _snapshot?.View.Identity ?? _checked;

    // Called from the keyboard provider's last check, after it has resolved the actual focus.
    internal void RequireInsertion(string snapshotId, bool destructive, CancellationToken cancellationToken)
    {
        var snapshot = _snapshot;
        if (snapshot?.Id != snapshotId) throw new UiAutomationRefusedException("stale");
        if (string.Equals(snapshot.View.Application, "notepad", StringComparison.OrdinalIgnoreCase) &&
            (destructive || _reads.Run(snapshot.View.Identity.Handle, _provider.HasSelection, cancellationToken)))
            throw new UiAutomationRefusedException("has_text");
    }

    internal UiAutomationFreshness TryVerifyWindow(
        string snapshotId,
        CancellationToken cancellationToken,
        out UiAutomationView? currentView,
        Func<CancellationToken, UiAutomationView?>? observe = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        currentView = null;
        var snapshot = _snapshot;
        if (snapshot is null || snapshot.Id != snapshotId ||
            _clock() - snapshot.CreatedAt > SnapshotLifetime)
        {
            return UiAutomationFreshness.ExpiredOrMissing;
        }

        var current = _reads.Run(snapshot.View.Identity.Handle,
            () => (observe ?? _provider.Observe)(cancellationToken), cancellationToken);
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
        // A window read whole can be searched for the one control; otherwise it is read whole again.
        Func<CancellationToken, UiAutomationView?>? search = _snapshot?.View is { Complete: true, Repeats: false }
            ? token => _provider.ObserveControl(selected, token) ?? _provider.Observe(token)
            : null;
        var windowFreshness = TryVerifyWindow(snapshotId, cancellationToken, out var view, search);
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

    internal string? ControlId(string snapshotId, int index) =>
        _snapshot is { } snapshot && snapshot.Id == snapshotId && index >= 0 && index < snapshot.Controls.Length
            ? snapshot.Controls[index].RuntimeId
            : null;

    internal int? TypableIndex(string snapshotId, string controlId) =>
        _snapshot is { } snapshot && snapshot.Id == snapshotId &&
        Array.FindIndex(snapshot.Controls, control => control.CanType && control.RuntimeId == controlId)
            is >= 0 and var index
            ? index
            : null;

    internal void RequireSameTabs(string snapshotId, CancellationToken cancellationToken)
    {
        if (_snapshot is { } snapshot && snapshot.Id == snapshotId && snapshot.View.SameTabs is { } sameTabs &&
            !_reads.Run(snapshot.View.Identity.Handle, sameTabs, cancellationToken))
            throw new UiAutomationRefusedException("stale");
    }

    // A reference says only which members of this exact set survived a redraw. Runtime ids
    // and window handles stay local. A replacement gets a new set, never a new sibling.
    private sealed record Namesakes(WindowIdentity Window, string WindowId, string App, DateTimeOffset Since,
        Dictionary<(string Role, string Name), Dictionary<string, string>> Groups);
    private Namesakes? _namesakes;

    private Dictionary<string, string> IdentifyNamesakes(UiAutomationView view, UiAutomationControl[] controls,
        Namesakes? previous, DateTimeOffset now)
    {
        var refs = new Dictionary<string, string>();
        if (!view.Identity.IsVerifiable || view.Identity.Handle == IntPtr.Zero || view.Identity.ProcessId == 0) return refs;
        var prior = previous is not null && previous.Window == view.Identity && previous.WindowId == view.WindowId &&
            previous.App == view.Application && now >= previous.Since && now - previous.Since < SnapshotLifetime
            ? previous : null;
        var current = new Namesakes(view.Identity, view.WindowId, view.Application, prior?.Since ?? now, new());
        var counts = view.Controls.Where(control => !string.IsNullOrEmpty(control.RuntimeId))
            .CountBy(control => control.RuntimeId).ToDictionary();
        foreach (var group in controls.Where(c => c.CanClick).GroupBy(c => (c.Role, c.Name)))
        {
            var ids = group.Select(c => c.RuntimeId).ToArray();
            if (ids.Length < 2 || ids.Any(id => counts[id] != 1)) continue;
            if (prior is null || !prior.Groups.TryGetValue(group.Key, out var members) ||
                members.Count != ids.Length || !ids.All(members.ContainsKey))
            {
                var set = Guid.NewGuid().ToString("N");
                members = new();
                for (var i = 0; i < ids.Length; i++) members.Add(ids[i], $"{set}:{i}");
            }
            current.Groups.Add(group.Key, members);
            foreach (var (id, reference) in members) refs.Add(id, reference);
        }
        if (refs.Count > 0) _namesakes = current;
        return refs;
    }

    public UiAutomationSnapshot Observe(CancellationToken cancellationToken, bool controlIdentity = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var previous = _namesakes;
        _namesakes = null;
        var view = _reads.Run(_provider.FrontWindow,
            () => _provider.ObserveForInput(cancellationToken), cancellationToken);
        if (view is null) throw new UiAutomationRefusedException("not_found");
        if (!UiAutomationPolicy.IsAllowedApplication(view.Application))
            throw new UiAutomationRefusedException("not_allowed");

        var controls = view.Controls
            .Where(IsEligibleControl)
            .Take(MaxElements)
            .ToArray();
        var id = Guid.NewGuid().ToString("D");
        var now = _clock();
        var refs = controlIdentity ? IdentifyNamesakes(view, controls, previous, now) : null;
        _snapshot = new SnapshotState(id, view, controls, now);
        return new UiAutomationSnapshot(id, view.Application, controls
            .Select((control, index) => new UiAutomationNode(index, control.Role, control.Name,
                refs?.GetValueOrDefault(control.RuntimeId)))
            .ToArray());
    }

    /// <summary>
    /// Names the front window's app without reading its controls. The earlier snapshot is dropped, as a reading would
    /// drop it, and nothing can act on the reply's id. Chrome is still read whole.
    /// </summary>
    public UiAutomationSnapshot CheckWindow(CancellationToken cancellationToken, bool controlIdentity = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var view = _reads.Run(_provider.FrontWindow,
            () => _provider.ObserveWindow(cancellationToken), cancellationToken);
        if (view is null) throw new UiAutomationRefusedException("not_found");
        if (!UiAutomationPolicy.IsAllowedApplication(view.Application))
            throw new UiAutomationRefusedException("not_allowed");
        if (view.Application == "chrome") return Observe(cancellationToken, controlIdentity);
        _snapshot = null;
        // References live on for the same window only, as they would through a reading of it.
        if (_namesakes?.Window != view.Identity) _namesakes = null;
        _checked = view.Identity;
        return new UiAutomationSnapshot(Guid.NewGuid().ToString("D"), view.Application, []);
    }

    /// <summary>The snapshot's window, for input that has to re-check it at the last moment.</summary>
    public WindowIdentity EnsureCurrentWindow(string snapshotId, CancellationToken cancellationToken)
    {
        if (TryVerifyWindow(snapshotId, cancellationToken, out var view, _provider.ObserveWindow) !=
                UiAutomationFreshness.Current || view is null)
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
        Action? stillTargeted = null,
        bool lineBreaks = false,
        bool replace = false,
        string? expectedValueHash = null)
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
            (value is null || !UiAutomationPolicy.IsSafeText(value, lineBreaks)))
        {
            throw new UiAutomationRefusedException("blocked");
        }

        var selected = snapshot.Controls[index];
        var matchUnique = replace || action == UiAutomationAction.Click;
        if ((matchUnique && snapshot.View.Controls.Count(control => control.RuntimeId == selected.RuntimeId) != 1) ||
            TryVerifyControl(snapshotId, selected, action, cancellationToken, out var current, requireUniqueRuntimeId: matchUnique) !=
            UiAutomationFreshness.Current || current is null)
        {
            _namesakes = null;
            throw new UiAutomationRefusedException("stale");
        }

        if ((action is UiAutomationAction.Click or UiAutomationAction.Type) &&
            UiAutomationPolicy.IsDestructiveControl(current.Name) && !confirmed)
            return false;

        cancellationToken.ThrowIfCancellationRequested();
        var atInput = stillTargeted;
        // Asking the app what its field holds waits for it, so a stop leaves that question behind.
        var window = snapshot.View.Identity.Handle;
        // Text Dan has in Notepad is only replaced when the command says to, whatever named the editor. An
        // approval, such as one for its name, never implies that.
        if (replace)
        {
            if (action != UiAutomationAction.Type || snapshot.View.Application != "notepad" ||
                expectedValueHash is null || current.Role != "edit" || !confirmed)
                throw new UiAutomationRefusedException("has_text");
            atInput = () =>
            {
                if (!_reads.Run(window, () => _provider.HasExactValue(current, expectedValueHash), cancellationToken))
                    throw new UiAutomationRefusedException("has_text");
                stillTargeted?.Invoke();
            };
        }
        else if (action == UiAutomationAction.Type && snapshot.View.Application == "notepad")
            atInput = () =>
            {
                stillTargeted?.Invoke();
                if (_reads.Run(window, () => _provider.HoldsText(current), cancellationToken))
                    throw new UiAutomationRefusedException("has_text");
            };
        _provider.Act(current, action, value, snapshot.View.Identity, cancellationToken, atInput);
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
        NamesSecret(name);

    // The words that mark a secret, without the rule that any longer number could be one.
    internal static bool NamesSecret(string text) =>
        SensitiveControlPattern().IsMatch(text) ||
        SensitiveIdentifierPattern().IsMatch(text) ||
        SensitiveLabelPattern().IsMatch(text) ||
        AllCapsPinPattern().IsMatch(text) ||
        HasLuhnCardNumber(text);

    public static bool IsSensitiveFocusedControl(bool isPassword, string? name) =>
        isPassword || IsSensitiveControl(name ?? string.Empty);

    public static bool IsDestructiveControl(string name) => DestructiveControlPattern().IsMatch(name);

    public static bool IsSafeText(string value, bool lineBreaks = false)
    {
        if (value.Length is not (> 0 and <= 4_096)) return false;
        // A number split over two lines is still that number.
        if (lineBreaks) value = value.Replace('\r', ' ').Replace('\n', ' ');
        return !value.Any(char.IsControl) &&
            !SensitiveIdentifierPattern().IsMatch(value) &&
            !Regex.IsMatch(value, @"(?<!\d)\d{4,8}(?!\d)", RegexOptions.CultureInvariant) &&
            !HasLuhnCardNumber(value);
    }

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
