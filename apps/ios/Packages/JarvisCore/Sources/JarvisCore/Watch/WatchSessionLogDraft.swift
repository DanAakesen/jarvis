import Foundation

/// A training session logged on the Watch, with the same content as Log workout on the iPhone. The submission ID is
/// the server's idempotency key.
public struct WatchSessionInput: Codable, Equatable, Sendable {
    public var submissionID: UUID
    public var muscleGroups: [JarvisMuscleGroup]
    public var startedAt: Date
    public var durationMinutes: Int?

    public init(submissionID: UUID, muscleGroups: [JarvisMuscleGroup], startedAt: Date, durationMinutes: Int?) {
        self.submissionID = submissionID; self.muscleGroups = muscleGroups
        self.startedAt = startedAt; self.durationMinutes = durationMinutes
    }

    public var workout: JarvisWorkoutDraft {
        .init(idempotencyKey: submissionID, muscleGroups: muscleGroups, startedAt: startedAt,
              durationMinutes: durationMinutes)
    }
    public var isValid: Bool { workout.isValid }
}

extension WatchRequest {
    public var sessionInput: WatchSessionInput? {
        guard action == .logWorkout, itemID == nil, text == nil, flag == nil,
              let data, let value = try? JSONDecoder().decode(WatchSessionInput.self, from: data),
              value.isValid else { return nil }
        return value
    }
}

/// The session being logged. An unknown outcome freezes it, so a retry sends the same values under the same key and
/// the server saves it once.
public struct WatchSessionLogDraft: Codable, Equatable, Sendable {
    public enum Phase: String, Codable, Sendable { case editing, submitting, uncertain, saved }
    public static let firstMinutes = 45
    public static let minutesStep = 5

    public private(set) var idempotencyKey: UUID
    public private(set) var muscleGroups: [JarvisMuscleGroup] = []
    public private(set) var durationMinutes: Int?
    /// The time of the first Save, as Log workout on the iPhone dates a session logged today.
    public private(set) var startedAt: Date?
    public private(set) var phase = Phase.editing

    public init(idempotencyKey: UUID = UUID()) {
        self.idempotencyKey = idempotencyKey
    }

    public var canEdit: Bool { phase == .editing }
    /// The Watch sends no title, so cardio alone is not a gym or run session and the iPhone lists it under Activities.
    public var isCardioOnly: Bool { muscleGroups == [.cardio] }
    public var iPhonePlace: String { "Health > Training" + (isCardioOnly ? " > Activities" : "") }
    public var canSubmit: Bool {
        (phase == .editing || phase == .uncertain) && input(startedAt: startedAt ?? .distantPast).isValid
    }
    /// Something not yet confirmed saved that leaving the page would hide.
    public var holdsWork: Bool {
        switch phase {
        case .editing: !muscleGroups.isEmpty || durationMinutes != nil
        case .submitting, .uncertain: true
        case .saved: false
        }
    }

    public mutating func toggle(_ group: JarvisMuscleGroup) {
        guard canEdit else { return }
        muscleGroups = muscleGroups.contains(group)
            ? muscleGroups.filter { $0 != group }
            : JarvisMuscleGroup.normalized(muscleGroups + [group])
    }

    /// Minutes are optional: the first "+" offers 45, and stepping below one step clears them again.
    public mutating func stepMinutes(up: Bool) {
        guard canEdit else { return }
        guard let current = durationMinutes else {
            if up { durationMinutes = Self.firstMinutes }
            return
        }
        let next = current + (up ? Self.minutesStep : -Self.minutesStep)
        durationMinutes = next < Self.minutesStep ? nil : min(next, JarvisTrainingLimits.minutes.upperBound)
    }

    public mutating func beginSubmission(now: Date, reachable: Bool) -> WatchSessionInput? {
        guard reachable, canSubmit else { return nil }
        if phase == .editing { startedAt = now }
        guard let startedAt else { return nil }
        phase = .submitting
        return input(startedAt: startedAt)
    }

    public mutating func receiveSaved() {
        guard phase == .submitting else { return }
        phase = .saved
    }

    /// Only an invalid request is refused before anything is written and can be changed. Any other failure may have
    /// been saved, so the session stays locked and is retried as it is.
    public mutating func failSubmission(_ failure: WatchFailure?) {
        guard phase == .submitting else { return }
        phase = failure == .invalidRequest ? .editing : .uncertain
    }

    /// Cancel, or Discard after an unconfirmed save. A save on its way cannot be cancelled.
    public mutating func discard() {
        guard phase != .submitting else { return }
        self = .init()
    }

    public mutating func startAnother() {
        guard phase == .saved else { return }
        self = .init()
    }

    public static func restore(from data: Data) throws -> Self {
        var value = try JSONDecoder().decode(Self.self, from: data)
        if value.phase == .submitting { value.phase = .uncertain }
        if value.phase != .editing {
            guard let startedAt = value.startedAt, value.input(startedAt: startedAt).isValid else {
                throw WatchFailure.invalidRequest
            }
        }
        return value
    }

    private func input(startedAt: Date) -> WatchSessionInput {
        .init(submissionID: idempotencyKey, muscleGroups: muscleGroups, startedAt: startedAt,
              durationMinutes: durationMinutes)
    }
}

/// A change becomes current only once it is on disk, so no submission reaches the transport unpersisted.
@MainActor public final class WatchSessionLogStore {
    public private(set) var draft: WatchSessionLogDraft
    private let fileURL: URL?

    /// Without a file the draft stays in memory, for previews.
    public init(fileURL: URL?) throws {
        self.fileURL = fileURL
        if let fileURL, FileManager.default.fileExists(atPath: fileURL.path) {
            draft = try WatchSessionLogDraft.restore(from: Data(contentsOf: fileURL))
        } else {
            draft = .init()
        }
    }

    @discardableResult
    public func update<T>(_ change: (inout WatchSessionLogDraft) -> T) throws -> T {
        var next = draft
        let result = change(&next)
        if let fileURL, next != draft {
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(),
                                                    withIntermediateDirectories: true)
            try JSONEncoder().encode(next).write(to: fileURL, options: .atomic)
        }
        draft = next
        return result
    }
}
