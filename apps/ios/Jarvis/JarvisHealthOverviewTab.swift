import JarvisCore
import SwiftUI

// MARK: - Overview

/// The first Health tab: the Health Briefing, today's energy, protein, steps and sleep, training, body composition
/// and sleep. Training totals and sleep follow the shared period and the body changes are measured inside it; today,
/// last night and the weekly goals are named and stay put. Calories, protein and goals come from the server; a figure
/// that was not read shows a dash. Workout energy is part of active energy, so only the Training tab shows it.
struct JarvisHealthOverviewTab: View {
    static let sleepAnchor = "health.overview.sleep"

    let snapshot: JarvisHealthSnapshot
    let derived: JarvisHealthDerived
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
    let open: (JarvisHealthTab) -> Void
    let showSleep: () -> Void
    @State private var selectedNight: String?
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var data: JarvisHealthDashboardData { snapshot.data }
    private var today: String { snapshot.today }
    private var palette: JarvisDesignPalette { design.palette }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.medium) {
            briefingCard
            todayCard
            trainingCard
            bodyCard
            sleepCard.id(Self.sleepAnchor)
        }
        .onChange(of: span) { selectedNight = nil }
    }

    // MARK: Figures

    private var energy: JarvisDailyEnergy {
        JarvisDailyEnergy(calories: snapshot.calories,
                          burn: data.progress.flatMap { $0.date == today ? $0.todayBurn : nil })
    }

    private var protein: JarvisDailyProtein {
        let known = (!snapshot.mealsLoading && !snapshot.mealsFailed) || !snapshot.meals.isEmpty
        return JarvisDailyProtein(
            progress: data.progress?.todayBudget.protein,
            fallbackTarget: data.nutritionTargets?.targets.proteinGrams,
            fallbackMeals: known ? snapshot.meals.map(\.protein) : nil
        )
    }

    private var steps: Double? { derived.stepValues[today] }
    /// The server's step goal; an unset goal in progress is no goal.
    private var stepTarget: Double? {
        let target: Double? = data.progress.map(\.targets.steps) ?? derived.dailyStepTarget
        return target.flatMap { $0 > 0 ? $0 : nil }
    }
    private var sleepTarget: Double? { snapshot.goals.sleepHours }

    private var weekSessions: [JarvisHealthSession] {
        derived.countedSessions.filter { derived.week.contains($0.day) && $0.day <= today }
    }

    private func number(_ value: Double?) -> String { value.map { format.number($0) } ?? "—" }

    private func share(_ value: Double?, of target: Double?) -> Double {
        guard let value, let target, target > 0 else { return 0 }
        return value / target
    }

    // MARK: Shared pieces

    private func caption(_ text: String) -> some View {
        Text(text).jarvisType(.caption).foregroundStyle(palette.inkMuted)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func figure(_ label: String, _ value: String, unit: String? = nil) -> some View {
        JarvisHealthReadout(fact: JarvisHealthFact(label: label, value: value, unit: unit))
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func placeholder(height: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisSkeletonLine(width: theme.size.statMinimumWidth, height: theme.size.skeletonLineHeight * 2)
            JarvisSkeletonLine(height: height)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(JarvisHealthCopy(language: snapshot.language).text(.loading))
    }

    private var couldNotLoad: some View {
        JarvisFailureNotice(title: "Could not load", actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry),
                            action: actions.retry)
    }

    /// Old numbers dim while a refresh runs or after it failed.
    private func isDimmed(_ reads: [JarvisHealthRead]) -> Bool {
        reads.contains { !$0.items.isEmpty }
            && (snapshot.isRefreshing || data.loading || reads.contains { $0.isStale || $0.awaitingRefresh })
    }

    private func framed<Card: View>(_ card: Card, id: String, dimmed: Bool = false) -> some View {
        card
            .jarvisStale(dimmed)
            .overlay(alignment: .top) { if dimmed && (snapshot.isRefreshing || data.loading) { JarvisRefreshLine() } }
            .jarvisTypeBoundary()
            .accessibilityIdentifier("health.overview.\(id)")
    }

    // MARK: Health Briefing

    private var briefingSummary: String? {
        let workoutsKnown = data.workouts.state == .available || data.workouts.state == .empty
            || !data.workouts.items.isEmpty
        let gym = weekSessions.filter { $0.kind == .gym }
        return JarvisHealthBriefing.summary(
            protein: protein, energy: energy, gymDone: workoutsKnown ? gym.count : nil,
            gymTarget: derived.gymTarget, trainedToday: gym.contains { $0.day == today },
            number: { format.number($0) }
        )
    }

    private var briefingCard: some View {
        framed(JarvisPanel(title: "Health Briefing", accessory: { caption("Today") }) {
            if let summary = briefingSummary {
                Text(summary).jarvisType(.body).foregroundStyle(palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
            } else if data.loading {
                placeholder(height: theme.size.skeletonLineHeight)
            } else {
                JarvisHealthNote(text: "No figures for today yet.")
            }
            if let weekly = data.weekly { weeklyAssessment(weekly) }
        }, id: "briefing")
    }

    private func weeklyAssessment(_ weekly: JarvisHealthWeeklyAssessment) -> some View {
        let sections: [(title: String, group: JarvisHealthWeeklyAssessment.Group)] = [
            ("Training", .training), ("Nutrition", .nutrition), ("Body", .body),
        ]
        return DisclosureGroup {
            VStack(alignment: .leading, spacing: theme.spacing.small) {
                ForEach(sections, id: \.title) { section in
                    if let text = weekly.paragraph(section.group) {
                        VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                            caption(section.title)
                            Text(text).jarvisType(.bodySmall).foregroundStyle(palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text("Weekly assessment · \(format.day(weekly.current.from)) – \(format.day(weekly.current.to))")
                .jarvisType(.subheading).foregroundStyle(palette.ink)
        }
        .tint(JarvisPalette.shared.primaryColor)
        .accessibilityIdentifier("health.overview.weekly")
    }

    // MARK: Today

    private var todayCard: some View {
        let energy = energy
        return framed(JarvisPanel(title: "Today", accessory: { caption(format.day(today)) }) {
            if snapshot.calories == nil && data.budgetFailure == nil && data.loading {
                placeholder(height: theme.size.skeletonLineHeight * 3)
            } else {
                burned(energy)
                if snapshot.calories == nil && data.budgetFailure != nil { couldNotLoad }
                calories(energy)
                proteinRows
                stepsAndSleep
                budgetDisclosure(energy)
            }
        }, id: "today", dimmed: isDimmed([data.nutritionDays]))
    }

    private func burned(_ energy: JarvisDailyEnergy) -> some View {
        let resting = energy.restingBurned
        let active = energy.activeBurned
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            caption("Burned so far")
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.xxSmall) {
                Text(number(energy.burned)).jarvisType(.numLG).foregroundStyle(palette.ink)
                caption("kcal")
            }
            if let resting, let active, resting + active > 0 {
                JarvisSplitBar(parts: [(value: resting, color: palette.inkFaint), (value: active, color: palette.data1)])
            }
            JarvisLegend(items: [
                JarvisLegendItem(id: "resting", title: "resting", value: number(resting), color: palette.inkFaint),
                JarvisLegendItem(id: "active", title: "active", value: number(active), color: palette.data1),
            ])
        }
        .accessibilityElement(children: .combine)
    }

    private func calories(_ energy: JarvisDailyEnergy) -> some View {
        let isOver = energy.left.map { $0 < 0 } == true
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            JarvisRowButton(identifier: "health.overview.nutrition", action: { open(.nutrition) }) {
                HStack(alignment: .top, spacing: theme.spacing.medium) {
                    figure("Eaten", number(energy.eaten), unit: "kcal")
                    figure(isOver ? "Over budget" : "Left to eat", number(energy.left.map { abs($0) }), unit: "kcal")
                }
            }
            .accessibilityHint("Opens Nutrition")
            JarvisProgressLine(fraction: share(energy.eaten, of: energy.budget),
                               color: isOver ? palette.critical : palette.accent)
            HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                caption(energy.budget.map { "\(format.number($0)) kcal budget" } ?? "Budget not available")
                Spacer(minLength: 0)
                if let deficit = energy.deficit, deficit > 0 { caption("\(format.number(deficit)) kcal deficit included") }
            }
        }
    }

    private var proteinRows: some View {
        let protein = protein
        return VStack(alignment: .leading, spacing: theme.spacing.xSmall) {
            JarvisRowButton(identifier: "health.overview.protein", action: { open(.nutrition) }) {
                HStack(alignment: .top, spacing: theme.spacing.medium) {
                    figure("Protein eaten", number(protein.eaten), unit: "g")
                    figure("Left to eat", number(protein.left), unit: "g")
                }
            }
            .accessibilityHint("Opens Nutrition")
            JarvisProgressLine(fraction: share(protein.eaten, of: protein.target), color: palette.data2)
            caption(proteinCaption(protein))
        }
    }

    private func proteinCaption(_ protein: JarvisDailyProtein) -> String {
        var text = "No protein target"
        if let target = protein.target {
            text = "\(format.number(target)) g target"
            if let eaten = protein.eaten, eaten >= target {
                let over = eaten - target
                text = over >= 0.5 ? "Goal reached · +\(format.number(over)) g" : "Goal reached"
            }
        }
        if protein.unknownMeals > 0 {
            text += " · \(protein.unknownMeals) \(protein.unknownMeals == 1 ? "meal" : "meals") without protein"
        }
        return text
    }

    private var stepsAndSleep: some View {
        let night = night(on: today)
        return HStack(alignment: .top, spacing: theme.spacing.medium) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                figure("Steps", stepsValue)
                JarvisProgressLine(fraction: share(steps, of: stepTarget), color: palette.data3)
                caption(stepsCaption)
            }
            JarvisRowButton(identifier: "health.overview.sleepToday", action: showSleep) {
                VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                    figure("Sleep", night.map { format.hours($0.total) } ?? "—")
                    JarvisProgressLine(
                        fraction: night.map { JarvisSleepGoal.fraction(total: $0.total, goal: sleepTarget) } ?? 0,
                        color: palette.data4
                    )
                    caption(sleepCaption(night))
                }
            }
            .accessibilityHint("Shows sleep stages")
        }
    }

    private var stepsValue: String {
        guard let steps else { return "—" }
        guard let stepTarget else { return format.number(steps) }
        return steps >= stepTarget ? "Goal reached" : "\(format.number(stepTarget - steps)) left"
    }

    private var stepsCaption: String {
        guard let stepTarget else { return "No step goal" }
        return "\(number(steps)) of \(format.number(stepTarget))"
    }

    private func sleepCaption(_ night: Night?) -> String {
        guard let night else { return "Not recorded" }
        guard let target = sleepTarget else { return snapshot.sleepGoalUnavailable ? "Goal unavailable" : "Last night" }
        let short = target - night.total
        return short >= 1.0 / 60 ? "\(format.hours(short)) short of \(format.hours(target))" : "Goal reached"
    }

    @ViewBuilder private func budgetDisclosure(_ energy: JarvisDailyEnergy) -> some View {
        if let resting = energy.restingTarget, let active = energy.budgetActive,
           let budget = energy.budget {
            DisclosureGroup {
                caption(budgetSentence(energy, resting: resting, active: active, budget: budget))
                    .frame(maxWidth: .infinity, alignment: .leading)
            } label: {
                Text("Calorie budget").jarvisType(.subheading).foregroundStyle(palette.ink)
            }
            .tint(JarvisPalette.shared.primaryColor)
            .accessibilityIdentifier("health.overview.budget")
        }
    }

    private func budgetSentence(_ energy: JarvisDailyEnergy, resting: Double, active: Double, budget: Double) -> String {
        var text = "\(format.number(resting)) resting target for the full day + \(format.number(active)) active so far"
        if let deficit = energy.deficit { text += " \u{2212} \(format.number(deficit)) planned deficit" }
        text += " = \(format.number(budget)) kcal."
        if let eaten = energy.eaten, let left = energy.left {
            text += " After \(format.number(eaten)) eaten, you "
            text += left >= 0 ? "have \(format.number(left)) kcal left." : "are \(format.number(-left)) kcal over."
        }
        return text
    }

    // MARK: Training

    private var trainingCard: some View {
        let read = data.workouts
        let week = weekSessions
        let latest = derived.countedSessions.first { $0.day <= today }
        let period = derived.countedSessions(in: span)
        return framed(JarvisPanel(title: "Training", accessory: {
            JarvisLabelledButton(title: "Details", trailingSystemImage: "chevron.right",
                                 identifier: "health.overview.openTraining", isCompact: true,
                                 hint: "Opens Training", action: { open(.training) })
        }) {
            if read.items.isEmpty && read.state != .empty && read.state != .available {
                JarvisHealthReadStatus(read: read, emptyText: "No workout logged.", language: snapshot.language,
                                       retry: actions.retry)
            } else {
                HStack(alignment: .top, spacing: theme.spacing.medium) {
                    figure("Gym this week", sessionCount(week.filter { $0.kind == .gym }.count, derived.gymTarget))
                    figure("Runs this week", sessionCount(week.filter { $0.kind == .run }.count, derived.runTarget))
                }
                JarvisKeyValueRow(
                    label: span.periodTitle,
                    value: "Gym \(period.filter { $0.kind == .gym }.count) · Runs \(period.filter { $0.kind == .run }.count)",
                    showsTopDivider: true
                )
                if let latest { latestWorkout(latest) } else { caption("No workout logged.") }
            }
        }, id: "training", dimmed: isDimmed([read]))
    }

    private func sessionCount(_ done: Int, _ target: Double?) -> String {
        guard let target, target > 0 else { return "\(done)" }
        return "\(done)/\(format.number(target))"
    }

    private func latestWorkout(_ session: JarvisHealthSession) -> some View {
        let name = session.muscleGroups.isEmpty ? session.name : session.muscleGroups.map(\.title).joined(separator: ", ")
        return HStack(spacing: theme.spacing.small) {
            caption("\(name) · \(session.day == today ? "Today" : format.day(session.day))")
            Spacer(minLength: 0)
            JarvisLabelledButton(title: "View workout", trailingSystemImage: "chevron.right",
                                 identifier: "health.overview.viewWorkout", isCompact: true,
                                 action: { open(.training) })
        }
    }

    // MARK: Body composition

    /// The newest dated reading of each measure, with its change inside the selected period. Never an average.
    private var bodyCard: some View {
        let readings = derived.window(span).map { derived.body.latest(in: $0) } ?? []
        return framed(JarvisPanel(title: "Body composition") {
            if readings.isEmpty {
                bodyStatus
            } else {
                VStack(spacing: 0) {
                    ForEach(readings) { reading in
                        if reading.id != readings.first?.id { JarvisDivider() }
                        bodyRow(reading)
                    }
                }
                DisclosureGroup {
                    caption("The newest reading of each measure from Apple Health. The change is from the first "
                        + "reading in the selected period to that one. Fat mass uses weight and body fat from the "
                        + "same day. Lean mass includes water, bone and organs as well as muscle.")
                        .frame(maxWidth: .infinity, alignment: .leading)
                } label: {
                    Text("Scale readings and sources").jarvisType(.subheading).foregroundStyle(palette.ink)
                }
                .tint(JarvisPalette.shared.primaryColor)
            }
        }, id: "body", dimmed: isDimmed(data.bodyMetrics.map(\.read)))
    }

    @ViewBuilder private var bodyStatus: some View {
        let states = data.bodyMetrics.map(\.read.state) + [data.metricCatalog.state]
        if states.contains(.loading) || (data.bodyMetrics.isEmpty && data.loading) {
            placeholder(height: theme.size.skeletonLineHeight)
        } else if states.contains(.failed) || states.contains(.offline) {
            couldNotLoad
        } else if data.metricCatalog.state == .notServed {
            JarvisHealthNote(text: "Body composition is not available.")
        } else {
            JarvisHealthNote(text: "No body readings in the last year.")
        }
    }

    private func bodyRow(_ reading: JarvisHealthBodyReading) -> some View {
        let title: String
        let lowerIsBetter: Bool?
        switch reading.measure {
        case .fatMass: (title, lowerIsBetter) = ("Fat mass", true)
        case .leanMass: (title, lowerIsBetter) = ("Lean mass", false)
        case .weight: (title, lowerIsBetter) = ("Weight", nil)
        case .bodyFat: (title, lowerIsBetter) = ("Body fat", true)
        }
        // At accessibility text sizes each value goes under its label.
        let isStacked = dynamicTypeSize.isAccessibilitySize
        let layout = isStacked
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.xxSmall))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: theme.spacing.small))
        return VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
            layout {
                Text(title).jarvisType(.body).foregroundStyle(palette.ink)
                if !isStacked { Spacer(minLength: 0) }
                Text("\(format.number(reading.value, fraction: 1)) \(reading.unit)")
                    .jarvisType(.subheading).monospacedDigit().foregroundStyle(palette.ink)
            }
            layout {
                caption(reading.day == today ? "Today" : format.day(reading.day))
                if !isStacked { Spacer(minLength: 0) }
                if let change = reading.change {
                    bodyChange(change, unit: reading.unit == "%" ? "pp" : reading.unit, lowerIsBetter: lowerIsBetter)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, theme.spacing.xSmall)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private func bodyChange(
        _ change: JarvisHealthBodyReading.Change, unit: String, lowerIsBetter: Bool?
    ) -> some View {
        if abs(change.value) < 0.05 {
            caption("No change since \(format.day(change.since))")
        } else {
            HStack(spacing: theme.spacing.xxSmall) {
                JarvisDelta(text: "\(format.number(abs(change.value), fraction: 1)) \(unit)", isUp: change.value > 0,
                            isGood: lowerIsBetter.map { $0 == (change.value < 0) })
                caption("since \(format.day(change.since))")
            }
        }
    }

    // MARK: Sleep

    private struct Night {
        let date: String
        let total: Double
        var awake: Double?
        var rem: Double?
        var core: Double?
        var deep: Double?

        var stages: [(stage: JarvisSleepStage, hours: Double)] {
            let all: [(JarvisSleepStage, Double?)] = [(.awake, awake), (.rem, rem), (.core, core), (.deep, deep)]
            return all.compactMap { stage, hours in hours.flatMap { $0 > 0 ? (stage: stage, hours: $0) : nil } }
        }
    }

    /// The server's night with its stored stages.
    private func night(on day: String) -> Night? {
        let stored = derived.nights[day]
        guard let total = JarvisHealthProgress.nightHours(
            on: day, in: [data.progress, data.monthProgress], stored: stored?.total
        ) else { return nil }
        return Night(date: day, total: total, awake: stored?.awake, rem: stored?.rem, core: stored?.light,
                     deep: stored?.deep)
    }

    /// One bar a night up to 4 weeks, one bar a week (the average of its recorded nights) beyond.
    private var sleepCard: some View {
        let window = derived.window(span)
        let nights = (window?.days ?? []).compactMap { night(on: $0) }
        let byDay = Dictionary(nights.map { ($0.date, $0) }) { _, newest in newest }
        let hours = byDay.mapValues(\.total)
        let buckets = window?.buckets(span.grain) ?? []
        let filled = buckets.filter { JarvisHealthBuckets.average(hours, in: $0) != nil }
        let selected = filled.first { $0.id == selectedNight } ?? filled.last
        let average = nights.isEmpty ? nil : nights.map(\.total).reduce(0, +) / Double(nights.count)
        return framed(JarvisPanel(title: "Sleep", accessory: {
            if let average, let window {
                caption("\(nights.count) of \(window.dayCount) nights · \(format.hours(average)) avg")
            }
        }) {
            if let selected {
                JarvisStackedBarChart(
                    buckets: buckets.map { bucket($0, nights: byDay, hours: hours) },
                    height: JarvisHealthLayout.overviewNightsHeight,
                    selectedID: selectedNight, onSelect: { selectedNight = $0 }
                )
                if span.grain == .day, let night = byDay[selected.start] {
                    nightDetail(night)
                } else {
                    weekDetail(selected, hours: hours)
                }
            } else {
                JarvisHealthReadStatus(read: data.sleep, emptyText: "No sleep recorded in the selected period.",
                                       language: snapshot.language, retry: actions.retry)
            }
        }, id: "sleep", dimmed: isDimmed([data.sleep]))
    }

    private func bucket(
        _ bucket: JarvisHealthBucket, nights: [String: Night], hours: [String: Double]
    ) -> JarvisStackedBarBucket {
        var segments: [JarvisStackedBarSegment] = []
        if span.grain == .day, let night = nights[bucket.start] {
            // The chart stacks the first segment at the bottom.
            segments = night.stages.reversed().map {
                JarvisStackedBarSegment(id: $0.stage.rawValue, value: $0.hours, color: $0.stage.color(palette))
            }
        }
        if segments.isEmpty, let average = JarvisHealthBuckets.average(hours, in: bucket) {
            segments = [JarvisStackedBarSegment(id: "asleep", value: average, color: palette.data1)]
        }
        let label = span == .week ? format.weekday(bucket.start) : format.day(bucket.start)
        return JarvisStackedBarBucket(id: bucket.id, label: label, segments: segments)
    }

    private func weekDetail(_ week: JarvisHealthBucket, hours: [String: Double]) -> some View {
        let recorded = hours.keys.filter(week.contains).count
        return HStack(alignment: .firstTextBaseline) {
            Text("\(format.day(week.start)) – \(format.day(week.end))")
                .jarvisType(.subheading).foregroundStyle(palette.ink)
            Spacer(minLength: 0)
            if let average = JarvisHealthBuckets.average(hours, in: week) {
                caption("\(format.hours(average)) avg of \(recorded) \(recorded == 1 ? "night" : "nights")")
            }
        }
    }

    private func nightDetail(_ night: Night) -> some View {
        VStack(alignment: .leading, spacing: theme.spacing.small) {
            HStack(alignment: .firstTextBaseline) {
                Text(night.date == today ? "Last night" : format.day(night.date))
                    .jarvisType(.subheading).foregroundStyle(palette.ink)
                Spacer(minLength: 0)
                caption("\(format.hours(night.total)) asleep")
            }
            if night.date == today && !snapshot.night.segments.isEmpty {
                JarvisHypnogram(timeline: snapshot.night, format: format)
            }
            if !night.stages.isEmpty {
                JarvisLegend(items: night.stages.map {
                    JarvisLegendItem(id: $0.stage.rawValue, title: $0.stage.title, value: format.hours($0.hours),
                                     color: $0.stage.color(palette))
                })
            }
        }
    }
}
