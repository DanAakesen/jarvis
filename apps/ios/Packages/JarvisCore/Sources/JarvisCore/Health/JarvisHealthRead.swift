import Foundation

/// Why a Health read has nothing new to show. Only a real failure after a real attempt is one of these: a read that is
/// still running, was cancelled or was overtaken by a newer read is not a failure (see `JarvisHealthAnswer`).
public enum JarvisHealthFailure: Error, Equatable, Sendable {
    /// The request could not reach the server after its retries: no network, or the host could not be reached.
    case offline
    case denied
    case unavailable
    /// The server was reached but the read did not succeed, including a read that ran out of time, a busy server
    /// and a rate limit. A slow read is not offline.
    case failed

    public init(_ error: Error) {
        if let failure = error as? JarvisHealthFailure {
            self = failure
        } else if let error = error as? JarvisClientError {
            switch error {
            case .networkFailure:
                self = .offline
            case .notOwner, .signInRequired, .httpStatus(401), .httpStatus(403):
                self = .denied
            case .httpStatus(404), .httpStatus(410):
                self = .unavailable
            default:
                self = .failed
            }
        } else {
            self = .failed
        }
    }

    public func title(language: JarvisAppLanguage) -> String {
        switch self {
        case .offline: JarvisHealthLocalization.string(.offline, language: language)
        case .denied: JarvisHealthLocalization.string(.accessDenied, language: language)
        case .unavailable: JarvisHealthLocalization.string(.unavailable, language: language)
        case .failed: JarvisHealthLocalization.string(.loadFailed, language: language)
        }
    }
}

/// How one Health pass reads: `cacheOnly` paints cached data without any request, `force` asks the server even for a
/// value that is still fresh.
public struct JarvisHealthLoadMode: Equatable, Sendable {
    public var cacheOnly: Bool
    public var force: Bool
    public private(set) var revalidate = false

    public init(cacheOnly: Bool = false, force: Bool = false) {
        self.cacheOnly = cacheOnly
        self.force = force
    }

    /// Targets, the budget and progress follow Settings on any device, so every network pass asks for them again.
    public var forSharedGoals: JarvisHealthLoadMode {
        var mode = self
        if !cacheOnly && !force { mode.revalidate = true }
        return mode
    }

    /// A pull replaces the earlier read once. An overtaken reader must join its replacement even
    /// when the pre-pull copy is still fresh. Never publish that copy as the replacement's answer.
    func resolve<Value: Codable & Equatable & Sendable>(
        _ repository: JarvisRepository<Value>
    ) async -> JarvisResolved<Value> {
        if cacheOnly { return await repository.resolve(cacheOnly: true) }
        for attempt in 0..<3 {
            let result = await repository.resolve(
                force: attempt == 0 && force, revalidate: attempt > 0 || revalidate
            )
            if Task.isCancelled { break }
            if !result.superseded { return result }
        }
        return JarvisResolved(value: nil, error: nil)
    }

    public func answer<Value: Codable & Equatable & Sendable>(
        from repository: JarvisRepository<Value>
    ) async -> JarvisHealthAnswer<Value> {
        let result = await resolve(repository)
        return JarvisHealthAnswer(value: result.value, error: result.error)
    }
}

/// What one repository answer means for a Health read.
public enum JarvisHealthAnswer<Value> {
    /// A value to show, cached or fresh, with the refresh failure beside it when the refresh did not succeed.
    case value(Value, refreshFailure: JarvisHealthFailure?)
    /// A real failure and nothing to show.
    case failed(JarvisHealthFailure)
    /// No answer yet: the read was cancelled, or its cache entry was invalidated while it ran (an upload changed the
    /// data), so the repository dropped the result. This is never a failure; the read is asked again or stays loading.
    case pending

    public init(value: Value?, error: (any Error)?) {
        let failure = error.flatMap { $0 is CancellationError ? nil : JarvisHealthFailure($0) }
        if let value {
            self = .value(value, refreshFailure: failure)
        } else if let failure {
            self = .failed(failure)
        } else {
            self = .pending
        }
    }
}

public enum JarvisHealthReadState: Equatable, Sendable {
    case loading
    case available
    case empty
    case notServed
    case offline
    case failed
}

/// One Health read as the page shows it: its rows, whether more exist than one page, the failure of its last refresh
/// and whether the rows on screen are older than that refresh (`isStale`).
public struct JarvisHealthRead: Sendable {
    public var state: JarvisHealthReadState
    public var items: [[String: JSONValue]] = []
    public var hasMore = false
    /// The first pass has not been replaced by the full history. Independent of server pagination.
    public var isShortHistory = false
    public var failure: JarvisHealthFailure?
    public var updatedAt: String?
    public var isStale = false
    /// The rows came from the cache or an earlier load and this load has not replaced them yet. The page dims them
    /// with the shared stale mark until it has.
    public var awaitingRefresh = false

