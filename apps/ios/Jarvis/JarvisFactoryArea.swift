import JarvisCore
import SwiftUI

private enum JarvisFactoryViewMetrics {
    static let factoryIconSize: CGFloat = 18
    static let factoryStateIconSize: CGFloat = 28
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

enum JarvisFactoryPreviewState: String {
    case board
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
    case release
    case steer
    case newtask

    var segment: FactorySegment {
        target.segment
    }

    var target: FactoryNavigationTarget {
        FactoryNavigationTarget(legacySegment: self == .release ? "releases" : rawValue)
    }
}

struct JarvisFactoryArea: View {
    let client: JarvisFactoryClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    let previewState: JarvisFactoryPreviewState?
    let liveUpdatesEnabled: Bool

    @State private var segment: FactorySegment
    @State private var projects: [FactoryProject] = []
    @State private var selectedProjectID = ""
    @State private var boards: [String: FactoryBoard] = [:]
    @State private var releaseViews: [String: FactoryReleaseView] = [:]
    @State private var projectLoading = true
    @State private var contentLoading = false
    @State private var refreshing = false
    @State private var projectsError = false
    @State private var contentErrors = Set<String>()
    @State private var contentRequest = UUID()
    @State private var projectsRequest = UUID()
    @State private var connection: FactoryConnectionState = .connected
    @State private var boardEventFailures = 0
    @State private var boardRetrySeconds = 1
    @State private var refreshVersion = 0
    @State private var searchText = ""
    @State private var selectedAgent = ""
    @State private var selectedState = ""
    @State private var collapsedColumns = JarvisFactoryPresentation.defaultCollapsedColumns()
    @State private var createPresented = false
    @State private var taskPresented = false
    @State private var selectedTaskID: String?
    @State private var releasePresented = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @EnvironmentObject private var navigation: JarvisNavigationModel

    private var copy: JarvisFactoryCopy { JarvisFactoryCopy(language: language) }
    private var board: FactoryBoard? { boards[selectedProjectID] }
    private var releaseView: FactoryReleaseView? { releaseViews[selectedProjectID] }
    private var contentContext: String { "\(selectedProjectID)|\(segment.rawValue)" }
    private var contentError: Bool { contentErrors.contains(contentContext) }
    private var project: FactoryProject? { projects.first { $0.id == selectedProjectID } }
    private var filteredCards: [(column: FactoryBoardColumnID, card: FactoryBoardCard)] {
        guard let board else { return [] }
        return JarvisFactoryPresentation.cards(
            from: board,
            segment: segment,
            search: searchText,
            agent: FactoryAgent(rawValue: selectedAgent),
            state: FactoryTaskState(rawValue: selectedState)
        )
    }
    private var boardTaskID: String {
        "\(selectedProjectID)-\(segment.rawValue)-\(refreshVersion)"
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
        _segment = State(initialValue: previewState?.segment ?? .board)
        if let column = previewState?.target.column {
            _collapsedColumns = State(initialValue: JarvisFactoryPresentation.defaultCollapsedColumns().subtracting([column]))
        }
        _searchText = State(initialValue: previewState == .search ? "Synthetic" : "")
        if previewState == .offline {
            _connection = State(initialValue: .offline)
        } else if previewState == .reconnecting {
            _connection = State(initialValue: .reconnecting)
        }
    }

