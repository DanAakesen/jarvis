import JarvisCore
import SwiftUI

enum JarvisProactiveTab: String, CaseIterable, Identifiable {
    case log
    case checks
    case settings

    var id: String { rawValue }
}

/// Proactive page in the approved iPhone design: Log, Checks and Settings tabs in the bottom floating bar
/// alongside Search, Filter and Refresh in the top-right header, day-grouped findings with in-place open
/// cards and thumbs feedback, a Checks tab with Latest, Checks and Sources, and a Settings tab that is the
/// single home on iPhone for all proactive options including People and topics on X.
struct JarvisProactiveArea: View {
    let client: JarvisProactiveClient?
    let notesClient: JarvisNotesClient?
    let settingsClient: JarvisSettingsClient?
    let settingsModel: JarvisProactiveSettingsModel
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    /// Turns a finding into a task through the Notes client; the backend has no proactive route for it.
    let addTask: (JarvisProactiveItem) async throws -> Void
    /// Called as Talk in chat starts; the closure it returns opens Chat once the selection succeeded.
    var beginTalkInChat: () -> () -> Void = { {} }
    var onDiscussOutreach: (JarvisOutreachRecord) -> Void = { _ in }
    /// Opens a vault note in Notes by its path.
    var onOpenNote: (String) -> Void = { _ in }
    @Binding var selectedTab: JarvisProactiveTab
    var liveUpdates = true
    /// A fixed clock for fixtures; `nil` follows the real time.
    var fixedNow: Date?

    private struct PollKey: Hashable {
        let active: Bool
        let showsLog: Bool
        let token: Int
    }

    private enum CheckFeedback {
        case started
        case failed
        case limited
    }

    /// The Log tab holds three lists; one at a time keeps Outreach one tap away instead of under every finding.
    fileprivate enum LogSection: String, Hashable {
        case findings
        case outreach
        case inbox
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.jarvisOwnerControls) private var owner

    @MainActor @Observable
    final class Memory {
        var filter = JarvisProactiveFilter.all
        fileprivate var section = LogSection.findings
        var showAllRuns = false
        var expandedID: String?
        let scroll = JarvisPageScroll()
    }
    @Bindable var memory: Memory = Memory()
    private var filter: JarvisProactiveFilter {
        get { memory.filter }
        nonmutating set { memory.filter = newValue }
    }
    @State private var status: JarvisInsightsLoad<JarvisProactiveStatus> = .loading
    @State private var statusRefreshFailure: JarvisInsightsFailure?
    @State private var openItems: [JarvisProactiveItem] = []
    @State private var openItemsLoaded = false
    @State private var allItems: [JarvisProactiveItem] = []
    @State private var allItemsLoaded = false
    @State private var itemsFailure: JarvisInsightsFailure?
    @State private var runs: [JarvisProactiveRun] = []
    @State private var runsLoaded = false
    @State private var handledRetry = 0
    @State private var runsFailure: JarvisInsightsFailure?
    private var showAllRuns: Bool {
        get { memory.showAllRuns }
        nonmutating set { memory.showAllRuns = newValue }
    }

    private var expandedID: String? {
        get { memory.expandedID }
        nonmutating set { memory.expandedID = newValue }
    }
    @State private var busyIDs: Set<String> = []
    /// Findings whose last thumb save failed without an answer: id to "useful". The same tap sends again even when the
    /// finding already shows that thumb, so a missing mirror onto its message is repaired.
    @State private var failedThumbs: [String: Bool] = [:]
    @State private var addedTaskIDs: Set<String> = []
    @State private var openingChatID: String?
    @State private var actionFailure: String?
    @State private var checkingNow = false
    @State private var checkFeedback: CheckFeedback?
    /// Only a wait the server named with its 429; without one nothing is held.
    @State private var checkHeldUntil: Date?
    @State private var togglingPause = false
    @State private var isRefreshing = false
    @State private var reloadToken = 0
    @State private var wakesToken = 0
    @State private var inboxRefreshToken = 0
    @State private var showsXWatches = false
    private var logSection: LogSection { memory.section }
    @State private var inboxSearch = ""
    @State private var isInboxSearchOpen = false

    private var now: Date { fixedNow ?? Date() }

    private var itemsLoaded: Bool {
        openItemsLoaded || allItemsLoaded
    }

    private var loadedStatus: JarvisProactiveStatus? {
        if case .loaded(let value) = status { return value }
        return nil
    }

    private var isInitialLoading: Bool {
        if case .loading = status, !itemsLoaded { return true }
        return false
    }

    private var isStale: Bool {
        statusRefreshFailure != nil || (itemsFailure != nil && itemsLoaded)
    }

    private var canCheckNow: Bool {
        guard let loadedStatus else { return false }
        return JarvisProactiveLogic.canCheckNow(loadedStatus)
    }

    private var mergedItems: [JarvisProactiveItem] {
        JarvisProactiveLogic.merge(open: openItems, all: allItems)
    }

    private var filteredItems: [JarvisProactiveItem] {
        JarvisProactiveLogic.filter(mergedItems, by: filter, now: now)
    }

