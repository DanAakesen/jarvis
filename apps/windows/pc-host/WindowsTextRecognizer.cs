using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using Jarvis.PcHost.Core;
using Windows.Graphics.Imaging;
using Windows.Media.Ocr;

namespace Jarvis.PcHost;

// Windows' own text recognition: the picture is read on this PC and goes nowhere.
internal static class WindowsTextRecognizer
{
    // Text at 100 % is misread at its own size (not read at all in testing), so it is enlarged up to twice.
    private const int PreferredSide = 4000;
    // A small window's controls share a sheet rather than each getting one.
    private const int ShortestSheet = 600;

    // Words come back in a picture of the given size, which is the space click_point takes.
    public static IReadOnlyList<WindowTextWord> Read(Bitmap picture, int width, int height,
        CancellationToken cancellationToken) =>
        ReadOptional(picture, width, height, cancellationToken) ?? throw new WindowCaptureRefusedException("failed");

    public static IReadOnlyList<WindowTextWord>? ReadOptional(Bitmap picture, int width, int height,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (OcrEngine.TryCreateFromUserProfileLanguages() is null) return null;
        var controls = ControlSheets.Find(picture);
        if (controls.Count == 0) return Placed(picture, Recognize(picture, cancellationToken), width, height);
        // Sheets as tall as the picture keep its scale and are read side by side.
        var sheets = ControlSheets.Lay(picture, controls, Math.Max(picture.Height, ShortestSheet));
        try
        {
            var reads = sheets.Select(sheet => Task.Run(() => Recognize(sheet.Image, cancellationToken),
                cancellationToken)).ToArray();
            Task.WhenAll(reads).GetAwaiter().GetResult();
            return Placed(picture, sheets, [.. reads.Select(read => read.Result)], width, height);
        }
        finally
        {
            foreach (var sheet in sheets) sheet.Dispose();
        }
    }

    private static double Factor(int longest) => Math.Clamp((double)PreferredSide / longest, 1, 2);

    // A word where it lies on the picture that was read.
    private readonly record struct Spot(string Text, double X, double Y, double Width, double Height);

    private static List<(string Text, List<Spot> Words)> Recognize(Bitmap picture, CancellationToken cancellationToken)
    {
        var engine = OcrEngine.TryCreateFromUserProfileLanguages() ?? throw new WindowCaptureRefusedException("failed");
        var longest = Math.Max(picture.Width, picture.Height);
        var resize = Math.Min(Factor(longest), (double)OcrEngine.MaxImageDimension / longest);
        using var resized = resize != 1 ? Resize(picture, resize) : null;
        var source = resized ?? picture;
        using var bitmap = ToSoftwareBitmap(source);
        var result = Task.Run(async () => await engine.RecognizeAsync(bitmap), cancellationToken)
            .GetAwaiter().GetResult();

        // Boxes are given as if the text lay level: they are turned back by the angle it was found at.
        var angle = (result.TextAngle ?? 0) * Math.PI / 180;
        var (cos, sin) = (Math.Cos(angle), Math.Sin(angle));
        var (middleX, middleY) = (source.Width / 2.0, source.Height / 2.0);
        var (toX, toY) = ((double)picture.Width / source.Width, (double)picture.Height / source.Height);
        return result.Lines.Select(line => (line.Text, line.Words.Select(word =>
        {
            var box = word.BoundingRect;
            var (dx, dy) = (box.X + box.Width / 2 - middleX, box.Y + box.Height / 2 - middleY);
            var (x, y) = (middleX + dx * cos - dy * sin, middleY + dx * sin + dy * cos);
            return new Spot(word.Text, (x - box.Width / 2) * toX, (y - box.Height / 2) * toY,
                box.Width * toX, box.Height * toY);
        }).ToList())).ToList();
    }

    private static List<WindowTextWord> Placed(Bitmap picture, List<(string Text, List<Spot> Words)> read,
        int width, int height)
    {
        var words = new List<WindowTextWord>();
        var line = 0;
        foreach (var (text, spots) in read)
        {
            if (UiAutomationPolicy.NamesSecret(text)) continue;
            foreach (var spot in spots) Add(words, spot, line, picture, width, height);
            line++;
        }
        return words;
    }

