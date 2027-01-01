import Foundation

/// How one Add of a new task ended.
public enum JarvisTaskAddOutcome: Sendable {
    case added
    /// Nothing was created, so the same words can be sent again.
    case refused(any Error)
    /// The task may exist.
    case unconfirmed

    public init(failure error: any Error) {
        self = Self.provesNothingWasCreated(error) ? .refused(error) : .unconfirmed
    }

    private static func provesNothingWasCreated(_ error: any Error) -> Bool {
        if let error = error as? JarvisNotesClientError { return error == .invalidRequest || error == .taskConflict }
        switch error as? JarvisClientError {
        case .signInRequired, .notOwner, .rateLimited, .invalidRequest, .invalidBaseURL, .tokenStoreFailure,
             .responseEncodingFailure:
            return true
        case .httpStatus(let status):
            return (400..<500).contains(status)
        case .serviceUnavailable, .networkFailure, .timedOut, .responseDecodingFailure, nil:
            return false
        }
    }
}

/// The new task card's Add. The attempt is kept apart from the page that sent it: access can lapse while it is on
/// its way, and its answer still has to decide the card that replaces that page.
public struct JarvisTaskAddCard: Sendable {
    public typealias Attempt = Task<JarvisTaskAddOutcome, Never>

    public private(set) var attempt: Attempt?
    public private(set) var isUnconfirmed: Bool
    /// The Check list now on its way; only its answer counts.
    private var check: UUID?
    /// When the server read the list that the last Check list put on screen.
    private var checkedAt: String?

    public init(unconfirmed: Bool = false) { isUnconfirmed = unconfirmed }

    public var isAdding: Bool { attempt != nil }
    public var isChecking: Bool { check != nil }

    /// Nil, and nothing is sent, while an Add is on its way or unconfirmed: a second one could make two tasks.
    public mutating func start(_ send: @escaping @Sendable () async throws -> Void) -> Attempt? {
        guard attempt == nil, !isUnconfirmed else { return nil }
        let attempt = Attempt {
            do {
                try await send()
                return .added
            } catch {
                return JarvisTaskAddOutcome(failure: error)
            }
        }
        self.attempt = attempt
        return attempt
    }

    /// Takes over the attempt of the page this card replaces.
    public mutating func resume(_ attempt: Attempt) { self.attempt = attempt }

    /// False for an answer this card no longer waits for.
    public mutating func finish(_ attempt: Attempt, _ outcome: JarvisTaskAddOutcome) -> Bool {
        guard self.attempt == attempt else { return false }
        self.attempt = nil
        if case .unconfirmed = outcome { isUnconfirmed = true }
        return true
    }

    /// Check list: one read of the open tasks, which is both the list put on screen and what Add again rests on.
    /// `show` is not called, and no error returned, for a card that has moved on.
    @MainActor
    public static func check<Owner: AnyObject>(
        _ card: ReferenceWritableKeyPath<Owner, JarvisTaskAddCard>, of owner: Owner,
        notes: JarvisNotesClient, show: @MainActor (VaultTaskList) -> Void
    ) async -> (any Error)? {
        guard owner[keyPath: card].isUnconfirmed, !owner[keyPath: card].isChecking else { return nil }
        let id = UUID()
        owner[keyPath: card].check = id
        owner[keyPath: card].checkedAt = nil
        let result: Result<VaultTaskList, any Error>
        do {
            guard case .modified(let list, _) = try await notes.fetchOpenTasks(validator: nil) else {
                throw JarvisNotesClientError.invalidResponse
            }
            result = .success(list)
        } catch {
            result = .failure(error)
        }
        guard owner[keyPath: card].check == id else { return nil }
        owner[keyPath: card].check = nil
        switch result {
        case .success(let list):
            owner[keyPath: card].checkedAt = list.readAt
            show(list)
            return nil
        case .failure(let error):
            return error
        }
    }

    /// Only while Dan can look for the task: the list on screen is whole, shows Work and Personal, and is no older
    /// than the one the check read.
    public func canAddAgain(showing list: VaultTaskList?, filter: JarvisTaskScopeFilter) -> Bool {
        guard isUnconfirmed, let checkedAt, let list, filter == .all, !list.truncated else { return false }
        return list.readAt >= checkedAt
    }

    public mutating func allowAnotherAdd(showing list: VaultTaskList?, filter: JarvisTaskScopeFilter) {
        guard canAddAgain(showing: list, filter: filter) else { return }
        isUnconfirmed = false
        checkedAt = nil
    }
}
