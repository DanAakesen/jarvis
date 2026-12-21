import JarvisCore
import SwiftUI

// MARK: - Overview

/// The first Health tab, always this week: a week status card, then one card per area, each drawn in its own chart
/// form (weight line, body fat track, steps bars, training strip, sleep stages and nights, energy ring). Each card
/// opens its tab. Goals come from the server only; an area without one shows its data without a goal or a status.
struct JarvisHealthOverviewTab: View {
    let snapshot: JarvisHealthSnapshot
    let derived: JarvisHealthDerived
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let open: (JarvisHealthTab) -> Void
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private var data: JarvisHealthDashboardData { snapshot.data }
    private var today: String { snapshot.today }
    private var dayNumber: Int { JarvisHealthWeek.dayNumber(today) ?? 1 }
    private var week: [String] { derived.week }
    private var todayIndex: Int { dayNumber - 1 }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            weekCard
            weightCard
            bodyFatCard
            stepsCard
            trainingCard
            sleepCard
            energyCard
        }
    }

    // MARK: Card frame, loading and failure

    /// A card that opens its tab. Old numbers dim while a refresh runs or after it failed. A card whose body holds
    /// Retry is not a button itself, so a tap on Retry never also opens the tab.
    @ViewBuilder private func card<Accessory: View, Content: View>(
        _ tab: JarvisHealthTab, id: String? = nil, title: String, subtitle: String? = nil, dimmed: Bool = false,
        failed: Bool = false, @ViewBuilder accessory: () -> Accessory, @ViewBuilder content: () -> Content
    ) -> some View {
        // Its own type (#2454): the panel appears in both branches below, and seven cards made one type too large.
        let panel = JarvisPanel(title: title, subtitle: subtitle, accessory: accessory, content: content)
            .jarvisStale(dimmed)
            // The loading rule (#2424): the thin accent line while a refresh fetches over the dimmed numbers.
            .overlay(alignment: .top) { if dimmed && (snapshot.isRefreshing || data.loading) { JarvisRefreshLine() } }
            .jarvisTypeBoundary()
        let identifier = "health.overview.\(id ?? tab.rawValue)"
        if failed {
            panel.accessibilityIdentifier(identifier)
        } else {
            Button { open(tab) } label: { panel.contentShape(Rectangle()) }
                .buttonStyle(.plain)
                .accessibilityHint("Opens \(tab.title)")
                .accessibilityIdentifier(identifier)
        }
    }

    /// The read failed and has nothing to show, so its card shows Could not load with Retry.
    private func hasFailed(_ read: JarvisHealthRead) -> Bool {
        read.items.isEmpty && (read.state == .failed || read.state == .offline)
    }

    /// Rows on screen dim (the shared stale mark) while this load has not replaced them yet or after their refresh
    /// failed; rows this load has already read stay sharp while the rest of the year arrives.
    private func isDimmed(_ reads: [JarvisHealthRead]) -> Bool {
        let hasData = reads.contains { !$0.items.isEmpty }
        return hasData && (snapshot.isRefreshing || data.loading || reads.contains { $0.isStale || $0.awaitingRefresh })
    }

    /// The card's shape while its first read is on the way: a figure line and a block the height of the chart.
    private func placeholder(chartHeight: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisSkeletonLine(width: theme.size.statMinimumWidth, height: theme.size.skeletonLineHeight * 2)
            JarvisSkeletonLine(height: chartHeight)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisHealthCopy(language: snapshot.language).text(.loading))
    }

    private var couldNotLoad: some View {
        JarvisFailureNotice(title: "Could not load", actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry),
                            action: actions.retry)
    }

    /// Loading, failure or not served, for a read that has no rows yet; nil when the card can draw its data.
    @ViewBuilder private func readState(_ read: JarvisHealthRead, chartHeight: CGFloat, empty: String) -> some View {
        switch read.state {
        case .loading: placeholder(chartHeight: chartHeight)
        case .failed, .offline: couldNotLoad
        case .notServed: JarvisHealthNote(text: "The server does not provide this reading yet.")
        case .empty, .available: JarvisHealthNote(text: empty)
        }
    }

    private func tag(_ pace: JarvisHealthPace, behind: (Double) -> String, reached: String = "Target reached",
                     onPace: String = "On pace", notLogged: String = "Not logged") -> JarvisStatusTag {
        switch pace {
        case .reached: JarvisStatusTag(tone: .ok, title: reached)
        case .onPace: JarvisStatusTag(tone: .ok, title: onPace)
        case .behind(let amount): JarvisStatusTag(tone: .warn, title: behind(amount))
        case .notLogged: JarvisStatusTag(tone: .bad, title: notLogged)
        }
    }

    // MARK: Week status

    private struct AreaStatus: Identifiable {
        let id: String
        let tab: JarvisHealthTab
        let tone: JarvisStatusDot.Tone
        let title: String
    }

    private var statuses: [AreaStatus] {
        var list: [AreaStatus] = []
        func add(_ id: String, _ tab: JarvisHealthTab, _ pace: JarvisHealthPace?, _ area: String,
                 behind: (Double) -> String, onPace: String = "on pace", reached: String = "target reached") {
            guard let pace else { return }
            switch pace {
            case .reached: list.append(.init(id: id, tab: tab, tone: .ok, title: "\(area) \(reached)"))
            case .onPace: list.append(.init(id: id, tab: tab, tone: .ok, title: "\(area) \(onPace)"))
            case .behind(let amount): list.append(.init(id: id, tab: tab, tone: .warn, title: "\(area) \(behind(amount))"))
            case .notLogged: list.append(.init(id: id, tab: tab, tone: .bad, title: "\(area) not logged"))
            }
        }
        add("weight", .body, weightPace?.pace, "Weight", behind: { _ in "behind" })
        add("training", .training, trainingPace, "Training", behind: { "\(sessionsText($0)) behind" },
            onPace: "on plan", reached: "plan done")
        add("steps", .steps, stepsPace, "Steps", behind: { "\(format.number($0)) behind" })
        // Sleep has no target on the server, so only an empty week is worth saying.
        if sleepKnown, sleepWeek.loggedNights == 0 {
            list.append(.init(id: "sleep", tab: .sleep, tone: .bad, title: "Sleep not logged"))
        }
        if let meals = mealStatus { list.append(meals) }
        return list
    }

    private var weekCard: some View {
        let palette = design.palette
        let list = statuses
        let loading = list.isEmpty && (data.loading || data.hasReadInFlight || snapshot.mealsLoading)
        return JarvisPanel(title: "This week", subtitle: "\(format.weekdayName(today)), day \(dayNumber) of 7") {
            if loading {
                HStack(spacing: theme.spacing.small) {
                    ForEach(0..<3, id: \.self) { _ in
                        JarvisSkeletonLine(width: theme.size.statMinimumWidth, height: theme.size.skeletonLineHeight * 2)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(JarvisHealthCopy(language: snapshot.language).text(.loading))
            } else if list.isEmpty {
                Text("No area has a goal or a reading to judge yet.").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
            } else {
                // The pills keep a full touch target but their rows sit close; the extra height overlaps the padding.
                JarvisHealthFlow(spacing: theme.spacing.xSmall, bleed: theme.spacing.small) {
                    ForEach(list) { status in
                        Button { open(status.tab) } label: {
                            JarvisStatusTag(tone: status.tone, title: status.title)
                                .frame(minHeight: theme.size.touchTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Opens \(status.tab.title)")
                        .accessibilityIdentifier("health.overview.status.\(status.id)")
                    }
                }
            }
        }
        .accessibilityIdentifier("health.overview.week")
    }

    // MARK: Weight

    private func bodySeries(_ kind: JarvisHealthLogic.BodyMetric) -> JarvisHealthMetricSeries? {
        data.bodyMetrics.first { JarvisHealthLogic.bodyMetricName($0.metricName, matching: kind) }
    }

    private func bodyTrend(_ kind: JarvisHealthLogic.BodyMetric) -> JarvisBodyTrend? {
        derived.overviewTrend(kind)
    }

    /// No weight goal is served yet, so the pace has no goal: it gives the rate and the reading's age only.
    private var weightPace: JarvisGoalPace? {
        guard let trend = bodyTrend(.weight) else { return nil }
        return JarvisGoalPace(readings: trend.readings.map { .init(day: $0.day, value: $0.value) }, goal: nil, today: today)
    }

    /// The body read behind a card: the series when the catalogue lists it, else the catalogue itself.
    private func bodyRead(_ kind: JarvisHealthLogic.BodyMetric) -> JarvisHealthRead {
        bodySeries(kind)?.read ?? data.metricCatalog
    }

    private var weightCard: some View {
        let palette = design.palette
        let trend = bodyTrend(.weight)
        let read = bodyRead(.weight)
        let latest = trend?.latest
        return card(
            .body, id: "weight", title: "Weight", subtitle: "12 weeks", dimmed: isDimmed([read]), failed: hasFailed(read)
        ) {
            if let latest { Text("latest \(format.day(latest.day))").jarvisType(.caption).foregroundStyle(palette.inkMuted) }
        } content: {
            if let trend, let latest, let pace = weightPace {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xSmall) {
                    Text(format.number(latest.value, fraction: 1)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text(latest.unit).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                    Spacer(minLength: 0)
                    if trend.readings.count > 1 {
                        JarvisDelta(text: format.number(abs(pace.change), fraction: 1) + " " + latest.unit, isUp: pace.change > 0)
                    }
                }
                if trend.readings.count > 1 {
                    JarvisTimeSeries(
                        points: trend.readings.map { JarvisChartPoint(id: $0.id, date: $0.date, value: $0.value) },
                        unit: latest.unit, height: JarvisHealthLayout.overviewLineHeight, marksLatest: true
                    )
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(weightSummary(trend: trend, pace: pace))
                }
                Text(weightCaption(pace, unit: latest.unit)).jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if read.items.isEmpty || read.state == .loading {
                readState(read, chartHeight: JarvisHealthLayout.overviewLineHeight, empty: "No weight reading in 12 weeks.")
            } else {
                JarvisHealthNote(text: "No weight reading in 12 weeks.")
            }
        }
    }

    private func weightCaption(_ pace: JarvisGoalPace, unit: String) -> String {
        var parts: [String] = []
        if let rate = pace.weeklyRate {
            let direction = rate < 0 ? "Down" : rate > 0 ? "Up" : "Level at"
            parts.append(rate == 0 ? "Level over 12 weeks." : "\(direction) \(format.number(abs(rate), fraction: 2)) \(unit) a week.")
        }
        if let weeks = pace.weeksToGoal, weeks > 0 {
            parts.append("About \(format.number(weeks.rounded(.up))) weeks to goal at this pace.")
        }
        if pace.isStale {
            parts.append("No reading for \(pace.daysSinceReading) days.")
        } else if pace.daysSinceReading == 0 {
            parts.append("Weighed today.")
        } else {
            parts.append("Latest reading \(pace.daysSinceReading == 1 ? "yesterday" : "\(pace.daysSinceReading) days ago").")
        }
        return parts.joined(separator: " ")
    }

    private func weightSummary(trend: JarvisBodyTrend, pace: JarvisGoalPace) -> String {
        let unit = trend.latest?.unit ?? ""
        return "Weight over 12 weeks, from \(format.number(pace.first.value, fraction: 1)) to "
            + "\(format.number(pace.latest.value, fraction: 1)) \(unit), \(trend.readings.count) readings."
    }

    // MARK: Body fat

    private var bodyFatCard: some View {
        let palette = design.palette
        let trend = bodyTrend(.fatPercent)
        let read = bodyRead(.fatPercent)
        return card(
            .body, id: "bodyFat", title: "Body fat", subtitle: "12 weeks", dimmed: isDimmed([read]), failed: hasFailed(read)
        ) {
            if let latest = trend?.latest {
                Text("latest \(format.day(latest.day))").jarvisType(.caption).foregroundStyle(palette.inkMuted)
            }
        } content: {
            if let trend, let latest = trend.latest, let first = trend.readings.first {
                let change = latest.value - first.value
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xSmall) {
                    Text(format.number(latest.value, fraction: 1)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text(latest.unit).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                    Spacer(minLength: 0)
                    if trend.readings.count > 1 {
                        JarvisDelta(text: format.number(abs(change), fraction: 1) + " points", isUp: change > 0)
                    }
                }
                // No body-fat goal is served yet, so the track runs across the 12 weeks' range instead of to a goal.
                if let position = JarvisTrackPosition.range(trend.readings.map(\.value), current: latest.value) {
                    JarvisProgressTrack(
                        fraction: position.fraction,
                        leadingLabel: "low \(format.number(position.leading, fraction: 1))",
                        trailingLabel: "high \(format.number(position.trailing, fraction: 1))",
                        isFilled: false,
                        summary: "Body fat \(format.number(latest.value, fraction: 1)) \(latest.unit), between the 12-week "
                            + "low of \(format.number(position.leading, fraction: 1)) and high of \(format.number(position.trailing, fraction: 1))."
                    )
                }
            } else if read.items.isEmpty || read.state == .loading {
                readState(read, chartHeight: theme.size.skeletonLineHeight * 2, empty: "No body fat reading in 12 weeks.")
            } else {
                JarvisHealthNote(text: "No body fat reading in 12 weeks.")
            }
        }
    }

    // MARK: Steps

    private var stepValues: [String: Double] { derived.stepValues }

    private var dailyStepTarget: Double? { derived.dailyStepTarget }

    private var weekSteps: (total: Double, hasData: Bool) {
        let values = week.filter { $0 <= today }.compactMap { stepValues[$0] }
        return (values.reduce(0, +), !values.isEmpty)
    }

    private var stepsPace: JarvisHealthPace? {
        guard data.steps.state == .available || data.steps.state == .empty else { return nil }
        let steps = weekSteps
        return JarvisHealthPace.weekly(done: steps.total, target: dailyStepTarget.map { $0 * 7 }, dayNumber: dayNumber,
                                       hasData: steps.hasData)
    }

    private var stepsCard: some View {
        let palette = design.palette
        let read = data.steps
        let steps = weekSteps
        let catchUp = dailyStepTarget.flatMap { JarvisWeekCatchUp(values: stepValues, today: today, weeklyTarget: $0 * 7) }
        return card(.steps, title: "Steps", subtitle: "this week", dimmed: isDimmed([read]), failed: hasFailed(read)) {
            if let pace = stepsPace {
                tag(pace, behind: { "\(format.number($0)) behind" })
            }
        } content: {
            if steps.hasData {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xSmall) {
                    Text(format.number(steps.total)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    if let catchUp {
                        Text("of \(format.number(catchUp.weeklyTarget))").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    }
                }
                if let catchUp, let daily = dailyStepTarget {
                    JarvisWeekCatchUpChart(catchUp: catchUp, format: format, dailyTarget: daily)
                    JarvisLegend(items: [
                        JarvisLegendItem(id: "walked", title: "Walked", value: nil, color: palette.data1),
                        JarvisLegendItem(id: "today", title: "Today", value: nil, color: palette.accent),
                    ] + (catchUp.isReached ? [] : [
                        JarvisLegendItem(id: "needed", title: "Needed a day", value: nil, color: palette.inkFaint, mark: .dashedOutline),
                    ]) + [
                        JarvisLegendItem(id: "target", title: "Target \(format.number(daily)) a day", value: nil, color: palette.inkMuted,
                                         mark: .dashedLine),
                    ])
                    Text(catchUp.isReached ? "The weekly target is reached."
                         : "\(format.number(catchUp.neededPerDay)) a day for the rest of the week reaches the target.")
                        .jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                } else {
                    JarvisBarChart(points: week.enumerated().map { index, day in
                        JarvisChartPoint(id: index, label: format.weekday(day), value: day > today ? nil : stepValues[day])
                    }, height: JarvisHealthLayout.weekBarHeight)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(format.number(steps.total)) steps this week")
                    JarvisHealthNote(text: "No daily step target is set on the server.")
                }
            } else if read.items.isEmpty || read.state == .loading {
                readState(read, chartHeight: JarvisHealthLayout.weekBarHeight, empty: "No steps recorded this week.")
            } else {
                JarvisHealthNote(text: "No steps recorded this week.")
            }
        }
    }

    // MARK: Training

    private var sessions: [JarvisHealthSession] { derived.sessions }
    private var weekSessions: [JarvisHealthSession] {
        guard let first = week.first else { return [] }
        return sessions.filter { $0.day >= first && $0.day <= today }
    }

    private var plannedSessions: Double? {
        let targets = data.trainingTargets?.targets
        let planned = max(0, targets?.gymSessionsPerWeek ?? 0) + max(0, targets?.runSessionsPerWeek ?? 0)
        return planned > 0 ? planned : nil
    }

    private var workoutsKnown: Bool { data.workouts.state == .available || data.workouts.state == .empty }

    private var trainingDone: Int { weekSessions.filter { $0.kind != .other }.count }

    private var trainingPace: JarvisHealthPace? {
        guard workoutsKnown else { return nil }
        // An empty week is a real count of none: workouts come from Apple Health and the log, not from a manual entry.
        return JarvisHealthPace.weekly(done: Double(trainingDone), target: plannedSessions, dayNumber: dayNumber, hasData: true)
    }

    private func sessionsText(_ value: Double) -> String {
        let count = Int(value.rounded(.up))
        return count == 1 ? "1 session" : "\(count) sessions"
    }

    private func blockTitle(_ kind: JarvisHealthLogic.WorkoutKind) -> String {
        switch kind {
        case .gym: "Gym"
        case .run: "Run"
        case .other: "Other"
        }
    }

    private func blockColor(_ kind: JarvisHealthLogic.WorkoutKind) -> (fill: Color, label: Color) {
        let palette = design.palette
        switch kind {
        case .gym: return (palette.accent, palette.onAccent)
        case .run: return (palette.accent2, palette.onAccent2)
        case .other: return (palette.data4, palette.ink)
        }
    }

    private var trainingCard: some View {
        let palette = design.palette
        let read = data.workouts
        let list = weekSessions
        let minutes = list.compactMap(\.minutes).reduce(0, +)
        let kinds = Set(list.map(\.kind))
        return card(.training, title: "Training", subtitle: "this week", dimmed: isDimmed([read]),
                    failed: hasFailed(read)) {
            if let pace = trainingPace, plannedSessions != nil {
                tag(pace, behind: { "\(sessionsText($0)) behind" }, reached: "Plan done", onPace: "On plan")
            }
        } content: {
            if workoutsKnown {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xSmall) {
                    Text("\(plannedSessions == nil ? list.count : trainingDone)").jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text(trainingUnit(count: list.count, minutes: minutes)).jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
                JarvisSessionStrip(days: week.enumerated().map { index, day -> JarvisSessionStrip.Day in
                    let blocks = list.filter { $0.day == day }.reversed().map { session -> JarvisSessionStrip.Block in
                        let colors = blockColor(session.kind)
                        return JarvisSessionStrip.Block(id: session.id, title: blockTitle(session.kind), color: colors.fill,
                                                        labelColor: colors.label)
                    }
                    return JarvisSessionStrip.Day(id: day, label: format.weekday(day), isToday: index == todayIndex,
                                                  blocks: Array(blocks))
                }, summary: trainingSummary(list))
                if !kinds.isEmpty {
                    JarvisLegend(items: [JarvisHealthLogic.WorkoutKind.gym, .run, .other].filter(kinds.contains).map { kind in
                        JarvisLegendItem(id: blockTitle(kind), title: blockTitle(kind), value: nil, color: blockColor(kind).fill)
                    })
                }
                if plannedSessions == nil {
                    JarvisHealthNote(text: "No weekly training plan is set on the server.")
                }
            } else {
                readState(read, chartHeight: theme.size.touchTarget, empty: "No workouts recorded this week.")
            }
        }
    }

    private func trainingUnit(count: Int, minutes: Double) -> String {
        var text: String
        if let planned = plannedSessions {
            text = "of \(format.number(planned)) planned"
        } else {
            text = count == 1 ? "session" : "sessions"
        }
        if minutes > 0 { text += " · " + format.minutes(minutes) }
        return text
    }

    private func trainingSummary(_ list: [JarvisHealthSession]) -> String {
        guard !list.isEmpty else { return "No sessions this week yet." }
        let days = list.reversed().map { "\(format.weekdayName($0.day)) \(blockTitle($0.kind))" }
        return "\(list.count) \(list.count == 1 ? "session" : "sessions") this week: " + days.joined(separator: ", ")
    }

    // MARK: Sleep


    private var sleepKnown: Bool { data.sleep.state == .available || data.sleep.state == .empty }

    /// No sleep target is served yet, so the week has no target.
    private var sleepWeek: JarvisSleepWeek { derived.sleepWeek }

    /// Last night's stages: from this iPhone's Apple Health when it has them, else from the newest synced night.
    private var lastNightStages: [(stage: JarvisSleepStage, hours: Double)] {
        let segments = snapshot.night.segments
        if !segments.isEmpty {
            return JarvisSleepStage.allCases.map { stage -> (stage: JarvisSleepStage, hours: Double) in
                let seconds = segments.filter { $0.stage == stage.rawValue }.reduce(0) { $0 + $1.end.timeIntervalSince($1.start) }
                return (stage: stage, hours: seconds / 3600)
            }
            .filter { $0.hours > 0 }
        }
        guard let night = derived.latestNight else { return [] }
        let values: [(JarvisSleepStage, Double?)] = [(.awake, night.awake), (.rem, night.rem), (.core, night.light), (.deep, night.deep)]
        return values.compactMap { stage, hours -> (stage: JarvisSleepStage, hours: Double)? in
            guard let hours, hours > 0 else { return nil }
            return (stage: stage, hours: hours)
        }
    }

    private var lastNightHours: Double? {
        if snapshot.night.asleepHours > 0 { return snapshot.night.asleepHours }
        return derived.latestNight?.total
    }

    private var sleepCard: some View {
        let palette = design.palette
        let read = data.sleep
        let weekNights = sleepWeek
        let stages = lastNightStages
        return card(.sleep, title: "Sleep", subtitle: "last night", dimmed: isDimmed([read]),
                    failed: hasFailed(read) && lastNightHours == nil) {
            EmptyView()
        } content: {
            if let last = lastNightHours {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xSmall) {
                    Text(format.hours(last)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    if let average = weekNights.average {
                        Text("week avg \(format.hours(average))").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                    }
                }
                if !stages.isEmpty {
                    JarvisSplitBar(parts: stages.map { (value: $0.hours, color: $0.stage.color(palette)) })
                    JarvisLegend(items: stages.map {
                        JarvisLegendItem(id: $0.stage.rawValue, title: $0.stage.title, value: format.hours($0.hours),
                                         color: $0.stage.color(palette))
                    })
                }
                JarvisDotWeek(
                    values: weekNights.nights, labels: week.map { format.weekday($0) },
                    valueLabels: weekNights.nights.map { hours in hours.map { format.number($0, fraction: 1) } },
                    todayIndex: todayIndex,
                    color: JarvisSleepStage.core.color(palette), height: JarvisHealthLayout.overviewDotsHeight,
                    summary: sleepSummary(weekNights)
                )
            } else if read.items.isEmpty || read.state == .loading {
                readState(read, chartHeight: JarvisHealthLayout.overviewDotsHeight, empty: "No sleep recorded yet.")
            } else {
                JarvisHealthNote(text: "No sleep recorded yet.")
            }
        }
    }

    private func sleepSummary(_ weekNights: JarvisSleepWeek) -> String {
        let recorded = zip(week, weekNights.nights).compactMap { day, hours in
            hours.map { "\(format.weekdayName(day)) \(format.hours($0))" }
        }
        guard !recorded.isEmpty else { return "No night recorded this week." }
        var text = "Sleep this week: " + recorded.joined(separator: ", ")
        if let average = weekNights.average { text += ". Average \(format.hours(average))." }
        return text
    }

    // MARK: Energy

    private var mealsKnown: Bool { (!snapshot.mealsLoading && !snapshot.mealsFailed) || !snapshot.meals.isEmpty }

    private var mealStatus: AreaStatus? {
        guard mealsKnown else { return nil }
        if snapshot.meals.isEmpty {
            return AreaStatus(id: "meals", tab: .nutrition, tone: .bad, title: "Meals not logged")
        }
        if let budget = data.todayBudget?.kcal, let eaten = budget.eatenKcal, let allowance = budget.allowanceKcal, eaten > allowance {
            return AreaStatus(id: "meals", tab: .nutrition, tone: .warn, title: "\(format.number(eaten - allowance)) kcal over")
        }
        return AreaStatus(id: "meals", tab: .nutrition, tone: .ok, title: "Meals logged")
    }

    private func mealTotal(_ value: (JarvisMealLogPage.Meal) -> Double?) -> Double? {
        let values = snapshot.meals.compactMap(value)
        return values.isEmpty ? nil : values.reduce(0, +)
    }

    private var energyCard: some View {
        let palette = design.palette
        let budget = data.todayBudget?.kcal
        let logged = derived.loggedDays
            .union(snapshot.meals.isEmpty ? [] : [today])
        let days = JarvisHealthWeek.loggedDays(logged, today: today)
        let failed = (budget == nil && data.budgetFailure != nil) || (snapshot.mealsFailed && snapshot.meals.isEmpty)
        return card(.nutrition, title: "Energy", subtitle: "today", dimmed: isDimmed([data.nutritionDays]), failed: failed) {
            if mealsKnown, snapshot.meals.isEmpty {
                JarvisStatusTag(tone: .bad, title: "Nothing logged")
            }
        } content: {
            if budget == nil && data.budgetFailure == nil && data.loading {
                placeholder(chartHeight: JarvisHealthLayout.overviewRingDiameter)
            } else {
                HStack(alignment: .center, spacing: theme.spacing.large) {
                    ring(budget)
                    macros
                }
                if budget == nil, data.budgetFailure != nil {
                    couldNotLoad
                }
                Text(loggedDaysText(days)).jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
            }
        }
    }

    @ViewBuilder private func ring(_ budget: JarvisTodayNutritionBudget.Calories?) -> some View {
        let eaten = budget?.eatenKcal ?? mealTotal(\.kcal)
        if let allowance = budget?.allowanceKcal, allowance > 0 {
            let left = budget?.remainingKcal ?? allowance - (eaten ?? 0)
            JarvisRing(
                progress: (eaten ?? 0) / allowance,
                value: format.number(abs(left)), caption: left >= 0 ? "kcal left" : "kcal over",
                color: left >= 0 ? palette.data1 : palette.critical,
                diameter: JarvisHealthLayout.overviewRingDiameter,
                summary: "\(format.number(eaten ?? 0)) of \(format.number(allowance)) kcal eaten today, "
                    + "\(format.number(abs(left))) \(left >= 0 ? "left" : "over")."
            )
        } else {
            JarvisRing(
                progress: nil, value: eaten.map { format.number($0) } ?? "–", caption: eaten == nil ? "not logged" : "kcal eaten",
                diameter: JarvisHealthLayout.overviewRingDiameter,
                summary: eaten.map { "\(format.number($0)) kcal eaten today; no allowance from the server." }
                    ?? "Nothing logged today."
            )
        }
    }

    private var palette: JarvisDesignPalette { design.palette }

    @ViewBuilder private var macros: some View {
        let proteinGoal = data.nutritionTargets?.targets.proteinGrams.flatMap { $0 > 0 ? $0 : nil }
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            if snapshot.mealsLoading && snapshot.meals.isEmpty {
                JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
                JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
            } else if snapshot.mealsFailed && snapshot.meals.isEmpty {
                couldNotLoad
            } else {
                macroRow("Protein", mealTotal(\.protein), goal: proteinGoal)
                // Carb and fat targets exist only on this iPhone, not on the server, so these show the amount only.
                macroRow("Carbs", mealTotal(\.carbs), goal: nil)
                macroRow("Fat", mealTotal(\.fat), goal: nil)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func macroRow(_ name: String, _ grams: Double?, goal: Double?) -> some View {
        if let goal {
            JarvisBulletMeter(
                name: name, value: grams ?? 0, goal: goal,
                valueText: grams.map { "\(format.number($0)) g" } ?? "not logged",
                goalText: "\(format.number(goal)) g"
            )
        } else {
            JarvisKeyValueRow(label: name, value: grams.map { "\(format.number($0)) g" } ?? "not logged")
        }
    }

    private func loggedDaysText(_ days: (logged: Int, of: Int)) -> String {
        if days.logged == 0 { return "No day logged this week yet." }
        return "\(days.logged) of \(days.of) \(days.of == 1 ? "day" : "days") logged this week."
    }
}

/// Wraps the status pills onto new lines like text, so large type never cuts one off; a pill wider than the card is
/// offered the card's width and truncates. `bleed` lets each row's touch area reach into the space around the flow,
/// so full-height touch targets do not spread the rows apart.
private struct JarvisHealthFlow: Layout {
    var spacing: CGFloat
    var bleed: CGFloat = 0

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        let rows = arrange(width: width, subviews: subviews)
        let height = rows.map(\.height).reduce(0, +) - 2 * bleed * CGFloat(rows.count)
            + spacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: proposal.width ?? rows.map(\.width).max() ?? 0, height: max(0, height))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY - bleed
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = fitted(subviews[index], width: bounds.width)
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + spacing
            }
            y += row.height - 2 * bleed + spacing
        }
    }

    private struct Row {
        var indices: [Int] = []
        var width: CGFloat = 0
        var height: CGFloat = 0
    }

    private func fitted(_ subview: LayoutSubview, width: CGFloat) -> CGSize {
        let ideal = subview.sizeThatFits(.unspecified)
        guard width.isFinite, ideal.width > width else { return ideal }
        return subview.sizeThatFits(ProposedViewSize(width: width, height: nil))
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows = [Row()]
        for index in subviews.indices {
            let size = fitted(subviews[index], width: width)
            if !rows[rows.count - 1].indices.isEmpty, rows[rows.count - 1].width + spacing + size.width > width {
                rows.append(Row())
            }
            var row = rows[rows.count - 1]
            row.width += (row.indices.isEmpty ? 0 : spacing) + size.width
            row.height = max(row.height, size.height)
            row.indices.append(index)
            rows[rows.count - 1] = row
        }
        return rows
    }
}
