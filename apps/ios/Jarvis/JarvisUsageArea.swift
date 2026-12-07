import Charts
import JarvisCore
import SwiftUI

/// The Usage page: what Jarvis work cost in the chosen period, from `GET /usage`. No polling: it reloads on
/// retry, refresh or a new period.
/// HIG: Charting data, Segmented controls, Layout, Accessibility. API: Charts (BarMark, chartXSelection), Picker.
struct JarvisUsageArea: View {
    private static let costLegendDotSize: CGFloat = 10
    private static let costShareBarHeight: CGFloat = 4

    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    let client: JarvisUsageClient?
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void

    @State private var period = JarvisUsagePeriod.default
    @State private var groupBy = JarvisUsageGroupBy.source
    @State private var load: JarvisInsightsLoad<JarvisUsageSummary> = .loading
    @State private var selectedBucketID: String?
    @State private var chartSelection: String?
    @State private var selectedSliceID: String?
    @State private var reloadToken = 0
    @State private var refreshFailedWithCache = false
    @State private var forceReload = false
    @State private var showAllTasks = false
    @State private var loadedScope: String?
    @State private var requestID = UUID()

    private struct LoadKey: Hashable {
        let period: JarvisUsagePeriod
        let token: Int
    }

    private var reportScope: String {
        period == .all ? "dated-all" : "\(period.rawValue)-\(Date.now.ISO8601Format().prefix(7))"
    }

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private var summary: JarvisUsageSummary? {
        if case .loaded(let value) = load, loadedScope == reportScope, value.period == period { return value }
        return nil
    }

    var body: some View {
        JarvisPageScaffold(
            title: JarvisDestination.usage.localizedTitle(language: language),
            language: language,
            scrollIdentifier: "usage.scroll",
            refresh: { forceReload = true; reloadToken += 1 },
            actions: {}
        ) {
            LazyVStack(alignment: .leading, spacing: theme.spacing.medium) {
                if refreshFailedWithCache, summary != nil {
                    HStack {
                        Text(text(.refreshFailedShowingSaved))
                            .font(.footnote)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                        JarvisIconButton(title: text(.retry), systemImage: "arrow.clockwise", identifier: "usage.refreshFailed.retry") {
                            forceReload = true
                            reloadToken += 1
                        }
                    }
                    .accessibilityElement(children: .contain)
                    .accessibilityIdentifier("usage.refreshFailed")
                }
                content
            }
            .padding(.horizontal)
            .jarvisPadding(.bottom, .large)
        }
        .task(id: LoadKey(period: period, token: reloadToken)) { await reload() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, let loadedScope, loadedScope != reportScope { reloadToken += 1 }
        }
        .onChange(of: chartSelection) { _, newValue in
            if let newValue { selectedBucketID = newValue }
        }
    }

    @ViewBuilder private var content: some View {
        JarvisThemeVStack(spacing: .large) {
            overview(summary)
            if let summary, summary.isEmpty {
                JarvisInsightsCard {
                    JarvisInsightsStateView(kind: .empty, emptyTitle: text(.usageNoUsage), language: language, identifier: "usage.empty")
                }
            } else {
                breakdown(summary)
                if let summary {
                    JarvisInsightsDisclosure(title: text(.resources)) { totalsGrid(summary.totals(in: selectedBucket(summary))) }
                    if summary.topTasks(in: selectedBucket(summary)).contains(where: { $0.taskId != nil }) { topTasks(summary) }
                }
            }
            toolCalls(summary)
        }
    }

    @ViewBuilder private var pendingData: some View {
        if case .failed(let failure) = load {
            JarvisInsightsStateView(kind: .failure(failure), language: language, identifier: "usage.error") {
                if client == nil { onRetryConfiguration() }
                forceReload = true
                reloadToken += 1
            }
        } else {
            JarvisInsightsStateView(kind: .loading, language: language, identifier: "usage.loading")
        }
    }

