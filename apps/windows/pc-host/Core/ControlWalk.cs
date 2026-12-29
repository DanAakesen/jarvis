using System.Windows.Automation;

namespace Jarvis.PcHost.Core;

// Which elements of a window a reading takes in.
internal static class ControlWalk
{
    internal const int MaxElements = 1_000, MaxDepth = 12;

    /// <summary>
    /// False for a window already listed. Under any parent it is the same window: Microsoft's tab proxy lists a .NET
    /// Framework page under every tab that has its title. Elements that are not windows are always taken.
    /// </summary>
    internal static bool FirstListing<T>(T element, Func<T, string?>? window, ISet<string> windows) =>
        window?.Invoke(element) is not { } id || windows.Add(id);

    /// <summary>
    /// Visits everything under the root, breadth first. True only when nothing was left out: nothing beyond the depth,
    /// size or time a reading takes, and nothing gone while it was read.
    /// </summary>
    internal static bool Read<T>(T root, Func<T, T?> firstChild, Func<T, T?> nextSibling, Func<T, bool> visit,
        Func<bool> outOfTime, CancellationToken cancellationToken, Func<T, string?>? window = null,
        Action? repeated = null) where T : class
    {
        var queue = new Queue<(T Element, int Depth)>([(root, 0)]);
        var windows = new HashSet<string>();
        var visited = 0;
        var taken = 0;
        var complete = true;
        while (queue.Count > 0 && visited < MaxElements && !outOfTime())
        {
            cancellationToken.ThrowIfCancellationRequested();
            var (element, depth) = queue.Dequeue();
            visited++;
            if (depth >= MaxDepth)
            {
                // Its children are never asked for, so the window was not read to the end.
                complete = false;
                continue;
            }
            try
            {
                // Each child is visited as it is reached, in the same order. Stepping through many siblings can use
                // up the time, and waiting for the last one would then take in none of them.
                var child = firstChild(element);
                while (child is not null && taken < MaxElements - 1 && !outOfTime())
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!FirstListing(child, window, windows)) repeated?.Invoke();
                    else
                    {
                        taken++;
                        try
                        {
                            if (!visit(child)) complete = false;
                            queue.Enqueue((child, depth + 1));
                        }
                        catch (ElementNotAvailableException)
                        {
                            complete = false;
                        }
                    }
                    child = nextSibling(child);
                }
                complete &= child is null;
            }
            catch (ElementNotAvailableException)
            {
                complete = false;
            }
        }
        return complete && queue.Count == 0;
    }

    /// <summary>
    /// The element a lookup by id may use in place of a reading: the only one with the id, and one the reading would
    /// have taken in, so a control at most <see cref="MaxDepth"/> levels below the root. Otherwise null.
    /// </summary>
    internal static T? OnlyReadable<T>(IReadOnlyList<T> matches, T root, Func<T, bool> isControl, Func<T, T?> parent,
        Func<T, T, bool> same) where T : class
    {
        if (matches is not [var only] || !isControl(only)) return null;
        var below = only;
        for (var depth = 1; depth <= MaxDepth; depth++)
        {
            if (parent(below) is not { } above) return null;
            if (same(above, root)) return only;
            below = above;
        }
        return null;
    }
}
