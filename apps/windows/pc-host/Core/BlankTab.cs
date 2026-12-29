using System.Diagnostics;

namespace Jarvis.PcHost.Core;

internal interface IDocumentWindow<T> : ITabbedWindow<T>
{
    // False for what another tab, or a minimized window, keeps out of sight.
    bool IsShown(T element);
    // The tab strip's own "new tab" button.
    bool IsAddTabButton(T element);
    void Press(T element);
    // False also when the text cannot be read.
    bool IsEmpty(T element);
    bool HasFocus(T element);
    // Null when the text cannot be read.
    string? Text(T element);
    // Puts the cursor after the text, where the window allows it.
    void CaretToEnd(T element) { }
    // The id the element has among a snapshot's controls.
    string ControlId(T element);
}

// Supported is false when the window offers no new tab, and then nothing was pressed. StillShown and Editor are
// null unless an empty tab of its own is proven to be the one showing; StillShown turns false once another tab shows.
internal readonly record struct BlankTab(
    bool Supported, string? Id = null, Func<bool>? StillShown = null, BlankEditor? Editor = null);

// The proven tab's editor. StillEmpty and Text read the window again, so they are asked at the input itself.
internal sealed record BlankEditor(
    string ControlId, Func<bool> StillEmpty, Func<bool> HasFocus, Func<string?> Text, Action CaretToEnd);

/// <summary>Gets an empty tab to type into, without ever taking one that was there.</summary>
internal static class BlankTabs
{
    private const int MaxSearched = 500, MaxPolls = 20;

    /// <summary>Presses "new tab" once and waits to see the one unseen tab selected and empty.</summary>
    public static async Task<BlankTab> OpenAsync<T>(Func<IDocumentWindow<T>> open, T root,
        Func<CancellationToken, Task> wait, CancellationToken cancellationToken,
        StoppableReads? reads = null, IntPtr handle = default)
    {
        // A reading waits for the app, so a stop leaves it behind; the button is only ever pressed by this call.
        (IDocumentWindow<T> Window, Reading<T> Reading) Look()
        {
            (IDocumentWindow<T>, Reading<T>) Take()
            {
                var opened = open();
                return (opened, Read(opened, root, cancellationToken));
            }
            return reads is null ? Take() : reads.Run(handle, Take, cancellationToken);
        }

        var (window, before) = Look();
        // A partial reading says nothing: tabs not read could later pass for new ones, or be missed altogether.
        if (!before.Complete) return new(true);
        if (before.Tabs.Count == 0 || before.AddButtons is not [var add]) return new(false);

        cancellationToken.ThrowIfCancellationRequested();
        window.Press(add);
        var known = before.Tabs.Select(tab => tab.Id).ToHashSet();
        var pressed = Stopwatch.StartNew();
        // Also limited by time, so that slow readings cannot outlast the command.
        for (var poll = 0; poll < MaxPolls && pressed.Elapsed < TimeSpan.FromSeconds(2); poll++)
        {
            await wait(cancellationToken).ConfigureAwait(false);
            // A new reading each time: each one has its own time limit.
            (window, var now) = Look();
            // More than one unseen tab, such as a late restore, leaves it open which one is ours.
            if (now is { Complete: true, Blank: true, Editor: { } editor } &&
                now.Tabs.Where(tab => !known.Contains(tab.Id)).ToArray() is [{ Selected: true } added] &&
                now.Tabs.Count(tab => tab.Selected) == 1)
                return Proven(open, window, root, added, editor);
        }

        return new(true);
    }

    private static BlankTab Proven<T>(Func<IDocumentWindow<T>> open, IDocumentWindow<T> window, T root,
        (T Element, string Id, bool Selected) tab, T editor)
    {
        var editorId = window.ControlId(editor);
        // Reads the window again, and asks only while the proven tab is shown with its own editor.
        bool Shows(Func<IDocumentWindow<T>, T, bool, bool> check) => Holds(() =>
        {
            var current = open();
            return Read(current, root, default) is { Complete: true, Editor: { } now } reading &&
                current.ControlId(now) == editorId &&
                reading.Tabs.Where(other => other.Selected).ToArray() is [var shown] && shown.Id == tab.Id &&
                check(current, now, reading.Blank);
        });
        return new(true, tab.Id, () => Holds(() => window.IsSelected(tab.Element)), new(editorId,
            StillEmpty: () => Shows((_, _, blank) => blank),
            HasFocus: () => Holds(() => window.HasFocus(editor)),
            Text: () =>
            {
                string? text = null;
                return Shows((current, now, _) => (text = current.Text(now)) is not null) ? text : null;
            },
            CaretToEnd: () => Holds(() =>
            {
                window.CaretToEnd(editor);
                return true;
            })));
    }

    // An element that is gone or cannot be read proves nothing.
    private static bool Holds(Func<bool> check)
    {
        try { return check(); }
        catch { return false; }
    }

    private static Reading<T> Read<T>(IDocumentWindow<T> window, T root, CancellationToken cancellationToken)
    {
        var reading = new Reading<T>();
        var queue = new Queue<T>([root]);
        var queued = 1;
        var documents = new List<T>();
        while (queue.TryDequeue(out var element))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (window.OutOfTime) return reading;
            try
            {
                var kind = window.Kind(element);
                if (kind == TabElement.Tab)
                    reading.Tabs.Add((element, window.Identify(element), window.IsSelected(element)));
                else if (kind == TabElement.Document)
                {
                    if (window.IsShown(element)) documents.Add(element);
                }
                else if (window.IsAddTabButton(element)) reading.AddButtons.Add(element);
                else
                {
                    foreach (var child in window.Children(element))
                    {
                        if (queued == MaxSearched || window.OutOfTime) return reading;
                        queue.Enqueue(child);
                        queued++;
                    }
                }
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                return reading;
            }
        }

        try
        {
            if (documents is [var editor])
            {
                reading.Editor = editor;
                reading.Blank = window.IsEmpty(editor);
            }
        }
        catch (Exception exception) when (exception is not OperationCanceledException) { }
        reading.Complete = true;
        return reading;
    }

    private sealed class Reading<T>
    {
        public List<(T Element, string Id, bool Selected)> Tabs { get; } = [];
        public List<T> AddButtons { get; } = [];
        // The one editor in sight, and whether it is empty.
        public T? Editor { get; set; }
        public bool Blank { get; set; }
        public bool Complete { get; set; }
    }
}