    /// Reads through the repository: cached data first, then a quiet refresh only when it is stale (or forced).
    private func reload() async {
        let currentRequest = UUID()
        requestID = currentRequest
        let selected = period
        let scope = reportScope
        if loadedScope != scope {
            selectedBucketID = nil
            chartSelection = nil
            selectedSliceID = nil
            showAllTasks = false
        }
        guard let client else {
            load = .failed(.notConfigured)
            return
        }
        let force = forceReload
        forceReload = false
        refreshFailedWithCache = false
        // Reset before the cache bind can suspend, so old totals never acquire the new range label.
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
                load = .loading
            case .cached(let report, isStale: false), .fresh(let report):
                loadedScope = scope
                load = .loaded(JarvisUsageSummary(report: report, period: selected))
            case .refreshing:
                break
            case .failed(let error, let cached):
                if let cached {
                    loadedScope = scope
                    load = .loaded(JarvisUsageSummary(report: cached, period: selected))
                    refreshFailedWithCache = true
                } else if summary != nil {
                    refreshFailedWithCache = true
                } else {
                    load = .failed(JarvisInsightsFailure(error))
                }
            }
        }
        if !Task.isCancelled, requestID == currentRequest, period == selected, case .loading = load {
            load = .failed(.failed)
        }
    }

    // MARK: Loaded

    private func selectedBucket(_ summary: JarvisUsageSummary) -> JarvisUsageBucket? {
        summary.buckets.first { $0.id == selectedBucketID }
    }

    private var periodSelector: some View {
        JarvisPeriodSelector(
            title: text(.usageRangeLabel),
            identifierPrefix: "usage.range",
            items: JarvisUsagePeriod.selectablePeriods.map { JarvisTabItem(tag: $0, title: text($0.localizationKey), identifier: "usage.range.\($0.rawValue)") },
            selection: $period
        )
    }

    private func overview(_ summary: JarvisUsageSummary?) -> some View {
        JarvisInsightsCard {
            JarvisHeroHeader(text(summary?.usesCost == false ? .usageRecords : .spend)) { periodSelector }
            if let summary {
                let bucket = selectedBucket(summary)
                overviewAmount(summary, bucket: bucket)
                chart(summary)
            } else {
                pendingData
            }
        }
        .accessibilityIdentifier("usage.hero")
    }

    private func overviewAmount(_ summary: JarvisUsageSummary, bucket: JarvisUsageBucket?) -> some View {
        let value = summary.value(in: bucket)
        let amount = summary.usesCost
            ? cost(value) : number(value)
        return JarvisThemeVStack(alignment: .leading, spacing: .small) {
            (Text(amount + " ") + Text(text(summary.usesCost ? .currencyUnit : .usageRecords)).font(.caption.weight(.semibold)))
                .font(.largeTitle.weight(.bold))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .accessibilityLabel(valueText(value, summary: summary))
                .accessibilityIdentifier("usage.total")
            if let bucket {
                Text(label(for: bucket) + " UTC").font(.caption).accessibilityIdentifier("usage.selection")
                JarvisIconButton(title: text(.closeSheet), systemImage: "xmark", identifier: "usage.clearSelection") {
                    selectedBucketID = nil
                    chartSelection = nil
                }
            }
            indicators(summary)
        }
    }

    private func indicators(_ summary: JarvisUsageSummary) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if let cutoff = summary.asOf {
                let stamp = JarvisInsightsDates.format(cutoff, language: language, dateStyle: .medium, timeStyle: .short)
                let asOf = JarvisInsightsLocalization.format(.usageAsOf, language: language, stamp)
                Text([summary.hasEstimates ? text(.usageIncludesEstimates) : nil, asOf].compactMap { $0 }.joined(separator: " · "))
                    .font(.caption).foregroundStyle(JarvisTextTone.secondary.style)
                    .accessibilityIdentifier("usage.estimates")
            }
            if summary.truncated {
                HStack(spacing: 8) {
                    JarvisInsightsBadge(
                        title: JarvisInsightsLocalization.format(
                            .usageTruncated, language: language, summary.entries.count, summary.totalEntries
                        ),
                        systemImage: "scissors",
                        tint: JarvisPalette.shared.primaryColor
                    )
                    JarvisIconButton(
                        title: text(.usageRefreshReport),
                        systemImage: "arrow.clockwise",
                        identifier: "usage.refreshReport"
                    ) { forceReload = true; reloadToken += 1 }
                }
                .accessibilityIdentifier("usage.truncated")
            }
        }
    }

    // MARK: Chart

    private func barTitle(_ summary: JarvisUsageSummary) -> String {
        switch (summary.period.bucketKind, summary.usesCost) {
        case (.day, true): text(.usagePerDay)
        case (.week, true): text(.usagePerWeek)
        case (.month, true): text(.usagePerMonth)
        case (.day, false): text(.usageRecordsPerDay)
        case (.week, false): text(.usageRecordsPerWeek)
        case (.month, false): text(.usageRecordsPerMonth)
        }
    }

    private func chart(_ summary: JarvisUsageSummary) -> some View {
        let title = barTitle(summary)
        return VStack(spacing: 4) {
            Chart(summary.buckets) { bucket in
                BarMark(
                    x: .value(title, bucket.startKey),
                    y: .value(title, bucket.value)
                )
                .foregroundStyle(
                    selectedBucketID == nil || selectedBucketID == bucket.id
                        ? JarvisPalette.shared.primaryColor
                        : Color.secondary
                )
                .cornerRadius(3)
            }
            .chartXAxis(.hidden)
            .chartYAxis(.hidden)
            .chartXSelection(value: $chartSelection)
            .frame(height: JarvisSwiftUITheme.baseline.size.compactChartHeight)
            .accessibilityLabel(title)
            .accessibilityHint(text(.usageBarHint))
            .accessibilityIdentifier("usage.chart")
            if let first = summary.buckets.first, let last = summary.buckets.last {
                HStack {
                    Text(label(for: first))
                    Spacer(minLength: 8)
                    Text(label(for: last) + " UTC")
                }
                .font(.caption2)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .lineLimit(1)
                .accessibilityHidden(true)
            }
        }
    }

    private func label(for bucket: JarvisUsageBucket) -> String {
        guard let start = JarvisInsightsDates.date(fromDayKey: bucket.startKey) else { return bucket.startKey }
        switch bucket.kind {
        case .day:
            return JarvisInsightsDates.template(start, "dMMM", language: language)
        case .month:
            let first = JarvisInsightsDates.template(start, "MMMyyyy", language: language)
            if bucket.startKey.prefix(7) != bucket.endKey.prefix(7), let end = JarvisInsightsDates.date(fromDayKey: bucket.endKey) {
                return first + " – " + JarvisInsightsDates.template(end, "MMMyyyy", language: language)
            }
            return first
        case .week:
            if bucket.startKey == bucket.endKey { return JarvisInsightsDates.template(start, "dMMM", language: language) }
            let end = JarvisInsightsDates.date(fromDayKey: bucket.endKey) ?? start
            return JarvisInsightsDates.template(start, "dMMM", language: language) + " – "
                + JarvisInsightsDates.template(end, "dMMM", language: language)
        }
    }

    // MARK: Totals

    private func totalsGrid(_ totals: JarvisUsageTotals?) -> some View {
        LazyVGrid(
            columns: [GridItem(dynamicTypeSize.isAccessibilitySize ? .flexible() : .adaptive(minimum: 72),
                               spacing: 8, alignment: .topLeading)],
            alignment: .leading,
            spacing: 8
        ) {
            tile(text(.usageSandbox), totals.map { number($0.sandboxMinutes) + " " + text(.usageMinutesUnit) } ?? "—", "usage.tile.sandbox")
            tile(text(.usageTokens), totals.map { compact($0.tokens) } ?? "—", "usage.tile.tokens")
            tile(text(.usageTurns), totals.map { number($0.turns) } ?? "—", "usage.tile.turns")
            if let totals, totals.premiumRequests > 0 { tile(text(.usagePremium), number(totals.premiumRequests), "usage.tile.premium") }
        }
    }

    private func tile(_ title: String, _ value: String, _ identifier: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value)
                .font(.subheadline.weight(.semibold))
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                .minimumScaleFactor(dynamicTypeSize.isAccessibilitySize ? 1 : 0.7)
            Text(title)
                .font(.caption)
                .foregroundStyle(JarvisTextTone.secondary.style)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier(identifier)
    }

    // MARK: Breakdown

    private var palette: [Color] {
        let accent = JarvisPalette.shared.primaryColor
        let stone = JarvisPalette.shared.secondaryColor
        return [accent, stone, accent.opacity(0.55), stone.opacity(0.55), accent.opacity(0.3), stone.opacity(0.3)]
    }

    private func breakdown(_ summary: JarvisUsageSummary?) -> some View {
        JarvisInsightsCard {
            JarvisHeroHeader(text(summary?.usesCost == false ? .usageBreakdown : .cost)) {
                JarvisPeriodSelector(
                    title: text(.usageBreakdown),
                    identifierPrefix: "usage.groupBy",
                    items: [JarvisUsageGroupBy.source, .project, .agent].map { JarvisTabItem(tag: $0, title: text($0.localizationKey), identifier: "usage.groupBy.\($0.rawValue)") },
                    selection: $groupBy
                )
                .onChange(of: groupBy) { _, _ in selectedSliceID = nil }
            }
            if let summary {
                let bucket = selectedBucket(summary)
                let slices = summary.slices(by: groupBy, in: bucket)
                let total = summary.value(in: bucket)
                VStack(spacing: 0) {
                    ForEach(Array(slices.prefix(8).enumerated()), id: \.element.id) { index, slice in
                        sliceRow(slice, index: index, summary: summary, total: total)
                    }
                }
            } else {
                unavailableData(identifier: "usage.breakdown.loading")
            }
        }
    }

    private func sliceRow(_ slice: JarvisUsageSlice, index: Int, summary: JarvisUsageSummary, total: Double) -> some View {
        Button {
            selectedSliceID = selectedSliceID == slice.id ? nil : slice.id
        } label: {
            let layout = dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.xSmall))
                : AnyLayout(HStackLayout(spacing: theme.spacing.small))
            VStack(alignment: .leading, spacing: 4) {
                layout {
                    JarvisThemeHStack(spacing: .small) {
                        Circle()
                            .fill(palette[index % palette.count])
                            .frame(width: Self.costLegendDotSize, height: Self.costLegendDotSize)
                            .accessibilityHidden(true)
                        Text(sliceTitle(slice))
                            .font(.subheadline)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
                            .truncationMode(.tail)
                            .layoutPriority(1)
                    }
                    if !dynamicTypeSize.isAccessibilitySize { Spacer(minLength: 8) }
                    JarvisThemeHStack(spacing: .medium) {
                        Text((total > 0 ? slice.value / total : 0).formatted(.percent.precision(.fractionLength(0...1)).locale(language.locale)))
                            .font(.subheadline)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .monospacedDigit()
                        Text(valueText(slice.value, summary: summary))
                            .font(.subheadline.weight(.semibold))
                            .monospacedDigit()
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                ProgressView(value: total > 0 ? min(1, max(0, slice.value / total)) : 0)
                    .tint(palette[index % palette.count]).accessibilityHidden(true)
            }
            .foregroundStyle(JarvisTextTone.primary.style)
            .frame(maxWidth: .infinity, minHeight: JarvisSwiftUITheme.baseline.size.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(
            selectedSliceID == slice.id ? JarvisPalette.shared.primaryColor.opacity(0.1) : Color.clear,
            in: RoundedRectangle(cornerRadius: theme.radius.card / 2, style: .continuous)
        )
        .accessibilityAddTraits(selectedSliceID == slice.id ? .isSelected : [])
        .accessibilityIdentifier("usage.slice.\(slice.id)")
    }

    private func sliceTitle(_ slice: JarvisUsageSlice) -> String {
        switch groupBy {
        case .project:
            return slice.name ?? text(.usageNoProject)
        case .agent:
            switch slice.id {
            case "codex": return text(.usageSourceCodex)
            case "copilot": return text(.usageSourceCopilot)
            default: return text(.usageAgentJarvis)
            }
        case .source:
            switch slice.id {
            case "sandbox": return text(.usageSourceSandbox)
            case "jarvis_model": return text(.usageSourceModel)
            case "voice": return text(.usageSourceVoice)
            case "codex": return text(.usageSourceCodex)
            case "copilot": return text(.usageSourceCopilot)
            default: return slice.id
            }
        }
    }

    // MARK: Top tasks and tools

    private func topTasks(_ summary: JarvisUsageSummary?) -> some View {
        JarvisInsightsDisclosure(title: text(.factoryTasks)) {
            if let summary {
                let ranks = summary.topTasks(in: selectedBucket(summary)).filter { $0.taskId != nil }
                let maximum = ranks.map(\.value).max() ?? 0
                VStack(spacing: 0) {
                    ForEach(showAllTasks ? ranks : Array(ranks.prefix(3))) { rank in
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 8) {
                                Text(taskTitle(rank))
                                    .font(.subheadline)
                                    .lineLimit(2)
                                    .layoutPriority(1)
                                Spacer(minLength: 8)
                                Text(valueText(rank.value, summary: summary))
                                    .font(.subheadline)
                                    .foregroundStyle(JarvisTextTone.secondary.style)
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.7)
                            }
                            GeometryReader { proxy in
                                Capsule()
                                    .fill(JarvisPalette.shared.secondaryColor.opacity(0.6))
                                    .frame(width: maximum > 0 ? proxy.size.width * CGFloat(rank.value / maximum) : 0) // design-guard: allow numericFrame — width encodes the resolved value ratio
                            }
                            .frame(height: Self.costShareBarHeight)
                            .accessibilityHidden(true)
                        }
                        .jarvisListRow()
                        .accessibilityElement(children: .combine)
                    }
                    if ranks.count > 3 {
                        JarvisTextButton(title: showAllTasks ? text(.showLess) : JarvisInsightsLocalization.format(.showMore, language: language, ranks.count - 3),
                            identifier: "usage.showMore") { showAllTasks.toggle() }
                            .jarvisListRow(separator: false)
                    }
                }
                .accessibilityIdentifier("usage.topTasks")
            } else {
                unavailableData(identifier: "usage.topTasks.loading")
            }
        }
    }

    private func taskTitle(_ rank: JarvisUsageTaskRank) -> String {
        if let title = rank.title, !title.isEmpty { return title }
        if let taskId = rank.taskId {
            return JarvisInsightsLocalization.format(.usageTaskNumber, language: language, String(taskId.prefix(8)))
        }
        switch rank.source {
        case "voice": return text(.usageConversation)
        case "jarvis_model": return text(.usageModelUse)
        default: return text(.usageUnlinked)
        }
    }

    private func toolCalls(_ summary: JarvisUsageSummary?) -> some View {
        JarvisInsightsDisclosure(title: text(summary?.toolCallsAreDaily == true ? .usageToolCalls : .usageToolCallsPeriod)) {
            if let summary {
                VStack(alignment: .leading, spacing: 8) {
                    if summary.toolCalls.isEmpty {
                        Text(text(!summary.toolCallsAvailable ? .usageToolsUnavailable : summary.toolCallsAreDaily ? .usageNoToolCalls : .usageNoToolCallsPeriod))
                            .font(.subheadline)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                    } else {
                        ForEach(summary.toolCalls.prefix(8), id: \.tool) { call in
                            HStack(spacing: 8) {
                                Text(call.tool)
                                    .font(.subheadline)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .layoutPriority(1)
                                Spacer(minLength: 8)
                                Text(number(Double(call.count) ?? 0))
                                    .font(.subheadline.weight(.semibold))
                                    .monospacedDigit()
                            }
                            .accessibilityElement(children: .combine)
                        }
                    }
                    Text(
                        summary.codexResearchCalls.map {
                            JarvisInsightsLocalization.format(.usageCodexResearch, language: language, $0)
                        } ?? text(.usageCodexResearchUnavailable)
                    )
                    .font(.subheadline)
                    .foregroundStyle(JarvisTextTone.secondary.style)
                }
                .accessibilityIdentifier("usage.toolCalls")
            } else {
                unavailableData(identifier: "usage.toolCalls.loading")
            }
        }
    }

    // MARK: Formatting

    private func unavailableData(identifier: String) -> some View {
        let failure: JarvisInsightsFailure? = {
            if case .failed(let value) = load { return value }
            return nil
        }()
        return JarvisInsightsStateView(
            kind: failure.map { .failure($0) } ?? .loading,
            language: language,
            identifier: identifier
        )
    }

    private func number(_ value: Double) -> String {
        JarvisNumberFormat.compact(value, language: language)
    }

    private func compact(_ value: Double) -> String {
        JarvisNumberFormat.compact(value, language: language)
    }

    private func cost(_ value: Double) -> String {
        value >= 999.5 ? compact(value) : value.formatted(.number.precision(.fractionLength(0...2)).locale(language.locale))
    }

    /// Cost in DKK when the report carries cost; otherwise the number of records, as the page says it counts.
    private func valueText(_ value: Double, summary: JarvisUsageSummary) -> String {
        if summary.usesCost {
            let amount = cost(value)
            return amount + " " + text(.currencyUnit)
        }
        return number(value) + " " + text(.usageRecords)
    }
}
