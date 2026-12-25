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
    WindowIdentity Identity = default,
    Func<bool>? SameTabs = null,
    uint? LastInput = null);

public sealed record WindowCaptureResult(
    string SnapshotId,
    string Application,
    int Width,
    int Height,
    string Png);

// A word read off the picture, in the picture's coordinates. Words of one line share its number.
public sealed record WindowTextWord(string Text, int Line, int X, int Y, int Width, int Height);

// The window's title often repeats what a button says, so words there are no place to click.
internal static class TitleBar
{
    // band is the title bar's height in screen pixels; the words lie in a picture frameHeight high.
    public static IReadOnlyList<WindowTextWord> Without(IReadOnlyList<WindowTextWord> words, int band,
        int windowHeight, int frameHeight) => band <= 0 ? words : words
        .Where(word => word.Y + word.Height / 2.0 >= (double)band * frameHeight / windowHeight)
        .ToList();
}

public sealed record WindowTextResult(
    string SnapshotId,
    string Application,
    int Width,
    int Height,
    IReadOnlyList<WindowTextWord> Words);

public interface IWindowCaptureProvider
{
    WindowCaptureFrame? Capture(CancellationToken cancellationToken);
    // The same window, read as words on this PC. Its frame carries no picture.
    (WindowCaptureFrame Frame, IReadOnlyList<WindowTextWord> Words)? ReadText(CancellationToken cancellationToken);
    void ActAt(WindowCaptureFrame frame, int x, int y, WindowPointAction action, CancellationToken cancellationToken,
        Action? stillTargeted = null);
}

// What point input reads and moves on the desktop right before it is sent.
internal interface IPointDesktop
{
    IntPtr Foreground { get; }
    WindowIdentity? Identify(IntPtr handle);
    (int Left, int Top, int Width, int Height)? Bounds(IntPtr handle);
    bool MoveCursor(int x, int y);
    (int X, int Y)? Cursor();
    // The window that takes mouse input at this point, which may be a control inside another window.
    IntPtr WindowAt(int x, int y);
    IntPtr Root(IntPtr handle);
    IntPtr Owner(IntPtr handle);
    string ClassName(IntPtr handle);
    uint Thread(IntPtr handle);
    // When Dan last used the mouse or the keyboard.
    uint LastInput { get; }
}

public sealed class WindowCaptureExecutor(IWindowCaptureProvider provider)
{
    private const int MaxImageWidth = 1280;
    private const int MaxImageHeight = 720;
    private const int MaxPngBytes = 750_000;
    // Keeps the reply within the bridge's size.
    private const int MaxWords = 2_000;
    private const int MaxWordLength = 64;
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

    // The words with their places, to click one of them as a point of this snapshot.
    public WindowTextResult ReadText(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        _snapshot = null;
        if (provider.ReadText(cancellationToken) is not var (frame, words))
            throw new WindowCaptureRefusedException("not_found");
        if (!IsValidWindow(frame)) throw new WindowCaptureRefusedException("failed");
        var id = Guid.NewGuid().ToString("D");
        _snapshot = new SnapshotState(id, frame, DateTimeOffset.UtcNow);
        return new WindowTextResult(id, frame.Application, frame.Width, frame.Height, words
            .Take(MaxWords)
            .Select(word => word.Text.Length > MaxWordLength ? word with { Text = word.Text[..MaxWordLength] } : word)
            .ToList());
    }

    internal void InvalidateSnapshot() => _snapshot = null;

    internal WindowIdentity? SnapshotIdentity => _snapshot?.Frame.Identity;

