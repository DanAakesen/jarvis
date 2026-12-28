import Foundation

/// What typing into a live call owes the owner (#2498): one typed message at a time, never sent twice by itself.
///
/// The relay owns acceptance. This struct only tracks what the phone has sent, what the relay answered, which
/// earlier replies must fall silent once an accepted message interrupts them, and what to tell the owner. It has no
/// clock and no socket, so every rule is testable without a call.
public struct VoiceTypedInput: Equatable, Sendable {
    public struct Submission: Equatable, Sendable {
        public let clientMessageID: String
        public let text: String
        /// Where the press was made, for matching it against the owner's History later. Nil when no conversation
        /// was confirmed, and such a press can only stay with its owner.
        public let scope: VoiceHeldPress.Scope?
        /// The Chat the owner started the call from, when Chat named it at launch. Nil from anywhere else.
        public let launchOrigin: VoiceHeldPress.LaunchOrigin?

        public var heldPress: VoiceHeldPress {
            VoiceHeldPress(clientMessageID: clientMessageID, scope: scope, launchOrigin: launchOrigin)
        }
    }

    /// A press the owner's History holds. The words are stored; nothing says they were heard or answered.
    public struct StoredPress: Equatable, Sendable {
        public let clientMessageID: String
        public let text: String
        public let messageID: String
    }

    public enum Notice: Equatable, Sendable {
        case rejected(VoiceTypedInputRejection)
        case notReady
        case tooLong
        /// An earlier message has no answer yet; a second Send would be a duplicate.
        case confirming
        /// The outcome of the last message is unknown. It is in the conversation or it is not.
        case unconfirmed
        /// The call dropped before this exact message was confirmed and has reconnected. Sending it again needs a
        /// second, deliberate press, because the relay forgot the first attempt and would save a duplicate.
        case mayBeSent
        /// The message is saved but Jarvis will not answer it.
        case unanswered

        public var localizationKey: JarvisVoiceLocalizationKey {
            switch self {
            case .rejected(.busy): .typedBusy
            case .rejected(.notReady), .notReady: .typedNotReady
            case .rejected(.unavailable): .typedUnavailable
            case .rejected(.conflict): .typedConflict
            case .rejected(.invalid): .typedInvalid
            case .tooLong: .typedTooLong
            case .confirming: .typedConfirming
            case .unconfirmed: .typedUnconfirmed
            case .mayBeSent: .typedMayBeSent
            case .unanswered: .typedUnanswered
            }
        }
    }

    public enum ReceiptOutcome: Equatable, Sendable {
        /// The relay saved the message. `text` is what was saved; a caller that owns a composer settles it by the
        /// receipt's id and its own press claim (`VoicePressClaim`), never by comparing this text with the draft.
        case accepted(text: String)
        case rejected
        case ignored
    }

    private struct Sent: Equatable, Sendable {
        let submission: Submission
        /// Replies that existed when Send was pressed. Only these are silenced, never one that starts after it.
        let earlierResponseIDs: Set<String>
        /// Where this press waited among the unconfirmed ones, when this Send is the retry of it.
        var retryPosition: Int?
    }

    /// A bounded, ordered set: the oldest id leaves first, so a long call cannot grow it without end.
    private struct RecentIDs: Equatable, Sendable {
        static let limit = 64
        private(set) var order: [String] = []
        private var members = Set<String>()

        var all: Set<String> { members }
        func contains(_ id: String) -> Bool { members.contains(id) }

        mutating func insert(_ id: String) {
            guard members.insert(id).inserted else { return }
            order.append(id)
            if order.count > Self.limit { members.remove(order.removeFirst()) }
        }

        mutating func formUnion(_ ids: Set<String>) {
            for id in ids.sorted() { insert(id) }
        }
    }

    private static let unconfirmedLimit = 16

    public private(set) var maxChars: Int?
    public private(set) var interruptsResponse = false
    public private(set) var notice: Notice?
    private var pending: Sent?
    /// Messages sent on this connection whose receipt never came. A late receipt still settles them.
    private var unconfirmed: [Sent] = []
    private var acceptedMessageID: String?
    private var seenResponseIDs = RecentIDs()
    private var silencedResponseIDs = RecentIDs()
    /// Presses whose outcome was unknown when the connection dropped, oldest first. The relay forgot their ids, but the
    /// owner's History can still name them (`settle(history:epoch:)`).
    private var droppedPresses: [Submission] = []
    /// Dropped presses whose warning the owner already pressed through on purpose. They stay uncertain until their
    /// own receipt, but the same words do not warn again for them.
    private var acknowledgedPressIDs: Set<String> = []
    private var warnedText: String?

    public init() {}

