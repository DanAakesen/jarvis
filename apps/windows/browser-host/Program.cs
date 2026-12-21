using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Web.WebView2.Core;

namespace Jarvis.BrowserHost;

// The engine of the browser pane in the Jarvis desktop app: Microsoft WebView2 (Edge). The Electron main process
// starts one copy for the pane with `--parent <window handle> --profile <folder> [--remember]` and talks to it in
// JSON lines on stdin and stdout. Each tab is a child window of the Electron window holding one WebView2.
//   in   {"id":n,"op":"create","tab"}                       a new, empty tab
//        {"id":n,"op":"adopt","tab","request"}              a new tab that becomes the page's requested popup
//        {"id":n,"op":"refuse","request"}                   the popup is not opened
//        {"id":n,"op":"bounds","tab","x","y","width","height"}  show the tab there, in pixels of the window
//        {"id":n,"op":"hide"|"close"|"back"|"forward"|"reload","tab"}
//        {"id":n,"op":"navigate","tab","url","wait"}        wait: answer once the page is readable or finished loading
//        {"id":n,"op":"evaluate","tab","script"}            run in an isolated world, answer with the JSON result
//        {"id":n,"op":"input","tab","events":[…]}           real input, as the page's own events: {"kind":"click","x","y"} in
//                                                           CSS pixels of the page, {"kind":"text","text"} at the focus, or
//                                                           {"kind":"key","key","code","vk","modifiers","text"?,"select"?}
//   out  {"type":"reply","id":n,"ok":true,"value"} or {"type":"reply","id":n,"ok":false,"error":"<code>"}
//        {"type":"ready","version"} once WebView2 runs, or {"type":"fatal","reason":"webview2"} when it is missing
//        {"type":"state","tab","url","title","back","forward","loading","readable"}
//        {"type":"icon","tab","png"}                        the current site's icon as base64 PNG, or empty
//        {"type":"failed","tab"}                            the page could not be loaded
//        {"type":"focus","tab","focused"} and {"type":"focus-out","tab"} (Tab key past the last element)
//        {"type":"popup","tab","request","url","user"}      the page asked for a new window; answer adopt or refuse
//        {"type":"closing","tab"}                           the page called window.close()
//        {"type":"gone","tab"}                              the tab's renderer process ended
// The program ends when stdin closes or the Electron window is gone.
static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        var profile = Argument(args, "--profile");
        if (!long.TryParse(Argument(args, "--parent"), out var parent) || parent == 0 ||
            string.IsNullOrEmpty(profile) || !Path.IsPathFullyQualified(profile)) return 64;
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        var host = new Host(new IntPtr(parent), profile, args.Contains("--remember"));
        Application.Run(host);
        return host.ExitCode;
    }

    static string? Argument(string[] args, string name)
    {
        var at = Array.IndexOf(args, name);
        return at >= 0 && at + 1 < args.Length ? args[at + 1] : null;
    }
}

sealed class HostError(string code) : Exception(code)
{
    public string Code { get; } = code;
}

static class Rules
{
    static readonly Regex TabId = new("^web-[a-f0-9-]{36}$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static bool IsTab(string? value) => value is not null && TabId.IsMatch(value);

    /// The same rule as `externalWebUrl` in shared/markdown-links.mjs: only http and https, with a host and no user name.
    public static bool Allowed(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > 8192 ||
            !(value.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || value.StartsWith("https://", StringComparison.OrdinalIgnoreCase))) return false;
        return Uri.TryCreate(value, UriKind.Absolute, out var uri) && (uri.Scheme == Uri.UriSchemeHttp || uri.Scheme == Uri.UriSchemeHttps) &&
               uri.Host.Length > 0 && uri.UserInfo.Length == 0;
    }
}

