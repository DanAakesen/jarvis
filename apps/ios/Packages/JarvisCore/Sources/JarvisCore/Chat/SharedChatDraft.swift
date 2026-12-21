import Foundation

public struct SharedChatDraftSnapshot: Codable, Equatable, Sendable {
    public let text: String
    public let revision: Int
    /// Present only on the one revision the backend made by adding a stopped Windows passage. It is read from a response
    /// and never stored: the state keeps the plain text and revision.
    public let handoff: SharedChatDraftHandoff?
    public init(text: String, revision: Int, handoff: SharedChatDraftHandoff? = nil) {
        self.text = text
        self.revision = revision
        self.handoff = handoff
    }
    fileprivate var plain: SharedChatDraftSnapshot { SharedChatDraftSnapshot(text: text, revision: revision) }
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
    ///
    /// The one exception is a passage the backend itself added and vouches for with a handoff mark (see
    /// `SharedChatDraftHandoff`): the mark must name the exact draft this device last saw, the text must be that draft plus
    /// the passage, and the digest must match. It is then joined into an edit that continues that same draft, and only
    /// once: the draft this device holds moves to the marked revision, so the same mark can never name it again.
    /// Anything else, including a send in flight or an open choice, still asks.
    public mutating func observe(_ remote: SharedChatDraftSnapshot) {
        guard remote.revision >= base.revision else { return }
        let joined = joinedPassage(from: remote)
        let remote = remote.plain
        let sentAndCleared = awaitingClear && remote.revision > base.revision && remote.text.isEmpty
        awaitingClear = false
        if let joined {
            base = remote
            pending = joined == remote.text ? nil : joined
            conflict = nil
        } else if sentAndCleared {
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

    /// The owner's unsent edit with a verified passage added, or nil when this draft is not one to join on its own. The
    /// edit must still continue the draft the passage was added to (an edit that changed any of it, such as the
    /// recipient, keeps asking). A passage the edit already holds as a whole block is not added twice. The same words
    /// inside a longer paragraph or another word are not that block: they cannot say whether the passage is there, so
    /// the draft asks and both versions stay.
    private func joinedPassage(from remote: SharedChatDraftSnapshot) -> String? {
        guard !awaitingClear, conflict == nil, let local = pending, local != remote.text,
              let passage = remote.handoff?.passage(in: remote, after: base),
              Self.isBlank(base.text) || local.hasPrefix(base.text) else { return nil }
        if Self.holds(passage, in: local) { return local }
        if local.contains(passage) { return nil }
        return Self.isBlank(local) ? passage : local + "\n\n" + passage
    }

    /// What joining both versions would produce, shown to the owner before anything changes. The owner's text stays
    /// first and whole. When the other draft only continues what this device last saw after a blank line, that
    /// continuation is added; any other other-draft is added whole, so neither side is cut or reordered. There is
    /// nothing to join when the other device cleared the draft or the owner's draft already holds the addition as a
    /// whole block; the same words inside another paragraph or word are not that block and the addition is still added.
    public var mergePreview: SharedChatDraftMerge? {
        guard let conflict, let local = pending, !Self.isBlank(conflict.text) else { return nil }
        let addition = Self.addition(of: conflict.text, over: base.text, localIsBlank: Self.isBlank(local))
        let merged = Self.isBlank(local) ? addition : Self.holds(addition, in: local) ? local : local + "\n\n" + addition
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

    /// True when `text` holds `block` as whole paragraphs: all of it, or set off from the rest by blank lines.
    private static func holds(_ block: String, in text: String) -> Bool {
        guard !isBlank(block) else { return false }
        return text == block || text.hasPrefix(block + "\n\n") || text.hasSuffix("\n\n" + block)
            || text.contains("\n\n" + block + "\n\n")
    }

    private static func addition(of remote: String, over base: String, localIsBlank: Bool) -> String {
        guard !localIsBlank, !isBlank(base), remote.hasPrefix(base) else { return remote }
        let tail = remote.dropFirst(base.count)
        guard tail.hasPrefix("\n\n"), !isBlank(String(tail)) else { return remote }
        return tail.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public mutating func acknowledgeWrite(_ remote: SharedChatDraftSnapshot, submitted: String) {
        base = remote.plain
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
