import JarvisCore
import SwiftUI

/// Status page in the approved iPhone design: Services, Vault mirror and Smoke checks tabs plus
/// Refresh in the bottom floating bar, passive freshness in the header, health strip, in-place
/// open service and smoke cards with structured facts, and jump from Smoke checks to Services.
struct JarvisStatusArea: View {
    @MainActor final class Memory {
        let scroll = JarvisPageScroll()
        fileprivate var tab = Tab.services
        var state = JarvisStatusViewState()
        var serviceID: String?
        var smokeID: String?
    }

    private let memory: Memory

    init(
        client: JarvisStatusClient?, language: JarvisAppLanguage,
        onRetryConfiguration: @escaping () -> Void, fixedNow: Date? = nil, memory: Memory? = nil
    ) {
        let memory = memory ?? Memory()
        self.client = client
        self.language = language
        self.onRetryConfiguration = onRetryConfiguration
        self.fixedNow = fixedNow
        self.memory = memory
        _tab = State(initialValue: memory.tab)
        _state = State(initialValue: client == nil ? JarvisStatusViewState() : memory.state)
        _expandedServiceID = State(initialValue: memory.serviceID)
        _expandedSmokeID = State(initialValue: memory.smokeID)
    }
    let client: JarvisStatusClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    /// A fixed clock for fixtures; `nil` follows the real time and re-checks staleness every 30 seconds.
    var fixedNow: Date?

