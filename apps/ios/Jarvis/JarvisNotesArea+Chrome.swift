import Foundation
import JarvisCore
import SwiftUI

private enum JarvisNotesChromeLayout {
    static func pageBackground(theme: JarvisSwiftUITheme, colorScheme: ColorScheme) -> Color {
        colorScheme == .dark ? theme.colors.pageDark : theme.colors.pageLight
    }
    /// Lets scrolling note rows pass beneath the dock's fading readability backdrop.
    static func dockFadeTopExtension(_ theme: JarvisSwiftUITheme) -> CGFloat {
        -56 * theme.spacing.medium / JarvisSwiftUITheme.baseline.spacing.medium
    }
}

/// The page header with its menu, the fixed dock (mode switch or search scopes, Search and a separate plus) and the
/// sheets that belong to them.
extension JarvisNotesArea {
    // MARK: Header

    private var scopeLabel: String {
        selectedFolder.isEmpty ? copy[.allFolders] : selectedFolder.replacingOccurrences(of: "/", with: " / ")
    }

    /// The page header is only the title (ScreenPhoneNotes). Folders are the chips on the list, and everything that can
    /// be pressed floats in the bar at the bottom.
    var header: some View {
        JarvisPageHeader(title: copy.title(for: selectedTab), language: language)
    }

    @ViewBuilder
    var headerMenu: some View {
        switch selectedTab {
        case .notes:
            EmptyView()
        case .tasks:
            JarvisMenuButton(
                title: copy[.more], systemImage: "ellipsis", identifier: "notes.more", isDisabled: client == nil,
                showsBackground: false
            ) {
                Picker(copy[.sortBy], selection: Binding(get: { taskSort }, set: { mode in
                    Task { await preferences.change(.init(.taskSort, value: mode.rawValue), client: client) }
                })) {
                    Text(copy[.sortDue]).tag(JarvisTaskSort.due)
                    Text(copy[.sortPriority]).tag(JarvisTaskSort.priority)
                }
                Button { sheet = .reorderTaskPins } label: { Label(copy[.reorderPins], systemImage: "arrow.up.arrow.down") }
                    .disabled(taskPinItems.count < 2)
                Picker(copy.scope, selection: $taskScope) {
                    Text(copy[.allTasks]).tag(JarvisTaskScopeFilter.all)
                    Text(copy.work).tag(JarvisTaskScopeFilter.work)
                    Text(copy.personal).tag(JarvisTaskScopeFilter.personal)
                }
            }
        case .graph:
            JarvisMenuButton(
                title: copy[.more], systemImage: "ellipsis", identifier: "notes.more", isDisabled: client == nil,
                showsBackground: false
            ) {
                Button { sheet = .folderScope } label: {
                    Label("\(copy[.folderScope]): \(scopeLabel)", systemImage: "folder")
                }
                Button { sheet = .graphList } label: { Label(copy[.list], systemImage: "list.bullet") }
                    .disabled(graph == nil)
                Button { graphSearch = nil; searchText = ""; graphResetVersion += 1 } label: {
                    Label(copy[.recenter], systemImage: "scope")
                }
            }
        }
    }

    // MARK: Floating bar

    /// "N matches" for a finished Graph search; nothing while it loads, fails or belongs to an older query.
    private var searchCountLabel: String? {
        guard selectedTab == .graph, isSearching, !searchLoading, searchError == nil,
              searchContext == currentSearchContext, let hits = graphSearch?.hits else { return nil }
        return copy.graphMatches(hits.count)
    }

    /// One floating bar above the navigation: Notes, Tasks and Graph, then Search. Search turns the bar into the field.
    /// The bar goes while the keyboard is up. Tasks and Graph keep their menus inside it.
    @ViewBuilder
    var dock: some View {
        if isSearchOpen {
            JarvisSearchBar(text: $searchText, placeholder: copy.search, trailingLabel: searchCountLabel) {
                searchText = ""
                isSearchOpen = false
            }
            .padding(.horizontal, NoteSpace.s3)
            .padding(.bottom, theme.spacing.small)
        } else if !keyboard.isVisible {
            JarvisFloatingBar(isHug: true, showsSearch: false) {
                JarvisFloatingBarTabs(
                    title: copy.title,
                    items: JarvisNotesTab.allCases.map {
                        JarvisTabItem(tag: $0, title: copy.title(for: $0), identifier: "notes.tab.\($0.rawValue)")
                    },
                    selection: $selectedTab, isHug: true
                )
                JarvisFloatingBarSeparator()
                JarvisFloatingBarButton(title: copy.search, systemImage: "magnifyingglass", identifier: "notes.search") {
                    isSearchOpen = true
                }
                if selectedTab != .notes {
                    headerMenu
                    plusMenu
                }
            }
            .padding(.bottom, theme.spacing.small)
        }
    }

