using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Jarvis.PcHost.Core;

internal static class ExternalWindowActionNames
{
    public const string Click = "click";
    public const string Type = "type";
    public const string ScrollUp = "scroll_up";
    public const string ScrollDown = "scroll_down";

    public static string Format(UiAutomationAction action) =>
        action switch
        {
            UiAutomationAction.Click => Click,
            UiAutomationAction.Type => Type,
            UiAutomationAction.ScrollUp => ScrollUp,
            UiAutomationAction.ScrollDown => ScrollDown,
            _ => throw new ArgumentOutOfRangeException(nameof(action)),
        };

    public static bool TryParse(string? name, out UiAutomationAction action)
    {
        switch (name)
        {
            case Click:
                action = UiAutomationAction.Click;
                return true;
            case Type:
                action = UiAutomationAction.Type;
                return true;
            case ScrollUp:
                action = UiAutomationAction.ScrollUp;
                return true;
            case ScrollDown:
                action = UiAutomationAction.ScrollDown;
                return true;
            default:
                action = default;
                return false;
        }
    }
}

internal sealed record ExternalWindowShare(
    string ShareId,
    string WindowRef,
    string Application,
    string WindowId);

internal enum ExternalWindowProjectionStatus
{
    Projected,
    Unchanged,
    NotShared,
    FocusSwitched,
    WindowNotFound,
    NotAllowed,
}

internal sealed record ExternalWindowControl(
    [property: JsonPropertyName("ref")] string Ref,
    [property: JsonPropertyName("label")] string Label,
    [property: JsonPropertyName("role")] string Role,
    [property: JsonPropertyName("actions")] IReadOnlyList<string> Actions,
    // Changes invalidate local refs. shared_window_v1 omits this field.
    [property: JsonIgnore]
    bool? Checked = null);

internal sealed record ExternalWindowControlSnapshot(
    [property: JsonPropertyName("shareId")] string ShareId,
    [property: JsonPropertyName("windowRef")] string WindowRef,
    [property: JsonPropertyName("revision")] string Revision,
    [property: JsonPropertyName("controls")] IReadOnlyList<ExternalWindowControl> Controls);

internal sealed record ExternalWindowProjectionResult(
    ExternalWindowProjectionStatus Status,
    ExternalWindowControlSnapshot? Snapshot,
    string? CurrentRevision,
    bool Invalidated,
    bool Truncated = false,
    int TotalEligibleCount = 0,
    DateTimeOffset? ObservedAt = null)
{
    public static ExternalWindowProjectionResult NotShared(bool invalidated = false) =>
        new(ExternalWindowProjectionStatus.NotShared, null, null, invalidated);
}

internal enum ExternalWindowActionStatus
{
    Valid,
    NotShared,
    Stale,
    FocusSwitched,
    NotAllowed,
    Blocked,
}

internal sealed record ExternalWindowActionValidation(
    ExternalWindowActionStatus Status,
    ExternalWindowControl? Control = null,
    string? Action = null,
    bool RequiresConfirmation = false)
{
    public bool IsValid => Status == ExternalWindowActionStatus.Valid;
}

/// <summary>
/// Internal local projection for an explicitly shared foreground external window.
/// Reuses <see cref="IUiAutomationProvider"/> and <see cref="UiAutomationExecutor"/> stale checks,
/// emits bounded changed-only snapshots in the agreed
/// <c>{shareId,windowRef,revision,controls:[{ref,label,role,actions}]}</c> shape
/// with opaque identifiers and short non-sensitive labels, and validates capability-based actions
/// without injecting any input.
/// </summary>
internal sealed partial class ExternalWindowControlProjector
{
    internal const int DefaultMaxControls = 40;
    internal const int MaxAllowedControls = 100;
    internal const int DefaultMaxLabelLength = 60;
    internal const int MinLabelLength = 8;
    internal const int MaxLabelLengthLimit = 120;
    private const int MaxEvaluatedControls = 1_000;
    private const int MaxWindowIdLength = 32;
    private const int MaxTokenAttempts = 32;

