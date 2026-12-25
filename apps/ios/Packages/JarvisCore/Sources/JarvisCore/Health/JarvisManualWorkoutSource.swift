import Foundation

/// One page of `GET /health/workouts`.
public struct JarvisWorkoutPage: Equatable, Sendable, Decodable {
    public let items: [JarvisWorkoutEntry]
    /// True when more matching rows exist than were returned. nil from a server that does not say.
    public let hasMore: Bool?
}

/// The saved training workouts the server returned for a window, and from when that list is known to be complete.
public struct JarvisSavedWorkouts: Equatable, Sendable {
    public let entries: [JarvisGymLogEntry]
    /// nil when the whole window was read. Otherwise only workouts after this instant are known to be all here: the
    /// server could not or did not return anything older.
    public let completeFrom: Date?
}

/// Includes workouts saved by Jarvis in Home and Health. This adapter performs no writes.
public struct JarvisManualWorkoutSource: JarvisGymLogStore {
    private let client: JarvisHealthClient

    public init(client: JarvisHealthClient) { self.client = client }

    public func entries(since: Date) async throws -> [JarvisGymLogEntry] {
        try await saved(since: since).entries
    }

    /// The saved workouts on or after `since`. A window longer than 30 days asks for the smallest `days` the route
    /// offers that covers it, up to 500 rows. A server without those (it answers 400) is asked for 30 days and 100 rows
    /// instead, and the result then says it is complete only from that cut.
    public func saved(since: Date, now: Date = Date()) async throws -> JarvisSavedWorkouts {
        let days = Self.days(covering: since, now: now)
        if days <= 30 {
            return try Self.saved(from: try await client.workoutsPage(days: 30, limit: 100), since: since,
                                  coverStart: now.addingTimeInterval(-30 * 86_400), limit: 100)
        }
        do {
            return try Self.saved(from: try await client.workoutsPage(days: days, limit: 500), since: since,
                                  coverStart: now.addingTimeInterval(-Double(days) * 86_400), limit: 500)
        } catch JarvisClientError.httpStatus(400) {
            return try Self.saved(from: try await client.workoutsPage(days: 30, limit: 100), since: since,
                                  coverStart: now.addingTimeInterval(-30 * 86_400), limit: 100)
        }
    }

    /// The smallest `days` the route offers that reaches back to `since`.
    static func days(covering since: Date, now: Date) -> Int {
        let wanted = now.timeIntervalSince(since) / 86_400
        return JarvisHealthClient.workoutDays.first { Double($0) >= wanted } ?? JarvisHealthClient.workoutDays.last ?? 30
    }

    /// `coverStart` is how far back the request reached; `limit` the rows it asked for.
    static func saved(from page: JarvisWorkoutPage, since: Date, coverStart: Date, limit: Int) throws -> JarvisSavedWorkouts {
        let all = try page.items.map { entry -> JarvisGymLogEntry in
            guard let date = entry.startedAtDate else { throw JarvisHealthClientError.invalidResponse }
            let logged = JarvisGymLogEntry(
                performedAt: date, session: .derived(muscleGroups: entry.muscleGroups, sessionType: entry.sessionType),
                muscleGroups: entry.muscleGroups, durationMinutes: Double(entry.durationMinutes ?? 0),
                manualWorkoutID: entry.id, manualDurationMinutes: entry.durationMinutes, title: entry.title
            )
            guard logged.isMuscleLog else { return logged }
            return JarvisGymLogEntry(
                performedAt: date, session: logged.session, muscleGroups: logged.muscleGroups,
                manualWorkoutID: entry.id, manualDurationMinutes: entry.durationMinutes, title: entry.title
            )
        }
        // Only a server that does not say `hasMore` (older) is judged by a full page.
        let truncated = page.hasMore ?? (all.count >= limit)
        let oldest = all.map(\.performedAt).min()
        let cuts = [
            coverStart > since ? coverStart : nil,
            truncated ? oldest.flatMap { $0 > since ? $0 : nil } : nil,
        ].compactMap { $0 }
        return JarvisSavedWorkouts(entries: all.filter { $0.performedAt >= since }, completeFrom: cuts.max())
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
            let activityIdentifier = text(row["activity_identifier"])
            let session: JarvisGymSessionType
            switch JarvisHealthLogic.workoutKind(raw, activityIdentifier: activityIdentifier) {
            case .gym: session = .strength
            case .run: session = .cardio
            case .other: session = .other
            }
            return JarvisGymLogEntry(performedAt: date, session: session,
                durationMinutes: (number(row["duration_seconds"]) ?? 0) / 60,
                activeKilocalories: number(row["active_energy_value"]) ?? 0,
                healthKitID: text(row["id"]), healthActivity: raw,
                healthActivityIdentifier: activityIdentifier,
                distance: number(row["distance_value"]), distanceUnit: text(row["distance_unit"]))
        }
    }
}
