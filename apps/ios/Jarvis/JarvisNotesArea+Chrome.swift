import Foundation
import JarvisCore
import SwiftUI

/// The Notes page header. The counts are passive text beside the title, drawn only in the top slot so the shared
/// header's bottom copy (which holds the controls) never repeats them.
struct JarvisNotesPageHeader: View {
    let title: String
    let language: JarvisAppLanguage
    let countsText: String?
    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        HStack(spacing: 0) {
            JarvisPageHeader(title: title, language: language)
            if slot == .top, let countsText {
                JarvisFreshness(state: .live, text: countsText)
                    .padding(.trailing, theme.spacing.large)
                    .accessibilityIdentifier("notes.graph.counts")
            }
        }
    }
}

/// The page header with its menu, the fixed dock (mode switch or search scopes, Search and a separate plus) and the
/// sheets that belong to them.
extension JarvisNotesArea {
    // MARK: Header

    private var scopeLabel: String {
        selectedFolder.isEmpty ? copy[.allFolders] : selectedFolder.replacingOccurrences(of: "/", with: " / ")
    }

    /// The page header is the title (ScreenPhoneNotes), and on Graph the passive item and link counts. Folders are rows on
    /// the list, and everything that can be pressed floats in the bar at the bottom.
    var header: some View {
        JarvisNotesPageHeader(
            title: copy.title(for: selectedTab), language: language,
            countsText: selectedTab == .graph ? graph.map(scopedGraph).map {
                copy.graphCounts(items: $0.nodes.count, links: $0.edges.count)
            } : nil
        )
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
                Picker(copy.scope, selection: $memory.taskScope) {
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

    /// Notes floats Back (inside a folder, bottom-leading) and the round plus (bottom-trailing) as corner overlays above
    /// the bar instead of inside `safeAreaInset(edge: .bottom)`, so rows visible beside `+` or between Back and `+` keep
    /// full hit-testing across the unobstructed width of `notes.scroll`.
    var showsNotesFloatingActions: Bool {
        selectedTab == .notes && !isSearchOpen && !keyboard.isVisible
    }

    /// One floating bar above the navigation: Notes, Tasks and Graph, then Search. Search turns the bar into the field.
    /// The bar goes while the keyboard is up. Its surface is solid, so rows scrolling underneath cannot be read through
    /// it. Tasks keeps its menu in the bar; Graph also has the plus, while Notes floats Back and `+` as corner overlays
    /// above the bar and Tasks leaves the plus to the Tasks page (`showsDockPlus`).
    @ViewBuilder
    var dock: some View {
        Group {
            if isSearchOpen {
                JarvisSearchBar(text: $searchText, placeholder: copy.search, trailingLabel: searchCountLabel) {
                    searchText = ""
                    isSearchOpen = false
                }
                .padding(.horizontal, NoteSpace.s3)
                .padding(.bottom, theme.spacing.small)
                .environment(\.jarvisFloatingBarOpaque, true)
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
                    if selectedTab == .notes {
                        notesLevelButton
                    } else {
                        headerMenu
                    }
                    if showsDockPlus {
                        plusMenu
                    }
                }
                .environment(\.jarvisFloatingBarOpaque, true)
                .padding(.bottom, theme.spacing.small)
            }
        }
    }

    /// Floating folder Back button pinned to the bottom-leading corner above the Notes bar when inside a nested folder.
    var notesFolderBackButton: some View {
        let parent = JarvisNotesPresentation.parentFolder(of: selectedFolder) ?? ""
        let place = parent.isEmpty ? copy.allNotes : (parent.split(separator: "/").last.map(String.init) ?? parent)
        return JarvisIconButton(
            title: copy.backTo(place), systemImage: "chevron.left", identifier: "notes.folder.up", isFloating: true
        ) {
            selectedFolder = parent
        }
        .padding(.leading, theme.spacing.large)
        .padding(.bottom, theme.spacing.small)
    }

    /// Floating New note button pinned to the bottom-trailing corner above the Notes bar.
    var notesNewNoteOverlayButton: some View {
        newNoteButton
            .padding(.trailing, theme.spacing.large)
            .padding(.bottom, theme.spacing.small)
    }

    /// At the top level of Notes, the bar holds Tags (they were a chip before build 191). Inside a folder, Back floats
    /// on the left above the bar so there is no duplicate chevron inside the bar.
    @ViewBuilder
    private var notesLevelButton: some View {
        if selectedFolder.isEmpty, client != nil {
            JarvisFloatingBarButton(title: copy.tagsTitle, systemImage: "tag", identifier: "notes.tags") { sheet = .tags }
        }
    }

    /// The Tasks page owns its own round plus and inline quick add, so only the Graph tab keeps a plus in the dock.
    private var showsDockPlus: Bool { selectedTab == .graph }

    /// New note sits nearest the thumb. Creating from the graph never links the new note to the selected node.
    private var plusMenu: some View {
        JarvisMenuButton(
            title: copy.create, systemImage: "plus", identifier: "notes.plus",
            isDisabled: client == nil || signInUnavailable,
            hint: client == nil ? copy.unavailable : copy.createHint, showsBackground: false
        ) {
            noteButton
            taskButton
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
        case "search": isSearchOpen = true; searchText = "plan"
        case "tasks-search": selectedTab = .tasks; try? await Task.sleep(for: .seconds(1)); isSearchOpen = true
        case "graph-search":
            selectedTab = .graph
            try? await Task.sleep(for: .seconds(1))
            isSearchOpen = true
            searchText = "plan"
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
