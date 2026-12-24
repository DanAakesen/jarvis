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
        // Loaded from further back, so a link across `since` is still joined before the cut.
        let from = since.addingTimeInterval(-JarvisCombinedGymLogStore.linkReach)
        let logged = LoadedLog(entries: try await saved.entries(since: from))
        var complete = true
        func loaded(_ source: any JarvisGymLogStore) async -> any JarvisGymLogStore {
            do { return LoadedLog(entries: try await source.entries(since: from)) } catch {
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
    /// does not drop out. The logs in `partial` are all there, so a log missing from it was deleted. A new log joins
    /// its Apple Health workout by its link, or else the same two-hour rule as a complete reading.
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
        func link(_ row: [String: JSONValue]) -> String? { text(row, "apple_workout_id")?.lowercased() }

        var logs: [String: [String: JSONValue]] = [:]
        for row in partial { if let id = log(row) { logs[id] = row } }
        // A linked Apple Health workout takes no other log.
        let linked = Set(partial.compactMap(link))
        var rows: [[String: JSONValue]] = previous.compactMap { row in
            guard start(row) >= since else { return nil }
            guard let id = log(row) else { return row }
            guard let current = logs[id] else { return watchOnly(row) }
            // The link was removed or moved since this row was read, or another log now holds this workout.
            if link(row) != link(current), link(current) == nil || link(current) != health(row) { return watchOnly(row) }
            if link(current) == nil, health(row).map(linked.contains) == true { return watchOnly(row) }
            return row
        }

        for fresh in partial {
            if let id = log(fresh), let index = rows.firstIndex(where: { log($0) == id }) {
                if fresh["watch_data"] != nil, rows[index]["watch_data"] == nil { rows[index] = fresh }
                // A match by time that is now linked already carries the Watch's measurements.
                if link(rows[index]) == nil, link(fresh) != nil, link(fresh) == health(rows[index]) {
                    rows[index]["watch_data"] = .bool(true)
                }
                rows[index]["title"] = fresh["title"]
                rows[index]["muscle_groups"] = fresh["muscle_groups"]
                rows[index]["apple_workout_id"] = fresh["apple_workout_id"]
                continue
            }
            var match = health(fresh).flatMap { id in
                rows.firstIndex { health($0) == id && (log($0) == nil || log(fresh) == nil) }
            }
            let kind = JarvisHealthLogic.workoutKind(row: fresh)
            if match == nil, log(fresh) != nil, health(fresh) == nil, kind.isCountedWorkout {
                func gap(_ index: Int) -> TimeInterval { abs(start(rows[index]).timeIntervalSince(start(fresh))) }
                match = rows.indices.filter {
                    log(rows[$0]) == nil && health(rows[$0]).map(linked.contains) != true
                        && JarvisHealthLogic.workoutKind(row: rows[$0]) == kind && gap($0) < 7_200
                }.min { gap($0) < gap($1) }
            }
            guard let index = match else {
                rows.append(fresh)
                continue
            }
            guard log(fresh) != nil else { continue }
            let apple = rows[index]
            var joined = apple.merging(fresh) { _, new in new }
            joined["healthkit_id"] = apple["healthkit_id"]
            joined["workout_type"] = apple["workout_type"]
            if link(fresh) != nil {
                for key in ["activity_identifier", "duration_seconds", "active_energy_value", "active_energy_unit",
                            "distance_value", "distance_unit"] {
                    if let value = apple[key] { joined[key] = value }
                }
                joined["watch_data"] = .bool(true)
            }
            rows[index] = joined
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
