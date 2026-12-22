import Foundation
import JarvisCore

/// What the Health tabs draw, read out of the snapshot's rows once: the parsed series when the rows change, and each
/// period's figures the first time a tab asks for that period. A view body only reads the result, so a redraw never
/// parses a date or a row again. `JarvisHealthPage` keeps one per snapshot through `JarvisHealthDerivedCache`.
@MainActor
final class JarvisHealthDerived {
    let today: String
    let format: JarvisHealthFormat
    let stepValues: [String: Double]
    let nights: [String: JarvisHealthSleepNight]
    /// Hours asleep by the night's `sleep_date`.
    let sleepHours: [String: Double]
    let latestNight: JarvisHealthSleepNight?
    /// All recorded activities newest first.
    let sessions: [JarvisHealthSession]
    /// Counted workouts (gym and runs only) newest first.
    let countedSessions: [JarvisHealthSession]
    let loggedDays: Set<String>
    let kcal: [String: Double]
    let protein: [String: Double]
    /// The calendar week in progress, Monday first: the Overview's goals are weekly.
    let week: [String]
    let sleepWeek: JarvisSleepWeek
    let dailyStepTarget: Double?
    let gymTarget: Double?
    let runTarget: Double?

    private let snapshot: JarvisHealthSnapshot
    private let entries: [JarvisTrainingEntry]
    private var windows: [JarvisHealthSpan: JarvisHealthWindow] = [:]
    private var trends: [String: JarvisBodyTrend?] = [:]
    private var stepsCache: [JarvisHealthSpan: JarvisHealthStepsPeriod] = [:]
    private var sleepCache: [JarvisHealthSpan: JarvisHealthSleepPeriod] = [:]
    private var nutritionCache: [JarvisHealthSpan: JarvisHealthNutritionPeriod] = [:]
    private var trainingCache: [JarvisHealthSpan: [JarvisTrainingWeek]] = [:]

    init(_ snapshot: JarvisHealthSnapshot) {
        self.snapshot = snapshot
        today = snapshot.today
        format = JarvisHealthFormat(language: snapshot.language)
        stepValues = JarvisHealthSeries.stepValues(snapshot.data.steps.items)
        nights = JarvisHealthSleepNight.nights(from: snapshot.data.sleep.items)
        sleepHours = nights.compactMapValues(\.total)
        latestNight = nights.values.max { $0.date < $1.date }
        sessions = JarvisHealthSeries.sessions(snapshot.data.workouts.items, language: snapshot.language)
        countedSessions = sessions.filter { $0.kind.isCountedWorkout }
        entries = JarvisHealthSeries.trainingEntries(countedSessions)
        loggedDays = JarvisHealthSeries.loggedDays(snapshot.data.nutritionDays.items)
        kcal = JarvisHealthNutritionDays.values(from: snapshot.data.nutritionDays.items, nutrient: .kcal)
        protein = JarvisHealthNutritionDays.values(from: snapshot.data.nutritionDays.items, nutrient: .protein)
        week = JarvisHealthWeek.days(of: snapshot.today)
        // No sleep target is served yet, so the week has none.
        sleepWeek = JarvisSleepWeek(hours: sleepHours, today: snapshot.today, target: nil)
        let targets = snapshot.data.trainingTargets?.targets
        dailyStepTarget = targets?.dailySteps.flatMap { $0 > 0 ? $0 : nil }
        gymTarget = targets?.gymSessionsPerWeek
        runTarget = targets?.runSessionsPerWeek
    }

    /// The days a period covers, the same for every tab; nil for All, which only Body offers.
    func window(_ span: JarvisHealthSpan) -> JarvisHealthWindow? {
        if let cached = windows[span] { return cached }
        guard let weeks = span.weeks, let window = JarvisHealthWindow(weeks: weeks, today: today) else { return nil }
        windows[span] = window
        return window
    }

    /// One body metric over a tab's period.
    func bodyTrend(_ metric: JarvisHealthLogic.BodyMetric, span: JarvisHealthSpan) -> JarvisBodyTrend? {
        memoTrend("\(metric)-\(span.rawValue)") { JarvisHealthSeries.bodyTrend(snapshot, metric: metric, span: span) }
    }

    /// One body metric over the Overview's twelve weeks.
    func overviewTrend(_ metric: JarvisHealthLogic.BodyMetric) -> JarvisBodyTrend? {
        memoTrend("\(metric)-overview") {
            guard let series = snapshot.data.bodyMetrics.first(where: { JarvisHealthLogic.bodyMetricName($0.metricName, matching: metric) }),
                  let start = JarvisHealthDays.adding(-(JarvisHealthDerived.overviewBodyDays - 1), to: today),
                  let period = JarvisHealthPeriod(startDate: start, endDate: today) else { return nil }
            return JarvisBodyTrend(rows: series.read.items, period: period)
        }
    }

    static let overviewBodyDays = 84

    private func memoTrend(_ key: String, _ make: () -> JarvisBodyTrend?) -> JarvisBodyTrend? {
        if let cached = trends[key] { return cached }
        let value = make()
        trends[key] = .some(value)
        return value
    }

