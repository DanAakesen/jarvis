import JarvisCore
import SwiftUI
import UIKit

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

/// The Factory area: every project as a card, then one project's Overview, Board, Tasks and Releases. A task, a
/// release and the new-task card open in place. Opening anything only reads; every action that starts work needs its
/// own explicit tap.
struct JarvisFactoryArea: View {
    @Environment(\.jarvisTheme) private var theme
    let client: JarvisFactoryClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    let previewState: JarvisFactoryPreviewState?
    let liveUpdatesEnabled: Bool
    @ObservedObject var store: JarvisFactoryStore

    @State private var releaseViews: [String: FactoryReleaseView] = [:]
    @State private var contentLoading = false
    @State private var refreshing = false
    /// Projects whose releases could not be read again.
    @State private var releaseErrors = Set<String>()
    @State private var contentRequest = UUID()
    @State private var connection: FactoryConnectionState = .connected
    @State private var streamConnected = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var releasesReadAt: [String: Date] = [:]
    @State private var boardEventFailures = 0
    @State private var boardRetrySeconds = 1
    @State private var refreshVersion = 0
    @State private var changedReleases = Set<String>()
    @State private var searchText = ""
    @State private var searching = false
    @State private var selectedAgent = ""
    @State private var selectedState = ""
    @State private var scrollTarget: String?
    @State private var expandedReleaseID: String?
    @State private var releaseTab = FactoryReleaseTab.releases
    @State private var newTaskOpen = false
    @State private var settlingIssue: Int?
    @State private var failing: FactoryFailingItem?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var draft = FactoryNewTaskModel()
    @EnvironmentObject private var navigation: JarvisNavigationModel

    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    private var verdicts: FactoryVerdictStore { store.verdicts }
    private var isOnline: Bool { connection != .offline && !store.isOffline }
    private var projectID: String? { store.context.projectID }
    private var segment: FactorySegment { store.context.segment }
    private var isReleases: Bool { projectID != nil && segment == .releases }
    private var feed: FactoryProjectFeed? { projectID.flatMap { store.feeds[$0] } }
    private var releaseView: FactoryReleaseView? { projectID.flatMap { releaseViews[$0] } }
    private var project: FactoryProject? { store.projects.first { $0.id == projectID } }
    private var releaseError: Bool { projectID.map { releaseErrors.contains($0) } ?? false }
    private var contentKey: String { "\(projectID ?? "")-\(isReleases)-\(refreshVersion)" }
    private var canWrite: Bool { client != nil && !store.projects.isEmpty }

    private var taskContext: FactoryTaskContext? {
        guard let client else { return nil }
        return FactoryTaskContext(
            client: client,
            copy: copy,
            liveUpdatesEnabled: liveUpdatesEnabled || JarvisFactoryFixtureScenario.taskDetailLiveUpdatesEnabled,
            showsSteeringAtLaunch: previewState == .steer
        )
    }

    /// Live only while the update stream is connected and everything on screen was read since the latest reason to
    /// read it. Releases have no stream, so they never say Live; they say when they were read, also while offline.
    private var freshness: (state: JarvisFreshnessState, text: String)? {
        let releasesRead = isReleases && releaseView != nil
            ? projectID.flatMap { releasesReadAt[$0] }.map { JarvisFactoryTime.checked($0, language: language) }
            : nil
        func dated(_ word: String) -> String { releasesRead.map { "\(word), as of \($0)" } ?? word }
        if connection == .offline || store.isOffline { return (.failed, dated(copy.text(.offline))) }
        if connection == .reconnecting { return (.partial, dated(copy.text(.reconnecting))) }
        if isReleases {
            guard releaseView != nil else { return nil }
            return (releaseError ? .partial : .stale, releasesRead.map { "As of \($0)" } ?? "Cached, time unknown")
        }
        let feeds = projectID.map { [store.feeds[$0]] } ?? store.projects.map { store.feeds[$0.id] }
        guard !feeds.isEmpty else { return nil }
        let state = FactoryOverviewCopy.combined(feeds.map { $0?.state ?? .loading })
        let checked = feeds.compactMap { $0?.checkedAt }.min()
            .map { JarvisFactoryTime.checked($0, language: language) }
        let text = FactoryOverviewCopy.status(state, checked: checked) ?? copy.text(.cached)
        switch state {
        case .current:
            if streamConnected && previewState == nil { return (.live, "Live") }
            return (.stale, text)
        case .loading, .updating, .lastAvailable: return (.partial, text)
        case .unavailable: return (.failed, text)
        case .partial: return (.stale, text)
        }
    }

