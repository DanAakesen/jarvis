/// The gate outlives a lapsed session. Only unsent local input can cross that boundary.
/// A session number orders page lifetimes, it does not identify an owner.
@MainActor
public final class JarvisPageDraftRecovery<TaskDraft> {
    public struct Drafts {
        public let home: String
        public let task: TaskDraft?
        public let createUnconfirmed: Bool
        /// An Add still on its way when access lapsed. Its own answer decides the card, not the moment of the lapse.
        public let adding: JarvisTaskAddCard.Attempt?
    }

    private var owner: String?
    private var activeEpoch: Int?
    private var saved: Drafts?

    public init() {}

    /// Called only with the account bound to an accepted owner session. An old installation
    /// may have a session without that binding, in which case recovery is unavailable.
    public func activate(ownerID: String?, epoch: Int) {
        guard let ownerID, !ownerID.isEmpty else { return clear() }
        if owner != ownerID { saved = nil }
        owner = ownerID
        activeEpoch = epoch
    }

    public func suspend(
        epoch: Int, home: String, task: TaskDraft?, createUnconfirmed: Bool,
        adding: JarvisTaskAddCard.Attempt? = nil
    ) {
        guard activeEpoch == epoch else { return }
        activeEpoch = nil
        saved = Drafts(home: home, task: task, createUnconfirmed: createUnconfirmed, adding: adding)
    }

    public func take(for epoch: Int) -> Drafts? {
        guard activeEpoch == epoch else { return nil }
        defer { saved = nil }
        return saved
    }

    public func clear() {
        owner = nil
        activeEpoch = nil
        saved = nil
    }
}
