import JarvisCore
import SwiftUI

// The results of Search (ScreenPhoneSearch). The shell owns the field and the dimmed page; this overlay adds what
// grows upward from the field: the recent searches, the kind filter, the results grouped by kind with the best match
// lowest, the "Ask Jarvis" row and a result opened in place.
//
// Sources today are the vault's notes and tasks. Events, chat and health have no search route yet, so the overlay
// says so instead of showing nothing.

private enum JarvisSearchMetrics {
    static let rowMinHeight: CGFloat = 44
    static let previewCount = 3
    static let recentLimit = 5
    static let debounce: Duration = .milliseconds(300)
    static let titleSize: CGFloat = 14.5
    static let detailSize: CGFloat = 12
    static let bodySize: CGFloat = 14
    static let headerClearance: CGFloat = 8
    static let recentsKey = "jarvis.search.recents"
}

enum JarvisSearchKind: String, CaseIterable, Identifiable {
    case all, notes, tasks

    var id: String { rawValue }
    var title: String {
        switch self {
        case .all: "All"
        case .notes: "Notes"
        case .tasks: "Tasks"
        }
    }
}

struct JarvisSearchNoteHit: Identifiable, Equatable {
    let id: String
    let title: String
    let folder: String
    let snippet: String
}

/// What the overlay has found for the words in the field. One search runs at a time; a newer one cancels the older.
@MainActor @Observable final class JarvisSearchResultsModel {
    private(set) var notes: [JarvisSearchNoteHit] = []
    private(set) var tasks: [VaultTask] = []
    private(set) var isSearching = false
    private(set) var failed = false
    private(set) var searchedQuery = ""
    private(set) var recents: [String]
    private let client: JarvisNotesClient?
    private var running: Task<Void, Never>?

    init(client: JarvisNotesClient?) {
        self.client = client
        recents = UserDefaults.standard.stringArray(forKey: JarvisSearchMetrics.recentsKey) ?? []
    }

    func count(_ kind: JarvisSearchKind) -> Int {
        switch kind {
        case .all: notes.count + tasks.count
        case .notes: notes.count
        case .tasks: tasks.count
        }
    }

    func update(query: String) {
        running?.cancel()
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            notes = []
            tasks = []
            failed = false
            isSearching = false
            searchedQuery = ""
            return
        }
        isSearching = true
        running = Task { [weak self] in
            try? await Task.sleep(for: JarvisSearchMetrics.debounce)
            guard !Task.isCancelled else { return }
            await self?.run(trimmed)
        }
    }

    func retry(query: String) { update(query: query) }

    private func run(_ query: String) async {
        guard let client else {
            failed = true
            isSearching = false
            return
        }
        async let graph = try? client.searchGraph(query)
        async let taskList = try? client.tasks(query: query, state: .all)
        let (found, listed) = await (graph, taskList)
        guard !Task.isCancelled else { return }
        searchedQuery = query
        failed = found == nil && listed == nil
        if let found {
            let nodes = Dictionary(found.graph.nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            notes = found.hits.compactMap { hit in
                nodes[hit.nodeId].map {
                    JarvisSearchNoteHit(id: $0.path, title: $0.title, folder: $0.folder, snippet: hit.snippet)
                }
            }
        } else {
            notes = []
        }
        tasks = listed?.items ?? []
        isSearching = false
    }

    func remember(_ query: String) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        recents.removeAll { $0.caseInsensitiveCompare(trimmed) == .orderedSame }
        recents.insert(trimmed, at: 0)
        recents = Array(recents.prefix(JarvisSearchMetrics.recentLimit))
        save()
    }

    func forget(_ query: String) {
        recents.removeAll { $0 == query }
        save()
    }

    func clearRecents() {
        recents = []
        save()
    }

    private func save() {
        UserDefaults.standard.set(recents, forKey: JarvisSearchMetrics.recentsKey)
    }
}

private enum JarvisSearchOpened: Equatable {
    case note(JarvisSearchNoteHit)
    case task(VaultTask)
}

