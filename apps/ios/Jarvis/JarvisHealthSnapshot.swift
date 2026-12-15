import Foundation
import JarvisCore
import SwiftUI

/// Everything the Health cards read, gathered by the Health area (or by the debug fixtures) so the tabs hold no loading logic.
struct JarvisHealthSnapshot {
    var data: JarvisHealthDashboardData
    /// `yyyy-MM-dd` of today in the Health day grain.
    var today: String
    var now: Date
    var goals: JarvisHealthGoals
    var night: JarvisSleepTimeline
    /// Server and vault lifts, newest first.
    var lifts: [[String: JSONValue]] = []
    var liftsLoading = false
    var liftsFailed = false
    var liftsPartial = false
    var liftsHasMore = false
    /// An older page of lifts is loading, so the button for more is off.
    var liftsPaging = false
    /// The last failure was an older page, so Retry asks for that page again and keeps the loaded ones.
    var liftsFailedOlderPage = false
    var meals: [JarvisMealLogPage.Meal] = []
    var mealsLoading = false
    var mealsFailed = false
    /// The kcal of the meal just saved, shown until the next load.
    var mealReceipt: Double?
    /// The open Scan meal, owned by the Health area so a tab switch keeps it; nil where scanning is not offered.
    var mealScan: JarvisMealScan?
    /// Scan meal was asked for from Home (#2523): the Nutrition tab opens its photo choice once scanning is ready.
    var scanRequested = false
    var syncState: JarvisHealthSyncState?
    var scaleRefreshFailed = false
    var liftWriteFailed = false
    var deletingLiftID: String?
    /// Workouts and lifts saved on this iPhone that the server has not accepted yet.
    var pending: [JarvisPendingTraining] = []
    /// The first day from which saved workouts are all loaded (muscle groups, edit, filter); nil when the whole window is.
    var savedWorkoutsFrom: String?
    var deletingWorkoutID: String?
    var workoutWriteFailed = false
    var canLog = true
    var canLogMeal = true
    /// Every body reading ever stored; nil until the All span was opened.
    var bodyAll: [[String: JSONValue]]?
    var bodyAllLoading = false
    var bodyAllFailed = false
    var language: JarvisAppLanguage
    var client: JarvisHealthClient?
    var dashboardLoadID: UUID?
    var isRefreshing = false
}

/// What the cards can ask the Health area to do. Every default does nothing, so a preview needs no wiring.
struct JarvisHealthActions {
    var refresh: () async -> Void = {}
    var retry: () -> Void = {}
    var logMeal: () -> Void = {}
    var logLift: () -> Void = {}
    var logWorkout: () -> Void = {}
    var editLift: (JarvisEditableLift) -> Void = { _ in }
    var deleteLift: (JarvisEditableLift) -> Void = { _ in }
    var editWorkout: (JarvisEditableWorkout) -> Void = { _ in }
    var deleteWorkout: (String) -> Void = { _ in }
    var retryPending: (UUID) -> Void = { _ in }
    var discardPending: (UUID) -> Void = { _ in }
    var loadMoreLifts: () -> Void = {}
    var retryLifts: () -> Void = {}
    var loadAllBody: () async -> Void = {}
    /// The Nutrition tab has opened the photo choice that Home asked for.
    var scanRequestHandled: () -> Void = {}
    var photo: ((Data) -> Void)?
    /// A meal was saved outside the Log meal sheet (Scan meal): show its receipt and read today again.
    var mealSaved: (JarvisManualMeal) async -> Void = { _ in }
}

/// A saved workout the person can change. The id is the server's own, never derived from what is shown.
struct JarvisEditableWorkout: Identifiable, Equatable {
    let id: String
    let muscleGroups: [JarvisMuscleGroup]
    /// The minutes saved on the workout itself, not the device's duration of a merged workout.
    let durationMinutes: Int?
}

struct JarvisHealthSession: Identifiable {
    let id: String
    let row: [String: JSONValue]
    let day: String
    let start: Date?
    let name: String
    let kind: JarvisHealthLogic.WorkoutKind
    let minutes: Double?
    let averageHeartRate: Double?
    let kcal: Double?
    let muscleGroups: [JarvisMuscleGroup]
    /// The id of the saved training workout behind this row, when it has one.
    let manualID: String?
    /// The minutes saved on the training workout; nil when it has none or the row has no saved workout.
    let manualMinutes: Int?

