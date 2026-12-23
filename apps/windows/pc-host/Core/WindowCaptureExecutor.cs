using System.Globalization;

namespace Jarvis.PcHost.Core;

public enum WindowPointAction
{
    Click,
    ScrollUp,
    ScrollDown,
}

public sealed class WindowCaptureRefusedException(string code) : Exception(code)
{
    public string Code { get; } = code;
}

public sealed record WindowCaptureFrame(
    string Application,
    string WindowId,
    int Left,
    int Top,
    int WindowWidth,
    int WindowHeight,
    int Width,
    int Height,
    byte[] Png,
    WindowIdentity Identity = default);

public sealed record WindowCaptureResult(
    string SnapshotId,
    string Application,
    int Width,
    int Height,
    string Png);

public interface IWindowCaptureProvider
{
    WindowCaptureFrame? Capture(CancellationToken cancellationToken);
    void ActAt(WindowCaptureFrame frame, int x, int y, WindowPointAction action, CancellationToken cancellationToken);
}

public sealed class WindowCaptureExecutor(IWindowCaptureProvider provider)
{
    private const int MaxImageWidth = 1280;
    private const int MaxImageHeight = 720;
    private const int MaxPngBytes = 750_000;
    private static readonly TimeSpan SnapshotLifetime = TimeSpan.FromSeconds(30);
    private static readonly byte[] PngSignature = [137, 80, 78, 71, 13, 10, 26, 10];
    private SnapshotState? _snapshot;

    public WindowCaptureResult Capture(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        _snapshot = null;
        var frame = provider.Capture(cancellationToken);
        if (frame is null) throw new WindowCaptureRefusedException("not_found");

        try
        {
            if (!IsValidFrame(frame)) throw new WindowCaptureRefusedException("failed");
            var id = Guid.NewGuid().ToString("D");
            _snapshot = new SnapshotState(id, frame, DateTimeOffset.UtcNow);
            return new WindowCaptureResult(id, frame.Application, frame.Width, frame.Height,
                Convert.ToBase64String(frame.Png));
        }
        finally
        {
            Array.Clear(frame.Png);
        }
    }

    internal void InvalidateSnapshot() => _snapshot = null;

    public void ActAt(
        string snapshotId,
        int x,
        int y,
        WindowPointAction action,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var snapshot = _snapshot;
        if (snapshot is null || snapshot.Id != snapshotId ||
            DateTimeOffset.UtcNow - snapshot.CreatedAt > SnapshotLifetime)
        {
            throw new WindowCaptureRefusedException("stale");
        }
        if (x < 0 || x >= snapshot.Frame.Width || y < 0 || y >= snapshot.Frame.Height)
            throw new WindowCaptureRefusedException("not_allowed");

        _snapshot = null;
        provider.ActAt(snapshot.Frame, x, y, action, cancellationToken);
    }

    // The sensitive-field check is slow, so focus and the window are read after it, right before the input.
    internal static (int X, int Y) ScreenPoint(
        WindowCaptureFrame frame,
        int x,
        int y,
        Func<bool> sensitive,
        Func<IntPtr> foreground,
        Func<IntPtr, WindowIdentity?> identify,
        Func<IntPtr, (int Left, int Top, int Width, int Height)?> bounds)
    {
        if (sensitive()) throw new WindowCaptureRefusedException("blocked");
        RequireInPlace(frame, foreground, identify, bounds);
        return (frame.Left + Math.Min(frame.WindowWidth - 1, (int)((x + 0.5) * frame.WindowWidth / frame.Width)),
            frame.Top + Math.Min(frame.WindowHeight - 1, (int)((y + 0.5) * frame.WindowHeight / frame.Height)));
    }

    internal static void SendAt(
        WindowCaptureFrame frame,
        int x,
        int y,
        Func<bool> sensitive,
        Func<IntPtr> foreground,
        Func<IntPtr, WindowIdentity?> identify,
        Func<IntPtr, (int Left, int Top, int Width, int Height)?> bounds,
        Func<int, int, bool> move,
        Action send,
        CancellationToken cancellationToken)
    {
        var (screenX, screenY) = ScreenPoint(frame, x, y, sensitive, foreground, identify, bounds);
        cancellationToken.ThrowIfCancellationRequested();
        if (!move(screenX, screenY)) throw new WindowCaptureRefusedException("failed");
        // Hovering can itself raise another window, and Dan can stop the command while the pointer moves.
        RequireInPlace(frame, foreground, identify, bounds);
        cancellationToken.ThrowIfCancellationRequested();
        send();
    }

    private static void RequireInPlace(
        WindowCaptureFrame frame,
        Func<IntPtr> foreground,
        Func<IntPtr, WindowIdentity?> identify,
        Func<IntPtr, (int Left, int Top, int Width, int Height)?> bounds)
    {
        if (!long.TryParse(frame.WindowId, NumberStyles.Integer, CultureInfo.InvariantCulture, out var windowId))
            throw new WindowCaptureRefusedException("stale");
        var handle = new IntPtr(windowId);
        if (foreground() != handle || identify(handle) != frame.Identity ||
            bounds(handle) != (frame.Left, frame.Top, frame.WindowWidth, frame.WindowHeight))
            throw new WindowCaptureRefusedException("stale");
    }

    private static bool IsValidFrame(WindowCaptureFrame frame) =>
        frame.Application.Length is > 0 and <= 128 &&
        UiAutomationPolicy.IsAllowedApplication(frame.Application) &&
        frame.WindowId.Length is > 0 and <= 32 &&
        frame.WindowWidth is > 0 and <= 16_384 &&
        frame.WindowHeight is > 0 and <= 16_384 &&
        frame.Width is > 0 and <= MaxImageWidth &&
        frame.Height is > 0 and <= MaxImageHeight &&
        frame.Png.Length is >= 8 and <= MaxPngBytes &&
        frame.Png.AsSpan(0, PngSignature.Length).SequenceEqual(PngSignature);

    private sealed record SnapshotState(string Id, WindowCaptureFrame Frame, DateTimeOffset CreatedAt);
}
