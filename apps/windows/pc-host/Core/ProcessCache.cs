using System.Collections.Concurrent;

namespace Jarvis.PcHost.Core;

// Names are slow to read, so they are kept while one command polls the windows. Windows reuses process ids, so
// the start time is read every time and a kept name only counts for that same process.
internal sealed class ProcessCache(Func<uint, long> started, Func<uint, (string Name, string AppId, string Path)> read)
{
    // An app can be launching while an earlier one's window is still awaited, and both look at windows.
    private readonly ConcurrentDictionary<(uint Id, long Started), (string Name, string AppId, string Path)> _known = [];

    public void Clear() => _known.Clear();

    public (long Started, string Name, string AppId, string Path) Get(uint processId)
    {
        var start = started(processId);
        if (!_known.TryGetValue((processId, start), out var process))
        {
            process = read(processId);
            if (start != 0) _known[(processId, start)] = process;
        }
        return (start, process.Name, process.AppId, process.Path);
    }
}
