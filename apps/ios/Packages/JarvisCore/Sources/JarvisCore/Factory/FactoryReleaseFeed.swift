import Foundation

/// What Commits can truthfully show. A finished answer without history means it could not be read, never that there
/// are no commits; an empty history is one the server sent.
public enum FactoryHistoryState: Equatable, Sendable {
    case loading
    case unavailable
    /// `behind`: newer commits than the ones listed could not be read.
    case listed(behind: Bool)
}

/// One project's releases as kept for the session (#2761): shown at once on return, and read again only when the copy
/// is old, something changed since it was asked for, or Dan pulls. There is no polling.
public struct FactoryReleaseFeed: Equatable, Sendable {
    public private(set) var view: FactoryReleaseView?
    /// When the request behind the shown rows began.
    public private(set) var askedAt: Date?
    /// The commit history could not be read; the rows stay.
    public private(set) var historyFailed = false
    private var changedAt: Date?
    /// The newest failed read, until a copy asked for since then arrives.
    private var failedSince: Date?

    public init() {}

    public var failed: Bool { failedSince != nil }

    /// `isReading` is whether the history is being asked for now. History already shown is only kept while a newer
    /// one is pending, so a finished answer without it takes it away, also after access was lost.
    public func history(isReading: Bool) -> FactoryHistoryState {
        if view?.graph != nil { return .listed(behind: historyFailed) }
        if isReading || (view?.historyPending == true && !historyFailed) { return .loading }
        return .unavailable
    }

    /// The oldest request a look accepts: a recent one, and none from before the last change.
    public func required(now: Date) -> Date {
        max(FactoryReadPolicy.visitSince(now), changedAt ?? .distantPast)
    }

    /// GitHub or a board event said something moved; a copy asked for before is read again on the next look.
    public mutating func changed(at date: Date) {
        changedAt = changedAt.map { max($0, date) } ?? date
    }

    /// An older copy never replaces a newer one. A history left for later keeps the one already shown; `complete` is
    /// the answer to the request that asked for all of it.
    public mutating func accept(_ value: FactoryReleaseView, askedAt date: Date?, complete: Bool = false) {
        if let shown = askedAt, let date, date < shown { return }
        var next = value
        if complete { next.historyPending = nil }
        let sameSource = view?.project.id == value.project.id && view?.project.repo == value.project.repo
            && view?.project.defaultBranch == value.project.defaultBranch
        if sameSource, next.graph == nil, next.historyPending == true { next.graph = view?.graph }
        if !sameSource { historyFailed = false }
        if next.historyPending != true { historyFailed = false }
        view = next
        askedAt = date ?? askedAt
        if let failedSince, let date, date >= failedSince { self.failedSince = nil }
    }

    /// The read that asked at `asked` failed; what is shown stays.
    public mutating func fail(asked: Date, error: (any Error)? = nil) {
        if let error, JarvisReadFailure.withdrawsValue(error) { self = Self() }
        failedSince = failedSince.map { max($0, asked) } ?? asked
    }

    public mutating func failHistory() { historyFailed = true }

    public mutating func retryHistory() { historyFailed = false }
}
