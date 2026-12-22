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
    /// The newest draft revision the server vouched for in a refusal. Until a read reaches it, nothing older is believed,
    /// because the draft this device holds was refused and a lagging replica could still serve it.
    public private(set) var awaitedRevision: Int?
    /// The one revision this device last read with a handoff mark, and the revision that mark says it was made from.
    /// Only the two numbers are kept, never the mark or the passage, and only so that a refusal of that revision can be
    /// read against what this device saw (see `sentDraftEvidence`).
    public private(set) var composite: SharedChatDraftComposite?
    public var text: String { pending ?? (awaitingClear ? "" : base.text) }

    public init() {}

    /// `typedDuringSend` is true only for words the owner typed or dictated after pressing Send. Their request has left
    /// the draft, so a draft of the very same words is still a newer edit of its own: it is kept even when it equals the
    /// saved text, or a lost answer that clears the draft would take it with the sent one. A restored or replaced text
    /// is not that identity and follows the ordinary rule, except that an edit already kept for exactly these words
    /// stays kept when the box is read again (a rebuilt screen hands back what it holds).
    public mutating func edit(_ text: String, typedDuringSend: Bool = false) {
        let continuesBase = text == base.text && conflict == nil && !awaitingClear
        let keepsEdit = !Self.isBlank(text) && (typedDuringSend || pending == text)
        pending = continuesBase && !keepsEdit ? nil : text
    }

    /// A different remote draft is never joined into an unsent local edit on its own. The draft carries only text and a
    /// revision, so a blank line before a paragraph cannot tell a passage Windows carried over from text typed or pasted
    /// there, nor from an edit that was meant for another recipient. Both versions stay until the owner chooses.
    ///
    /// The one exception is a passage the backend itself added and vouches for with a handoff mark (see
    /// `SharedChatDraftHandoff`): the mark must name the exact draft this device last saw, the text must be that draft plus
    /// the passage, and the digest must match. It is then joined into an edit that continues that same draft, and only
    /// once: the draft this device holds moves to the marked revision, so the same mark can never name it again.
    /// Anything else, including a send in flight or an open choice, still asks. So does an edit that already holds the
    /// passage (see `holds`): words the owner pasted say nothing about this stop, so they are never taken as proof that it
    /// was joined, and both versions stay.
    public mutating func observe(_ remote: SharedChatDraftSnapshot) {
        // A read older than the base, older than the draft an open choice already holds, or older than the revision a
        // refusal vouched for arrived out of order.
        guard remote.revision >= max(base.revision, conflict?.revision ?? 0, awaitedRevision ?? 0) else { return }
        awaitedRevision = nil
        noteComposite(remote)
        if let passage = passageBehindSentDraft(in: remote) {
            continueAfterSentDraft(remote, passage: passage)
            return
        }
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

    /// The passage a verified handoff mark names on the very next revision after the draft whose send the server just
    /// accepted, or nil. That draft is stored as a message, so the mark is proof that everything after it is the stopped
    /// passage and nothing of what was sent: text, revision, base and digest say so, never a comparison of words.
    /// Without the mark (another replica, a restart, a later revision) nothing is known beyond the revisions, and the
    /// ordinary reading below keeps both versions. An open choice is never dissolved by this.
    private func passageBehindSentDraft(in remote: SharedChatDraftSnapshot) -> String? {
        guard awaitingClear, conflict == nil else { return nil }
        return remote.handoff?.passage(in: remote, after: base)
    }

    /// The sent draft is never staged again: the draft the server holds is the sent text plus the passage, so only the
    /// passage is carried on, as a normal edit against that revision (the next save replaces the server's copy of the sent
    /// text, and one that already moved on is simply read back). The owner's newer edit keeps first place and the passage
    /// is added once, after a blank line. An edit that already holds the passage is no proof about this stop, so both
    /// versions stay under the usual choice, whose joined preview keeps the passage once.
    private mutating func continueAfterSentDraft(_ remote: SharedChatDraftSnapshot, passage: String) {
        awaitingClear = false
        if let local = pending, !Self.isBlank(local) {
            if Self.holds(passage, in: local) {
                conflict = remote.plain
                return
            }
            pending = local + "\n\n" + passage
        } else {
            pending = passage
        }
        base = remote.plain
        conflict = nil
        if pending == base.text { pending = nil }
    }

    /// The owner's unsent edit with a verified passage added, or nil when this draft is not one to join on its own. The
    /// edit must still continue the draft the passage was added to (an edit that changed any of it, such as the
    /// recipient, keeps asking). An edit that already holds the passage (`holds`) keeps asking too, and nothing is added
    /// twice. The same letters inside another word, such as "art" in "start", are not that passage: it is a separate one
    /// and is added.
    private func joinedPassage(from remote: SharedChatDraftSnapshot) -> String? {
        guard !awaitingClear, conflict == nil, let local = pending, local != remote.text,
              let passage = remote.handoff?.passage(in: remote, after: base),
              Self.isBlank(base.text) || local.hasPrefix(base.text),
              !Self.holds(passage, in: local) else { return nil }
        return Self.isBlank(local) ? passage : local + "\n\n" + passage
    }

    /// What joining both versions would produce, shown to the owner before anything changes. The owner's text stays
    /// first and whole. When the other draft only continues what this device last saw after a blank line, that
    /// continuation is added; any other other-draft is added whole, so neither side is cut or reordered. There is
    /// nothing to join when the other device cleared the draft or the owner's draft already holds the addition (`holds`),
    /// which then stays once; the same letters inside another word are not that addition and it is still added.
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

    /// True when `text` already holds `block` the way a pasted passage sits: on a line of its own (only spaces around it),
    /// or, for several words, between characters that are not part of a word. A short word inside another word or a
    /// sentence ("art" in "start") is not that block, and this is the same rule the Windows app applies to a stopped
    /// passage. Characters are compared exactly, by Unicode scalar.
    private static func holds(_ block: String, in text: String) -> Bool {
        let wanted = Array(block.trimmingCharacters(in: .whitespacesAndNewlines).unicodeScalars)
        let scalars = Array(text.unicodeScalars)
        guard let first = wanted.first, scalars.count >= wanted.count else { return false }
        let several = wanted.contains { $0.properties.isWhitespace }
        for at in 0...(scalars.count - wanted.count) where scalars[at] == first {
            let end = at + wanted.count
            guard scalars[at..<end].elementsEqual(wanted) else { continue }
            var lineStart = at
            while lineStart > 0, scalars[lineStart - 1] != "\n" { lineStart -= 1 }
            var lineEnd = end
            while lineEnd < scalars.count, scalars[lineEnd] != "\n" { lineEnd += 1 }
            if scalars[lineStart..<at].allSatisfy(\.properties.isWhitespace),
               scalars[end..<lineEnd].allSatisfy(\.properties.isWhitespace) { return true }
            if several, !(at > 0 && isWordScalar(scalars[at - 1])), !(end < scalars.count && isWordScalar(scalars[end])) {
                return true
            }
        }
        return false
    }

    private static func isWordScalar(_ scalar: Unicode.Scalar) -> Bool {
        if scalar == "_" { return true }
        switch scalar.properties.generalCategory {
        case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .modifierLetter, .otherLetter,
             .decimalNumber, .letterNumber, .otherNumber: return true
        default: return false
        }
    }

    private static func addition(of remote: String, over base: String, localIsBlank: Bool) -> String {
        guard !localIsBlank, !isBlank(base), remote.hasPrefix(base) else { return remote }
        let tail = remote.dropFirst(base.count)
        guard tail.hasPrefix("\n\n"), !isBlank(String(tail)) else { return remote }
        return tail.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public mutating func acknowledgeWrite(_ remote: SharedChatDraftSnapshot, submitted: String) {
        // A result older than what this device already read never moves the base back.
        guard remote.revision >= base.revision else { return }
        noteComposite(remote)
        base = remote.plain
        if pending == submitted { pending = nil }
        conflict = nil
    }

    private mutating func noteComposite(_ remote: SharedChatDraftSnapshot) {
        if let mark = remote.handoff, mark.baseRevision >= 0, remote.revision == mark.baseRevision &+ 1 {
            composite = SharedChatDraftComposite(revision: remote.revision, baseRevision: mark.baseRevision)
        } else if composite?.revision != remote.revision {
            composite = nil
        }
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
        // A receipt that arrives after the draft moved on, or while a choice between two drafts is open, proves nothing
        // about what the box holds now: the choice and the edit stay exactly as they are.
        guard base.revision == revision, conflict == nil else { return }
        // Acceptance alone does not say whether another client won the draft CAS.
        // Confirm the new base before publishing anything typed during the send.
        awaitingClear = true
    }

    /// The server refused the draft this device sent, a composite whose earlier draft had been sent first, and stored
    /// nothing for it. The refused text is never the draft again and is never marked sent: what the server holds now
    /// (the passage that remains, at `currentRevision` or later) is read before anything is believed, and a newer edit
    /// the owner typed meanwhile stays with the owner and meets that read as the usual choice between two drafts. A
    /// refusal that arrives after the draft moved on, or while a choice is open, changes nothing.
    public mutating func supersededSubmission(revision: Int, currentRevision: Int) {
        guard base.revision == revision, conflict == nil, currentRevision > revision else { return }
        awaitingClear = true
        awaitedRevision = max(awaitedRevision ?? 0, currentRevision)
    }

    /// What this device knows about the draft revision it would send now, kept beside the send so a refusal of that
    /// revision can be read against it later, after the state has moved on.
    public var sentDraftEvidence: ChatSentDraftEvidence {
        ChatSentDraftEvidence(
            revision: base.revision,
            savedText: base.text,
            passageBaseRevision: composite.flatMap { $0.revision == base.revision ? $0.baseRevision : nil }
        )
    }
}

/// A draft revision the backend made by adding a stopped passage to an earlier one, as this device read it.
public struct SharedChatDraftComposite: Codable, Equatable, Sendable {
    public let revision: Int
    public let baseRevision: Int
    public init(revision: Int, baseRevision: Int) {
        self.revision = revision
        self.baseRevision = baseRevision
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
