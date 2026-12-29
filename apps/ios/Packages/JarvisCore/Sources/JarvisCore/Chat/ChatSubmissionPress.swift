import Foundation

/// The identity of one press of Send or Steer, minted by the phone and carried on the wire as the optional
/// `submissionId`. The server compares it case-insensitively and refuses any other shape, so this type holds exactly a
/// canonical lowercase UUID and nothing else (no `urn:uuid:` form, no braces, no surrounding space).
public struct ChatSubmissionID: Hashable, Sendable, Codable, CustomStringConvertible {
    public let rawValue: String

    private init(canonical: String) { rawValue = canonical }

    public static func mint() -> ChatSubmissionID {
        ChatSubmissionID(canonical: UUID().uuidString.lowercased())
    }

    /// Nil for anything that is not the canonical 8-4-4-4-12 hexadecimal shape. The shape is checked byte by byte, not
    /// with a pattern, so a trailing newline or a non-ASCII digit is never accepted.
    public init?(_ string: String) {
        let bytes = Array(string.utf8)
        guard bytes.count == 36 else { return nil }
        for (index, byte) in bytes.enumerated() {
            if [8, 13, 18, 23].contains(index) {
                guard byte == 0x2D else { return nil }
            } else {
                let isHex = (0x30...0x39).contains(byte) || (0x41...0x46).contains(byte) || (0x61...0x66).contains(byte)
                guard isHex else { return nil }
            }
        }
        self.init(canonical: string.lowercased())
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let text = try container.decode(String.self)
        guard let id = ChatSubmissionID(text) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Not a canonical submission id.")
        }
        self = id
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public var description: String { rawValue }

    /// Whether a value the server echoed is this press's id. A missing, malformed or different echo never matches.
    public func matches(_ echoed: String?) -> Bool {
        guard let echoed, let other = ChatSubmissionID(echoed) else { return false }
        return other == self
    }
}

/// What the server answered when a press it had already stored arrived again (HTTP 409, code `submission_received`).
/// It proves the words were stored, in this conversation, as this message, and nothing about whether the assistant used
/// them. `sourceTurnID` is the message itself for a Send, or the running turn's first message for a Steer. `turnID` is
/// present only while that turn can still be followed.
public struct ChatSubmissionReceipt: Equatable, Sendable {
    public enum Kind: String, Equatable, Sendable, Codable {
        case turn
        case steer
    }

    public let submissionID: ChatSubmissionID
    public let kind: Kind
    public let sessionID: String
    public let messageID: String
    public let sourceTurnID: String
    public let turnID: String?

    public init(
        submissionID: ChatSubmissionID, kind: Kind, sessionID: String, messageID: String, sourceTurnID: String,
        turnID: String? = nil
    ) {
        self.submissionID = submissionID
        self.kind = kind
        self.sessionID = sessionID
        self.messageID = messageID
        self.sourceTurnID = sourceTurnID
        self.turnID = turnID
    }
}

/// The Home message Dan continued in Chat. Its id and revision go to the server; its headline only labels the chip.
public struct ChatHomeFollowUp: Equatable, Sendable {
    /// Send was pressed while a reply ran: that exact question goes with the message once the reply has ended.
    public struct Armed: Equatable, Sendable {
        public let words: String
        public let attachmentIDs: [UUID]
        public let sessionID: String?
        /// The composer as Send left it. Any edit moves these on, even one that types the same words again.
        private let revision: UUID
        private let editCount: Int
        /// He left Chat with the question untouched: the saved draft may bring it back into a new composer.
        public var leftChat = false

        public init(composer: ComposerDraft, attachmentIDs: [UUID], sessionID: String?) {
            words = composer.text
            revision = composer.revision
            editCount = composer.editCount
            self.attachmentIDs = attachmentIDs
            self.sessionID = sessionID
        }

        fileprivate func holds(_ composer: ComposerDraft) -> Bool {
            composer.revision == revision && composer.editCount == editCount
        }
    }

    public enum ArmedStep: Equatable, Sendable {
        /// The composer still holds exactly what Send was pressed for.
        case send
        /// The saved draft or the conversation is not back yet.
        case wait
        /// The question was changed, moved conversation or is no longer the one: only a new Send sends it.
        case disarm
    }