    private var dayGroups: [JarvisProactiveDayGroup] {
        JarvisProactiveLogic.dayGroups(filteredItems, now: now, language: language)
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                JarvisPageHeader(
                    title: JarvisDestination.proactive.localizedTitle(language: language),
                    language: language,
                    info: { headerControls }
                )
            },
            content: {
                ScrollView {
                    JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                        if selectedTab == .settings {
                            // Settings stays accessible even when Log/Checks are loading, empty, failed or off.
                            JarvisProactiveSettingsTabView(
                                model: settingsModel,
                                language: language,
                                onOpenXWatches: { showsXWatches = true }
                            )
                            .accessibilityElement(children: .contain)
                            .accessibilityIdentifier("proactive.settings.tab")
                            .jarvisTypeBoundary()
                        } else if client == nil {
                            JarvisPanel {
                                JarvisFailureNotice(
                                    title: text(.notConfigured),
                                    message: text(.proactiveSignInConnect),
                                    actionTitle: text(.retry),
                                    action: onRetryConfiguration
                                )
                            }
                            .accessibilityIdentifier("proactive.unconfigured")
                        } else if isInitialLoading {
                            loadingSkeleton.jarvisTypeBoundary()
                        } else if case .failed(let failure) = status, !itemsLoaded {
                            JarvisPanel {
                                JarvisFailureNotice(
                                    title: failureTitle(failure),
                                    message: failureMessage(failure),
                                    actionTitle: canRetry(failure) ? text(.retry) : nil,
                                    action: canRetry(failure) ? { reloadToken += 1 } : nil
                                )
                            }
                            .accessibilityIdentifier("proactive.error")
                        } else {
                            // Each section is its own type (#2454): as one type this page overflowed the phone's stack.
                            topBanners.jarvisTypeBoundary()
                            if selectedTab == .log {
                                logBody.jarvisTypeBoundary()
                            } else {
                                checksBody.jarvisTypeBoundary()
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.top, .xSmall)
                    .jarvisPadding(.bottom, .large)
                }
                .accessibilityIdentifier("proactive.scroll")
                .jarvisRememberScroll(memory.scroll, key: "\(selectedTab.rawValue):\(logSection.rawValue)",
                                      ready: loadedStatus != nil || itemsLoaded)
                .refreshable {
                    await handleRefreshTap()
                }
            },
            footer: {
                floatingBar
            }
        )
        .navigationDestination(isPresented: $showsXWatches) {
            JarvisXWatchView(client: settingsClient, language: language)
                .jarvisDockClearance()
        }
        .onAppear {
            bindSettingsModelCallbacks()
            #if DEBUG && targetEnvironment(simulator)
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--ui-test-navigation"), arguments.contains("--screenshot-x-watches") {
                showsXWatches = true
            }
            #endif
        }
        .onDisappear {
            settingsModel.setCallbacks(
                onSettingsApplied: { settings in
                    JarvisDeviceLocation.shared.setLocationSourceEnabled(
                        settings.sources.first { $0.id == .location }?.enabled ?? false
                    )
                },
                onSettingsChanged: {
                    await JarvisAppCache.invalidate(.proactive, scope: "status")
                },
                onFailure: { error in
                    if JarvisProactiveSettingsModel.accessFailure(for: error) == .signInRequired {
                        NotificationCenter.default.post(name: .jarvisSignInRequired, object: nil)
                    }
                }
            )
            settingsModel.flush()
        }
        .task(id: PollKey(active: scenePhase == .active, showsLog: selectedTab == .log, token: reloadToken)) {
            await poll()
        }
        .task(id: scenePhase == .active && selectedTab == .checks) {
            if scenePhase == .active, selectedTab == .checks, let client, !runsLoaded {
                await loadRuns(client, force: false)
            }
        }
        .onChange(of: owner?.linkedItemRatingVersion) {
            // A message rated here also moved its finding's rating on the server; read the findings again.
            guard let client else { return }
            Task {
                await JarvisAppCache.invalidate(.proactive, scope: "all-items")
                await JarvisAppCache.invalidate(.proactive, scope: "items")
                await loadAll(client, force: true)
            }
        }
    }

    // MARK: Header & floating bar

    private var headerControls: some View {
        HStack(spacing: theme.spacing.small) {
            if selectedTab == .log, logSection == .findings, client != nil {
                JarvisMenuButton(
                    title: text(.statusFilterLabel),
                    systemImage: "line.3.horizontal.decrease",
                    identifier: "proactive.filter",
                    tint: filter != .all ? design.palette.accentInk : nil,
                    value: filter.title(language: language)
                ) {
                    Picker(text(.statusFilterLabel), selection: $memory.filter) {
                        ForEach(JarvisProactiveFilter.allCases) { option in
                            Text(option.title(language: language)).tag(option)
                        }
                    }
                }
            }
            JarvisIconButton(
                title: text(.refresh),
                systemImage: "arrow.clockwise",
                identifier: "proactive.refresh",
                isBusy: isRefreshing,
                isDisabled: isRefreshing || (client == nil && settingsClient == nil)
            ) {
                Task { await handleRefreshTap() }
            }
        }
    }

    /// Search in the bar belongs to the Inbox list; every other view keeps the bar's page-wide search.
    private var inboxSearchAvailable: Bool {
        selectedTab == .log && logSection == .inbox && client != nil && notesClient != nil
    }

    @ViewBuilder
    private var floatingBar: some View {
        if isInboxSearchOpen && inboxSearchAvailable {
            JarvisSearchBar(text: $inboxSearch, placeholder: "Search Inbox") {
                inboxSearch = ""
                isInboxSearchOpen = false
            }
            .jarvisPadding(.horizontal, .medium)
            .jarvisPadding(.bottom, .small)
            .environment(\.jarvisFloatingBarOpaque, true)
        } else {
            JarvisFloatingBar(isHug: true, showsSearch: !inboxSearchAvailable) {
                JarvisFloatingBarTabs(
                    title: JarvisDestination.proactive.localizedTitle(language: language),
                    items: [
                        JarvisTabItem(tag: JarvisProactiveTab.log, title: text(.proactiveTabLog), identifier: "proactive.tab.log"),
                        JarvisTabItem(tag: JarvisProactiveTab.checks, title: text(.proactiveTabChecks), identifier: "proactive.tab.checks"),
                        JarvisTabItem(tag: JarvisProactiveTab.settings, title: text(.proactiveSettings), identifier: "proactive.tab.settings"),
                    ],
                    selection: $selectedTab,
                    isHug: true
                )
                if inboxSearchAvailable {
                    JarvisFloatingBarSeparator()
                    JarvisFloatingBarButton(
                        title: "Search Inbox",
                        systemImage: "magnifyingglass",
                        isExpanded: !inboxSearch.isEmpty,
                        identifier: "proactive.inbox.searchOpen"
                    ) {
                        isInboxSearchOpen = true
                    }
                }
            }
            .jarvisPadding(.bottom, .small)
        }
    }

    // MARK: Banners & loading

    @ViewBuilder
    private var topBanners: some View {
        if let failure = statusRefreshFailure ?? itemsFailure {
            JarvisStatusBanner(
                systemImage: failure == .offline || failure == .timedOut ? "wifi.slash" : "exclamationmark.triangle",
                title: failureTitle(failure),
                message: failureMessage(failure),
                isBad: failure != .offline && failure != .timedOut,
                actionTitle: canRetry(failure) ? text(.retry) : nil,
                action: canRetry(failure) ? { reloadToken += 1 } : nil
            )
            .accessibilityIdentifier("proactive.refreshFailed")
        }
        if let actionFailure {
            JarvisStatusBanner(
                systemImage: "exclamationmark.circle",
                title: actionFailure,
                isBad: true
            )
        }
        if let checkFeedback {
            switch checkFeedback {
            case .started:
                JarvisStatusBanner(
                    systemImage: "checkmark.circle",
                    title: text(.proactiveCheckStarted)
                )
            case .failed:
                JarvisStatusBanner(
                    systemImage: "exclamationmark.triangle",
                    title: text(.proactiveCheckFailed),
                    isBad: true,
                    actionTitle: text(.retry),
                    action: { Task { await checkNow() } }
                )
            case .limited:
                JarvisStatusBanner(
                    systemImage: "hourglass",
                    title: text(.proactiveCheckLimited),
                    isBad: true
                )
            }
        }
    }

    private var loadingSkeleton: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 9)
                    JarvisSkeletonLine(width: theme.spacing.large * 12)
                    JarvisSkeletonLine()
                }
            }
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                    JarvisSkeletonLine()
                    JarvisSkeletonLine(width: theme.spacing.large * 7)
                }
            }
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 8)
                    JarvisSkeletonLine()
                }
            }
        }
        .accessibilityIdentifier("proactive.loading")
    }

    // MARK: Log tab

    private var logBody: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let loadedStatus {
                summaryPanel(loadedStatus)
                    .jarvisTypeBoundary()
                    .jarvisStale(isStale)
            }
            JarvisSegmentedBar(
                title: "Log section",
                identifierPrefix: "proactive.log.section",
                items: [
                    JarvisTabItem(tag: LogSection.findings, title: "Findings"),
                    JarvisTabItem(tag: LogSection.outreach, title: "Outreach"),
                    JarvisTabItem(tag: LogSection.inbox, title: "Inbox"),
                ],
                    selection: $memory.section
            )
            switch logSection {
            case .findings:
                findingsSection
                    .jarvisTypeBoundary()
                    .jarvisStale(isStale)
            case .outreach:
                JarvisProactiveOutreachSection(reloadToken: wakesToken, language: language, discuss: onDiscussOutreach)
                    .jarvisTypeBoundary()
            case .inbox:
                JarvisProactiveInboxFollowupsSection(reloadToken: inboxRefreshToken, language: language)
                    .jarvisTypeBoundary()
                if let notesClient {
                    JarvisProactiveInboxSection(
                        notesClient: notesClient,
                        language: language,
                        refreshToken: inboxRefreshToken,
                        searchText: inboxSearch,
                        onOpenNote: onOpenNote
                    )
                    .jarvisTypeBoundary()
                }
            }
        }
        .onChange(of: logSection) { _, section in
            if section != .inbox {
                inboxSearch = ""
                isInboxSearchOpen = false
            }
        }
    }

    private func summaryPanel(_ status: JarvisProactiveStatus) -> some View {
        let palette = design.palette
        let todayCount = JarvisProactiveLogic.todayCount(mergedItems, now: now)
        let summaryState = summaryInfo(status)
        let spent = status.background?.budget.spentDkk ?? status.budget.estimatedSpendDkk
        let limit = status.background?.budget.limitDkk ?? status.budget.monthlyLimitDkk
        let turns = status.background?.today

        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                HStack(alignment: .top, spacing: theme.spacing.medium) {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        HStack(spacing: theme.spacing.xSmall) {
                            JarvisStatusDot(tone: summaryState.tone)
                            Text(summaryState.label)
                                .jarvisType(.subheading)
                                .foregroundStyle(palette.ink)
                            if let lastCheck = lastCheckText(status) {
                                Text("·")
                                    .jarvisType(.caption)
                                    .foregroundStyle(palette.inkFaint)
                                Text(lastCheck)
                                    .jarvisType(.caption)
                                    .foregroundStyle(palette.inkMuted)
                            }
                        }
                        Text(summarySubtitle(todayCount: todayCount, detail: summaryState.detail))
                            .jarvisType(.bodySmall)
                            .foregroundStyle(palette.inkMuted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: theme.spacing.small)
                    if status.background?.available == true {
                        let isActive = status.background?.allowsProactiveWakes == true
                        JarvisLabelledButton(
                            title: isActive ? text(.proactivePause) : text(.proactiveResume),
                            systemImage: isActive ? "pause" : "play",
                            identifier: "proactive.pauseResume",
                            isBusy: togglingPause,
                            isDisabled: togglingPause || settingsModel.readOnly
                        ) {
                            Task { await togglePause(currentlyActive: isActive, status: status) }
                        }
                    }
                }

                HStack(spacing: theme.spacing.large) {
                    let budgetValue = limit > 0
                        ? formatted(
                            .proactiveBudgetSpend,
                            formatNumber(spent),
                            "\(formatNumber(limit)) \(text(.currencyUnit))"
                        )
                        : "\(formatNumber(spent)) \(text(.currencyUnit))"
                    metricPair(
                        label: text(.usagePeriodThisMonth),
                        value: budgetValue,
                        isWarn: status.budget.state != .ok
                    )
                    if let turns {
                        let turnsValue = turns.allowedTurns > 0
                            ? formatted(.usageProactiveTurnsCount, turns.usedTurns, turns.allowedTurns)
                            : "\(turns.usedTurns)"
                        metricPair(
                            label: text(.usageProactiveDailyTurns),
                            value: turnsValue,
                            isWarn: turns.allowedTurns > 0 && turns.usedTurns >= turns.allowedTurns
                        )
                    }
                    Spacer(minLength: 0)
                }
            }
        }
        .accessibilityIdentifier("proactive.status")
    }

    private func metricPair(label: String, value: String, isWarn: Bool) -> some View {
        let palette = design.palette
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(label)
                .jarvisType(.caption)
                .foregroundStyle(palette.inkMuted)
            Text(value)
                .jarvisType(.numSM)
                .foregroundStyle(isWarn ? palette.caution : palette.ink)
        }
    }

    @ViewBuilder
    private var findingsSection: some View {
        if !itemsLoaded && itemsFailure == nil {
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                    JarvisSkeletonLine()
                }
            }
        } else if dayGroups.isEmpty {
            JarvisPanel {
                JarvisEmptyState(
                    title: emptyTitle,
                    message: emptyMessage,
                    actionTitle: filter != .all ? text(.showAll) : (canCheckNow ? text(.proactiveCheckNow) : nil),
                    action: emptyAction
                )
            }
            .accessibilityIdentifier("proactive.empty")
        } else {
            ForEach(dayGroups) { group in
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisGroupHeading(title: group.title, count: group.items.count)
                    ForEach(group.items) { item in
                        if expandedID == item.id {
                            openFindingCard(item)
                        } else {
                            compactFindingCard(item)
                        }
                    }
                }
            }
            .accessibilityIdentifier("proactive.log")
        }
    }

    private func compactFindingCard(_ item: JarvisProactiveItem) -> some View {
        let palette = design.palette
        let tags = sourceTags(for: item)
        let added = item.todoAdded || addedTaskIDs.contains(item.id)
        let busy = busyIDs.contains(item.id)

        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                Button {
                    openItem(item)
                } label: {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                            if let time = itemTimeText(item) {
                                Text(time)
                                    .jarvisType(.code)
                                    .foregroundStyle(palette.inkFaint)
                            }
                            Text(item.title)
                                .jarvisType(.subheading)
                                .foregroundStyle(palette.ink)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: 0)
                            if let dot = itemDot(item) {
                                JarvisStatusDot(tone: dot)
                            }
                        }
                        if !item.body.isEmpty {
                            Text(item.body)
                                .jarvisType(.bodySmall)
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(3)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("proactive.item.\(item.id)")

                HStack(alignment: .center, spacing: theme.spacing.xSmall) {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: theme.spacing.xSmall) {
                            ForEach(tags, id: \.self) { tag in
                                JarvisInlineTag(title: tag)
                            }
                            if added {
                                JarvisInlineTag(title: text(.proactiveInTasks), isAccent: true)
                            }
                            if let stateTag = stateTagText(item) {
                                JarvisInlineTag(title: stateTag)
                            }
                        }
                    }
                    Spacer(minLength: theme.spacing.xSmall)
                    JarvisFeedbackPair(
                        selection: feedbackSelection(for: item),
                        isDisabled: busy,
                        usefulLabel: text(.proactiveUsefulShort),
                        wrongLabel: text(.proactiveNotUsefulShort),
                        identifierPrefix: "proactive.feedback.\(item.id)",
                        onUseful: { Task { await sendFeedback(.useful, on: item) } },
                        onWrong: { Task { await sendFeedback(.wrong, on: item) } }
                    )
                }

                if item.feedback == "wrong" || item.fewerLikeThis == true {
                    HStack(spacing: theme.spacing.small) {
                        Text(item.fewerLikeThis == true ? text(.proactiveFewerNoted) : text(.proactiveMissNoted))
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkMuted)
                        Spacer(minLength: 0)
                        Button {
                            let next = !(item.fewerLikeThis == true)
                            Task { await perform(.fewer(next), on: item) }
                        } label: {
                            Text(item.fewerLikeThis == true ? text(.undo) : text(.proactiveFewerShort))
                                .jarvisType(.caption)
                                .foregroundStyle(palette.accentInk)
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .accessibilityIdentifier("proactive.fewer.\(item.id)")
                    }
                }
            }
        }
    }

    private func openFindingCard(_ item: JarvisProactiveItem) -> some View {
        let palette = design.palette
        let added = item.todoAdded || addedTaskIDs.contains(item.id)
        let busy = busyIDs.contains(item.id)
        let actionable = JarvisProactiveLogic.isEffectivelyOpen(item, now: now)
        let selection = feedbackSelection(for: item)

        return JarvisOpsOpenCard(
            title: item.title,
            subtitle: openSubtitle(item),
            leadingDot: itemDot(item),
            closeTitle: text(.closeSheet),
            closeIdentifier: "proactive.item.\(item.id).close",
            onClose: { expandedID = nil }
        ) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if !item.body.isEmpty {
                    Text(item.body)
                        .jarvisType(.bodySmall)
                        .foregroundStyle(palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("proactive.body.\(item.id)")
                }

                if !item.evidence.isEmpty {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(text(.proactiveWhy))
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkMuted)
                        ForEach(Array(item.evidence.prefix(5).enumerated()), id: \.offset) { _, evidence in
                            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                                JarvisInlineTag(title: sourceDisplayName(evidence.source))
                                Text(evidence.label)
                                    .jarvisType(.caption)
                                    .foregroundStyle(palette.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                Spacer(minLength: theme.spacing.xSmall)
                                if let observed = JarvisInsightsDates.parse(evidence.observedAt) {
                                    Text(shortTime(observed))
                                        .jarvisType(.code)
                                        .foregroundStyle(palette.inkFaint)
                                }
                            }
                        }
                    }
                }

                if added || stateTagText(item) != nil {
                    HStack(spacing: theme.spacing.xSmall) {
                        if added { JarvisInlineTag(title: text(.proactiveInTasks), isAccent: true) }
                        if let stateTag = stateTagText(item) { JarvisInlineTag(title: stateTag) }
                    }
                }

                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text(text(.proactiveWasThisRight))
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                    HStack(spacing: theme.spacing.small) {
                        JarvisChip(
                            title: text(.proactiveUsefulShort),
                            systemImage: selection == .useful ? "hand.thumbsup.fill" : "hand.thumbsup",
                            isOn: selection == .useful,
                            isLarge: false,
                            identifier: "proactive.open.useful.\(item.id)"
                        ) {
                            Task { await sendFeedback(.useful, on: item) }
                        }
                        JarvisChip(
                            title: text(.proactiveNotUsefulShort),
                            systemImage: selection == .wrong ? "hand.thumbsdown.fill" : "hand.thumbsdown",
                            isOn: selection == .wrong,
                            isLarge: false,
                            identifier: "proactive.open.wrong.\(item.id)"
                        ) {
                            Task { await sendFeedback(.wrong, on: item) }
                        }
                        if selection == .wrong || item.fewerLikeThis == true {
                            JarvisChip(
                                title: item.fewerLikeThis == true
                                    ? text(.proactiveFewerChipNoted)
                                    : text(.proactiveFewerShort),
                                isOn: item.fewerLikeThis == true,
                                isLarge: false,
                                identifier: "proactive.open.fewer.\(item.id)"
                            ) {
                                let next = !(item.fewerLikeThis == true)
                                Task { await perform(.fewer(next), on: item) }
                            }
                        }
                    }
                    .disabled(busy)
                }

                if actionable {
                    HStack(spacing: theme.spacing.small) {
                        JarvisLabelledButton(
                            title: added ? text(.proactiveInTasks) : text(.proactiveAddToTasks),
                            systemImage: added ? "checkmark" : "checklist",
                            identifier: "proactive.addTask.\(item.id)",
                            isDisabled: added || busy
                        ) {
                            Task { await addToTasks(item) }
                        }
                        JarvisLabelledMenu(
                            title: text(.proactiveSnoozeMenu),
                            identifier: "proactive.snooze.\(item.id)",
                            isDisabled: busy
                        ) {
                            ForEach(JarvisProactiveSnoozeOption.allCases) { option in
                                Button(option.title(language: language)) {
                                    Task { await perform(.snooze(until: option.timestamp(after: now)), on: item) }
                                }
                            }
                        }
                        JarvisLabelledButton(
                            title: text(.proactiveDismiss),
                            systemImage: "xmark",
                            identifier: "proactive.dismiss.\(item.id)",
                            isDisabled: busy
                        ) {
                            Task { await perform(.dismiss, on: item) }
                        }
                    }
                }

                JarvisLabelledButton(
                    title: text(.proactiveTalkInChat),
                    systemImage: "bubble.left",
                    identifier: "proactive.chat.\(item.id)",
                    isBusy: openingChatID == item.id,
                    isDisabled: openingChatID != nil,
                    isFullWidth: true,
                    isEmphasised: true
                ) {
                    Task { await talkInChat(item) }
                }
            }
        }
    }

    // MARK: Checks tab

    private var checksBody: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let loadedStatus {
                latestPanel(loadedStatus)
                    .jarvisTypeBoundary()
                    .jarvisStale(isStale)
            }
            checksSection
                .jarvisTypeBoundary()
                .jarvisStale(isStale)
            JarvisProactiveWatchesSection(reloadToken: wakesToken, language: language)
                .jarvisTypeBoundary()
            JarvisProactiveHomeBriefingSection(reloadToken: wakesToken, language: language)
                .jarvisTypeBoundary()
            JarvisProactiveRemindersSection(reloadToken: wakesToken, language: language)
                .jarvisTypeBoundary()
            if let client {
                JarvisProactiveWakesSection(client: client, reloadToken: wakesToken, language: language)
                    .jarvisTypeBoundary()
            }
            if let loadedStatus {
                sourcesSection(loadedStatus.sources)
                    .jarvisTypeBoundary()
                    .jarvisStale(isStale)
            }
        }
    }

    private func latestPanel(_ status: JarvisProactiveStatus) -> some View {
        let brain = status.background
        return JarvisPanel(title: text(.proactiveLatest)) {
            VStack(alignment: .leading, spacing: 0) {
                JarvisKeyValueRow(
                    label: text(.proactiveLastWake),
                    value: lastWakeValue(status),
                    isMono: true
                )
                JarvisKeyValueRow(
                    label: text(.proactiveLastOutcome),
                    value: lastOutcomeValue(status),
                    tone: lastOutcomeTone(status),
                    showsTopDivider: true
                )
                if let digest = brain?.lastDigest {
                    JarvisKeyValueRow(
                        label: text(.proactiveMorningDigest),
                        value: digestSummary(digest),
                        showsTopDivider: true
                    )
                }
                if let reflection = brain?.lastReflection {
                    JarvisKeyValueRow(
                        label: text(.proactiveLastReflectionLabel),
                        value: reflectionSummary(reflection),
                        showsTopDivider: true
                    )
                }
                if let queue = brain?.slots.queue {
                    let queued = queue.pending + queue.retrying
                    JarvisKeyValueRow(
                        label: text(.proactiveInTheQueue),
                        value: queued == 0 ? text(.empty) : formatted(.proactiveWaitingCount, queued),
                        isMono: queued > 0,
                        showsTopDivider: true
                    )
                }
                if let diagnostic = brain?.quietDiagnostic {
                    JarvisProactiveQuietDiagnosticRows(diagnostic: diagnostic, language: language)
                        .jarvisTypeBoundary()
                }
            }
        }
    }

    private var checksSection: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: text(.proactiveTabChecks), count: runsLoaded ? runs.count : nil)
            if let runsFailure, runs.isEmpty {
                JarvisPanel {
                    JarvisFailureNotice(
                        title: failureTitle(runsFailure),
                        message: failureMessage(runsFailure),
                        actionTitle: canRetry(runsFailure) ? text(.retry) : nil,
                        action: canRetry(runsFailure) ? {
                            Task { if let client { await loadRuns(client, force: true) } }
                        } : nil
                    )
                }
                .accessibilityIdentifier("proactive.runs.error")
            } else if !runsLoaded {
                JarvisPanel {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisSkeletonLine(width: theme.spacing.large * 9)
                        JarvisSkeletonLine()
                    }
                }
                .accessibilityIdentifier("proactive.runs.loading")
            } else if runs.isEmpty {
                JarvisPanel {
                    JarvisEmptyState(
                        title: text(.proactiveNoRuns),
                        message: text(.proactiveNoChecksDetail)
                    )
                }
                .accessibilityIdentifier("proactive.runs.empty")
            } else {
                let visibleRuns = showAllRuns ? runs : Array(runs.prefix(5))
                JarvisPanel(isFlush: true) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(visibleRuns.enumerated()), id: \.element.id) { index, run in
                            JarvisOpsRow(
                                title: runTriggerTitle(run),
                                note: runNote(run),
                                trailing: runTimeText(run),
                                isTrailingMono: true,
                                dot: runDot(run),
                                showsTopDivider: index > 0
                            )
                        }
                        if !showAllRuns, runs.count > 5 {
                            JarvisOpsRow(
                                title: formatted(.proactiveMoreChecks, runs.count - 5),
                                showsChevron: true,
                                showsTopDivider: true,
                                identifier: "proactive.runs.more"
                            ) {
                                showAllRuns = true
                            }
                        }
                    }
                }
                .accessibilityIdentifier("proactive.runs")
            }
        }
    }

    private func sourcesSection(_ sources: [JarvisProactiveSourceStatus]) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: text(.proactiveSources), count: sources.count)
            JarvisPanel(isFlush: true) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(sources.enumerated()), id: \.element.id) { index, source in
                        JarvisOpsRow(
                            title: text(source.id.localizationKey),
                            note: sourceNote(source),
                            trailing: sourceTrailing(source),
                            isTrailingMono: source.state != "disabled",
                            dot: sourceDot(source),
                            showsTopDivider: index > 0
                        )
                    }
                }
            }
            .accessibilityIdentifier("proactive.sources")
        }
    }

    // MARK: Data loading & actions

    private func poll() async {
        guard scenePhase == .active, !Task.isCancelled, let client else { return }
        let retry = reloadToken
        await loadAll(client, force: retry != handledRetry, includeItems: selectedTab == .log)
        guard !Task.isCancelled else { return }
        handledRetry = retry
        guard liveUpdates, scenePhase == .active else { return }
        while !Task.isCancelled {
            do { try await Task.sleep(for: JarvisProactiveLogic.refreshInterval) } catch { return }
            guard !Task.isCancelled, scenePhase == .active else { return }
            if !isRefreshing { await loadAll(client, force: false, includeItems: selectedTab == .log) }
        }
    }

    private func bindSettingsModelCallbacks() {
        settingsModel.setCallbacks(
            onSettingsApplied: { settings in
                JarvisDeviceLocation.shared.setLocationSourceEnabled(
                    settings.sources.first { $0.id == .location }?.enabled ?? false
                )
            },
            onSettingsChanged: {
                await refreshAfterSettingsChange()
            },
            onFailure: { error in
                handleSettingsFailure(error)
            }
        )
    }

    private func handleSettingsFailure(_ error: Error) {
        let failure = JarvisInsightsFailure(error)
        if let access = JarvisProactiveSettingsModel.accessFailure(for: error) {
            statusRefreshFailure = failure
            if access == .signInRequired {
                NotificationCenter.default.post(name: .jarvisSignInRequired, object: nil)
            }
        }
    }

    private func handleRefreshTap() async {
        guard !isRefreshing else { return }
        isRefreshing = true
        defer { isRefreshing = false }
        if selectedTab == .settings {
            async let limits: Void? = owner?.loadLimits()
            await settingsModel.load(force: true)
            await limits
        }
        await refreshAll()
    }

    private func refreshAfterSettingsChange() async {
        await JarvisAppCache.invalidate(.proactive, scope: "status")
        guard let client else { return }
        await loadAll(client, force: true, refreshRuns: selectedTab == .checks || runsLoaded)
        wakesToken += 1
    }

    private func refreshAll() async {
        inboxRefreshToken += 1
        guard let client else { return }
        await loadAll(client, force: true, refreshRuns: selectedTab == .checks || runsLoaded)
        wakesToken += 1
    }

    private func loadAll(_ client: JarvisProactiveClient, force: Bool, includeItems: Bool = true, refreshRuns: Bool = false) async {
        let statusRepository: JarvisRepository<JarvisProactiveStatus> = await JarvisAppCache.repository(
            .proactive, scope: "status"
        ) { try await client.fetchStatus(validator: $0) }
        async let statusDone: Void = consumeStatus(statusRepository, client: client, force: force, refreshRuns: refreshRuns)
        guard includeItems else { await statusDone; return }
        let openItemsRepository: JarvisRepository<[JarvisProactiveItem]> = await JarvisAppCache.repository(
            .proactive, scope: "items"
        ) { try await client.fetchItems(validator: $0) }
        let allItemsRepository: JarvisRepository<[JarvisProactiveItem]> = await JarvisAppCache.repository(
            .proactive, scope: "all-items"
        ) { try await client.fetchAllItems(validator: $0) }

        async let openDone: Void = consumeOpenItems(openItemsRepository, force: force)
        async let allDone: Void = consumeAllItems(allItemsRepository, force: force)
        _ = await (statusDone, openDone, allDone)
    }

    private func consumeStatus(
        _ repository: JarvisRepository<JarvisProactiveStatus>,
        client: JarvisProactiveClient,
        force: Bool,
        refreshRuns: Bool
    ) async {
        var last = loadedStatus
        var needsRuns = refreshRuns
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                let runChanged = last != nil && last?.lastRun != value.lastRun
                status = .loaded(value)
                statusRefreshFailure = nil
                if runChanged, runsLoaded || selectedTab == .checks {
                    needsRuns = true
                }
                // A finished check can change the wake log, Outreach, Inbox, watches and the Home briefing, so they
                // read again once it has settled, not only when Check now was tapped.
                let checkedAtChanged = last != nil
                    && last?.background?.quietDiagnostic?.lastSuccessfulCheckAt
                        != value.background?.quietDiagnostic?.lastSuccessfulCheckAt
                if (runChanged || checkedAtChanged), value.lastRun?.status != .running {
                    wakesToken += 1
                    inboxRefreshToken += 1
                }
                if checkFeedback == .started, value.lastRun?.status != .running {
                    checkFeedback = nil
                }
                last = value
            case .refreshing:
                break
            case .failed(let error, let cached):
                settingsModel.noteExternalAccessError(error)
                let failure = JarvisInsightsFailure(error)
                if JarvisReadFailure.withdrawsValue(error) {
                    status = .failed(failure)
                    statusRefreshFailure = nil
                } else if let cached {
                    status = .loaded(cached)
                    statusRefreshFailure = failure
                } else if last != nil {
                    statusRefreshFailure = failure
                } else {
                    status = .failed(failure)
                }
            }
        }
        if needsRuns, !Task.isCancelled { await loadRuns(client, force: true) }
    }

    private func consumeOpenItems(
        _ repository: JarvisRepository<[JarvisProactiveItem]>,
        force: Bool
    ) async {
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached where openItemsLoaded:
                continue
            case .cached(let value, _), .fresh(let value):
                openItems = value
                openItemsLoaded = true
                itemsFailure = nil
            case .refreshing:
                break
            case .failed(let error, let cached):
                if JarvisReadFailure.withdrawsValue(error) {
                    openItems = []
                    openItemsLoaded = false
                } else if let cached {
                    openItems = cached
                    openItemsLoaded = true
                }
                itemsFailure = JarvisInsightsFailure(error)
            }
        }
    }

    private func consumeAllItems(
        _ repository: JarvisRepository<[JarvisProactiveItem]>,
        force: Bool
    ) async {
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached where allItemsLoaded:
                continue
            case .cached(let value, _), .fresh(let value):
                allItems = value
                allItemsLoaded = true
                itemsFailure = nil
            case .refreshing:
                break
            case .failed(let error, let cached):
                if JarvisReadFailure.withdrawsValue(error) {
                    allItems = []
                    allItemsLoaded = false
                } else if let cached {
                    allItems = cached
                    allItemsLoaded = true
                }
                itemsFailure = JarvisInsightsFailure(error)
            }
        }
    }

    private func loadRuns(_ client: JarvisProactiveClient, force: Bool) async {
        let repository: JarvisRepository<[JarvisProactiveRun]> = await JarvisAppCache.repository(
            .proactive, scope: "runs"
        ) { try await client.fetchRuns(validator: $0) }
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                runs = value
                runsLoaded = true
                runsFailure = nil
            case .refreshing:
                break
            case .failed(let error, let cached):
                if JarvisReadFailure.withdrawsValue(error) {
                    runs = []
                    runsLoaded = false
                } else if let cached {
                    runs = cached
                    runsLoaded = true
                }
                runsFailure = JarvisInsightsFailure(error)
            }
        }
    }

    private func checkNow() async {
        guard let client, !checkingNow else { return }
        if let held = checkHeldUntil, Date() < held { return }
        checkHeldUntil = nil
        checkingNow = true
        checkFeedback = nil
        defer { checkingNow = false }
        do {
            try await client.checkNow()
            checkFeedback = .started
            await loadAll(client, force: true, refreshRuns: selectedTab == .checks || runsLoaded)
            wakesToken += 1
        } catch JarvisClientError.rateLimited(let wait) {
            checkFeedback = .limited
            if let wait, wait > .zero {
                checkHeldUntil = Date().addingTimeInterval(min(3600, Double(wait.components.seconds)))
            }
        } catch {
            checkFeedback = .failed
        }
    }

    private func togglePause(currentlyActive: Bool, status: JarvisProactiveStatus) async {
        guard let client, !togglingPause, !settingsModel.readOnly else { return }
        togglingPause = true
        actionFailure = nil
        defer { togglingPause = false }
        do {
            // For the sign-in Dan tapped in: after another one nothing more is sent, and neither answer is shown.
            let current: Void? = try await client.forCurrentSignIn {
                await settingsModel.settle()
                if currentlyActive {
                    let current = try await client.settings()
                    var patch = JarvisProactiveSettingsPatch(expectedRevision: current.revision)
                    patch.paused = true
                    _ = try await client.updateSettings(patch)
                } else if status.background?.enabled == false {
                    _ = try await client.setBackgroundEnabled(true)
                } else {
                    let current = try await client.settings()
                    var patch = JarvisProactiveSettingsPatch(expectedRevision: current.revision)
                    patch.paused = false
                    _ = try await client.updateSettings(patch)
                }
            }
            guard current != nil else { return }
            await JarvisAppCache.invalidate(.proactive, scope: "status")
            await loadAll(client, force: true)
            await settingsModel.load(force: true)
        } catch {
            settingsModel.noteExternalAccessError(error)
            handleSettingsFailure(error)
            actionFailure = currentlyActive ? text(.proactivePauseFailed) : text(.proactiveResumeFailed)
        }
    }

    private func openItem(_ item: JarvisProactiveItem) {
        expandedID = item.id
        if item.state == .new {
            Task { await perform(.seen, on: item) }
        }
    }

    private func sendFeedback(_ action: JarvisProactiveItemAction, on item: JarvisProactiveItem) async {
        switch action {
        case .useful where owner?.hasUnconfirmedFindingThumb(itemID: item.id, up: true) == true,
             .wrong where owner?.hasUnconfirmedFindingThumb(itemID: item.id, up: false) == true:
            await repeatUnconfirmedThumb(on: item)
        case .useful, .wrong:
            let failedSame = failedThumbs[item.id] == JarvisProactiveLogic.thumb(action)
            if JarvisProactiveLogic.isRedundantThumb(action, current: item.feedback, lastSaveFailed: failedSame) { return }
            await perform(action, on: item)
        default: await perform(action, on: item)
        }
    }

    /// The finding holds the thumb but the message it came from does not yet. The finding and its message are read
    /// again first and the same request is sent only if both are still as they were when the thumb was given, never
    /// over a newer vote, note or thumb from another device.
    private func repeatUnconfirmedThumb(on item: JarvisProactiveItem) async {
        guard let client, let owner, !busyIDs.contains(item.id) else { return }
        busyIDs.insert(item.id)
        actionFailure = nil
        failedThumbs[item.id] = nil
        defer { busyIDs.remove(item.id) }
        switch await owner.retryFindingThumb(itemID: item.id, using: client) {
        case .saved(let updated):
            await JarvisAppCache.invalidate(.proactive, scope: "all-items")
            await JarvisAppCache.invalidate(.proactive, scope: "items")
            adopt(updated)
        case .partiallySaved:
            actionFailure = text(.proactiveLinkedFeedbackPending)
            await refreshItems(client)
        case .alreadySynced:
            actionFailure = text(.proactiveLinkedFeedbackAlreadySynced)
            await refreshItems(client)
        case .superseded:
            actionFailure = text(.proactiveLinkedFeedbackSuperseded)
            await refreshItems(client)
        case .missing:
            actionFailure = text(.proactiveLinkedFeedbackMissing)
            await refreshItems(client)
        case .failed:
            actionFailure = text(.proactiveActionFailed)
        case .notPending:
            break
        }
    }

    private func refreshItems(_ client: JarvisProactiveClient) async {
        await JarvisAppCache.invalidate(.proactive, scope: "all-items")
        await JarvisAppCache.invalidate(.proactive, scope: "items")
        await loadAll(client, force: true)
        await owner?.loadOutreach()
    }

    private func adopt(_ updated: JarvisProactiveItem) {
        if let index = allItems.firstIndex(where: { $0.id == updated.id }) {
            allItems[index] = updated
        } else {
            allItems.insert(updated, at: 0)
        }
        if JarvisProactiveLogic.isEffectivelyOpen(updated, now: now) {
            if let index = openItems.firstIndex(where: { $0.id == updated.id }) {
                openItems[index] = updated
            }
        } else {
            openItems.removeAll { $0.id == updated.id }
        }
    }

    private func perform(_ action: JarvisProactiveItemAction, on item: JarvisProactiveItem) async {
        guard let client, !busyIDs.contains(item.id) else { return }
        busyIDs.insert(item.id)
        actionFailure = nil
        failedThumbs[item.id] = nil
        defer { busyIDs.remove(item.id) }
        // A thumb also writes the vote of the message the finding came from, so it is sent only once that vote is known
        // (a revision, or confirmed unlinked), never as an unconditional write after a failed read or a missing owner session.
        var linkedVote: JarvisLinkedVoteGuard = .unguarded
        if let up = JarvisProactiveLogic.thumb(action) {
            guard let owner else {
                actionFailure = text(.proactiveLinkedFeedbackUnverified)
                return
            }
            switch await owner.beginFindingThumb(itemID: item.id, up: up, using: client) {
            case .ready(let guarded):
                linkedVote = guarded
            case .changed:
                actionFailure = text(.proactiveLinkedFeedbackSuperseded)
                await refreshItems(client)
                return
            case .unverified:
                actionFailure = text(.proactiveLinkedFeedbackUnverified)
                return
            case .cancelled:
                return
            }
        }
        do {
            let updated = try await client.apply(action, to: item.id, linkedVote: linkedVote)
            await JarvisAppCache.invalidate(.proactive, scope: "all-items")
            await JarvisAppCache.invalidate(.proactive, scope: "items")
            adopt(updated)
            switch action {
            case .dismiss, .snooze:
                if expandedID == item.id { expandedID = nil }
            case .useful, .wrong:
                owner?.endFindingThumb(itemID: item.id)
                // The server also rates the message this finding was sent as; read the list so both devices agree.
                await owner?.loadOutreach()
            default:
                break
            }
        } catch JarvisInsightsError.linkedFeedbackUnavailable {
            // The finding's own thumb is saved; only the mirror onto its message is missing. Show what the server holds.
            owner?.holdUnconfirmedFindingThumb(itemID: item.id)
            actionFailure = text(.proactiveLinkedFeedbackPending)
            await refreshItems(client)
        } catch JarvisInsightsError.outreachRatingChanged {
            // Nothing was saved: the message was rated or noted on another device. Show what it holds now.
            await owner?.findingThumbRefused(itemID: item.id)
            actionFailure = text(.proactiveLinkedFeedbackSuperseded)
            await refreshItems(client)
        } catch {
            owner?.failFindingThumb(itemID: item.id)
            if let thumb = JarvisProactiveLogic.thumb(action) { failedThumbs[item.id] = thumb }
            actionFailure = text(.proactiveActionFailed)
        }
    }

    private func addToTasks(_ item: JarvisProactiveItem) async {
        guard !busyIDs.contains(item.id) else { return }
        busyIDs.insert(item.id)
        actionFailure = nil
        defer { busyIDs.remove(item.id) }
        do {
            try await addTask(item)
            addedTaskIDs.insert(item.id)
        } catch {
            actionFailure = text(.proactiveActionFailed)
        }
    }

    private func talkInChat(_ item: JarvisProactiveItem) async {
        guard let client, openingChatID == nil else { return }
        openingChatID = item.id
        actionFailure = nil
        defer { openingChatID = nil }
        let openChat = beginTalkInChat()
        do {
            try await client.openConversation(id: item.id)
            openChat()
        } catch {
            actionFailure = text(.proactiveChatFailed)
        }
    }

    // MARK: Formatting & copy helpers

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private func formatted(_ key: JarvisInsightsLocalizationKey, _ args: CVarArg...) -> String {
        String(format: text(key), locale: language.locale, arguments: args)
    }

    /// A time of day on the phone's own clock, so a card reads the same hour as on every other device.
    private func shortTime(_ date: Date) -> String {
        JarvisInsightsDates.format(date, language: language, dateStyle: .none, timeStyle: .short, in: .current)
    }

    private func itemTimeText(_ item: JarvisProactiveItem) -> String? {
        JarvisInsightsDates.parse(item.createdAt).map(shortTime)
    }

    private func summaryInfo(_ status: JarvisProactiveStatus) -> (label: String, detail: String?, tone: JarvisStatusDot.Tone) {
        switch JarvisProactiveLogic.statusLine(status) {
        case .checking:
            (text(.proactiveChecking), nil, .accent)
        case .off:
            (status.paused ? text(.proactiveStatePaused) : text(.proactiveStateOff), nil, .neutral)
        case .unavailable:
            (text(.unavailable), nil, .neutral)
        case .nextCheck(let next):
            (text(.proactiveStateActive), formatted(.proactiveNextCheckShort, JarvisProactiveLogic.nextCheckText(next, language: language)), .ok)
        case .none:
            (text(.proactiveStateActive), nil, .ok)
        }
    }

    private func summarySubtitle(todayCount: Int, detail: String?) -> String {
        let countLine = todaySummaryText(todayCount)
        guard let detail else { return countLine }
        return "\(countLine) · \(detail)"
    }

    private func lastCheckText(_ status: JarvisProactiveStatus) -> String? {
        let raw = status.background?.lastWake?.at ?? status.lastRun?.occurredAt
        guard let raw, let date = JarvisInsightsDates.parse(raw) else { return nil }
        return formatted(.proactiveLastCheck, shortTime(date))
    }

    private func todaySummaryText(_ count: Int) -> String {
        if count == 0 { return text(.proactiveNothingToday) }
        if count == 1 { return text(.proactiveFoundOneToday) }
        return formatted(.proactiveFoundManyToday, count)
    }

    private var emptyAction: (() -> Void)? {
        if filter != .all {
            return { filter = .all }
        }
        guard canCheckNow else { return nil }
        return {
            _ = Task { await checkNow() }
        }
    }

    private var emptyTitle: String {
        switch filter {
        case .all: text(.proactiveEmptyAllTitle)
        case .open: text(.proactiveEmpty)
        case .snoozed: text(.proactiveEmptySnoozedTitle)
        case .dismissed: text(.proactiveEmptyDismissedTitle)
        }
    }

    private var emptyMessage: String {
        switch filter {
        case .all: text(.proactiveEmptyAllMessage)
        case .open: text(.proactiveEmptyOpenMessage)
        case .snoozed: text(.proactiveEmptySnoozedMessage)
        case .dismissed: text(.proactiveEmptyDismissedMessage)
        }
    }

    private func itemDot(_ item: JarvisProactiveItem) -> JarvisStatusDot.Tone? {
        if item.state == .dismissed { return .neutral }
        if JarvisProactiveLogic.isActiveSnooze(item, now: now) { return .warn }
        if item.urgency == .timeCritical { return .accent }
        return item.state == .new ? .accent : nil
    }

    private func openSubtitle(_ item: JarvisProactiveItem) -> String {
        var parts: [String] = []
        if let created = JarvisInsightsDates.parse(item.createdAt) {
            parts.append(shortTime(created))
        }
        if let category = item.category {
            parts.append(text(category.localizationKey))
        }
        if item.urgency == .timeCritical {
            parts.append(text(item.urgency.localizationKey))
        }
        return parts.joined(separator: " · ")
    }

    private func stateTagText(_ item: JarvisProactiveItem) -> String? {
        if item.state == .dismissed {
            return text(.proactiveDismissedTag)
        }
        if JarvisProactiveLogic.isActiveSnooze(item, now: now) {
            if let raw = item.snoozedUntil, let date = JarvisInsightsDates.parse(raw) {
                return formatted(
                    .proactiveSnoozedTo,
                    JarvisInsightsDates.format(date, language: language, dateStyle: .short, timeStyle: .short)
                )
            }
            return text(.proactiveFilterSnoozed)
        }
        return nil
    }

    private func sourceTags(for item: JarvisProactiveItem) -> [String] {
        var seen: Set<String> = []
        var result: [String] = []
        for evidence in item.evidence {
            let name = sourceDisplayName(evidence.source)
            if seen.insert(name).inserted {
                result.append(name)
            }
        }
        if result.isEmpty, let category = item.category {
            result.append(text(category.localizationKey))
        }
        return result
    }

    private func sourceDisplayName(_ raw: String) -> String {
        if let id = JarvisProactiveSourceID(rawValue: raw) {
            return text(id.localizationKey)
        }
        return JarvisStatusLogic.readable(raw)
    }

    private func feedbackSelection(for item: JarvisProactiveItem) -> JarvisFeedbackPair.Selection {
        if item.feedback == "useful" { return .useful }
        if item.feedback == "wrong" || item.fewerLikeThis == true { return .wrong }
        return .none
    }

    private func lastWakeValue(_ status: JarvisProactiveStatus) -> String {
        if let wake = status.background?.lastWake, let date = JarvisInsightsDates.parse(wake.at) {
            let seconds = Double(wake.totalMs) / 1000.0
            let duration = seconds >= 1 ? String(format: "%.1f s", seconds) : "\(wake.totalMs) ms"
            return "\(shortTime(date)) · \(duration)"
        }
        if let run = status.lastRun, let date = JarvisInsightsDates.parse(run.occurredAt) {
            return shortTime(date)
        }
        return text(.never)
    }

    private func lastOutcomeValue(_ status: JarvisProactiveStatus) -> String {
        if let outreach = status.background?.lastOutreach {
            return readableOutcome(outreach.outcome, reason: outreach.reason)
        }
        if let wake = status.background?.lastWake {
            return readableOutcome(wake.outcome, reason: nil)
        }
        if let run = status.lastRun {
            return text(run.status.localizationKey)
        }
        return "—"
    }

    private func lastOutcomeTone(_ status: JarvisProactiveStatus) -> JarvisStatusDot.Tone? {
        let outcome = status.background?.lastOutreach?.outcome ?? status.background?.lastWake?.outcome
        if outcome == "ok" || outcome == "sent" { return .ok }
        if outcome == "failed" || outcome == "error" { return .bad }
        if status.lastRun?.status == .failed { return .bad }
        if status.lastRun?.status == .done { return .ok }
        return nil
    }

    private func readableOutcome(_ outcome: String, reason: String?) -> String {
        let base = JarvisStatusLogic.readable(outcome)
        if let reason, !reason.isEmpty {
            return "\(base) · \(JarvisStatusLogic.readable(reason))"
        }
        return base
    }

    private func digestSummary(_ digest: PiBrainStatus.DigestDecision) -> String {
        let when = JarvisInsightsDates.parse(digest.at).map(shortTime) ?? ""
        let outcome = readableOutcome(digest.outcome, reason: digest.reason)
        return when.isEmpty ? outcome : "\(when) · \(outcome)"
    }

    private func reflectionSummary(_ reflection: PiBrainStatus.ProfileReflection) -> String {
        let when = JarvisInsightsDates.parse(reflection.at).map(shortTime) ?? ""
        let detail = reflection.memoriesSaved > 0
            ? formatted(.proactiveMemoriesSaved, reflection.memoriesSaved)
            : (reflection.profileChanged ? text(.proactiveReflectionUpdated) : text(.proactiveReflectionNoChange))
        return when.isEmpty ? detail : "\(when) · \(detail)"
    }

    private func runTriggerTitle(_ run: JarvisProactiveRun) -> String {
        switch run.trigger {
        case "manual": text(.proactiveRunManual)
        case "catchup": text(.proactiveRunCatchup)
        default: text(.proactiveRunScheduled)
        }
    }

    private func runNote(_ run: JarvisProactiveRun) -> String {
        switch run.status {
        case .done:
            if run.findingCount == 0 { return text(.proactiveNoFindings) }
            return run.findingCount == 1
                ? text(.proactiveFinding)
                : formatted(.proactiveFindings, run.findingCount)
        case .running:
            return text(.proactiveRunRunning)
        case .failed:
            return run.reason.map(JarvisStatusLogic.readable) ?? text(.proactiveRunFailed)
        case .skipped:
            return run.reason.map(JarvisStatusLogic.readable) ?? text(.proactiveRunSkipped)
        case .cancelled:
            return text(.proactiveRunCancelled)
        }
    }

    private func runTimeText(_ run: JarvisProactiveRun) -> String? {
        JarvisInsightsDates.parse(run.occurredAt).map(shortTime)
    }

    private func runDot(_ run: JarvisProactiveRun) -> JarvisStatusDot.Tone {
        switch run.status {
        case .done: run.findingCount > 0 ? .accent : .ok
        case .running: .accent
        case .failed: .bad
        case .skipped, .cancelled: .neutral
        }
    }

    private func sourceDot(_ source: JarvisProactiveSourceStatus) -> JarvisStatusDot.Tone {
        switch source.state {
        case "disabled": .off
        case "ok": .ok
        case "stale", "not_run": .warn
        case "unavailable": .bad
        default: .neutral
        }
    }

    private func sourceNote(_ source: JarvisProactiveSourceStatus) -> String? {
        switch source.state {
        case "disabled":
            return nil
        case "not_run":
            return text(.proactiveSourceNotRun)
        case "unavailable":
            return text(JarvisProactiveLogic.sourceReason(source.reason))
        case "stale":
            return text(.statusStale)
        case "ok":
            return nil
        default:
            return text(.proactiveReasonUnknown)
        }
    }

    private func sourceTrailing(_ source: JarvisProactiveSourceStatus) -> String {
        if source.state == "disabled" { return text(.proactiveSourceOff) }
        if let raw = source.observedAt, let date = JarvisInsightsDates.parse(raw) {
            return shortTime(date)
        }
        return "—"
    }

    private func formatNumber(_ value: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = language.locale
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = value.truncatingRemainder(dividingBy: 1) == 0 ? 0 : 1
        return formatter.string(from: NSNumber(value: value)) ?? String(format: "%.1f", value)
    }

    private func failureTitle(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .offline, .timedOut: text(.statusOfflineShort)
        case .signInRequired: text(.signInNeeded)
        case .unavailable, .notConfigured: text(.unavailable)
        default: text(.proactiveLoadFailed)
        }
    }

    private func failureMessage(_ failure: JarvisInsightsFailure) -> String {
        text(failure.localizationKey)
    }

    private func canRetry(_ failure: JarvisInsightsFailure) -> Bool {
        failure != .signInRequired && failure != .unavailable
    }
}

