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

/// A visit ends, and its delayed check with it, when the page leaves, the app goes to the background or the account or
/// client changes.
private struct FactoryVisitID: Equatable {
    let isBackground: Bool
    let access: Int
    let client: ObjectIdentifier?
}

/// The row an item from a release was scrolled to, for that tap.
private struct FactoryRevealedPlace: Equatable {
    let since: Date
    let row: FactoryIssueReveal.Row
}

/// The item from a release on its way to its row.
private struct FactoryRevealStep: Equatable {
    let reveal: FactoryIssueReveal
    let status: FactoryIssueReveal.Status
}

/// Keeps the last page, never a pending confirmation or action. The store replaces it on sign-out.
@MainActor
final class FactoryPageMemory {
    let scroll = JarvisPageScroll()
    let draft = FactoryNewTaskModel()
    var newTaskOpen = false
    var projectID: String?
    var searchText = ""
    var searching = false
    var selectedAgent = ""
    var selectedState = ""
    var expandedReleaseID: String?
    var releaseTab = FactoryReleaseTab.releases
}

/// The Factory area: every project as a card, then one project's Overview, Tasks and Releases. A task, a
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

    @State private var refreshing = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var streamConnectedAt: Date?
    @State private var boardEventFailures = 0
    @State private var boardRetrySeconds = 1
    @State private var accessChanges = 0
    @State private var searchText = ""
    @State private var searching = false
    @State private var selectedAgent = ""
    @State private var selectedState = ""
    @State private var scrollTarget: String?
    /// Where the item opened from a release was last scrolled to.
    @State private var revealedPlace: FactoryRevealedPlace?
    @State private var expandedReleaseID: String?
    @State private var releaseTab = FactoryReleaseTab.releases
    @State private var newTaskOpen = false
    @State private var settlingIssue: Int?
    @State private var failing: FactoryFailingItem?
    @State private var timelineSheet: FactoryTimelineSheet?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject private var draft: FactoryNewTaskModel
    @EnvironmentObject private var navigation: JarvisNavigationModel

    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    private var verdicts: FactoryVerdictStore { store.verdicts }
    private var isOffline: Bool { store.isOffline || previewState == .offline }
    private var isOnline: Bool { !isOffline }
    private var projectID: String? { store.context.projectID }
    private var segment: FactorySegment { store.context.segment }
    private var isReleases: Bool { projectID != nil && segment == .releases }
    private var feed: FactoryProjectFeed? { projectID.flatMap { store.feeds[$0] } }
    private var releases: FactoryReleaseFeed? { projectID.flatMap { store.releases[$0] } }
    private var releaseView: FactoryReleaseView? { releases?.view }
    private var project: FactoryProject? { store.projects.first { $0.id == projectID } }
    private var releaseError: Bool { releases?.failed ?? false }
    private var timelineFeed: FactoryTimelineFeed? { projectID.flatMap { store.timelines[$0] } }
    private var releasesDisplay: FactoryTimelineFeed.Display { timelineFeed?.display ?? .loading }
    /// The releases list itself: for a server without the timeline, or History under it.
    private var needsReleaseList: Bool {
        isReleases && (releasesDisplay == .legacy || store.context.showsHistory || !searchText.isEmpty
            || expandedReleaseID != nil)
    }
    private var contentKey: String {
        "\(projectID ?? "")-\(isReleases)-\(projectID.flatMap { store.releaseChanges[$0] } ?? 0)"
    }
    /// The project whose releases are read ahead behind its page.
    private var warmID: String? { isReleases || scenePhase == .background ? nil : projectID }
    /// Set while Releases shows something that needs the history a deferred answer left out.
    private var historyKey: String? {
        guard needsReleaseList, let projectID, releaseView?.historyPending == true,
              releaseTab == .commits || expandedReleaseID != nil || !searchText.isEmpty else { return nil }
        return "\(projectID)-\(releases?.askedAt?.timeIntervalSince1970 ?? 0)"
    }
    private var canWrite: Bool { client != nil && !store.projects.isEmpty }
    /// What Dan typed or picked to narrow the page.
    private var choices: [String] { [searchText, selectedAgent, selectedState] }

    private var taskContext: FactoryTaskContext? {
        guard let client else { return nil }
        return FactoryTaskContext(
            client: client,
            copy: copy,
            liveUpdatesEnabled: liveUpdatesEnabled || JarvisFactoryFixtureScenario.taskDetailLiveUpdatesEnabled,
            showsSteeringAtLaunch: previewState == .steer
        )
    }

    /// One status for the page on screen: when its figures were checked, or why not. It never claims "Live", since
    /// an open event stream says nothing about what is shown, and quiet background reads do not change it.
    private var freshness: (state: JarvisFreshnessState, text: String)? {
        if isReleases && releasesDisplay != .legacy {
            guard let timeline = timelineFeed?.timeline else { return nil }
            let read = JarvisFactoryTime.date(timeline.now.observedAt ?? timeline.generatedAt)
                .map { JarvisFactoryTime.checked($0, language: language) }
            func dated(_ word: String) -> String { read.map { "\(word), as of \($0)" } ?? word }
            if isOffline { return (.failed, dated(copy.text(.offline))) }
            if timelineFeed?.failed == true { return (.partial, dated("Last available")) }
            return (timeline.now.stale == true ? .partial : .stale, read.map { "As of \($0)" } ?? "Time unknown")
        }
        let releasesRead = isReleases && releaseView != nil
            ? releases?.askedAt.map { JarvisFactoryTime.checked($0, language: language) }
            : nil
        if isReleases {
            func dated(_ word: String) -> String { releasesRead.map { "\(word), as of \($0)" } ?? word }
            if isOffline { return (.failed, dated(copy.text(.offline))) }
            guard releaseView != nil else { return nil }
            if releaseError {
                return (.partial, releasesRead.map { "Last available, as of \($0)" } ?? "Last available")
            }
            return (.stale, releasesRead.map { "As of \($0)" } ?? "Cached, time unknown")
        }
        let feeds = projectID.map { [store.feeds[$0]] } ?? store.projects.map { store.feeds[$0.id] }
        guard !feeds.isEmpty else { return nil }
        let checked = feeds.compactMap { $0?.checkedAt }.min()
            .map { JarvisFactoryTime.checked($0, language: language) }
        if isOffline {
            return (.failed, checked.map { "\(copy.text(.offline)), checked \($0)" } ?? copy.text(.offline))
        }
        var states = feeds.map { $0?.state ?? .loading }
        if projectID == nil && store.projectsFailed { states.append(.lastAvailable) }
        let state = FactoryOverviewCopy.combined(states)
        let text = FactoryOverviewCopy.status(state, checked: checked) ?? copy.text(.cached)
        switch state {
        case .current, .partial: return (.stale, text)
        case .loading, .updating, .lastAvailable: return (.partial, text)
        case .unavailable: return (.failed, text)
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
        let kept = store.page
        self.draft = kept.draft
        _newTaskOpen = State(initialValue: kept.newTaskOpen)
        if previewState == .search {
            _searchText = State(initialValue: "Synthetic")
            _searching = State(initialValue: true)
        } else if kept.projectID == store.context.projectID {
            _searchText = State(initialValue: kept.searchText)
            _searching = State(initialValue: kept.searching)
            _selectedAgent = State(initialValue: kept.selectedAgent)
            _selectedState = State(initialValue: kept.selectedState)
            _expandedReleaseID = State(initialValue: kept.expandedReleaseID)
            _releaseTab = State(initialValue: kept.releaseTab)
        }
    }

    private var visitID: FactoryVisitID {
        FactoryVisitID(
            isBackground: scenePhase == .background, access: accessChanges, client: client.map { ObjectIdentifier($0) })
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
        .task(id: visitID) {
            if scenePhase != .background { await store.visit(client: client) }
        }
        .onReceive(NotificationCenter.default.publisher(for: .jarvisAccountAccessChanged)) { _ in
            clearFilters()
            expandedReleaseID = nil
            releaseTab = .releases
            newTaskOpen = false
            failing = nil
            settlingIssue = nil
            timelineSheet = nil
            accessChanges += 1
        }
        .sheet(item: $failing) { item in failedSheet(item) }
        .task(id: navigation.requestedFactoryTaskID) {
            guard let taskID = navigation.requestedFactoryTaskID else { return }
            clearFilters()
            scrollTarget = nil
            await store.showTask(taskID, client: client)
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
            if scenePhase != .background, isReleases, let projectID { store.showTimeline(projectID) }
        }
        .task(id: scenePhase != .background && needsReleaseList ? contentKey : nil) {
            if scenePhase != .background, needsReleaseList, let projectID { store.showReleases(projectID) }
        }
        .task(id: warmID) {
            if let warmID { await store.warmReleases(warmID) }
        }
        .task(id: historyKey) {
            if historyKey != nil, let projectID { store.finishReleaseHistory(projectID) }
        }
        .task(id: scenePhase == .background) {
            if scenePhase != .background { await watchBoardUpdates() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { sendPendingVerdicts() }
            guard phase == .background, liveUpdatesEnabled else { return }
            store.releasesChanged()
        }
        .task(id: previewKey) { applyPreviewState() }
        // Searching or filtering while a task link loads means he moved on.
        .onChange(of: choices) { _, values in
            if values.contains(where: { !$0.isEmpty }) { store.cancelReveal() }
        }
        .onDisappear {
            sendPendingVerdicts()
            store.cancelReveal()
            let kept = store.page
            guard kept.draft === draft else { return }
            kept.projectID = projectID
            kept.searchText = searchText
            kept.searching = searching
            kept.selectedAgent = selectedAgent
            kept.selectedState = selectedState
            kept.expandedReleaseID = expandedReleaseID
            kept.releaseTab = releaseTab
            kept.newTaskOpen = newTaskOpen
        }
        .onChange(of: store.releaseOpenings) { _, _ in
            searchText = ""
            searching = false
        }
        .onChange(of: store.context.projectID) { _, _ in
            expandedReleaseID = nil
            settlingIssue = nil
            timelineSheet = nil
        }
    }

    // MARK: - Content

    @ViewBuilder
    private var content: some View {
        if previewState == .loading {
            loadingView(releases: isReleases)
        } else if client == nil {
            failureView(retry: onRetryConfiguration)
        } else if newTaskOpen && store.projects.isEmpty {
            // The card keeps its words while the list is read or withdrawn, so a failed Create is seen.
            scrollingPage { _ in
                if store.isLoadingProjects {
                    JarvisLoadingPlaceholder(shape: .rows(3), label: copy.text(.loadingTasks))
                } else {
                    JarvisFailureNotice(
                        title: "Factory did not load", message: "Your new task is kept.",
                        actionTitle: copy.text(.retry)
                    ) { Task { await store.open(client: client) } }
                }
            }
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

    /// Only a confirmed report with nothing open counts as quiet. It stays there while it is read again, so the list
    /// does not jump; anything failed or incomplete keeps its card.
    private func isQuiet(_ id: String) -> Bool {
        guard let feed = store.feeds[id], feed.hasConfirmed, feed.state == .current || feed.state == .updating
        else { return false }
        return shownReport(id)?.openCount == 0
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

    /// The report with what Dan has answered taken out; an approval being shown stays for a moment.
    private func shownReport(_ id: String) -> FactoryOverview? {
        store.feeds[id]?.report.map { verdicts.answering($0, except: id == projectID ? settlingIssue : nil) }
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
                            onPolicyUpdated: { updated in await store.update(updated) },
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
            .jarvisRememberScroll(store.page.scroll, key: projectID.map { "\($0):\(segment.rawValue)" } ?? "projects",
                                  directed: scrollTarget != nil || store.revealStatus != nil
                                      || store.issueReveal != nil)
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
            // A task link's row can take several reads to arrive; the page scrolls when it does.
            .task(id: store.revealStatus) {
                guard let status = store.revealStatus, status.row != .waiting else { return }
                if status.row == .ready {
                    // One beat so a row that just arrived is laid out.
                    try? await Task.sleep(for: .milliseconds(50))
                    guard !Task.isCancelled else { return }
                    proxy.scrollTo("task-\(status.reveal.taskID)", anchor: .top)
                }
                store.endReveal(status.reveal)
            }
            .task(id: revealStep) {
                guard let step = revealStep else { return }
                await follow(step, proxy: proxy)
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
                context: $store.context,
                expandedIssue: $store.context.expandedIssue,
                testDevice: $store.context.testDevice,
                focus: store.context.focus,
                searchText: searchText,
                copy: copy,
                verdicts: FactoryVerdictActions(
                    isOnline: isOnline,
                    entry: { verdicts.entry(project: project.id, issue: $0) },
                    kept: { verdicts.keptWords(project: project.id, issue: $0) },
                    isChecking: { verdicts.isChecking($0) },
                    settling: settlingIssue,
                    approve: { approve($0) },
                    fail: { fail($0) }
                ),
                onOpenTask: showTask,
                onNewTask: openNewTask,
                onClearSearch: clearFilters,
                onRetry: { store.require(project.id) },
                beyond: FactoryBeyondData(
                    report: feed?.report,
                    board: feed?.board?.answering(verdicts.answered(project: project.id, report: feed?.report)),
                    isReading: store.isReadingIssues(project.id),
                    failed: store.issueFailures.contains(project.id),
                    context: taskContext,
                    want: { store.wantIssues(project.id, $0) },
                    retry: { store.loadIssues(project.id, since: Date()) }
                ),
                revealNote: store.revealNote.flatMap { $0.projectID == project.id ? $0 : nil }
            )
        } else if let board = feed?.board?.answering(verdicts.answered(project: project.id, report: feed?.report)),
                  let context = taskContext {
            FactoryTasksView(
                board: board,
                report: shownReport(project.id),
                searchText: searchText,
                selectedAgent: $selectedAgent,
                selectedState: $selectedState,
                context: context,
                expandedTaskID: $store.context.expandedTaskID,
                onClearFilters: clearFilters
            )
        } else if let feed, !feed.isReading, feed.state == .lastAvailable || feed.state == .unavailable {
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

    /// The timeline where the server has one, else the releases list as before (#3005).
    @ViewBuilder
    private func releasesContent(_ project: FactoryProject) -> some View {
        if releasesDisplay == .failed {
            ScrollView {
                JarvisFailureNotice(
                    title: "Releases did not load",
                    message: "Nothing was changed. Try again in a moment.",
                    actionTitle: copy.text(.retry)
                ) { Task { await store.refreshTimeline(project.id) } }
                .accessibilityIdentifier("factory.timeline.failure")
                .padding(theme.spacing.large)
            }
            .refreshable { await refresh() }
        } else if releasesDisplay == .legacy {
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.small) {
                    releaseList(project)
                }
                .padding(.horizontal, theme.spacing.large)
                .padding(.top, theme.spacing.small)
                .padding(.bottom, theme.spacing.large)
            }
            .jarvisRememberScroll(store.page.scroll, key: "\(project.id):releases:\(releaseTab.rawValue)")
            .refreshable { await refresh() }
        } else {
            timelineContent(project)
        }
    }

    @ViewBuilder
    private func releaseList(_ project: FactoryProject) -> some View {
        if let releaseView {
            FactoryReleasesView(
                project: project,
                releaseView: releaseView,
                language: language,
                searchText: searchText,
                tab: $releaseTab,
                expandedReleaseID: $expandedReleaseID,
                history: releases?.history(isReading: store.isReadingHistory(project.id)) ?? .loading,
                onRetryHistory: { store.retryReleaseHistory(project.id) },
                onOpenTask: { showTask($0) }
            )
        } else if releaseError && !store.isReadingReleases(project.id) {
            JarvisFailureNotice(
                title: "Factory did not load",
                message: "Nothing was changed. Try again in a moment.",
                actionTitle: copy.text(.retry)
            ) { Task { await store.refreshReleases(project.id) } }
            .accessibilityIdentifier("factory.failure")
        } else {
            JarvisLoadingPlaceholder(shape: .rows(4), label: copy.text(.loadingReleases))
                .accessibilityIdentifier("factory.loading")
        }
    }

    private func timelineContent(_ project: FactoryProject) -> some View {
        let feed = timelineFeed
        let report = shownReport(project.id)
        return FactoryTimelineView(
            // Only an Overview a read has proven may stand in before the timeline answers.
            header: FactoryTimelineCell.header(
                timeline: feed?.timeline, overview: store.feeds[project.id]?.provenReport == nil ? nil : report,
                now: Date()),
            ledger: timelineLedger(project.id),
            doneHours: feed?.timeline?.doneWindowHours ?? report?.doneWindowHours ?? 48,
            isSearching: !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            isReadingEarlier: store.isReadingEarlier(project.id),
            earlierFailed: feed?.earlierFailed ?? false,
            position: Binding(
                get: { store.timelinePositions[project.id] },
                set: { store.timelinePositions[project.id] = $0 }),
            toggledDays: $store.context.toggledDays,
            showsHistory: $store.context.showsHistory,
            onOpen: { rowID, pointID in
                timelineSheet = FactoryTimelineSheet(projectID: project.id, rowID: rowID, pointID: pointID)
                store.loadTimelineDetail(project.id, pointID: pointID)
            },
            onEarlier: { store.loadEarlierReleases(project.id) }
        ) {
            releaseList(project)
        }
        .id(project.id)
        .refreshable { await refresh() }
        .sheet(item: $timelineSheet) { sheet in timelineSheetView(sheet) }
        // The project moved to another repository: an open release belongs to the old one.
        .onChange(of: feed?.timeline?.project.repo) { old, new in
            if old != nil && old != new { timelineSheet = nil }
        }
    }

    private func timelineLedger(_ projectID: String) -> FactoryTimelineLedger? {
        let releases = store.releases[projectID]
        return store.ledger(
            projectID,
            uploading: FactoryTimelineLedger.uploadingBuilds(releases?.view, askedAt: releases?.askedAt, now: Date()),
            now: Date(), locale: language.locale)
    }

    private func timelineSheetView(_ sheet: FactoryTimelineSheet) -> some View {
        let key = JarvisFactoryStore.detailKey(sheet.projectID, sheet.pointID)
        let timeline = store.timelines[sheet.projectID]?.timeline
        let row = timelineLedger(sheet.projectID)?.row(sheet.rowID)
        return FactoryTimelineSheetView(
            timeline: timeline,
            row: row,
            feed: store.timelineDetails[key],
            isReading: store.isReadingDetail(key),
            isOutdated: store.isDetailOutdated(sheet.projectID, pointID: sheet.pointID),
            language: language,
            onRetry: { store.loadTimelineDetail(sheet.projectID, pointID: sheet.pointID, again: true) },
            onRefresh: {
                timelineSheet = nil
                Task { await store.refreshTimeline(sheet.projectID) }
            },
            onOpenOverview: { issue, place in openInOverview(issue, place: place, projectID: sheet.projectID) },
            onClose: { timelineSheet = nil }
        )
        // Items that moved since the detail was read are read again while it is open.
        .task(id: store.detailChanges[sheet.projectID]) {
            store.loadTimelineDetail(sheet.projectID, pointID: sheet.pointID)
        }
        .jarvisSheetChrome(detents: [.medium, .large])
    }

    /// From a release's item to the same item on Overview, or to where it is listed now.
    private func openInOverview(_ issue: Int, place: FactoryTimelinePlace?, projectID: String) {
        timelineSheet = nil
        clearFilters()
        scrollTarget = nil
        let repo = store.timelines[projectID]?.timeline?.project.repo
            ?? store.projects.first { $0.id == projectID }?.repo ?? ""
        store.revealIssue(issue, place: place, repo: repo, report: shownReport(projectID), projectID: projectID)
    }

    private var revealStep: FactoryRevealStep? {
        guard let reveal = store.issueReveal, reveal.projectID == projectID, segment == .floor else { return nil }
        let feed = store.feeds[reveal.projectID]
        return FactoryRevealStep(
            reveal: reveal,
            status: reveal.status(
                report: shownReport(reveal.projectID), board: feed?.board,
                answered: feed?.hasAnswered(since: reveal.since) == true,
                confirmed: feed?.hasSucceeded(since: reveal.since) == true))
    }

    /// Opens and scrolls to the item as soon as it is known, and again only if it turns out to be elsewhere, also
    /// when that is another group with the same row.
    private func follow(_ step: FactoryRevealStep, proxy: ScrollViewProxy) async {
        if step.status.needsBoard { store.readBoard(for: step.reveal) }
        guard let row = step.status.row else {
            if step.status.isSettled { store.endIssueReveal(step.reveal) }
            return
        }
        store.placeReveal(step.status, for: step.reveal, report: shownReport(step.reveal.projectID))
        let place = FactoryRevealedPlace(since: step.reveal.since, row: row)
        if revealedPlace != place {
            // One beat so a group that just opened is laid out.
            try? await Task.sleep(for: .milliseconds(50))
            guard !Task.isCancelled else { return }
            let anchor = switch row {
            case .listed: FactoryOverviewView.anchor(issue: step.reveal.issue)
            case .beyond(let found): FactoryTaskRows.anchor(found)
            case .outside, .unread: FactoryOverviewView.noteAnchor
            }
            proxy.scrollTo(anchor, anchor: .top)
            revealedPlace = place
        }
        if step.status.isSettled { store.endIssueReveal(step.reveal) }
    }

    /// Only an action Dan has to take gets a banner, so a slow or failed read never pushes the page down; the header
    /// says how current it is and pull to refresh reads again.
    @ViewBuilder
    private var banners: some View {
        if let taskID = store.unresolvedTaskID {
            JarvisStatusBanner(
                systemImage: "exclamationmark.circle",
                title: "Could not open that task.",
                message: "Its project was not found.",
                isBad: true,
                actionTitle: copy.text(.retry)
            ) {
                Task {
                    clearFilters()
                    scrollTarget = nil
                    await store.showTask(taskID, client: client)
                }
            }
            .padding(.horizontal, theme.spacing.large)
            .padding(.bottom, theme.spacing.small)
        }
    }

    // MARK: - Actions

    private func approve(_ item: FactoryOverviewItem) {
        guard let projectID,
              verdicts.record(
                .approved, on: item, project: projectID, isOnline: isOnline,
                reportedAt: store.feeds[projectID]?.report?.generatedAt)
        else { return }
        // The opened card shows "Approving" for a moment before the row leaves the list.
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
            initial: verdicts.draft(project: target.project, issue: target.issue, revision: target.revision),
            isOnline: isOnline,
            onSend: { sendBack(target, draft: $0) },
            onClose: { failing = nil }
        )
    }

    /// The verdict belongs to the revision the sheet was opened on; a newer one is checked again first.
    private func sendBack(_ target: FactoryFailingItem, draft: FactoryFailureDraft) {
        let report = store.feeds[target.project]?.report
        let current = report?.items.first { $0.issue.number == target.issue }
        guard let current, current.canAnswer, current.test?.revision == target.revision else {
            verdicts.changedUnderfoot(draft, project: target.project, issue: target.issue, revision: target.revision)
            failing = nil
            return
        }
        guard verdicts.record(
            .failed, on: current, project: target.project, draft: draft, isOnline: isOnline,
            reportedAt: report?.generatedAt)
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
        store.cancelReveal()
        draft.begin(projects: store.projects, preferred: projectID ?? store.projects.first?.id ?? "")
        if isReleases { store.context.segment = .floor }
        searching = false
        searchText = ""
        newTaskOpen = true
    }

    /// Only the Create task button calls this. The model refuses a second call while one is running.
    private func createTask() {
        let submitted = draft
        guard let client, store.page.draft === submitted else {
            submitted.reportCreateFailure()
            return
        }
        Task {
            // Nothing is created in a project the server does not list now.
            guard store.page.draft === submitted, store.projects.contains(where: { $0.id == submitted.projectID }) else {
                submitted.reportCreateFailure()
                return
            }
            await submitted.create(client: client, language: language) {
                guard store.page.draft === submitted else { return }
                store.page.newTaskOpen = false
                newTaskOpen = false
                store.releasesChanged()
                store.refresh()
                if isReleases, let projectID { store.showReleases(projectID) }
            }
        }
    }

    /// Opens a task in place on Tasks, where every card with a task is listed.
    private func showTask(_ taskID: String) {
        clearFilters()
        scrollTarget = nil
        store.revealTask(taskID)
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
            if previewState == .needs { store.context.expandedGroups = [.needsDan] }
        }
        switch previewState {
        case .detail, .steer, .merge:
            if feed?.board != nil { store.context.expandedTaskID = "21" }
        case .release:
            store.context.showsHistory = true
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

    /// Pull to refresh waits only for what the page shows.
    private func refresh() async {
        guard !refreshing else { return }
        refreshing = true
        if isReleases, let projectID {
            // Now's figures come from the Overview until the timeline answers, so both are read at once.
            let timeline = Task { await store.refreshTimeline(projectID) }
            let report = Task { await store.refreshProject(projectID) }
            if needsReleaseList { await store.refreshReleases(projectID) }
            await timeline.value
            await report.value
        } else if let projectID {
            await store.refreshProject(projectID)
        } else {
            await store.refreshAll(client: client)
        }
        refreshing = false
    }

    private func watchBoardUpdates() async {
        guard liveUpdatesEnabled, let client else { return }
        var reconnecting = false
        while !Task.isCancelled {
            streamConnectedAt = nil
            do {
                let recovering = reconnecting
                try await client.listenForBoardUpdates(onConnected: {
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        streamConnectedAt = Date()
                        boardEventFailures = 0
                        store.streamConnected(reconnected: recovering)
                        // Changes aren't replayed: each shown project is read again, paced like any event.
                        if recovering {
                            for project in store.projects { store.changed(project.id) }
                        }
                    }
                }) { update in
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        store.changed(update.projectId)
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                boardEventFailures += 1
                if JarvisFactoryConnectionPolicy.isNetworkFailure(error),
                   boardEventFailures >= JarvisFactoryConnectionPolicy.offlineAfterFailures {
                    store.streamLostNetwork()
                }
            }
            // Only a stream that held starts the waits over, so one closed at once is not hammered.
            if let connected = streamConnectedAt, Date().timeIntervalSince(connected) > 30 { boardRetrySeconds = 1 }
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

    /// The newest verdict's Undo, what just happened to one, or what is still on its way.
    @ViewBuilder
    private var toast: some View {
        if let notice = verdicts.toast {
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
