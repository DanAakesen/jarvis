import Foundation
import JarvisCore
import SwiftUI

private enum JarvisNotesPageLayout {
    private static let densityReference = JarvisSwiftUITheme.baseline.spacing.medium
    private static func scaled(_ value: CGFloat, _ theme: JarvisSwiftUITheme) -> CGFloat {
        value * theme.spacing.medium / densityReference
    }
    static func errorStateHeight(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(160, theme) }
    static func emptyFolderHeight(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(200, theme) }
    static func emptyTasksHeight(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(220, theme) }
    static func searchWindowHeight(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(220, theme) }
    static func pinnedTileHeight(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(85, theme) }
    static func contentBottomInset(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(20, theme) }
    static func rowDividerLeadingInset(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(52, theme) }
}

private enum JarvisNotesPageMetrics {
    static let notesEmptyIconSize: CGFloat = 28
    static let notesSearchSnippetLineLimit = 2
}

/// The three browsing pages and the search results. Rows are direct lazy children so a large vault stays fast.
extension JarvisNotesArea {
    @ViewBuilder
    var selectedContent: some View {
        switch selectedTab {
        case .notes: notesPage
        case .tasks: tasksPage
        case .graph: graphPage
        }
    }

    // MARK: Notes

    /// Pins inside the folder being browsed; at the vault root every pin shows.
    private var scopedPinnedPaths: [String] {
        pinnedPaths.filter { selectedFolder.isEmpty || $0.hasPrefix(selectedFolder + "/") }
    }

    var pinnedItems: [JarvisReorderItem] {
        pinnedPaths.map { path in
            guard let note = pinnedSummaries[path] else {
                return JarvisReorderItem(path: path, title: path, location: "")
            }
            return JarvisReorderItem(path: path, title: note.title, location: JarvisNoteTitle.location(path: path))
        }
    }

    var taskPinItems: [JarvisReorderItem] {
        let tasks = Dictionary((taskList?.items ?? []).map { ($0.pinKey, $0) }, uniquingKeysWith: { first, _ in first })
        return pinnedTaskIDs.compactMap { key in
            guard let task = tasks[key] else { return nil }
            return JarvisReorderItem(path: key, title: JarvisTaskTitle.plain(task.text), location: JarvisNoteTitle.fileTitle(path: task.path))
        }
    }

    /// Manual sort lists the folders in the owner's order; every other sort keeps them alphabetical.
    var childFolders: [VaultFolderNode] {
        let folders = JarvisNotesPresentation.childFolders(in: selectedFolder, paths: tree?.directories ?? [])
        return noteSort == .manual ? folderOrder.ordered(folders, in: selectedFolder) : folders
    }

    var folderItems: [JarvisReorderItem] {
        let location = selectedFolder.isEmpty ? copy.vaultRoot : selectedFolder.replacingOccurrences(of: "/", with: " / ")
        let folders = JarvisNotesPresentation.childFolders(in: selectedFolder, paths: tree?.directories ?? [])
        return folderOrder.ordered(folders, in: selectedFolder).map { JarvisReorderItem(path: $0.path, title: $0.name, location: location) }
    }

    private var listedNotes: [VaultNoteSummary] {
        let pinned = Set(pinnedPaths)
        let notes = (directoryNotes[selectedFolder] ?? []).filter { !pinned.contains($0.path) }
        return JarvisNotesPresentation.sorted(notes, by: noteSort)
    }

    private func sectionHeader(_ title: String, count: Int? = nil) -> some View {
        JarvisSectionHeadline(title, count: count)
            .jarvisPadding(.top, .small)
            .jarvisPadding(.bottom, .compact)
    }

