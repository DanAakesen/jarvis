using System.Text.Json;
using Jarvis.PcHost.Core;
using Xunit;

namespace Jarvis.PcHost.Tests;

public sealed class InstalledAppCacheTests
{
    [Fact]
    public async Task KeptList_IsReadAgainOnlyWhenItsSourcesChange_AndARefreshNeverHoldsUpALaunch()
    {
        var state = "installed";
        var reads = 0;
        using var reading = new ManualResetEventSlim(true);
        var cache = new InstalledAppCache(() => state, () =>
        {
            var read = Interlocked.Increment(ref reads);
            reading.Wait(TimeSpan.FromSeconds(5));
            return [new InstalledApp($"Read {read}", "App.lnk")];
        });
        async Task<string> Listed() => (await cache.Load())[0].Name;

        Assert.Equal("Read 1", await Listed());
        Assert.Equal("Read 1", await Listed());

        state = "something installed";
        Assert.Equal("Read 2", await Listed());

        reading.Reset();
        var refresh = cache.Refresh();
        var during = cache.Load();
        Assert.True(during.IsCompletedSuccessfully);
        Assert.Equal("Read 2", (await during)[0].Name);
        reading.Set();
        await refresh;
        Assert.Equal("Read 3", await Listed());
    }

    [Fact]
    public async Task ChangedSources_DoNotHoldUpACallerThatCanUseThePreviousList()
    {
        var state = "installed";
        var reads = 0;
        using var reading = new ManualResetEventSlim(true);
        var cache = new InstalledAppCache(() => state, () =>
        {
            var read = Interlocked.Increment(ref reads);
            reading.Wait(TimeSpan.FromSeconds(5));
            return [new InstalledApp($"Read {read}", "App.lnk")];
        });
        await cache.Load();

        reading.Reset();
        state = "something installed";
        // Two launches in a row: neither waits for the one reading they share.
        for (var launch = 0; launch < 2; launch++)
            Assert.Equal("Read 1", (await cache.Load(usable: _ => true).WaitAsync(TimeSpan.FromSeconds(1)))[0].Name);
        var waiting = cache.Load(usable: _ => false);
        Assert.False(waiting.IsCompleted);
        reading.Set();

        Assert.Equal("Read 2", (await waiting)[0].Name);
        Assert.Equal("Read 2", (await cache.Load(usable: _ => true))[0].Name);
        Assert.Equal(2, reads);
    }

    [Theory]
    [InlineData("Notepad", "Notepad", true)]
    [InlineData("Chrome", "Google Chrome", true)]
    // A Visual Studio installed since the list was read would be the one meant.
    [InlineData("Visual Studio", "Visual Studio Code", false)]
    public void OnlyAnAppsOwnName_IsTrustedInAnOutdatedList(string asked, string app, bool trusted) =>
        Assert.Equal(trusted, InstalledAppMatcher.IsNamed(asked, app));

    [Fact]
    public async Task OpenApp_ReadsTheListAgainBeforeSayingAnAppIsMissing()
    {
        var reads = 0;
        // Two entries fit, so the answer is a question and nothing starts.
        var executor = new WindowsCommandExecutor(null, null, null, () => ++reads < 2 ? [] :
            [new InstalledApp("Studio Code A", "A.lnk"), new InstalledApp("Studio Code B", "B.lnk")]);
        executor.WarmInstalledApps();

        var result = await executor.ExecuteAsync(new BridgeCommand("1", "command", "open_app",
            JsonSerializer.SerializeToElement(new { app = "Studio Code" }), true), CancellationToken.None);

        Assert.Contains("Studio Code B", JsonSerializer.Serialize(result));
        Assert.Equal(2, reads);
    }
}