    private static readonly JsonSerializerOptions SnapshotJsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private static readonly UiAutomationAction[] CanonicalActionOrder =
    [
        UiAutomationAction.Click,
        UiAutomationAction.Type,
        UiAutomationAction.ScrollUp,
        UiAutomationAction.ScrollDown,
    ];

    private static readonly Dictionary<string, int> RoleRanks = new(StringComparer.Ordinal)
    {
        ["button"] = 0,
        ["tab"] = 1,
        ["menuitem"] = 2,
        ["edit"] = 3,
        ["combobox"] = 4,
        ["checkbox"] = 5,
        ["radio"] = 6,
        ["listitem"] = 7,
        ["treeitem"] = 8,
        ["control"] = 9,
    };

    private readonly Lock _sync = new();
    private readonly UiAutomationExecutor _executor;
    private readonly int _maxControls;
    private readonly int _maxLabelLength;
    private readonly Func<DateTimeOffset> _clock;
    private readonly Func<string> _tokenFactory;

    private long _shareGeneration;
    private ExternalWindowShare? _activeShare;
    private ActiveProjection? _activeProjection;
    private string? _lastShareId;
    private string? _lastWindowRef;
    private string? _lastRevision;

    internal ExternalWindowControlProjector(
        IUiAutomationProvider provider,
        int maxControls = DefaultMaxControls,
        int maxLabelLength = DefaultMaxLabelLength,
        Func<DateTimeOffset>? clock = null,
        Func<string>? tokenFactory = null)
    {
        ArgumentNullException.ThrowIfNull(provider);
        if (maxControls is < 1 or > MaxAllowedControls)
            throw new ArgumentOutOfRangeException(nameof(maxControls));
        if (maxLabelLength is < MinLabelLength or > MaxLabelLengthLimit)
            throw new ArgumentOutOfRangeException(nameof(maxLabelLength));

        _clock = clock ?? (() => DateTimeOffset.UtcNow);
        _tokenFactory = tokenFactory ?? GenerateOpaqueToken;
        _maxControls = maxControls;
        _maxLabelLength = maxLabelLength;
        _executor = new UiAutomationExecutor(provider, _clock);
    }

    internal static string SerializeSnapshot(ExternalWindowControlSnapshot snapshot) =>
        JsonSerializer.Serialize(snapshot, SnapshotJsonOptions);

    internal ExternalWindowShare? ActiveShare
    {
        get
        {
            lock (_sync) return _activeShare;
        }
    }

    internal ExternalWindowControlSnapshot? CurrentSnapshot
    {
        get
        {
            lock (_sync) return _activeProjection?.Snapshot;
        }
    }

    internal ExternalWindowShare BeginShare(string application, string windowId)
    {
        if (!UiAutomationPolicy.IsAllowedApplication(application))
            throw new ArgumentException("Application name is not allowed.", nameof(application));
        if (!IsValidWindowId(windowId))
            throw new ArgumentException("Window identifier is invalid.", nameof(windowId));

        lock (_sync)
        {
            var forbidden = new HashSet<string>(StringComparer.Ordinal);
            if (_lastShareId is not null) forbidden.Add(_lastShareId);
            if (_lastWindowRef is not null) forbidden.Add(_lastWindowRef);
            var shareId = NextOpaqueToken(forbidden);
            forbidden.Add(shareId);
            var windowRef = NextOpaqueToken(forbidden);

            _shareGeneration++;
            _activeProjection = null;
            _executor.InvalidateSnapshot();
            _lastShareId = shareId;
            _lastWindowRef = windowRef;
            _activeShare = new ExternalWindowShare(shareId, windowRef, application, windowId);
            return _activeShare;
        }
    }

