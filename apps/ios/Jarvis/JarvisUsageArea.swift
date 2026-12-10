import JarvisCore
import SwiftUI

/// Usage page in the approved iPhone design: Overview, Breakdown and Limits tabs plus period
/// picker and refresh in the bottom floating bar, passive freshness in the header, DKK/USD
/// currency switch, stacked spend and token charts, model table, share bars, and Proactive limits.
struct JarvisUsageArea: View {
    let client: JarvisUsageClient?
    var proactiveClient: JarvisProactiveClient? = nil
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    var onOpenProactiveSettings: () -> Void = {}
    var fixedNow: Date? = nil

    private enum Tab: String, CaseIterable, Identifiable {
        case overview
        case breakdown
        case limits

        var id: String { rawValue }
    }

    private struct LoadKey: Hashable {
        let period: JarvisUsagePeriod
        let token: Int
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase

    @State private var tab: Tab = .overview
    @State private var period: JarvisUsagePeriod = .default
    @State private var currency: JarvisUsageCurrency = .dkk
    @State private var breakdownTab: JarvisUsageBreakdownTab = .feature
    @State private var load: JarvisInsightsLoad<JarvisUsageSummary> = .loading
    @State private var refreshFailure: JarvisInsightsFailure?
    @State private var isRefreshing = false
    @State private var selectedBucketID: String?
    @State private var showAllTasks = false
    @State private var reloadToken = 0
    @State private var forceReload = false
    @State private var loadedScope: String?
    @State private var requestID = UUID()

    @State private var proactiveStatus: JarvisInsightsLoad<JarvisProactiveStatus> = .loading
    @State private var proactiveReloadToken = 0

    private var now: Date { fixedNow ?? Date() }

    private var reportScope: String {
        period == .all ? "dated-all" : "\(period.rawValue)-\(now.ISO8601Format().prefix(7))"
    }

    private var summary: JarvisUsageSummary? {
        if case .loaded(let value) = load, loadedScope == reportScope, value.period == period {
            return value
        }
        return nil
    }

    private var isInitialLoading: Bool {
        if case .loading = load, summary == nil { return true }
        return false
    }

    private var isStale: Bool {
        refreshFailure != nil && summary != nil
    }

    private var selectedBucket: JarvisUsageBucket? {
        guard let summary, let selectedBucketID else { return nil }
        return summary.buckets.first { $0.id == selectedBucketID }
    }

    var body: some View {
        JarvisPageChromeScaffold(
            header: {
                JarvisPageHeader(
                    title: JarvisDestination.usage.localizedTitle(language: language),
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
                                    message: "Sign in and connect Jarvis to load Usage.",
                                    actionTitle: text(.retry),
                                    action: onRetryConfiguration
                                )
                            }
                            .accessibilityIdentifier("usage.unconfigured")
                        } else if isInitialLoading {
                            loadingSkeleton
                        } else if case .failed(let failure) = load, summary == nil {
                            JarvisPanel {
                                JarvisFailureNotice(
                                    title: failureTitle(failure),
                                    message: text(failure.localizationKey),
                                    actionTitle: canRetry(failure) ? text(.retry) : nil,
                                    action: canRetry(failure) ? { triggerReload(force: true) } : nil
                                )
                            }
                            .accessibilityIdentifier("usage.error")
                        } else if let summary {
                            if let refreshFailure {
                                JarvisStatusBanner(
                                    systemImage: refreshFailure == .offline || refreshFailure == .timedOut
                                        ? "wifi.slash" : "exclamationmark.triangle",
                                    title: failureTitle(refreshFailure),
                                    message: text(.refreshFailedShowingSaved),
                                    isBad: refreshFailure != .offline && refreshFailure != .timedOut,
                                    actionTitle: text(.retry),
                                    action: { triggerReload(force: true) }
                                )
                                .accessibilityIdentifier("usage.refreshFailed")
                            }

                            switch tab {
                            case .overview:
                                overviewBody(summary)
                            case .breakdown:
                                breakdownBody(summary)
                            case .limits:
                                limitsBody(summary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.top, .xSmall)
                    .jarvisPadding(.bottom, .large)
                }
                .accessibilityIdentifier("usage.scroll")
                .refreshable {
                    triggerReload(force: true)
                    if tab == .limits { proactiveReloadToken += 1 }
                }
            },
            footer: {
                floatingBar
            }
        )
        .task(id: LoadKey(period: period, token: reloadToken)) {
            await reload()
        }
        .task(id: "\(tab == .limits)-\(proactiveReloadToken)") {
            if tab == .limits {
                await loadProactiveStatus(force: proactiveReloadToken > 0)
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, let loadedScope, loadedScope != reportScope {
                reloadToken += 1
            }
        }
    }