    /// Typing is offered only after the relay announced it on this connection, so an older relay never shows it.
    public var isAvailable: Bool { maxChars != nil }
    public var isSending: Bool { pending != nil }
    /// The one message waiting for its receipt. A receipt for any other id is not an answer to it.
    public var pendingMessageID: String? { pending?.submission.clientMessageID }

    /// Dropped presses with these words whose warning the owner has not pressed through yet.
    private func unwarnedDroppedPresses(with text: String) -> [Submission] {
        droppedPresses.filter { $0.text == text && !acknowledgedPressIDs.contains($0.clientMessageID) }
    }

    /// What the caller knows about the draft it submits, so a retry is told from a new message by the press it
    /// repeats and never by the words alone.
    public enum DraftOrigin: Equatable, Sendable {
        /// The caller cannot say. An unconfirmed message on this connection with the same words is taken as the retry
        /// of it (the behaviour before origins existed, kept for callers that do not pass one).
        case unknown
        /// The draft is exactly as the press `pressID` left it. Send again is that press's retry and reuses its id, but
        /// only in the conversation it was made in.
        case untouched(pressID: String)
        /// The draft was edited since any press, whatever its words are now. It is a new message under a new id; an
        /// earlier press with the same words stays unconfirmed and recoverable by its own id.
        case edited

        /// `.untouched` while `composer` is exactly as the press named by `claim` left it, otherwise `.edited`. Never
        /// the words: the same words typed again after an edit are a new message.
        public init(composer: ComposerDraft, claim: VoicePressClaim?) {
            if let pressID = claim?.untouchedPressID(in: composer) {
                self = .untouched(pressID: pressID)
            } else {
                self = .edited
            }
        }
    }

    /// Starts one Send. Returns nil, keeping the draft, when nothing may go out; the notice says why.
    /// An unconfirmed message on this connection is retried under its own id, and with it the replies that existed at
    /// the first press, so the relay answers from its own record instead of saving it twice. The caller says which one
    /// (`origin`); without it the same words are taken as the retry. After a drop the relay has no record: the first
    /// press of that text only warns, and the second press sends it under a new id; the first press stays uncertain,
    /// recoverable by its own id, until its own receipt. Any other text gets a new id. `scope` is where the press is
    /// made (the signed-in session and the conversation the relay confirmed); a retry keeps the scope and launch origin
    /// of the press it repeats.
    public mutating func submit(
        draft: String,
        scope: VoiceHeldPress.Scope? = nil,
        launchOrigin: VoiceHeldPress.LaunchOrigin? = nil,
        origin: DraftOrigin = .unknown,
        makeID: () -> String = { UUID().uuidString.lowercased() }
    ) -> Submission? {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        guard let maxChars else {
            // A held notice (an unconfirmed message) is the more useful thing to keep on screen.
            if notice == nil { notice = .notReady }
            return nil
        }
        guard pending == nil else {
            notice = .confirming
            return nil
        }
        guard text.utf16.count <= maxChars else {
            notice = .tooLong
            return nil
        }
        let unwarned = unwarnedDroppedPresses(with: text)
        if !unwarned.isEmpty {
            guard warnedText == text else {
                warnedText = text
                notice = .mayBeSent
                return nil
            }
            // A deliberate repeat is a new message under its own id. The earlier presses are not settled by it:
            // they stay recoverable by their own ids until their own receipt.
            acknowledgedPressIDs.formUnion(unwarned.map(\.clientMessageID))
        }
        warnedText = nil
        let earlier: Sent?
        switch origin {
        case .unknown:
            earlier = unconfirmed.first { $0.submission.text == text }
        case .untouched(let pressID):
            earlier = unconfirmed.first {
                $0.submission.clientMessageID == pressID && $0.submission.text == text && $0.submission.scope == scope
            }
        case .edited:
            earlier = nil
        }
        let id = earlier?.submission.clientMessageID ?? makeID()
        let retryPosition = unconfirmed.firstIndex { $0.submission.clientMessageID == id }
        unconfirmed.removeAll { $0.submission.clientMessageID == id }
        let submission = Submission(
            clientMessageID: id,
            text: text,
            scope: earlier == nil ? scope : earlier?.submission.scope,
            launchOrigin: earlier == nil ? launchOrigin : earlier?.submission.launchOrigin
        )
        pending = Sent(
            submission: submission,
            earlierResponseIDs: earlier?.earlierResponseIDs ?? seenResponseIDs.all,
            retryPosition: retryPosition
        )
        notice = nil
        return submission
    }

    /// Nothing left the phone this time (typed input is not announced on this connection). The draft stays for another
    /// try. A refused retry says nothing about the first Send, which did leave: that press stays unconfirmed.
    public mutating func sendRefused(_ id: String) {
        guard let sent = pending, sent.submission.clientMessageID == id else { return }
        pending = nil
        if let position = sent.retryPosition {
            unconfirmed.insert(sent, at: min(position, unconfirmed.count))
            notice = .unconfirmed
        } else {
            notice = .notReady
        }
    }

