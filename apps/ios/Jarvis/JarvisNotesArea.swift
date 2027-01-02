import Combine
import Foundation
import JarvisCore
import SwiftUI

enum JarvisNotesSearchScope: String, CaseIterable, Identifiable, Sendable {
    case all
    case notes
    case tasks

    var id: String { rawValue }
}

enum JarvisNotesSheet: Identifiable {
    case newNote(folder: String, staged: [String])
    case newTask
    case newFolder
    case task(VaultTask)
    case folderScope
    case reorderPins, reorderTaskPins
    case reorderFolders
    case graphList
    case tags

    var id: String {
        switch self {
        case .newNote: "newNote"
        case .newTask: "newTask"
        case .newFolder: "newFolder"
        case let .task(task): "task-\(task.id)"
        case .folderScope: "folderScope"
        case .reorderPins: "reorderPins"
        case .reorderTaskPins: "reorderTaskPins"
        case .reorderFolders: "reorderFolders"
        case .graphList: "graphList"
        case .tags: "tags"
        }
    }
}

enum JarvisNotesPendingDeletion: Identifiable {
    case task(VaultTask)

    var id: String {
        switch self {
        case let .task(task): "task-\(task.id)"
        }
    }
}

enum JarvisNotesReadSection: CaseIterable, Hashable, Sendable {
    case graph, tasks, tree, directory, folderOrder, pins
}

@MainActor @Observable
final class JarvisNotesPageMemory {
    let tasks = JarvisTasksController()
    let scroll = JarvisPageScroll()
    var folder = ""
    var taskScope = JarvisTaskScopeFilter.all
    var leftTasks: Date?
    var tree: VaultNoteTree?
    var taskList: VaultTaskList?
    var graph: KnowledgeGraph?
}

/// Identity of a "open this note" request: it restarts when the path or the notes client (a new account) changes.
struct JarvisOpenNoteKey: Equatable {
    let path: String?
    let client: ObjectIdentifier?
}

/// Notes, Tasks and Graph: one simple, fast page structure like Apple Notes and Reminders. A page title with its
/// header menu, the content, and a fixed dock with the Notes / Tasks / Graph switch, Search and a separate plus.
/// State lives here; the page views, header and dock are in the `JarvisNotesArea+…` extensions.
struct JarvisNotesArea: View {
    @Environment(\.jarvisTheme) var theme
    @Environment(\.jarvisDesign) var design
    @Environment(\.colorScheme) var colorScheme
    @Environment(\.dynamicTypeSize) var libraryTypeSize
    @Environment(\.jarvisShell) var shell
    @StateObject var keyboard = JarvisKeyboardObserver()
    let client: JarvisNotesClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    @Binding var selectedTab: JarvisNotesTab
    /// A quick action from Home (#2523): New note and New task open what this page's own + opens.
    var quickAction: Binding<JarvisQuickAction?> = .constant(nil)
    /// A note another page asked to open (Proactive Inbox, "Open in Notes"): read and shown in the reader, then cleared.
    var openNotePath: Binding<String?> = .constant(nil)
    @Bindable var memory: JarvisNotesPageMemory = JarvisNotesPageMemory()
    var selectedFolder: String {
        get { memory.folder }
        nonmutating set { memory.folder = newValue }
    }
    @State var searchText = ""
    @State var searchScope: JarvisNotesSearchScope = .all
    var preferences: JarvisSharedNotes { .shared }
    var noteSort: JarvisNoteSort { preferences.current.noteSort }
    var taskSort: JarvisTaskSort { preferences.current.taskSort }
    @State var refreshVersion = 0
    @State var loadedVersion = 0
    @State var requestedPins: Set<String>?
    var tree: VaultNoteTree? {
        get { memory.tree }
        nonmutating set { memory.tree = newValue }
    }
    @State var folderOrder = JarvisFolderOrder()
    @State var folderOrderSave: Task<Void, Never>?
    @State var folderOrderRevision = 0
    @State var pendingFolderOrderSaves = 0
    @State var folderOrderSaveFailed = false
    @State var folderOrderStale = false
    var pinnedPaths: [String] { preferences.current.pinnedNotePaths }
    @State var pinnedSummaries: [String: VaultNoteSummary] = [:]
    var pinnedTaskIDs: [String] { preferences.current.pinnedTaskIds }
    @State var directoryNotes: [String: [VaultNoteSummary]] = [:]
    @State var directoryHasMore: [String: Bool] = [:]
    @State var directoryLoading = Set<String>()
    @State var directoryRequests: [String: UUID] = [:]
    var taskList: VaultTaskList? {
        get { memory.taskList }
        nonmutating set { memory.taskList = newValue }
    }
    var graph: KnowledgeGraph? {
        get { memory.graph }
        nonmutating set { memory.graph = newValue }
    }
    @State var graphSearch: KnowledgeGraphSearch?
    @State var taskSearch: VaultTaskList?
    @State var searchLoading = false
    @State var loadError: String?
    @State var loadRetryUnavailable = false
    @State var searchError: String?
    @State var searchRetryUnavailable = false
    @State var signInUnavailable = false
    @State var notice: String?
    @State var noticePresented = false
    @State var sheet: JarvisNotesSheet?
    @State var reader: VaultNote?
    @State var readerPresented = false
    @State var isSearchOpen = false
    @State var toast: JarvisNotesToast?
    @State var newNotePresented = false
    @State var newNoteFolder = ""
    @State var openingNotePaths = Set<String>()
    @State var pendingTaskIDs = Set<String>()
    @State var pendingDeletion: JarvisNotesPendingDeletion?
    @State var successConfirmation: JarvisSuccessConfirmation?
    @State var loadRequest = UUID()
    @State var searchRequest = UUID()
    @State var searchContext = ""
    @State var openingNoteRequest = UUID()
    @State var failedReads = Set<JarvisNotesReadSection>()
    @State var graphResetVersion = 0
    /// Unsent note drafts on this phone, newest first, and the draft the open note page restores.
    @State var noteDrafts: [JarvisDraftRecord] = []
    @State var readerDraft: JarvisDraftRecord?
    @State var newNoteDraft: JarvisDraftRecord?
    @State var discardingDraft: JarvisDraftRecord?