    // MARK: Header & floating bar

    @ViewBuilder
    private var headerFreshness: some View {
        if client == nil || isInitialLoading {
            EmptyView()
        } else if let refreshFailure {
            JarvisFreshness(
                state: refreshFailure == .offline || refreshFailure == .timedOut ? .stale : .failed,
                text: refreshFailure == .offline || refreshFailure == .timedOut ? "Offline" : "Error"
            )
        } else if case .failed(let failure) = load {
            JarvisFreshness(
                state: failure == .offline || failure == .timedOut ? .stale : .failed,
                text: failure == .offline || failure == .timedOut ? "Offline" : "Error"
            )
        } else if let asOf = summary?.asOf {
            JarvisFreshness(state: .live, text: "Updated \(shortTime(asOf))")
        }
    }

    private var floatingBar: some View {
        JarvisFloatingBar(isHug: true) {
            JarvisFloatingBarTabs(
                title: JarvisDestination.usage.localizedTitle(language: language),
                items: [
                    JarvisTabItem(tag: Tab.overview, title: "Overview"),
                    JarvisTabItem(tag: Tab.breakdown, title: "Breakdown"),
                    JarvisTabItem(tag: Tab.limits, title: "Limits"),
                ],
                selection: $tab,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            JarvisFloatingBarMenu(
                title: periodShortLabel(period),
                systemImage: "calendar",
                showsTitle: true,
                isActive: period != .default,
                identifier: "usage.period"
            ) {
                Picker("Period", selection: $period) {
                    ForEach(JarvisUsagePeriod.designSelectablePeriods) { option in
                        Text(periodFullLabel(option)).tag(option)
                    }
                }
            }
            JarvisFloatingBarButton(
                title: "Refresh",
                systemImage: "arrow.clockwise",
                isDisabled: isRefreshing || client == nil,
                identifier: "usage.refresh"
            ) {
                triggerReload(force: true)
                if tab == .limits { proactiveReloadToken += 1 }
            }
        }
        .jarvisPadding(.bottom, .small)
    }

    // MARK: Loading skeleton

    private var loadingSkeleton: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 8)
                    JarvisSkeletonLine(width: theme.spacing.large * 12)
                    JarvisSkeletonLine(height: theme.spacing.large * 5)
                }
            }
            JarvisPanel {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 7)
                    JarvisSkeletonLine()
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                }
            }
        }
        .accessibilityIdentifier("usage.loading")
    }

    // MARK: Overview tab

    @ViewBuilder
    private func overviewBody(_ summary: JarvisUsageSummary) -> some View {
        if summary.isEmpty {
            JarvisPanel {
                JarvisEmptyState(
                    title: text(.usageNoUsage),
                    message: "Usage appears here once Jarvis runs models, tools or sandbox tasks in this period."
                )
            }
            .accessibilityIdentifier("usage.empty")
            .jarvisStale(isStale)
        } else {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                spendHeroPanel(summary)
                let tokenTotals = summary.tokenTotals(in: selectedBucket)
                if tokenTotals.totalTokens > 0 {
                    tokensPanel(summary, totals: tokenTotals)
                }
                let models = summary.modelRows(in: selectedBucket)
                if !models.isEmpty {
                    modelsPanel(models)
                }
                resourcesPanel(summary)
            }
            .jarvisStale(isStale)
        }
    }

    private func spendHeroPanel(_ summary: JarvisUsageSummary) -> some View {
        let palette = design.palette
        let sourceBuckets = summary.sourceBuckets(currency: currency)
        let activeSources = orderedSources(in: sourceBuckets)
        let chartBuckets = makeSpendChartBuckets(sourceBuckets, sources: activeSources)
        let maxValue = sourceBuckets.map(\.total).max() ?? 0
        let headline = spendHeadline(summary)

        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                HStack(alignment: .top, spacing: theme.spacing.medium) {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(headline.value)
                            .jarvisType(.numXL)
                            .foregroundStyle(palette.ink)
                            .accessibilityIdentifier("usage.total")
                        Text(headline.caption)
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkMuted)
                    }
                    Spacer(minLength: theme.spacing.small)
                    if summary.usesCost {
                        HStack(spacing: theme.spacing.xSmall) {
                            ForEach(JarvisUsageCurrency.allCases) { option in
                                JarvisChip(
                                    title: option.code,
                                    isOn: currency == option,
                                    isLarge: false,
                                    identifier: "usage.currency.\(option.rawValue)"
                                ) {
                                    currency = option
                                }
                            }
                        }
                    }
                }

                if currency == .usd && !summary.hasUsdCosts {
                    Text("USD totals are only shown when the backend reports USD cost on usage entries.")
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let selectedBucket {
                    HStack(spacing: theme.spacing.small) {
                        JarvisInlineTag(title: bucketRangeLabel(selectedBucket), isAccent: true)
                        Spacer(minLength: 0)
                        Button("Clear") {
                            selectedBucketID = nil
                        }
                        .jarvisType(.caption)
                        .foregroundStyle(palette.accentInk)
                        .buttonStyle(.plain)
                    }
                }

                if !chartBuckets.isEmpty && maxValue > 0 {
                    JarvisStackedBarChart(
                        buckets: chartBuckets,
                        selectedID: selectedBucketID,
                        topAxisLabel: formatAxisValue(maxValue, usesCost: summary.usesCost),
                        bottomAxisLabel: "0"
                    ) { tapped in
                        selectedBucketID = tapped
                    }
                    .accessibilityIdentifier("usage.spendChart")

                    if !activeSources.isEmpty {
                        JarvisLegend(items: activeSources.map { source in
                            let sum = sourceBuckets.reduce(0) { $0 + ($1.bySource[source] ?? 0) }
                            return JarvisLegendItem(
                                id: source,
                                title: sourceTitle(source),
                                value: formatAmount(sum, usesCost: summary.usesCost),
                                color: sourceColor(source)
                            )
                        })
                    }
                }

                if summary.hasEstimates || summary.truncated {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        if summary.hasEstimates {
                            Text("Includes estimated model costs.")
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkFaint)
                        }
                        if summary.truncated {
                            Text("Showing the latest entries of \(summary.totalEntries) recorded.")
                                .jarvisType(.caption)
                                .foregroundStyle(palette.inkFaint)
                        }
                    }
                }
            }
        }
    }

    private func tokensPanel(_ summary: JarvisUsageSummary, totals: JarvisUsageTokenTotals) -> some View {
        let palette = design.palette
        let tokenBuckets = summary.tokenBuckets
        let maxTokens = tokenBuckets.map(\.totalTokens).max() ?? 0
        let chartBuckets = tokenBuckets.map { bucket in
            JarvisStackedBarBucket(
                id: bucket.id,
                label: bucketAxisLabel(startKey: bucket.startKey, kind: bucket.kind),
                segments: [
                    JarvisStackedBarSegment(id: "input", value: bucket.inputTokens, color: palette.accent),
                    JarvisStackedBarSegment(id: "output", value: bucket.outputTokens, color: palette.positive),
                ]
            )
        }

        return JarvisPanel(title: "Tokens") {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                HStack(spacing: theme.spacing.large) {
                    tokenStat(label: "Input", value: formatCompactCount(totals.inputTokens))
                    tokenStat(label: "Output", value: formatCompactCount(totals.outputTokens))
                    tokenStat(label: "Per day", value: formatCompactCount(totals.averagePerBucket))
                    Spacer(minLength: 0)
                }

                if !chartBuckets.isEmpty && maxTokens > 0 {
                    JarvisStackedBarChart(
                        buckets: chartBuckets,
                        selectedID: selectedBucketID,
                        topAxisLabel: formatCompactCount(maxTokens),
                        bottomAxisLabel: "0"
                    ) { tapped in
                        selectedBucketID = tapped
                    }
                    .accessibilityIdentifier("usage.tokenChart")

                    JarvisLegend(items: [
                        JarvisLegendItem(id: "input", title: "Input", value: formatCompactCount(totals.inputTokens), color: palette.accent),
                        JarvisLegendItem(id: "output", title: "Output", value: formatCompactCount(totals.outputTokens), color: palette.positive),
                    ])
                }
            }
        }
    }

    private func tokenStat(label: String, value: String) -> some View {
        let palette = design.palette
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            Text(label)
                .jarvisType(.caption)
                .foregroundStyle(palette.inkMuted)
            Text(value)
                .jarvisType(.numSM)
                .foregroundStyle(palette.ink)
        }
    }

    private func modelsPanel(_ rows: [JarvisUsageModelRow]) -> some View {
        let tableRows = rows.map { row in
            let tokenTotal = row.inputTokens + row.outputTokens
            let tokenCell = tokenTotal > 0 ? formatCompactCount(tokenTotal) : "—"
            let costCell: String
            if let cost = row.cost(in: currency) {
                costCell = formatCurrency(cost, currency: currency)
            } else {
                costCell = "—"
            }
            return JarvisOpsTableRow(id: row.id, leading: row.model, columns: [tokenCell, costCell])
        }
        return JarvisPanel(title: "By model", isFlush: true) {
            JarvisOpsTable(
                leadingHeader: "Model",
                columnHeaders: ["Tokens", currency.code],
                rows: tableRows,
                isLeadingMono: true
            )
            .jarvisPadding(.horizontal, .large)
            .jarvisPadding(.bottom, .medium)
        }
        .accessibilityIdentifier("usage.models")
    }

    private func resourcesPanel(_ summary: JarvisUsageSummary) -> some View {
        let totals = summary.totals(in: selectedBucket)
        var rows: [(String, String)] = []
        if totals.sandboxMinutes > 0 {
            rows.append(("Sandbox", "\(formatDecimal(totals.sandboxMinutes)) min"))
        }
        if totals.tokens > 0 {
            rows.append(("Tokens", formatCompactCount(totals.tokens)))
        }
        if totals.turns > 0 {
            rows.append(("Turns", formatWhole(totals.turns)))
        }
        if totals.premiumRequests > 0 {
            rows.append(("Copilot premium requests", formatWhole(totals.premiumRequests)))
        }
        return Group {
            if !rows.isEmpty {
                JarvisPanel(title: text(.resources)) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
                            JarvisKeyValueRow(
                                label: row.0,
                                value: row.1,
                                isMono: true,
                                showsTopDivider: index > 0
                            )
                        }
                    }
                }
            }
        }
    }

    // MARK: Breakdown tab

    private func breakdownBody(_ summary: JarvisUsageSummary) -> some View {
        let slices = summary.breakdownSlices(tab: breakdownTab, currency: currency, in: selectedBucket)
        let tasks = summary.topTasks(in: selectedBucket)
        let hasNamedTasks = tasks.contains { $0.taskId != nil }

        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisPanel(title: "Breakdown") {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    JarvisSegmentedBar(
                        title: "Breakdown",
                        identifierPrefix: "usage.breakdown",
                        items: JarvisUsageBreakdownTab.allCases.map {
                            JarvisTabItem(tag: $0, title: $0.title)
                        },
                        selection: $breakdownTab
                    )

                    if slices.isEmpty {
                        JarvisEmptyState(
                            title: "No breakdown data",
                            message: currency == .usd && !summary.hasUsdCosts
                                ? "Switch to DKK to view breakdown shares for this period."
                                : "No recorded usage matches this filter."
                        )
                    } else {
                        JarvisThemeVStack(alignment: .leading, spacing: .small) {
                            ForEach(Array(slices.enumerated()), id: \.element.id) { index, slice in
                                JarvisShareBarRow(
                                    title: sliceTitle(slice),
                                    note: "\(slice.share)%",
                                    value: formatSliceValue(slice.value, summary: summary),
                                    share: Double(slice.share) / 100.0,
                                    tint: index == 0 ? design.palette.accent : nil
                                )
                            }
                        }
                    }
                }
            }
            .accessibilityIdentifier("usage.breakdown")

            if hasNamedTasks {
                topTasksPanel(tasks, summary: summary)
            }

            if summary.toolCallsAvailable {
                toolCallsPanel(summary)
            }
        }
        .jarvisStale(isStale)
    }

    private func topTasksPanel(_ tasks: [JarvisUsageTaskRank], summary: JarvisUsageSummary) -> some View {
        let visible = showAllTasks ? tasks : Array(tasks.prefix(JarvisUsageSummary.topTaskLimit))
        return JarvisPanel(title: "Top tasks", isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(visible.enumerated()), id: \.element.id) { index, task in
                    JarvisOpsRow(
                        title: task.title ?? sourceTitle(task.source),
                        note: sourceTitle(task.source),
                        trailing: formatAmount(task.value, usesCost: summary.usesCost),
                        isTrailingMono: true,
                        showsTopDivider: index > 0
                    )
                }
                if !showAllTasks && tasks.count > JarvisUsageSummary.topTaskLimit {
                    JarvisOpsRow(
                        title: "\(tasks.count - JarvisUsageSummary.topTaskLimit) more tasks",
                        showsChevron: true,
                        showsTopDivider: true
                    ) {
                        showAllTasks = true
                    }
                }
            }
        }
        .accessibilityIdentifier("usage.tasks")
    }

    private func toolCallsPanel(_ summary: JarvisUsageSummary) -> some View {
        JarvisPanel(title: "Tool calls", isFlush: true) {
            if summary.toolCalls.isEmpty {
                JarvisEmptyState(
                    title: "No tool calls",
                    message: summary.toolCallsAreDaily ? "No tool calls recorded today." : "No tool calls in this period."
                )
                .jarvisPadding(.large)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(summary.toolCalls.enumerated()), id: \.element.id) { index, call in
                        JarvisOpsRow(
                            title: JarvisStatusLogic.readable(call.tool),
                            note: toolCallNote(call, isDaily: summary.toolCallsAreDaily),
                            trailing: call.count,
                            isTrailingMono: true,
                            showsTopDivider: index > 0
                        )
                    }
                    if let codexCalls = summary.codexResearchCalls, codexCalls > 0 {
                        JarvisOpsRow(
                            title: "Codex web research",
                            note: "Today",
                            trailing: "\(codexCalls)",
                            isTrailingMono: true,
                            showsTopDivider: true
                        )
                    }
                }
            }
        }
        .accessibilityIdentifier("usage.toolCalls")
    }

    // MARK: Limits tab

    private func limitsBody(_ summary: JarvisUsageSummary) -> some View {
        let totals = summary.totals(in: nil)
        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            if proactiveClient != nil {
                proactiveLimitsPanel
            }

            JarvisPanel(title: "Counted in \(periodFullLabel(period).lowercased())") {
                VStack(alignment: .leading, spacing: 0) {
                    JarvisKeyValueRow(
                        label: "Copilot premium requests",
                        value: totals.premiumRequests > 0 ? formatWhole(totals.premiumRequests) : "0",
                        isMono: true
                    )
                    JarvisKeyValueRow(
                        label: "Sandbox time",
                        value: totals.sandboxMinutes > 0 ? "\(formatDecimal(totals.sandboxMinutes)) min" : "0 min",
                        isMono: true,
                        showsTopDivider: true
                    )
                    JarvisKeyValueRow(
                        label: "Model tokens",
                        value: totals.tokens > 0 ? formatCompactCount(totals.tokens) : "0",
                        isMono: true,
                        showsTopDivider: true
                    )
                    JarvisKeyValueRow(
                        label: "Recorded turns",
                        value: totals.turns > 0 ? formatWhole(totals.turns) : "0",
                        isMono: true,
                        showsTopDivider: true
                    )
                }
            }
            .jarvisStale(isStale)
        }
    }

    @ViewBuilder
    private var proactiveLimitsPanel: some View {
        switch proactiveStatus {
        case .loading:
            JarvisPanel(title: "Proactive limits") {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                    JarvisSkeletonLine()
                }
            }
        case .failed(let failure):
            JarvisPanel(title: "Proactive limits") {
                JarvisFailureNotice(
                    title: "Could not load Proactive limits",
                    message: text(failure.localizationKey),
                    actionTitle: canRetry(failure) ? text(.retry) : nil,
                    action: canRetry(failure) ? { proactiveReloadToken += 1 } : nil
                )
            }
        case .loaded(let status):
            let spent = status.background?.budget.spentDkk ?? status.budget.estimatedSpendDkk
            let limit = status.background?.budget.limitDkk ?? status.budget.monthlyLimitDkk
            let turns = status.background?.today
            let budgetColor: Color = status.budget.state == .exhausted
                ? design.palette.critical
                : (status.budget.state == .warn ? design.palette.caution : design.palette.accent)

            JarvisPanel(title: "Proactive limits", isFlush: true) {
                VStack(alignment: .leading, spacing: 0) {
                    JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                        JarvisBulletMeter(
                            name: "Monthly budget",
                            value: spent,
                            goal: max(limit, 1),
                            maximum: max(limit, spent),
                            valueText: "\(formatDecimal(spent)) DKK",
                            goalText: "of \(formatDecimal(limit)) DKK",
                            color: budgetColor
                        )
                        if let turns {
                            let turnColor: Color = turns.allowedTurns > 0 && turns.usedTurns >= turns.allowedTurns
                                ? design.palette.caution : design.palette.accent
                            JarvisBulletMeter(
                                name: "Turns today",
                                value: Double(turns.usedTurns),
                                goal: Double(max(turns.allowedTurns, 1)),
                                maximum: Double(max(turns.allowedTurns, turns.usedTurns)),
                                valueText: "\(turns.usedTurns)",
                                goalText: "of \(turns.allowedTurns)",
                                color: turnColor
                            )
                        }
                    }
                    .jarvisPadding(.large)

                    JarvisOpsRow(
                        title: "Proactive settings",
                        note: "Monthly budget and daily turn limit",
                        showsChevron: true,
                        showsTopDivider: true,
                        identifier: "usage.proactiveSettings",
                        action: onOpenProactiveSettings
                    )
                }
            }
            .accessibilityIdentifier("usage.limits")
        }
    }

    // MARK: Data loading

    private func triggerReload(force: Bool) {
        forceReload = force
        reloadToken += 1
    }

    private func reload() async {
        let currentRequest = UUID()
        requestID = currentRequest
        let selected = period
        let scope = reportScope
        if loadedScope != scope {
            selectedBucketID = nil
            showAllTasks = false
        }
        guard let client else {
            load = .failed(.notConfigured)
            return
        }
        let force = forceReload
        forceReload = false
        refreshFailure = nil
        isRefreshing = true
        defer { if requestID == currentRequest { isRefreshing = false } }
        if summary == nil { load = .loading }
        await JarvisAppCache.bindIfNeeded()
        guard !Task.isCancelled, requestID == currentRequest, period == selected else { return }
        let repository = JarvisRepository<JarvisUsageReport>(
            cache: JarvisAppCache.shared,
            kind: .usage,
            scope: scope
        ) { try await client.fetchReport(period: selected, validator: $0) }
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, requestID == currentRequest, period == selected else { return }
            switch update {
            case .cached(_, isStale: true):
                if summary == nil { load = .loading }
            case .cached(let report, isStale: false), .fresh(let report):
                loadedScope = scope
                load = .loaded(JarvisUsageSummary(report: report, period: selected))
                refreshFailure = nil
            case .refreshing:
                break
            case .failed(let error, let cached):
                let failure = JarvisInsightsFailure(error)
                if let cached {
                    loadedScope = scope
                    load = .loaded(JarvisUsageSummary(report: cached, period: selected))
                    refreshFailure = failure
                } else if summary != nil {
                    refreshFailure = failure
                } else {
                    load = .failed(failure)
                }
            }
        }
    }

    private func loadProactiveStatus(force: Bool) async {
        guard let proactiveClient else { return }
        if case .loaded = proactiveStatus, !force { return }
        let repository: JarvisRepository<JarvisProactiveStatus> = await JarvisAppCache.repository(
            .proactive, scope: "status"
        ) { try await proactiveClient.fetchStatus(validator: $0) }
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, _), .fresh(let value):
                proactiveStatus = .loaded(value)
            case .refreshing:
                break
            case .failed(let error, let cached):
                if let cached {
                    proactiveStatus = .loaded(cached)
                } else {
                    proactiveStatus = .failed(JarvisInsightsFailure(error))
                }
            }
        }
    }

    // MARK: Chart & formatting helpers

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private func shortTime(_ date: Date) -> String {
        JarvisInsightsDates.format(date, language: language, dateStyle: .none, timeStyle: .short)
    }

    private func periodShortLabel(_ period: JarvisUsagePeriod) -> String {
        switch period {
        case .currentMonth: "Month"
        case .lastMonth: "Last mo."
        case .sevenDays: "7 d"
        case .thirtyDays: "30 d"
        case .ninetyDays: "90 d"
        case .all: "All"
        }
    }

    private func periodFullLabel(_ period: JarvisUsagePeriod) -> String {
        text(period.localizationKey)
    }

    private func spendHeadline(_ summary: JarvisUsageSummary) -> (value: String, caption: String) {
        let rangeCaption = selectedBucket.map(bucketRangeLabel) ?? periodFullLabel(summary.period)
        guard summary.usesCost else {
            let count = summary.value(in: selectedBucket)
            return ("\(formatWhole(count)) records", "\(rangeCaption) · no cost reported")
        }
        if currency == .usd {
            if let bucket = selectedBucket {
                let bucketUsd = summary.sourceBuckets(currency: .usd).first { $0.id == bucket.id }?.total ?? 0
                return (summary.hasUsdCosts ? formatCurrency(bucketUsd, currency: .usd) : "—", rangeCaption)
            }
            if let usd = summary.totalUsdCost {
                return (formatCurrency(usd, currency: .usd), rangeCaption)
            }
            return ("—", rangeCaption)
        }
        let dkk = summary.value(in: selectedBucket)
        return (formatCurrency(dkk, currency: .dkk), rangeCaption)
    }

    private func orderedSources(in buckets: [JarvisUsageSourceBucket]) -> [String] {
        var totals: [String: Double] = [:]
        for bucket in buckets {
            for (source, value) in bucket.bySource {
                totals[source, default: 0] += value
            }
        }
        return totals.filter { $0.value > 0 }
            .sorted { ($0.value, $1.key) > ($1.value, $0.key) }
            .map(\.key)
    }

    private func makeSpendChartBuckets(
        _ buckets: [JarvisUsageSourceBucket],
        sources: [String]
    ) -> [JarvisStackedBarBucket] {
        buckets.map { bucket in
            let segments = sources.compactMap { source -> JarvisStackedBarSegment? in
                guard let value = bucket.bySource[source], value > 0 else { return nil }
                return JarvisStackedBarSegment(id: source, value: value, color: sourceColor(source))
            }
            return JarvisStackedBarBucket(
                id: bucket.id,
                label: bucketAxisLabel(startKey: bucket.startKey, kind: bucket.kind),
                segments: segments
            )
        }
    }

    private func sourceColor(_ source: String) -> Color {
        let palette = design.palette
        switch source {
        case "jarvis_model": return palette.accent
        case "sandbox": return palette.positive
        case "copilot": return palette.caution
        case "voice": return palette.accentInk
        default: return palette.inkMuted
        }
    }

    private func sourceTitle(_ source: String) -> String {
        switch source {
        case "jarvis_model": "Jarvis models"
        case "sandbox": "Factory sandbox"
        case "copilot": "Copilot"
        case "codex": "Codex"
        case "voice": "Voice"
        case "other": "Other"
        default: JarvisStatusLogic.readable(source)
        }
    }

    private func sliceTitle(_ slice: JarvisUsageSlice) -> String {
        if let name = slice.name, !name.isEmpty { return name }
        if slice.id == "no-project" { return "No project" }
        return sourceTitle(slice.id)
    }

    private func formatSliceValue(_ value: Double, summary: JarvisUsageSummary) -> String {
        guard summary.usesCost else { return "\(formatWhole(value))" }
        if currency == .usd && summary.hasUsdCosts {
            return formatCurrency(value, currency: .usd)
        }
        return formatCurrency(value, currency: .dkk)
    }

    private func toolCallNote(_ call: JarvisUsageToolCount, isDaily: Bool) -> String? {
        isDaily ? "Today" : nil
    }

    private func bucketAxisLabel(startKey: String, kind: JarvisUsageBucketKind) -> String {
        guard let date = JarvisInsightsDates.date(fromDayKey: startKey) else { return startKey }
        switch kind {
        case .day: return JarvisInsightsDates.template(date, "d MMM", language: language)
        case .week: return JarvisInsightsDates.template(date, "d MMM", language: language)
        case .month: return JarvisInsightsDates.template(date, "MMM", language: language)
        }
    }

    private func bucketRangeLabel(_ bucket: JarvisUsageBucket) -> String {
        let start = JarvisInsightsDates.date(fromDayKey: bucket.startKey)
        let end = JarvisInsightsDates.date(fromDayKey: bucket.endKey)
        switch bucket.kind {
        case .day:
            return start.map { JarvisInsightsDates.template($0, "d MMM", language: language) } ?? bucket.startKey
        case .month:
            return start.map { JarvisInsightsDates.template($0, "MMM yyyy", language: language) } ?? bucket.startKey
        case .week:
            if let start, let end {
                return "\(JarvisInsightsDates.template(start, "d MMM", language: language)) – \(JarvisInsightsDates.template(end, "d MMM", language: language))"
            }
            return bucket.startKey
        }
    }

    private func formatAmount(_ value: Double, usesCost: Bool) -> String {
        guard usesCost else { return formatWhole(value) }
        return formatCurrency(value, currency: currency)
    }

    private func formatAxisValue(_ value: Double, usesCost: Bool) -> String {
        guard usesCost else { return formatWhole(value) }
        if currency == .usd {
            return String(format: "$%.0f", value)
        }
        return "\(formatWhole(value)) kr"
    }

    private func formatCurrency(_ value: Double, currency: JarvisUsageCurrency) -> String {
        switch currency {
        case .dkk:
            return "\(formatDecimal(value)) DKK"
        case .usd:
            return "$\(formatDecimal(value))"
        }
    }

    private func formatDecimal(_ value: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = language.locale
        formatter.numberStyle = .decimal
        formatter.minimumFractionDigits = value < 10 && value > 0 ? 2 : 0
        formatter.maximumFractionDigits = value < 10 ? 2 : 1
        return formatter.string(from: NSNumber(value: value)) ?? String(format: "%.2f", value)
    }

    private func formatWhole(_ value: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = language.locale
        formatter.numberStyle = .decimal
        formatter.maximumFractionDigits = 0
        return formatter.string(from: NSNumber(value: value.rounded())) ?? "\(Int(value.rounded()))"
    }

    private func formatCompactCount(_ value: Double) -> String {
        if value >= 1_000_000 {
            return String(format: "%.1fM", value / 1_000_000)
        }
        if value >= 1_000 {
            return String(format: "%.1fk", value / 1_000)
        }
        return formatWhole(value)
    }

    private func failureTitle(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .offline, .timedOut: "Offline"
        case .signInRequired: text(.signInNeeded)
        case .unavailable, .notConfigured: text(.unavailable)
        default: "Could not load Usage"
        }
    }

    private func canRetry(_ failure: JarvisInsightsFailure) -> Bool {
        failure != .signInRequired && failure != .unavailable
    }
}
