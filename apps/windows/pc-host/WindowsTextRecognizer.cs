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

    // Words come back in a picture of the given size, which is the space click_point takes.
    public static IReadOnlyList<WindowTextWord> Read(Bitmap picture, int width, int height,
        CancellationToken cancellationToken) =>
        ReadOptional(picture, width, height, cancellationToken) ?? throw new WindowCaptureRefusedException("failed");

    public static IReadOnlyList<WindowTextWord>? ReadOptional(Bitmap picture, int width, int height,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var engine = OcrEngine.TryCreateFromUserProfileLanguages();
        if (engine is null) return null;
        var longest = Math.Max(picture.Width, picture.Height);
        var resize = Math.Min(Math.Clamp((double)PreferredSide / longest, 1, 2),
            (double)OcrEngine.MaxImageDimension / longest);
        using var resized = resize != 1 ? Resize(picture, resize) : null;
        var source = resized ?? picture;
        using var bitmap = ToSoftwareBitmap(source);
        var result = Task.Run(async () => await engine.RecognizeAsync(bitmap), cancellationToken)
            .GetAwaiter().GetResult();

        var scaleX = (double)width / source.Width;
        var scaleY = (double)height / source.Height;
        var words = new List<WindowTextWord>();
        var line = 0;
        foreach (var read in result.Lines)
        {
            if (UiAutomationPolicy.NamesSecret(read.Text)) continue;
            foreach (var word in read.Words)
            {
                if (!UiAutomationPolicy.IsSafeText(word.Text)) continue;
                var box = word.BoundingRect;
                var left = Math.Clamp((int)(box.X * scaleX), 0, width - 1);
                var top = Math.Clamp((int)(box.Y * scaleY), 0, height - 1);
                words.Add(new WindowTextWord(word.Text, line, left, top,
                    Math.Clamp((int)Math.Ceiling(box.Width * scaleX), 1, width - left),
                    Math.Clamp((int)Math.Ceiling(box.Height * scaleY), 1, height - top)));
            }
            line++;
        }
        return words;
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