    public let ref: JarvisHomeBriefingRef
    public let headline: String
    /// Chosen while Chat held another draft: it joins the next question, or that draft with Add to message.
    public var awaitsDraft = false
    /// The composer words this message travels with, as Chat last left them. A saved draft with other words steps in.
    public var words = ""
    public var armed: Armed?
    /// Set when the server said this card changed or cannot be taken. The words keep it, and they go only after Dan
    /// removes it or chooses it again on Home: never without it and never with another card.
    public var refusal: ChatHomeFollowUpRefusal?

    public init(ref: JarvisHomeBriefingRef, headline: String) {
        self.ref = ref
        self.headline = headline
    }

    /// The message alone, as a request carries it.
    public var chosen: ChatHomeFollowUp { ChatHomeFollowUp(ref: ref, headline: headline) }

    /// The composer's line after Dan chose `followUp` on Home while `current` was shown. Beside other words it waits
    /// for Add to message; the same card chosen again stays with the words it is already about.
    public static func selecting(
        _ followUp: ChatHomeFollowUp, over current: ChatHomeFollowUp?, composerIsFree: Bool, words: String
    ) -> ChatHomeFollowUp {
        var line = followUp.chosen
        let sameCardAttached = current.map { !$0.awaitsDraft && $0.ref.id == followUp.ref.id } ?? false
        line.awaitsDraft = !composerIsFree && !sameCardAttached
        line.words = words
        return line
    }

    /// What the armed Send does now, or nil when none is armed.
    public func armedStep(composer: ComposerDraft, attachmentIDs: [UUID], sessionID: String?) -> ArmedStep? {
        guard let armed else { return nil }
        guard !awaitsDraft, attachmentIDs == armed.attachmentIDs else { return .disarm }
        if let pressed = armed.sessionID, pressed != sessionID { return sessionID == nil ? .wait : .disarm }
        if armed.holds(composer) { return .send }
        // Only the saved draft putting the same words back into a new composer is still the same question.
        guard armed.leftChat, !composer.lastEditByOwner else { return .disarm }
        if composer.text.isEmpty { return .wait }
        return composer.text == armed.words ? .send : .disarm
    }
}

/// One press of Send or Steer that has not been confirmed yet: its id, and every post that carried it. The id is kept
/// across an explicit retry of the same held press so the server can name the stored message instead of storing it again.
/// A press that is pressed again with new words, or after an edit, is a new press with a new id.
public struct ChatHeldPress: Equatable, Sendable {
    /// One post made with the press's id: the route it took, in the conversation it was posted for, and for a Steer
    /// the running turn it was aimed at. A Steer whose answer was lost may be retried as a Send, so a press can carry
    /// both kinds and the server may have stored either.
    public struct Attempt: Equatable, Sendable {
        public let kind: ChatSubmissionReceipt.Kind
        public let sessionID: String
        public let targetTurnID: String?

        public init(kind: ChatSubmissionReceipt.Kind, sessionID: String, targetTurnID: String? = nil) {
            self.kind = kind
            self.sessionID = sessionID
            self.targetTurnID = targetTurnID
        }
    }

    public enum Verdict: Equatable, Sendable {
        /// The server stored exactly this press. The words are in the conversation and must not be sent again.
        case storedHere(ChatSubmissionReceipt)
        /// The answer does not prove this press was stored: the request stays with its owner.
        case notProof
    }

    public let id: ChatSubmissionID
    public private(set) var attempts: [Attempt]
    /// The Home message this request continues. Every retry, kept or queued copy of the request keeps it.
    public let homeFollowUp: ChatHomeFollowUp?
    /// The email this request asks about, chosen at the press. Every retry, kept or queued copy of the request keeps
    /// it, so a later selection can never retarget those words and a resend never loses it. Such a request is sent as
    /// its own turn, never as a Steer.
    public let mailSelection: JarvisMailSelection?

    private init(
        id: ChatSubmissionID, attempts: [Attempt], homeFollowUp: ChatHomeFollowUp?,
        mailSelection: JarvisMailSelection?
    ) {
        self.id = id
        self.attempts = attempts
        self.homeFollowUp = homeFollowUp
        self.mailSelection = mailSelection
    }

