import CryptoKit
import JarvisCore
import SwiftUI

private enum WorkspacesMetrics {
    static let contentInset: CGFloat = 20
    static let emptyStateHeight: CGFloat = 180
    static let searchDebounceMilliseconds: Int64 = 250
    static let openedFeedbackMilliseconds: Int64 = 1_600
}

struct WorkspacesView: View {
    @MainActor final class Memory {
        var query = ""
        var kind: SavedWorkspaceKind?
        var items: [SavedWorkspaceItem]?
        var hasMore = false
    }

    private let memory: Memory

    init(runtime: WorkspaceRuntime, memory: Memory? = nil) {
        let memory = memory ?? Memory()
        self.runtime = runtime
        self.memory = memory
        _query = State(initialValue: memory.query)
        _selectedKind = State(initialValue: memory.kind)
        _previousQuery = State(initialValue: normalizedQuery(memory.query))
        if let page = memory.items, runtime.workspacesClient != nil {
            _items = State(initialValue: page)
            _hasLoadedPage = State(initialValue: true)
            _hasMore = State(initialValue: memory.hasMore)
            _loadedFilterKey = State(initialValue: "\(normalizedQuery(memory.query))|\(memory.kind?.rawValue ?? "")")
            _loadState = State(initialValue: .ready)
        }
    }