/// Actual Inbox items kept separate from Proactive findings: honest dates, full detail, up/down feedback,
/// and reversible close from the open list without deletion.
private struct JarvisProactiveInboxSection: View {
    private struct LoadKey: Hashable {
        let scope: JarvisInboxScope?
        let token: Int
        let isActive: Bool
    }

    let language: JarvisAppLanguage
    let refreshToken: Int
    /// Typed into the floating bar by the page; filters the loaded notes.
    let searchText: String
    let onOpenNote: (String) -> Void

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase

    @State private var model: JarvisProactiveInboxModel
    @State private var localReload = 0
    @State private var showsClosed = false

    init(
        notesClient: JarvisNotesClient,
        language: JarvisAppLanguage,
        refreshToken: Int,
        searchText: String,
        onOpenNote: @escaping (String) -> Void
    ) {
        self.language = language
        self.refreshToken = refreshToken
        self.searchText = searchText
        self.onOpenNote = onOpenNote
        _model = State(initialValue: JarvisProactiveInboxModel(notesClient: notesClient))
    }

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    var body: some View {
        let visibleOpenItems = model.visibleOpenItems
        let shownOpenItems = model.searchedOpenItems
        let shownClosedItems = model.searchedClosedItems
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(
                title: "Inbox",
                count: showsClosed
                    ? (model.closedLoaded ? shownClosedItems.count : nil)
                    : (model.loaded && !model.loadUnavailable ? shownOpenItems.count : nil)
            )

            HStack(spacing: theme.spacing.xSmall) {
                JarvisChip(title: "Open", isOn: !showsClosed, isLarge: false, identifier: "proactive.inbox.status.open") {
                    showsClosed = false
                }
                JarvisChip(title: "Closed", isOn: showsClosed, isLarge: false, identifier: "proactive.inbox.status.closed") {
                    showsClosed = true
                }
                Spacer(minLength: 0)
            }

            HStack(spacing: theme.spacing.xSmall) {
                JarvisChip(
                    title: text(.editorScopeAll),
                    isOn: model.scope == nil,
                    isLarge: false,
                    identifier: "proactive.inbox.scope.all"
                ) { model.scope = nil }
                JarvisChip(
                    title: text(.editorScopeWork),
                    isOn: model.scope == .work,
                    isLarge: false,
                    identifier: "proactive.inbox.scope.work"
                ) { model.scope = .work }
                JarvisChip(
                    title: text(.editorScopePersonal),
                    isOn: model.scope == .personal,
                    isLarge: false,
                    identifier: "proactive.inbox.scope.personal"
                ) { model.scope = .personal }
                Spacer(minLength: 0)
            }

            if let pending = model.pendingClose {
                JarvisToast(
                    text: "Closed \"\(pending.title)\"",
                    systemImage: "checkmark.circle",
                    actionTitle: text(.undo),
                    action: { model.undoPendingClose() }
                )
                .accessibilityIdentifier("proactive.inbox.undoClose")
            }

            if let actionError = model.actionError {
                JarvisStatusBanner(
                    systemImage: "exclamationmark.circle",
                    title: actionError,
                    isBad: true
                )
                .accessibilityIdentifier("proactive.inbox.actionError")
            }

            if showsClosed {
                closedList
            } else if !model.loaded && model.loadError == nil && !model.loadUnavailable {
                JarvisPanel {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisSkeletonLine(width: theme.spacing.large * 8)
                        JarvisSkeletonLine()
                    }
                }
                .accessibilityIdentifier("proactive.inbox.loading")
            } else if model.loadUnavailable {
                JarvisPanel {
                    JarvisEmptyState(
                        title: "Inbox unavailable",
                        message: "This server does not expose Inbox items yet."
                    )
                }
                .accessibilityIdentifier("proactive.inbox.unavailable")
            } else if let loadError = model.loadError, visibleOpenItems.isEmpty {
                JarvisPanel {
                    JarvisFailureNotice(
                        title: "Could not load Inbox",
                        message: loadError,
                        actionTitle: text(.retry),
                        action: { localReload += 1 }
                    )
                }
                .accessibilityIdentifier("proactive.inbox.error")
            } else if shownOpenItems.isEmpty {
                JarvisPanel {
                    JarvisEmptyState(
                        title: model.isSearching ? "No matching Inbox notes" : "No open Inbox items",
                        message: model.isSearching
                            ? "Nothing in the loaded open notes matches your search."
                            : (model.scope == nil
                                ? "Open items saved to Inbox appear here."
                                : "No open items match this scope.")
                    )
                }
                .accessibilityIdentifier("proactive.inbox.empty")
            } else {
                ForEach(shownOpenItems) { item in
                    if model.expandedID == item.id {
                        openInboxCard(item)
                    } else {
                        compactInboxCard(item)
                    }
                }
                .accessibilityIdentifier("proactive.inbox.list")
            }
            if model.showsTruncationNote(closed: showsClosed) {
                Text(model.isSearching
                    ? "Filtered from the first \(JarvisProactiveInboxModel.loadedNotesLimit) notes. Older notes are not searched."
                    : (showsClosed
                        ? "Only the first \(JarvisProactiveInboxModel.loadedNotesLimit) notes were loaded, open ones first. Some closed notes may be missing."
                        : "Only the first \(JarvisProactiveInboxModel.loadedNotesLimit) notes were loaded. Older notes are not shown."))
                    .jarvisType(.caption)
                    .foregroundStyle(design.palette.inkFaint)
                    .accessibilityIdentifier("proactive.inbox.truncated")
            }
        }
        .task(id: LoadKey(scope: model.scope, token: refreshToken + localReload, isActive: scenePhase == .active)) {
            guard scenePhase == .active else { return }
            await model.loadItems()
        }
        .task(id: showsClosed ? LoadKey(scope: model.scope, token: refreshToken + localReload, isActive: scenePhase == .active) : nil) {
            guard scenePhase == .active, showsClosed else { return }
            await model.loadClosedItems()
        }
        .onChange(of: searchText, initial: true) { _, value in
            if model.searchText != value { model.searchText = value }
        }
        .onDisappear {
            model.flushPendingCloseNow()
        }
    }

    private var closedList: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            if let error = model.closedError, !model.closedLoaded {
                JarvisPanel {
                    JarvisFailureNotice(
                        title: "Could not load closed notes", message: error, actionTitle: text(.retry),
                        action: { Task { await model.loadClosedItems() } }
                    )
                }
                .accessibilityIdentifier("proactive.inbox.closed.error")
            } else if !model.closedLoaded {
                JarvisPanel {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisSkeletonLine(width: theme.spacing.large * 8)
                        JarvisSkeletonLine()
                    }
                }
                .accessibilityIdentifier("proactive.inbox.closed.loading")
            } else if model.closedItems.isEmpty || model.searchedClosedItems.isEmpty {
                let cutShort = model.closedItems.isEmpty && model.closedListMayBeTruncated
                JarvisPanel {
                    JarvisEmptyState(
                        title: cutShort
                            ? "No closed notes in the first \(JarvisProactiveInboxModel.loadedNotesLimit)"
                            : (model.isSearching && !model.closedItems.isEmpty ? "No matching closed notes" : "No closed notes"),
                        message: cutShort
                            ? "Open notes come first, so closed notes may exist that this list did not reach."
                            : (model.isSearching && !model.closedItems.isEmpty
                                ? "Nothing in the loaded closed notes matches your search."
                                : "Notes you close in Inbox, on any device, show here."))
                }
                .accessibilityIdentifier("proactive.inbox.closed.empty")
            } else {
                ForEach(model.searchedClosedItems) { item in
                    closedCard(item)
                }
                .accessibilityIdentifier("proactive.inbox.closed.list")
            }
        }
    }

    private func closedCard(_ item: JarvisInboxItem) -> some View {
        let palette = design.palette
        let dates = dateSummaryParts(for: item)
        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(item.title)
                    .jarvisType(.subheading)
                    .foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if !item.excerpt.isEmpty {
                    Text(item.excerpt)
                        .jarvisType(.bodySmall)
                        .foregroundStyle(palette.inkMuted)
                        .lineLimit(3)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !dates.isEmpty {
                    Text(dates.joined(separator: " · "))
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkFaint)
                        .fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: theme.spacing.xSmall) {
                    JarvisInlineTag(title: "Closed")
                    if let itemScope = item.scope { JarvisInlineTag(title: scopeLabel(itemScope)) }
                    if let rating = item.lastFeedback {
                        JarvisInlineTag(
                            title: rating == .up ? text(.proactiveUsefulShort) : text(.proactiveNotUsefulShort),
                            isAccent: rating == .up
                        )
                    }
                    Spacer(minLength: 0)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .accessibilityIdentifier("proactive.inbox.closed.item.\(item.id)")
    }

    private func compactInboxCard(_ item: JarvisInboxItem) -> some View {
        let palette = design.palette
        let dates = dateSummaryParts(for: item)

        return JarvisPanel {
            Button {
                model.openDetail(for: item)
            } label: {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(item.title)
                            .jarvisType(.subheading)
                            .foregroundStyle(palette.ink)
                            .multilineTextAlignment(.leading)
                            .fixedSize(horizontal: false, vertical: true)
                        if !item.excerpt.isEmpty {
                            Text(item.excerpt)
                                .jarvisType(.bodySmall)
                                .foregroundStyle(palette.inkMuted)
                                .lineLimit(3)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !dates.isEmpty {
                            Text(dates.joined(separator: " · "))
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkFaint)
                                .multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    HStack(alignment: .center, spacing: theme.spacing.xSmall) {
                        if let itemScope = item.scope {
                            JarvisInlineTag(title: scopeLabel(itemScope))
                        }
                        if let rating = item.lastFeedback {
                            JarvisInlineTag(
                                title: rating == .up ? text(.proactiveUsefulShort) : text(.proactiveNotUsefulShort),
                                isAccent: rating == .up
                            )
                        }
                        Spacer(minLength: theme.spacing.xSmall)
                        Text("Open")
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkFaint)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.isBusy(item.id))
            .accessibilityIdentifier("proactive.inbox.item.\(item.id)")
        }
    }

    private func openInboxCard(_ item: JarvisInboxItem) -> some View {
        let palette = design.palette
        let detail = model.details[item.id]
        let isLoadingDetail = model.loadingDetailIDs.contains(item.id) || model.isLoadingItems
        let detailError = model.detailErrors[item.id]
        let busy = model.isBusy(item.id)
        let canClose = model.canClose(item)
        let effective = detail?.summary ?? item
        let dates = detailDateLines(for: effective)

        return JarvisOpsOpenCard(
            title: effective.title,
            subtitle: effective.scope.map(scopeLabel),
            closeTitle: text(.closeSheet),
            closeIdentifier: "proactive.inbox.collapse.\(item.id)",
            onClose: { model.collapseDetail() }
        ) {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                if isLoadingDetail && detail == nil {
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                    JarvisSkeletonLine()
                } else if let detail {
                    if !detail.content.isEmpty {
                        Text(detail.content)
                            .jarvisType(.bodySmall)
                            .foregroundStyle(palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                } else if !effective.excerpt.isEmpty {
                    Text(effective.excerpt)
                        .jarvisType(.bodySmall)
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let detailError {
                    JarvisFailureNotice(
                        title: detailError,
                        actionTitle: detail == nil ? text(.retry) : nil,
                        action: detail == nil ? { Task { await model.fetchDetail(id: item.id) } } : nil
                    )
                }

                if !dates.isEmpty {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        ForEach(dates, id: \.self) { line in
                            Text(line)
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkMuted)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }

                if model.isAmbiguous(item.id) {
                    Text("More than one note shares this ID, so rating and closing are off here to avoid changing the wrong one.")
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("proactive.inbox.ambiguous.\(item.id)")
                }

                HStack(alignment: .center, spacing: theme.spacing.small) {
                    if let detail, !detail.closed, detail.id == item.id, detail.path == item.path {
                        JarvisFeedbackPair(
                            selection: feedbackSelection(for: detail.lastFeedback),
                            isDisabled: busy || model.isAmbiguous(item.id),
                            usefulLabel: text(.proactiveUsefulShort),
                            wrongLabel: text(.proactiveNotUsefulShort),
                            identifierPrefix: "proactive.inbox.feedback.\(item.id)",
                            onUseful: { Task { await model.sendFeedback(.up, for: item) } },
                            onWrong: { Task { await model.sendFeedback(.down, for: item) } }
                        )
                    }
                    Spacer(minLength: theme.spacing.small)
                    // With duplicate IDs the loaded detail may belong to the other note, so open this row's own path.
                    let notePath = (model.isAmbiguous(item.id) ? item.path : (detail?.path ?? item.path))
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if JarvisNotesLogic.validNotePath(notePath) {
                        JarvisLabelledButton(
                            title: "Open in Notes",
                            systemImage: "doc.text",
                            identifier: "proactive.inbox.openInNotes.\(item.id)",
                            isDisabled: busy,
                            isCompact: true
                        ) {
                            onOpenNote(notePath)
                        }
                    }
                    JarvisLabelledButton(
                        title: "Close",
                        systemImage: "checkmark.circle",
                        identifier: "proactive.inbox.detailClose.\(item.id)",
                        isBusy: busy,
                        isDisabled: !canClose,
                        isCompact: true
                    ) {
                        _ = model.stageClose(for: item)
                    }
                }
            }
        }
        .accessibilityIdentifier("proactive.inbox.detail.\(item.id)")
    }

    // MARK: Formatting (honest dates only; never invent timestamps)

    private func scopeLabel(_ scope: JarvisInboxScope) -> String {
        switch scope {
        case .work: text(.editorScopeWork)
        case .personal: text(.editorScopePersonal)
        }
    }

    private func feedbackSelection(for feedback: JarvisInboxFeedback?) -> JarvisFeedbackPair.Selection {
        switch feedback {
        case .up: .useful
        case .down: .wrong
        case nil: .none
        }
    }

    private func dateSummaryParts(for item: JarvisInboxItem) -> [String] {
        var parts: [String] = []
        if let date = item.date {
            parts.append(date)
        }
        if let created = formatTimestamp(item.createdAt) {
            parts.append("Created \(created)")
        }
        if let nudged = formatTimestamp(item.lastNudgedAt) {
            parts.append("Nudged \(nudged)")
        }
        return parts
    }

    private func detailDateLines(for item: JarvisInboxItem) -> [String] {
        var lines: [String] = []
        if let date = item.date {
            lines.append("Date: \(date)")
        }
        if let created = formatTimestamp(item.createdAt) {
            lines.append("Created: \(created)")
        }
        if let nudged = formatTimestamp(item.lastNudgedAt) {
            lines.append("Last nudged: \(nudged)")
        }
        if let feedbackAt = formatTimestamp(item.lastFeedbackAt) {
            let ratingText: String
            switch item.lastFeedback {
            case .up: ratingText = text(.proactiveUsefulShort)
            case .down: ratingText = text(.proactiveNotUsefulShort)
            case nil: ratingText = "Feedback"
            }
            lines.append("\(ratingText): \(feedbackAt)")
        }
        return lines
    }

    private func formatTimestamp(_ raw: String?) -> String? {
        guard let raw, let parsed = JarvisInsightsDates.parse(raw) else { return nil }
        return JarvisInsightsDates.format(parsed, language: language, dateStyle: .short, timeStyle: .short, in: .current)
    }
}
