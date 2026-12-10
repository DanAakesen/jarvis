import Foundation

/// The saved training workouts the server returned for a window, and from when that list is known to be complete.
public struct JarvisSavedWorkouts: Equatable, Sendable {
    public let entries: [JarvisGymLogEntry]
    /// nil when the whole window was read. When the server filled its page (the newest 100, with no way to page
    /// further back), only workouts after this instant are known to be all here.
    public let completeFrom: Date?
}

/// Includes workouts saved by Jarvis in Home and Health. This adapter performs no writes.
public struct JarvisManualWorkoutSource: JarvisGymLogStore {
    /// What one `GET /health/workouts` page holds at most.
    static let pageLimit = 100
    private let client: JarvisHealthClient

    public init(client: JarvisHealthClient) { self.client = client }

    public func entries(since: Date) async throws -> [JarvisGymLogEntry] {
        try await saved(since: since).entries
    }

    /// The newest saved workouts on or after `since`. The route has no cursor and its `days` filter stops at 30, so a
    /// longer window is read without `days` and the result says when the page was full.
    public func saved(since: Date) async throws -> JarvisSavedWorkouts {
        try Self.saved(from: try await client.recentWorkouts(limit: Self.pageLimit), since: since)
    }

    static func saved(from workouts: [JarvisWorkoutEntry], since: Date, limit: Int = pageLimit) throws -> JarvisSavedWorkouts {
        let all = try workouts.map { entry -> JarvisGymLogEntry in
            guard let date = entry.startedAtDate else { throw JarvisHealthClientError.invalidResponse }
            return JarvisGymLogEntry(
                performedAt: date, session: .derived(muscleGroups: entry.muscleGroups, sessionType: entry.sessionType),
                muscleGroups: entry.muscleGroups, durationMinutes: Double(entry.durationMinutes ?? 0),
                manualWorkoutID: entry.id, manualDurationMinutes: entry.durationMinutes
            )
        }
        let oldest = all.map(\.performedAt).min()
        let completeFrom = all.count >= limit ? oldest.flatMap { $0 > since ? $0 : nil } : nil
        return JarvisSavedWorkouts(entries: all.filter { $0.performedAt >= since }, completeFrom: completeFrom)
    }
}

public struct JarvisSyncedWorkoutSource: JarvisGymLogStore {
    private let client: JarvisHealthClient

    public init(client: JarvisHealthClient) { self.client = client }

    public func entries(since: Date) async throws -> [JarvisGymLogEntry] {
        let start = JarvisHealthPeriod.make(.today, now: since).startDate
        let end = JarvisHealthPeriod.make(.today).endDate
        guard let period = JarvisHealthPeriod(startDate: start, endDate: end) else { return [] }
        let result = try await client.queryAll(.init(source: .workouts, period: period, limit: 500))
        guard result.status == "available" || result.status == "empty" else {
            throw JarvisHealthClientError.invalidResponse
        }
        let formatter = ISO8601DateFormatter()
        func text(_ value: JSONValue?) -> String? {
            guard case .string(let text) = value else { return nil }
            return text
        }
        func number(_ value: JSONValue?) -> Double? {
            guard case .number(let number) = value else { return nil }
            return number
        }
        return try result.items.compactMap { row in
            guard let stamp = text(row["start_at"]) else { throw JarvisHealthClientError.invalidResponse }
            formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
            var date = formatter.date(from: stamp)
            if date == nil {
                formatter.formatOptions = [.withInternetDateTime]
                date = formatter.date(from: stamp)
            }
            guard let date else { throw JarvisHealthClientError.invalidResponse }
            guard date >= since else { return nil }
            let raw = text(row["workout_type"])
            let session: JarvisGymSessionType
            switch JarvisHealthLogic.workoutKind(raw) {
            case .gym: session = .strength
            case .run: session = .cardio
            case .other: session = .other
            }
            return JarvisGymLogEntry(performedAt: date, session: session,
                durationMinutes: (number(row["duration_seconds"]) ?? 0) / 60,
                activeKilocalories: number(row["active_energy_value"]) ?? 0,
                healthKitID: text(row["id"]), healthActivity: raw)
        }
    }
}