    @ObservedObject var runtime: WorkspaceRuntime
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.jarvisTheme) private var theme
    @State private var loadState: LoadState = .loading
    @State private var signInRequired = false
    @State private var items: [SavedWorkspaceItem] = []
    @State private var query = ""
    @State private var selectedKind: SavedWorkspaceKind?
    @State private var reloadID = 0
    @State private var handledReload = 0
    @State private var previousQuery = ""
    @State private var loadedFilterKey = ""
    @State private var hasLoadedPage = false
    @State private var loadRequestID = UUID()
    @State private var busyItems: Set<String> = []
    @State private var loadingOlder = false
    @State private var hasMore = false
    @State private var notice: String?
    @State private var openedItemID: String?
    @State private var openedFeedbackTask: Task<Void, Never>?
    @State private var renameTarget: SavedWorkspaceItem?
    @State private var renameTitle = ""

    private var language: JarvisAppLanguage {
        .default
    }

    var body: some View {
        results
        .jarvisPageChrome(title: text(.title), language: language) { EmptyView() }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            searchField
                .padding(.top, theme.spacing.large / 2)
                .padding(.bottom, theme.spacing.large / 2)
        }
        .onDisappear {
            memory.query = query
            memory.kind = selectedKind
            memory.items = isCurrentFilter && hasLoadedPage ? items : nil
            memory.hasMore = hasMore
        }
        .task(id: "\(filterKey)|\(reloadID)") {
            do {
                let search = normalizedQuery(query)
                let typing = !search.isEmpty && search != previousQuery
                previousQuery = search
                let force = handledReload != reloadID
                handledReload = reloadID
                if loadedFilterKey != filterKey {
                    items = []
                    hasLoadedPage = false
                    notice = nil
                    hasMore = false
                    loadState = .loading
                }
                if typing, !force {
                    try await Task.sleep(for: .milliseconds(WorkspacesMetrics.searchDebounceMilliseconds))
                }
                try Task.checkCancellation()
                await load(force: force)
            } catch {
                return
            }
        }
        .alert(
            text(.rename),
            isPresented: Binding(
                get: { renameTarget != nil },
                set: { if !$0 { renameTarget = nil } }
            )
        ) {
            TextField(text(.titleField), text: $renameTitle)
                .textInputAutocapitalization(.sentences)
            Button(text(.save)) { Task { await rename() } }
                .disabled(renameTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            Button(text(.cancel), role: .cancel) { renameTarget = nil }
        }
        .environment(\.locale, language.locale)
    }

    private var connectionStatus: some View {
        Label(runtime.connectionStatus.title(language: language), systemImage: runtime.connectionStatus.symbolName)
            .font(JarvisFont.font(.bodySmall))
                .foregroundStyle(runtime.connectionStatus == .connected ? Color.secondary : JarvisStatusRole.disconnected.color)
            .frame(maxWidth: .infinity, alignment: .leading)
            .jarvisPadding(.top, .large)
            .accessibilityLabel(formatted(.connectionLabel, runtime.connectionStatus.title(language: language)))
    }

    private var kindFilters: some View {
        ScrollView(.horizontal) {
            JarvisThemeHStack(spacing: .medium) {
                kindFilterButton(title: text(.allKinds), kind: nil)
                ForEach(SavedWorkspaceKind.allCases, id: \.self) { kind in
                    kindFilterButton(title: kindLabel(kind), kind: kind)
                }
            }
        }
        .scrollIndicators(.hidden)
        .accessibilityLabel(text(.filterByKind))
        .accessibilityIdentifier("workspaces.filters")
    }

    private func kindFilterButton(title: String, kind: SavedWorkspaceKind?) -> some View {
        let selected = selectedKind == kind
        return JarvisLabelledButton(
            title: title,
            systemImage: selected ? "checkmark" : nil,
            isSelected: selected,
            usesSelectionFeedback: true
        ) {
            JarvisMotion.animate(.snappy(duration: JarvisThemeSpec.baseline.motion.short),
                                 profileScale: theme.motion.scale, reduceMotion: reduceMotion) {
                selectedKind = selected ? nil : kind
            }
        }
    }

    private var searchField: some View {
        JarvisThemeHStack(spacing: .medium) {
            JarvisIcon(.magnifyingGlass)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityHidden(true)
            TextField(text(.search), text: $query)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityLabel(text(.search))
                .accessibilityIdentifier("workspaces.search")
            if !query.isEmpty {
                JarvisIconButton(
                    title: text(.clearSearch),
                    systemImage: "xmark.circle.fill",
                    identifier: "workspaces.search.clear"
                ) { query = "" }
            }
        }
        .padding(.leading, WorkspacesMetrics.contentInset)
        .padding(.trailing, query.isEmpty ? WorkspacesMetrics.contentInset : 4)
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .jarvisGlassSurface()
        .jarvisFloatingBackdrop(Capsule())
        .padding(.horizontal, WorkspacesMetrics.contentInset)
        .padding(.bottom, theme.spacing.large / 2)
    }

    private var filterKey: String { "\(normalizedQuery(query))|\(selectedKind?.rawValue ?? "")" }
    private var isCurrentFilter: Bool { loadedFilterKey == filterKey }
    private var isInitialLoading: Bool { !isCurrentFilter || (loadState == .loading && !hasLoadedPage) }

    @ViewBuilder private var pageHead: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if isCurrentFilter && hasLoadedPage {
                JarvisPageHeadline(phrase: JarvisPagePhrase(markup: formatted(.pageSummary, items.count)))
            }
            JarvisPageHeroCard(title: jarvisInsightsText(.overview, language)) {
                JarvisPageStatGrid(
                    stats: SavedWorkspaceKind.allCases.map { kind in
                        JarvisPageStat(
                            id: kind.rawValue,
                            value: isCurrentFilter && hasLoadedPage ? items.filter { $0.kind == kind }.count : nil,
                            label: kindLabel(kind), systemImage: symbol(for: kind),
                            isLoading: isInitialLoading
                        )
                    },
                    language: language
                )
            }
            .accessibilityIdentifier("workspaces.hero")
            connectionStatus
            kindFilters
            if isInitialLoading {
                JarvisLoadingView(title: text(.loading), size: .inline)
                    .accessibilityIdentifier("workspaces.loading")
            }
            if let notice {
                Text(notice).font(JarvisFont.font(.bodySmall)).foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityAddTraits(.updatesFrequently)
            }
            if loadState == .stale {
                JarvisLabelledButton(title: text(.retry)) { refresh() }
            }
        }
        .jarvisPadding(.horizontal, .large)
    }

    private var results: some View {
        JarvisList(customRowBackgrounds: true, head: { pageHead }) {
            if isInitialLoading {
                EmptyView()
            } else if items.isEmpty {
                Section {
                    statePanel
                        .listRowBackground(JarvisGlassRowBackground())
                        .listRowSeparator(.hidden)
                }
            } else {
                if loadState == .stale {
                    Section {
                        Label(text(.offlineSaved), systemImage: "wifi.slash")
                            .font(JarvisFont.font(.bodySmall))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .jarvisPadding(.vertical, .medium)
                            .listRowBackground(JarvisGlassRowBackground())
                            .listRowSeparator(.hidden)
                    }
                }
                ForEach(SavedWorkspaceGrouping.groups(items, now: Date()), id: \.title) { group in
                    Section {
                        ForEach(group.items) { item in
                            workspaceRow(item)
                        }
                    } header: {
                        JarvisSectionHeadline(groupTitle(group.title))
                            .textCase(nil)
                    }
                }
                if hasMore {
                    Section {
                        JarvisLabelledButton(
                            title: text(.showOlder),
                            isBusy: loadingOlder,
                            isDisabled: loadState == .loading,
                            isFullWidth: true
                        ) { Task { await loadOlder() } }
                        .listRowBackground(JarvisGlassRowBackground())
                        .listRowSeparator(.hidden)
                    }
                }
            }
        }
        .listStyle(.plain)
        .refreshable { await load(force: true) }
    }

    @ViewBuilder
    private var statePanel: some View {
        switch loadState {
        case .loading:
            JarvisLoadingView(title: text(.loading), size: .inline)
        case .ready where !normalizedQuery(query).isEmpty || selectedKind != nil:
            JarvisThemeVStack(spacing: .large) {
                Label(text(.noMatching), systemImage: "magnifyingglass")
                    .font(JarvisFont.font(.heading))
                JarvisLabelledButton(title: text(.clearFilters)) {
                    query = ""
                    selectedKind = nil
                }
            }
            .frame(maxWidth: .infinity, minHeight: WorkspacesMetrics.emptyStateHeight)
        case .ready:
            Label(text(.noSavedItems), systemImage: "square.stack.3d.up")
                .font(JarvisFont.font(.heading))
                .frame(maxWidth: .infinity, minHeight: WorkspacesMetrics.emptyStateHeight)
        case .error, .stale:
            JarvisThemeVStack(spacing: .large) {
                Label(errorTitle, systemImage: "exclamationmark.triangle")
                    .font(JarvisFont.font(.heading))
                if runtime.workspacesClient != nil && !signInRequired {
                    JarvisLabelledButton(title: text(.retry), action: refresh)
                }
            }
            .frame(maxWidth: .infinity, minHeight: WorkspacesMetrics.emptyStateHeight)
        }
    }

    private func workspaceRow(_ item: SavedWorkspaceItem) -> some View {
        JarvisThemeHStack(alignment: .top, spacing: .medium) {
            Button {
                Task { await open(item) }
            } label: {
                JarvisThemeHStack(alignment: .top, spacing: .medium) {
                    Image(systemName: symbol(for: item.kind))
                        .font(.system(size: JarvisSwiftUITheme.baseline.size.icon))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .frame(width: JarvisSwiftUITheme.baseline.size.icon, height: JarvisSwiftUITheme.baseline.size.icon)
                        .accessibilityHidden(true)
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(item.title)
                                .font(JarvisFont.font(.body, weight: .semibold))
                                .foregroundStyle(JarvisTextTone.primary.style)
                                .multilineTextAlignment(.leading)
                                .lineLimit(2)
                            Spacer(minLength: 4)
                            if openedItemID == item.id {
                                Label(text(.opened), systemImage: "checkmark")
                                    .font(JarvisFont.font(.caption))
                                    .foregroundStyle(JarvisTextTone.secondary.style)
                            }
                            Text(formatWhen(item.createdAt))
                                .font(JarvisFont.font(.caption))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .lineLimit(1)
                        }
                        Text(kindLabel(item.kind))
                            .font(JarvisFont.font(.caption))
                            .foregroundStyle(JarvisTextTone.secondary.style)
                        if !item.promptSummary.isEmpty {
                            Text(item.promptSummary)
                                .font(JarvisFont.font(.bodySmall))
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(busyItems.contains(item.id))
            .accessibilityLabel(formatted(.openItem, item.title, kindLabel(item.kind), formatWhen(item.createdAt)))
            .accessibilityHint(item.promptSummary.isEmpty ? "" : item.promptSummary)

            JarvisMenuButton(
                title: formatted(.actionsFor, item.title),
                systemImage: "ellipsis",
                identifier: "workspaces.item.actions",
                isDisabled: busyItems.contains(item.id)
            ) {
                Button(text(item.pinned ? .unpin : .pin), systemImage: item.pinned ? "pin.slash" : "pin") {
                    Task { await setPinned(item, pinned: !item.pinned) }
                }
                Button(text(.rename), systemImage: "pencil") {
                    renameTarget = item
                    renameTitle = item.title
                }
                Button(text(.remove), systemImage: "trash", role: .destructive) {
                    Task { await remove(item) }
                }
            }
        }
        .jarvisPadding(.vertical, .listRowVertical)
        .jarvisSwipeRow(leading: [
            .init(id: "workspaces.swipe.pin.\(item.id)", title: text(item.pinned ? .unpin : .pin),
                systemImage: item.pinned ? "pin.slash" : "pin") {
                Task { await setPinned(item, pinned: !item.pinned) }
            },
        ], trailing: [
            .init(id: "workspaces.swipe.remove.\(item.id)", title: text(.remove), systemImage: "trash", isDestructive: true) {
                Task { await remove(item) }
            },
        ], isEnabled: !busyItems.contains(item.id), nativeListInsets: EdgeInsets(
            top: 0,
            leading: JarvisSwiftUITheme.baseline.spacing.large,
            bottom: 0,
            trailing: JarvisSwiftUITheme.baseline.spacing.large
        ))
    }

    private var errorTitle: String {
        if signInRequired { return text(.signInRequired) }
        guard runtime.workspacesClient != nil else { return text(.configurationRequired) }
        if case .stale = loadState { return text(.unavailable) }
        return text(.loadFailed)
    }

    private func refresh() {
        loadState = .loading
        reloadID += 1
    }

    private func load(force: Bool = false) async {
        let requestedFilter = filterKey
        let requestID = UUID()
        loadRequestID = requestID
        if !isCurrentFilter {
            items = []
            hasLoadedPage = false
            hasMore = false
            loadedFilterKey = requestedFilter
        }
        guard let client = runtime.workspacesClient else {
            loadState = .error
            return
        }
        loadState = .loading
        signInRequired = false
        notice = nil
        let requestedQuery = normalizedQuery(query)
        let requestedKind = selectedKind
        // The file cache hex-encodes scope names. A full query can exceed a file name even before encoding.
        let scope = requestedQuery.isEmpty ? requestedFilter : SHA256.hash(data: Data(requestedFilter.utf8)).map { String(format: "%02x", $0) }.joined()
        let repository: JarvisRepository<[SavedWorkspaceItem]> = await JarvisAppCache.repository(.workspaces, scope: scope) { _ in
            .modified(try await client.search(query: requestedQuery, kind: requestedKind), validator: nil)
        }
        guard !Task.isCancelled, loadRequestID == requestID, filterKey == requestedFilter else { return }
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, loadRequestID == requestID, filterKey == requestedFilter else { return }
            switch update {
            case .cached(let page, let isStale):
                if !hasLoadedPage || !isStale { applyFirstPage(page) }
            case .fresh(let page):
                applyFirstPage(page)
            case .refreshing:
                break
            case .failed(let error, _):
                signInRequired = (error as? JarvisClientError) == .signInRequired
                if JarvisReadFailure.withdrawsValue(error) {
                    items = []
                    hasLoadedPage = false
                    hasMore = false
                }
                loadState = hasLoadedPage ? .stale : .error
                notice = hasLoadedPage ? text(.offlineNotice) : nil
            }
        }
        if !Task.isCancelled, loadRequestID == requestID, filterKey == requestedFilter, loadState == .loading {
            loadState = hasLoadedPage ? .stale : .error
        }
    }

    private func applyFirstPage(_ page: [SavedWorkspaceItem]) {
        let freshIDs = Set(page.map(\.id))
        let boundary = page.map { date(from: $0.createdAt) }.min()
        let older = hasLoadedPage && page.count >= JarvisWorkspacesClient.pageSize
            ? items.filter { !freshIDs.contains($0.id) && date(from: $0.createdAt) <= (boundary ?? .distantPast) } : []
        items = page + older
        hasLoadedPage = true
        if older.isEmpty { hasMore = page.count >= JarvisWorkspacesClient.pageSize }
        loadState = .ready
    }

    private func loadOlder() async {
        guard !loadingOlder,
              let client = runtime.workspacesClient,
              let oldest = items.min(by: { date(from: $0.createdAt) < date(from: $1.createdAt) }) else {
            return
        }
        loadingOlder = true
        let requestID = loadRequestID
        let requestedFilter = "\(query)|\(selectedKind?.rawValue ?? "")"
        defer { loadingOlder = false }
        do {
            let page = try await client.search(query: normalizedQuery(query), kind: selectedKind, before: oldest.createdAt)
            guard !Task.isCancelled, requestID == loadRequestID,
                  requestedFilter == "\(query)|\(selectedKind?.rawValue ?? "")" else { return }
            let knownIDs = Set(items.map(\.id))
            items.append(contentsOf: page.filter { !knownIDs.contains($0.id) })
            hasMore = page.count >= JarvisWorkspacesClient.pageSize
            notice = nil
        } catch {
            guard !Task.isCancelled, requestID == loadRequestID, requestedFilter == filterKey else { return }
            notice = text(.olderLoadFailed)
        }
    }

    private func open(_ item: SavedWorkspaceItem) async {
        guard let client = runtime.workspacesClient else { return }
        setBusy(item.id, true)
        defer { setBusy(item.id, false) }
        do {
            _ = try await client.open(item)
            showOpenedFeedback(for: item.id)
            notice = nil
        } catch {
            if let workspaceError = error as? WorkspacesClientError,
               workspaceError == .itemNotFound {
                await forget(item, unavailable: true)
            } else {
                notice = text(.openFailed)
            }
        }
    }

    private func setPinned(_ item: SavedWorkspaceItem, pinned: Bool) async {
        guard let client = runtime.workspacesClient else { return }
        let requestedFilter = filterKey
        setBusy(item.id, true)
        defer { setBusy(item.id, false) }
        do {
            let updated = try await client.setPinned(item, pinned: pinned)
            if filterKey == requestedFilter {
                loadRequestID = UUID()
                loadState = .ready
            }
            replace(updated)
            await JarvisAppCache.invalidateAll(.workspaces)
            notice = nil
        } catch {
            if let workspaceError = error as? WorkspacesClientError,
               workspaceError == .itemNotFound {
                await forget(item, unavailable: true)
            } else {
                notice = text(.pinFailed)
            }
        }
    }

    private func rename() async {
        guard let item = renameTarget, let client = runtime.workspacesClient else { return }
        let requestedFilter = filterKey
        setBusy(item.id, true)
        defer {
            setBusy(item.id, false)
            renameTarget = nil
        }
        do {
            let updated = try await client.rename(item, title: renameTitle)
            if filterKey == requestedFilter {
                loadRequestID = UUID()
                loadState = .ready
            }
            replace(updated)
            await JarvisAppCache.invalidateAll(.workspaces)
            notice = nil
        } catch {
            if let workspaceError = error as? WorkspacesClientError,
               workspaceError == .itemNotFound {
                await forget(item, unavailable: true)
            } else {
                notice = text(.titleSaveFailed)
            }
        }
    }

    private func remove(_ item: SavedWorkspaceItem) async {
        guard let client = runtime.workspacesClient, !busyItems.contains(item.id) else { return }
        setBusy(item.id, true)
        defer {
            setBusy(item.id, false)
        }
        do {
            try await client.remove(item)
            await forget(item, unavailable: false)
        } catch {
            if let workspaceError = error as? WorkspacesClientError,
               workspaceError == .itemNotFound {
                await forget(item, unavailable: true)
            } else {
                notice = text(.removeFailed)
            }
        }
    }

    /// A confirmed deletion also retires searches that began before it, including a saved page
    /// if the owner left while the request was in flight. A transient failure keeps both copies.
    private func forget(_ item: SavedWorkspaceItem, unavailable: Bool) async {
        if items.contains(where: { $0.id == item.id }) {
            loadRequestID = UUID()
            items.removeAll { $0.id == item.id }
            loadState = .ready
        }
        memory.items?.removeAll { $0.id == item.id }
        if openedItemID == item.id {
            openedFeedbackTask?.cancel()
            openedItemID = nil
        }
        notice = text(unavailable ? .itemUnavailable : .removed)
        await JarvisAppCache.invalidateAll(.workspaces)
    }

    private func replace(_ updated: SavedWorkspaceItem) {
        items = items.map { $0.id == updated.id ? updated : $0 }
    }

    private func setBusy(_ id: String, _ busy: Bool) {
        if busy { busyItems.insert(id) } else { busyItems.remove(id) }
    }

    private func showOpenedFeedback(for id: String) {
        openedFeedbackTask?.cancel()
        openedItemID = id
        openedFeedbackTask = Task { @MainActor in
            do {
                try await Task.sleep(for: .milliseconds(WorkspacesMetrics.openedFeedbackMilliseconds))
                guard !Task.isCancelled, openedItemID == id else { return }
                openedItemID = nil
            } catch {}
        }
    }

    private func normalizedQuery(_ value: String) -> String {
        var result = ""
        for character in value.trimmingCharacters(in: .whitespacesAndNewlines) {
            guard (result + String(character)).utf16.count <= 120 else { break }
            result.append(character)
        }
        return result
    }

    private func date(from value: String) -> Date {
        JarvisInsightsDates.parse(value) ?? .distantPast
    }

    private func formatWhen(_ value: String) -> String {
        let date = date(from: value)
        return Calendar.current.isDateInToday(date)
            ? date.formatted(.dateTime.hour().minute().locale(language.locale))
            : date.formatted(.dateTime.month(.abbreviated).day().locale(language.locale))
    }

    private func text(_ key: JarvisWorkspaceLocalizationKey) -> String {
        JarvisWorkspaceLocalization.string(key, language: language)
    }

    private func formatted(_ key: JarvisWorkspaceLocalizationKey, _ arguments: CVarArg...) -> String {
        JarvisWorkspaceLocalization.formatted(key, language: language, arguments: arguments)
    }

    private func groupTitle(_ title: String) -> String {
        let key: JarvisWorkspaceLocalizationKey
        switch title {
        case "Pinned": key = .groupPinned
        case "Today": key = .groupToday
        case "This week": key = .groupWeek
        default: key = .groupEarlier
        }
        return text(key)
    }

    private func kindLabel(_ kind: SavedWorkspaceKind) -> String {
        let key: JarvisWorkspaceLocalizationKey
        switch kind {
        case .research: key = .kindReports
        case .htmlApp: key = .kindApps
        case .image: key = .kindImages
        case .knowledgeGraph: key = .kindGraphs
        }
        return text(key)
    }

    private func symbol(for kind: SavedWorkspaceKind) -> String {
        switch kind {
        case .research: "doc.text"
        case .htmlApp: "square.grid.2x2"
        case .image: "photo"
        case .knowledgeGraph: "point.3.connected.trianglepath.dotted"
        }
    }
}

private enum LoadState: Equatable {
    case loading
    case ready
    case error
    case stale
}

#Preview {
    NavigationStack {
        WorkspacesView(runtime: WorkspaceRuntime(client: nil))
    }
}
