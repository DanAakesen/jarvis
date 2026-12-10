import Foundation
import JarvisCore
import SwiftUI
import UIKit

enum JarvisNotesMetrics {
    static let hairlineThickness: CGFloat = 0.5
    static let rowMinimumHeight: CGFloat = 52
    static let iconSize: CGFloat = 18
    static let searchDebounceMilliseconds: Int64 = 250
    static var highlight: Color { JarvisDesignPalette.current.caution.opacity(0.32) }
}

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
    /// The dock's own inset already keeps the last row above it; this is the round plus that floats above the dock.
    static func barClearance(_ theme: JarvisSwiftUITheme) -> CGFloat { scaled(72, theme) }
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
        case .notes: notesListPage
        case .tasks: tasksPage
        case .graph: graphPage
        }
    }

    // MARK: Notes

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

    private func sectionHeader(_ title: String, count: Int? = nil) -> some View {
        JarvisSectionHeadline(title, count: count)
            .jarvisPadding(.top, .small)
            .jarvisPadding(.bottom, .compact)
    }

    private func rowDivider(_ last: Bool) -> some View {
        JarvisHairline().padding(.leading, JarvisNotesPageLayout.rowDividerLeadingInset(theme)).opacity(last ? 0 : 1)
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
            .jarvisPadding(.horizontal, .large)
            .padding(.bottom, JarvisNotesPageLayout.barClearance(theme))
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
                    JarvisThemeVStack(spacing: .medium) {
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
                    .jarvisPadding(.horizontal, .large)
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
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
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
                    JarvisThemeVStack(spacing: .medium) {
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
                                JarvisThemeHStack(spacing: .medium) {
                                    JarvisIcon(.docText)
                                        .font(.system(size: JarvisNotesMetrics.iconSize + 4))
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
            .jarvisPadding(.horizontal, .large)
            .padding(.bottom, JarvisNotesPageLayout.contentBottomInset(theme))
        }
        .scrollDismissesKeyboard(.interactively)
        .accessibilityIdentifier("notes.search.results")
    }

    // MARK: Shared states

    func stateView(icon: String, title: String, retry: (() -> Void)?) -> some View {
        JarvisStateView(
            title: title,
            systemImage: icon,
            fillsAvailableHeight: true,
            identifier: "notes.state",
            action: retry.map {
                AnyView(JarvisLabelledButton(title: copy.retry, identifier: "notes.retry", isEmphasised: true, action: $0))
            },
            spacing: theme.spacing.medium,
            contentPadding: theme.spacing.large,
            titleFont: .body,
            titleColor: .secondary,
            systemImageFont: .system(size: JarvisNotesPageMetrics.notesEmptyIconSize),
            systemImageColor: .secondary
        )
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