    public static func begin(
        homeFollowUp: ChatHomeFollowUp? = nil, mailSelection: JarvisMailSelection? = nil
    ) -> ChatHeldPress {
        ChatHeldPress(id: .mint(), attempts: [], homeFollowUp: homeFollowUp, mailSelection: mailSelection)
    }

    /// The press to keep once Dan removed the Home message from a request: without the message it is another request,
    /// so it gets a new id and no earlier post can prove it stored.
    public func releasingHomeFollowUp() -> ChatHeldPress {
        homeFollowUp == nil ? self : .begin()
    }

    /// The press a Send from the composer carries while `followUp` is shown: this one while it already names that card
    /// unrefused, so an explicit retry keeps its id, else a new press for the card now shown.
    public func sending(_ followUp: ChatHomeFollowUp?) -> ChatHeldPress {
        guard let followUp, !followUp.awaitsDraft else { return self }
        if let held = homeFollowUp, held.ref == followUp.ref, held.refusal == nil { return self }
        return .begin(homeFollowUp: followUp.chosen)
    }

    /// After the server refused the Home message before storing anything, the request keeps it. A real change marks it,
    /// so it is not sent again as it is; an unreadable moment changes nothing and Retry sends the same press.
    public func refused(_ refusal: ChatHomeFollowUpRefusal) -> ChatHeldPress {
        guard refusal.blocksResend, var followUp = homeFollowUp else { return self }
        followUp.refusal = refusal
        return ChatHeldPress(id: id, attempts: attempts, homeFollowUp: followUp, mailSelection: mailSelection)
    }

    /// Dan chose the same card again on Home: a refused request takes the card as it is now, as a new press. Nil when
    /// this request was not refused or is about another card.
    public func choosingAgain(_ followUp: ChatHomeFollowUp) -> ChatHeldPress? {
        guard let held = homeFollowUp, held.refusal != nil, held.ref.id == followUp.ref.id else { return nil }
        return .begin(homeFollowUp: followUp.chosen, mailSelection: mailSelection)
    }

    /// The press for the same words once their files changed: a new request that still continues the same Home message
    /// or asks about the same email. Nil when it carried neither.
    public func renewed() -> ChatHeldPress? {
        homeFollowUp == nil && mailSelection == nil
            ? nil : .begin(homeFollowUp: homeFollowUp, mailSelection: mailSelection)
    }

    /// The press after one more post carrying its id.
    public func posted(_ attempt: Attempt) -> ChatHeldPress {
        attempts.contains(attempt) ? self : ChatHeldPress(
            id: id, attempts: attempts + [attempt], homeFollowUp: homeFollowUp, mailSelection: mailSelection
        )
    }

    /// Whether a `submission_received` answer proves this press was stored. It needs the same id, a post this press
    /// really made in the conversation it was made for (never the route's conversation alone), and a receipt that
    /// agrees with itself. Anything less is not proof.
    public func verdict(for receipt: ChatSubmissionReceipt) -> Verdict {
        guard receipt.submissionID == id else { return .notProof }
        if let turnID = receipt.turnID, turnID != receipt.sourceTurnID { return .notProof }
        let proven = attempts.contains { attempt in
            guard attempt.kind == receipt.kind, attempt.sessionID == receipt.sessionID else { return false }
            switch attempt.kind {
            case .turn: return receipt.sourceTurnID == receipt.messageID
            case .steer: return attempt.targetTurnID != nil && attempt.targetTurnID == receipt.sourceTurnID
            }
        }
        return proven ? .storedHere(receipt) : .notProof
    }

    /// The notice for a press that stays with its owner because the server's answer did not prove it was stored: nothing
    /// was sent again, and the owner checks Chat before sending it again.
    public static func unprovenCopyKey(placement: ChatFailedRequestPlacement) -> JarvisChatLocalizationKey {
        placement == .backInComposer ? .submissionUnproven : .submissionUnprovenApart
    }
}

