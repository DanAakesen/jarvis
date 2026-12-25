namespace Jarvis.PcHost.Core;

// A window's picture is drawn by the window itself and never copied off the screen, so a notification, another
// app's window or Jarvis's widget over it is not in it, also one gone again before it could be looked for.
internal static class WindowPicture
{
    // windows are those on screen from the top of the stack down. The popups, lists and menus the target shows, the
    // ones a click may land in, are drawn over it. Null when the target cannot draw itself.
    public static Bitmap? Take(IntPtr target, Rectangle bounds, IReadOnlyList<IntPtr> windows, IPointDesktop desktop,
        Func<IntPtr, Size, Bitmap?> draw)
    {
        var picture = draw(target, bounds.Size);
        if (picture is null) return null;
        foreach (var part in windows.TakeWhile(window => window != target)
            .Where(window => WindowCaptureExecutor.IsPartOf(window, target, desktop)).Reverse())
        {
            if (desktop.Bounds(part) is not var (left, top, width, height)) continue;
            var place = new Rectangle(left - bounds.Left, top - bounds.Top, width, height);
            if (!place.IntersectsWith(new Rectangle(Point.Empty, bounds.Size))) continue;
            using var drawn = draw(part, place.Size);
            using var graphics = Graphics.FromImage(picture);
            // One that cannot draw itself is blanked: a word hidden under it would be read and the click land in it.
            if (drawn is null) graphics.FillRectangle(Brushes.Gray, place);
            else graphics.DrawImage(drawn, place);
        }
        return picture;
    }
}
