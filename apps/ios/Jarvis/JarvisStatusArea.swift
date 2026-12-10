import JarvisCore
import SwiftUI

/// Status page in the approved iPhone design: Services, Vault mirror and Smoke checks tabs plus
/// Refresh in the bottom floating bar, passive freshness in the header, health strip, in-place
/// open service and smoke cards with structured facts, and jump from Smoke checks to Services.
struct JarvisStatusArea: View {
    let client: JarvisStatusClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    /// A fixed clock for fixtures; `nil` follows the real time and re-checks staleness every 30 seconds.
    var fixedNow: Date?

    private enum Tab: String, CaseIterable, Identifiable {
        case services
        case vaultMirror
        case smoke

        var id: String { rawValue }
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    @State private var tab: Tab = .services
    @State private var state = JarvisStatusViewState()
    @State private var expandedServiceID: String?
    @State private var expandedSmokeID: String?
    @State private var reloadToken = 0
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
                JarvisPageHeader(
                    title: JarvisDestination.status.localizedTitle(language: language),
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
                                    message: "Sign in and connect Jarvis to load Status.",
                                    actionTitle: text(.retry),
                                    action: onRetryConfiguration
                                )
                            }
                            .accessibilityIdentifier("status.unconfigured")
                        } else if isInitialLoading {
                            loadingSkeleton
                        } else if let snapshot = state.snapshot {
                            topBanners(snapshot)
                            switch tab {
                            case .services:
                                servicesBody(snapshot)
                            case .vaultMirror:
                                vaultMirrorBody(snapshot)
                            case .smoke:
                                smokeBody(snapshot)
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
                .refreshable {
                    await refresh(force: true)
                }
            },
            footer: {
                floatingBar
            }
        )
        .task(id: reloadToken) {
            await refresh(force: reloadToken > 0)
        }
        .task {
            await keepClockFresh()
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
                text: failure == .offline || failure == .timedOut ? "Offline" : "Error"
            )
        } else if let snapshot = state.snapshot {
            let time = JarvisInsightsDates.parse(snapshot.checkedAt).map(shortTime) ?? ""
            if isSnapshotStale {
                JarvisFreshness(state: .stale, text: time.isEmpty ? "Stale" : "Stale · \(time)")
            } else {
                JarvisFreshness(state: .live, text: time.isEmpty ? "Live" : "Checked \(time)")
            }
        }
    }

    private var floatingBar: some View {
        JarvisFloatingBar(isHug: true) {
            JarvisFloatingBarTabs(
                title: JarvisDestination.status.localizedTitle(language: language),
                items: [
                    JarvisTabItem(tag: Tab.services, title: "Services"),
                    JarvisTabItem(tag: Tab.vaultMirror, title: "Vault mirror"),
                    JarvisTabItem(tag: Tab.smoke, title: "Smoke checks"),
                ],
                selection: $tab,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            JarvisFloatingBarButton(
                title: "Refresh",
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
                title: "Status check is stale",
                message: elapsed.map { "Last updated \($0)." },
                actionTitle: "Refresh",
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
                        title: "No services reported",
                        message: "The backend returned no service checks in this snapshot."
                    )
                }
            } else {
                if !attention.isEmpty {
                    let hasDown = attention.contains { JarvisStatusLogic.displayStatus(for: $0, now: now) == .down }
                    serviceGroup(title: "Needs attention", entries: attention, isLate: hasDown)
                }
                if !healthy.isEmpty {
                    serviceGroup(title: "Healthy", entries: healthy, isLate: false)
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
            headline = "No checks"
        } else if issueCount == 0 && healthyCount == ordered.count {
            headline = "All \(ordered.count) healthy"
        } else if issueCount > 0 {
            headline = issueCount == 1
                ? "1 of \(ordered.count) needs attention"
                : "\(issueCount) of \(ordered.count) need attention"
        } else {
            headline = "\(healthyCount) of \(ordered.count) healthy"
        }

        let checkedText = JarvisInsightsDates.parse(snapshot.checkedAt).map { date in
            "Checked \(JarvisInsightsDates.elapsed(from: date, now: now, language: language)) · \(shortTime(date))"
        } ?? "Checked recently"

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
                    title: "Check again",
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
                JarvisPanel(title: "Mirror state") {
                    JarvisThemeVStack(alignment: .leading, spacing: .small) {
                        JarvisStatusMark(
                            kind: statusKind(displayState.tone),
                            title: text(displayState.localizationKey)
                        )
                        VStack(alignment: .leading, spacing: 0) {
                            if let lastSuccess = mirror.lastSuccessAt.flatMap(JarvisInsightsDates.parse) {
                                JarvisKeyValueRow(
                                    label: "Last success",
                                    value: "\(JarvisInsightsDates.elapsed(from: lastSuccess, now: now, language: language)) · \(shortTime(lastSuccess))",
                                    isMono: true
                                )
                            }
                            if let lastRun = mirror.lastRunAt.flatMap(JarvisInsightsDates.parse) {
                                JarvisKeyValueRow(
                                    label: "Last run",
                                    value: shortTime(lastRun),
                                    isMono: true,
                                    showsTopDivider: mirror.lastSuccessAt != nil
                                )
                            }
                            if let writeBack = mirror.writeBack, !writeBack.isEmpty {
                                JarvisKeyValueRow(
                                    label: "Write-back",
                                    value: JarvisStatusLogic.readable(writeBack),
                                    showsTopDivider: mirror.lastSuccessAt != nil || mirror.lastRunAt != nil
                                )
                            }
                            if let outcome = mirror.outcome, !outcome.isEmpty {
                                JarvisKeyValueRow(
                                    label: "Outcome",
                                    value: JarvisStatusLogic.readable(outcome),
                                    showsTopDivider: true
                                )
                            }
                            if let reason = mirror.reason ?? mirror.readReason, !reason.isEmpty {
                                JarvisKeyValueRow(
                                    label: "Reason",
                                    value: JarvisStatusLogic.readable(reason),
                                    showsTopDivider: true
                                )
                            }
                        }
                    }
                }
                .accessibilityIdentifier("status.vaultMirror")

                if let counts = mirror.counts {
                    JarvisPanel(title: "Counts") {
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
                    JarvisPanel(title: "Sync details") {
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
                                    label: "Guards",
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
                        JarvisGroupHeading(title: "Conflicts", count: mirror.conflictPaths?.count ?? conflicts.count, isLate: true)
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
                    title: "Vault mirror is not reported",
                    message: "The backend did not include vault mirror status in this check."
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
                        Text("\(smoke.okCount) of \(smoke.entries.count) passing")
                            .jarvisType(.numLG)
                            .foregroundStyle(palette.ink)
                        if let checked = JarvisInsightsDates.parse(smoke.checkedAt) {
                            Text("Checked \(JarvisInsightsDates.elapsed(from: checked, now: now, language: language)) · \(shortTime(checked))")
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkMuted)
                        }
                        JarvisStatusStrip(segments: smoke.entries.map { dotTone($0.status) })
                    }
                }
                .accessibilityIdentifier("status.smoke")

                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisGroupHeading(title: "Smoke checks", count: smoke.entries.count)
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
                        title: "No smoke checks yet",
                        message: "Smoke check results appear here after the next scheduled run."
                    )
                }
            }

            if let deployed = JarvisStatusLogic.deployedRevision(in: snapshot) {
                JarvisPanel(title: "Deployed") {
                    VStack(alignment: .leading, spacing: 0) {
                        JarvisKeyValueRow(label: "Commit", value: deployed.commit, isMono: true)
                        if let checked = JarvisInsightsDates.parse(deployed.checkedAt) {
                            JarvisKeyValueRow(
                                label: "Checked",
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
                        title: "Open \(serviceTitle(linkedEntry)) in Services",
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
        guard let client else {
            state = JarvisStatusViewState(snapshot: state.snapshot, failure: .notConfigured, isLoading: false)
            return
        }
        state.begin()
        let repository: JarvisRepository<JarvisStatusSnapshot> = await JarvisAppCache.repository(.status) { _ in
            .modified(try await client.snapshot(), validator: nil)
        }
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let snapshot, _), .fresh(let snapshot):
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
        if let v = mirror.changedOnGitHub, v > 0 { rows.append(("Changed on GitHub", "\(v)")) }
        if let v = mirror.changedOnObsidian, v > 0 { rows.append(("Changed on Obsidian", "\(v)")) }
        if let v = mirror.deletedOnGitHub, v > 0 { rows.append(("Deleted on GitHub", "\(v)")) }
        if let v = mirror.deletedOnObsidian, v > 0 { rows.append(("Deleted on Obsidian", "\(v)")) }
        if let v = mirror.deferredOnGitHub, v > 0 { rows.append(("Deferred on GitHub", "\(v)")) }
        if let v = mirror.deferredOnObsidian, v > 0 { rows.append(("Deferred on Obsidian", "\(v)")) }
        return rows
    }

    private func failureTitle(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .offline, .timedOut: "Offline"
        case .signInRequired: text(.signInNeeded)
        case .unavailable, .notConfigured: text(.unavailable)
        default: "Could not load Status"
        }
    }

    private func canRetry(_ failure: JarvisInsightsFailure) -> Bool {
        failure != .signInRequired && failure != .unavailable
    }
}