/// What the server's reads say about a held press without sending anything again. Each read is turned into the same
/// receipt a `submission_received` answer carries and then judged by the one verdict above, so a stored message, the
/// running turn's opening Send and the 409 answer can never disagree about what proves a press. Every id is compared
/// case-insensitively (the phone may mint capitals and the server lowercases). A missing echo, another id, another
/// conversation, another target or an older server proves nothing, and the request stays with its owner.
extension ChatHeldPress {
    /// The press's own message in a page of the owner's history: the same id, stored for the conversation and the turn
    /// this press posted to. Words, the author's device and `own` are never looked at.
    public func proof(in message: ChatHistoryMessage) -> ChatSubmissionReceipt? {
        guard message.role == .dan, message.channel == .chat,
              let echoed = message.submissionId, echoed == id,
              let kind = message.submissionKind?.chatKind,
              let sourceTurnID = message.sourceTurnId, !sourceTurnID.isEmpty
        else { return nil }
        return storedHere(
            ChatSubmissionReceipt(
                submissionID: id, kind: kind, sessionID: message.sessionId, messageID: message.id,
                sourceTurnID: sourceTurnID
            )
        )
    }

    public func proof(in page: ChatHistoryPage) -> ChatSubmissionReceipt? {
        for message in page.messages {
            if let receipt = proof(in: message) { return receipt }
        }
        return nil
    }

    /// The press's own opening Send among the running turns. The list names only the press that opened a turn, so it
    /// can prove a Send and never a Steer, and a turn another press opened is not this one even with the same words.
    public func proof(in turns: [ActiveChatTurn]) -> ChatSubmissionReceipt? {
        for turn in turns {
            guard let echoed = turn.submissionId, echoed == id else { continue }
            let receipt = ChatSubmissionReceipt(
                submissionID: id, kind: .turn, sessionID: turn.sessionId, messageID: turn.messageId,
                sourceTurnID: turn.messageId, turnID: turn.messageId
            )
            if let proven = storedHere(receipt) { return proven }
        }
        return nil
    }

    /// The press's own message arriving on a stream: the `user` event of its Send. A Steer is proven by its answer or
    /// by the history, and a followed turn's event carries another press's id or none.
    public func proof(inUserEvent message: ChatMessage) -> ChatSubmissionReceipt? {
        guard message.role == .dan, let echoed = message.submissionId, echoed == id else { return nil }
        return storedHere(
            ChatSubmissionReceipt(
                submissionID: id, kind: .turn, sessionID: message.sessionId, messageID: message.id,
                sourceTurnID: message.id, turnID: message.id
            )
        )
    }

    private func storedHere(_ receipt: ChatSubmissionReceipt) -> ChatSubmissionReceipt? {
        if case .storedHere(let proven) = verdict(for: receipt) { return proven }
        return nil
    }
}

/// A held press that went back into the composer, known by the composer's input session, how many edits it had seen and
/// which attachments it held, and never by its words. Pressing Send again keeps the press's id only while the composer is
/// exactly as the press left it; any edit, a replaced draft or different files make it a new press with its own id, so
/// an intentional repeat of the same words is never taken for the first.
public struct ChatPressClaim: Equatable, Sendable {
    public let press: ChatHeldPress
    private let revision: UUID
    private let editCount: Int
    private let attachmentIDs: [UUID]

    public init(press: ChatHeldPress, composer: ComposerDraft, attachmentIDs: [UUID]) {
        self.press = press
        self.revision = composer.revision
        self.editCount = composer.editCount
        self.attachmentIDs = attachmentIDs
    }

    public func holds(composer: ComposerDraft, attachmentIDs: [UUID]) -> Bool {
        composer.revision == revision && composer.editCount == editCount && attachmentIDs == self.attachmentIDs
    }
}

/// What following a reply may change about a request Dan still holds. Following is observation of a conversation: a
/// running turn may be another device's with the same words, and the list names only the press that opened it, so a
/// request held for its owner (an unconfirmed Send, a failed Steer, text kept apart) keeps its notice and its Retry
/// unless the server names that very press. A request that dispatched while the lookup ran keeps its recovery, and only a
/// recovery flag with no request behind it is released.
public struct ChatFollowingEffects: Equatable, Sendable {
    public let releasesRecoveryFlag: Bool
    public let mayReplaceNotice: Bool

    public init(holdsFailedRequest: Bool, holdsPendingRequest: Bool = false) {
        releasesRecoveryFlag = !holdsPendingRequest
        mayReplaceNotice = !holdsFailedRequest
    }
}