    /// New note sits nearest the thumb on Notes and Graph; New task does on Tasks. Creating from the graph never
    /// links the new note to the selected node.
    private var plusMenu: some View {
        JarvisMenuButton(
            title: copy.create, systemImage: "plus", identifier: "notes.plus",
            isDisabled: client == nil || signInUnavailable,
            hint: client == nil ? copy.unavailable : copy.createHint, showsBackground: false
        ) {
            if selectedTab == .tasks {
                taskButton
                noteButton
            } else {
                noteButton
                taskButton
            }
            Button { sheet = .newFolder } label: { Label(copy.newFolderTitle, systemImage: "folder.badge.plus") }
                .accessibilityIdentifier("notes.newFolder")
        }
    }

    private var noteButton: some View {
        Button { startNewNote() } label: {
            Label(copy.newNote, systemImage: "note.text")
        }
        .accessibilityIdentifier("notes.newNote")
    }

    private var taskButton: some View {
        Button { sheet = .newTask } label: { Label(copy.newTask, systemImage: "checklist") }
            .accessibilityIdentifier("notes.newTask")
    }

    // MARK: Graph list

    var graphListSheet: some View {
        let nodes = (graph.map(scopedGraph)?.nodes ?? [])
            .sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
        return JarvisConnectionsSheet(
            copy: copy, title: copy[.graphScopeHeading],
            sections: [JarvisConnectionsSection(title: scopeLabel, nodes: nodes)],
            emptyText: graph == nil ? copy[.graphUnavailable] : copy.emptyGraph,
            showsEmptyForAll: graph != nil && nodes.isEmpty,
            onRetry: graph == nil ? { refreshVersion += 1 } : nil,
            onOpen: { path in
                sheet = nil
                Task { await openNote(path: path) }
            },
            onClose: { sheet = nil }
        )
    }
}

/// Folder scope for browsing and the graph: the same chooser, without creating folders.
struct JarvisFolderScopeSheet: View {
    let client: JarvisNotesClient
    let copy: JarvisNotesCopy
    let initial: String
    let onChoose: (String) -> Void
    @State private var staged: [String] = []

    var body: some View {
        JarvisFolderChooserSheet(
            client: client, copy: copy, initial: initial, stagedFolders: $staged,
            allowsNewFolder: false, onChoose: onChoose
        )
    }
}

#if targetEnvironment(simulator)
/// Simulator-only launch arguments for the CI screenshot captures: `--screenshot-notes-state=<name>` after the
/// navigation fixture (`--ui-test-navigation --screenshot-screen=notes`). Real builds contain none of this.
extension JarvisNotesArea {
    func applyScreenshotState() async {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--screenshot-notes-fixture"), let client {
            // The pins live in the fixture's preferences; read them once so the list shows them on a cold launch.
            try? await Task.sleep(for: .seconds(1))
            await preferences.refresh(client)
        }
        guard let state = arguments.first(where: { $0.hasPrefix("--screenshot-notes-state=") })?
            .dropFirst("--screenshot-notes-state=".count) else { return }
        try? await Task.sleep(for: .seconds(2))
        switch state {
        case "folder": navigateToFolder("Work")
        case "tasks": selectedTab = .tasks
        case "graph": selectedTab = .graph
        case "search": searchText = "plan"
        case "graph-search": selectedTab = .graph; try? await Task.sleep(for: .seconds(1)); searchText = "plan"
        case "pinned":
            await setPinned("Work/Projects/release.md", pinned: true)
            await setPinned("Personal/weekend.md", pinned: true)
        case "reader": await openNote(path: "Personal/weekend.md")
        case "new-note": sheet = .newNote(folder: "Personal", staged: [])
        case "new-task": sheet = .newTask
        case "new-folder": sheet = .newFolder
        case "folder-scope": sheet = .folderScope
        case "graph-list": selectedTab = .graph; try? await Task.sleep(for: .seconds(1)); sheet = .graphList
        case "folders-manual":
            saveFolderOrder(["Work", "Personal", "Attachments"])
        case "folders-reorder":
            saveFolderOrder(["Work", "Personal", "Attachments"])
            try? await Task.sleep(for: .seconds(1))
            sheet = .reorderFolders
        case "pins":
            await setPinned("Work/Projects/release.md", pinned: true)
            await setPinned("Personal/weekend.md", pinned: true)
            sheet = .reorderPins
        case "task-detail":
            selectedTab = .tasks
            try? await Task.sleep(for: .seconds(1.5))
            if let task = taskList?.items.first { sheet = .task(task) }
        case "open": await openNote(path: "Work/Planning agenda.md")
        case "empty": selectedFolder = "Archive"
        case "offline": loadError = copy.offline
        case "failed": loadError = copy.unavailable
        default:
            if state.hasPrefix("note-") { await openNote(path: "Work/Planning agenda.md") }
        }
    }
}
#else
extension JarvisNotesArea {
    func applyScreenshotState() async {}
}
#endif
