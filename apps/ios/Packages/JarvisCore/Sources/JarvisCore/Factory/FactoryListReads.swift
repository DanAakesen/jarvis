import Foundation

/// Which read of the project list speaks for it (#2946). A pull or Retry keeps it until it ends, whatever quiet read
/// starts beside it, and a list once known stays on screen while it is checked.
public struct FactoryListReads: Equatable, Sendable {
    /// Nothing is known yet, or the project Dan asked for is not in what is.
    public private(set) var isLoading = true
    /// The newest failed read, until a list asked for since then arrives.
    private var failedSince: Date?
    private var isKnown = false
    private var owner = 0
    private var pull: Int?

    public init() {}

    public var failed: Bool { failedSince != nil }

    /// The ticket of a new read, or nil for a quiet one beside a pull, which covers it. `behind` checks a list this
    /// visit confirmed, so it shows neither loading nor failure. `missing` says the list lacks the project asked for.
    public mutating func begin(quiet: Bool, behind: Bool = false, missing: Bool = false) -> Int? {
        if quiet && pull != nil { return nil }
        owner += 1
        if !behind && (!isKnown || missing || (failed && !quiet)) { isLoading = true }
        if !quiet { pull = owner }
        return owner
    }

    /// Whether the read with this ticket may still change the list.
    public func owns(_ ticket: Int) -> Bool { ticket == owner }

    /// A list arrived, asked for at `askedAt`. An older one kept on the phone does not undo a later failure. Loading
    /// ends with the read, so a project the older list lacks is not called unavailable early.
    public mutating func received(askedAt: Date?) {
        isKnown = true
        if let failedSince, let askedAt, askedAt >= failedSince { self.failedSince = nil }
    }

    /// The list on the phone, shown before any read.
    public mutating func kept() {
        isKnown = true
        isLoading = false
    }

    /// The read that asked at `asked` failed.
    public mutating func fail(asked: Date, behind: Bool = false) {
        if !behind { failedSince = failedSince.map { max($0, asked) } ?? asked }
    }

    /// No way to read at all.
    public mutating func unavailable() {
        isLoading = false
        failedSince = .distantPast
    }

    /// `completed` is false for a read that was cancelled, which answers nothing.
    public mutating func end(_ ticket: Int, completed: Bool) {
        if pull == ticket { pull = nil }
        if completed && owner == ticket { isLoading = false }
    }
}
