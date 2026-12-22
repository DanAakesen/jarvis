import Foundation

/// The Watch's weekly gym and run counts and its Workouts list, read on the iPhone the same way as iPhone training.
public struct WatchTraining: Sendable {
    public static let listLimit = 30

    private let saved: any JarvisGymLogStore
    private let device: any JarvisGymLogStore
    private let synced: any JarvisGymLogStore

    public init(saved: any JarvisGymLogStore, device: any JarvisGymLogStore, synced: any JarvisGymLogStore) {
        self.saved = saved
        self.device = device
        self.synced = synced
    }

    /// Fails when the Jarvis logs cannot be read, so a saved session is never silently missing. Either Apple Health
    /// source may fail on its own, as on iPhone (a locked iPhone cannot read HealthKit).
    public func entries(since: Date) async throws -> [JarvisGymLogEntry] {
        let logged = LoadedLog(entries: try await saved.entries(since: since))
        return try await JarvisCombinedGymLogStore.training(saved: logged, device: device, synced: synced)
            .entries(since: since)
    }

    public static func counts(
        _ entries: [JarvisGymLogEntry], since weekStart: Date, now: Date
    ) -> (gym: Int, runs: Int) {
        let week = entries.filter { $0.performedAt >= weekStart && $0.performedAt <= now.addingTimeInterval(60) }
        return (week.filter { $0.workoutKind == .gym }.count, week.filter { $0.workoutKind == .run }.count)
    }

    /// Midnight six days ago, so the list covers the same seven Copenhagen days as the iPhone's Health query.
    public static func listStart(now: Date) -> Date {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Copenhagen")!
        let today = calendar.startOfDay(for: now)
        return calendar.date(byAdding: .day, value: -6, to: today) ?? today
    }

    /// Newest first, including activities that do not count as gym or run (walks, cardio only).
    public static func rows(_ entries: [JarvisGymLogEntry]) -> [[String: JSONValue]] {
        let formatter = ISO8601DateFormatter()
        return entries.sorted { $0.performedAt > $1.performedAt }.prefix(listLimit).map { entry in
            let start = formatter.string(from: entry.performedAt)
            var row: [String: JSONValue] = [
                "id": .string(entry.manualWorkoutID ?? entry.healthKitID ?? start),
                "workout_type": .string(entry.workoutType),
                "start_at": .string(start),
            ]
            if entry.durationMinutes > 0 { row["duration_seconds"] = .number(entry.durationMinutes * 60) }
            if entry.activeKilocalories > 0 {
                row["active_energy_value"] = .number(entry.activeKilocalories)
                row["active_energy_unit"] = .string("kcal")
            }
            if let distance = entry.distance {
                row["distance_value"] = .number(distance)
                row["distance_unit"] = entry.distanceUnit.map(JSONValue.string)
            }
            if !entry.muscleGroups.isEmpty {
                row["muscle_groups"] = .array(entry.muscleGroups.map { .string($0.rawValue) })
            }
            row["title"] = entry.title.map(JSONValue.string)
            row["manual_workout_id"] = entry.manualWorkoutID.map(JSONValue.string)
            row["healthkit_id"] = entry.healthKitID.map(JSONValue.string)
            row["activity_identifier"] = entry.healthActivityIdentifier.map(JSONValue.string)
            return row
        }
    }

    /// Muscle groups name a strength session; otherwise Apple Health's activity, then the log's own title.
    public static func name(_ row: [String: JSONValue]) -> String {
        func text(_ key: String) -> String? {
            guard case .string(let value)? = row[key], !value.isEmpty else { return nil }
            return value
        }
        var groups: [JarvisMuscleGroup] = []
        if case .array(let items)? = row["muscle_groups"] {
            groups = items.compactMap { item in
                guard case .string(let raw) = item else { return nil }
                return JarvisMuscleGroup(rawValue: raw)
            }
        }
        let joined = groups.map(\.title).joined(separator: ", ")
        if groups.contains(where: { $0 != .cardio }) { return joined }
        if text("healthkit_id") == nil {
            if let title = text("title") { return title }
            if !joined.isEmpty { return joined }
        }
        return JarvisHealthLocalization.workoutName(text("workout_type"), language: .en)
    }

    private struct LoadedLog: JarvisGymLogStore {
        let entries: [JarvisGymLogEntry]
        func entries(since: Date) async throws -> [JarvisGymLogEntry] { entries }
    }
}
