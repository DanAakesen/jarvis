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
    /// Records of muscles trained, newest first, and the days they cover. Not workouts.
    let muscleLogs: [JarvisGymLogEntry]
    let muscleDays: JarvisMuscleDays
    let loggedDays: Set<String>
    let kcal: [String: Double]
    let protein: [String: Double]
    let body: JarvisHealthBodyReadings
    /// The calendar week in progress, Monday first: the Overview's goals are weekly.
    let week: [String]
    let dailyStepTarget: Double?
    let gymTarget: Double?
    let runTarget: Double?

    private var windows: [JarvisHealthSpan: JarvisHealthWindow] = [:]

    init(_ snapshot: JarvisHealthSnapshot) {
        today = snapshot.today
        format = JarvisHealthFormat(language: snapshot.language)
        stepValues = JarvisHealthSeries.stepValues(snapshot.data.steps.items)
        nights = JarvisHealthSleepNight.nights(from: snapshot.data.sleep.items)
        sleepHours = nights.compactMapValues(\.total)
        latestNight = nights.values.max { $0.date < $1.date }
        sessions = JarvisHealthSeries.sessions(snapshot.data.workouts.items, language: snapshot.language)
        countedSessions = sessions.filter { $0.kind.isCountedWorkout }
        muscleLogs = snapshot.data.muscleLogs
        muscleDays = JarvisMuscleDays(snapshot.data.muscleLogs)
        loggedDays = JarvisHealthSeries.loggedDays(snapshot.data.nutritionDays.items)
        kcal = JarvisHealthNutritionDays.values(from: snapshot.data.nutritionDays.items, nutrient: .kcal)
        protein = JarvisHealthNutritionDays.values(from: snapshot.data.nutritionDays.items, nutrient: .protein)
        func bodyRows(_ title: JarvisHealthLocalizationKey) -> [[String: JSONValue]] {
            snapshot.data.bodyMetrics.first { $0.title == title }?.read.items ?? []
        }
        body = JarvisHealthBodyReadings(
            weight: bodyRows(.weight), bodyFat: bodyRows(.bodyFat), leanMass: bodyRows(.leanMass),
            progress: [snapshot.data.progress, snapshot.data.monthProgress], today: snapshot.today
        )
        week = JarvisHealthWeek.days(of: snapshot.today)
        let targets = snapshot.data.trainingTargets?.targets
        dailyStepTarget = targets?.dailySteps.flatMap { $0 > 0 ? $0 : nil }
        gymTarget = targets?.gymSessionsPerWeek
        runTarget = targets?.runSessionsPerWeek
    }

    /// The days a period covers, the same for every tab.
    func window(_ span: JarvisHealthSpan) -> JarvisHealthWindow? {
        if let cached = windows[span] { return cached }
        guard let window = JarvisHealthWindow(span: span, today: today) else { return nil }
        windows[span] = window
        return window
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
}

/// Keeps the derived series while the rows they come from stay the same. Comparing rows is cheap when they did not
/// change: the snapshot hands over the same arrays.
@MainActor
final class JarvisHealthDerivedCache {
    private struct Key: Equatable {
        let today: String
        let language: JarvisAppLanguage
        let workouts: [[String: JSONValue]]
        let muscleLogs: [JarvisGymLogEntry]
        let steps: [[String: JSONValue]]
        let sleep: [[String: JSONValue]]
        let nutritionDays: [[String: JSONValue]]
        let bodyNames: [String]
        let body: [[[String: JSONValue]]]
        let progress: [JarvisHealthProgress?]
        let dailySteps: Double?
        let gym: Double?
        let run: Double?

        init(_ snapshot: JarvisHealthSnapshot) {
            today = snapshot.today
            language = snapshot.language
            workouts = snapshot.data.workouts.items
            muscleLogs = snapshot.data.muscleLogs
            steps = snapshot.data.steps.items
            sleep = snapshot.data.sleep.items
            nutritionDays = snapshot.data.nutritionDays.items
            bodyNames = snapshot.data.bodyMetrics.map(\.metricName)
            body = snapshot.data.bodyMetrics.map(\.read.items)
            progress = [snapshot.data.progress, snapshot.data.monthProgress]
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