sealed class Host : ApplicationContext
{
    readonly string _profile;
    readonly bool _remember;
    readonly Control _dispatcher = new();
    readonly Stream _output = Console.OpenStandardOutput();
    readonly object _writing = new();
    readonly Dictionary<string, Tab> _tabs = new(StringComparer.Ordinal);
    readonly Dictionary<long, (CoreWebView2NewWindowRequestedEventArgs Args, CoreWebView2Deferral Deferral)> _popups = [];
    readonly TaskCompletionSource<CoreWebView2Environment> _environment = new();
    readonly System.Windows.Forms.Timer _watch = new() { Interval = 2000 };
    long _popupSequence;
    bool _quitting;

    public IntPtr Parent { get; }
    public bool Remember => _remember;
    public int ExitCode { get; private set; }

    public Host(IntPtr parent, string profile, bool remember)
    {
        Parent = parent;
        _profile = profile;
        _remember = remember;
        _dispatcher.CreateControl();
        _ = _dispatcher.Handle;
        _watch.Tick += (_, _) => { if (!Native.IsWindow(Parent)) Quit(0); };
        _watch.Start();
        _dispatcher.BeginInvoke(new Action(() => _ = StartAsync()));
        new Thread(Read) { IsBackground = true, Name = "stdin" }.Start();
    }

    async Task StartAsync()
    {
        try { CoreWebView2Environment.GetAvailableBrowserVersionString(); }
        catch (WebView2RuntimeNotFoundException)
        {
            Send(new JsonObject { ["type"] = "fatal", ["reason"] = "webview2" });
            Quit(2);
            return;
        }
        try
        {
            Directory.CreateDirectory(_profile);
            var environment = await CoreWebView2Environment.CreateAsync(null, _profile, new CoreWebView2EnvironmentOptions());
            _environment.TrySetResult(environment);
            Send(new JsonObject { ["type"] = "ready", ["version"] = environment.BrowserVersionString });
        }
        catch (Exception)
        {
            Send(new JsonObject { ["type"] = "fatal", ["reason"] = "start" });
            Quit(3);
        }
    }

    void Read()
    {
        try
        {
            using var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            string? line;
            while ((line = input.ReadLine()) is not null)
            {
                if (line.Length == 0 || line.Length > 1 << 20) continue;
                var copy = line;
                _dispatcher.BeginInvoke(new Action(() => _ = HandleAsync(copy)));
            }
        }
        catch { /* The pipe broke: the app is gone. */ }
        try { _dispatcher.BeginInvoke(new Action(() => Quit(0))); } catch { }
    }

    public void Send(JsonObject message)
    {
        var bytes = Encoding.UTF8.GetBytes(message.ToJsonString() + "\n");
        lock (_writing)
        {
            try { _output.Write(bytes); _output.Flush(); } catch { /* The app stopped reading; stdin closes next. */ }
        }
    }

    async Task HandleAsync(string line)
    {
        JsonObject? message;
        try { message = JsonNode.Parse(line) as JsonObject; } catch { return; }
        if (message?["id"] is not JsonValue idValue || !idValue.TryGetValue<long>(out var id)) return;
        JsonObject reply;
        try
        {
            var value = await RunAsync(Text(message, "op") ?? "", message);
            reply = new JsonObject { ["type"] = "reply", ["id"] = id, ["ok"] = true, ["value"] = value };
        }
        catch (HostError error) { reply = new JsonObject { ["type"] = "reply", ["id"] = id, ["ok"] = false, ["error"] = error.Code }; }
        catch (Exception) { reply = new JsonObject { ["type"] = "reply", ["id"] = id, ["ok"] = false, ["error"] = "failed" }; }
        Send(reply);
    }

