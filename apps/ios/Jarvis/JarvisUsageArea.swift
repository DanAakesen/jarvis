import JarvisCore
import SwiftUI

/// Usage page in the approved iPhone design (ScreenPhoneUsage): Azure, Tasks and agents, and GitHub tabs plus period
/// picker and refresh in the bottom floating bar, passive freshness in the header. Azure opens on an overview of the
/// whole subscription and the budget, then the `rg-jarvis` bill (#2300); Tasks and agents is the `/usage` report
/// (spend and token charts, models, breakdown); GitHub holds the billable usage so far first, then every limit in one place
/// (GitHub, Proactive) and what was counted in the period.
struct JarvisUsageArea: View {
    @MainActor final class Memory {
        let scroll = JarvisPageScroll()
        fileprivate var tab = Tab.azure
        var azurePeriod = JarvisUsagePeriod.currentMonth
        var azureGroupBy = "service"
        var period = JarvisUsagePeriod.default
        var currency = JarvisUsageCurrency.dkk
        var breakdown = JarvisUsageBreakdownTab.feature
        var report: JarvisUsageSummary?
        var scope: String?
        var bucket: String?
        var showAll = false
        var liveCheckPending = false
    }

    private let memory: Memory
    let client: JarvisUsageClient?
    var proactiveClient: JarvisProactiveClient? = nil
    let language: JarvisAppLanguage
    let onRetryConfiguration: () -> Void
    var onOpenProactiveSettings: () -> Void = {}
    var fixedNow: Date? = nil

    /// `opensLiveCheck` is the route from an ended Live call: the page opens on the Tasks and agents tab and reads the
    /// report from the server, never from the copy kept before the call ended.
    init(
        client: JarvisUsageClient?,
        providers: JarvisProviderUsageStore,
        proactiveClient: JarvisProactiveClient? = nil,
        language: JarvisAppLanguage,
        onRetryConfiguration: @escaping () -> Void,
        onOpenProactiveSettings: @escaping () -> Void = {},
        fixedNow: Date? = nil,
        opensLiveCheck: Bool = false,
        memory: Memory? = nil
    ) {
        let memory = memory ?? Memory()
        self.memory = memory
        self.client = client
        self.providers = providers
        self.proactiveClient = proactiveClient
        self.language = language
        self.onRetryConfiguration = onRetryConfiguration
        self.onOpenProactiveSettings = onOpenProactiveSettings
        self.fixedNow = fixedNow
        let requiresLiveReport = opensLiveCheck || memory.liveCheckPending
        _tab = State(initialValue: opensLiveCheck ? .tasks : memory.tab)
        _azurePeriod = State(initialValue: memory.azurePeriod)
        _azureGroupBy = State(initialValue: memory.azureGroupBy)
        _currency = State(initialValue: memory.currency)
        _breakdownTab = State(initialValue: memory.breakdown)
        if !requiresLiveReport {
            _period = State(initialValue: memory.period)
            if let report = memory.report, memory.scope == memory.period.reportScope(now: fixedNow ?? Date()) {
                _load = State(initialValue: .loaded(report))
                _loadedScope = State(initialValue: memory.scope)
                _selectedBucketID = State(initialValue: memory.bucket)
                _showAllTasks = State(initialValue: memory.showAll)
            }
        }
        _liveCheckPending = State(initialValue: requiresLiveReport)
    }

    fileprivate enum Tab: String, CaseIterable, Identifiable {
        case azure
        case tasks
        case github

        var id: String { rawValue }
    }

    private struct MonthBoundaryKey: Equatable {
        let account: ObjectIdentifier?
        let tick: Int
    }