    /// The rolling weeks of the Training tab's period, oldest first.
    func trainingWeeks(_ span: JarvisHealthSpan) -> [JarvisTrainingWeek] {
        if let cached = trainingCache[span] { return cached }
        guard let window = window(span) else { return [] }
        let value = JarvisTrainingWeeks.rolling(entries: entries, window: window, gymTarget: gymTarget, runTarget: runTarget)
        trainingCache[span] = value
        return value
    }

    /// All recorded activities inside the period, newest first.
    func sessions(in span: JarvisHealthSpan) -> [JarvisHealthSession] {
        guard let window = window(span) else { return sessions }
        return sessions.filter { window.contains($0.day) }
    }

    /// Counted workouts (gym and runs only) inside the period, newest first.
    func countedSessions(in span: JarvisHealthSpan) -> [JarvisHealthSession] {
        guard let window = window(span) else { return countedSessions }
        return countedSessions.filter { window.contains($0.day) }
    }

    func steps(_ span: JarvisHealthSpan) -> JarvisHealthStepsPeriod? {
        if let cached = stepsCache[span] { return cached }
        guard let window = window(span) else { return nil }
        let value = JarvisHealthStepsPeriod(values: stepValues, window: window, grain: span.grain, target: dailyStepTarget, format: format)
        stepsCache[span] = value
        return value
    }

    func sleep(_ span: JarvisHealthSpan) -> JarvisHealthSleepPeriod? {
        if let cached = sleepCache[span] { return cached }
        guard let window = window(span) else { return nil }
        let value = JarvisHealthSleepPeriod(nights: nights, window: window, grain: span.grain, format: format)
        sleepCache[span] = value
        return value
    }

    func nutrition(_ span: JarvisHealthSpan) -> JarvisHealthNutritionPeriod? {
        if let cached = nutritionCache[span] { return cached }
        guard let window = window(span) else { return nil }
        let value = JarvisHealthNutritionPeriod(logged: loggedDays, kcal: kcal, protein: protein, window: window)
        nutritionCache[span] = value
        return value
    }
}

/// A bar of a period chart: its label, its value (nil for a gap) and whether it is still filling up.
struct JarvisHealthPeriodBar: Identifiable {
    let id: String
    let label: String
    let value: Double?
    let isInProgress: Bool
}

/// The Steps tab's figures for a period. Averages and "at target" leave out today, which is still running.
struct JarvisHealthStepsPeriod {
    let window: JarvisHealthWindow
    /// One bar a day, or one a week holding that week's average a finished day.
    let bars: [JarvisHealthPeriodBar]
    let average: Double?
    /// Every step in the period, today's so far included.
    let total: Double
    let recordedDays: Int
    let countableDays: Int
    let daysAtTarget: Int?
    /// Finished weeks whose total reached seven times the daily target; nil for a one-week period.
    let weeksAtTarget: (reached: Int, of: Int)?

    init(values: [String: Double], window: JarvisHealthWindow, grain: JarvisHealthBuckets.Grain, target: Double?,
         format: JarvisHealthFormat) {
        self.window = window
        let recorded = window.recorded(values)
        bars = window.buckets(grain).map { bucket in
            JarvisHealthPeriodBar(
                id: bucket.id, label: format.day(bucket.start),
                value: grain == .day ? recorded[bucket.start] : window.finishedAverage(recorded, in: bucket),
                isInProgress: window.isInProgress(bucket)
            )
        }
        average = window.finishedAverage(recorded)
        total = recorded.values.reduce(0, +)
        recordedDays = recorded.count
        countableDays = window.countableDays(recorded: Set(recorded.keys))
        daysAtTarget = target.map { goal in recorded.values.filter { $0 >= goal }.count }
        if let target, window.weekCount > 1 {
            let finished = window.buckets(.week).filter { !window.isInProgress($0) }
            let reached = finished.filter { (JarvisHealthBuckets.total(recorded, in: $0) ?? 0) >= target * 7 }.count
            weeksAtTarget = (reached, finished.count)
        } else {
            weeksAtTarget = nil
        }
    }
}

/// The Sleep tab's figures for a period: a night a column, or each week's average night. A recorded night is over,
/// so it always counts; the week holding today is drawn as in progress.
struct JarvisHealthSleepPeriod {
    struct Column: Identifiable {
        let id: String
        let label: String
        let deep: Double
        let core: Double
        let rem: Double
        let awake: Double
        let hasNight: Bool
        let isInProgress: Bool
    }

    let window: JarvisHealthWindow
    let columns: [Column]
    let average: Double?
    let recordedNights: Int
    let countableDays: Int

