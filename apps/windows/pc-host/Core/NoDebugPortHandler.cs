namespace Jarvis.PcHost.Core;

// BrowserExecutor can also read a Chrome debugging port. The PC host never does: Chrome is reached through the
// extension only, and the port would also open other local DevTools endpoints to Jarvis. Any such request fails.
public sealed class NoDebugPortHandler : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
        Task.FromException<HttpResponseMessage>(new HttpRequestException("The PC host does not use a Chrome debugging port."));
}
