import Foundation

public struct SharedChatDraftSnapshot: Codable, Equatable, Sendable {
    public let text: String
    public let revision: Int
    public init(text: String, revision: Int) { self.text = text; self.revision = revision }
}

/// The base revision belongs to the text the owner actually saw. A remote edit can never
/// become the base for a local overwrite until the owner chooses which draft to keep.
public struct SharedChatDraftState: Codable, Equatable, Sendable {
    public private(set) var base = SharedChatDraftSnapshot(text: "", revision: 0)
    public private(set) var pending: String?
    public private(set) var conflict: SharedChatDraftSnapshot?
    public private(set) var awaitingClear = false
    public var text: String { pending ?? (awaitingClear ? "" : base.text) }

    public init() {}

    public mutating func edit(_ text: String) {
        pending = text == base.text && conflict == nil && !awaitingClear ? nil : text
    }

    public mutating func observe(_ remote: SharedChatDraftSnapshot) {
        guard remote.revision >= base.revision else { return }
        let sentAndCleared = awaitingClear && remote.revision > base.revision && remote.text.isEmpty
        awaitingClear = false
        if sentAndCleared {
            base = remote
            conflict = nil
            if pending == remote.text { pending = nil }
        } else if pending == nil || pending == remote.text {
            base = remote
            pending = nil
            conflict = nil
        } else if remote.text == base.text {
            base = remote
            conflict = nil
        } else {
            conflict = remote
        }
    }

    public mutating func acknowledgeWrite(_ remote: SharedChatDraftSnapshot, submitted: String) {
        base = remote
        if pending == submitted { pending = nil }
        conflict = nil
    }

    public mutating func resolveConflict(useLocal: Bool) {
        guard let conflict else { return }
        base = conflict
        self.conflict = nil
        if !useLocal || pending == base.text { pending = nil }
    }

    public mutating func beginSubmission() {
        pending = nil
    }

    public mutating func acceptedSubmission(revision: Int) {
        guard base.revision == revision else { return }
        // Acceptance alone does not say whether another client won the draft CAS.
        // Confirm the new base before publishing anything typed during the send.
        awaitingClear = true
    }
}
