using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using System.Windows.Automation.Text;
using Jarvis.PcHost.Core;

namespace Jarvis.PcHost;

// Where an edit field sits, in identifiers Windows does not translate.
internal sealed record FieldPlace(string ContainerId, string WindowClass, uint ProcessId, uint OwnerProcessId)
{
    // The name box of a file dialog the app owns. It is prefilled to be replaced and holds none of the user's text.
    public bool IsFileNameBox => ContainerId == "FileNameControlHost" && WindowClass == "#32770" &&
        ProcessId != 0 && OwnerProcessId == ProcessId;
}

public sealed class WindowsUiAutomationProvider : IUiAutomationProvider
{
    // Keep extra cross-process state queries out of ordinary PC commands.
    internal bool ObserveCheckedState { get; init; }
    // Looks at the app before input, where a stop can leave them behind.
    internal StoppableReads Reads { get; init; } = new();
    private readonly BoundedCall _search = new();
    private static readonly TimeSpan ObservationLimit = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan TabSearchLimit = TimeSpan.FromMilliseconds(500);
    private static readonly TreeWalker Walker = TreeWalker.ControlViewWalker;
    // Fetched in the one call that reaches an element. Asked one by one, a busy window runs out of the reading's time.
    private static readonly CacheRequest ControlFacts = Fetching(
        [AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.IsEnabledProperty,
            AutomationElement.IsOffscreenProperty, AutomationElement.IsPasswordProperty, ValuePattern.IsReadOnlyProperty,
            AutomationElement.NativeWindowHandleProperty, AutomationElement.RuntimeIdProperty],
        [InvokePattern.Pattern, TogglePattern.Pattern, SelectionItemPattern.Pattern, ValuePattern.Pattern,
            ScrollPattern.Pattern]);
    private static readonly CacheRequest TabFacts = Fetching(
        [AutomationElement.ControlTypeProperty, AutomationElement.AutomationIdProperty,
            AutomationElement.IsOffscreenProperty, AutomationElement.NativeWindowHandleProperty,
            AutomationElement.RuntimeIdProperty], []);
    // Holds taken for pictures and readings share it, and each window has at most one query out.
    private static readonly BoundedCall TabQueries = new();