    /// The socket failed or stayed silent: the message may or may not be saved. It is never resent by itself.
    public mutating func outcomeUnknown(_ id: String) {
        guard let sent = pending, sent.submission.clientMessageID == id else { return }
        pending = nil
        unconfirmed.append(sent)
        if unconfirmed.count > Self.unconfirmedLimit { unconfirmed.removeFirst() }
        notice = .unconfirmed
    }

    @discardableResult
    public mutating func receive(_ message: VoiceServerMessage) -> ReceiptOutcome {
        switch message {
        case .inputTextReady(let maxChars, let interruptResponse, _):
            self.maxChars = min(maxChars, 4_000)
            interruptsResponse = interruptResponse
            if notice == .notReady { notice = nil }
        case .inputTextReceipt(let id, let status):
            if let sent = pending, sent.submission.clientMessageID == id {
                pending = nil
                return settle(sent, status)
            }
            if let index = unconfirmed.firstIndex(where: { $0.submission.clientMessageID == id }) {
                let sent = unconfirmed.remove(at: index)
                // A refusal of an earlier message must not speak for the one now waiting.
                return settle(sent, status, showsRefusal: pending == nil)
            }
        case .replyUnavailable(let messageID, _):
            // Only the message this call accepted; anything else is another session's and stays silent.
            if messageID == acceptedMessageID { notice = .unanswered }
        case .responseCreated(let responseID, _), .audioDelta(_, _, let responseID, _):
            seenResponseIDs.insert(responseID)
        default:
            break
        }
        return .ignored
    }

    private mutating func settle(
        _ sent: Sent,
        _ status: VoiceTypedInputReceiptStatus,
        showsRefusal: Bool = true
    ) -> ReceiptOutcome {
        switch status {
        case .accepted(let messageID):
            acceptedMessageID = messageID
            // Only this press is settled, by its own id. Another uncertain press, even one with the same words, keeps
            // its place, its warning and its notice until its own receipt.
            let othersUncertain = pending != nil || !unconfirmed.isEmpty || !droppedPresses.isEmpty
            switch notice {
            case .confirming: if pending == nil { notice = othersUncertain ? .unconfirmed : nil }
            case .unconfirmed: notice = othersUncertain ? .unconfirmed : nil
            case .mayBeSent: if !othersUncertain { notice = nil }
            default: break
            }
            if interruptsResponse { silencedResponseIDs.formUnion(sent.earlierResponseIDs) }
            return .accepted(text: sent.submission.text)
        case .rejected(let reason):
            if showsRefusal { notice = .rejected(reason) }
            return .rejected
        }
    }

    /// The replies accepted messages interrupted, for taking exactly their audio out of playback.
    public var silencedResponses: Set<String> { silencedResponseIDs.all }

    /// Audio of a reply an accepted message interrupted. Replies that start after the send are never silenced.
    public func isSilenced(responseID: String) -> Bool {
        silencedResponseIDs.contains(responseID)
    }

    /// What the owner must still be told when the call ends: a message sent without a confirmed outcome, including
    /// one the dropped connection left unknown. It stands until the message is confirmed; dismissing a notice or
    /// another accepted message does not settle it.
    public var uncertaintyNotice: Notice? {
        if notice == .mayBeSent || warnedText != nil { return .mayBeSent }
        if pending != nil || !unconfirmed.isEmpty || !droppedPresses.isEmpty || notice == .unconfirmed {
            return .unconfirmed
        }
        return nil
    }

    /// Every press whose outcome is unknown, oldest first, once each by id: those a dropped connection left behind, those
    /// on this connection whose receipt never came and the one still waiting. Words never decide which is which.
    public var uncertainPresses: [Submission] {
        var seen = Set<String>()
        let all = droppedPresses + unconfirmed.map(\.submission) + [pending].compactMap { $0 }.map(\.submission)
        return all.filter { seen.insert($0.clientMessageID).inserted }
    }

    /// The conversations, for the signed-in session `epoch`, whose History can still settle a press with an unknown
    /// outcome (oldest first, without repeats). A press made before a conversation was confirmed is not listed.
    public func uncertainSessionIDs(epoch: Int) -> [String] {
        var ids: [String] = []
        for press in (droppedPresses + unconfirmed.map(\.submission)) {
            guard let scope = press.scope, scope.epoch == epoch, !ids.contains(scope.sessionID) else { continue }
            ids.append(scope.sessionID)
        }
        return ids
    }

    /// The identity of each press whose History can still settle it (the same presses `uncertainSessionIDs` covers),
    /// oldest first. A press without a confirmed conversation, or made under another signed-in session, is not listed.
    public func historyPresses(epoch: Int) -> [VoiceHeldPress] {
        (droppedPresses + unconfirmed.map(\.submission)).compactMap { press in
            guard let scope = press.scope, scope.epoch == epoch else { return nil }
            return press.heldPress
        }
    }