    async Task<JsonNode?> RunAsync(string op, JsonObject message)
    {
        if (_quitting) throw new HostError("stopped");
        switch (op)
        {
            case "create":
                await Create(Text(message, "tab")).Ready;
                return null;
            case "adopt":
            {
                if (!_popups.Remove(Whole(message, "request"), out var popup)) throw new HostError("expired");
                try
                {
                    var tab = Create(Text(message, "tab"));
                    await tab.Ready;
                    popup.Args.NewWindow = tab.Core;
                    popup.Args.Handled = true;
                }
                finally { popup.Deferral.Complete(); }
                return null;
            }
            case "refuse":
                Refuse(Whole(message, "request"));
                return null;
            case "release":
            {
                // The keyboard goes back to the app's own window. A tab is a child window of it in this process, so Windows
                // leaves the keyboard with the tab until some thread in the shared input queue hands it over.
                uint own = Native.GetCurrentThreadId(), theirs = Native.GetWindowThreadProcessId(Parent, out _);
                var joined = theirs != 0 && theirs != own && Native.AttachThreadInput(own, theirs, true);
                Native.SetFocus(Parent);
                if (joined) Native.AttachThreadInput(own, theirs, false);
                return null;
            }
        }
        var target = await Find(message);
        switch (op)
        {
            case "bounds":
                target.Show(Pixels(message, "x"), Pixels(message, "y"), Pixels(message, "width"), Pixels(message, "height"));
                return null;
            case "hide":
                target.Hide();
                return null;
            case "close":
                _tabs.Remove(target.Id);
                target.Close();
                return null;
            case "navigate":
            {
                var url = Text(message, "url");
                if (!Rules.Allowed(url)) throw new HostError("url");
                var loaded = target.Navigate(url!);
                if (message["wait"] is JsonValue wait && wait.TryGetValue<bool>(out var waiting) && waiting && !await loaded) throw new HostError("load");
                return null;
            }
            case "back":
                if (target.Core.CanGoBack) target.Core.GoBack();
                return null;
            case "forward":
                if (target.Core.CanGoForward) target.Core.GoForward();
                return null;
            case "reload":
                target.Core.Reload();
                return null;
            case "evaluate":
                return await target.EvaluateAsync(Text(message, "script") ?? throw new HostError("input"));
            case "input":
                await target.InputAsync(message["events"] as JsonArray ?? throw new HostError("input"));
                return null;
            default:
                throw new HostError("op");
        }
    }

    Tab Create(string? id)
    {
        if (!Rules.IsTab(id)) throw new HostError("tab");
        if (_tabs.ContainsKey(id!)) throw new HostError("exists");
        if (_tabs.Count >= 24) throw new HostError("full");
        var tab = new Tab(this, id!);
        _tabs[id!] = tab;
        tab.Ready = InitializeAsync(tab);
        return tab;
    }

    async Task InitializeAsync(Tab tab)
    {
        try
        {
            var environment = await _environment.Task;
            var options = environment.CreateCoreWebView2ControllerOptions();
            // Without an account the pane keeps nothing: an InPrivate profile in a folder the app deletes.
            options.IsInPrivateModeEnabled = !_remember;
            var controller = await environment.CreateCoreWebView2ControllerAsync(tab.Window.Handle, options);
            if (tab.Closed) { controller.Close(); throw new HostError("tab"); }
            tab.Attach(controller);
        }
        catch
        {
            if (_tabs.TryGetValue(tab.Id, out var current) && current == tab) _tabs.Remove(tab.Id);
            tab.Close();
            throw;
        }
    }

    async Task<Tab> Find(JsonObject message)
    {
        var id = Text(message, "tab");
        if (!Rules.IsTab(id) || !_tabs.TryGetValue(id!, out var tab)) throw new HostError("tab");
        await tab.Ready;
        return tab;
    }

    public void OfferPopup(Tab opener, CoreWebView2NewWindowRequestedEventArgs args)
    {
        var request = ++_popupSequence;
        _popups[request] = (args, args.GetDeferral());
        Send(new JsonObject { ["type"] = "popup", ["tab"] = opener.Id, ["request"] = request, ["url"] = args.Uri, ["user"] = args.IsUserInitiated });
        _ = ExpireAsync(request);
    }

    async Task ExpireAsync(long request)
    {
        await Task.Delay(10000);
        Refuse(request);
    }

    void Refuse(long request)
    {
        if (!_popups.Remove(request, out var popup)) return;
        try { popup.Args.Handled = true; } catch { }
        popup.Deferral.Complete();
    }