    public static var loading: Self { Self(state: .loading) }
    public static var notServed: Self { Self(state: .notServed) }

    public init(_ stored: JarvisHealthStoredRead) {
        items = stored.items
        hasMore = stored.hasMore
        updatedAt = Self.latestTimestamp(stored.freshness)
        state = items.isEmpty ? .empty : .available
    }

    public init(error: Error, previous: JarvisHealthRead?) {
        let failure = JarvisHealthFailure(error)
        if failure != .denied, failure != .unavailable, let previous, previous.state == .available || previous.state == .empty {
            state = previous.state
            items = previous.items
            hasMore = previous.hasMore
            isShortHistory = previous.isShortHistory
            updatedAt = previous.updatedAt
            isStale = true
        } else {
            state = failure == .offline ? .offline : .failed
        }
        self.failure = failure
    }

    /// A read that holds the given rows; the debug fixtures build their data with it.
    public init(items: [[String: JSONValue]], hasMore: Bool = false, updatedAt: String? = nil) {
        self.items = items
        self.hasMore = hasMore
        self.updatedAt = updatedAt
        state = items.isEmpty ? .empty : .available
    }

    private init(state: JarvisHealthReadState) {
        self.state = state
    }

    /// The read a repository answer gives. A cache-only pass that finds nothing, and a read with no answer yet, keep
    /// what is on screen (or stay loading); only a real failure replaces it, and then cached rows stay, marked stale.
    /// Returns nil when there is no answer, so the caller can ask again.
    public static func answered(
        _ answer: JarvisHealthAnswer<JarvisHealthStoredRead>, previous: Self?
    ) -> Self? {
        switch answer {
        case .value(let stored, let failure):
            var read = Self(stored)
            if let failure {
                read.failure = failure
                read.isStale = true
            }
            return read
        case .failed(let failure):
            return Self(error: failure, previous: previous)
        case .pending:
            return nil
        }
    }

    /// What is on screen while a read has no answer: the previous rows (still waiting for this load) or loading.
    public static func pending(previous: Self?) -> Self {
        guard var previous else { return .loading }
        if !previous.items.isEmpty { previous.awaitingRefresh = true }
        return previous
    }

    /// One read made of two adjacent periods, the newest first, so a history served oldest first never loses its
    /// latest rows to the page limit. The rows are joined oldest first. When the newest part failed, its rows are not
    /// silently missing: the previous rows stay (marked stale) or the whole read is the failure, never a history
    /// whose recent weeks look empty.
    public static func joined(newest: Self, older: Self, previous: Self? = nil) -> Self {
        let failed: Set<JarvisHealthReadState> = [.failed, .offline]
        if failed.contains(newest.state), let failure = newest.failure {
            if let previous, !previous.items.isEmpty { return Self(error: failure, previous: previous) }
            var read = Self(error: failure, previous: nil)
            read.hasMore = older.hasMore
            return read
        }
        // The recent part has not answered (a cache that holds only the older range): the older rows alone would read
        // as empty recent weeks, so what is on screen stays, or the read is still loading.
        if newest.state == .loading, newest.items.isEmpty { return pending(previous: previous) }
        var read = Self(state: .empty)
        read.items = older.items + newest.items
        read.hasMore = newest.hasMore || older.hasMore
        read.isShortHistory = older.state == .loading || failed.contains(older.state)
        read.failure = newest.failure ?? older.failure
        read.updatedAt = [newest.updatedAt, older.updatedAt].compactMap { $0 }.max()
        read.isStale = newest.isStale || older.isStale
        read.awaitingRefresh = newest.awaitingRefresh || older.awaitingRefresh
        if !read.items.isEmpty {
            read.state = .available
        } else if newest.state == .loading || older.state == .loading {
            read.state = .loading
        } else if failed.contains(older.state) {
            read.state = older.state
        } else if newest.state == .notServed, older.state == .notServed {
            read.state = .notServed
        }
        return read
    }

    private static func latestTimestamp(_ values: [String: JSONValue]?) -> String? {
        guard let values else { return nil }
        return ["latestReturnedRecordUpdatedAt", "sourceProcessedCommittedAt", "observedAt"]
            .compactMap { key -> String? in
                guard case .string(let value)? = values[key] else { return nil }
                return value
            }
            .max()
    }
}
