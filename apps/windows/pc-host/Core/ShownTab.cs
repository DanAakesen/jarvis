namespace Jarvis.PcHost.Core;

internal enum TabElement
{
    Other,
    Document,
    TabList,
    Tab,
}

internal interface ITabbedWindow<T>
{
    // Chrome, Edge and the apps built like them.
    bool IsChromium { get; }
    string Title { get; }
    bool OutOfTime { get; }
    IEnumerable<T> Children(T element);
    TabElement Kind(T element);
    bool IsSelected(T element);
    // Reads which items a tab list itself says are selected; null where it cannot say. Some give the selected tab
    // no place among their children, such as .NET Windows Forms.
    Func<string>? Selection(T tabList) => null;
    // Tab controls that are windows of their own, at any depth. Some apps list a page only inside its tab, where the
    // search does not go, such as .NET Framework. Not all when they could not be found in time.
    (IEnumerable<T> Lists, bool All) TabListWindows(CancellationToken cancellationToken) => ([], true);
    // The tab controls on the page inside a shown tab of a list, where the page is no window, such as WPF's.
    (IEnumerable<T> Lists, bool All) TabListsIn(T tabList, T tab, CancellationToken cancellationToken) => ([], true);
    string Identify(T element);
}

// Another tab keeps the window's handle and can keep its title, so what shows is held until the input.
internal static class ShownTab
{
    private const int MaxSearched = 500;

    // The returned check is false once something else shows. Null when the window has no tabs.
    public static Func<bool>? Hold<T>(ITabbedWindow<T> window, T root, CancellationToken cancellationToken)
    {
        // Chromium keeps the shown tab's page apart from its tab strip and identifies each tab's page, so the page
        // is found and checked at the same cost for any number of tabs. The strip leaves out tabs that do not fit,
        // which can be the shown one.
        if (window.IsChromium)
        {
            var pages = Search(window, root, readTabLists: false, cancellationToken).Pages;
            if (pages.Count > 0) return HoldPages(window, pages);
        }
        // Chromium prepares a page for reading on first use, so this second search can find it.
        var found = Search(window, root, readTabLists: true, cancellationToken);
        return window.IsChromium && found.Pages.Count > 0
            ? HoldPages(window, found.Pages)
            : HoldSelection(window, found.Tabs, found.Lists, found.Partial);
    }

    private static (List<(T Element, bool Selected)> Tabs, List<(Func<string> Read, string Held)> Lists,
        List<(T Page, T Parent, string Id)> Pages, bool Partial)
        Search<T>(ITabbedWindow<T> window, T root, bool readTabLists, CancellationToken cancellationToken)
    {
        var tabs = new List<(T, bool)>();
        var lists = new List<(Func<string>, string)>();
        var pages = new List<(T, T, string)>();
        var queue = new Queue<(T Element, T Parent, int Depth)>([(root, root, 0)]);
        var queued = 1;
        var partial = false;
        var listed = new HashSet<string>();
        // These need no search, so they are held also when it runs out of time.
        if (readTabLists)
        {
            try
            {
                var (windows, all) = window.TabListWindows(cancellationToken);
                partial |= !all;
                foreach (var tabList in windows) AddSelection(window, tabList, lists, listed, cancellationToken);
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                // What the search reaches is still held.
            }
        }
        while (queue.TryDequeue(out var item))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (window.OutOfTime) return (tabs, lists, pages, true);
            try
            {
                var kind = window.Kind(item.Element);
                if (kind == TabElement.Tab)
                {
                    var selected = window.IsSelected(item.Element);
                    tabs.Add((item.Element, selected));
                    // The page the shown tab has inside it can hold tabs of its own, where the search does not go.
                    if (selected && readTabLists)
                    {
                        var (inside, all) = window.TabListsIn(item.Parent, item.Element, cancellationToken);
                        partial |= !all;
                        foreach (var tabList in inside)
                            AddSelection(window, tabList, lists, listed, cancellationToken);
                    }
                }
                else if (kind == TabElement.Document)
                {
                    // Directly under the window are the documents of tabs that are not showing.
                    if (item.Depth > 1) pages.Add((item.Element, item.Parent, window.Identify(item.Element)));
                }
                else if (kind != TabElement.TabList || readTabLists)
                {
                    if (kind == TabElement.TabList)
                        AddSelection(window, item.Element, lists, listed, cancellationToken);
                    foreach (var child in window.Children(item.Element))
                    {
                        if (queued == MaxSearched || window.OutOfTime)
                        {
                            partial = true;
                            break;
                        }
                        queue.Enqueue((child, item.Element, item.Depth + 1));
                        queued++;
                    }
                }
            }
            catch (Exception exception) when (exception is not OperationCanceledException)
            {
                // An element that vanished during the search has nothing to hold.
            }
        }
        return (tabs, lists, pages, partial);
    }

    private static void AddSelection<T>(ITabbedWindow<T> window, T tabList,
        List<(Func<string> Read, string Held)> lists, ISet<string> listed, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            var id = window.Identify(tabList);
            if (listed.Contains(id) || window.Selection(tabList) is not { } read) return;
            lists.Add((read, read()));
            // Only a list that was read counts, so one that failed is tried again where it is met again.
            listed.Add(id);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            // The tabs under a list that cannot say are still read.
        }
    }

    private static Func<bool> HoldPages<T>(ITabbedWindow<T> window, List<(T Page, T Parent, string Id)> pages)
    {
        // Tabs that were never prepared for reading share one empty page, so then the title is held as well.
        var title = pages.TrueForAll(page => HasContent(window, page.Page)) ? null : window.Title;
        return () =>
        {
            try
            {
                return Titled(window, title) && pages.TrueForAll(page => window.Children(page.Parent).Any(child =>
                    window.Kind(child) == TabElement.Document && window.Identify(child) == page.Id));
            }
            catch
            {
                return false;
            }
        };
    }

    private static bool Titled<T>(ITabbedWindow<T> window, string? title)
    {
        try
        {
            return title is null || window.Title == title;
        }
        catch
        {
            return false;
        }
    }

    private static bool HasContent<T>(ITabbedWindow<T> window, T page)
    {
        try
        {
            return window.Children(page).Any();
        }
        catch
        {
            return false;
        }
    }

    // A switch unselects the tab that was showing, and adding another to a multi-selection shows the added one.
    private static Func<bool>? HoldSelection<T>(ITabbedWindow<T> window, List<(T Element, bool Selected)> tabs,
        List<(Func<string> Read, string Held)> lists, bool partial)
    {
        if (tabs.Count == 0 && lists.Count == 0 && !partial) return null;
        // Which tab shows is unknown when some were not read or none of those read says it is selected. The title is
        // what still tells most tabs apart then.
        var title = partial || tabs.Count > 0 && !tabs.Exists(tab => tab.Selected) ? window.Title : null;
        return () => Titled(window, title) && tabs.TrueForAll(tab =>
        {
            try { return window.IsSelected(tab.Element) == tab.Selected; }
            // A tab closed behind the one that shows is gone without changing what shows.
            catch { return !tab.Selected; }
        }) && lists.TrueForAll(list =>
        {
            try { return list.Read() == list.Held; }
            catch { return false; }
        });
    }
}
