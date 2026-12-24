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

    public struct Reading: Equatable, Sendable {
        public let entries: [JarvisGymLogEntry]
        /// False when an Apple Health source could not be read, so workouts may be missing and nothing may be counted.
        public let complete: Bool
    }

    /// Fails when the Jarvis logs cannot be read, so a saved session is never silently missing. Either Apple Health
    /// source may fail on its own (a locked iPhone cannot read HealthKit), which makes the reading incomplete.
    public func read(since: Date) async throws -> Reading {
        let logged = LoadedLog(entries: try await saved.entries(since: since))
        var complete = true
        func loaded(_ source: any JarvisGymLogStore) async -> any JarvisGymLogStore {
            do { return LoadedLog(entries: try await source.entries(since: since)) } catch {
                complete = false
                return JarvisUnavailableGymLogStore()
            }
        }
        let phone = await loaded(device)
        let server = await loaded(synced)
        let entries = try await JarvisCombinedGymLogStore.training(saved: logged, device: phone, synced: server)
            .entries(since: since)
        return Reading(entries: entries, complete: complete)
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
            row["apple_workout_id"] = entry.linkedWorkoutID.map(JSONValue.string)
            // Marks a linked row whose measurements came from Apple Health, so they outlive a failed read.
            if entry.linkedWorkoutID != nil, entry.healthActivity != nil { row["watch_data"] = .bool(true) }
            return row
        }
    }

    /// The last complete list with what an incomplete reading still returned, so an Apple Health workout seen before
    /// does not drop out. The logs in `partial` are all there, so a log missing from it was deleted. A log joins an
    /// Apple Health workout only through its link, as in a complete reading.
    public static func keeping(
        _ previous: [[String: JSONValue]], adding partial: [[String: JSONValue]], since: Date
    ) -> [[String: JSONValue]] {
        let formatter = ISO8601DateFormatter()
        func text(_ row: [String: JSONValue], _ key: String) -> String? {
            guard case .string(let value)? = row[key] else { return nil }
            return value
        }
        func log(_ row: [String: JSONValue]) -> String? { text(row, "manual_workout_id") }
        func health(_ row: [String: JSONValue]) -> String? { text(row, "healthkit_id")?.lowercased() }
        func start(_ row: [String: JSONValue]) -> Date {
            text(row, "start_at").flatMap { formatter.date(from: $0) } ?? .distantPast
        }
        /// The Apple Health workout left when its log is deleted or unlinked, if it was ever read.
        func watchOnly(_ row: [String: JSONValue]) -> [String: JSONValue]? {
            guard health(row) != nil, row["apple_workout_id"] == nil || row["watch_data"] != nil else { return nil }
            var apple = row
            for key in ["manual_workout_id", "title", "muscle_groups", "apple_workout_id", "watch_data"] {
                apple[key] = nil
            }
            apple["id"] = row["healthkit_id"]
            return apple
        }
        func joined(_ watch: [String: JSONValue], _ logged: [String: JSONValue]) -> [String: JSONValue] {
            var row = watch.filter { $0.key != "title" && $0.key != "muscle_groups" }.merging(logged) { _, new in new }
            for key in ["healthkit_id", "workout_type", "activity_identifier", "duration_seconds",
                        "active_energy_value", "active_energy_unit", "distance_value", "distance_unit"] {
                if let value = watch[key] { row[key] = value }
            }
            row["watch_data"] = .bool(true)
            return row
        }

        var logs: [String: [String: JSONValue]] = [:]
        for row in partial { if let id = log(row) { logs[id] = row } }
        var rows: [[String: JSONValue]] = previous.compactMap { row in
            guard start(row) >= since else { return nil }
            guard let id = log(row) else { return row }
            guard let current = logs[id] else { return watchOnly(row) }
            // The link was removed or moved since this row was read.
            if let linked = health(row), health(current) != linked { return watchOnly(row) }
            return row
        }

        for fresh in partial {
            guard let id = log(fresh) else {
                if !rows.contains(where: { health($0) == health(fresh) && health(fresh) != nil }) { rows.append(fresh) }
                continue
            }
            let known = rows.first { log($0) == id }
            rows.removeAll { log($0) == id }
            if let linked = health(fresh),
               let index = rows.firstIndex(where: { log($0) == nil && health($0) == linked }) {
                rows[index] = joined(rows[index], fresh)
            } else if let known, known["watch_data"] != nil, fresh["watch_data"] == nil {
                rows.append(joined(known, fresh))
            } else {
                rows.append(fresh)
            }
        }
        return Array(rows.sorted { start($0) > start($1) }.prefix(listLimit))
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
        if text("healthkit_id") == nil || (text("apple_workout_id") != nil && row["watch_data"] == nil) {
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
