using System.Text.Json;
using System.Text.RegularExpressions;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed class ExternalWindowControlProjectorTests
{
    private static readonly Regex OpaqueTokenRegex = new(@"^[A-Za-z0-9_-]{1,64}$", RegexOptions.Compiled);

    [Fact]
    public void Project_WhenNotShared_ReturnsNotSharedWithoutObservingProvider()
    {
        var provider = new SyntheticUiAutomationProvider(View("vscode", "1001", Control("1", "button", "Run")));
        var projector = new ExternalWindowControlProjector(provider);

        var result = projector.Project();

        Assert.Equal(ExternalWindowProjectionStatus.NotShared, result.Status);
        Assert.Null(result.Snapshot);
        Assert.Null(result.CurrentRevision);
        Assert.False(result.Invalidated);
        Assert.Equal(0, provider.ObserveCalls);
        Assert.Equal(0, provider.ActCalls);
    }

    [Fact]
    public void Project_FiltersPasswordSensitiveDisabledOffscreenUnnamedAndAmbiguousControls()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "1001",
            Control("pw-1", "edit", "Account", isSensitive: true, canClick: false, canType: true),
            Control("pw-2", "edit", "Password input", canClick: false, canType: true),
            Control("otp-1", "edit", "Enter OTP code", canClick: false, canType: true),
            Control("api-1", "edit", "OpenAI API key", canClick: false, canType: true),
            Control("tok-1", "edit", "Access token", canClick: false, canType: true),
            Control("pin-1", "edit", "Enter PIN", canClick: false, canType: true),
            Control("ssn-1", "edit", "Tax 123-45-6789", canClick: false, canType: true),
            Control("card-1", "button", "Visa 4532015112830366"),
            Control("dis-1", "button", "Disabled Submit", isEnabled: false),
            Control("off-1", "button", "Hidden Save", isOffscreen: true),
            Control("blank-1", "button", "   "),
            Control("ctrl-1", "button", "Bad\nName"),
            Control("nocap-1", "button", "Static Label", canClick: false, canType: false, canScroll: false),
            Control("dup-1", "button", "Duplicate A"),
            Control("dup-1", "button", "Duplicate B"),
            Control("ok-1", "button", "Pin tab"),
            Control("ok-2", "menuitem", "Key bindings")));

        var clock = new FakeClock();
        var projector = new ExternalWindowControlProjector(provider, clock: clock.UtcNow);
        projector.BeginShare("vscode", "1001");

        var result = projector.Project();

        Assert.Equal(ExternalWindowProjectionStatus.Projected, result.Status);
        Assert.NotNull(result.Snapshot);
        Assert.Equal(["Pin tab", "Key bindings"], result.Snapshot.Controls.Select(c => c.Label).ToArray());
        Assert.Equal(0, provider.ActCalls);
    }

    [Fact]
    public void Project_NormalizesShortLabelsAndChecksSensitivityBeforeTruncation()
    {
        var longBenign = "   Open\u202E   Workspace   Settings   For   External   Window   Pilot   Configuration   Panel   ";
        var longWithHiddenSecret = new string('A', 45) + " secret password 123456";
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "2002",
            Control("1", "button", longBenign),
            Control("2", "button", longWithHiddenSecret)));

        var projector = new ExternalWindowControlProjector(provider, maxLabelLength: 32);
        projector.BeginShare("vscode", "2002");

        var result = projector.Project();

        Assert.Equal(ExternalWindowProjectionStatus.Projected, result.Status);
        var control = Assert.Single(result.Snapshot!.Controls);
        Assert.True(control.Label.Length <= 32);
        Assert.EndsWith("\u2026", control.Label, StringComparison.Ordinal);
        Assert.DoesNotContain("\u202E", control.Label, StringComparison.Ordinal);
        Assert.DoesNotContain("  ", control.Label, StringComparison.Ordinal);
        Assert.StartsWith("Open Workspace Settings", control.Label, StringComparison.Ordinal);
    }

    [Fact]
    public void Project_OrdersDeterministicallyBoundsControlsAndExposesCapabilitiesOnly()
    {
        var controlsA = new[]
        {
            Control("r-list", "listitem", "README.md", canClick: true, canScroll: true),
            Control("r-del", "button", "Delete branch", canClick: true),
            Control("r-edit", "edit", "Search files", canClick: false, canType: true),
            Control("r-tab", "tab", "Terminal", canClick: true),
            Control("r-btn-a", "button", "Build", canClick: true),
            Control("r-scroll", "treeitem", "Explorer", canClick: false, canScroll: true),
        };
        var controlsB = controlsA.Reverse().ToArray();

        var providerA = new SyntheticUiAutomationProvider(View("vscode", "3003", controlsA));
        var providerB = new SyntheticUiAutomationProvider(View("vscode", "3003", controlsB));

        var projectorA = new ExternalWindowControlProjector(providerA, maxControls: 4);
        var projectorB = new ExternalWindowControlProjector(providerB, maxControls: 4);
        projectorA.BeginShare("vscode", "3003");
        projectorB.BeginShare("vscode", "3003");

        var resultA = projectorA.Project();
        var resultB = projectorB.Project();

        Assert.Equal(ExternalWindowProjectionStatus.Projected, resultA.Status);
        Assert.Equal(ExternalWindowProjectionStatus.Projected, resultB.Status);
        Assert.True(resultA.Truncated);
        Assert.Equal(6, resultA.TotalEligibleCount);
        Assert.Equal(4, resultA.Snapshot!.Controls.Count);

        var expectedLabels = new[] { "Build", "Delete branch", "Terminal", "Search files" };
        Assert.Equal(expectedLabels, resultA.Snapshot.Controls.Select(c => c.Label).ToArray());
        Assert.Equal(expectedLabels, resultB.Snapshot!.Controls.Select(c => c.Label).ToArray());

        Assert.Equal(["click"], resultA.Snapshot.Controls[0].Actions);
        Assert.Equal(["type"], resultA.Snapshot.Controls[3].Actions);
    }

    [Fact]
    public void Project_SerializesAgreedShapeWithOpaqueIdsSnakeCaseActionsAndNoChecked()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "3500",
            Control("rt-btn", "button", "Run", canClick: true, canScroll: false),
            Control("rt-chk-on", "checkbox", "Auto save", canClick: true, isChecked: true),
            Control("rt-chk-off", "checkbox", "Word wrap", canClick: true, isChecked: false),
            Control("rt-list", "listitem", "Logs", canClick: false, canType: false, canScroll: true)));

        var projector = new ExternalWindowControlProjector(provider);
        var share = projector.BeginShare("vscode", "3500");

        var result = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.Projected, result.Status);
        var snapshot = result.Snapshot!;

        Assert.Equal(share.ShareId, snapshot.ShareId);
        Assert.Equal(share.WindowRef, snapshot.WindowRef);
        Assert.NotEqual(share.ShareId, share.WindowRef);
        Assert.Matches(OpaqueTokenRegex, share.WindowRef);
        Assert.DoesNotContain("3500", share.WindowRef);
        Assert.DoesNotContain("vscode", share.WindowRef);

        var json = ExternalWindowControlProjector.SerializeSnapshot(snapshot);
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        var rootProps = root.EnumerateObject().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal).ToArray();
        Assert.Equal(["controls", "revision", "shareId", "windowRef"], rootProps);

        var controls = root.GetProperty("controls").EnumerateArray().ToArray();
        Assert.Equal(4, controls.Length);

        // Button has unobservable checked -> property omitted from JSON
        var runProps = controls[0].EnumerateObject().Select(p => p.Name).OrderBy(n => n, StringComparer.Ordinal).ToArray();
        Assert.Equal(["actions", "label", "ref", "role"], runProps);
        Assert.Equal(["click"], controls[0].GetProperty("actions").EnumerateArray().Select(e => e.GetString()!).ToArray());

        // Even when observable, checked state is for local invalidation only.
        Assert.All(controls, control => Assert.False(control.TryGetProperty("checked", out _)));

        // Scrollable list exposes scroll_up / scroll_down and omits checked
        Assert.Equal(
            ["scroll_up", "scroll_down"],
            controls[3].GetProperty("actions").EnumerateArray().Select(e => e.GetString()!).ToArray());
    }

    [Fact]
    public void Project_EmitsChangedOnlyAndRotatesOpaqueRevisionedRefsOnChangeOrToggle()
    {
        var initialControls = new[]
        {
            Control("rt-42-1001", "button", "Run Tests", canClick: true),
            Control("rt-42-1002", "checkbox", "Watch mode", canClick: true, isChecked: false),
        };
        var provider = new SyntheticUiAutomationProvider(View("vscode", "4004", initialControls));
        var clock = new FakeClock();
        var projector = new ExternalWindowControlProjector(provider, clock: clock.UtcNow);
        var share = projector.BeginShare("vscode", "4004");

        var first = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.Projected, first.Status);
        var snap1 = first.Snapshot!;
        Assert.Matches(OpaqueTokenRegex, share.ShareId);
        Assert.Matches(OpaqueTokenRegex, share.WindowRef);
        Assert.Matches(OpaqueTokenRegex, snap1.Revision);
        Assert.DoesNotContain("4004", share.ShareId);
        Assert.DoesNotContain("4004", share.WindowRef);
        Assert.DoesNotContain("4004", snap1.Revision);
        Assert.All(snap1.Controls, control =>
        {
            Assert.Matches(OpaqueTokenRegex, control.Ref);
            Assert.DoesNotContain("rt-42", control.Ref);
            Assert.DoesNotContain(control.Label, control.Ref);
        });

        // Reordered identical controls within lifetime -> Unchanged
        clock.Advance(TimeSpan.FromSeconds(10));
        provider.CurrentView = View("vscode", "4004", initialControls.Reverse().ToArray());
        var unchanged = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.Unchanged, unchanged.Status);
        Assert.Null(unchanged.Snapshot);
        Assert.Equal(snap1.Revision, unchanged.CurrentRevision);
        Assert.False(unchanged.Invalidated);

        // Checked state change -> Projected with new revision and rotated refs
        clock.Advance(TimeSpan.FromSeconds(2));
        provider.CurrentView = View(
            "vscode",
            "4004",
            Control("rt-42-1001", "button", "Run Tests", canClick: true),
            Control("rt-42-1002", "checkbox", "Watch mode", canClick: true, isChecked: true));
        var second = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.Projected, second.Status);
        var snap2 = second.Snapshot!;
        Assert.Equal(share.WindowRef, snap2.WindowRef);
        Assert.NotEqual(snap1.Revision, snap2.Revision);
        Assert.True(second.Invalidated);
        Assert.True(snap2.Controls.Single(c => c.Label == "Watch mode").Checked);
        Assert.Empty(snap1.Controls.Select(c => c.Ref).Intersect(snap2.Controls.Select(c => c.Ref)));

        // Old revision and old ref fail closed as Stale
        var oldRefValidation = projector.ValidateAction(
            share.ShareId,
            share.WindowRef,
            snap1.Revision,
            snap1.Controls[0].Ref,
            "click");
        Assert.Equal(ExternalWindowActionStatus.Stale, oldRefValidation.Status);
        Assert.Equal(0, provider.ActCalls);
    }

    [Fact]
    public void Project_RefreshesRevisionAfterSnapshotLifetimeExpires()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "5005",
            Control("1", "button", "Refresh")));
        var clock = new FakeClock();
        var projector = new ExternalWindowControlProjector(provider, clock: clock.UtcNow);
        projector.BeginShare("vscode", "5005");

        var first = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.Projected, first.Status);

        clock.Advance(UiAutomationExecutor.DefaultSnapshotLifetime + TimeSpan.FromMilliseconds(1));
        var refreshed = projector.Project();

        Assert.Equal(ExternalWindowProjectionStatus.Projected, refreshed.Status);
        Assert.NotNull(refreshed.Snapshot);
        Assert.Equal(first.Snapshot!.WindowRef, refreshed.Snapshot!.WindowRef);
        Assert.NotEqual(first.Snapshot.Revision, refreshed.Snapshot.Revision);
        Assert.NotEqual(first.Snapshot.Controls[0].Ref, refreshed.Snapshot.Controls[0].Ref);
    }

    [Fact]
    public void FocusSwitch_InvalidatesProjectionAndFailsValidationClosed()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "6006",
            Control("1", "button", "Save")));
        var clock = new FakeClock();
        var projector = new ExternalWindowControlProjector(provider, clock: clock.UtcNow);
        var share = projector.BeginShare("vscode", "6006");

        var first = projector.Project();
        var snap = first.Snapshot!;

        // Foreground switches to another unshared window before ValidateAction
        provider.CurrentView = View(
            "notepad",
            "9999",
            Control("1", "button", "Private Notes"));
        var validation = projector.ValidateAction(
            share.ShareId,
            share.WindowRef,
            snap.Revision,
            snap.Controls[0].Ref,
            "click");
        Assert.Equal(ExternalWindowActionStatus.FocusSwitched, validation.Status);
        Assert.Null(projector.CurrentSnapshot);

        // Subsequent Project also reports FocusSwitched without exposing unshared window controls
        var switched = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.FocusSwitched, switched.Status);
        Assert.Null(switched.Snapshot);
        Assert.Null(switched.CurrentRevision);

        // Returning focus requires a fresh projection with a rotated revision
        provider.CurrentView = View("vscode", "6006", Control("1", "button", "Save"));
        var staleAfterReturn = projector.ValidateAction(
            share.ShareId,
            share.WindowRef,
            snap.Revision,
            snap.Controls[0].Ref,
            "click");
        Assert.Equal(ExternalWindowActionStatus.Stale, staleAfterReturn.Status);

        var resumed = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.Projected, resumed.Status);
        Assert.NotEqual(snap.Revision, resumed.Snapshot!.Revision);
        Assert.Equal(0, provider.ActCalls);
    }

    [Fact]
    public void StopShareAndReShare_InvalidatesPriorShareAndPreventsMidObservationResurrection()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "7007",
            Control("1", "button", "Build")));
        var clock = new FakeClock();
        var projector = new ExternalWindowControlProjector(provider, clock: clock.UtcNow);
        var share1 = projector.BeginShare("vscode", "7007");
        var snap1 = projector.Project().Snapshot!;

        projector.StopShare();
        Assert.Null(projector.ActiveShare);
        Assert.Null(projector.CurrentSnapshot);
        Assert.Equal(
            ExternalWindowActionStatus.NotShared,
            projector.ValidateAction(share1.ShareId, share1.WindowRef, snap1.Revision, snap1.Controls[0].Ref, "click").Status);

        // Re-sharing the same window mints fresh ShareId and WindowRef; old share/ref stays invalid
        var share2 = projector.BeginShare("vscode", "7007");
        Assert.NotEqual(share1.ShareId, share2.ShareId);
        Assert.NotEqual(share1.WindowRef, share2.WindowRef);
        var snap2 = projector.Project().Snapshot!;
        Assert.Equal(
            ExternalWindowActionStatus.Stale,
            projector.ValidateAction(share1.ShareId, share1.WindowRef, snap1.Revision, snap1.Controls[0].Ref, "click").Status);
        Assert.Equal(
            ExternalWindowActionStatus.Stale,
            projector.ValidateAction(share2.ShareId, share1.WindowRef, snap2.Revision, snap2.Controls[0].Ref, "click").Status);
        Assert.True(projector.ValidateAction(share2.ShareId, share2.WindowRef, snap2.Revision, snap2.Controls[0].Ref, "click").IsValid);

        // StopShare occurring while provider.Observe is running must not resurrect state
        var share3 = projector.BeginShare("vscode", "7007");
        provider.OnObserve = () => projector.StopShare();
        var raced = projector.Project();
        Assert.Equal(ExternalWindowProjectionStatus.NotShared, raced.Status);
        Assert.Null(raced.Snapshot);
        Assert.Null(projector.ActiveShare);
        Assert.Null(projector.CurrentSnapshot);
        Assert.NotEqual(share2.ShareId, share3.ShareId);
        Assert.Equal(0, provider.ActCalls);
    }

    [Fact]
    public void ValidateAction_EnforcesCapabilitiesTextSafetyFreshnessAndNeverInjectsInput()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "8008",
            Control("btn-1", "button", "Delete file", canClick: true, canType: false, canScroll: false),
            Control("edit-1", "edit", "Search", canClick: false, canType: true, canScroll: false),
            Control("chk-1", "checkbox", "Match case", canClick: true, isChecked: false),
            Control("list-1", "listitem", "Output log", canClick: false, canType: false, canScroll: true)));

        var clock = new FakeClock();
        var projector = new ExternalWindowControlProjector(provider, clock: clock.UtcNow);
        var share = projector.BeginShare("vscode", "8008");
        var snap = projector.Project().Snapshot!;

        var deleteControl = snap.Controls.Single(c => c.Label == "Delete file");
        var searchControl = snap.Controls.Single(c => c.Label == "Search");
        var checkControl = snap.Controls.Single(c => c.Label == "Match case");
        var logControl = snap.Controls.Single(c => c.Label == "Output log");

        // Valid capability actions using agreed snake_case names
        var validClick = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, deleteControl.Ref, "click");
        Assert.True(validClick.IsValid);
        Assert.Equal("click", validClick.Action);
        Assert.True(validClick.RequiresConfirmation);

        var validType = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, searchControl.Ref, "type", text: "MainWindow");
        Assert.True(validType.IsValid);
        Assert.Equal("type", validType.Action);
        Assert.False(validType.RequiresConfirmation);

        var validScroll = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, logControl.Ref, "scroll_down");
        Assert.True(validScroll.IsValid);
        Assert.Equal("scroll_down", validScroll.Action);
        Assert.False(validScroll.RequiresConfirmation);

        // Capability and unknown action enforcement without calling provider
        var observesBefore = provider.ObserveCalls;
        var unsupported = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, deleteControl.Ref, "type", text: "hello");
        var unknown = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, deleteControl.Ref, "double_click");
        Assert.Equal(ExternalWindowActionStatus.NotAllowed, unsupported.Status);
        Assert.Equal(ExternalWindowActionStatus.NotAllowed, unknown.Status);
        Assert.Equal(observesBefore, provider.ObserveCalls);

        // Unsafe text blocked without calling provider
        var blockedOtp = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, searchControl.Ref, "type", text: "123456");
        var blockedSsn = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, searchControl.Ref, "type", text: "123-45-6789");
        var blockedCard = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, searchControl.Ref, "type", text: "4532015112830366");
        var blockedControlChar = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, searchControl.Ref, "type", text: "line1\nline2");
        var blockedNull = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, searchControl.Ref, "type", text: null);
        Assert.Equal(ExternalWindowActionStatus.Blocked, blockedOtp.Status);
        Assert.Equal(ExternalWindowActionStatus.Blocked, blockedSsn.Status);
        Assert.Equal(ExternalWindowActionStatus.Blocked, blockedCard.Status);
        Assert.Equal(ExternalWindowActionStatus.Blocked, blockedControlChar.Status);
        Assert.Equal(ExternalWindowActionStatus.Blocked, blockedNull.Status);
        Assert.Equal(observesBefore, provider.ObserveCalls);

        // Checked state mutated externally fails as Stale and invalidates
        provider.CurrentView = View(
            "vscode",
            "8008",
            Control("btn-1", "button", "Delete file", canClick: true),
            Control("edit-1", "edit", "Search", canClick: false, canType: true),
            Control("chk-1", "checkbox", "Match case", canClick: true, isChecked: true),
            Control("list-1", "listitem", "Output log", canClick: false, canScroll: true));
        var toggledExternally = projector.ValidateAction(share.ShareId, share.WindowRef, snap.Revision, checkControl.Ref, "click");
        Assert.Equal(ExternalWindowActionStatus.Stale, toggledExternally.Status);
        Assert.Null(projector.CurrentSnapshot);

        // Re-project, then verify live control turning sensitive fails as Stale
        provider.CurrentView = View(
            "vscode",
            "8008",
            Control("edit-1", "edit", "Search", canClick: false, canType: true));
        var snapSensitive = projector.Project().Snapshot!;
        provider.CurrentView = View(
            "vscode",
            "8008",
            Control("edit-1", "edit", "Search", isSensitive: true, canClick: false, canType: true));
        var turnedSensitive = projector.ValidateAction(
            share.ShareId,
            share.WindowRef,
            snapSensitive.Revision,
            snapSensitive.Controls[0].Ref,
            "type",
            text: "ok");
        Assert.Equal(ExternalWindowActionStatus.Stale, turnedSensitive.Status);
        Assert.Null(projector.CurrentSnapshot);

        // Re-project and verify expiry fails as Stale without calling provider
        provider.CurrentView = View(
            "vscode",
            "8008",
            Control("edit-1", "edit", "Search", canClick: false, canType: true));
        var snap2 = projector.Project().Snapshot!;
        clock.Advance(UiAutomationExecutor.DefaultSnapshotLifetime + TimeSpan.FromSeconds(1));
        var observesBeforeExpiry = provider.ObserveCalls;
        var expired = projector.ValidateAction(
            share.ShareId,
            share.WindowRef,
            snap2.Revision,
            snap2.Controls[0].Ref,
            "type",
            text: "ok");
        Assert.Equal(ExternalWindowActionStatus.Stale, expired.Status);
        Assert.Equal(observesBeforeExpiry, provider.ObserveCalls);
        Assert.Equal(0, provider.ActCalls);
    }

    [Fact]
    public void LegacyUiAutomationExecutor_PreservesObserveEnsureAndActBehavior()
    {
        var provider = new SyntheticUiAutomationProvider(View(
            "vscode",
            "9009",
            Control("1", "button", "Delete branch", canClick: true),
            Control("2", "edit", "Password", isSensitive: true, canClick: false, canType: true)));
        var clock = new FakeClock();
        var executor = new UiAutomationExecutor(provider, clock.UtcNow);

        var snapshot = executor.Observe(CancellationToken.None);
        var node = Assert.Single(snapshot.Elements);
        Assert.Equal("Delete branch", node.Name);

        executor.EnsureCurrentWindow(snapshot.SnapshotId, CancellationToken.None);

        // Destructive action without confirmation returns false without invoking provider.Act
        var unconfirmed = executor.Act(snapshot.SnapshotId, 0, UiAutomationAction.Click, null, confirmed: false, CancellationToken.None);
        Assert.False(unconfirmed);
        Assert.Equal(0, provider.ActCalls);

        // Confirmed action invokes provider.Act and invalidates the snapshot
        var confirmed = executor.Act(snapshot.SnapshotId, 0, UiAutomationAction.Click, null, confirmed: true, CancellationToken.None);
        Assert.True(confirmed);
        Assert.Equal(1, provider.ActCalls);

        var stale = Assert.Throws<UiAutomationRefusedException>(() =>
            executor.EnsureCurrentWindow(snapshot.SnapshotId, CancellationToken.None));
        Assert.Equal("stale", stale.Code);
    }

    [Fact]
    public void LegacyUiAutomationExecutor_HandsOverTheSnapshotWindowAndRefusesAReusedHandle()
    {
        var view = View("vscode", "9009", Control("1", "edit", "Draft", canClick: false, canType: true))
            with { Identity = new WindowIdentity(9009, 7, 1) };
        var provider = new SyntheticUiAutomationProvider(view);
        var executor = new UiAutomationExecutor(provider);
        var snapshot = executor.Observe(CancellationToken.None);

        Assert.Equal(view.Identity, executor.EnsureCurrentWindow(snapshot.SnapshotId, CancellationToken.None));
        // Checking the window does not read its controls again.
        Assert.Equal((1, 1), (provider.ObserveCalls, provider.WindowCalls));
        Assert.True(executor.Act(snapshot.SnapshotId, 0, UiAutomationAction.Type, "x", confirmed: true, CancellationToken.None));
        Assert.Equal(view.Identity, provider.Target);
        snapshot = executor.Observe(CancellationToken.None);
        provider.CurrentView = view with { Identity = view.Identity with { ProcessId = 8 } };
        Assert.Equal("stale", Assert.Throws<UiAutomationRefusedException>(() =>
            executor.EnsureCurrentWindow(snapshot.SnapshotId, CancellationToken.None)).Code);
    }

    [Theory]
    [InlineData("unchanged", null, 1)]
    // Read too slowly to search, so the whole window is read again.
    [InlineData("cut short", null, 2)]
    // So is a window that listed one of its windows twice: a search would go through every listing.
    [InlineData("listed twice", null, 2)]
    // A search that cannot tell, as for a replaced or doubled element, leaves it to a whole reading.
    [InlineData("replaced", "stale", 2)]
    [InlineData("doubled", "stale", 2)]
    [InlineData("renamed", "stale", 1)]
    [InlineData("disabled", "stale", 1)]
    [InlineData("another process", "stale", 1)]
    public void LegacyUiAutomationExecutor_SearchesAWindowReadToTheEndForTheChosenControl(
        string change, string? refusal, int readings)
    {
        var seven = Control("7", "button", "Seven");
        var view = View("calculator", "9009", seven)
            with
            {
                Identity = new WindowIdentity(9009, 7, 1), Complete = change != "cut short",
                Repeats = change == "listed twice",
            };
        var provider = new SyntheticUiAutomationProvider(view);
        var executor = new UiAutomationExecutor(provider);
        var snapshot = executor.Observe(CancellationToken.None);
        // What the window holds by the press, and what a search for the control's id finds in it.
        (provider.CurrentView, provider.Found) = change switch
        {
            "replaced" => (view with { Controls = [Control("8", "button", "Seven")] }, null),
            "doubled" => (view with { Controls = [seven, seven] }, null),
            "renamed" => (view, view with { Controls = [seven with { Name = "Eight" }] }),
            "disabled" => (view, view with { Controls = [] }),
            "another process" => (view, view with { Identity = view.Identity with { ProcessId = 8 } }),
            _ => (view, view),
        };
        void Press() => executor.Act(
            snapshot.SnapshotId, 0, UiAutomationAction.Click, null, confirmed: false, CancellationToken.None);

        if (refusal is null) Press();
        else Assert.Equal(refusal, Assert.Throws<UiAutomationRefusedException>(Press).Code);

        Assert.Equal((readings, refusal is null ? 1 : 0), (provider.ObserveCalls, provider.ActCalls));
    }

    [Theory]
    [InlineData("notepad", false, true, false, "has_text")]
    [InlineData("notepad", false, false, false, null)]
    // An approval, such as one for a risky-sounding name, never allows replacing what is there.
    [InlineData("notepad", true, true, false, "has_text")]
    [InlineData("notepad", false, true, true, "has_text")]
    [InlineData("vscode", false, true, false, null)]
    public void LegacyUiAutomationExecutor_KeepsNotepadTextUnlessOverwritingWasAsked(
        string application, bool confirmed, bool holdsText, bool replace, string? refusal)
    {
        var provider = new SyntheticUiAutomationProvider(View(
            application, "9009", Control("1", "edit", "Text editor", canClick: false, canType: true)))
        {
            HasText = holdsText,
        };
        var executor = new UiAutomationExecutor(provider);
        var snapshot = executor.Observe(CancellationToken.None);
        void Write() => executor.Act(
            snapshot.SnapshotId, 0, UiAutomationAction.Type, "hej Dan", confirmed, CancellationToken.None,
            replace: replace);

        if (refusal is null) Write();
        else Assert.Equal(refusal, Assert.Throws<UiAutomationRefusedException>(Write).Code);

        Assert.Equal(refusal is null ? 1 : 0, provider.ActCalls);
    }

    private static UiAutomationView View(string application, string windowId, params UiAutomationControl[] controls) =>
        new(application, windowId, controls);

    private static UiAutomationControl Control(
        string runtimeId,
        string role,
        string name,
        bool isEnabled = true,
        bool isOffscreen = false,
        bool isSensitive = false,
        bool canClick = true,
        bool canType = false,
        bool canScroll = false,
        bool? isChecked = null) =>
        new(runtimeId, role, name, isEnabled, isOffscreen, isSensitive, canClick, canType, canScroll, IsChecked: isChecked);

    private sealed class FakeClock
    {
        private DateTimeOffset _now = new(2026, 4, 15, 12, 0, 0, TimeSpan.Zero);

        public DateTimeOffset UtcNow() => _now;

        public void Advance(TimeSpan delta) => _now += delta;
    }

    private sealed class SyntheticUiAutomationProvider(UiAutomationView? initialView) : IUiAutomationProvider
    {
        public UiAutomationView? CurrentView { get; set; } = initialView;
        public Action? OnObserve { get; set; }
        public int ObserveCalls { get; private set; }
        public int WindowCalls { get; private set; }
        public int ActCalls { get; private set; }
        public WindowIdentity Target { get; private set; }
        public bool HasText { get; set; }

        public bool HoldsText(UiAutomationControl control) => HasText;

        public UiAutomationView? Found { get; set; }

        public UiAutomationView? ObserveControl(UiAutomationControl control, CancellationToken cancellationToken) =>
            Found;
        public UiAutomationView? ObserveWindow(CancellationToken cancellationToken)
        {
            WindowCalls++;
            return CurrentView is { } view ? view with { Controls = [] } : null;
        }

        public UiAutomationView? Observe(CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            ObserveCalls++;
            var callback = OnObserve;
            OnObserve = null;
            callback?.Invoke();
            return CurrentView;
        }

        public void Act(
            UiAutomationControl control,
            UiAutomationAction action,
            string? value,
            WindowIdentity target,
            CancellationToken cancellationToken,
            Action? stillTargeted = null)
        {
            cancellationToken.ThrowIfCancellationRequested();
            stillTargeted?.Invoke();
            Target = target;
            ActCalls++;
        }
    }
}
