import Charts
import Foundation
import JarvisCore
import SwiftUI

private enum JarvisHealthDashboardMetrics {
    static let healthLegendDotSize: CGFloat = 8
    static let healthDonutInnerRatio: CGFloat = 0.78
    static let healthHeroRingSize: CGFloat = 96
}

enum JarvisHealthMetrics {
    static let chartHeight: CGFloat = 100
    static let targetLineWidth: CGFloat = 1
    static let targetLineDash: [CGFloat] = [4, 3]
}

struct JarvisHealthRingsSection<Accessory: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.jarvisTheme) private var theme
    let data: JarvisHealthDashboardData
    let period: JarvisHealthPeriod
    let language: JarvisAppLanguage
    let accessory: Accessory
    var fillsHeight = false

    init(
        data: JarvisHealthDashboardData,
        period: JarvisHealthPeriod,
        language: JarvisAppLanguage,
        @ViewBuilder accessory: () -> Accessory
    ) {
        self.data = data
        self.period = period
        self.language = language
        self.accessory = accessory()
    }

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }

    var body: some View {
        JarvisPageHeroCard(title: copy.text(.training), accessory: { accessory }) {
            JarvisThemeVStack(alignment: .leading, spacing: .large) {
                JarvisThemeHStack(spacing: .large) {
                    workoutDonut
                    JarvisThemeVStack(spacing: .medium) {
                        workoutLegend(.gym, title: .gym, tint: JarvisPalette.shared.primaryColor)
                        workoutLegend(.run, title: .run, tint: JarvisPalette.shared.secondaryColor)
                    }
                }
                Divider()
                let layout = dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: theme.spacing.medium))
                    : AnyLayout(HStackLayout(alignment: .top, spacing: theme.spacing.large))
                layout {
                    trainingStat(stepCount.map { formatNumber($0, language: language) } ?? "—", title: .steps)
                    trainingStat(activityValue(exerciseTotal), title: .activeTime)
                    trainingStat(activityValue(energyTotal), title: .activeKcal)
                }
                .fixedSize(horizontal: false, vertical: true)
                JarvisHealthBarChart(
                    values: JarvisHealthChartValues(values: stepDays, endingOn: period.endDate,
                        count: max(period.dayCount, 7), target: data.trainingTargets?.targets.dailySteps),
                    unit: copy.text(.steps), title: copy.text(.steps), identifier: "health.chart.steps",
                    language: language, state: data.steps.state, format: { formatNumber($0, language: language) }
                )
            }
        }
        .fillingHeight(fillsHeight)
    }

    private var workoutTotal: Double? {
        guard let gym = workoutCount(.gym), let run = workoutCount(.run) else { return nil }
        return gym + run
    }

    private var totalTarget: Double? {
        guard let gym = target(.gym), let run = target(.run) else { return nil }
        return gym + run
    }

    private func target(_ kind: JarvisHealthLogic.WorkoutKind) -> Double? {
        JarvisHealthLogic.scaledWeeklyTarget(kind == .gym
            ? data.trainingTargets?.targets.gymSessionsPerWeek : data.trainingTargets?.targets.runSessionsPerWeek,
            days: period.dayCount)
    }

    private var workoutDonut: some View {
        let gym = workoutCount(.gym) ?? 0
        let run = workoutCount(.run) ?? 0
        let remaining = max((totalTarget ?? gym + run) - gym - run, 0)
        return Chart {
            SectorMark(angle: .value("Gym", gym), innerRadius: .ratio(JarvisHealthDashboardMetrics.healthDonutInnerRatio))
                .foregroundStyle(JarvisPalette.shared.primaryColor)
            SectorMark(angle: .value("Run", run), innerRadius: .ratio(JarvisHealthDashboardMetrics.healthDonutInnerRatio))
                .foregroundStyle(JarvisPalette.shared.secondaryColor)
            SectorMark(angle: .value("Remaining", gym + run + remaining == 0 ? 1 : remaining), innerRadius: .ratio(JarvisHealthDashboardMetrics.healthDonutInnerRatio))
                .foregroundStyle(Color.secondary.opacity(0.2))
        }
        .chartLegend(.hidden)
        .frame(width: JarvisHealthDashboardMetrics.healthHeroRingSize, height: JarvisHealthDashboardMetrics.healthHeroRingSize)
        .overlay {
            JarvisThemeVStack(spacing: .xSmall) {
                Text(workoutTotal.map { formatNumber($0, language: language) } ?? "—").jarvisType(.numXL)
                Text(totalTarget.map { String(format: copy.text(.totalTarget), formatNumber($0, language: language)) }
                    ?? (data.trainingTargets == nil ? "—" : copy.text(.noTarget))).jarvisType(.micro).foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(copy.text(.training))
        .accessibilityValue(workoutTotal.map { formatNumber($0, language: language) } ?? copy.text(.unavailable))
        .accessibilityIdentifier("health.training.donut")
    }

    private func workoutLegend(_ kind: JarvisHealthLogic.WorkoutKind, title: JarvisHealthLocalizationKey, tint: Color) -> some View {
        HStack {
            Circle().fill(tint).frame(width: JarvisHealthDashboardMetrics.healthLegendDotSize, height: JarvisHealthDashboardMetrics.healthLegendDotSize).accessibilityHidden(true)
            Text(copy.text(title)).jarvisType(.bodySmall)
            Spacer(minLength: 0)
            Text("\(workoutCount(kind).map { formatNumber($0, language: language) } ?? "—") / \(target(kind).map { formatNumber($0, language: language) } ?? "—")")
                .jarvisType(.subheading)
        }
        .accessibilityElement(children: .combine)
    }

    private func trainingStat(_ value: String, title: JarvisHealthLocalizationKey) -> some View {
        JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
            Text(value).jarvisType(.numLG)
            Text(copy.text(title)).jarvisType(.caption).foregroundStyle(JarvisTextTone.secondary.style)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private var stepDays: [String: Double] {
        data.steps.items.reduce(into: [:]) { days, row in
            if row["unit"]?.stringValue == "count", let day = date(row["metric_date"]), let value = row["value"]?.numberValue {
                days[day] = value
            }
        }
    }

    private var exerciseTotal: JarvisActivityTotal {
        (data.dailyActivity ?? JarvisDailyActivitySnapshot(days: [:], fetchedAt: data.activityNow))
            .total(\.exerciseMinutes, period: period, now: data.activityNow, stale: data.dailyActivityStale)
    }

    private var energyTotal: JarvisActivityTotal {
        (data.dailyActivity ?? JarvisDailyActivitySnapshot(days: [:], fetchedAt: data.activityNow))
            .total(\.activeKilocalories, period: period, now: data.activityNow, stale: data.dailyActivityStale)
    }

    private func activityValue(_ total: JarvisActivityTotal) -> String {
        guard let raw = total.value, let value = Int(exactly: raw.rounded()) else { return "—" }
        return (total.availability == .partial ? "≥ " : "") + JarvisNumberFormat.compact(value, language: language)
    }

    var activityIssue: JarvisHealthLocalizationKey? {
        guard data.activeEnergy.state != .loading, data.exerciseTime.state != .loading else { return nil }
        let states = [energyTotal.availability, exerciseTotal.availability]
        if states.contains(.stale) { return .activityStale }
        if states.contains(.unavailable) { return .activityUnavailable }
        if states.contains(.partial) { return .activityPartial }
        return nil
    }

    private var scaledStepsTarget: Double? {
        guard let target = data.trainingTargets?.targets.dailySteps else { return nil }
        return target * Double(period.dayCount)
    }

    func phraseInput(isToday: Bool) -> JarvisHealthPagePhrase.Input {
        JarvisHealthPagePhrase.Input(
            isToday: isToday,
            gymDone: Int(workoutCount(.gym) ?? 0),
            gymTarget: JarvisHealthLogic.scaledWeeklyTarget(data.trainingTargets?.targets.gymSessionsPerWeek, days: period.dayCount),
            steps: stepCount,
            stepsTarget: scaledStepsTarget
        )
    }

    private var stepCount: Double? {
        guard data.steps.state == .available else { return nil }
        let rows = data.steps.items.filter {
            date($0["metric_date"]).map { $0 >= period.startDate && $0 <= period.endDate } == true &&
                $0["unit"]?.stringValue == "count"
        }
        guard !rows.isEmpty else { return nil }
        return rows.compactMap { $0["value"]?.numberValue }.reduce(0, +)
    }

    private func workoutCount(_ kind: JarvisHealthLogic.WorkoutKind) -> Double? {
        guard data.workouts.state == .available || data.workouts.state == .empty else { return nil }
        return Double(data.workouts.items.filter { row in
            let date = date(row["workout_date"]) ?? date(row["start_at"])
            guard let date, date >= period.startDate, date <= period.endDate else { return false }
            return JarvisHealthLogic.workoutKind(
                type: row["workout_type"]?.stringValue,
                session: row["session"]?.stringValue,
                isManual: row["manual_workout_id"]?.stringValue != nil
            ) == kind
        }.count)
    }
}

extension JarvisHealthRingsSection {
    func fillingHeight(_ fills: Bool = true) -> Self {
        var copy = self
        copy.fillsHeight = fills
        return copy
    }
}

extension JarvisHealthRingsSection where Accessory == EmptyView {
    init(data: JarvisHealthDashboardData, period: JarvisHealthPeriod, language: JarvisAppLanguage) {
        self.init(data: data, period: period, language: language) { EmptyView() }
    }
}

struct JarvisHealthSessionsSection: View {
    let read: JarvisHealthRead
    let period: JarvisHealthPeriod
    let client: JarvisHealthClient?
    let capabilities: JarvisHealthCapabilities?
    let language: JarvisAppLanguage

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisSectionHeadline(copy.text(.recentSessions))
            JarvisRowGroup {
                if read.state == .loading {
                    JarvisHealthStateLine(state: .loading, language: language).jarvisListRow(separator: false)
                } else if read.state == .notServed || read.state == .failed || read.state == .offline {
                    JarvisHealthStateLine(state: read.state, language: language).jarvisListRow(separator: false)
                } else {
                    let sessions = recentSessions
                    if sessions.isEmpty {
                        Text(copy.text(.noSessions))
                            .jarvisType(.bodySmall)
                            .foregroundStyle(JarvisTextTone.secondary.style)
                            .jarvisListRow(separator: false)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(sessions.indices, id: \.self) { index in
                                sessionRow(sessions[index]).jarvisListRow(separator: index < sessions.count - 1)
                            }
                        }
                    }
                }
            }
        }
    }

    private var recentSessions: [[String: JSONValue]] {
        read.items.filter { row in
            guard JarvisHealthLogic.workoutKind(
                type: row["workout_type"]?.stringValue,
                session: row["session"]?.stringValue,
                isManual: row["manual_workout_id"]?.stringValue != nil
            ).isCountedWorkout else { return false }
            let day = date(row["workout_date"]) ?? date(row["start_at"])
            return day.map { $0 >= period.startDate && $0 <= period.endDate } == true
        }
        .sorted {
            (date($0["workout_date"]) ?? date($0["start_at"]) ?? "") >
                (date($1["workout_date"]) ?? date($1["start_at"]) ?? "")
        }
        .prefix(3)
        .map { $0 }
    }

    @ViewBuilder
    private func sessionRow(_ row: [String: JSONValue]) -> some View {
        let id = row["id"]?.stringValue
        let title = sessionTitle(row["workout_type"]?.stringValue)
        let dateText = date(row["workout_date"]) ?? date(row["start_at"]) ?? copy.text(.notRecorded)
        if let id, row["device_only"]?.booleanValue != true {
            NavigationLink {
                JarvisHealthDetailView(
                    client: client,
                    capabilities: capabilities,
                    kind: .workout(id, row),
                    language: language
                )
            } label: {
                sessionLabel(title: title, date: dateText, row: row)
            }
            .buttonStyle(.plain)
        } else {
            sessionLabel(title: title, date: dateText, row: row)
        }
    }

    private func sessionLabel(title: String, date: String, row: [String: JSONValue]) -> some View {
        JarvisThemeHStack(spacing: .medium) {
            Image(systemName: sessionSymbol(row["workout_type"]?.stringValue))
                .foregroundStyle(JarvisPalette.shared.primaryColor)
                .frame(width: JarvisSwiftUITheme.baseline.size.touchTarget)
                .accessibilityHidden(true)
            JarvisThemeVStack(alignment: .leading, spacing: .xSmall) {
                Text(title)
                    .jarvisType(.bodySmall).fontWeight(.medium)
                    .foregroundStyle(JarvisTextTone.primary.style)
                Text(JarvisHealthLocalization.formattedDate(date, language: language))
                    .jarvisType(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            Spacer(minLength: 0)
            if let duration = row["duration_seconds"]?.numberValue, duration >= 0 {
                Text(formatDuration(duration, language: language))
                    .jarvisType(.caption)
                    .foregroundStyle(JarvisTextTone.secondary.style)
            }
            if row["id"]?.stringValue != nil, row["device_only"]?.booleanValue != true {
                JarvisIcon(.chevronRight)
                    .jarvisType(.caption).fontWeight(.semibold)
                    .foregroundStyle(JarvisTextTone.tertiary.style)
                    .accessibilityHidden(true)
            }
        }
        .frame(minHeight: JarvisSwiftUITheme.baseline.size.touchTarget)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func sessionTitle(_ raw: String?) -> String {
        JarvisHealthLocalization.workoutName(raw, language: language)
    }

    private func sessionSymbol(_ raw: String?) -> String {
        switch JarvisHealthLogic.workoutKind(raw) {
        case .gym: "figure.strengthtraining.traditional"
        case .run: "figure.run"
        case .other: "figure.mixed.cardio"
        }
    }
}

struct JarvisHealthBodySection: View {
    let searchText: String
    let dashboardLoadID: UUID?
    let dashboard: JarvisHealthDashboardData
    let period: JarvisHealthPeriod
    let client: JarvisHealthClient?
    let language: JarvisAppLanguage
    @State private var range = JarvisHealthPeriodPreset.thirtyDays
    @State private var all = false
    @State private var historical = JarvisHealthRead.loading
    @State private var retry = 0

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }

    @State private var selectedTitle: JarvisHealthLocalizationKey?

    private let kinds: [(JarvisHealthLogic.BodyMetric, JarvisHealthLocalizationKey)] = [
        (.weight, .weight), (.fatPercent, .bodyFat), (.leanMass, .leanMass)
    ]

    private var metrics: [JarvisHealthMetricSeries] {
        let available = all ? kinds.compactMap { kind, title -> JarvisHealthMetricSeries? in
            let items = historical.items.filter { JarvisHealthLogic.bodyMetricName($0["metric_name"]?.stringValue, matching: kind) }
            guard let name = items.first?["metric_name"]?.stringValue else { return nil }
            let read = JarvisHealthRead(JarvisHealthStoredRead(items: items, hasMore: false, freshness: nil))
            return JarvisHealthMetricSeries(metricName: name, title: title, read: read)
        } : dashboard.bodyMetrics
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return available.filter { query.isEmpty || copy.text($0.title).localizedCaseInsensitiveContains(query)
            || $0.metricName.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        let catalog = all ? historical : dashboard.metricCatalog
        let available = metrics
        JarvisPageHeroCard(title: copy.text(.bodyTrend), accessory: {
            JarvisHistoryPeriodSelector(title: "Period", identifierPrefix: "health.body.period",
                items: JarvisHealthPeriodPreset.dashboardPresets.map {
                    JarvisTabItem(tag: $0, title: $0 == .today ? "Today" : "\($0.dayCount)d",
                                  identifier: "health.body.period.\($0.rawValue)")
                }, selection: $range, all: $all)
        }) {
            if catalog.state == .loading || (catalog.failure != nil && available.isEmpty) || catalog.state == .notServed {
                JarvisHealthStateLine(state: catalog.state, language: language)
                if all && catalog.failure != nil { Button("Retry") { retry += 1 } }
            } else if let selected = available.first(where: { $0.title == selectedTitle }) ?? available.first {
                if available.count > 1 {
                    JarvisPeriodSelector(title: copy.text(.bodyTrend), identifierPrefix: "health.body.metric",
                        items: available.map { JarvisTabItem(tag: $0.metricName, title: copy.text($0.title), identifier: "health.body.select." + $0.metricName) },
                        selection: Binding(get: { selected.metricName }, set: { name in
                            selectedTitle = available.first(where: { $0.metricName == name })?.title
                        }))
                }
                metricRow(selected).id(selected.metricName)
            } else {
                Text(copy.text(searchText.isEmpty ? .empty : .noResults)).jarvisType(.bodySmall).foregroundStyle(JarvisTextTone.secondary.style)
            }
        }
        .task(id: "\(all)-\(dashboardLoadID?.uuidString ?? "")-\(retry)") {
            guard all else { return }
            historical = .loading
            do {
                guard let client else { throw JarvisHealthFailure.unavailable }
                let items = try await client.bodyHistory()
                try Task.checkCancellation()
                historical = JarvisHealthRead(JarvisHealthStoredRead(items: items, hasMore: false, freshness: nil))
            } catch {
                if !Task.isCancelled { historical = JarvisHealthRead(error: error, previous: nil) }
            }
        }
    }

    private func metricRow(_ metric: JarvisHealthMetricSeries) -> some View {
        let firstDay = all ? metric.read.items.compactMap { date($0["metric_date"]) }.min() : nil
        let window = firstDay.flatMap { JarvisHealthPeriod(startDate: $0, endDate: period.endDate) }
            ?? JarvisHealthPeriod.make(range, now: dashboard.activityNow)
        return JarvisHealthBodyChart(metric: metric, period: window, client: client,
                                     capabilities: dashboard.capabilities, language: language,
                                     allBodyMetric: all ? kinds.first { $0.1 == metric.title }?.0 : nil)
    }
}

struct JarvisHealthPanel<Content: View>: View {
    let title: String
    let content: Content

    init(title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        JarvisThemeVStack(alignment: .leading, spacing: .medium) {
            JarvisSectionHeadline(title)
            JarvisThemeVStack(alignment: .leading, spacing: .medium) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .jarvisPadding(.large)
            .jarvisDashboardSurface()
        }
    }
}

struct JarvisHealthStateLine: View {
    let state: JarvisHealthReadState
    let language: JarvisAppLanguage

    private var copy: JarvisHealthCopy { JarvisHealthCopy(language: language) }

    var body: some View {
        JarvisThemeHStack(spacing: .xSmall) {
            if state == .loading {
                JarvisLoadingView()
                    .controlSize(.small)
                    .accessibilityHidden(true)
            } else if state == .offline {
                JarvisIcon(.wifiSlash)
                    .accessibilityHidden(true)
            } else if state == .failed {
                JarvisIcon(.exclamationmarkTriangle)
                    .accessibilityHidden(true)
            }
            Text(label)
                .jarvisType(.bodySmall)
                .foregroundStyle(JarvisTextTone.secondary.style)
        }
        .accessibilityElement(children: .combine)
    }

    private var label: String {
        switch state {
        case .loading: copy.text(.loading)
        case .available: copy.text(.fresh)
        case .empty: copy.text(.empty)
        case .notServed, .failed: copy.text(.unavailable)
        case .offline: copy.text(.offline)
        }
    }
}

struct JarvisHealthChartPoint: Identifiable {
    let date: Date
    let value: Double
    var isPartial = false
    var id: Date { date }
}

func formatNumber(_ value: Double, language: JarvisAppLanguage = .default) -> String {
    JarvisNumberFormat.compact(value, language: language)
}

func formatDuration(_ seconds: Double, language: JarvisAppLanguage) -> String {
    let totalMinutes = max(Int(seconds / 60), 0)
    let hours = totalMinutes / 60
    let minutes = totalMinutes % 60
    let copy = JarvisHealthCopy(language: language)
    let minuteText = "\(formatNumber(Double(minutes), language: language)) \(copy.text(.minuteShort))"
    guard hours > 0 else { return minuteText }
    return "\(formatNumber(Double(hours), language: language)) \(copy.text(.hourShort)) \(minuteText)"
}

func date(_ value: JSONValue?) -> String? {
    JarvisHealthLogic.day(value?.stringValue)
}

func parseDate(_ value: String) -> Date? {
    let input = DateFormatter()
    input.locale = Locale(identifier: "en_US_POSIX")
    input.calendar = Calendar(identifier: .gregorian)
    input.timeZone = TimeZone(secondsFromGMT: 0)
    input.dateFormat = "yyyy-MM-dd"
    return input.date(from: value)
}