    init(nights: [String: JarvisHealthSleepNight], window: JarvisHealthWindow, grain: JarvisHealthBuckets.Grain,
         format: JarvisHealthFormat) {
        self.window = window
        let recorded = nights.filter { window.contains($0.key) && $0.value.total != nil }
        columns = window.buckets(grain).map { bucket -> Column in
            let inside = recorded.filter { bucket.contains($0.key) }.map(\.value)
            let label = format.day(bucket.start)
            let inProgress = grain == .week && window.isInProgress(bucket)
            guard !inside.isEmpty else {
                return Column(id: bucket.id, label: label, deep: 0, core: 0, rem: 0, awake: 0, hasNight: false,
                              isInProgress: inProgress)
            }
            func mean(_ value: (JarvisHealthSleepNight) -> Double?) -> Double {
                inside.map { value($0) ?? 0 }.reduce(0, +) / Double(inside.count)
            }
            let deep = mean(\.deep), core = mean(\.light), rem = mean(\.rem), awake = mean(\.awake)
            // A night without stages still counts by its total, drawn as core.
            let unstaged = max(0, mean(\.total) - deep - core - rem)
            return Column(id: bucket.id, label: label, deep: deep, core: core + unstaged, rem: rem, awake: awake,
                          hasNight: true, isInProgress: inProgress)
        }
        let totals = recorded.values.compactMap(\.total)
        average = totals.isEmpty ? nil : totals.reduce(0, +) / Double(totals.count)
        recordedNights = totals.count
        countableDays = window.countableDays(recorded: Set(recorded.keys))
    }
}

/// The Nutrition tab's figures for a period. A logged day is a day with a meal; an unlogged day is not logged, never
/// zero. Averages per logged day leave out today, which is still running.
struct JarvisHealthNutritionPeriod {
    let window: JarvisHealthWindow
    /// The squares, Monday to Sunday down and a calendar week across; nil outside the period or still to come.
    let rows: [[String?]]
    let loggedCount: Int
    let countableDays: Int
    let kcalPerLoggedDay: Double?
    let proteinPerLoggedDay: Double?
    let longestStretch: Int
    let currentStretch: Int

    init(logged: Set<String>, kcal: [String: Double], protein: [String: Double], window: JarvisHealthWindow) {
        self.window = window
        let inside = logged.filter(window.contains)
        if window.weekCount == 1 {
            rows = [window.days.map { Optional($0) }]
        } else {
            let first = JarvisHealthDays.weekStart(of: window.start) ?? window.start
            let last = JarvisHealthDays.weekStart(of: window.today) ?? window.today
            let columns = ((JarvisHealthDays.daysBetween(first, last) ?? 0) / 7) + 1
            let grid = JarvisHealthDays.range(from: first, to: JarvisHealthDays.adding(columns * 7 - 1, to: first) ?? first) ?? []
            rows = (0..<7).map { row -> [String?] in
                (0..<columns).map { column -> String? in
                    let index = column * 7 + row
                    guard index < grid.count, window.contains(grid[index]) else { return nil }
                    return grid[index]
                }
            }
        }
        loggedCount = inside.count
        countableDays = window.countableDays(recorded: inside)
        let loggedKcal = kcal.filter { inside.contains($0.key) }
        let loggedProtein = protein.filter { inside.contains($0.key) }
        kcalPerLoggedDay = window.finishedAverage(loggedKcal)
        proteinPerLoggedDay = window.finishedAverage(loggedProtein)
        let stretches = JarvisLoggedDays(logged: inside, today: window.today, windowDays: window.dayCount)
        longestStretch = stretches.longestStretch
        currentStretch = stretches.currentStretch
    }
}

/// Keeps the derived series while the rows they come from stay the same. Comparing rows is cheap when they did not
/// change: the snapshot hands over the same arrays.
@MainActor
final class JarvisHealthDerivedCache {
    private struct Key: Equatable {
        let today: String
        let language: JarvisAppLanguage
        let workouts: [[String: JSONValue]]
        let steps: [[String: JSONValue]]
        let sleep: [[String: JSONValue]]
        let nutritionDays: [[String: JSONValue]]
        let bodyNames: [String]
        let body: [[[String: JSONValue]]]
        let bodyAll: [[String: JSONValue]]?
        let dailySteps: Double?
        let gym: Double?
        let run: Double?

        init(_ snapshot: JarvisHealthSnapshot) {
            today = snapshot.today
            language = snapshot.language
            workouts = snapshot.data.workouts.items
            steps = snapshot.data.steps.items
            sleep = snapshot.data.sleep.items
            nutritionDays = snapshot.data.nutritionDays.items
            bodyNames = snapshot.data.bodyMetrics.map(\.metricName)
            body = snapshot.data.bodyMetrics.map(\.read.items)
            bodyAll = snapshot.bodyAll
            let targets = snapshot.data.trainingTargets?.targets
            dailySteps = targets?.dailySteps
            gym = targets?.gymSessionsPerWeek
            run = targets?.runSessionsPerWeek
        }
    }

    private var key: Key?
    private var value: JarvisHealthDerived?

    func derived(for snapshot: JarvisHealthSnapshot) -> JarvisHealthDerived {
        let next = Key(snapshot)
        if let value, next == key { return value }
        let fresh = JarvisHealthDerived(snapshot)
        key = next
        value = fresh
        return fresh
    }
}