    private var notesPage: some View {
        let columns = Array(repeating: GridItem(.flexible(), spacing: 8), count: libraryTypeSize.isAccessibilitySize ? 1 : 2)
        let pinned = scopedPinnedPaths
        let folders = childFolders
        let notes = listedNotes
        let isLoadingNotes = directoryNotes[selectedFolder] == nil && !failedReads.contains(.directory)
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let loadError {
                    stateView(icon: "wifi.exclamationmark", title: loadError, retry: loadRetryUnavailable ? nil : refreshCurrent)
                        .frame(minHeight: JarvisNotesPageLayout.errorStateHeight(theme))
                }
                if !pinned.isEmpty {
                    sectionHeader(copy.pinned)
                    LazyVGrid(columns: columns, spacing: 8) {
                        ForEach(pinned, id: \.self) { path in
                            if let note = pinnedSummaries[path] {
                                noteRow(note, first: true, last: true, tile: true)
                            } else {
                                unresolvedPinTile(path)
                            }
                        }
                    }
                }
                if selectedFolder.isEmpty, !preferences.current.recentVisits.isEmpty {
                    DisclosureGroup("Recently opened") {
                        ForEach(preferences.current.recentVisits, id: \.path) { visit in
                            JarvisDetailRow(title: pinnedSummaries[visit.path]?.title ?? JarvisNoteTitle.fileTitle(path: visit.path),
                                            subtitle: JarvisNoteTitle.location(path: visit.path), identifier: "recent." + visit.path) {
                                Task { await openNote(path: visit.path) }
                            }
                        }
                    }
                    .padding()
                    .jarvisDashboardSurface()
                    .padding(.top, pinned.isEmpty ? 0 : JarvisDesignTokens.notesSectionSpacing)
                }
                if !folders.isEmpty {
                    sectionHeader(copy[.folders])
                    LazyVGrid(columns: columns, spacing: 0) {
                        ForEach(folders) { folder in folderRow(folder) }
                    }.jarvisPadding(.vertical, .xSmall).jarvisDashboardSurface()
                }
                if !notes.isEmpty {
                    sectionHeader(copy.notes)
                    LazyVStack(spacing: 0) {
                        ForEach(notes) { note in
                            noteRow(note, first: note.id == notes.first?.id, last: note.id == notes.last?.id, grouped: true)
                        }
                    }.jarvisDashboardSurface()
                }
                if isLoadingNotes && loadError == nil {
                    JarvisLoadingView(title: copy.loading, size: .inline).jarvisPadding(.top, .xLarge).frame(maxWidth: .infinity)
                } else if directoryLoading.contains(selectedFolder) && !notes.isEmpty {
                    JarvisLoadingView(title: copy.loading, size: .inline).jarvisPadding(.top, .medium).frame(maxWidth: .infinity)
                } else if directoryHasMore[selectedFolder] == true {
                    JarvisTextButton(title: copy.loadMore, identifier: "notes.loadMore") {
                        Task { await loadMoreDirectory(selectedFolder) }
                    }
                    .frame(maxWidth: .infinity)
                }
                if !isLoadingNotes, loadError == nil, pinned.isEmpty, folders.isEmpty, notes.isEmpty {
                    stateView(icon: "note.text", title: copy[.emptyFolder], retry: nil)
                        .frame(minHeight: JarvisNotesPageLayout.emptyFolderHeight(theme))
                        .accessibilityIdentifier("notes.empty")
                }
            }
            .padding(.horizontal, JarvisDesignTokens.notesHorizontalInset)
            .padding(.bottom, JarvisNotesPageLayout.contentBottomInset(theme))
        }
        .refreshable { await loadSelectedTab(force: true) }
        .accessibilityIdentifier("notes.scroll")
    }

    private func rowDivider(_ last: Bool) -> some View {
        JarvisHairline().padding(.leading, JarvisNotesPageLayout.rowDividerLeadingInset(theme)).opacity(last ? 0 : 1)
    }

    private func unresolvedPinTile(_ path: String) -> some View {
        let location = JarvisNoteTitle.location(path: path)
        return JarvisPinnedNoteTile(title: JarvisNoteTitle.fileTitle(path: path),
                                    location: location.isEmpty ? copy.vaultRoot : location,
                                    opening: openingNotePaths.contains(path), showsPin: false)
        .overlay(alignment: .topTrailing) {
            Button {
                Task { await setPinned(path, pinned: false) }
            } label: {
                JarvisIcon(.pinSlash)
                    .font(.caption)
                    .foregroundStyle(JarvisPalette.shared.primaryColor)
                    .frame(width: JarvisDesignTokens.controlMinimumHeight, height: JarvisDesignTokens.controlMinimumHeight)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(copy.unpin)
            .accessibilityIdentifier("notes.unpin.\(path)")
        }
        .jarvisDashboardSurface()
        .contentShape(Rectangle())
        .jarvisPinnedNoteMenu(copy: copy,
            onUnpin: { Task { await setPinned(path, pinned: false) } },
            onDelete: { Task { await requestDeleteNote(path: path, title: path) } })
        .disabled(openingNotePaths.contains(path))
    }

    @ViewBuilder func noteRow(_ note: VaultNoteSummary, first: Bool, last: Bool, tile: Bool = false, grouped: Bool = false) -> some View {
        let isPinned = pinnedPaths.contains(note.path)
        let location = JarvisNoteTitle.location(path: note.path)
        let row = JarvisNoteActionRow(
            title: note.title,
            accessibilityValue: [location.isEmpty ? copy.vaultRoot : location, isPinned ? copy.pinned : ""]
                .filter { !$0.isEmpty }.joined(separator: ", "),
            identifier: "notes.note.\(note.path)",
            pinTitle: isPinned ? copy.unpin : copy.pin,
            pinImage: isPinned ? "pin.slash" : "pin",
            deleteTitle: copy[.deleteNote],
            isPinned: isPinned,
            isDisabled: openingNotePaths.contains(note.path),
            onOpen: { Task { await openNote(path: note.path) } },
            onPin: { Task { await setPinned(note.path, pinned: !isPinned) } },
            onDelete: { Task { await requestDeleteNote(path: note.path, title: note.title) } }
        ) {
            if tile {
                JarvisPinnedNoteTile(title: note.title, location: location.isEmpty ? copy.vaultRoot : location,
                                     opening: openingNotePaths.contains(note.path))
            } else {
                HStack(spacing: JarvisDesignTokens.notesSectionSpacing) {
                    if openingNotePaths.contains(note.path) {
                        JarvisLoadingView(size: .inline)
                            .frame(width: JarvisDesignTokens.notesIconSize + 6, height: JarvisDesignTokens.notesIconSize + 6)
                    } else {
                        JarvisIcon(.docText)
                            .font(.system(size: JarvisDesignTokens.notesIconSize + 4))
                            .foregroundStyle(JarvisPalette.shared.primaryColor)
                            .frame(width: JarvisDesignTokens.notesIconSize + 6)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(note.title).font(.headline).lineLimit(2).foregroundStyle(JarvisTextTone.primary.style)
                        Text(location.isEmpty ? copy.vaultRoot : location)
                            .font(.caption).foregroundStyle(JarvisTextTone.secondary.style).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                    JarvisIcon(isPinned ? .pinFill : .chevronRight)
                        .font(isPinned ? .body : .footnote.weight(.semibold))
                        .foregroundStyle(isPinned ? JarvisPalette.shared.primaryColor : Color.secondary.opacity(0.7))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: JarvisDesignTokens.notesRowMinimumHeight - 20)
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .listRowVertical)
                .overlay(alignment: .bottom) { rowDivider(last) }
            }
        }
        if tile {
            row.jarvisDashboardSurface()
                .jarvisPinnedNoteMenu(copy: copy,
                    onUnpin: { Task { await setPinned(note.path, pinned: false) } },
                    onDelete: { Task { await requestDeleteNote(path: note.path, title: note.title) } })
                .disabled(openingNotePaths.contains(note.path))
        } else if grouped { row }
        else { row.jarvisLazyRowSurface(first: first, last: last) }
    }

    private func folderRow(_ folder: VaultFolderNode) -> some View {
        JarvisRowButton(identifier: "notes.folder.\(folder.path)", action: { navigateToFolder(folder.path) }) {
            HStack(spacing: 8) {
                JarvisIcon(.folder)
                    .font(.system(size: JarvisDesignTokens.notesIconSize + 4))
                    .foregroundStyle(JarvisNotesFolderPalette.color(folder.path))
                    .frame(width: JarvisDesignTokens.notesIconSize + 6)
                    .accessibilityHidden(true)
                Text(folder.name).font(.body.weight(.semibold)).foregroundStyle(JarvisTextTone.primary.style).lineLimit(2).layoutPriority(1)
                Spacer(minLength: 0)
            }
            .jarvisPadding(.horizontal, .listRowVertical)
            .jarvisPadding(.vertical, .small)
            .frame(minHeight: JarvisDesignTokens.controlMinimumHeight)
        }
    }

    // MARK: Tasks

    private func title(for kind: JarvisTaskSection.Kind) -> String {
        switch kind {
        case .pinned: copy.pinned
        case .overdue: copy.overdue
        case .today: copy.today
        case .upcoming: copy.upcoming
        case .noDate: copy.noDate
        case .high: copy.priorityHigh
        case .medium: copy.priorityMedium
        case .normal: copy.priorityNormal
        }
    }

    private var tasksPage: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if let loadError {
                    stateView(icon: "wifi.exclamationmark", title: loadError, retry: loadRetryUnavailable ? nil : refreshCurrent)
                        .frame(minHeight: JarvisNotesPageLayout.errorStateHeight(theme))
                }
                if let list = taskList {
                    let sections = JarvisNotesLogic.taskSections(
                        list.items, today: list.today, sort: taskSort, scope: taskScope, pinned: pinnedTaskIDs
                    )
                    if sections.isEmpty {
                        stateView(icon: "checklist", title: copy.emptyTasks, retry: nil)
                            .frame(minHeight: JarvisNotesPageLayout.emptyTasksHeight(theme))
                            .accessibilityIdentifier("notes.tasks.empty")
                    }
                    ForEach(sections) { section in
                        sectionHeader(title(for: section.kind), count: section.tasks.count)
                            .accessibilityIdentifier("notes.task.group.\(section.kind.rawValue)")
                        ForEach(section.tasks) { task in
                            taskRow(
                                task, today: list.today, isPinned: section.kind == .pinned,
                                first: task.id == section.tasks.first?.id, last: task.id == section.tasks.last?.id
                            )
                        }
                    }
                } else if loadError == nil {
                    JarvisLoadingView(title: copy.loading, size: .inline).jarvisPadding(.top, .xLarge).frame(maxWidth: .infinity)
                }
            }
            .padding(.horizontal, JarvisDesignTokens.notesHorizontalInset)
            .padding(.bottom, JarvisNotesPageLayout.contentBottomInset(theme))
        }
        .refreshable { await loadSelectedTab(force: true) }
        .accessibilityIdentifier("notes.tasks.list")
    }

    func taskRow(_ task: VaultTask, today: String, isPinned: Bool, first: Bool, last: Bool) -> some View {
        let isBusy = pendingTaskIDs.contains(task.id)
        return JarvisNoteActionRow(
            title: JarvisTaskTitle.plain(task.text),
            accessibilityValue: [JarvisTaskFormat.sourceName(task), JarvisTaskFormat.priority(task.priority, copy: copy),
                                 JarvisTaskFormat.due(date: task.dueDate, time: task.dueTime, today: today, language: language) ?? ""]
                .filter { !$0.isEmpty }.joined(separator: ", "),
            identifier: "notes.task.row.\(task.id)",
            pinTitle: pinnedTaskIDs.contains(task.pinKey) ? copy.unpin : copy.pin,
            pinImage: pinnedTaskIDs.contains(task.pinKey) ? "pin.slash" : "pin",
            deleteTitle: copy[.deleteTask],
            isPinned: pinnedTaskIDs.contains(task.pinKey),
            isDisabled: isBusy,
            extraActionTitle: task.done ? nil : copy.complete,
            onExtra: { Task { await completeTask(task) } },
            onOpen: { sheet = .task(task) },
            onPin: { Task { await setTaskPinned(task.pinKey, pinned: !pinnedTaskIDs.contains(task.pinKey)) } },
            onDelete: { pendingDeletion = .task(task) }
        ) {
            JarvisTaskRowContent(
                task: task, copy: copy, today: today, isPinned: isPinned, isBusy: isBusy,
                onComplete: { Task { await completeTask(task) } }
            )
        }
        .overlay(alignment: .bottom) { JarvisHairline().padding(.leading, JarvisNotesPageLayout.rowDividerLeadingInset(theme)).opacity(last ? 0 : 1) }
        .jarvisLazyRowSurface(first: first, last: last)
    }

    // MARK: Graph

    /// The graph limited to the chosen folder scope. Nothing is added or inferred.
    func scopedGraph(_ source: KnowledgeGraph) -> KnowledgeGraph {
        JarvisNotesPresentation.graph(source, in: selectedFolder)
    }

    private var graphPage: some View {
        Group {
            if let graph {
                let scoped = scopedGraph(graph)
                if scoped.nodes.isEmpty {
                    stateView(icon: "point.3.connected.trianglepath.dotted", title: copy.emptyGraph, retry: nil)
                } else {
                    VStack(spacing: JarvisDesignTokens.notesSectionSpacing) {
                        if isSearching { graphSearchStatus }
                        JarvisNotesGraphView(
                            graph: scoped,
                            copy: copy,
                            onOpen: { node in await openNote(path: node.path) },
                            onShowList: { sheet = .graphList },
                            searchMatches: Set(graphSearch?.hits.map(\.nodeId) ?? []),
                            recenterToken: graphResetVersion
                        )
                        if isSearching, let hits = graphSearch?.hits, !hits.isEmpty { graphSearchRows(hits) }
                    }
                    .padding(.horizontal, JarvisDesignTokens.notesHorizontalInset)
                    // The dock's own top padding is the gap, so the results sit as far above the dock's first row as
                    // its two rows sit apart.
                }
            } else if failedReads.contains(.graph) {
                stateView(
                    icon: "point.3.connected.trianglepath.dotted", title: copy[.graphUnavailable],
                    retry: loadRetryUnavailable ? nil : refreshCurrent
                )
            } else {
                JarvisLoadingView(title: copy.loading)
            }
        }
    }

    @ViewBuilder
    private var graphSearchStatus: some View {
        if searchLoading {
            JarvisLoadingView(title: copy.loading, size: .inline)
        } else if let searchError {
            Text(searchError).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
        } else if graphSearch?.hits.isEmpty == true {
            Text(copy.noResults).font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
        }
    }

    /// Matching rows are the accessible alternative to focusing nodes on the canvas.
    private func graphSearchRows(_ hits: [KnowledgeSearchHit]) -> some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                ForEach(hits, id: \.nodeId) { hit in
                    if let node = graph?.nodes.first(where: { $0.id == hit.nodeId }) {
                        JarvisDetailRow(
                            title: node.title, subtitle: JarvisNoteTitle.location(path: node.path),
                            systemImage: "doc.text", identifier: "notes.graph.hit.\(node.path)",
                            action: { Task { await openNote(path: node.path) } }
                        )
                    }
                }
            }
        .jarvisRoundedRowSurface()
        }
        // Few results sit against the dock, not at the top of the 220 pt window.
        .defaultScrollAnchor(.bottom, for: .alignment)
        .frame(maxHeight: JarvisNotesPageLayout.searchWindowHeight(theme))
    }

    // MARK: Search

    private var visibleSearchNotes: [KnowledgeSearchHit] {
        searchContext == currentSearchContext ? graphSearch?.hits ?? [] : []
    }

    private var visibleSearchTasks: [VaultTask] {
        searchContext == currentSearchContext ? taskSearch?.items ?? [] : []
    }

    private var scopeName: String {
        switch searchScope {
        case .all: copy.all
        case .notes: copy.notes
        case .tasks: copy.tasks
        }
    }

    var searchContent: some View {
        let notes = searchScope == .tasks ? [] : visibleSearchNotes
        let tasks = searchScope == .notes ? [] : visibleSearchTasks
        let today = taskSearch?.today ?? taskList?.today ?? ""
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if searchLoading {
                    JarvisLoadingView(title: copy.loading, size: .inline).jarvisPadding(.top, .large).frame(maxWidth: .infinity)
                }
                if let searchError {
                    stateView(icon: "wifi.exclamationmark", title: searchError, retry: searchRetryUnavailable ? nil : refreshCurrent)
                        .frame(minHeight: JarvisNotesPageLayout.errorStateHeight(theme))
                }
                if !searchLoading, searchError == nil, notes.isEmpty, tasks.isEmpty {
                    VStack(spacing: JarvisDesignTokens.notesSectionSpacing) {
                        Text(String(format: copy[.noResultsFor], trimmedSearch, scopeName))
                            .font(.body)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .multilineTextAlignment(.center)
                        JarvisLabelledButton(title: copy.clearSearch, identifier: "notes.search.clearResults") { searchText = "" }
                    }
                    .frame(maxWidth: .infinity, minHeight: JarvisNotesPageLayout.emptyFolderHeight(theme))
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("notes.search.empty")
                }
                if !notes.isEmpty {
                    sectionHeader(copy.notes, count: notes.count)
                    ForEach(notes, id: \.nodeId) { hit in
                        if let node = graphSearch?.graph.nodes.first(where: { $0.id == hit.nodeId }) {
                            let isFirst = hit.nodeId == notes.first?.nodeId
                            let isLast = hit.nodeId == notes.last?.nodeId
                            JarvisRowButton(identifier: "notes.search.note.\(node.path)", action: { Task { await openNote(path: node.path) } }) {
                                HStack(spacing: JarvisDesignTokens.notesSectionSpacing) {
                                    JarvisIcon(.docText)
                                        .font(.system(size: JarvisDesignTokens.notesIconSize + 4))
                                        .foregroundStyle(JarvisPalette.shared.primaryColor)
                                        .accessibilityHidden(true)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(node.title).font(.headline).foregroundStyle(JarvisTextTone.primary.style)
                                        Text(hit.snippet.isEmpty ? JarvisNoteTitle.location(path: node.path) : hit.snippet)
                                            .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                                            .lineLimit(JarvisNotesPageMetrics.notesSearchSnippetLineLimit)
                                    }
                                    Spacer(minLength: 0)
                                    JarvisIcon(.chevronRight).font(.footnote.weight(.semibold))
                                        .foregroundStyle(Color.secondary.opacity(0.7)).accessibilityHidden(true)
                                }
                                .jarvisPadding(.horizontal, .large)
                                .jarvisPadding(.vertical, .small)
                                .overlay(alignment: .bottom) { rowDivider(isLast) }
                            }
                            .disabled(openingNotePaths.contains(node.path))
                            .jarvisLazyRowSurface(first: isFirst, last: isLast)
                        }
                    }
                }
                if !tasks.isEmpty {
                    sectionHeader(copy.tasks, count: tasks.count)
                    ForEach(tasks) { task in
                        let isFirst = task.id == tasks.first?.id
                        let isLast = task.id == tasks.last?.id
                        JarvisRowButton(identifier: "notes.search.task.\(task.id)", action: { sheet = .task(task) }) {
                            JarvisTaskRowContent(
                                task: task, copy: copy, today: today, isBusy: pendingTaskIDs.contains(task.id),
                                onComplete: { Task { await completeTask(task) } }
                            )
                            .overlay(alignment: .bottom) { rowDivider(isLast) }
                        }
                        .jarvisLazyRowSurface(first: isFirst, last: isLast)
                    }
                }
            }
            .padding(.horizontal, JarvisDesignTokens.notesHorizontalInset)
            .padding(.bottom, JarvisNotesPageLayout.contentBottomInset(theme))
        }
        .scrollDismissesKeyboard(.interactively)
        .accessibilityIdentifier("notes.search.results")
    }

    // MARK: Shared states

    func stateView(icon: String, title: String, retry: (() -> Void)?) -> some View {
        VStack(spacing: JarvisDesignTokens.notesSectionSpacing) {
            Image(systemName: icon)
                .font(.system(size: JarvisNotesPageMetrics.notesEmptyIconSize))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityHidden(true)
            Text(title)
                .font(.body)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .multilineTextAlignment(.center)
            if let retry {
                JarvisLabelledButton(title: copy.retry, identifier: "notes.retry", isEmphasised: true, action: retry)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(JarvisDesignTokens.notesHorizontalInset)
        .accessibilityElement(children: .contain)
    }
}

struct JarvisPinnedNoteTile: View {
    @Environment(\.jarvisTheme) private var theme
    let title: String
    let location: String
    let opening: Bool
    var showsPin = true

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                JarvisIcon(opening ? .hourglass : .docText)
                Spacer()
                if showsPin { JarvisIcon(.pinFill).font(.caption) }
            }.foregroundStyle(JarvisPalette.shared.primaryColor)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.headline)
                    .lineLimit(2, reservesSpace: true)
                    .truncationMode(.tail)
                Text(location)
                    .font(.caption).foregroundStyle(JarvisTextTone.secondary.style).lineLimit(1)
            }
        }.jarvisPadding(.medium).frame(maxWidth: .infinity, minHeight: JarvisNotesPageLayout.pinnedTileHeight(theme), alignment: .topLeading)
    }
}
