using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

namespace Jarvis.PcHost.Core;

// Windows' text recognition merges or drops the labels of crowded controls. Each control a picture closes in with
// thin lines is read apart from its neighbours, on sheets that together show every pixel of the picture once.
internal static class ControlSheets
{
    // How much brighter or darker a border is than what it borders, out of 255.
    private const int Contrast = 24;
    private const int Thickest = 3;
    private const int Junction = 4;
    private const int Gap = 10;

    internal sealed record Tile(Rectangle At, Rectangle From);

    internal sealed record Sheet(Bitmap Image, IReadOnlyList<Tile> Tiles) : IDisposable
    {
        public void Dispose() => Image.Dispose();
    }

    /// <summary>
    /// Regions closed in on all sides by thin straight lines, such as buttons, fields and table cells, none inside
    /// another. A highlight or a coloured block has no lines, so it is read where it is.
    /// </summary>
    internal static IReadOnlyList<Rectangle> Find(Bitmap picture)
    {
        var (width, height) = (picture.Width, picture.Height);
        var gray = Gray(picture);
        var wall = new bool[gray.Length];
        var seen = new bool[gray.Length];
        try
        {
            // Borders are longer than the strokes of letters.
            MarkLines(gray, wall, width, height, vertical: true, least: 14);
            MarkLines(gray, wall, width, height, vertical: false, least: 20);
            var found = new List<Rectangle>();
            var open = new Stack<int>();
            for (var first = 0; first < wall.Length; first++)
            {
                if (wall[first] || seen[first]) continue;
                int left = width, top = height, right = 0, bottom = 0, filled = 0;
                seen[first] = true;
                open.Push(first);
                while (open.TryPop(out var at))
                {
                    var (x, y) = (at % width, at / width);
                    filled++;
                    left = Math.Min(left, x);
                    right = Math.Max(right, x);
                    top = Math.Min(top, y);
                    bottom = Math.Max(bottom, y);
                    if (x > 0) Visit(at - 1);
                    if (x < width - 1) Visit(at + 1);
                    if (y > 0) Visit(at - width);
                    if (y < height - 1) Visit(at + width);
                }
                var box = Rectangle.FromLTRB(left, top, right + 1, bottom + 1);
                if (box.Width >= 20 && box.Height is >= 10 and <= 120 && box.Width <= width / 2 &&
                    filled * 2 >= box.Width * box.Height && Closed(wall, width, height, box))
                    found.Add(box);

                void Visit(int next)
                {
                    if (seen[next] || wall[next]) return;
                    seen[next] = true;
                    open.Push(next);
                }
            }
            var controls = new List<Rectangle>();
            foreach (var box in found.OrderBy(box => (long)box.Width * box.Height))
                if (!controls.Any(box.IntersectsWith)) controls.Add(box);
            return controls.OrderBy(box => box.Top).ThenBy(box => box.Left).ToArray();
        }
        finally
        {
            Array.Clear(gray);
        }
    }

    /// <summary>
    /// The picture with its controls painted out, then every control set apart on further sheets, which can be read
    /// beside each other. No sheet is taller than <paramref name="tallest"/>. The caller disposes the sheets.
    /// </summary>
    internal static IReadOnlyList<Sheet> Lay(Bitmap picture, IReadOnlyList<Rectangle> controls, int tallest)
    {
        var pages = new List<(List<Tile> Tiles, int Height)> { ([], picture.Height), ([], 0) };
        var (across, down, row) = (Gap, Gap, 0);
        foreach (var control in controls)
        {
            if (across + control.Width + Gap > picture.Width) (across, down, row) = (Gap, down + row + 2 * Gap, 0);
            if (down + control.Height + Gap > tallest && pages[^1].Tiles.Count > 0)
            {
                pages.Add(([], 0));
                (across, down, row) = (Gap, Gap, 0);
            }
            pages[^1].Tiles.Add(new Tile(new Rectangle(across, down, control.Width, control.Height), control));
            pages[^1] = (pages[^1].Tiles, Math.Max(pages[^1].Height, down + control.Height + Gap));
            across += control.Width + 2 * Gap;
            row = Math.Max(row, control.Height);
        }
        var sheets = new List<Sheet>(pages.Count);
        try
        {
            foreach (var (tiles, height) in pages)
            {
                var image = new Bitmap(picture.Width, height, PixelFormat.Format32bppArgb);
                sheets.Add(new Sheet(image, tiles));
                using var graphics = Graphics.FromImage(image);
                // Copied as they are, with no blending at the edges.
                graphics.InterpolationMode = InterpolationMode.NearestNeighbor;
                graphics.PixelOffsetMode = PixelOffsetMode.Half;
                graphics.Clear(Color.White);
                if (sheets.Count == 1)
                {
                    var whole = new Rectangle(Point.Empty, picture.Size);
                    graphics.DrawImage(picture, whole, whole, GraphicsUnit.Pixel);
                    foreach (var control in controls)
                    {
                        using var blank = new SolidBrush(Background(picture, control));
                        graphics.FillRectangle(blank, control);
                    }
                }
                foreach (var tile in tiles)
                {
                    using var around = new SolidBrush(Background(picture, tile.From));
                    graphics.FillRectangle(around, Rectangle.Inflate(tile.At, Gap / 2, Gap / 2));
                    graphics.DrawImage(picture, tile.At, tile.From, GraphicsUnit.Pixel);
                }
            }
            return sheets;
        }
        catch
        {
            foreach (var sheet in sheets) sheet.Dispose();
            throw;
        }
    }