    fileprivate enum Tab: String, CaseIterable, Identifiable {
        case services
        case vaultMirror
        case smoke

        var id: String { rawValue }
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase

    @State private var tab: Tab = .services
    @State private var state = JarvisStatusViewState()
    @State private var expandedServiceID: String?
    @State private var expandedSmokeID: String?
    @State private var reloadToken = 0
    @State private var handledRetry = 0
    @State private var activeRead: UUID?
    @State private var tick = Date()

    private var now: Date { fixedNow ?? tick }

    private var isInitialLoading: Bool {
        state.snapshot == nil && state.failure == nil
    }

    private var isSnapshotStale: Bool {
        guard let snapshot = state.snapshot else { return false }
        return JarvisStatusLogic.isStale(checkedAt: snapshot.checkedAt, now: now)
    }

    private var isStaleDisplay: Bool {
        state.snapshot != nil && (state.failure != nil || isSnapshotStale)
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                // The status is passive information beside the title (`info`), never an action in a bottom bar (#2455).
                JarvisPageHeader(
                    title: JarvisDestination.status.localizedTitle(language: language),
                    language: language,
                    info: { headerFreshness }
                )
            },
            content: {
                ScrollView {
                    JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                        if client == nil {
                            JarvisPanel {
                                JarvisFailureNotice(
                                    title: text(.notConfigured),
                                    message: text(.statusSignIn),
                                    actionTitle: text(.retry),
                                    action: onRetryConfiguration
                                )
                            }
                            .accessibilityIdentifier("status.unconfigured")
                        } else if isInitialLoading {
                            loadingSkeleton.jarvisTypeBoundary()
                        } else if let snapshot = state.snapshot {
                            // Each section is its own type (#2454): as one type this page was larger than the ones that
                            // overflowed the phone's main-thread stack.
                            topBanners(snapshot).jarvisTypeBoundary()
                            switch tab {
                            case .services:
                                servicesBody(snapshot).jarvisTypeBoundary()
                            case .vaultMirror:
                                vaultMirrorBody(snapshot).jarvisTypeBoundary()
                            case .smoke:
                                smokeBody(snapshot).jarvisTypeBoundary()
                            }
                        } else if let failure = state.failure {
                            JarvisPanel {
                                JarvisFailureNotice(
                                    title: failureTitle(failure),
                                    message: text(failure.localizationKey),
                                    actionTitle: canRetry(failure) ? text(.retry) : nil,
                                    action: canRetry(failure) ? { reloadToken += 1 } : nil
                                )
                            }
                            .accessibilityIdentifier("status.error")
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.top, .xSmall)
                    .jarvisPadding(.bottom, .large)
                }
                .accessibilityIdentifier("status.scroll")
                .jarvisRememberScroll(memory.scroll, key: tab.rawValue, ready: state.snapshot != nil)
                .refreshable {
                    await refresh(force: true)
                }
            },
            footer: {
                floatingBar
            }
        )
        .task(id: scenePhase == .background ? nil : reloadToken) {
            guard scenePhase != .background else { return }
            let retry = reloadToken != handledRetry
            handledRetry = reloadToken
            await refresh(force: retry)
        }
        .task(id: scenePhase == .background) {
            guard scenePhase != .background else { return }
            await keepClockFresh()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { activeRead = nil }
        }
        .onDisappear {
            activeRead = nil
            memory.tab = tab
            memory.state = state
            memory.serviceID = expandedServiceID
            memory.smokeID = expandedSmokeID
        }
    }

    // MARK: Header & floating bar

    @ViewBuilder
    private var headerFreshness: some View {
        if client == nil || isInitialLoading {
            EmptyView()
        } else if let failure = state.failure {
            JarvisFreshness(
                state: failure == .offline || failure == .timedOut ? .stale : .failed,
                text: failure == .offline || failure == .timedOut
                    ? text(.statusOfflineShort)
                    : text(.statusErrorShort)
            )
        } else if let snapshot = state.snapshot {
            let time = JarvisInsightsDates.parse(snapshot.checkedAt).map(shortTime) ?? ""
            if isSnapshotStale {
                JarvisFreshness(
                    state: .stale,
                    text: time.isEmpty ? text(.statusStale) : formatted(.statusStaleAt, time)
                )
            } else {
                JarvisFreshness(
                    state: .live,
                    text: time.isEmpty ? text(.statusLive) : formatted(.statusChecked, time)
                )
            }
        }
    }

    private var floatingBar: some View {
        JarvisFloatingBar(isHug: true) {
            JarvisFloatingBarTabs(
                title: JarvisDestination.status.localizedTitle(language: language),
                items: [
                    JarvisTabItem(tag: Tab.services, title: text(.statusTabServices)),
                    JarvisTabItem(tag: Tab.vaultMirror, title: text(.statusMirror)),
                    JarvisTabItem(tag: Tab.smoke, title: text(.statusTabSmoke)),
                ],
                selection: $tab,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            JarvisFloatingBarButton(
                title: text(.refresh),
                systemImage: "arrow.clockwise",
                isDisabled: state.isLoading || client == nil,
                identifier: "status.refresh"
            ) {
                reloadToken += 1
            }
        }
        .jarvisPadding(.bottom, .small)
    }

    // MARK: Banners & loading

    @ViewBuilder
    private func topBanners(_ snapshot: JarvisStatusSnapshot) -> some View {
        if let failure = state.failure {
            JarvisStatusBanner(
                systemImage: failure == .offline || failure == .timedOut ? "wifi.slash" : "exclamationmark.triangle",
                title: failureTitle(failure),
                message: text(.refreshFailedShowingSaved),
                isBad: failure != .offline && failure != .timedOut,
                actionTitle: canRetry(failure) ? text(.retry) : nil,
                action: canRetry(failure) ? { reloadToken += 1 } : nil
            )
            .accessibilityIdentifier("status.refreshFailed")
        } else if isSnapshotStale {
            let elapsed = JarvisInsightsDates.parse(snapshot.checkedAt)
                .map { JarvisInsightsDates.elapsed(from: $0, now: now, language: language) }
            JarvisStatusBanner(
                systemImage: "clock",
                title: text(.statusStaleBannerTitle),
                message: elapsed.map { formatted(.statusStaleBannerDetail, $0) } ?? text(.statusStaleBannerFallback),
                actionTitle: text(.refresh),
                action: { reloadToken += 1 }
            )
        }
    }

    private var loadingSkeleton: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                    JarvisSkeletonLine(width: theme.spacing.large * 7)
                    JarvisSkeletonLine()
                }
            }
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine()
                    JarvisSkeletonLine()
                    JarvisSkeletonLine(width: theme.spacing.large * 9)
                }
            }
        }
        .accessibilityIdentifier("status.loading")
    }

    // MARK: Services tab

    private func servicesBody(_ snapshot: JarvisStatusSnapshot) -> some View {
        let ordered = JarvisStatusLogic.ordered(snapshot.entries, now: now)
        let attention = ordered.filter { JarvisStatusLogic.displayStatus(for: $0, now: now) != .ok }
        let healthy = ordered.filter { JarvisStatusLogic.displayStatus(for: $0, now: now) == .ok }

        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            heroPanel(snapshot, ordered: ordered)
            if ordered.isEmpty {
                JarvisPanel {
                    JarvisEmptyState(
                        title: text(.statusNoServicesReported),
                        message: text(.statusNoChecksMessage)
                    )
                }
            } else {
                if !attention.isEmpty {
                    let hasDown = attention.contains { JarvisStatusLogic.displayStatus(for: $0, now: now) == .down }
                    serviceGroup(title: text(.statusNeedsAttention), entries: attention, isLate: hasDown)
                }
                if !healthy.isEmpty {
                    serviceGroup(title: text(.statusHealthy), entries: healthy, isLate: false)
                }
            }
        }
        .jarvisStale(isStaleDisplay)
    }

    private func heroPanel(_ snapshot: JarvisStatusSnapshot, ordered: [JarvisStatusEntry]) -> some View {
        let palette = design.palette
        let issueCount = JarvisStatusLogic.issueCount(snapshot.entries, now: now)
        let healthyCount = JarvisStatusLogic.healthyCount(snapshot.entries, now: now)
        let headline: String
        if ordered.isEmpty {
            headline = text(.statusNoChecksTitle)
        } else if issueCount == 0 && healthyCount == ordered.count {
            headline = formatted(.statusAllHealthy, ordered.count)
        } else if issueCount > 0 {
            headline = issueCount == 1
                ? formatted(.statusOneNeedsAttention, ordered.count)
                : formatted(.statusManyNeedAttention, issueCount, ordered.count)
        } else {
            headline = formatted(.statusServicesSummary, healthyCount, ordered.count)
        }

        let checkedText = JarvisInsightsDates.parse(snapshot.checkedAt).map { date in
            formatted(
                .statusCheckedAtDetail,
                JarvisInsightsDates.elapsed(from: date, now: now, language: language),
                shortTime(date)
            )
        } ?? text(.statusCheckedRecently)

        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                Text(headline)
                    .jarvisType(.numLG)
                    .foregroundStyle(palette.ink)
                Text(checkedText)
                    .jarvisType(.caption)
                    .foregroundStyle(palette.inkMuted)
                if !ordered.isEmpty {
                    JarvisStatusStrip(segments: ordered.map { entry in
                        dotTone(JarvisStatusLogic.displayStatus(for: entry, now: now))
                    })
                }
            }
        }
        .accessibilityIdentifier("status.hero")
    }

    private func serviceGroup(title: String, entries: [JarvisStatusEntry], isLate: Bool) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .small) {
            JarvisGroupHeading(title: title, count: entries.count, isLate: isLate)
            let chunks = splitAroundExpanded(entries: entries, expandedID: expandedServiceID)
            ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                switch chunk {
                case .rows(let groupRows):
                    JarvisPanel(isFlush: true) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(groupRows.enumerated()), id: \.element.id) { index, entry in
                                serviceRow(entry, showsTopDivider: index > 0)
                            }
                        }
                    }
                case .expanded(let entry):
                    openServiceCard(entry)
                }
            }
        }
    }

    private func serviceRow(_ entry: JarvisStatusEntry, showsTopDivider: Bool) -> some View {
        let display = JarvisStatusLogic.displayStatus(for: entry, now: now)
        let reasonText = reasonDescription(for: entry)
        let note = reasonText ?? (display == .ok ? nil : text(display.localizationKey))
        let checked = JarvisInsightsDates.parse(entry.checkedAt).map(shortTime) ?? "—"
        return JarvisOpsRow(
            title: serviceTitle(entry),
            note: note,
            trailing: display == .ok ? checked : text(display.localizationKey),
            isTrailingMono: display == .ok,
            dot: dotTone(display),
            showsChevron: true,
            showsTopDivider: showsTopDivider,
            identifier: "status.entry.\(entry.id)"
        ) {
            expandedServiceID = entry.id
        }
    }

    private func openServiceCard(_ entry: JarvisStatusEntry) -> some View {
        let palette = design.palette
        let display = JarvisStatusLogic.displayStatus(for: entry, now: now)
        let facts = JarvisStatusLogic.facts(for: entry)
        let checked = JarvisInsightsDates.parse(entry.checkedAt).map(shortTime)

        return JarvisOpsOpenCard(
            title: serviceTitle(entry),
            subtitle: text(display.localizationKey),
            leadingDot: dotTone(display),
            trailingMeta: checked,
            closeTitle: text(.closeSheet),
            closeIdentifier: "status.entry.\(entry.id).close",
            onClose: { expandedServiceID = nil }
        ) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if let reason = reasonDescription(for: entry) {
                    Text(reason)
                        .jarvisType(.bodySmall)
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !facts.isEmpty {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(facts.enumerated()), id: \.element.id) { index, fact in
                            JarvisKeyValueRow(
                                label: fact.label,
                                value: fact.value,
                                isMono: fact.isMono,
                                showsTopDivider: index > 0
                            )
                        }
                    }
                }
                JarvisLabelledButton(
                    title: text(.statusCheckAgain),
                    systemImage: "arrow.clockwise",
                    identifier: "status.entry.\(entry.id).recheck",
                    isBusy: state.isLoading,
                    isDisabled: state.isLoading,
                    isFullWidth: true
                ) {
                    reloadToken += 1
                }
            }
        }
    }

    // MARK: Vault mirror tab

    @ViewBuilder
    private func vaultMirrorBody(_ snapshot: JarvisStatusSnapshot) -> some View {
        if let mirror = snapshot.vaultMirror {
            let displayState = mirror.displayState(now: now)
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                JarvisPanel(title: text(.statusMirrorState)) {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisStatusMark(
                            kind: statusKind(displayState.tone),
                            title: text(displayState.localizationKey)
                        )
                        VStack(alignment: .leading, spacing: 0) {
                            if let lastSuccess = mirror.lastSuccessAt.flatMap(JarvisInsightsDates.parse) {
                                JarvisKeyValueRow(
                                    label: text(.statusMirrorLastSuccessLabel),
                                    value: "\(JarvisInsightsDates.elapsed(from: lastSuccess, now: now, language: language)) · \(shortTime(lastSuccess))",
                                    isMono: true
                                )
                            }
                            if let lastRun = mirror.lastRunAt.flatMap(JarvisInsightsDates.parse) {
                                JarvisKeyValueRow(
                                    label: text(.statusMirrorLastRunLabel),
                                    value: shortTime(lastRun),
                                    isMono: true,
                                    showsTopDivider: mirror.lastSuccessAt != nil
                                )
                            }
                            if let writeBack = mirror.writeBack, !writeBack.isEmpty {
                                JarvisKeyValueRow(
                                    label: text(.statusMirrorWriteBack),
                                    value: JarvisStatusLogic.readable(writeBack),
                                    showsTopDivider: mirror.lastSuccessAt != nil || mirror.lastRunAt != nil
                                )
                            }
                            if let outcome = mirror.outcome, !outcome.isEmpty {
                                JarvisKeyValueRow(
                                    label: text(.statusMirrorLastOutcome),
                                    value: JarvisStatusLogic.readable(outcome),
                                    showsTopDivider: true
                                )
                            }
                            if let reason = mirror.reason ?? mirror.readReason, !reason.isEmpty {
                                JarvisKeyValueRow(
                                    label: text(.statusMirrorReason),
                                    value: JarvisStatusLogic.readable(reason),
                                    showsTopDivider: true
                                )
                            }
                        }
                    }
                }
                .accessibilityIdentifier("status.vaultMirror")

                if let counts = mirror.counts {
                    JarvisPanel(title: text(.statusMirrorCounts)) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(counts.rows.enumerated()), id: \.offset) { index, row in
                                let tone: JarvisStatusDot.Tone? = countTone(key: row.0, count: row.1)
                                JarvisKeyValueRow(
                                    label: text(row.0),
                                    value: "\(row.1)",
                                    isMono: true,
                                    tone: tone,
                                    showsTopDivider: index > 0
                                )
                            }
                        }
                    }
                }

                let mirrorChanges = mirrorChangeRows(mirror)
                let guards = mirror.guardReasons ?? []
                if !mirrorChanges.isEmpty || !guards.isEmpty {
                    JarvisPanel(title: text(.statusMirrorSyncDetails)) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(mirrorChanges.enumerated()), id: \.offset) { index, row in
                                JarvisKeyValueRow(
                                    label: row.0,
                                    value: row.1,
                                    isMono: true,
                                    showsTopDivider: index > 0
                                )
                            }
                            if !guards.isEmpty {
                                JarvisKeyValueRow(
                                    label: text(.statusMirrorActiveGuards),
                                    value: guards.map(JarvisStatusLogic.readable).joined(separator: ", "),
                                    tone: .warn,
                                    showsTopDivider: !mirrorChanges.isEmpty
                                )
                            }
                        }
                    }
                }

                let conflicts = mirror.visibleConflictPaths
                if !conflicts.isEmpty {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisGroupHeading(
                            title: text(.statusMirrorConflicts),
                            count: mirror.conflictPaths?.count ?? conflicts.count,
                            isLate: true
                        )
                        JarvisPanel {
                            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                                ForEach(conflicts, id: \.self) { path in
                                    Text(path)
                                        .jarvisType(.code)
                                        .foregroundStyle(design.palette.ink)
                                        .fixedSize(horizontal: false, vertical: true)
                                }
                            }
                        }
                    }
                }
            }
            .jarvisStale(isStaleDisplay)
        } else {
            JarvisPanel {
                JarvisEmptyState(
                    title: text(.statusMirrorNotSetUp),
                    message: text(.statusMirrorNoDataMessage)
                )
            }
            .jarvisStale(isStaleDisplay)
        }
    }

    // MARK: Smoke checks tab

    private func smokeBody(_ snapshot: JarvisStatusSnapshot) -> some View {
        let palette = design.palette
        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if let smoke = snapshot.smoke, !smoke.entries.isEmpty {
                JarvisPanel {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        Text(formatted(.statusSmokePassing, smoke.okCount, smoke.entries.count))
                            .jarvisType(.numLG)
                            .foregroundStyle(palette.ink)
                        if let checked = JarvisInsightsDates.parse(smoke.checkedAt) {
                            Text(formatted(
                                .statusCheckedAtDetail,
                                JarvisInsightsDates.elapsed(from: checked, now: now, language: language),
                                shortTime(checked)
                            ))
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                        JarvisStatusStrip(segments: smoke.entries.map { dotTone($0.status) })
                    }
                }
                .accessibilityIdentifier("status.smoke")

                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisGroupHeading(title: text(.statusTabSmoke), count: smoke.entries.count)
                    let chunks = splitAroundExpanded(entries: smoke.entries, expandedID: expandedSmokeID)
                    ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                        switch chunk {
                        case .rows(let groupRows):
                            JarvisPanel(isFlush: true) {
                                VStack(alignment: .leading, spacing: 0) {
                                    ForEach(Array(groupRows.enumerated()), id: \.element.id) { index, entry in
                                        smokeRow(entry, showsTopDivider: index > 0)
                                    }
                                }
                            }
                        case .expanded(let entry):
                            openSmokeCard(entry, snapshot: snapshot)
                        }
                    }
                }
            } else {
                JarvisPanel {
                    JarvisEmptyState(
                        title: text(.statusSmokeNone),
                        message: text(.statusSmokeNoDataMessage)
                    )
                }
            }

            if let deployed = JarvisStatusLogic.deployedRevision(in: snapshot) {
                JarvisPanel(title: text(.statusDeployed)) {
                    VStack(alignment: .leading, spacing: 0) {
                        JarvisKeyValueRow(label: text(.statusDeployedCommit), value: deployed.commit, isMono: true)
                        if let checked = JarvisInsightsDates.parse(deployed.checkedAt) {
                            JarvisKeyValueRow(
                                label: text(.statusDeployedChecked),
                                value: shortTime(checked),
                                isMono: true,
                                showsTopDivider: true
                            )
                        }
                    }
                }
            }
        }
        .jarvisStale(isStaleDisplay)
    }

    private func smokeRow(_ entry: JarvisStatusSmokeEntry, showsTopDivider: Bool) -> some View {
        let checked = JarvisInsightsDates.parse(entry.checkedAt).map(shortTime) ?? "—"
        return JarvisOpsRow(
            title: JarvisStatusLogic.readable(entry.id),
            note: entry.reason.map(JarvisStatusLogic.readable),
            trailing: entry.status == .ok ? checked : text(entry.status.localizationKey),
            isTrailingMono: entry.status == .ok,
            dot: dotTone(entry.status),
            showsChevron: true,
            showsTopDivider: showsTopDivider,
            identifier: "status.smoke.\(entry.id)"
        ) {
            expandedSmokeID = entry.id
        }
    }

    private func openSmokeCard(_ entry: JarvisStatusSmokeEntry, snapshot: JarvisStatusSnapshot) -> some View {
        let checked = JarvisInsightsDates.parse(entry.checkedAt).map(shortTime)
        let linkedServiceID = JarvisStatusLogic.serviceID(forSmokeID: entry.id)
        let linkedEntry = linkedServiceID.flatMap { id in snapshot.entries.first { $0.id == id } }

        return JarvisOpsOpenCard(
            title: JarvisStatusLogic.readable(entry.id),
            subtitle: text(entry.status.localizationKey),
            leadingDot: dotTone(entry.status),
            trailingMeta: checked,
            closeTitle: text(.closeSheet),
            closeIdentifier: "status.smoke.\(entry.id).close",
            onClose: { expandedSmokeID = nil }
        ) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if let reason = entry.reason, !reason.isEmpty {
                    Text(JarvisStatusLogic.readable(reason))
                        .jarvisType(.bodySmall)
                        .foregroundStyle(design.palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let linkedEntry {
                    JarvisLabelledButton(
                        title: formatted(.statusOpenInServices, serviceTitle(linkedEntry)),
                        systemImage: "arrow.right",
                        identifier: "status.smoke.\(entry.id).openService",
                        isFullWidth: true
                    ) {
                        expandedServiceID = linkedEntry.id
                        expandedSmokeID = nil
                        tab = .services
                    }
                }
            }
        }
    }

    // MARK: Data loading

    private func refresh(force: Bool = false) async {
        guard activeRead == nil, !Task.isCancelled, scenePhase != .background else { return }
        let request = UUID()
        activeRead = request
        defer { if activeRead == request { activeRead = nil } }
        guard let client else {
            state = JarvisStatusViewState(snapshot: state.snapshot, failure: .notConfigured, isLoading: false)
            return
        }
        state.begin()
        let repository: JarvisRepository<JarvisStatusSnapshot> = await JarvisAppCache.repository(.status) { _ in
            .modified(try await client.snapshot(), validator: nil)
        }
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, activeRead == request else { return }
            switch update {
            case .cached(let snapshot, _):
                tick = Date()
                state.succeeded(snapshot)
                state.begin()
            case .fresh(let snapshot):
                tick = Date()
                state.succeeded(snapshot)
            case .refreshing:
                break
            case .failed(let error, _):
                state.failed(error)
            }
        }
    }

    private func keepClockFresh() async {
        guard fixedNow == nil else { return }
        while !Task.isCancelled {
            try? await Task.sleep(for: .seconds(30))
            if Task.isCancelled { return }
            tick = Date()
        }
    }

    // MARK: Helpers

    private enum ExpandedChunk<Item: Identifiable> {
        case rows([Item])
        case expanded(Item)
    }

    private func splitAroundExpanded<Item: Identifiable>(
        entries: [Item],
        expandedID: Item.ID?
    ) -> [ExpandedChunk<Item>] {
        guard let expandedID, let index = entries.firstIndex(where: { $0.id == expandedID }) else {
            return entries.isEmpty ? [] : [.rows(entries)]
        }
        var chunks: [ExpandedChunk<Item>] = []
        if index > 0 {
            chunks.append(.rows(Array(entries[..<index])))
        }
        chunks.append(.expanded(entries[index]))
        let next = entries.index(after: index)
        if next < entries.endIndex {
            chunks.append(.rows(Array(entries[next...])))
        }
        return chunks
    }

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private func formatted(_ key: JarvisInsightsLocalizationKey, _ args: CVarArg...) -> String {
        String(format: text(key), locale: language.locale, arguments: args)
    }

    private func shortTime(_ date: Date) -> String {
        JarvisInsightsDates.format(date, language: language, dateStyle: .none, timeStyle: .short)
    }

    private func serviceTitle(_ entry: JarvisStatusEntry) -> String {
        if let check = entry.check {
            return text(check.localizationKey)
        }
        return JarvisStatusLogic.readable(entry.id)
    }

    private func reasonDescription(for entry: JarvisStatusEntry) -> String? {
        guard let reason = JarvisStatusLogic.reason(for: entry, now: now) else { return nil }
        switch reason {
        case .key(let key): return text(key)
        case .text(let detail): return detail
        }
    }

    private func dotTone(_ status: JarvisStatusValue) -> JarvisStatusDot.Tone {
        switch status {
        case .ok: .ok
        case .degraded: .warn
        case .down: .bad
        case .unknown: .neutral
        }
    }

    private func statusKind(_ status: JarvisStatusValue) -> JarvisStatusKind {
        switch status {
        case .ok: .positive
        case .degraded: .caution
        case .down: .critical
        case .unknown: .neutral
        }
    }

    private func countTone(key: JarvisInsightsLocalizationKey, count: Int) -> JarvisStatusDot.Tone? {
        guard count > 0 else { return nil }
        switch key {
        case .statusMirrorConflicts, .statusMirrorCredentialMatches, .statusMirrorConsecutiveFailures:
            return .bad
        case .statusMirrorPendingWriteBack:
            return .warn
        default:
            return nil
        }
    }

    private func mirrorChangeRows(_ mirror: JarvisVaultMirror) -> [(String, String)] {
        var rows: [(String, String)] = []
        if let v = mirror.changedOnGitHub, v > 0 { rows.append((text(.statusMirrorChangedGitHub), "\(v)")) }
        if let v = mirror.changedOnObsidian, v > 0 { rows.append((text(.statusMirrorChangedObsidian), "\(v)")) }
        if let v = mirror.deletedOnGitHub, v > 0 { rows.append((text(.statusMirrorDeletedGitHub), "\(v)")) }
        if let v = mirror.deletedOnObsidian, v > 0 { rows.append((text(.statusMirrorDeletedObsidian), "\(v)")) }
        if let v = mirror.deferredOnGitHub, v > 0 { rows.append((text(.statusMirrorDeferredGitHub), "\(v)")) }
        if let v = mirror.deferredOnObsidian, v > 0 { rows.append((text(.statusMirrorDeferredObsidian), "\(v)")) }
        return rows
    }

    private func failureTitle(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .offline, .timedOut: text(.statusOfflineShort)
        case .signInRequired: text(.signInNeeded)
        case .unavailable, .notConfigured: text(.unavailable)
        default: text(.statusLoadFailed)
        }
    }

    private func canRetry(_ failure: JarvisInsightsFailure) -> Bool {
        failure != .signInRequired && failure != .unavailable
    }
}
