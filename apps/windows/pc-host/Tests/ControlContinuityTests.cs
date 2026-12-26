using System.Text;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed class ControlContinuityTests
{
    private static UiAutomationControl Button(string id, string name = "7") =>
        new(id, "button", name, true, false, false, true, false, false);
    private static readonly UiAutomationControl Left = Button("runtime-left");
    private static readonly UiAutomationControl Right = Button("runtime-right");
    private static readonly UiAutomationControl Other = Button("runtime-other", "8");

    private sealed class Fake : IUiAutomationProvider
    {
        public UiAutomationView View = new("notepad", "window", [Left, Right, Other], new((IntPtr)1, 2, 3));
        public readonly List<string> Clicks = [];
        public UiAutomationView Observe(CancellationToken cancellationToken) => View;
        public void Act(UiAutomationControl control, UiAutomationAction action, string? value, WindowIdentity target,
            CancellationToken cancellationToken, Action? stillTargeted = null) => Clicks.Add(control.RuntimeId);
    }

    [Fact]
    public void ReorderedIndicesKeepReferencesButLegacyFramesAndUniqueControlsHaveNone()
    {
        var provider = new Fake();
        var executor = new UiAutomationExecutor(provider);
        string Wire(UiAutomationSnapshot snapshot) =>
            Encoding.UTF8.GetString(BridgeProtocol.Success(Guid.NewGuid().ToString(), snapshot));
        Assert.DoesNotContain("controlRef", Wire(executor.Observe(default)));
        var first = executor.Observe(default, true);
        Assert.DoesNotContain("runtime-", Wire(first));
        Assert.Contains("controlRef", Wire(first));
        Assert.NotNull(first.Elements[0].ControlRef);
        Assert.NotEqual(first.Elements[0].ControlRef, first.Elements[1].ControlRef);
        Assert.Null(first.Elements[2].ControlRef);
        executor.Act(first.SnapshotId, 0, UiAutomationAction.Click, null, false, default);
        provider.View = provider.View with { Controls = [Other, Left, Right] };
        var next = executor.Observe(default, true);
        Assert.Equal(first.Elements[0].ControlRef, next.Elements[1].ControlRef);
        Assert.Equal(first.Elements[1].ControlRef, next.Elements[2].ControlRef);
        provider.View = provider.View with { Controls = [Right, Other, Left] };
        executor.Act(next.SnapshotId, 2, UiAutomationAction.Click, null, false, default);
        Assert.Equal(["runtime-left", "runtime-right"], provider.Clicks);
    }

    [Theory]
    [InlineData("lost")]
    [InlineData("empty")]
    [InlineData("ambiguous")]
    [InlineData("recreated")]
    [InlineData("changed process")]
    [InlineData("unknown window")]
    [InlineData("expired")]
    [InlineData("invalidated")]
    public void BrokenContinuityNeverIdentifiesANewSibling(string reason)
    {
        var provider = new Fake();
        var start = provider.View;
        var now = DateTimeOffset.UtcNow;
        var executor = new UiAutomationExecutor(provider, () => now);
        var original = executor.Observe(default, true).Elements[0].ControlRef!;
        switch (reason)
        {
            case "lost": provider.View = start with { Controls = [Left, Other] }; break;
            case "empty": provider.View = start with { Controls = [Left, Button(""), Other] }; break;
            case "ambiguous": provider.View = start with { Controls = [Left, Left, Right] }; break;
            case "recreated": provider.View = start with { Controls = [Left, Button("new")] }; break;
            case "changed process": provider.View = start with { Identity = new((IntPtr)1, 2, 4) }; break;
            case "unknown window": provider.View = start with { Identity = default }; break;
            case "expired": now += UiAutomationExecutor.DefaultSnapshotLifetime; break;
            case "invalidated": executor.InvalidateSnapshot(); break;
        }
        var changed = executor.Observe(default, true);
        Assert.All(changed.Elements, item => Assert.False(item.ControlRef?.StartsWith(original[..32]) == true));
        provider.View = start;
        Assert.NotEqual(original, executor.Observe(default, true).Elements[0].ControlRef);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void AmbiguousRuntimeCannotReceiveTheInput(bool atObservation)
    {
        var provider = new Fake();
        var executor = new UiAutomationExecutor(provider);
        var initial = provider.View;
        var ambiguous = initial with { Controls = [Left, Left, Right] };
        if (atObservation) provider.View = ambiguous;
        var first = executor.Observe(default, true);
        provider.View = atObservation ? initial : ambiguous;
        Assert.Throws<UiAutomationRefusedException>(() =>
            executor.Act(first.SnapshotId, 0, UiAutomationAction.Click, null, false, default));
        Assert.Empty(provider.Clicks);
    }
}
