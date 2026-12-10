import JarvisCore
import SwiftUI

// MARK: - Body

struct JarvisHealthBodyTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    let span: JarvisHealthSpan
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    private struct Measure: Identifiable {
        let kind: JarvisHealthLogic.BodyMetric
        let title: String
        var id: String { title }
    }

    private let measures = [
        Measure(kind: .weight, title: "Weight"),
        Measure(kind: .fatPercent, title: "Body fat"),
        Measure(kind: .leanMass, title: "Lean mass"),
    ]

    private func trend(_ kind: JarvisHealthLogic.BodyMetric) -> JarvisBodyTrend? {
        JarvisHealthSeries.bodyTrend(snapshot, metric: kind, span: span)
    }

    private var isLoading: Bool {
        if span == .all { return snapshot.bodyAllLoading && snapshot.bodyAll == nil }
        return snapshot.data.metricCatalog.state == .loading
            || snapshot.data.bodyMetrics.contains { $0.read.state == .loading }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            ForEach(measures) { measure in panel(measure) }
            since
        }
    }

    private func panel(_ measure: Measure) -> some View {
        let palette = design.palette
        let series = trend(measure.kind)
        return JarvisPanel(title: measure.title, subtitle: span.title) {
            if let series, let latest = series.latest {
                HStack(alignment: .firstTextBaseline, spacing: theme.spacing.small) {
                    Text(format.number(latest.value, fraction: 1)).jarvisType(.numLG).foregroundStyle(palette.ink)
                    Text(latest.unit).jarvisType(.caption).foregroundStyle(palette.inkFaint)
                    Spacer(minLength: 0)
                    if let first = series.readings.first, series.readings.count > 1 {
                        let change = latest.value - first.value
                        JarvisDelta(text: format.signed(change, fraction: 1) + " " + latest.unit, isUp: change > 0)
                    }
                }
                JarvisTimeSeries(
                    points: series.readings.map { JarvisChartPoint(id: $0.id, date: $0.date, value: $0.value) },
                    unit: latest.unit, height: JarvisHealthLayout.bodyChartHeight
                )
                Text("Latest reading \(format.day(latest.day))").jarvisType(.caption).foregroundStyle(palette.inkFaint)
            } else if isLoading {
                JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
            } else if span == .all && snapshot.bodyAllFailed {
                JarvisFailureNotice(
                    title: JarvisHealthFailure.failed.title(language: snapshot.language),
                    actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry),
                    action: { Task { await actions.loadAllBody() } }
                )
            } else if let series = snapshot.data.bodyMetrics.first(where: { JarvisHealthLogic.bodyMetricName($0.metricName, matching: measure.kind) }),
                      series.read.failure != nil, series.read.items.isEmpty {
                JarvisHealthReadStatus(read: series.read, emptyText: "", language: snapshot.language, retry: actions.retry)
            } else {
                JarvisHealthNote(text: "No \(measure.title.lowercased()) reading in this span.")
            }
        }
    }

    private var since: some View {
        let palette = design.palette
        let weight = trend(.weight)
        let lean = trend(.leanMass)
        let fat = trend(.fatPercent)
        return JarvisPanel(title: sinceTitle(weight)) {
            if let facts = sinceFacts(weight: weight, lean: lean, fat: fat) {
                JarvisHealthFacts(facts: facts)
            } else if isLoading {
                JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
            } else {
                Text("Two weight readings are needed to show a change.").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
            }
        }
    }

    private func sinceFacts(weight: JarvisBodyTrend?, lean: JarvisBodyTrend?, fat: JarvisBodyTrend?) -> [JarvisHealthFact]? {
        guard let weight, let first = weight.readings.first, let last = weight.latest, weight.readings.count > 1 else { return nil }
        let change = last.value - first.value
        var facts = [JarvisHealthFact(label: "Weight", value: format.signed(change, fraction: 1), unit: last.unit)]
        if let days = JarvisHealthDays.daysBetween(first.day, last.day), days >= 7 {
            facts.append(JarvisHealthFact(label: "Per week", value: format.signed(change / (Double(days) / 7), fraction: 2), unit: last.unit))
        }
        if let lean, let leanFirst = lean.readings.first, let leanLast = lean.latest, lean.readings.count > 1,
           leanFirst.unit == leanLast.unit, leanLast.unit == last.unit {
            let leanChange = leanLast.value - leanFirst.value
            facts.append(JarvisHealthFact(label: "Of which fat", value: format.signed(change - leanChange, fraction: 1), unit: last.unit))
            facts.append(JarvisHealthFact(label: "Of which lean mass", value: format.signed(leanChange, fraction: 1), unit: last.unit))
        }
        if let fat, let fatFirst = fat.readings.first, let fatLast = fat.latest, fat.readings.count > 1 {
            facts.append(JarvisHealthFact(label: "Body fat", value: format.signed(fatLast.value - fatFirst.value, fraction: 1), unit: fatLast.unit))
        }
        return facts
    }

    private func sinceTitle(_ weight: JarvisBodyTrend?) -> String {
        if let first = weight?.readings.first { return "Since \(format.day(first.day))" }
        return "Change"
    }
}

