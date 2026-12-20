import Foundation

public struct SharedChatDraftSnapshot: Codable, Equatable, Sendable {
    public let text: String
    public let revision: Int
    public init(text: String, revision: Int) { self.text = text; self.revision = revision }
}

/// The text both drafts would make together and the revision of the other draft it was made from. The owner confirms
/// this exact value, so a draft that changed in between cannot slip in.
public struct SharedChatDraftMerge: Equatable, Sendable {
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

    /// A different remote draft is never joined into an unsent local edit on its own. The draft carries only text and a
    /// revision, so a blank line before a paragraph cannot tell a passage Windows carried over from text typed or pasted
    /// there, nor from an edit that was meant for another recipient. Both versions stay until the owner chooses.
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

    /// What joining both versions would produce, shown to the owner before anything changes. The owner's text stays
    /// first and whole. When the other draft only continues what this device last saw after a blank line, that
    /// continuation is added; any other other-draft is added whole, so neither side is cut or reordered. There is
    /// nothing to join when the other device cleared the draft or the owner's draft already holds the addition.
    public var mergePreview: SharedChatDraftMerge? {
        guard let conflict, let local = pending, !Self.isBlank(conflict.text) else { return nil }
        let addition = Self.addition(of: conflict.text, over: base.text, localIsBlank: Self.isBlank(local))
        let merged = Self.isBlank(local) ? addition : local.contains(addition) ? local : local + "\n\n" + addition
        return SharedChatDraftMerge(text: merged, revision: conflict.revision)
    }

    /// Applies exactly the preview the owner confirmed, and nothing else. It is refused when either draft has changed
    /// since, so a stale confirmation can never join text the owner did not see. The joined text becomes a normal
    /// unsent edit against the other draft's revision; joining never sends a message.
    @discardableResult
    public mutating func merge(_ previewed: SharedChatDraftMerge) -> Bool {
        guard let conflict, previewed == mergePreview else { return false }
        base = conflict
        self.conflict = nil
        pending = previewed.text == base.text ? nil : previewed.text
        return true
    }

    private static func isBlank(_ text: String) -> Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private static func addition(of remote: String, over base: String, localIsBlank: Bool) -> String {
        guard !localIsBlank, !isBlank(base), remote.hasPrefix(base) else { return remote }
        let tail = remote.dropFirst(base.count)
        guard tail.hasPrefix("\n\n"), !isBlank(String(tail)) else { return remote }
        return tail.trimmingCharacters(in: .whitespacesAndNewlines)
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