    init(
        client: JarvisFactoryClient?,
        language: JarvisAppLanguage,
        onRetryConfiguration: @escaping () -> Void,
        previewState: JarvisFactoryPreviewState? = nil,
        liveUpdatesEnabled: Bool = true,
        store: JarvisFactoryStore
    ) {
        self.client = client
        self.language = language
        self.onRetryConfiguration = onRetryConfiguration
        self.previewState = previewState
        self.liveUpdatesEnabled = liveUpdatesEnabled
        self.store = store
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
                project: project,
                segment: $store.context.segment,
                searching: $searching,
                searchText: $searchText,
                projects: store.projects,
                newTaskOpen: newTaskOpen,
                canWrite: canWrite,
                freshness: freshness,
                verdicts: verdicts,
                draft: draft,
                showProjects: showProjects,
                openNewTask: openNewTask,
                cancelNewTask: { newTaskOpen = false },
                createTask: createTask
            )
        }
        .toolbar(.hidden, for: .navigationBar)
        .environment(\.locale, language.locale)
        .task(id: scenePhase == .background) {
            if scenePhase != .background { await store.open(client: client) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)) { _ in
            failing = nil
            settlingIssue = nil
            Task { await store.open(client: client) }
        }
        .sheet(item: $failing) { item in failedSheet(item) }
        .task(id: navigation.requestedFactoryTaskID) {
            guard let taskID = navigation.requestedFactoryTaskID else { return }
            searching = false
            searchText = ""
            selectedState = ""
            if await store.showTask(taskID, client: client) { scrollTarget = "task-\(taskID)" }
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
            if scenePhase != .background { await loadReleases() }
        }
        .task(id: scenePhase == .background) {
            if scenePhase != .background { await watchBoardUpdates() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { sendPendingVerdicts() }
            guard phase == .background, liveUpdatesEnabled else { return }
            streamConnected = false
            connection = .reconnecting
            // Board changes aren't replayed. Returning reads everything again.
            for project in store.projects { changedReleases.insert(project.id) }
        }
        .task(id: previewKey) { applyPreviewState() }
        .onDisappear {
            contentRequest = UUID()
            sendPendingVerdicts()
        }
        .onChange(of: store.context.projectID) { _, _ in
            expandedReleaseID = nil
            settlingIssue = nil
        }
    }

    // MARK: - Content

    @ViewBuilder
    private var content: some View {
        if previewState == .loading {
            loadingView(releases: isReleases)
        } else if client == nil {
            failureView(retry: onRetryConfiguration)
        } else if store.isLoadingProjects && store.projects.isEmpty {
            loadingView(releases: false)
        } else if store.projectsFailed && store.projects.isEmpty {
            failureView { Task { await store.open(client: client) } }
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
        } else if let project {
            if isReleases {
                releasesContent(project)
            } else {
                projectContent(project)
            }
        } else {
            projectList
        }
    }

    /// A project Home asked for that the list does not have is reported, also when the list is empty, instead of
    /// another project's work being shown.
    private var projectsNotice: FactoryProjectsNotice? {
        store.isLoadingProjects
            ? nil : FactoryProjectsNotice(focus: store.context.focus, listed: store.projects.map(\.id))
    }

    private func unlistedProject(offersAnother: Bool) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                JarvisFailureNotice(
                    title: copy.text(.focusProjectUnavailable),
                    message: copy.text(.focusProjectUnavailableMessage),
                    actionTitle: copy.text(.retry)
                ) {
                    Task { await store.open(client: client) }
                }
                if offersAnother {
                    JarvisLabelledButton(
                        title: copy.text(.focusOtherProjects), identifier: "factory.focus.otherProjects",
                        isCompact: true
                    ) { showProjects() }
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

    private var projectList: some View {
        let quiet = store.projects.filter { isQuiet($0.id) }
        return scrollingPage { _ in
            ForEach(store.projects.filter { !isQuiet($0.id) }) { item in
                FactoryProjectCard(
                    project: item, report: shownReport(item.id), state: store.feeds[item.id]?.state ?? .loading,
                    checkedAt: store.feeds[item.id]?.checkedAt, language: language,
                    onOpen: { openProject(item.id) },
                    onOpenTests: { device, issue in openTests(item.id, device: device, issue: issue) }
                )
            }
            if !quiet.isEmpty { quietProjects(quiet) }
        }
    }

    /// Only a confirmed report with nothing open counts as quiet; anything else keeps its card and its age.
    private func isQuiet(_ id: String) -> Bool {
        store.feeds[id]?.state == .current && shownReport(id)?.openCount == 0
    }

    private func quietProjects(_ projects: [FactoryProject]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            JarvisGroupHeading(title: "Nothing open", count: projects.count)
            JarvisPanel(isFlush: true) {
                ForEach(Array(projects.enumerated()), id: \.element.id) { index, project in
                    if index > 0 { JarvisDivider() }
                    JarvisRowButton(identifier: "factory.project.\(project.id)") {
                        openProject(project.id)
                    } content: {
                        HStack(spacing: theme.spacing.small) {
                            Text(project.name)
                                .jarvisType(.subheading)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: theme.spacing.small)
                            Image(systemName: JarvisFactoryGlyph.chevronRight)
                                .font(JarvisFont.font(size: 12, weight: .semibold))
                                .accessibilityHidden(true)
                        }
                        .padding(.horizontal, theme.spacing.medium)
                    }
                }
            }
        }
    }

    /// The report with verdicts that wait, send or are saved taken out; an approval being shown stays for a moment.
    private func shownReport(_ id: String) -> FactoryOverview? {
        store.feeds[id]?.report?.answering(
            verdicts.entries.filter { !($0.projectID == projectID && $0.issue == settlingIssue) })
    }

    private func openProject(_ id: String) {
        searching = false
        searchText = ""
        store.openProject(id)
    }

    private func openTests(_ id: String, device: FactoryDevice?, issue: Int?) {
        openProject(id)
        store.context.openTests(id, device: device, issue: issue)
        scrollTarget = issue.map(FactoryOverviewView.anchor(issue:)) ?? FactoryOverviewView.anchor(.test)
    }

    private func projectContent(_ project: FactoryProject) -> some View {
        scrollingPage { proxy in
            segmentBody(project, proxy: proxy)
        }
        .jarvisStale(segment != .floor && feed?.board?.stale == true)
        .id(project.id)
    }

    /// The shared scrolling page: the new-task card first, pull to refresh and the asked-for scroll position.
    private func scrollingPage<Rows: View>(@ViewBuilder rows: @escaping (ScrollViewProxy) -> Rows) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.medium) {
                    if newTaskOpen, let client {
                        FactoryNewTaskCard(
                            draft: draft,
                            client: client,
                            projects: store.projects,
                            copy: copy,
                            onPolicyUpdated: { updated in store.update(updated) },
                            onClose: { newTaskOpen = false }
                        )
                    }
                    rows(proxy)
                }
                .padding(.horizontal, theme.spacing.large)
                .padding(.top, theme.spacing.small)
                .padding(.bottom, newTaskOpen
                    ? JarvisShellMetrics.floatingBarHeight + theme.spacing.xxxLarge : theme.spacing.large)
            }
            .refreshable { await refresh() }
            .jarvisRefreshing(refreshing)
            .accessibilityIdentifier("factory.page")
            .onChange(of: draft.createFailed) { _, failed in
                if failed { scrollToNewTaskFailure(proxy) }
            }
            .onChange(of: draft.policySaveFailed) { _, failed in
                if failed { scrollToNewTaskFailure(proxy) }
            }
            .task(id: scrollTarget) {
                guard let target = scrollTarget else { return }
                // A row may only exist once its report has been read.
                for _ in 0..<20 {
                    await Task.yield()
                    guard !Task.isCancelled else { return }
                    if feed?.report != nil || feed?.board != nil { break }
                    try? await Task.sleep(for: .milliseconds(250))
                }
                proxy.scrollTo(target, anchor: .top)
                scrollTarget = nil
            }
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
    private func segmentBody(_ project: FactoryProject, proxy: ScrollViewProxy) -> some View {
        if segment == .floor {
            FactoryOverviewView(
                feed: feed,
                report: shownReport(project.id),
                expandedGroups: $store.context.expandedGroups,
                expandedIssue: $store.context.expandedIssue,
                testDevice: $store.context.testDevice,
                focus: store.context.focus,
                searchText: searchText,
                copy: copy,
                verdicts: FactoryVerdictActions(
                    isOnline: isOnline,
                    entry: { verdicts.entry(project: project.id, issue: $0) },
                    kept: { verdicts.keptWords(project: project.id, issue: $0) },
                    settling: settlingIssue,
                    approve: { approve($0) },
                    fail: { fail($0) }
                ),
                onOpenTask: showTask,
                onNewTask: openNewTask,
                onClearSearch: clearFilters,
                onRetry: { store.require(project.id) }
            )
        } else if let board = feed?.board, let context = taskContext {
            if segment == .board {
                FactoryBoardView(
                    board: board,
                    report: feed?.report,
                    searchText: searchText,
                    context: context,
                    expandedTaskID: $store.context.expandedTaskID,
                    expandedSections: $store.context.expandedSections,
                    onJump: { section in scrollTarget = FactoryBoardView.anchor(section) },
                    onClearSearch: clearFilters
                )
            } else {
                FactoryTasksView(
                    board: board,
                    report: feed?.report,
                    searchText: searchText,
                    selectedAgent: $selectedAgent,
                    selectedState: $selectedState,
                    context: context,
                    expandedTaskID: $store.context.expandedTaskID,
                    onClearFilters: clearFilters
                )
            }
        } else if let feed, !feed.isReading, feed.state != .loading {
            JarvisFailureNotice(
                title: "Factory did not load",
                message: "Nothing was changed. Try again in a moment.",
                actionTitle: copy.text(.retry)
            ) { store.require(project.id) }
            .accessibilityIdentifier("factory.failure")
        } else {
            JarvisLoadingPlaceholder(shape: .rows(4), label: copy.text(.loadingTasks))
                .accessibilityIdentifier("factory.loading")
        }
    }

    @ViewBuilder
    private func releasesContent(_ project: FactoryProject) -> some View {
        if releaseView == nil && contentLoading {
            loadingView(releases: true)
        } else if releaseView == nil && releaseError {
            failureView { refreshVersion += 1 }
        } else if let releaseView {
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
        let showsCached = !isReleases && feed?.board?.stale == true
        let showsConnection = connection != .connected
        let showsError = (isReleases ? releaseError && releaseView != nil : feed?.state == .lastAvailable)
            || (store.projectsFailed && !store.projects.isEmpty)
        if showsCached || showsConnection || showsError || store.unresolvedTaskID != nil {
            VStack(spacing: theme.spacing.xSmall) {
                if let taskID = store.unresolvedTaskID {
                    JarvisStatusBanner(
                        systemImage: "exclamationmark.circle",
                        title: "Could not open that task.",
                        message: "Its project was not found.",
                        isBad: true,
                        actionTitle: copy.text(.retry)
                    ) {
                        Task {
                            if await store.showTask(taskID, client: client) { scrollTarget = "task-\(taskID)" }
                        }
                    }
                }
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

    private func approve(_ item: FactoryOverviewItem) {
        guard let projectID,
              verdicts.record(.approved, on: item, project: projectID, isOnline: isOnline) else { return }
        // The opened card shows "Approved" for a moment before the row leaves the list.
        guard !reduceMotion, store.context.expandedIssue == item.issue.number else { return }
        let issue = item.issue.number
        settlingIssue = issue
        Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard settlingIssue == issue else { return }
            settlingIssue = nil
            if store.context.expandedIssue == issue { store.context.expandedIssue = nil }
        }
    }

    private func fail(_ item: FactoryOverviewItem) {
        guard let projectID, item.canAnswer, let revision = item.test?.revision else { return }
        guard isOnline else {
            verdicts.record(.failed, on: item, project: projectID, isOnline: false)
            return
        }
        failing = FactoryFailingItem(
            project: projectID, issue: item.issue.number, revision: revision,
            title: JarvisHomeDelivery.headline(item.issue.title))
    }

    private func failedSheet(_ target: FactoryFailingItem) -> some View {
        let entry = verdicts.entry(project: target.project, issue: target.issue)
        return FactoryFailedSheet(
            title: target.title,
            pending: entry.flatMap { $0.mayStillSave ? $0.explanation : nil },
            initial: verdicts.draft(project: target.project, issue: target.issue),
            isOnline: isOnline,
            onChange: { verdicts.keep($0, project: target.project, issue: target.issue) },
            onSend: { sendBack(target, draft: $0) },
            onClose: { failing = nil }
        )
    }

    /// The verdict belongs to the revision the sheet was opened on; a newer one is checked again first.
    private func sendBack(_ target: FactoryFailingItem, draft: FactoryFailureDraft) {
        let current = store.feeds[target.project]?.report?.items.first { $0.issue.number == target.issue }
        guard let current, current.canAnswer, current.test?.revision == target.revision else {
            verdicts.keep(draft, project: target.project, issue: target.issue)
            verdicts.changedUnderfoot()
            failing = nil
            return
        }
        guard verdicts.record(.failed, on: current, project: target.project, draft: draft, isOnline: isOnline)
        else { return }
        failing = nil
        if store.context.expandedIssue == target.issue { store.context.expandedIssue = nil }
    }

    /// Leaving the Factory or the app sends what still waits, with a little background time to finish.
    private func sendPendingVerdicts() {
        let pending = verdicts
        guard pending.entries.contains(where: { $0.phase == .holding || $0.phase == .sending }) else { return }
        var background = UIBackgroundTaskIdentifier.invalid
        background = UIApplication.shared.beginBackgroundTask(withName: "factory.verdict") {
            UIApplication.shared.endBackgroundTask(background)
            background = .invalid
        }
        pending.flush()
        Task {
            await pending.waitForSends()
            if background != .invalid {
                UIApplication.shared.endBackgroundTask(background)
                background = .invalid
            }
        }
    }

    private func showProjects() {
        searching = false
        searchText = ""
        newTaskOpen = false
        store.context.showProjects()
    }

    private func openNewTask() {
        guard canWrite else { return }
        draft.begin(projects: store.projects, preferred: projectID ?? store.projects.first?.id ?? "")
        if isReleases { store.context.segment = .floor }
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
                store.refresh()
            }
        }
    }

    /// Opens a task in place on Tasks, where every card with a task is listed.
    private func showTask(_ taskID: String) {
        searching = false
        searchText = ""
        selectedState = ""
        store.context.showTask(taskID, projectID: nil)
        if let projectID { store.require(projectID) }
        scrollTarget = "task-\(taskID)"
    }

    /// Opens the decisions, tests or item Home or a widget asked for, in their project.
    private func showDelivery(_ focus: FactoryWorkFocus) {
        searching = false
        searchText = ""
        selectedAgent = ""
        store.apply(focus)
        scrollTarget = focus.issue.map(FactoryOverviewView.anchor(issue:)) ?? FactoryOverviewView.anchor(focus.tone)
    }

    private var previewKey: String {
        "\(feed?.board == nil ? "waiting" : "board")-\(releaseView == nil ? "waiting" : "releases")-\(store.projects.isEmpty)"
    }

    /// Screenshot and preview states other than the project list open the first project on their tab.
    private func applyPreviewState() {
        guard let previewState, let first = store.projects.first else { return }
        if projectID == nil, previewState != .floor, previewState != .loading, previewState != .newtask {
            store.openProject(first.id)
            store.context.segment = previewState.segment
            if previewState == .needs { store.context.expandedSections = [.decisions] }
        }
        switch previewState {
        case .detail, .steer, .merge:
            if feed?.board != nil { store.context.expandedTaskID = "21" }
        case .release:
            if let release = releaseView?.releases.first { expandedReleaseID = release.id }
        case .newtask:
            if !newTaskOpen {
                draft.begin(projects: store.projects, preferred: first.id)
                newTaskOpen = true
            }
        default:
            break
        }
    }

    // MARK: - Loading

    /// Releases have their own read; the reports and boards are read by the store.
    private func loadReleases(force: Bool = false) async {
        let request = UUID()
        contentRequest = request
        guard let client, let projectID, isReleases, previewState != .loading else { return }
        let check = force || releaseErrors.contains(projectID) || changedReleases.contains(projectID)
        contentLoading = true
        releaseErrors.remove(projectID)
        defer { if contentRequest == request { contentLoading = false } }
        do {
            let repository: JarvisRepository<FactoryReleaseView> = await JarvisAppCache.repository(.factory, scope: "releases:\(projectID)") { _ in
                .modified(try await client.releases(projectId: projectID), validator: nil)
            }
            for await (update, askedAt) in repository.datedUpdates(force: check) {
                guard !Task.isCancelled, contentRequest == request else { return }
                switch update {
                case .cached(let result, _), .fresh(let result):
                    releaseViews[projectID] = result
                    releasesReadAt[projectID] = askedAt
                case .failed(let error, _): throw error
                case .refreshing: break
                }
            }
            guard !Task.isCancelled, contentRequest == request else { return }
            connection = previewState == .offline
                ? .offline : previewState == .reconnecting ? .reconnecting : .connected
            changedReleases.remove(projectID)
        } catch {
            guard !Task.isCancelled, contentRequest == request else { return }
            releaseErrors.insert(projectID)
            if JarvisFactoryConnectionPolicy.isNetworkFailure(error) { connection = .offline }
        }
    }

    private func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        if isReleases {
            await loadReleases(force: true)
        } else {
            await store.open(client: client)
            await store.waitForReads()
        }
        refreshing = false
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
                            for project in store.projects { changedReleases.insert(project.id) }
                            refreshVersion += 1
                            store.refresh()
                        }
                        boardEventFailures = 0
                        boardRetrySeconds = 1
                        streamConnected = true
                        connection = .connected
                    }
                }) { update in
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        changedReleases.insert(update.projectId)
                        // A read already running is not stopped; one more follows it.
                        if store.projects.contains(where: { $0.id == update.projectId }) {
                            store.require(update.projectId)
                        }
                        if update.projectId == projectID && isReleases { refreshVersion += 1 }
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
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

/// The page header in both slots: the title and the freshness mark at the top; back to all projects, the project's
/// tabs and search in the floating bar at the bottom, with the plus floating above it. While a new task is open,
/// Cancel and Create task take the place of the tabs.
private struct FactoryHeader: View {
    let copy: JarvisFactoryCopy
    let language: JarvisAppLanguage
    /// Nil on the list of all projects.
    let project: FactoryProject?
    @Binding var segment: FactorySegment
    @Binding var searching: Bool
    @Binding var searchText: String
    let projects: [FactoryProject]
    let newTaskOpen: Bool
    let canWrite: Bool
    let freshness: (state: JarvisFreshnessState, text: String)?
    let verdicts: FactoryVerdictStore
    @ObservedObject var draft: FactoryNewTaskModel
    let showProjects: () -> Void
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
        JarvisPageHeader(
            title: project?.name ?? "Factory",
            language: language,
            info: freshness.map { mark in
                AnyView(
                    JarvisFreshness(state: mark.state, text: mark.text)
                        .accessibilityIdentifier("factory.freshness")
                )
            }
        ) { EmptyView() }
    }

    private func title(_ value: FactorySegment) -> String {
        switch value {
        case .floor: "Overview"
        case .board: copy.text(.board)
        case .tasks: "Tasks"
        case .releases: copy.text(.releases)
        }
    }

    private var bottom: some View {
        VStack(alignment: .trailing, spacing: theme.spacing.small) {
            if newTaskOpen {
                toast
                FactoryNewTaskBar(
                    draft: draft, copy: copy, projects: projects, onCancel: cancelNewTask, onCreate: createTask)
            } else if searching {
                toast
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
                HStack(alignment: .bottom, spacing: theme.spacing.small) {
                    toast
                    Spacer(minLength: 0)
                    JarvisIconButton(
                        title: copy.text(.newTask),
                        systemImage: JarvisFactoryGlyph.plus,
                        identifier: "factory.plus",
                        isDisabled: !canWrite,
                        isPrimary: true,
                        isFloating: true,
                        action: openNewTask
                    )
                }
                .padding(.horizontal, theme.spacing.large)
                if project == nil {
                    JarvisFloatingBar(isHug: true, hasContent: false) { EmptyView() }
                } else {
                    projectBar
                }
            }
        }
        .padding(.bottom, theme.spacing.small)
    }

    /// What just happened to a verdict, with Undo while it still waits.
    @ViewBuilder
    private var toast: some View {
        if let notice = verdicts.notice {
            let undo: (() -> Void)? = notice.undoID.map { id in { verdicts.undo(id) } }
            JarvisToast(
                text: notice.text,
                actionTitle: undo == nil ? nil : "Undo",
                action: undo,
                countdown: undo == nil ? nil : 5
            )
            .id(notice.id)
            .accessibilityIdentifier("factory.verdict.toast")
        }
    }

    private var projectBar: some View {
        JarvisFloatingBar(isHug: true, showsSearch: false) {
            JarvisFloatingBarButton(
                title: "All projects",
                systemImage: JarvisFactoryGlyph.back,
                identifier: "factory.projects",
                action: showProjects
            )
            JarvisFloatingBarSeparator()
            JarvisFloatingBarTabs(
                title: copy.text(.title),
                items: FactorySegment.allCases.map {
                    JarvisTabItem(tag: $0, title: title($0), identifier: "factory.segment.\($0.rawValue)")
                },
                selection: $segment,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            JarvisFloatingBarButton(
                title: copy.text(.search),
                systemImage: JarvisFactoryGlyph.search,
                identifier: "factory.search"
            ) { searching = true }
        }
    }
}

#if DEBUG
#Preview("Factory · Floor") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .floor),
        language: .en,
        onRetryConfiguration: {},
        previewState: .floor,
        liveUpdatesEnabled: false,
        store: JarvisFactoryStore()
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · Board") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .board),
        language: .en,
        onRetryConfiguration: {},
        previewState: .board,
        liveUpdatesEnabled: false,
        store: JarvisFactoryStore()
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · Task") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .detail),
        language: .en,
        onRetryConfiguration: {},
        previewState: .detail,
        liveUpdatesEnabled: false,
        store: JarvisFactoryStore()
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · New task") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .newtask),
        language: .en,
        onRetryConfiguration: {},
        previewState: .newtask,
        liveUpdatesEnabled: false,
        store: JarvisFactoryStore()
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Factory · Releases") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .release),
        language: .en,
        onRetryConfiguration: {},
        previewState: .release,
        liveUpdatesEnabled: false,
        store: JarvisFactoryStore()
    )
    .environmentObject(JarvisNavigationModel())
}
#endif