    /// Settles every uncertain press that `page` (the owner's History of one conversation, read for `epoch`'s session)
    /// proves was stored, each exactly once, through `settle(_:epoch:)`. A page that proves nothing, such as another
    /// conversation, another account, an older server without ids or the same words from another device, changes
    /// nothing, and the press stays with its owner.
    @discardableResult
    public mutating func settle(history page: ChatHistoryPage, epoch: Int) -> [StoredPress] {
        var stored: [StoredPress] = []
        for press in (droppedPresses + unconfirmed.map(\.submission)) {
            guard let receipt = press.heldPress.receipt(in: page, epoch: epoch),
                  let settled = settle(receipt, epoch: epoch) else { continue }
            stored.append(settled)
        }
        return stored
    }

    /// Settles the one uncertain press `receipt` proves was stored, and the warning that press raised, for the
    /// signed-in session `epoch`. `receipt` is the owner's own record (a History row, or the same facts from whoever owns
    /// the stored messages); the match is `VoiceHeldPress.isProven(by:epoch:)` and never looks at words, so another
    /// uncertain press with the same words, another conversation or another account is untouched and keeps its warning.
    /// Storage is all this says: it never marks a message accepted, silences a reply, promises an answer, resends
    /// anything or touches a draft (the caller clears it, only while it is still the press's own: `VoicePressClaim`).
    /// A press still waiting for its own connection's receipt is left to that receipt. Nil when nothing was settled.
    ///
    /// A receipt the server marks as never handed to the model (`dispatch`) settles nothing: the words are stored, but the
    /// press is not accounted for. It stays with its owner and goes to Chat with the call, where Chat shows that record
    /// for that press alone and the owner chooses what to do. Nothing is resent here.
    @discardableResult
    public mutating func settle(_ receipt: VoicePressReceipt, epoch: Int) -> StoredPress? {
        guard receipt.dispatch == nil,
              let press = (droppedPresses + unconfirmed.map(\.submission))
                  .first(where: { $0.heldPress.isProven(by: receipt, epoch: epoch) }) else { return nil }
        droppedPresses.removeAll { $0.clientMessageID == press.clientMessageID }
        unconfirmed.removeAll { $0.submission.clientMessageID == press.clientMessageID }
        acknowledgedPressIDs.remove(press.clientMessageID)
        // The warning stands only while a press with those words is still unwarned about; another press's receipt,
        // or the owner having pressed through it, does not keep it alive.
        if let warnedText, unwarnedDroppedPresses(with: warnedText).isEmpty { self.warnedText = nil }
        let stillUncertain = droppedPresses + unconfirmed.map(\.submission)
        if notice == .unconfirmed || notice == .mayBeSent {
            if stillUncertain.isEmpty {
                notice = nil
            } else if notice == .mayBeSent, warnedText == nil {
                notice = .unconfirmed
            }
        }
        return StoredPress(clientMessageID: press.clientMessageID, text: press.text, messageID: receipt.messageID)
    }

    public mutating func dismissNotice() {
        if notice == .mayBeSent { warnedText = nil }
        notice = nil
    }

    /// A dropped socket ends the connection's typed input. A message still waiting for its receipt becomes
    /// unconfirmed; the new connection must announce typing again and the owner must press Send again. The ids and
    /// conversations of those presses are kept, so the owner's History can settle them without a resend.
    public mutating func connectionLost() {
        let unknown = unconfirmed.map(\.submission) + [pending].compactMap { $0 }.map(\.submission)
        if !unknown.isEmpty {
            notice = .unconfirmed
            for press in unknown where !droppedPresses.contains(where: { $0.clientMessageID == press.clientMessageID }) {
                droppedPresses.append(press)
            }
            if droppedPresses.count > Self.unconfirmedLimit {
                droppedPresses.removeFirst(droppedPresses.count - Self.unconfirmedLimit)
                acknowledgedPressIDs.formIntersection(droppedPresses.map(\.clientMessageID))
            }
        }
        warnedText = nil
        pending = nil
        unconfirmed.removeAll()
        maxChars = nil
        interruptsResponse = false
        acceptedMessageID = nil
        seenResponseIDs = RecentIDs()
        silencedResponseIDs = RecentIDs()
        // Refusals and waits belong to the connection that gave them; an unknown delivery above stays.
        switch notice {
        case .confirming, .unanswered, .rejected(.busy), .rejected(.notReady): notice = nil
        default: break
        }
    }

    /// A new call starts clean; nothing from an earlier call carries over.
    public mutating func reset() {
        self = VoiceTypedInput()
    }
}
