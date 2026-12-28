import JarvisCore
import SwiftUI

enum JarvisFactoryMetrics {
    static let multilineMinimumLines = 4
    static let multilineMaximumLines = 10
}

struct JarvisFactoryCopy {
    let language: JarvisAppLanguage

    func text(_ key: JarvisFactoryLocalizationKey) -> String {
        JarvisFactoryLocalization.string(key, language: language)
    }

    func column(_ id: FactoryBoardColumnID) -> String {
        switch id {
        case .inProgress: text(.inProgress)
        case .inReview: text(.inReview)
        case .ready: text(.ready)
        case .backlog: text(.backlog)
        case .needsDan: text(.needsDan)
        case .done: text(.done)
        }
    }

    func state(_ state: FactoryTaskState) -> String {
        switch state {
        case .ready: text(.ready)
        case .running: text(.running)
        case .pauseRequested: text(.pauseRequested)
        case .paused: text(.paused)
        case .needsAttention: text(.needsAttention)
        case .done: text(.done)
        case .cancelled: text(.cancelled)
        }
    }

    func agent(_ agent: FactoryAgent) -> String {
        agent == .codex ? text(.codex) : text(.copilot)
    }

    func releaseStatus(_ status: FactoryReleaseStatus) -> String {
        switch status {
        case .building: text(.building)
        case .deploying: text(.deploying)
        case .released: text(.released)
        case .failed: text(.failed)
        }
    }
}

/// The states a screenshot or preview opens in. Every one uses made-up fixture data.
enum JarvisFactoryPreviewState: String {
    case floor
    case board
    case tasks
    case needs
    case releases
    case empty
    case loading
    case error
    case offline
    case stale
    case reconnecting
    case search
    case detail
    case merge
    case release
    case steer
    case newtask

    var segment: FactorySegment {
        target.segment
    }

    var target: FactoryNavigationTarget {
        switch self {
        case .release: FactoryNavigationTarget(legacySegment: "releases")
        case .detail, .steer, .merge: FactoryNavigationTarget(legacySegment: "tasks")
        default: FactoryNavigationTarget(legacySegment: rawValue)
        }
    }
}

private enum FactoryConnectionState {
    case connected
    case reconnecting
    case offline
}

/// The Factory area: the Floor, the Board, Tasks and Releases. A task, a release and the new-task card open in
/// place. Opening anything only reads; every action that starts work needs its own explicit tap.
struct JarvisFactoryArea: View {
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisFactoryClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    let previewState: JarvisFactoryPreviewState?
    let liveUpdatesEnabled: Bool

    @State private var segment: FactorySegment
    @State private var projects: [FactoryProject] = []
    @State private var selectedProjectID = ""
    @State private var boards: [String: FactoryBoard] = [:]
    @State private var overviews: [String: FactoryOverview] = [:]
    /// Projects whose overview could not be read again, so the copy shown is an older one.
    @State private var lastAvailableOverviews = Set<String>()
    @State private var releaseViews: [String: FactoryReleaseView] = [:]
    @State private var projectLoading = true
    @State private var contentLoading = false
    @State private var refreshing = false
    @State private var projectsError = false
    @State private var contentErrors = Set<String>()
    @State private var contentRequest = UUID()
    @State private var projectsRequest = UUID()
    @State private var connection: FactoryConnectionState = .connected
    @State private var streamConnected = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var releasesLoadedAt: [String: Date] = [:]
    @State private var boardEventFailures = 0
    @State private var boardRetrySeconds = 1
    @State private var refreshVersion = 0
    @State private var changedContexts = Set<String>()
    @State private var searchText = ""
    @State private var searching = false
    @State private var selectedAgent = ""
    @State private var selectedState = ""
    @State private var collapsedColumns = FactoryBoardView.foldedByDefault
    @State private var expandedTaskID: String?
    @State private var scrollTarget: String?
    @State private var deliveryFocus: FactoryWorkFocus?
    @State private var expandedReleaseID: String?
    @State private var releaseTab = FactoryReleaseTab.releases
    @State private var newTaskOpen = false
    @StateObject private var draft = FactoryNewTaskModel()
    @EnvironmentObject private var navigation: JarvisNavigationModel

    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    private var isReleases: Bool { segment == .releases }
    private var board: FactoryBoard? { boards[selectedProjectID] }
    private var releaseView: FactoryReleaseView? { releaseViews[selectedProjectID] }
    private var project: FactoryProject? { projects.first { $0.id == selectedProjectID } }
    private var contentContext: String { "\(selectedProjectID)|\(isReleases ? "releases" : "board")" }
    private var contentError: Bool { contentErrors.contains(contentContext) }
    private var contentKey: String { "\(selectedProjectID)-\(isReleases)-\(refreshVersion)" }
    private var canWrite: Bool { client != nil && !projects.isEmpty }