    var body: some View {
        JarvisPageChromeScaffold(
            hidesNavigationBar: false,
            header: {
                VStack(spacing: 0) {
                    JarvisTaskActivityNotice(language: language)
                    header
                }
            },
            content: {
                VStack(spacing: 0) {
                    if previewState == .loading {
                        FactoryLoadingView(copy: copy, releases: segment == .releases)
                    } else if client == nil {
                        FactoryLoadingView(copy: copy, releases: segment == .releases, retry: onRetryConfiguration)
                    } else if projectLoading && projects.isEmpty {
                        FactoryLoadingView(copy: copy, releases: segment == .releases)
                    } else if projectsError && projects.isEmpty {
                        FactoryLoadingView(copy: copy, releases: segment == .releases, retry: { Task { await loadProjects(force: true) } })
                    } else if projects.isEmpty {
                        FactoryStateMessage(title: copy.text(.emptyProjects))
                    } else if segment == .releases {
                        releaseContent
                    } else {
                        boardContent
                    }
                }
            },
            decorate: { page in
                page.environment(\.locale, language.locale)
            },
            footer: {
                VStack(spacing: 0) {
                    segmentRow
                    bottomDock
                }
            }
        )
        .toolbarBackground(.hidden, for: .bottomBar)
        .scrollEdgeEffectHidden(true, for: .bottom)
        .task {
            await loadProjects()
        }
        .task(id: navigation.requestedFactoryTaskID) {
            guard let taskID = navigation.requestedFactoryTaskID else { return }
            selectedTaskID = taskID
            await Task.yield()
            guard !Task.isCancelled else { return }
            taskPresented = true
            navigation.consumeFactoryTaskRequest(taskID)
        }
        .task(id: boardTaskID) {
            await loadSelectedContent()
        }
        .task {
            await watchBoardUpdates()
        }
        .onDisappear {
            projectsRequest = UUID()
            contentRequest = UUID()
        }
        .onChange(of: segment) { _, value in
            if value == .releases {
                selectedAgent = ""
                selectedState = ""
            }
        }
        .sheet(isPresented: $createPresented) {
            if let client, let project {
                JarvisFactoryNewTaskSheet(
                    client: client,
                    projects: projects,
                    selectedProject: project,
                    language: language,
                    onPolicyUpdated: { updated in
                        projects = projects.map { $0.id == updated.id ? updated : $0 }
                    },
                    onCreated: {
                        createPresented = false
                        refreshVersion += 1
                    }
                )
                .jarvisSheetChrome(detents: [.medium, .large], dragIndicator: .visible)
            }
        }
        .navigationDestination(isPresented: $taskPresented) {
            if let client {
                JarvisFactoryTaskDetailView(
                    client: client,
                    taskID: selectedTaskID ?? "21",
                    language: language,
                    liveUpdatesEnabled: liveUpdatesEnabled || JarvisFactoryFixtureScenario.taskDetailLiveUpdatesEnabled,
                    showSteeringAtLaunch: previewState == .steer
                )
            }
        }
        .navigationDestination(isPresented: $releasePresented) {
            if let client,
               let destinationProject = releaseProject ?? project,
               let destinationView = releaseViewForDestination ?? releaseView,
               let release = selectedRelease ?? destinationView.releases.first {
                JarvisFactoryReleaseDetailView(
                    client: client,
                    project: destinationProject,
                    releaseView: destinationView,
                    release: release,
                    language: language
                )
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .accessibilityLabel(copy.text(.title))
        .task(id: contentIdentity) {
            guard previewState == .detail || previewState == .steer else { return }
            if board != nil {
                selectedTaskID = "21"
                taskPresented = true
            }
        }
        .task(id: releaseIdentity) {
            guard previewState == .release else { return }
            if releaseView?.releases.isEmpty == false { releasePresented = true }
        }
        .task(id: createIdentity) {
            guard previewState == .newtask else { return }
            if board != nil { createPresented = true }
        }
    }

    private var contentIdentity: String { board == nil ? "waiting" : "task-ready" }
    private var releaseIdentity: String { releaseView == nil ? "waiting" : "release-ready" }
    private var createIdentity: String { board == nil ? "waiting" : "create-ready" }

    private var header: some View {
        JarvisPageHeader(title: copy.text(.title), language: language)
    }

    /// The full-width toggle above the search row, below the page's scrolling content.
    private var segmentRow: some View {
        JarvisThemeHStack(spacing: .medium) {
            JarvisSegmentedBar(
                title: copy.text(.title),
                identifierPrefix: "factory.segment",
                items: FactorySegment.allCases.map {
                    JarvisTabItem(tag: $0, title: segmentTitle($0), identifier: "factory.segment.\($0.rawValue)")
                },
                selection: $segment
            )
            filterButton
        }
        .padding(.horizontal, JarvisDesignTokens.factoryHorizontalInset)
        .jarvisPadding(.bottom, .small)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("factory.segmentRow")
    }

    /// The new-task plus sits beside the search field, below the full-width toggle.
    private var plusButton: some View {
        JarvisIconButton(
            title: copy.text(.newTask),
            systemImage: "plus",
            identifier: "factory.plus",
            isDisabled: client == nil || projects.isEmpty
        ) {
            createPresented = true
        }
        .accessibilityHint(projects.isEmpty
            ? copy.text(projectsError || client == nil ? .actionFailed : .loadingTasks)
            : copy.text(.newTask))
    }

    /// One round glass filter button right of the segmented bar. Its small menu has a checkmark on the
    /// selected project and, on the board, the agent and state filters.
    private var filterButton: some View {
        JarvisMenuButton(
            title: copy.text(.filters),
            systemImage: "line.3.horizontal.decrease",
            identifier: "factory.filters",
            isDisabled: client == nil
        ) {
            Picker(copy.text(.project), selection: $selectedProjectID) {
                if projects.isEmpty {
                    Text(copy.text(.project)).tag("")
                }
                ForEach(projects) { item in
                    Text(item.name).tag(item.id)
                }
            }
            .disabled(projects.isEmpty)
            .accessibilityHint(projects.isEmpty
                ? copy.text(projectsError ? .actionFailed : .loadingTasks)
                : copy.text(.project))
            if segment != .releases {
                Picker(copy.text(.agent), selection: $selectedAgent) {
                    Text(copy.text(.all)).tag("")
                    ForEach(FactoryAgent.allCases, id: \.rawValue) { agent in
                        Text(copy.agent(agent)).tag(agent.rawValue)
                    }
                }
                Picker(copy.text(.state), selection: $selectedState) {
                    Text(copy.text(.all)).tag("")
                    ForEach(FactoryTaskState.allCases, id: \.rawValue) { state in
                        Text(copy.state(state)).tag(state.rawValue)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var boardContent: some View {
        if board == nil && contentLoading {
            FactoryLoadingView(copy: copy, releases: false)
        } else if board == nil && contentError {
            FactoryLoadingView(copy: copy, releases: false, retry: { refreshVersion += 1 })
        } else if let board {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: JarvisDesignTokens.factorySectionSpacing) {
                        if board.stale {
                            FactoryStatusLine(symbol: "tray.full", text: copy.text(.cached))
                        }
                        if connection != .connected {
                            FactoryStatusLine(
                                symbol: connection == .offline ? "wifi.slash" : "arrow.triangle.2.circlepath",
                                text: connection == .offline ? copy.text(.offline) : copy.text(.reconnecting)
                            )
                        }
                        if contentError {
                            FactoryStatusLine(symbol: "exclamationmark.triangle", text: copy.text(.actionFailed))
                                .overlay(alignment: .trailing) {
                                    JarvisLabelledButton(title: copy.text(.retry), identifier: "factory.retry") { refreshVersion += 1 }
                                }
                        }
                        if projectsError {
                            FactoryStateMessage(
                                title: copy.text(.actionFailed),
                                actionTitle: copy.text(.retry),
                                action: { Task { await loadProjects(force: true) } }
                            )
                        }
                        let filtering = !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !selectedState.isEmpty || !selectedAgent.isEmpty
                        if filtering {
                            JarvisInsightsCard(title: jarvisInsightsText(.searchResults, language)) {
                                if filteredCards.isEmpty { Text(copy.text(.noSearchResults)).foregroundStyle(JarvisTextTone.secondary.style) }
                                boardRows(filteredCards.map(\.card))
                            }
                        } else {
                            let needs = filteredCards.filter { $0.column == .needsDan }.map(\.card)
                            JarvisInsightsCard(title: jarvisInsightsText(.needsYou, language)) {
                                if needs.isEmpty {
                                    Text(jarvisInsightsText(.noReview, language)).foregroundStyle(JarvisTextTone.secondary.style)
                                } else {
                                    HStack(alignment: .firstTextBaseline) {
                                        Text("\(needs.count)").font(.largeTitle.bold()).foregroundStyle(JarvisPalette.shared.primaryColor)
                                        Text(jarvisInsightsText(.awaitingReview, language)).font(.subheadline).foregroundStyle(JarvisTextTone.secondary.style)
                                    }
                                    boardRows(needs)
                                }
                            }
                            .id(FactoryBoardColumnID.needsDan)
                            let columns = JarvisFactoryPresentation.boardColumnOrder.filter { id in
                                id != .needsDan && filteredCards.contains(where: { $0.column == id })
                            }
                            if !columns.isEmpty {
                                JarvisInsightsCard(title: copy.text(.pipeline)) {
                                    ForEach(columns, id: \.self) { column in columnSection(column).id(column) }
                                }
                            }
                        }
                    }
                    .padding(.horizontal, JarvisDesignTokens.factoryHorizontalInset)
                    .padding(.top, JarvisDesignTokens.factoryRowSpacing)
                    .padding(.bottom, JarvisDesignTokens.factorySectionSpacing)
                }
                .refreshable { await refresh() }
                .accessibilityIdentifier("factory.board")
                .onAppear {
                    if previewState == .detail || previewState == .steer {
                        selectedTaskID = "21"
                        taskPresented = true
                    }
                    if previewState == .newtask { createPresented = true }
                }
                .task(id: boardTaskID) {
                    if let column = previewState?.target.column {
                        await Task.yield()
                        proxy.scrollTo(column, anchor: .top)
                    }
                }
            }
        } else {
            FactoryLoadingView(copy: copy, releases: false)
        }
    }

    private func columnSection(_ id: FactoryBoardColumnID) -> some View {
        let cards = filteredCards.filter { $0.column == id }.map(\.card)
        let expanded = !collapsedColumns.contains(id)
        return DisclosureGroup(isExpanded: Binding(
            get: { expanded },
            set: { if $0 { collapsedColumns.remove(id) } else { collapsedColumns.insert(id) } }
        )) {
            boardRows(cards)
        } label: {
            HStack {
                Text(copy.column(id)).font(.headline)
                Spacer()
                Text("\(cards.count)").foregroundStyle(JarvisTextTone.secondary.style)
            }
            .frame(minHeight: JarvisDesignTokens.chatMinimumTapTarget)
            .accessibilityIdentifier("factory.column.\(id.rawValue)")
        }
        .tint(JarvisPalette.shared.primaryColor)
    }

    private func boardRows(_ cards: [FactoryBoardCard]) -> some View {
        ForEach(cards) { card in
            Divider()
            JarvisFactoryBoardRow(card: card, copy: copy) {
                guard let taskID = card.task?.id else { return }
                selectedTaskID = taskID
                taskPresented = true
            }
        }
    }

    @ViewBuilder
    private var releaseContent: some View {
        if releaseView == nil && contentLoading {
            FactoryLoadingView(copy: copy, releases: true)
        } else if releaseView == nil && contentError {
            FactoryLoadingView(copy: copy, releases: true, retry: { refreshVersion += 1 })
        } else if let releaseView {
            VStack(spacing: 0) {
                if contentError || projectsError {
                    FactoryStateMessage(
                        title: copy.text(.actionFailed),
                        actionTitle: copy.text(.retry),
                        action: { Task { await refresh() } }
                    )
                }
                JarvisFactoryReleaseListView(
                    releaseView: releaseView,
                    language: language,
                    searchText: searchText
                ) { selected in
                    guard let project else { return }
                    self.selectedRelease = selected
                    self.releaseProject = project
                    self.releaseViewForDestination = releaseView
                    self.releasePresented = true
                }
                .refreshable { await refresh() }
            }
        } else {
            FactoryLoadingView(copy: copy, releases: true)
        }
    }

    @State private var selectedRelease: FactoryRelease?
    @State private var releaseProject: FactoryProject?
    @State private var releaseViewForDestination: FactoryReleaseView?

    private var bottomDock: some View {
        JarvisThemeHStack(spacing: .medium) {
            JarvisSearchField(
                placeholder: copy.text(segment == .releases ? .searchReleases : .search),
                text: $searchText,
                identifier: "factory.search",
                clearTitle: copy.text(.clearSearch),
                accessibilityTitle: copy.text(
                    segment == .releases ? .searchReleasesAccessibility : .searchAccessibility
                )
            )
            plusButton
        }
        .padding(.horizontal, JarvisDesignTokens.factoryHorizontalInset)
        .jarvisPadding(.vertical, .medium)
    }

    private var emptyBoardTitle: String {
        copy.text(.emptyBoard)
    }

    private func segmentTitle(_ value: FactorySegment) -> String {
        switch value {
        case .board: copy.text(.board)
        case .releases: copy.text(.releases)
        }
    }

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
                    if !result.contains(where: { $0.id == selectedProjectID }) {
                        selectedProjectID = result.first?.id ?? ""
                    }
                case .failed(let error, _): throw error
                case .refreshing: break
                }
            }
        } catch {
            guard !Task.isCancelled, projectsRequest == request else { return }
            projectsError = true
        }
        projectLoading = false
    }