    public void ActAt(
        string snapshotId,
        int x,
        int y,
        WindowPointAction action,
        CancellationToken cancellationToken,
        Action? stillTargeted = null)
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
        provider.ActAt(snapshot.Frame, x, y, action, cancellationToken, stillTargeted);
    }

    // The tabs are held before the picture is taken and read again right after it, so a picture taken while they
    // changed takes no input, even once they have changed back. Looking at it is still allowed.
    internal static Func<bool>? PictureWithTabs(Func<Func<bool>?> holdTabs, Action takePicture)
    {
        var sameTabs = holdTabs();
        takePicture();
        return sameTabs?.Invoke() == false ? () => false : sameTabs;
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
        IPointDesktop desktop,
        Action send,
        CancellationToken cancellationToken,
        Action? stillTargeted = null)
    {
        var point = ScreenPoint(frame, x, y, sensitive,
            () => desktop.Foreground, desktop.Identify, desktop.Bounds);
        cancellationToken.ThrowIfCancellationRequested();
        // Since the picture Dan may have scrolled, typed or moved the mouse: what was seen there may be gone.
        if (frame.LastInput is { } seen && desktop.LastInput != seen) throw new WindowCaptureRefusedException("stale");
        if (!desktop.MoveCursor(point.X, point.Y)) throw new WindowCaptureRefusedException("failed");
        // Reading the tabs takes longer than the window checks below, so it comes before them.
        if (frame.SameTabs?.Invoke() == false) throw new WindowCaptureRefusedException("stale");
        // Hovering can itself raise another window, and Dan can stop the command while the pointer moves.
        var target = RequireInPlace(frame, () => desktop.Foreground, desktop.Identify, desktop.Bounds);
        RequireUnderPointer(target, point, desktop);
        stillTargeted?.Invoke();
        cancellationToken.ThrowIfCancellationRequested();
        send();
    }

    // Input goes to whatever is under the pointer, not to the window in front: a notification can cover that
    // window, and Dan can move the mouse. Scaling between screens can shift the pointer by a pixel or two.
    private static void RequireUnderPointer(IntPtr target, (int X, int Y) point, IPointDesktop desktop)
    {
        if (desktop.Cursor() is not { } cursor ||
            Math.Abs(cursor.X - point.X) > 2 || Math.Abs(cursor.Y - point.Y) > 2 ||
            !IsPartOf(desktop.WindowAt(cursor.X, cursor.Y), target, desktop))
            throw new WindowCaptureRefusedException("stale");
    }

    // The window itself, a control in it, or a popup, list or menu it shows.
    internal static bool IsPartOf(IntPtr hit, IntPtr target, IPointDesktop desktop)
    {
        var top = desktop.Root(hit);
        // Win32 menus and combo box lists are not always owned by their window.
        if (top != IntPtr.Zero && desktop.ClassName(top) is "#32768" or "ComboLBox" &&
            desktop.Thread(top) == desktop.Thread(target))
            return true;
        for (var depth = 0; top != IntPtr.Zero && depth < 8; depth++, top = desktop.Root(desktop.Owner(top)))
            if (top == target) return true;
        return false;
    }

    private static IntPtr RequireInPlace(
        WindowCaptureFrame frame,
        Func<IntPtr> foreground,
        Func<IntPtr, WindowIdentity?> identify,
        Func<IntPtr, (int Left, int Top, int Width, int Height)?> bounds)
    {
        if (!long.TryParse(frame.WindowId, NumberStyles.Integer, CultureInfo.InvariantCulture, out var windowId))
            throw new WindowCaptureRefusedException("stale");
        var handle = new IntPtr(windowId);
        if (!frame.Identity.IsVerifiable || foreground() != handle || identify(handle) != frame.Identity ||
            bounds(handle) != (frame.Left, frame.Top, frame.WindowWidth, frame.WindowHeight))
            throw new WindowCaptureRefusedException("stale");
        return handle;
    }

    private static bool IsValidWindow(WindowCaptureFrame frame) =>
        frame.Application.Length is > 0 and <= 128 &&
        UiAutomationPolicy.IsAllowedApplication(frame.Application) &&
        frame.WindowId.Length is > 0 and <= 32 &&
        frame.WindowWidth is > 0 and <= 16_384 &&
        frame.WindowHeight is > 0 and <= 16_384 &&
        frame.Width is > 0 and <= MaxImageWidth &&
        frame.Height is > 0 and <= MaxImageHeight;

    private static bool IsValidFrame(WindowCaptureFrame frame) =>
        IsValidWindow(frame) &&
        frame.Png.Length is >= 8 and <= MaxPngBytes &&
        frame.Png.AsSpan(0, PngSignature.Length).SequenceEqual(PngSignature);

    private sealed record SnapshotState(string Id, WindowCaptureFrame Frame, DateTimeOffset CreatedAt);
}