    public void Quit(int code)
    {
        if (_quitting) return;
        _quitting = true;
        ExitCode = code;
        _watch.Stop();
        foreach (var request in _popups.Keys.ToList()) Refuse(request);
        foreach (var tab in _tabs.Values.ToList()) tab.Close();
        _tabs.Clear();
        ExitThread();
    }

    static string? Text(JsonObject message, string key) =>
        message[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    static long Whole(JsonObject message, string key) =>
        message[key] is JsonValue value && value.TryGetValue<long>(out var number) ? number : throw new HostError("input");

    static int Pixels(JsonObject message, string key) =>
        message[key] is JsonValue value && value.TryGetValue<int>(out var number) && number is >= 0 and <= 100000 ? number : throw new HostError("input");
}

sealed class Tab
{
    readonly Host _host;
    bool _loading;
    bool _readable;
    bool _visible;
    bool _hasBounds;
    System.Drawing.Rectangle _bounds;
    ulong _currentNavigationId;
    ulong _contentNavigationId;
    bool _contentIsErrorPage;
    int _iconRevision;
    (ulong Id, TaskCompletionSource<bool> Done)? _expected;

    public string Id { get; }
    public ChildWindow Window { get; }
    public Task Ready { get; set; } = Task.CompletedTask;
    public CoreWebView2Controller? Controller { get; private set; }
    public CoreWebView2 Core => Controller?.CoreWebView2 ?? throw new HostError("tab");
    public bool Closed { get; private set; }

    public Tab(Host host, string id)
    {
        _host = host;
        Id = id;
        Window = new ChildWindow(host.Parent, this);
    }

    public void Attach(CoreWebView2Controller controller)
    {
        Controller = controller;
        controller.IsVisible = false;
        var core = controller.CoreWebView2;
        var settings = core.Settings;
        settings.AreDevToolsEnabled = false;
        settings.AreHostObjectsAllowed = false;
        settings.IsWebMessageEnabled = false;
        settings.IsStatusBarEnabled = true;
        // The owner signs in to sites himself, so a signed-in account's profile saves passwords and form entries.
        settings.IsPasswordAutosaveEnabled = _host.Remember;
        settings.IsGeneralAutofillEnabled = _host.Remember;

        core.NavigationStarting += (_, e) =>
        {
            if (!Rules.Allowed(e.Uri)) { e.Cancel = true; return; }
            if (_expected is { Id: 0 } expected && !e.IsRedirected) _expected = (e.NavigationId, expected.Done);
            _currentNavigationId = e.NavigationId;
            _contentNavigationId = 0;
            _contentIsErrorPage = false;
            _readable = false;
            _loading = true;
            Publish();
        };
        core.DOMContentLoaded += (_, e) =>
        {
            if (Closed || Controller is null) return;
            if (e.NavigationId == 0 || e.NavigationId != _currentNavigationId || e.NavigationId != _contentNavigationId || _contentIsErrorPage) return;
            if (!Rules.Allowed(core.Source)) return;
            _readable = true;
            Publish();
            if (_expected is { } waiting && waiting.Id == e.NavigationId)
            {
                _expected = null;
                waiting.Done.TrySetResult(true);
            }
        };
        core.NavigationCompleted += (_, e) =>
        {
            if (Closed || Controller is null) return;
            var current = e.NavigationId != 0 && e.NavigationId == _currentNavigationId;
            // A page the server answered (a 404 too) counts as loaded, as in a browser.
            var loaded = e.IsSuccess || e.HttpStatusCode > 0;
            var allowed = loaded && Rules.Allowed(core.Source);
            if (current)
            {
                _loading = false;
                _readable = allowed;
                Publish();
                if (!loaded && e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled)
                    _host.Send(new JsonObject { ["type"] = "failed", ["tab"] = Id });
            }
            if (_expected is { } waiting && waiting.Id == e.NavigationId)
            {
                _expected = null;
                waiting.Done.TrySetResult(current && allowed);
            }
        };
        core.SourceChanged += (_, _) => Publish();
        core.HistoryChanged += (_, _) => Publish();
        core.DocumentTitleChanged += (_, _) => Publish();
        core.ContentLoading += (_, e) =>
        {
            if (e.NavigationId != 0 && e.NavigationId == _currentNavigationId)
            {
                _contentNavigationId = e.NavigationId;
                _contentIsErrorPage = e.IsErrorPage;
                _readable = false;
            }
            ++_iconRevision;
            SendIcon("");
            Publish();
        };
        core.FaviconChanged += async (_, _) => await UpdateIcon(core);
        core.NewWindowRequested += (_, e) => _host.OfferPopup(this, e);
        core.WindowCloseRequested += (_, _) => _host.Send(new JsonObject { ["type"] = "closing", ["tab"] = Id });
        core.PermissionRequested += (_, e) => { e.State = CoreWebView2PermissionState.Deny; e.Handled = true; };
        core.DownloadStarting += (_, e) => { e.Cancel = true; e.Handled = true; };
        core.LaunchingExternalUriScheme += (_, e) => e.Cancel = true;
        core.ScreenCaptureStarting += (_, e) => e.Cancel = true;
        core.ProcessFailed += (_, e) =>
        {
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited) _host.Quit(3);
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
            {
                _loading = false;
                _readable = false;
                _expected?.Done.TrySetResult(false);
                _expected = null;
                _host.Send(new JsonObject { ["type"] = "gone", ["tab"] = Id });
            }
        };
        controller.GotFocus += (_, _) => _host.Send(new JsonObject { ["type"] = "focus", ["tab"] = Id, ["focused"] = true });
        controller.LostFocus += (_, _) => _host.Send(new JsonObject { ["type"] = "focus", ["tab"] = Id, ["focused"] = false });
        controller.MoveFocusRequested += (_, e) =>
        {
            e.Handled = true;
            _host.Send(new JsonObject { ["type"] = "focus-out", ["tab"] = Id });
        };
    }