    private var taskContext: FactoryTaskContext? {
        guard let client else { return nil }
        return FactoryTaskContext(
            client: client,
            copy: copy,
            liveUpdatesEnabled: liveUpdatesEnabled || JarvisFactoryFixtureScenario.taskDetailLiveUpdatesEnabled,
            showsSteeringAtLaunch: previewState == .steer
        )
    }

    /// Live only while the update stream is connected and the last refresh worked. Otherwise the mark says when the
    /// data on screen is from. Releases have no stream, so they never say Live.
    private var freshness: (state: JarvisFreshnessState, text: String)? {
        if connection == .offline { return (.failed, copy.text(.offline)) }
        if connection == .reconnecting { return (.partial, copy.text(.reconnecting)) }
        if isReleases ? releaseView == nil : board == nil { return nil }
        let asOf = dataTime.map { "As of \(JarvisFactoryTime.clock($0, language: language))" }
        if contentError { return (.partial, asOf ?? copy.text(.cached)) }
        if board?.stale == true && !isReleases { return (.stale, copy.text(.cached)) }
        if !isReleases && streamConnected && previewState == nil { return (.live, "Live") }
        return (.stale, asOf ?? copy.text(.cached))
    }

    private var dataTime: Date? {
        if isReleases { return releasesLoadedAt[selectedProjectID] }
        return board.flatMap { JarvisFactoryTime.date($0.fetchedAt) }
    }