struct JarvisSearchResultsOverlay: View {
    @Bindable var shell: JarvisShellModel
    let bottomInset: CGFloat
    let onOpen: (JarvisDestination) -> Void
    let onAsk: (String) -> Void
    @State private var model: JarvisSearchResultsModel
    @State private var kind: JarvisSearchKind = .all
    @State private var expanded = Set<JarvisSearchKind>()
    @State private var opened: JarvisSearchOpened?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    init(shell: JarvisShellModel, bottomInset: CGFloat, notesClient: JarvisNotesClient?,
         onOpen: @escaping (JarvisDestination) -> Void, onAsk: @escaping (String) -> Void) {
        self.shell = shell
        self.bottomInset = bottomInset
        self.onOpen = onOpen
        self.onAsk = onAsk
        _model = State(initialValue: JarvisSearchResultsModel(client: notesClient))
    }

    private var query: String { shell.query.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .bottom) {
                design.palette.scrim
                    .ignoresSafeArea()
                    .onTapGesture { shell.dismissSearch() }
                    .accessibilityHidden(true)
                VStack(spacing: theme.spacing.small) {
                    Group {
                        // Each part is its own type (#2454): as one type the overlay came close to the size that
                        // overflowed the phone's main-thread stack on other pages.
                        if let opened {
                            openedResult(opened).jarvisTypeBoundary()
                        } else {
                            ViewThatFits(in: .vertical) {
                                results.jarvisTypeBoundary()
                                ScrollView { results.jarvisTypeBoundary() }.scrollIndicators(.hidden)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .bottom)
                    .background {
                        JarvisFloatingFill(shape: RoundedRectangle(cornerRadius: theme.radius.surface,
                                                                  style: .continuous))
                            .overlay {
                                RoundedRectangle(cornerRadius: theme.radius.surface, style: .continuous)
                                    .strokeBorder(design.palette.line, lineWidth: 1)
                            }
                    }
                    .opacity(shouldShowPanel ? 1 : 0)
                    .accessibilityIdentifier("search.results")
                    // The minimised call stands between the results and the field (#2994).
                    if shell.callDockHeight > 0 {
                        Color.clear.frame(height: shell.callDockHeight).allowsHitTesting(false)
                    }
                    VStack(spacing: theme.spacing.small) {
                        if opened == nil { kindBar.jarvisTypeBoundary() }
                        JarvisSearchBar(text: $shell.query) { shell.dismissSearch() }
                            .gesture(DragGesture(minimumDistance: 12).onEnded { value in
                                if value.translation.height > 40 { shell.dismissSearch() }
                            })
                    }
                    .jarvisScreenPanel()
                }
                .padding(.horizontal, theme.spacing.medium)
                .padding(.top, proxy.safeAreaInsets.top + JarvisSearchMetrics.headerClearance)
                .padding(.bottom, bottomInset + theme.spacing.small)
            }
        }
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { shell.dismissSearch() }
        .onChange(of: shell.query, initial: true) { _, value in
            opened = nil
            model.update(query: value)
        }
        .onDisappear { model.update(query: "") }
    }

    private var shouldShowPanel: Bool { opened != nil || !query.isEmpty || !model.recents.isEmpty }

    // MARK: Results

    @ViewBuilder
    private var results: some View {
        VStack(alignment: .leading, spacing: 0) {
            if query.isEmpty {
                recentsList
            } else if model.failed {
                JarvisFailureNotice(
                    title: "Search did not finish",
                    message: "Nothing was changed. Check the connection and try again.",
                    actionTitle: "Try again"
                ) { model.retry(query: shell.query) }
            } else if model.isSearching && model.count(.all) == 0 {
                JarvisLoadingPlaceholder(shape: .rows(4), label: "Searching")
                    .padding(theme.spacing.large)
            } else if model.count(.all) == 0 {
                JarvisEmptyState(
                    title: "No notes or tasks match \u{201C}\(query)\u{201D}.",
                    message: "Events, chat and health are not searched yet."
                )
            } else {
                // The best match is the lowest row, so the group with the notes comes last (nearest the field).
                if showsGroup(.tasks) { group(.tasks) }
                if showsGroup(.notes) { group(.notes) }
            }
            if !query.isEmpty { askRow }
        }
    }

    private func showsGroup(_ group: JarvisSearchKind) -> Bool {
        (kind == .all || kind == group) && model.count(group) > 0
    }