    internal void StopShare()
    {
        lock (_sync)
        {
            _shareGeneration++;
            _activeShare = null;
            _activeProjection = null;
            _executor.InvalidateSnapshot();
        }
    }

    internal ExternalWindowProjectionResult Project(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();

        ExternalWindowShare? share;
        long generation;
        lock (_sync)
        {
            share = _activeShare;
            generation = _shareGeneration;
        }

        if (share is null)
            return ExternalWindowProjectionResult.NotShared();

        var view = _executor.ObserveView(cancellationToken);

        lock (_sync)
        {
            if (_shareGeneration != generation || _activeShare is null)
            {
                if (_activeProjection is null) _executor.InvalidateSnapshot();
                return ExternalWindowProjectionResult.NotShared();
            }

            var hadProjection = _activeProjection is not null;
            if (view is null)
            {
                InvalidateProjectionLocked();
                return new ExternalWindowProjectionResult(
                    ExternalWindowProjectionStatus.WindowNotFound,
                    null,
                    null,
                    hadProjection);
            }

            if (!UiAutomationPolicy.IsAllowedApplication(view.Application))
            {
                InvalidateProjectionLocked();
                return new ExternalWindowProjectionResult(
                    ExternalWindowProjectionStatus.NotAllowed,
                    null,
                    null,
                    hadProjection);
            }

            if (!string.Equals(view.WindowId, share.WindowId, StringComparison.Ordinal) ||
                !string.Equals(view.Application, share.Application, StringComparison.Ordinal))
            {
                InvalidateProjectionLocked();
                return new ExternalWindowProjectionResult(
                    ExternalWindowProjectionStatus.FocusSwitched,
                    null,
                    null,
                    hadProjection);
            }

            var candidates = CollectCandidates(view.Controls);
            candidates.Sort(CompareCandidates);

            var totalEligible = candidates.Count;
            var boundedCount = Math.Min(totalEligible, _maxControls);
            var truncated = totalEligible > boundedCount;
            var bounded = boundedCount == totalEligible
                ? candidates.ToArray()
                : candidates.GetRange(0, boundedCount).ToArray();

            var fingerprint = BuildFingerprint(share, bounded, truncated);
            var now = _clock();

            if (_activeProjection is { } active &&
                string.Equals(active.ShareId, share.ShareId, StringComparison.Ordinal) &&
                string.Equals(active.WindowRef, share.WindowRef, StringComparison.Ordinal) &&
                string.Equals(active.Fingerprint, fingerprint, StringComparison.Ordinal) &&
                now - active.ObservedAt <= UiAutomationExecutor.DefaultSnapshotLifetime)
            {
                return new ExternalWindowProjectionResult(
                    ExternalWindowProjectionStatus.Unchanged,
                    null,
                    active.Revision,
                    Invalidated: false,
                    Truncated: active.Truncated,
                    TotalEligibleCount: active.TotalEligibleCount,
                    ObservedAt: active.ObservedAt);
            }

            var forbiddenTokens = new HashSet<string>(StringComparer.Ordinal)
            {
                share.ShareId,
                share.WindowRef,
            };
            if (_lastRevision is not null) forbiddenTokens.Add(_lastRevision);
            if (_activeProjection is not null)
            {
                forbiddenTokens.Add(_activeProjection.Revision);
                foreach (var previousRef in _activeProjection.EntriesByRef.Keys)
                    forbiddenTokens.Add(previousRef);
            }

            var revision = NextOpaqueToken(forbiddenTokens);
            forbiddenTokens.Add(revision);

            var projectedControls = new ExternalWindowControl[bounded.Length];
            var rawControls = new UiAutomationControl[bounded.Length];
            var entriesByRef = new Dictionary<string, ProjectedEntry>(bounded.Length, StringComparer.Ordinal);

            for (var index = 0; index < bounded.Length; index++)
            {
                var candidate = bounded[index];
                var controlRef = NextOpaqueToken(forbiddenTokens);
                forbiddenTokens.Add(controlRef);

                var projected = new ExternalWindowControl(
                    controlRef,
                    candidate.Label,
                    candidate.Role,
                    candidate.ActionNames,
                    candidate.Checked);

                projectedControls[index] = projected;
                rawControls[index] = candidate.RawControl;
                entriesByRef[controlRef] = new ProjectedEntry(
                    projected,
                    candidate.RawControl,
                    candidate.RequiresConfirmation);
            }

            var executorSnapshotId = Guid.NewGuid().ToString("D");
            _executor.StoreSnapshot(executorSnapshotId, view, rawControls, now);

            var snapshot = new ExternalWindowControlSnapshot(
                share.ShareId,
                share.WindowRef,
                revision,
                projectedControls);

            _activeProjection = new ActiveProjection(
                share.ShareId,
                share.WindowRef,
                revision,
                executorSnapshotId,
                fingerprint,
                truncated,
                totalEligible,
                now,
                snapshot,
                entriesByRef);
            _lastRevision = revision;

            return new ExternalWindowProjectionResult(
                ExternalWindowProjectionStatus.Projected,
                snapshot,
                revision,
                Invalidated: hadProjection,
                Truncated: truncated,
                TotalEligibleCount: totalEligible,
                ObservedAt: now);
        }
    }

