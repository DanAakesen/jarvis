import JarvisCore
import SwiftUI

extension JarvisHealthSnapshot {
    /// The one failure worth a retry at the top of the page, if any read failed.
    var primaryFailure: JarvisHealthFailure? {
        if let failure = data.failure { return failure }
        guard data.hasFailure else { return nil }
        return data.trainingTargetFailure ?? data.nutritionTargetFailure ?? data.budgetFailure
            ?? [data.workouts, data.steps, data.activeEnergy, data.exerciseTime, data.nutritionDays,
                data.sleep, data.metricCatalog, data.sync]
            .compactMap(\.failure).first
            ?? data.bodyMetrics.compactMap(\.read.failure).first ?? .failed
    }

    var hasNoSources: Bool {
        data.capabilities?.availableSources.isEmpty == true
    }
}

/// The Health page: the header with the Apple Health freshness mark, the tab bar above the bottom navigation and the
/// scrolling tab content. The area and the debug preview both draw it, so the cards and the app cannot drift apart.
struct JarvisHealthPage: View {
    private let memory: JarvisHealthPageMemory
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    /// A tab another page asked for while this one was already on screen.
    let requestedTab: JarvisHealthTab?
    @State private var tab: JarvisHealthTab
    @Binding private var span: JarvisHealthSpan
    @State private var syncOpen: Bool
    /// Kept here so the filter, the open session and the visible counts survive a switch of tab.
    @State private var training = JarvisHealthTrainingState()
    /// The series the tabs draw, read out of the rows once per snapshot rather than in every redraw.
    @State private var derivedCache = JarvisHealthDerivedCache()
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    init(
        snapshot: JarvisHealthSnapshot, actions: JarvisHealthActions,
        tab: JarvisHealthTab = .overview, span: Binding<JarvisHealthSpan>, syncOpen: Bool = false,
        requestedTab: JarvisHealthTab? = nil, memory: JarvisHealthPageMemory? = nil
    ) {
        let memory = memory ?? JarvisHealthPageMemory()
        self.memory = memory
        _training = State(initialValue: memory.training)
        self.snapshot = snapshot
        self.actions = actions
        self.requestedTab = requestedTab
        _tab = State(initialValue: tab)
        _span = span
        _syncOpen = State(initialValue: syncOpen)
    }

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: snapshot.language) }
    private var format: JarvisHealthFormat { JarvisHealthFormat(language: snapshot.language) }

    var body: some View {
        JarvisPageChromeScaffold(
            hidesNavigationBar: false,
            header: { JarvisHeaderInfo { header } },
            content: { scroll },
            decorate: { page in page.environment(\.locale, snapshot.language.locale) },
            footer: { bar }
        )
        .task(id: requestedTab) {
            guard let requestedTab else { return }
            tab = requestedTab
            actions.requestedTabHandled()
        }
        .onDisappear {
            memory.tab = tab
            var kept = training
            kept.confirmingLift = nil
            kept.confirmingWorkout = nil
            kept.confirmingPending = nil
            memory.training = kept
        }
        .sheet(isPresented: $syncOpen) {
            JarvisHealthSyncSheet(snapshot: snapshot, actions: actions, format: format)
                .jarvisSheetChrome(detents: [.medium, .large])
        }
    }

    // MARK: Header

    private var freshnessLabel: String {
        var text = "Apple Health"
        if let stamp = snapshot.data.latestUpdatedAt, let date = JarvisHealthSeries.instant(stamp) {
            text += " " + format.clock(date)
        }
        switch snapshot.syncKind {
        case .live: break
        case .partial: text += " · partial"
        case .stale: text += " · stale"
        case .failed: text += " · not synced"
        }
        return text
    }

    private var header: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisPageHeader(title: copy.text(.title), language: snapshot.language)
            Button { syncOpen = true } label: {
                JarvisFreshness(state: snapshot.syncKind, text: freshnessLabel)
                    .frame(minHeight: theme.size.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.trailing, theme.spacing.large)
            .accessibilityHint("Shows what Apple Health delivered")
            .accessibilityIdentifier("health.sync.open")
        }
    }

    // MARK: Tab bar

    private var bar: some View {
        VStack(spacing: theme.spacing.small) {
            if tab == .overview { logDock }
            // The period is named beside its icon when there is room; the icon alone still speaks it.
            ViewThatFits(in: .horizontal) {
                if !dynamicTypeSize.isAccessibilitySize { tabBar(showsPeriodTitle: true) }
                tabBar(showsPeriodTitle: false)
            }
        }
        .padding(.vertical, theme.spacing.small)
    }

    private func tabBar(showsPeriodTitle: Bool) -> some View {
        JarvisFloatingBar(isHug: true, showsSearch: false) {
            JarvisFloatingBarTabs(
                title: copy.text(.title),
                items: JarvisHealthTab.allCases.map {
                    JarvisTabItem(tag: $0, title: $0.title, identifier: "health.tab.\($0.rawValue)")
                },
                selection: $tab,
                isHug: true
            )
            JarvisFloatingBarSeparator()
            JarvisFloatingBarMenu(
                title: span.title,
                systemImage: "calendar",
                showsTitle: showsPeriodTitle,
                isActive: span != .month,
                identifier: "health.span",
                accessibilityTitle: "Period: \(span.title)"
            ) {
                Picker("Period", selection: $span) {
                    ForEach(JarvisHealthSpan.allCases) { option in
                        Text(option.title).tag(option)
                            .accessibilityIdentifier("health.span.\(option.rawValue)")
                    }
                }
            }
        }
    }

    /// The Overview's log buttons, floating above the tabs within thumb reach. They open the same sheets as Home.
    private var logDock: some View {
        JarvisFloatingBar(showsSearch: false) {
            JarvisFloatingBarButton(
                title: "Log meal", systemImage: "fork.knife", showsTitle: true, isDisabled: !snapshot.canLogMeal,
                identifier: "health.overview.logMeal", action: actions.logMeal
            )
            .frame(maxWidth: .infinity)
            JarvisFloatingBarButton(
                title: "Log lift", systemImage: "dumbbell", showsTitle: true, isDisabled: !snapshot.canLog,
                identifier: "health.overview.logLift", action: actions.logLift
            )
            .frame(maxWidth: .infinity)
            JarvisFloatingBarButton(
                title: "Log muscles", systemImage: "figure.strengthtraining.traditional", showsTitle: true, isDisabled: !snapshot.canLog,
                identifier: "health.overview.logWorkout", action: actions.logWorkout
            )
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: Content

    private var scroll: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: theme.spacing.large) {
                    notices
                    tabContent { proxy.scrollTo(JarvisHealthOverviewTab.sleepAnchor, anchor: .top) }
                }
                .padding(.horizontal, theme.spacing.large)
                .padding(.top, theme.spacing.small)
                .padding(.bottom, theme.spacing.large)
            }
            .scrollIndicators(.hidden)
            .jarvisRememberScroll(memory.scroll, key: tab.rawValue, ready: !snapshot.data.loading)
            .refreshable { await actions.refresh() }
        }
    }

    @ViewBuilder private var notices: some View {
        JarvisHealthSyncIssue(state: snapshot.scaleRefreshFailed ? .failed : snapshot.syncState, language: snapshot.language)
        if snapshot.liftWriteFailed {
            JarvisFailureNotice(
                title: "The change could not be confirmed. Refresh lifts before trying again."
            )
            .accessibilityIdentifier("health.lift.writeError")
        }
        if snapshot.workoutWriteFailed {
            JarvisFailureNotice(
                title: "The change could not be confirmed. Refresh before trying again."
            )
            .accessibilityIdentifier("health.workout.writeError")
        }
        if let failure = snapshot.primaryFailure {
            JarvisFailureNotice(
                title: failure.title(language: snapshot.language),
                actionTitle: copy.text(.retry), action: actions.retry
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("health.failure")
        }
        if snapshot.hasNoSources {
            JarvisEmptyState(title: copy.text(.notAuthorised))
                .accessibilityIdentifier("health.empty")
        }
    }

    @ViewBuilder private func tabContent(showSleep: @escaping () -> Void) -> some View {
        let derived = derivedCache.derived(for: snapshot)
        switch tab {
        case .overview:
            JarvisHealthOverviewTab(snapshot: snapshot, derived: derived, actions: actions, format: format, span: span,
                                    open: { tab = $0 }, showSleep: showSleep)
        case .training:
            JarvisHealthTrainingTab(snapshot: snapshot, derived: derived, actions: actions, format: format, span: span,
                                    state: $training)
        case .nutrition:
            JarvisHealthNutritionTab(snapshot: snapshot, derived: derived, actions: actions, format: format, span: span)
        }
    }
}