    private struct LoadKey: Hashable {
        let period: JarvisUsagePeriod
        let token: Int
    }

    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisOwnerControls) private var owner
    @State private var tab: Tab = .azure
    @State private var azurePeriod: JarvisUsagePeriod = .currentMonth
    @State private var azureGroupBy = "service"
    let providers: JarvisProviderUsageStore
    @State private var providerReloadToken = 0
    @State private var providerForce = false
    @State private var monthTick = 0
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
    /// True until a Live check read the report from the server. While it is true a cached report, a "not modified"
    /// answer and a saved copy shown after a failure are all pre-End data, so none of them is shown as the answer.
    @State private var liveCheckPending = false
    @State private var loadedScope: String?
    @State private var requestID = UUID()

    @State private var proactiveStatus: JarvisInsightsLoad<JarvisProactiveStatus> = .loading
    @State private var proactiveRefreshFailure: JarvisInsightsFailure?
    @State private var proactiveReloadToken = 0
    @State private var handledProactiveReload = 0

    private var now: Date { fixedNow ?? Date() }

    /// Keep a read alive across midnight so the store can validate and recover a late response.
    private var providerLoadKey: String {
        "\(tab.rawValue)-\(azurePeriod.rawValue)-\(azureGroupBy)-\(providerReloadToken)"
    }

    private var reportScope: String { period.reportScope(now: now) }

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
                // The status is passive information beside the title (`info`), never an action in a bottom bar (#2455).
                JarvisPageHeader(
                    title: JarvisDestination.usage.localizedTitle(language: language),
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
                                    message: text(.usageSignIn),
                                    actionTitle: text(.retry),
                                    action: onRetryConfiguration
                                )
                            }
                            .accessibilityIdentifier("usage.unconfigured")
                        } else {
                            // Each tab is its own type (#2454): as one type this page overflowed the phone's stack.
                            switch tab {
                            case .azure:
                                azureBody.jarvisTypeBoundary()
                            case .tasks:
                                tasksBody.jarvisTypeBoundary()
                            case .github:
                                githubBody.jarvisTypeBoundary()
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .jarvisPadding(.horizontal, .large)
                    .jarvisPadding(.top, .xSmall)
                    .jarvisPadding(.bottom, .large)
                }
                .accessibilityIdentifier("usage.scroll")
                .jarvisRememberScroll(memory.scroll, key: tab.rawValue, ready: tab != .tasks || summary != nil)
                .refreshable {
                    refreshCurrentTab()
                }
            },
            footer: {
                floatingBar
            }
        )
        .onDisappear {
            memory.tab = tab
            memory.azurePeriod = azurePeriod
            memory.azureGroupBy = azureGroupBy
            memory.period = period
            memory.currency = currency
            memory.breakdown = breakdownTab
            memory.report = liveCheckPending ? nil : summary
            memory.liveCheckPending = liveCheckPending
            memory.scope = loadedScope
            memory.bucket = selectedBucketID
            memory.showAll = showAllTasks
        }
        .task(id: tab == .azure || scenePhase == .background ? nil : LoadKey(period: period, token: reloadToken)) {
            guard tab != .azure, scenePhase != .background else { return }
            await reload()
        }
        .task(id: tab == .github && scenePhase != .background ? proactiveReloadToken : nil) {
            guard tab == .github, scenePhase != .background else { return }
            let token = proactiveReloadToken
            await loadProactiveStatus(force: token != handledProactiveReload)
            if !Task.isCancelled { handledProactiveReload = token }
        }
        .task(id: scenePhase == .background ? nil : providerLoadKey) {
            guard scenePhase != .background else { return }
            await loadProviders()
        }
        // The GitHub figures belong to a UTC month. While that tab is open, one sleep runs to the next month start
        // and then redraws and reads once (it keeps the wait after a failure); there is no periodic polling. A
        // fixed clock (fixtures) never sleeps.
        .task(id: MonthBoundaryKey(account: tab == .github && scenePhase != .background ? client.map { ObjectIdentifier($0) } : nil, tick: monthTick)) {
            guard scenePhase != .background, tab == .github, let client, fixedNow == nil else { return }
            let boundary = JarvisGitHubUsage.nextMonthStart(after: Date())
            while Date() < boundary {
                do { try await Task.sleep(for: .seconds(boundary.timeIntervalSinceNow + 1)) } catch { return }
            }
            guard !Task.isCancelled else { return }
            // An in-flight read owns recovery. Otherwise request this month without bypassing cooldown.
            await providers.loadGitHub(client: client, force: false, now: Date())
            if !Task.isCancelled { monthTick += 1 }
        }
        .onChange(of: client.map { ObjectIdentifier($0) }) { _, _ in
            // Another signed-in client: what was read for the last one is not shown, and the tab reads again.
            if let client { providers.adopt(client) }
            providerReloadToken += 1
        }
    }

    // MARK: Header & floating bar

    @ViewBuilder
    private var headerFreshness: some View {
        if tab != .tasks {
            providerFreshness
        } else if client == nil || isInitialLoading {
            EmptyView()
        } else if let refreshFailure {
            JarvisFreshness(
                state: refreshFailure == .offline || refreshFailure == .timedOut ? .stale : .failed,
                text: refreshFailure == .offline || refreshFailure == .timedOut
                    ? text(.statusOfflineShort)
                    : text(.statusErrorShort)
            )
        } else if case .failed(let failure) = load {
            JarvisFreshness(
                state: failure == .offline || failure == .timedOut ? .stale : .failed,
                text: failure == .offline || failure == .timedOut
                    ? text(.statusOfflineShort)
                    : text(.statusErrorShort)
            )
        } else if let asOf = summary?.asOf {
            JarvisFreshness(state: isRefreshing ? .stale : .live, text: formatted(.updatedAt, shortTime(asOf)))
        }
    }

    /// The bar with the period named beside its icon when there is room, and the icon alone when there is not (375 pt
    /// and narrower, or accessibility text sizes). The icon-only menu still speaks the period.
    private var floatingBar: some View {
        ViewThatFits(in: .horizontal) {
            if !dynamicTypeSize.isAccessibilitySize { floatingBarContent(showsPeriodTitle: true) }
            floatingBarContent(showsPeriodTitle: false)
        }
    }

    private func floatingBarContent(showsPeriodTitle: Bool) -> some View {
        JarvisFloatingBar(isHug: true) {
            JarvisFloatingBarTabs(
                title: JarvisDestination.usage.localizedTitle(language: language),
                items: [
                    JarvisTabItem(tag: Tab.azure, title: "Azure"),
                    // A short title keeps all three tabs, the period and the refresh in one bar at the largest text size:
                    // a longer one pushed GitHub into a clipped scroll.
                    JarvisTabItem(tag: Tab.tasks, title: "Tasks"),
                    JarvisTabItem(tag: Tab.github, title: "GitHub"),
                ],
                selection: $tab,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            if tab == .azure {
                JarvisFloatingBarMenu(
                    title: periodShortLabel(azurePeriod),
                    systemImage: "calendar",
                    showsTitle: showsPeriodTitle,
                    isActive: azurePeriod != .currentMonth,
                    identifier: "usage.azure.period",
                    accessibilityTitle: periodSpokenLabel(azurePeriod)
                ) {
                    Picker(text(.usageRangeLabel), selection: $azurePeriod) {
                        ForEach(JarvisUsageClient.azurePeriods) { option in
                            Text(periodFullLabel(option)).tag(option)
                        }
                    }
                }
            } else {
                periodMenu(showsTitle: showsPeriodTitle)
            }
            JarvisFloatingBarButton(
                title: text(.refresh),
                systemImage: "arrow.clockwise",
                isDisabled: client == nil || (tab == .tasks && isRefreshing),
                identifier: "usage.refresh"
            ) {
                refreshCurrentTab()
            }
        }
        .jarvisPadding(.bottom, .small)
    }

    private func periodSpokenLabel(_ period: JarvisUsagePeriod) -> String {
        "\(text(.usageRangeLabel)): \(periodFullLabel(period))"
    }

    private func periodMenu(showsTitle: Bool) -> some View {
        JarvisFloatingBarMenu(
            title: periodShortLabel(period),
            systemImage: "calendar",
            showsTitle: showsTitle,
            isActive: period != .default,
            identifier: "usage.period",
            accessibilityTitle: periodSpokenLabel(period)
        ) {
            Picker(text(.usageRangeLabel), selection: $period) {
                ForEach(JarvisUsagePeriod.designSelectablePeriods) { option in
                    Text(periodFullLabel(option)).tag(option)
                }
            }
        }
    }

    // MARK: Tabs

    private var providerFormat: JarvisProviderUsageFormat {
        JarvisProviderUsageFormat(language: language, now: now)
    }

    private var azureKey: JarvisProviderUsageStore.AzureKey {
        JarvisProviderUsageStore.AzureKey(period: azurePeriod, groupBy: azureGroupBy)
    }

    private var azureBody: some View {
        JarvisAzureUsageTab(
            store: providers,
            client: client,
            key: azureKey,
            format: providerFormat,
            onGroupBy: { azureGroupBy = $0 },
            onRetry: { reloadProviders() }
        )
    }

    /// The `/usage` report as before: Overview, then Breakdown when there is anything to split.
    @ViewBuilder
    private var tasksBody: some View {
        if isInitialLoading {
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
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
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
                if let withheldKey = summary.costsWithheldNoteKey {
                    JarvisStatusBanner(
                        systemImage: "info.circle",
                        title: text(.usageCostsWithheldTitle),
                        message: text(withheldKey)
                    )
                    .accessibilityIdentifier("usage.tasks.costNote")
                } else if let noteKey = summary.estimateNoteKey {
                    Text(text(noteKey))
                        .jarvisType(.caption)
                        .foregroundStyle(design.palette.inkFaint)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("usage.tasks.estimate")
                }
                JarvisLiveUsagePanel(
                    section: summary.liveUsage,
                    format: providerFormat,
                    period: summary.period,
                    allPeriodTitle: periodFullLabel(.all)
                )
                .jarvisStale(isStale)
                .jarvisTypeBoundary()
                partialTotalsBanner(summary)
                if !(summary.isEmpty && summary.hasLiveCalls) {
                    overviewBody(summary).jarvisTypeBoundary()
                }
                JarvisUsageSurfaceSpendPanel(
                    language: language, viewedPeriod: period, usageCostsVouched: summary.pricing?.vouchesForHistory == true
                ).jarvisTypeBoundary()
                if !summary.isEmpty {
                    breakdownBody(summary).jarvisTypeBoundary()
                }
            }
            .jarvisRefreshing(isRefreshing && refreshFailure == nil)
        }
    }

    /// Every limit in one place: GitHub's, then Proactive's, then what the `/usage` report counted in the period.
    private var githubBody: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisGitHubUsageSection(store: providers, client: client, format: providerFormat, onRetry: { reloadProviders() })
                .jarvisTypeBoundary()
            if proactiveClient != nil {
                proactiveLimitsPanel.jarvisTypeBoundary()
            }
            if let summary {
                countedInPanel(summary).jarvisTypeBoundary()
                    .jarvisRefreshing(isRefreshing && refreshFailure == nil)
                    .jarvisStale(refreshFailure != nil)
            }
        }
    }

    @ViewBuilder
    private var providerFreshness: some View {
        let azureSlot = providers.azureSlotOrSamePeriod(azureKey, for: client, now: now)
        let fetchedAt = tab == .azure
            ? azureSlot.value.flatMap { Self.azureFetchedAt($0) }
            : providers.githubSlot(for: client, now: now).value.flatMap { Self.partFetchedAt($0) }
        let failed = tab == .azure ? azureSlot.failure : providers.githubSlot(for: client, now: now).failure
        if let failed, failed != .unavailable {
            JarvisFreshness(
                state: failed == .offline || failed == .timedOut ? .stale : .failed,
                text: failed == .offline || failed == .timedOut ? text(.statusOfflineShort) : text(.statusErrorShort)
            )
        } else if let fetchedAt, let date = JarvisUsageDates.instant(fetchedAt) {
            let lifetime = tab == .azure ? JarvisUsageFreshness.azureLifetime : JarvisUsageFreshness.githubLifetime
            let isOld = now.timeIntervalSince(date) > lifetime * 2
            JarvisFreshness(state: isOld ? .stale : .live, text: formatted(.updatedAt, shortTime(date)))
        }
    }

    private static func azureFetchedAt(_ usage: JarvisAzureUsage) -> String? {
        partFetchedAt(usage.bill) ?? partFetchedAt(usage.budget) ?? usage.subscription.flatMap { partFetchedAt($0) }
    }

    private static func partFetchedAt<Value>(_ part: JarvisUsagePart<Value>) -> String? {
        if case .ok(_, let fetchedAt, _, _) = part { return fetchedAt }
        return nil
    }

    private func refreshCurrentTab() {
        switch tab {
        case .azure:
            reloadProviders()
        case .tasks:
            triggerReload(force: true)
            Task { await owner?.loadSpending() }
        case .github:
            reloadProviders()
            proactiveReloadToken += 1
            triggerReload(force: true)
        }
    }

    private func reloadProviders() {
        providerForce = true
        providerReloadToken += 1
    }

    private func loadProviders() async {
        guard let client else { return }
        let force = providerForce
        providerForce = false
        switch tab {
        case .azure:
            await providers.loadAzure(azureKey, client: client, force: force, now: now)
        case .github:
            await providers.loadGitHub(client: client, force: force, now: now)
        case .tasks:
            break
        }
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
                if summary.costsWithheld {
                    JarvisEmptyState(title: text(.usageCostsWithheldNoActivity))
                } else {
                    JarvisEmptyState(
                        title: text(.usageNoUsage),
                        message: text(.usageNoUsageBody)
                    )
                }
            }
            .accessibilityIdentifier("usage.empty")
            .jarvisStale(isStale)
        } else {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                if !summary.costsWithheld {
                    spendHeroPanel(summary).jarvisTypeBoundary()
                }
                let tokenTotals = summary.tokenTotals(in: selectedBucket)
                if tokenTotals.totalTokens > 0 {
                    tokensPanel(summary, totals: tokenTotals).jarvisTypeBoundary()
                }
                let models = summary.modelRows(in: selectedBucket)
                if !models.isEmpty {
                    modelsPanel(models, showsCost: !summary.costsWithheld).jarvisTypeBoundary()
                }
                resourcesPanel(summary).jarvisTypeBoundary()
            }
            .jarvisStale(isStale)
        }
    }

    private func spendHeroPanel(_ summary: JarvisUsageSummary) -> some View {
        let palette = design.palette
        let canRenderCurrency = currency == .dkk || summary.hasUsdCosts
        let sourceBuckets = canRenderCurrency ? summary.sourceBuckets(currency: currency) : []
        let activeSources = orderedSources(in: sourceBuckets)
        let chartBuckets = makeSpendChartBuckets(sourceBuckets, sources: activeSources)
        let maxValue = sourceBuckets.map(\.total).max() ?? 0
        let headline = spendHeadline(summary)

        // At accessibility text sizes the currency chips go under the total instead of squeezing it (#2389).
        let heroLayout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.small))
            : AnyLayout(HStackLayout(alignment: .top, spacing: theme.spacing.medium))
        return JarvisPanel {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                heroLayout {
                    JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                        Text(headline.value)
                            .jarvisType(.numXL)
                            .foregroundStyle(palette.ink)
                            .accessibilityIdentifier("usage.total")
                        Text(headline.caption)
                            .jarvisType(.caption)
                            .foregroundStyle(palette.inkMuted)
                    }
                    .accessibilityElement(children: .combine)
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
                    Text(text(.usageUsdTotalsUnavailable))
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                        .fixedSize(horizontal: false, vertical: true)
                }

                selectedBucketRow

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
            }
        }
    }

    @ViewBuilder
    private func partialTotalsBanner(_ summary: JarvisUsageSummary) -> some View {
        if let note = summary.partialTotalsNote(language: language) {
            JarvisStatusBanner(systemImage: "info.circle", title: text(.usagePartialTotalsTitle), message: note)
                .accessibilityIdentifier("usage.partialTotals")
        }
    }

    /// The picked day or week with the way to clear it; the picker is whichever chart heads the page.
    @ViewBuilder
    private var selectedBucketRow: some View {
        if let selectedBucket {
            HStack(spacing: theme.spacing.small) {
                JarvisInlineTag(title: bucketRangeLabel(selectedBucket), isAccent: true)
                Spacer(minLength: 0)
                Button(text(.clear)) {
                    selectedBucketID = nil
                }
                .jarvisType(.caption)
                .foregroundStyle(design.palette.accentInk)
                .buttonStyle(.plain)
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
        let averageLabel: String
        switch summary.period.bucketKind {
        case .day: averageLabel = formatted(.usageAvgPerDay, formatCompactCount(totals.averagePerBucket))
        case .week: averageLabel = formatted(.usageAvgPerWeek, formatCompactCount(totals.averagePerBucket))
        case .month: averageLabel = formatted(.usageAvgPerMonth, formatCompactCount(totals.averagePerBucket))
        }

        return JarvisPanel(title: text(.usageTokens)) {
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                HStack(spacing: theme.spacing.large) {
                    tokenStat(label: text(.usageInputTokens), value: formatCompactCount(totals.inputTokens))
                    tokenStat(label: text(.usageOutputTokens), value: formatCompactCount(totals.outputTokens))
                    Spacer(minLength: 0)
                    Text(averageLabel)
                        .jarvisType(.caption)
                        .foregroundStyle(palette.inkMuted)
                }

                // With the money withheld this chart is the page's picker, so it carries the picked day.
                if summary.costsWithheld { selectedBucketRow }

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
                        JarvisLegendItem(id: "input", title: text(.usageInputTokens), value: formatCompactCount(totals.inputTokens), color: palette.accent),
                        JarvisLegendItem(id: "output", title: text(.usageOutputTokens), value: formatCompactCount(totals.outputTokens), color: palette.positive),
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

    private func modelsPanel(_ rows: [JarvisUsageModelRow], showsCost: Bool) -> some View {
        let tableRows = rows.map { row -> JarvisOpsTableRow in
            let tokenCell = row.hasTokens ? formatCompactCount(row.inputTokens + row.outputTokens) : "—"
            guard showsCost else { return JarvisOpsTableRow(id: row.id, leading: row.model, columns: [tokenCell]) }
            let costCell: String
            if let cost = row.cost(in: currency) {
                costCell = formatCurrency(cost, currency: currency)
            } else {
                costCell = "—"
            }
            return JarvisOpsTableRow(id: row.id, leading: row.model, columns: [tokenCell, costCell])
        }
        return JarvisPanel(title: text(.usageByModel), isFlush: true) {
            JarvisOpsTable(
                leadingHeader: text(.usageColumnModel),
                columnHeaders: showsCost ? [text(.usageTokens), currency.code] : [text(.usageTokens)],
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
        for (source, minutes) in totals.minutesBySource.sorted(by: { $0.key < $1.key }) {
            rows.append((sourceTitle(source), "\(formatDecimal(minutes)) \(text(.usageMinutesUnit))"))
        }
        if totals.tokens > 0 {
            rows.append((text(.usageTokens), formatCompactCount(totals.tokens)))
        }
        if totals.turns > 0 {
            rows.append((text(.usageTurns), formatWhole(totals.turns)))
        }
        if totals.premiumRequests > 0 {
            rows.append((text(.usagePremiumRequestsLabel), formatWhole(totals.premiumRequests)))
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
        let tasks = summary.topTasks(currency: currency, in: selectedBucket, limit: nil)
        let hasNamedTasks = tasks.contains { $0.taskId != nil }

        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisPanel(title: text(.usageBreakdown)) {
                JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                    JarvisSegmentedBar(
                        title: text(.usageBreakdown),
                        identifierPrefix: "usage.breakdown",
                        items: JarvisUsageBreakdownTab.allCases.map {
                            JarvisTabItem(tag: $0, title: $0.title(language: language))
                        },
                        selection: $breakdownTab
                    )

                    if slices.isEmpty {
                        JarvisEmptyState(
                            title: text(.usageBreakdownEmpty),
                            message: summary.usesCost && currency == .usd && !summary.hasUsdCosts
                                ? text(.usageBreakdownSwitchDkk)
                                : text(.usageBreakdownEmptyDetail)
                        )
                    } else {
                        JarvisThemeVStack(alignment: .leading, spacing: .small) {
                            sliceRows(slices, summary: summary)
                            Text(text(summary.breakdownMeasure == .tokens ? .usageShareOfTokens : .usageShareOfCost))
                                .jarvisType(.caption)
                                .foregroundStyle(design.palette.inkFaint)
                                .fixedSize(horizontal: false, vertical: true)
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

    /// Groups that reported the measure get a bar and an exact-fraction share; groups that reported none are listed
    /// without a bar or a share, so a missing measure is never drawn as zero.
    @ViewBuilder
    private func sliceRows(_ slices: [JarvisUsageSlice], summary: JarvisUsageSummary) -> some View {
        let measured = slices.filter(\.hasValue)
        let unmeasured = slices.filter { !$0.hasValue }
        ForEach(Array(measured.enumerated()), id: \.element.id) { index, slice in
            JarvisShareBarRow(
                title: sliceTitle(slice),
                note: [
                    slice.shareText,
                    summary.breakdownMeasure == .tokens ? formatted(.usageRecordsCount, slice.records) : nil,
                ].compactMap { $0 }.joined(separator: " · "),
                value: formatSliceValue(slice.value, summary: summary),
                share: slice.fraction ?? 0,
                tint: index == 0 ? design.palette.accent : nil
            )
        }
        ForEach(unmeasured) { slice in
            JarvisKeyValueRow(
                label: sliceTitle(slice),
                value: "\(text(.usageNoTokensReported)) · \(formatted(.usageRecordsCount, slice.records))",
                isMono: true,
                showsTopDivider: true
            )
        }
    }

    private func topTasksPanel(_ tasks: [JarvisUsageTaskRank], summary: JarvisUsageSummary) -> some View {
        let visible = showAllTasks ? tasks : Array(tasks.prefix(JarvisUsageSummary.topTaskLimit))
        return JarvisPanel(title: text(.usageTopTasks), isFlush: true) {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(visible.enumerated()), id: \.element.id) { index, task in
                    JarvisOpsRow(
                        title: task.title ?? sourceTitle(task.source),
                        note: summary.usesCost
                            ? sourceTitle(task.source)
                            : "\(sourceTitle(task.source)) · \(formatted(.usageRecordsCount, task.records))",
                        trailing: summary.usesCost
                            ? (task.hasValue ? formatAmount(task.value, usesCost: true) : "—")
                            : (task.hasValue
                                ? formatted(.usageTokensValue, formatCompactCount(task.value))
                                : text(.usageNoTokensReported)),
                        isTrailingMono: true,
                        showsTopDivider: index > 0
                    )
                }
                if !showAllTasks && tasks.count > JarvisUsageSummary.topTaskLimit {
                    JarvisOpsRow(
                        title: formatted(.usageMoreTasks, tasks.count - JarvisUsageSummary.topTaskLimit),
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
        JarvisPanel(title: text(.usageToolCallsTitle), isFlush: true) {
            if summary.toolCalls.isEmpty {
                JarvisEmptyState(
                    title: text(.usageNoToolCalls),
                    message: summary.toolCallsAreDaily ? text(.usageNoToolCalls) : text(.usageNoToolCallsPeriod)
                )
                .jarvisPadding(.large)
            } else {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(summary.toolCalls.enumerated()), id: \.offset) { index, call in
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
                            title: text(.usageCodexWebResearch),
                            note: text(.today),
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

    private func countedInPanel(_ summary: JarvisUsageSummary) -> some View {
        let totals = summary.totals(in: nil)
        return JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            partialTotalsBanner(summary)
            JarvisPanel(title: formatted(.usageCountedIn, periodFullLabel(period).lowercased())) {
                VStack(alignment: .leading, spacing: 0) {
                    JarvisKeyValueRow(
                        label: text(.usagePremiumRequestsLabel),
                        value: totals.premiumRequests > 0 ? formatWhole(totals.premiumRequests) : "0",
                        isMono: true
                    )
                    JarvisKeyValueRow(
                        label: text(.usageSandboxTime),
                        value: totals.sandboxMinutes > 0
                            ? "\(formatDecimal(totals.sandboxMinutes)) \(text(.usageMinutesUnit))"
                            : "0 \(text(.usageMinutesUnit))",
                        isMono: true,
                        showsTopDivider: true
                    )
                    JarvisKeyValueRow(
                        label: text(.usageModelTokens),
                        value: totals.tokens > 0 ? formatCompactCount(totals.tokens) : "0",
                        isMono: true,
                        showsTopDivider: true
                    )
                    JarvisKeyValueRow(
                        label: text(.usageRecordedTurns),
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
            JarvisPanel(title: text(.usageProactiveLimits)) {
                JarvisThemeVStack(alignment: .leading, spacing: .small) {
                    JarvisSkeletonLine(width: theme.spacing.large * 10)
                    JarvisSkeletonLine()
                }
            }
        case .failed(let failure):
            JarvisPanel(title: text(.usageProactiveLimits)) {
                JarvisFailureNotice(
                    title: text(.usageProactiveLoadFailed),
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

            JarvisThemeVStack(alignment: .leading, spacing: .small) {
                if let proactiveRefreshFailure {
                    JarvisStatusBanner(
                        systemImage: proactiveRefreshFailure == .offline || proactiveRefreshFailure == .timedOut
                            ? "wifi.slash" : "exclamationmark.triangle",
                        title: text(.usageProactiveStatusStale),
                        message: text(proactiveRefreshFailure.localizationKey),
                        isBad: proactiveRefreshFailure != .offline && proactiveRefreshFailure != .timedOut,
                        actionTitle: canRetry(proactiveRefreshFailure) ? text(.retry) : nil,
                        action: canRetry(proactiveRefreshFailure) ? { proactiveReloadToken += 1 } : nil
                    )
                    .accessibilityIdentifier("usage.limits.stale")
                }

                JarvisPanel(title: text(.usageProactiveLimits), isFlush: true) {
                    VStack(alignment: .leading, spacing: 0) {
                        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                            if limit > 0 {
                                JarvisBulletMeter(
                                    name: text(.usageProactiveMonthlyBudget),
                                    value: spent,
                                    goal: limit,
                                    maximum: max(limit, spent),
                                    valueText: "\(formatDecimal(spent)) \(text(.currencyUnit))",
                                    goalText: formatted(.usageProactiveBudgetOf, formatDecimal(limit)),
                                    color: budgetColor
                                )
                            } else {
                                JarvisKeyValueRow(
                                    label: text(.usageProactiveMonthlyBudget),
                                    value: spent > 0
                                        ? "\(formatDecimal(spent)) \(text(.currencyUnit)) · \(text(.usageProactiveLimitUnset))"
                                        : text(.usageProactiveLimitUnset),
                                    isMono: true
                                )
                            }
                            if let turns {
                                if turns.allowedTurns > 0 {
                                    let turnColor: Color = turns.usedTurns >= turns.allowedTurns
                                        ? design.palette.caution : design.palette.accent
                                    JarvisBulletMeter(
                                        name: text(.usageProactiveDailyTurns),
                                        value: Double(turns.usedTurns),
                                        goal: Double(turns.allowedTurns),
                                        maximum: Double(max(turns.allowedTurns, turns.usedTurns)),
                                        valueText: "\(turns.usedTurns)",
                                        goalText: formatted(.usageProactiveTurnsOf, turns.allowedTurns),
                                        color: turnColor
                                    )
                                } else {
                                    JarvisKeyValueRow(
                                        label: text(.usageProactiveDailyTurns),
                                        value: "\(turns.usedTurns) · \(text(.usageProactiveLimitUnset))",
                                        isMono: true,
                                        showsTopDivider: limit <= 0
                                    )
                                }
                            }
                        }
                        .jarvisPadding(.large)

                        JarvisOpsRow(
                            title: text(.usageProactiveEditLimits),
                            note: text(.usageProactiveEditLimitsNote),
                            showsChevron: true,
                            showsTopDivider: true,
                            identifier: "usage.proactiveSettings",
                            action: onOpenProactiveSettings
                        )
                    }
                }
                .jarvisStale(proactiveRefreshFailure != nil)
                .accessibilityIdentifier("usage.limits")
            }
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
        let force = forceReload || liveCheckPending
        let mustBeFresh = liveCheckPending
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
        ) {
            // A Live check sends no validator, so the answer is a full read and never "not modified" against the
            // copy kept before the call ended.
            try await client.fetchReport(period: selected, validator: mustBeFresh ? nil : $0)
        }
        var displayed: JarvisUsageReport?
        for await update in repository.updates(force: force) {
            guard !Task.isCancelled, requestID == currentRequest, period == selected else { return }
            switch update {
            case .cached(let report, _):
                guard !mustBeFresh else { break }
                let prepared = await JarvisUsageSummary.prepare(report: report, period: selected)
                guard !Task.isCancelled, requestID == currentRequest, period == selected else { return }
                displayed = report
                loadedScope = scope
                load = .loaded(prepared)
                refreshFailure = nil
            case .fresh(let report):
                if displayed != report {
                    let prepared = await JarvisUsageSummary.prepare(report: report, period: selected)
                    guard !Task.isCancelled, requestID == currentRequest, period == selected else { return }
                    loadedScope = scope
                    load = .loaded(prepared)
                }
                refreshFailure = nil
                liveCheckPending = false
            case .refreshing:
                break
            case .failed(let error, _):
                let failure = JarvisInsightsFailure(error)
                if JarvisReadFailure.withdrawsValue(error) {
                    loadedScope = nil
                    load = .failed(failure)
                    refreshFailure = nil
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
        let repository: JarvisRepository<JarvisProactiveStatus> = await JarvisAppCache.repository(
            .proactive, scope: "status"
        ) { try await proactiveClient.fetchStatus(validator: $0) }
        for await update in repository.updates(force: force) {
            if Task.isCancelled { return }
            switch update {
            case .cached(let value, isStale: true):
                proactiveStatus = .loaded(value)
            case .cached(let value, isStale: false), .fresh(let value):
                proactiveStatus = .loaded(value)
                proactiveRefreshFailure = nil
            case .refreshing:
                break
            case .failed(let error, let cached):
                let failure = JarvisInsightsFailure(error)
                if JarvisReadFailure.withdrawsValue(error) {
                    proactiveStatus = .failed(failure)
                    proactiveRefreshFailure = nil
                } else if let cached {
                    proactiveStatus = .loaded(cached)
                    proactiveRefreshFailure = failure
                } else if case .loaded = proactiveStatus {
                    proactiveRefreshFailure = failure
                } else {
                    proactiveStatus = .failed(failure)
                    proactiveRefreshFailure = nil
                }
            }
        }
    }

    // MARK: Chart & formatting helpers

    private func text(_ key: JarvisInsightsLocalizationKey) -> String {
        jarvisInsightsText(key, language)
    }

    private func formatted(_ key: JarvisInsightsLocalizationKey, _ args: CVarArg...) -> String {
        String(format: text(key), locale: language.locale, arguments: args)
    }

    private func shortTime(_ date: Date) -> String {
        JarvisInsightsDates.format(date, language: language, dateStyle: .none, timeStyle: .short)
    }

    private func periodShortLabel(_ period: JarvisUsagePeriod) -> String {
        switch period {
        case .today: text(.usageRangeToday)
        case .currentMonth: text(.usagePeriodShortMonth)
        case .lastMonth: text(.usagePeriodShortLastMonth)
        case .sevenDays: text(.usageRange7)
        case .thirtyDays: text(.usageRange30)
        case .ninetyDays: text(.usageRange90)
        case .all: text(.usageRangeAll)
        }
    }

    private func periodFullLabel(_ period: JarvisUsagePeriod) -> String {
        text(period.localizationKey)
    }

    private func spendHeadline(_ summary: JarvisUsageSummary) -> (value: String, caption: String) {
        let rangeCaption = selectedBucket.map(bucketRangeLabel) ?? periodFullLabel(summary.period)
        guard summary.usesCost else {
            let count = summary.value(in: selectedBucket)
            return ("\(formatWhole(count)) \(text(.usageRecords))", formatted(.usageNoCostReported, rangeCaption))
        }
        let caption = summary.showsEstimatedCost ? formatted(.usageEstimatedCaption, rangeCaption) : rangeCaption
        if currency == .usd {
            if let usd = summary.value(in: selectedBucket, currency: .usd) {
                return (formatCurrency(usd, currency: .usd), caption)
            }
            return ("—", caption)
        }
        let dkk = summary.value(in: selectedBucket)
        return (formatCurrency(dkk, currency: .dkk), caption)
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
        case "jarvis_model": text(.usageSourceModel)
        case "sandbox": text(.usageSourceSandbox)
        case "copilot": text(.usageSourceCopilot)
        case "codex": text(.usageSourceCodex)
        case "voice": text(.usageSourceVoice)
        case "other": text(.usageSourceOther)
        default: JarvisStatusLogic.readable(source)
        }
    }

    private func sliceTitle(_ slice: JarvisUsageSlice) -> String {
        if let name = slice.name, !name.isEmpty { return name }
        if slice.id == "no-project" { return text(.usageNoProject) }
        return sourceTitle(slice.id)
    }

    private func formatSliceValue(_ value: Double, summary: JarvisUsageSummary) -> String {
        guard summary.usesCost else {
            return formatted(.usageTokensValue, formatCompactCount(value))
        }
        if currency == .usd && summary.hasUsdCosts {
            return formatCurrency(value, currency: .usd)
        }
        return formatCurrency(value, currency: .dkk)
    }

    private func toolCallNote(_ call: JarvisUsageToolCount, isDaily: Bool) -> String? {
        isDaily ? text(.today) : nil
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
            if value > 0 && value < 1 {
                return String(format: "$%.2f", value)
            }
            if value < 10 {
                return String(format: "$%.1f", value)
            }
            return String(format: "$%.0f", value)
        }
        if value > 0 && value < 1 {
            return "\(formatDecimal(value)) kr"
        }
        return "\(formatWhole(value)) kr"
    }

    private func formatCurrency(_ value: Double, currency: JarvisUsageCurrency) -> String {
        switch currency {
        case .dkk:
            return "\(formatDecimal(value)) \(text(.currencyUnit))"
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
        JarvisUsageCount.compact(value, locale: language.locale)
    }

    private func failureTitle(_ failure: JarvisInsightsFailure) -> String {
        switch failure {
        case .offline, .timedOut: text(.statusOfflineShort)
        case .signInRequired: text(.signInNeeded)
        case .unavailable, .notConfigured: text(.unavailable)
        default: text(.usageLoadFailed)
        }
    }

    private func canRetry(_ failure: JarvisInsightsFailure) -> Bool {
        failure != .signInRequired && failure != .unavailable
    }
}
