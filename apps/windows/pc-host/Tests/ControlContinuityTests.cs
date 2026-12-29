using System.Collections.Concurrent;
using System.Text;
using System.Windows.Automation;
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
    public void AWindowCheckKeepsNamesakeReferencesOnlyForThatWindow(bool sameWindow)
    {
        var provider = new Fake();
        var executor = new UiAutomationExecutor(provider);
        var start = provider.View;
        var first = executor.Observe(default, true).Elements[0].ControlRef;
        if (!sameWindow) provider.View = start with { Identity = new((IntPtr)9, 2, 3), WindowId = "other" };
        Assert.Empty(executor.CheckWindow(default, true).Elements);
        provider.View = start;

        Assert.Equal(sameWindow, executor.Observe(default, true).Elements[0].ControlRef == first);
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

    private sealed class Node
    {
        public Node(params Node[] children)
        {
            Children = children;
            foreach (var child in children) child.Parent = this;
        }

        public Node[] Children { get; }
        public Node? Parent { get; private set; }
        // Set for an element that is a window itself.
        public string? Window { get; init; }
        public Node? First => Children.FirstOrDefault();
        public Node? Next => Parent is { } parent && Array.IndexOf(parent.Children, this) + 1 is var at &&
            at < parent.Children.Length ? parent.Children[at] : null;

        // A root with a single line of elements down to the given depth, and its deepest element.
        public static (Node Root, Node Deepest) Line(int depth)
        {
            var deepest = new Node();
            var root = deepest;
            for (var level = 0; level < depth; level++) root = new Node(root);
            return (root, deepest);
        }
    }

    [Theory]
    [InlineData("whole", true)]
    [InlineData("to the depth", false)]
    [InlineData("gone while visited", false)]
    [InlineData("gone while listed", false)]
    [InlineData("out of time", false)]
    [InlineData("too many", false)]
    public void AReadingIsCompleteOnlyWhenNothingWasLeftOut(string window, bool complete)
    {
        var last = new Node();
        var root = window switch
        {
            "to the depth" => Node.Line(ControlWalk.MaxDepth).Root,
            "too many" => new Node([.. Enumerable.Range(0, ControlWalk.MaxElements).Select(_ => new Node())]),
            _ => new Node(new Node(new Node()), last),
        };
        var visited = 0;

        var read = ControlWalk.Read(root,
            node => node.First,
            node => window == "gone while listed" ? throw new ElementNotAvailableException() : node.Next,
            node => { visited++; return !(window == "gone while visited" && node == last); },
            () => window == "out of time" && visited > 0,
            default);

        Assert.Equal(complete, read);
        Assert.InRange(visited, 0, ControlWalk.MaxElements - 1);
    }

    [Theory]
    [InlineData("all", "a b c d e", true)]
    // Out of time while the children are still being listed: those reached are already taken in.
    [InlineData("out of time", "a b", false)]
    // One that vanished takes its own children with it, not its siblings.
    [InlineData("a vanished", "a b e", false)]
    public void ChildrenAreTakenInBreadthFirstAsTheyAreReached(string window, string expected, bool complete)
    {
        static Node Named(string name, params Node[] children) => new(children) { Window = name };
        var root = new Node(Named("a", Named("c"), Named("d")), Named("b", Named("e")));
        var read = new List<string?>();
        var steps = 0;

        var result = ControlWalk.Read(root,
            node => node.First,
            node => { steps++; return node.Next; },
            node =>
            {
                read.Add(node.Window);
                return window == "a vanished" && node.Window == "a" ? throw new ElementNotAvailableException() : true;
            },
            () => window == "out of time" && steps >= 2,
            default);

        Assert.Equal((expected, complete), (string.Join(' ', read), result));
    }

    // As Microsoft's proxy lists a .NET Framework page under every tab with its title.
    [Fact]
    public void AWindowListedUnderSeveralParentsIsReadOnceAndEverythingElseEveryTime()
    {
        static Node Page() => new(new Node { Window = "key" }) { Window = "page" };
        var fragment = new Node();
        var root = new Node(new Node(Page()), new Node(Page()), new Node { Window = "twin-1" },
            new Node { Window = "twin-2" }, fragment, new Node());
        var read = new List<string?>();
        var repeats = 0;

        Assert.True(ControlWalk.Read(root, node => node.First, node => node.Next,
            node => { read.Add(node.Window); return true; }, () => false, default, node => node.Window,
            () => repeats++));

        Assert.Equal(["twin-1", "twin-2", "page", "key"], read.Where(window => window is not null));
        // The two tabs, and the two elements that are no window of their own.
        Assert.Equal((4, 1), (read.Count(window => window is null), repeats));
    }

    [Theory]
    [InlineData("one", true)]
    [InlineData("deepest read", true)]
    [InlineData("too deep", false)]
    [InlineData("elsewhere", false)]
    [InlineData("not a control", false)]
    [InlineData("none", false)]
    [InlineData("two", false)]
    public void OnlyAnElementAReadingWouldTakeInStandsForOne(string match, bool accepted)
    {
        var (root, deepest) = Node.Line(match switch
        {
            "deepest read" => ControlWalk.MaxDepth,
            "too deep" => ControlWalk.MaxDepth + 1,
            _ => 1,
        });
        Node[] matches = match switch
        {
            "none" => [],
            "two" => [deepest, new Node()],
            _ => [deepest],
        };

        var found = ControlWalk.OnlyReadable(matches, match == "elsewhere" ? new Node() : root,
            _ => match != "not a control", node => node.Parent, (one, other) => one == other);

        Assert.Equal(accepted ? deepest : null, found);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void AStalledCallIsNotRepeatedAndWhatComesBackLateIsDropped(bool failsLate)
    {
        var calls = new BoundedCall();
        using var release = new ManualResetEventSlim();
        var sent = 0;
        string Stalled()
        {
            Interlocked.Increment(ref sent);
            release.Wait();
            return failsLate ? throw new InvalidOperationException() : "late";
        }
        var brief = TimeSpan.FromMilliseconds(50);

        Assert.Null(calls.Try(1, Stalled, brief, default));
        Assert.Null(calls.Try(1, Stalled, brief, default));
        Assert.Equal(1, Volatile.Read(ref sent));
        // Another window's call is still sent, and it has its own answer.
        Assert.Equal("other", calls.Try(2, () => "other", TimeSpan.FromSeconds(5), default));

        release.Set();
        string? answer = null;
        Assert.True(SpinWait.SpinUntil(
            () => (answer = calls.Try(1, () => "fresh", TimeSpan.FromSeconds(5), default)) is not null,
            TimeSpan.FromSeconds(5)));
        Assert.Equal("fresh", answer);
    }

    [Fact]
    public void NoMoreThanFourCallsAreLeftOut()
    {
        var calls = new BoundedCall();
        using var release = new ManualResetEventSlim();
        var sent = 0;
        string Stalled()
        {
            Interlocked.Increment(ref sent);
            release.Wait();
            return "late";
        }

        for (var window = 1; window <= 6; window++)
            Assert.Null(calls.Try(window, Stalled, TimeSpan.FromMilliseconds(20), default));
        Assert.True(SpinWait.SpinUntil(() => Volatile.Read(ref sent) == 4, TimeSpan.FromSeconds(5)));

        release.Set();
        Assert.True(SpinWait.SpinUntil(
            () => calls.Try(6, () => "fresh", TimeSpan.FromSeconds(5), default) == "fresh",
            TimeSpan.FromSeconds(5)));
        Assert.Equal(4, Volatile.Read(ref sent));
    }

    [Fact]
    public void CancellingEndsTheWaitAndSendsNothingMore()
    {
        var calls = new BoundedCall();
        using var release = new ManualResetEventSlim();
        using var stop = new CancellationTokenSource();
        var sent = 0;
        string Stalled()
        {
            sent++;
            stop.Cancel();
            release.Wait();
            return "late";
        }

        Assert.Throws<OperationCanceledException>(() => calls.Try(1, Stalled, TimeSpan.FromSeconds(30), stop.Token));
        Assert.Throws<OperationCanceledException>(() => calls.Try(1, Stalled, TimeSpan.FromSeconds(30), stop.Token));
        Assert.Equal(1, sent);
        release.Set();
    }

    // Apps that answer no reading while frozen. Input goes through the guard the real provider uses.
    private sealed class Apps : IUiAutomationProvider, IDisposable
    {
        private readonly ConcurrentDictionary<IntPtr, ManualResetEventSlim> _frozen = new();
        private int _readings;
        public readonly List<IntPtr> Pressed = [];
        public IntPtr Front { get; set; } = 1;
        public int Readings => Volatile.Read(ref _readings);
        public IntPtr FrontWindow => Front;

        public void Freeze(IntPtr window) => _frozen[window] = new();

        public void Thaw(IntPtr window)
        {
            if (_frozen.TryRemove(window, out var gate)) gate.Set();
        }

        private void Answer(IntPtr window)
        {
            if (_frozen.TryGetValue(window, out var gate)) gate.Wait();
        }

        public UiAutomationView Observe(CancellationToken cancellationToken)
        {
            var window = Front;
            Interlocked.Increment(ref _readings);
            Answer(window);
            return new("calculator", window.ToString(), [Button("7")], new(window, 2, 3),
                () => { Answer(window); return true; });
        }

        public void Act(UiAutomationControl control, UiAutomationAction action, string? value, WindowIdentity target,
            CancellationToken cancellationToken, Action? stillTargeted = null) => InputGuard.Run(target, () => Front,
            handle => new WindowIdentity(handle, 2, 3), () => Pressed.Add(target.Handle), cancellationToken,
            stillTargeted);

        public void Dispose()
        {
            foreach (var window in _frozen.Keys) Thaw(window);
        }
    }

    private static CancellationToken Soon() => new CancellationTokenSource(TimeSpan.FromMilliseconds(100)).Token;

    [Fact]
    public void AStoppedCommandLeavesAFrozenAppAndNothingReachesItLater()
    {
        using var apps = new Apps();
        var executor = new UiAutomationExecutor(apps);
        void Press(string snapshotId, CancellationToken stop) =>
            executor.Act(snapshotId, 0, UiAutomationAction.Click, null, false, stop);
        var first = executor.Observe(default).SnapshotId;

        apps.Freeze(1);
        Assert.ThrowsAny<OperationCanceledException>(() => Press(first, Soon()));
        Assert.ThrowsAny<OperationCanceledException>(() => executor.RequireSameTabs(first, Soon()));
        Assert.ThrowsAny<OperationCanceledException>(() => executor.Observe(Soon()));
        Assert.ThrowsAny<OperationCanceledException>(() => executor.CheckWindow(Soon()));
        // Stuck apps are read once each, however often they are asked.
        Assert.ThrowsAny<OperationCanceledException>(() => Press(first, Soon()));
        Assert.Equal(2, apps.Readings);

        // Another app is read and pressed as usual.
        apps.Front = 2;
        Press(executor.Observe(default).SnapshotId, default);
        Assert.Equal([2], apps.Pressed);

        apps.Thaw(1);
        apps.Front = 1;
        Press(executor.Observe(default).SnapshotId, default);
        Assert.Equal([2, 1], apps.Pressed);
    }

    [Fact]
    public void OnlyAFewFrozenAppsAreLeftBeingRead()
    {
        using var apps = new Apps();
        var executor = new UiAutomationExecutor(apps);
        for (var window = 1; window <= 4; window++)
        {
            apps.Front = window;
            apps.Freeze(window);
            Assert.ThrowsAny<OperationCanceledException>(() => executor.Observe(Soon()));
        }

        apps.Front = 5;
        Assert.ThrowsAny<OperationCanceledException>(() => executor.Observe(Soon()));
        Assert.Equal(4, apps.Readings);

        apps.Thaw(1);
        Assert.NotNull(executor.Observe(default));
        Assert.Equal(5, apps.Readings);
    }
}
