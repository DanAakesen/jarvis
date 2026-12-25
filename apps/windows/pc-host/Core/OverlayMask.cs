using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace Jarvis.PcHost.Core;

// Jarvis's widget is mostly see-through, lets clicks pass and stays on top. Where its window covers the one being
// read, only the pixels that window draws itself are kept, so Jarvis never reads or clicks its own text.
internal static class OverlayMask
{
    private const int Tile = 8;
    private static readonly int Blanked = Color.Gray.ToArgb();

    // picture and own show the same window at the same size; covered is in their coordinates.
    public static void Blank(Bitmap picture, Bitmap? own, IEnumerable<Rectangle> covered)
    {
        var bounds = new Rectangle(Point.Empty, picture.Size);
        var shown = picture.LockBits(bounds, ImageLockMode.ReadWrite, PixelFormat.Format32bppArgb);
        var drawn = own?.Size == picture.Size
            ? own.LockBits(bounds, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb) : null;
        try
        {
            foreach (var area in covered.Select(rectangle => Rectangle.Intersect(rectangle, bounds)))
                for (var top = area.Top; top < area.Bottom; top += Tile)
                    for (var left = area.Left; left < area.Right; left += Tile)
                    {
                        var tile = Rectangle.Intersect(new Rectangle(left, top, Tile, Tile), area);
                        if (drawn is null || Differs(shown, drawn, tile)) Fill(shown, tile);
                    }
        }
        finally
        {
            picture.UnlockBits(shown);
            if (drawn is not null) own!.UnlockBits(drawn);
        }
    }

    // More than a couple of clearly different pixels, such as the strokes of a letter.
    private static bool Differs(BitmapData shown, BitmapData drawn, Rectangle tile)
    {
        var differing = 0;
        for (var y = tile.Top; y < tile.Bottom; y++)
            for (var x = tile.Left; x < tile.Right; x++)
            {
                var a = Marshal.ReadInt32(shown.Scan0, y * shown.Stride + 4 * x);
                var b = Marshal.ReadInt32(drawn.Scan0, y * drawn.Stride + 4 * x);
                for (var shift = 0; shift < 24; shift += 8)
                    if (Math.Abs(((a >> shift) & 0xFF) - ((b >> shift) & 0xFF)) > 32)
                    {
                        if (++differing > 2) return true;
                        break;
                    }
            }
        return false;
    }

    private static void Fill(BitmapData picture, Rectangle tile)
    {
        for (var y = tile.Top; y < tile.Bottom; y++)
            for (var x = tile.Left; x < tile.Right; x++)
                Marshal.WriteInt32(picture.Scan0, y * picture.Stride + 4 * x, Blanked);
    }
}