    internal ExternalWindowActionValidation ValidateAction(
        string shareId,
        string windowRef,
        string revision,
        string controlRef,
        string actionName,
        CancellationToken cancellationToken = default,
        string? text = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!ExternalWindowActionNames.TryParse(actionName, out var action))
            return new ExternalWindowActionValidation(ExternalWindowActionStatus.NotAllowed);

        return ValidateAction(shareId, windowRef, revision, controlRef, action, cancellationToken, text);
    }

    internal ExternalWindowActionValidation ValidateAction(
        string shareId,
        string windowRef,
        string revision,
        string controlRef,
        UiAutomationAction action,
        CancellationToken cancellationToken = default,
        string? text = null)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var actionName = ExternalWindowActionNames.Format(action);
        long generation;
        ActiveProjection? active;
        ProjectedEntry? entry;

        lock (_sync)
        {
            if (_activeShare is null)
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.NotShared);

            generation = _shareGeneration;
            if (!string.Equals(_activeShare.ShareId, shareId, StringComparison.Ordinal) ||
                !string.Equals(_activeShare.WindowRef, windowRef, StringComparison.Ordinal))
            {
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.Stale);
            }

            active = _activeProjection;
            if (active is null ||
                !string.Equals(active.ShareId, shareId, StringComparison.Ordinal) ||
                !string.Equals(active.WindowRef, windowRef, StringComparison.Ordinal) ||
                !string.Equals(active.Revision, revision, StringComparison.Ordinal) ||
                !active.EntriesByRef.TryGetValue(controlRef, out entry))
            {
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.Stale);
            }

            if (!entry.Projected.Actions.Contains(actionName, StringComparer.Ordinal) ||
                !UiAutomationExecutor.SupportsAction(entry.RawControl, action))
            {
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.NotAllowed);
            }

            if (action == UiAutomationAction.Type &&
                (text is null || !UiAutomationPolicy.IsSafeText(text)))
            {
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.Blocked);
            }
        }

        var freshness = _executor.TryVerifyControl(
            active.ExecutorSnapshotId,
            entry.RawControl,
            action,
            cancellationToken,
            out var liveControl,
            requireUniqueRuntimeId: true);

        lock (_sync)
        {
            if (_activeShare is null)
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.NotShared);

            if (_shareGeneration != generation || !ReferenceEquals(_activeProjection, active))
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.Stale);

            if (freshness == UiAutomationFreshness.WindowChanged)
            {
                InvalidateProjectionLocked();
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.FocusSwitched);
            }

            if (freshness != UiAutomationFreshness.Current ||
                liveControl is null ||
                liveControl.IsChecked != entry.RawControl.IsChecked ||
                UiAutomationPolicy.IsSensitiveLabel(liveControl.Name))
            {
                InvalidateProjectionLocked();
                return new ExternalWindowActionValidation(ExternalWindowActionStatus.Stale);
            }

            var requiresConfirmation =
                (action is UiAutomationAction.Click or UiAutomationAction.Type) &&
                (entry.RequiresConfirmation || UiAutomationPolicy.IsDestructiveControl(liveControl.Name));

            return new ExternalWindowActionValidation(
                ExternalWindowActionStatus.Valid,
                entry.Projected,
                actionName,
                requiresConfirmation);
        }
    }

    private void InvalidateProjectionLocked()
    {
        _activeProjection = null;
        _executor.InvalidateSnapshot();
    }

    private List<CandidateControl> CollectCandidates(IReadOnlyList<UiAutomationControl> controls)
    {
        var count = Math.Min(controls.Count, MaxEvaluatedControls);
        var runtimeIdCounts = new Dictionary<string, int>(count, StringComparer.Ordinal);
        for (var index = 0; index < count; index++)
        {
            var runtimeId = controls[index].RuntimeId;
            if (string.IsNullOrWhiteSpace(runtimeId)) continue;
            runtimeIdCounts[runtimeId] = runtimeIdCounts.GetValueOrDefault(runtimeId) + 1;
        }

        var result = new List<CandidateControl>(Math.Min(count, _maxControls));
        for (var index = 0; index < count; index++)
        {
            var control = controls[index];
            if (!UiAutomationExecutor.IsEligibleControl(control)) continue;
            if (runtimeIdCounts.GetValueOrDefault(control.RuntimeId) != 1) continue;
            if (UiAutomationPolicy.IsSensitiveLabel(control.Name)) continue;

            var label = NormalizeShortLabel(control.Name, _maxLabelLength);
            if (label.Length == 0 || UiAutomationPolicy.IsSensitiveLabel(label)) continue;

            var actionNames = GetCapabilityNames(control);
            if (actionNames.Length == 0) continue;

            var role = NormalizeRole(control.Role);
            var requiresConfirmation =
                UiAutomationPolicy.IsDestructiveControl(control.Name) ||
                UiAutomationPolicy.IsDestructiveControl(label);

            result.Add(new CandidateControl(
                control,
                role,
                label,
                actionNames,
                control.IsChecked,
                requiresConfirmation));
        }

        return result;
    }

    private static int CompareCandidates(CandidateControl left, CandidateControl right)
    {
        var roleRank = RoleRank(left.Role).CompareTo(RoleRank(right.Role));
        if (roleRank != 0) return roleRank;

        var labelIgnoreCase = StringComparer.OrdinalIgnoreCase.Compare(left.Label, right.Label);
        if (labelIgnoreCase != 0) return labelIgnoreCase;

        var labelOrdinal = StringComparer.Ordinal.Compare(left.Label, right.Label);
        if (labelOrdinal != 0) return labelOrdinal;

        var roleOrdinal = StringComparer.Ordinal.Compare(left.Role, right.Role);
        if (roleOrdinal != 0) return roleOrdinal;

        return StringComparer.Ordinal.Compare(left.RawControl.RuntimeId, right.RawControl.RuntimeId);
    }

    private static int RoleRank(string role) =>
        RoleRanks.TryGetValue(role, out var rank) ? rank : RoleRanks["control"];

    private static string NormalizeRole(string? role) =>
        role is not null && RoleRanks.ContainsKey(role) ? role : "control";

    private static string[] GetCapabilityNames(UiAutomationControl control)
    {
        var actions = new List<string>(CanonicalActionOrder.Length);
        foreach (var action in CanonicalActionOrder)
        {
            if (UiAutomationExecutor.SupportsAction(control, action))
                actions.Add(ExternalWindowActionNames.Format(action));
        }

        return actions.ToArray();
    }

    internal static string NormalizeShortLabel(string rawName, int maxLength)
    {
        if (string.IsNullOrWhiteSpace(rawName)) return string.Empty;

        var builder = new StringBuilder(Math.Min(rawName.Length, maxLength + 1));
        var pendingSpace = false;

        foreach (var character in rawName)
        {
            if (char.IsControl(character) ||
                CharUnicodeInfo.GetUnicodeCategory(character) == UnicodeCategory.Format)
            {
                continue;
            }

            if (char.IsWhiteSpace(character))
            {
                if (builder.Length > 0) pendingSpace = true;
                continue;
            }

            if (pendingSpace)
            {
                builder.Append(' ');
                pendingSpace = false;
            }

            builder.Append(character);
        }

        var normalized = builder.ToString().Trim();
        if (normalized.Length == 0) return string.Empty;
        if (normalized.Length <= maxLength) return normalized;

        return normalized[..(maxLength - 1)].TrimEnd() + "\u2026";
    }

    private static string BuildFingerprint(
        ExternalWindowShare share,
        CandidateControl[] bounded,
        bool truncated)
    {
        var builder = new StringBuilder(bounded.Length * 48 + 96);
        builder.Append(share.ShareId).Append('\u001f')
            .Append(share.WindowRef).Append('\u001f')
            .Append(share.Application).Append('\u001f')
            .Append(share.WindowId).Append('\u001f')
            .Append(truncated ? '1' : '0');

        foreach (var item in bounded)
        {
            builder.Append('\u001e')
                .Append(item.RawControl.RuntimeId).Append('\u001f')
                .Append(item.Role).Append('\u001f')
                .Append(item.Label).Append('\u001f')
                .Append(item.Checked switch { true => '1', false => '0', null => '-' }).Append('\u001f')
                .Append(item.RequiresConfirmation ? '1' : '0').Append('\u001f');

            foreach (var action in item.ActionNames)
                builder.Append(action).Append(',');
        }

        return builder.ToString();
    }

    private string NextOpaqueToken(HashSet<string> forbidden)
    {
        for (var attempt = 0; attempt < MaxTokenAttempts; attempt++)
        {
            var token = _tokenFactory();
            if (OpaqueTokenPattern().IsMatch(token) && !forbidden.Contains(token))
                return token;
        }

        throw new InvalidOperationException("Unable to mint a unique opaque token.");
    }

    private static string GenerateOpaqueToken()
    {
        Span<byte> bytes = stackalloc byte[12];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToBase64String(bytes)
            .Replace('+', '-')
            .Replace('/', '_')
            .TrimEnd('=');
    }

    private static bool IsValidWindowId(string? windowId) =>
        !string.IsNullOrWhiteSpace(windowId) &&
        windowId.Length <= MaxWindowIdLength &&
        windowId == windowId.Trim() &&
        !windowId.Any(char.IsControl);

    [GeneratedRegex(@"^[A-Za-z0-9_-]{1,64}$", RegexOptions.CultureInvariant)]
    private static partial Regex OpaqueTokenPattern();

    private sealed record CandidateControl(
        UiAutomationControl RawControl,
        string Role,
        string Label,
        string[] ActionNames,
        bool? Checked,
        bool RequiresConfirmation);

    private sealed record ProjectedEntry(
        ExternalWindowControl Projected,
        UiAutomationControl RawControl,
        bool RequiresConfirmation);

    private sealed record ActiveProjection(
        string ShareId,
        string WindowRef,
        string Revision,
        string ExecutorSnapshotId,
        string Fingerprint,
        bool Truncated,
        int TotalEligibleCount,
        DateTimeOffset ObservedAt,
        ExternalWindowControlSnapshot Snapshot,
        Dictionary<string, ProjectedEntry> EntriesByRef);
}
