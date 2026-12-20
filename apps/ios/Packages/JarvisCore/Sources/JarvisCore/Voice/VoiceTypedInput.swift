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
        /// The relay saved the message. The owner's draft clears only if it still equals `text`.
        case accepted(text: String)
        case rejected
        case ignored
    }

    private struct Sent: Equatable, Sendable {
        let submission: Submission
        /// Replies that existed when Send was pressed. Only these are silenced, never one that starts after it.
        let earlierResponseIDs: Set<String>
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
    /// Texts whose outcome was unknown when the connection dropped, oldest first. The relay forgot their ids.
    private var droppedTexts: [String] = []
    private var warnedText: String?

    public init() {}

    /// Typing is offered only after the relay announced it on this connection, so an older relay never shows it.
    public var isAvailable: Bool { maxChars != nil }
    public var isSending: Bool { pending != nil }
    /// The one message waiting for its receipt. A receipt for any other id is not an answer to it.
    public var pendingMessageID: String? { pending?.submission.clientMessageID }

    /// Starts one Send. Returns nil, keeping the draft, when nothing may go out; the notice says why.
    /// The same text as an unconfirmed message on this connection reuses its id, and with it the replies that
    /// existed at the first press, so the relay answers from its own record instead of saving it twice. After a
    /// drop the relay has no record: the first press of that text only warns, and the second press sends it
    /// under a new id. Any other text gets a new id.
    public mutating func submit(
        draft: String,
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
        if droppedTexts.contains(text) {
            guard warnedText == text else {
                warnedText = text
                notice = .mayBeSent
                return nil
            }
            droppedTexts.removeAll { $0 == text }
        }
        warnedText = nil
        let earlier = unconfirmed.first { $0.submission.text == text }
        let id = earlier?.submission.clientMessageID ?? makeID()
        unconfirmed.removeAll { $0.submission.clientMessageID == id }
        let submission = Submission(clientMessageID: id, text: text)
        pending = Sent(
            submission: submission,
            earlierResponseIDs: earlier?.earlierResponseIDs ?? seenResponseIDs.all
        )
        notice = nil
        return submission
    }

    /// Nothing left the phone (typed input is not announced on this connection). The draft stays for another try.
    public mutating func sendRefused(_ id: String) {
        guard pending?.submission.clientMessageID == id else { return }
        pending = nil
        notice = .notReady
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
            // Only this text is settled; any other uncertain message keeps its warning.
            droppedTexts.removeAll { $0 == sent.submission.text }
            if warnedText == sent.submission.text { warnedText = nil }
            if notice == .unconfirmed || notice == .mayBeSent || (notice == .confirming && pending == nil) { notice = nil }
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
        if pending != nil || !unconfirmed.isEmpty || !droppedTexts.isEmpty || notice == .unconfirmed {
            return .unconfirmed
        }
        return nil
    }

    public mutating func dismissNotice() {
        if notice == .mayBeSent { warnedText = nil }
        notice = nil
    }

    /// A dropped socket ends the connection's typed input. A message still waiting for its receipt becomes
    /// unconfirmed; the new connection must announce typing again and the owner must press Send again.
    public mutating func connectionLost() {
        let unknown = ([pending].compactMap { $0 } + unconfirmed).map(\.submission.text)
        if !unknown.isEmpty {
            notice = .unconfirmed
            for text in unknown where !droppedTexts.contains(text) { droppedTexts.append(text) }
            if droppedTexts.count > Self.unconfirmedLimit { droppedTexts.removeFirst(droppedTexts.count - Self.unconfirmedLimit) }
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