    void Publish()
    {
        if (Closed || Controller is null) return;
        var core = Controller.CoreWebView2;
        _host.Send(new JsonObject
        {
            ["type"] = "state", ["tab"] = Id, ["url"] = core.Source, ["title"] = core.DocumentTitle,
            ["back"] = core.CanGoBack, ["forward"] = core.CanGoForward, ["loading"] = _loading, ["readable"] = _readable,
        });
    }

    void SendIcon(string png) => _host.Send(new JsonObject { ["type"] = "icon", ["tab"] = Id, ["png"] = png });

    // Reuse Edge's decoded icon. Never fetch a site's resources in the Jarvis renderer.
    async Task UpdateIcon(CoreWebView2 core)
    {
        var revision = ++_iconRevision;
        try
        {
            using var stream = await core.GetFaviconAsync(CoreWebView2FaviconImageFormat.Png);
            if (stream is null || stream.Length is <= 0 or > 16384) return;
            var bytes = new byte[stream.Length];
            await stream.ReadExactlyAsync(bytes);
            if (!Closed && revision == _iconRevision) SendIcon(Convert.ToBase64String(bytes));
        }
        catch (Exception) { /* A missing icon or a closed tab keeps the default globe. */ }
    }

    public Task<bool> Navigate(string url)
    {
        var core = Core;
        _expected?.Done.TrySetResult(false);
        var done = new TaskCompletionSource<bool>();
        _expected = (0, done);
        try
        {
            core.Navigate(url);
        }
        catch
        {
            if (_expected is { } current && current.Done == done) _expected = null;
            throw;
        }
        return done.Task;
    }