// MARK: - Training

struct JarvisHealthTrainingTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme
    @State private var filter = Filter.all
    @State private var expanded: String?
    @State private var visibleSessions = 10
    @State private var visibleRecords = 10

    private enum Filter: String, CaseIterable, Identifiable {
        case all, gym, run
        var id: String { rawValue }
        var title: String {
            switch self {
            case .all: "All"
            case .gym: "Gym"
            case .run: "Run"
            }
        }
    }

    private let weekCount = 26

    private var read: JarvisHealthRead { snapshot.data.workouts }
    private var sessions: [JarvisHealthSession] { JarvisHealthSeries.sessions(read.items, language: snapshot.language) }
    private var targets: JarvisHealthTargets.Values? { snapshot.data.trainingTargets?.targets }
    private var weeks: [JarvisTrainingWeek] {
        JarvisTrainingWeeks.weeks(
            entries: JarvisHealthSeries.trainingEntries(sessions), today: snapshot.today, count: weekCount,
            gymTarget: targets?.gymSessionsPerWeek, runTarget: targets?.runSessionsPerWeek
        )
    }
    private var entries: [JarvisLiftEntry] { JarvisHealthSeries.liftEntries(snapshot.lifts) }
    private var records: [JarvisLiftRecord] { JarvisLiftStrength.records(entries) }

    var body: some View {
        VStack(alignment: .leading, spacing: theme.spacing.large) {
            logButtons
            againstTarget
            trainingTime
            sessionsPanel
            strength
            recordsPanel
        }
    }

    private var logButtons: some View {
        HStack(spacing: theme.spacing.small) {
            JarvisLabelledButton(
                title: "Log lift", systemImage: "dumbbell", identifier: "health.logLift",
                isDisabled: !snapshot.canLog, isFullWidth: true,
                hint: snapshot.canLog ? "" : JarvisHealthCopy(language: snapshot.language).text(.unavailable),
                role: .primary, action: actions.logLift
            )
            JarvisLabelledButton(
                title: "Log workout", systemImage: "figure.run", identifier: "health.logWorkout",
                isDisabled: !snapshot.canLog, isFullWidth: true,
                hint: snapshot.canLog ? "" : JarvisHealthCopy(language: snapshot.language).text(.unavailable),
                role: .standard, action: actions.logWorkout
            )
        }
    }

    private var targetText: String {
        let gym = targets?.gymSessionsPerWeek.flatMap { $0 > 0 ? $0 : nil }
        let run = targets?.runSessionsPerWeek.flatMap { $0 > 0 ? $0 : nil }
        switch (gym, run) {
        case let (gym?, run?): return "\(format.number(gym)) gym + \(format.number(run)) runs a week"
        case let (gym?, nil): return "\(format.number(gym)) gym sessions a week"
        case let (nil, run?): return "\(format.number(run)) runs a week"
        default: return "No weekly target is set. Set one in Settings."
        }
    }

    private var againstTarget: some View {
        let palette = design.palette
        let recent = Array(weeks.reversed().prefix(6))
        return JarvisPanel(title: "Against target") {
            Text(targetText).jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
            if sessions.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No workouts recorded yet.", language: snapshot.language, retry: actions.retry)
            } else {
                VStack(spacing: 0) {
                    JarvisHealthTableRow {
                        Text("Week of").frame(minWidth: JarvisHealthLayout.rowLabelWidth, alignment: .leading)
                        Spacer(minLength: 0)
                        Text("Gym").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Runs").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Min").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    }
                    .jarvisType(.caption).foregroundStyle(palette.inkFaint)
                    JarvisDivider()
                    ForEach(recent) { week in
                        JarvisHealthTableRow {
                            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                                Text(week.isCurrent ? "This week" : format.day(week.weekStart))
                                    .jarvisType(.bodySmall).foregroundStyle(palette.ink)
                                if week.isOnTarget {
                                    JarvisStatusMark(kind: .positive, title: "On target")
                                }
                            }
                            .frame(minWidth: JarvisHealthLayout.rowLabelWidth, alignment: .leading)
                            Spacer(minLength: 0)
                            Text("\(week.gym)").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                            Text("\(week.runs)").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                            Text(format.number(week.minutes)).frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        }
                        .jarvisType(.numSM).foregroundStyle(palette.ink)
                        .accessibilityElement(children: .combine)
                        JarvisDivider()
                    }
                }
            }
        }
    }

    private var trainingTime: some View {
        let palette = design.palette
        let finished = weeks.filter { !$0.isCurrent }
        let totalGym = weeks.reduce(0) { $0 + $1.gym }
        let totalRuns = weeks.reduce(0) { $0 + $1.runs }
        let totalMinutes = weeks.reduce(0) { $0 + $1.minutes }
        return JarvisPanel(title: "Training time", subtitle: "\(weekCount) weeks") {
            if sessions.isEmpty {
                JarvisHealthNote(text: "Weekly training time appears once a workout is recorded.")
            } else {
                JarvisTrainingBars(weeks: weeks)
                JarvisLegend(items: [
                    JarvisLegendItem(id: "gym", title: "Gym", value: nil, color: palette.data1),
                    JarvisLegendItem(id: "run", title: "Run", value: nil, color: palette.data2),
                ])
                JarvisHealthFacts(facts: [
                    JarvisHealthFact(label: "Sessions", value: "\(totalGym + totalRuns + otherCount)"),
                    JarvisHealthFact(label: "Gym a week", value: format.number(Double(totalGym) / Double(weekCount), fraction: 1)),
                    JarvisHealthFact(label: "Runs a week", value: format.number(Double(totalRuns) / Double(weekCount), fraction: 1)),
                    JarvisHealthFact(label: "Training time", value: format.minutes(totalMinutes)),
                    JarvisHealthFact(label: "Weeks on target", value: "\(finished.filter(\.isOnTarget).count)", unit: "of \(finished.count)"),
                    JarvisHealthFact(label: "Current run", value: "\(JarvisTrainingWeeks.currentRun(in: weeks))", unit: "weeks"),
                ])
            }
        }
    }

    private var otherCount: Int { sessions.filter { $0.kind == .other }.count }

    private var filtered: [JarvisHealthSession] {
        switch filter {
        case .all: sessions
        case .gym: sessions.filter { $0.kind == .gym }
        case .run: sessions.filter { $0.kind == .run }
        }
    }

    private var sessionsPanel: some View {
        let palette = design.palette
        let list = filtered
        let prDays = Set(records.filter(\.isPersonalRecord).map(\.entry.day))
        return JarvisPanel(title: "Sessions", subtitle: "\(sessions.count) in \(weekCount) weeks") {
            HStack(spacing: theme.spacing.small) {
                ForEach(Filter.allCases) { option in
                    JarvisChip(title: option.title, isOn: filter == option, isLarge: false, identifier: "health.sessions.\(option.rawValue)") {
                        filter = option
                        visibleSessions = 10
                    }
                }
            }
            if list.isEmpty {
                JarvisHealthReadStatus(read: read, emptyText: "No sessions of this kind.", language: snapshot.language, retry: actions.retry)
            } else {
                VStack(spacing: 0) {
                    JarvisHealthTableRow {
                        Spacer(minLength: 0)
                        Text("Min").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Avg bpm").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                        Text("Kcal").frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    }
                    .jarvisType(.caption).foregroundStyle(palette.inkFaint)
                    JarvisDivider()
                    ForEach(list.prefix(visibleSessions)) { session in
                        sessionRow(session, isPersonalRecordDay: session.kind == .gym && prDays.contains(session.day))
                        JarvisDivider()
                    }
                }
                if list.count > visibleSessions {
                    JarvisLabelledButton(title: "Show more", identifier: "health.sessions.more", isFullWidth: true) {
                        visibleSessions += 10
                    }
                }
            }
        }
    }

    private func sessionRow(_ session: JarvisHealthSession, isPersonalRecordDay: Bool) -> some View {
        let palette = design.palette
        let isOpen = expanded == session.id
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisRowButton(identifier: "health.session." + session.id, action: { expanded = isOpen ? nil : session.id }) {
                HStack(spacing: theme.spacing.small) {
                    VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                        Text(session.name).jarvisType(.body).foregroundStyle(palette.ink)
                        HStack(spacing: theme.spacing.small) {
                            Text(format.day(session.day)).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                            if isPersonalRecordDay {
                                Text("PR").jarvisType(.micro).foregroundStyle(palette.accentInk)
                            }
                        }
                    }
                    Spacer(minLength: 0)
                    Text(session.minutes.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    Text(session.averageHeartRate.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                    Text(session.kcal.map { format.number($0) } ?? "–")
                        .frame(minWidth: JarvisHealthLayout.numberColumnWidth, alignment: .trailing)
                }
                .jarvisType(.numSM).foregroundStyle(palette.ink)
            }
            .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
            if isOpen { sessionDetail(session) }
        }
    }

    private func sessionDetail(_ session: JarvisHealthSession) -> some View {
        let supportsSamples = snapshot.data.capabilities?.availableSources.contains(JarvisHealthSource.heartRate.rawValue) == true
        let language = snapshot.language
        let prs = records.filter { $0.isPersonalRecord && $0.entry.day == session.day && session.kind == .gym }
        return VStack(alignment: .leading, spacing: theme.spacing.small) {
            JarvisTrainingSession(
                rows: [session.row],
                name: { JarvisHealthSeries.workoutName($0, language: language) },
                language: language, client: snapshot.client, supportsSamples: supportsSamples
            )
            .id(session.id)
            ForEach(prs) { record in
                Text("PR \(record.entry.exercise) \(format.number(record.entry.weightKg, fraction: 1)) kg × \(record.entry.reps) logged that day")
                    .jarvisType(.bodySmall).foregroundStyle(design.palette.inkMuted)
            }
            JarvisHealthNote(text: "Heart-rate zones and the maximum are not available yet.")
        }
    }

    private var bodyWeightKg: Double? {
        guard let latest = JarvisHealthSeries.bodyTrend(snapshot, metric: .weight, span: .month)?.latest,
              latest.unit.lowercased() == "kg" else { return nil }
        return latest.value
    }

    private var strength: some View {
        let palette = design.palette
        let rows = JarvisLiftStrength.strength(entries: entries, today: snapshot.today, bodyWeightKg: bodyWeightKg)
        return JarvisPanel(title: "Strength", subtitle: "Estimated one-rep max") {
            if rows.isEmpty {
                liftStatus(emptyText: "No lifts logged yet.")
            } else {
                VStack(spacing: 0) {
                    ForEach(rows) { row in
                        JarvisHealthTableRow {
                            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                                Text(row.exercise).jarvisType(.body).foregroundStyle(palette.ink)
                                Text("best \(format.number(row.bestWeightKg, fraction: 1)) kg × \(row.bestReps)"
                                     + (row.multipleOfBodyWeight.map { " · \(format.number($0, fraction: 2)) × body weight" } ?? ""))
                                    .jarvisType(.caption).foregroundStyle(palette.inkMuted)
                            }
                            Spacer(minLength: 0)
                            VStack(alignment: .trailing, spacing: theme.spacing.xxSmall) {
                                Text("\(format.number(row.estimate, fraction: 1)) kg").jarvisType(.numSM).foregroundStyle(palette.ink)
                                if let change = row.change90Days {
                                    Text("\(format.signed(change, fraction: 1)) in 90 d").jarvisType(.caption).foregroundStyle(palette.inkMuted)
                                }
                            }
                        }
                        .accessibilityElement(children: .combine)
                        JarvisDivider()
                    }
                }
            }
        }
    }

    @ViewBuilder private func liftStatus(emptyText: String) -> some View {
        if snapshot.liftsLoading {
            JarvisSkeletonLine(height: theme.size.skeletonLineHeight)
        } else if snapshot.liftsFailed {
            JarvisFailureNotice(
                title: JarvisHealthFailure.failed.title(language: snapshot.language),
                actionTitle: JarvisHealthCopy(language: snapshot.language).text(.retry), action: actions.retryLifts
            )
        } else {
            JarvisHealthNote(text: emptyText)
        }
    }

    private var recordsPanel: some View {
        let list = records
        return JarvisPanel(title: "Records", subtitle: "\(list.count) lifts") {
            if list.isEmpty {
                liftStatus(emptyText: "No lifts logged yet.")
            } else {
                if snapshot.liftsFailed || snapshot.liftsPartial {
                    JarvisHealthNote(text: JarvisHealthCopy(language: snapshot.language).text(.partial))
                }
                VStack(spacing: 0) {
                    ForEach(list.prefix(visibleRecords)) { record in
                        recordRow(record)
                        JarvisDivider()
                    }
                }
                if list.count > visibleRecords {
                    JarvisLabelledButton(title: "Show more", identifier: "health.lifts.more", isFullWidth: true) {
                        visibleRecords += 10
                    }
                } else if snapshot.liftsHasMore {
                    JarvisLabelledButton(title: "Load older lifts", identifier: "health.lifts.loadMore", isFullWidth: true,
                                         action: actions.loadMoreLifts)
                }
                if snapshot.liftsFailed {
                    JarvisLabelledButton(title: JarvisHealthCopy(language: snapshot.language).text(.retry),
                                         identifier: "health.lifts.retry", isFullWidth: true, action: actions.retryLifts)
                }
            }
        }
    }

    private func recordRow(_ record: JarvisLiftRecord) -> some View {
        let palette = design.palette
        let index = Int(record.entry.id)
        let editable = index.flatMap { snapshot.lifts.indices.contains($0) ? JarvisEditableLift(row: snapshot.lifts[$0]) : nil }
        let content = HStack(spacing: theme.spacing.small) {
            VStack(alignment: .leading, spacing: theme.spacing.xxSmall) {
                Text(record.entry.exercise).jarvisType(.body).foregroundStyle(palette.ink)
                Text("\(format.day(record.entry.day)) · \(format.number(record.entry.weightKg, fraction: 1)) kg × \(record.entry.reps) × \(record.entry.sets)")
                    .jarvisType(.caption).foregroundStyle(palette.inkMuted)
            }
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: theme.spacing.xxSmall) {
                Text("\(format.number(record.estimate, fraction: 1)) kg").jarvisType(.numSM).foregroundStyle(palette.ink)
                if record.isPersonalRecord {
                    Text(record.gain.map { "PR " + format.signed($0, fraction: 1) } ?? "PR")
                        .jarvisType(.caption).foregroundStyle(palette.positive)
                } else if let gain = record.gain {
                    Text(format.signed(gain, fraction: 1)).jarvisType(.caption).foregroundStyle(palette.inkMuted)
                }
            }
        }
        return Group {
            if let editable {
                JarvisEditableRow(
                    identifier: "health.lift." + editable.id,
                    editTitle: "Edit", deleteTitle: "Delete",
                    isBusy: snapshot.deletingLiftID == editable.id,
                    onEdit: { actions.editLift(editable) },
                    onDelete: { actions.deleteLift(editable) }
                ) { content }
            } else {
                content.frame(minHeight: theme.size.touchTarget)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Overview

/// The first tab: one compact panel per area, built from the same readings as the tabs.
struct JarvisHealthOverviewTab: View {
    let snapshot: JarvisHealthSnapshot
    let actions: JarvisHealthActions
    let format: JarvisHealthFormat
    @Environment(\.jarvisDesign) private var design
    @Environment(\.jarvisTheme) private var theme

    var body: some View {
        let palette = design.palette
        let steps = JarvisHealthSeries.stepValues(snapshot.data.steps.items)
        let sessions = JarvisHealthSeries.sessions(snapshot.data.workouts.items, language: snapshot.language)
        let week = JarvisTrainingWeeks.weeks(
            entries: JarvisHealthSeries.trainingEntries(sessions), today: snapshot.today, count: 1,
            gymTarget: snapshot.data.trainingTargets?.targets.gymSessionsPerWeek,
            runTarget: snapshot.data.trainingTargets?.targets.runSessionsPerWeek
        ).last
        let nights = JarvisHealthSleepNight.nights(from: snapshot.data.sleep.items)
        let latestNight = nights.values.max { $0.date < $1.date }
        let budget = snapshot.data.todayBudget?.kcal
        let eaten = budget?.eatenKcal ?? snapshot.meals.compactMap(\.kcal).reduce(0, +)
        let hasEaten = budget != nil || !snapshot.meals.isEmpty
        let workoutsKnown = snapshot.data.workouts.state == .available || snapshot.data.workouts.state == .empty
        return VStack(alignment: .leading, spacing: theme.spacing.large) {
            JarvisPanel(title: "Today") {
                JarvisHealthFacts(facts: [
                    JarvisHealthFact(label: "Steps", value: steps[snapshot.today].map { format.number($0) } ?? "–"),
                    JarvisHealthFact(label: "Eaten", value: hasEaten ? format.number(eaten) : "–", unit: hasEaten ? "kcal" : nil),
                    JarvisHealthFact(label: "Last night", value: (snapshot.night.asleepHours > 0 ? snapshot.night.asleepHours : latestNight?.total).map { format.hours($0) } ?? "–"),
                ])
                if snapshot.data.steps.items.isEmpty && snapshot.data.steps.state != .loading {
                    JarvisHealthReadStatus(read: snapshot.data.steps, emptyText: "No steps recorded yet.", language: snapshot.language, retry: actions.retry)
                }
            }
            JarvisPanel(title: "Training this week") {
                if let week, workoutsKnown {
                    JarvisHealthFacts(facts: [
                        JarvisHealthFact(label: "Gym", value: "\(week.gym)"),
                        JarvisHealthFact(label: "Runs", value: "\(week.runs)"),
                        JarvisHealthFact(label: "Training time", value: format.minutes(week.minutes)),
                    ])
                    if week.isOnTarget {
                        JarvisStatusMark(kind: .positive, title: "On target")
                    }
                }
                HStack(spacing: theme.spacing.small) {
                    JarvisLabelledButton(
                        title: "Log lift", systemImage: "dumbbell", isDisabled: !snapshot.canLog, isFullWidth: true,
                        role: .primary, action: actions.logLift
                    )
                    JarvisLabelledButton(
                        title: "Log workout", systemImage: "figure.run", isDisabled: !snapshot.canLog, isFullWidth: true,
                        role: .standard, action: actions.logWorkout
                    )
                }
            }
            JarvisPanel(title: "Nutrition today") {
                HStack(spacing: theme.spacing.small) {
                    JarvisLabelledButton(
                        title: "Log meal", systemImage: "plus", isDisabled: !snapshot.canLogMeal, isFullWidth: true,
                        role: .standard, action: actions.logMeal
                    )
                }
                if snapshot.meals.isEmpty && !snapshot.mealsLoading {
                    Text("No meals logged today.").jarvisType(.bodySmall).foregroundStyle(palette.inkMuted)
                }
            }
        }
    }
}
