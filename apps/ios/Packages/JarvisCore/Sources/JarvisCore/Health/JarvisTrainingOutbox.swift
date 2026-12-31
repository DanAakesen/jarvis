import Foundation

/// A workout or max lift that is saved on this iPhone and not yet accepted by the server. Its id is the idempotency
/// key of every send, so a retry after a lost answer returns the saved row instead of creating a second one.
public struct JarvisPendingTraining: Codable, Equatable, Identifiable, Sendable {
    public enum Payload: Codable, Equatable, Sendable {
        case workout(muscleGroups: [JarvisMuscleGroup], durationMinutes: Int?, startedAt: Date)
        case lift(exerciseName: String, weightKg: Double, reps: Int, sets: Int, performedAt: Date)
    }

    public let id: UUID
    public let createdAt: Date
    public let payload: Payload
    /// The server refused this entry; it is kept for the person to discard and is not sent again by itself.
    public var isRejected: Bool

    public init(id: UUID = UUID(), createdAt: Date = Date(), payload: Payload, isRejected: Bool = false) {
        self.id = id
        self.createdAt = createdAt
        self.payload = payload
        self.isRejected = isRejected
    }
}

public protocol JarvisTrainingSending: Sendable {
    func deliver(_ entry: JarvisPendingTraining) async throws
}

extension JarvisHealthClient: JarvisTrainingSending {
    public func deliver(_ entry: JarvisPendingTraining) async throws {
        switch entry.payload {
        case let .workout(groups, minutes, startedAt):
            _ = try await createWorkout(JarvisWorkoutDraft(
                idempotencyKey: entry.id, muscleGroups: groups, startedAt: startedAt, durationMinutes: minutes
            ))
        case let .lift(name, weight, reps, sets, performedAt):
            try await createLift(JarvisLiftDraft(
                idempotencyKey: entry.id, exerciseName: name, weightKg: weight, reps: reps, sets: sets,
                performedAt: performedAt
            ))
        }
    }
}

public protocol JarvisTrainingOutboxStorage: Sendable {
    func load() -> [JarvisPendingTraining]
    func save(_ entries: [JarvisPendingTraining])
}

/// What the training log keeps on this iPhone besides the server's data: the entries not sent yet, and the last
/// exercise list for offline write-in. Jarvis has one owner, so these belong to the signed-in owner: they survive a
/// lapsed session and are removed on explicit sign-out, so no later sign-in can send them.
public enum JarvisTrainingLocalData {
    public static let outboxKey = "jarvis.training.outbox"
    public static let exercisesKey = "jarvis.training.exercises"

    public static func clear(defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: outboxKey)
        defaults.removeObject(forKey: exercisesKey)
    }
}

public struct JarvisUserDefaultsTrainingStorage: JarvisTrainingOutboxStorage, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = JarvisTrainingLocalData.outboxKey) {
        self.defaults = defaults
        self.key = key
    }

    public func load() -> [JarvisPendingTraining] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([JarvisPendingTraining].self, from: data)) ?? []
    }

    public func save(_ entries: [JarvisPendingTraining]) {
        if entries.isEmpty {
            defaults.removeObject(forKey: key)
        } else if let data = try? JSONEncoder().encode(entries) {
            defaults.set(data, forKey: key)
        }
    }
}

public final class JarvisMemoryTrainingStorage: JarvisTrainingOutboxStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [JarvisPendingTraining]

    public init(_ entries: [JarvisPendingTraining] = []) { self.entries = entries }

    public func load() -> [JarvisPendingTraining] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }

    public func save(_ entries: [JarvisPendingTraining]) {
        lock.lock()
        defer { lock.unlock() }
        self.entries = entries
    }
}

public enum JarvisTrainingSendResult: Equatable, Sendable {
    /// The server accepted the entry (or already had it).
    case saved
    /// The entry is kept on this iPhone. `rejected` is true when the server refused it, so a retry will not help.
    case notSent(rejected: Bool)
}

/// Keeps every entry on this iPhone until the server has accepted it, and sends it again when asked. An entry is
/// stored before the first send, so an app exit or a lost answer never loses it or saves it twice.
public actor JarvisTrainingOutbox {
    private let sender: any JarvisTrainingSending
    private let storage: any JarvisTrainingOutboxStorage
    private var items: [JarvisPendingTraining]
    private var inFlight: Set<UUID> = []
    private var isFlushing = false

    public init(sender: any JarvisTrainingSending, storage: any JarvisTrainingOutboxStorage) {
        self.sender = sender
        self.storage = storage
        items = storage.load()
    }

    public var entries: [JarvisPendingTraining] { items }

    @discardableResult
    public func submit(_ payload: JarvisPendingTraining.Payload, id: UUID = UUID(), now: Date = Date()) async -> JarvisTrainingSendResult {
        items.append(JarvisPendingTraining(id: id, createdAt: now, payload: payload))
        persist()
        return await attempt(id)
    }

    /// Sends one entry again, also when the server refused it before.
    @discardableResult
    public func retry(_ id: UUID) async -> JarvisTrainingSendResult {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return .saved }
        items[index].isRejected = false
        persist()
        return await attempt(id)
    }

    public func discard(_ id: UUID) {
        items.removeAll { $0.id == id }
        persist()
    }

    /// Sends the waiting entries one after another, oldest first, and stops at the first one that cannot be sent
    /// because the connection is down. Returns how many were saved.
    @discardableResult
    public func flush() async -> Int {
        guard !isFlushing else { return 0 }
        isFlushing = true
        defer { isFlushing = false }
        var saved = 0
        for id in items.filter({ !$0.isRejected }).map(\.id) {
            switch await attempt(id) {
            case .saved: saved += 1
            case .notSent(let rejected): if !rejected { return saved }
            }
        }
        return saved
    }

    private func attempt(_ id: UUID) async -> JarvisTrainingSendResult {
        guard let entry = items.first(where: { $0.id == id }) else { return .saved }
        guard inFlight.insert(id).inserted else { return .notSent(rejected: entry.isRejected) }
        defer { inFlight.remove(id) }
        do {
            // Not cancelled with whoever asked: a send cut off midway would only go out again.
            try await Task { [sender] in try await sender.deliver(entry) }.value
            items.removeAll { $0.id == id }
            persist()
            return .saved
        } catch {
            guard Self.isPermanent(error), let index = items.firstIndex(where: { $0.id == id }) else {
                return .notSent(rejected: false)
            }
            items[index].isRejected = true
            persist()
            return .notSent(rejected: true)
        }
    }

    private func persist() { storage.save(items) }

    /// Only a refusal of the request itself is final. A lost connection, a timeout, a server fault or a sign-in that
    /// has lapsed keeps the entry for another try with the same key.
    static func isPermanent(_ error: Error) -> Bool {
        guard let error = error as? JarvisClientError else { return false }
        switch error {
        case .invalidRequest: return true
        case .httpStatus(let status): return (400..<500).contains(status) && status != 408 && status != 429
        default: return false
        }
    }
}
