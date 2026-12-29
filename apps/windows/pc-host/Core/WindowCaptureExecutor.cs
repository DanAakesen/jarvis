using System.Globalization;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json.Serialization;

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
    uint? LastInput = null,
    IReadOnlyList<WindowTextWord>? Words = null,
    // The pixels of a second picture, which is only compared and so is never encoded. Whoever takes it disposes them.
    Bitmap? Picture = null);

public sealed record WindowCaptureResult(
    string SnapshotId,
    string Application,
    int Width,
    int Height,
    // JSON writes a byte array directly as base64, avoiding a second escape pass on every '+'.
    byte[] Png,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] IReadOnlyList<WindowTextWord>? Words = null,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Ocr = null);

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
    // The window a picture would be of, asked without waiting for its app.
    IntPtr FrontWindow => default;
    WindowCaptureFrame? Capture(CancellationToken cancellationToken, bool withText = false);
    // A second picture, only to compare with the first one and never sent, at its size. It may hand over its pixels
    // instead of a PNG. It is taken around the tabs that one held, when it held any.
    WindowCaptureFrame? Recapture(Func<bool>? heldTabs, int width, int height, CancellationToken cancellationToken) =>
        Capture(cancellationToken);
    // The same window, read as words on this PC. Its frame carries the picture they were read from, only to compare
    // with a later one, and never sent.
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

    // Shared with the control readings, so a window has one read out whichever kind it is.
    internal StoppableReads Reads { get; init; } = new();

    public WindowCaptureResult Capture(CancellationToken cancellationToken, bool withText = false)
    {
        cancellationToken.ThrowIfCancellationRequested();
        _snapshot = null;
        // The window is read where a stop can leave it behind. Only this call publishes what it saw.
        var frame = Reads.Run(provider.FrontWindow, () => provider.Capture(cancellationToken, withText),
            cancellationToken, late => { if (late is not null) Array.Clear(late.Png); });
        if (frame is null) throw new WindowCaptureRefusedException("not_found");

        try
        {
            if (!IsValidFrame(frame)) throw new WindowCaptureRefusedException("failed");
            var id = Guid.NewGuid().ToString("D");
            var ocr = !withText ? null : frame.Words switch
            {
                null => "unavailable",
                { Count: > 100 } => "truncated",
                _ => "complete",
            };
            // Only a truncated result needs the remaining words locally for this one snapshot.
            _snapshot = new SnapshotState(id, ocr == "truncated" ? frame : frame with { Words = null },
                DateTimeOffset.UtcNow, Fingerprints(frame), ocr);
            return new WindowCaptureResult(id, frame.Application, frame.Width, frame.Height,
                frame.Png.ToArray(), withText ? BoundedWords(frame.Words ?? [], 100) : null, ocr);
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
        var read = Reads.Run(provider.FrontWindow, () => provider.ReadText(cancellationToken), cancellationToken,
            late => { if (late is { } found) Array.Clear(found.Frame.Png); });
        if (read is not var (frame, words))
            throw new WindowCaptureRefusedException("not_found");
        try
        {
            if (!IsValidWindow(frame) || frame.Png.Length == 0) throw new WindowCaptureRefusedException("failed");
            var id = Guid.NewGuid().ToString("D");
            _snapshot = new SnapshotState(id, frame, DateTimeOffset.UtcNow, Fingerprints(frame));
            return new WindowTextResult(id, frame.Application, frame.Width, frame.Height, BoundedWords(words, MaxWords));
        }
        finally
        {
            Array.Clear(frame.Png);
        }
    }

    // At most 100 words alongside a 1,000,000-character PNG fit the response limit even with escaped Unicode.
    private static IReadOnlyList<WindowTextWord> BoundedWords(IReadOnlyList<WindowTextWord> words, int limit) =>
        words.Take(limit)
            .Select(word => word.Text.Length > MaxWordLength ? word with { Text = word.Text[..MaxWordLength] } : word)
            .ToList();

    internal void InvalidateSnapshot() => _snapshot = null;

    internal WindowIdentity? SnapshotIdentity => _snapshot?.Frame.Identity;

    public void ActAt(
        string snapshotId,
        int x,
        int y,
        WindowPointAction action,
        CancellationToken cancellationToken,
        Action? stillTargeted = null, string? expectedLabel = null)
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
        var handle = snapshot.Frame.Identity.Handle;
        // Every click is compared with a second picture; a scroll only after a picture with words.
        if (action == WindowPointAction.Click || snapshot.Ocr is not null)
            Reads.Run(handle, () =>
            {
                RequireSamePoint(snapshot, x, y, expectedLabel, cancellationToken);
                return true;
            }, cancellationToken);
        // The tabs are read once more right before the input, where a stop can leave that behind as well.
        var frame = snapshot.Frame.SameTabs is { } sameTabs
            ? snapshot.Frame with { SameTabs = () => Reads.Run(handle, sameTabs, cancellationToken) }
            : snapshot.Frame;
        provider.ActAt(frame, x, y, action, cancellationToken, stillTargeted);
    }

    // A tab, a view or just two icons can switch in place without any user input. The second picture is only a
    // comparison. It must never replace the original input, tab or window evidence.
    private void RequireSamePoint(SnapshotState snapshot, int x, int y, string? expectedLabel,
        CancellationToken cancellationToken)
    {
        var before = snapshot.Frame;
        if (snapshot.Ocr == "truncated" && !MatchesLabel(before.Words!, x, y, expectedLabel) ||
            snapshot.Ocr == "unavailable" && !string.IsNullOrEmpty(expectedLabel))
            throw new WindowCaptureRefusedException("stale");
        // The click is checked against the tabs the first picture held, so those are asked around the second one
        // instead of searching the window again, which takes longest where it cannot finish.
        var held = before.SameTabs;
        if (held?.Invoke() == false) throw new WindowCaptureRefusedException("stale");
        var current = provider.Recapture(held, before.Width, before.Height, cancellationToken) ??
            throw new WindowCaptureRefusedException("stale");
        try
        {
            if (before.Identity != current.Identity || before.WindowId != current.WindowId ||
                before.Application != current.Application || before.Width != current.Width || before.Height != current.Height ||
                before.Left != current.Left || before.Top != current.Top ||
                before.WindowWidth != current.WindowWidth || before.WindowHeight != current.WindowHeight ||
                before.LastInput != current.LastInput || before.SameTabs?.Invoke() == false ||
                current.SameTabs?.Invoke() == false || !MatchesPoint(current, snapshot.Pixels, x, y) ||
                DateTimeOffset.UtcNow - snapshot.CreatedAt > SnapshotLifetime)
                throw new WindowCaptureRefusedException("stale");
        }
        finally
        {
            current.Picture?.Dispose();
            Array.Clear(current.Png);
        }
    }

    // The bridge preview omits later words. Only a single matching segment at the requested point is proof.
    // The empty string is the explicit request for a control without writing on it.
    private static bool MatchesLabel(IReadOnlyList<WindowTextWord> words, int x, int y, string? expected)
    {
        if (expected is null) return false;
        var found = 0;
        var hit = false;
        foreach (var line in words.GroupBy(word => word.Line))
        {
            var gap = line.Max(word => word.Height) * 1.5;
            var ordered = line.OrderBy(word => word.X).ToArray();
            for (var start = 0; start < ordered.Length;)
            {
                var end = start + 1;
                while (end < ordered.Length && ordered[end].X - ordered[end - 1].X - ordered[end - 1].Width <= gap) end++;
                var segment = ordered[start..end];
                var matches = string.Equals(string.Join(" ", segment.Select(word => word.Text)).Normalize(),
                    expected.Normalize(), StringComparison.OrdinalIgnoreCase);
                if (matches) found++;
                if (x >= segment[0].X && x < segment.Max(word => word.X + word.Width) &&
                    y >= segment.Min(word => word.Y) && y < segment.Max(word => word.Y + word.Height))
                {
                    if (!matches || hit) return false;
                    hit = true;
                }
                start = end;
            }
        }
        return expected.Length == 0 ? !hit : hit && found == 1;
    }

    // Keep only tile digests of the PNG the model saw. A distant caret or clock can change, while the
    // tile under the point and its immediate neighbours must still match, including across tile edges.
    private const int Tile = 16;
    private const int Digest = SHA256.HashSizeInBytes;
    private static int Tiles(int pixels) => (pixels + Tile - 1) / Tile;

    private static bool MatchesPoint(WindowCaptureFrame frame, byte[] original, int x, int y)
    {
        var near = new Rectangle((x / Tile - 1) * Tile, (y / Tile - 1) * Tile, Tile * 3, Tile * 3);
        near.Intersect(new Rectangle(0, 0, frame.Width, frame.Height));
        var now = Fingerprints(frame, near);
        var bytes = Tiles(near.Width) * Digest;
        for (var row = 0; row < Tiles(near.Height); row++)
        {
            var start = ((near.Top / Tile + row) * Tiles(frame.Width) + near.Left / Tile) * Digest;
            if (!original.AsSpan(start, bytes).SequenceEqual(now.AsSpan(row * bytes, bytes))) return false;
        }
        return true;
    }

    private static byte[] Fingerprints(WindowCaptureFrame frame, Rectangle? region = null)
    {
        // A PNG keeps every pixel, so pixels handed over as they are give the same fingerprints.
        using var stream = frame.Picture is null ? new MemoryStream(frame.Png, writable: false) : null;
        using var decoded = stream is null ? null : new Bitmap(stream);
        var bitmap = frame.Picture ?? decoded!;
        if (bitmap.Width != frame.Width || bitmap.Height != frame.Height) throw new WindowCaptureRefusedException("stale");
        var area = region ?? new Rectangle(0, 0, bitmap.Width, bitmap.Height);
        var hashes = new byte[Tiles(area.Width) * Tiles(area.Height) * Digest];
        var block = new byte[Tile * Tile * 4];
        var data = bitmap.LockBits(area, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try
        {
            var offset = 0;
            for (var y = 0; y < area.Height; y += Tile)
            for (var x = 0; x < area.Width; x += Tile)
            {
                var width = Math.Min(Tile, area.Width - x) * 4;
                var height = Math.Min(Tile, area.Height - y);
                for (var row = 0; row < height; row++)
                    Marshal.Copy(data.Scan0 + (y + row) * data.Stride + x * 4, block, row * width, width);
                SHA256.HashData(block.AsSpan(0, width * height), hashes.AsSpan(offset, Digest));
                offset += Digest;
            }
            return hashes;
        }
        finally
        {
            Array.Clear(block);
            bitmap.UnlockBits(data);
        }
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

    private sealed record SnapshotState(string Id, WindowCaptureFrame Frame, DateTimeOffset CreatedAt, byte[] Pixels, string? Ocr = null);
}