    // The colour most of the control's corners have.
    private static Color Background(Bitmap picture, Rectangle control)
    {
        Color[] corners =
        [
            picture.GetPixel(control.Left, control.Top), picture.GetPixel(control.Right - 1, control.Top),
            picture.GetPixel(control.Left, control.Bottom - 1), picture.GetPixel(control.Right - 1, control.Bottom - 1),
        ];
        return corners.GroupBy(colour => colour.ToArgb()).MaxBy(group => group.Count())!.First();
    }

    // A line stands out from both its sides within a few pixels and keeps its brightness along its run. A block's
    // edge stands out on one side only.
    private static void MarkLines(byte[] gray, bool[] wall, int width, int height, bool vertical, int least)
    {
        var (lines, length) = vertical ? (width, height) : (height, width);
        var (along, across) = vertical ? (width, 1) : (1, width);
        for (var line = 1; line < lines - 1; line++)
        {
            bool Stands(int at, int step)
            {
                for (var away = 1; away <= Thickest; away++)
                {
                    var other = line + away * step;
                    if (other < 0 || other >= lines) return false;
                    if (Math.Abs(gray[at + away * step * across] - gray[at]) > Contrast) return true;
                }
                return false;
            }
            // Where another line meets it, a line stands out from one side only, for a few pixels.
            var (start, end, shade) = (0, 0, -1);
            for (var i = 0; i <= length; i++)
            {
                var at = i * along + line * across;
                var on = i < length && Stands(at, -1) && Stands(at, 1);
                if (i < length && shade >= 0 && Math.Abs(gray[at] - shade) <= Contrast && (on || i - end < Junction))
                {
                    if (on) end = i + 1;
                    continue;
                }
                if (shade >= 0 && end - start >= least)
                    for (var j = start; j < end; j++) wall[j * along + line * across] = true;
                (start, end, shade) = on ? (i, i + 1, gray[at]) : (i + 1, i + 1, -1);
            }
        }
    }

    // Lines run along nine tenths of every side.
    private static bool Closed(bool[] wall, int width, int height, Rectangle box)
    {
        bool Side(int length, int x, int y, int dx, int dy)
        {
            var walled = 0;
            for (var i = 0; i < length; i++, x += dx, y += dy)
                if (x >= 0 && x < width && y >= 0 && y < height && wall[y * width + x]) walled++;
            return walled * 10 >= length * 9;
        }
        return Side(box.Width, box.Left, box.Top - 1, 1, 0) && Side(box.Width, box.Left, box.Bottom, 1, 0) &&
            Side(box.Height, box.Left - 1, box.Top, 0, 1) && Side(box.Height, box.Right, box.Top, 0, 1);
    }

    private static byte[] Gray(Bitmap picture)
    {
        var data = picture.LockBits(new Rectangle(Point.Empty, picture.Size), ImageLockMode.ReadOnly,
            PixelFormat.Format32bppArgb);
        var pixels = new byte[data.Stride * data.Height];
        try
        {
            Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
        }
        finally
        {
            picture.UnlockBits(data);
        }
        var gray = new byte[picture.Width * picture.Height];
        for (var i = 0; i < gray.Length; i++)
            gray[i] = (byte)((pixels[4 * i] * 29 + pixels[4 * i + 1] * 150 + pixels[4 * i + 2] * 77) >> 8);
        Array.Clear(pixels);
        return gray;
    }
}