    // Words read on sheets go back to where their control lies. A control's words on one row are one line, however
    // they were read, so a part of a longer label never stands on its own.
    private static List<WindowTextWord> Placed(Bitmap picture, IReadOnlyList<ControlSheets.Sheet> sheets,
        IReadOnlyList<List<(string Text, List<Spot> Words)>> reads, int width, int height)
    {
        var lines = new List<List<Spot>>();
        for (var page = 0; page < sheets.Count; page++)
        {
            var controls = new Dictionary<int, List<Spot>>();
            foreach (var (_, spots) in reads[page])
            {
                var outside = new List<Spot>();
                foreach (var spot in spots)
                {
                    var centre = new Point((int)(spot.X + spot.Width / 2), (int)(spot.Y + spot.Height / 2));
                    var index = -1;
                    for (var i = 0; i < sheets[page].Tiles.Count && index < 0; i++)
                        if (sheets[page].Tiles[i].At.Contains(centre)) index = i;
                    if (index >= 0)
                    {
                        var tile = sheets[page].Tiles[index];
                        if (!controls.TryGetValue(index, out var words)) controls[index] = words = [];
                        words.Add(spot with { X = spot.X - tile.At.X + tile.From.X, Y = spot.Y - tile.At.Y + tile.From.Y });
                    }
                    // Only the first sheet holds the picture itself; elsewhere a word outside a tile has no place.
                    else if (page == 0) outside.Add(spot);
                }
                if (outside.Count > 0) lines.Add(outside);
            }
            lines.AddRange(controls.Values.SelectMany(Rows));
        }

        // Read apart, a secret's name and its value can be on different lines. Every word level with a row that names
        // one is left out, as one line across that row would have been.
        var secret = Rows(lines.SelectMany(line => line)).Where(NamesSecret).SelectMany(row => row).ToHashSet();
        var found = new List<WindowTextWord>();
        var number = 0;
        foreach (var line in lines.OrderBy(line => line.Min(spot => spot.Y)).ThenBy(line => line.Min(spot => spot.X)))
        {
            if (NamesSecret(line)) continue;
            foreach (var spot in line.OrderBy(spot => spot.X))
                if (!secret.Contains(spot)) Add(found, spot, number, picture, width, height);
            number++;
        }
        return found;
    }

    private static bool NamesSecret(IEnumerable<Spot> row) =>
        UiAutomationPolicy.NamesSecret(string.Join(' ', row.OrderBy(spot => spot.X).Select(spot => spot.Text)));

    // Words whose middle is level with the highest word of a row.
    private static List<List<Spot>> Rows(IEnumerable<Spot> spots)
    {
        var rows = new List<List<Spot>>();
        foreach (var spot in spots.OrderBy(spot => spot.Y))
        {
            var centre = spot.Y + spot.Height / 2;
            var row = rows.LastOrDefault(row => centre >= row[0].Y && centre < row[0].Y + row[0].Height);
            if (row is null) rows.Add([spot]);
            else row.Add(spot);
        }
        return rows;
    }

    private static void Add(List<WindowTextWord> words, Spot spot, int line, Bitmap picture, int width, int height)
    {
        if (!UiAutomationPolicy.IsSafeText(spot.Text)) return;
        var scaleX = (double)width / picture.Width;
        var scaleY = (double)height / picture.Height;
        var left = Math.Clamp((int)(spot.X * scaleX), 0, width - 1);
        var top = Math.Clamp((int)(spot.Y * scaleY), 0, height - 1);
        words.Add(new WindowTextWord(spot.Text, line, left, top,
            Math.Clamp((int)Math.Ceiling(spot.Width * scaleX), 1, width - left),
            Math.Clamp((int)Math.Ceiling(spot.Height * scaleY), 1, height - top)));
    }

    private static Bitmap Resize(Bitmap picture, double factor)
    {
        var resized = new Bitmap(Math.Max(1, (int)(picture.Width * factor)), Math.Max(1, (int)(picture.Height * factor)),
            PixelFormat.Format32bppArgb);
        using var graphics = Graphics.FromImage(resized);
        graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
        graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
        graphics.DrawImage(picture, new Rectangle(Point.Empty, resized.Size),
            new Rectangle(Point.Empty, picture.Size), GraphicsUnit.Pixel);
        return resized;
    }

    // A grayscale copy: ClearType's colour fringes get letters misread.
    private static SoftwareBitmap ToSoftwareBitmap(Bitmap picture)
    {
        var data = picture.LockBits(new Rectangle(Point.Empty, picture.Size), ImageLockMode.ReadOnly,
            PixelFormat.Format32bppArgb);
        byte[] pixels;
        try
        {
            pixels = new byte[data.Stride * data.Height];
            Marshal.Copy(data.Scan0, pixels, 0, pixels.Length);
        }
        finally
        {
            picture.UnlockBits(data);
        }
        var gray = new byte[picture.Width * picture.Height];
        for (var i = 0; i < gray.Length; i++)
            gray[i] = (byte)((pixels[4 * i] * 29 + pixels[4 * i + 1] * 150 + pixels[4 * i + 2] * 77) >> 8);
        var bitmap = SoftwareBitmap.CreateCopyFromBuffer(gray.AsBuffer(), BitmapPixelFormat.Gray8,
            picture.Width, picture.Height, BitmapAlphaMode.Ignore);
        Array.Clear(pixels);
        Array.Clear(gray);
        return bitmap;
    }
}