    var copy: JarvisNotesCopy { JarvisNotesCopy(language: language) }

    var trimmedSearch: String { searchText.trimmingCharacters(in: .whitespacesAndNewlines) }
    var isSearching: Bool { !trimmedSearch.isEmpty }

    var body: some View {
        JarvisPageChromeScaffold(
            hidesNavigationBar: false,
            header: { header },
            content: {
                ZStack {
                    // The browsing page stays alive under search results, so leaving search restores its folder,
                    // mode and scroll position exactly.
                    selectedContent
                        .opacity(isSearching && selectedTab != .graph ? 0 : 1)
                        .allowsHitTesting(!(isSearching && selectedTab != .graph))
                        .accessibilityHidden(isSearching && selectedTab != .graph)
                        .jarvisDockHidden(isSearching && selectedTab != .graph)
                    if isSearching && selectedTab != .graph {
                        searchContent
                            .jarvisTypeBoundary()
                            .jarvisDockArea()
                            .background { JarvisScreenBackground() }
                    }
                }
                .jarvisTypeBoundary()
                // Back and + keep their place; lists end above the dock, which stacks above them. Tasks places its own.
                .jarvisDockArea(isEnabled: selectedTab != .tasks)
                .overlay(alignment: .bottomLeading) {
                    if showsNotesFloatingActions, !selectedFolder.isEmpty {
                        notesFolderBackButton.jarvisTypeBoundary().jarvisScreenPanel()
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    if showsNotesFloatingActions {
                        notesNewNoteOverlayButton.jarvisTypeBoundary().jarvisScreenPanel()
                    }
                }
                .overlay(alignment: .bottom) {
                    if toast != nil {
                        toastOverlay.jarvisTypeBoundary().jarvisDockRaised()
                    }
                }
                .jarvisMotion(.base, value: toast?.id)
            },
            decorate: { page in
                page
                    .jarvisSuccessFeedback($successConfirmation)
                    .environment(\.locale, language.locale)
            },
            footer: { dock }
        )
        .jarvisOwnsDockArea()
        .toolbarBackground(.hidden, for: .bottomBar)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .task(id: "\(selectedTab.rawValue)-\(refreshVersion)") {
            let version = refreshVersion
            // A minute away may have included a change on the other client. A quick switch
            // can still use the current answer. Pins and explicit edits have their own checks.
            let since = memory.leftTasks.flatMap { left -> Date? in
                guard selectedTab == .tasks else { return nil }
                let now = Date()
                let calendar = JarvisHealthSyncWindow.calendar
                return now.timeIntervalSince(left) >= 60 || !calendar.isDate(left, inSameDayAs: now) ? left : nil
            }
            await loadSelectedTab(force: version != loadedVersion, newerThan: since)
            if !Task.isCancelled, version == refreshVersion { loadedVersion = version }
        }
        .task(id: Set(pinnedPaths)) {
            guard selectedTab == .notes, let client, let requestedPins, requestedPins != Set(pinnedPaths) else { return }
            await loadSection(.pins, client: client, force: true, request: loadRequest, tab: .notes)
        }
        .task(id: searchKey) {
            await search()
        }
        .task { await applyScreenshotState() }
        .task {
            if let client { await preferences.resendDrafts(client) }
        }
        .onChange(of: preferences.draftSendRevision) { refreshVersion += 1 }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisReminderAnswered)) { _ in
            if selectedTab == .tasks { refreshVersion += 1 }
        }
        .onAppear { reloadDrafts() }
        .onReceive(NotificationCenter.default.publisher(for: JarvisDraftStore.didChange).receive(on: DispatchQueue.main)) { _ in
            reloadDrafts()
        }
        .onDisappear {
            loadRequest = UUID()
            searchRequest = UUID()
            openingNoteRequest = UUID()
            directoryRequests = [:]
            directoryLoading = []
        }
        .sheet(item: $sheet) { presented in
            sheetContent(presented).jarvisTypeBoundary()
        }
        .navigationDestination(isPresented: $readerPresented) {
            if let current = reader, let client {
                notePage(client: client, initial: current, startFolder: nil, draft: readerDraft)
                    .id(current.path)
                    .jarvisDockClearance()
            }
        }
        .navigationDestination(isPresented: $newNotePresented) {
            if let client {
                notePage(client: client, initial: nil, startFolder: newNoteFolder, draft: newNoteDraft)
                    .jarvisDockClearance()
            }
        }
        .task(id: quickAction.wrappedValue) { takeQuickAction() }
        .task(id: JarvisOpenNoteKey(path: openNotePath.wrappedValue, client: client.map { ObjectIdentifier($0) })) {
            // Waits for a notes client, starts again when the client is replaced (a new account), and clears the request
            // only if this run was not cancelled and no newer request replaced it.
            guard let path = openNotePath.wrappedValue, client != nil else { return }
            await openNote(path: path)
            guard !Task.isCancelled, openNotePath.wrappedValue == path else { return }
            openNotePath.wrappedValue = nil
        }
        .onDisappear {
            if quickAction.wrappedValue == .newNote || quickAction.wrappedValue == .newTask { quickAction.wrappedValue = nil }
        }
        // Asked from a swipe or a row menu: the choices open at the bottom edge of the page, within reach (build 188).
        .jarvisBottomChoice { anchor in
            anchor
                .confirmationDialog(
                    deletionTitle, isPresented: Binding(get: { pendingDeletion != nil }, set: { if !$0 { pendingDeletion = nil } }),
                    titleVisibility: .visible, presenting: pendingDeletion
                ) { item in
                    Button(deletionAction(item), role: .destructive) { Task { await confirmDeletion(item) } }
                    Button(copy.cancel, role: .cancel) {}
                } message: { item in
                    Text(deletionMessage(item))
                }
                .confirmationDialog(
                    copy.discardChangesTitle, isPresented: Binding(get: { discardingDraft != nil }, set: { if !$0 { discardingDraft = nil } }),
                    titleVisibility: .visible, presenting: discardingDraft
                ) { record in
                    Button(copy.discardChanges, role: .destructive) { discardDraft(record) }
                    Button(copy.cancel, role: .cancel) {}
                } message: { _ in
                    Text(copy.discardChangesMessage)
                }
        }
        .alert(copy.title, isPresented: $noticePresented) {
            Button(copy.ok, role: .cancel) { notice = nil }
        } message: {
            Text(notice ?? "")
        }
        .toolbar(.hidden, for: .navigationBar)
        .accessibilityLabel(copy.title)
    }

    // MARK: Sheets

    @ViewBuilder
    private func sheetContent(_ presented: JarvisNotesSheet) -> some View {
        if let client {
            switch presented {
            case let .newNote(folder, staged):
                JarvisNoteEditorSheet(
                    client: client, copy: copy, mode: .create(folder: folder, staged: staged),
                    onSaved: { _ in
                        sheet = nil
                        successConfirmation = JarvisSuccessConfirmation(message: copy.saved)
                        refreshVersion += 1
                    }
                )
            case .newTask:
                JarvisTaskEditorSheet(client: client, copy: copy, scope: .work) { _ in
                    sheet = nil
                    successConfirmation = JarvisSuccessConfirmation(message: copy.saved)
                    refreshVersion += 1
                }
            case .newFolder:
                JarvisNewFolderSheet(
                    client: client, copy: copy, initialParent: selectedFolder,
                    onContinue: { path in sheet = .newNote(folder: path, staged: [path]) },
                    onClose: { sheet = nil }
                )
            case let .task(task):
                JarvisTaskDetailSheet(
                    task: task, today: taskList?.today ?? "", copy: copy, client: client,
                    onOpenSource: { path in
                        sheet = nil
                        Task { await openNote(path: path) }
                    },
                    onChanged: { refreshVersion += 1 },
                    onClose: { sheet = nil }
                )
            case .folderScope:
                JarvisFolderScopeSheet(client: client, copy: copy, initial: selectedFolder) { folder in
                    sheet = nil
                    navigateToFolder(folder)
                }
            case .reorderPins:
                JarvisReorderSheet(
                    title: copy[.reorderPins], identifierPrefix: "pins", copy: copy, items: pinnedItems,
                    onChanged: { order in Task { await preferences.change(.init(.orderNotes, paths: order), client: client) } },
                    onClose: { sheet = nil }
                )
            case .reorderTaskPins:
                JarvisReorderSheet(title: copy[.reorderPins], identifierPrefix: "taskPins", copy: copy,
                    items: taskPinItems,
                    onChanged: { order in Task { await preferences.change(.init(.orderTasks, ids: order), client: client) } },
                    onClose: { sheet = nil })
            case .reorderFolders:
                JarvisReorderSheet(
                    title: copy[.reorderFolders], identifierPrefix: "folders", copy: copy, items: folderItems,
                    onChanged: { saveFolderOrder($0) },
                    onClose: { sheet = nil }
                )
            case .graphList:
                graphListSheet
            case .tags:
                JarvisNoteTagsSheet(client: client, copy: copy, onOpen: { path in
                    sheet = nil
                    Task { await openNote(path: path) }
                }, onClose: { sheet = nil })
            }
        } else if case .graphList = presented {
            graphListSheet
        }
    }

    // MARK: Deletion

    private var deletionTitle: String { copy[.deleteTaskTitle] }

    private func deletionAction(_ item: JarvisNotesPendingDeletion) -> String { copy[.deleteTask] }

    private func deletionMessage(_ item: JarvisNotesPendingDeletion) -> String {
        switch item {
        case let .task(task): "\(JarvisTaskTitle.plain(task.text))\n\(copy[.deleteTaskMessage])"
        }
    }

    // MARK: Loading

    var searchKey: String {
        "\(trimmedSearch)|\(searchScope.rawValue)|\(selectedTab.rawValue)|\(refreshVersion)"
    }

    var currentSearchContext: String {
        "\(trimmedSearch)|\(searchScope.rawValue)|\(selectedTab.rawValue)"
    }

    func refreshCurrent() {
        if client == nil { onRetryConfiguration() }
        refreshVersion += 1
    }

    func message(for error: Error) -> String { copy.message(for: error) }

    func authorizationUnavailable(_ error: Error) -> Bool {
        guard let error = error as? JarvisClientError else { return false }
        return error == .signInRequired || error == .notOwner
    }

    func loadSelectedTab(force: Bool = false, newerThan: Date? = nil, onlyIfRequired: Bool = false) async {
        let request = UUID()
        loadRequest = request
        let tab = selectedTab
        guard let client else {
            loadError = copy.unavailable
            failedReads = Set(JarvisNotesReadSection.allCases)
            return
        }
        await JarvisAppCache.bindIfNeeded()
        guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
        await preferences.prepare()
        guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
        // A retry behind the page keeps its failure on show until a read succeeds.
        if !onlyIfRequired {
            loadError = nil
            loadRetryUnavailable = false
            signInUnavailable = false
        }
        let sections: [JarvisNotesReadSection]
        switch tab {
        case .notes:
            requestedPins = nil
            sections = graph == nil ? [.graph, .tree, .directory, .folderOrder, .pins] : [.graph, .tree, .folderOrder, .pins]
        case .tasks: sections = [.tasks]
        case .graph: sections = [.graph]
        }
        await withTaskGroup(of: Void.self) { group in
            if force, tab != .notes {
                group.addTask { await preferences.refresh(client) }
            }
            for section in sections {
                group.addTask {
                    await loadSection(
                        section, client: client, force: force, newerThan: newerThan, onlyIfRequired: onlyIfRequired,
                        request: request, tab: tab)
                }
            }
        }
    }

    @MainActor
    private func loadSection(
        _ section: JarvisNotesReadSection,
        client: JarvisNotesClient,
        force: Bool,
        newerThan: Date? = nil,
        onlyIfRequired: Bool = false,
        request: UUID,
        tab: JarvisNotesTab
    ) async {
        guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
        failedReads.remove(section)
        do {
            switch section {
            case .tree:
                let repository = await treeRepository(client)
                for await update in repository.updates(force: force) {
                    guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
                    switch update {
                    case .cached(let value, _): if tree == nil { tree = value }
                    case .fresh(let value): applyTree(value)
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            case .directory:
                await loadDirectory(selectedFolder, offset: 0, force: force)
            case .folderOrder:
                try await readFolderOrder(client)
            case .pins:
                if force, requestedPins == nil { await preferences.refresh(client) }
                guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
                let paths = Set(pinnedPaths)
                requestedPins = paths
                guard !paths.isEmpty else { pinnedSummaries = [:]; return }
                let repository = await JarvisAppCache.pinnedSummaries(paths: paths, client: client)
                for await update in repository.updates(force: force) {
                    guard !Task.isCancelled, loadRequest == request, selectedTab == tab,
                          Set(pinnedPaths) == paths else { return }
                    switch update {
                    case .cached(let value, _):
                        if pinnedSummaries.isEmpty {
                            pinnedSummaries = Dictionary(value.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
                        }
                    case .fresh(let value):
                        pinnedSummaries = Dictionary(value.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            case .tasks:
                let repository: JarvisRepository<VaultTaskList> = await JarvisAppCache.repository(.tasks, scope: "open") {
                    try await client.fetchOpenTasks(validator: $0)
                }
                let requirement = preferences.taskRequirement(since: newerThan)
                for await update in repository.updates(
                    force: force, newerThan: requirement, onlyIfRequired: onlyIfRequired
                ) {
                    guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
                    switch update {
                    case .cached(let value, let isStale):
                        taskList = value
                        if !isStale { loadError = nil }
                    case .fresh(let value):
                        taskList = value
                        loadError = nil
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            case .graph:
                let repository: JarvisRepository<KnowledgeGraph> = await JarvisAppCache.repository(.notes, scope: "graph") { _ in
                    .modified(try await client.graph(), validator: nil)
                }
                for await update in repository.updates(force: force) {
                    guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
                    switch update {
                    case .cached(let value, _), .fresh(let value): graph = value
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            }
        } catch {
            guard !Task.isCancelled, loadRequest == request, selectedTab == tab else { return }
            if JarvisReadFailure.withdrawsValue(error) {
                switch section {
                case .tasks: taskList = nil
                case .graph: graph = nil
                case .tree: tree = nil
                case .directory: directoryNotes[selectedFolder] = nil
                case .pins: pinnedSummaries = [:]
                case .folderOrder: folderOrder = JarvisFolderOrder()
                }
            }
            failedReads.insert(section)
            loadError = message(for: error)
            loadRetryUnavailable = loadRetryUnavailable || authorizationUnavailable(error)
            signInUnavailable = signInUnavailable || loadRetryUnavailable
        }
    }

    private func treeRepository(_ client: JarvisNotesClient) async -> JarvisRepository<VaultNoteTree> {
        await JarvisAppCache.repository(.notes, scope: "tree") { try await client.fetchFolderTree(validator: $0) }
    }

    private func applyTree(_ nextTree: VaultNoteTree) {
        tree = nextTree
        if !selectedFolder.isEmpty,
           !nextTree.directories.contains(where: { $0 == selectedFolder || $0.hasPrefix(selectedFolder + "/") }) {
            navigateToFolder("")
        }
    }

    /// A read never overwrites a move made while it was in flight: it is dropped and read again once the saves are done.
    @MainActor
    func readFolderOrder(_ client: JarvisNotesClient) async throws {
        let revision = folderOrderRevision
        let loaded = try await client.folderOrder()
        if folderOrderRevision == revision && pendingFolderOrderSaves == 0 {
            folderOrder = loaded
        } else if pendingFolderOrderSaves > 0 {
            folderOrderStale = true
        } else {
            try await readFolderOrder(client)
        }
    }

    /// Shows the new order at once and stores it on the backend, one save after another so the last move wins. When
    /// a save fails, the saves queued behind it are skipped, and once the queue is empty the stored order is read back,
    /// shown, and the failure is reported.
    func saveFolderOrder(_ paths: [String]) {
        guard let client else { return }
        let parent = selectedFolder
        folderOrder.set(paths, in: parent)
        Task { await preferences.change(.init(.noteSort, value: JarvisNoteSort.manual.rawValue), client: client) }
        folderOrderRevision += 1
        pendingFolderOrderSaves += 1
        let previous = folderOrderSave
        folderOrderSave = Task {
            await previous?.value
            if !folderOrderSaveFailed {
                do {
                    try await client.setFolderOrder(parent: parent, folders: paths)
                } catch {
                    folderOrderSaveFailed = true
                }
            }
            pendingFolderOrderSaves -= 1
            guard pendingFolderOrderSaves == 0 else { return }
            let failed = folderOrderSaveFailed
            folderOrderSaveFailed = false
            guard failed || folderOrderStale else { return }
            folderOrderStale = false
            var report: String? = failed ? copy[.folderOrderFailed] : nil
            do {
                try await readFolderOrder(client)
            } catch {
                report = message(for: error)
            }
            if failed { sheet = nil }
            if let report {
                notice = report
                noticePresented = true
            }
        }
    }

    func navigateToFolder(_ folder: String) {
        selectedFolder = folder
        loadError = nil
        if graph == nil { Task { await loadDirectory(folder, offset: 0) } }
    }

    func loadDirectory(_ directory: String, offset: Int, force: Bool = false) async {
        guard let client, force || !directoryLoading.contains(directory) else { return }
        let request = UUID()
        directoryRequests[directory] = request
        directoryLoading.insert(directory)
        defer {
            if directoryRequests[directory] == request { _ = directoryLoading.remove(directory) }
        }
        do {
            if offset == 0 {
                let retainedCount = directoryNotes[directory]?.count ?? 0
                await JarvisAppCache.bindIfNeeded()
                let repository = client.directoryRepository(cache: JarvisAppCache.shared, directory: directory)
                for await update in repository.updates(force: force) {
                    guard !Task.isCancelled, directoryRequests[directory] == request else { return }
                    switch update {
                    case .cached(let page, _):
                        if directoryNotes[directory] == nil {
                            directoryNotes[directory] = page.notes
                            directoryHasMore[directory] = page.hasMore
                        }
                    case .fresh(let page):
                        var notes = page.notes
                        var hasMore = page.hasMore
                        while hasMore, notes.count < retainedCount {
                            let next = try await client.notes(directory: directory, offset: notes.count, recentFirst: true)
                            guard !Task.isCancelled, directoryRequests[directory] == request else { return }
                            guard !next.notes.isEmpty else { break }
                            notes += next.notes
                            hasMore = next.hasMore
                        }
                        directoryNotes[directory] = notes
                        directoryHasMore[directory] = hasMore
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            } else {
                let page = try await client.notes(directory: directory, offset: offset, recentFirst: true)
                guard !Task.isCancelled, directoryRequests[directory] == request else { return }
                directoryNotes[directory] = (directoryNotes[directory] ?? []) + page.notes
                directoryHasMore[directory] = page.hasMore
            }
        } catch {
            guard !Task.isCancelled, directoryRequests[directory] == request, directory == selectedFolder else { return }
            if JarvisReadFailure.withdrawsValue(error) {
                directoryNotes[directory] = nil
                directoryHasMore[directory] = nil
            }
            signInUnavailable = authorizationUnavailable(error)
            loadError = message(for: error)
            loadRetryUnavailable = signInUnavailable
        }
    }

    func loadMoreDirectory(_ directory: String) async {
        await loadDirectory(directory, offset: directoryNotes[directory]?.count ?? 0)
    }

    // MARK: Search

    func search() async {
        let context = currentSearchContext
        let request = UUID()
        searchRequest = request
        if searchContext != context {
            graphSearch = nil
            taskSearch = nil
            searchContext = context
        }
        let query = trimmedSearch
        guard !query.isEmpty else {
            graphSearch = nil
            taskSearch = nil
            searchError = nil
            searchLoading = false
            signInUnavailable = false
            return
        }
        guard let client else {
            searchError = copy.unavailable
            searchLoading = false
            return
        }
        // Typing pauses briefly so each keystroke does not start two network reads.
        try? await Task.sleep(for: .milliseconds(Int(JarvisNotesMetrics.searchDebounceMilliseconds)))
        guard !Task.isCancelled, searchRequest == request else { return }
        searchLoading = true
        searchError = nil
        searchRetryUnavailable = false
        signInUnavailable = false
        let scope = searchScope
        let tab = selectedTab
        async let notes: Void = searchNotes(client, query: query, scope: scope, tab: tab, request: request)
        async let tasks: Void = searchTasks(client, query: query, scope: scope, tab: tab, request: request)
        _ = await (notes, tasks)
        if searchRequest == request { searchLoading = false }
    }

    @MainActor
    private func searchNotes(
        _ client: JarvisNotesClient, query: String, scope: JarvisNotesSearchScope,
        tab: JarvisNotesTab, request: UUID
    ) async {
        guard scope != .tasks || tab == .graph else { return }
        do {
            let result = try await client.searchGraph(query)
            guard !Task.isCancelled, searchRequest == request else { return }
            graphSearch = result
        } catch {
            guard !Task.isCancelled, searchRequest == request else { return }
            searchError = message(for: error)
            searchRetryUnavailable = searchRetryUnavailable || authorizationUnavailable(error)
            signInUnavailable = signInUnavailable || searchRetryUnavailable
        }
    }

    @MainActor
    private func searchTasks(
        _ client: JarvisNotesClient, query: String, scope: JarvisNotesSearchScope,
        tab: JarvisNotesTab, request: UUID
    ) async {
        guard scope != .notes, tab != .graph else { return }
        do {
            let result = try await client.tasks(query: query, state: .all)
            guard !Task.isCancelled, searchRequest == request else { return }
            taskSearch = result
        } catch {
            guard !Task.isCancelled, searchRequest == request else { return }
            searchError = message(for: error)
            searchRetryUnavailable = searchRetryUnavailable || authorizationUnavailable(error)
            signInUnavailable = signInUnavailable || searchRetryUnavailable
        }
    }

    // MARK: Actions

    func openNote(path: String) async {
        guard let client else { return }
        guard !openingNotePaths.contains(path) else { return }
        let request = UUID()
        openingNoteRequest = request
        openingNotePaths.insert(path)
        defer { _ = openingNotePaths.remove(path) }
        do {
            let note = try await client.readNote(path: path)
            guard !Task.isCancelled, openingNoteRequest == request else { return }
            applyReadTitle(note)
            readerDraft = JarvisDraftStore.shared.read(.note, key: path)
            reader = note
            readerPresented = true
        } catch {
            guard !Task.isCancelled, openingNoteRequest == request else { return }
            if let draft = JarvisDraftStore.shared.read(.note, key: path), !draft.isNew,
               let saved = draft.body(JarvisNoteDraftBody.self) {
                // The server cannot be read, but the owner's unsaved text is on this phone: open that.
                readerDraft = draft
                reader = VaultNote(path: path, content: saved.baseContent ?? saved.content, sha: draft.baseVersion ?? "", url: "")
                readerPresented = true
                return
            }
            signInUnavailable = authorizationUnavailable(error)
            notice = message(for: error)
            noticePresented = true
        }
    }

    // MARK: Drafts

    func reloadDrafts() {
        noteDrafts = JarvisDraftStore.shared.all(.note)
    }

    func takeQuickAction() {
        switch quickAction.wrappedValue {
        case .newNote?:
            quickAction.wrappedValue = nil
            startNewNote()
        case .newTask?:
            quickAction.wrappedValue = nil
            if client != nil { sheet = .newTask }
        default:
            break
        }
    }

    func openDraft(_ record: JarvisDraftRecord) {
        if record.isNew {
            newNoteFolder = record.body(JarvisNoteDraftBody.self)?.folder ?? ""
            newNoteDraft = record
            newNotePresented = true
        } else {
            Task { await openNote(path: record.key) }
        }
    }

    func discardDraft(_ record: JarvisDraftRecord) {
        JarvisDraftStore.shared.remove(record.kind, key: record.key)
        reloadDrafts()
    }

    func setPinned(_ path: String, pinned: Bool) async {
        await preferences.change(.init(pinned ? .pinNote : .unpinNote, path: path), client: client)
    }

    /// Replace the visible snapshots after a direct read; later server refreshes can overwrite them.
    private func applyReadTitle(_ note: VaultNote) {
        let title = JarvisNoteTitle.title(content: note.content, path: note.path)
        func updated(_ row: VaultNoteSummary) -> VaultNoteSummary {
            VaultNoteSummary(path: row.path, title: title, folder: row.folder, directory: row.directory, updatedAt: row.updatedAt)
        }
        let directory = note.path.split(separator: "/").dropLast().joined(separator: "/")
        if let rows = directoryNotes[directory], let index = rows.firstIndex(where: { $0.path == note.path }) {
            directoryNotes[directory]?[index] = updated(rows[index])
        }
        if let row = pinnedSummaries[note.path] { pinnedSummaries[note.path] = updated(row) }
    }

    func setTaskPinned(_ id: String, pinned: Bool) async {
        await preferences.change(.init(pinned ? .pinTask : .unpinTask, id: id), client: client)
    }

    func noteDeleted(_ path: String) async {
        // An unsent edit of a note that is gone has nothing left to be applied to.
        JarvisDraftStore.shared.remove(.note, key: path)
        await JarvisAppCache.removeDeletedNote(path: path, client: client)
        pinnedSummaries.removeValue(forKey: path)
        for directory in Array(directoryNotes.keys) {
            directoryNotes[directory]?.removeAll { $0.path == path }
        }
        refreshVersion += 1
    }

    @MainActor
    func confirmDeletion(_ item: JarvisNotesPendingDeletion) async {
        guard let client else { return }
        switch item {
        case let .task(task):
            guard pendingTaskIDs.insert(task.id).inserted else { return }
            defer { _ = pendingTaskIDs.remove(task.id) }
            do {
                try await client.deleteTask(task)
                await JarvisAppCache.invalidateAll(.tasks)
                await setTaskPinned(task.pinKey, pinned: false)
                successConfirmation = JarvisSuccessConfirmation(message: copy[.taskDeleted])
                refreshVersion += 1
            } catch JarvisNotesClientError.taskConflict {
                notice = copy[.deleteChanged]
                noticePresented = true
                refreshVersion += 1
            } catch {
                notice = copy[.deleteFailed]
                noticePresented = true
                refreshVersion += 1
            }
        }
    }

    func completeTask(_ task: VaultTask) async {
        guard let client, !pendingTaskIDs.contains(task.id) else { return }
        pendingTaskIDs.insert(task.id)
        notice = nil
        defer { _ = pendingTaskIDs.remove(task.id) }
        do {
            _ = try await client.setTaskDone(task, done: true)
            await preferences.change(.init(.unpinTask, id: task.pinKey), client: client)
            successConfirmation = JarvisSuccessConfirmation(message: copy.completed)
            await JarvisAppCache.invalidateAll(.tasks)
            refreshVersion += 1
        } catch {
            guard !Task.isCancelled else { return }
            signInUnavailable = authorizationUnavailable(error)
            notice = message(for: error)
            noticePresented = true
            refreshVersion += 1
        }
    }
}
