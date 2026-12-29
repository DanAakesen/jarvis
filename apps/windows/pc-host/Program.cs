using System.Globalization;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Jarvis.PcHost.Core;

namespace Jarvis.PcHost;

// The part of the Jarvis desktop app that acts on the PC. The executors beside this file started as the PC
// bridge's; this file replaces the bridge's own connection to the backend. The Electron main
// process starts this program and talks to it in JSON lines on stdin and stdout:
//   in   {"type":"command","id","command","arguments"}   one of the 19 PC commands; they take effect in arrival
//                                                        order, except that app opens and web pages start
//                                                        together, and clipboard and volume do not wait for them.
//                                                        "windowIdentity": true asks for window ids in results,
//                                                        "windowOnly": true on a named uia_snapshot for no controls,
//                                                        "userInput": true for a count of Dan's own keyboard and
//                                                        mouse use, and "inputSince": <count> refuses the command
//                                                        with "user_input" once that count has changed
//        {"type":"cancel","id"}                          stops a queued or running command before its next effect
//        {"type":"settings","controlPaused","chrome","wakeWord","wakeWordModelPath"}
//        {"type":"voice_state","active"}                 the wake word listener releases the microphone
//   out  {"id","type":"result","result"} or {"id","type":"error","error"}, with "userInput" when asked for
//        {"type":"state","extension":bool,"wakeWord":bool}
//        {"type":"wake","at":"YYYY-MM-DDTHH:mm:ss.sssZ"}
// Chrome starts the same program as the extension's native-messaging host; then it only relays frames to the
// running app over a named pipe.
static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        if (args.Contains("--native-messaging-host", StringComparer.Ordinal) ||
            args.Any(argument => argument.StartsWith("--parent-window=", StringComparison.Ordinal) ||
                                 argument.StartsWith("chrome-extension://", StringComparison.Ordinal)))
        {
            return NativeMessagingHost.RunAsync().GetAwaiter().GetResult();
        }

        ApplicationConfiguration.Initialize();
        Application.Run(new HostContext());
        return 0;
    }
}

public sealed class CommandRefusedException(string code) : Exception
{
    public string Code { get; } = code;
}