    /// The bounds are physical pixels of the Electron window's client area. Electron works them out, because its
    /// scale includes the Windows text size, which the screen's DPI does not.
    public void Show(int x, int y, int width, int height)
    {
        if (Controller is null) return;
        var next = new System.Drawing.Rectangle(x, y, width, height);
        if (_visible)
        {
            if (!_hasBounds || _bounds != next)
            {
                uint flags = Native.NoActivate | Native.NoZOrder;
                if (_hasBounds && _bounds.X == x && _bounds.Y == y) flags |= Native.NoMove;
                if (_hasBounds && _bounds.Width == width && _bounds.Height == height) flags |= Native.NoSize;
                Native.SetWindowPos(Window.Handle, IntPtr.Zero, x, y, width, height, flags);
                if (!_hasBounds || _bounds.Width != width || _bounds.Height != height)
                    Controller.Bounds = new System.Drawing.Rectangle(0, 0, width, height);
                _bounds = next;
                _hasBounds = true;
            }
            Controller.NotifyParentWindowPositionChanged();
            return;
        }
        if (!_hasBounds || _bounds != next)
        {
            Native.SetWindowPos(Window.Handle, IntPtr.Zero, x, y, width, height, Native.NoActivate | Native.NoZOrder);
            if (!_hasBounds || _bounds.Width != width || _bounds.Height != height)
                Controller.Bounds = new System.Drawing.Rectangle(0, 0, width, height);
            _bounds = next;
            _hasBounds = true;
        }
        Controller.IsVisible = true;
        Native.SetWindowPos(Window.Handle, Native.Top, 0, 0, 0, 0, Native.NoActivate | Native.NoMove | Native.NoSize | Native.ShowWindowFlag);
        _visible = true;
        Controller.NotifyParentWindowPositionChanged();
    }

    public void Hide()
    {
        if (!_visible) return;
        _visible = false;
        if (Controller is not null) Controller.IsVisible = false;
        Native.ShowWindow(Window.Handle, Native.Hidden);
    }

    /// Runs Jarvis's reading script in an isolated world, so the page cannot see or change it. The world keeps its
    /// name within a document, so a reading receipt stored by one call is there for the next.
    public async Task<JsonNode?> EvaluateAsync(string script)
    {
        var core = Core;
        var tree = JsonNode.Parse(await core.CallDevToolsProtocolMethodAsync("Page.getFrameTree", "{}"));
        var frame = tree?["frameTree"]?["frame"]?["id"]?.GetValue<string>() ?? throw new HostError("page");
        var world = JsonNode.Parse(await core.CallDevToolsProtocolMethodAsync("Page.createIsolatedWorld",
            new JsonObject { ["frameId"] = frame, ["worldName"] = "jarvis-reading", ["grantUniveralAccess"] = false }.ToJsonString()));
        var context = world?["executionContextId"]?.GetValue<int>() ?? throw new HostError("page");
        var result = JsonNode.Parse(await core.CallDevToolsProtocolMethodAsync("Runtime.evaluate",
            new JsonObject { ["expression"] = script, ["contextId"] = context, ["returnByValue"] = true, ["awaitPromise"] = true }.ToJsonString()));
        if (result?["exceptionDetails"] is not null) throw new HostError("script");
        return result?["result"]?["value"]?.DeepClone();
    }

