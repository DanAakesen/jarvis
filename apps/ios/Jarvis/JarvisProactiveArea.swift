import JarvisCore
import SwiftUI

/// Proactive page in the approved iPhone design: Log and Checks tabs in the bottom floating bar,
/// passive freshness in the header, day-grouped findings with in-place open cards and thumbs
/// feedback, and a Checks tab with Latest, Checks and Sources.
struct JarvisProactiveArea: View {
    let client: JarvisProactiveClient?
    let notesClient: JarvisNotesClient?
    let settingsClient: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    /// Turns a finding into a task through the Notes client; the backend has no proactive route for it.
    let addTask: (JarvisProactiveItem) async throws -> Void
    var onOpenChat: () -> Void = {}
    var onOpenSettings: () -> Void = {}
    var liveUpdates = true
    /// A fixed clock for fixtures; `nil` follows the real time.
    var fixedNow: Date?

    private enum Tab: String, CaseIterable, Identifiable {
        case log
        case checks

        var id: String { rawValue }
    }

    private struct PollKey: Hashable {
        let active: Bool
        let token: Int
    }

    private enum CheckFeedback {
        case started
        case failed
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase

    @State private var tab: Tab = .log
    @State private var filter: JarvisProactiveFilter = .all
    @State private var status: JarvisInsightsLoad<JarvisProactiveStatus> = .loading
    @State private var statusRefreshFailure: JarvisInsightsFailure?
    @State private var allItems: [JarvisProactiveItem] = []
    @State private var itemsLoaded = false
    @State private var itemsFailure: JarvisInsightsFailure?
    @State private var runs: [JarvisProactiveRun] = []
    @State private var runsLoaded = false
    @State private var runsFailure: JarvisInsightsFailure?
    @State private var showAllRuns = false

    @AppStorage(JarvisApprovalNotificationCoordinator.pendingProactiveItemKey) private var pendingNotificationID = ""
    @State private var notificationItem: JarvisProactiveItem?
    @State private var notificationFailure: JarvisInsightsFailure?
    @State private var notificationRetryID = ""

    @State private var expandedID: String?
    @State private var busyIDs: Set<String> = []
    @State private var addedTaskIDs: Set<String> = []
    @State private var openingChatID: String?
    @State private var actionFailure: String?
    @State private var checkingNow = false
    @State private var checkFeedback: CheckFeedback?
    @State private var togglingPause = false
    @State private var reloadToken = 0
    @State private var showsXWatches = false

    private var now: Date { fixedNow ?? Date() }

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
        guard let notificationItem, !allItems.contains(where: { $0.id == notificationItem.id }) else {
            return allItems
        }
        return [notificationItem] + allItems
    }

    private var filteredItems: [JarvisProactiveItem] {
        JarvisProactiveLogic.filter(mergedItems, by: filter)
    }

