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
    /// Changes when the entries are cleared at sign-out. An outbox made before then saves and sends nothing more.
    var owner: String { get }
    func load() -> [JarvisPendingTraining]
    /// Saves only while `owner` still holds, in one step with any clearing.
    func save(_ entries: [JarvisPendingTraining], owner: String)
}

/// What the training log keeps on this iPhone besides the server's data: the entries not sent yet, and the last
/// exercise list for offline write-in. Jarvis has one owner, so these belong to the signed-in owner: they survive a
/// lapsed session and are removed on explicit sign-out, so no later sign-in can send them.
public enum JarvisTrainingLocalData {
    public static let outboxKey = "jarvis.training.outbox"
    public static let exercisesKey = "jarvis.training.exercises"
    static let ownerKey = "jarvis.training.owner"
    static let lock = NSLock()

    public static func clear(defaults: UserDefaults = .standard) {
        lock.withLock {
            defaults.set(UUID().uuidString, forKey: ownerKey)
            defaults.removeObject(forKey: outboxKey)
            defaults.removeObject(forKey: exercisesKey)
        }
    }
}

public struct JarvisUserDefaultsTrainingStorage: JarvisTrainingOutboxStorage, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = JarvisTrainingLocalData.outboxKey) {
        self.defaults = defaults
        self.key = key
    }

    public var owner: String { defaults.string(forKey: JarvisTrainingLocalData.ownerKey) ?? "" }

    public func load() -> [JarvisPendingTraining] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([JarvisPendingTraining].self, from: data)) ?? []
    }

    public func save(_ entries: [JarvisPendingTraining], owner: String) {
        JarvisTrainingLocalData.lock.withLock {
            guard owner == self.owner else { return }
            if entries.isEmpty {
                defaults.removeObject(forKey: key)
            } else if let data = try? JSONEncoder().encode(entries) {
                defaults.set(data, forKey: key)
            }
        }
    }
}

public final class JarvisMemoryTrainingStorage: JarvisTrainingOutboxStorage, @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [JarvisPendingTraining]
    private var holder = UUID().uuidString

    public init(_ entries: [JarvisPendingTraining] = []) { self.entries = entries }

    public var owner: String { lock.withLock { holder } }

    public func load() -> [JarvisPendingTraining] { lock.withLock { entries } }

    public func save(_ entries: [JarvisPendingTraining], owner: String) {
        lock.withLock {
            if owner == holder { self.entries = entries }
        }
    }

    /// Sign-out, as `JarvisTrainingLocalData.clear` does for the phone's copy.
    public func clear() {
        lock.withLock {
            holder = UUID().uuidString
            entries = []
        }
    }
}

public enum JarvisTrainingSendResult: Equatable, Sendable {
    /// The server accepted the entry (or already had it).
    case saved
    /// The entry is kept on this iPhone. `rejected` is true when the server refused it, so a retry will not help.
    case notSent(rejected: Bool)
}

/// One flush under way. It is cancelled from whichever thread cancels its caller.
private final class Flush: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    /// A send of this flush failed, other than by a refusal of the entry. Only the outbox actor uses it.
    var sendFailed = false

    var isCancelled: Bool { lock.withLock { cancelled } }
    func cancel() { lock.withLock { cancelled = true } }
}

/// Keeps every entry on this iPhone until the server has accepted it, and sends it again when asked. An entry is
/// stored before the first send, so an app exit or a lost answer never loses it or saves it twice. A send under way is
/// finished, but no other starts for a caller that has left, while sending is not allowed, or after sign-out.
public actor JarvisTrainingOutbox {
    private let sender: any JarvisTrainingSending
    private let storage: any JarvisTrainingOutboxStorage
    private let mayDispatch: @Sendable () async -> Bool
    private let owner: String
    private var items: [JarvisPendingTraining]
    private var inFlight: Set<UUID> = []
    private var flushing: Flush?
    private(set) var afterFlush: [CheckedContinuation<Void, Never>] = []
    /// Saves not yet read: their flush's caller had left, or did not read the count while another waited for it.
    private var unreported = 0

    public init(
        sender: any JarvisTrainingSending, storage: any JarvisTrainingOutboxStorage,
        mayDispatch: @escaping @Sendable () async -> Bool = { true }
    ) {
        self.sender = sender
        self.storage = storage
        self.mayDispatch = mayDispatch
        // Before the load: a sign-out in between leaves this outbox without a hold.
        owner = storage.owner
        items = storage.load()
    }

    private var isOwned: Bool { storage.owner == owner }

    public var entries: [JarvisPendingTraining] { isOwned ? items : [] }

    @discardableResult
    public func submit(_ payload: JarvisPendingTraining.Payload, id: UUID = UUID(), now: Date = Date()) async -> JarvisTrainingSendResult {
        guard isOwned else { return .notSent(rejected: false) }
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
    /// because the connection is down. Returns how many were saved. A caller that acts on that count waits for a
    /// flush under way and reads what it saved. One that does not passes false, and does not wait for it.
    @discardableResult
    public func flush(readsCount: Bool = true) async -> Int {
        // The flush under way covers this one, unless its caller left before it was through and no send of it has
        // failed: then wait for it and take over the rest. A send that just failed is left for the next trigger.
        while let running = flushing {
            guard readsCount || running.isCancelled else { return 0 }
            await withCheckedContinuation { afterFlush.append($0) }
            if !running.isCancelled || running.sendFailed {
                guard readsCount, !Task.isCancelled else { return 0 }
                defer { unreported = 0 }
                return unreported
            }
        }
        guard !Task.isCancelled else { return 0 }
        let flush = Flush()
        flushing = flush
        defer {
            flushing = nil
            afterFlush.forEach { $0.resume() }
            afterFlush = []
        }
        return await withTaskCancellationHandler {
            var saved = 0
            for id in items.filter({ !$0.isRejected }).map(\.id) {
                let result = await attempt(id, in: flush)
                if result == .saved { saved += 1 }
                if result == .notSent(rejected: false) { break }
            }
            let total = unreported + saved
            if readsCount, !Task.isCancelled {
                unreported = 0
            } else if Task.isCancelled || !afterFlush.isEmpty {
                unreported = total
            }
            return total
        } onCancel: {
            flush.cancel()
        }
    }

    private func attempt(_ id: UUID, in flush: Flush? = nil) async -> JarvisTrainingSendResult {
        let isAllowed = await mayDispatch()
        guard let entry = items.first(where: { $0.id == id }) else { return .saved }
        guard isAllowed, !Task.isCancelled, isOwned, inFlight.insert(id).inserted else {
            return .notSent(rejected: entry.isRejected)
        }
        defer { inFlight.remove(id) }
        do {
            // Not cancelled with whoever asked: a send cut off midway would only go out again.
            try await Task { [sender] in try await sender.deliver(entry) }.value
            items.removeAll { $0.id == id }
            persist()
            return .saved
        } catch {
            if !Self.isPermanent(error) { flush?.sendFailed = true }
            guard Self.isPermanent(error), let index = items.firstIndex(where: { $0.id == id }) else {
                return .notSent(rejected: false)
            }
            items[index].isRejected = true
            persist()
            return .notSent(rejected: true)
        }
    }

    private func persist() { storage.save(items, owner: owner) }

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