    var editable: JarvisEditableWorkout? {
        guard let manualID else { return nil }
        return JarvisEditableWorkout(id: manualID, muscleGroups: muscleGroups, durationMinutes: manualMinutes)
    }
}

enum JarvisHealthSeries {
    static func stepValues(_ items: [[String: JSONValue]]) -> [String: Double] {
        var result: [String: Double] = [:]
        for row in items {
            guard let raw = row["metric_date"]?.stringValue, let day = JarvisHealthLogic.day(raw),
                  let value = row["value"]?.numberValue, value >= 0 else { continue }
            result[day] = value
        }
        return result
    }

    static func loggedDays(_ items: [[String: JSONValue]]) -> Set<String> {
        var result: Set<String> = []
        for row in items {
            guard let raw = row["meal_date"]?.stringValue, let day = JarvisHealthLogic.day(raw),
                  (row["meal_count"]?.numberValue ?? 0) > 0 else { continue }
            result.insert(day)
        }
        return result
    }

    static func instant(_ raw: String?) -> Date? {
        guard let raw else { return nil }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
            ?? (try? Date.ISO8601FormatStyle().parse(raw))
    }

    /// The name a workout row is shown under: the logged session when it is more specific than the device's own name.
    static func workoutName(_ row: [String: JSONValue], language: JarvisAppLanguage) -> String {
        let raw = row["workout_type"]?.stringValue
        let session = row["session"]?.stringValue
        let kind = JarvisHealthLogic.workoutKind(row: row)
        if let type = JarvisGymSessionType(rawValue: session?.lowercased() ?? ""), type != .other {
            if type != .cardio || kind != .run {
                return type.title(language: language)
            }
        }
        let localized = JarvisHealthLocalization.workoutName(raw, language: language)
        if localized != JarvisHealthLocalization.string(.workout, language: language) { return localized }
        if kind.isCountedWorkout, let identifier = row["activity_identifier"]?.stringValue {
            let fromIdentifier = JarvisHealthLocalization.workoutName(identifier, language: language)
            if fromIdentifier != JarvisHealthLocalization.string(.workout, language: language) { return fromIdentifier }
        }
        if let title = row["title"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        if let session, !session.isEmpty, session.lowercased() != "other" { return session }
        if let raw, raw.rangeOfCharacter(from: .letters) != nil, !raw.lowercased().hasPrefix("healthkit"),
           raw.lowercased() != "other" { return raw.capitalized }
        return JarvisGymSessionType.other.title(language: language)
    }

    static func workoutKcal(_ row: [String: JSONValue]) -> Double? {
        guard let value = row["active_energy_value"]?.numberValue, value > 0 else { return nil }
        switch row["active_energy_unit"]?.stringValue?.lowercased() {
        case "kcal", "kilocalories": return value
        case "kj": return value / 4.184
        case "j": return value / 4184
        default: return nil
        }
    }

    /// Workouts newest first.
    static func sessions(_ items: [[String: JSONValue]], language: JarvisAppLanguage) -> [JarvisHealthSession] {
        let list: [JarvisHealthSession] = items.enumerated().compactMap { index, row in
            let start = instant(row["start_at"]?.stringValue)
            guard let day = row["workout_date"]?.stringValue.flatMap({ JarvisHealthLogic.day($0) })
                ?? start.map({ JarvisHealthPeriod.make(.today, now: $0).startDate }) else { return nil }
            let id = row["id"]?.stringValue ?? row["healthkit_id"]?.stringValue
                ?? "\(day)-\(row["start_at"]?.stringValue ?? String(index))"
            let groups: [JarvisMuscleGroup]
            if case .array(let values)? = row["muscle_groups"] {
                groups = JarvisMuscleGroup.normalized(values.compactMap { $0.stringValue.flatMap(JarvisMuscleGroup.init(rawValue:)) })
            } else {
                groups = []
            }
            let kind = JarvisHealthLogic.workoutKind(row: row)
            return JarvisHealthSession(
                id: id, row: row, day: day, start: start,
                name: workoutName(row, language: language),
                kind: kind,
                minutes: row["duration_seconds"]?.numberValue.map { $0 / 60 },
                averageHeartRate: row["avg_heart_rate"]?.numberValue, kcal: workoutKcal(row),
                muscleGroups: groups, manualID: row["manual_workout_id"]?.stringValue,
                manualMinutes: row["manual_workout_minutes"]?.numberValue.map { Int($0.rounded()) }
            )
        }
        return list.sorted { ($0.start ?? .distantPast, $0.id) > ($1.start ?? .distantPast, $1.id) }
    }

    static func trainingEntries(_ sessions: [JarvisHealthSession]) -> [JarvisTrainingEntry] {
        sessions.map { JarvisTrainingEntry(day: $0.day, kind: $0.kind, minutes: $0.minutes ?? 0) }
    }

    /// A lift row with its stable identity: the write identity when the row is editable, else the row's own id.
    struct LiftRow {
        let id: String
        let row: [String: JSONValue]
        let editable: JarvisEditableLift?
    }

    /// Ids never depend on the row's position, so a refresh that adds or removes a lift cannot move one onto another.
    static func liftRows(_ rows: [[String: JSONValue]]) -> [LiftRow] {
        var seen: Set<String> = []
        return rows.enumerated().map { index, row in
            let editable = JarvisEditableLift(row: row)
            var id = editable?.id ?? row["id"]?.stringValue ?? "row-\(index)"
            if !seen.insert(id).inserted {
                id += "#\(index)"
                seen.insert(id)
            }
            return LiftRow(id: id, row: row, editable: editable)
        }
    }

    static func liftEntries(_ rows: [LiftRow]) -> [JarvisLiftEntry] {
        rows.compactMap { item in
            let row = item.row
            guard let name = row["exerciseName"]?.stringValue, let weight = row["weightKg"]?.numberValue,
                  let reps = row["reps"]?.numberValue, let sets = row["sets"]?.numberValue,
                  let stamp = row["performedAt"]?.stringValue else { return nil }
            let day = JarvisHealthLogic.day(stamp) ?? String(stamp.prefix(10))
            var isBest = false
            if case .bool(true)? = row["isBest"] { isBest = true }
            return JarvisLiftEntry(id: item.id, exercise: name, day: day, performedAt: instant(stamp),
                                   weightKg: weight, reps: Int(reps), sets: Int(sets), isBest: isBest)
        }
    }

    /// The newest reading of one body metric, if the series has any. With the All span it waits for the full history
    /// and never falls back to the 30-day series.
    static func bodyTrend(_ snapshot: JarvisHealthSnapshot, metric: JarvisHealthLogic.BodyMetric, span: JarvisHealthSpan) -> JarvisBodyTrend? {
        let rows: [[String: JSONValue]]
        if span == .all {
            guard let all = snapshot.bodyAll else { return nil }
            rows = all.filter { JarvisHealthLogic.bodyMetricName($0["metric_name"]?.stringValue ?? "", matching: metric) }
        } else if let series = snapshot.data.bodyMetrics.first(where: { JarvisHealthLogic.bodyMetricName($0.metricName, matching: metric) }) {
            rows = series.read.items
        } else {
            return nil
        }
        let window = snapshot.windowPeriod(span: span)
        return JarvisBodyTrend(rows: rows, period: window)
    }
}

extension JarvisHealthSnapshot {
    /// The period a tab reads for a span: the same whole weeks ending today as `JarvisHealthWindow`; All reaches back
    /// far enough for the whole stored history.
    func windowPeriod(span: JarvisHealthSpan) -> JarvisHealthPeriod {
        let back = (span.weeks.map { $0 * 7 } ?? 3650) - 1
        let start = JarvisHealthDays.adding(-back, to: today) ?? today
        return JarvisHealthPeriod(startDate: start, endDate: today) ?? JarvisHealthPeriod.make(.thirtyDays, now: now)
    }

    var syncKind: JarvisFreshnessState {
        if data.hasFailure && data.latestUpdatedAt == nil { return .failed }
        if scaleRefreshFailed { return .failed }
        switch syncState {
        case .failed?: return .failed
        case .partial?: return .partial
        default: break
        }
        if data.hasFailure { return data.isStale ? .stale : .partial }
        if data.isStale { return .stale }
        if data.isPartial { return .partial }
        return .live
    }
}