    private var dayGroups: [JarvisProactiveDayGroup] {
        JarvisProactiveLogic.dayGroups(filteredItems, now: now, language: language)
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                JarvisPageHeader(
                    title: JarvisDestination.proactive.localizedTitle(language: language),
                    language: language
                ) {
                    headerFreshness
                }
            },
            content: {
                ScrollView {
                    JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                        if client == nil {
                            JarvisPanel {
                                JarvisFailureNotice(
                                    title: text(.notConfigured),
                                    message: "Sign in and connect Jarvis to load Proactive.",
                                    actionTitle: text(.retry),
                                    action: onRetryConfiguration
                                )
                            }
                            .accessibilityIdentifier("proactive.unconfigured")
                        } else if isInitialLoading {
                            loadingSkeleton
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
                            topBanners
                            if tab == .log {
                                logBody
                            } else {
                                checksBody
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.top, .xSmall)
                    .jarvisPadding(.bottom, .large)
                }
                .accessibilityIdentifier("proactive.scroll")
                .refreshable {
                    await refreshAll()
                }
            },
            footer: {
                floatingBar
            }
        )
        .navigationDestination(isPresented: $showsXWatches) {
            JarvisXWatchView(client: settingsClient, language: language)
        }
        .onAppear {
            #if DEBUG && targetEnvironment(simulator)
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--ui-test-navigation"), arguments.contains("--screenshot-x-watches") {
                showsXWatches = true
            }
            #endif
        }
        .task(id: PollKey(active: scenePhase == .active, token: reloadToken)) {
            await poll()
        }
        .task(id: tab) {
            if tab == .checks, let client, !runsLoaded {
                await loadRuns(client, force: false)
            }
        }
        .task(id: pendingNotificationID) {
            await openNotification()
        }
    }

    // MARK: Header & floating bar

    @ViewBuilder
    private var headerFreshness: some View {
        if client == nil || isInitialLoading {
            EmptyView()
        } else if let failure = statusRefreshFailure ?? statusFailureOnly {
            JarvisFreshness(
                state: failure == .offline || failure == .timedOut ? .stale : .failed,
                text: failure == .offline || failure == .timedOut ? "Offline" : "Error"
            )
        } else if let loadedStatus {
            switch JarvisProactiveLogic.statusLine(loadedStatus) {
            case .checking:
                JarvisFreshness(state: .partial, text: text(.proactiveChecking))
            case .off:
                JarvisFreshness(state: .stale, text: loadedStatus.paused ? "Paused" : "Off")
            case .unavailable:
                JarvisFreshness(state: .stale, text: "Off")
            case .quietHours(let next):
                let detail = next.map { "Quiet until \(shortTime($0))" } ?? "Quiet hours"
                JarvisFreshness(state: .stale, text: detail)
            case .nextCheck(let next):
                JarvisFreshness(state: .live, text: "Next check \(shortTime(next))")
            case .none:
                JarvisFreshness(state: .live, text: "Active")
            }
        }
    }

    private var statusFailureOnly: JarvisInsightsFailure? {
        if case .failed(let failure) = status { return failure }
        return nil
    }

    private var floatingBar: some View {
        JarvisFloatingBar(isHug: true) {
            JarvisFloatingBarTabs(
                title: JarvisDestination.proactive.localizedTitle(language: language),
                items: [
                    JarvisTabItem(tag: Tab.log, title: "Log"),
                    JarvisTabItem(tag: Tab.checks, title: "Checks"),
                ],
                selection: $tab,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            if tab == .log {
                JarvisFloatingBarMenu(
                    title: filter.title,
                    systemImage: "line.3.horizontal.decrease",
                    showsTitle: filter != .all,
                    isActive: filter != .all,
                    identifier: "proactive.filter"
                ) {
                    Picker("Filter", selection: $filter) {
                        ForEach(JarvisProactiveFilter.allCases) { option in
                            Text(option.title).tag(option)
                        }
                    }
                }
            }
            JarvisFloatingBarButton(
                title: text(.proactiveCheckNow),
                systemImage: "arrow.clockwise",
                isDisabled: !canCheckNow || checkingNow,
                identifier: "proactive.checkNow"
            ) {
                Task { await checkNow() }
            }
        }
        .jarvisPadding(.bottom, .small)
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
        if let notificationFailure {
            JarvisStatusBanner(
                systemImage: "bell.slash",
                title: "Could not open that finding",
                message: failureMessage(notificationFailure),
                isBad: true,
                actionTitle: notificationRetryID.isEmpty ? nil : text(.retry),
                action: notificationRetryID.isEmpty ? nil : {
                    pendingNotificationID = notificationRetryID
                }
            )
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
                    .jarvisStale(isStale)
            }
            findingsSection
                .jarvisStale(isStale)
        }
    }

    private func summaryPanel(_ status: JarvisProactiveStatus) -> some View {
        let palette = design.palette
        let todayCount = JarvisProactiveLogic.todayCount(mergedItems, now: now)
        let summaryState = summaryInfo(status)
        let spent = status.background?.budget.spentDkk ?? status.budget.estimatedSpendDkk
        let limit = status.background?.budget.limitDkk ?? status.budget.monthlyLimitDkk
        let turns = status.background?.today

        return JarvisPanel(isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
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
                            Text(todaySummaryText(todayCount))
                                .jarvisType(.bodySmall)
                                .foregroundStyle(palette.inkMuted)
                        }
                        Spacer(minLength: theme.spacing.small)
                        if status.background?.available == true {
                            let isActive = status.background?.allowsProactiveWakes == true
                            JarvisLabelledButton(
                                title: isActive ? "Pause" : "Resume",
                                systemImage: isActive ? "pause" : "play",
                                identifier: "proactive.pauseResume",
                                isBusy: togglingPause,
                                isDisabled: togglingPause
                            ) {
                                Task { await togglePause(currentlyActive: isActive, status: status) }
                            }
                        }
                    }

                    HStack(spacing: theme.spacing.large) {
                        metricPair(
                            label: "This month",
                            value: "\(formatNumber(spent)) of \(formatNumber(limit)) DKK",
                            isWarn: status.budget.state != .ok
                        )
                        if let turns {
                            metricPair(
                                label: "Turns today",
                                value: "\(turns.usedTurns) of \(turns.allowedTurns)",
                                isWarn: turns.allowedTurns > 0 && turns.usedTurns >= turns.allowedTurns
                            )
                        }
                        Spacer(minLength: 0)
                    }
                }
                .jarvisPadding(.large)

                JarvisOpsRow(
                    title: "Settings",
                    note: "Budget, turns, sources, topics, feeds",
                    showsChevron: true,
                    showsTopDivider: true,
                    identifier: "proactive.settings",
                    action: onOpenSettings
                )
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
                    actionTitle: filter != .all ? "Show all" : (canCheckNow ? text(.proactiveCheckNow) : nil),
                    action: filter != .all ? { filter = .all } : (canCheckNow ? { Task { await checkNow() } } : nil)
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
                                JarvisInlineTag(title: "In Tasks", isAccent: true)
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
                        identifierPrefix: "proactive.feedback.\(item.id)",
                        onUseful: { Task { await sendFeedback(.useful, on: item) } },
                        onWrong: { Task { await sendFeedback(.wrong, on: item) } }
                    )
                }

                if item.feedback == "wrong" || item.fewerLikeThis == true {
                    HStack(spacing: theme.spacing.small) {
                        Text(item.fewerLikeThis == true ? "Fewer like this noted." : "Noted as a miss.")
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkMuted)
                        Spacer(minLength: 0)
                        Button {
                            let next = !(item.fewerLikeThis == true)
                            Task { await perform(.fewer(next), on: item) }
                        } label: {
                            Text(item.fewerLikeThis == true ? "Undo" : "Fewer like this")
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
        let actionable = item.state == .new || item.state == .seen
        let selection = feedbackSelection(for: item)

        return JarvisOpsOpenCard(
            title: item.title,
            subtitle: openSubtitle(item),
            leadingDot: itemDot(item),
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
                        Text("Why")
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
                        if added { JarvisInlineTag(title: "In Tasks", isAccent: true) }
                        if let stateTag = stateTagText(item) { JarvisInlineTag(title: stateTag) }
                    }
                }

                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    Text("Was this right?")
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                    HStack(spacing: theme.spacing.small) {
                        JarvisChip(
                            title: "Useful",
                            systemImage: selection == .useful ? "hand.thumbsup.fill" : "hand.thumbsup",
                            isOn: selection == .useful,
                            isLarge: false,
                            identifier: "proactive.open.useful.\(item.id)"
                        ) {
                            Task { await sendFeedback(.useful, on: item) }
                        }
                        JarvisChip(
                            title: "Not useful",
                            systemImage: selection == .wrong ? "hand.thumbsdown.fill" : "hand.thumbsdown",
                            isOn: selection == .wrong,
                            isLarge: false,
                            identifier: "proactive.open.wrong.\(item.id)"
                        ) {
                            Task { await sendFeedback(.wrong, on: item) }
                        }
                        if selection == .wrong || item.fewerLikeThis == true {
                            JarvisChip(
                                title: item.fewerLikeThis == true ? "Fewer noted" : "Fewer like this",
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
                            title: added ? "In Tasks" : "Add to Tasks",
                            systemImage: added ? "checkmark" : "checklist",
                            identifier: "proactive.addTask.\(item.id)",
                            isDisabled: added || busy
                        ) {
                            Task { await addToTasks(item) }
                        }
                        JarvisLabelledMenu(
                            title: "Snooze",
                            identifier: "proactive.snooze.\(item.id)",
                            isDisabled: busy
                        ) {
                            ForEach(JarvisProactiveSnoozeOption.allCases) { option in
                                Button(option.title) {
                                    Task { await perform(.snooze(until: option.timestamp(after: now)), on: item) }
                                }
                            }
                        }
                        JarvisLabelledButton(
                            title: "Dismiss",
                            systemImage: "xmark",
                            identifier: "proactive.dismiss.\(item.id)",
                            isDisabled: busy
                        ) {
                            Task { await perform(.dismiss, on: item) }
                        }
                    }
                }

                JarvisLabelledButton(
                    title: "Talk about it in Chat",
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
                    .jarvisStale(isStale)
            }
            checksSection
                .jarvisStale(isStale)
            if let loadedStatus {
                sourcesSection(loadedStatus.sources)
                    .jarvisStale(isStale)
            }
        }
    }

    private func latestPanel(_ status: JarvisProactiveStatus) -> some View {
        let brain = status.background
        return JarvisPanel(title: "Latest") {
            VStack(alignment: .leading, spacing: 0) {
                JarvisKeyValueRow(
                    label: "Last wake",
                    value: lastWakeValue(status),
                    isMono: true
                )
                JarvisKeyValueRow(
                    label: "It ended with",
                    value: lastOutcomeValue(status),
                    tone: lastOutcomeTone(status),
                    showsTopDivider: true
                )
                if let digest = brain?.lastDigest {
                    JarvisKeyValueRow(
                        label: "Morning digest",
                        value: digestSummary(digest),
                        showsTopDivider: true
                    )
                }
                if let reflection = brain?.lastReflection {
                    JarvisKeyValueRow(
                        label: "About me",
                        value: reflectionSummary(reflection),
                        showsTopDivider: true
                    )
                }
                if let queue = brain?.slots.queue {
                    let queued = queue.pending + queue.retrying
                    JarvisKeyValueRow(
                        label: "In the queue",
                        value: queued == 0 ? "Empty" : "\(queued) waiting",
                        isMono: queued > 0,
                        showsTopDivider: true
                    )
                }
            }
        }
    }

    private var checksSection: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: "Checks", count: runsLoaded ? runs.count : nil)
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
                        message: "Checks appear here once Proactive runs."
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
                                title: "\(runs.count - 5) more checks",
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
            JarvisGroupHeading(title: "Sources", count: sources.count)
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
        guard let client else { return }
        await loadAll(client, force: reloadToken > 0)
        guard liveUpdates, scenePhase == .active else { return }
        while !Task.isCancelled {
            do { try await Task.sleep(for: JarvisProactiveLogic.refreshInterval) } catch { return }
            guard !Task.isCancelled, scenePhase == .active else { return }
            await loadAll(client, force: false)
        }
    }

    private func refreshAll() async {
        guard let client else { return }
        await loadAll(client, force: true)
        if tab == .checks || runsLoaded {
            await loadRuns(client, force: true)
        }
    }

    private func loadAll(_ client: JarvisProactiveClient, force: Bool) async {
        let statusRepository: JarvisRepository<JarvisProactiveStatus> = await JarvisAppCache.repository(
            .proactive, scope: "status"
        ) { try await client.fetchStatus(validator: $0) }
        let itemsRepository: JarvisRepository<[JarvisProactiveItem]> = await JarvisAppCache.repository(
            .proactive, scope: "all-items"
        ) { try await client.fetchAllItems(validator: $0) }

        async let statusDone: Void = consumeStatus(statusRepository, client: client, force: force)
        async let itemsDone: Void = consumeItems(itemsRepository, force: force)
        _ = await (statusDone, itemsDone)
    }

    private func consumeStatus(
        _ repository: JarvisRepository<JarvisProactiveStatus>,
        client: JarvisProactiveClient,
        force: Bool
    ) async {
        var last = loadedStatus
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                let runChanged = last != nil && last?.lastRun != value.lastRun
                status = .loaded(value)
                statusRefreshFailure = nil
                if runChanged, runsLoaded || tab == .checks {
                    await loadRuns(client, force: true)
                }
                if checkFeedback == .started, value.lastRun?.status != .running {
                    checkFeedback = nil
                }
                last = value
            case .refreshing:
                break
            case .failed(let error, let cached):
                let failure = JarvisInsightsFailure(error)
                if let cached {
                    status = .loaded(cached)
                    statusRefreshFailure = failure
                } else if last != nil {
                    statusRefreshFailure = failure
                } else {
                    status = .failed(failure)
                }
            }
        }
    }

    private func consumeItems(
        _ repository: JarvisRepository<[JarvisProactiveItem]>,
        force: Bool
    ) async {
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached where itemsLoaded:
                continue
            case .cached(let value, _), .fresh(let value):
                allItems = value
                itemsLoaded = true
                itemsFailure = nil
            case .refreshing:
                break
            case .failed(let error, let cached):
                if let cached {
                    allItems = cached
                    itemsLoaded = true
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
                if let cached {
                    runs = cached
                    runsLoaded = true
                }
                runsFailure = JarvisInsightsFailure(error)
            }
        }
    }

    private func checkNow() async {
        guard let client, !checkingNow else { return }
        checkingNow = true
        checkFeedback = nil
        defer { checkingNow = false }
        do {
            try await client.checkNow()
            checkFeedback = .started
            await loadAll(client, force: true)
            if tab == .checks || runsLoaded {
                await loadRuns(client, force: true)
            }
        } catch {
            checkFeedback = .failed
        }
    }

    private func togglePause(currentlyActive: Bool, status: JarvisProactiveStatus) async {
        guard let client, !togglingPause else { return }
        togglingPause = true
        actionFailure = nil
        defer { togglingPause = false }
        do {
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
            await JarvisAppCache.invalidate(.proactive, scope: "status")
            await loadAll(client, force: true)
        } catch {
            actionFailure = currentlyActive ? "Could not pause Proactive." : "Could not resume Proactive."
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
        case .useful where item.feedback == "useful": return
        case .wrong where item.feedback == "wrong": return
        default: await perform(action, on: item)
        }
    }

    private func perform(_ action: JarvisProactiveItemAction, on item: JarvisProactiveItem) async {
        guard let client, !busyIDs.contains(item.id) else { return }
        busyIDs.insert(item.id)
        actionFailure = nil
        defer { busyIDs.remove(item.id) }
        do {
            let updated = try await client.apply(action, to: item.id)
            await JarvisAppCache.invalidate(.proactive, scope: "all-items")
            await JarvisAppCache.invalidate(.proactive, scope: "items")
            if let index = allItems.firstIndex(where: { $0.id == item.id }) {
                allItems[index] = updated
            }
            if notificationItem?.id == item.id {
                notificationItem = updated
            }
            switch action {
            case .dismiss, .snooze:
                if expandedID == item.id { expandedID = nil }
            default:
                break
            }
        } catch {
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
        do {
            try await client.openConversation(id: item.id)
            onOpenChat()
        } catch {
            actionFailure = "Could not open this finding in Chat."
        }
    }

    private func openNotification() async {
        let id = pendingNotificationID
        guard !id.isEmpty, let client else { return }
        notificationItem = nil
        notificationFailure = nil
        notificationRetryID = ""
        do {
            let value = try await client.item(id: id)
            guard pendingNotificationID == id else { return }
            notificationItem = value
            tab = .log
            filter = .all
            expandedID = value.id
            if value.state == .new {
                await perform(.seen, on: value)
            }
        } catch {
            if Task.isCancelled || pendingNotificationID != id { return }
            notificationRetryID = id
            notificationFailure = JarvisInsightsFailure(error)
        }
        if pendingNotificationID == id { pendingNotificationID = "" }
    }

    // MARK: Formatting & copy helpers

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private func shortTime(_ date: Date) -> String {
        JarvisInsightsDates.format(date, language: language, dateStyle: .none, timeStyle: .short)
    }

    private func itemTimeText(_ item: JarvisProactiveItem) -> String? {
        JarvisInsightsDates.parse(item.createdAt).map(shortTime)
    }

    private func summaryInfo(_ status: JarvisProactiveStatus) -> (label: String, tone: JarvisStatusDot.Tone) {
        switch JarvisProactiveLogic.statusLine(status) {
        case .checking: ("Checking", .accent)
        case .off: (status.paused ? "Paused" : "Off", .neutral)
        case .unavailable: ("Unavailable", .neutral)
        case .quietHours: ("Quiet hours", .neutral)
        case .nextCheck, .none: ("Active", .ok)
        }
    }

    private func lastCheckText(_ status: JarvisProactiveStatus) -> String? {
        let raw = status.background?.lastWake?.at ?? status.lastRun?.occurredAt
        guard let raw, let date = JarvisInsightsDates.parse(raw) else { return nil }
        return "last check \(shortTime(date))"
    }

    private func todaySummaryText(_ count: Int) -> String {
        if count == 0 { return "Nothing found today" }
        if count == 1 { return "Found 1 thing today" }
        return "Found \(count) things today"
    }

    private var emptyTitle: String {
        switch filter {
        case .all: "Nothing here yet"
        case .open: "No open findings"
        case .snoozed: "Nothing snoozed"
        case .dismissed: "Nothing dismissed"
        }
    }

    private var emptyMessage: String {
        switch filter {
        case .all: "Findings appear here when Proactive notices something worth flagging."
        case .open: "You are caught up."
        case .snoozed: "Snoozed findings appear here until they come back."
        case .dismissed: "Dismissed findings appear here."
        }
    }

    private func itemDot(_ item: JarvisProactiveItem) -> JarvisStatusDot.Tone? {
        if item.state == .dismissed { return .neutral }
        if item.state == .snoozed { return .warn }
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
        switch item.state {
        case .new, .seen:
            return nil
        case .dismissed:
            return "Dismissed"
        case .snoozed:
            if let raw = item.snoozedUntil, let date = JarvisInsightsDates.parse(raw) {
                return "Snoozed to \(JarvisInsightsDates.format(date, language: language, dateStyle: .short, timeStyle: .short))"
            }
            return "Snoozed"
        }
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
        return "Never"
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
            ? "\(reflection.memoriesSaved) saved"
            : (reflection.profileChanged ? "Profile updated" : "No changes")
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
            if run.findingCount == 0 { return "Nothing new" }
            return run.findingCount == 1 ? "1 finding" : "\(run.findingCount) findings"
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
            return "Stale"
        case "ok":
            return nil
        default:
            return text(.proactiveReasonUnknown)
        }
    }

    private func sourceTrailing(_ source: JarvisProactiveSourceStatus) -> String {
        if source.state == "disabled" { return "Off" }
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
        case .offline, .timedOut: "Offline"
        case .signInRequired: text(.signInNeeded)
        case .unavailable, .notConfigured: text(.unavailable)
        default: "Could not load Proactive"
        }
    }

    private func failureMessage(_ failure: JarvisInsightsFailure) -> String {
        text(failure.localizationKey)
    }

    private func canRetry(_ failure: JarvisInsightsFailure) -> Bool {
        failure != .signInRequired && failure != .unavailable
    }
}
