using System.Runtime.InteropServices;

namespace Jarvis.PcHost.Core;

// How much Dan himself has used the keyboard and mouse: a number that changes, never what was pressed or where.
// Windows flags what a program sends, Jarvis's own input included, and that is never counted.
public sealed class UserInputCounter
{
    // Tells a mouse Dan moved from one lying still on the desk.
    private const int Jitter = 4;

    // Random, so that a count from before the PC app restarted never matches.
    private long _generation = (long)Random.Shared.Next(1, int.MaxValue) << 20;
    private int _x, _y;

    public long Generation => Interlocked.Read(ref _generation);

    // Where Jarvis puts the pointer, which Windows can report like Dan's own move.
    public void PlacePointer(int x, int y) => (_x, _y) = (x, y);

    // A KBDLLHOOKSTRUCT. Only its flags are read, never the key.
    public void Keyboard(int message, IntPtr data)
    {
        // A key going down, not flagged as injected.
        if (message is 0x100 or 0x104 && (Marshal.ReadInt32(data, 8) & 0x10) == 0) Count();
    }

    // An MSLLHOOKSTRUCT: a move, a button going down or a wheel, not flagged as injected.
    public void Mouse(int message, IntPtr data)
    {
        if (message is not (0x200 or 0x201 or 0x204 or 0x207 or 0x20A or 0x20B or 0x20E) ||
            (Marshal.ReadInt32(data, 12) & 0x3) != 0)
            return;
        var (x, y) = (Marshal.ReadInt32(data, 0), Marshal.ReadInt32(data, 4));
        if (message == 0x200 && Math.Abs(x - _x) <= Jitter && Math.Abs(y - _y) <= Jitter) return;
        PlacePointer(x, y);
        Count();
    }

    private void Count() => Interlocked.Increment(ref _generation);
}