    init(
        client: JarvisFactoryClient?,
        language: JarvisAppLanguage,
        onRetryConfiguration: @escaping () -> Void,
        previewState: JarvisFactoryPreviewState? = nil,
        liveUpdatesEnabled: Bool = true
    ) {
        self.client = client
        self.language = language
        self.onRetryConfiguration = onRetryConfiguration
        self.previewState = previewState
        self.liveUpdatesEnabled = liveUpdatesEnabled
        _segment = State(initialValue: previewState?.segment ?? .floor)
        if let column = previewState?.target.column {
            _collapsedColumns = State(initialValue: FactoryBoardView.foldedByDefault.subtracting([column]))
        }
        _searchText = State(initialValue: previewState == .search ? "Synthetic" : "")
        _searching = State(initialValue: previewState == .search)
        if previewState == .offline {
            _connection = State(initialValue: .offline)
        } else if previewState == .reconnecting {
            _connection = State(initialValue: .reconnecting)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            banners
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .jarvisPageBackground()
        .jarvisPageHeader {
            FactoryHeader(
                copy: copy,
                language: language,
                segment: $segment,
                searching: $searching,
                searchText: $searchText,
                projects: projects,
                selectedProjectID: $selectedProjectID,
                newTaskOpen: newTaskOpen,
                canWrite: canWrite,
                freshness: freshness,
                draft: draft,
                openNewTask: openNewTask,
                cancelNewTask: { newTaskOpen = false },
                createTask: createTask
            )
        }
        .toolbar(.hidden, for: .navigationBar)
        .environment(\.locale, language.locale)
        .task(id: scenePhase == .background) {
            if scenePhase != .background { await loadProjects() }
        }
        .task(id: navigation.requestedFactoryTaskID) {
            guard let taskID = navigation.requestedFactoryTaskID else { return }
            showTask(taskID)
            await Task.yield()
            guard !Task.isCancelled else { return }
            navigation.consumeFactoryTaskRequest(taskID)
        }
        .task(id: navigation.requestedFactoryFocus) {
            guard let focus = navigation.requestedFactoryFocus else { return }
            showDelivery(focus)
            await Task.yield()
            guard !Task.isCancelled else { return }
            navigation.consumeFactoryFocus(focus)
        }
        .task(id: scenePhase == .background ? nil : contentKey) {
            if scenePhase != .background { await loadSelectedContent() }
        }
        .task(id: scenePhase == .background) {
            if scenePhase != .background { await watchBoardUpdates() }
        }
        .onChange(of: scenePhase) { _, phase in
            guard phase == .background, liveUpdatesEnabled else { return }
            streamConnected = false
            connection = .reconnecting
            // Board changes aren't replayed. Recheck the visible context on return and the rest on demand.
            for project in projects { markProjectChanged(project.id) }
        }
        .task(id: previewKey) { applyPreviewState() }
        .onDisappear {
            projectsRequest = UUID()
            contentRequest = UUID()
        }
        .onChange(of: selectedProjectID) { old, new in
            guard !old.isEmpty else { return }
            expandedTaskID = nil
            expandedReleaseID = nil
            // Another project keeps the kind of work asked for, not the issue.
            if let focus = deliveryFocus, focus.projectID != new {
                deliveryFocus = FactoryWorkFocus(projectID: nil, tone: focus.tone)
            }
        }
    }

    // MARK: - Content

    @ViewBuilder
    private var content: some View {
        if previewState == .loading {
            loadingView(releases: isReleases)
        } else if client == nil {
            failureView(retry: onRetryConfiguration)
        } else if projectLoading && projects.isEmpty {
            loadingView(releases: isReleases)
        } else if projectsError && projects.isEmpty {
            failureView { Task { await loadProjects(force: true) } }
        } else if let notice = projectsNotice {
            switch notice {
            case .unlisted(let offersAnother):
                unlistedProject(offersAnother: offersAnother)
            case .empty:
                ScrollView {
                    JarvisEmptyState(
                        title: copy.text(.emptyProjects),
                        message: "Add a project in the Factory to put work on the line."
                    )
                    .padding(.horizontal, theme.spacing.large)
                }
            }
        } else if isReleases {
            releasesContent
        } else {
            boardContent
        }
    }

    /// A project Home asked for that the list does not have is reported, also when the list is empty, instead of
    /// another project's work being shown.
    private var projectsNotice: FactoryProjectsNotice? {
        projectLoading ? nil : FactoryProjectsNotice(focus: deliveryFocus, listed: projects.map(\.id))
    }

    private func unlistedProject(offersAnother: Bool) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisFailureNotice(
                    title: copy.text(.focusProjectUnavailable),
                    message: copy.text(.focusProjectUnavailableMessage),
                    actionTitle: copy.text(.retry)
                ) {
                    Task {
                        await loadProjects(force: true)
                        if projectsNotice == nil { await loadSelectedContent(force: true) }
                    }
                }
                if offersAnother {
                    JarvisLabelledButton(
                        title: copy.text(.focusOtherProjects), identifier: "factory.focus.otherProjects",
                        isCompact: true
                    ) {
                        deliveryFocus = nil
                        selectedProjectID = projects.first?.id ?? ""
                    }
                }
            }
            .padding(.horizontal, theme.spacing.large)
        }
    }

    private func loadingView(releases: Bool) -> some View {
        JarvisLoadingPlaceholder(shape: .rows(4), label: copy.text(releases ? .loadingReleases : .loadingTasks), isInset: true)
            .accessibilityIdentifier("factory.loading")
    }

    private func failureView(retry: @escaping () -> Void) -> some View {
        ScrollView {
            JarvisFailureNotice(
                title: "Factory did not load",
                message: "Nothing was changed. Try again in a moment.",
                actionTitle: copy.text(.retry)
            ) { retry() }
            .padding(.horizontal, theme.spacing.large)
            .accessibilityIdentifier("factory.failure")
        }
    }

    @ViewBuilder
    private var boardContent: some View {
        if board == nil && contentLoading {
            loadingView(releases: false)
        } else if board == nil && contentError {
            failureView { refreshVersion += 1 }
        } else if let board, let context = taskContext {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: theme.spacing.medium) {
                        if newTaskOpen, let client {
                            FactoryNewTaskCard(
                                draft: draft,
                                client: client,
                                projects: projects,
                                copy: copy,
                                onPolicyUpdated: { updated in
                                    projects = projects.map { $0.id == updated.id ? updated : $0 }
                                },
                                onClose: { newTaskOpen = false }
                            )
                        }
                        segmentBody(board, context: context, proxy: proxy)
                    }
                    .padding(.horizontal, theme.spacing.large)
                    .padding(.top, theme.spacing.small)
                    .padding(.bottom, newTaskOpen
                        ? JarvisShellMetrics.floatingBarHeight + theme.spacing.xxxLarge : theme.spacing.large)
                }
                .refreshable { await refresh() }
                .jarvisStale(board.stale)
                .jarvisRefreshing(refreshing && !board.stale)
                .accessibilityIdentifier("factory.page")
                .onChange(of: draft.createFailed) { _, failed in
                    if failed { scrollToNewTaskFailure(proxy) }
                }
                .onChange(of: draft.policySaveFailed) { _, failed in
                    if failed { scrollToNewTaskFailure(proxy) }
                }
                .task(id: scrollTarget) {
                    guard let target = scrollTarget else { return }
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    proxy.scrollTo(target, anchor: .top)
                    scrollTarget = nil
                }
                .task(id: contentKey) {
                    if let column = previewState?.target.column {
                        await Task.yield()
                        proxy.scrollTo("column-\(column.rawValue)", anchor: .top)
                    }
                }
            }
        } else {
            loadingView(releases: false)
        }
    }

    private func scrollToNewTaskFailure(_ proxy: ScrollViewProxy) {
        Task {
            await Task.yield()
            proxy.scrollTo(FactoryNewTaskCard.failureAnchor, anchor: .bottom)
        }
    }

    private func clearFilters() {
        selectedAgent = ""
        selectedState = ""
        searchText = ""
        searching = false
    }

    @ViewBuilder
    private func segmentBody(_ board: FactoryBoard, context: FactoryTaskContext, proxy: ScrollViewProxy) -> some View {
        switch segment {
        case .floor:
            FactoryFloorView(
                board: board,
                projectName: project?.name ?? "",
                searchText: searchText,
                selectedAgent: $selectedAgent,
                context: context,
                expandedTaskID: $expandedTaskID,
                onNewTask: openNewTask,
                onClearFilters: clearFilters,
                delivery: overviews[selectedProjectID]?.separatingTests(board),
                deliveryIsLastAvailable: lastAvailableOverviews.contains(selectedProjectID),
                deliveryUnavailable: overviews[selectedProjectID] == nil
                    && lastAvailableOverviews.contains(selectedProjectID),
                onOpenTask: showTask,
                focus: deliveryFocus,
                onShowAll: { deliveryFocus = nil }
            )
        case .board:
            FactoryBoardView(
                board: board,
                searchText: searchText,
                context: context,
                expandedTaskID: $expandedTaskID,
                collapsedColumns: $collapsedColumns,
                onJump: { column in
                    collapsedColumns.remove(column)
                    scrollTarget = "column-\(column.rawValue)"
                }
            )
        case .tasks:
            FactoryTasksView(
                board: board,
                searchText: searchText,
                selectedState: $selectedState,
                context: context,
                expandedTaskID: $expandedTaskID,
                onClearFilters: clearFilters
            )
        case .releases:
            EmptyView()
        }
    }

    @ViewBuilder
    private var releasesContent: some View {
        if releaseView == nil && contentLoading {
            loadingView(releases: true)
        } else if releaseView == nil && contentError {
            failureView { refreshVersion += 1 }
        } else if let releaseView, let project {
            ScrollView {
                FactoryReleasesView(
                    project: project,
                    releaseView: releaseView,
                    language: language,
                    searchText: searchText,
                    tab: $releaseTab,
                    expandedReleaseID: $expandedReleaseID,
                    onOpenTask: { showTask($0) }
                )
                .padding(.horizontal, theme.spacing.large)
                .padding(.top, theme.spacing.small)
                .padding(.bottom, theme.spacing.large)
            }
            .refreshable { await refresh() }
        } else {
            loadingView(releases: true)
        }
    }

    @ViewBuilder
    private var banners: some View {
        let showsCached = !isReleases && board?.stale == true
        let showsConnection = connection != .connected
        let showsError = (contentError && (isReleases ? releaseView != nil : board != nil))
            || (projectsError && !projects.isEmpty)
        if showsCached || showsConnection || showsError {
            VStack(spacing: theme.spacing.xSmall) {
                if showsConnection {
                    JarvisStatusBanner(
                        systemImage: connection == .offline ? "wifi.slash" : "arrow.triangle.2.circlepath",
                        title: connection == .offline ? "Offline." : "Reconnecting.",
                        message: connection == .offline
                            ? "Showing what was here. Nothing can be started until you are back."
                            : "Updates continue when the connection is back."
                    )
                }
                if showsCached && !showsConnection {
                    JarvisStatusBanner(
                        systemImage: "tray.full",
                        title: "Cached.",
                        message: "Showing the last board that was loaded."
                    )
                }
                if showsError {
                    JarvisStatusBanner(
                        systemImage: "exclamationmark.circle",
                        title: "Could not refresh.",
                        message: "Showing what was loaded before.",
                        isBad: true,
                        actionTitle: copy.text(.retry)
                    ) { Task { await refresh() } }
                }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, theme.spacing.small)
        }
    }

    // MARK: - Actions

    private func openNewTask() {
        guard canWrite else { return }
        draft.begin(projects: projects, preferred: selectedProjectID)
        if isReleases { segment = .floor }
        searching = false
        searchText = ""
        newTaskOpen = true
    }

    /// Only the Create task button calls this. The model refuses a second call while one is running.
    private func createTask() {
        guard let client else { return }
        Task {
            await draft.create(client: client, language: language) {
                newTaskOpen = false
                refreshVersion += 1
            }
        }
    }

    /// Opens a task in place on Tasks, where every card with a task is listed.
    private func showTask(_ taskID: String) {
        segment = .tasks
        searching = false
        searchText = ""
        selectedState = ""
        expandedTaskID = taskID
        scrollTarget = "task-\(taskID)"
    }

    /// Shows the decisions or tests Home asked for on the Floor, in their project.
    private func showDelivery(_ focus: FactoryWorkFocus) {
        segment = .floor
        searching = false
        searchText = ""
        selectedAgent = ""
        if let projectID = focus.projectID { selectedProjectID = projectID }
        deliveryFocus = focus
        scrollTarget = FactoryFloorView.focusAnchor
    }

    private var previewKey: String {
        "\(board == nil ? "waiting" : "board")-\(releaseView == nil ? "waiting" : "releases")-\(projects.isEmpty)"
    }

    private func applyPreviewState() {
        switch previewState {
        case .detail, .steer, .merge:
            if board != nil { expandedTaskID = "21" }
        case .release:
            if let first = releaseView?.releases.first { expandedReleaseID = first.id }
        case .newtask:
            if board != nil, !projects.isEmpty, !newTaskOpen {
                draft.begin(projects: projects, preferred: selectedProjectID)
                newTaskOpen = true
            }
        default:
            break
        }
    }

    // MARK: - Loading

    private func loadProjects(force: Bool = false) async {
        let request = UUID()
        projectsRequest = request
        guard let client else {
            projectLoading = false
            projectsError = true
            return
        }
        projectLoading = true
        projectsError = false
        do {
            let repository = await JarvisAppCache.repository(.factory, scope: "projects") {
                try await client.fetchProjects(validator: $0)
            }
            for await update in repository.updates(force: force) {
                guard !Task.isCancelled, projectsRequest == request else { return }
                switch update {
                case .cached(let result, _), .fresh(let result):
                    projects = result
                    selectedProjectID = FactoryWorkFocus.selection(
                        selectedProjectID, listed: result.map(\.id), focus: deliveryFocus)
                case .failed(let error, _): throw error
                case .refreshing: break
                }
            }
        } catch {
            guard !Task.isCancelled, projectsRequest == request else { return }
            projectsError = true
        }
        guard !Task.isCancelled, projectsRequest == request else { return }
        projectLoading = false
    }

    private func loadSelectedContent(force: Bool = false) async {
        let request = UUID()
        contentRequest = request
        guard let client, !selectedProjectID.isEmpty, previewState != .loading else { return }
        let projectID = selectedProjectID
        let loadsReleases = isReleases
        let context = contentContext
        let version = refreshVersion
        let check = force || contentErrors.contains(context) || changedContexts.contains(context)
            || (!loadsReleases && lastAvailableOverviews.contains(projectID))
        contentLoading = true
        contentErrors.remove(context)
        var overviewUpdates: AsyncStream<JarvisRepositoryUpdate<FactoryOverview>>?
        defer { if contentRequest == request { contentLoading = false } }
        do {
            if loadsReleases {
                let repository: JarvisRepository<FactoryReleaseView> = await JarvisAppCache.repository(.factory, scope: "releases:\(projectID)") { _ in
                    .modified(try await client.releases(projectId: projectID), validator: nil)
                }
                for await update in repository.updates(force: check) {
                    guard !Task.isCancelled, contentRequest == request, contentContext == context else { return }
                    switch update {
                    case .cached(let result, _): releaseViews[projectID] = result
                    case .fresh(let result):
                        releaseViews[projectID] = result
                        releasesLoadedAt[projectID] = Date()
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            } else {
                let repository = await JarvisAppCache.repository(.factory, scope: projectID) {
                    try await client.fetchBoard(projectId: projectID, validator: $0)
                }
                // Both streams start on creation. Publish the board first so the Floor can classify delivery labels.
                let boardUpdates = repository.updates(force: check)
                let overview = await overviewRepository(client: client, projectID: projectID)
                guard !Task.isCancelled, contentRequest == request, contentContext == context, version == refreshVersion else { return }
                overviewUpdates = overview.updates(force: check)
                for await update in boardUpdates {
                    guard !Task.isCancelled, contentRequest == request, contentContext == context, version == refreshVersion else { return }
                    switch update {
                    case .cached(let value, _), .fresh(let value): boards[projectID] = value
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            }
            guard !Task.isCancelled, contentRequest == request, contentContext == context else { return }
            connection = previewState == .offline
                ? .offline : previewState == .reconnecting ? .reconnecting : .connected
            if let overviewUpdates {
                await loadOverview(overviewUpdates, projectID: projectID, request: request, context: context, version: version)
            }
            if !Task.isCancelled, contentRequest == request, version == refreshVersion {
                changedContexts.remove(context)
            }
        } catch {
            guard !Task.isCancelled, contentRequest == request, contentContext == context else { return }
            contentErrors.insert(context)
            if JarvisFactoryConnectionPolicy.isNetworkFailure(error) { connection = .offline }
            if !loadsReleases {
                // A failed board cannot confirm delivery labels. Keep the last available overview marked as such.
                if overviews[projectID] == nil {
                    let copy = await overviewRepository(client: client, projectID: projectID).cachedValue()
                    guard !Task.isCancelled, contentRequest == request, contentContext == context, version == refreshVersion else { return }
                    overviews[projectID] = copy
                }
                lastAvailableOverviews.insert(projectID)
            }
        }
    }

    private func overviewRepository(
        client: JarvisFactoryClient, projectID: String
    ) async -> JarvisRepository<FactoryOverview> {
        await JarvisAppCache.repository(.factory, scope: "overview:\(projectID)") {
            try await client.fetchOverview(projectId: projectID, validator: $0)
        }
    }

    /// Consume the selected project's updates only after the board succeeds. A slow overview never hides the board.
    private func loadOverview(
        _ updates: AsyncStream<JarvisRepositoryUpdate<FactoryOverview>>,
        projectID: String, request: UUID, context: String, version: Int
    ) async {
        for await update in updates {
            guard !Task.isCancelled, contentRequest == request, contentContext == context, version == refreshVersion else { return }
            switch update {
            case .cached(let value, let isStale):
                overviews[projectID] = value
                if !isStale { lastAvailableOverviews.remove(projectID) }
            case .fresh(let value):
                overviews[projectID] = value
                lastAvailableOverviews.remove(projectID)
            case .failed: lastAvailableOverviews.insert(projectID)
            case .refreshing: break
            }
        }
    }

    private func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        async let projectRefresh: Void = loadProjects(force: true)
        async let contentRefresh: Void = loadSelectedContent(force: true)
        _ = await (projectRefresh, contentRefresh)
        refreshing = false
    }

    private func markProjectChanged(_ id: String) {
        changedContexts.insert("\(id)|board")
        changedContexts.insert("\(id)|releases")
    }

    private func watchBoardUpdates() async {
        guard liveUpdatesEnabled, let client else { return }
        var reconnecting = false
        while !Task.isCancelled {
            do {
                let recovering = reconnecting
                try await client.listenForBoardUpdates(onConnected: {
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        if recovering {
                            for project in projects { markProjectChanged(project.id) }
                            refreshVersion += 1
                        }
                        boardEventFailures = 0
                        boardRetrySeconds = 1
                        streamConnected = true
                        connection = .connected
                    }
                }) { update in
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        markProjectChanged(update.projectId)
                        if update.projectId == selectedProjectID { refreshVersion += 1 }
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                streamConnected = false
                boardEventFailures += 1
                let failedOffline = JarvisFactoryConnectionPolicy.isNetworkFailure(error)
                    && boardEventFailures >= JarvisFactoryConnectionPolicy.offlineAfterFailures
                connection = failedOffline ? .offline : .reconnecting
            }
            streamConnected = false
            reconnecting = true
            do {
                try await Task.sleep(for: .seconds(boardRetrySeconds))
            } catch {
                return
            }
            boardRetrySeconds = min(boardRetrySeconds * 2, 15)
        }
    }
}

/// The page header in both slots: the title and the live mark at the top; the tabs, the project and search in the
/// floating bar at the bottom, with the plus floating above it. While a new task is open, Cancel and Create task
/// take the place of the tabs.
private struct FactoryHeader: View {
    let copy: JarvisFactoryCopy
    let language: JarvisAppLanguage
    @Binding var segment: FactorySegment
    @Binding var searching: Bool
    @Binding var searchText: String
    let projects: [FactoryProject]
    @Binding var selectedProjectID: String
    let newTaskOpen: Bool
    let canWrite: Bool
    let freshness: (state: JarvisFreshnessState, text: String)?
    @ObservedObject var draft: FactoryNewTaskModel
    let openNewTask: () -> Void
    let cancelNewTask: () -> Void
    let createTask: () -> Void

    @Environment(\.jarvisHeaderSlot) private var slot
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        switch slot {
        case .bottom: bottom
        case .top, .inline: top
        }
    }

    private var top: some View {
        JarvisPageHeader(title: "Factory", language: language)
            .overlay(alignment: .trailing) {
                if let freshness {
                    JarvisFreshness(state: freshness.state, text: freshness.text)
                        .padding(.trailing, theme.spacing.large)
                        .accessibilityIdentifier("factory.freshness")
                }
            }
    }

    private func title(_ value: FactorySegment) -> String {
        switch value {
        case .floor: "Floor"
        case .board: copy.text(.board)
        case .tasks: "Tasks"
        case .releases: copy.text(.releases)
        }
    }

    private var bottom: some View {
        VStack(alignment: .trailing, spacing: theme.spacing.small) {
            if newTaskOpen {
                FactoryNewTaskBar(
                    draft: draft, copy: copy, projects: projects, onCancel: cancelNewTask, onCreate: createTask)
            } else if searching {
                JarvisSearchBar(
                    text: $searchText,
                    placeholder: copy.text(segment == .releases ? .searchReleases : .search),
                    onClose: {
                        searching = false
                        searchText = ""
                    }
                )
                .padding(.horizontal, theme.spacing.xSmall)
            } else {
                JarvisIconButton(
                    title: copy.text(.newTask),
                    systemImage: JarvisFactoryGlyph.plus,
                    identifier: "factory.plus",
                    isDisabled: !canWrite,
                    isPrimary: true,
                    isFloating: true,
                    action: openNewTask
                )
                .padding(.trailing, theme.spacing.large)
                JarvisFloatingBar(isHug: true, showsSearch: false) {
                    JarvisFloatingBarTabs(
                        title: copy.text(.title),
                        items: FactorySegment.allCases.map {
                            JarvisTabItem(tag: $0, title: title($0), identifier: "factory.segment.\($0.rawValue)")
                        },
                        selection: $segment,
                        isHug: true
                    )
                    JarvisFloatingBarSeparator()
                    JarvisMenuButton(
                        title: copy.text(.project),
                        systemImage: JarvisFactoryGlyph.folder,
                        identifier: "factory.project",
                        isDisabled: projects.isEmpty,
                        showsBackground: false
                    ) {
                        Picker(copy.text(.project), selection: $selectedProjectID) {
                            ForEach(projects) { item in
                                Text(item.name).tag(item.id)
                            }
                        }
                    }
                    JarvisFloatingBarButton(
                        title: copy.text(.search),
                        systemImage: JarvisFactoryGlyph.search,
                        identifier: "factory.search"
                    ) { searching = true }
                }
            }
        }
        .padding(.bottom, theme.spacing.small)
    }
}

#if DEBUG
#Preview("Factory · Floor") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .floor),
        language: .en,
        onRetryConfiguration: {},
        previewState: .floor,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · Board") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .board),
        language: .en,
        onRetryConfiguration: {},
        previewState: .board,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · Task") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .detail),
        language: .en,
        onRetryConfiguration: {},
        previewState: .detail,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · New task") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .newtask),
        language: .en,
        onRetryConfiguration: {},
        previewState: .newtask,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · Releases") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .release),
        language: .en,
        onRetryConfiguration: {},
        previewState: .release,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}
#endif
