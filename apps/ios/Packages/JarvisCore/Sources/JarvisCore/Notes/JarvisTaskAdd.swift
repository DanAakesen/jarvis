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
    /// The list has been read again since an unclear Add, so Dan may choose to send it again.
    public private(set) var isChecked = false

    public init(unconfirmed: Bool = false) { isUnconfirmed = unconfirmed }

    public var isAdding: Bool { attempt != nil }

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

    public mutating func listChecked() {
        if isUnconfirmed { isChecked = true }
    }

    public mutating func allowAnotherAdd() {
        guard isChecked else { return }
        isUnconfirmed = false
        isChecked = false
    }
}
