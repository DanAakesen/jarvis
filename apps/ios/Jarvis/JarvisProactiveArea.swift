import JarvisCore
import SwiftUI

/// The Proactive page: when Jarvis last checked and will next check, the suggestions it found, which sources it
/// reads and the monthly budget. Status and open items refresh every 10 seconds while the page is on screen
/// and the app is active, and stop otherwise.
/// HIG: Disclosure controls, Segmented controls, Sheets, Loading, Notifications. API: Task, ScenePhase, ProgressView.
struct JarvisProactiveArea: View {
    private static let disclosureIndicatorHeight: CGFloat = 24

    let client: JarvisProactiveClient?
    let notesClient: JarvisNotesClient?
    let settingsClient: JarvisSettingsClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    /// Turns a suggestion into a task through the Notes client; the backend has no proactive route for it.
    let addTask: (JarvisProactiveItem) async throws -> Void
    var liveUpdates = true
    /// A fixed clock for fixtures; `nil` follows the real time.
    var fixedNow: Date?

    private enum Tab: String, CaseIterable, Identifiable {
        case open
        case earlier

        var id: String { rawValue }
    }

    private struct PollKey: Hashable {
        let active: Bool
        let token: Int
    }

    private enum CheckMessage {
        case started
        case failed
    }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @State private var status: JarvisInsightsLoad<JarvisProactiveStatus> = .loading
    @State private var itemsLoaded = false
    @State private var visibleOpenCount = 3
    @State private var statusRefreshFailed = false
    @State private var openItems: [JarvisProactiveItem] = []
    @State private var itemsFailure: JarvisInsightsFailure?
    @State private var earlierItems: JarvisInsightsLoad<[JarvisProactiveItem]> = .loading
    @State private var runs: [JarvisProactiveRun] = []
    @State private var runsLoaded = false
    @State private var runsFailure: JarvisInsightsFailure?
    @State private var earlierFailure: JarvisInsightsFailure?
    @State private var tab = Tab.open
    @AppStorage(JarvisApprovalNotificationCoordinator.pendingProactiveItemKey) private var pendingNotificationID = ""
    @State private var notificationItem: JarvisProactiveItem?
    @State private var notificationFailure: JarvisInsightsFailure?
    @State private var notificationRetryID = ""
    @State private var expandedID: String?
    @State private var busyIDs: Set<String> = []
    @State private var addedTaskIDs: Set<String> = []
    @State private var actionFailed = false
    @State private var checkingNow = false
    @State private var checkMessage: CheckMessage?
    @State private var reloadToken = 0
    @State private var showsXWatches = false
    @State private var inboxItems: JarvisInsightsLoad<[JarvisInboxItem]> = .loading
    @State private var inboxScope: JarvisInboxScope?