    // A window's own element is identified by that window's handle. Its fragments carry more than the handle.
    private static string? OwnWindow(AutomationElement element) =>
        element.GetCachedPropertyValue(AutomationElement.NativeWindowHandleProperty) is int handle and not 0 &&
        element.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty) is int[] { Length: 2 } id && id[1] == handle
            ? string.Join('.', id)
            : null;

    private static CacheRequest Fetching(AutomationProperty[] properties, AutomationPattern[] patterns)
    {
        var request = new CacheRequest();
        foreach (var property in properties) request.Add(property);
        foreach (var pattern in patterns) request.Add(pattern);
        return request;
    }

    public static bool IsSensitiveControlFocused()
    {
        try
        {
            var focused = AutomationElement.FocusedElement;
            return focused is null ||
                UiAutomationPolicy.IsSensitiveFocusedControl(focused.Current.IsPassword, focused.Current.Name);
        }
        catch
        {
            return true;
        }
    }

    public IntPtr FrontWindow => GetForegroundWindow();

    public UiAutomationView? Observe(CancellationToken cancellationToken) => Read(cancellationToken, holdTabs: false);

    public UiAutomationView? ObserveForInput(CancellationToken cancellationToken) =>
        Read(cancellationToken, holdTabs: true);

    internal static Func<bool>? HoldShownTab(IntPtr window, CancellationToken cancellationToken)
    {
        try
        {
            return HoldShownTab(AutomationElement.FromHandle(window), cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            // A window UI Automation cannot read can still be pictured and clicked.
            return null;
        }
    }

    private static Func<bool>? HoldShownTab(AutomationElement window, CancellationToken cancellationToken) =>
        ShownTab.Hold(new TabbedWindow(window), window, cancellationToken);

    internal static async Task<BlankTab> OpenBlankTabAsync(
        IntPtr window, StoppableReads reads, CancellationToken cancellationToken)
    {
        try
        {
            var root = reads.Run(window, () => AutomationElement.FromHandle(window), cancellationToken);
            return await BlankTabs.OpenAsync(() => new TabbedWindow(root), root,
                token => Task.Delay(TimeSpan.FromMilliseconds(100), token), cancellationToken, reads, window)
                .ConfigureAwait(false);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            // Whether the button was pressed is unknown, so nothing else is tried.
            return new(true);
        }
    }

    private sealed class TabbedWindow(AutomationElement window) : IDocumentWindow<AutomationElement>
    {
        private readonly Stopwatch _started = Stopwatch.StartNew();

        // Only the root was not reached through Children, so it has nothing fetched.
        private AutomationElement.AutomationElementInformation Facts(AutomationElement element) =>
            ReferenceEquals(element, window) ? element.Current : element.Cached;

        public bool IsShown(AutomationElement element) => !Facts(element).IsOffscreen;

        // The automation id of a XAML tab strip's button, which unlike its name is the same in every language.
        public bool IsAddTabButton(AutomationElement element) =>
            Facts(element).ControlType == ControlType.Button && Facts(element).AutomationId == "AddButton";

        public void Press(AutomationElement element) =>
            ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke();

        public bool IsEmpty(AutomationElement element) => IsEmptyEditor(element);

        public bool HasFocus(AutomationElement element) => element.Current.HasKeyboardFocus;

        public string? Text(AutomationElement element)
        {
            if (element.TryGetCurrentPattern(TextPattern.Pattern, out var text))
                return ((TextPattern)text).DocumentRange.GetText(-1);
            return element.TryGetCurrentPattern(ValuePattern.Pattern, out var value)
                ? ((ValuePattern)value).Current.Value
                : null;
        }

        public void CaretToEnd(AutomationElement element)
        {
            if (!element.TryGetCurrentPattern(TextPattern.Pattern, out var text)) return;
            var end = ((TextPattern)text).DocumentRange.Clone();
            end.MoveEndpointByRange(TextPatternRangeEndpoint.Start, end, TextPatternRangeEndpoint.End);
            end.Select();
        }

        public string ControlId(AutomationElement element) => ControlIdOf(element);

        public bool IsChromium => window.Current.ClassName.StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal);
        public string Title => window.Current.Name;
        public bool OutOfTime => _started.Elapsed >= TabSearchLimit;

        // Not limited by the search's time: the check before input reads the same children later.
        public IEnumerable<AutomationElement> Children(AutomationElement element)
        {
            for (var child = Walker.GetFirstChild(element, TabFacts); child is not null;
                 child = Walker.GetNextSibling(child, TabFacts))
                yield return child;
        }

        public TabElement Kind(AutomationElement element)
        {
            var type = Facts(element).ControlType;
            if (type == ControlType.Document) return TabElement.Document;
            if (type == ControlType.Tab) return TabElement.TabList;
            return type == ControlType.TabItem ? TabElement.Tab : TabElement.Other;
        }

        public bool IsSelected(AutomationElement element) =>
            element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var selection) &&
            ((SelectionItemPattern)selection).Current.IsSelected;

        public Func<string>? Selection(AutomationElement element)
        {
            if (!element.TryGetCurrentPattern(SelectionPattern.Pattern, out var pattern)) return null;
            var selection = (SelectionPattern)pattern;
            return () => string.Join(',', selection.Current.GetSelection().Select(Identify));
        }

        public string Identify(AutomationElement element) => string.Join('.', element.GetRuntimeId());

        public (IEnumerable<AutomationElement> Lists, bool All) TabListWindows(CancellationToken cancellationToken)
        {
            var (handles, all) = TabWindows(
                new IntPtr(window.Current.NativeWindowHandle), () => OutOfTime, cancellationToken);
            var lists = new List<AutomationElement>();
            foreach (var handle in handles)
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (OutOfTime) return (lists, false);
                try
                {
                    lists.Add(AutomationElement.FromHandle(handle));
                }
                catch (ElementNotAvailableException)
                {
                }
            }
            return (lists, all);
        }

        public (IEnumerable<AutomationElement> Lists, bool All) TabListsIn(
            AutomationElement tabList, AutomationElement tab, CancellationToken cancellationToken)
        {
            // A tab control that is a window has windows for pages, so its pages' tab controls are among the windows.
            if (!ReferenceEquals(tabList, window) && Facts(tabList).ControlType == ControlType.Tab &&
                OwnWindow(tabList) is not null)
                return ([], true);
            var left = TabSearchLimit - _started.Elapsed;
            if (left <= TimeSpan.Zero) return ([], false);
            // One request, which a WPF app answers from within its own process.
            var found = TabQueries.Try(new IntPtr(window.Current.NativeWindowHandle), () => tab.FindAll(
                    TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Tab))
                .Cast<AutomationElement>().ToArray(), left, cancellationToken);
            return found is null ? ([], false) : (found, true);
        }
    }

    /// <summary>
    /// The visible common tab controls inside a window, also under the class names Windows Forms gives them. Only those
    /// in sight: one on a page that is not showing cannot change what shows. Not all when time ran out.
    /// </summary>
    internal static (IReadOnlyList<IntPtr> Handles, bool All) TabWindows(
        IntPtr root, Func<bool> outOfTime, CancellationToken cancellationToken)
    {
        // Without a window of its own, zero would list every window on the desktop.
        if (root == IntPtr.Zero) return ([], true);
        var found = new List<IntPtr>();
        var name = new StringBuilder(128);
        var all = true;
        _ = EnumChildWindows(root, (child, _) =>
        {
            if (cancellationToken.IsCancellationRequested || outOfTime()) return all = false;
            if (GetClassName(child, name, name.Capacity) > 0 &&
                name.ToString().Contains("SysTabControl32", StringComparison.Ordinal) && IsWindowVisible(child))
                found.Add(child);
            return true;
        }, IntPtr.Zero);
        cancellationToken.ThrowIfCancellationRequested();
        return (found, all);
    }

    private UiAutomationView? Read(CancellationToken cancellationToken, bool holdTabs)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var handle = GetForegroundWindow();
        return handle == IntPtr.Zero ? null : Read(handle, cancellationToken, holdTabs);
    }

    internal UiAutomationView Read(IntPtr handle, CancellationToken cancellationToken, bool holdTabs)
    {
        var root = AutomationElement.FromHandle(handle);
        var application = ApplicationOf(root);
        // Held before the controls are read, so a tab switch during the reading fails the check as well.
        var sameTabs = holdTabs ? HoldShownTab(root, cancellationToken) : null;
        var started = Stopwatch.StartNew();
        var controls = new List<UiAutomationControl>();
        var repeats = false;
        var complete = ControlWalk.Read(root,
            element => Walker.GetFirstChild(element, ControlFacts),
            element => Walker.GetNextSibling(element, ControlFacts),
            element => AddControl(element, controls),
            () => started.Elapsed >= ObservationLimit, cancellationToken, OwnWindow, () => repeats = true);

        return View(handle, application, controls, sameTabs) with { Complete = complete, Repeats = repeats };
    }

    public UiAutomationView? ObserveWindow(CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var handle = GetForegroundWindow();
        return handle == IntPtr.Zero
            ? null
            : View(handle, ApplicationOf(AutomationElement.FromHandle(handle)), [], null);
    }

    public UiAutomationView? ObserveControl(UiAutomationControl control, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var handle = GetForegroundWindow();
        return handle != IntPtr.Zero && control.NativeElement is AutomationElement element
            ? Search(handle, element, cancellationToken)
            : null;
    }

    // The app looks the element up itself, which costs far less than reading every control on the way to it. An app
    // too slow to answer within a reading's time is left to the whole reading, as before.
    internal UiAutomationView? Search(IntPtr handle, AutomationElement element, CancellationToken cancellationToken) =>
        _search.Try(handle, () => Find(handle, element), ObservationLimit, cancellationToken);

    private UiAutomationView? Find(IntPtr handle, AutomationElement element)
    {
        var root = AutomationElement.FromHandle(handle);
        // Every element with the id counts, hidden and disabled ones too.
        var sameId = new PropertyCondition(AutomationElement.RuntimeIdProperty, element.GetRuntimeId());
        AutomationElementCollection matches;
        using (ControlFacts.Activate()) matches = root.FindAll(TreeScope.Descendants, sameId);
        var windows = new HashSet<string>();
        var listed = matches.Cast<AutomationElement>()
            .Where(match => ControlWalk.FirstListing(match, OwnWindow, windows)).ToArray();
        var found = ControlWalk.OnlyReadable(listed, root,
            match => match.Current.IsControlElement, below => Walker.GetParent(below), Automation.Compare);
        var controls = new List<UiAutomationControl>();
        return found is not null && AddControl(found, controls)
            ? View(handle, ApplicationOf(root), controls, null)
            : null;
    }

    private static UiAutomationView View(IntPtr handle, string application,
        IReadOnlyList<UiAutomationControl> controls, Func<bool>? sameTabs) =>
        new(application, handle.ToInt64().ToString(), controls,
            WindowsCommandExecutor.Identify(handle) ?? default, sameTabs);

    private static string ApplicationOf(AutomationElement root)
    {
        var processName = Process.GetProcessById(root.Current.ProcessId).ProcessName.ToLowerInvariant();
        return processName switch
        {
            "code" => "vscode",
            _ => processName,
        };
    }

    public void Act(
        UiAutomationControl control,
        UiAutomationAction action,
        string? value,
        WindowIdentity target,
        CancellationToken cancellationToken,
        Action? stillTargeted = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (control.NativeElement is not AutomationElement element)
            throw new CommandRefusedException("stale");

        // Finding the pattern asks the app, so a stop can leave that question behind. What it returns acts only here.
        var effect = Reads.Run(target.Handle, () => Effect(element, action, value), cancellationToken);
        // Finding the pattern calls into the app, so the window and the cancellation are checked after it.
        InputGuard.Run(target, GetForegroundWindow, WindowsCommandExecutor.Identify, effect, cancellationToken,
            stillTargeted);
    }

    // Looks only; the action it returns is what changes the app.
    private static Action Effect(AutomationElement element, UiAutomationAction action, string? value)
    {
        switch (action)
        {
            case UiAutomationAction.Click:
                if (element.TryGetCurrentPattern(InvokePattern.Pattern, out var invoke))
                    return ((InvokePattern)invoke).Invoke;
                if (element.TryGetCurrentPattern(TogglePattern.Pattern, out var toggle))
                    return ((TogglePattern)toggle).Toggle;
                if (element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var selection))
                    return ((SelectionItemPattern)selection).Select;
                throw new CommandRefusedException("blocked");
            case UiAutomationAction.Type:
                if (value is null || !element.TryGetCurrentPattern(ValuePattern.Pattern, out var pattern))
                    throw new CommandRefusedException("blocked");
                var valuePattern = (ValuePattern)pattern;
                if (valuePattern.Current.IsReadOnly) throw new CommandRefusedException("blocked");
                return () => valuePattern.SetValue(value);
            case UiAutomationAction.ScrollUp:
            case UiAutomationAction.ScrollDown:
                if (!element.TryGetCurrentPattern(ScrollPattern.Pattern, out var scroll))
                    throw new CommandRefusedException("blocked");
                return () => ((ScrollPattern)scroll).ScrollVertical(action == UiAutomationAction.ScrollUp
                    ? ScrollAmount.SmallDecrement
                    : ScrollAmount.SmallIncrement);
            default:
                throw new CommandRefusedException("not_allowed");
        }
    }

    // Do not read out the selected text. Only a collapsed range proves there is a caret.
    private static bool HasCaret(AutomationElement element)
    {
        if (!element.TryGetCurrentPattern(TextPattern.Pattern, out var pattern)) return false;
        var ranges = ((TextPattern)pattern).GetSelection();
        return ranges.Length == 1 && ranges[0].CompareEndpoints(TextPatternRangeEndpoint.Start,
            ranges[0], TextPatternRangeEndpoint.End) == 0;
    }

    public bool HasSelection()
    {
        try
        {
            var focused = AutomationElement.FocusedElement;
            // A file dialog preselects its name box so that typing replaces it.
            return focused is null || (!HasCaret(focused) && PlaceOf(focused)?.IsFileNameBox != true);
        }
        catch (Exception ex) when (ex is InvalidOperationException or ElementNotAvailableException or COMException)
        {
            throw new UiAutomationRefusedException("stale");
        }
    }

    internal static bool MatchesEditor(string expectedHash, Func<bool> focused, Func<bool> caret, Func<string> read)
    {
        if (!focused() || !caret()) return false;
        var text = read();
        if (text.Length is 0 or > 4096) return false;
        var hash = System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(text));
        return string.Equals(Convert.ToHexString(hash), expectedHash, StringComparison.OrdinalIgnoreCase) &&
            caret() && focused();
    }

    // Compare the exact value SetValue would replace. Neither the value nor its digest leaves this process.
    public bool HasExactValue(UiAutomationControl control, string expectedHash)
    {
        try
        {
            if (control.NativeElement is not AutomationElement element ||
                element.Current.ControlType != ControlType.Document ||
                !element.TryGetCurrentPattern(ValuePattern.Pattern, out var value) ||
                ((ValuePattern)value).Current.IsReadOnly) return false;
            return MatchesEditor(expectedHash, () => element.Current.HasKeyboardFocus,
                () => HasCaret(element), () => ((ValuePattern)value).Current.Value);
        }
        catch (Exception ex) when (ex is InvalidOperationException or ElementNotAvailableException or COMException)
        {
            return false;
        }
    }

    public bool HoldsText(UiAutomationControl control)
    {
        if (control.NativeElement is not AutomationElement element) return true;
        var type = element.Current.ControlType;
        // SetValue replaces the entire value of a plain Edit too. Its line breaks are real text.
        if (type == ControlType.Edit)
            return !element.TryGetCurrentPattern(ValuePattern.Pattern, out var value) ||
                HoldsPlainText(((ValuePattern)value).Current.Value, () => PlaceOf(element));
        return type == ControlType.Document && !IsEmptyEditor(element);
    }

    internal static bool HoldsPlainText(string value, Func<FieldPlace?> place) =>
        value.Length != 0 && place()?.IsFileNameBox != true;

    // Null when the place cannot be read, which leaves the field protected.
    private static FieldPlace? PlaceOf(AutomationElement element)
    {
        try
        {
            var current = element.Current;
            if (current.ControlType != ControlType.Edit) return null;
            var window = GetAncestor(current.NativeWindowHandle, 2 /* GA_ROOT */);
            if (window == IntPtr.Zero || Walker.GetParent(element) is not { } container) return null;
            var className = new StringBuilder(64);
            _ = GetClassName(window, className, className.Capacity);
            var owner = GetWindow(window, 4 /* GW_OWNER */);
            return new FieldPlace(container.Current.AutomationId, className.ToString(),
                WindowsCommandExecutor.Identify(window)?.ProcessId ?? 0,
                WindowsCommandExecutor.Identify(owner)?.ProcessId ?? 0);
        }
        catch (Exception ex) when (ex is InvalidOperationException or ElementNotAvailableException or COMException)
        {
            return null;
        }
    }

    private static bool IsEmptyEditor(AutomationElement element)
    {
        // An empty rich text editor still reports its last paragraph mark.
        if (element.TryGetCurrentPattern(TextPattern.Pattern, out var text))
            return ((TextPattern)text).DocumentRange.GetText(3) is "" or "\r" or "\n" or "\r\n";
        return element.TryGetCurrentPattern(ValuePattern.Pattern, out var value) &&
            ((ValuePattern)value).Current.Value.Length == 0;
    }

    // False when the element went away while it was read.
    private bool AddControl(AutomationElement element, ICollection<UiAutomationControl> controls)
    {
        try
        {
            var facts = element.Cached;
            if (!facts.IsEnabled || facts.IsOffscreen) return true;

            var name = new string((facts.Name ?? string.Empty)
                .Where(character => !char.IsControl(character))
                .Take(256)
                .ToArray()).Trim();
            var isPassword = facts.IsPassword;
            var canClick = HasPattern(element, InvokePattern.Pattern) ||
                HasPattern(element, TogglePattern.Pattern) ||
                HasPattern(element, SelectionItemPattern.Pattern);
            var canType = HasWritableValue(element);
            var canScroll = HasPattern(element, ScrollPattern.Pattern);
            if (!canClick && !canType && !canScroll) return true;

            controls.Add(new UiAutomationControl(
                ControlIdOf(element),
                canType && facts.ControlType == ControlType.Document ? "edit" : Role(facts.ControlType),
                name,
                facts.IsEnabled,
                facts.IsOffscreen,
                isPassword || UiAutomationPolicy.IsSensitiveControl(name),
                canClick,
                canType,
                canScroll,
                element,
                ObserveCheckedState && !isPassword ? TryObserveChecked(element, facts.ControlType) : null));
            return true;
        }
        catch (ElementNotAvailableException)
        {
            return false;
        }
    }

    private static bool? TryObserveChecked(AutomationElement element, ControlType controlType)
    {
        try
        {
            if (element.TryGetCurrentPattern(TogglePattern.Pattern, out var toggle))
            {
                return ((TogglePattern)toggle).Current.ToggleState switch
                {
                    ToggleState.On => true,
                    ToggleState.Off => false,
                    _ => null,
                };
            }

            if (controlType == ControlType.RadioButton &&
                element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out var selection))
            {
                return ((SelectionItemPattern)selection).Current.IsSelected;
            }
        }
        catch (ElementNotAvailableException)
        {
        }
        catch (InvalidOperationException)
        {
        }

        return null;
    }

    private static string ControlIdOf(AutomationElement element) => string.Join("-", element.GetRuntimeId());

    private static bool HasPattern(AutomationElement element, AutomationPattern pattern) =>
        element.TryGetCachedPattern(pattern, out _);

    private static bool HasWritableValue(AutomationElement element) =>
        element.TryGetCachedPattern(ValuePattern.Pattern, out var pattern) &&
        !((ValuePattern)pattern).Cached.IsReadOnly;

    private static string Role(ControlType controlType)
    {
        if (controlType == ControlType.Button) return "button";
        if (controlType == ControlType.CheckBox) return "checkbox";
        if (controlType == ControlType.ComboBox) return "combobox";
        if (controlType == ControlType.Edit) return "edit";
        if (controlType == ControlType.ListItem) return "listitem";
        if (controlType == ControlType.MenuItem) return "menuitem";
        if (controlType == ControlType.RadioButton) return "radio";
        if (controlType == ControlType.TabItem) return "tab";
        if (controlType == ControlType.TreeItem) return "treeitem";
        return "control";
    }

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr handle, uint flags);

    [DllImport("user32.dll")]
    private static extern IntPtr GetWindow(IntPtr handle, uint command);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr handle, StringBuilder name, int maxCount);

    private delegate bool ChildWindow(IntPtr handle, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumChildWindows(IntPtr handle, ChildWindow visit, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr handle);
}
