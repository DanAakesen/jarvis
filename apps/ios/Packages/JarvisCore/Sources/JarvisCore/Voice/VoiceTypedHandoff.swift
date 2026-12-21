import Foundation

/// What a typed message that was not confirmed takes with it when the call ends or fails: the words and the
/// reason to check the conversation (#2498). Chat adopts it once and never overwrites a draft it already holds.
///
/// A press whose outcome is unknown is carried apart from the draft. Its words may already be in the conversation, so
/// Chat keeps each one as a request of its own and never adds it to the draft that syncs to the owner's other devices
/// as ordinary unsent text. `text` is only what the owner typed that no unknown press owns.
public struct VoiceTypedHandoff: Equatable, Sendable {
    /// One typed press whose outcome is unknown: its words and, when the call knew them, who it went out as (the
    /// `clientMessageId`, the signed-in session and the conversation it was made in). Chat keeps both together so the
    /// owner's History can name exactly this press later. Words alone never identify one: two sends of the same words
    /// are two presses, and a press without an identity is kept but can never be matched.
    public struct Press: Equatable, Sendable {
        public let text: String
        public let held: VoiceHeldPress?

        public init(text: String, held: VoiceHeldPress? = nil) {
            self.text = text
            self.held = held
        }

        public init(_ submission: VoiceTypedInput.Submission) {
            self.init(text: submission.text, held: submission.heldPress)
        }
    }

    public let text: String
    /// Each press whose outcome is unknown, oldest first, one message each. Words never join or dedupe them, because
    /// two deliberate sends of the same words are two messages; only the same `clientMessageId` is the same press.
    public let presses: [Press]
    /// The words of those presses, in the same order.
    public var pressTexts: [String] { presses.map(\.text) }
    public let notice: VoiceTypedInput.Notice?

    /// Nil when there is nothing to hand over: no words and no uncertainty.
    public init?(draft: String, pressTexts: [String] = [], notice: VoiceTypedInput.Notice?) {
        self.init(draft: draft, presses: pressTexts.map { Press(text: $0) }, notice: notice)
    }

    /// Nil when there is nothing to hand over: no words and no uncertainty.
    public init?(draft: String, presses: [Press], notice: VoiceTypedInput.Notice?) {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let carriedPresses = presses.compactMap { press -> Press? in
            let words = press.text.trimmingCharacters(in: .whitespacesAndNewlines)
            return words.isEmpty ? nil : Press(text: words, held: press.held)
        }
        let carried: VoiceTypedInput.Notice? = switch notice {
        case .unconfirmed, .mayBeSent: notice
        default: nil
        }
        guard !text.isEmpty || !carriedPresses.isEmpty || carried != nil else { return nil }
        self.text = text
        self.presses = carriedPresses
        self.notice = carried
    }

    private init(text: String, presses: [Press], notice: VoiceTypedInput.Notice?) {
        self.text = text
        self.presses = presses
        self.notice = notice
    }

    /// `text` with `words` added after it. Existing text stays first and untouched; the same words are never added
    /// twice, including when they already end the text.
    public static func merge(_ words: String, into text: String) -> String {
        let added = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !added.isEmpty else { return text }
        let existing = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !existing.isEmpty else { return added }
        guard existing != added, !existing.hasSuffix("\n" + added) else { return text }
        return text + "\n" + added
    }

    /// The Chat draft with the typed words added. An existing draft stays first and untouched; the same words
    /// are never added twice.
    public func merged(into draft: ComposerDraft) -> ComposerDraft {
        let combined = Self.merge(text, into: draft.text)
        guard combined != draft.text else { return draft }
        var merged = draft
        merged.replace(with: combined)
        return merged
    }

    /// Where this handoff's words go once Chat has tried to keep each press apart. `keep` returns whether Chat kept
    /// that press as a request of its own. A press with no identity that could not be kept falls back to ordinary text
    /// (nothing can ever name it). A press that carries an identity is never folded into the text and never dropped:
    /// its words may already be in the conversation, so it comes back in `unkept` for the owner to keep or recover.
    public func placement(keeping keep: (Press) -> Bool) -> Placement {
        var ordinary = text
        var unkept: [Press] = []
        for press in presses where !keep(press) {
            if press.held == nil {
                ordinary = Self.merge(press.text, into: ordinary)
            } else {
                unkept.append(press)
            }
        }
        return Placement(ordinaryText: ordinary, unkept: unkept)
    }

    public struct Placement: Equatable, Sendable {
        /// The words that belong in the draft: what the owner typed that no press owns, and any press with no identity
        /// that could not be kept apart.
        public let ordinaryText: String
        /// Identified presses that could not be kept apart. Never draft text, and never dropped without a word: the
        /// caller tells the owner.
        public let unkept: [Press]
    }

    /// Two calls that ended before Chat looked: both sets of words, in order, and the stronger warning.
    func followed(by later: VoiceTypedHandoff) -> VoiceTypedHandoff {
        let notice: VoiceTypedInput.Notice? = if self.notice == .mayBeSent || later.notice == .mayBeSent {
            .mayBeSent
        } else {
            self.notice ?? later.notice
        }
        let known = Set(presses.compactMap { $0.held?.clientMessageID.lowercased() })
        let added = later.presses.filter { press in
            guard let id = press.held?.clientMessageID.lowercased() else { return true }
            return !known.contains(id)
        }
        return VoiceTypedHandoff(
            text: Self.merge(later.text, into: text), presses: presses + added, notice: notice
        )
    }
}

/// Holds the handoff between the call and Chat for exactly one signed-in session (the shell's content epoch).
/// A handoff made for another epoch, or after the session was invalidated, is refused; leaving the epoch drops
/// whatever waits. Several handoffs before Chat looks coalesce into one, so each is delivered once.
public struct VoiceTypedHandoffInbox: Equatable, Sendable {
    public private(set) var activeEpoch: Int
    public private(set) var isInvalidated = false
    public private(set) var handoff: VoiceTypedHandoff?
    /// Changes whenever something is deposited or dropped, so a Chat that is already showing can notice.
    public private(set) var revision = 0

    public init(epoch: Int = 0) {
        activeEpoch = epoch
    }

    /// The epoch a call started now belongs to; nil while the session is invalidated.
    public var currentEpoch: Int? { isInvalidated ? nil : activeEpoch }

    /// Sign-out, revocation or an expired session: nothing waiting survives and nothing more is accepted until a
    /// new epoch is activated. Synchronous on purpose, so a late closure cannot slip a handoff in afterwards.
    public mutating func invalidate() {
        isInvalidated = true
        drop()
    }

    public mutating func activate(epoch: Int) {
        if epoch != activeEpoch || isInvalidated { drop() }
        activeEpoch = max(activeEpoch, epoch)
        isInvalidated = false
    }

    /// `epoch` is the one the call started under, so a call that outlived its session cannot hand over anything.
    @discardableResult
    public mutating func deposit(_ incoming: VoiceTypedHandoff, epoch: Int) -> Bool {
        guard !isInvalidated, epoch == activeEpoch else { return false }
        handoff = handoff.map { $0.followed(by: incoming) } ?? incoming
        revision += 1
        return true
    }

    /// Only a Chat of the active epoch takes it, and only once.
    public mutating func take(epoch: Int) -> VoiceTypedHandoff? {
        guard !isInvalidated, epoch == activeEpoch, let taken = handoff else { return nil }
        handoff = nil
        revision += 1
        return taken
    }

    private mutating func drop() {
        guard handoff != nil else { return }
        handoff = nil
        revision += 1
    }
}