sealed class HostContext : ApplicationContext
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly CancellationTokenSource _stopping = new();
    private readonly Control _dispatcher = new();
    private readonly Stream _output = Console.OpenStandardOutput();
    private readonly SemaphoreSlim _writing = new(1, 1);
    private readonly System.Threading.Channels.Channel<BridgeCommand> _queue =
        System.Threading.Channels.Channel.CreateBounded<BridgeCommand>(16);
    private readonly CommandCancellations _cancellations;
    private readonly NativeMessagingBrowserPort _extension = new();
    private readonly UserInputHook _userInput = UserInputHook.Start();
    private readonly BrowserExecutor _browser;
    private readonly WindowsCommandExecutor _commands;
    private volatile bool _paused, _chrome = true, _wakeWanted;
    private string? _wakeModel;
    private WakeWordListener? _wake;
    private CancellationTokenSource? _wakeStopping;
    private bool _lastExtension, _lastWake;
    private readonly WinEventProc _foregroundChanged;
    private readonly IntPtr _foregroundHook;

    public HostContext()
    {
        _dispatcher.CreateControl();
        _ = _dispatcher.Handle;
        _cancellations = new CommandCancellations(_stopping.Token);
        var keyboard = new KeyboardExecutor(new WindowsKeyboardProvider());
        _browser = new BrowserExecutor(() => _chrome, WindowsCommandExecutor.ReadActiveWindowTitle,
            extensionPort: _extension, keyboardExecutor: keyboard,
            focusedWindow: WindowsCommandExecutor.IdentifyForeground);
        _commands = new WindowsCommandExecutor(keyboard, _dispatcher, _userInput.Counter);
        // Which windows Dan had in front, noted as it happens (EVENT_SYSTEM_FOREGROUND), starting with this one.
        _foregroundChanged = (_, _, window, _, _, _, _) =>
        {
            try { _commands.NoteForeground(window); }
            catch (Exception exception) when (exception is not OutOfMemoryException) { }
        };
        _foregroundHook = SetWinEventHook(3, 3, IntPtr.Zero, _foregroundChanged, 0, 0, 0);
        _commands.NoteForeground(GetForegroundWindow());
        _ = Task.Run(_commands.WarmInstalledApps);
        _ = Task.Run(ReadAsync);
        _ = Task.Run(WorkAsync);
        _ = Task.Run(WatchAsync);
    }

    protected override void ExitThreadCore()
    {
        _stopping.Cancel();
        _wakeStopping?.Cancel();
        try { _extension.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(1)); } catch { }
        if (_foregroundHook != IntPtr.Zero) _ = UnhookWinEvent(_foregroundHook);
        _browser.Dispose();
        _userInput.Dispose();
        _dispatcher.Dispose();
        base.ExitThreadCore();
    }

    private delegate void WinEventProc(
        IntPtr hook, uint eventType, IntPtr window, int objectId, int childId, uint thread, uint time);

    [DllImport("user32.dll")]
    private static extern IntPtr SetWinEventHook(uint eventMin, uint eventMax, IntPtr module, WinEventProc callback,
        uint processId, uint threadId, uint flags);

    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hook);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    // The app closing its end of stdin is the signal to stop: this program never outlives the app.
    private async Task ReadAsync()
    {
        try
        {
            using var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            while (await reader.ReadLineAsync(_stopping.Token).ConfigureAwait(false) is { } line)
            {
                if (line.Length is 0 or > BridgeProtocol.MaxMessageBytes) continue;
                try { Handle(line); }
                catch (JsonException) { }
                catch (InvalidOperationException) { }
                catch (KeyNotFoundException) { }
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
        finally
        {
            try { _dispatcher.BeginInvoke(ExitThread); } catch { Environment.Exit(0); }
        }
    }

    private void Handle(string line)
    {
        using var document = JsonDocument.Parse(line);
        var root = document.RootElement;
        switch (root.GetProperty("type").GetString())
        {
            case "command":
                var command = JsonSerializer.Deserialize<BridgeCommand>(line, Json);
                if (command is null || !Guid.TryParse(command.Id, out _)) return;
                if (!_cancellations.Add(command.Id)) return;
                if (!_queue.Writer.TryWrite(command))
                {
                    _cancellations.Remove(command.Id);
                    _ = WriteAsync(Failure(command.Id, "failed"));
                }
                break;
            case "cancel":
                if (root.GetProperty("id").GetString() is { } id) _cancellations.Cancel(id);
                break;
            case "settings":
                _paused = root.GetProperty("controlPaused").GetBoolean();
                _chrome = root.GetProperty("chrome").GetBoolean();
                _wakeWanted = root.GetProperty("wakeWord").GetBoolean();
                var model = root.TryGetProperty("wakeWordModelPath", out var path) && path.ValueKind == JsonValueKind.String
                    ? path.GetString() : null;
                ApplyWake(model);
                break;
            case "voice_state":
                _wake?.SetVoiceActive(root.GetProperty("active").GetBoolean());
                break;
        }
    }

    // In the order they arrived, so a snapshot is never invalidated by a parallel command. CommandOrder says
    // which few may overlap.
    private async Task WorkAsync()
    {
        var order = new CommandOrder();
        try
        {
            await foreach (var command in _queue.Reader.ReadAllAsync(_stopping.Token).ConfigureAwait(false))
                await order.NextAsync(CommandOrder.LaneFor(command, _chrome && _extension.IsConnected),
                    turn => RunAsync(command, turn)).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { }
    }

    private async Task RunAsync(BridgeCommand command, CommandTurn turn)
    {
        try
        {
            var cancelled = _cancellations.Start(command.Id, TimeSpan.FromSeconds(14));
            if (cancelled.IsCancellationRequested) return;
            BridgeResponse response;
            // Read before the command runs, so that what Dan does during it shows as a change.
            var counted = _commands.UserInputAt(command);
            try
            {
                if (!CommandPolicy.IsValid(command.Command, command.Arguments))
                    throw new CommandRefusedException("not_allowed");
                if (_paused && CommandPolicy.IsControlAction(command.Command))
                    throw new CommandRefusedException("paused");
                object value;
                if (command.Command == "open_url")
                {
                    // Chrome cannot take the foreground from the background; bring it forward.
                    value = await _commands.OpenInBrowserAsync(
                        () => _browser.OpenUrlAsync(command.Arguments.GetProperty("url").GetString()!,
                            _commands.OpenUrlInDefaultBrowser, cancelled),
                        cancelled, command.TabIdentity, turn with { Paused = () => _paused }, command.InputSince)
                        .ConfigureAwait(false);
                }
                else if (command.Command.StartsWith("browser_", StringComparison.Ordinal))
                {
                    _commands.RequireNoUserInput(command.InputSince);
                    if (!_chrome) throw new CommandRefusedException("browser_off");
                    // Chrome is reached through the extension only; the bridge's debugging-port route is not kept.
                    if (!_extension.IsConnected) throw new CommandRefusedException("not_found");
                    value = await _browser.ExecuteAsync(command, cancelled,
                        () => _commands.RequireNoUserInput(command.InputSince)).ConfigureAwait(false);
                }
                else
                {
                    value = await _commands.ExecuteAsync(command, cancelled, turn with { Paused = () => _paused })
                        .ConfigureAwait(false);
                    if (command.TabIdentity && command.Command is "open_app" or "focus_window")
                        value = await _commands.NameShownTabAsync(value, _browser.ShownTabIdAsync, cancelled)
                            .ConfigureAwait(false);
                }
                response = new BridgeResponse(command.Id, "result", value);
            }
            catch (CommandRefusedException exception) { response = Failure(command.Id, exception.Code); }
            catch (BrowserActionRefusedException exception) { response = Failure(command.Id, exception.Code); }
            catch (UiAutomationRefusedException exception) { response = Failure(command.Id, exception.Code); }
            catch (WindowCaptureRefusedException exception) { response = Failure(command.Id, exception.Code); }
            catch { response = Failure(command.Id, "failed"); }
            await WriteAsync(response with { UserInput = counted }).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { }
        finally { _cancellations.Remove(command.Id); }
    }

    private static BridgeResponse Failure(string id, string code) => new(id, "error", Error: code);

    private void ApplyWake(string? model)
    {
        var usable = !string.IsNullOrWhiteSpace(model) && Path.IsPathFullyQualified(model) &&
                     string.Equals(Path.GetExtension(model), ".table", StringComparison.OrdinalIgnoreCase) &&
                     File.Exists(model) ? model : null;
        if (usable != _wakeModel)
        {
            _wakeStopping?.Cancel();
            _wake = null;
            _wakeModel = usable;
            if (usable is not null)
            {
                try
                {
                    var recognizer = new SpeechKeywordRecognizer(usable);
                    var stopping = CancellationTokenSource.CreateLinkedTokenSource(_stopping.Token);
                    var listener = new WakeWordListener(recognizer, OnWakeAsync, _wakeWanted);
                    _wakeStopping = stopping;
                    _wake = listener;
                    _ = Task.Run(async () =>
                    {
                        try { await listener.RunAsync(stopping.Token).ConfigureAwait(false); }
                        catch (OperationCanceledException) { }
                        finally { await recognizer.DisposeAsync().ConfigureAwait(false); }
                    });
                }
                catch { _wake = null; _wakeModel = null; }
            }
        }
        _wake?.SetEnabled(_wakeWanted);
        _ = ReportAsync(force: true);
    }

    private Task OnWakeAsync(DateTimeOffset at, CancellationToken cancellationToken) =>
        WriteAsync(new
        {
            type = "wake",
            at = at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture),
        });

    // The app reports to the backend whether Chrome's extension is connected and the wake word is listening.
    private async Task WatchAsync()
    {
        try
        {
            await ReportAsync(force: true).ConfigureAwait(false);
            while (!_stopping.IsCancellationRequested)
            {
                await Task.Delay(1000, _stopping.Token).ConfigureAwait(false);
                await ReportAsync(force: false).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) { }
    }

    private Task ReportAsync(bool force)
    {
        var extension = _extension.IsConnected;
        var wake = _wake is not null && _wakeWanted;
        if (!force && extension == _lastExtension && wake == _lastWake) return Task.CompletedTask;
        _lastExtension = extension;
        _lastWake = wake;
        return WriteAsync(new { type = "state", extension, wakeWord = wake });
    }

    private async Task WriteAsync(object message)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(message, Json);
        if (bytes.Length > BridgeProtocol.MaxResponseBytes) return;
        await _writing.WaitAsync().ConfigureAwait(false);
        try
        {
            await _output.WriteAsync(bytes).ConfigureAwait(false);
            _output.WriteByte((byte)'\n');
            await _output.FlushAsync().ConfigureAwait(false);
        }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
        finally { _writing.Release(); }
    }
}
