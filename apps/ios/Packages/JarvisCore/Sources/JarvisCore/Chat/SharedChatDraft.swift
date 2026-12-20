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
        let wasAwaitingClear = awaitingClear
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
        } else if !wasAwaitingClear, conflict == nil, let pending, let block = appendedBlock(in: remote.text) {
            self.pending = pending.contains(block) ? pending : Self.join(pending, block)
            base = remote
        } else {
            conflict = remote
        }
    }

    /// What another device added after everything this device last saw, as one block set off by a blank line, which is how
    /// the backend adds a passage Windows carries into the draft. Anything else (typing, a rewrite, an empty or cleared
    /// draft) is not a block and asks the owner instead.
    private func appendedBlock(in remote: String) -> String? {
        guard !base.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, remote.hasPrefix(base.text) else { return nil }
        let tail = remote.dropFirst(base.text.count)
        guard tail.hasPrefix("\n\n") else { return nil }
        let block = tail.trimmingCharacters(in: .whitespacesAndNewlines)
        return block.isEmpty ? nil : block
    }

    private static func join(_ draft: String, _ block: String) -> String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? block : draft + "\n\n" + block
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

    /// Adds words from another surface (a Voice call) after whatever draft this state already holds, local or
    /// restored. The result is a normal pending edit against the revision the owner saw, so sync uploads the
    /// whole draft and a newer remote draft surfaces as the usual conflict instead of being overwritten.
    public mutating func adopt(_ words: String) {
        edit(VoiceTypedHandoff.merge(words, into: text))
    }

    public mutating func acceptedSubmission(revision: Int) {
        guard base.revision == revision else { return }
        // Acceptance alone does not say whether another client won the draft CAS.
        // Confirm the new base before publishing anything typed during the send.
        awaitingClear = true
    }
}

/// Words another surface wants in the Chat draft, held until the shared draft has been restored. A first Chat visit
/// reads the saved draft and asks the server for the newest one before anything is added; adding earlier would
/// replace the saved draft with the words alone and upload only those. If the restore fails (offline, suspended),
/// the words are added to the local saved draft once the attempt has settled, so nothing is lost either way.
public struct SharedChatDraftAdoption: Equatable, Sendable {
    private var waiting: [String] = []
    public private(set) var isRestoreSettled = false

    public init() {}

    public var hasWaiting: Bool { !waiting.isEmpty }

    public mutating func enqueue(_ words: String) {
        waiting.append(words)
    }

    /// The first sync finished, whether or not the server answered.
    public mutating func restoreSettled() {
        isRestoreSettled = true
    }

    /// Adds every waiting set of words once, in order, after the draft's current text. Holds them while the restore
    /// is unsettled or a send is in flight. Returns whether the draft changed.
    @discardableResult
    public mutating func drain(into state: inout SharedChatDraftState, isSubmitting: Bool) -> Bool {
        guard isRestoreSettled, !isSubmitting, !waiting.isEmpty else { return false }
        let before = state
        for words in waiting { state.adopt(words) }
        waiting.removeAll()
        return state != before
    }
}
