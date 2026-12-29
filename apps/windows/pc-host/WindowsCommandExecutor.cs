using System.Collections;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Windows.Forms;
using Jarvis.PcHost.Core;
using Microsoft.Win32;

namespace Jarvis.PcHost;

public sealed class WindowsCommandExecutor : IWindowCaptureProvider, IWindowSystem, IPointDesktop
{
    private const string RepoRoot = @"C:\Repo";
    private static readonly JsonSerializerOptions BridgeJson = new(JsonSerializerDefaults.Web);
    private const int MaxCapturePngBytes = 750_000;
    private const string BrowserFallbackNote =
        "Opened in Chrome directly because the Jarvis Chrome extension isn't connected.";
    private static readonly TimeSpan AppTimeout = TimeSpan.FromSeconds(8);
    // How long a launch is watched for a new window before an already open one is used.
    private static readonly TimeSpan AppSettle = TimeSpan.FromMilliseconds(600);
    // A running VS Code answers sooner than a cold start, and needs a moment to raise the right window itself.
    private static readonly TimeSpan EditorTimeout = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan EditorSettle = TimeSpan.FromMilliseconds(1500);
    private static readonly HashSet<string> Browsers =
        new(["chrome", "msedge", "firefox", "brave", "opera", "vivaldi"], StringComparer.OrdinalIgnoreCase);
    // A reading of a window, whether its controls or a picture of it, is left behind here when a command is stopped.
    private readonly StoppableReads _reads = new();
    private readonly UiAutomationExecutor _uiAutomation;
    private readonly WindowCaptureExecutor _windowCapture;
    private readonly KeyboardExecutor _keyboard;
    private readonly Control? _clipboardDispatcher;
    private readonly IWindowSystem _windows;
    private readonly WindowSwitcher _switcher;
    private readonly Func<IReadOnlyList<InstalledApp>> _installedApps;
    private readonly InstalledAppCache _openableApps;
    private readonly ProcessCache _processes =
        new(ReadStarted, id => (ReadName(id), ReadAppId(id), ReadImagePath(id)));
    private readonly Action<ProcessStartInfo> _startApp;
    private readonly Action<string>? _launchLog;
    private readonly Func<IntPtr, CancellationToken, Task<BlankTab>> _openBlankTab;
    // By window id: the documents opened empty for Dan, each of which takes one write.
    private readonly ConcurrentDictionary<string, NewDocument> _newDocuments = new(StringComparer.OrdinalIgnoreCase);
    // Apps started and not yet answered.
    private readonly ConcurrentDictionary<string, bool> _opening = new(StringComparer.OrdinalIgnoreCase);
    private readonly ForegroundTrail _trail = new();
    private readonly UserInputCounter? _userInput;
    // The window each kind of observation named, so input based on it is held to the same target.
    private string? _observedWindow, _capturedWindow;

    public WindowsCommandExecutor(KeyboardExecutor? keyboard = null, Control? clipboardDispatcher = null,
        UserInputCounter? userInput = null)
        : this(keyboard, clipboardDispatcher, null, launchLog: AppendLaunchLog, userInput: userInput)
    {
    }

    internal WindowsCommandExecutor(KeyboardExecutor? keyboard, Control? clipboardDispatcher, IWindowSystem? windows,
        Func<IReadOnlyList<InstalledApp>>? installedApps = null, IUiAutomationProvider? uiAutomation = null,
        IWindowCaptureProvider? capture = null, Action<ProcessStartInfo>? startApp = null,
        Action<string>? launchLog = null,
        Func<IntPtr, CancellationToken, Task<BlankTab>>? openBlankTab = null,
        UserInputCounter? userInput = null)
    {
        _userInput = userInput;
        _openBlankTab = openBlankTab ?? ((window, cancellationToken) =>
            WindowsUiAutomationProvider.OpenBlankTabAsync(window, _reads, cancellationToken));
        _launchLog = launchLog;
        _startApp = startApp ?? StartApp;
        _installedApps = installedApps ?? FindInstalledApps;
        _openableApps = new InstalledAppCache(InstalledAppsFingerprint, _installedApps);
        _uiAutomation = new UiAutomationExecutor(
            uiAutomation ?? new WindowsUiAutomationProvider { Reads = _reads }, null, _reads);
        _windowCapture = new WindowCaptureExecutor(capture ?? this) { Reads = _reads };
        _keyboard = keyboard ?? new KeyboardExecutor(new WindowsKeyboardProvider { Reads = _reads });
        _clipboardDispatcher = clipboardDispatcher;
        _windows = windows ?? this;
        _switcher = new WindowSwitcher(_windows);
    }

    internal WindowSwitcher Switcher => _switcher;

    // Shared with the browser commands, so their typing checks can be left behind the same way.
    internal KeyboardExecutor Keyboard => _keyboard;

    /// <summary>Reads the installed apps ahead of the first open, which would otherwise wait for them.</summary>
    public void WarmInstalledApps() => _ = _openableApps.Load();

    public async Task<object> ExecuteAsync(
        BridgeCommand command, CancellationToken cancellationToken, CommandTurn? turn = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (!CommandPolicy.IsValid(command.Command, command.Arguments))
            throw new CommandRefusedException("not_allowed");
        var since = command.InputSince;
        RequireNoUserInput(since);
        _processes.Clear();

        return command.Command switch
        {
            "open_url" => OpenUrlInDefaultBrowser(command.Arguments.GetProperty("url").GetString()!),
            "open_app" => await OpenAppAsync(command.Arguments.GetProperty("app").GetString()!,
                command.Arguments.TryGetProperty("newDocument", out var blank) && blank.GetBoolean(),
                command.WindowIdentity, turn ?? CommandTurn.Alone, since, cancellationToken).ConfigureAwait(false),
            "close_app" => CloseApp(command.Arguments.GetProperty("app").GetString()!, since, cancellationToken),
            "media" => ControlMedia(command.Arguments.GetProperty("action").GetString()!, cancellationToken),
            "open_folder" => await OpenRepoPathAsync(command.Arguments.GetProperty("relativePath").GetString()!,
                expectFile: false, command.WindowIdentity, since, cancellationToken).ConfigureAwait(false),
            "open_file" => await OpenRepoPathAsync(command.Arguments.GetProperty("relativePath").GetString()!,
                expectFile: true, command.WindowIdentity, since, cancellationToken).ConfigureAwait(false),
            "active_window" => ReadActiveWindow(command.WindowIdentity),
            "previous_window" => ReadPreviousWindow(command.Arguments),
            "focus_window" => await FocusWindowAsync(command.Arguments, command.WindowIdentity, since,
                cancellationToken).ConfigureAwait(false),
            // Without a named window there is nothing to check against, so it is read as usual.
            "uia_snapshot" => ObserveNamed(command.Arguments, () =>
                command.WindowOnly && command.Arguments.TryGetProperty("windowId", out _)
                    ? _uiAutomation.CheckWindow(cancellationToken, command.ControlIdentity)
                    : _uiAutomation.Observe(cancellationToken, command.ControlIdentity)),
            "uia_act" => ActOnUiAutomation(command.Arguments, since, cancellationToken),
            "window_capture" => ObserveNamed(command.Arguments, () => _windowCapture.Capture(cancellationToken,
                command.Arguments.TryGetProperty("withText", out _)),
                capture: true),
            "window_text" => ObserveNamed(command.Arguments, () => _windowCapture.ReadText(cancellationToken),
                capture: true),
            "click_point" => ActOnPoint(command.Command, command.Arguments, since, cancellationToken),
            "scroll_point" => ActOnPoint(command.Command, command.Arguments, since, cancellationToken),
            "clipboard_read" => ReadClipboard(cancellationToken),
            "clipboard_write" => WriteClipboard(command.Arguments.GetProperty("text").GetString()!, cancellationToken),
            _ => throw new CommandRefusedException("not_allowed"),
        };
    }

    // The number a reply carries for a backend that asks. It is read before the command runs, so that what Dan
    // does during it shows as a change.
    internal long? UserInputAt(BridgeCommand command) => command.ReportUserInput ? _userInput?.Generation : null;

    // Once Dan has used the PC since the request began, nothing more is sent for it. A PC app that cannot watch
    // for that sends nothing for a request that relies on it.
    internal void RequireNoUserInput(long? since)
    {
        if (UsedSince(since)) throw new CommandRefusedException("user_input");
    }

    private bool UsedSince(long? since) => since is { } seen && _userInput?.Generation != seen;

    // Nor is a window raised over what Dan is doing by then.
    private CommandTurn StoppedByUser(CommandTurn? turn, long? since)
    {
        var order = turn ?? CommandTurn.Alone;
        return order with { Paused = () => order.Paused() || UsedSince(since) };
    }

