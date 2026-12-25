using System.Runtime.InteropServices;

namespace Jarvis.PcHost;

/// <summary>
/// The id Windows groups a taskbar button by. A browser gives each web app's windows and shortcut the same one.
/// Empty when none is declared or it cannot be read.
/// </summary>
internal static class WindowsAppIdentity
{
    public static string OfWindow(IntPtr window)
    {
        var interfaceId = typeof(IPropertyStore).GUID;
        return SHGetPropertyStoreForWindow(window, ref interfaceId, out var store) == 0 ? Read(store) : string.Empty;
    }

    public static string OfShortcut(string path)
    {
        var interfaceId = typeof(IPropertyStore).GUID;
        return SHGetPropertyStoreFromParsingName(path, IntPtr.Zero, 0, ref interfaceId, out var store) == 0
            ? Read(store)
            : string.Empty;
    }

    private static string Read(IPropertyStore store)
    {
        try
        {
            // PKEY_AppUserModel_ID
            var key = new PropertyKey(new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), 5);
            if (store.GetValue(ref key, out var value) != 0) return string.Empty;
            try
            {
                const ushort text = 31; // VT_LPWSTR
                return value.Type == text ? Marshal.PtrToStringUni(value.Value) ?? string.Empty : string.Empty;
            }
            finally
            {
                _ = PropVariantClear(ref value);
            }
        }
        finally
        {
            _ = Marshal.FinalReleaseComObject(store);
        }
    }

    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IPropertyStore
    {
        [PreserveSig] int GetCount(out uint count);
        [PreserveSig] int GetAt(uint index, out PropertyKey key);
        [PreserveSig] int GetValue(ref PropertyKey key, out PropertyValue value);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyKey(Guid format, uint id)
    {
        public Guid Format = format;
        public uint Id = id;
    }

    // PROPVARIANT
    [StructLayout(LayoutKind.Sequential)]
    private struct PropertyValue
    {
        public ushort Type;
        public ushort Reserved1;
        public ushort Reserved2;
        public ushort Reserved3;
        public IntPtr Value;
        public IntPtr Extra;
    }

    [DllImport("shell32.dll")]
    private static extern int SHGetPropertyStoreForWindow(
        IntPtr window, ref Guid interfaceId, out IPropertyStore store);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHGetPropertyStoreFromParsingName(
        string path, IntPtr bindContext, int flags, ref Guid interfaceId, out IPropertyStore store);

    [DllImport("ole32.dll")]
    private static extern int PropVariantClear(ref PropertyValue value);
}
