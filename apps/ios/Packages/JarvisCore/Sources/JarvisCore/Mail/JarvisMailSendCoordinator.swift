import Foundation

/// A send this iPhone asked for and has no answer for. Ids only, never mail content.
public struct JarvisMailPendingSend: Codable, Equatable, Sendable {
    public let key: String
    public let accountId: String
    public let draftId: String
    public let revision: String
    public let startedAt: Date
}

public protocol JarvisMailPendingSendStore: Sendable {
    func load() -> [JarvisMailPendingSend]
    func save(_ sends: [JarvisMailPendingSend])
}

public struct JarvisMailUserDefaultsPendingSendStore: JarvisMailPendingSendStore, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    public init(defaults: UserDefaults = .standard, key: String = "jarvis.mail.pendingSends") {
        self.defaults = defaults
        self.key = key
    }

    public func load() -> [JarvisMailPendingSend] {
        guard let data = defaults.data(forKey: key) else { return [] }
        return (try? JSONDecoder().decode([JarvisMailPendingSend].self, from: data)) ?? []
    }

    public func save(_ sends: [JarvisMailPendingSend]) {
        if sends.isEmpty {
            defaults.removeObject(forKey: key)
        } else if let data = try? JSONEncoder().encode(sends) {
            defaults.set(data, forKey: key)
        }
    }
}

/// Send and Undo that survive a lost answer or a restart. The key is stored before the request, and a send is only
/// ever repeated with that key. Keep one instance per account: it is what stops a double press starting two requests.
public actor JarvisMailSendCoordinator {
    public enum Outcome: Equatable, Sendable {
        /// The service holds this send: queued, sending or finished.
        case recorded(JarvisMailReceipt)
        /// The service has not recorded this key (yet). Repeating it with `retry` cannot send twice.
        case notRecorded(JarvisMailPendingSend)
        /// The answer was lost and the lookup failed too. Check again with `recover`; say nothing was confirmed.
        case unconfirmed(JarvisMailPendingSend)
    }

    private let mail: any JarvisMailAdapter
    private let store: any JarvisMailPendingSendStore
    private let session: JarvisMailSession?
    private var sending: [String: Task<Outcome, any Error>] = [:]
    private var cancelKeys: [String: String] = [:]

    /// With a `session`, an ended one sends nothing more and leaves the pending keys for the next to recover.
    public init(mail: any JarvisMailAdapter, store: any JarvisMailPendingSendStore = JarvisMailUserDefaultsPendingSendStore(),
                session: JarvisMailSession? = nil) {
        self.mail = mail
        self.store = store
        self.session = session
    }

    public func pending() -> [JarvisMailPendingSend] {
        store.load().filter { $0.accountId == mail.accountId }
    }

    /// Queues the reviewed draft revision. A service refusal (changed draft, recipients, permission) is thrown;
    /// nothing was sent then.
    public func send(draftId: String, revision: String) async throws -> Outcome {
        if let held = pending().first(where: { $0.draftId == draftId && $0.revision == revision }) {
            return try await resume(held)
        }
        try session?.check()
        let entry = JarvisMailPendingSend(key: JarvisMailKey.new(), accountId: mail.accountId, draftId: draftId,
                                          revision: revision, startedAt: Date())
        store.save(store.load() + [entry])
        return try await post(entry, isNew: true)
    }

    /// Dan's repeat of one pending send. It looks the key up first and only then sends it again.
    public func retry(key: String) async throws -> Outcome {
        guard let held = pending().first(where: { $0.key == key }) else {
            throw JarvisMailError(.notFound, message: "That send is no longer waiting.")
        }
        return try await resume(held)
    }

    /// Launch, foreground and reconnect: looks every pending key up. Never sends.
    public func recover() async -> [Outcome] {
        var outcomes: [Outcome] = []
        for entry in pending() where sending[entry.key] == nil { outcomes.append(await lookUp(entry)) }
        return outcomes
    }

    /// Forgets a key without cancelling anything. A send already queued still shows in `queuedSends()`.
    public func discard(key: String) { remove(key) }

    /// Undo within the service's window. Only the returned status says what happened: `cancelled`, or already
    /// `sending`, `sent`, `failed` or `uncertain`; `queued` means it is still waiting and Undo can be pressed again.
    public func cancel(sendId: String) async throws -> JarvisMailReceipt {
        let key = cancelKeys[sendId] ?? JarvisMailKey.new()
        cancelKeys[sendId] = key
        do {
            return try await mail.cancel(sendId: sendId, key: key)
        } catch let error as JarvisMailError where Self.isLost(error) {
            return try await mail.receipt(sendId: sendId)
        } catch let error as JarvisMailError {
            cancelKeys[sendId] = nil
            throw error
        }
    }

    private func resume(_ entry: JarvisMailPendingSend) async throws -> Outcome {
        if let running = sending[entry.key] { return try await running.value }
        let found = await lookUp(entry)
        guard case .notRecorded = found else { return found }
        // The lookup may have outlasted the session: the key waits for the next one.
        try session?.check()
        return try await post(entry, isNew: false)
    }

    private func post(_ entry: JarvisMailPendingSend, isNew: Bool) async throws -> Outcome {
        if let running = sending[entry.key] { return try await running.value }
        let task = Task { try await deliver(entry, isNew: isNew) }
        sending[entry.key] = task
        defer { sending[entry.key] = nil }
        return try await task.value
    }

    private func deliver(_ entry: JarvisMailPendingSend, isNew: Bool) async throws -> Outcome {
        do {
            let receipt = try await mail.send(draftId: entry.draftId, revision: entry.revision, key: entry.key)
            remove(entry.key)
            return .recorded(receipt)
        } catch let ended as JarvisMailSessionEnded {
            // It never left the phone. A new key is taken back; an earlier one may have arrived before, so it stays.
            if isNew { forget(entry.key) }
            throw ended
        } catch let error as JarvisMailError where Self.isLost(error) {
            return await lookUp(entry)
        } catch is CancellationError {
            // The request may have left the phone: the key stays for recovery.
            throw CancellationError()
        } catch {
            remove(entry.key)
            throw error
        }
    }

    private func lookUp(_ entry: JarvisMailPendingSend) async -> Outcome {
        do {
            let receipt = try await mail.receiptByKey(entry.key)
            remove(entry.key)
            return .recorded(receipt)
        } catch let error as JarvisMailError where error.code == .notFound {
            return .notRecorded(entry)
        } catch {
            return .unconfirmed(entry)
        }
    }

    private static func isLost(_ error: JarvisMailError) -> Bool {
        error.outcomeUnknown || [.network, .unavailable, .server].contains(error.code)
    }

    /// An ended session settles nothing: the next one looks the key up itself.
    private func remove(_ key: String) {
        if session?.hasEnded != true { forget(key) }
    }

    private func forget(_ key: String) {
        store.save(store.load().filter { $0.key != key })
    }
}