    /// <summary>Opens a web address and replies once Chrome is in front, or after a short wait when it is not.</summary>
    public async Task<object> OpenInBrowserAsync(
        Func<Task<object>> open, CancellationToken cancellationToken, bool tabIdentity = false,
        CommandTurn? turn = null, long? inputSince = null)
    {
        _processes.Clear();
        InvalidateSnapshots();
        object? result = null;
        SwitchResult switched = default;
        try
        {
            // A web app or another channel is not the Chrome that got the address.
            switched = await _switcher.OpenAsync(
                window => window.ProcessName == "chrome" && !IsAnotherBrowserApp("chrome", window.AppId),
                windows => windows.FirstOrDefault(),
                async () =>
                {
                    RequireNoUserInput(inputSince);
                    result = await open().ConfigureAwait(false);
                },
                TimeSpan.FromSeconds(3), TimeSpan.FromMilliseconds(300), cancellationToken,
                StoppedByUser(turn, inputSince)).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (result is not null)
        {
            // The address is already open; only the wait for Chrome was cut short.
        }
        return result switch
        {
            // The tab id proves the target wherever Dan has gone since; the window is where input to it is tried.
            // An extension Chrome has not reloaded yet names no tab.
            OpenedTab tab when tabIdentity => PageReceipt(tab.TabId ?? UnknownTab, switched.WindowId),
            OpenedTab => new { opened = true },
            OpenedWithoutExtension direct when tabIdentity => PageReceipt(UnknownTab, switched.WindowId, direct.Note),
            _ => result!,
        };
    }

    // Chrome may not have shown a window yet. The tab, known or not, is reported without one.
    private static JsonObject PageReceipt(string tab, string? windowId, string? note = null)
    {
        var receipt = new JsonObject { ["opened"] = true, ["tab"] = tab };
        if (note is not null) receipt["note"] = note;
        if (windowId is not null) receipt["windowId"] = windowId;
        return receipt;
    }

    // A tab lookup is a few local messages; a slow or missing extension must not hold up the receipt.
    private static readonly TimeSpan TabLookupTimeout = TimeSpan.FromMilliseconds(1_500);
    private const string UnknownTab = "unknown", NoTab = "none";

    /// <summary>
    /// Adds what an app open or window switch landed on: the proven Chrome tab, "unknown" for a Chrome window
    /// whose tab cannot be proven, or "none" for any other app. A Chrome window that did not come to the front is
    /// "unknown", and another app that did not gets nothing.
    /// </summary>
    internal async Task<object> NameShownTabAsync(
        object result, Func<CancellationToken, Task<string?>> shownTab, CancellationToken cancellationToken)
    {
        var receipt = JsonSerializer.SerializeToNode(result, BridgeJson)!.AsObject();
        if (receipt["windowId"]?.GetValue<string>() is not { } windowId ||
            _switcher.FindById(windowId) is not { } identity || _windows.Describe(identity.Handle) is not { } window)
        {
            return result;
        }
        // Left in the background, what Chrome shows once it comes forward may no longer be what was asked for.
        var background = receipt.ContainsKey("foreground");
        if (background && window.ProcessName != "chrome") return result;
        string tab = NoTab;
        if (window.ProcessName == "chrome")
        {
            tab = UnknownTab;
            using var until = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            until.CancelAfter(TabLookupTimeout);
            try
            {
                // The window in front before and after the lookup, so another one's tab is never named.
                if (!background && _switcher.IsInFront(windowId) &&
                    await shownTab(until.Token).ConfigureAwait(false) is { } tabId &&
                    _switcher.IsInFront(windowId))
                {
                    tab = tabId;
                }
            }
            catch (Exception exception) when (exception is OperationCanceledException or BrowserActionRefusedException
                or IOException or InvalidOperationException)
            {
                // The switch happened; only its tab stays unproven.
            }
        }
        receipt["tab"] = tab;
        return receipt;
    }

    // A follow-up that names its window must not read another one.
    internal object ObserveNamed(JsonElement arguments, Func<object> observe, bool capture = false)
    {
        var windowId = arguments.TryGetProperty("windowId", out var id) ? id.GetString()! : null;
        if (windowId is not null && !_switcher.IsInFront(windowId)) throw new CommandRefusedException("not_found");
        var result = observe();
        // The reading takes the front window itself, so another one can have been in front for just that moment.
        var read = capture ? _windowCapture.SnapshotIdentity : _uiAutomation.SnapshotIdentity;
        if (windowId is not null &&
            (!_switcher.IsInFront(windowId) || read is { } bound && !_switcher.IsPartOf(windowId, bound)))
        {
            InvalidateSnapshots();
            throw new CommandRefusedException("not_found");
        }
        if (capture) _capturedWindow = windowId;
        else _observedWindow = windowId;
        return result;
    }

    // The same window can show something else by now, such as another file in an editor.
    private void RequireStillNamed(string? windowId)
    {
        if (windowId is null || _switcher.FindById(windowId) is not null) return;
        InvalidateSnapshots();
        throw new CommandRefusedException("stale");
    }

    private void InvalidateSnapshots()
    {
        _uiAutomation.InvalidateSnapshot();
        _windowCapture.InvalidateSnapshot();
    }

    private object ReadClipboard(CancellationToken cancellationToken)
    {
        var text = InvokeClipboard(() =>
            Clipboard.ContainsText(TextDataFormat.UnicodeText)
                ? Clipboard.GetText(TextDataFormat.UnicodeText)
                : string.Empty,
            cancellationToken);
        if (!CommandPolicy.IsValidClipboardText(text)) throw new CommandRefusedException("too_large");
        return new { text };
    }

    private object WriteClipboard(string text, CancellationToken cancellationToken)
    {
        InvokeClipboard(() =>
        {
            if (text.Length == 0) Clipboard.Clear();
            else Clipboard.SetText(text, TextDataFormat.UnicodeText);
            return true;
        }, cancellationToken);
        return new { written = true };
    }

    private T InvokeClipboard<T>(Func<T> action, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var dispatcher = _clipboardDispatcher;
        if (dispatcher is null || dispatcher.IsDisposed || !dispatcher.IsHandleCreated)
            throw new InvalidOperationException("Clipboard dispatcher is unavailable.");
        T InvokeAction()
        {
            cancellationToken.ThrowIfCancellationRequested();
            return action();
        }
        return dispatcher.InvokeRequired ? (T)dispatcher.Invoke((Func<T>)InvokeAction)! : InvokeAction();
    }

    IntPtr IWindowCaptureProvider.FrontWindow => GetForegroundWindow();

    public WindowCaptureFrame? Capture(CancellationToken cancellationToken, bool withText = false) =>
        TakePicture(cancellationToken, withText, heldTabs: null);

    public WindowCaptureFrame? Recapture(Func<bool>? heldTabs, int width, int height,
        CancellationToken cancellationToken) =>
        TakePicture(cancellationToken, withText: false, heldTabs, (width, height));

    private WindowCaptureFrame TakePicture(CancellationToken cancellationToken, bool withText, Func<bool>? heldTabs,
        (int Width, int Height)? size = null)
    {
        var (handle, rect, lastInput, source, sameTabs) = PictureFrontWindow(cancellationToken, heldTabs);
        using var picture = source;
        // A picture only compared with is never sent: its pixels are handed over at the size asked for, unencoded.
        if (size is { } asked)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var scaled = Scaled(picture, asked.Width, asked.Height);
            try
            {
                cancellationToken.ThrowIfCancellationRequested();
                return FrontFrame(handle, rect, asked.Width, asked.Height, [], lastInput, sameTabs)
                    with { Picture = scaled };
            }
            catch
            {
                scaled.Dispose();
                throw;
            }
        }
        var (targetWidth, targetHeight) = FrameSize(picture.Width, picture.Height);

        byte[] png;
        for (;;)
        {
            cancellationToken.ThrowIfCancellationRequested();
            png = ScaledPng(picture, targetWidth, targetHeight);
            if (png.Length <= MaxCapturePngBytes) break;
            Array.Clear(png);
            targetWidth = (int)(targetWidth * 0.8);
            targetHeight = (int)(targetHeight * 0.8);
            if (targetWidth < 320 || targetHeight < 180)
                throw new WindowCaptureRefusedException("failed");
        }

        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var frame = FrontFrame(handle, rect, targetWidth, targetHeight, png, lastInput, sameTabs);
            if (!withText) return frame;
            // Read the same source bitmap, using the final dimensions after any PNG size reduction.
            var words = WindowsTextRecognizer.ReadOptional(picture, targetWidth, targetHeight, cancellationToken);
            return frame with { Words = words is null ? null : TitleBar.Without(words,
                TitleBarHeight(handle), rect.Bottom - rect.Top, targetHeight) };
        }
        catch
        {
            Array.Clear(png);
            throw;
        }
    }

    public (WindowCaptureFrame Frame, IReadOnlyList<WindowTextWord> Words)? ReadText(
        CancellationToken cancellationToken)
    {
        var (handle, rect, lastInput, source, sameTabs) = PictureFrontWindow(cancellationToken);
        using var picture = source;
        var (width, height) = FrameSize(picture.Width, picture.Height);
        var words = TitleBar.Without(WindowsTextRecognizer.Read(picture, width, height, cancellationToken),
            TitleBarHeight(handle), rect.Bottom - rect.Top, height);
        var png = ScaledPng(picture, width, height);
        try
        {
            return (FrontFrame(handle, rect, width, height, png, lastInput, sameTabs), words);
        }
        catch
        {
            Array.Clear(png);
            throw;
        }
    }

    internal static Bitmap Scaled(Bitmap picture, int width, int height)
    {
        var target = new Bitmap(width, height, PixelFormat.Format32bppArgb);
        try
        {
            using var graphics = Graphics.FromImage(target);
            graphics.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
            graphics.DrawImage(picture, 0, 0, width, height);
        }
        catch
        {
            target.Dispose();
            throw;
        }
        return target;
    }

    internal static byte[] ScaledPng(Bitmap picture, int width, int height)
    {
        using var target = Scaled(picture, width, height);
        using var stream = new MemoryStream();
        target.Save(stream, ImageFormat.Png);
        return stream.ToArray();
    }

    // The window's title bar in screen pixels from its top edge, or 0 when it has none. A menu below it is not part.
    private static int TitleBarHeight(IntPtr handle)
    {
        const int styleIndex = -16, caption = 0x00C00000;
        if ((GetWindowLong(handle, styleIndex) & caption) != caption) return 0;
        var dpi = GetDpiForWindow(handle);
        // SM_CYCAPTION, SM_CYSIZEFRAME and SM_CXPADDEDBORDER.
        return GetSystemMetricsForDpi(4, dpi) + GetSystemMetricsForDpi(33, dpi) + GetSystemMetricsForDpi(92, dpi);
    }

    // The front window at full size as it draws itself, refused while a secret field has the focus. The caller
    // disposes the picture.
    private (IntPtr Handle, NativeRect Rect, uint LastInput, Bitmap Picture, Func<bool>? SameTabs) PictureFrontWindow(
        CancellationToken cancellationToken, Func<bool>? heldTabs = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (WindowsUiAutomationProvider.IsSensitiveControlFocused())
            throw new WindowCaptureRefusedException("blocked");
        // The app can take until long after a stop to answer; another window is in front by then.
        cancellationToken.ThrowIfCancellationRequested();

        var handle = GetForegroundWindow();
        if (handle == IntPtr.Zero || IsIconic(handle) || !GetWindowRect(handle, out var rect))
            throw new WindowCaptureRefusedException("not_found");
        var width = rect.Right - rect.Left;
        var height = rect.Bottom - rect.Top;
        if (width is <= 0 or > 16_384 || height is <= 0 or > 16_384 ||
            (long)width * height > 50_000_000)
            throw new WindowCaptureRefusedException("failed");

        // Read before the picture, so input during it also counts.
        var lastInput = ((IPointDesktop)this).LastInput;
        Bitmap? picture = null;
        try
        {
            var sameTabs = WindowCaptureExecutor.PictureWithTabs(
                () => heldTabs ?? WindowsUiAutomationProvider.HoldShownTab(handle, cancellationToken),
                () => picture = WindowPicture.Take(handle, new Rectangle(rect.Left, rect.Top, width, height),
                        ShownWindows(), this, OwnDrawing) ??
                    throw new WindowCaptureRefusedException("failed"));
            return (handle, rect, lastInput, picture!, sameTabs);
        }
        catch
        {
            picture?.Dispose();
            throw;
        }
    }

    // The windows on screen, from the top of the stack down.
    private static List<IntPtr> ShownWindows()
    {
        var windows = new List<IntPtr>();
        EnumWindows((handle, _) =>
        {
            if (IsWindowVisible(handle) && !IsIconic(handle) &&
                !(DwmGetWindowAttribute(handle, 14, out var cloaked, sizeof(int)) == 0 && cloaked != 0))
                windows.Add(handle);
            return true;
        }, IntPtr.Zero);
        return windows;
    }

    // The window as it draws itself, whatever covers it; null when it cannot say, or when Windows stretches it for a
    // screen of another scale, as its drawing then does not line up with where it is clicked.
    private static Bitmap? OwnDrawing(IntPtr handle, Size size)
    {
        if (IsHungAppWindow(handle) ||
            GetDpiForMonitor(MonitorFromWindow(handle, 2), 0, out var screenDpi, out _) != 0 ||
            GetDpiForWindow(handle) != screenDpi)
            return null;
        var picture = new Bitmap(size.Width, size.Height, PixelFormat.Format32bppArgb);
        bool drawn;
        using (var graphics = Graphics.FromImage(picture))
        {
            var context = graphics.GetHdc();
            drawn = PrintWindow(handle, context, 0x2); // PW_RENDERFULLCONTENT
            graphics.ReleaseHdc(context);
        }
        if (drawn) return picture;
        picture.Dispose();
        return null;
    }

    // The size click_point's coordinates are given in.
    private static (int Width, int Height) FrameSize(int width, int height)
    {
        var scale = Math.Min((double)Math.Min(width, 1280) / width, (double)Math.Min(height, 720) / height);
        return (Math.Max(1, (int)Math.Round(width * scale)), Math.Max(1, (int)Math.Round(height * scale)));
    }

    private WindowCaptureFrame FrontFrame(IntPtr handle, NativeRect rect, int width, int height, byte[] png,
        uint lastInput, Func<bool>? sameTabs)
    {
        var app = ProcessName(handle) switch
        {
            "code" => "vscode",
            var name => name,
        };
        return new WindowCaptureFrame(
            app, handle.ToInt64().ToString(System.Globalization.CultureInfo.InvariantCulture),
            rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top, width, height, png,
            Identify(handle) ?? default, sameTabs, lastInput);
    }

    public void ActAt(
        WindowCaptureFrame frame,
        int x,
        int y,
        WindowPointAction action,
        CancellationToken cancellationToken,
        Action? stillTargeted = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var inputs = action switch
        {
            WindowPointAction.Click =>
                new[] { MouseInputEvent(0, 0x0002), MouseInputEvent(0, 0x0004) },
            WindowPointAction.ScrollUp => [MouseInputEvent(120, 0x0800)],
            WindowPointAction.ScrollDown => [MouseInputEvent(unchecked((uint)-120), 0x0800)],
            _ => throw new WindowCaptureRefusedException("not_allowed"),
        };
        WindowCaptureExecutor.SendAt(frame, x, y,
            () => _reads.Run(frame.Identity.Handle, WindowsUiAutomationProvider.IsSensitiveControlFocused,
                cancellationToken), this,
            () =>
            {
                var sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<NativeInput>());
                if (action == WindowPointAction.Click && sent == 1)
                    _ = SendInput(1, [MouseInputEvent(0, 0x0004)], Marshal.SizeOf<NativeInput>());
                if (sent != inputs.Length) throw new WindowCaptureRefusedException("failed");
            },
            cancellationToken,
            stillTargeted);
    }

    private object ActOnPoint(
        string command, JsonElement arguments, long? since, CancellationToken cancellationToken)
    {
        var action = command switch
        {
            "click_point" => WindowPointAction.Click,
            "scroll_point" => arguments.GetProperty("direction").GetString() switch
            {
                "up" => WindowPointAction.ScrollUp,
                "down" => WindowPointAction.ScrollDown,
                _ => throw new WindowCaptureRefusedException("not_allowed"),
            },
            _ => throw new WindowCaptureRefusedException("not_allowed"),
        };
        RequireStillNamed(_capturedWindow);
        _windowCapture.ActAt(
            arguments.GetProperty("snapshotId").GetString()!,
            arguments.GetProperty("x").GetInt32(),
            arguments.GetProperty("y").GetInt32(),
            action,
            cancellationToken,
            () =>
            {
                RequireStillNamed(_capturedWindow);
                RequireNoUserInput(since);
            }, arguments.TryGetProperty("expectedLabel", out var expected) ? expected.GetString() : null);
        var actionName = action switch
        {
            WindowPointAction.Click => "click",
            WindowPointAction.ScrollUp => "scroll_up",
            WindowPointAction.ScrollDown => "scroll_down",
            _ => throw new WindowCaptureRefusedException("not_allowed"),
        };
        return new { acted = true, action = actionName };
    }

    // Moving around, selecting all, copying and saving. Any other chord may write.
    private static bool ChangesNoText(JsonElement keys) => keys.EnumerateArray().All(chord =>
        CommandPolicy.TryParseKeyboardChord(chord.GetString()!, out var modifiers, out var key) &&
        modifiers.All(modifier => modifier is "Ctrl" or "Shift") &&
        (key.ToLowerInvariant() is "escape" or "esc" or "home" or "end" or "pageup" or "pagedown" or
                "arrowup" or "arrowdown" or "arrowleft" or "arrowright" ||
            (modifiers.Contains("Ctrl") && key.ToLowerInvariant() is "a" or "c" or "s")));

    // A nonempty selection or a selection created earlier in this same batch can turn typing into replacement.
    private static bool MayErase(JsonElement keys) => keys.GetArrayLength() > 1 || keys.EnumerateArray().Any(chord =>
        !CommandPolicy.TryParseKeyboardChord(chord.GetString()!, out var modifiers, out var key) ||
        key.ToLowerInvariant() is "backspace" or "delete" or "insert" ||
        modifiers.Contains("Ctrl") && key.ToLowerInvariant() is "x" or "z" or "y");

    private sealed class NewDocument(BlankEditor editor)
    {
        public BlankEditor Editor { get; } = editor;
        public bool Written { get; set; }
    }

    // Dan uses Chrome only: never hand a website to the Windows default browser (Edge).
    private object ActOnUiAutomation(JsonElement arguments, long? since, CancellationToken cancellationToken)
    {
        var snapshotId = arguments.GetProperty("snapshotId").GetString()!;
        // The window the input is for, whose readings a stop can leave behind.
        var shownWindow = _uiAutomation.SnapshotIdentity?.Handle ?? IntPtr.Zero;
        // Asked again right before the input: the sensitive-field check takes long enough for a tab switch.
        void StillTargeted()
        {
            RequireStillNamed(_observedWindow);
            _uiAutomation.RequireSameTabs(snapshotId, cancellationToken);
            RequireNoUserInput(since);
        }
        StillTargeted();
        NewDocument? newDocument = null;
        // A dialog of the new document, such as Save As, holds none of its text.
        if (_observedWindow is { } observed && _newDocuments.TryGetValue(observed, out var made) &&
            _uiAutomation.EnsureCurrentWindow(snapshotId, cancellationToken) == _switcher.FindById(observed))
            newDocument = made;
        // At the input itself: a new document takes one write, into its own editor while that is still empty.
        // Anything typed there since, by Dan or a late restore, is never replaced or added to.
        void Write(string? control)
        {
            StillTargeted();
            if (newDocument is null) return;
            var editor = newDocument.Editor;
            var refusal = newDocument.Written ? "written"
                : control is not null && control != editor.ControlId ? "other_control"
                : WhyNotBlank(editor, control is null, shownWindow, StillTargeted, cancellationToken);
            if (refusal is not null)
            {
                LogNewDocument(refusal);
                throw new UiAutomationRefusedException("stale");
            }
            newDocument.Written = true;
        }
        var actionName = arguments.GetProperty("action").GetString()!;
        // An accepted input alone does not prove what a new document now holds, so it is read back.
        object Written(string wanted)
        {
            if (newDocument is null) return new { acted = true, action = actionName };
            if (!Shows(newDocument.Editor, wanted, shownWindow, cancellationToken))
            {
                LogNewDocument("readback_mismatch");
                return new { acted = true, action = actionName, written = false };
            }
            // A value set whole can leave the cursor before it. A stop since then moves nothing more.
            if (!cancellationToken.IsCancellationRequested) newDocument.Editor.CaretToEnd();
            return new { acted = true, action = actionName };
        }
        if (actionName is "keys" or "type_focused")
        {
            var typed = actionName == "type_focused" ? arguments.GetProperty("text").GetString() : null;
            // Keystrokes into a new Notepad tab can arrive garbled, so its one write is set whole.
            if (typed is not null && newDocument is { Written: false } && UiAutomationPolicy.IsSafeText(typed) &&
                _uiAutomation.TypableIndex(snapshotId, newDocument.Editor.ControlId) is { } editorIndex &&
                _uiAutomation.Act(snapshotId, editorIndex, UiAutomationAction.Type, typed, false, cancellationToken,
                    () => Write(null)))
                return Written(typed);
            var window = _uiAutomation.EnsureCurrentWindow(snapshotId, cancellationToken);
            var sent = _keyboard.Execute(actionName, arguments, window, cancellationToken, () =>
            {
                if (actionName == "keys" && ChangesNoText(arguments.GetProperty("keys"))) StillTargeted();
                else
                {
                    if (newDocument is null)
                        _uiAutomation.RequireInsertion(snapshotId,
                            actionName == "keys" && MayErase(arguments.GetProperty("keys")), cancellationToken);
                    Write(null);
                }
                return true;
            });
            return typed is null ? sent : Written(typed);
        }
        var action = actionName switch
        {
            "click" => UiAutomationAction.Click,
            "type" => UiAutomationAction.Type,
            "scroll_up" => UiAutomationAction.ScrollUp,
            "scroll_down" => UiAutomationAction.ScrollDown,
            _ => throw new CommandRefusedException("not_allowed"),
        };
        var index = arguments.GetProperty("elementIndex").GetInt32();
        var target = _uiAutomation.ControlId(snapshotId, index) ?? string.Empty;
        var text = action == UiAutomationAction.Type ? arguments.GetProperty("text").GetString() : null;
        // Several lines are set at once, never keyed, and only as the one write into a new document.
        if (newDocument is not null) text = text?.ReplaceLineEndings("\r\n");
        var acted = _uiAutomation.Act(
            snapshotId,
            index,
            action,
            text,
            (action is UiAutomationAction.Click or UiAutomationAction.Type) &&
                arguments.GetProperty("confirmed").GetBoolean(),
            cancellationToken,
            action == UiAutomationAction.Type ? () => Write(target) : StillTargeted,
            lineBreaks: newDocument is not null,
            replace: action == UiAutomationAction.Type &&
                arguments.TryGetProperty("replace", out var replace) && replace.GetBoolean(),
            expectedValueHash: arguments.TryGetProperty("expectedValueHash", out var hash) ? hash.GetString() : null);
        return !acted
            ? new
            {
                confirmationRequired = true,
                actionKind = "computer_use",
                summary = "Activate a potentially destructive Windows control.",
            }
            : action == UiAutomationAction.Type ? Written(text!) : new { acted = true, action = actionName };
    }

    // A tab just opened can take a moment to have the focus or to be read to the end. A reading that does not yet
    // prove its editor empty is tried again; nothing is written without one that does.
    private string? WhyNotBlank(
        BlankEditor editor, bool needsFocus, IntPtr window, Action stillTargeted, CancellationToken cancellationToken)
    {
        for (var attempt = 1; ; attempt++)
        {
            // Focus is asked last, after the slower reading of the window. A stop leaves either question behind.
            var refusal = !_reads.Run(window, editor.StillEmpty, cancellationToken) ? "not_empty"
                : needsFocus && !_reads.Run(window, editor.HasFocus, cancellationToken) ? "no_focus" : null;
            // The input's own check of the front window ran before any waiting, so it is looked at again.
            if (refusal is null)
                return attempt == 1 || _switcher.IsInFront(_observedWindow!) ? null : "not_in_front";
            if (attempt == 6) return refusal;
            cancellationToken.WaitHandle.WaitOne(50);
            cancellationToken.ThrowIfCancellationRequested();
            stillTargeted();
        }
    }

    private bool Shows(BlankEditor editor, string wanted, IntPtr window, CancellationToken cancellationToken)
    {
        // An editor adds its own last paragraph mark and keeps one kind of line break.
        static string Plain(string text) => text.ReplaceLineEndings("\n").TrimEnd('\n');
        var waited = Stopwatch.StartNew();
        do
        {
            string? shown;
            // A stop ends the wait, frozen app or not: what was sent then stays unproven.
            try { shown = _reads.Run(window, editor.Text, cancellationToken); }
            catch (OperationCanceledException) { return false; }
            if (shown is not null && Plain(shown) == Plain(wanted)) return true;
        }
        while (waited.Elapsed < TimeSpan.FromSeconds(1) && !cancellationToken.WaitHandle.WaitOne(50));
        return false;
    }

    // Why a write into a new document was refused or not proven, on this PC only: no text or name is written.
    private void LogNewDocument(string reason) =>
        _launchLog?.Invoke(FormattableString.Invariant($"{DateTime.UtcNow:O} new_document reason={reason}"));

    public object OpenUrlInDefaultBrowser(string value)
    {
        if (!CommandPolicy.TryNormalizeUrl(value, out var url)) throw new CommandRefusedException("not_allowed");
        var chrome = FindExecutable("chrome");
        if (chrome is null) throw new CommandRefusedException("not_found");
        var start = new ProcessStartInfo(chrome) { UseShellExecute = false };
        start.ArgumentList.Add(url);
        using var process = Process.Start(start);
        AllowForeground(process);
        return new OpenedWithoutExtension(true, BrowserFallbackNote);
    }

    private async Task<object> OpenAppAsync(
        string app, bool newDocument, bool windowIdentity, CommandTurn turn, long? since,
        CancellationToken cancellationToken)
    {
        var started = Stopwatch.GetTimestamp();
        var received = DateTime.UtcNow;
        var installed = await _openableApps.Load(usable: apps => StillOpens(app, apps))
            .WaitAsync(cancellationToken).ConfigureAwait(false);
        var matches = InstalledAppMatcher.FindOpenMatches(app, installed);
        if (matches.Count == 0)
        {
            // A kept list is never why an app is reported missing.
            installed = await _openableApps.Load(fresh: true).WaitAsync(cancellationToken).ConfigureAwait(false);
            matches = InstalledAppMatcher.FindOpenMatches(app, installed);
        }
        if (matches.Count == 0) throw new CommandRefusedException("not_found");
        if (matches.Count > 1)
            return new { opened = false, candidates = matches.Select(match => match.Name).ToArray() };

        var match = matches[0];
        var start = match.IsPackaged
            ? new ProcessStartInfo("explorer.exe") { UseShellExecute = false }
            : new ProcessStartInfo(match.Target) { UseShellExecute = true };
        if (match.IsPackaged) start.ArgumentList.Add($@"shell:AppsFolder\{match.Target}");
        var key = LaunchKey(match);
        // The same app again: its new window cannot be told from the first one's until that one is answered.
        if (_opening.ContainsKey(key))
        {
            await turn.Earlier.WaitAsync(cancellationToken).ConfigureAwait(false);
            if (turn.Paused()) throw new CommandRefusedException("paused");
        }
        InvalidateSnapshots();
        _opening[key] = true;
        var found = Stopwatch.GetElapsedTime(started);
        try
        {
            var wanted = WindowsOf(match, installed);
            // A running app gets its new tab in a window it has: starting it again could open a second one.
            if (newDocument && _switcher.TopOpenWindow(wanted) is { } running)
            {
                turn.Launched();
                await turn.Earlier.WaitAsync(cancellationToken).ConfigureAwait(false);
                if (turn.Paused()) throw new CommandRefusedException("paused");
                RequireNoUserInput(since);
                if (await ShowBlankTabAsync(running.Identity, turn, since, cancellationToken)
                        .ConfigureAwait(false) is { } shown)
                    return OpenedResult(match.Name, shown, windowIdentity);
            }
            using var pending = await _switcher.StartAsync(wanted, () =>
            {
                RequireNoUserInput(since);
                _startApp(start);
                return Task.CompletedTask;
            }, cancellationToken).ConfigureAwait(false);
            var spawned = Stopwatch.GetElapsedTime(started);
            turn.Launched();
            // Only the process start overlaps: windows are raised in the order the apps were asked for.
            await turn.Earlier.WaitAsync(cancellationToken).ConfigureAwait(false);
            // Finding the app and waiting for a turn take time; the wait still has to end inside the time limit.
            var remaining = TimeSpan.FromSeconds(newDocument ? 10 : 12) - Stopwatch.GetElapsedTime(started);
            var result = await _switcher.ConfirmAppAsync(pending,
                remaining > AppTimeout ? AppTimeout : remaining > AppSettle ? remaining : AppSettle,
                AppSettle, cancellationToken, () => !turn.Paused() && !UsedSince(since)).ConfigureAwait(false);
            _launchLog?.Invoke(FormattableString.Invariant(
                $"{received:O} open_app packaged={match.IsPackaged} foundMs={found.TotalMilliseconds:F0} spawnedMs={spawned.TotalMilliseconds:F0} doneMs={Stopwatch.GetElapsedTime(started).TotalMilliseconds:F0} front={result.InFront} window={result.WindowId is not null}"));
            _ = _openableApps.Refresh();
            // A window just started can hold earlier text, so its id alone is not handed out for a new document.
            if (newDocument)
                result = result.WindowId is { } id && _switcher.FindById(id) is { } opened &&
                    await ShowBlankTabAsync(opened, turn, since, cancellationToken)
                        .ConfigureAwait(false) is { } tab
                    ? tab
                    : new SwitchResult(null, false);
            return OpenedResult(match.Name, result, windowIdentity);
        }
        finally
        {
            _opening.TryRemove(key, out _);
        }
    }

    // Null when the window has no "new tab", and then nothing in it was changed. Without a window id, no empty tab
    // of its own was proven and nothing may be typed.
    private async Task<SwitchResult?> ShowBlankTabAsync(
        WindowIdentity window, CommandTurn turn, long? since, CancellationToken cancellationToken)
    {
        var order = StoppedByUser(turn, since);
        // Raised first: a minimized window keeps its editor out of sight, and typing needs the front anyway.
        if (order.Paused() ||
            await _switcher.FocusAsync(window, cancellationToken, () => !order.Paused())
                .ConfigureAwait(false) is null ||
            order.Paused())
            return new SwitchResult(null, false);
        var tab = await _openBlankTab(window.Handle, cancellationToken).ConfigureAwait(false);
        if (!tab.Supported) return null;
        var id = tab.StillShown is { } shown && tab.Editor is not null
            ? _switcher.RememberDocument(window, "tab:" + tab.Id, _ => shown())
            : null;
        if (id is not null) _newDocuments[id] = new(tab.Editor!);
        return new SwitchResult(id, id is not null && _switcher.IsInFront(id));
    }

    // An outdated list may start only an app asked for by its own name that is still there.
    private static bool StillOpens(string app, IReadOnlyList<InstalledApp> apps) =>
        InstalledAppMatcher.FindOpenMatches(app, apps) is [var only] &&
        InstalledAppMatcher.IsNamed(app, only.Name) && IsStillInstalled(only);

    private static bool IsStillInstalled(InstalledApp app)
    {
        if (!app.IsPackaged) return File.Exists(app.Target);
        // "Name_publisher!App" of the app, "Name_version_architecture__publisher" of its installed package.
        if (app.Target.Split('!') is not [var family, _] || family.Split('_') is not [var name, var publisher])
            return false;
        using var packages = Registry.CurrentUser.OpenSubKey(PackagesKey);
        return packages?.GetSubKeyNames().Any(package =>
            package.StartsWith(name + "_", StringComparison.OrdinalIgnoreCase) &&
            package.EndsWith("_" + publisher, StringComparison.OrdinalIgnoreCase)) == true;
    }

    // Where the time of a launch went, on this PC only: no app, title or argument is written.
    private static void AppendLaunchLog(string line)
    {
        try
        {
            var log = new FileInfo(Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Jarvis", "PcHost", "launch-timing.log"));
            log.Directory!.Create();
            if (log.Exists && log.Length > 64 * 1024) log.Delete();
            File.AppendAllText(log.FullName, line + Environment.NewLine);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private static void StartApp(ProcessStartInfo start)
    {
        using var process = Process.Start(start);
        // The app has launched at this point; foreground permission is best-effort because the
        // background bridge may not be allowed to grant it (L109).
        if (process is not null) _ = AllowSetForegroundWindow((uint)process.Id);
    }

    // Shortcuts to one program, such as a browser and its web apps, can end up sharing its windows.
    private static string LaunchKey(InstalledApp app)
    {
        if (app.IsPackaged) return app.Target;
        var path = app.ExecutablePath ?? app.Target;
        var engine = Engine(InstalledAppMatcher.Normalize(Path.GetFileNameWithoutExtension(path)));
        return Browsers.Contains(engine) ? engine : path;
    }

    // Old backends read "opened" as success, so an unconfirmed switch is a failure to them.
    internal static object OpenedResult(string app, SwitchResult result, bool windowIdentity)
    {
        if (result.InFront)
            return windowIdentity ? new { opened = true, app, windowId = result.WindowId } : new { opened = true, app };
        if (!windowIdentity) throw new CommandRefusedException("failed");
        return result.WindowId is null
            ? new { opened = true, app, foreground = false }
            : new { opened = true, app, foreground = false, windowId = result.WindowId };
    }

    private static string BaseName(InstalledApp app)
    {
        var suffix = app.Name.IndexOf(" (", StringComparison.Ordinal);
        return suffix > 0 ? app.Name[..suffix] : app.Name;
    }

    // "chrome" for chrome.exe and for chrome_proxy.exe, which starts its web apps.
    private static string Engine(string executable) => executable.EndsWith("proxy", StringComparison.Ordinal)
        ? executable[..^"proxy".Length]
        : executable;

    // The app's own app id or exact process identifies its window. A title never does on its own: an Explorer
    // folder, an editor or a browser window can be titled anything. It counts only inside Windows' frame host,
    // which shows a packaged app's windows for it.
    internal static Func<DesktopWindow, bool> WindowsOf(
        InstalledApp app, IReadOnlyList<InstalledApp>? installed = null)
    {
        // With its qualifier: "Chrome (Work)" and "Codex (Beta)" are not whatever runs as plain Chrome or Codex.
        var name = app.Name;
        var wanted = InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(name));
        // A packaged app's target is an id, and Squirrel shortcuts point at a shared updater.
        var executable = app.IsPackaged
            ? string.Empty
            : InstalledAppMatcher.Normalize(Path.GetFileNameWithoutExtension(app.ExecutablePath ?? app.Target));
        if (executable == "update") executable = string.Empty;
        // A browser's "…_proxy.exe" only ever starts a web app.
        var webLauncher = executable.EndsWith("proxy", StringComparison.Ordinal) &&
            Browsers.Contains(Engine(executable)) ? Engine(executable) : null;
        // Web app and profile shortcuts share the browser's executable, so it identifies only the browser itself.
        var webApp = (app.IsPackaged ? app.Target : app.AppUserModelId)?
            .Contains("_crx_", StringComparison.OrdinalIgnoreCase) == true;
        if (Browsers.Contains(Engine(executable)) && !InstalledAppMatcher.IsProcessOf(Engine(executable), wanted))
        {
            executable = string.Empty;
            webApp = true;
        }
        // The id a browser puts on all its ordinary windows ("Chrome") names no web app.
        var appId = app.IsPackaged ? app.Target : app.AppUserModelId;
        if (appId is not null && Browsers.Contains(appId)) appId = null;
        // A web app shortcut can lack its id, which the Start menu's app list has under the same name.
        if (appId is null && webLauncher is not null && (installed ?? [])
                .Where(other => other.IsPackaged &&
                    InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(other.Name)) == wanted &&
                    other.Target.StartsWith(webLauncher, StringComparison.OrdinalIgnoreCase) &&
                    other.Target.Contains("_crx_", StringComparison.OrdinalIgnoreCase))
                .Select(other => other.Target)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToArray() is [var listed])
        {
            appId = listed;
        }
        // A package's app is listed by its id, "family!app", and owns only the windows that carry it.
        var packaged = app.IsPackaged && app.Target.Contains('!');
        // Apps can share an executable name, such as a Beta and a Preview "Codex.exe". Then only the full path tells
        // whose window it is, and a window whose path cannot be read is nobody's.
        var path = app.IsPackaged ? null : app.ExecutablePath ?? app.Target;
        var shared = (installed ?? [])
            .Where(other => !other.IsPackaged)
            .Select(other => (other.Name, Path: other.ExecutablePath ?? other.Target))
            .Where(other => other.Path.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                !other.Path.Equals(path, StringComparison.OrdinalIgnoreCase))
            .Select(other => (other.Name,
                Process: InstalledAppMatcher.Normalize(Path.GetFileNameWithoutExtension(other.Path))))
            // Under the same name, only another copy of the same program is a second installation.
            .Where(other => other.Process == executable ||
                InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(other.Name)) != wanted)
            .Select(other => other.Process)
            .ToHashSet(StringComparer.Ordinal);
        // One name can also list different programs, such as "launcher.exe" and "studio.exe". Then a window found
        // by its process name must run from this app's folder and not be the other program.
        var rivals = (installed ?? [])
            .Where(other => path is not null && !other.IsPackaged &&
                InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(other.Name)) == wanted)
            .Select(other => other.ExecutablePath ?? other.Target)
            .Where(other => other.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) &&
                !other.Equals(path, StringComparison.OrdinalIgnoreCase) &&
                !Browsers.Contains(Engine(InstalledAppMatcher.Normalize(Path.GetFileNameWithoutExtension(other)))))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var home = rivals.Count == 0 ? null
            : Path.GetDirectoryName(path)!.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        // Shortcuts can also start the very same program with other arguments, such as "Command Prompt" and
        // "Developer Command Prompt for VS 2022". Then only a title naming the app shows that a window is its.
        // Browsers and Explorer give their windows other titles and are told apart elsewhere or not at all.
        var sameProgram = path is not null && executable is not ("" or "explorer") &&
            !Browsers.Contains(Engine(executable)) &&
            (installed ?? []).Any(other => !other.IsPackaged &&
                (other.ExecutablePath ?? other.Target).Equals(path, StringComparison.OrdinalIgnoreCase) &&
                InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(other.Name)) != wanted);
        // A window carrying another installed app's id is that app's, whatever its process is called. A browser's
        // ids do not count: a profile is still that browser, and its web apps are left out below.
        var others = (installed ?? [])
            .Where(other => InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(other.Name)) != wanted)
            .Select(other => other.IsPackaged ? other.Target : other.AppUserModelId)
            .Where(id => !string.IsNullOrEmpty(id) && !Browsers.Contains(id.Split('.')[0]))
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        bool Own(DesktopWindow window)
        {
            if (!string.IsNullOrEmpty(appId) && window.AppId.Equals(appId, StringComparison.OrdinalIgnoreCase))
                return true;
            if (packaged || webApp) return false;
            var process = InstalledAppMatcher.Normalize(window.ProcessName);
            // Another package's process is not this app just because its name says so.
            return process.Length > 0 && !others.Contains(window.AppId) &&
                !IsAnotherBrowserApp(process, window.AppId) &&
                (!shared.Contains(process) || window.ImagePath.Equals(path, StringComparison.OrdinalIgnoreCase)) &&
                (home is null || !rivals.Contains(window.ImagePath) &&
                    window.ImagePath.StartsWith(home, StringComparison.OrdinalIgnoreCase)) &&
                (!sameProgram || process != executable || TitleNames(window.Title, wanted)) &&
                (process == executable ||
                    !window.AppId.Contains('!') && InstalledAppMatcher.IsProcessOf(process, wanted));
        }

        // Codex draws its own windows, so one the frame host titles "Codex" is another app's.
        bool Hosted(DesktopWindow window) => app.IsPackaged && !webApp &&
            !InstalledAppMatcher.IsCodexPackage(app.Target) &&
            window.ProcessName == "applicationframehost" &&
            (window.Title.Equals(name, StringComparison.OrdinalIgnoreCase) ||
                new[] { " - ", " – ", " — ", " | " }.Any(separator =>
                    window.Title.EndsWith(separator + name, StringComparison.OrdinalIgnoreCase)));

        return window => Own(window) || Hosted(window);
    }

    // Whether the title, or a part of it, is this app's name, as in "Administrator: Command Prompt - ping".
    private static bool TitleNames(string title, string wanted) => title
        .Split([" - ", " – ", " — ", " | ", ": "], StringSplitOptions.None)
        .Append(title)
        .Any(part => InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(part)) == wanted);

    // A browser's web apps ("Chrome._crx_…") and other channels ("ChromeBeta") share its process but are not it.
    // Its profiles ("Chrome.UserData.Profile1") are.
    private static bool IsAnotherBrowserApp(string process, string appId) => Browsers.Contains(process) &&
        (appId.Contains("_crx_", StringComparison.OrdinalIgnoreCase) || appId.Length > process.Length &&
            appId.StartsWith(process, StringComparison.OrdinalIgnoreCase) && appId[process.Length] != '.');

    // A VS Code window with this folder or file name as a whole part of its title.
    private static Func<DesktopWindow, bool> CodeWindowNaming(string name)
    {
        var segment = $" - {name} - ";
        return window => window.ProcessName == "code" &&
            $" - {window.Title.TrimStart('●', ' ')} - ".Contains(segment, StringComparison.OrdinalIgnoreCase);
    }

    // What a VS Code title says before the app's own name.
    private static string CodeTitleBody(string title) =>
        CodeAppName.Replace(title.TrimStart('●', ' '), string.Empty);

    private static readonly Regex CodeAppName = new(
        @" - Visual Studio Code(?: \[[^\]]+\])?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    // The folders above this path, as ${rootPath} and ${rootName} write them.
    private static IEnumerable<string> FoldersAbove(string path)
    {
        for (var folder = Path.GetDirectoryName(path); folder is not null; folder = Path.GetDirectoryName(folder))
        {
            yield return folder;
            if (Path.GetFileName(folder) is { Length: > 0 } name) yield return name;
        }
    }

    // A window showing a document inside the folder its title names after it has that folder open.
    private static string? CodeFolderShown(string title)
    {
        var body = CodeTitleBody(title);
        var split = body.LastIndexOf(" - ", StringComparison.Ordinal);
        if (split < 0) return null;
        var (document, folder) = (body[..split], body[(split + 3)..]);
        return Path.IsPathFullyQualified(document) &&
            FoldersAbove(document).Contains(folder, StringComparer.OrdinalIgnoreCase) ? folder : null;
    }

    // A VS Code window showing exactly this path. A title joins its parts with " - ", which a name may hold too
    // ("README.md - backup.md"), so only what is known to follow the path counts: nothing, or for a file a folder
    // the window has open. The start needs no such care, because no name holds a drive's colon.
    private static Func<DesktopWindow, bool> CodeWindowShowing(
        string path, bool file, IReadOnlyDictionary<WindowIdentity, string> open)
    {
        var above = file ? FoldersAbove(path).ToHashSet(StringComparer.OrdinalIgnoreCase) : [];
        return window =>
        {
            if (window.ProcessName != "code") return false;
            var body = CodeTitleBody(window.Title);
            var at = body.LastIndexOf(path, StringComparison.OrdinalIgnoreCase);
            if (at < 0 || at > 0 && !body[..at].EndsWith(" - ", StringComparison.Ordinal)) return false;
            var after = body[(at + path.Length)..];
            if (after.Length == 0) return true;
            if (!file || !after.StartsWith(" - ", StringComparison.Ordinal)) return false;
            return above.Contains(after[3..]) || open.TryGetValue(window.Identity, out var folder) &&
                after[3..].Equals(folder, StringComparison.OrdinalIgnoreCase);
        };
    }

    private static DesktopWindow? OnlyOne(IEnumerable<DesktopWindow> windows) =>
        windows.Take(2).ToArray() is [var only] ? only : null;

    // Windows only lets the process that received the last input take the foreground, so the
    // background bridge sends a synthetic Alt key first (L110). Best effort; failures are ignored.
    public static void BringToFront(IntPtr window)
    {
        if (window == IntPtr.Zero) return;
        if (IsIconic(window)) ShowWindow(window, 9);
        var alt = new[] { KeyboardInputEvent(0x12, 0), KeyboardInputEvent(0x12, KeyEventKeyUp) };
        _ = SendInput((uint)alt.Length, alt, Marshal.SizeOf<NativeInput>());
        _ = SetForegroundWindow(window);
    }

    // Without the extension, a Chrome window whose active tab is the Jarvis page is titled "Jarvis - …".
    public static bool BringJarvisChromeWindowToFront()
    {
        var found = IntPtr.Zero;
        EnumWindows((handle, _) =>
        {
            if (!IsWindowVisible(handle)) return true;
            var title = ReadTitle(handle);
            if (title.StartsWith("Jarvis - ", StringComparison.Ordinal) && ProcessName(handle) == "chrome")
            {
                found = handle;
                return false;
            }
            return true;
        }, IntPtr.Zero);
        if (found == IntPtr.Zero) return false;
        BringToFront(found);
        return true;
    }

    // Unlike Describe this needs no title, so an untitled window can still be told apart.
    internal static WindowIdentity? Identify(IntPtr handle)
    {
        if (!IsWindow(handle)) return null;
        _ = GetWindowThreadProcessId(handle, out var processId);
        return new WindowIdentity(handle, processId, ReadStarted(processId));
    }

    internal static WindowIdentity? IdentifyForeground() => Identify(GetForegroundWindow());

    long IWindowSystem.Now => Environment.TickCount64;

    IntPtr IWindowSystem.Foreground => GetForegroundWindow();

    IntPtr IWindowSystem.RootOwner(IntPtr handle) => GetAncestor(handle, 3);

    IntPtr IPointDesktop.Foreground => GetForegroundWindow();

    WindowIdentity? IPointDesktop.Identify(IntPtr handle) => Identify(handle);

    (int Left, int Top, int Width, int Height)? IPointDesktop.Bounds(IntPtr handle) =>
        !IsIconic(handle) && GetWindowRect(handle, out var rect)
            ? (rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top)
            : null;

    bool IPointDesktop.MoveCursor(int x, int y)
    {
        _userInput?.PlacePointer(x, y);
        return SetCursorPos(x, y);
    }

    (int X, int Y)? IPointDesktop.Cursor() => GetCursorPos(out var point) ? (point.X, point.Y) : null;

    IntPtr IPointDesktop.WindowAt(int x, int y) => WindowFromPoint(new NativePoint { X = x, Y = y });

    IntPtr IPointDesktop.Root(IntPtr handle) => GetAncestor(handle, 2);

    IntPtr IPointDesktop.Owner(IntPtr handle) => GetWindow(handle, 4);

    string IPointDesktop.ClassName(IntPtr handle)
    {
        var name = new StringBuilder(64);
        return GetClassName(handle, name, name.Capacity) > 0 ? name.ToString() : string.Empty;
    }

    uint IPointDesktop.Thread(IntPtr handle) => GetWindowThreadProcessId(handle, out _);

    uint IPointDesktop.LastInput
    {
        get
        {
            var info = new LastInputInfo { Size = (uint)Marshal.SizeOf<LastInputInfo>() };
            return GetLastInputInfo(ref info) ? info.Time : 0;
        }
    }

    IReadOnlyList<IntPtr> IWindowSystem.Windows()
    {
        var windows = new List<IntPtr>();
        EnumWindows((handle, _) =>
        {
            if (IsWindowVisible(handle) && ReadTitle(handle) is { Length: > 0 } title && title != "Program Manager")
                windows.Add(handle);
            return true;
        }, IntPtr.Zero);
        return windows;
    }

    bool IWindowSystem.IsWorkWindow(IntPtr handle) =>
        // WS_EX_TOPMOST, WS_EX_TOOLWINDOW and WS_EX_NOACTIVATE mark overlays such as the Jarvis Live window.
        !IsIconic(handle) && (GetWindowLong(handle, -20) & (0x8 | 0x80 | 0x08000000)) == 0 &&
        !(DwmGetWindowAttribute(handle, 14, out var cloaked, sizeof(int)) == 0 && cloaked != 0);

    bool IWindowSystem.IsShellSurface(IntPtr handle) => ProcessName(handle) switch
    {
        "startmenuexperiencehost" or "searchhost" or "searchapp" or "shellexperiencehost" or "textinputhost" or
            "lockapp" or "logonui" => true,
        // The taskbar, desktop and Alt+Tab are Explorer's; its folder windows and dialogs are worked in.
        "explorer" => ((IPointDesktop)this).ClassName(handle) is not ("CabinetWClass" or "#32770"),
        _ => false,
    };

    WindowIdentity? IWindowSystem.Identify(IntPtr handle) => Identify(handle);

    DesktopWindow? IWindowSystem.Describe(IntPtr handle)
    {
        if (!IsWindow(handle) || !IsWindowVisible(handle)) return null;
        var title = ReadTitle(handle);
        if (title.Length == 0) return null;
        _ = GetWindowThreadProcessId(handle, out var processId);
        var process = _processes.Get(processId);
        // A browser's web app windows share one process and differ only in the id each window declares.
        var windowAppId = Browsers.Contains(process.Name) ? WindowsAppIdentity.OfWindow(handle) : string.Empty;
        return new DesktopWindow(new WindowIdentity(handle, processId, process.Started), title, process.Name,
            windowAppId.Length > 0 ? windowAppId : process.AppId, process.Path);
    }

    // The full path of a process's executable; empty when it cannot be read.
    private static string ReadImagePath(uint processId)
    {
        var process = OpenProcess(0x1000, false, processId);
        if (process == IntPtr.Zero) return string.Empty;
        try
        {
            var length = 1024u;
            var path = new StringBuilder((int)length);
            return QueryFullProcessImageName(process, 0, path, ref length) ? path.ToString() : string.Empty;
        }
        finally
        {
            _ = CloseHandle(process);
        }
    }

    // The id of a packaged app's process; empty for every other process.
    private static string ReadAppId(uint processId)
    {
        var process = OpenProcess(0x1000, false, processId);
        if (process == IntPtr.Zero) return string.Empty;
        try
        {
            var length = 130u;
            var id = new StringBuilder((int)length);
            return GetApplicationUserModelId(process, ref length, id) == 0 ? id.ToString() : string.Empty;
        }
        finally
        {
            _ = CloseHandle(process);
        }
    }

    void IWindowSystem.Activate(IntPtr handle) => BringToFront(handle);

    bool IWindowSystem.RequestClose(IntPtr handle) => PostMessage(handle, 0x0010, IntPtr.Zero, IntPtr.Zero);

    Task IWindowSystem.DelayAsync(TimeSpan delay, CancellationToken cancellationToken) =>
        Task.Delay(delay, cancellationToken);

    // Tells a process from an earlier one with the same id; 0 when it cannot be read.
    private static long ReadStarted(uint processId) =>
        ReadProcess(processId, process => process.StartTime.ToUniversalTime().Ticks);

    private static string ReadName(uint processId) =>
        ReadProcess(processId, process => process.ProcessName.ToLowerInvariant()) ?? string.Empty;

    private static T? ReadProcess<T>(uint processId, Func<Process, T> read)
    {
        try
        {
            using var process = Process.GetProcessById((int)processId);
            return read(process);
        }
        catch (Exception exception) when (exception is ArgumentException or InvalidOperationException or
                                          System.ComponentModel.Win32Exception)
        {
            return default;
        }
    }

    private static string ProcessName(IntPtr window)
    {
        _ = GetWindowThreadProcessId(window, out var processId);
        return ReadName(processId);
    }

    // Graceful close: the app receives WM_CLOSE and can still ask to save unsaved work.
    private object CloseApp(string app, long? since, CancellationToken cancellationToken)
    {
        var wanted = InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(app));
        if (wanted.Length < 2) throw new CommandRefusedException("not_allowed");
        var self = (uint)Environment.ProcessId;
        var open = _windows.Windows().Select(_windows.Describe).OfType<DesktopWindow>()
            .Where(window => window.Identity.ProcessId != self).ToArray();
        // The installed app of this name says which windows are its own, so another app's like-named process is
        // left alone. Only a name no installed app has goes by the process. A title alone never does.
        var installed = _installedApps();
        static string Key(string name) => InstalledAppMatcher.Expand(InstalledAppMatcher.Normalize(name));
        // "Codex" closes only what opening it would open: its command line and shortcuts of that name are not it.
        var codex = InstalledAppMatcher.IsCodexRequest(app);
        InstalledApp[] named = codex
            ? [.. InstalledAppMatcher.FindBestMatches(app, installed)]
            : [.. installed.Where(candidate => Key(candidate.Name) == wanted)];
        if (named.Length == 0)
        {
            if (codex) throw new CommandRefusedException("not_found");
            // Without its qualifier a name means an app only while a single installed app fits it.
            named = [.. installed.Where(candidate => Key(BaseName(candidate)) == wanted)];
        }
        if (named.DistinctBy(candidate => Key(candidate.Name)).Count() > 1)
            throw new CommandRefusedException("not_allowed");
        // Opening takes the first of several entries with one name, so closing does too.
        named = [.. named.DistinctBy(candidate => InstalledAppMatcher.Normalize(candidate.Name))];
        var owners = named.Select(candidate => WindowsOf(candidate, installed)).ToArray();
        bool Wanted(DesktopWindow window)
        {
            if (owners.Length > 0) return owners.Any(owns => owns(window));
            var process = InstalledAppMatcher.Normalize(window.ProcessName);
            return !IsAnotherBrowserApp(process, window.AppId) && InstalledAppMatcher.IsProcessOf(process, wanted);
        }
        var targets = open.Where(Wanted).ToArray();
        if (targets.Length == 0) throw new CommandRefusedException("not_found");

        var closed = 0;
        foreach (var window in targets.Take(10))
        {
            // Finding the installed apps takes a while, so the handle may name another window or app by now.
            if (!window.Identity.IsVerifiable ||
                _windows.Describe(window.Identity.Handle) is not { } now ||
                now.Identity != window.Identity || !Wanted(now)) continue;
            // Checked after the second look, so a Stop during it still keeps the window open.
            cancellationToken.ThrowIfCancellationRequested();
            if (UsedSince(since)) break;
            if (_windows.RequestClose(window.Identity.Handle)) closed++;
        }
        if (closed == 0)
        {
            RequireNoUserInput(since);
            throw new CommandRefusedException("failed");
        }
        return new { closing = true, windows = closed };
    }

    private static object ControlMedia(string action, CancellationToken cancellationToken)
    {
        if (!CommandPolicy.TryGetMediaVirtualKey(action, out var key))
            throw new CommandRefusedException("not_allowed");
        var inputs = new[]
        {
            KeyboardInputEvent(key, 0),
            KeyboardInputEvent(key, KeyEventKeyUp),
        };
        cancellationToken.ThrowIfCancellationRequested();
        var sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf<NativeInput>());
        if (sent == 1)
        {
            _ = SendInput(1, [KeyboardInputEvent(key, KeyEventKeyUp)], Marshal.SizeOf<NativeInput>());
        }
        if (sent != inputs.Length) throw new CommandRefusedException("failed");
        return new { controlled = true, action };
    }

    private static IReadOnlyList<InstalledApp> FindInstalledApps() =>
        RunOnStaThread(FindInstalledAppsOnSta);

    private const string PackagesKey =
        @"Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";

    private static string[] StartMenuRoots() =>
    [
        Environment.GetFolderPath(Environment.SpecialFolder.Programs),
        Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms),
    ];

    // What the installed apps are read from: the Start menu's files and the user's registered packages.
    private static string InstalledAppsFingerprint()
    {
        var state = new StringBuilder();
        var files = new EnumerationOptions
        {
            RecurseSubdirectories = true, MaxRecursionDepth = 6, AttributesToSkip = FileAttributes.ReparsePoint,
        };
        foreach (var root in StartMenuRoots().Where(Directory.Exists))
            foreach (var file in new DirectoryInfo(root).EnumerateFiles("*", files))
                state.AppendLine($"{file.FullName}|{file.Length}|{file.LastWriteTimeUtc.Ticks}");
        using var packages = Registry.CurrentUser.OpenSubKey(PackagesKey);
        return state.AppendJoin('\n', packages?.GetSubKeyNames() ?? []).ToString();
    }

    private static IReadOnlyList<InstalledApp> FindInstalledAppsOnSta()
    {
        var apps = new List<InstalledApp>();
        var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var root in StartMenuRoots().Where(Directory.Exists))
        {
            var pending = new Queue<(string Path, int Depth)>();
            pending.Enqueue((root, 0));
            while (pending.Count > 0 && visited.Count < 2_000 && apps.Count < 2_000)
            {
                var (directory, depth) = pending.Dequeue();
                string fullDirectory;
                try
                {
                    fullDirectory = Path.GetFullPath(directory);
                    if (!visited.Add(fullDirectory) ||
                        (File.GetAttributes(fullDirectory) & FileAttributes.ReparsePoint) != 0) continue;
                    foreach (var shortcut in Directory.EnumerateFiles(fullDirectory, "*.lnk"))
                    {
                        if (apps.Count >= 2_000) break;
                        var target = ReadShortcutTarget(shortcut);
                        if (string.IsNullOrWhiteSpace(target)) continue;
                        var name = Path.GetFileNameWithoutExtension(shortcut);
                        if (name.Length > 128) name = name[..128];
                        var throughBrowser = Browsers.Contains(Engine(
                            InstalledAppMatcher.Normalize(Path.GetFileNameWithoutExtension(target))));
                        apps.Add(new InstalledApp(name, shortcut, ExecutablePath: target,
                            AppUserModelId: throughBrowser ? WindowsAppIdentity.OfShortcut(shortcut) : null));
                    }
                    if (depth < 6)
                    {
                        foreach (var child in Directory.EnumerateDirectories(fullDirectory))
                        {
                            if (pending.Count >= 2_000) break;
                            pending.Enqueue((child, depth + 1));
                        }
                    }
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }

        apps.AddRange(FindAppsFolderApps());
        return apps;
    }

    private static string? ReadShortcutTarget(string path)
    {
        object? shell = null;
        object? shortcut = null;
        try
        {
            var shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType is null) return null;
            shell = Activator.CreateInstance(shellType);
            if (shell is null) return null;
            dynamic automation = shell;
            shortcut = automation.CreateShortcut(path);
            dynamic link = shortcut;
            return (string?)link.TargetPath;
        }
        catch
        {
            return null;
        }
        finally
        {
            if (shortcut is not null && Marshal.IsComObject(shortcut)) Marshal.FinalReleaseComObject(shortcut);
            if (shell is not null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
        }
    }

    private static IReadOnlyList<InstalledApp> FindAppsFolderApps()
    {
        object? shell = null;
        object? folder = null;
        object? items = null;
        var apps = new List<InstalledApp>();
        try
        {
            var shellType = Type.GetTypeFromProgID("Shell.Application");
            if (shellType is null) return apps;
            shell = Activator.CreateInstance(shellType);
            if (shell is null) return apps;
            dynamic automation = shell;
            folder = automation.Namespace("shell:AppsFolder");
            if (folder is null) return apps;
            dynamic appFolder = folder;
            items = appFolder.Items();
            if (items is null) return apps;
            foreach (var item in (IEnumerable)items)
            {
                if (item is null) continue;
                object? entry = item;
                try
                {
                    dynamic app = entry;
                    var name = (string?)app.Name;
                    var target = (string?)app.Path;
                    if (!string.IsNullOrWhiteSpace(name) && !string.IsNullOrWhiteSpace(target))
                        apps.Add(new InstalledApp(name.Length > 128 ? name[..128] : name, target, IsPackaged: true));
                }
                catch { }
                finally
                {
                    if (entry is not null && Marshal.IsComObject(entry)) Marshal.FinalReleaseComObject(entry);
                }
            }
        }
        catch { }
        finally
        {
            if (items is not null && Marshal.IsComObject(items)) Marshal.FinalReleaseComObject(items);
            if (folder is not null && Marshal.IsComObject(folder)) Marshal.FinalReleaseComObject(folder);
            if (shell is not null && Marshal.IsComObject(shell)) Marshal.FinalReleaseComObject(shell);
        }
        return apps;
    }

    private static T RunOnStaThread<T>(Func<T> action)
    {
        T? result = default;
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try { result = action(); }
            catch (Exception exception) { failure = exception; }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        if (failure is not null) throw failure;
        return result!;
    }

    private async Task<object> OpenRepoPathAsync(
        string relativePath, bool expectFile, bool windowIdentity, long? since, CancellationToken cancellationToken)
    {
        if (!RepoPathResolver.TryResolve(RepoRoot, relativePath, expectFile, out var fullPath))
            throw new CommandRefusedException("not_found");

        var code = FindExecutable("vscode");
        if (code is null) throw new CommandRefusedException("not_found");
        var start = new ProcessStartInfo(code) { UseShellExecute = false };
        start.ArgumentList.Add(fullPath);
        InvalidateSnapshots();
        return await OpenInEditorAsync(_switcher, fullPath, expectFile, windowIdentity, () =>
        {
            RequireNoUserInput(since);
            using var process = Process.Start(start);
            // Best-effort as for open_app; the confirmed window decides the result.
            if (process is not null) _ = AllowSetForegroundWindow((uint)process.Id);
            return Task.CompletedTask;
        }, cancellationToken, StoppedByUser(null, since)).ConfigureAwait(false);
    }

    // "opened" needs a VS Code title carrying the whole path. The default titles carry only the leaf name, which a
    // namesake shares, so they report no more than the launch.
    internal static async Task<object> OpenInEditorAsync(WindowSwitcher switcher, string fullPath, bool file,
        bool windowIdentity, Func<Task> launch, CancellationToken cancellationToken, CommandTurn? turn = null)
    {
        var path = Path.TrimEndingDirectorySeparator(fullPath);
        var names = CodeWindowNaming(Path.GetFileName(path));
        var editors = switcher.Find(window => window.ProcessName == "code");
        // Read before the launch, while the windows still show the documents that prove their folders.
        var folders = editors.Select(window => (window.Identity, Folder: CodeFolderShown(window.Title)))
            .Where(window => window.Folder is not null)
            .ToDictionary(window => window.Identity, window => window.Folder!);
        var proves = CodeWindowShowing(path, file, folders);
        var namesakes = editors.Where(names).Select(window => window.Identity).ToHashSet();
        var result = await switcher.OpenAsync(
            window => proves(window) || names(window),
            // An already open namesake is only raised when VS Code had no other window to open this in.
            windows => windows.FirstOrDefault(proves) ??
                OnlyOne(windows.Where(window => editors.Count == 1 || !namesakes.Contains(window.Identity))),
            launch, editors.Count == 0 ? AppTimeout : EditorTimeout, EditorSettle, cancellationToken, turn)
            .ConfigureAwait(false);
        var front = result.InFront && switcher.IsInFront(result.WindowId!) ? switcher.FindById(result.WindowId!) : null;
        if (switcher.Find(proves).FirstOrDefault(window => window.Identity == front) is { } shown)
        {
            if (!windowIdentity) return new { opened = true };
            // The id stands for this title, not for whatever the window shows next. Carrying the path is not
            // enough later: "README.md - backup.md" carries "README.md".
            var title = shown.Title.TrimStart('●', ' ');
            if (switcher.RememberDocument(shown.Identity, path,
                    window => window.Title.TrimStart('●', ' ') == title) is { } windowId)
                return new { opened = true, windowId };
        }
        // An older backend rejects the unverified receipt, so to it an unconfirmed window is a failure.
        if (!windowIdentity) throw new CommandRefusedException("failed");
        return new { launched = true, verified = false };
    }

    private static void AllowForeground(Process? process)
    {
        if (process is null || !AllowSetForegroundWindow((uint)process.Id))
            throw new CommandRefusedException("failed");
    }

    private object ReadActiveWindow(bool windowIdentity)
    {
        var window = _windows.Describe(_windows.Foreground);
        var title = window?.Title ?? string.Empty;
        // Remembered even without ids, so the window can be focused by this title after the title changes.
        var windowId = window is null ? null : _switcher.Remember(window.Identity);
        return windowIdentity && windowId is not null ? new { title, windowId } : new { title };
    }

    public static string ReadActiveWindowTitle() => ReadTitle(GetForegroundWindow());

    // Another window took the foreground. Called on the UI thread, so it touches nothing commands own.
    internal void NoteForeground(IntPtr handle)
    {
        if (!_windows.IsShellSurface(handle) && _windows.Identify(handle) is { } window) _trail.Note(window);
    }

    // Dan types in Jarvis, so "here" is the window he last had in front before it, which the stacking order alone
    // does not tell. Only while he is still in the Jarvis window he asked from.
    private object ReadPreviousWindow(JsonElement arguments)
    {
        if (_switcher.FindById(arguments.GetProperty("from").GetString()!) is not { } from || !IsJarvisInFront(from))
            throw new CommandRefusedException("taken");
        // What he was last in outside Jarvis is picked first and checked after: one that has since closed, lost its
        // title or changed hands, or cannot be worked in (minimised, say), is never swapped for an older one.
        var last = _trail.Latest(window => !IsSameProcess(window, from));
        var previous = last is { IsVerifiable: true } found && _windows.IsWorkWindow(found.Handle) &&
            _windows.Describe(found.Handle) is { } now && now.Identity == found
                ? now
                : null;
        if (previous is null || _switcher.Remember(previous.Identity) is not { } windowId)
            throw new CommandRefusedException("not_found");
        return new { windowId, application = previous.ProcessName };
    }

    private bool IsJarvisInFront(WindowIdentity from) =>
        _windows.Describe(_windows.Foreground) is { ProcessName: "jarvis" } front &&
        IsSameProcess(front.Identity, from);

    private static bool IsSameProcess(WindowIdentity one, WindowIdentity other) =>
        one.ProcessId == other.ProcessId && one.ProcessStartTicks == other.ProcessStartTicks;

    private async Task<object> FocusWindowAsync(
        JsonElement arguments, bool windowIdentity, long? since, CancellationToken cancellationToken)
    {
        var requested = arguments.TryGetProperty("windowId", out var id) ? id.GetString()! : null;
        var window = (requested is not null
            ? _switcher.FindById(requested)
            : _switcher.FindByTitle(arguments.GetProperty("title").GetString()!)) ??
            throw new CommandRefusedException("not_found");
        // From is the Jarvis window Dan asked from: the target is raised only while he is still there or in it.
        Func<bool>? fromJarvis = null;
        if (arguments.TryGetProperty("from", out var asked))
        {
            var from = _switcher.FindById(asked.GetString()!);
            fromJarvis = () => _windows.Foreground == window.Handle ||
                _windows.RootOwner(_windows.Foreground) == window.Handle ||
                from is { } jarvis && IsJarvisInFront(jarvis);
            if (!fromJarvis()) throw new CommandRefusedException("taken");
        }
        InvalidateSnapshots();
        var windowId = await _switcher.FocusAsync(window, cancellationToken,
            () => !UsedSince(since) && fromJarvis?.Invoke() != false).ConfigureAwait(false);
        if (windowId is null)
        {
            RequireNoUserInput(since);
            throw new CommandRefusedException(fromJarvis?.Invoke() == false ? "taken" : "failed");
        }
        // Raising the window can change what it shows.
        if (requested is not null && _switcher.FindById(requested) is null)
            throw new CommandRefusedException("not_found");
        // An id keeps its meaning: one for a document is not traded for one for the whole window.
        return windowIdentity ? new { activated = true, windowId = requested ?? windowId } : new { activated = true };
    }

    private static string ReadTitle(IntPtr handle)
    {
        var length = Math.Clamp(GetWindowTextLength(handle), 0, 200);
        if (length == 0) return string.Empty;
        var title = new StringBuilder(length + 1);
        _ = GetWindowText(handle, title, title.Capacity);
        return new string(title.ToString().Where(character => !char.IsControl(character)).Take(200).ToArray());
    }

    private static string? FindExecutable(string app)
    {
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        var programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        var programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        string[] candidates = app switch
        {
            "vscode" =>
            [
                Path.Combine(local, "Programs", "Microsoft VS Code", "Code.exe"),
                Path.Combine(programFiles, "Microsoft VS Code", "Code.exe"),
                Path.Combine(programFilesX86, "Microsoft VS Code", "Code.exe"),
            ],
            "chrome" =>
            [
                Path.Combine(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
                Path.Combine(local, "Google", "Chrome", "Application", "chrome.exe"),
            ],
            _ => [],
        };
        return candidates.FirstOrDefault(File.Exists);
    }

    private const uint KeyEventKeyUp = 0x0002;
    private const uint InputKeyboard = 1;

    private static NativeInput KeyboardInputEvent(ushort key, uint flags) => new()
    {
        Type = InputKeyboard,
        Data = new InputUnion
        {
            Keyboard = new KeyboardInput { VirtualKey = key, Flags = flags },
        },
    };

    private static NativeInput MouseInputEvent(uint data, uint flags) => new()
    {
        Type = 0,
        Data = new InputUnion
        {
            Mouse = new MouseInput { Data = data, Flags = flags },
        },
    };

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeInput
    {
        public uint Type;
        public InputUnion Data;
    }

    // INPUT must be 40 bytes on 64-bit Windows: the union is sized by MOUSEINPUT. With only the
    // keyboard member it was 32 bytes and SendInput rejected every media key (error 87; L109).
    [StructLayout(LayoutKind.Explicit)]
    private struct InputUnion
    {
        [FieldOffset(0)]
        public KeyboardInput Keyboard;
        [FieldOffset(0)]
        public MouseInput Mouse;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput
    {
        public int X;
        public int Y;
        public uint Data;
        public uint Flags;
        public uint Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyboardInput
    {
        public ushort VirtualKey;
        public ushort ScanCode;
        public uint Flags;
        public uint Time;
        public UIntPtr ExtraInfo;
    }

    private delegate bool EnumWindowsCallback(IntPtr handle, IntPtr state);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint processId);

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path,
        ref uint length);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetApplicationUserModelId(IntPtr process, ref uint length, StringBuilder id);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr handle, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindow(IntPtr handle);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetWindowRect(IntPtr handle, out NativeRect rect);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetCursorPos(int x, int y);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr handle, StringBuilder text, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowTextLength(IntPtr handle);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr state);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsWindowVisible(IntPtr handle);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(IntPtr handle);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AllowSetForegroundWindow(uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShowWindow(IntPtr handle, int command);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint SendInput(uint inputCount, NativeInput[] inputs, int size);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsIconic(IntPtr handle);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(IntPtr handle, int index);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr handle);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromWindow(IntPtr handle, uint flags);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetricsForDpi(int index, uint dpi);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr handle, uint attribute, out int value, int size);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetCursorPos(out NativePoint point);

    [DllImport("user32.dll")]
    private static extern IntPtr WindowFromPoint(NativePoint point);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PrintWindow(IntPtr handle, IntPtr context, uint flags);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsHungAppWindow(IntPtr handle);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr handle, uint command);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr handle, StringBuilder name, int maxCount);

    [StructLayout(LayoutKind.Sequential)]
    private struct LastInputInfo
    {
        public uint Size;
        public uint Time;
    }

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetLastInputInfo(ref LastInputInfo info);

    [StructLayout(LayoutKind.Sequential)]
    private struct NativePoint
    {
        public int X;
        public int Y;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct NativeRect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }
}