/// What Apple Health delivered, from the reads the page already holds. There is no per-kind sync log on the server,
/// so a line is positive only when its read carries a freshness time.
struct JarvisHealthSyncSheet: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    @Environment(\.dismiss) private var dismiss
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private struct Line: Identifiable {
        let id: String
        let title: String
        let kind: JarvisStatusKind
        let status: String
    }

    private func line(_ id: String, _ title: String, _ reads: [JarvisHealthRead]) -> Line {
        if reads.contains(where: { $0.failure != nil && $0.items.isEmpty }) || reads.contains(where: { $0.state == .failed || $0.state == .offline }) {
            return Line(id: id, title: title, kind: .critical, status: "Did not arrive")
        }
        if reads.contains(where: { $0.failure != nil || $0.isStale }) {
            let stamp = reads.compactMap(\.updatedAt).max().flatMap { JarvisHealthSeries.instant($0) }
            return Line(id: id, title: title, kind: .caution,
                        status: stamp.map { "Refresh failed, data from " + format.clock($0) } ?? "Refresh failed")
        }
        if reads.isEmpty || reads.contains(where: { $0.state == .loading }) {
            return Line(id: id, title: title, kind: .running, status: "Loading")
        }
        if reads.allSatisfy({ $0.state == .notServed }) {
            return Line(id: id, title: title, kind: .neutral, status: "Not reported")
        }
        let stamp = reads.compactMap(\.updatedAt).max()
        if let stamp, let date = JarvisHealthSeries.instant(stamp) {
            return Line(id: id, title: title, kind: .positive, status: "Arrived " + format.clock(date))
        }
        return Line(id: id, title: title, kind: .neutral, status: "Nothing received yet")
    }

    private var lines: [Line] {
        let data = snapshot.data
        return [
            line("workouts", "Workouts", [data.workouts]),
            line("steps", "Steps", [data.steps]),
            line("energy", "Energy", [data.activeEnergy]),
            line("sleep", "Sleep", [data.sleep]),
            line("scale", "Scale", data.bodyMetrics.isEmpty ? [data.metricCatalog] : data.bodyMetrics.map(\.read)),
        ]
    }

    var body: some View {
        let palette = design.palette
        let list = lines
        let arrived = list.filter { $0.kind == .positive }.count
        return VStack(alignment: .leading, spacing: theme.spacing.large) {
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    Text("Apple Health").jarvisType(.heading).foregroundStyle(palette.ink)
                    Text("\(arrived) of \(list.count) arrived").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                Spacer(minLength: 0)
                JarvisLabelledButton(title: "Done", identifier: "health.sync.done") { dismiss() }
            }
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(list) { item in
                        HStack(spacing: theme.spacing.small) {
                            Text(item.title).jarvisType(.body).foregroundStyle(palette.ink)
                            Spacer(minLength: 0)
                            JarvisStatusMark(kind: item.kind, title: item.status)
                        }
                        .frame(minHeight: theme.size.touchTarget)
                        .accessibilityElement(children: .combine)
                        JarvisDivider()
                    }
                    JarvisHealthNote(text: "Heart rate is read for each workout, so it has no sync line of its own.")
                        .padding(.top, theme.spacing.small)
                }
            }
            if snapshot.primaryFailure != nil {
                JarvisLabelledButton(
                    title: JarvisHealthCopy(language: snapshot.language).text(.retry),
                    identifier: "health.sync.retry", isFullWidth: true, action: actions.retry
                )
            }
            JarvisLabelledButton(
                title: "Sync again", systemImage: "arrow.triangle.2.circlepath", identifier: "health.sync.again",
                isBusy: snapshot.isRefreshing, isDisabled: snapshot.isRefreshing, isFullWidth: true,
                role: .primary
            ) { Task { await actions.refresh() } }
        }
        .padding(theme.spacing.large)
    }
}
