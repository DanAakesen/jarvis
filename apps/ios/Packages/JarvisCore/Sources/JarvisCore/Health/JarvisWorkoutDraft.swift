import Foundation

/// Whether the vault Gym log copy of a saved entry is finished. Training is stored in the database only, so a server
/// that no longer reports it counts as synced.
public enum JarvisVaultState: String, Codable, Equatable, Sendable {
    case synced
    case pending
}

/// The coarse session type the server derives from a workout's muscle groups. Older workouts carry it alone.
public enum JarvisWorkoutSessionType: String, Codable, CaseIterable, Equatable, Sendable {
    case chestTricepsCore = "chest_triceps_core"
    case backBicepsCore = "back_biceps_core"
    case armsShoulders = "arms_shoulders"
    case legsCore = "legs_core"
    case cardio
    case other
}

public struct JarvisWorkoutDraft: Encodable, Equatable, Sendable {
    public let idempotencyKey: UUID
    public let muscleGroups: [JarvisMuscleGroup]
    public let startedAt: Date
    public let durationMinutes: Int?

    public init(
        idempotencyKey: UUID,
        muscleGroups: [JarvisMuscleGroup],
        startedAt: Date,
        durationMinutes: Int? = nil
    ) {
        self.idempotencyKey = idempotencyKey
        self.muscleGroups = muscleGroups
        self.startedAt = startedAt
        self.durationMinutes = durationMinutes
    }

    /// At least one group, none twice, and a duration the server accepts.
    public var isValid: Bool {
        !muscleGroups.isEmpty && Set(muscleGroups).count == muscleGroups.count &&
            (durationMinutes.map { (1...1440).contains($0) } ?? true)
    }

    private enum CodingKeys: String, CodingKey {
        case idempotencyKey, muscleGroups, startedAt, durationMinutes
    }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(idempotencyKey, forKey: .idempotencyKey)
        try container.encode(muscleGroups.map(\.rawValue), forKey: .muscleGroups)
        try container.encode(JarvisWorkoutDraft.timestamp(startedAt), forKey: .startedAt)
        try container.encodeIfPresent(durationMinutes, forKey: .durationMinutes)
    }

    static func timestamp(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }
}

/// A change to a saved workout. Only what is set is sent; clearing the minutes sends an explicit null.
public struct JarvisWorkoutEdit: Encodable, Equatable, Sendable {
    public enum Minutes: Equatable, Sendable {
        case unchanged
        case set(Int)
        case cleared
    }

    public let muscleGroups: [JarvisMuscleGroup]?
    public let minutes: Minutes

    public init(muscleGroups: [JarvisMuscleGroup]? = nil, minutes: Minutes = .unchanged) {
        self.muscleGroups = muscleGroups
        self.minutes = minutes
    }

    public var isValid: Bool {
        guard muscleGroups != nil || minutes != .unchanged else { return false }
        guard muscleGroups.map({ !$0.isEmpty && Set($0).count == $0.count }) ?? true else { return false }
        if case .set(let value) = minutes { return JarvisTrainingLimits.minutes.contains(value) }
        return true
    }

    private enum CodingKeys: String, CodingKey { case muscleGroups, durationMinutes }

    public func encode(to encoder: any Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encodeIfPresent(muscleGroups?.map(\.rawValue), forKey: .muscleGroups)
        switch minutes {
        case .unchanged: break
        case .set(let value): try container.encode(value, forKey: .durationMinutes)
        case .cleared: try container.encodeNil(forKey: .durationMinutes)
        }
    }
}

/// A synced Apple Health workout the person may link to a saved session.
public struct JarvisWorkoutLinkCandidate: Decodable, Equatable, Sendable, Identifiable {
    public let appleWorkoutId: String
    public let name: String
    public let date: String
    public let startedAt: String?
    public let durationMinutes: Double?
    public let activeKcal: Double?
    public let linked: Bool

    public var id: String { appleWorkoutId }
}

public struct JarvisWorkoutEntry: Decodable, Equatable, Sendable, Identifiable {
    public let id: String
    public let sessionType: JarvisWorkoutSessionType
    /// Empty for a workout logged before muscle groups existed.
    public let muscleGroups: [JarvisMuscleGroup]
    public let title: String?
    public let startedAt: String
    public let durationMinutes: Int?
    public let note: String?
    public let vault: JarvisVaultState
    /// The synced Apple Health workout the person linked to this session.
    public let appleWorkoutId: String?

    public init(
        id: String,
        sessionType: JarvisWorkoutSessionType = .other,
        muscleGroups: [JarvisMuscleGroup] = [],
        title: String? = nil,
        startedAt: String,
        durationMinutes: Int? = nil,
        note: String? = nil,
        vault: JarvisVaultState = .synced,
        appleWorkoutId: String? = nil
    ) {
        self.appleWorkoutId = appleWorkoutId
        self.id = id
        self.sessionType = sessionType
        self.muscleGroups = muscleGroups
        self.title = title
        self.startedAt = startedAt
        self.durationMinutes = durationMinutes
        self.note = note
        self.vault = vault
    }

    private enum CodingKeys: String, CodingKey {
        case id, sessionType, muscleGroups, title, startedAt, durationMinutes, note, vault, appleWorkoutId
    }

    public init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(String.self, forKey: .id)
        sessionType = (try? container.decode(JarvisWorkoutSessionType.self, forKey: .sessionType)) ?? .other
        let names = (try? container.decode([String].self, forKey: .muscleGroups)) ?? []
        muscleGroups = JarvisMuscleGroup.normalized(names.compactMap(JarvisMuscleGroup.init(rawValue:)))
        title = try container.decodeIfPresent(String.self, forKey: .title)
        startedAt = try container.decode(String.self, forKey: .startedAt)
        durationMinutes = try container.decodeIfPresent(Int.self, forKey: .durationMinutes)
        note = try container.decodeIfPresent(String.self, forKey: .note)
        vault = (try? container.decode(JarvisVaultState.self, forKey: .vault)) ?? .synced
        appleWorkoutId = try container.decodeIfPresent(String.self, forKey: .appleWorkoutId)
    }

    var isValid: Bool {
        UUID(uuidString: id) != nil && !startedAt.isEmpty &&
            (durationMinutes.map { (1...1440).contains($0) } ?? true)
    }

    public var startedAtDate: Date? {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: startedAt) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: startedAt)
    }
}
