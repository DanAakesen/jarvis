using System.Runtime.InteropServices;
using Jarvis.PcHost.Core;

namespace Jarvis.PcHost;

// Low-level hooks are the only report of Dan's input that leaves out what programs send. They have a thread of their
// own, since Windows waits on a hook for every key and mouse event and drops one that is slow.
public sealed class UserInputHook : IDisposable
{
    private readonly Thread _thread;
    private readonly HookProcedure _keyboard, _mouse;
    private readonly ManualResetEventSlim _installed = new();
    private uint _threadId;
    private UserInputCounter? _counter;

    private UserInputHook()
    {
        var counter = new UserInputCounter();
        if (GetCursorPos(out var pointer)) counter.PlacePointer(pointer.X, pointer.Y);
        _keyboard = (code, message, data) =>
        {
            if (code >= 0) counter.Keyboard((int)message, data);
            return CallNextHookEx(IntPtr.Zero, code, message, data);
        };
        _mouse = (code, message, data) =>
        {
            if (code >= 0) counter.Mouse((int)message, data);
            return CallNextHookEx(IntPtr.Zero, code, message, data);
        };
        _thread = new Thread(() =>
        {
            _threadId = GetCurrentThreadId();
            var module = GetModuleHandle(null);
            var keyboard = SetWindowsHookEx(13, _keyboard, module, 0); // WH_KEYBOARD_LL
            var mouse = SetWindowsHookEx(14, _mouse, module, 0); // WH_MOUSE_LL
            if (keyboard != IntPtr.Zero && mouse != IntPtr.Zero) _counter = counter;
            _installed.Set();
            if (_counter is not null) Application.Run();
            if (keyboard != IntPtr.Zero) _ = UnhookWindowsHookEx(keyboard);
            if (mouse != IntPtr.Zero) _ = UnhookWindowsHookEx(mouse);
        })
        {
            IsBackground = true,
            Priority = ThreadPriority.AboveNormal,
        };
        _thread.Start();
        _installed.Wait(TimeSpan.FromSeconds(5));
    }

    // Null when Windows refused a hook: what Jarvis cannot watch, it does not claim to.
    public UserInputCounter? Counter => _counter;

    public static UserInputHook Start() => new();

    public void Dispose()
    {
        if (_threadId != 0) _ = PostThreadMessage(_threadId, 0x0012, IntPtr.Zero, IntPtr.Zero); // WM_QUIT
        _ = _thread.Join(TimeSpan.FromSeconds(2));
        _installed.Dispose();
    }

    private delegate IntPtr HookProcedure(int code, IntPtr message, IntPtr data);

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X, Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int kind, HookProcedure procedure, IntPtr module, uint thread);

    [DllImport("user32.dll")]
    private static extern bool UnhookWindowsHookEx(IntPtr hook);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);

    [DllImport("user32.dll")]
    private static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out Point point);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandle(string? name);
}
