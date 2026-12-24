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

    /// Fails when the Jarvis logs cannot be read, so a saved log is never silently missing. Either Apple Health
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

    /// Newest first, including activities that do not count as gym or run (walks, cardio only). A day's muscles show
    /// on its gym workouts; a day with muscles and no gym workout has one muscle row instead.
    public static func rows(_ entries: [JarvisGymLogEntry]) -> [[String: JSONValue]] {
        let formatter = ISO8601DateFormatter()
        let days = JarvisMuscleDays(entries)
        var workouts: [[String: JSONValue]] = []
        var muscles: [String: [String: JSONValue]] = [:]
        for entry in entries.sorted(by: { $0.performedAt > $1.performedAt }) {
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
            if !entry.muscleGroups.isEmpty { row["muscle_groups"] = json(entry.muscleGroups) }
            row["title"] = entry.title.map(JSONValue.string)
            row["manual_workout_id"] = entry.manualWorkoutID.map(JSONValue.string)
            row["healthkit_id"] = entry.healthKitID.map(JSONValue.string)
            row["activity_identifier"] = entry.healthActivityIdentifier.map(JSONValue.string)
            guard entry.isMuscleLog else {
                workouts.append(row)
                continue
            }
            let day = JarvisMuscleDays.day(entry.performedAt)
            if muscles[day] == nil {
                row["muscle_log"] = .bool(true)
                row["muscle_groups"] = json(days.groups(on: day))
                muscles[day] = row
            }
        }
        var dayGroups: [String: JSONValue] = [:]
        for (day, row) in muscles { dayGroups[day] = row["muscle_groups"] }
        return Array(associating(workouts, muscles: Array(muscles.values), dayGroups: dayGroups).prefix(listLimit))
    }

    /// A row that only records muscles trained, so it is not a workout.
    public static func isMuscleRow(_ row: [String: JSONValue]) -> Bool { row["muscle_log"] == .bool(true) }

    /// The last complete list with what an incomplete reading still returned, so an Apple Health workout seen before
    /// does not drop out. The logs in `partial` are all there, so a log missing from it was deleted and the muscles
    /// per day come from `partial` alone. A logged run joins its Apple Health workout by the same two-hour rule as a
    /// complete reading.
    public static func keeping(
        _ previous: [[String: JSONValue]], adding partial: [[String: JSONValue]], since: Date
    ) -> [[String: JSONValue]] {
        func log(_ row: [String: JSONValue]) -> String? { text(row, "manual_workout_id") }
        func health(_ row: [String: JSONValue]) -> String? { text(row, "healthkit_id")?.lowercased() }
        /// The Apple Health workout left when its logged run is deleted.
        func watchOnly(_ row: [String: JSONValue]) -> [String: JSONValue]? {
            guard health(row) != nil else { return nil }
            var apple = row
            for key in ["manual_workout_id", "title", "muscle_groups"] { apple[key] = nil }
            apple["id"] = row["healthkit_id"]
            return apple
        }

        let fresh = partial.filter { !isMuscleRow($0) }
        let logs = Set(fresh.compactMap(log))
        var rows: [[String: JSONValue]] = previous.compactMap { row in
            guard start(row) >= since, !isMuscleRow(row) else { return nil }
            guard let id = log(row) else { return row }
            return logs.contains(id) ? row : watchOnly(row)
        }

        for row in fresh {
            if let id = log(row), let index = rows.firstIndex(where: { log($0) == id }) {
                if health(rows[index]) == nil {
                    rows[index] = row
                } else {
                    rows[index]["title"] = row["title"]
                    rows[index]["muscle_groups"] = row["muscle_groups"]
                }
                continue
            }
            var match = health(row).flatMap { id in
                rows.firstIndex { health($0) == id && (log($0) == nil || log(row) == nil) }
            }
            let kind = JarvisHealthLogic.workoutKind(row: row)
            if match == nil, log(row) != nil, health(row) == nil, kind.isCountedWorkout {
                func gap(_ index: Int) -> TimeInterval { abs(start(rows[index]).timeIntervalSince(start(row))) }
                match = rows.indices.filter {
                    log(rows[$0]) == nil && JarvisHealthLogic.workoutKind(row: rows[$0]) == kind && gap($0) < 7_200
                }.min { gap($0) < gap($1) }
            }
            guard let index = match else {
                rows.append(row)
                continue
            }
            guard log(row) != nil else {
                // A later source that knows the Apple activity replaces a kept generic label.
                if JarvisHealthLogic.isUnverifiedStrength(row: rows[index]),
                   !JarvisHealthLogic.isUnverifiedStrength(row: row) {
                    rows[index]["workout_type"] = row["workout_type"]
                    rows[index]["activity_identifier"] = row["activity_identifier"]
                }
                continue
            }
            let apple = rows[index]
            var joined = apple.merging(row) { _, new in new }
            joined["healthkit_id"] = apple["healthkit_id"]
            joined["workout_type"] = apple["workout_type"]
            rows[index] = joined
        }

        var dayGroups: [String: JSONValue] = [:]
        for row in partial where isMuscleRow(row) || JarvisHealthLogic.workoutKind(row: row) == .gym {
            if let groups = row["muscle_groups"] { dayGroups[JarvisMuscleDays.day(start(row))] = groups }
        }
        let muscles = partial.filter { isMuscleRow($0) && start($0) >= since }
        return Array(associating(rows, muscles: muscles, dayGroups: dayGroups).prefix(listLimit))
    }

    /// Puts each day's muscles on its gym rows and keeps a muscle row only for a day without one.
    private static func associating(
        _ workouts: [[String: JSONValue]], muscles: [[String: JSONValue]], dayGroups: [String: JSONValue]
    ) -> [[String: JSONValue]] {
        var gymDays = Set<String>()
        let rows = workouts.map { row -> [String: JSONValue] in
            guard JarvisHealthLogic.workoutKind(row: row) == .gym else { return row }
            let day = JarvisMuscleDays.day(start(row))
            gymDays.insert(day)
            var row = row
            row["muscle_groups"] = dayGroups[day]
            return row
        }
        return (rows + muscles.filter { !gymDays.contains(JarvisMuscleDays.day(start($0))) })
            .sorted { start($0) > start($1) }
    }

    /// Muscle groups name a strength session; otherwise Apple Health's activity, then the log's own title.
    public static func name(_ row: [String: JSONValue]) -> String {
        var groups: [JarvisMuscleGroup] = []
        if case .array(let items)? = row["muscle_groups"] {
            groups = items.compactMap { item in
                guard case .string(let raw) = item else { return nil }
                return JarvisMuscleGroup(rawValue: raw)
            }
        }
        let joined = groups.map(\.title).joined(separator: ", ")
        if groups.contains(where: { $0 != .cardio }) { return joined }
        if text(row, "healthkit_id") == nil {
            if let title = text(row, "title") { return title }
            if !joined.isEmpty { return joined }
        }
        if JarvisHealthLogic.isUnverifiedStrength(row: row) {
            return JarvisHealthLocalization.string(.workoutUnverifiedStrength, language: .en)
        }
        return JarvisHealthLocalization.workoutName(text(row, "workout_type"), language: .en)
    }

    private static func text(_ row: [String: JSONValue], _ key: String) -> String? {
        guard case .string(let value)? = row[key], !value.isEmpty else { return nil }
        return value
    }

    private static func start(_ row: [String: JSONValue]) -> Date {
        text(row, "start_at").flatMap { ISO8601DateFormatter().date(from: $0) } ?? .distantPast
    }

    private static func json(_ groups: [JarvisMuscleGroup]) -> JSONValue {
        .array(groups.map { .string($0.rawValue) })
    }

    private struct LoadedLog: JarvisGymLogStore {
        let entries: [JarvisGymLogEntry]
        func entries(since: Date) async throws -> [JarvisGymLogEntry] { entries }
    }
}