    private var now: Date { fixedNow ?? Date() }
    private var loadedStatus: JarvisProactiveStatus? {
        if case .loaded(let value) = status { return value }
        return nil
    }
    private var isStatusLoading: Bool {
        if case .loading = status { return true }
        return false
    }
    private var statusAvailabilityText: String {
        switch status {
        case .loading: text(.loading)
        case .failed(let failure): text(failure.localizationKey)
        case .loaded: ""
        }
    }

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    var body: some View {
        JarvisScrollPageScaffold(
            title: JarvisDestination.proactive.localizedTitle(language: language),
            language: language,
            scrollIdentifier: "proactive.scroll",
            actions: {}
        ) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if let notificationItem {
                    itemRow(notificationItem, actionable: notificationItem.state == .new || notificationItem.state == .seen)
                }
                if let notificationFailure {
                    JarvisInsightsStateView(kind: .failure(notificationFailure), language: language, identifier: "proactive.notification.error") {
                        pendingNotificationID = notificationRetryID
                    }
                }
                content
            }
                .padding(.horizontal)
                .jarvisPadding(.bottom, .large)
        }
        .navigationDestination(isPresented: $showsXWatches) {
            JarvisXWatchView(client: settingsClient, language: language)
        }
        #if DEBUG && targetEnvironment(simulator)
        .task {
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains("--ui-test-navigation"), arguments.contains("--screenshot-x-watches") {
                showsXWatches = true
            }
        }
        #endif
        .task(id: PollKey(active: scenePhase == .active, token: reloadToken)) { await poll() }
        .task(id: tab) { await loadEarlierIfNeeded() }
        .task(id: "\(reloadToken):\(inboxScope?.rawValue ?? "all")") { await loadInbox() }
        .task(id: pendingNotificationID) { await openNotification() }
    }

    // MARK: Loading

    private func poll() async {
        guard scenePhase == .active else { return }
        await refresh(initial: true, force: reloadToken > 0)
        guard liveUpdates else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: JarvisProactiveLogic.refreshInterval)
            if Task.isCancelled { return }
            await refresh(initial: false, force: true)
        }
    }

    /// Reads through the repository: cached data first, a quiet refresh when stale. The 10-second live loop and
    /// writes pass `force`, so live updates stay live while a plain page open reuses fresh cached data.
    private func refresh(initial: Bool, force: Bool = false) async {
        guard let client else {
            status = .failed(.notConfigured)
            itemsFailure = .notConfigured
            runsFailure = .notConfigured
            return
        }
        if case .loaded = status {} else { status = .loading }
        let statusRepository: JarvisRepository<JarvisProactiveStatus> = await JarvisAppCache.repository(
            .proactive, scope: "status"
        ) { try await client.fetchStatus(validator: $0) }
        let itemsRepository: JarvisRepository<[JarvisProactiveItem]> = await JarvisAppCache.repository(
            .proactive, scope: "items"
        ) { try await client.fetchItems(validator: $0) }
        async let statusDone: Void = consumeStatus(statusRepository, client: client, force: force)
        async let itemsDone: Void = consumeItems(itemsRepository, force: force)
        async let runsDone: Void = loadRuns(client, force: initial && force, onlyIfMissing: !initial)
        _ = await (statusDone, itemsDone, runsDone)
    }

    private func consumeStatus(
        _ repository: JarvisRepository<JarvisProactiveStatus>,
        client: JarvisProactiveClient,
        force: Bool
    ) async {
        var last: JarvisProactiveStatus?
        if case .loaded(let value) = status { last = value }
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                let runChanged = last != nil && last?.lastRun != value.lastRun
                status = .loaded(value)
                statusRefreshFailed = false
                if runChanged { await loadRuns(client, force: true) }
                if checkMessage == .started, value.lastRun?.status != .running { checkMessage = nil }
                last = value
            case .refreshing:
                break
            case .failed(let error, let cached):
                statusRefreshFailed = true
                let failure = JarvisInsightsFailure(error)
                if cached == nil && last == nil {
                    status = .failed(failure)
                }
            }
        }
    }

    private func consumeItems(_ repository: JarvisRepository<[JarvisProactiveItem]>, force: Bool) async {
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached where itemsLoaded:
                continue
            case .cached(let value, _), .fresh(let value):
                openItems = value
                itemsLoaded = true
                itemsFailure = nil
            case .refreshing:
                break
            case .failed(let error, _):
                itemsFailure = JarvisInsightsFailure(error)
            }
        }
    }

    /// Clears the shown failure first, so the retry visibly reloads instead of leaving the same error on screen.
    private func retryItems() {
        itemsFailure = nil
        reloadToken += 1
    }

    private func loadRuns(_ client: JarvisProactiveClient, force: Bool, onlyIfMissing: Bool = false) async {
        if onlyIfMissing && runsLoaded { return }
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
            case .refreshing: break
            case .failed(let error, _): runsFailure = JarvisInsightsFailure(error)
            }
        }
    }

    private func loadEarlierIfNeeded(force: Bool = false) async {
        guard tab == .earlier, let client else { return }
        if case .loaded = earlierItems {
            if !force { return }
        } else { earlierItems = .loading }
        earlierFailure = nil
        do {
            let items = try await client.earlierItems()
            if Task.isCancelled || tab != .earlier { return }
            earlierItems = .loaded(items)
        } catch {
            if Task.isCancelled || tab != .earlier { return }
            let failure = JarvisInsightsFailure(error)
            if case .loaded = earlierItems { earlierFailure = failure }
            else { earlierItems = .failed(failure) }
        }
    }

    private func settingsSaved() async {
        await refresh(initial: false, force: true)
        if tab == .earlier { await loadEarlierIfNeeded(force: true) }
    }

    private func checkNow() async {
        guard let client else { return }
        checkingNow = true
        defer { checkingNow = false }
        do {
            try await client.checkNow()
            checkMessage = .started
        } catch {
            checkMessage = .failed
        }
        await refresh(initial: false, force: true)
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        JarvisThemeVStack(spacing: .large) {
            itemsCard
            inboxCard
            if (loadedStatus != nil && statusRefreshFailed) || (itemsLoaded && itemsFailure != nil) {
                HStack {
                    Text(text(.refreshFailedShowingSaved)).font(.footnote).foregroundStyle(JarvisTextTone.secondary.style)
                    JarvisIconButton(title: text(.retry), systemImage: "arrow.clockwise", identifier: "proactive.refresh.retry") {
                        retryItems()
                    }
                }
            }
            JarvisRowButton(identifier: "proactive.xWatch.open", action: {
                showsXWatches = true
            }) {
                JarvisThemeHStack(spacing: .medium) {
                    JarvisIcon(.at).foregroundStyle(JarvisPalette.shared.primaryColor).accessibilityHidden(true)
                    Text("People and topics on X").font(.headline)
                    Spacer(minLength: 0)
                    JarvisIcon(.chevronRight).font(.footnote.weight(.semibold))
                        .foregroundStyle(JarvisTextTone.secondary.style).accessibilityHidden(true)
                }
                .jarvisPadding(.horizontal, .large)
                .jarvisPadding(.vertical, .listRowVertical)
            }
            .jarvisDashboardSurface()
            JarvisProactiveInlineSettings(client: client, language: language, status: loadedStatus,
                sourceLine: sourceLine, onSaved: { Task { await settingsSaved() } }) {
                nextCheckCard(loadedStatus)
            }
            runsCard
        }
    }

    private var inboxCard: some View {
        JarvisInsightsCard(title: "Inbox") {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                Picker("Scope", selection: $inboxScope) {
                    Text("All").tag(JarvisInboxScope?.none)
                    Text("Work").tag(JarvisInboxScope?.some(.work))
                    Text("Personal").tag(JarvisInboxScope?.some(.personal))
                }
                .pickerStyle(.segmented)
                .accessibilityIdentifier("proactive.inbox.scope")
                switch inboxItems {
                case .loading:
                    JarvisInsightsStateView(kind: .loading, language: language, identifier: "proactive.inbox.loading")
                case .failed(let failure):
                    JarvisInsightsStateView(kind: .failure(failure), language: language, identifier: "proactive.inbox.error") {
                        Task { await loadInbox() }
                    }
                case .loaded(let items):
                    if items.isEmpty {
                        JarvisInsightsStateView(kind: .empty, emptyTitle: "No open Inbox items in this scope.", language: language,
                            identifier: "proactive.inbox.empty")
                    } else {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(items) { item in
                                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                                    JarvisThemeHStack(spacing: .small) {
                                        Text(item.title).font(.headline).fixedSize(horizontal: false, vertical: true)
                                        Spacer(minLength: 0)
                                        Text(item.scope.map { $0 == .work ? "Work" : "Personal" } ?? "Unscoped")
                                            .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                                    }
                                    if !item.excerpt.isEmpty {
                                        Text(item.excerpt).font(.subheadline).foregroundStyle(JarvisTextTone.secondary.style)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .jarvisListRow(separator: item.id != items.last?.id)
                            }
                        }
                        .accessibilityIdentifier("proactive.inbox.items")
                    }
                }
            }
        }
    }

    private func loadInbox() async {
        guard let notesClient else {
            inboxItems = .failed(.notConfigured)
            return
        }
        inboxItems = .loading
        do {
            inboxItems = .loaded(try await notesClient.inboxItems(scope: inboxScope))
        } catch {
            inboxItems = .failed(JarvisInsightsFailure(error))
        }
    }

    @ViewBuilder private func statusDataState(_ identifier: String) -> some View {
        switch status {
        case .loading:
            JarvisInsightsStateView(kind: .loading, language: language, identifier: "\(identifier).loading")
        case .failed(let failure):
            JarvisInsightsStateView(
                kind: .failure(failure),
                message: failureMessage(failure),
                language: language,
                identifier: "\(identifier).error"
            ) {
                if client == nil { onRetryConfiguration() }
                reloadToken += 1
            }
        case .loaded: EmptyView()
        }
    }

    private func failureMessage(_ failure: JarvisInsightsFailure) -> String? {
        switch failure {
        case .unavailable: text(.proactiveUnavailable)
        case .signInRequired: text(.proactiveSignIn)
        default: nil
        }
    }

    // MARK: Next check

    private func dateTime(_ date: Date) -> String {
        let sameDay = JarvisInsightsDates.dayKey(date) == JarvisInsightsDates.dayKey(now)
        return JarvisInsightsDates.format(date, language: language, dateStyle: sameDay ? .none : .short, timeStyle: .short)
    }

    private func sentence(_ status: JarvisProactiveStatus) -> String {
        switch JarvisProactiveLogic.statusLine(status) {
        case .checking:
            return text(.proactiveSentenceChecking)
        case .off:
            return text(.proactiveBackgroundOff)
        case .unavailable:
            return text(.proactiveUnavailable)
        case .quietHours(let next):
            guard let next else { return text(.proactiveSentenceQuietNoSlot) }
            return JarvisInsightsLocalization.format(.proactiveSentenceQuiet, language: language, dateTime(next))
        case .nextCheck(let date):
            return JarvisInsightsLocalization.format(.proactiveSentenceNext, language: language, dateTime(date))
        case .none:
            return text(.proactiveSentenceNone)
        }
    }

    private func lastCheckLine(_ status: JarvisProactiveStatus) -> String {
        guard let run = status.lastRun,
              let when = JarvisInsightsDates.parse(run.occurredAt) else { return text(.proactiveNoCheckYet) }
        let elapsed = JarvisInsightsDates.elapsed(from: when, now: now, language: language)
        var line = JarvisInsightsLocalization.format(.proactiveLastCheck, language: language, elapsed)
        if run.status == .done {
            line += " · " + findings(run.findingCount)
        } else {
            line += " · " + text(run.status.localizationKey)
        }
        return line
    }

    private func findings(_ count: Int) -> String {
        count == 1
            ? text(.proactiveFinding)
            : JarvisInsightsLocalization.format(.proactiveFindings, language: language, count)
    }

    private func nextCheckCard(_ loaded: JarvisProactiveStatus?) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisThemeHStack(spacing: .medium) {
                JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                    if let loaded {
                        Text(sentence(loaded))
                            .font(.subheadline.weight(.medium))
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("proactive.sentence")
                        Text(lastCheckLine(loaded))
                            .font(.caption)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("proactive.lastCheck")
                    } else { statusDataState("proactive") }
                }
                Spacer(minLength: 0)
                JarvisIconButton(
                    title: checkingNow ? text(.proactiveChecking) : text(.proactiveCheckNow),
                    systemImage: "arrow.clockwise",
                    identifier: "proactive.checkNow",
                    isBusy: checkingNow,
                    isDisabled: loaded.map { !JarvisProactiveLogic.canCheckNow($0) } ?? true
                ) {
                    Task { await checkNow() }
                }
                .accessibilityHint(statusAvailabilityText)
            }
            if let digest = loaded?.background?.lastDigest,
               let date = JarvisInsightsDates.parse(digest.at) {
                switch digest.outcome {
                case "digest sent outreach":
                    Text("Digest sent an update · \(dateTime(date))")
                        .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                case "digest chose silence":
                    Text("Digest reviewed changes and stayed quiet · \(dateTime(date))")
                        .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                case "digest outreach held":
                    Text("Digest reviewed changes. \(digest.reason ?? "Delivery was held.") · \(dateTime(date))")
                        .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                default: EmptyView()
                }
            }
            if let outreach = loaded?.background?.lastOutreach,
               let date = JarvisInsightsDates.parse(outreach.at),
               let label = outreachLabel(outreach) {
                Text("Latest proactive outreach · \(label) · \(dateTime(date))")
                    .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityIdentifier("proactive.lastOutreach")
            }
            if let reflection = loaded?.background?.lastReflection,
               let date = JarvisInsightsDates.parse(reflection.at) {
                Text(String(format: text(reflection.profileChanged ? .lastReflectionChanged : .lastReflection), dateTime(date)))
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityIdentifier("proactive.lastReflection")
            }
            if let loaded, case .quietHours = JarvisProactiveLogic.statusLine(loaded) {
                JarvisInsightsBadge(title: text(.proactiveQuietBanner), systemImage: "moon.zzz")
                    .accessibilityIdentifier("proactive.quiet")
            }
            if let checkMessage {
                Text(checkMessage == .started ? text(.proactiveCheckStarted) : text(.proactiveCheckFailed))
                    .font(.caption)
                    .foregroundStyle(checkMessage == .started ? Color.secondary : JarvisStatusRole.failure.color)
                    .accessibilityIdentifier("proactive.checkMessage")
            }
        }
        .accessibilityIdentifier("proactive.hero")
    }

    // MARK: Items

    private var itemsCard: some View {
        JarvisInsightsCard(title: text(.findingsTitle)) {
            JarvisSegmentedBar(
                title: text(.proactiveTabs),
                identifierPrefix: "proactive.tabs",
                items: [
                    JarvisTabItem(tag: Tab.open, title: text(.proactiveTabOpen)),
                    JarvisTabItem(tag: Tab.earlier, title: text(.proactiveTabEarlier)),
                ],
                selection: $tab
            )
            if actionFailed {
                JarvisInsightsBadge(
                    title: text(.proactiveActionFailed),
                    systemImage: "exclamationmark.triangle",
                    tint: .red
                )
                .accessibilityIdentifier("proactive.actionFailed")
            }
            if tab == .open {
                openList
            } else {
                earlierList
            }
        }
    }

    @ViewBuilder private var openList: some View {
        if !itemsLoaded, itemsFailure == nil {
            JarvisInsightsStateView(kind: .loading, language: language, identifier: "proactive.items.loading")
        } else if openItems.isEmpty, let itemsFailure {
            JarvisInsightsStateView(kind: .failure(itemsFailure), language: language, identifier: "proactive.items.error") {
                retryItems()
            }
        } else if openItems.isEmpty {
            JarvisInsightsStateView(
                kind: .empty,
                emptyTitle: text(.proactiveEmpty),
                language: language,
                identifier: "proactive.empty"
            )
        } else {
            VStack(alignment: .leading, spacing: 0) {
                let rows = openItems.filter { $0.id != notificationItem?.id }
                ForEach(rows.prefix(visibleOpenCount)) { item in itemRow(item, actionable: true) }
                if rows.count > visibleOpenCount {
                    let additional = min(5, rows.count - visibleOpenCount)
                    JarvisTextButton(title: JarvisInsightsLocalization.format(.showMore, language: language, additional),
                        identifier: "proactive.showMore") { visibleOpenCount += additional }
                        .jarvisListRow(separator: false)
                } else if visibleOpenCount > 3, rows.count > 3 {
                    JarvisTextButton(title: text(.showLess), identifier: "proactive.showLess") { visibleOpenCount = 3 }
                        .jarvisListRow(separator: false)
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("proactive.items")
        }
    }

    @ViewBuilder private var earlierList: some View {
        if let earlierFailure {
            JarvisInsightsStateView(kind: .failure(earlierFailure), language: language, identifier: "proactive.earlier.refreshFailed") {
                Task { await loadEarlierIfNeeded(force: true) }
            }
        }
        switch earlierItems {
        case .loading:
            JarvisInsightsStateView(kind: .loading, language: language, identifier: "proactive.earlier.loading")
        case .failed(let failure):
            JarvisInsightsStateView(kind: .failure(failure), language: language, identifier: "proactive.earlier.error") {
                earlierItems = .loading
                Task { await loadEarlierIfNeeded() }
            }
        case .loaded(let items):
            if items.isEmpty {
                JarvisInsightsStateView(
                    kind: .empty,
                    emptyTitle: text(.proactiveEmptyEarlier),
                    language: language,
                    identifier: "proactive.earlier.empty"
                )
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(items) { item in itemRow(item, actionable: false) }
                }
                .accessibilityIdentifier("proactive.earlier")
            }
        }
    }

    private func meta(_ item: JarvisProactiveItem, actionable: Bool) -> String {
        var parts: [String] = []
        if actionable, item.state == .new { parts.append(text(.proactiveNew)) }
        parts.append(text(item.urgency.localizationKey))
        if let category = item.category { parts.append(text(category.localizationKey)) }
        if let due = item.dueAt.flatMap(JarvisInsightsDates.parse) {
            parts.append(JarvisInsightsLocalization.format(.proactiveDue, language: language, dateTime(due)))
        }
        if !actionable, item.state == .snoozed, let until = item.snoozedUntil.flatMap(JarvisInsightsDates.parse) {
            parts.append(JarvisInsightsLocalization.format(.proactiveSnoozedUntil, language: language, dateTime(until)))
        }
        return parts.joined(separator: " · ")
    }

    private func urgencySymbol(_ urgency: JarvisProactiveUrgency) -> (name: String, tint: Color) {
        switch urgency {
        case .timeCritical: ("exclamationmark.circle.fill", JarvisPalette.shared.primaryColor)
        case .normal: ("circle", JarvisPalette.shared.secondaryColor)
        case .fyi: ("info.circle", JarvisPalette.shared.secondaryColor)
        }
    }

    private func outreachLabel(_ outreach: PiBrainStatus.OutreachStatus) -> String? {
        switch outreach.outcome {
        case "sent": "Sent an update"
        case "quiet": "Chose silence"
        case "held": "Delivery held. \(outreach.reason ?? "The update could not be sent.")"
        default: nil
        }
    }

    private func itemRow(_ item: JarvisProactiveItem, actionable: Bool) -> some View {
        let isExpanded = expandedID == item.id
        let symbol = urgencySymbol(item.urgency)
        let summary = meta(item, actionable: actionable)
        return VStack(alignment: .leading, spacing: 0) {
            Button {
                toggle(item, actionable: actionable)
            } label: {
                JarvisThemeHStack(alignment: .top, spacing: .listRowVertical) {
                    JarvisIcon(systemName: symbol.name)
                        .font(dynamicTypeSize.isAccessibilitySize ? .system(size: theme.spacing.xLarge) : .body)
                        .imageScale(dynamicTypeSize.isAccessibilitySize ? .small : .medium)
                        .foregroundStyle(symbol.tint)
                        .frame(width: theme.spacing.xLarge, height: theme.spacing.xLarge)
                        .accessibilityHidden(true)
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(item.title)
                            .font(.body)
                            .foregroundStyle(JarvisTextTone.primary.style)
                            .multilineTextAlignment(.leading)
                            .lineLimit(isExpanded || dynamicTypeSize.isAccessibilitySize ? nil : 2)
                        Text(summary)
                            .font(.caption)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .multilineTextAlignment(.leading)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                    }
                    Spacer(minLength: 8)
                    JarvisIcon(.chevronDown)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(JarvisTextTone.secondary.style)
                        .rotationEffect(.degrees(isExpanded ? 0 : -90))
                        .frame(height: Self.disclosureIndicatorHeight)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(item.title + ", " + summary)
            .accessibilityValue(isExpanded ? "1" : "0")
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("proactive.item.\(item.id)")
            if isExpanded {
                expanded(item, actionable: actionable)
                    .padding(.leading, theme.spacing.xLarge + theme.spacing.listRowVertical)
                    .jarvisPadding(.bottom, .listRowVertical)
            }
        }
        .jarvisSwipeRow(trailing: actionable ? [
            .init(id: "proactive.swipe.dismiss.\(item.id)", title: text(.proactiveDismiss), systemImage: "xmark") {
                Task { await perform(.dismiss, on: item) }
            },
        ] : [], isEnabled: !busyIDs.contains(item.id))
        .jarvisListRow()
    }

    private func expanded(_ item: JarvisProactiveItem, actionable: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(item.body)
                .font(.subheadline)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("proactive.body.\(item.id)")
            ForEach(Array(item.evidence.prefix(3).enumerated()), id: \.offset) { _, evidence in
                Text(evidence.label)
                    .font(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
                    .lineLimit(2)
            }
            if actionable {
                let added = item.todoAdded || addedTaskIDs.contains(item.id)
                let busy = busyIDs.contains(item.id)
                let useful = item.feedback == "useful"
                let fewer = item.fewerLikeThis == true
                let buttonSize = JarvisControlMetrics.iconButtonDiameter
                LazyVGrid(columns: [GridItem(.adaptive(minimum: buttonSize, maximum: buttonSize), spacing: 8)],
                          alignment: .leading, spacing: 8) {
                    JarvisIconButton(title: text(.proactiveUseful),
                                     systemImage: useful ? "hand.thumbsup.fill" : "hand.thumbsup",
                                     identifier: "proactive.useful.\(item.id)", isDisabled: busy, isSelected: useful) {
                        if !useful { Task { await perform(.useful, on: item) } }
                    }
                    JarvisIconButton(title: text(fewer ? .proactiveUndoFewer : .proactiveFewer),
                                     systemImage: fewer ? "hand.thumbsdown.fill" : "hand.thumbsdown",
                                     identifier: "proactive.fewer.\(item.id)", isDisabled: busy, isSelected: fewer) {
                        Task { await perform(.fewer(!fewer), on: item) }
                    }
                    JarvisIconButton(
                        title: added ? text(.proactiveTodoAdded) : text(.proactiveAddToTasks),
                        systemImage: added ? "checkmark.circle" : "checklist",
                        identifier: "proactive.addTask.\(item.id)",
                        isDisabled: added || busy
                    ) { Task { await addToTasks(item) } }
                    JarvisIconButton(
                        title: text(.proactiveSnooze),
                        systemImage: "moon.zzz",
                        identifier: "proactive.snooze.\(item.id)",
                        isDisabled: busy
                    ) {
                        Task {
                            await perform(.snooze(until: JarvisProactiveLogic.snoozeTimestamp(now: now)), on: item)
                        }
                    }
                    JarvisIconButton(
                        title: text(.proactiveDismiss),
                        systemImage: "xmark",
                        identifier: "proactive.dismiss.\(item.id)",
                        isDisabled: busy
                    ) { Task { await perform(.dismiss, on: item) } }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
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
            expandedID = value.id
            if value.state == .new { await perform(.seen, on: value) }
        } catch {
            if Task.isCancelled || pendingNotificationID != id { return }
            notificationRetryID = id
            notificationFailure = JarvisInsightsFailure(error)
        }
        if pendingNotificationID == id { pendingNotificationID = "" }
    }

    private func toggle(_ item: JarvisProactiveItem, actionable: Bool) {
        if expandedID == item.id {
            expandedID = nil
            return
        }
        expandedID = item.id
        if actionable, item.state == .new {
            Task { await perform(.seen, on: item) }
        }
    }

    private func perform(_ action: JarvisProactiveItemAction, on item: JarvisProactiveItem) async {
        guard let client, !busyIDs.contains(item.id) else { return }
        busyIDs.insert(item.id)
        defer { busyIDs.remove(item.id) }
        do {
            let updated = try await client.apply(action, to: item.id)
            await JarvisAppCache.invalidate(.proactive, scope: "items")
            switch action {
            case .seen, .fewer, .useful:
                if let index = openItems.firstIndex(where: { $0.id == item.id }) { openItems[index] = updated }
                if notificationItem?.id == item.id { notificationItem = updated }
            case .dismiss, .snooze:
                openItems.removeAll { $0.id == item.id }
                if notificationItem?.id == item.id { notificationItem = nil }
                if expandedID == item.id { expandedID = nil }
                earlierItems = .loading
            }
            actionFailed = false
        } catch {
            actionFailed = true
        }
    }

    private func addToTasks(_ item: JarvisProactiveItem) async {
        guard !busyIDs.contains(item.id) else { return }
        busyIDs.insert(item.id)
        defer { busyIDs.remove(item.id) }
        do {
            try await addTask(item)
            addedTaskIDs.insert(item.id)
            actionFailed = false
        } catch {
            actionFailed = true
        }
    }

    // MARK: Sources, budget and runs

    private func sourceLine(_ source: JarvisProactiveSourceStatus) -> String {
        let observed = source.observedAt.flatMap(JarvisInsightsDates.parse)
            .map { JarvisInsightsDates.elapsed(from: $0, now: now, language: language) }
        switch source.state {
        case "disabled":
            return text(.proactiveSourceOff)
        case "not_run":
            return text(.proactiveSourceNotRun)
        case "unavailable":
            return JarvisInsightsLocalization.format(
                .proactiveSourceUnavailable,
                language: language,
                text(JarvisProactiveLogic.sourceReason(source.reason))
            )
        case "stale":
            return observed.map { JarvisInsightsLocalization.format(.proactiveSourceStale, language: language, $0) }
                ?? text(.proactiveSourceStale).replacingOccurrences(of: "%@", with: "")
        case "ok":
            return observed.map { JarvisInsightsLocalization.format(.proactiveSourceRead, language: language, $0) }
                ?? text(.proactiveSourceReadRecently)
        default:
            return text(.proactiveReasonUnknown)
        }
    }

    private var runsCard: some View {
        JarvisInsightsDisclosure(title: text(.proactiveRecentChecks)) {
            if let failure = runsFailure {
                JarvisInsightsStateView(kind: .failure(failure), language: language, identifier: "proactive.runs.error") {
                    runsFailure = nil
                    Task { if let client { await loadRuns(client, force: true) } }
                }
            }
            if !runsLoaded, runsFailure == nil {
                JarvisInsightsStateView(kind: .loading, language: language, identifier: "proactive.runs.loading")
            } else if runsLoaded && runs.isEmpty {
                Text(text(.proactiveNoRuns))
                    .font(.subheadline)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            } else {
                VStack(spacing: 0) {
                    ForEach(runs.prefix(5)) { run in
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 8) {
                                Text(runTrigger(run))
                                    .font(.subheadline)
                                    .layoutPriority(1)
                                Spacer(minLength: 8)
                                Text(text(run.status.localizationKey))
                                    .font(.caption)
                                    .foregroundStyle(JarvisTextTone.secondary.style)
                            }
                            Text(runDetail(run))
                                .font(.caption)
                                .foregroundStyle(JarvisTextTone.secondary.style)
                                .lineLimit(2)
                        }
                        .jarvisPadding(.vertical, .compact)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityElement(children: .combine)
                    }
                }
                .accessibilityIdentifier("proactive.runs")
            }
        }
    }

    private func runTrigger(_ run: JarvisProactiveRun) -> String {
        switch run.trigger {
        case "manual": text(.proactiveRunManual)
        case "catchup": text(.proactiveRunCatchup)
        default: text(.proactiveRunScheduled)
        }
    }

    private func runDetail(_ run: JarvisProactiveRun) -> String {
        var parts: [String] = []
        if let when = JarvisInsightsDates.parse(run.occurredAt) {
            parts.append(JarvisInsightsDates.elapsed(from: when, now: now, language: language))
        }
        if run.status == .done { parts.append(findings(run.findingCount)) }
        return parts.joined(separator: " · ")
    }
}