    @ViewBuilder
    private func group(_ group: JarvisSearchKind) -> some View {
        let total = model.count(group)
        let isOpen = expanded.contains(group) || kind == group
        let limit = isOpen ? total : min(total, JarvisSearchMetrics.previewCount)
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                JarvisGroupHeading(title: group.title, count: total)
                Spacer(minLength: 0)
                if total > JarvisSearchMetrics.previewCount && kind == .all {
                    Button(isOpen ? "Fewer" : "All \(total)") {
                        if !expanded.insert(group).inserted { expanded.remove(group) }
                    }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("search.all.\(group.rawValue)")
                }
            }
            .padding(.horizontal, theme.spacing.medium)
            // Best match lowest: the list is drawn from the weakest of the shown rows to the best.
            switch group {
            case .notes:
                ForEach(Array(model.notes.prefix(limit).reversed())) { hit in noteRow(hit) }
            case .tasks:
                ForEach(Array(model.tasks.prefix(limit).reversed())) { task in taskRow(task) }
            case .all:
                EmptyView()
            }
        }
    }

    private func noteRow(_ hit: JarvisSearchNoteHit) -> some View {
        resultRow(
            title: hit.title,
            detail: hit.folder.isEmpty ? hit.snippet : hit.folder,
            icon: .docText,
            identifier: "search.result.note.\(hit.id)"
        ) { opened = .note(hit) }
    }

    private func taskRow(_ task: VaultTask) -> some View {
        resultRow(
            title: task.text,
            detail: [task.dueDate, task.heading].compactMap { $0 }.joined(separator: " · "),
            icon: task.done ? .checkmarkCircleFill : .circle,
            identifier: "search.result.task.\(task.id)"
        ) { opened = .task(task) }
    }

    private func resultRow(title: String, detail: String, icon: JarvisIconName, identifier: String,
                           action: @escaping () -> Void) -> some View {
        let palette = design.palette
        return Button(action: action) {
            HStack(spacing: theme.spacing.medium) {
                JarvisIcon(icon)
                    .font(JarvisFont.font(size: JarvisSearchMetrics.bodySize))
                    .foregroundStyle(palette.inkMuted)
                    .frame(width: theme.size.icon)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    JarvisSearchHighlight.text(title, query: query, base: palette.ink, mark: palette.accentInk,
                                               markFill: palette.accentSoft)
                        .font(JarvisFont.font(size: JarvisSearchMetrics.titleSize))
                        .lineLimit(1)
                    if !detail.isEmpty {
                        JarvisSearchHighlight.text(detail, query: query, base: palette.inkFaint,
                                                   mark: palette.accentInk, markFill: palette.accentSoft)
                            .font(JarvisFont.font(size: JarvisSearchMetrics.detailSize))
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, theme.spacing.medium)
            .frame(maxWidth: .infinity, minHeight: JarvisSearchMetrics.rowMinHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(identifier)
    }

    /// The one row that leaves the page: it hands the words to Jarvis and the answer comes in Chat.
    private var askRow: some View {
        let palette = design.palette
        return Button {
            model.remember(query)
            onAsk(query)
        } label: {
            HStack(spacing: theme.spacing.medium) {
                JarvisIcon(systemName: "sparkles")
                    .font(JarvisFont.font(size: JarvisSearchMetrics.bodySize))
                    .foregroundStyle(palette.accentInk)
                    .frame(width: theme.size.icon)
                    .accessibilityHidden(true)
                Text("Ask Jarvis \u{201C}\(query)\u{201D}")
                    .font(JarvisFont.font(size: JarvisSearchMetrics.titleSize, weight: .medium))
                    .foregroundStyle(palette.ink)
                    .lineLimit(1)
                Spacer(minLength: 0)
                Text("Open in Chat")
                    .font(JarvisFont.font(size: JarvisSearchMetrics.detailSize))
                    .foregroundStyle(palette.inkFaint)
            }
            .padding(.horizontal, theme.spacing.medium)
            .frame(maxWidth: .infinity, minHeight: JarvisSearchMetrics.rowMinHeight, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("search.ask")
    }

    private var recentsList: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                JarvisGroupHeading(title: "Recent searches")
                Spacer(minLength: 0)
                Button("Clear") { model.clearRecents() }
                    .buttonStyle(JarvisDesignButtonStyle(.ghost, isSmall: true))
                    .accessibilityIdentifier("search.recents.clear")
            }
            .padding(.horizontal, theme.spacing.medium)
            ForEach(Array(model.recents.reversed()), id: \.self) { recent in
                HStack(spacing: 0) {
                    Button { shell.query = recent } label: {
                        Text(recent)
                            .font(JarvisFont.font(size: JarvisSearchMetrics.titleSize))
                            .foregroundStyle(design.palette.ink)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, minHeight: JarvisSearchMetrics.rowMinHeight, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("search.recent.\(recent)")
                    Button { model.forget(recent) } label: {
                        JarvisIcon(.xmark)
                            .font(JarvisFont.font(size: JarvisSearchMetrics.detailSize, weight: .semibold))
                            .foregroundStyle(design.palette.inkFaint)
                            .frame(width: JarvisSearchMetrics.rowMinHeight, height: JarvisSearchMetrics.rowMinHeight)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Remove \(recent)")
                    .accessibilityIdentifier("search.recent.remove.\(recent)")
                }
                .padding(.leading, theme.spacing.medium)
            }
        }
    }

    // MARK: Filter

    private var kindBar: some View {
        HStack(spacing: theme.spacing.xSmall) {
            ForEach(JarvisSearchKind.allCases) { option in
                JarvisChip(
                    title: query.isEmpty ? option.title : "\(option.title) \(model.count(option))",
                    isOn: kind == option,
                    identifier: "search.kind.\(option.rawValue)"
                ) { kind = option }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, theme.spacing.small)
    }

    // MARK: A result opened in place

    @ViewBuilder
    private func openedResult(_ result: JarvisSearchOpened) -> some View {
        let palette = design.palette
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            HStack(spacing: theme.spacing.small) {
                JarvisIconButton(title: "Back to results", systemImage: "chevron.left", identifier: "search.opened.back") {
                    opened = nil
                }
                Text(openedTitle(result))
                    .font(JarvisFont.font(size: JarvisSearchMetrics.titleSize, weight: .semibold))
                    .foregroundStyle(palette.ink)
                    .lineLimit(2)
                Spacer(minLength: 0)
            }
            Text(openedBody(result))
                .font(JarvisFont.font(size: JarvisSearchMetrics.bodySize))
                .foregroundStyle(palette.inkMuted)
                .fixedSize(horizontal: false, vertical: true)
            JarvisLabelledButton(
                title: openedActionTitle(result),
                identifier: "search.opened.open",
                isFullWidth: true,
                role: .primary
            ) {
                model.remember(query)
                onOpen(openedDestination(result))
            }
        }
        .padding(theme.spacing.medium)
    }

    private func openedTitle(_ result: JarvisSearchOpened) -> String {
        switch result {
        case .note(let hit): hit.title
        case .task(let task): task.text
        }
    }

    private func openedBody(_ result: JarvisSearchOpened) -> String {
        switch result {
        case .note(let hit):
            return hit.snippet.isEmpty ? hit.folder : hit.snippet
        case .task(let task):
            let parts = [task.done ? "Done" : "Open", task.dueDate.map { "Due \($0)" }, task.heading, task.notes]
            return parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
        }
    }

    private func openedActionTitle(_ result: JarvisSearchOpened) -> String {
        switch result {
        case .note: "Open in Notes"
        case .task: "Open in Notes"
        }
    }

    private func openedDestination(_ result: JarvisSearchOpened) -> JarvisDestination {
        // Tasks live in the Notes area, so both kinds open there.
        .notes
    }
}

/// The matched letters, marked: the accent ink on the accent-soft fill.
enum JarvisSearchHighlight {
    static func text(_ source: String, query: String, base: Color, mark: Color, markFill: Color) -> Text {
        var attributed = AttributedString(source)
        attributed.foregroundColor = base
        for word in query.split(separator: " ") {
            var start = attributed.startIndex
            while start < attributed.endIndex,
                  let range = attributed[start...].range(of: word, options: .caseInsensitive) {
                attributed[range].foregroundColor = mark
                attributed[range].backgroundColor = markFill
                start = range.upperBound
            }
        }
        return Text(attributed)
    }
}