    /// Real input for a tab the owner shared with Jarvis: a click at a point, text at the focus, or one key. The page
    /// gets them as its own trusted events. Which of them Jarvis may send, and where, is decided in the app
    /// (electron/panel-reading.mjs); this is the closed set the helper can carry out.
    public async Task InputAsync(JsonArray events)
    {
        if (events.Count is < 1 or > 8) throw new HostError("input");
        var core = Core;
        Task Send(string method, JsonObject parameters) => core.CallDevToolsProtocolMethodAsync(method, parameters.ToJsonString());
        foreach (var item in events)
        {
            if (item is not JsonObject one) throw new HostError("input");
            switch (Field<string>(one, "kind"))
            {
                case "click":
                {
                    double x = Field<double>(one, "x"), y = Field<double>(one, "y");
                    if (!(x >= 0 && x <= 100000 && y >= 0 && y <= 100000)) throw new HostError("input");
                    await Send("Input.dispatchMouseEvent", new JsonObject { ["type"] = "mouseMoved", ["x"] = x, ["y"] = y });
                    await Send("Input.dispatchMouseEvent", new JsonObject { ["type"] = "mousePressed", ["x"] = x, ["y"] = y, ["button"] = "left", ["buttons"] = 1, ["clickCount"] = 1 });
                    await Send("Input.dispatchMouseEvent", new JsonObject { ["type"] = "mouseReleased", ["x"] = x, ["y"] = y, ["button"] = "left", ["buttons"] = 0, ["clickCount"] = 1 });
                    break;
                }
                case "text":
                {
                    var text = Field<string>(one, "text");
                    if (text.Length is < 1 or > 4096) throw new HostError("input");
                    await Send("Input.insertText", new JsonObject { ["text"] = text });
                    break;
                }
                case "key":
                {
                    string key = Field<string>(one, "key"), code = Field<string>(one, "code");
                    int vk = Field<int>(one, "vk"), modifiers = Field<int>(one, "modifiers");
                    var text = one["text"] is null ? null : Field<string>(one, "text");
                    // Shift (8) and Ctrl (2) only: no Alt and no Windows key.
                    if (key.Length is < 1 or > 16 || code.Length > 16 || vk is < 0 or > 255 || (modifiers & ~10) != 0 || text?.Length > 2) throw new HostError("input");
                    var down = new JsonObject { ["type"] = text is null ? "rawKeyDown" : "keyDown", ["key"] = key, ["code"] = code, ["windowsVirtualKeyCode"] = vk, ["nativeVirtualKeyCode"] = vk, ["modifiers"] = modifiers };
                    if (text is not null) { down["text"] = text; down["unmodifiedText"] = text; }
                    if (one["select"] is JsonValue select && select.TryGetValue<bool>(out var all) && all) down["commands"] = new JsonArray("selectAll");
                    await Send("Input.dispatchKeyEvent", down);
                    await Send("Input.dispatchKeyEvent", new JsonObject { ["type"] = "keyUp", ["key"] = key, ["code"] = code, ["windowsVirtualKeyCode"] = vk, ["nativeVirtualKeyCode"] = vk, ["modifiers"] = modifiers });
                    await Task.Delay(30);
                    break;
                }
                default:
                    throw new HostError("input");
            }
        }
    }

    static T Field<T>(JsonObject message, string key) =>
        message[key] is JsonValue value && value.TryGetValue<T>(out var found) && found is not null ? found : throw new HostError("input");

    public void Close()
    {
        if (Closed) return;
        Closed = true;
        _loading = false;
        _readable = false;
        _visible = false;
        _hasBounds = false;
        _expected?.Done.TrySetResult(false);
        _expected = null;
        try { Controller?.Close(); } catch { }
        try { Window.DestroyHandle(); } catch { }
    }
}

/// A child window of the Electron window; the tab's WebView2 fills it.
sealed class ChildWindow : NativeWindow
{
    const int WS_CHILD = 0x40000000, WS_CLIPCHILDREN = 0x02000000, WS_CLIPSIBLINGS = 0x04000000, WS_EX_NOPARENTNOTIFY = 0x4, WM_SETFOCUS = 0x7, WM_ERASEBKGND = 0x14;
    readonly Tab _tab;

    public ChildWindow(IntPtr parent, Tab tab)
    {
        _tab = tab;
        CreateHandle(new CreateParams
        {
            Parent = parent, Style = WS_CHILD | WS_CLIPCHILDREN | WS_CLIPSIBLINGS, ExStyle = WS_EX_NOPARENTNOTIFY, Width = 1, Height = 1,
        });
    }

    protected override void WndProc(ref Message m)
    {
        // The WebView2 controller fills this child window; suppressing background erase avoids flashes on show or resize.
        if (m.Msg == WM_ERASEBKGND) { m.Result = (IntPtr)1; return; }
        if (m.Msg == WM_SETFOCUS) _tab.Controller?.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
        base.WndProc(ref m);
    }
}

static class Native
{
    public static readonly IntPtr Top = IntPtr.Zero;
    public const uint NoSize = 0x1, NoMove = 0x2, NoZOrder = 0x4, NoActivate = 0x10, ShowWindowFlag = 0x40;
    public const int Hidden = 0;
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr window);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint from, uint to, bool attach);
    [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int command);

}