    private func loadSelectedContent(force: Bool = false) async {
        let request = UUID()
        contentRequest = request
        guard let client, !selectedProjectID.isEmpty, previewState != .loading else { return }
        let projectID = selectedProjectID
        let selectedSegment = segment
        let context = contentContext
        contentLoading = true
        contentErrors.remove(context)
        defer { if contentRequest == request { contentLoading = false } }
        do {
            if selectedSegment == .releases {
                let repository: JarvisRepository<FactoryReleaseView> = await JarvisAppCache.repository(.factory, scope: "releases:\(projectID)") { _ in
                    .modified(try await client.releases(projectId: projectID), validator: nil)
                }
                for await update in repository.updates(force: force || refreshVersion > 0) {
                    guard !Task.isCancelled, contentRequest == request, contentContext == context else { return }
                    switch update {
                    case .cached(let result, _), .fresh(let result): releaseViews[projectID] = result
                    case .failed(let error, _): throw error
                    case .refreshing: break
                    }
                }
            } else {
                let repository = await JarvisAppCache.repository(.factory, scope: projectID) {
                    try await client.fetchBoard(projectId: projectID, validator: $0)
                }
                for await update in repository.updates(force: force || refreshVersion > 0) {
                    guard !Task.isCancelled, contentRequest == request, contentContext == context else { return }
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
        } catch {
            guard !Task.isCancelled, contentRequest == request, contentContext == context else { return }
            contentErrors.insert(context)
            if JarvisFactoryConnectionPolicy.isNetworkFailure(error) { connection = .offline }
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

    private func watchBoardUpdates() async {
        guard liveUpdatesEnabled, let client else { return }
        while !Task.isCancelled {
            do {
                try await client.listenForBoardUpdates(onConnected: {
                    await MainActor.run {
                        guard !Task.isCancelled else { return }
                        boardEventFailures = 0
                        boardRetrySeconds = 1
                        connection = .connected
                    }
                }) { update in
                    guard update.projectId == selectedProjectID else { return }
                    await MainActor.run {
                        guard !Task.isCancelled, update.projectId == selectedProjectID else { return }
                        refreshVersion += 1
                    }
                }
            } catch {
                guard !Task.isCancelled else { return }
                boardEventFailures += 1
                let failedOffline = JarvisFactoryConnectionPolicy.isNetworkFailure(error)
                    && boardEventFailures >= JarvisFactoryConnectionPolicy.offlineAfterFailures
                connection = failedOffline ? .offline : .reconnecting
            }
            do {
                try await Task.sleep(for: .seconds(boardRetrySeconds))
            } catch {
                return
            }
            boardRetrySeconds = min(boardRetrySeconds * 2, 15)
        }
    }
}

private enum FactoryConnectionState {
    case connected
    case reconnecting
    case offline
}

private struct FactoryStatusLine: View {
    let symbol: String
    let text: String

    var body: some View {
        Label(text, systemImage: symbol)
            .font(.subheadline)
            .foregroundStyle(JarvisTextTone.secondary.style)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, JarvisDesignTokens.factoryRowSpacing)
            .accessibilityElement(children: .combine)
    }
}

struct FactoryStateMessage: View {
    let title: String
    var actionTitle: String? = nil
    var action: (() -> Void)? = nil

    var body: some View {
        VStack(spacing: JarvisDesignTokens.factorySectionSpacing) {
            JarvisIcon(action == nil ? .tray : .exclamationmarkArrowCirclepath)
                .font(.system(size: JarvisFactoryViewMetrics.factoryStateIconSize))
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityHidden(true)
            Text(title)
                .font(.body)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .multilineTextAlignment(.center)
            if let actionTitle, let action {
                JarvisLabelledButton(title: actionTitle, identifier: "factory.retry", action: action)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(JarvisDesignTokens.factoryHorizontalInset)
        .accessibilityElement(children: .combine)
    }
}

struct FactoryLoadingView: View {
    let copy: JarvisFactoryCopy
    let releases: Bool
    var retry: (() -> Void)? = nil

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: JarvisDesignTokens.factorySectionSpacing) {
                if let retry {
                    FactoryStateMessage(
                        title: copy.text(.actionFailed),
                        actionTitle: copy.text(.retry),
                        action: retry
                    )
                }
                if retry == nil {
                    JarvisInsightsCard(title: releases ? copy.text(.releases) : jarvisInsightsText(.needsYou, copy.language)) {
                        JarvisLoadingView(title: copy.text(releases ? .loadingReleases : .loadingTasks), size: .inline)
                    }
                }
            }
            .padding(JarvisDesignTokens.factoryHorizontalInset)
            .accessibilityIdentifier("factory.loading")
        }
    }
}

private struct JarvisFactoryBoardRow: View {
    let card: FactoryBoardCard
    let copy: JarvisFactoryCopy
    let openTask: () -> Void
    @Environment(\.openURL) private var openURL

    private var task: FactoryBoardTask? { card.task }
    private var issueURL: URL? {
        guard let url = URL(string: card.issue.url),
              url.scheme == "https",
              url.host == "github.com" else { return nil }
        return url
    }
    var body: some View {
        HStack(alignment: .top, spacing: JarvisDesignTokens.factoryRowSpacing) {
            rowButton
            if let issueURL {
                Link(destination: issueURL) {
                    Image("GitHubMark")
                        .resizable()
                        .scaledToFit()
                        .frame(width: JarvisFactoryViewMetrics.factoryIconSize, height: JarvisFactoryViewMetrics.factoryIconSize)
                        .frame(width: JarvisDesignTokens.factoryControlHeight, height: JarvisDesignTokens.factoryControlHeight)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .accessibilityLabel("\(copy.text(.openInGitHub)) #\(card.issue.number)")
                .accessibilityIdentifier("factory.row.github.\(card.issue.number)")
            }
        }
    }

    @ViewBuilder
    private var rowButton: some View {
        if task != nil || issueURL != nil {
            JarvisRowButton(identifier: "factory.row.open.\(card.issue.number)") {
                if task != nil { openTask() }
                else if let issueURL { openURL(issueURL) }
            } content: {
                rowContent
            }
            .accessibilityHint(task == nil ? copy.text(.openInGitHub) : "")
        } else {
            rowContent
        }
    }

    private var rowContent: some View {
        HStack(alignment: .top, spacing: JarvisDesignTokens.factoryRowSpacing) {
            VStack(alignment: .leading, spacing: JarvisDesignTokens.factoryRowSpacing) {
                Text(card.issue.title)
                    .font(.callout.weight(.medium))
                    .foregroundStyle(JarvisTextTone.primary.style)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: JarvisDesignTokens.factoryRowSpacing) {
                    Text("#\(card.issue.number)")
                        .foregroundStyle(JarvisTextTone.secondary.style)
                    if let task {
                        Label(copy.agent(task.agent), systemImage: task.agent == .codex ? "terminal" : "sparkles")
                        Label(copy.state(task.state), systemImage: symbol(for: task.state))
                    } else if let worker = card.issue.worker,
                              let agent = FactoryAgent(rawValue: worker.lowercased()) {
                        Label(copy.agent(agent), systemImage: agent == .codex ? "terminal" : "sparkles")
                        Label(issueState, systemImage: issueStateSymbol)
                    } else {
                        Label(issueState, systemImage: issueStateSymbol)
                    }
                }
                .font(.caption2)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .lineLimit(1)
                HStack(spacing: JarvisDesignTokens.factorySectionSpacing) {
                    if let cardPR = card.pr {
                        Label(
                            "#\(cardPR.number)",
                            systemImage: cardPR.draft ? "arrow.up.right.square" : "arrow.up.right"
                        )
                        FactoryChecksStatus(value: cardPR.checks, copy: copy)
                    }
                    ForEach(card.issue.blockedBy, id: \.self) { blocker in
                        Text(String(format: copy.text(.blockedBy), blocker))
                    }
                }
                .font(.caption2)
                .foregroundStyle(JarvisTextTone.secondary.style)
            }
            Spacer(minLength: 0)
            if task != nil || issueURL != nil {
                JarvisIcon(task == nil ? .arrowUpRight : .chevronRight)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(JarvisTextTone.tertiary.style)
                    .jarvisPadding(.top, .xSmall)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func symbol(for state: FactoryTaskState) -> String {
        switch state {
        case .ready: "circle"
        case .running: "play.circle"
        case .pauseRequested: "pause.circle"
        case .paused: "pause.circle.fill"
        case .needsAttention: "exclamationmark.circle"
        case .done: "checkmark.circle"
        case .cancelled: "xmark.circle"
        }
    }

    private var issueState: String {
        card.issue.state.lowercased() == "closed" ? copy.text(.closed) : copy.text(.open)
    }

    private var issueStateSymbol: String {
        card.issue.state.lowercased() == "closed" ? "checkmark.circle" : "circle"
    }
}

private struct FactoryChecksStatus: View {
    let value: String
    let copy: JarvisFactoryCopy

    private var key: JarvisFactoryLocalizationKey {
        switch value.lowercased() {
        case "success", "successful", "passed", "passing", "completed": .checksPassed
        case "failure", "failed", "failing", "error": .checksFailed
        case "none": .checksNone
        default: .checksPending
        }
    }

    private var symbol: String {
        switch key {
        case .checksPassed: "checkmark.circle"
        case .checksFailed: "xmark.circle"
        case .checksNone: "minus.circle"
        default: "clock"
        }
    }

    var body: some View {
        Label(copy.text(key), systemImage: symbol)
            .foregroundStyle(key == .checksPassed ? JarvisStatusRole.success.color : key == .checksFailed ? JarvisStatusRole.failure.color : .secondary)
            .accessibilityLabel(copy.text(.checks) + ": " + copy.text(key))
    }
}

#Preview("Software Factory") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .board),
        language: .default,
        onRetryConfiguration: {},
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Software Factory · Needs Dan") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .needs),
        language: .en,
        onRetryConfiguration: {},
        previewState: .needs,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Software Factory · Task detail") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .detail),
        language: .en,
        onRetryConfiguration: {},
        previewState: .detail,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Software Factory · New task") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .newtask),
        language: .en,
        onRetryConfiguration: {},
        previewState: .newtask,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}

#Preview("Software Factory · Release detail") {
    JarvisFactoryArea(
        client: try? JarvisFactoryFixtureScenario.makeClient(state: .release),
        language: .en,
        onRetryConfiguration: {},
        previewState: .release,
        liveUpdatesEnabled: false
    )
    .environmentObject(JarvisNavigationModel())
}
